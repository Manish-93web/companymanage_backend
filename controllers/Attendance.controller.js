import { Attendance } from "../models/Attendance.model.js"
import { Employee } from "../models/Employee.model.js"
import { HumanResources } from "../models/HR.model.js"
import { Admin } from "../models/Admin.model.js"
import { fetchLocationName, calculateDistance, fetchLocationByIP, resolveEffectiveRadius } from "../utils/geocoding.js"
import { EmployeeShift } from "../models/EmployeeShift.model.js"
import { ShiftSchedule } from "../models/ShiftSchedule.model.js"
import { Organization } from "../models/Organization.model.js"
import { getModuleToggle } from "../utils/orgFeatureToggles.js"
import { Leave } from "../models/Leave.model.js"
import { ClientLocation } from "../models/ClientLocation.model.js"
import { VisitSchedule } from "../models/VisitSchedule.model.js"
import { Department } from "../models/Department.model.js"
import { Designation } from "../models/Designation.model.js"
import { logAction } from "../utils/logger.js"
import { storeImageIfInline } from "../utils/mediaUpload.js"
import { fetchDescendantOrganizationIds, fetchAncestorOrganizationIds } from "../utils/hierarchy.js"
import { resolveScopedOrgIds, isOrgInScope } from "../utils/orgScopeGuard.js"
import { resolveManagedEmployeeIDs } from "../utils/managerTeamScope.js"
import { LeaveType } from "../models/LeaveType.model.js"
import { WorkingHours } from "../models/WorkingHours.model.js"
// Holidays are no longer read directly here — every lookup resolves the employee's
// own calendar through the resolver (see utils/holidayResolver.js).
import { buildHolidayIndex, isHolidayForEmployee } from "../utils/holidayResolver.js"
import { WFHODRequest } from "../models/WFHODRequest.model.js"
import { CompOffRequest } from "../models/CompOffRequest.model.js"
import mongoose from "mongoose"
import { memoryCache } from "../utils/cache.js";
import { parsePunchTime } from "../utils/deviceTime.js"
import { checkAndCreateArrear } from "../utils/arrearTrigger.js";
import { resolveAssignment, resolveAssignmentsBulk, deputedInEmployeeIDs, deputedOutEmployeeIDs } from "../utils/assignmentResolver.js";
import { annotateDeputationBadges, fillDeputedHostFields } from "../utils/deputationVisibility.js";
import { ON_LEAVE_STATUSES, buildOnLeaveStatusResolverForEmployees, getOnLeaveStatusesForEmployee } from "../utils/leaveStatus.js";
import { resolveGraceBandConfig, resolveDayBandStatus, bandCycleFloor } from "../utils/graceBands.js";
import { getWeeklyOffType, resolveWeeklyOffsForDate } from "../utils/weeklyOffs.js";
import { isAttendanceExempt } from "../utils/attendanceExemption.js";
import {
    resolveAttendancePolicy,
    resolvePunchMode,
    isAppPunchAllowed,
    isBiometricPunchAllowed,
    APP_PUNCH_BLOCKED_MESSAGE,
    resolveAttendanceGeoContext
} from "../utils/attendancePolicy.js";

// Merge a tiered-grace-band statusMark ('Half-Day'/'Absent') into a grid status
// using that grid's own vocabulary ('Half Day' with a space). More-severe wins.
const applyBandStatusMark = (currentStatus, statusMark) => {
    if (!statusMark) return currentStatus;
    if (!['Present', 'Half Day', 'Absent'].includes(currentStatus)) return currentStatus; // don't touch WFH/OD/CO/CW/Leave/overrides
    const sev = { 'Present': 0, 'Half Day': 1, 'Absent': 2 };
    const markLocal = statusMark === 'Half-Day' ? 'Half Day' : 'Absent';
    return sev[markLocal] > sev[currentStatus] ? markLocal : currentStatus;
};

// Helper function to calculate total working hours from logs
const calculateTotalWorkingHours = (logs) => {
    if (!logs || logs.length === 0) return 0;

    let totalMinutes = 0;
    logs.forEach(log => {
        if (log.checkIn && log.checkOut) {
            let diff = new Date(log.checkOut) - new Date(log.checkIn);
            if (diff < 0) {
                diff += 24 * 60 * 60 * 1000; // Add 24 hours for cross-midnight shifts
            }
            totalMinutes += diff / (1000 * 60); // Convert to minutes
        }
    });

    return Math.round(totalMinutes / 60 * 100) / 100; // Round to 2 decimal places
};

// Helper function to get FILO (First In Last Out) times from logs
const getFILOTimes = (logs) => {
    if (!logs || logs.length === 0) {
        return {
            firstCheckIn: null,
            lastCheckOut: null,
            hasActiveSession: false
        };
    }

    // Sort logs by check-in time to get first and last
    const sortedLogs = [...logs].sort((a, b) => new Date(a.checkIn) - new Date(b.checkIn));
    
    // First check-in is the earliest check-in time
    const firstCheckIn = sortedLogs[0]?.checkIn || null;
    
    // Check if there's any active session (log without check-out)
    const hasActiveSession = logs.some(log => !log.checkOut);
    
    // Last check-out is the latest check-out time (only if all sessions are closed)
    let lastCheckOut = null;
    if (!hasActiveSession) {
        const logsWithCheckOut = logs.filter(log => log.checkOut);
        if (logsWithCheckOut.length > 0) {
            lastCheckOut = logsWithCheckOut.reduce((latest, log) => {
                return new Date(log.checkOut) > new Date(latest) ? log.checkOut : latest;
            }, logsWithCheckOut[0].checkOut);
        }
    }

    return {
        firstCheckIn,
        lastCheckOut,
        hasActiveSession
    };
};

// Helper function to normalize date to start of day (UTC)
const normalizeDate = (date) => {
    const d = new Date(date);
    // If input is a string without time (e.g. "2026/02/11"), preserve the calendar day in UTC
    if (typeof date === 'string' && !date.includes('T') && !isNaN(d.getTime())) {
        return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
    }
    d.setUTCHours(0, 0, 0, 0);
    return d;
};

// NEW: FULL weekly-off check — canonical logic in utils/weeklyOffs.js.
// Employee-specific rules are EXCLUSIVE when present (codebase-wide precedence,
// matching payroll + both attendance engines); org config is version-aware.
// A "Half" week-off returns FALSE — it is a working day (check-in allowed,
// manual marking allowed, no comp-off classification).
const isWeeklyOffByConfig = async (date, orgID, employee = null) => {
    try {
        // 1. Employee Specific Weekly Offs (Highest Priority, EXCLUSIVE — no org fallback,
        // effective-dated via weeklyOffVersions when present)
        const empRules = employee ? resolveWeeklyOffsForDate(employee, date) : null;
        if (empRules?.length) {
            return getWeeklyOffType(date, empRules) === "Full";
        }
        // 2. Org Config (version-aware)
        const workingHours = await WorkingHours.getActiveConfig(orgID);
        if (workingHours) return workingHours.isWeeklyOff(date);
        // 3. NO legacy fallback.
        return false;
    } catch (error) {
        return false;
    }
};

// Helper to determine organization query
const getOrgAuthQuery = async (req) => {
    if (req.AdminId) return {};

    // Own org + descendants UNIONED with any explicit multi-org grant
    // (PermissionAssignment.scopeOrganizationIDs) + those orgs' descendants. An HR employed
    // by one child company may be granted an arbitrary subset of SIBLING companies, which a
    // tree walk from req.ORGID alone can never reach.
    return { organizationID: { $in: [...(await resolveScopedOrgIds(req))] } };
};

// Smart employee visibility: checks if HR can see an employee
// considering current org, transfer history, AND active deputation (both orgs can see
// a deputed employee's data — docs/DEPUTATION.md §3).
const canAccessEmployee = async (req, employeeID) => {
    if (req.AdminId) return true;

    const orgAuthQuery = await getOrgAuthQuery(req);

    // Check 1: Employee currently in requester's org hierarchy
    const emp = await Employee.findOne({ _id: employeeID, ...orgAuthQuery });
    if (emp) return true;

    // Check 2: Employee was previously in requester's org hierarchy (transferred away)
    const { TransferHistory } = await import("../models/TransferHistory.model.js");
    const orgIds = orgAuthQuery.organizationID?.$in || [];
    const wasInOrg = await TransferHistory.findOne({
        employee: employeeID,
        $or: [
            { fromOrganizationID: { $in: orgIds } },
            { toOrganizationID: { $in: orgIds } }
        ]
    });
    if (wasInOrg) return true;

    // Check 3 (Phase 2): deputed in from elsewhere, or deputed out to elsewhere — either
    // direction, mirroring Check 2's shape. Via the resolver helpers, never a direct
    // `Deputation` query (§15.3). `orgIds` is empty for a non-Admin with no ORGID
    // (getOrgAuthQuery's own fail-closed case), so both calls correctly return [].
    const [inIDs, outIDs] = await Promise.all([
        deputedInEmployeeIDs(orgIds),
        deputedOutEmployeeIDs(orgIds),
    ]);
    const idStr = employeeID.toString();
    return inIDs.some(id => id.toString() === idStr) || outIDs.some(id => id.toString() === idStr);
};

// NEW: Helper function to get employee's shift for a specific date
export const getEmployeeShiftForDate = async (employeeID, date) => {
    try {
        // Normalize date for comparison
        const normalizedDate = normalizeDate(date);
        const cacheKey = `Shift:${employeeID.toString()}:${normalizedDate.getTime()}`;
        
        const cachedShift = memoryCache.get(cacheKey);
        if (cachedShift !== null) { // Can be undefined or actual shift object
            return cachedShift;
        }

        // First check if there's a schedule override for this specific date
        const schedule = await ShiftSchedule.findOne({
            employeeID: employeeID,
            date: normalizedDate
        }).populate('shiftID');

        let resolvedShift = null;

        if (schedule && schedule.shiftID) {
            resolvedShift = schedule.shiftID;
        } else {
            // Otherwise, get from employee shift assignment
            const assignment = await EmployeeShift.findOne({
                employeeID: employeeID,
                isActive: true,
                effectiveFrom: { $lte: date },
                $or: [
                    { effectiveTo: null },
                    { effectiveTo: { $gte: date } }
                ]
            }).populate('shiftID');

            if (assignment && assignment.shiftID) {
                // For rotating shifts, get the specific shift for this date
                if (assignment.assignmentType === 'Rotating') {
                    resolvedShift = await assignment.getShiftForDate(date);
                } else {
                    resolvedShift = assignment.shiftID;
                }
            }
        }

        // Cache the result (even if null, to avoid repeated misses)
        memoryCache.set(cacheKey, resolvedShift, 15); // Cache for 15 minutes
        return resolvedShift;

    } catch (error) {
        // console.error("Error getting employee shift:", error);
        return null;
    }
};

// Late computation for a day with NO shift context at all (org doesn't use shifts,
// or this employee has none assigned) — falls back to the org's default day-start
// time (WorkingHours.dayStartTime). If that ISN'T configured either, there is no
// real basis to judge lateness against, so `rawMinutesLate` stays null (never
// invents a "09:00" start time nobody configured — that used to fabricate a Late
// Coming figure against an assumption). Every caller that gates grace-band
// classification on `rawMinutesLate` (`if (sv?.rawMinutesLate == null) continue`)
// already treats null as "skip this day", so an unconfigured org correctly shows
// no late data rather than a wrong one. Same rule mirrored in
// monthlyAttendanceReportEngine.js (~L646) and Admin.controller.js's
// resolveShiftInfo fallback — keep all three in sync.
const computeOrgFallbackLate = async (orgID, checkInTime) => {
    const result = { late: false, minutesLate: 0, rawMinutesLate: null };
    if (!checkInTime) return result;
    const orgWhc = await WorkingHours.getActiveConfig(orgID);
    if (!orgWhc?.dayStartTime) return result;
    const checkInDate = new Date(checkInTime);
    const checkInMinutes = checkInDate.getHours() * 60 + checkInDate.getMinutes();
    const [sh, sm] = orgWhc.dayStartTime.split(':').map(Number);
    const minutesLate = checkInMinutes - (sh * 60 + sm);
    result.rawMinutesLate = minutesLate;
    if (minutesLate > (orgWhc?.graceMinutes || 0)) {
        result.late = true;
        result.minutesLate = minutesLate;
    }
    return result;
};

// NEW: Helper function to validate attendance against shift timings
// `preResolvedShift`: optional batch-optimization — pass the already-resolved shift
// (or null for "no shift") to skip the per-record getEmployeeShiftForDate DB round-trip.
// `undefined` (default) keeps the original per-record lookup behavior.
const validateAttendanceAgainstShift = async (employeeID, date, checkInTime, orgID, checkOutTime = null, employee = null, preResolvedShift = undefined) => {
    try {
        // Check if organization uses shifts (using cache)
        const organization = await Organization.getCachedById(orgID);
        if (!organization || !getModuleToggle(organization, 'shiftsEnabled', { legacyPath: 'shiftsEnabled' })) {
            // Organization doesn't use shifts — attendance is still valid, but late /
            // grace-band classification must fall back to the org's day-start time
            // (see computeOrgFallbackLate) instead of going unclassified.
            return {
                valid: true,
                message: "Attendance recorded (shift validation not enabled)",
                ...(await computeOrgFallbackLate(orgID, checkInTime)),
            };
        }

        // Get employee's shift for this date
        const shift = preResolvedShift !== undefined
            ? preResolvedShift
            : await getEmployeeShiftForDate(employeeID, date);

        if (!shift) {
            // Priority: Employee Specific Weekly Off > Org Configuration
            const dayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
            const dayOfWeek = new Date(date).getDay();
            const dayName = dayNames[dayOfWeek];

            // Priority: Employee Specific WO > Org Config
            // Use provided employee object or fetch it
            const emp = employee || await Employee.findById(employeeID);
            const isWeeklyOff = await isWeeklyOffByConfig(new Date(date), orgID, emp);
            if (isWeeklyOff) {
                // Not a hard block — an employee who actually comes in on their Weekly
                // Off / Org Off may still punch. There's no shift to judge lateness
                // against, so skip that; the caller tags the record CW (Comp Week-off
                // worked) instead of running normal shift classification.
                return {
                    valid: true,
                    weeklyOffWorked: true,
                    warning: true,
                    message: "Checking in on your configured Weekly Off / Organization-wide Off.",
                    ...(await computeOrgFallbackLate(orgID, checkInTime)),
                };
            }

            // No shift assigned — same org-fallback late computation as the
            // shifts-disabled branch above, so this employee's days still get
            // classified instead of silently skipped.
            return {
                valid: true,
                warning: true,
                message: "No shift assigned for this date. Please contact HR.",
                ...(await computeOrgFallbackLate(orgID, checkInTime)),
            };
        }

        // Check if shift is applicable for this day of week.
        // Not a hard block — same rationale as the no-shift-assigned branch above: an
        // employee who actually comes in on a day their shift doesn't cover may still
        // punch (e.g. a shift's fixed Mon-Fri daysOfWeek can't express an alternate
        // 2nd/4th-Saturday-off pattern, so Saturdays outside that pattern are still real
        // working days). No shift day to judge lateness against, so skip that; the
        // caller tags the record CW (Comp Week-off worked) instead of running normal
        // shift classification.
        const dayOfWeek = new Date(date).getDay();
        if (shift.daysOfWeek && !shift.daysOfWeek.includes(dayOfWeek)) {
            return {
                valid: true,
                weeklyOffWorked: true,
                warning: true,
                message: `Checking in on a non-working day for your shift (${shift.shiftName}).`,
                ...(await computeOrgFallbackLate(orgID, checkInTime)),
            };
        }

        const results = {
            valid: true,
            late: false,
            earlyGoing: false,
            minutesLate: 0,
            minutesEarly: 0,
            // Raw minutes after shift start (before grace) — used by the tiered
            // grace-bands classifier, which defines its own tolerance per band.
            rawMinutesLate: null,
            shift: {
                name: shift.shiftName,
                startTime: shift.startTime,
                endTime: shift.endTime,
                graceMinutes: shift.graceMinutes,
                lateComingMode: shift.lateComingMode,
                graceBands: shift.graceBands,
                lateCycle: shift.lateCycle,
                ignoreIfEffectiveHoursMet: shift.ignoreIfEffectiveHoursMet
            }
        };

        // Validate Check-In (Late Arrival)
        if (checkInTime) {
            const checkInDate = new Date(checkInTime);
            const checkInHour = checkInDate.getHours();
            const checkInMinute = checkInDate.getMinutes();
            const checkInMinutes = checkInHour * 60 + checkInMinute;

            const [shiftStartHour, shiftStartMinute] = shift.startTime.split(':').map(Number);
            const shiftStartMinutes = shiftStartHour * 60 + shiftStartMinute;

            // Simple late check (doesn't account for night shift cross-midnight check-in yet, 
            // but check-in usually happens on the start date)
            const minutesLate = checkInMinutes - shiftStartMinutes;
            results.rawMinutesLate = minutesLate;
            if (minutesLate > (shift.graceMinutes || 0)) {
                results.late = true;
                results.minutesLate = minutesLate;
            }
        }

        // Validate Check-Out (Early Going)
        if (checkOutTime) {
            const checkOutDate = new Date(checkOutTime);
            const checkOutHour = checkOutDate.getHours();
            const checkOutMinute = checkOutDate.getMinutes();
            let checkOutMinutes = checkOutHour * 60 + checkOutMinute;

            const [shiftEndHour, shiftEndMinute] = shift.endTime.split(':').map(Number);
            let shiftEndMinutes = shiftEndHour * 60 + shiftEndMinute;

            const [shiftStartHour, shiftStartMinute] = shift.startTime.split(':').map(Number);
            const shiftStartMinutes = shiftStartHour * 60 + shiftStartMinute;

            // Handle night shift
            if (shiftStartMinutes > shiftEndMinutes) {
                // If check out is on the next day (00:00 to 12:00 etc)
                if (checkOutMinutes < shiftStartMinutes) {
                    // This is correctly in the 'next day' morning
                } else {
                    // Check out is still on the 'start day' evening
                    // We normalize by subtracting 24 hours or just comparing in absolute day minutes
                    shiftEndMinutes += 24 * 60;
                }

                if (checkOutMinutes < shiftStartMinutes) {
                    checkOutMinutes += 24 * 60;
                }
            }

            if (checkOutMinutes < shiftEndMinutes) {
                results.earlyGoing = true;
                results.minutesEarly = shiftEndMinutes - checkOutMinutes;
            }
        }

        results.message = results.late ? `Late by ${results.minutesLate} minutes.` : "On time.";
        if (results.earlyGoing) results.message += ` Early going by ${results.minutesEarly} minutes.`;

        return results;

    } catch (error) {
        // console.error("Error validating attendance against shift:", error);
        return {
            valid: true,
            error: true,
            message: "Attendance recorded (shift validation error)"
        };
    }
};

// ─── GEO-FENCING HELPERS ────────────────────────────────────────────────────

// resolvePhotoRequired / determineAttendanceMode / resolvePunchMode now live in
// utils/attendancePolicy.js (imported above). They were moved out so the login
// controllers can resolve the same policy without importing this controller, and
// so all three axes resolve off ONE set of designation/department/org reads —
// call resolveAttendancePolicy() directly when you need more than one of them.

// ─── PUNCH-MODE OVERRIDE (HR/Admin manual marking) ──────────────────────────
//
// A Biometric-only employee cannot punch from the app. HR/Admin manual marking is
// held to the same rule so the setting means something — otherwise "Biometric only"
// would be advisory. But a dead device must never strand a whole department with no
// remedy, so the block is liftable by ATTENDANCE_OVERRIDE_PUNCH_MODE.
//
// `req.userPermissions === undefined` means the caller came through the LEGACY-ROLE
// branch of authorizeOrRole() (Admin / HR-HR / HR-Admin / HR-Manager / Manager), which
// short-circuits before the permission middleware populates the array. Those roles keep
// the override — matching the documented idiom in Deputation.controller.js — so this
// change cannot lock out an existing HR user. Only a caller who actually went through
// the granular RBAC path is required to hold the key.
const canOverridePunchMode = (req) =>
    !!req.AdminId ||
    req.userPermissions === undefined ||
    req.userPermissions.includes("ATTENDANCE_OVERRIDE_PUNCH_MODE");

/**
 * Gate a punch against the employee's resolved channel.
 * Returns null when the punch may proceed, or a { status, message } to return.
 */
const checkPunchChannel = (punchMode, { isManualEntry, req }) => {
    if (isAppPunchAllowed(punchMode)) return null;

    if (!isManualEntry) {
        return { status: 403, message: APP_PUNCH_BLOCKED_MESSAGE };
    }
    if (!canOverridePunchMode(req)) {
        return {
            status: 403,
            message: "This employee is set to Biometric-only attendance. " +
                "The ATTENDANCE_OVERRIDE_PUNCH_MODE permission is required to mark them manually."
        };
    }
    return null;
};

const PUNCH_MODE_BULK_SKIP_MESSAGE =
    "Biometric-only attendance — ATTENDANCE_OVERRIDE_PUNCH_MODE is required to mark this employee manually.";

// Bulk manual marking honours the same Biometric-only rule as the single-employee
// endpoints. Resolved ONCE per employee and returned as a Set of blocked ids, so a
// 30-day range costs one resolution per employee rather than one per employee PER DAY.
// Returns an empty Set (no work at all) when the caller holds the override.
const resolveBlockedPunchModeIDs = async (employees, req) => {
    if (canOverridePunchMode(req)) return new Set();
    const blocked = new Set();
    await Promise.all(employees.map(async (emp) => {
        if (!isAppPunchAllowed(await resolvePunchMode(emp))) blocked.add(emp._id.toString());
    }));
    return blocked;
};

const employeeDisplayName = (emp) => `${emp.firstname} ${emp.lastname || ''}`.trim();

// ─── SELFIE POLICY (mobile/web pre-flight) ──────────────────────────────────
// GET /api/v1/attendance/selfie-policy  (VerifyEmployeeToken)
// Returns the RESOLVED selfie policy for the logged-in employee so the client can
// decide, BEFORE the user acts, whether to: force the camera, show a "submit selfie?"
// Yes/No prompt (optional), or hard-require it (mandatory).
//
//   selfieSource : "camera" | "any"   → capture policy (camera-only vs allow gallery)
//   checkIn      : "mandatory" | "optional"   → selfie needed to check in?
//   checkOut     : "mandatory" | "optional"   → selfie needed to check out?
//   visitReport  : "mandatory" | "optional"   → selfie needed for a self-initiated visit report?
//                  (a selected client zone with visitConfig.photoRequired="mandatory" can still
//                   escalate an "optional" to required at submit time — client should re-check per zone)
export const HandleGetSelfiePolicy = async (req, res) => {
    try {
        const employee = await Employee.findById(req.EMid)
            .select("designation department organizationID attendanceModeOverride punchModeOverride");
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });

        // One pass resolves attendanceMode, punchMode and photoRequired off the same
        // designation/department/org reads.
        const { attendanceMode, punchMode, photoRequired: checkInRequired, org } =
            await resolveAttendancePolicy(employee);
        const aCfg = org?.attendanceConfig || {};
        const vCfg = org?.visitReportConfig || {};

        const checkOutRequired = !!aCfg.requirePhotoOnCheckout && checkInRequired;

        // Also served at login, but a logged-in session would otherwise keep whatever anchor
        // it cached when the token was issued — including one from before a deputation began.
        // Clients should prefer this over the login copy for the "at office / away from
        // office" indicator.
        const geo = await resolveAttendanceGeoContext(employee);

        res.status(200).json({
            success: true,
            data: {
                attendanceMode,
                // The office this employee's distance is measured from — the HOST office while
                // a deputation with attendanceOwner:'host' is in force, not their employer's.
                office: {
                    organizationID: geo.organizationID,
                    organizationName: geo.organizationName,
                    location: geo.location,
                    maxDistanceMeters: geo.attendanceConfig?.maxDistanceMeters ?? null,
                    allowRemote: geo.attendanceConfig?.allowRemote ?? null,
                    isDeputed: geo.isDeputed,
                },
                // Punch channel — clients MUST hide the Check-In/Check-Out button when
                // this is "Biometric". The check-in endpoint enforces it regardless.
                punchMode,
                canPunchFromApp: isAppPunchAllowed(punchMode),
                selfieSource: aCfg.selfieSource || "camera",
                checkIn: checkInRequired ? "mandatory" : "optional",
                checkOut: checkOutRequired ? "mandatory" : "optional",
                visitReport: vCfg.selfieRequired === "mandatory" ? "mandatory" : "optional",
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

const calculateDistanceStatus = async (organizationID, userLocation, ip = null, targetClientLocationID = null, designationID = null, departmentID = null) => {
    try {
        let lat1, lng1, maxDistance, targetName;

        // If checking in against a specific Client Location (Field Mode)
        if (targetClientLocationID) {
            const clientLoc = await ClientLocation.findById(targetClientLocationID);
            if (!clientLoc) return { distance: null, status: 'Unknown', message: "Target Client Location not found" };

            lat1 = parseFloat(clientLoc.location.lat);
            lng1 = parseFloat(clientLoc.location.lng);

            // Radius priority: Designation override → Department override → Base
            maxDistance = resolveEffectiveRadius(clientLoc, designationID, departmentID);

            targetName = clientLoc.name;
        } else {
            // Default Office Check-in (using cache)
            const org = await Organization.getCachedById(organizationID);
            if (!org || !org.location?.lat) return { distance: null, status: 'Unknown' };
            
            lat1 = parseFloat(org.location.lat);
            lng1 = parseFloat(org.location.lng);
            maxDistance = org.attendanceConfig?.maxDistanceMeters || 500;
            targetName = org.name;
        }

        let lat2, lng2;
        if (userLocation) {
            const parts = userLocation.split(',').map(coord => parseFloat(coord.trim()));
            if (parts.length >= 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
                lat2 = parts[0];
                lng2 = parts[1];
            }
        }
        
        if ((lat2 === undefined || lng2 === undefined) && ip) {
            const ipLocation = await fetchLocationByIP(ip);
            if (ipLocation) {
                lat2 = ipLocation.lat;
                lng2 = ipLocation.lng;
            }
        }

        if (lat2 === undefined || lng2 === undefined || isNaN(lat2) || isNaN(lng2)) return { distance: null, status: 'Unknown' };

        const distance = calculateDistance(lat1, lng1, lat2, lng2); // meters

        let status = 'Unknown';
        if (distance <= maxDistance) {
            status = 'On-site';
        } else if (!isNaN(distance)) {
            status = 'Remote'; // Or "Off-site" / "Flagged"
        }

        const roundedDistance = Math.round(distance * 100) / 100;
        return { 
            distance: isNaN(roundedDistance) ? null : roundedDistance, 
            status, 
            lat: lat2, 
            lng: lng2, 
            targetName, 
            maxDistance 
        };
    } catch (error) {
        // console.error("Error in calculateDistanceStatus:", error);
        return { distance: null, status: 'Unknown' };
    }
};

// Helper to parse location from request body (Mobile App vs Swagger)
const parseLocationData = (body) => {
    let location = body.location;
    let locationName = body.locationName || body.checkOutLocationName || body.address || body.placeName || null;
    let lat = body.latitude;
    let lng = body.longitude;

    // If mobile sends lat/lng separately, prioritize constructing a clean "lat,lng" string for logic
    if (lat && lng) {
        // If the provided location string is complex (e.g. contains address in parens),
        // save the original as locationName before overwriting with the clean lat,lng string.
        if (location && location.includes('(') && !locationName) {
            locationName = location; // Preserve human-readable name
        }
        location = `${lat}, ${lng}`;
    }
    // If mobile sends location string as "lat, lng" but we have no separate coords
    else if (location && !lat && !lng) {
        // Try to extract coords if it's a simple "lat, lng" string
        // If it's complex like "lat, lng (Address)", we try to extract the first part
        const originalLocation = location; // Save before overwriting
        const cleanLoc = location.split('(')[0].trim();
        if (cleanLoc.includes(',')) {
             const parts = cleanLoc.split(',').map(s => parseFloat(s.trim()));
             if (parts.length >= 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
                 lat = parts[0];
                 lng = parts[1];
                 // Update location to clean version for consistency in DB/Calculations
                 location = `${lat}, ${lng}`;
                 // If original had address part, use it as locationName if missing
                 if (originalLocation.includes('(') && !locationName) {
                     locationName = originalLocation;
                 }
             }
        }
    }
    
    return { location, locationName, lat, lng };
};

// ─────────────────────────────────────────────────────────────────────────────
// SHARED BULK/SINGLE CORES
// These exist so the bulk handlers never re-implement the single handler's logic.
// Each core mutates/saves the DB but NEVER touches `res` — the HTTP handler owns
// the response shape. Single = call once; bulk = call in a loop.
// ─────────────────────────────────────────────────────────────────────────────

// Derive a manual check-in/out timestamp from optional date+time strings.
//  - single / bulk single-date: resolveManualTime(date, time, targetDate)
//      date+time → set time on targetDate; date only → new Date(date); neither → now
//  - bulk range: resolveManualTime(null, time, normalizedDate, fallbackHour)
//      time → set on normalizedDate; no time → fallbackHour on normalizedDate
const resolveManualTime = (date, time, baseDate, fallbackHour = null) => {
    if (time && baseDate) {
        const [hours, minutes] = time.split(':');
        const t = new Date(baseDate);
        t.setHours(parseInt(hours), parseInt(minutes), 0, 0);
        return t;
    }
    if (date) return new Date(date);
    if (fallbackHour !== null && baseDate) {
        const t = new Date(baseDate);
        t.setHours(fallbackHour, 0, 0, 0);
        return t;
    }
    return new Date();
};

// Append a pipe-delimited remark to doc.remarks. Single source of truth for the
// `remarks = (remarks ? remarks + " | " : "") + text` pattern repeated across handlers.
const appendRemark = (doc, text) => {
    if (!text) return;
    doc.remarks = (doc.remarks ? doc.remarks + " | " : "") + text;
};

// Audit-log dates are written DD/MM/YYYY, the house format — a log line is read by a human,
// so it must not fall back to an ISO or locale-dependent rendering.
const fmtLogDate = (d) => {
    const x = new Date(d);
    if (Number.isNaN(x.getTime())) return "—";
    const p = (n) => String(n).padStart(2, "0");
    return `${p(x.getUTCDate())}/${p(x.getUTCMonth() + 1)}/${x.getUTCFullYear()}`;
};

// Mark an attendance record as pending approval (creates the sub-doc if missing).
// A record a human reviewer already decided (approvedBy set, via HandleApproveAttendance) must
// NOT be silently reset back to Pending by a later routine punch on the same day (a checkout, a
// break-return check-in, ...) — that would wipe out an explicit Approve/Reject decision without
// anyone being told, and re-surface an already-actioned item in the Approval Inbox forever. Only
// the never-reviewed state (approvedBy unset — whether currently defaulted 'Approved' or already
// 'Pending') is eligible to be (re)flagged.
const markApprovalPending = (attendance) => {
    if (attendance.approvalDetails?.approvedBy) return;
    if (!attendance.approvalDetails) attendance.approvalDetails = {};
    attendance.approvalDetails.status = 'Pending';
};

// Flip approvalDetails.status to 'Pending' when the org's WorkingHours config requires approval.
// Shared by single + bulk check-in/out so the approval rule lives in exactly one place.
const applyApprovalGate = (attendance, workingHoursConfig) => {
    if (workingHoursConfig && workingHoursConfig.attendanceApprovalEnabled) {
        markApprovalPending(attendance);
    }
};

// Validate a checkout against the current open log. Returns an error message, or null when valid.
// Shared by single HandleCheckOut + the bulk check-out core.
const checkOutLogError = (lastLog, checkOutTime) => {
    if (lastLog.checkOut) return "User is already checked out or no active check-in found.";
    if (checkOutTime < new Date(lastLog.checkIn)) return "Check-out time cannot be before check-in time.";
    return null;
};

// Upsert an Attendance doc and append a check-in logEntry. Single source of truth for the
// find-or-create + push-log + remark + approval persistence used by BOTH single HandleCheckIn
// and the bulk check-in core. NOTE: the Attendance model defaults approvalDetails.status to
// 'Approved', so a requiresApproval:false create is behaviour-identical to the legacy bulk path.
const saveCheckInLog = async (employee, normalizedDate, existingAttendance, logEntry, { remark = null, requiresApproval = false, weeklyOffOverride = null } = {}) => {
    let attendance = existingAttendance;
    if (attendance) {
        attendance.logs.push(logEntry);
        appendRemark(attendance, remark);
        if (requiresApproval) markApprovalPending(attendance);
    } else {
        attendance = new Attendance({
            employee: employee._id,
            date: normalizedDate,
            organizationID: employee.organizationID,
            remarks: remark || "",
            logs: [logEntry],
            approvalDetails: { status: requiresApproval ? 'Pending' : 'Approved' }
        });
    }
    // Tag as CW (Comp Week-off worked) when checking in on a Weekly Off / Org Off —
    // never clobber an override HR/Manager already set on this record for another reason.
    if (weeklyOffOverride && !attendance.overrideStatus) {
        attendance.overrideStatus = 'CW';
        attendance.overrideDetails = {
            reason: weeklyOffOverride.reason,
            markedBy: weeklyOffOverride.markedBy,
            markedByID: weeklyOffOverride.markedByID,
            markedAt: new Date(),
        };
    }
    await attendance.save();
    return attendance;
};

// Returns { skip:true, message } when the date is a Weekly-Off / Holiday / approved-Leave
// for this employee, else { skip:false }. (Logic was previously only in the Range handlers.)
// `holidayIndex` is an optional pre-built index (see utils/holidayResolver.js). Bulk
// callers build ONE for their whole employee set and pass it in; without it this
// helper resolves per employee, which inside a 300-employee loop is 300× the queries.
const checkNonWorkingDaySkip = async (employee, normalizedDate, holidayIndex = null) => {
    const isWeeklyOff = await isWeeklyOffByConfig(normalizedDate, employee.organizationID, employee);
    if (isWeeklyOff) return { skip: true, message: "Weekly Off" };

    // Per-employee, not per-org: a Sales employee may be working on a day HR is closed.
    // Returns the holiday doc covering that day on the employee's OWN calendar
    // (mandatory or optional — the exact-date findOne this replaced did not filter on
    // isOptional either, so which days count as a skip is unchanged).
    const holiday = holidayIndex
        ? holidayIndex.holidayOn(employee._id, normalizedDate)
        : await isHolidayForEmployee(employee, normalizedDate);
    if (holiday) return { skip: true, message: `Holiday: ${holiday.name}` };

    // Deputation-aware: the policy comes from `leavePolicyOrgID`, which is the employee's
    // own org unless a deputation moves it (utils/leaveStatus.js).
    const leave = await Leave.findOne({
        employee: employee._id,
        startdate: { $lte: normalizedDate },
        enddate: { $gte: normalizedDate },
        status: { $in: await getOnLeaveStatusesForEmployee(employee, normalizedDate) }
    });
    if (leave) return { skip: true, message: `On Approved Leave (${leave.durationType})` };

    return { skip: false };
};

// Manual check-in core shared by HandleBulkCheckIn + HandleBulkRangeCheckIn.
// Returns { status:'success'|'failed'|'skipped', message, employeeName, attendance? }.
const performManualCheckIn = async (employee, normalizedDate, checkInTime, opts = {}) => {
    const {
        location = null,
        device = "Manual Bulk",
        remark = null,
        markedBy,
        enforceShift = true,
        skipNonWorking = false,
        // Legacy bulk check-in did NOT gate on approval (records defaulted to 'Approved').
        // Default false preserves that; pass true to opt a caller into the approval workflow.
        applyApproval = false,
        // Geo-auto-attendance overrides (all optional — defaults reproduce the exact legacy
        // bulk-check-in log shape so existing callers are unaffected).
        isManual = true,
        checkInSource = 'Manual',
        checkInStatus = "On-site",
        checkInDistance = null,
        clientLocationID = null,
        visitPhoto = null,
        verificationStatus = 'None',
        // Biometric / cross-org overrides — defaults null keep the existing bulk/geo shape.
        locationName = null,
        sourceOrganizationID = null,
        // Pre-built holiday index from a bulk caller — avoids re-resolving the
        // employee's calendar once per employee inside the loop.
        holidayIndex = null,
    } = opts;
    const employeeName = `${employee.firstname} ${employee.lastname}`;

    if (skipNonWorking) {
        const nw = await checkNonWorkingDaySkip(employee, normalizedDate, holidayIndex);
        if (nw.skip) return { status: 'skipped', message: nw.message, employeeName };
    }

    let weeklyOffWorked = false;
    if (enforceShift) {
        const shiftValidation = await validateAttendanceAgainstShift(
            employee._id, normalizedDate, checkInTime, employee.organizationID, null, employee
        );
        if (!shiftValidation.valid) return { status: 'failed', message: shiftValidation.message, employeeName };
        weeklyOffWorked = !!shiftValidation.weeklyOffWorked;
    }

    const existing = await Attendance.findOne({ employee: employee._id, date: normalizedDate });
    if (existing && existing.logs.length > 0) {
        const lastLog = existing.logs[existing.logs.length - 1];
        if (!lastLog.checkOut) return { status: 'failed', message: "Already checked in", employeeName };
    }

    let requiresApproval = false;
    if (applyApproval) {
        const workingHoursConfig = await WorkingHours.getActiveConfig(employee.organizationID);
        requiresApproval = !!(workingHoursConfig && workingHoursConfig.attendanceApprovalEnabled);
    }

    const logEntry = {
        checkIn: checkInTime,
        checkOut: null,
        location: location || null,
        locationName: locationName || null,
        device,
        isManual,
        checkInSource,
        markedBy,
        checkInStatus,
        checkInDistance,
        clientLocationID,
        visitPhoto: await storeImageIfInline(visitPhoto, { category: 'selfies', subpath: String(employee._id) }),
        verificationStatus,
        sourceOrganizationID: sourceOrganizationID || null,
    };

    const attendance = await saveCheckInLog(employee, normalizedDate, existing, logEntry, {
        remark,
        requiresApproval,
        weeklyOffOverride: weeklyOffWorked ? {
            reason: `Weekly Off / Organization Off worked (marked by ${markedBy || 'System'})`,
            markedBy: markedBy || 'System',
            markedByID: employee._id,
        } : null
    });
    return { status: 'success', message: "Checked in", employeeName, attendance };
};

// Manual check-out core shared by HandleBulkCheckOut + HandleBulkRangeCheckOut.
// applyApproval flips approvalDetails.status to 'Pending' when the org requires approval
// (parity with single HandleCheckOut). Returns the same shape as performManualCheckIn.
const performManualCheckOut = async (employee, normalizedDate, checkOutTime, opts = {}) => {
    const {
        location = null,
        remark = null,
        markedBy,
        skipNonWorking = false,
        applyApproval = true,
        // Geo-auto-attendance overrides — defaults reproduce the exact legacy bulk-checkout shape.
        isManual = true,
        checkOutSource = 'Manual',
        checkOutStatus = null,
        checkOutDistance = null,
        checkOutLocationName = null,
        checkOutDevice = null,
        // Biometric override — face image captured at the device on check-out.
        checkOutPhoto = null,
        holidayIndex = null,
    } = opts;
    const employeeName = `${employee.firstname} ${employee.lastname}`;

    if (skipNonWorking) {
        const nw = await checkNonWorkingDaySkip(employee, normalizedDate, holidayIndex);
        if (nw.skip) return { status: 'skipped', message: nw.message, employeeName };
    }

    const attendance = await Attendance.findOne({ employee: employee._id, date: normalizedDate });
    if (!attendance || attendance.logs.length === 0) {
        return { status: 'failed', message: "No attendance record found", employeeName };
    }

    const lastLogIdx = attendance.logs.length - 1;
    const lastLog = attendance.logs[lastLogIdx];
    const coError = checkOutLogError(lastLog, checkOutTime);
    if (coError) return { status: 'failed', message: coError, employeeName };

    attendance.logs[lastLogIdx].checkOut = checkOutTime;
    attendance.logs[lastLogIdx].checkOutLocation = location || null;
    attendance.logs[lastLogIdx].checkOutLocationName = checkOutLocationName;
    attendance.logs[lastLogIdx].checkOutDevice = checkOutDevice;
    attendance.logs[lastLogIdx].isManual = isManual;
    attendance.logs[lastLogIdx].checkOutSource = checkOutSource;
    attendance.logs[lastLogIdx].markedBy = markedBy;
    if (checkOutStatus) attendance.logs[lastLogIdx].checkOutStatus = checkOutStatus;
    if (checkOutDistance !== null) attendance.logs[lastLogIdx].checkOutDistance = checkOutDistance;
    if (checkOutPhoto) attendance.logs[lastLogIdx].checkOutPhoto = await storeImageIfInline(checkOutPhoto, { category: 'selfies', subpath: String(employee._id) });
    appendRemark(attendance, remark);

    if (applyApproval) {
        const workingHoursConfig = await WorkingHours.getActiveConfig(employee.organizationID);
        applyApprovalGate(attendance, workingHoursConfig);
    }

    attendance.markModified('logs');
    await attendance.save();
    return { status: 'success', message: "Checked out", employeeName, attendance };
};

// ─── GEO-FENCE AUTO ATTENDANCE ──────────────────────────────────────────────

// Is `when` within the employee's effective working window right now?
// Shift (if org.shiftsEnabled) takes priority; else falls back to the org's
// WorkingHours.dayStartTime/dayEndTime. No definable window at all → don't block
// (can't gate on a policy that doesn't exist). Any lookup failure → fail CLOSED
// (false) since this only guards an automated action, never a manual one.
export const isWithinWorkingHours = async (employee, organizationID, when = new Date()) => {
    try {
        const nowMinutes = when.getHours() * 60 + when.getMinutes();
        const org = await Organization.getCachedById(organizationID);

        if (getModuleToggle(org, 'shiftsEnabled', { legacyPath: 'shiftsEnabled' })) {
            const shift = await getEmployeeShiftForDate(employee._id, when);
            if (!shift) return false;
            if (shift.daysOfWeek && !shift.daysOfWeek.includes(when.getDay())) return false;

            const [startH, startM] = shift.startTime.split(':').map(Number);
            const [endH, endM] = shift.endTime.split(':').map(Number);
            const startMinutes = startH * 60 + startM;
            let endMinutes = endH * 60 + endM;
            let adjustedNow = nowMinutes;
            if (endMinutes < startMinutes) { // night shift crossing midnight
                endMinutes += 24 * 60;
                if (adjustedNow < startMinutes) adjustedNow += 24 * 60;
            }
            return adjustedNow >= startMinutes && adjustedNow <= endMinutes;
        }

        const workingHoursConfig = await WorkingHours.getActiveConfig(organizationID);
        if (!workingHoursConfig?.dayStartTime || !workingHoursConfig?.dayEndTime) return true;

        const [startH, startM] = workingHoursConfig.dayStartTime.split(':').map(Number);
        const [endH, endM] = workingHoursConfig.dayEndTime.split(':').map(Number);
        const startMinutes = startH * 60 + startM;
        const endMinutes = endH * 60 + endM;
        return nowMinutes >= startMinutes && nowMinutes <= endMinutes;
    } catch (error) {
        return false;
    }
};

// Entry point for geofence-triggered auto attendance — called from utils/geofenceAlerts.js
// once a zone entry/exit has been confirmed stable for the dwell period (never on a single
// raw ping). Reuses the exact same persistence core (performManualCheckIn/performManualCheckOut)
// as the bulk-import paths — no duplicated attendance-writing logic. Never throws to the caller;
// always resolves to a result object so a misfire here can't take down the ping/socket handler.
export const HandleGeoAutoAttendance = async ({ employeeID, clientLocationID = null, clientLocationName = null, lat = null, lng = null, action }) => {
    try {
        const employee = await Employee.findById(employeeID);
        if (!employee || employee.status !== 'Active') return { ok: false, reason: 'employee-inactive-or-missing' };
        if (!employee.liveTrackingEnabled) return { ok: false, reason: 'tracking-disabled' };

        const now = new Date();
        // Same resolution as the self check-in/check-out endpoints above — a deputed employee
        // (attendanceOwner:'host') must be geofenced and gated against the HOST org, not home.
        const { attendanceOrgID: effectiveOrgID } = await resolveAssignment(employee, now);

        const org = await Organization.getCachedById(effectiveOrgID);
        if (!org?.attendanceConfig?.geoAutoAttendanceEnabled) return { ok: false, reason: 'feature-disabled' };

        const { attendanceMode, punchMode } = await resolveAttendancePolicy(employee);
        if (attendanceMode !== 'Field') return { ok: false, reason: 'not-field-mode' };
        // A Biometric-only employee punches at the device — a geofence crossing must not
        // fabricate a punch they were required to make in person.
        if (!isAppPunchAllowed(punchMode)) return { ok: false, reason: 'biometric-only-punch-mode' };

        if (!(await isWithinWorkingHours(employee, effectiveOrgID, now))) {
            return { ok: false, reason: 'outside-working-hours' };
        }

        const normalizedDate = normalizeDate(now);
        const nonWorking = await checkNonWorkingDaySkip(employee, normalizedDate);
        if (nonWorking.skip) return { ok: false, reason: nonWorking.message };

        const location = (lat && lng) ? `${lat}, ${lng}` : null;
        const mode = org.attendanceConfig.geoAutoAttendanceMode || 'CheckInAndOut';

        if (action === 'check-in') {
            const existing = await Attendance.findOne({ employee: employee._id, date: normalizedDate });
            if (existing?.logs?.length) {
                const lastLog = existing.logs[existing.logs.length - 1];
                if (!lastLog.checkOut) return { ok: false, reason: 'already-checked-in' };
            }

            const distResult = await calculateDistanceStatus(
                effectiveOrgID, location, null, clientLocationID, employee.designation, employee.department
            );

            const result = await performManualCheckIn(employee, normalizedDate, now, {
                location, device: 'Geo-Auto', markedBy: 'System',
                isManual: false, checkInSource: 'GeoAuto',
                checkInStatus: distResult.status, checkInDistance: distResult.distance,
                clientLocationID,
                // No selfie is possible from a background trigger — if the org also requires a
                // photo, land this as Pending-Manual instead of silently Auto-Verified.
                verificationStatus: org?.attendanceConfig?.photoRequired ? 'Pending-Manual' : 'Auto-Verified',
                applyApproval: true,
            });
            return { ok: result.status === 'success', reason: result.message, attendance: result.attendance };
        }

        if (action === 'check-out') {
            if (mode === 'CheckInOnly') return { ok: false, reason: 'auto-checkout-disabled' };

            const attendance = await Attendance.findOne({ employee: employee._id, date: normalizedDate });
            if (!attendance?.logs?.length) return { ok: false, reason: 'no-open-session' };
            const lastLog = attendance.logs[attendance.logs.length - 1];
            if (lastLog.checkOut) return { ok: false, reason: 'already-checked-out' };

            const result = await performManualCheckOut(employee, normalizedDate, now, {
                location, markedBy: 'System',
                isManual: false, checkOutSource: 'GeoAuto',
            });
            return { ok: result.status === 'success', reason: result.message, attendance: result.attendance };
        }

        return { ok: false, reason: 'unknown-action' };
    } catch (error) {
        console.error('[Attendance] HandleGeoAutoAttendance error:', error.message);
        return { ok: false, reason: 'error' };
    }
};

// ─── BIOMETRIC DEVICE ATTENDANCE ────────────────────────────────────────────
//
// Entry point for a physical biometric-machine punch (fingerprint/face). Called by the
// ingest layer in controllers/Biometric.controller.js once a device event has been
// authenticated and the punching employee resolved (including the cross-org group case).
// Reuses the exact same persistence core (performManualCheckIn/performManualCheckOut) as the
// bulk-import and geo-auto paths — zero duplicated attendance-writing logic. Never throws;
// always resolves to a result object so a malformed punch can't take down the ingest loop.
//
// `deviceOrgID` is the org that OWNS the device (where the punch physically happened). It may
// differ from the employee's home org for a traveling group employee — in that case we record
// `sourceOrganizationID` on the log so reporting can see the punch site, while the attendance
// doc itself still belongs to the employee's home org (via performManualCheckIn).
export const HandleBiometricPunch = async ({
    employeeID, deviceOrgID, deviceLabel = 'Biometric', deviceLocation = null,
    deviceLocationName = null, punchTime = null, direction = null, facePhoto = null,
}) => {
    try {
        const employee = await Employee.findById(employeeID);
        if (!employee || employee.status !== 'Active') return { ok: false, reason: 'employee-inactive-or-missing' };

        const deviceOrg = await Organization.getCachedById(deviceOrgID);
        const bio = deviceOrg?.biometricConfig;
        if (!bio?.enabled) return { ok: false, reason: 'feature-disabled' };

        // PUNCH CHANNEL GATE — symmetric with the app side. An employee resolved to "App"
        // records attendance in the app only, so a device punch for them is rejected rather
        // than written. The refusal is returned (not thrown) so the ingest loop keeps
        // processing the rest of the batch, and the reason is logged for the device owner.
        const punchMode = await resolvePunchMode(employee);
        if (!isBiometricPunchAllowed(punchMode)) {
            console.warn(`[Attendance] biometric punch rejected for employee ${employeeID} — punchMode=${punchMode} (app-only)`);
            return { ok: false, reason: 'app-only-punch-mode' };
        }

        // Device timestamps are naive wall-clock (no zone) — interpret them in the DEVICE org's
        // timezone so a UTC server doesn't shift every punch. Gateways sending zoned ISO are trusted.
        const when = parsePunchTime(punchTime, deviceOrg.timezone);
        if (!when || isNaN(when.getTime())) return { ok: false, reason: 'invalid-time' };

        // Working-hours gate is opt-in for biometric (most setups want every punch recorded).
        if (bio.enforceWorkingHours && !(await isWithinWorkingHours(employee, employee.organizationID, when))) {
            return { ok: false, reason: 'outside-working-hours' };
        }

        const normalizedDate = normalizeDate(when);
        const nonWorking = await checkNonWorkingDaySkip(employee, normalizedDate);
        if (nonWorking.skip) return { ok: false, reason: nonWorking.message };

        // Cross-org group punch → tag the punch site (else null = punched at own org).
        const crossOrg = deviceOrgID?.toString() !== employee.organizationID?.toString();
        const sourceOrganizationID = crossOrg ? deviceOrgID : null;

        const existing = await Attendance.findOne({ employee: employee._id, date: normalizedDate });
        const lastLog = existing?.logs?.length ? existing.logs[existing.logs.length - 1] : null;
        const hasOpenSession = lastLog && !lastLog.checkOut;

        // Idempotency: a gateway/device may re-send the same batch (retry, or offline buffer
        // re-upload). If ANY log this day already has a check-in OR check-out at this exact instant
        // (±2s tolerance for sub-second jitter), this punch was already recorded — drop it. This is
        // stronger than the dedupe window below, which only compares against the LAST event.
        const IDEMPOTENCY_MS = 2000;
        const whenMs = when.getTime();
        const alreadyRecorded = (existing?.logs || []).some(l =>
            (l.checkIn && Math.abs(new Date(l.checkIn).getTime() - whenMs) <= IDEMPOTENCY_MS) ||
            (l.checkOut && Math.abs(new Date(l.checkOut).getTime() - whenMs) <= IDEMPOTENCY_MS)
        );
        if (alreadyRecorded) return { ok: false, reason: 'already-recorded' };

        // De-dupe: ignore any punch within `dedupeSeconds` of the last recorded event (device
        // double-tap, or an accidental second tap that auto-pair would otherwise read as a checkout).
        const dedupeMs = (bio.dedupeSeconds ?? 60) * 1000;
        if (dedupeMs > 0 && lastLog) {
            const lastEventTime = lastLog.checkOut ? new Date(lastLog.checkOut) : new Date(lastLog.checkIn);
            if (Math.abs(when - lastEventTime) < dedupeMs) return { ok: false, reason: 'duplicate-punch' };
        }

        // Direction: honour an explicit in/out from the device, else auto-pair against the session.
        const action = direction === 'in' ? 'check-in'
            : direction === 'out' ? 'check-out'
                : (hasOpenSession ? 'check-out' : 'check-in');

        const faceIgnored = bio.faceCapture === 'off';
        const faceRequired = bio.faceCapture === 'required';
        const photo = faceIgnored ? null : (facePhoto || null);

        if (action === 'check-in') {
            if (hasOpenSession) return { ok: false, reason: 'already-checked-in' };
            const result = await performManualCheckIn(employee, normalizedDate, when, {
                location: deviceLocation, locationName: deviceLocationName,
                device: deviceLabel, markedBy: 'System', isManual: false,
                checkInSource: 'Biometric', checkInStatus: 'On-site',
                visitPhoto: photo,
                verificationStatus: (faceRequired && !photo) ? 'Pending-Manual' : 'Auto-Verified',
                sourceOrganizationID, applyApproval: true,
                // A hardware time-clock is the source of truth — record the actual punch even if it
                // falls outside the shift/grace window. The optional enforceWorkingHours gate above
                // (checked before we get here) is the only working-hours restriction for biometric.
                enforceShift: false,
            });
            return { ok: result.status === 'success', reason: result.message, attendance: result.attendance };
        }

        // check-out
        if ((bio.punchMode || 'CheckInAndOut') === 'CheckInOnly') return { ok: false, reason: 'checkout-disabled' };
        if (!hasOpenSession) return { ok: false, reason: 'no-open-session' };
        const result = await performManualCheckOut(employee, normalizedDate, when, {
            location: deviceLocation, checkOutLocationName: deviceLocationName,
            checkOutDevice: deviceLabel, markedBy: 'System', isManual: false,
            checkOutSource: 'Biometric', checkOutStatus: 'On-site',
            checkOutPhoto: photo,
        });
        return { ok: result.status === 'success', reason: result.message, attendance: result.attendance };
    } catch (error) {
        console.error('[Attendance] HandleBiometricPunch error:', error.message);
        return { ok: false, reason: 'error' };
    }
};

// Base computed attendance status (Present/Half Day/Absent/Incomplete/Check-In/Check-Out/No Check-In).
// Shared by HandleGetAttendanceByEmployee + HandleGetAllAttendance read paths.
// Override-precedence + CW/CO/holiday adornment stays in the callers (it needs more context).
const computeBaseStatus = (record, filoData, totalHours, thresholds) => {
    const { stdHours, checkOutGrace, thresholdPresent, thresholdHalfDay } = thresholds;
    if (filoData.hasActiveSession) {
        const recordDate = new Date(record.date); recordDate.setHours(0, 0, 0, 0);
        const todayMidnight = new Date(); todayMidnight.setHours(0, 0, 0, 0);
        return recordDate < todayMidnight ? "Incomplete" : "Check-In";
    }
    if (filoData.firstCheckIn && filoData.lastCheckOut) {
        let rawHoursWorked = (new Date(filoData.lastCheckOut) - new Date(filoData.firstCheckIn)) / (1000 * 60 * 60);
        if (rawHoursWorked < 0) rawHoursWorked += 24; // cross-midnight shift
        const hoursWorked = Math.min(rawHoursWorked + checkOutGrace, stdHours);
        if (hoursWorked >= thresholdPresent) return "Present";
        if (hoursWorked >= thresholdHalfDay) return "Half Day";
        return "Absent";
    }
    if (totalHours > 0) return "Check-Out";
    return "No Check-In";
};

// Single source of truth for valid override statuses (single + bulk).
const VALID_OVERRIDE_STATUSES = ['Present', 'Absent', 'Half Day', 'Leave-Adjust', 'WFH', 'OD', 'CW', 'CO', 'None', 'Clear', null];

// Override-application core shared by HandleOverrideAttendanceStatus + HandleBulkOverrideAttendanceStatus.
// Assumes `employee` is already fetched + authorized by the caller.
// actor = { markedBy, markedByID, createdByModel }. Throws Error on validation failure.
// Returns { attendance, autoCreatedLeave, oldOverrideStatus, oldReason, targetDate, overrideStatus }.
export const applyAttendanceOverride = async (employee, date, input, actor, req) => {
    const { overrideStatus, reason, linkedLeaveID, halfDayPart, forceDeductible } = input;
    const employeeID = employee._id;
    const { markedBy, markedByID, createdByModel } = actor;

    if (overrideStatus === 'Half Day' && halfDayPart && !['First Half', 'Second Half'].includes(halfDayPart)) {
        throw new Error("halfDayPart must be 'First Half' or 'Second Half'");
    }

    const targetDate = normalizeDate(date);
    const isClearing = overrideStatus === 'None' || overrideStatus === 'Clear' || overrideStatus === null;

    if (overrideStatus === 'Leave-Adjust' && linkedLeaveID) {
        const leave = await Leave.findOne({ _id: linkedLeaveID, employee: employeeID });
        if (!leave) throw new Error("Linked leave record not found for this employee");
    }

    let autoCreatedLeave = null;
    let attendance = await Attendance.findOne({ employee: employeeID, date: targetDate });
    let reconciliationNote = null;

    if (isClearing) {
        // REVERSAL: clearing an override that had a linked leave restores balance + deletes leave
        const linkedLeaveIDToReverse = attendance?.overrideDetails?.linkedLeaveID;
        if (linkedLeaveIDToReverse) {
            const leaveToReverse = await Leave.findById(linkedLeaveIDToReverse);
            if (leaveToReverse) {
                const daysToRestore = (leaveToReverse.isHalfDay || leaveToReverse.durationType === 'Half Day') ? 0.5 : 1.0;
                let balanceEntry = employee.leaveBalance.find(b => b.leaveType.toString() === leaveToReverse.leaveType.toString());
                if (balanceEntry) {
                    balanceEntry.balance += daysToRestore;
                    balanceEntry.taken = Math.max(0, (balanceEntry.taken || 0) - daysToRestore);
                }
                employee.leaverequest = employee.leaverequest.filter(id => id.toString() !== leaveToReverse._id.toString());
                await Promise.all([
                    employee.save(),
                    Leave.findByIdAndDelete(leaveToReverse._id)
                ]);
            }
        }

        // REVERSAL: clearing an override that auto-approved a WFH/OD request (via the
        // reconciliation below) re-opens it as Pending rather than deleting it — unlike the
        // auto-created Half-Day leave above, this request was submitted by the employee, not
        // created for the override, so it isn't ours to delete; a human still needs to decide.
        const linkedWfhOdIDToReverse = attendance?.overrideDetails?.linkedWFHODRequestID;
        if (linkedWfhOdIDToReverse) {
            const { modifiedCount } = await WFHODRequest.updateOne(
                { _id: linkedWfhOdIDToReverse, status: 'Approved' },
                { $set: { status: 'Pending', approvedBy: null, approvedByType: null, approvedByName: '', approvedAt: null, remark: 'Re-opened: linked attendance override was cleared' } }
            );
            if (modifiedCount) reconciliationNote = 'linked WFH/OD request re-opened as Pending';
        }

        // REVERSAL: same for a Comp-Off request auto-approved via the override — also reverse
        // the balance credit (mirrors HandleEmployeeCancelCompOffRequest's own reversal math).
        const linkedCompOffIDToReverse = attendance?.overrideDetails?.linkedCompOffRequestID;
        if (linkedCompOffIDToReverse) {
            const compOffToReverse = await CompOffRequest.findOne({ _id: linkedCompOffIDToReverse, status: 'Approved' });
            if (compOffToReverse) {
                if (compOffToReverse.policyApplied !== 'Pay') {
                    await Employee.findByIdAndUpdate(employeeID, { $inc: { compOffBalance: -compOffToReverse.compOffDays } });
                }
                if (attendance.overrideDetails?.compOffRequestAutoCreated) {
                    // This request didn't exist before the override created it — no employee
                    // ever asked for it, so it isn't a real pending request to reopen; remove it.
                    await CompOffRequest.findByIdAndDelete(compOffToReverse._id);
                    reconciliationNote = [reconciliationNote, 'auto-created Comp-Off request removed'].filter(Boolean).join('; ');
                } else {
                    compOffToReverse.status = 'Pending';
                    compOffToReverse.approvedBy = undefined;
                    compOffToReverse.approvedByType = undefined;
                    compOffToReverse.approvedByName = '';
                    compOffToReverse.expiryDate = null;
                    compOffToReverse.remark = 'Re-opened: linked attendance override was cleared';
                    await compOffToReverse.save();
                    reconciliationNote = [reconciliationNote, 'linked Comp-Off request re-opened as Pending'].filter(Boolean).join('; ');
                }
            }
        }

        // REVERSAL: a direct compOffBalance debit applied by a "Comp-Off Leave" (CO) override
        // that had no backing request/leave record — restore the balance it consumed.
        const compOffAdjustmentToReverse = attendance?.overrideDetails?.compOffAdjustment;
        if (compOffAdjustmentToReverse) {
            await Employee.findByIdAndUpdate(employeeID, { $inc: { compOffBalance: -compOffAdjustmentToReverse } });
            reconciliationNote = [reconciliationNote, 'Comp-Off balance adjustment reversed'].filter(Boolean).join('; ');
        }
    }

    if (overrideStatus === 'Half Day' && !isClearing && linkedLeaveID) {
        // Caller (frontend) already created/approved — or approved an existing pending —
        // half-day Leave and told us which one via linkedLeaveID. Use it as-is: searching
        // for/auto-creating another one here would double the leave entries and the balance
        // deduction, and silently swap in a different leave type than the one actually picked.
        const leave = await Leave.findOne({ _id: linkedLeaveID, employee: employeeID });
        if (!leave) throw new Error("Linked leave record not found for this employee");
        autoCreatedLeave = leave;
    } else if (overrideStatus === 'Half Day' && !isClearing && !forceDeductible) {
        // No leave already resolved by the caller — link an existing pending half-day leave,
        // else auto-create an approved-balance half-day leave. Skipped entirely when
        // forceDeductible is set: that means the caller explicitly chose a pure LWP
        // deduction (e.g. "Confirm Deductible Half Day") and an available balance elsewhere
        // must not be silently consumed instead.
        const existingPendingLeave = await Leave.findOne({
            employee: employeeID,
            status: 'Pending',
            isHalfDay: true,
            startdate: { $lte: targetDate },
            enddate: { $gte: targetDate }
        });

        if (existingPendingLeave) {
            autoCreatedLeave = existingPendingLeave;
        } else {
            const ancestorOrgIDs = await fetchAncestorOrganizationIds(employee.organizationID);
            const allowedOrgIDs = [employee.organizationID, ...ancestorOrgIDs];
            const leaveTypes = await LeaveType.find({
                $or: [{ organizationID: { $in: allowedOrgIDs } }, { isSystemDefault: true }],
                isActive: true,
                isPaid: { $ne: false }
            });

            let selectedType = null;
            for (const lt of leaveTypes) {
                const balanceEntry = employee.leaveBalance.find(b => b.leaveType.toString() === lt._id.toString());
                const currentBalance = balanceEntry ? balanceEntry.balance : (lt.maxDays || 0);
                if (currentBalance >= 0.5) { selectedType = lt; break; }
            }

            if (selectedType) {
                const newLeave = await Leave.create({
                    employee: employeeID,
                    startdate: targetDate,
                    enddate: targetDate,
                    title: "Half Day Leave",
                    reason: reason || "Auto-created during Half Day attendance override",
                    leaveType: selectedType._id,
                    status: 'Pending',
                    isHalfDay: true,
                    durationType: 'Half Day',
                    halfDaySession: halfDayPart === 'Second Half' ? 'Second Half' : 'First Half',
                    organizationID: employee.organizationID,
                    remark: "[Auto-Created via Attendance Override]"
                });

                let balanceEntry = employee.leaveBalance.find(b => b.leaveType.toString() === selectedType._id.toString());
                if (!balanceEntry) {
                    employee.leaveBalance.push({ leaveType: selectedType._id, balance: selectedType.maxDays || 0, taken: 0 });
                    balanceEntry = employee.leaveBalance[employee.leaveBalance.length - 1];
                }
                balanceEntry.balance -= 0.5;
                balanceEntry.taken = (balanceEntry.taken || 0) + 0.5;
                employee.leaverequest.push(newLeave._id);
                await employee.save();
                autoCreatedLeave = newLeave;
            }
        }
    }

    // Reconcile any Pending WFH/OD or Comp-Off request sitting on this exact day — without
    // this, a manual override leaves that request stuck "Pending" forever in a separate
    // approval queue even though the calendar already shows the day resolved another way,
    // and an approval landing later would silently clobber this override. A status matching
    // the request's type approves it (with the same side-effects the real approval endpoint
    // has — balance credit, expiry — so the two paths never diverge); anything else rejects
    // it as superseded. Never touched while clearing an override.
    let linkedWFHODRequestID = null;
    let linkedCompOffRequestID = null;
    let compOffRequestAutoCreated = false;
    let compOffAdjustment = null;
    if (!isClearing) {
        // req.user is never set by VerifyHRorAdminToken (the middleware on this route) — it
        // only carries req.HRid/req.EMid/req.Role — so a `req.user?.firstname` fallback here
        // would always be undefined and fall through to a role string like "HR-HR" instead of
        // a real name. Look it up directly (mirrors WFHODRequest/CompOffRequest's own approval
        // handlers) so a request approved via this reconciliation shows the same kind of name
        // an approval through their own real endpoints would.
        let approverName = markedBy;
        if (req.AdminId) {
            approverName = 'System Admin';
            const admin = await Admin.findById(req.AdminId).select("firstname lastname");
            if (admin) approverName = `${admin.firstname} ${admin.lastname || ""}`.trim();
        } else if (req.HRid) {
            const hr = await HumanResources.findById(req.HRid).select("firstname lastname");
            if (hr) approverName = `${hr.firstname} ${hr.lastname || ""}`.trim();
        } else if (req.EMid) {
            const mgr = await Employee.findById(req.EMid).select("firstname lastname");
            if (mgr) approverName = `${mgr.firstname} ${mgr.lastname || ""}`.trim();
        }

        // WorkingHours.attendanceApprovalType 'Manager-Only' blocks HR from actioning these
        // requests via their own real approval endpoints (RegularizationRequest.controller.js,
        // WFHODRequest.controller.js, CompOffRequest.controller.js) — an HR override must not
        // become a side door around that. Admin and Manager callers are unaffected (Manager
        // callers only ever reach here for their own primary subordinates already).
        let hrBlockedByManagerOnly = false;
        if (req.HRid) {
            const orgWH = await WorkingHours.getActiveConfig(employee.organizationID);
            hrBlockedByManagerOnly = orgWH?.attendanceApprovalType === 'Manager-Only';
        }

        const pendingWfhOd = await WFHODRequest.findOne({ employee: employeeID, date: targetDate, status: 'Pending' });
        if (pendingWfhOd && hrBlockedByManagerOnly) {
            reconciliationNote = `a Pending ${pendingWfhOd.requestType} request exists for this day but requires the employee's manager to action it (Manager-Only mode) — left untouched`;
        } else if (pendingWfhOd) {
            if (overrideStatus === pendingWfhOd.requestType) {
                pendingWfhOd.status = 'Approved';
                pendingWfhOd.approvedBy = markedByID;
                pendingWfhOd.approvedByType = createdByModel;
                pendingWfhOd.approvedByName = approverName;
                pendingWfhOd.approvedAt = new Date();
                await pendingWfhOd.save();
                linkedWFHODRequestID = pendingWfhOd._id;
                reconciliationNote = `${pendingWfhOd.requestType} request approved`;
            } else {
                pendingWfhOd.status = 'Rejected';
                pendingWfhOd.remark = `Superseded by manual attendance override to "${overrideStatus}"`;
                await pendingWfhOd.save();
                reconciliationNote = `${pendingWfhOd.requestType} request auto-rejected (superseded)`;
            }
        }

        const pendingCompOff = await CompOffRequest.findOne({ employee: employeeID, workedDate: targetDate, status: 'Pending' });
        if (pendingCompOff && hrBlockedByManagerOnly) {
            reconciliationNote = [reconciliationNote, "a Pending Comp-Off request exists for this day but requires the employee's manager to action it (Manager-Only mode) — left untouched"].filter(Boolean).join('; ');
        } else if (pendingCompOff) {
            if (overrideStatus === 'CW') {
                // Mirrors HandleUpdateCompOffStatus's approval side-effects exactly.
                const compOffWH = await WorkingHours.getActiveConfig(employee.organizationID);
                const validityDays = compOffWH?.compOffValidityDays ?? 90;
                const expiryDate = new Date(pendingCompOff.workedDate);
                expiryDate.setDate(expiryDate.getDate() + validityDays);
                const policy = pendingCompOff.dayType === 'Weekly-Off'
                    ? (compOffWH?.weeklyOffWorkPolicy ?? 'Comp-Off')
                    : (compOffWH?.holidayWorkPolicy ?? 'Comp-Off');

                pendingCompOff.status = 'Approved';
                pendingCompOff.approvedBy = markedByID;
                pendingCompOff.approvedByType = createdByModel;
                pendingCompOff.approvedByName = approverName;
                pendingCompOff.expiryDate = expiryDate;
                pendingCompOff.isExpired = false;
                pendingCompOff.policyApplied = policy;
                await pendingCompOff.save();

                if (policy !== 'Pay') {
                    await Employee.findByIdAndUpdate(employeeID, { $inc: { compOffBalance: pendingCompOff.compOffDays } });
                }
                linkedCompOffRequestID = pendingCompOff._id;
                reconciliationNote = [reconciliationNote, 'Comp-Off request approved'].filter(Boolean).join('; ');
            } else {
                pendingCompOff.status = 'Rejected';
                pendingCompOff.remark = `Superseded by manual attendance override to "${overrideStatus}"`;
                await pendingCompOff.save();
                reconciliationNote = [reconciliationNote, 'Comp-Off request auto-rejected (superseded)'].filter(Boolean).join('; ');
            }
        } else if (overrideStatus === 'CW' && hrBlockedByManagerOnly) {
            // Same Manager-Only guard as the pending-request branch above — crediting a fresh
            // Comp-Off is still "granting attendance-approval-gated balance", so an HR override
            // must not become a side door around it. Admin/Manager callers are unaffected.
            reconciliationNote = [reconciliationNote, "Comp-Off balance not credited — this organization is set to Manager-Only attendance approval; the employee's manager must submit/approve a Comp-Off request for this day"].filter(Boolean).join('; ');
        } else if (overrideStatus === 'CW') {
            // No Comp-Off request exists for this day at all — the HR/Manager is directly
            // asserting "worked a comp-off-eligible day" via the override, so create + approve
            // one ourselves rather than leaving the attendance status CW with no balance
            // credited anywhere (previously the case whenever the employee hadn't already
            // filed a request). Guard against the unique {employee, workedDate} index by
            // checking for ANY existing request first, not just a Pending one.
            const anyExistingCompOff = await CompOffRequest.findOne({ employee: employeeID, workedDate: targetDate });
            if (anyExistingCompOff) {
                reconciliationNote = [reconciliationNote, `a Comp-Off request already exists for this day (status: ${anyExistingCompOff.status}) — balance not modified`].filter(Boolean).join('; ');
            } else {
                const compOffWH = await WorkingHours.getActiveConfig(employee.organizationID);
                const validityDays = compOffWH?.compOffValidityDays ?? 90;
                const isHoliday = await isHolidayForEmployee(employee, targetDate);
                const isWeeklyOffDay = !isHoliday && await isWeeklyOffByConfig(targetDate, employee.organizationID, employee);
                const dayType = isHoliday ? 'Holiday' : (isWeeklyOffDay ? 'Weekly-Off' : 'Overtime');
                const policy = dayType === 'Weekly-Off'
                    ? (compOffWH?.weeklyOffWorkPolicy ?? 'Comp-Off')
                    : (compOffWH?.holidayWorkPolicy ?? 'Comp-Off');
                const expiryDate = new Date(targetDate);
                expiryDate.setDate(expiryDate.getDate() + validityDays);

                const newCompOff = await CompOffRequest.create({
                    employee: employeeID,
                    workedDate: targetDate,
                    dayType,
                    compOffDays: 1.0,
                    organizationID: employee.organizationID,
                    status: 'Approved',
                    approvedBy: markedByID,
                    approvedByType: createdByModel,
                    approvedByName: approverName,
                    expiryDate,
                    isExpired: false,
                    policyApplied: policy,
                    remark: 'Auto-created via Attendance Override (Comp-Off Worked)'
                });

                if (policy !== 'Pay') {
                    await Employee.findByIdAndUpdate(employeeID, { $inc: { compOffBalance: newCompOff.compOffDays } });
                }
                linkedCompOffRequestID = newCompOff._id;
                compOffRequestAutoCreated = true;
                reconciliationNote = [reconciliationNote, 'Comp-Off credited for this day'].filter(Boolean).join('; ');
            }
        } else if (overrideStatus === 'CO') {
            // Comp-Off LEAVE — redeeming existing balance, not earning it. Unlike a normal
            // Comp-Off-type Leave application there's no request/leave record to create here;
            // debit the scalar balance directly and record the delta so Clear Override can
            // restore it (see the compOffAdjustment reversal above). Conditional atomic update
            // (mirrors SalaryCalculation.controller.js's compOff debit) so two concurrent
            // overrides can't both pass a balance check and drive it negative.
            const debited = await Employee.updateOne(
                { _id: employeeID, compOffBalance: { $gte: 1.0 } },
                { $inc: { compOffBalance: -1.0 } }
            );
            if (debited.matchedCount === 0) {
                const current = await Employee.findById(employeeID).select('compOffBalance');
                throw new Error(`Insufficient Comp-Off balance to mark as Comp-Off Leave. Available: ${current?.compOffBalance || 0} day(s).`);
            }
            compOffAdjustment = -1.0;
            reconciliationNote = [reconciliationNote, 'Comp-Off balance debited for this day'].filter(Boolean).join('; ');
        }
    }

    const overrideData = {
        overrideStatus: isClearing ? null : (autoCreatedLeave ? 'Leave-Adjust' : overrideStatus),
        overrideDetails: {
            reason: isClearing ? null : (reason || null),
            markedBy: isClearing ? null : markedBy,
            markedByID: isClearing ? null : markedByID,
            markedAt: isClearing ? null : new Date(),
            linkedLeaveID: isClearing ? null : (autoCreatedLeave ? autoCreatedLeave._id : (linkedLeaveID || null)),
            linkedWFHODRequestID: isClearing ? null : linkedWFHODRequestID,
            linkedCompOffRequestID: isClearing ? null : linkedCompOffRequestID,
            compOffRequestAutoCreated: isClearing ? false : compOffRequestAutoCreated,
            compOffAdjustment: isClearing ? null : compOffAdjustment,
            halfDayPart: (overrideStatus === 'Half Day' && !isClearing) ? (halfDayPart || (autoCreatedLeave?.halfDaySession) || null) : null
        }
    };

    const oldOverrideStatus = attendance?.overrideStatus || null;
    const oldReason = attendance?.overrideDetails?.reason || null;

    if (attendance) {
        attendance.overrideStatus = overrideData.overrideStatus;
        attendance.overrideDetails = overrideData.overrideDetails;
        if (reason) appendRemark(attendance, `[Override: ${reason}]`);
        if (autoCreatedLeave) appendRemark(attendance, `[Auto-Leave Linked: ${autoCreatedLeave._id}]`);
        await attendance.save();
    } else {
        attendance = await Attendance.create({
            employee: employeeID,
            date: targetDate,
            organizationID: employee.organizationID,
            logs: [],
            remarks: reason ? `[Override: ${reason}]` : (autoCreatedLeave ? `[Auto-Leave Linked]` : ""),
            approvalDetails: { status: 'Approved' },
            ...overrideData
        });
    }

    logAction(req, "OVERRIDE", "Attendance", attendance._id, "Attendance",
        { overrideStatus: oldOverrideStatus, reason: oldReason },
        { overrideStatus: overrideData.overrideStatus, reason: reason || null },
        `Attendance override for ${fmtLogDate(targetDate)} → ${overrideData.overrideStatus || 'Cleared'}${autoCreatedLeave ? ' (Linked to Leave)' : ''} by ${actor?.markedBy || 'system'}`);

    // Arrear trigger: if the correction affects a locked salary month
    try {
        await checkAndCreateArrear({
            employeeID,
            organizationID: employee.organizationID,
            month: targetDate.getMonth() + 1,
            year: targetDate.getFullYear(),
            reasonType: 'ATTENDANCE_CORRECTED',
            reason: `Attendance override on ${targetDate.toISOString().split('T')[0]} → ${overrideData.overrideStatus || 'Cleared'}`,
            createdBy: markedByID,
            createdByModel
        });
    } catch (_) {}

    return { attendance, autoCreatedLeave, oldOverrideStatus, oldReason, targetDate, overrideStatus: overrideData.overrideStatus, reconciliationNote };
};

export const HandleCheckIn = async (req, res) => {
    try {
        let employeeID = req.EMid || req.body.employeeID;
        let isManualEntry = !!(req.HRid || req.AdminId);
        let markedByStr = (req.HRid || req.AdminId) ? (req.Role || (req.AdminId ? "Admin" : "HR")) : null;

        if (req.body.employeeID && req.body.employeeID !== req.EMid && (req.HRid || req.AdminId || req.Role === "Manager")) {
            employeeID = req.body.employeeID;
            isManualEntry = true;
            markedByStr = req.Role;
        } else if (req.HRid || req.AdminId) {
            isManualEntry = true;
            markedByStr = req.Role || (req.AdminId ? "Admin" : "HR");
            employeeID = req.body.employeeID || employeeID;
        } else {
            employeeID = req.EMid;
            isManualEntry = false;
            markedByStr = null;
        }
        const { device, date, time, remark, clientLocationID } = req.body;
        let { visitPhoto } = req.body;

        // PARSE LOCATION FROM BODY
        let { location, locationName, lat, lng } = parseLocationData(req.body);

        if (!employeeID) {
            return res.status(400).json({ success: false, message: "Employee ID is required" });
        }

        const orgAuthQuery = await getOrgAuthQuery(req);
        // PERF: compute targetDate synchronously, then fetch Employee + Attendance in parallel

        // Self check-in must resolve the caller's OWN record regardless of org-scope grants —
        // an HR/Manager PermissionAssignment with excludeOwnOrgFromScope (meant to hide an
        // unrelated org's LIST/REPORT screens) must never also block the employee's own
        // self-service check-in. Manual entries (HR/Admin/Manager marking someone else) still
        // go through orgAuthQuery as before.
        const targetDate = date ? normalizeDate(new Date(date)) : normalizeDate(new Date());

        const [employee, existingAttendance] = await Promise.all([
            Employee.findOne(isManualEntry ? { _id: employeeID, ...orgAuthQuery } : { _id: employeeID }),
            Attendance.findOne({ employee: employeeID, date: targetDate })
        ]);

        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" });
        }

        // Phase 2 (§3, §5.2a): the ATTENDANCE axis, asked at the check-in's own day rather
        // than the whole month — a deputation starting mid-month no longer governs check-ins
        // before it started.
        const { attendanceOrgID: effectiveOrgID } = await resolveAssignment(employee, targetDate);

        // Block relieved/inactive employees from self check-in
        if (!isManualEntry && employee.status === 'Inactive') {
            return res.status(403).json({ success: false, message: "Your account is inactive. Please contact HR." });
        }

        // Resolve BOTH axes (+ the selfie requirement) in one pass.
        const { attendanceMode, punchMode, photoRequired } = await resolveAttendancePolicy(employee);

        // PUNCH CHANNEL GATE — a Biometric-only employee must punch at the device.
        // Enforced here and not just in the UI: hiding the button is cosmetic, the
        // endpoint is what actually stops a crafted request.
        const channelError = checkPunchChannel(punchMode, { isManualEntry, req });
        if (channelError) {
            return res.status(channelError.status).json({
                success: false,
                message: channelError.message,
                punchMode
            });
        }

        // Resolve clientLocationID for Field Mode
        let resolvedClientLocationID = clientLocationID || null;

        if (attendanceMode === 'Field') {
            if (!resolvedClientLocationID) {
                // Auto-detect nearest zone from employee's GPS
                if (lat && lng) {
                    // Include ancestor org IDs — employees can check into parent-org client sites
                    const ancestorIDs = await fetchAncestorOrganizationIds(effectiveOrgID);
                    const orgScope = [effectiveOrgID, ...ancestorIDs];
                    const locQuery = { organizationID: { $in: orgScope }, isActive: true };
                    // Restrict to allowed locations if assigned
                    if (employee.allowedLocationIDs?.length > 0) {
                        locQuery._id = { $in: employee.allowedLocationIDs };
                    }
                    const allLocs = await ClientLocation.find(locQuery);
                    let best = null, bestDist = Infinity;
                    for (const loc of allLocs) {
                        const d = calculateDistance(
                            parseFloat(lat), parseFloat(lng),
                            parseFloat(loc.location.lat), parseFloat(loc.location.lng)
                        );
                        // Radius priority: Designation → Department → Base
                        let radius = loc.radiusMeters || 200;
                        let radiusSet = false;
                        if (employee.designation && loc.radiusOverrideByDesignation?.length > 0) {
                            const ov = loc.radiusOverrideByDesignation.find(
                                r => r.designationID?.toString() === employee.designation.toString()
                            );
                            if (ov) { radius = ov.radiusMeters; radiusSet = true; }
                        }
                        if (!radiusSet && employee.department && loc.radiusOverrideByDepartment?.length > 0) {
                            const ov = loc.radiusOverrideByDepartment.find(
                                r => r.departmentID?.toString() === employee.department.toString()
                            );
                            if (ov) radius = ov.radiusMeters;
                        }
                        if (d <= radius && d < bestDist) {
                            bestDist = d;
                            best = loc;
                        }
                    }
                    if (best) {
                        resolvedClientLocationID = best._id;
                    } else {
                        return res.status(400).json({ success: false, message: "You are not within any assigned geo-fence zone. Please move closer to your work location." });
                    }
                } else {
                    return res.status(400).json({ success: false, message: "Location (GPS) is required for Field Attendance." });
                }
            } else {
                // Manual clientLocationID provided — validate it is in allowed list if restriction exists
                if (employee.allowedLocationIDs?.length > 0) {
                    const isAllowed = employee.allowedLocationIDs.some(
                        id => id.toString() === resolvedClientLocationID.toString()
                    );
                    if (!isAllowed) {
                        return res.status(403).json({ success: false, message: "This location is not in your allowed geo-fence list." });
                    }
                }
            }
        }

        // Determine check-in time
        const checkInTime = resolveManualTime(date, time, targetDate);

        // PERF: Fetch WorkingHours once — reused for approval check (avoids a 2nd call inside validateAttendanceAgainstShift)
        const workingHoursConfig = await WorkingHours.getActiveConfig(effectiveOrgID);
        const requiresApproval = workingHoursConfig && workingHoursConfig.attendanceApprovalEnabled;

        // Validate Shift
        const shiftValidation = await validateAttendanceAgainstShift(
            employeeID,
            targetDate,
            checkInTime,
            effectiveOrgID,
            null,
            employee
        );

        if (!shiftValidation.valid) {
            return res.status(400).json({
                success: false,
                message: shiftValidation.message
            });
        }

        // Use the attendance record already fetched in parallel above
        let attendance = existingAttendance;

        // Check active session
        if (attendance && attendance.logs.length > 0) {
            const lastLog = attendance.logs[attendance.logs.length - 1];
            if (!lastLog.checkOut) {
                return res.status(400).json({ 
                    success: false, 
                    message: "You already have an active check-in. Please check out first." 
                });
            }
            
            // 1 min gap validation (Bypassed for manual attendance by HR/Admin/Manager)
            if (!isManualEntry) {
                const lastCheckOutTime = new Date(lastLog.checkOut);
                const timeDiffMinutes = (checkInTime - lastCheckOutTime) / (1000 * 60);
                if (timeDiffMinutes < 1) {
                    return res.status(400).json({ 
                        success: false, 
                        message: "Please wait at least 1 minute after check-out." 
                    });
                }
            }
        }

        // CALCULATE GEOLOCATION STATUS — pass designation + department for radius override.
        // Uses effectiveOrgID (the resolved attendance-owning org), not employee.organizationID
        // (home) directly — a deputed employee with attendanceOwner:'host' works at, and must
        // be geofenced against, the host org, same as the check-out path below already does.
        const distResult = await calculateDistanceStatus(
            effectiveOrgID,
            location,
            req.ip,
            resolvedClientLocationID,
            employee.designation,
            employee.department
        );

        // Update lat/lng from calculation if missing
        if (!lat && distResult.lat) lat = distResult.lat;
        if (!lng && distResult.lng) lng = distResult.lng;
        // If location string was missing but we have coords from IP
        if (!location && lat && lng) location = `${lat}, ${lng}`;

        // PHOTO REQUIREMENT CHECK (only for self check-ins) — `photoRequired` came from
        // the same resolveAttendancePolicy() pass above, so no second round of reads.
        if (!isManualEntry && photoRequired && !visitPhoto) {
            return res.status(400).json({ success: false, message: "A selfie/photo is required to check in." });
        }

        // Move an inline base64 selfie into blob storage; keep only the ref.
        visitPhoto = await storeImageIfInline(visitPhoto, { category: 'selfies', subpath: String(employee._id) });

        // AUTO-VERIFICATION LOGIC
        let verificationStatus = 'None';
        if (attendanceMode === 'Field') {
            if (distResult.status === 'On-site' && visitPhoto) {
                verificationStatus = 'Auto-Verified';
            } else if (distResult.status === 'Remote') {
                verificationStatus = 'Flagged'; // Too far from client
            } else {
                verificationStatus = 'Pending-Manual';
            }
        } else if (attendanceMode === 'Office') {
            if (distResult.status === 'Remote' && !employee.attendanceModeOverride) {
                const org = await Organization.getCachedById(effectiveOrgID);
                if (org && org.attendanceConfig && !org.attendanceConfig.allowRemote) {
                    return res.status(403).json({ success: false, message: "Remote check-in is disabled. You must be at the office." });
                }
            }
        }

        // Prepare new log entry (locationName from client; resolved async below if missing)
        const newLog = {
            checkIn: checkInTime,
            checkOut: null,
            location: location,
            locationName: locationName || null,
            device: device || null,
            checkInDistance: distResult.distance,
            checkInStatus: distResult.status,
            isManual: isManualEntry,
            markedBy: markedByStr,
            clientLocationID: resolvedClientLocationID || null,
            visitPhoto: visitPhoto || null,
            verificationStatus: verificationStatus
        };

        // requiresApproval already resolved from workingHoursConfig fetched above.
        // Same persistence core as the bulk check-in path (single source of truth).
        attendance = await saveCheckInLog(employee, targetDate, attendance, newLog, {
            remark,
            requiresApproval,
            weeklyOffOverride: shiftValidation.weeklyOffWorked ? {
                reason: `Weekly Off / Organization Off worked (${isManualEntry ? 'marked by ' + markedByStr : 'self check-in'})`,
                markedBy: isManualEntry ? markedByStr : 'Employee',
                markedByID: isManualEntry ? (req.HRid || req.AdminId || req.EMid) : employeeID,
            } : null
        });

        // IF FIELD VISIT -> UPDATE VISIT SCHEDULE STATUS
        // FIX: Clone targetDate before calling .setHours() to avoid mutating the shared reference
        if (resolvedClientLocationID) {
            const visitDayStart = new Date(targetDate); visitDayStart.setUTCHours(0, 0, 0, 0);
            const visitDayEnd = new Date(targetDate);   visitDayEnd.setUTCHours(23, 59, 59, 999);
            await VisitSchedule.findOneAndUpdate(
                {
                    employeeID,
                    clientLocationID: resolvedClientLocationID,
                    scheduledDate: { $gte: visitDayStart, $lte: visitDayEnd }
                },
                { 
                    status: 'Visit-Started', 
                    attendanceLogID: attendance.logs[attendance.logs.length-1]._id
                }
            );
        }

        const totalHours = calculateTotalWorkingHours(attendance.logs);
        const filoData = getFILOTimes(attendance.logs);

        // Send response immediately
        res.status(200).json({
            success: true,
            message: shiftValidation.weeklyOffWorked
                ? "Check-in recorded on your Weekly Off / Organization Off — marked as CW (Comp Week-off worked)."
                : `Check-in recorded successfully${verificationStatus === 'Flagged' ? ' (Flagged: Location mismatch)' : ''}`,
            data: {
                ...attendance.toObject(),
                totalWorkingHours: totalHours,
                checkInCount: attendance.logs.length,
                firstCheckIn: filoData.firstCheckIn,
                lastCheckOut: filoData.lastCheckOut,
                hasActiveSession: filoData.hasActiveSession,
                status: "Check-In",
                shiftValidation: shiftValidation,
                verificationStatus
            }
        });

        // PERF: Non-blocking post-save side-effects (never block the response on these)
        // 1. Resolve location name via Nominatim if not provided by client
        if (!locationName && location) {
            const logIdx = attendance.logs.length - 1;
            fetchLocationName(location).then(name => {
                if (name) {
                    Attendance.updateOne(
                        { _id: attendance._id },
                        { $set: { [`logs.${logIdx}.locationName`]: name } }
                    ).catch(() => {});
                }
            }).catch(() => {});
        }

        // 2. Update Visit Schedule status for field visits
        if (resolvedClientLocationID) {
            const visitDayStart = new Date(targetDate); visitDayStart.setUTCHours(0, 0, 0, 0);
            const visitDayEnd = new Date(targetDate);   visitDayEnd.setUTCHours(23, 59, 59, 999);
            VisitSchedule.findOneAndUpdate(
                { employeeID, clientLocationID: resolvedClientLocationID, scheduledDate: { $gte: visitDayStart, $lte: visitDayEnd } },
                { status: 'Visit-Started', attendanceLogID: attendance.logs[attendance.logs.length-1]._id }
            ).catch(() => {});
        }

    } catch (error) {
        if (error.code === 11000) {
            return res.status(400).json({ success: false, message: "Attendance record already exists for today" });
        }
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

export const HandleCheckOut = async (req, res) => {
    try {
        let employeeID = req.EMid || req.body.employeeID;
        let isManualEntry = !!(req.HRid || req.AdminId);
        let markedByStr = (req.HRid || req.AdminId) ? (req.Role || (req.AdminId ? "Admin" : "HR")) : null;

        if (req.body.employeeID && req.body.employeeID !== req.EMid && (req.HRid || req.AdminId || req.Role === "Manager")) {
            employeeID = req.body.employeeID;
            isManualEntry = true;
            markedByStr = req.Role;
        } else if (req.HRid || req.AdminId) {
            isManualEntry = true;
            markedByStr = req.Role || (req.AdminId ? "Admin" : "HR");
            employeeID = req.body.employeeID || employeeID;
        } else {
            employeeID = req.EMid;
            isManualEntry = false;
            markedByStr = null;
        }
        const { date, time, device, remark } = req.body;
        let { checkOutPhoto } = req.body;

        // PARSE LOCATION FROM BODY
        let { location, locationName, lat, lng } = parseLocationData(req.body);

        if (!employeeID) {
            return res.status(400).json({ success: false, message: "Employee ID is required" });
        }

        // PERF: Resolve orgAuthQuery + targetDate synchronously, then fire Employee + Attendance lookups in parallel
        // Self check-out must resolve the caller's OWN record regardless of org-scope grants —
        // see the matching comment in HandleCheckIn.
        const orgAuthQuery = await getOrgAuthQuery(req);
        const targetDate = date ? normalizeDate(new Date(date)) : normalizeDate(new Date());

        const [employee, attendance] = await Promise.all([
            Employee.findOne(isManualEntry ? { _id: employeeID, ...orgAuthQuery } : { _id: employeeID }),
            Attendance.findOne({ employee: employeeID, date: targetDate })
        ]);

        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" });
        }

        // Phase 2 (§3, §5.2a): attendance axis, day granularity — same as check-in above.
        const { attendanceOrgID: effectiveOrgID } = await resolveAssignment(employee, targetDate);

        // Determine check-out time
        const checkOutTime = resolveManualTime(date, time, targetDate);

        if (!attendance || attendance.logs.length === 0) {
            return res.status(404).json({ success: false, message: "No attendance record found for this date. Please check in first." });
        }

        // Find the last log
        const lastLogIdx = attendance.logs.length - 1;
        const lastLog = attendance.logs[lastLogIdx];

        const coError = checkOutLogError(lastLog, checkOutTime);
        if (coError) {
            return res.status(400).json({ success: false, message: coError });
        }

        // Resolve the punch channel + selfie requirement in one pass (nothing has been
        // mutated yet at this point, so an early return here is safe).
        const { punchMode, photoRequired, org: checkOutOrg } = await resolveAttendancePolicy(employee);

        // PUNCH CHANNEL GATE — same rule as check-in: a Biometric-only employee closes
        // the session at the device, not from the app.
        const channelError = checkPunchChannel(punchMode, { isManualEntry, req });
        if (channelError) {
            return res.status(channelError.status).json({
                success: false,
                message: channelError.message,
                punchMode
            });
        }

        // PHOTO REQUIREMENT CHECK (only for self check-outs) — independent org toggle from
        // check-in's photoRequired, since some orgs only want a closing selfie, not both.
        if (!isManualEntry
            && checkOutOrg?.attendanceConfig?.requirePhotoOnCheckout
            && photoRequired
            && !checkOutPhoto) {
            return res.status(400).json({ success: false, message: "A selfie/photo is required to check out." });
        }

        // Move an inline base64 selfie into blob storage; keep only the ref.
        checkOutPhoto = await storeImageIfInline(checkOutPhoto, { category: 'selfies', subpath: String(employee._id) });

        attendance.logs[lastLogIdx].checkOut = checkOutTime;

        // Save checkout details (locationName from client; resolved async below if missing)
        if (location) attendance.logs[lastLogIdx].checkOutLocation = location;
        if (locationName) attendance.logs[lastLogIdx].checkOutLocationName = locationName;
        if (device) attendance.logs[lastLogIdx].checkOutDevice = device;
        if (checkOutPhoto) attendance.logs[lastLogIdx].checkOutPhoto = checkOutPhoto;

        // Set manual marking info
        if (isManualEntry) {
            attendance.logs[lastLogIdx].isManual = true;
            attendance.logs[lastLogIdx].markedBy = markedByStr;
        }

        // PERF: Run distance calc + WorkingHours config in parallel
        const [distResult, workingHoursConfig] = await Promise.all([
            calculateDistanceStatus(effectiveOrgID, location, req.ip),
            WorkingHours.getActiveConfig(effectiveOrgID)
        ]);
        
        attendance.logs[lastLogIdx].checkOutDistance = distResult.distance;
        attendance.logs[lastLogIdx].checkOutStatus = distResult.status;

        // IP Fallback for checkout location coords (name resolved async below)
        let ipLocStr = null;
        if (!location && distResult.lat && distResult.lng) {
            ipLocStr = `${distResult.lat}, ${distResult.lng}`;
            attendance.logs[lastLogIdx].checkOutLocation = ipLocStr;
        }
        
        attendance.markModified('logs');
        appendRemark(attendance, remark);
        applyApprovalGate(attendance, workingHoursConfig);
        await attendance.save();

        const totalHours = calculateTotalWorkingHours(attendance.logs);
        const filoData = getFILOTimes(attendance.logs);

        // Send response immediately
        res.status(200).json({
            success: true,
            message: "Check-out recorded successfully",
            data: {
                ...attendance.toObject(),
                totalWorkingHours: totalHours,
                checkInCount: attendance.logs.length,
                firstCheckIn: filoData.firstCheckIn,
                lastCheckOut: filoData.lastCheckOut,
                hasActiveSession: filoData.hasActiveSession,
                status: "Check-Out"
            }
        });

        // PERF: Resolve missing location names non-blocking after response
        const locToResolve = !locationName ? (location || ipLocStr) : null;
        if (locToResolve) {
            fetchLocationName(locToResolve).then(name => {
                if (name) {
                    Attendance.updateOne(
                        { _id: attendance._id },
                        { $set: { [`logs.${lastLogIdx}.checkOutLocationName`]: name } }
                    ).catch(() => {});
                }
            }).catch(() => {});
        }

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Get attendance by employee and date range
export const HandleGetAttendanceByEmployee = async (req, res) => {
    try {
        // URL param wins (HR/Admin/Manager viewing someone else); fall back to
        // req.EMid only for the self-route /my-attendance, where no param is set.
        // Picking req.EMid first would override the URL param and silently
        // return the caller's own attendance for every subordinate lookup.
        const employeeID = req.params.employeeID || req.query.employeeID || req.EMid;
        const { startDate, endDate, approvalStatus } = req.query;

        if (!employeeID) {
            return res.status(400).json({ success: false, message: "Employee ID is required" });
        }

        // Manager can access their primary/matrix subordinate regardless of org.
        // HR/Admin stick to the org-scope check.
        let employee;
        if (req.Role === "Manager" && req.EMid) {
            employee = await Employee.findOne({
                _id: employeeID,
                $or: [
                    { reportingManagerIDs: req.EMid },
                    { matrixManagerIDs: req.EMid },
                    { _id: req.EMid } // manager can always view their own attendance
                ]
            });
            if (!employee) {
                // Fall back to the usual org-scope check (e.g. Manager who is also in target's org)
                const orgAuthQuery = await getOrgAuthQuery(req);
                employee = await Employee.findOne({ _id: employeeID, ...orgAuthQuery });
            }
        } else if (req.EMid && employeeID.toString() === req.EMid.toString()) {
            // Self-service /my-attendance — resolve the caller's OWN record regardless of
            // org-scope grants (e.g. an HR PermissionAssignment with excludeOwnOrgFromScope
            // must never also block viewing your own attendance history).
            employee = await Employee.findOne({ _id: employeeID });
        } else {
            const orgAuthQuery = await getOrgAuthQuery(req);
            employee = await Employee.findOne({ _id: employeeID, ...orgAuthQuery });
        }

        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" });
        }

        const query = {
            employee: employeeID
        };

        if (startDate || endDate) {
            query.date = {};
            if (startDate) {
                query.date.$gte = normalizeDate(startDate);
            }
            if (endDate) {
                const end = normalizeDate(endDate);
                end.setUTCHours(23, 59, 59, 999);
                query.date.$lte = end;
            }
        }

        if (approvalStatus) {
            query['approvalDetails.status'] = approvalStatus;
        }

        const attendanceRecords = await Attendance.find(query)
            .populate("employee", "firstname lastname email department")
            .populate({
                path: "overrideDetails.linkedLeaveID",
                populate: { path: "leaveType" }
            })
            .populate("overrideDetails.linkedWFHODRequestID", "requestType reason clientLocation status approvedByName approvedAt")
            .sort({ date: -1 });

        // Batch-resolve this employee's OWN holiday calendar for the range in one pass,
        // instead of N Holiday.findOne() calls. Per-employee now (not per-org), so an
        // employee on a department calendar sees that calendar's days here too.
        let holidayDatesSet = new Set();
        if (attendanceRecords.length > 0) {
            // Unbounded range → fall back to the widest window the records span, so the
            // index still covers every date being rendered.
            const recordDates = attendanceRecords.map(r => normalizeDate(r.date).getTime());
            const rangeFrom = startDate ? normalizeDate(startDate) : new Date(Math.min(...recordDates));
            const rangeTo = endDate ? normalizeDate(endDate) : new Date(Math.max(...recordDates));
            rangeTo.setUTCHours(23, 59, 59, 999);
            const holidayIndex = await buildHolidayIndex([employee], rangeFrom, rangeTo);
            // ALL holiday days, optional included — this set only drives the `isHoliday`
            // display flag on each row, and the query it replaces did not filter on
            // isOptional either. Using mandatory-only here would silently stop badging
            // optional holidays in the attendance list.
            holidayDatesSet = new Set(holidayIndex.stampsFor(employee._id).keys());
        }

        // Setup Working Hours for threshold calculation
        const ancestors = await fetchAncestorOrganizationIds(employee.organizationID);
        const whConfigs = await WorkingHours.find({ organizationID: { $in: [employee.organizationID, ...ancestors] }, isActive: true }).lean();
        
        let workingHoursConfig = null;
        let currentId = employee.organizationID;
        while (currentId && !workingHoursConfig) {
            workingHoursConfig = whConfigs.find(c => c.organizationID?.toString() === currentId.toString());
            if (!workingHoursConfig) {
                const org = await Organization.findById(currentId).select('parentOrganization');
                currentId = org?.parentOrganization;
            }
        }
        if (!workingHoursConfig) workingHoursConfig = {};

        const stdHours = workingHoursConfig.standardWorkingHours || 9;
        const presentPct = workingHoursConfig.thresholdPresentPct ?? 85;
        const halfDayPct = workingHoursConfig.thresholdHalfDayPct ?? 50;
        const checkOutGraceSingle = (workingHoursConfig.checkOutGraceMinutes ?? 0) / 60;

        const thresholdPresent = stdHours * (presentPct / 100);
        const thresholdHalfDay = stdHours * (halfDayPct / 100);

        // ── Tiered grace-bands pre-pass (single employee) ─────────────────────
        // Bands need the monthly free-count, so walk days ASCENDING here and stash
        // each day's band outcome by date; the main (desc-sorted) map reads it.
        const bandByDateTs = new Map();
        const orgBandCfg = resolveGraceBandConfig(workingHoursConfig, null);
        if (orgBandCfg.mode === 'Bands') {
            const bandFreeUsed = new Map();
            // Expand backwards to the cycle floor so a partial range doesn't reset
            // the free-count mid-cycle. Prefix days advance the counter only.
            let ascRecords = [...attendanceRecords];
            if (startDate) {
                const rs = normalizeDate(startDate);
                const floor = bandCycleFloor(rs);
                if (floor < rs) {
                    const prefix = await Attendance.find({
                        employee: employeeID, date: { $gte: floor, $lt: rs }
                    }).select('date logs overrideStatus organizationID').lean();
                    ascRecords = [...prefix, ...attendanceRecords];
                }
            }
            ascRecords.sort((a, b) => normalizeDate(a.date) - normalizeDate(b.date));
            for (const record of ascRecords) {
                if (record.overrideStatus) continue;
                const filo = getFILOTimes(record.logs);
                if (!filo.firstCheckIn) continue;
                const sv = await validateAttendanceAgainstShift(employeeID, record.date, filo.firstCheckIn, employee.organizationID, filo.lastCheckOut, employee);
                if (sv?.rawMinutesLate == null) continue;
                // Honour a per-shift band override when the shift declares one.
                const bandCfg = sv.shift?.lateComingMode === 'Bands' && sv.shift?.graceBands?.length
                    ? resolveGraceBandConfig(workingHoursConfig, sv.shift) : orgBandCfg;
                const cs = computeBaseStatus(record, filo, calculateTotalWorkingHours(record.logs), {
                    stdHours, checkOutGrace: checkOutGraceSingle, thresholdPresent, thresholdHalfDay
                });
                const res = resolveDayBandStatus({
                    bandCfg, rawLateByMin: sv.rawMinutesLate,
                    effectiveHoursMet: cs === 'Present', date: record.date, freeUsed: bandFreeUsed,
                });
                if (res) bandByDateTs.set(normalizeDate(record.date).getTime(), res);
            }
        }

        // Add calculated fields
        const attendanceWithCalculations = await Promise.all(attendanceRecords.map(async record => {
            const totalHours = calculateTotalWorkingHours(record.logs);
            const filoData = getFILOTimes(record.logs);

            const computedStatus = computeBaseStatus(record, filoData, totalHours, {
                stdHours, checkOutGrace: checkOutGraceSingle, thresholdPresent, thresholdHalfDay
            });

            // overrideStatus (set by Manager/HR/Admin) takes precedence over computed status
            let status = record.overrideStatus || computedStatus;

            // NEW: If override is Leave-Adjust but it's actually a Comp-Off, show as CO
            if (status === 'Leave-Adjust' && record.overrideDetails?.linkedLeaveID?.leaveType?.isCompOff) {
                status = 'CO';
            }

            // Ensure status 'CW' and 'CO' are preserved if they came from overrideStatus
            if (record.overrideStatus === 'CW' || record.overrideStatus === 'CO') {
                status = record.overrideStatus;
            }

            // Auto-assign CW when employee worked on a weekly off day and policy is Comp-Off
            if (!record.overrideStatus && computedStatus === "Present" && workingHoursConfig?.weeklyOffWorkPolicy === "Comp-Off") {
                const isWO = await isWeeklyOffByConfig(new Date(record.date), employee.organizationID, employee);
                if (isWO) status = "CW";
            }

            // Shift and Holiday status
            let late = false;
            let earlyGoing = false;
            let minutesLate = 0;
            let minutesEarly = 0;

            if (filoData.firstCheckIn) {
                // Pass the already-fetched employee object to avoid an extra DB query per record
                const shiftValidation = await validateAttendanceAgainstShift(
                    employeeID,
                    record.date,
                    filoData.firstCheckIn,
                    employee.organizationID,
                    filoData.lastCheckOut,
                    employee
                );
                if (shiftValidation.late) {
                    late = true;
                    minutesLate = shiftValidation.minutesLate;
                }
                if (shiftValidation.earlyGoing) {
                    earlyGoing = true;
                    minutesEarly = shiftValidation.minutesEarly;
                }
            }

            // Tiered grace-bands: override flat late/status with the band outcome.
            let lateBandApplied = null;
            const bandRes = bandByDateTs.get(normalizeDate(record.date).getTime());
            if (bandRes && !record.overrideStatus) {
                late = bandRes.isLate;
                minutesLate = bandRes.lateMinutes;
                status = applyBandStatusMark(status, bandRes.statusMark);
                lateBandApplied = bandRes.lateBandApplied;
            }

            // Check holiday from pre-fetched set (O(1) lookup instead of a DB call)
            const isHoliday = holidayDatesSet.has(normalizeDate(record.date).getTime());

            return {
                ...record.toObject(),
                totalWorkingHours: totalHours,
                checkInCount: record.logs.length,
                firstCheckIn: filoData.firstCheckIn,
                lastCheckOut: filoData.lastCheckOut,
                hasActiveSession: filoData.hasActiveSession,
                status,
                late,
                earlyGoing,
                minutesLate,
                minutesEarly,
                lateBandApplied,
                isHoliday
            };
        }));

        // Fetch on-leave days. Which statuses count is org-configurable (WorkingHours.leaveApprovalMode):
        // ManagerApproval → intermediate Manager/HR approvals show as L; FinalApproval → only "Approved".
        // Resolved through the employee's `leavePolicyOrgID`, so a deputed employee is judged by
        // the org that actually owns their leave policy, not the one stamped on their Leave rows.
        const leaveQuery = {
            employee: employeeID,
            status: { $in: await getOnLeaveStatusesForEmployee(employee) }
        };
        
        if (startDate || endDate) {
            const start = startDate ? new Date(startDate) : null;
            const end = endDate ? new Date(endDate) : null;
            if (start && end) {
                leaveQuery.$or = [
                    { startdate: { $gte: start, $lte: end } },
                    { enddate: { $gte: start, $lte: end } },
                    { startdate: { $lte: start }, enddate: { $gte: end } }
                ];
            } else if (start) {
                leaveQuery.$or = [
                    { enddate: { $gte: start } },
                    { startdate: { $gte: start } }
                ];
            } else if (end) {
                leaveQuery.$or = [
                    { startdate: { $lte: end } }
                ];
            }
        }

        const leaves = await Leave.find(leaveQuery).populate('leaveType').lean();

        // Process leaves into virtual attendance records
        const leaveRecords = [];
        
        // Helper to check if a date already has attendance
        const hasAttendance = (date) => {
             return attendanceWithCalculations.some(att => 
                 normalizeDate(att.date).getTime() === normalizeDate(date).getTime()
             );
        };

        leaves.forEach(leave => {
             const start = new Date(leave.startdate);
             const end = new Date(leave.enddate);
             
             // Loop through each day of the leave
             for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
                 const currentDate = new Date(d);
                 
                 // Check if date falls within requested range (if range exists)
                 if (startDate && currentDate < normalizeDate(new Date(startDate))) continue;
                 if (endDate) {
                     const endLimit = normalizeDate(new Date(endDate));
                     endLimit.setHours(23, 59, 59, 999);
                     if (currentDate > endLimit) continue;
                 }

                 // If attendance exists for this day, we prioritize attendance (worked on leave day?)
                 // OR we could show both? Typically attendance overrides leave visual or implies "Present on Leave"
                 // For now, let's only add virtual record if NO attendance exists
                 if (!hasAttendance(currentDate)) {
                     leaveRecords.push({
                         _id: "leave_" + leave._id + "_" + currentDate.getTime(),
                         date: currentDate,
                         employee: employee.toObject ? employee.toObject() : employee,
                         status: leave.leaveType?.isCompOff ? "CO" : (leave.isHalfDay ? "Half Day" : "Leave"),
                         logs: [],
                         totalWorkingHours: 0,
                         isLeave: true,
                         isHalfDay: leave.isHalfDay || false,
                         leaveDetails: {
                             reason: leave.reason,
                             type: leave.leaveType // Populated leave type object
                         }
                     });
                 }
             }
        });

        // Fetch approved WFH/OD requests for the date range
        const wfhodQuery = { employee: employeeID, status: 'Approved' };
        if (startDate || endDate) {
            wfhodQuery.date = {};
            if (startDate) wfhodQuery.date.$gte = normalizeDate(startDate);
            if (endDate) {
                const end = normalizeDate(endDate);
                end.setUTCHours(23, 59, 59, 999);
                wfhodQuery.date.$lte = end;
            }
        }
        const wfhodRequests = await WFHODRequest.find(wfhodQuery).lean();

        // Create virtual records for WFH/OD days that have no attendance record
        const wfhodRecords = [];
        for (const req of wfhodRequests) {
            const reqDate = normalizeDate(req.date);
            const hasAtt = attendanceWithCalculations.some(att =>
                normalizeDate(att.date).getTime() === reqDate.getTime()
            );
            if (!hasAtt) {
                wfhodRecords.push({
                    _id: `wfhod_${req._id}`,
                    date: req.date,
                    employee: employee.toObject ? employee.toObject() : employee,
                    status: req.requestType, // 'WFH' or 'OD'
                    logs: [],
                    totalWorkingHours: 0,
                    firstCheckIn: null,
                    lastCheckOut: null,
                    hasActiveSession: false,
                    isWFHOD: true,
                    wfhodDetails: {
                        requestType: req.requestType,
                        reason: req.reason,
                        clientLocation: req.clientLocation || "",
                        approvedByName: req.approvedByName || "",
                        approvedAt: req.approvedAt
                    }
                });
            }
        }

        // Merge and Sort
        const finalRecords = [...attendanceWithCalculations, ...leaveRecords, ...wfhodRecords].sort((a, b) =>
            new Date(b.date) - new Date(a.date)
        );

        return res.status(200).json({
            success: true,
            message: "Attendance records retrieved successfully",
            data: finalRecords
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// NEW: Get Visit Reports (for Manager Verification)
export const HandleGetVisitReports = async (req, res) => {
    try {
        const { startDate, endDate, employeeID, status, verificationStatus } = req.query;

        // Base query: Organization check
        const orgAuthQuery = await getOrgAuthQuery(req);
        let query = { ...orgAuthQuery };

        // 1. Filter by Date Range
        if (startDate || endDate) {
            query.date = {};
            if (startDate) query.date.$gte = normalizeDate(startDate);
            if (endDate) {
                const end = normalizeDate(endDate);
                end.setUTCHours(23, 59, 59, 999);
                query.date.$lte = end;
            }
        }

        // 2. Filter by Employee
        if (employeeID) {
            query.employee = employeeID;
        }

        // 3. Filter for records that HAVE visit logs
        // We only want attendance records where at least one log has a clientLocationID
        query['logs.clientLocationID'] = { $ne: null };

        // Execute Query
        const records = await Attendance.find(query)
            .populate('employee', 'firstname lastname email department')
            .populate('logs.clientLocationID', 'name address location radiusMeters') // Populate client location details
            .sort({ date: -1 });

        // Post-processing: Extract and flatten specific visit logs
        let visitLogs = [];
        
        records.forEach(record => {
            record.logs.forEach(log => {
                // Filter only visit logs
                if (log.clientLocationID) {
                    
                    // Filter by verificationStatus if provided
                    if (verificationStatus && log.verificationStatus !== verificationStatus) {
                        return;
                    }

                    visitLogs.push({
                        _id: log._id, // Log ID needed for verification update
                        attendanceID: record._id,
                        employee: record.employee,
                        date: record.date,
                        checkIn: log.checkIn,
                        checkOut: log.checkOut,
                        location: log.location, // Coordinates
                        clientLocation: log.clientLocationID, // Populated object
                        visitPhoto: log.visitPhoto,
                        checkInDistance: log.checkInDistance,
                        checkInStatus: log.checkInStatus, // On-site vs Remote
                        verificationStatus: log.verificationStatus,
                        markedBy: log.markedBy,
                        isManual: log.isManual
                    });
                }
            });
        });

        // Filter by generic statuses if needed (optional)
        
        return res.status(200).json({
            success: true,
            data: visitLogs
        });

    } catch (error) {
        // console.error("Error fetching visit reports:", error);
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// NEW: Verify Visit (Approve/Reject)
export const HandleVerifyVisit = async (req, res) => {
    try {
         const { attendanceID, logID, verificationStatus, adminComment } = req.body;

         if (!['Auto-Verified', 'Verified', 'Rejected', 'Flagged'].includes(verificationStatus)) {
             return res.status(400).json({ success: false, message: "Invalid verification status" });
         }

         const attendance = await Attendance.findById(attendanceID);
         if (!attendance) return res.status(404).json({ success: false, message: "Attendance record not found" });
         if (!(await isOrgInScope(req, attendance.organizationID))) {
             return res.status(403).json({ success: false, message: "You are not authorized to verify this attendance record." });
         }

         const logIndex = attendance.logs.findIndex(l => l._id.toString() === logID);
         if (logIndex === -1) return res.status(404).json({ success: false, message: "Visit log not found" });

         // Update Status
         attendance.logs[logIndex].verificationStatus = verificationStatus;
         if (adminComment) {
             attendance.logs[logIndex].adminComment = adminComment; // Ensure schema supports this or add logic
             // If schema doesn't have adminComment on logs, maybe append to remarks?
             // checking schema... schema wasn't explicitly updated with adminComment in logs, 
             // but Mongoose is flexible if strict:false, or we append to main remarks. 
             // Ideally we added verificationStatus, let's assume we can just update status for now.
         }

         // If Rejected, maybe mark it as 'Invalid' attendance or modify working hours? 
         // For now, just a status flag.

         await attendance.save();

         return res.status(200).json({ success: true, message: "Visit verification status updated", data: attendance.logs[logIndex] });

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};
// Mirrors the frontend's own isLateIn (pages/shared/PresentTodayPage.jsx) exactly —
// the Present-Today dashboard's tab counts (server-computed here) and its per-row
// "Late"/"On Time" badge (client-computed from the shift fields this endpoint
// returns) must agree on the SAME formula, or a row could land in one tab while
// rendering as the other. Returns null when there is no real basis to judge
// lateness (no shift AND no org default start time) — callers must treat null as
// "unknown", never silently "on time".
const computeLateForDayStatus = (checkInTime, shiftStartTime, graceMinutes = 15) => {
    if (!checkInTime) return null;
    if (typeof shiftStartTime !== 'string' || !shiftStartTime.includes(':')) return null;
    const checkIn = new Date(checkInTime);
    // Minute-granularity comparison (seconds discarded) — matches computeOrgFallbackLate /
    // validateAttendanceAgainstShift, so a punch anywhere within the grace-cutoff minute
    // itself still counts as on time; late only starts the following minute.
    const checkInMinutes = checkIn.getHours() * 60 + checkIn.getMinutes();
    const [h, m] = shiftStartTime.split(':').map(Number);
    const expectedMinutes = h * 60 + m + (Number(graceMinutes) || 0);
    return checkInMinutes > expectedMinutes;
};

// Single per-employee day classification backing the Present/Absent/Weekly-Off
// "Today" dashboards (pages/shared/{Present,Absent,WeeklyOff}TodayPage.jsx). Those
// three pages used to each pull the full employee+attendance dataset and recompute
// this client-side (see project memory on server-side pagination) — this endpoint
// does the same classification ONCE, paginated, with tab counts computed over the
// full org+search+date scoped set (not just the returned page).
//
// Precedence, matching the pages' pre-existing (frontend) logic exactly:
//   1. Has an attendance record for the date → Present (Exempt sub-flag independent
//      of whether they punched; On Time/Late only meaningful for non-exempt punches).
//   2. No record, but attendance-exempt for this date → Present (Exempt), no punch.
//   3. No record, holiday on the employee's own resolved calendar → excluded from
//      Absent/Weekly-Off (mirrors current pages, which silently drop holidays too).
//   4. No record, weekly-off (employee-specific rules win, else org hierarchy config)
//      → Weekly Off.
//   5. No record, approved leave covering the date → excluded (mirrors current pages).
//   6. Otherwise → Absent / Not Punched.
export const HandleGetDayAttendanceStatus = async (req, res) => {
    try {
        const { organizationID, view = 'present', search = '' } = req.query;
        const status = (req.query.status || 'all').toLowerCase();
        const page = parseInt(req.query.page) || 1;
        const limit = Math.min(parseInt(req.query.limit) || 50, 500);
        const targetDate = normalizeDate(req.query.date ? new Date(req.query.date) : new Date());

        if (!['present', 'absent', 'weekly-off'].includes(view)) {
            return res.status(400).json({ success: false, message: "Invalid view — expected present, absent, or weekly-off" });
        }

        // Org scope — mirrors HandleGetAllAttendance's common-case scoping (explicit
        // org → self+descendants+ancestors; otherwise the caller's own authorized tree).
        // The explicit-org branch used to apply with NO check that `organizationID` was
        // actually within the caller's own scope — any HR could page through another
        // tenant's attendance just by naming its org id in the query string.
        let orgFilter = {};
        if (organizationID && organizationID !== 'all' && mongoose.Types.ObjectId.isValid(organizationID)) {
            if (req.ORGID) {
                const allowedOrgIDs = [...(await resolveScopedOrgIds(req))];
                if (!allowedOrgIDs.includes(String(organizationID))) {
                    return res.status(403).json({ success: false, message: "You are not authorized to view attendance for that organization." });
                }
            }
            const [descendantIDs, ancestorIDs] = await Promise.all([
                fetchDescendantOrganizationIds(organizationID),
                fetchAncestorOrganizationIds(organizationID),
            ]);
            orgFilter = { organizationID: { $in: [organizationID, ...descendantIDs, ...ancestorIDs] } };
        } else {
            orgFilter = await getOrgAuthQuery(req);
        }

        const query = { ...orgFilter, status: 'Active' };

        // Phase 2 (§3): deputed-IN employees whose ATTENDANCE axis resolves to this org set.
        // `Employee.organizationID` is always the home org and never reflects a deputation, so
        // the org-scope filter above can never match a host-deputed employee on its own — same
        // reasoning, and the same real example, as HandleGetAllAttendance just above: Anshu
        // Saini's home org is Salon Basics, but she works at (and her attendance is owned by)
        // Salon India Technologies. Without this union she is invisible from Salon India's
        // Present/Absent/Weekly-Off Today — found live 2026-08-24 by the user asking exactly
        // that. Kept for the badge/host-field-fill/effective-org passes further down.
        let callerOrgSet = null;
        if (query.organizationID) {
            callerOrgSet = query.organizationID.$in || [];
            const candidateIDs = await deputedInEmployeeIDs(callerOrgSet, targetDate);
            if (candidateIDs.length > 0) {
                const resolved = await resolveAssignmentsBulk(candidateIDs, targetDate);
                const allowed = new Set(callerOrgSet.map(o => o?.toString()));
                const approvableHere = candidateIDs.filter(id => {
                    const r = resolved.get(id.toString());
                    return r?.isDeputed && allowed.has(r.attendanceOrgID?.toString());
                });
                if (approvableHere.length > 0) {
                    // Active-filter the deputed-in branch too — same reasoning as the
                    // home-org branch's `status: 'Active'` above.
                    const activeDeputed = await Employee.find({ _id: { $in: approvableHere }, status: 'Active' }).select('_id');
                    if (activeDeputed.length > 0) {
                        query.$or = [
                            { organizationID: query.organizationID },
                            { _id: { $in: activeDeputed.map(e => e._id) } },
                        ];
                        delete query.organizationID;
                    }
                }
            }
        }

        if (search) {
            const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const rx = new RegExp(escaped, 'i');
            const searchOr = [{ firstname: rx }, { lastname: rx }, { empCode: rx }];
            // The deputation union above may already occupy `query.$or` (org-scope OR
            // deputed-in) — combine via $and rather than overwrite, or a search term would
            // silently drop every deputed-in employee from the result.
            if (query.$or) {
                query.$and = [{ $or: query.$or }, { $or: searchOr }];
                delete query.$or;
            } else {
                query.$or = searchOr;
            }
        }

        // This whole build — fetch every matching employee, then classify each one
        // present/absent/weekly-off from attendance+leave+holiday+shift data — costs the
        // same regardless of the requested page size, because `view`/`status` only slice
        // the result AFTER classification (a computed property, not something Mongo can
        // skip/limit its way past). A short-TTL cache keyed by the exact resolved `query` +
        // target date means switching Present/Absent/Weekly-Off tabs or paging Next/Previous
        // (same org+date+search, different view/page) reuses one build instead of repeating
        // it. 15s is short enough that a just-completed check-in is never masked for long.
        const dayStatusCacheKey = `dayAttStatus:${JSON.stringify(query)}|${targetDate.toISOString()}`;
        let counts, presentRows, absentRows, weeklyOffRows;
        const cachedBuild = memoryCache.get(dayStatusCacheKey);
        if (cachedBuild) {
            ({ counts, presentRows, absentRows, weeklyOffRows } = cachedBuild);
        } else {
        const employees = await Employee.find(query)
            .select('firstname lastname empCode contactnumber organizationID department designation workLocation weeklyOffs weeklyOffVersions attendanceTracking attendanceTrackingVersions')
            // `workLocation` is selected above purely for buildHolidayIndex's location-scoped
            // resolution — it has a "safety net" that re-hydrates any employee missing it, but
            // that costs an extra Employee.find() round-trip we can just avoid by selecting it.
            .populate('organizationID', 'name')
            .populate('department', 'name parentDepartment')
            .populate('designation', 'name parentDesignation')
            .lean();

        // Deputed-in rows otherwise show their own (home) department/designation even when
        // blank — fill from the host-side deputation fields, same as the Employees list and
        // HandleGetAllAttendance do. Badge each row so the frontend can show WHY someone from
        // another org appears in this list (deputationBadge: 'in' | 'out' | null).
        await fillDeputedHostFields(employees);
        if (callerOrgSet) await annotateDeputationBadges(employees, callerOrgSet);

        if (!employees.length) {
            counts = { present: 0, onTime: 0, late: 0, exempt: 0, notPunched: 0, weeklyOff: 0 };
            presentRows = []; absentRows = []; weeklyOffRows = [];
            memoryCache.set(dayStatusCacheKey, { counts, presentRows, absentRows, weeklyOffRows }, 0.25);
            return res.status(200).json({
                success: true, data: [],
                pagination: { total: 0, page, limit, pages: 1 },
                counts,
            });
        }

        const empIds = employees.map(e => e._id);

        // Effective (ATTENDANCE-axis) org per employee — the org whose shift/weekly-off/day-
        // start-time policy actually governs them today. Identical to their own org for
        // everyone not currently deputed (resolveAssignment's undeputed() shape sets
        // attendanceOrgID: legalOrgID); for a deputed-in employee it's the HOST org, same
        // reasoning buildHolidayIndex already applies for holidays ("observes B's holidays,
        // not A's" — the Anshu Saini case). One query for the whole page (§5.3), not per row.
        const assignmentByEmp = await resolveAssignmentsBulk(employees, targetDate);
        const effectiveOrgIdOf = (empId) => {
            const r = assignmentByEmp.get(empId);
            return r?.attendanceOrgID ? r.attendanceOrgID.toString() : null;
        };

        const orgIdsInScope = [...new Set(employees.map(e => {
            const empId = e._id.toString();
            return effectiveOrgIdOf(empId) || (e.organizationID?._id || e.organizationID)?.toString();
        }).filter(Boolean))];

        const [attendanceRecords, orgConfigEntries, leaveRows, holidayIndex, onLeaveStatusResolver] = await Promise.all([
            Attendance.find({ employee: { $in: empIds }, date: targetDate }).select('employee logs').lean(),
            Promise.all(orgIdsInScope.map(async (id) => [id, await WorkingHours.getActiveConfig(id)])),
            Leave.find({ employee: { $in: empIds }, startdate: { $lte: targetDate }, enddate: { $gte: targetDate } })
                .select('employee status organizationID').lean(),
            buildHolidayIndex(employees, targetDate, targetDate),
            // Keyed by EMPLOYEE, not by the org on the Leave row: a deputed employee's
            // leaveApprovalMode comes from `leavePolicyOrgID`, while `Leave.organizationID`
            // stays their home org forever (utils/leaveStatus.js).
            buildOnLeaveStatusResolverForEmployees(employees, targetDate),
        ]);

        const attendanceByEmp = new Map(attendanceRecords.map(r => [r.employee?.toString(), r]));
        const orgConfigMap = new Map(orgConfigEntries);
        const onLeaveEmpIds = new Set(
            leaveRows
                .filter(l => onLeaveStatusResolver(l.employee).includes(l.status))
                .map(l => l.employee?.toString())
        );

        // Present employees need their resolved shift (cached per employee+date) for
        // shiftStartTime/late — resolve these in parallel rather than one-by-one.
        const presentEmpIds = employees
            .map(e => e._id.toString())
            .filter(id => attendanceByEmp.has(id));
        const shiftEntries = await Promise.all(
            presentEmpIds.map(async (id) => [id, await getEmployeeShiftForDate(id, targetDate)])
        );
        const shiftByEmp = new Map(shiftEntries);

        const isWeeklyOffSync = (employee, orgId) => {
            const empRules = resolveWeeklyOffsForDate(employee, targetDate);
            if (empRules?.length) return getWeeklyOffType(targetDate, empRules) === 'Full';
            const cfg = orgConfigMap.get(orgId);
            return cfg ? cfg.isWeeklyOff(targetDate) : false;
        };

        counts = { present: 0, onTime: 0, late: 0, exempt: 0, notPunched: 0, weeklyOff: 0 };
        presentRows = [];
        absentRows = [];
        weeklyOffRows = [];

        for (const emp of employees) {
            const empId = emp._id.toString();
            const orgId = effectiveOrgIdOf(empId) || (emp.organizationID?._id || emp.organizationID)?.toString();
            const orgCfg = orgConfigMap.get(orgId);
            const rec = attendanceByEmp.get(empId);
            const isExempt = isAttendanceExempt(emp, orgCfg, targetDate);
            const base = {
                _id: emp._id, firstname: emp.firstname, lastname: emp.lastname, empCode: emp.empCode,
                contactnumber: emp.contactnumber, organizationID: emp.organizationID,
                department: emp.department, designation: emp.designation,
                deputationBadge: emp.deputationBadge || null, deputationEndDate: emp.deputationEndDate || null,
            };

            if (rec) {
                const filo = getFILOTimes(rec.logs);
                const resolvedShift = shiftByEmp.get(empId);
                const shiftStartTime = resolvedShift?.startTime || orgCfg?.dayStartTime || null;
                const shiftEndTime = resolvedShift?.endTime || orgCfg?.dayEndTime || null;
                const shiftGraceMinutes = resolvedShift?.graceMinutes ?? orgCfg?.graceMinutes ?? 15;
                const late = isExempt ? null : computeLateForDayStatus(filo.firstCheckIn, shiftStartTime, shiftGraceMinutes);

                counts.present++;
                if (isExempt) counts.exempt++;
                else if (late === true) counts.late++;
                else if (late === false) counts.onTime++;

                presentRows.push({
                    ...base,
                    checkInTime: filo.firstCheckIn, checkOutTime: filo.lastCheckOut,
                    totalWorkingHours: calculateTotalWorkingHours(rec.logs),
                    shiftStartTime, shiftEndTime, shiftGraceMinutes,
                    shiftCheckOutGraceMinutes: orgCfg?.checkOutGraceMinutes ?? 0,
                    standardWorkingHours: orgCfg?.standardWorkingHours || 9,
                    isExempt, late,
                });
                continue;
            }

            if (isExempt) {
                counts.present++; counts.exempt++;
                presentRows.push({
                    ...base, checkInTime: null, checkOutTime: null, totalWorkingHours: null,
                    shiftStartTime: null, shiftEndTime: null, shiftGraceMinutes: 15, shiftCheckOutGraceMinutes: 0,
                    standardWorkingHours: orgCfg?.standardWorkingHours || 9, isExempt: true, late: null,
                });
                continue;
            }

            if (holidayIndex.holidayOn(emp._id, targetDate)) continue; // silently excluded, matches current pages

            if (isWeeklyOffSync(emp, orgId)) {
                counts.weeklyOff++;
                weeklyOffRows.push(base);
                continue;
            }

            if (onLeaveEmpIds.has(empId)) continue; // on approved leave — excluded, matches current pages

            counts.notPunched++;
            absentRows.push(base);
        }

        presentRows.sort((a, b) => new Date(b.checkInTime || 0) - new Date(a.checkInTime || 0));
        memoryCache.set(dayStatusCacheKey, { counts, presentRows, absentRows, weeklyOffRows }, 0.25);
        }

        let filtered;
        if (view === 'absent') {
            filtered = absentRows;
        } else if (view === 'weekly-off') {
            filtered = weeklyOffRows;
        } else if (status === 'on-time') {
            filtered = presentRows.filter(r => r.late === false);
        } else if (status === 'late') {
            filtered = presentRows.filter(r => r.late === true);
        } else if (status === 'exempt') {
            filtered = presentRows.filter(r => r.isExempt);
        } else {
            filtered = presentRows;
        }

        const total = filtered.length;
        const pages = Math.ceil(total / limit) || 1;
        const data = filtered.slice((page - 1) * limit, (page - 1) * limit + limit);

        return res.status(200).json({
            success: true,
            data,
            // Flat top-level pagination/counts — matches Salary.controller.js's established
            // shape (the one other server-paginated-with-aggregates endpoint in this codebase),
            // not a nested `meta` wrapper.
            pagination: { total, page, limit, pages },
            counts,
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Get all employees' attendance for admin view with filters
export const HandleGetAllAttendance = async (req, res) => {
    try {
        const { employeeID, startDate, endDate, status, approvalStatus } = req.query;

        const orgAuthQuery = await getOrgAuthQuery(req);
        const query = {};
        // Phase 2 (§3): the caller's home-org set, captured wherever it's built below, for
        // the badge annotation pass after the fetch. Left null when there's no defined org
        // scope to badge against (Admin's unscoped case, or the single-employee branch).
        let callerOrgSet = null;
        // The complete employee set the attendance query ends up scoped to — org-filtered
        // Active employees UNIONED with everyone deputed in, and narrowed to the team for a
        // Manager. Captured because the leave merge at the bottom of this handler must be
        // scoped by the SAME set: `Leave.organizationID` is the employee's home org and never
        // changes, so re-deriving the leave scope from org ids drops deputed-in rows.
        let scopedEmployeeIDs = null;

        // When querying a specific employee, skip org filter — their records may span multiple orgs (transfers).
        // Both old org and new org HR can see a transferred employee's attendance (dual access).
        if (employeeID) {
            query.employee = employeeID;
            // Verify the requester can see this employee (current org OR transfer history)
            const hasAccess = await canAccessEmployee(req, employeeID);
            if (!hasAccess) {
                return res.status(404).json({ success: false, message: "Employee not found in your organization." });
            }
        } else {
            // No specific employee — apply org scope
            Object.assign(query, orgAuthQuery);

            // Apply explicit org filter with full tree (ancestors + self + descendants)
            const qOrgID = req.query.organizationID;
            const qHrID = req.query.hrID;
            if (req.Role === 'Admin') {
                if (qHrID && qHrID !== 'all' && mongoose.Types.ObjectId.isValid(qHrID)) {
                    const hr = await HumanResources.findById(qHrID).select("organizationID");
                    if (hr?.organizationID) {
                        const hrOrgID = hr.organizationID.toString();
                        const [descendantIDs, ancestorIDs] = await Promise.all([
                            fetchDescendantOrganizationIds(hrOrgID),
                            fetchAncestorOrganizationIds(hrOrgID),
                        ]);
                        query.organizationID = { $in: [hr.organizationID, ...descendantIDs, ...ancestorIDs] };
                    }
                } else if (qOrgID && qOrgID !== 'all') {
                    const [descendantIDs, ancestorIDs] = await Promise.all([
                        fetchDescendantOrganizationIds(qOrgID),
                        fetchAncestorOrganizationIds(qOrgID),
                    ]);
                    query.organizationID = { $in: [qOrgID, ...descendantIDs, ...ancestorIDs] };
                }
            } else if (req.ORGID && qOrgID && qOrgID !== 'all') {
                // HR filtering by a specific sub-org within their authorized tree — this used
                // to trust `qOrgID` outright and replace the scoped `orgAuthQuery` filter with
                // no check it was actually in the caller's tree, letting any HR page through
                // another tenant's full attendance list by changing the query param.
                const allowedOrgIDs = [...(await resolveScopedOrgIds(req))];
                if (!allowedOrgIDs.includes(String(qOrgID))) {
                    return res.status(403).json({ success: false, message: "You are not authorized to view attendance for that organization." });
                }
                const [descendantIDs, ancestorIDs] = await Promise.all([
                    fetchDescendantOrganizationIds(qOrgID),
                    fetchAncestorOrganizationIds(qOrgID),
                ]);
                query.organizationID = { $in: [qOrgID, ...descendantIDs, ...ancestorIDs] };
            }

            // "All orgs" (Admin with no explicit org/HR filter): organizationID is left
            // unset above, which forces the Active-employee lookup below into an unindexed
            // collection scan (Employee has no standalone `status` index) and this becomes
            // a huge `employee: {$in: [...]}` on Attendance with no organizationID to use
            // the `{organizationID:1,date:1}` index. Resolving every org id in this tenant
            // DB and filtering by it is semantically a no-op (every record already belongs
            // to one of these orgs) but lets both queries use their organizationID-prefixed
            // indexes instead of scanning the whole collection. Measured ~22s → real fix for
            // the Attendance Scheduler "All org" load.
            if (req.Role === 'Admin' && !query.organizationID) {
                const allOrgIDs = await Organization.find({}).select('_id').lean();
                if (allOrgIDs.length) query.organizationID = { $in: allOrgIDs.map(o => o._id) };
            }

            // Restrict to Active employees only — mirrors HandleGetAllAttendanceForAdmin's
            // own `employeeFilter.status: 'Active'` pre-filter, which this handler never
            // had. Without it, a deactivated/terminated employee's historical attendance
            // showed up in every org-filtered or unrestricted list (found via a direct
            // old-vs-new data diff, 2026-08-13 — see API_DEDUPLICATION_PLAN.md; 2693 of
            // 28819 records in an unrestricted Admin call belonged to Inactive employees).
            // Scoped to the org filter already resolved above, if any — an unscoped Admin
            // call resolves this the same way the admin-only original did (all Active
            // employees, tenant-wide).
            const activeScopeFilter = { status: 'Active' };
            if (query.organizationID) activeScopeFilter.organizationID = query.organizationID;
            const activeEmployees = await Employee.find(activeScopeFilter).select('_id');
            scopedEmployeeIDs = activeEmployees.map(e => e._id);
            query.employee = { $in: scopedEmployeeIDs };

            // Phase 2 (§3): deputed-in employees whose ATTENDANCE axis resolves to this org
            // set. Same reasoning as HandleAllLeaves — `Attendance.organizationID` is
            // stamped with the employee's home org at creation and never changes, so a
            // deputed-in employee's records fail `organizationID ∈ orgSet` no matter how the
            // org set is built. The AND must become an OR.
            //
            // NOT gated on role. `getOrgAuthQuery` returning `{}` only means Admin sees
            // everything when it applies NO org filter — the instant Admin narrows to a
            // specific `organizationID` (exactly the Attendance Calendar's org picker), that
            // narrowing hits the same `Attendance.organizationID`-is-home-org problem HR has,
            // and skipping this for Admin silently dropped every host-deputed employee from
            // the host org's own attendance view (found 2026-08-17 auditing Anshu Saini —
            // Salon India Technologies, her deputation host, showed her as absent all month
            // because her Employee.organizationID is Salon Basics).
            //
            // `callerOrgSet` is kept (module-scope `let` below) for the badge annotation pass
            // after the fetch, further down this handler.
            if (query.organizationID) {
                callerOrgSet = query.organizationID.$in || [];
                const orgSet = callerOrgSet;
                const candidateIDs = await deputedInEmployeeIDs(orgSet);
                if (candidateIDs.length > 0) {
                    const { resolveAssignmentsBulk } = await import('../utils/assignmentResolver.js');
                    const resolved = await resolveAssignmentsBulk(candidateIDs, new Date());
                    const allowed = new Set(orgSet.map(o => o?.toString()));
                    const approvableHere = candidateIDs.filter(id => {
                        const r = resolved.get(id.toString());
                        return r?.isDeputed && allowed.has(r.attendanceOrgID?.toString());
                    });
                    if (approvableHere.length > 0) {
                        // Active-filter the deputed-in branch too — same reasoning as the
                        // home-org branch above (query.employee, already Active-only).
                        const activeDeputed = await Employee.find({ _id: { $in: approvableHere }, status: 'Active' }).select('_id');
                        if (activeDeputed.length > 0) {
                            query.$or = [
                                { organizationID: query.organizationID, employee: query.employee },
                                { employee: { $in: activeDeputed.map(e => e._id) } },
                            ];
                            scopedEmployeeIDs = [...scopedEmployeeIDs, ...activeDeputed.map(e => e._id)];
                            delete query.organizationID;
                            delete query.employee;
                        }
                    }
                }
            }
        }

        // ── Pagination (by EMPLOYEE, not by attendance row) ──────────────────────
        // At 3000+ employees this handler built every employee's whole date-range of
        // attendance + leave-merged rows in one response, unbounded — the worst-scaling
        // endpoint found in the 2026-09-18 loader/scale audit (project memory). Narrowing
        // the already-resolved, already-authorized `scopedEmployeeIDs` set leaves every
        // org-scope / deputation-union rule above untouched, and the leave-merge /
        // grace-band logic below untouched too — it simply runs over fewer employees.
        // Two ways a caller narrows it (mutually exclusive, employeeIDs wins):
        //   - `employeeIDs` (comma-separated): the calendar-grid page (AttendanceSchedulerPage)
        //     already paginates its own employee roster fetch — this lets it request the
        //     EXACT SAME page of employee ids for attendance, instead of this handler picking
        //     its own slice independently (which could disagree on ordering/membership).
        //     Can only NARROW access — ids outside scopedEmployeeIDs are silently dropped.
        //   - `page`/`limit`: for callers with no roster of their own (AttendancePage's flat list).
        const wantsPagination = !employeeID && !!(req.query.page || req.query.limit || req.query.employeeIDs);
        let employeePagination = null;
        const paginateScopedEmployees = () => {
            if (!wantsPagination || !scopedEmployeeIDs) return;
            if (req.query.employeeIDs) {
                const requested = new Set(String(req.query.employeeIDs).split(',').map(s => s.trim()).filter(Boolean));
                scopedEmployeeIDs = scopedEmployeeIDs.filter(id => requested.has(id.toString()));
            } else {
                const page = parseInt(req.query.page) || 1;
                const limit = parseInt(req.query.limit) || 100;
                const total = scopedEmployeeIDs.length;
                const skip = (page - 1) * limit;
                scopedEmployeeIDs = scopedEmployeeIDs.slice(skip, skip + limit);
                employeePagination = { total, page, limit, pages: Math.ceil(total / limit) || 1 };
            }
            query.employee = { $in: scopedEmployeeIDs };
            delete query.$or;
            delete query.organizationID;
        };

        if (!employeeID && req.Role === "Manager" && req.EMid) {
            // Direct reports OR anyone in the Manager's org scope.
            //
            // Deliberate decision (2026-08-11): this uses resolveScopedOrgIds like every other
            // scoping site, rather than a bare req.ORGID walk. It was held back initially as
            // "manager semantics, not HR scope" — but the second clause below already grants
            // the Manager their WHOLE org tree, not just their reports, so this branch is
            // already org-scoped. Ignoring an explicitly granted org here would therefore be
            // the inconsistent choice, not the conservative one. No-op for any Manager without
            // a grant, which is all of them today.
            const teamQuery = {
                $or: [
                    { reportingManagerIDs: req.EMid },
                    { organizationID: { $in: [...(await resolveScopedOrgIds(req))] } }
                ]
            };

            const teamMembers = await Employee.find({ ...teamQuery, status: 'Active' }).select('_id');
            const teamMemberIds = teamMembers.map(emp => emp._id);
            query.employee = { $in: teamMemberIds };
            scopedEmployeeIDs = teamMemberIds;
        }

        paginateScopedEmployees();

        // Filter by approval status
        if (approvalStatus) {
            query['approvalDetails.status'] = approvalStatus;
        }

        // Filter by date range
        if (startDate || endDate) {
            query.date = {};
            if (startDate) {
                query.date.$gte = normalizeDate(new Date(startDate));
            }
            if (endDate) {
                const end = normalizeDate(new Date(endDate));
                end.setHours(23, 59, 59, 999);
                query.date.$lte = end;
            }
        }

        let attendanceRecords = await Attendance.find(query)
            .populate({
                path: "employee",
                select: "firstname lastname email department designation empCode status",
                populate: [
                    { path: "department", select: "name" },
                    { path: "designation", select: "name" }
                ]
            })
            .populate({
                path: "overrideDetails.linkedLeaveID",
                populate: { path: "leaveType" }
            })
            .sort({ date: -1, createdAt: -1 });

        // Same host-side department/designation fallback as the Employees List — this
        // handler nest-populates employee.department independently, so the earlier fix
        // (applied to the top-level employees array elsewhere) never reached these rows.
        await fillDeputedHostFields(attendanceRecords.map(r => r.employee).filter(Boolean));

        // ── Batch-preload window: min/max record day (+ grace-band cycle prefix) ──
        const allEmpIds = [...new Set(attendanceRecords.map(r =>
            (r.employee?._id || r.employee)?.toString()
        ).filter(Boolean))];
        let rangeFrom = null, rangeTo = null;
        if (attendanceRecords.length) {
            let minMs = Infinity, maxMs = -Infinity;
            for (const r of attendanceRecords) {
                const t = normalizeDate(r.date).getTime();
                if (t < minMs) minMs = t;
                if (t > maxMs) maxMs = t;
            }
            rangeFrom = new Date(minMs);
            rangeTo = new Date(maxMs);
            rangeTo.setUTCHours(23, 59, 59, 999);
            // Grace-band pre-pass reads prefix days before the display range — cover them too
            if (startDate) {
                const floor = bandCycleFloor(normalizeDate(new Date(startDate)));
                if (floor < rangeFrom) rangeFrom = floor;
            }
        }

        // ── Batch everything the per-record loops used to fetch one-by-one ──────
        // (WH configs, org tree, shift overrides/assignments, holidays: 5 queries
        //  total instead of 3-4 queries PER attendance record)
        const [allWHConfigs, allOrgs, prefetchedSchedules, prefetchedAssignments, holidayEmployees] = await Promise.all([
            WorkingHours.find({ isActive: true }).lean(),
            Organization.find({}).select('_id parentOrganization name').lean(),
            attendanceRecords.length ? ShiftSchedule.find({
                employeeID: { $in: allEmpIds },
                date: { $gte: rangeFrom, $lte: rangeTo }
            }).populate('shiftID').lean() : [],
            attendanceRecords.length ? EmployeeShift.find({
                employeeID: { $in: allEmpIds },
                isActive: true,
                effectiveFrom: { $lte: rangeTo },
                $or: [{ effectiveTo: null }, { effectiveTo: { $gte: rangeFrom } }]
            }).sort({ _id: 1 }).populate('shiftID').lean() : [],
            // Holiday calendars resolve per EMPLOYEE, so we need the employees' own
            // org/department/designation/location rather than the attendance rows' org.
            attendanceRecords.length ? Employee.find({ _id: { $in: allEmpIds } })
                .select('_id organizationID department designation workLocation').lean() : []
        ]);
        const orgMap = new Map(allOrgs.map(o => [o._id.toString(), o]));
        const whMap = new Map(allWHConfigs.map(c => [c.organizationID?.toString(), c]));

        // empId:dayMs → schedule-override shift (mirror findOne: first match wins)
        const scheduleShiftMap = new Map();
        for (const s of prefetchedSchedules) {
            if (!s.shiftID) continue;
            const key = `${s.employeeID.toString()}:${new Date(s.date).getTime()}`;
            if (!scheduleShiftMap.has(key)) scheduleShiftMap.set(key, s.shiftID);
        }
        // empId → assignments (insertion order ≈ findOne natural order)
        const assignmentsByEmp = new Map();
        for (const a of prefetchedAssignments) {
            const eid = a.employeeID.toString();
            if (!assignmentsByEmp.has(eid)) assignmentsByEmp.set(eid, []);
            assignmentsByEmp.get(eid).push(a);
        }
        // Per-employee holiday index. Was an orgId:dayMs set; an employee on a
        // department calendar would otherwise be badged from their org's list, not theirs.
        // Includes OPTIONAL holidays — the flag it drives is display-only and the query
        // this replaced did not filter on isOptional.
        const holidayIndex = attendanceRecords.length
            ? await buildHolidayIndex(holidayEmployees, rangeFrom, rangeTo)
            : null;

        // Mirrors getEmployeeShiftForDate resolution using the preloaded maps —
        // no DB round-trip. Returns `undefined` for Rotating assignments (rare) so
        // the caller falls back to the original per-record path, keeping rotation
        // math + tenant-scoped Shift lookups untouched.
        const resolveShiftPrefetched = (empId, date) => {
            if (!empId) return null;
            const override = scheduleShiftMap.get(`${empId}:${normalizeDate(date).getTime()}`);
            if (override) return override;
            const assignments = assignmentsByEmp.get(empId) || [];
            const d = new Date(date);
            for (const a of assignments) {
                if (new Date(a.effectiveFrom) <= d && (!a.effectiveTo || new Date(a.effectiveTo) >= d)) {
                    if (a.assignmentType === 'Rotating') return undefined;
                    return a.shiftID || null;
                }
            }
            return null;
        };

        // Per-request memo over WorkingHours.getActiveConfig — the model-level cache
        // only stores positive hits, so orgs WITHOUT a config would otherwise re-run
        // the ancestor-walk query for every record.
        const whcOnceCache = new Map();
        const getWHCOnce = async (orgId) => {
            const key = orgId?.toString();
            if (whcOnceCache.has(key)) return whcOnceCache.get(key);
            const cfg = await WorkingHours.getActiveConfig(orgId);
            whcOnceCache.set(key, cfg);
            return cfg;
        };

        const getThresholds = (orgID) => {
            let config = null;
            let currentId = orgID?.toString();
            const visited = new Set();
            while (currentId && !config && !visited.has(currentId)) {
                visited.add(currentId);
                config = whMap.get(currentId);
                if (!config) {
                    currentId = orgMap.get(currentId)?.parentOrganization?.toString();
                }
            }
            if (!config) config = whMap.get(undefined) || whMap.get(null) || {};
            
            const std = config.standardWorkingHours || 9;
            const pPct = config.thresholdPresentPct ?? 85;
            const hPct = config.thresholdHalfDayPct ?? 50;
            const coGrace = (config.checkOutGraceMinutes ?? 0) / 60;
            return {
                present: std * (pPct / 100),
                halfDay: std * (hPct / 100),
                stdHours: std,
                checkOutGrace: coGrace
            };
        };

        // Resolve the effective (hierarchy-aware) WorkingHours config for an org.
        const resolveWHC = (orgID) => {
            let cfg = null, currentId = orgID?.toString(); const visited = new Set();
            while (currentId && !cfg && !visited.has(currentId)) {
                visited.add(currentId);
                cfg = whMap.get(currentId);
                if (!cfg) currentId = orgMap.get(currentId)?.parentOrganization?.toString();
            }
            return cfg || whMap.get(undefined) || whMap.get(null) || null;
        };

        // ── Grace-bands pre-pass: per-employee free-count, days ascending ─────
        const bandByRecordId = new Map();
        {
            const byEmp = new Map();
            for (const rec of attendanceRecords) {
                if (rec.overrideStatus) continue;
                const empId = (rec.employee?._id || rec.employee)?.toString();
                if (!empId) continue;
                if (!byEmp.has(empId)) byEmp.set(empId, []);
                byEmp.get(empId).push(rec);
            }
            // Prepend cycle-prefix days (before the display range) so the free-count
            // is accurate on partial ranges. Prefix rows advance the counter only.
            if (startDate && byEmp.size) {
                const rs = normalizeDate(new Date(startDate));
                const floor = bandCycleFloor(rs);
                if (floor < rs) {
                    const prefix = await Attendance.find({
                        employee: { $in: [...byEmp.keys()] }, date: { $gte: floor, $lt: rs }
                    }).select('date logs overrideStatus employee organizationID').lean();
                    for (const rec of prefix) {
                        if (rec.overrideStatus) continue;
                        const empId = rec.employee?.toString();
                        if (byEmp.has(empId)) byEmp.get(empId).push(rec);
                    }
                }
            }
            // Each employee's own days must stay strictly sequential (freeUsed is a running
            // grace-count carried day-to-day), but different employees are fully independent
            // — running them concurrently is what actually matters at "All org" scale, since
            // validateAttendanceAgainstShift can hit the DB (Rotating-assignment fallback).
            await Promise.all([...byEmp.values()].map(async (recs) => {
                recs.sort((a, b) => normalizeDate(a.date) - normalizeDate(b.date));
                const freeUsed = new Map();
                for (const rec of recs) {
                    const orgID = rec.employee?.organizationID?._id || rec.employee?.organizationID || rec.organizationID;
                    const whc = resolveWHC(orgID);
                    const bandCfg = resolveGraceBandConfig(whc, null);
                    if (bandCfg.mode !== 'Bands') continue;
                    const filo = getFILOTimes(rec.logs);
                    if (!filo.firstCheckIn) continue;
                    const svEmpId = (rec.employee?._id || rec.employee)?.toString();
                    const sv = await validateAttendanceAgainstShift(rec.employee?._id || rec.employee, rec.date, filo.firstCheckIn, rec.organizationID, filo.lastCheckOut, rec.employee, resolveShiftPrefetched(svEmpId, rec.date));
                    if (sv?.rawMinutesLate == null) continue;
                    const effCfg = sv.shift?.lateComingMode === 'Bands' && sv.shift?.graceBands?.length
                        ? resolveGraceBandConfig(whc, sv.shift) : bandCfg;
                    const th = getThresholds(orgID);
                    const cs = computeBaseStatus(rec, filo, calculateTotalWorkingHours(rec.logs), {
                        stdHours: th.stdHours, checkOutGrace: th.checkOutGrace, thresholdPresent: th.present, thresholdHalfDay: th.halfDay
                    });
                    const res = resolveDayBandStatus({
                        bandCfg: effCfg, rawLateByMin: sv.rawMinutesLate,
                        effectiveHoursMet: cs === 'Present', date: rec.date, freeUsed
                    });
                    if (res) bandByRecordId.set(rec._id.toString(), res);
                }
            }))
        }

        // Add calculated fields
        let attendanceWithCalculations = await Promise.all(attendanceRecords.map(async record => {
            const orgID = record.employee?.organizationID?._id || record.employee?.organizationID || record.organizationID;
            const { present: thresholdPresent, halfDay: thresholdHalfDay, stdHours: thresholdStdHours, checkOutGrace: thresholdCoGrace } = getThresholds(orgID);

            const totalHours = calculateTotalWorkingHours(record.logs);
            const filoData = getFILOTimes(record.logs);

            const computedStatus = computeBaseStatus(record, filoData, totalHours, {
                stdHours: thresholdStdHours, checkOutGrace: thresholdCoGrace, thresholdPresent, thresholdHalfDay
            });

            // overrideStatus (set by Manager/HR/Admin) takes precedence over computed status
            let status = record.overrideStatus || computedStatus;

            // NEW: If override is Leave-Adjust but it's actually a Comp-Off, show as CO
            if (status === 'Leave-Adjust' && record.overrideDetails?.linkedLeaveID?.leaveType?.isCompOff) {
                status = 'CO';
            }
            
            // Ensure status 'CW' and 'CO' are preserved if they came from overrideStatus
            if (record.overrideStatus === 'CW' || record.overrideStatus === 'CO') {
                status = record.overrideStatus;
            }

            // Auto-assign CW when employee worked on a weekly off day and policy is Comp-Off
            if (!record.overrideStatus && computedStatus === "Present") {
                const orgId = record.organizationID;
                const emp = record.employee;
                const whcfg = await getWHCOnce(orgId);
                // Same semantics as isWeeklyOffByConfig: employee-specific weeklyOffs
                // win (this populate doesn't select them, so normally org config applies).
                const isWO = (emp?.weeklyOffs?.length)
                    ? await isWeeklyOffByConfig(new Date(record.date), orgId, emp)
                    : (whcfg ? whcfg.isWeeklyOff(new Date(record.date)) : false);
                if (isWO && whcfg?.weeklyOffWorkPolicy === "Comp-Off") {
                    status = "CW";
                }
            }

            // Shift and Holiday status
            let late = false;
            let earlyGoing = false;
            let minutesLate = 0;
            let minutesEarly = 0;
            let isHoliday = false;

            // Resolved ONCE per record and reused for the output `shiftStartTime` fields
            // below — previously resolved a second time there with the identical
            // (employee, date) key, doubling the DB round-trip for every record whose
            // assignment is Rotating (resolveShiftPrefetched returns undefined for those,
            // falling back to getEmployeeShiftForDate).
            const shiftEmpId = record.employee?._id || record.employee;
            let resolvedShift = shiftEmpId ? resolveShiftPrefetched(shiftEmpId.toString(), record.date) : null;
            if (resolvedShift === undefined) {
                resolvedShift = await getEmployeeShiftForDate(shiftEmpId, record.date);
            }

            if (filoData.firstCheckIn && record.employee) {
                const empId = record.employee._id || record.employee;
                const orgId = record.organizationID;
                if (empId && orgId) {
                    const shiftValidation = await validateAttendanceAgainstShift(
                        empId,
                        record.date,
                        filoData.firstCheckIn,
                        orgId,
                        filoData.lastCheckOut,
                        record.employee,
                        resolvedShift
                    );
                    if (shiftValidation.late) {
                        late = true;
                        minutesLate = shiftValidation.minutesLate;
                    }
                    if (shiftValidation.earlyGoing) {
                        earlyGoing = true;
                        minutesEarly = shiftValidation.minutesEarly;
                    }
                }
            }

            // Tiered grace-bands override (from the ascending pre-pass above).
            let lateBandApplied = null;
            const bandRes = bandByRecordId.get(record._id.toString());
            if (bandRes && !record.overrideStatus) {
                late = bandRes.isLate;
                minutesLate = bandRes.lateMinutes;
                status = applyBandStatusMark(status, bandRes.statusMark);
                lateBandApplied = bandRes.lateBandApplied;
            }

            // Check if holiday (batched — holidayIndex built once above, per employee)
            const holidayEmpKey = (record.employee?._id || record.employee)?.toString();
            if (holidayIndex && holidayEmpKey && holidayIndex.holidayOn(holidayEmpKey, record.date)) isHoliday = true;

            // Shift-window fields for consumers that recompute late/early client-side
            // (e.g. the Present-Today dashboard widget) instead of trusting `late`/
            // `minutesLate` above. `shiftStartTime` is null (never "09:00") when
            // neither a shift nor an org default day-start time is configured — the
            // client must treat that as "no basis to judge lateness", not assume 9 AM.
            const resolvedShiftForOutput = resolvedShift;
            const outputWhc = resolveWHC(record.organizationID);

            // `organizationID` stays a raw ObjectId on `record` throughout this whole
            // function — resolveWHC/getThresholds/orgMap all key off `.toString()` of
            // it, so populating the field on the query would silently break every one
            // of those lookups (a populated doc's `.toString()` is NOT its id). Shape
            // it into `{_id, name}` only here, in the output, from the already-fetched
            // `orgMap` (`Organization.find({}).select('_id parentOrganization name')`
            // above) — the Organization column on Present/Absent-Today and the
            // Attendance Scheduler reads `organizationID.name` from this response.
            const recordOrgId = (record.organizationID?._id || record.organizationID)?.toString();
            const outputOrganizationID = recordOrgId
                ? { _id: recordOrgId, name: orgMap.get(recordOrgId)?.name || null }
                : record.organizationID;

            return {
                ...(record.toObject ? record.toObject() : record),
                totalWorkingHours: totalHours,
                checkInCount: record.logs.length,
                firstCheckIn: filoData.firstCheckIn,
                lastCheckOut: filoData.lastCheckOut,
                hasActiveSession: filoData.hasActiveSession,
                status,
                late,
                earlyGoing,
                minutesLate,
                minutesEarly,
                lateBandApplied,
                isHoliday,
                organizationID: outputOrganizationID,
                shiftStartTime: resolvedShiftForOutput?.startTime || outputWhc?.dayStartTime || null,
                shiftEndTime: resolvedShiftForOutput?.endTime || outputWhc?.dayEndTime || null,
                shiftGraceMinutes: resolvedShiftForOutput?.graceMinutes ?? outputWhc?.graceMinutes ?? 15,
                shiftCheckOutGraceMinutes: outputWhc?.checkOutGraceMinutes ?? 0,
                standardWorkingHours: thresholdStdHours
            };
        }));

        // Phase 2 (§3): badge each row's `employee` sub-document the same way the leave and
        // employee-list endpoints do. `record.employee` is already a plain object here —
        // `record.toObject()` above converts a populated sub-document along with its parent.
        if (callerOrgSet) {
            const employeeSubdocs = attendanceWithCalculations.map(r => r.employee).filter(Boolean);
            if (employeeSubdocs.length > 0) await annotateDeputationBadges(employeeSubdocs, callerOrgSet);
        }

        // Filter by status (client-side filtering after calculation)
        if (status) {
            attendanceWithCalculations = attendanceWithCalculations.filter(record =>
                record.status.toLowerCase() === status.toLowerCase()
            );
        }

        // NEW: Fetch Approved Leaves (Only merge if status filter allows 'leave' or no filter)
        // If status is 'Check-In' or 'No Check-In', usually we don't show leaves? 
        // But if status is empty (All), we show leaves.
        
        let finalRecords = [...attendanceWithCalculations];

        if (!status || status.toLowerCase() === 'leave' || status.toLowerCase() === 'half day') {
            const leaveQuery = { status: { $in: ON_LEAVE_STATUSES } };

            if (employeeID) {
                leaveQuery.employee = employeeID;
            } else if (scopedEmployeeIDs) {
                // Deputation (docs/DEPUTATION.md §15.5): scope by the same employee set the
                // attendance query resolved — which already unions everyone deputed IN and
                // drops the org filter for exactly this reason. Scoping the leaves by org
                // instead (what this did) can never match a deputed-in row, because
                // `Leave.organizationID` is stamped with the employee's HOME org and never
                // changes: the host org's Attendance Calendar showed its deputed staff as
                // ABSENT on days they were on approved leave (found 2026-09-05, Anshu Saini).
                leaveQuery.employee = { $in: scopedEmployeeIDs };
            } else {
                // No employee scope was resolved (Admin, all orgs, no filter) — fall back to
                // whatever org scope the caller has, if any.
                leaveQuery.organizationID = query.organizationID || orgAuthQuery.organizationID;
            }

            if (startDate || endDate) {
                const start = startDate ? new Date(startDate) : null;
                const end = endDate ? new Date(endDate) : null;
                if (start && end) {
                    leaveQuery.$or = [
                        { startdate: { $gte: start, $lte: end } },
                        { enddate: { $gte: start, $lte: end } },
                        { startdate: { $lte: start }, enddate: { $gte: end } }
                    ];
                } else if (start) {
                    leaveQuery.$or = [
                        { enddate: { $gte: start } },
                        { startdate: { $gte: start } }
                    ];
                } else if (end) {
                    leaveQuery.$or = [
                        { startdate: { $lte: end } }
                    ];
                }
            }

            const leaves = await Leave.find(leaveQuery)
                .populate({
                    path: "employee",
                    match: { status: 'Active' },
                    // `organizationID` is selected so the resolver below reads it off these
                    // documents instead of re-fetching every employee to find it.
                    select: "firstname lastname email department designation empCode organizationID"
                })
                .populate('leaveType')
                .lean();

            // Filter out leaves where employee is not Active (populate match returned null)
            const activeLeaves = leaves.filter(l => l.employee);

            // Per-EMPLOYEE leaveApprovalMode: query used the superset; drop leaves whose status
            // doesn't count under the policy governing that employee (FinalApproval → only
            // "Approved" shows as L). Keyed by employee rather than `leave.organizationID`
            // because a deputed employee's policy follows `leavePolicyOrgID` while their Leave
            // rows keep the home org (utils/leaveStatus.js). Hierarchy-aware.
            const onLeaveStatusesFor = await buildOnLeaveStatusResolverForEmployees(
                activeLeaves.map(l => l.employee)
            );

            const leaveRecords = [];

             activeLeaves.forEach(leave => {
                 if (!onLeaveStatusesFor(leave.employee?._id || leave.employee).includes(leave.status)) return;
                 const start = new Date(leave.startdate);
                 const end = new Date(leave.enddate);

                 // Loop through each day of the leave
                 for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
                     const currentDate = new Date(d);
                     
                     // Check date filters
                     if (startDate && currentDate < normalizeDate(new Date(startDate))) continue;
                     if (endDate) {
                         const endLimit = normalizeDate(new Date(endDate));
                         endLimit.setHours(23, 59, 59, 999);
                         if (currentDate > endLimit) continue;
                     }

                     // Check if employee exists in response (if filtered by attendance query)
                     // If attendance query filtered by Org, leave query also filtered by Org, so it should be fine.

                     if (leave.employee && leave.employee._id) {
                         const leaveStatus = leave.leaveType?.isCompOff ? "CO" : (leave.isHalfDay ? "Half Day" : "Leave");
                         
                         // Apply status filter to leaves if it exists
                         if (status && status.toLowerCase() !== leaveStatus.toLowerCase()) continue;

                         leaveRecords.push({
                             _id: "leave_" + leave._id + "_" + currentDate.getTime(),
                             date: currentDate,
                             employee: leave.employee,
                             status: leaveStatus,
                             logs: [],
                             totalWorkingHours: 0,
                             isLeave: true,
                             isHalfDay: leave.isHalfDay || false
                         });
                     }
                 }
            });

            finalRecords = [...finalRecords, ...leaveRecords];
        }

        // Sort Combined Records
        finalRecords.sort((a, b) => new Date(b.date) - new Date(a.date));

        return res.status(200).json({
            success: true,
            message: "All attendance records retrieved successfully",
            data: finalRecords,
            pagination: employeePagination,
            total: employeePagination?.total,
            page: employeePagination?.page,
            limit: employeePagination?.limit,
            totalPages: employeePagination?.pages
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Get single attendance record by ID
export const HandleGetAttendance = async (req, res) => {
    try {
        const { attendanceID } = req.params;

        if (!attendanceID) {
            return res.status(400).json({ success: false, message: "Attendance ID is required" });
        }

        const orgAuthQuery = await getOrgAuthQuery(req);
        // Resolve the caller's OWN record first, bypassing org-scope — mirrors the self-service
        // carve-out in HandleCheckIn/HandleCheckOut: an elevated HR-style PermissionAssignment
        // scoped to a DIFFERENT org (excludeOwnOrgFromScope) must never block viewing your own
        // attendance record. Falls back to the scoped lookup for HR/Admin/Manager viewing
        // someone else's record.
        let attendance = req.EMid
            ? await Attendance.findOne({ _id: attendanceID, employee: req.EMid })
            : null;
        if (!attendance) {
            attendance = await Attendance.findOne({ _id: attendanceID, ...orgAuthQuery });
        }

        if (!attendance) {
            return res.status(404).json({ success: false, message: "Attendance not found" });
        }

        await attendance.populate("employee", "firstname lastname email department designation");

        const totalHours = calculateTotalWorkingHours(attendance.logs);

        return res.status(200).json({
            success: true,
            message: "Attendance record retrieved successfully",
            data: {
                ...attendance.toObject(),
                totalWorkingHours: totalHours,
                checkInCount: attendance.logs.length,
                // `status` shorthand removed: no such variable existed here (ReferenceError on
                // every call). The spread above already carries the record's real `status`.
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// "HH:MM" → minutes after midnight (null when unparseable).
const hhmmToMinutes = (v) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || "").trim());
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

// Today's office hours for the dashboard timers (Office Hours / Working Till Now / Time Left).
// Same precedence HandleGetCurrentShift uses: a dated ShiftSchedule override, then the active
// EmployeeShift assignment; with neither, the org's WorkingHours (standardWorkingHours or its
// dayStart→dayEnd span), and 9h only as the last resort. Shift length is the start→end span
// (10:00–18:00 = 8h; overnight shifts wrap past midnight).
const resolveTodayShiftInfo = async (employee, today) => {
    let shift = null;
    let source = null;
    try {
        const nextDay = new Date(today.getTime() + 24 * 60 * 60 * 1000);
        const override = await ShiftSchedule.findOne({
            employeeID: employee._id,
            date: { $gte: today, $lt: nextDay },
            status: { $ne: "Cancelled" }
        }).populate("shiftID").lean();
        if (override?.type === "WeeklyOff") {
            return { source: "WeeklyOff", isWeeklyOff: true, shiftName: null, startTime: null, endTime: null, workMinutes: 0 };
        }
        if (override?.type === "Shift" && override.shiftID) {
            shift = override.shiftID;
            source = "ScheduleOverride";
        } else {
            const assignment = await EmployeeShift.getCurrentAssignment(employee._id, today);
            if (assignment?.shiftID) {
                shift = assignment.shiftID;
                source = "Shift";
            }
        }
    } catch (_) { /* fall through to org default */ }

    const span = (start, end) => {
        const s = hhmmToMinutes(start), e = hhmmToMinutes(end);
        if (s === null || e === null) return null;
        const d = (e - s + 24 * 60) % (24 * 60);
        return d > 0 ? d : null;
    };

    if (shift) {
        const minutes = span(shift.startTime, shift.endTime) ?? (shift.workingHours > 0 ? Math.round(shift.workingHours * 60) : null);
        if (minutes) {
            return {
                source, isWeeklyOff: false,
                shiftName: shift.shiftName || null,
                startTime: shift.startTime || null,
                endTime: shift.endTime || null,
                breakMinutes: shift.breakDuration || 0,
                workMinutes: minutes
            };
        }
    }

    try {
        const wh = await WorkingHours.findOne({ organizationID: employee.organizationID, isActive: true })
            .select("standardWorkingHours dayStartTime dayEndTime").lean();
        const minutes = (wh?.standardWorkingHours > 0 ? Math.round(wh.standardWorkingHours * 60) : null)
            ?? span(wh?.dayStartTime, wh?.dayEndTime);
        if (minutes) {
            return {
                source: "Organization", isWeeklyOff: false, shiftName: null,
                startTime: wh.dayStartTime || null, endTime: wh.dayEndTime || null,
                breakMinutes: 0, workMinutes: minutes
            };
        }
    } catch (_) { /* fall through */ }

    return { source: "Default", isWeeklyOff: false, shiftName: null, startTime: null, endTime: null, breakMinutes: 0, workMinutes: 9 * 60 };
};

// Get today's attendance for current employee
export const HandleGetTodayAttendance = async (req, res) => {
    try {
        const employeeID = req.EMid;

        // Admins and HR previewing the Employee dashboard won't have req.EMid
        if (!employeeID && (req.Role === "Admin" || String(req.Role).startsWith("HR-"))) {
            return res.status(200).json({
                success: true,
                message: "Today's attendance retrieved successfully (Preview)",
                data: null
            });
        }

        if (!employeeID) {
            return res.status(400).json({ success: false, message: "Employee ID is required" });
        }

        const employee = await Employee.findById(employeeID);
        if (!employee || employee.status !== 'Active') {
            return res.status(403).json({ success: false, message: "Attendance access denied: Employee is not active" });
        }

        const today = normalizeDate(new Date());
        // Drives the dashboards' Office Hours / Time Left timers — returned on every branch.
        const shift = await resolveTodayShiftInfo(employee, today);
        const tomorrow = new Date(today);
        tomorrow.setDate(tomorrow.getDate() + 1);

        // Use date range query to handle timezone issues
        const attendance = await Attendance.findOne({
            employee: employeeID,
            date: {
                $gte: today,
                $lt: tomorrow
            },
            organizationID: req.ORGID
        })
            .populate("employee", "firstname lastname email department");

        if (!attendance) {
            // Check for on-leave day (statuses that count are org-configurable via leaveApprovalMode).
            // Keyed off the EMPLOYEE, not `req.ORGID`: a deputed employee's token still carries
            // their home org, while the policy that governs them is their `leavePolicyOrgID`.
            const leave = await Leave.findOne({
                employee: employeeID,
                status: { $in: await getOnLeaveStatusesForEmployee(employee, today) },
                $or: [
                    { startdate: { $lte: today }, enddate: { $gte: today } }
                ]
            }).lean();

            if (leave) {
                return res.status(200).json({
                    success: true,
                    message: "Today is an approved leave",
                    shift,
                    data: {
                        _id: "leave_" + leave._id,
                        date: today,
                        employee: employeeID,
                        status: leave.isHalfDay ? "Half Day" : "Leave",
                        logs: [],
                        totalWorkingHours: 0,
                        isLeave: true,
                        isHalfDay: leave.isHalfDay || false
                    }
                });
            }

            return res.status(200).json({
                success: true,
                message: "No attendance record for today",
                shift,
                data: null
            });
        }

        const totalHours = calculateTotalWorkingHours(attendance.logs);
        const filoData = getFILOTimes(attendance.logs);
        const status = filoData.hasActiveSession ? "Check-In" : (totalHours > 0 ? "Check-Out" : "No Check-In");

        return res.status(200).json({
            success: true,
            message: "Today's attendance retrieved successfully",
            shift,
            data: {
                ...attendance.toObject(),
                totalWorkingHours: totalHours,
                checkInCount: attendance.logs.length,
                firstCheckIn: filoData.firstCheckIn,
                lastCheckOut: filoData.lastCheckOut,
                hasActiveSession: filoData.hasActiveSession,
                status
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Delete attendance record (admin only)
export const HandleDeleteAttendance = async (req, res) => {
    try {
        const { attendanceID } = req.params;

        if (!attendanceID) {
            return res.status(400).json({ success: false, message: "Attendance ID is required" });
        }

        // Was `organizationID: req.ORGID` — exact-org only, so a parent-org HR (or one with an
        // explicit multi-org grant) could see the row but not delete it. isOrgInScope is the
        // shared guard: own tree ∪ granted orgs, Admin bypasses inside.
        const attendance = await Attendance.findOne({ _id: attendanceID });

        if (!attendance) {
            return res.status(404).json({ success: false, message: "Attendance not found" });
        }
        if (!(await isOrgInScope(req, attendance.organizationID))) {
            return res.status(404).json({ success: false, message: "Attendance not found" });
        }

        await attendance.deleteOne();

        logAction(req, "DELETE", "Attendance", attendanceID, "Attendance", attendance.toObject(), null, `Attendance Record Deleted for ${fmtLogDate(attendance.date)}`);

        return res.status(200).json({ success: true, message: "Attendance record deleted successfully" });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};
// Bulk Check-In
export const HandleBulkCheckIn = async (req, res) => {
    try {
        const { employeeIDs, date, time, location, remark } = req.body;

        if (!employeeIDs || !Array.isArray(employeeIDs) || employeeIDs.length === 0) {
            return res.status(400).json({ success: false, message: "List of Employee IDs is required" });
        }

        const results = {
            success: [],
            failed: [],
            skipped: []
        };

        const targetDate = date ? normalizeDate(new Date(date)) : normalizeDate(new Date());
        const checkInTime = resolveManualTime(date, time, targetDate);
        const markedBy = req.Role || (req.AdminId ? "Admin" : "HR");
        const orgAuthQuery = await getOrgAuthQuery(req);

        // Holiday calendars resolve per EMPLOYEE now, so build the index once for the
        // whole batch rather than re-resolving inside the loop. Same filter as the
        // per-iteration lookup below, so the index covers exactly the employees processed.
        const batchEmployees = await Employee.find({ _id: { $in: employeeIDs }, ...orgAuthQuery, status: 'Active' })
            .select("_id organizationID department designation workLocation").lean();
        const holidayIndex = await buildHolidayIndex(batchEmployees, targetDate, targetDate);

        for (const employeeID of employeeIDs) {
            try {
                const employee = await Employee.findOne({ _id: employeeID, ...orgAuthQuery, status: 'Active' });
                if (!employee) {
                    results.failed.push({ employeeID, message: "Employee not found or unauthorized" });
                    continue;
                }

                if (!canOverridePunchMode(req) && !isAppPunchAllowed(await resolvePunchMode(employee))) {
                    results.skipped.push({ employeeID, employeeName: employeeDisplayName(employee), message: PUNCH_MODE_BULK_SKIP_MESSAGE });
                    continue;
                }

                // skipNonWorking:true → skip Weekly-Off/Holiday/Leave (parity with Bulk Range)
                const r = await performManualCheckIn(employee, targetDate, checkInTime, {
                    location, device: "Manual Bulk", remark, markedBy,
                    enforceShift: true, skipNonWorking: true, holidayIndex,
                });

                if (r.status === 'success') {
                    results.success.push({ employeeID, employeeName: r.employeeName });
                } else if (r.status === 'skipped') {
                    results.skipped.push({ employeeID, employeeName: r.employeeName, message: r.message });
                } else {
                    results.failed.push({ employeeID, employeeName: r.employeeName, message: r.message });
                }
            } catch (innerError) {
                console.error(`Error processing bulk check-in for ${employeeID}:`, innerError);
                results.failed.push({ employeeID, message: innerError.message });
            }
        }

        return res.status(200).json({
            success: true,
            message: `Bulk Check-In Processed: ${results.success.length} Success, ${results.skipped.length} Skipped, ${results.failed.length} Failed`,
            data: results
        });

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Bulk Check-Out
export const HandleBulkCheckOut = async (req, res) => {
    try {
        const { employeeIDs, date, time, location, remark } = req.body;

        if (!employeeIDs || !Array.isArray(employeeIDs) || employeeIDs.length === 0) {
            return res.status(400).json({ success: false, message: "List of Employee IDs is required" });
        }

        const results = {
            success: [],
            failed: [],
            // Additive: a Biometric-only employee is SKIPPED, not failed — nothing went
            // wrong, the channel simply is not theirs.
            skipped: []
        };

        const targetDate = date ? normalizeDate(new Date(date)) : normalizeDate(new Date());
        const checkOutTime = resolveManualTime(date, time, targetDate);
        const markedBy = req.Role || (req.AdminId ? "Admin" : "HR");
        const orgAuthQuery = await getOrgAuthQuery(req);

        for (const employeeID of employeeIDs) {
            try {
                const employee = await Employee.findOne({ _id: employeeID, ...orgAuthQuery });
                if (!employee) {
                    results.failed.push({ employeeID, message: "Employee not found or unauthorized" });
                    continue;
                }

                if (!canOverridePunchMode(req) && !isAppPunchAllowed(await resolvePunchMode(employee))) {
                    results.skipped.push({ employeeID, employeeName: employeeDisplayName(employee), message: PUNCH_MODE_BULK_SKIP_MESSAGE });
                    continue;
                }

                const r = await performManualCheckOut(employee, targetDate, checkOutTime, {
                    location, remark, markedBy, applyApproval: true,
                });

                if (r.status === 'success') {
                    results.success.push({ employeeID, employeeName: r.employeeName });
                } else {
                    results.failed.push({ employeeID, employeeName: r.employeeName, message: r.message });
                }
            } catch (innerError) {
                console.error(`Error processing bulk check-out for ${employeeID}:`, innerError);
                results.failed.push({ employeeID, message: innerError.message });
            }
        }

        return res.status(200).json({
            success: true,
            message: `Bulk Check-Out Processed: ${results.success.length} Success, ${results.skipped.length} Skipped, ${results.failed.length} Failed`,
            data: results
        });

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Bulk-fix Missing-Punch-Out (MI) records that span DIFFERENT dates per employee — unlike
// HandleBulkCheckOut above (one shared date for everyone), Salary Calc's pending-MI gate
// surfaces records scattered across the whole month, one date per employee. Accounts clearing
// a month's backlog one dialog at a time doesn't scale, so this applies ONE shared check-out
// TIME + remark across an arbitrary list of {employeeID, date} pairs in a single request,
// reusing the exact same performManualCheckOut core (and its approval-gate/skip semantics) as
// every other manual check-out path — never a second implementation of that logic.
export const HandleBulkRegularizeMissingCheckout = async (req, res) => {
    try {
        const { records, time, location, remark } = req.body;

        if (!Array.isArray(records) || records.length === 0) {
            return res.status(400).json({ success: false, message: "records array ({employeeID, date}) is required" });
        }
        if (!time) {
            return res.status(400).json({ success: false, message: "A shared check-out time is required" });
        }

        const results = { success: [], failed: [], skipped: [] };
        const markedBy = req.Role || (req.AdminId ? "Admin" : "HR");
        const orgAuthQuery = await getOrgAuthQuery(req);
        // One Employee lookup per distinct id, not per record — the same employee can have
        // several MI dates in one batch.
        const employeeCache = new Map();

        for (const rec of records) {
            const { employeeID, date } = rec || {};
            try {
                if (!employeeID || !date) {
                    results.failed.push({ employeeID, date, message: "employeeID and date are required" });
                    continue;
                }

                let employee = employeeCache.get(employeeID);
                if (employee === undefined) {
                    employee = await Employee.findOne({ _id: employeeID, ...orgAuthQuery });
                    employeeCache.set(employeeID, employee || null);
                }
                if (!employee) {
                    results.failed.push({ employeeID, date, message: "Employee not found or unauthorized" });
                    continue;
                }

                if (!canOverridePunchMode(req) && !isAppPunchAllowed(await resolvePunchMode(employee))) {
                    results.skipped.push({ employeeID, date, employeeName: employeeDisplayName(employee), message: PUNCH_MODE_BULK_SKIP_MESSAGE });
                    continue;
                }

                const normalizedDate = normalizeDate(new Date(date));
                const checkOutTime = resolveManualTime(date, time, normalizedDate);
                const r = await performManualCheckOut(employee, normalizedDate, checkOutTime, {
                    location, remark, markedBy, applyApproval: true,
                });

                if (r.status === 'success') {
                    results.success.push({ employeeID, date, employeeName: r.employeeName });
                } else if (r.status === 'skipped') {
                    results.skipped.push({ employeeID, date, employeeName: r.employeeName, message: r.message });
                } else {
                    results.failed.push({ employeeID, date, employeeName: r.employeeName, message: r.message });
                }
            } catch (innerError) {
                console.error(`Error processing bulk MI regularization for ${employeeID} on ${date}:`, innerError);
                results.failed.push({ employeeID, date, message: innerError.message });
            }
        }

        return res.status(200).json({
            success: true,
            message: `Bulk Missing-Punch fix processed: ${results.success.length} fixed, ${results.skipped.length} skipped, ${results.failed.length} failed`,
            data: results
        });

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Helper to iterate dates
const getDatesInRange = (startDate, endDate) => {
    const date = new Date(startDate);
    const dates = [];
    const end = new Date(endDate);
    while (date <= end) {
        dates.push(new Date(date));
        date.setDate(date.getDate() + 1);
    }
    return dates;
};

// Bulk Range Check-In
export const HandleBulkRangeCheckIn = async (req, res) => {
    try {
        const { employeeIDs, startDate, endDate, time, location, remark } = req.body;

        if (!employeeIDs || !Array.isArray(employeeIDs) || employeeIDs.length === 0) {
            return res.status(400).json({ success: false, message: "List of Employee IDs is required" });
        }
        if (!startDate || !endDate) {
            return res.status(400).json({ success: false, message: "Start Date and End Date are required" });
        }

        const dates = getDatesInRange(startDate, endDate);
        const results = {
            success: [],
            failed: [],
            skipped: []
        };
        const orgAuthQuery = await getOrgAuthQuery(req);
        const markedBy = req.Role || (req.AdminId ? "Admin" : "HR");

        // Optimization: Fetch all active employees once in hierarchy
        const employees = await Employee.find({ _id: { $in: employeeIDs }, ...orgAuthQuery, status: 'Active' });
        const employeeMap = new Map(employees.map(e => [e._id.toString(), e]));
        // Resolved once per employee, OUTSIDE the date loop.
        const blockedByPunchMode = await resolveBlockedPunchModeIDs(employees, req);
        // One holiday index for the whole range — otherwise every (employee × date)
        // pair would re-resolve the employee's calendar.
        const holidayIndex = await buildHolidayIndex(
            employees, normalizeDate(new Date(startDate)), normalizeDate(new Date(endDate))
        );

        for (const targetDate of dates) {
            const normalizedDate = normalizeDate(targetDate);
            const dateStr = normalizedDate.toISOString().split('T')[0];
            // Fixed time per date; default to 10:00 AM when only a date range (no time) is supplied
            const checkInTime = resolveManualTime(null, time, normalizedDate, 10);

            for (const employeeID of employeeIDs) {
                try {
                    const employee = employeeMap.get(employeeID);
                    if (!employee) {
                        results.failed.push({ date: dateStr, employeeID, message: "Employee not found or unauthorized" });
                        continue;
                    }

                    if (blockedByPunchMode.has(employeeID.toString())) {
                        results.skipped.push({ date: dateStr, employeeID, employeeName: employeeDisplayName(employee), message: PUNCH_MODE_BULK_SKIP_MESSAGE });
                        continue;
                    }

                    const r = await performManualCheckIn(employee, normalizedDate, checkInTime, {
                        location, device: "Manual Bulk Range", remark, markedBy,
                        enforceShift: true, skipNonWorking: true, holidayIndex,
                    });

                    if (r.status === 'success') {
                        results.success.push({ date: dateStr, employeeID, employeeName: r.employeeName });
                    } else if (r.status === 'skipped') {
                        results.skipped.push({ date: dateStr, employeeID, employeeName: r.employeeName, message: r.message });
                    } else {
                        results.failed.push({ date: dateStr, employeeID, employeeName: r.employeeName, message: r.message });
                    }
                } catch (innerError) {
                    results.failed.push({ date: dateStr, employeeID, message: innerError.message });
                }
            }
        }

        return res.status(200).json({
            success: true,
            message: `Bulk Range Check-In Processed`,
            data: results
        });

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Bulk Range Check-Out
export const HandleBulkRangeCheckOut = async (req, res) => {
    try {
        const { employeeIDs, startDate, endDate, time, location, remark } = req.body;

        if (!employeeIDs || !Array.isArray(employeeIDs) || employeeIDs.length === 0) {
            return res.status(400).json({ success: false, message: "List of Employee IDs is required" });
        }
        if (!startDate || !endDate) {
            return res.status(400).json({ success: false, message: "Start Date and End Date are required" });
        }

        const dates = getDatesInRange(startDate, endDate);
        const results = {
            success: [],
            failed: [],
            skipped: []
        };
        const orgAuthQuery = await getOrgAuthQuery(req);
        const markedBy = req.Role || (req.AdminId ? "Admin" : "HR");

        const employees = await Employee.find({ _id: { $in: employeeIDs }, ...orgAuthQuery });
        const employeeMap = new Map(employees.map(e => [e._id.toString(), e]));
        // Resolved once per employee, OUTSIDE the date loop.
        const blockedByPunchMode = await resolveBlockedPunchModeIDs(employees, req);
        const holidayIndex = await buildHolidayIndex(
            employees, normalizeDate(new Date(startDate)), normalizeDate(new Date(endDate))
        );

        for (const targetDate of dates) {
            const normalizedDate = normalizeDate(targetDate);
            const dateStr = normalizedDate.toISOString().split('T')[0];
            // Fixed time per date; default to 7:00 PM when only a date range (no time) is supplied
            const checkOutTime = resolveManualTime(null, time, normalizedDate, 19);

            for (const employeeID of employeeIDs) {
                try {
                    const employee = employeeMap.get(employeeID);
                    if (!employee) {
                        results.failed.push({ date: dateStr, employeeID, message: "Employee not found or unauthorized" });
                        continue;
                    }

                    if (blockedByPunchMode.has(employeeID.toString())) {
                        results.skipped.push({ date: dateStr, employeeID, employeeName: employeeDisplayName(employee), message: PUNCH_MODE_BULK_SKIP_MESSAGE });
                        continue;
                    }

                    const r = await performManualCheckOut(employee, normalizedDate, checkOutTime, {
                        location, remark, markedBy, skipNonWorking: true, applyApproval: true, holidayIndex,
                    });

                    if (r.status === 'success') {
                        results.success.push({ date: dateStr, employeeID, employeeName: r.employeeName });
                    } else if (r.status === 'skipped') {
                        results.skipped.push({ date: dateStr, employeeID, employeeName: r.employeeName, message: r.message });
                    } else {
                        results.failed.push({ date: dateStr, employeeID, employeeName: r.employeeName, message: r.message });
                    }
                } catch (innerError) {
                    results.failed.push({ date: dateStr, employeeID, message: innerError.message });
                }
            }
        }

        return res.status(200).json({
            success: true,
            message: `Bulk Range Check-Out Processed`,
            data: results
        });

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Override Attendance Status — Manager/HR/Admin can mark Absent, Present, Half Day, Leave-Adjust
export const HandleOverrideAttendanceStatus = async (req, res) => {
    try {
        const { employeeID, date, overrideStatus, reason, linkedLeaveID, halfDayPart, forceDeductible } = req.body;

        if (!employeeID || !date || !overrideStatus) {
            return res.status(400).json({ success: false, message: "employeeID, date, and overrideStatus are required" });
        }
        if (!VALID_OVERRIDE_STATUSES.includes(overrideStatus)) {
            return res.status(400).json({ success: false, message: `overrideStatus must be one of: ${VALID_OVERRIDE_STATUSES.filter(s => s).join(', ')}` });
        }

        // Verify employee exists and belongs to this org
        const orgAuthQuery = await getOrgAuthQuery(req);
        const employee = await Employee.findOne({ _id: employeeID, ...orgAuthQuery });
        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found or not accessible" });
        }

        const actor = {
            markedBy: req.Role || (req.AdminId ? "Admin" : "HR"),
            markedByID: req.AdminId || req.HRid || req.EMid,
            createdByModel: req.AdminId ? 'Admin' : req.HRid ? 'HumanResources' : 'Employee'
        };

        let result;
        try {
            result = await applyAttendanceOverride(employee, date, { overrideStatus, reason, linkedLeaveID, halfDayPart, forceDeductible }, actor, req);
        } catch (err) {
            return res.status(400).json({ success: false, message: err.message });
        }

        return res.status(200).json({
            success: true,
            message: `Attendance for ${result.targetDate.toISOString().split('T')[0]} overridden successfully${result.autoCreatedLeave ? ' and linked to leave' : ''}${result.reconciliationNote ? ` (${result.reconciliationNote})` : ''}`,
            data: {
                attendance: result.attendance,
                autoCreatedLeave: !!result.autoCreatedLeave,
                reconciliationNote: result.reconciliationNote || null
            }
        });

    } catch (error) {
        console.error("Override Error:", error);
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Bulk Override Attendance Status — Manager/HR/Admin
export const HandleBulkOverrideAttendanceStatus = async (req, res) => {
    try {
        const { targets, overrideStatus, reason, linkedLeaveID, halfDayPart, forceDeductible } = req.body;

        if (!targets || !Array.isArray(targets) || targets.length === 0) {
            return res.status(400).json({ success: false, message: "targets array (containing {employeeID, date}) is required" });
        }
        if (!overrideStatus) {
            return res.status(400).json({ success: false, message: "overrideStatus is required" });
        }
        if (!VALID_OVERRIDE_STATUSES.includes(overrideStatus)) {
            return res.status(400).json({ success: false, message: `overrideStatus must be one of: ${VALID_OVERRIDE_STATUSES.filter(s => s).join(', ')}` });
        }

        const orgAuthQuery = await getOrgAuthQuery(req);
        const actor = {
            markedBy: req.Role || (req.AdminId ? "Admin" : "HR"),
            markedByID: req.AdminId || req.HRid || req.EMid,
            createdByModel: req.AdminId ? 'Admin' : req.HRid ? 'HumanResources' : 'Employee'
        };

        // Manager can only override attendance for their primary subordinates (cross-org allowed).
        // Matrix is read-only.
        let primarySubIds = null;
        if (req.Role === "Manager" && req.EMid) {
            const subs = await Employee.find({ reportingManagerIDs: req.EMid }).select("_id").lean();
            primarySubIds = new Set(subs.map(s => s._id.toString()));
        }

        const results = { successful: 0, failed: 0, errors: [] };

        for (const target of targets) {
            try {
                const { employeeID, date } = target;

                if (!employeeID || !date) {
                    throw new Error("Missing employeeID or date in target");
                }

                // Manager: subordinate match authorizes; HR/Admin: use org scope.
                // IMPORTANT: re-fetch employee PER iteration (do NOT hoist into a Map outside the loop).
                // applyAttendanceOverride mutates + saves employee.leaveBalance/leaverequest for Half-Day
                // auto-leave & clearing-reversal; a hoisted stale doc would lose balance deductions on save.
                const employee = primarySubIds
                    ? (primarySubIds.has(employeeID.toString()) ? await Employee.findById(employeeID) : null)
                    : await Employee.findOne({ _id: employeeID, ...orgAuthQuery });
                if (!employee) {
                    throw new Error(`Employee ${employeeID} not found or not accessible (matrix subordinates require primary manager action)`);
                }

                // Shared core → bulk gains full parity: clearing/reversal + Half-Day auto-leave + full status list
                await applyAttendanceOverride(employee, date, { overrideStatus, reason, linkedLeaveID, halfDayPart, forceDeductible }, actor, req);

                results.successful++;
            } catch (err) {
                results.failed++;
                results.errors.push({ target, error: err.message });
            }
        }

        return res.status(200).json({
            success: true,
            message: `Bulk override completed: ${results.successful} successful, ${results.failed} failed`,
            data: results
        });

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Approve or Reject Attendance Records (Manager, HR, Admin)
export const HandleApproveAttendance = async (req, res) => {
    try {
        const { attendanceIDs, status, remark } = req.body;
        
        if (!attendanceIDs || !Array.isArray(attendanceIDs) || attendanceIDs.length === 0) {
            return res.status(400).json({ success: false, message: "Attendance IDs are required" });
        }
        
        if (!['Approved', 'Rejected'].includes(status)) {
            return res.status(400).json({ success: false, message: "Invalid status. Must be Approved or Rejected" });
        }

        const orgID = req.ORGID;
        let approvedByType = "Admin";
        let approvedByName = req.Role || "Admin";

        // Determine user type and fetch name if possible
        if (req.HRid) {
            approvedByType = "HumanResources";
            const hrUser = await Employee.findById(req.HRid);
            if (hrUser) approvedByName = `${hrUser.firstname} ${hrUser.lastname || ''}`.trim();
        } else if (req.EMid && req.Role === "Manager") {
            approvedByType = "Manager";
            const managerUser = await Employee.findById(req.EMid);
            if (managerUser) approvedByName = `${managerUser.firstname} ${managerUser.lastname || ''}`.trim();
        }

        const approvedBy = req.HRid || req.EMid || req.AdminId;

        // Build query: Manager → authorised only for their primary subordinates (cross-org OK);
        // HR/Admin → scoped to own org + descendants.
        const query = { _id: { $in: attendanceIDs } };
        if (req.EMid && req.Role === "Manager") {
            // resolveManagedEmployeeIDs, not a raw reportingManagerIDs query: primarySet is the
            // union of the legacy field and Team-entity membership, so a report linked only
            // through a Team is no longer invisible here. This is also the exact set the
            // Approval Inbox lists this queue on — the two must agree or it shows rows this
            // endpoint then refuses (utils/managerTeamScope.js).
            const { primarySet } = await resolveManagedEmployeeIDs(req.EMid);
            const primarySubIds = [...primarySet];
            if (primarySubIds.length === 0) {
                return res.status(403).json({ success: false, message: "You have no primary subordinates to approve attendance for." });
            }
            query.employee = { $in: primarySubIds };
        } else if (!req.AdminId && orgID) {
            query.organizationID = { $in: [...(await resolveScopedOrgIds(req))] };  // own tree ∪ grant — docs/ORG_SCOPE.md
        }

        const updateData = {
            'approvalDetails.status': status,
            'approvalDetails.approvedBy': approvedBy,
            'approvalDetails.approvedByType': approvedByType,
            'approvalDetails.approvedByName': approvedByName,
            'approvalDetails.approvedAt': new Date(),
        };
        
        if (remark) {
            updateData['approvalDetails.remark'] = remark;
        }

        const result = await Attendance.updateMany(query, { $set: updateData });

        logAction(req, status === 'Approved' ? "APPROVE" : "REJECT", "Attendance", null, "Attendance",
            null, { attendanceIDs, status, approvedBy, approvedByType, approvedByName, matched: result?.matchedCount || 0, modified: result?.modifiedCount || 0 },
            `Attendance ${status} by ${approvedByName} (${result?.modifiedCount || 0} records)`);

        // ── Arrear Trigger: check if approved/rejected attendance affects locked salary months ──
        try {
            const affectedRecords = await Attendance.find({ _id: { $in: attendanceIDs } }).select('employee date organizationID').lean();
            for (const rec of affectedRecords) {
                const d = new Date(rec.date);
                await checkAndCreateArrear({
                    employeeID: rec.employee,
                    organizationID: rec.organizationID,
                    month: d.getMonth() + 1,
                    year: d.getFullYear(),
                    reasonType: 'ATTENDANCE_CORRECTED',
                    reason: `Attendance ${status.toLowerCase()} after salary lock`,
                    createdBy: approvedBy,
                    createdByModel: approvedByType === 'HumanResources' ? 'HumanResources' : approvedByType === 'Manager' ? 'Employee' : 'Admin'
                });
            }
        } catch (_) {}

        return res.status(200).json({
            success: true,
            message: `Successfully ${status.toLowerCase()} ${result.modifiedCount} attendance records.`,
            data: result
        });

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};
