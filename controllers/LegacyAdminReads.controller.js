// LegacyAdminReads.controller.js — pure relocation from Admin.controller.js (Phase 2 of
// ADMIN_CONTROLLER_MODULARIZATION_PLAN.md). These are the old `/api/v1/admin/*` read-only
// duplicates — the frontend now calls the unified `/department/all`, `/attendance/all`,
// `/employee/all` etc. routes instead, but these stay wired for backward compat (mobile —
// never delete, see project_admin_hr_redux_unification). Zero logic change: verbatim move.

import { Organization } from "../models/Organization.model.js"
import { HumanResources } from "../models/HR.model.js"
import { Employee } from "../models/Employee.model.js"
import { Attendance } from "../models/Attendance.model.js"
import { Salary } from "../models/Salary.model.js"
import { SalarySet } from "../models/SalarySet.model.js"
import { GenerateRequest, DEVICE_REQUEST_TITLES } from "../models/GenerateRequest.model.js"
import { Leave } from "../models/Leave.model.js"
import { LeaveType } from "../models/LeaveType.model.js"
import { Notice } from "../models/Notice.model.js"
import { Department } from "../models/Department.model.js"
import { Designation } from "../models/Designation.model.js"
import { WorkingHours } from "../models/WorkingHours.model.js"
import { ShiftSchedule } from "../models/ShiftSchedule.model.js"
import { EmployeeShift } from "../models/EmployeeShift.model.js"
import { ON_LEAVE_STATUSES, buildOnLeaveStatusResolverForEmployees } from "../utils/leaveStatus.js"
import { resolveGraceBandConfig, resolveDayBandStatus, bandCycleFloor } from "../utils/graceBands.js"
import { createOrgEntity } from "../utils/orgEntityFactory.js"
import { fetchDescendantOrganizationIds, fetchAncestorOrganizationIds } from "../utils/hierarchy.js"
import { computeSalaryListMeta, SALARY_LINE_DISPLAY_FIELDS } from "../utils/salaryListMeta.js"
import { validateParentEntity } from "../utils/hierarchyHelpers.js"
import { validateOrgMove } from "../utils/orgEntityMove.js"
import { logAction } from "../utils/logger.js"
import { PUNCH_MODE_INHERIT } from "../config/enums.js"
import { deputedInEmployeeIDs, resolveAssignmentsBulk } from "../utils/assignmentResolver.js"
import { fillDeputedHostFields } from "../utils/deputationVisibility.js"
import { calculateLeaveDays } from "../utils/leaveCalculations.js"
import { getEffectiveGrant } from "../utils/leaveProRata.js"
import { normalizeDate } from "./Admin.controller.js"

// Helper function to calculate total working hours from logs
const calculateTotalWorkingHours = (logs) => {
    if (!logs || logs.length === 0) return 0;

    let totalMinutes = 0;
    logs.forEach(log => {
        if (log.checkIn && log.checkOut) {
            const diff = new Date(log.checkOut) - new Date(log.checkIn);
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

    // Last check-out is the latest check-in time (only if all sessions are closed)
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

// Merge a grace-band statusMark ('Half-Day'/'Absent') into a grid status
// ('Half Day' with a space vocabulary). More-severe wins; leaves overrides alone.
const applyBandStatusMark = (currentStatus, statusMark) => {
    if (!statusMark) return currentStatus;
    if (!['Present', 'Half Day', 'Absent'].includes(currentStatus)) return currentStatus;
    const sev = { 'Present': 0, 'Half Day': 1, 'Absent': 2 };
    const markLocal = statusMark === 'Half-Day' ? 'Half Day' : 'Absent';
    return sev[markLocal] > sev[currentStatus] ? markLocal : currentStatus;
};

// Get All Attendance for Admin
export const HandleGetAllAttendanceForAdmin = async (req, res) => {
    try {
        const { organizationID, hrID, employeeID, startDate, endDate, status } = req.query;

        // Compute descendant org IDs once — reused for attendance, employee, and leave queries
        const descendantIds = (organizationID && organizationID !== "all")
            ? await fetchDescendantOrganizationIds(organizationID)
            : [];
        const orgIdFilter = (organizationID && organizationID !== "all")
            ? { $in: [organizationID, ...descendantIds] }
            : null;

        let query = {};
        let scopedOrgIds = null;

        if (orgIdFilter) {
            query.organizationID = orgIdFilter;
            scopedOrgIds = orgIdFilter.$in;
        }

        if (hrID) {
            const hr = await HumanResources.findById(hrID).select("organizationID");
            if (hr && hr.organizationID) {
                query.organizationID = hr.organizationID;
                scopedOrgIds = [hr.organizationID];
            }
        }

        if (employeeID) {
            query.employee = employeeID;
        } else {
            // Default: Filter attendance only for Active employees
            const employeeFilter = { status: 'Active' };
            if (query.organizationID) {
                employeeFilter.organizationID = query.organizationID;
            }
            const activeEmployees = await Employee.find(employeeFilter).select('_id').lean();
            const activeIds = activeEmployees.map(e => e._id);

            // Deputation (docs/DEPUTATION.md §3): Attendance.organizationID is always
            // stamped with the employee's HOME org and never changes, so an employee
            // deputed IN to this org set (attendanceOwner resolving here) fails the plain
            // organizationID filter above no matter how it's built — same reasoning as
            // HandleGetAllEmployees' deputedInEmployeeIDs union earlier in this file, but
            // attendance additionally respects the per-employee attendanceOwner axis (a
            // deputed employee whose attendanceOwner is still 'home' should not show here
            // just because they're deputed in).
            if (scopedOrgIds) {
                const candidateIDs = await deputedInEmployeeIDs(scopedOrgIds);
                if (candidateIDs.length > 0) {
                    const resolved = await resolveAssignmentsBulk(candidateIDs, new Date());
                    const allowed = new Set(scopedOrgIds.map(o => o?.toString()));
                    for (const id of candidateIDs) {
                        const r = resolved.get(id.toString());
                        if (r?.isDeputed && allowed.has(r.attendanceOrgID?.toString())) {
                            activeIds.push(id);
                        }
                    }
                }
                // Their real Attendance rows live under their HOME org, not this filtered
                // set — the now-complete employee id list is what actually surfaces them,
                // so the organizationID filter itself must be dropped, not kept alongside it.
                delete query.organizationID;
            }
            query.employee = { $in: activeIds };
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

        const attendanceRecords = await Attendance.find(query)
            .populate({
                path: "employee",
                select: "firstname lastname email department designation status",
                populate: [
                    { path: "department", select: "name" },
                    { path: "designation", select: "name" }
                ]
            })
            .populate("organizationID", "name")
            .sort({ date: -1, createdAt: -1 });

        // Same host-side department/designation fallback as the Employees List — this
        // handler nest-populates employee.department independently, so that earlier fix
        // (applied to the top-level employees array elsewhere) never reached these rows.
        await fillDeputedHostFields(attendanceRecords.map(r => r.employee).filter(Boolean));

        // ── Fire-and-forget geocoding (does NOT block the response) ──────────────
        // Bulk backfill DISABLED — was calling Google Geocoding API for every attendance log
        // missing locationName, causing massive API bills (hundreds of calls per page load).
        // Location names should be resolved at check-in time by frontend/mobile, not retroactively.

        // ── Batch-preload shift assignments (replaces N+1 per-record DB calls) ──
        const allEmpIds = [...new Set(attendanceRecords.map(r =>
            (r.employee?._id || r.employee)?.toString()
        ).filter(Boolean))];

        const dateFrom = startDate ? new Date(startDate) : null;
        const dateTo   = endDate   ? new Date(endDate)   : null;

        // All shift overrides, assignments, WH configs and the org tree — fetched
        // in parallel (independent queries, one round-trip of wall-clock instead of four)
        const [scheduleOverrides, shiftAssignments, orgWHConfigs, allOrgs] = await Promise.all([
            // All schedule overrides in the date range for these employees
            ShiftSchedule.find({
                employeeID: { $in: allEmpIds },
                ...(dateFrom || dateTo ? { date: { ...(dateFrom && { $gte: dateFrom }), ...(dateTo && { $lte: dateTo }) } } : {})
            }).populate('shiftID').lean(),
            // All active shift assignments for these employees (date range overlap)
            EmployeeShift.find({
                employeeID: { $in: allEmpIds },
                isActive: true,
                ...(dateTo ? { effectiveFrom: { $lte: dateTo } } : {}),
                $or: [{ effectiveTo: null }, ...(dateFrom ? [{ effectiveTo: { $gte: dateFrom } }] : [{ effectiveTo: { $exists: false } }])]
            }).populate('shiftID').lean(),
            // WorkingHours per org (for fallback shift info)
            WorkingHours.find({ isActive: true }).lean(),
            // Org hierarchy for threshold resolution
            Organization.find({}).select('_id parentOrganization').lean(),
        ]);

        // Build map: empId:dateMs → shift
        const scheduleMap = new Map();
        for (const s of scheduleOverrides) {
            if (s.shiftID) {
                const key = `${s.employeeID.toString()}:${new Date(s.date).setHours(0,0,0,0)}`;
                scheduleMap.set(key, s.shiftID);
            }
        }

        // Build map: empId → sorted array of assignments (latest effectiveFrom first)
        const assignmentMap = new Map();
        for (const a of shiftAssignments) {
            const eid = a.employeeID.toString();
            if (!assignmentMap.has(eid)) assignmentMap.set(eid, []);
            assignmentMap.get(eid).push(a);
        }
        for (const [, arr] of assignmentMap) {
            arr.sort((a, b) => new Date(b.effectiveFrom) - new Date(a.effectiveFrom));
        }

        const orgWHMap = new Map(orgWHConfigs.map(c => [c.organizationID?.toString(), c]));

        // Inline shift resolver — no DB round-trip per record
        const resolveShiftInfo = (empId, date) => {
            const dateMs = new Date(date).setHours(0, 0, 0, 0);
            const schedKey = `${empId}:${dateMs}`;

            // 1. Schedule override (exact date match)
            const override = scheduleMap.get(schedKey);
            if (override) return {
                shiftStartTime: override.startTime,
                shiftEndTime:   override.endTime,
                shiftGraceMinutes: override.graceMinutes
            };

            // 2. Active shift assignment valid for this date
            const assignments = assignmentMap.get(empId) || [];
            for (const a of assignments) {
                const from = new Date(a.effectiveFrom).setHours(0,0,0,0);
                const to   = a.effectiveTo ? new Date(a.effectiveTo).setHours(23,59,59,999) : Infinity;
                if (dateMs >= from && dateMs <= to && a.shiftID) {
                    return {
                        shiftStartTime: a.shiftID.startTime,
                        shiftEndTime:   a.shiftID.endTime,
                        shiftGraceMinutes: a.shiftID.graceMinutes
                    };
                }
            }

            // 3. Fallback — org working hours config
            return null;
        };

        // Working Hours and org hierarchy for threshold resolution (allOrgs preloaded above).
        const orgMap = new Map(allOrgs.map(o => [o._id.toString(), o]));
        const whMap = orgWHMap; // already populated per unique org above

        // Resolve the effective (hierarchy-aware) WorkingHours config for an org.
        const resolveWHC = (orgID) => {
            let cfg = null, currentId = orgID?.toString(); const visited = new Set();
            while (currentId && !cfg && !visited.has(currentId)) {
                visited.add(currentId);
                cfg = whMap.get(currentId);
                if (!cfg) currentId = orgMap.get(currentId)?.parentOrganization?.toString();
            }
            return cfg || null;
        };

        // Build recordsWithShiftInfo without any await per record
        const recordsWithShiftInfo = attendanceRecords.map(record => {
            const empId = (record.employee?._id || record.employee)?.toString();
            const orgId = (record.organizationID?._id || record.organizationID)?.toString();
            const resolved = resolveShiftInfo(empId, record.date);
            let shiftInfo = {};
            if (resolved) {
                shiftInfo = resolved;
            } else {
                // No shift assigned (or Shift module disabled for this org) — fall back to
                // the org's configured default day-start/end time (WorkingHours.dayStartTime/
                // dayEndTime), hierarchy-aware. shiftStartTime is null (never "09:00") when
                // the org hasn't configured a default either — there is no real basis to judge
                // lateness against, so the client must show no Late/On-Time verdict rather than
                // assume 9 AM. Keep in sync with Attendance.controller.js's computeOrgFallbackLate
                // and monthlyAttendanceReportEngine.js.
                const whc = resolveWHC(orgId) || {};
                shiftInfo = {
                    shiftStartTime:            whc.dayStartTime || null,
                    shiftEndTime:              whc.dayEndTime || null,
                    shiftGraceMinutes:         whc.graceMinutes           ?? 15,
                    shiftCheckOutGraceMinutes: whc.checkOutGraceMinutes   ?? 0,
                    standardWorkingHours:      whc.standardWorkingHours   ?? 9,
                };
            }
            return { record, shiftInfo };
        });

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

        // ── Grace-bands pre-pass (Scheduler): per-employee free-count, ascending ──
        // Uses the already-resolved inline shiftInfo (start time + firstCheckIn) to
        // derive raw minutes-late; no extra DB round-trip.
        const bandByRecordId = new Map();
        {
            const byEmp = new Map();
            for (const rw of recordsWithShiftInfo) {
                if (rw.record.overrideStatus) continue;
                const empId = (rw.record.employee?._id || rw.record.employee)?.toString();
                if (!empId) continue;
                if (!byEmp.has(empId)) byEmp.set(empId, []);
                byEmp.get(empId).push(rw);
            }
            // Prepend cycle-prefix days (before the display range) for free-count
            // accuracy on partial ranges. Prefix rows advance the counter only.
            if (startDate && byEmp.size) {
                const rs = normalizeDate(new Date(startDate));
                const floor = bandCycleFloor(rs);
                if (floor < rs) {
                    const prefix = await Attendance.find({
                        employee: { $in: [...byEmp.keys()] }, date: { $gte: floor, $lt: rs }
                    }).select('date logs overrideStatus employee organizationID').lean();
                    for (const record of prefix) {
                        if (record.overrideStatus) continue;
                        const empId = record.employee?.toString();
                        if (!byEmp.has(empId)) continue;
                        const orgId = record.organizationID?.toString();
                        const resolved = resolveShiftInfo(empId, record.date);
                        const shiftInfo = resolved || { shiftStartTime: resolveWHC(orgId)?.dayStartTime || null };
                        byEmp.get(empId).push({ record, shiftInfo });
                    }
                }
            }
            for (const rws of byEmp.values()) {
                rws.sort((a, b) => new Date(a.record.date) - new Date(b.record.date));
                const freeUsed = new Map();
                for (const { record, shiftInfo } of rws) {
                    const orgID = record.employee?.organizationID?._id || record.employee?.organizationID || record.organizationID;
                    const bandCfg = resolveGraceBandConfig(resolveWHC(orgID), null);
                    if (bandCfg.mode !== 'Bands') continue;
                    const filo = getFILOTimes(record.logs);
                    if (!filo.firstCheckIn || !shiftInfo?.shiftStartTime) continue;
                    const ci = new Date(filo.firstCheckIn);
                    const [sH, sM] = shiftInfo.shiftStartTime.split(':').map(Number);
                    const rawLateBy = (ci.getHours() * 60 + ci.getMinutes()) - (sH * 60 + sM);
                    const th = getThresholds(orgID);
                    let raw = (new Date(filo.lastCheckOut || filo.firstCheckIn) - ci) / 3600000; if (raw < 0) raw += 24;
                    const worked = Math.min(raw + th.checkOutGrace, th.stdHours);
                    const res = resolveDayBandStatus({
                        bandCfg, rawLateByMin: rawLateBy,
                        effectiveHoursMet: filo.lastCheckOut ? worked >= th.present : false,
                        date: record.date, freeUsed
                    });
                    if (res) bandByRecordId.set(record._id.toString(), res);
                }
            }
        }

        // Add calculated fields
        let attendanceWithCalculations = recordsWithShiftInfo.map(({ record, shiftInfo }) => {
            const orgID = record.employee?.organizationID?._id || record.employee?.organizationID || record.organizationID;
            const { present: thresholdPresent, halfDay: thresholdHalfDay, stdHours: thresholdStdHours, checkOutGrace: thresholdCoGrace } = getThresholds(orgID);

            const totalHours = calculateTotalWorkingHours(record.logs);
            const filoData = getFILOTimes(record.logs);

            let computedStatus = "No Check-In";
            if (filoData.hasActiveSession) {
                const recordDate = new Date(record.date);
                recordDate.setHours(0, 0, 0, 0);
                const todayMidnight = new Date();
                todayMidnight.setHours(0, 0, 0, 0);
                computedStatus = recordDate < todayMidnight ? "Incomplete" : "Check-In";
            } else if (filoData.firstCheckIn && filoData.lastCheckOut) {
                let rawHoursWorked = (new Date(filoData.lastCheckOut) - new Date(filoData.firstCheckIn)) / (1000 * 60 * 60);
                if (rawHoursWorked < 0) rawHoursWorked += 24;
                const hoursWorked = Math.min(rawHoursWorked + thresholdCoGrace, thresholdStdHours);

                if (hoursWorked >= thresholdPresent) {
                    computedStatus = "Present";
                } else if (hoursWorked >= thresholdHalfDay) {
                    computedStatus = "Half Day";
                } else {
                    computedStatus = "Absent";
                }
            } else if (totalHours > 0) {
                // Fallback for cases where totalHours is set but FILO is missing
                const adjustedTotalHours = Math.min(totalHours + thresholdCoGrace, thresholdStdHours);
                if (adjustedTotalHours >= thresholdPresent) {
                    computedStatus = "Present";
                } else if (adjustedTotalHours >= thresholdHalfDay) {
                    computedStatus = "Half Day";
                } else {
                    computedStatus = "Incomplete";
                }
            }

            let status = record.overrideStatus || computedStatus;

            // Tiered grace-bands: downgrade status + surface reason (from pre-pass).
            let lateBandApplied = null;
            const bandRes = bandByRecordId.get(record._id.toString());
            if (bandRes && !record.overrideStatus) {
                status = applyBandStatusMark(status, bandRes.statusMark);
                lateBandApplied = bandRes.lateBandApplied;
            }

            return {
                ...record.toObject ? record.toObject() : record,
                ...shiftInfo,
                totalWorkingHours: totalHours,
                checkInCount: record.logs.length,
                status: status,
                late: bandRes ? bandRes.isLate : undefined,
                minutesLate: bandRes ? bandRes.lateMinutes : undefined,
                lateBandApplied
            };
        });

        // Filter by status (client-side filtering after calculation)
        if (status) {
            attendanceWithCalculations = attendanceWithCalculations.filter(record =>
                record.status.toLowerCase() === status.toLowerCase()
            );
        }

        // Fetch Approved Leaves to merge into response for Scheduler
        // (incl. intermediate Manager/HR approvals → render as L, not A)
        let leaveQuery = { status: { $in: ON_LEAVE_STATUSES } };

        if (employeeID) {
            leaveQuery.employee = employeeID;
            if (orgIdFilter) leaveQuery.organizationID = orgIdFilter;
            if (hrID) {
                const hr = await HumanResources.findById(hrID).select("organizationID");
                if (hr && hr.organizationID) leaveQuery.organizationID = hr.organizationID;
            }
        } else {
            // Deputation (docs/DEPUTATION.md §15.5): scope this by the SAME employee set the
            // attendance query resolved above — which is the org-filtered Active list already
            // unioned with everyone deputed IN to this org set, and whose `organizationID`
            // filter was deliberately deleted. `Leave.organizationID`, exactly like
            // `Attendance.organizationID`, is stamped with the employee's HOME org and never
            // changes, so an AND on it can never match a deputed-in row: keeping the org
            // filter here (which is what this did) dropped every leave belonging to someone
            // deputed into the org being viewed, and the Attendance Calendar painted them
            // ABSENT on days they were on approved leave — found 2026-09-05 on Anshu Saini
            // (home SALON BASICS, deputed to Salon India Technologies).
            leaveQuery.employee = query.employee;
            if (query.organizationID) leaveQuery.organizationID = query.organizationID;
        }

        // Date Range for Leaves (Overlap)
        if (startDate || endDate) {
            // Leave Start <= Query End AND Leave End >= Query Start
            if (endDate) {
                const end = normalizeDate(new Date(endDate));
                end.setHours(23, 59, 59, 999);
                leaveQuery.startdate = { $lte: end };
            }
            if (startDate) {
                leaveQuery.enddate = { $gte: normalizeDate(new Date(startDate)) };
            }
        }

        const leaves = await Leave.find(leaveQuery)
            // `organizationID` is selected so the resolver below reads it off these documents
            // instead of re-fetching every employee to find it.
            .populate("employee", "firstname lastname email department designation organizationID")
            .populate("leaveType")
            .lean();

        // Per-employee leaveApprovalMode: the query used the superset; drop leaves whose status
        // doesn't count under the policy that governs THAT EMPLOYEE (FinalApproval → only
        // "Approved" renders as L). Keyed by employee, not by `leave.organizationID`, because a
        // deputed employee's policy follows `leavePolicyOrgID` while their Leave rows stay
        // stamped with the home org — see utils/leaveStatus.js. Hierarchy-aware.
        const onLeaveStatusesFor = await buildOnLeaveStatusResolverForEmployees(
            leaves.map(l => l.employee).filter(Boolean)
        );

        const leaveRecords = [];
        for (const leave of leaves) {
            if (!onLeaveStatusesFor(leave.employee?._id || leave.employee).includes(leave.status)) continue;
            const start = new Date(leave.startdate);
            const end = new Date(leave.enddate);

            // Iterate days
            for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
                // Filter strictly by query date range if it exists
                let inRange = true;
                if (startDate && d < new Date(startDate)) inRange = false;
                if (endDate && d > new Date(endDate)) inRange = false; // Assuming end of day

                if (inRange) {
                    const leaveStatus = (leave.durationType === "Half Day" || leave.isHalfDay) ? "Half Day" : "Leave";

                    leaveRecords.push({
                        _id: leave._id, // use leave ID for key uniqueness if possible
                        employee: leave.employee,
                        date: new Date(d),
                        status: leaveStatus,
                        logs: [],
                        organizationID: leave.organizationID,
                        checkInCount: 0,
                        totalWorkingHours: 0
                    });
                }
            }
        }

        // Merge Attendance and Leaves
        const finalData = [...attendanceWithCalculations, ...leaveRecords];

        // Final Status Filter (if applied to Leaves too)
        let filteredData = finalData;
        if (status) {
            filteredData = finalData.filter(record => record.status.toLowerCase() === status.toLowerCase());
        }

        return res.status(200).json({ success: true, data: filteredData });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Get All Salaries for Admin
export const HandleGetAllSalariesForAdmin = async (req, res) => {
    try {
        const { organizationID, hrID, employeeID, status, search = "" } = req.query;
        const { page, limit } = req.query;

        // Resolve the org scope once (selected org + descendants, or the HR's org).
        let orgScope = null;
        if (organizationID && organizationID !== "all") {
            const descendantIds = await fetchDescendantOrganizationIds(organizationID);
            orgScope = { $in: [organizationID, ...descendantIds] };
        } else if (hrID && hrID !== "all") {
            const hr = await HumanResources.findById(hrID).select("organizationID");
            if (hr?.organizationID) orgScope = hr.organizationID;
        }

        const displayPopulate = (q) => q
            .populate({
                path: "employee",
                select: "firstname lastname empCode department organizationID",
                populate: { path: "organizationID", select: "name" }
            })
            .populate({ path: 'salarySets.set', select: SALARY_LINE_DISPLAY_FIELDS })
            .populate("organizationID", "name")
            .sort({ createdAt: -1 });

        // ── Single-employee mode (Salary Revision dialogs) — no pagination / meta ──
        if (employeeID) {
            const query = { employee: employeeID };
            if (orgScope) query.organizationID = orgScope;
            const salaries = await displayPopulate(Salary.find(query));
            return res.status(200).json({ success: true, data: salaries });
        }

        // ── List mode: restrict to Active employees (+ optional name/code search) ──
        const empFilter = { status: 'Active' };
        if (orgScope) empFilter.organizationID = orgScope;
        if (search) {
            const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const rx = new RegExp(escaped, "i");
            empFilter.$or = [
                { firstname: rx }, { lastname: rx }, { empCode: rx },
                { $expr: { $regexMatch: { input: { $concat: [{ $ifNull: ["$firstname", ""] }, " ", { $ifNull: ["$lastname", ""] }] }, regex: escaped, options: "i" } } },
            ];
        }
        const activeEmployees = await Employee.find(empFilter).select('_id');
        const activeIds = activeEmployees.map(e => e._id);

        const baseQuery = { employee: { $in: activeIds } };
        if (orgScope) baseQuery.organizationID = orgScope;

        // Aggregates (status counts, footer totals, dynamic-column union) over the
        // whole org/search-filtered set — lean scan, no employee populate.
        const leanSalaries = await Salary.find(baseQuery)
            .select('status basicpay bonuses netpay totalSalary ctcMonthly ctcAnnual currency salarySets')
            .populate({ path: 'salarySets.set', select: SALARY_LINE_DISPLAY_FIELDS })
            .lean();
        const meta = computeSalaryListMeta(leanSalaries, status);

        const displayQuery = { ...baseQuery };
        if (status && status !== "all") displayQuery.status = status;
        const total = status && status !== "all" ? (meta.counts[status] || 0) : meta.counts.all;

        let salaryQuery = displayPopulate(Salary.find(displayQuery));
        let pagination = { total, page: 1, limit: total || 1, pages: 1 };
        if (page && limit) {
            const pageNum = Math.max(1, parseInt(page, 10) || 1);
            const limitNum = Math.min(500, Math.max(1, parseInt(limit, 10) || 50));
            salaryQuery = salaryQuery.skip((pageNum - 1) * limitNum).limit(limitNum);
            pagination = { total, page: pageNum, limit: limitNum, pages: Math.ceil(total / limitNum) || 1 };
        }
        const salaries = await salaryQuery;

        return res.status(200).json({
            success: true,
            data: salaries,
            pagination,
            counts: meta.counts,
            totals: meta.totals,
            components: meta.components,
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Get All Salary Sets for Admin
export const HandleGetAllSalarySetsForAdmin = async (req, res) => {
    try {
        const { organizationID, hrID } = req.query;
        let query = {};

        if (organizationID && organizationID !== "all") {
            const descendantIds = await fetchDescendantOrganizationIds(organizationID);
            query.organizationID = { $in: [organizationID, ...descendantIds] };
        }
        if (hrID && hrID !== "all") {
            const hr = await HumanResources.findById(hrID).select("organizationID");
            if (hr?.organizationID) query.organizationID = hr.organizationID;
        }

        const salarySets = await SalarySet.find(query)
            .populate("organizationID", "name")
            .sort({ createdAt: -1 });

        return res.status(200).json({ success: true, data: salarySets });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Get All Requests for Admin
export const HandleGetAllRequestsForAdmin = async (req, res) => {
    try {
        const { organizationID, hrID, employeeID, status, category } = req.query;
        let query = {};

        if (organizationID && organizationID !== "all") {
            const descendantIds = await fetchDescendantOrganizationIds(organizationID);
            query.organizationID = { $in: [organizationID, ...descendantIds] };
        }
        if (hrID && hrID !== "all") {
            const hr = await HumanResources.findById(hrID).select("organizationID");
            if (hr?.organizationID) query.organizationID = hr.organizationID;
        }
        if (employeeID) {
            query.employee = employeeID;
        } else {
            const activeEmployees = await Employee.find({ ...query, status: 'Active' }).select('_id');
            const activeIds = activeEmployees.map(e => e._id);
            query.employee = { $in: activeIds };
        }
        if (status && status !== "all") query.status = status;

        // Backend-enforced module split, mirrors HandleAllGenerateRequest — "General" excludes
        // device registry requests (matching legacy docs by title too, since `category` didn't
        // exist before this field was added) so they never leak into the admin Requests page.
        if (category === "Device") {
            query.$or = [{ category: "Device" }, { requesttitle: { $in: DEVICE_REQUEST_TITLES } }]
        } else if (category === "General") {
            query.category = { $ne: "Device" }
            query.requesttitle = { $nin: DEVICE_REQUEST_TITLES }
        }

        const requests = await GenerateRequest.find(query)
            .populate("employee", "firstname lastname empCode")
            .populate("department", "name")
            .populate("organizationID", "name")

        // Hierarchical Sort: Pending first, then Approved, then Rejected. Then by createdAt desc.
        const statusOrder = { "Pending": 1, "Approved": 2, "Rejected": 3 };
        const sortedRequests = requests.sort((a, b) => {
            const orderA = statusOrder[a.status] || 99;
            const orderB = statusOrder[b.status] || 99;
            if (orderA !== orderB) return orderA - orderB;
            return new Date(b.createdAt) - new Date(a.createdAt);
        });

        return res.status(200).json({ success: true, data: sortedRequests });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Get All Leaves for Admin
export const HandleGetAllLeavesForAdmin = async (req, res) => {
    try {
        const { organizationID, hrID, employeeID, status, startDate, endDate } = req.query;
        let query = {};

        if (organizationID && organizationID !== "all") {
            const descendantIds = await fetchDescendantOrganizationIds(organizationID);
            query.organizationID = { $in: [organizationID, ...descendantIds] };
        }
        if (hrID && hrID !== "all") {
            const hr = await HumanResources.findById(hrID).select("organizationID");
            if (hr?.organizationID) query.organizationID = hr.organizationID;
        }
        if (employeeID) {
            query.employee = employeeID;
        } else {
            const activeEmployees = await Employee.find({ ...query, status: 'Active' }).select('_id');
            const activeIds = activeEmployees.map(e => e._id);
            query.employee = { $in: activeIds };
        }

        if (status && status !== "all") query.status = status;

        // Filter by date range
        if (startDate || endDate) {
            query.startdate = {};
            if (startDate) query.startdate.$gte = normalizeDate(new Date(startDate));
            if (endDate) {
                const end = normalizeDate(new Date(endDate));
                end.setHours(23, 59, 59, 999);
                // Assuming we want leaves that start within range or overlap logic? 
                // For simplicity matching startdate within range as per common requirement
                query.startdate.$lte = end;
            }
        }

        const leaves = await Leave.find(query)
            .populate("employee", "firstname lastname empCode department")
            .populate("leaveType", "name description maxDays isHalfDay")
            .populate("originalLeaveTypeID", "name")
            .populate("organizationID", "name")
            .sort({ createdAt: -1 });

        return res.status(200).json({ success: true, data: leaves });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Get All Leave Types for Admin
export const HandleGetAllLeaveTypesForAdmin = async (req, res) => {
    try {
        const { organizationID } = req.query;
        let query = {};

        if (organizationID && organizationID !== "all") {
            const descendantIds = await fetchDescendantOrganizationIds(organizationID);
            query.organizationID = { $in: [organizationID, ...descendantIds] };
        }

        const leaveTypes = await LeaveType.find(query)
            .populate("organizationID", "name")
            .sort({ createdAt: -1 });

        return res.status(200).json({ success: true, data: leaveTypes });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Get All Notices for Admin
export const HandleGetAllNoticesForAdmin = async (req, res) => {
    try {
        const { organizationID } = req.query;
        let query = {};

        if (organizationID && organizationID !== "all") {
            const descendantIds = await fetchDescendantOrganizationIds(organizationID);
            query.organizationID = { $in: [organizationID, ...descendantIds] };
        }

        // ⚠️ Twin of HandleAllNotice in controllers/Notice.controller.js — keep the populate
        // list and the sort IN STEP with it. `designations` was added to the Notice model
        // without reaching this copy, so a designation-targeted notice came back with raw
        // ObjectIds and rendered its audience as empty; the pinned-first sort was missing for
        // the same reason. A field added to one twin and not the other is invisible until
        // someone looks at the screen.
        const notices = await Notice.find(query)
            .populate("employee employees", "firstname lastname empCode")
            .populate("department departments", "name")
            .populate("designations", "name")
            .populate("teams", "name color")
            .populate("createdby", "firstname lastname name")
            .populate("organizationID", "name")
            .sort({ isPinned: -1, createdAt: -1 });

        return res.status(200).json({ success: true, data: notices });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Get All Employees Leave Balances for Admin
export const HandleGetAllEmployeesLeaveBalancesForAdmin = async (req, res) => {
    try {
        const { organizationID } = req.query;
        let employeeQuery = {};
        let descendantIds = [];
        let scopedOrgIds = [];
        if (organizationID && organizationID !== "all") {
            descendantIds = await fetchDescendantOrganizationIds(organizationID);
            scopedOrgIds = [organizationID, ...descendantIds];
            employeeQuery.organizationID = { $in: scopedOrgIds };
        }

        // Per-org leave-year window — never assume April. Falls back to model
        // default (4 = April) inside getLeaveYearWindow when leaveYearStart is unset.
        const { getLeaveYearWindow } = await import("../utils/fiscalYear.js");
        const _now = new Date();
        const orgQuery = scopedOrgIds.length ? { _id: { $in: scopedOrgIds } } : {};
        const orgDocs  = await Organization.find(orgQuery).select("leaveYearStart").lean();
        const orgWindowMap = new Map();
        for (const o of orgDocs) orgWindowMap.set(o._id.toString(), getLeaveYearWindow(o.leaveYearStart, _now));

        // The populate.match is a single Mongo filter, so it must cover the
        // widest window across all orgs in scope. Per-org trimming happens
        // in-memory while computing each employee's `takenDays`.
        let widestStart = null, widestEnd = null;
        for (const w of orgWindowMap.values()) {
            if (!widestStart || w.start < widestStart) widestStart = w.start;
            if (!widestEnd   || w.end   > widestEnd)   widestEnd   = w.end;
        }
        if (!widestStart) { // No orgs in scope (e.g. "all" with no orgs) — fall back to default window
            const w = getLeaveYearWindow(null, _now);
            widestStart = w.start; widestEnd = w.end;
        }

        // Get all active employees for the organization(s)
        employeeQuery.status = "Active";
        const employees = await Employee.find(employeeQuery)
            .populate({
                path: "leaveBalance.leaveType",
                select: "name description maxDays isPaid"
            })
            .populate({
                path: "leaverequest",
                select: "leaveType startdate enddate status isHalfDay",
                // Superset at DB; re-filtered per employee's org (leaveApprovalMode) in memory below.
                match: { status: { $in: ON_LEAVE_STATUSES }, startdate: { $gte: widestStart, $lte: widestEnd } }
            })
            .populate("department", "name")
            .populate("designation", "name")
            .populate("organizationID", "name")
            .select("firstname lastname empCode email contactnumber department designation gender maritalStatus leaveBalance leaverequest organizationID compOffBalance leavePlanID joiningDate confirmationDate bankAccountNumber bankName panNumber uanNumber epfNumber esiNumber")
            .lean()
        await fillDeputedHostFields(employees)

        // Get all active leave types for ALL orgs in scope (parent + descendants)
        let leaveTypeQuery = { isActive: true };
        if (organizationID && organizationID !== "all") {
            leaveTypeQuery.organizationID = { $in: [organizationID, ...descendantIds] };
        }
        const allLeaveTypes = await LeaveType.find(leaveTypeQuery).select("name description maxDays isPaid isHalfDay leaveFor organizationID allocationMode accrualFrequency carryForwardPeriod encashmentEnabled maxEncashableDays eligibilityRule").lean()

        // F2 — Pre-fetch all referenced LeavePlans so we can apply plan filtering + overrides per employee
        const referencedPlanIDs = [...new Set(employees.filter(e => e.leavePlanID).map(e => e.leavePlanID.toString()))]
        const planById = new Map()
        if (referencedPlanIDs.length > 0) {
            const { LeavePlan } = await import("../models/LeavePlan.model.js")
            const plans = await LeavePlan.find({ _id: { $in: referencedPlanIDs }, isActive: true }).lean()
            for (const p of plans) planById.set(p._id.toString(), p)
        }
        const { isEligibleAsOf } = await import("../utils/eligibilityResolver.js")

        // F3 — pre-aggregate ALL adjustments for visible employees × leave types in ONE query
        const { sumAdjustmentsBulk: _sumAdjBulk, getAdjustmentsForPair: _getAdjPair } = await import("../utils/leaveAdjustmentEngine.js")
        const _adjMap = await _sumAdjBulk(
            employees.map(e => e._id),
            allLeaveTypes.map(lt => lt._id),
            new Date()
        )

        // Group leave types by Org ID for faster lookup
        const leaveTypesByOrg = {};
        allLeaveTypes.forEach(lt => {
            const orgId = lt.organizationID?.toString();
            if (orgId) {
                if (!leaveTypesByOrg[orgId]) leaveTypesByOrg[orgId] = [];
                leaveTypesByOrg[orgId].push(lt);
            }
        });

        // Hierarchy-aware per-EMPLOYEE leaveApprovalMode resolver (group config cascades to
        // children; a deputed employee resolves through `leavePolicyOrgID`, not their home org).
        const onLeaveStatusesFor = await buildOnLeaveStatusResolverForEmployees(employees);

        // Process each employee's leave balances
        const employeesLeaveBalances = employees.map(employee => {
            const employeeGender = employee?.gender || null
            const employeeMaritalStatus = employee?.maritalStatus || null
            const orgId = employee.organizationID?._id?.toString() || employee.organizationID?.toString();

            // Get leave types for this employee's organization
            const orgLeaveTypes = leaveTypesByOrg[orgId] || [];

            // F2 plan-membership: build allowed-IDs set + override map for THIS employee's plan
            const empPlan = employee.leavePlanID ? planById.get(employee.leavePlanID.toString()) : null
            const planAllowedIDs = empPlan
                ? new Set((empPlan.leaveTypes || []).map(e => e.leaveTypeID?.toString()).filter(Boolean))
                : null
            const empPlanOverrides = new Map()
            if (empPlan) {
                for (const e of (empPlan.leaveTypes || [])) {
                    if (e.leaveTypeID) empPlanOverrides.set(e.leaveTypeID.toString(), e)
                }
            }
            const _now = new Date()

            // Filter leave types based on employee's gender, marital status, plan membership and eligibility
            const filteredLeaveTypes = orgLeaveTypes.filter(leaveType => {
                // Plan-membership gate
                if (planAllowedIDs && !planAllowedIDs.has(leaveType._id?.toString())) return false

                // Eligibility-rule gate (waiting period, F1)
                const planOverride = empPlanOverrides.get(leaveType._id?.toString()) || null
                if (!isEligibleAsOf(leaveType, employee, _now, planOverride)) return false

                const leaveTypeName = (leaveType.name || "").toLowerCase()
                const isMaternity = leaveTypeName.includes("maternity")
                const isPaternity = leaveTypeName.includes("paternity")

                // Check if leaveFor matches employee's gender or is "All"
                const leaveForMatch = leaveType.leaveFor === "All" ||
                    leaveType.leaveFor === employeeGender ||
                    (!employeeGender && leaveType.leaveFor === "All")

                // For Maternity leave: only show if employee is Female AND Married
                if (isMaternity) {
                    return leaveForMatch && employeeGender === "Female" && employeeMaritalStatus === "Married"
                }

                // For Paternity leave: only show if employee is Male AND Married
                if (isPaternity) {
                    return leaveForMatch && employeeGender === "Male" && employeeMaritalStatus === "Married"
                }

                // For other leave types: show if leaveFor matches
                return leaveForMatch
            })

            // Calculate leave balances for each leave type
            const leaveBalances = filteredLeaveTypes.map(leaveType => {
                // Find balance entry for this leave type
                const balanceEntry = employee.leaveBalance?.find(
                    entry => entry.leaveType?._id?.toString() === leaveType._id.toString() ||
                        entry.leaveType?.toString() === leaveType._id.toString()
                )

                // Per-employee leave-year window — respects this org's leaveYearStart
                // (different orgs in the same response may have different cycles).
                const empWindow = orgWindowMap.get(orgId) || getLeaveYearWindow(null, _now)

                // Calculate taken days (approved leaves for this leave type, scoped to org's leave year)
                const approvedLeaves = (employee.leaverequest || []).filter(leave => {
                    const leaveTypeId = leave.leaveType?._id?.toString() || leave.leaveType?.toString()
                    if (leaveTypeId !== leaveType._id.toString() || !onLeaveStatusesFor(employee._id).includes(leave.status)) return false
                    const sd = new Date(leave.startdate)
                    return sd >= empWindow.start && sd <= empWindow.end
                })

                // Calculate total days taken using shared utility function
                let takenDays = 0
                approvedLeaves.forEach(leave => {
                    const days = calculateLeaveDays(leave.startdate, leave.enddate, leave.isHalfDay)
                    takenDays += days
                })

                const baseTaken = balanceEntry ? (balanceEntry.taken || 0) : 0
                const openingBalance = balanceEntry ? (balanceEntry.openingBalance || 0) : 0
                const encashedDays = balanceEntry ? (balanceEntry.encashedDays || 0) : 0
                const totalTaken = baseTaken + takenDays
                // Apply plan override (per-cohort maxDays cap) if present
                const planOverride = empPlanOverrides.get(leaveType._id?.toString()) || null
                const ltForCalc = planOverride && planOverride.maxDaysOverride != null
                    ? { ...leaveType, maxDays: planOverride.maxDaysOverride }
                    : leaveType
                const allocated = getEffectiveGrant(ltForCalc, balanceEntry, employee, { planOverride })
                // F3 — sum manual adjustments for this employee+leaveType
                const adjustmentDays = _getAdjPair(_adjMap, employee._id, leaveType._id)
                const totalAllocation = openingBalance + allocated + adjustmentDays

                return {
                    leaveType: {
                        _id: leaveType._id,
                        name: leaveType.name,
                        description: leaveType.description,
                        maxDays: ltForCalc.maxDays,
                        isPaid: leaveType.isPaid,
                        allocationMode: leaveType.allocationMode || "lump-sum",
                        isHalfDay: leaveType.isHalfDay || false,
                        encashmentEnabled: leaveType.encashmentEnabled || false,
                        maxEncashableDays: leaveType.maxEncashableDays || 0
                    },
                    openingBalance,
                    manualTaken: baseTaken,
                    systemTaken: takenDays,
                    taken: totalTaken,
                    encashedDays,
                    adjustmentDays,
                    // Negative balance is real (employee over-utilized vs accrued — e.g. migration
                    // imports where past usage exceeded what's accrued so far). Don't clamp to 0,
                    // it would hide the deficit from HR.
                    balance: totalAllocation - totalTaken - encashedDays,
                    total: totalAllocation,
                    planOverrideApplied: !!planOverride
                }
            })

            return {
                employee: {
                    _id: employee._id,
                    firstname: employee.firstname,
                    lastname: employee.lastname,
                    empCode: employee.empCode,
                    email: employee.email,
                    contactnumber: employee.contactnumber || null,
                    department: employee.department?.name || employee.department?.toString() || "Not Specified",
                    designation: employee.designation?.name || employee.designation?.toString() || "Not Specified",
                    organization: employee.organizationID?.name || "N/A",
                    compOffBalance: employee.compOffBalance || 0
                },
                leaveBalances: leaveBalances
            }
        })

        return res.status(200).json({ success: true, data: employeesLeaveBalances });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}


// Get All Departments for Admin
export const HandleGetAllDepartmentsForAdmin = async (req, res) => {
    try {
        const { organizationID, includeAncestors } = req.query;
        let query = {};

        if (organizationID) {
            const descendantIds = await fetchDescendantOrganizationIds(organizationID);
            const ancestorIds = includeAncestors === 'true' ? await fetchAncestorOrganizationIds(organizationID) : [];
            query.organizationID = { $in: [organizationID, ...descendantIds, ...ancestorIds] };
        }

        const departments = await Department.find(query)
            .populate([
                {
                    path: "employees",
                    populate: [
                        { path: "designation", select: "name" },
                        { path: "organizationID", select: "name" },
                        { path: "reportingManagerIDs", select: "firstname lastname empCode" },
                        { path: "currentShiftID" }
                    ]
                },
                { path: "organizationID", select: "name" }
            ])
            // MUST stay in sync with HR's HandleGetDepartments projection. The Admin update
            // dialog seeds its form from THIS payload and then PATCHes the whole form back,
            // so any field missing here is silently reset to its default on the next save.
            // parentDepartment/code/attendanceMode/photoRequired/punchMode/leavePlanID were
            // all being wiped that way.
            .select("name description organizationID ot_enabled parentDepartment code attendanceMode photoRequired punchMode isSystemDefault leavePlanID")
            .sort({ createdAt: -1 });

        return res.status(200).json({ success: true, data: departments });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Get All Designations for Admin
export const HandleGetAllDesignationsForAdmin = async (req, res) => {
    try {
        const { organizationID, includeAncestors } = req.query;
        let query = {};

        if (organizationID) {
            const descendantIds = await fetchDescendantOrganizationIds(organizationID);
            const ancestorIds = includeAncestors === 'true' ? await fetchAncestorOrganizationIds(organizationID) : [];
            query.organizationID = { $in: [organizationID, ...descendantIds, ...ancestorIds] };
        }

        const designations = await Designation.find(query)
            .populate("organizationID", "name")
            // Same sync requirement as departments above — the Admin update dialog round-trips
            // this payload, so a field absent here is wiped on the next save.
            .select("name description organizationID ot_enabled parentDesignation code photoRequired punchMode isSystemDefault leavePlanID")
            .sort({ createdAt: -1 });

        return res.status(200).json({ success: true, data: designations });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Create Department for Admin
// Create Department for Admin
export const HandleCreateDepartmentForAdmin = async (req, res) => {
    try {
        const { name, description, organizationID, isSystemDefault, code, parentDepartment, attendanceMode, ot_enabled, leavePlanID, photoRequired, punchMode } = req.body;

        // Validation: Specific error messages
        if (!name) {
            return res.status(400).json({ success: false, message: "Department Name is required (Admin)" });
        }
        if (!description) {
            return res.status(400).json({ success: false, message: "Description is required (Admin)" });
        }

        // Normalize organizationID: treat empty string or "null" as null
        const normalizedOrgID = (organizationID === "" || organizationID === "null") ? null : organizationID;

        if (!isSystemDefault && !normalizedOrgID) {
            return res.status(400).json({ success: false, message: "Organization is required for non-system default departments" });
        }

        const result = await createOrgEntity(Department,
            {
                name, description, code, organizationID: normalizedOrgID, isSystemDefault, parent: parentDepartment,
                // Mirror HR's HandleCreateDepartment extraFields so the Admin form's
                // attendanceMode / ot_enabled / leavePlanID actually persist (were silently dropped).
                extraFields: {
                    attendanceMode: attendanceMode || "Office",
                    ot_enabled: typeof ot_enabled === 'boolean' ? ot_enabled : false,
                    leavePlanID: leavePlanID || null,
                    photoRequired: photoRequired || "Inherit",
                    punchMode: punchMode || PUNCH_MODE_INHERIT,
                },
            },
            { parentField: "parentDepartment", label: "Department" });
        if (!result.ok) return res.status(400).json({ success: false, message: result.message });

        logAction(req, "CREATE", "Department", result.entity._id, "Department", null, result.entity.toObject(), `New Department Created: ${result.entity.name}`);

        return res.status(200).json({ success: true, message: "Department created successfully", data: result.entity });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message });
    }
}

// Update Department for Admin
export const HandleUpdateDepartmentForAdmin = async (req, res) => {
    try {
        const { departmentID, UpdatedDepartment, employeeIDArray } = req.body;

        const SelectedDepartment = await Department.findById(departmentID);

        if (!SelectedDepartment) {
            return res.status(404).json({ success: false, message: "Department not found" });
        }

        if (employeeIDArray) {
            const employees = SelectedDepartment.employees
            const SelectedEmployees = []
            const RejectedEmployees = []

            for (let index = 0; index < employeeIDArray.length; index++) {
                if (!employees.includes(employeeIDArray[index])) {
                    SelectedEmployees.push(employeeIDArray[index]);
                }
                else {
                    RejectedEmployees.push(employeeIDArray[index]);
                }
            }

            if (RejectedEmployees.length > 0) {
                return res.status(400).json({ success: false, message: `Some Employees Already Belong To ${SelectedDepartment.name} Department`, EmployeeList: RejectedEmployees })
            }

            for (let index = 0; index < SelectedEmployees.length; index++) {
                employees.push(SelectedEmployees[index])
            }

            await Employee.updateMany({ _id: { $in: SelectedEmployees } }, { $set: { department: departmentID } })
            await SelectedDepartment.save()

            return res.status(200).json({ success: true, message: `Employees Added Successfully to ${SelectedDepartment.name} Department`, data: SelectedDepartment })
        }

        if (UpdatedDepartment && Object.prototype.hasOwnProperty.call(UpdatedDepartment, 'parentDepartment')) {
            const newParent = UpdatedDepartment.parentDepartment || null
            if (newParent) {
                const childCount = await Department.countDocuments({ parentDepartment: departmentID })
                if (childCount > 0) {
                    return res.status(400).json({ success: false, message: `Cannot make this department a sub-department — ${childCount} sub-department(s) already depend on it` })
                }
                const check = await validateParentEntity(Department, newParent, SelectedDepartment.organizationID, departmentID, "parentDepartment", "Department")
                if (!check.valid) return res.status(400).json({ success: false, message: check.message })
            }
        }

        // Org move — Admin has no org scope of its own, but the visibility rules still
        // apply (see utils/orgEntityMove.js): a department must stay reachable by every
        // org whose employees are already using it. Sub-departments follow their parent.
        let moveResult = { moved: false }
        if (UpdatedDepartment && Object.prototype.hasOwnProperty.call(UpdatedDepartment, "organizationID")) {
            moveResult = await validateOrgMove(Department, SelectedDepartment, UpdatedDepartment.organizationID, {
                parentField: "parentDepartment",
                employeeField: "department",
                label: "Department",
                allowedOrgs: null,
            })
            if (!moveResult.ok) return res.status(400).json({ success: false, message: moveResult.message })
            if (!moveResult.moved) delete UpdatedDepartment.organizationID
            else UpdatedDepartment.organizationID = moveResult.newOrgID
        }

        const department = await Department.findByIdAndUpdate(departmentID, UpdatedDepartment, { new: true });

        if (moveResult.moved && moveResult.childIDs?.length) {
            await Department.updateMany({ _id: { $in: moveResult.childIDs } }, { $set: { organizationID: moveResult.newOrgID } })
        }

        logAction(req, "UPDATE", "Department", department._id, "Department", SelectedDepartment.toObject(), department.toObject(), `Department Details Updated: ${department.name}`);

        return res.status(200).json({ success: true, message: "Department updated successfully", data: department });

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message });
    }
}

// Delete Department for Admin
export const HandleDeleteDepartmentForAdmin = async (req, res) => {
    try {
        const { departmentID, employeeIDArray, action } = req.body;

        if (action === "delete-department") {
            const department = await Department.findById(departmentID);
            if (!department) {
                return res.status(404).json({ success: false, message: "Department not found" });
            }

            const childCount = await Department.countDocuments({ parentDepartment: departmentID })
            if (childCount > 0) {
                return res.status(400).json({ success: false, message: `Cannot delete — ${childCount} sub-department(s) exist. Remove sub-departments first.` })
            }

            await Employee.updateMany({ _id: { $in: department.employees } }, { $set: { department: null } });
            await Department.findByIdAndDelete(departmentID);

            logAction(req, "DELETE", "Department", department._id, "Department", department.toObject(), null, `Department Deleted: ${department.name}`);

            return res.status(200).json({ success: true, message: "Department deleted successfully" });
        }

        if (action === "delete-employee") {
            const department = await Department.findById(departmentID);
            if (!department) {
                return res.status(404).json({ success: false, message: "Department not found" });
            }
            for (let index = 0; index < employeeIDArray.length; index++) {
                department.employees.splice(department.employees.indexOf(employeeIDArray[index]), 1);
            }
            await department.save();
            await Employee.updateMany({ _id: { $in: employeeIDArray } }, { $set: { department: null } });
            return res.status(200).json({ success: true, message: "Employee deleted successfully" });
        }
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message });
    }
}

// Create Designation for Admin
// Create Designation for Admin
export const HandleCreateDesignationForAdmin = async (req, res) => {
    try {
        const { name, description, organizationID, isSystemDefault, code, parentDesignation, ot_enabled, leavePlanID, photoRequired, punchMode } = req.body

        if (!name) {
            return res.status(400).json({ success: false, message: "Designation Name is required (Admin)" })
        }
        if (!description) {
            return res.status(400).json({ success: false, message: "Description is required (Admin)" })
        }

        // Normalize organizationID: treat empty string or "null" as null
        const normalizedOrgID = (organizationID === "" || organizationID === "null") ? null : organizationID;

        if (!isSystemDefault && !normalizedOrgID) {
            return res.status(400).json({ success: false, message: "Organization is required for non-system default designations" })
        }

        const result = await createOrgEntity(Designation,
            {
                name, description, code, organizationID: normalizedOrgID, isSystemDefault, parent: parentDesignation,
                // Mirror HR's HandleCreateDesignation extraFields so ot_enabled / leavePlanID / photoRequired persist.
                extraFields: {
                    ot_enabled: typeof ot_enabled === 'boolean' ? ot_enabled : false,
                    leavePlanID: leavePlanID || null,
                    photoRequired: photoRequired || "Inherit",
                    punchMode: punchMode || PUNCH_MODE_INHERIT,
                },
            },
            { parentField: "parentDesignation", label: "Designation" });
        if (!result.ok) return res.status(400).json({ success: false, message: result.message });

        logAction(req, "CREATE", "Designation", result.entity._id, "Designation", null, result.entity.toObject(), `New Designation Created: ${result.entity.name}`);

        return res.status(200).json({ success: true, message: "Designation created successfully", data: result.entity })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// Update Designation for Admin
export const HandleUpdateDesignationForAdmin = async (req, res) => {
    try {
        const { designationID, UpdatedDesignation } = req.body
        const oldDesignation = await Designation.findById(designationID);
        if (!oldDesignation) {
            return res.status(404).json({ success: false, message: "Designation not found" })
        }

        if (UpdatedDesignation && Object.prototype.hasOwnProperty.call(UpdatedDesignation, 'parentDesignation')) {
            const newParent = UpdatedDesignation.parentDesignation || null
            if (newParent) {
                const childCount = await Designation.countDocuments({ parentDesignation: designationID })
                if (childCount > 0) {
                    return res.status(400).json({ success: false, message: `Cannot make this designation a sub-designation — ${childCount} sub-designation(s) already depend on it` })
                }
                const check = await validateParentEntity(Designation, newParent, oldDesignation.organizationID, designationID, "parentDesignation", "Designation")
                if (!check.valid) return res.status(400).json({ success: false, message: check.message })
            }
        }

        // Org move — same guard as Department above.
        let moveResult = { moved: false }
        if (UpdatedDesignation && Object.prototype.hasOwnProperty.call(UpdatedDesignation, "organizationID")) {
            moveResult = await validateOrgMove(Designation, oldDesignation, UpdatedDesignation.organizationID, {
                parentField: "parentDesignation",
                employeeField: "designation",
                label: "Designation",
                allowedOrgs: null,
            })
            if (!moveResult.ok) return res.status(400).json({ success: false, message: moveResult.message })
            if (!moveResult.moved) delete UpdatedDesignation.organizationID
            else UpdatedDesignation.organizationID = moveResult.newOrgID
        }

        const updatedDesignation = await Designation.findByIdAndUpdate(designationID, UpdatedDesignation, { new: true })

        if (moveResult.moved && moveResult.childIDs?.length) {
            await Designation.updateMany({ _id: { $in: moveResult.childIDs } }, { $set: { organizationID: moveResult.newOrgID } })
        }

        logAction(req, "UPDATE", "Designation", updatedDesignation._id, "Designation", oldDesignation.toObject(), updatedDesignation.toObject(), `Designation Updated: ${updatedDesignation.name}`);

        return res.status(200).json({ success: true, message: "Designation updated successfully", data: updatedDesignation })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// Delete Designation for Admin
export const HandleDeleteDesignationForAdmin = async (req, res) => {
    try {
        const { designationID } = req.body
        const designation = await Designation.findById(designationID)
        if (!designation) {
            return res.status(404).json({ success: false, message: "Designation not found" })
        }

        const childCount = await Designation.countDocuments({ parentDesignation: designationID })
        if (childCount > 0) {
            return res.status(400).json({ success: false, message: `Cannot delete — ${childCount} sub-designation(s) exist. Remove sub-designations first.` })
        }

        await Designation.findByIdAndDelete(designationID)
        await Employee.updateMany({ designation: designationID }, { $unset: { designation: "" } })

        logAction(req, "DELETE", "Designation", designationID, "Designation", designation.toObject(), null, `Designation Deleted: ${designation.name}`);

        return res.status(200).json({ success: true, message: "Designation deleted successfully" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}
