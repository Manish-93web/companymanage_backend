/**
 * monthlyAttendanceEngine.js
 *
 * Single source of truth for computing a month's day-by-day attendance + summary
 * for a set of employees. Extracted from AttendanceReports.controller.js so that
 * every caller (HR/Admin monthly report, Manager mobile snapshot, etc.) produces
 * IDENTICAL numbers — no divergent re-implementations of the status rules.
 *
 * Status resolution order (config-driven, NO hardcoded defaults):
 *   Holiday > Scheduled Weekly-Off > Override status > Weekly-Off > Leave > computed
 *   (computed = thresholds on hours worked vs the org's WorkingHours config).
 *
 * Performance characteristics inherited from the original controller:
 *   - independent queries run in parallel
 *   - every read is .lean()
 *   - O(1) Map lookups inside the per-day loop, zero DB calls in the loop
 */

import { Attendance }     from "../models/Attendance.model.js"
import { Leave }          from "../models/Leave.model.js"
import { buildHolidayIndex } from "./holidayResolver.js"
import { WorkingHours }   from "../models/WorkingHours.model.js"
import { Shift }          from "../models/Shift.model.js"
import { EmployeeShift }  from "../models/EmployeeShift.model.js"
import { ShiftSchedule }  from "../models/ShiftSchedule.model.js"
import { Organization }   from "../models/Organization.model.js"
import { ON_LEAVE_STATUSES, buildOnLeaveStatusResolverForEmployees } from "./leaveStatus.js"
import { resolveGraceBandConfig, classifyLateBand, resolveBandOutcome, moreSevereStatus } from "./graceBands.js"
import { getWeeklyOffTypeForEmployee } from "./weeklyOffs.js"
import { isAttendanceExempt, buildExemptionPredicate, EXEMPT_DAY_STATUS } from "./attendanceExemption.js"

// Business-timezone fallback when an org has no `timezone` set (Organization
// default is also Asia/Kolkata). Shift times like "09:00" are wall-clock in the
// org's timezone, while check-in/out instants are stored in UTC — so late/early
// MUST be compared in the org timezone, NOT the server's local timezone.
const DEFAULT_TZ = "Asia/Kolkata";

/** Wall-clock minutes-of-day of a UTC instant, in a given IANA timezone (server-tz independent). */
export const zonedMinutesOfDay = (date, tz) => {
    const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23"
    }).formatToParts(date);
    const h  = Number(parts.find((p) => p.type === "hour").value);
    const mm = Number(parts.find((p) => p.type === "minute").value);
    return h * 60 + mm;
};

/** "HH:MM" → minutes-of-day */
const hhmmToMinutes = (s) => {
    const [h, mm] = s.split(":").map(Number);
    return h * 60 + mm;
};

export const MONTHS = ["January","February","March","April","May","June",
                       "July","August","September","October","November","December"];

// ─────────────────────────────────────────────────────────────────────────────
// Pure helper functions (no DB, no Mongoose instances)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Collapse a datetime to midnight UTC so all date comparisons are consistent.
 *
 * MUST read the UTC calendar fields (getUTC*), not the server-local ones — see
 * the identical fix + explanation in monthlyAttendanceReportEngine.js's
 * normalizeDate(). Kept byte-identical between the two engines on purpose: this
 * function decides which calendar day an Attendance/Leave/Holiday record keys
 * into, and the report and this engine must never disagree on that.
 */
export const normalizeDate = (d) => {
    const dt = new Date(d);
    return new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate()));
};

/** "HH:MM" from a Date */
const fmtTime = (d) => (d ? new Date(d).toTimeString().slice(0, 5) : null);

/**
 * Per-employee FULL weekly-off decision — canonical logic lives in utils/weeklyOffs.js.
 * Third arg may be the raw org weeklyOffs array (legacy callers) OR the whole WHC
 * object (version-aware). A Half week-off is a WORKING day here (returns false) —
 * the engine handles Half explicitly via getWeeklyOffTypeForEmployee in its day loop.
 */
export const isWeeklyOffForEmployee = (date, empWeeklyOffs, orgWhcLike) =>
    getWeeklyOffTypeForEmployee(date, empWeeklyOffs, orgWhcLike) === "Full";

/**
 * Resolves which Shift (plain object) applies to an employee on a given date.
 * All lookups are in-memory — zero DB calls.
 * Priority: ShiftSchedule override > EmployeeShift assignment (incl. rotating)
 * Returns { scheduledWeeklyOff: bool, shift: ShiftDoc|null }
 */
const resolveShiftForDay = (empIdStr, date, scheduleMap, assignmentMap, shiftMap) => {
    const dateTs = normalizeDate(date).getTime();

    // ── 1. Date-specific ShiftSchedule override ────────────────────────────────
    const empSched = scheduleMap.get(empIdStr);
    if (empSched) {
        const sched = empSched.get(dateTs);
        if (sched) {
            if (sched.type === "WeeklyOff" || sched.notes === "Weekly Off")
                return { scheduledWeeklyOff: true, shift: null };
            if (sched.shiftID) {
                const shift = sched.shiftID._id ? sched.shiftID : shiftMap.get(sched.shiftID.toString());
                return { scheduledWeeklyOff: false, shift: shift || null };
            }
        }
    }

    // ── 2. EmployeeShift assignment ────────────────────────────────────────────
    const assignments = assignmentMap.get(empIdStr) || [];
    const assignment = assignments.find((a) => {
        const from = new Date(a.effectiveFrom).getTime();
        const to   = a.effectiveTo ? new Date(a.effectiveTo).getTime() : Infinity;
        return from <= dateTs && dateTs <= to;
    });

    if (!assignment) return { scheduledWeeklyOff: false, shift: null };

    // Rotating shift — determine which shift applies this week/day
    if (assignment.assignmentType === "Rotating" && assignment.rotationPattern?.length) {
        const daysSinceStart = Math.floor(
            (dateTs - new Date(assignment.effectiveFrom).getTime()) / 86400000
        );
        const weekNumber =
            Math.floor(daysSinceStart / 7) % (assignment.rotationCycleWeeks ?? 4) + 1;
        const dayOfWeek = date.getDay();
        const pattern = assignment.rotationPattern.find(
            (p) => p.weekNumber === weekNumber && p.daysOfWeek?.includes(dayOfWeek)
        );
        const shiftId = (pattern?.shiftID || assignment.shiftID)?.toString();
        return { scheduledWeeklyOff: false, shift: shiftId ? shiftMap.get(shiftId) || null : null };
    }

    const shiftId = assignment.shiftID?.toString();
    return { scheduledWeeklyOff: false, shift: shiftId ? shiftMap.get(shiftId) || null : null };
};

// ─────────────────────────────────────────────────────────────────────────────
// Main engine
// ─────────────────────────────────────────────────────────────────────────────

/**
 * computeMonthlyAttendanceForEmployees
 *
 * @param {Array} employees  Lean Employee docs. Each MUST carry:
 *                           _id, organizationID, weeklyOffs,
 *                           firstname, lastname, empCode,
 *                           department (populated {name} or id), designation (populated {name} or id).
 *                           Also feeds holiday calendar resolution — SHOULD carry
 *                           workLocation too; if department/designation/workLocation
 *                           were all correctly `.select()`ed, holidayResolver.js's
 *                           projection safety net will not need a fallback query.
 * @param {number} m         Month 1-12
 * @param {number} y         Full year
 *
 * @returns {{ results: Array, holidaysMeta: Array, totalDaysInMonth: number }}
 *          results[i] = { employee:{...}, summary:{...}, lateDates, absentDates,
 *                         earlyGoingDates, dailyAttendance:[...] }
 *          — identical shape to the legacy HR/Admin monthly report.
 */
export const computeMonthlyAttendanceForEmployees = async (employees, m, y) => {
    const totalDaysInMonth = new Date(y, m, 0).getDate();

    if (!employees?.length) {
        return { results: [], holidaysMeta: [], totalDaysInMonth };
    }

    const startDate = new Date(Date.UTC(y, m - 1, 1));
    const endDate   = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));

    // Org id of an employee — tolerant of organizationID being either a raw
    // ObjectId or a populated { _id, ... } doc (some callers populate it).
    const orgIdOf = (e) =>
        (e?.organizationID?._id || e?.organizationID)?.toString() || null;

    // Org scope derived from the employees themselves (handles cross-org teams).
    const orgIDs = [...new Set(
        employees.map(orgIdOf).filter(Boolean)
    )];

    const empIds = employees.map((e) => e._id);

    // ── Org-level config: WHC + Holidays + Timezones (parallel) ───────────────
    // Holidays resolve per EMPLOYEE now (department/designation/location calendars),
    // not per org — see utils/holidayResolver.js. This also closes a pre-existing gap:
    // this query used to filter on the employees' OWN orgs only, with no ancestor
    // union, so an employee in a child org with zero holidays of its own (they exist
    // live — see holidayResolver.js's header comment) got NONE credited here even
    // though payroll (which did union ancestors) gave them their parent's holidays.
    // buildHolidayIndex's default path unions ancestors, closing that gap.
    const [whcDocs, holidayIndex, orgDocs] = await Promise.all([
        WorkingHours.find({ organizationID: { $in: orgIDs }, isActive: true })
            .select("organizationID weeklyOffs weeklyOffVersions graceMinutes checkOutGraceMinutes standardWorkingHours thresholdPresentPct thresholdHalfDayPct overtimeEnabled overtimeGraceMinutes lateComingMode graceBands lateCycle ignoreIfEffectiveHoursMet missingCheckoutPolicy attendanceTrackingDefault")
            .lean(),
        buildHolidayIndex(employees, startDate, endDate),
        Organization.find({ _id: { $in: orgIDs } })
            .select("timezone")
            .lean(),
    ]);

    const whcMap = new Map(whcDocs.map((w) => [w.organizationID.toString(), w]));
    const orgTzMap = new Map(orgDocs.map((o) => [o._id.toString(), o.timezone || DEFAULT_TZ]));

    // dateTs → {date, name, isOptional} across every processed employee, for the
    // summary/legend `holidaysMeta` return value.
    const holidayMetaMap = new Map()

    // ── Per-employee data (parallel) ──────────────────────────────────────────
    const [attendanceList, leaves, allAssignments, allSchedules] = await Promise.all([
        Attendance.find({
            employee: { $in: empIds },
            date:     { $gte: startDate, $lte: endDate },
        })
            .select("employee date logs overrideStatus")
            .lean(),

        // Superset query (all approval levels); per-employee-org filtering by
        // WorkingHours.leaveApprovalMode happens when building leaveMap below.
        Leave.find({
            employee: { $in: empIds },
            status:   { $in: ON_LEAVE_STATUSES },
            $or: [
                { startdate: { $gte: startDate, $lte: endDate } },
                { enddate:   { $gte: startDate, $lte: endDate } },
                { startdate: { $lte: startDate }, enddate: { $gte: endDate } },
            ],
        })
            .populate("leaveType", "name")
            .select("employee startdate enddate isHalfDay halfDaySession leaveType status")
            .lean(),

        EmployeeShift.find({
            employeeID:    { $in: empIds },
            isActive:      true,
            effectiveFrom: { $lte: endDate },
            $or: [{ effectiveTo: null }, { effectiveTo: { $gte: startDate } }],
        })
            .select("employeeID shiftID assignmentType effectiveFrom effectiveTo rotationPattern rotationCycleWeeks priority")
            .lean(),

        ShiftSchedule.find({
            employeeID: { $in: empIds },
            date:       { $gte: startDate, $lte: endDate },
            status:     { $in: ["Scheduled", "Confirmed"] },
        })
            .populate("shiftID")
            .select("employeeID date shiftID type status notes")
            .lean(),
    ]);

    // ── Referenced Shift docs ─────────────────────────────────────────────────
    const shiftIdSet = new Set();
    for (const a of allAssignments) {
        if (a.shiftID) shiftIdSet.add(a.shiftID.toString());
        for (const p of a.rotationPattern || []) {
            if (p.shiftID) shiftIdSet.add(p.shiftID.toString());
        }
    }
    const shiftDocs = shiftIdSet.size
        ? await Shift.find({ _id: { $in: Array.from(shiftIdSet) } })
              .select("shiftName startTime endTime graceMinutes daysOfWeek isNightShift workingHours lateComingMode graceBands lateCycle ignoreIfEffectiveHoursMet")
              .lean()
        : [];
    const shiftMap = new Map(shiftDocs.map((s) => [s._id.toString(), s]));

    // ── In-memory lookup structures ───────────────────────────────────────────
    const attMap = new Map();   // empIdStr → Map<dateTs, attendance>
    for (const rec of attendanceList) {
        const eid = rec.employee.toString();
        if (!attMap.has(eid)) attMap.set(eid, new Map());
        attMap.get(eid).set(normalizeDate(rec.date).getTime(), rec);
    }

    // Hierarchy-aware per-EMPLOYEE leaveApprovalMode resolver (group-company config cascades to
    // child orgs; policy follows the employee — their own org, or their `leavePolicyOrgID` when
    // a deputation moves it — never the approver's). Resolved at the month being computed, since
    // deputations are effective-dated.
    const onLeaveStatusesFor = await buildOnLeaveStatusResolverForEmployees(employees, startDate);

    const leaveMap = new Map();  // empIdStr → Map<dateTs, {leaveType, isHalfDay, halfDaySession}>
    for (const lv of leaves) {
        const eid = lv.employee.toString();
        // Honour this employee's leaveApprovalMode: in FinalApproval mode a
        // "Manager Approved" leave does NOT render as L (drop it here).
        if (!onLeaveStatusesFor(eid).includes(lv.status)) continue;
        if (!leaveMap.has(eid)) leaveMap.set(eid, new Map());
        const lvEnd = normalizeDate(lv.enddate);
        let cur = normalizeDate(lv.startdate);
        while (cur <= lvEnd) {
            const t = cur.getTime();
            if (t >= startDate.getTime() && t <= endDate.getTime()) {
                leaveMap.get(eid).set(t, {
                    leaveType:      lv.leaveType?.name || "Leave",
                    isHalfDay:      lv.isHalfDay || false,
                    halfDaySession: lv.halfDaySession,
                });
            }
            cur = new Date(cur);
            cur.setUTCDate(cur.getUTCDate() + 1);
        }
    }

    const assignmentMap = new Map();  // empIdStr → EmployeeShift[] sorted priority↓ effectiveFrom↓
    for (const a of allAssignments) {
        const eid = a.employeeID.toString();
        if (!assignmentMap.has(eid)) assignmentMap.set(eid, []);
        assignmentMap.get(eid).push(a);
    }
    for (const arr of assignmentMap.values()) {
        arr.sort(
            (a, b) =>
                (b.priority - a.priority) ||
                (new Date(b.effectiveFrom) - new Date(a.effectiveFrom))
        );
    }

    const scheduleMap = new Map();  // empIdStr → Map<dateTs, ShiftSchedule>
    for (const s of allSchedules) {
        const eid = s.employeeID.toString();
        if (!scheduleMap.has(eid)) scheduleMap.set(eid, new Map());
        scheduleMap.get(eid).set(normalizeDate(s.date).getTime(), s);
    }

    // ── Process each employee — pure CPU, zero DB calls ───────────────────────
    const results = [];

    for (const emp of employees) {
        const eid       = emp._id.toString();
        const orgKey    = orgIdOf(emp) || orgIDs[0];
        const orgWhc    = whcMap.get(orgKey) || null;
        const orgTz     = orgTzMap.get(orgKey) || DEFAULT_TZ;
        const empHldMap = holidayIndex.stampsFor(emp._id)

        const empAttMap = attMap.get(eid)   || new Map();
        const empLvMap  = leaveMap.get(eid) || new Map();

        const dailyAttendance = [];
        let presentDays = 0, halfDays = 0, absentDays = 0, leaveDays = 0;
        let lateDays = 0, earlyGoingDays = 0, totalOT = 0;
        const lateDates = [], absentDates = [], earlyGoingDates = [];
        // Grace-bands: running per-employee free-count across the cycle. The day loop
        // below walks days 1..N in order, so this Map stays correct as-is.
        const lateBandFreeUsed = new Map();

        for (let day = 1; day <= totalDaysInMonth; day++) {
            const date   = new Date(Date.UTC(y, m - 1, day));
            const dateTs = date.getTime();

            // ── Holiday (this employee's own resolved calendar) ────────────────
            const hld = empHldMap.get(dateTs);
            if (hld) {
                const isOpt = hld.isOptional === true || hld.isOptional === "true";
                dailyAttendance.push({
                    date,
                    status: isOpt ? "Optional Holiday" : "Holiday",
                    statusAbbr: isOpt ? "OH" : "H"
                });
                if (!holidayMetaMap.has(dateTs)) {
                    holidayMetaMap.set(dateTs, { date: hld.date, name: hld.name, isOptional: hld.isOptional });
                }
                continue;
            }

            const leave = empLvMap.get(dateTs);
            const att   = empAttMap.get(dateTs);

            const { scheduledWeeklyOff, shift: empShift } = resolveShiftForDay(
                eid, date, scheduleMap, assignmentMap, shiftMap
            );

            if (scheduledWeeklyOff) {
                dailyAttendance.push({ date, status: "Weekly-Off" });
                continue;
            }

            // Version-aware: pass the whole employee/WHC docs so the rule sets effective ON
            // this date are used (effective-dated weekly-off changes stay historically correct).
            const woType = getWeeklyOffTypeForEmployee(date, emp, orgWhc);
            const isWeeklyOff     = woType === "Full";
            const isHalfWeeklyOff = woType === "Half"; // half-working day: expected = stdHours/2

            // ── Attendance override status ─────────────────────────────────────
            if (att?.overrideStatus) {
                const os = att.overrideStatus;
                if (os === "Absent") {
                    // Half week-off: only half the day was expected — cap even an explicit
                    // Absent override at 0.5 so display matches what payroll deducts.
                    absentDays += isHalfWeeklyOff ? 0.5 : 1;
                    absentDates.push(date);
                    dailyAttendance.push({ date, status: "Absent", isOverride: true, overrideStatus: os, ...(isHalfWeeklyOff ? { isHalfWeeklyOff: true } : {}) }); continue;
                }
                if (os === "Half Day") {
                    halfDays++; presentDays += 0.5;
                    dailyAttendance.push({ date, status: "Half-Day", isOverride: true, overrideStatus: os }); continue;
                }
                if (os === "Present") {
                    presentDays++;
                    dailyAttendance.push({ date, status: "Present", isOverride: true, overrideStatus: os }); continue;
                }
                if (os === "Leave-Adjust") {
                    leaveDays++;
                    dailyAttendance.push({ date, status: "Leave", isOverride: false, overrideStatus: os }); continue;
                }
                if (["WFH", "OD", "CO", "CW"].includes(os)) {
                    presentDays++;
                    dailyAttendance.push({ date, status: os, isOverride: true, overrideStatus: os }); continue;
                }
            }

            // ── Weekly off with no real attendance ─────────────────────────────
            // Gate on "no LOGS" rather than "no Attendance doc at all" — a stray
            // Attendance doc with an empty logs[] (e.g. left over from a biometric
            // stub or a cleared regularization) must still render as Weekly-Off,
            // not fall through to the no-logs branch below and get marked Absent.
            if (isWeeklyOff && !att?.logs?.length) {
                dailyAttendance.push({ date, status: "Weekly-Off" });
                continue;
            }

            // ── No attendance logs ─────────────────────────────────────────────
            if (!att || !att.logs?.length) {
                if (leave) {
                    leaveDays += leave.isHalfDay ? 0.5 : 1;
                    if (leave.isHalfDay) { halfDays++; presentDays += 0.5; }
                    dailyAttendance.push({
                        date,
                        status:    leave.isHalfDay ? "Half-Leave" : "Leave",
                        leaveType: leave.leaveType,
                    });
                } else if (isHalfWeeklyOff) {
                    // Half week-off missed: half the day was off, the working half is
                    // an absence of 0.5 (lopEngine caps the salary hit at 0.5 too).
                    absentDays += 0.5; absentDates.push(date);
                    dailyAttendance.push({ date, status: "Half Weekly-Off", statusAbbr: "HWO", isHalfWeeklyOff: true });
                } else {
                    absentDays++; absentDates.push(date);
                    dailyAttendance.push({ date, status: "Absent" });
                }
                continue;
            }

            // ── Has logs — compute timings ─────────────────────────────────────
            const sortedLogs = [...att.logs].sort(
                (a, b) => new Date(a.checkIn) - new Date(b.checkIn)
            );
            const firstIn = sortedLogs[0]?.checkIn ? new Date(sortedLogs[0].checkIn) : null;
            const lastOut = sortedLogs.reduce((lo, lg) => {
                if (!lg.checkOut) return lo;
                const d = new Date(lg.checkOut);
                return !lo || d > lo ? d : lo;
            }, null);

            // Late / early are compared in the ORG timezone (shift times are
            // wall-clock local; check-in/out instants are stored UTC).
            const shiftStartMin = empShift?.startTime ? hhmmToMinutes(empShift.startTime) : null;
            const shiftEndMin   = empShift?.endTime   ? hhmmToMinutes(empShift.endTime)   : null;

            // Grace-bands config resolves per-day (shift may vary); free-count is
            // tracked per-employee via lateBandFreeUsed above.
            const bandCfg = resolveGraceBandConfig(orgWhc, empShift);
            const rawLateBy = (firstIn && shiftStartMin !== null)
                ? zonedMinutesOfDay(firstIn, orgTz) - shiftStartMin
                : null;

            let isLate = false, lateMinutes = 0;
            if (rawLateBy !== null && bandCfg.mode !== 'Bands') {
                // Simple mode — legacy flat grace (unchanged).
                const grace = empShift.graceMinutes ?? orgWhc?.graceMinutes ?? 0;
                if (rawLateBy > grace) {
                    isLate      = true;
                    lateMinutes = rawLateBy - grace;
                }
            }

            let workingMinutes = 0;
            att.logs.forEach(log => {
                if (log.checkIn && log.checkOut) {
                    let diff = new Date(log.checkOut) - new Date(log.checkIn);
                    if (diff < 0) diff += 24 * 60 * 60 * 1000;
                    workingMinutes += diff / (1000 * 60);
                }
            });
            const rawHoursWorked = workingMinutes / 60;

            const stdHours      = orgWhc?.standardWorkingHours ?? 9;
            const presentPct    = orgWhc?.thresholdPresentPct  ?? 85;
            const halfDayPct    = orgWhc?.thresholdHalfDayPct  ?? 50;
            const checkOutGrace = (orgWhc?.checkOutGraceMinutes ?? 0) / 60;
            const hoursWorked   = Math.min(rawHoursWorked + checkOutGrace, stdHours);
            // Half week-off day: only half the standard hours are expected, so the
            // Present/Half-Day thresholds scale down accordingly (OT threshold does not).
            const expectedHours = isHalfWeeklyOff ? stdHours / 2 : stdHours;
            const thresholdP    = expectedHours * (presentPct / 100);
            const thresholdHD   = expectedHours * (halfDayPct / 100);

            let otHours = 0;
            if (orgWhc?.overtimeEnabled) {
                const otGraceHrs = (orgWhc?.overtimeGraceMinutes ?? 0) / 60;
                const rawOt = rawHoursWorked - stdHours;
                if (rawOt > otGraceHrs) otHours = rawOt;
            }
            totalOT += otHours;

            let isEarlyGoing = false, earlyMinutes = 0;
            if (lastOut && shiftEndMin !== null && rawHoursWorked < stdHours) {
                const checkOutGraceMin = orgWhc?.checkOutGraceMinutes ?? 0;
                let endMin = shiftEndMin;
                let outMin = zonedMinutesOfDay(lastOut, orgTz);
                // Night shift (end < start): end is on the next day; if checkout is
                // also past midnight, lift both into the same continuous timeline.
                if (shiftStartMin !== null && shiftEndMin < shiftStartMin) {
                    endMin += 1440;
                    if (outMin < shiftStartMin) outMin += 1440;
                }
                const earlyBy = (endMin - checkOutGraceMin) - outMin;
                if (earlyBy > 0) {
                    isEarlyGoing = true;
                    earlyMinutes = earlyBy;
                }
            }

            let computedStatus = "Present";
            if (hoursWorked >= thresholdP) {
                computedStatus = "Present";
            } else if (hoursWorked >= thresholdHD) {
                computedStatus = "Half-Day";
            } else {
                computedStatus = "Absent";
            }

            // Check-in with no matching check-out at all (forgotten punch-out) — mirrors
            // salaryEngine.js's getAttendanceWeight so the displayed status and the payroll
            // weight for the day never disagree. Default ('MarkAbsent') keeps legacy behavior.
            if (firstIn && !lastOut) {
                const missingCheckoutPolicy = orgWhc?.missingCheckoutPolicy || 'MarkAbsent';
                if (missingCheckoutPolicy === 'CreditPresent') computedStatus = "Present";
                else if (missingCheckoutPolicy === 'CreditHalfDay') computedStatus = "Half-Day";
                else computedStatus = "Absent";
            }

            // ── Tiered grace-bands: may flag late + downgrade the day status ────
            let lateBandApplied = null, bandStatusMark = null;
            if (rawLateBy !== null && bandCfg.mode === 'Bands') {
                const band = classifyLateBand(rawLateBy, bandCfg.bands);
                const outcome = resolveBandOutcome({
                    lateByMin: rawLateBy, band, date, cfg: bandCfg,
                    freeUsed: lateBandFreeUsed,
                    effectiveHoursMet: hoursWorked >= thresholdP,
                });
                isLate = outcome.isLate;
                lateMinutes = outcome.isLate ? rawLateBy : 0;
                bandStatusMark = outcome.statusMark;
                if (band) {
                    lateBandApplied = {
                        label: outcome.label,
                        consequence: band.consequence,
                        statusMark: outcome.statusMark,
                        escalated: outcome.escalated,
                        color: band.color || "",
                    };
                }
            }

            if (isLate)       { lateDays++;       lateDates.push(date); }
            if (isEarlyGoing) { earlyGoingDays++; earlyGoingDates.push(date); }

            // Band-forced status vs hours-worked status → MORE SEVERE wins (client-confirmed).
            const statusWithBand = bandStatusMark
                ? moreSevereStatus(computedStatus, bandStatusMark)
                : computedStatus;
            const finalStatus = leave?.isHalfDay ? "Half-Day" : statusWithBand;

            if (finalStatus === "Present") {
                presentDays++;
            } else if (finalStatus === "Half-Day") {
                halfDays++; presentDays += 0.5;
            } else if (finalStatus === "Absent") {
                // On a half week-off only half the day was expected — cap the absence at 0.5.
                absentDays += isHalfWeeklyOff ? 0.5 : 1;
                absentDates.push(date);
            }

            dailyAttendance.push({
                date,
                status:       finalStatus,
                ...(isHalfWeeklyOff ? { isHalfWeeklyOff: true } : {}),
                shiftName:    empShift?.shiftName || null,
                firstIn:      fmtTime(firstIn),
                lastOut:      fmtTime(lastOut),
                isLate,       lateMinutes,
                isEarlyGoing, earlyMinutes,
                lateBandApplied,
                otHours:      Math.round(otHours * 100) / 100,
                leaveType:    leave?.leaveType || null,
                hoursWorked:  Math.round(hoursWorked * 100) / 100
            });
        }

        // Half week-off days contribute 0.5 working day (worked or not); full WO/Holiday 0.
        const totalWorkingDays = dailyAttendance.reduce((sum, d) => {
            if (d.status === "Holiday" || d.status === "Weekly-Off") return sum;
            return sum + (d.isHalfWeeklyOff ? 0.5 : 1);
        }, 0);

        // ── Attendance-exempt post-pass ───────────────────────────────────────
        // Mirrors monthlyAttendanceReportEngine so the daily grid and the monthly
        // report can never disagree. Unworked days become "Exempt" rather than
        // "Absent"; days they genuinely punched keep their real status, so no
        // synthetic attendance is ever introduced.
        // Per day, so an effective-dated change relabels only the days it covers.
        const isExemptOnDate = buildExemptionPredicate(emp, orgWhc);
        const empExempt = isAttendanceExempt(emp, orgWhc);
        const exemptTs = new Set();
        for (const d of dailyAttendance) {
            if (!isExemptOnDate(d.date)) continue;
            if (d.status === "Absent" || d.status === "Half Weekly-Off") {
                d.status = EXEMPT_DAY_STATUS;
                d.statusAbbr = "EX";
                d.isExempt = true;
                delete d.isOverride;
                delete d.overrideStatus;
                exemptTs.add(new Date(d.date).getTime());
            }
        }
        if (exemptTs.size > 0) {
            absentDays = Math.max(0, absentDays - absentDates.filter(d => exemptTs.has(new Date(d).getTime())).length);
            for (let i = absentDates.length - 1; i >= 0; i--) {
                if (exemptTs.has(new Date(absentDates[i]).getTime())) absentDates.splice(i, 1);
            }
            for (let i = lateDates.length - 1; i >= 0; i--) {
                if (exemptTs.has(new Date(lateDates[i]).getTime())) { lateDates.splice(i, 1); lateDays = Math.max(0, lateDays - 1); }
            }
            presentDays = Math.max(0, totalWorkingDays - leaveDays - absentDays);
            if (empExempt) halfDays = 0;
        }

        results.push({
            employee: {
                _id:         emp._id,
                name:        `${emp.firstname}${emp.lastname ? " " + emp.lastname : ""}`,
                empCode:     emp.empCode,
                department:  emp.department,
                designation: emp.designation,
            },
            summary: {
                totalWorkingDays,
                presentDays:   Math.round(presentDays * 10) / 10,
                halfDays,
                absentDays:    Math.round(absentDays * 10) / 10,
                leaveDays:     Math.round(leaveDays * 10) / 10,
                lateDays,
                earlyGoingDays,
                overtimeHours: Math.round(totalOT * 100) / 100,
                attendanceExempt: empExempt,
            },
            lateDates,
            absentDates,
            earlyGoingDates,
            dailyAttendance,
        });
    }

    return { results, holidaysMeta: Array.from(holidayMetaMap.values()), totalDaysInMonth };
};
