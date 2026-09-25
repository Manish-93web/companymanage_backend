/**
 * monthlyAttendanceReportEngine.js
 *
 * Enriched superset of utils/monthlyAttendanceEngine.js, built specifically for
 * the HR/Admin "Monthly Summary" attendance report. The original engine is left
 * completely untouched — it still powers the Manager mobile snapshot and any
 * other existing caller — so this file exists instead of rewriting it in place.
 *
 * Everything the base engine does (holiday/weekly-off/shift-schedule/rotating-
 * shift resolution, grace-band day classification) is preserved verbatim. On
 * top of that, this engine additionally computes, per employee per month:
 *
 *   - Employment-window clipping: days before joiningDate / after lastWorkingDay
 *     are marked "Not Employed" and excluded from totalWorkingDays (a mid-month
 *     joiner/leaver must not show a full month of working days).
 *   - onTimeDays + lateBandCounts: a DYNAMIC per-employee array of whatever
 *     grace-band labels the org/shift actually has configured (bands are
 *     admin-defined text + thresholds — nothing here is hardcoded to a fixed
 *     band count or name; see utils/graceBands.js).
 *   - missedCheckOutDays: days with an open check-in and no check-out. (A
 *     missed CHECK-IN cannot be represented — Attendance.model.js requires
 *     `checkIn` on every log — so it is not a column this engine can produce.)
 *   - paidLeaveDays / unpaidLeaveDays split, via LeaveType.isPaid.
 *   - lopDays ("Total LOP after adjustment"): computed with the SAME formula
 *     payroll uses (utils/lopEngine.js — absent days auto-absorbed against the
 *     employee's paid-leave balance in the org's configured priority order,
 *     residual = LOP). If this employee/month/year already has a persisted
 *     SalaryCalculation, its figures are used verbatim (`lopSource: 'payroll'`,
 *     zero divergence by construction); otherwise the formula runs live off
 *     this engine's own day classification (`lopSource: 'estimated'`).
 *   - lateLopDays ("LOP with late"): the late-coming pay-penalty day-count,
 *     always live (utils/graceBands.js resolveBandOutcome().payPenaltyDays for
 *     Bands-mode orgs, utils/latePenaltyEngine.js for legacy Simple-mode orgs) —
 *     a pure function of attendance + config, so there is no estimate/actual
 *     split for this one.
 *
 * See AttendanceReports.controller.js for how `lateBandCounts` (dynamic per
 * employee) gets merged into a stable column union across the whole report.
 */

import { Attendance }         from "../models/Attendance.model.js"
import { Leave }              from "../models/Leave.model.js"
import { buildHolidayIndex }  from "./holidayResolver.js"
import { WorkingHours }       from "../models/WorkingHours.model.js"
import { Shift }              from "../models/Shift.model.js"
import { EmployeeShift }      from "../models/EmployeeShift.model.js"
import { ShiftSchedule }      from "../models/ShiftSchedule.model.js"
import { Organization }       from "../models/Organization.model.js"
import { LeaveType }          from "../models/LeaveType.model.js"
import { SalaryCalculation }  from "../models/SalaryCalculation.model.js"
import { ON_LEAVE_STATUSES, buildOnLeaveStatusResolverForEmployees } from "./leaveStatus.js"
import { resolveGraceBandConfig, classifyLateBand, resolveBandOutcome, moreSevereStatus } from "./graceBands.js"
import { fetchAncestorOrganizationIds } from "./hierarchy.js"
import { computeLopForMonth } from "./lopEngine.js"
import { notYetElapsedTimeSet } from "./istDate.js"
import { isAttendanceExempt, buildExemptionPredicate, EXEMPT_DAY_STATUS } from "./attendanceExemption.js"
import { computeLegacyLatePenaltyDays } from "./latePenaltyEngine.js"
import { getWeeklyOffTypeForEmployee, isWithinWeeklyOffWaitingPeriod } from "./weeklyOffs.js"
import { getAttendanceWeight, getShiftDurationHours } from "./salaryEngine.js"
import { resolveAssignmentsBulk } from "./assignmentResolver.js"

// Business-timezone fallback when an org has no `timezone` set (Organization
// default is also Asia/Kolkata). Shift times like "09:00" are wall-clock in the
// org's timezone, while check-in/out instants are stored in UTC — so late/early
// MUST be compared in the org timezone, NOT the server's local timezone.
const DEFAULT_TZ = "Asia/Kolkata";

/** Wall-clock minutes-of-day of a UTC instant, in a given IANA timezone (server-tz independent). */
const zonedMinutesOfDay = (date, tz) => {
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
 * MUST read the UTC calendar fields (getUTC*), not the server-local ones. This
 * server resolves its local zone to Asia/Calcutta (UTC+5:30); reading local
 * getFullYear()/getMonth()/getDate() off a stored instant like
 * "2026-04-01T18:30:00.000Z" rolls it into April 2nd instead of April 1st —
 * exactly the off-by-one-day misattribution utils/attendanceExemption.js's own
 * dayKey() (correctly UTC-based) was written to avoid. Well-formed UTC-midnight
 * dates are unaffected either way; only non-midnight stored instants diverge.
 */
export const normalizeDate = (d) => {
    const dt = new Date(d);
    return new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate()));
};

/** "HH:MM" from a Date */
const fmtTime = (d) => (d ? new Date(d).toTimeString().slice(0, 5) : null);

/**
 * Per-employee FULL weekly-off decision — canonical logic lives in utils/weeklyOffs.js.
 * Third arg may be the raw org weeklyOffs array (legacy) OR the whole WHC lean object
 * (version-aware, effective-dated). Half week-offs return false — working day.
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

/**
 * Resolves an employee's employment window clip for this month, from whichever
 * of `joiningDate` / `lastWorkingDay` are actually set on the Employee doc. Both
 * are optional — a missing bound means "no clip on that side" (we never invent
 * a boundary the HR record doesn't state).
 */
const resolveEmploymentWindow = (emp) => ({
    joinDate: emp.joiningDate ? normalizeDate(emp.joiningDate) : null,
    exitDate: emp.lastWorkingDay ? normalizeDate(emp.lastWorkingDay) : null,
});

/**
 * Builds, per org, a name→LeaveType map using the exact-org > ancestor-org >
 * system-default precedence (see feedback_org_hierarchy_leavetype_resolution).
 * Needed so `leavePriorityOrder` names (e.g. "CL") resolve to the SAME LeaveType
 * document an employee's `leaveBalance[]` actually references — picking the
 * wrong org-level doc with the same name would silently zero out the balance
 * lookup and turn a covered absence into unadjusted LOP.
 */
const buildLeaveTypeMapForOrgChain = (orgChain, allLeaveTypeDocs) => {
    const map = new Map();
    // Lowest priority first: system defaults.
    for (const lt of allLeaveTypeDocs) {
        if (lt.isSystemDefault) map.set((lt.name || "").toUpperCase(), lt);
    }
    // Then walk the chain FARTHEST ancestor → nearest → own org, so the
    // employee's own org (processed last) wins any name collision.
    for (let i = orgChain.length - 1; i >= 0; i--) {
        const oid = orgChain[i];
        for (const lt of allLeaveTypeDocs) {
            if (!lt.isSystemDefault && lt.organizationID?.toString() === oid) {
                map.set((lt.name || "").toUpperCase(), lt);
            }
        }
    }
    return map;
};

// ─────────────────────────────────────────────────────────────────────────────
// Main engine
// ─────────────────────────────────────────────────────────────────────────────

/**
 * computeEnrichedMonthlyAttendanceForEmployees
 *
 * @param {Array} employees  Lean Employee docs. Each MUST carry:
 *                           _id, organizationID, weeklyOffs,
 *                           firstname, lastname, empCode,
 *                           department (populated {name} or id), designation (populated {name} or id),
 *                           joiningDate, lastWorkingDay, separationStatus, leaveBalance,
 *                           weeklyOffEligibility (per-employee override — Default/Exempt/Gated,
 *                           see isWithinWeeklyOffWaitingPeriod in utils/weeklyOffs.js).
 * @param {number} m         Month 1-12
 * @param {number} y         Full year
 *
 * @returns {{ results: Array, holidaysMeta: Array, totalDaysInMonth: number }}
 */
export const computeEnrichedMonthlyAttendanceForEmployees = async (employees, m, y) => {
    const totalDaysInMonth = new Date(y, m, 0).getDate();
    // A day with no attendance record can mean two very different things: the employee
    // didn't show up, or the day simply hasn't happened yet (any date after today, for
    // the current in-progress month). Every other branch below only ever runs for a date
    // that has already occurred, so a future date must never fall through to "no logs
    // found ⇒ Absent" — that would mark someone absent for days still days away.
    const todayUTC = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()));

    if (!employees?.length) {
        return { results: [], holidaysMeta: [], totalDaysInMonth };
    }

    const startDate = new Date(Date.UTC(y, m - 1, 1));
    const endDate   = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));

    // Org id of an employee — tolerant of organizationID being either a raw
    // ObjectId or a populated { _id, ... } doc (some callers populate it).
    const orgIdOf = (e) =>
        (e?.organizationID?._id || e?.organizationID)?.toString() || null;

    // Deputation: WHC/grace-band/shift-day-time/timezone resolution follows the ATTENDANCE
    // axis (assignmentResolver.js's attendanceOwner, default 'host'), not the employee's home
    // org — the same rule holidayResolver.js's org-chain walk and attendancePolicy.js's
    // geofence anchor already apply, for the identical reason (DEPUTATION.md §3 scopes
    // "geo-fence, shift, working hours" to this axis). Snapshotted at `endDate` (the report
    // month's last day) — the same granularity buildHolidayIndex uses below, so holiday and
    // WHC resolution can never disagree within one report call. A no-op for the non-deputed
    // majority and for an attendanceOwner:'home' deputation (axisOrg returns the home org
    // either way).
    const deputationAssignments = await resolveAssignmentsBulk(employees, endDate);
    const attendanceOrgIdOf = (e) => {
        const r = deputationAssignments.get(e._id.toString());
        return (r?.isDeputed && r.attendanceOrgID) ? r.attendanceOrgID.toString() : orgIdOf(e);
    };

    // Org scope derived from the employees themselves (handles cross-org teams) UNIONED with
    // each employee's resolved attendance-owner org, so a deputed-in employee's host org's
    // WorkingHours/timezone actually gets fetched below — not just their home org's.
    const orgIDs = [...new Set(
        employees.flatMap((e) => [orgIdOf(e), attendanceOrgIdOf(e)]).filter(Boolean)
    )];

    const empIds = employees.map((e) => e._id);

    // ── Ancestor chains (cached, cheap) — needed for exact-org>ancestor>system
    //    LeaveType resolution, since employees can sit at any level of the tree ──
    const ancestorChains = await Promise.all(
        orgIDs.map(async (oid) => [oid, ...(await fetchAncestorOrganizationIds(oid))])
    );
    const orgChainMap = new Map(orgIDs.map((oid, i) => [oid, ancestorChains[i]]));
    const allChainOrgIds = [...new Set(ancestorChains.flat())];

    // ── Org-level config: WHC + Holidays + Timezones + LeaveTypes + persisted
    //    payroll (parallel) ──────────────────────────────────────────────────
    // Holidays resolve per EMPLOYEE via holidayResolver.js — see the identical
    // note in utils/monthlyAttendanceEngine.js, whose holiday handling this file
    // claims to preserve "verbatim". This also closes the same pre-existing
    // ancestor-union gap that engine had (query was `orgIDs`, not `allChainOrgIds`).
    const [whcDocs, holidayIndex, orgDocs, leaveTypeDocs, salaryCalcDocs] = await Promise.all([
        // Queried across the full ancestor chain (not just orgIDs) — an org without
        // its OWN active WorkingHours doc inherits its parent's (group-company
        // setup), same precedence as WorkingHours.getActiveConfig().
        WorkingHours.find({ organizationID: { $in: allChainOrgIds }, isActive: true })
            .select("organizationID createdAt weeklyOffs weeklyOffVersions graceMinutes checkOutGraceMinutes standardWorkingHours thresholdPresentPct thresholdHalfDayPct overtimeEnabled overtimeGraceMinutes lateComingMode graceBands lateCycle ignoreIfEffectiveHoursMet sandwichRuleEnabled weeklyOffEligibilityEnabled weeklyOffEligibilityWaitingDays weeklyOffEligibilityTreatment leavePriorityOrder latePenaltyType lateDaysAllowed latePenaltyFrequency latePenaltyDeductionDays dayStartTime dayEndTime attendanceTrackingDefault missingCheckoutPolicy")
            .lean(),
        buildHolidayIndex(employees, startDate, endDate),
        Organization.find({ _id: { $in: orgIDs } })
            .select("timezone")
            .lean(),
        LeaveType.find({
            $or: [
                { organizationID: { $in: allChainOrgIds } },
                { isSystemDefault: true }
            ],
            isActive: true,
        }).lean(),
        // Persisted payroll LOP — authoritative for months already calculated.
        SalaryCalculation.find({ employee: { $in: empIds }, month: m, year: y })
            .select("employee lopDays autoLeaveDays autoLeaveBreakdown")
            .lean(),
    ]);

    // Own-org WHC docs only, newest first so a duplicate-active-config anomaly
    // resolves to the same doc WorkingHours.getActiveConfig() would return.
    const whcByOwnOrg = new Map();
    for (const w of [...whcDocs].sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))) {
        const k = w.organizationID.toString();
        if (!whcByOwnOrg.has(k)) whcByOwnOrg.set(k, w);
    }
    // Effective WHC per employee-facing org — own config, else nearest ancestor
    // with one (mirrors WorkingHours.getActiveConfig()'s hierarchy fallback).
    const effectiveWhcByOrg = new Map(orgIDs.map((oid) => {
        for (const chainOid of orgChainMap.get(oid)) {
            const cfg = whcByOwnOrg.get(chainOid);
            if (cfg) return [oid, cfg];
        }
        return [oid, null];
    }));
    const orgTzMap = new Map(orgDocs.map((o) => [o._id.toString(), o.timezone || DEFAULT_TZ]));

    // Per-org LeaveType priority map (exact-org > ancestor > system-default).
    const leaveTypesByOrgMap = new Map(
        orgIDs.map((oid) => [oid, buildLeaveTypeMapForOrgChain(orgChainMap.get(oid), leaveTypeDocs)])
    );

    // Persisted payroll figures, latest write wins if more than one doc exists
    // for an employee this month (e.g. dual-org billing edge case).
    const salaryCalcMap = new Map();
    for (const sc of salaryCalcDocs) salaryCalcMap.set(sc.employee.toString(), sc);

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
        // `leaveType` now also carries `isPaid` — needed to split paid/unpaid.
        Leave.find({
            employee: { $in: empIds },
            status:   { $in: ON_LEAVE_STATUSES },
            $or: [
                { startdate: { $gte: startDate, $lte: endDate } },
                { enddate:   { $gte: startDate, $lte: endDate } },
                { startdate: { $lte: startDate }, enddate: { $gte: endDate } },
            ],
        })
            .populate("leaveType", "name isPaid")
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
    // a deputation moves it — never the approver's). Resolved at the month being reported, since
    // deputations are effective-dated.
    const onLeaveStatusesFor = await buildOnLeaveStatusResolverForEmployees(employees, startDate);

    const leaveMap = new Map();  // empIdStr → Map<dateTs, {leaveType, isHalfDay, halfDaySession, isPaid}>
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
                    // Missing/unpopulated leaveType counts as paid — matches
                    // calculateLeaveDays()'s strict `=== false` convention in salaryEngine.
                    isPaid:         lv.leaveType?.isPaid !== false,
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
        // Home org — still what LeaveType priority resolution below keys off (leavePolicyOwner
        // axis, untouched by this fix). `attnOrgKey` is the attendance axis: which org's WHC
        // (grace bands, shift day-times, timezone) governs THIS employee's punctuality figures.
        const orgKey    = orgIdOf(emp) || orgIDs[0];
        const attnOrgKey = attendanceOrgIdOf(emp) || orgKey;
        const orgWhc    = effectiveWhcByOrg.get(attnOrgKey) || null;
        // Per-day so an effective-dated change splits the month; `empExempt` stays the
        // month-level answer used for the summary badge and the day-status post-pass.
        const isExemptOnDate = buildExemptionPredicate(emp, orgWhc);
        const empExempt = isAttendanceExempt(emp, orgWhc);
        const orgTz     = orgTzMap.get(attnOrgKey) || DEFAULT_TZ;
        const empHldMap = holidayIndex.stampsFor(emp._id)
        const leaveTypesByName = leaveTypesByOrgMap.get(orgKey) || new Map();

        const empAttMap = attMap.get(eid)   || new Map();
        const empLvMap  = leaveMap.get(eid) || new Map();
        const { joinDate, exitDate } = resolveEmploymentWindow(emp);

        const dailyAttendance = [];
        let presentDays = 0, halfDays = 0, absentDays = 0, leaveDays = 0;
        let paidLeaveDays = 0, unpaidLeaveDays = 0;
        let lateDays = 0, earlyGoingDays = 0, totalOT = 0;
        let onTimeDays = 0, missedCheckOutDays = 0;
        const lateDates = [], absentDates = [], earlyGoingDates = [];
        // Grace-bands: running per-employee free-count across the cycle. The day loop
        // below walks days 1..N in order, so this Map stays correct as-is.
        const lateBandFreeUsed = new Map();
        const bandCountsMap = new Map(); // label → { label, fromMin, toMin, count }

        // Late-coming pay-penalty tally, kept separate per mode so a mid-month
        // shift change between Simple/Bands can never double-count a day.
        let bandLatePenaltyDaysAccum = 0;
        let legacyLateDaysCount = 0;
        const legacyLateDates = [];

        // Feed for the shared LOP formula (utils/lopEngine.js) — built from THIS
        // engine's own (shift-schedule-aware) day resolution.
        const workingDatesForLop = [];
        const weeklyOffDatesForLop = [];
        const halfWeeklyOffDatesForLop = [];
        const holidayDatesForLop = [];
        const optionalHolidayTimeSetForLop = new Set();
        const attendanceMapForLop = new Map();
        const leaveMapForLop = new Map();
        // Approved LWP dates. Only lopEngine's attendance-exempt path reads this —
        // for tracked employees unpaid days already fall through §3 as absences.
        const unpaidLeaveMapForLop = new Map();

        for (let day = 1; day <= totalDaysInMonth; day++) {
            const date   = new Date(Date.UTC(y, m - 1, day));
            const dateTs = date.getTime();

            // ── Future date — hasn't happened yet, so there is nothing to report ──
            // Still counts toward totalWorkingDays below (that figure is the month's
            // fixed schedule total, not "days elapsed so far"), just not toward
            // present/absent/leave — those describe what actually happened.
            if (date > todayUTC) {
                dailyAttendance.push({ date, status: "Upcoming", statusAbbr: "—" });
                continue;
            }

            // ── Outside the employment window (before joining / after exit) ────
            if ((joinDate && date < joinDate) || (exitDate && date > exitDate)) {
                dailyAttendance.push({ date, status: "Not Employed", statusAbbr: "NE" });
                continue;
            }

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
                holidayDatesForLop.push(date);
                if (isOpt) optionalHolidayTimeSetForLop.add(dateTs);
                continue;
            }

            const leave = empLvMap.get(dateTs);
            const att   = empAttMap.get(dateTs);

            const { scheduledWeeklyOff, shift: empShift } = resolveShiftForDay(
                eid, date, scheduleMap, assignmentMap, shiftMap
            );

            // New-joiner weekly-off eligibility waiting period
            // (Docs/WEEKLY_OFF_ELIGIBILITY_WAITING_PERIOD_PLAN.md). Applies identically
            // regardless of WHICH source (this shift-schedule row, or the org/employee WO
            // rules below) decided the day is a weekly-off — both short-circuits must
            // respect it symmetrically, or a shift-schedule-driven org would silently
            // bypass the gate. Display never changes (still "Weekly-Off" everywhere); only
            // the LOP feed treats a payable date like an ordinary day — same split
            // technique salaryEngine.js uses for the sandwich rule (§6.2 of the plan).
            const woGated = isWithinWeeklyOffWaitingPeriod(date, emp, orgWhc);
            const woPayable = woGated && orgWhc?.weeklyOffEligibilityTreatment === 'ShownButPayable';

            if (scheduledWeeklyOff) {
                dailyAttendance.push({ date, status: "Weekly-Off", ...(woPayable ? { isPreEligibilityWeeklyOff: true } : {}) });
                if (woPayable) {
                    workingDatesForLop.push(date);
                    const { weight } = getAttendanceWeight(att || {}, orgWhc, getShiftDurationHours(empShift));
                    if (weight > 0) attendanceMapForLop.set(dateTs, weight);
                } else {
                    weeklyOffDatesForLop.push(date);
                }
                continue;
            }

            // Version-aware: pass the whole WHC object so the rule set effective ON this
            // date applies (effective-dated weekly-off changes stay historically correct).
            const woType = getWeeklyOffTypeForEmployee(date, emp, orgWhc);
            const isWeeklyOff     = woType === "Full";
            const isHalfWeeklyOff = woType === "Half"; // half-working day: expected 0.5
            // Membership is a pure date-rule fact — record it once here so every branch
            // below (override / no-logs / has-logs) feeds lopEngine the 0.5 expectation.
            if (isHalfWeeklyOff) halfWeeklyOffDatesForLop.push(date);

            // ── Attendance override status ─────────────────────────────────────
            // Weight mirrors utils/salaryEngine.js:getAttendanceWeight exactly —
            // this is what feeds the LOP formula, so it must agree with payroll's
            // own override semantics even though the DISPLAY status below keeps
            // this engine's own (slightly broader) override handling unchanged.
            if (att?.overrideStatus) {
                const os = att.overrideStatus;
                workingDatesForLop.push(date);
                if (os === "Absent") {
                    // Half week-off: cap even an explicit Absent override at 0.5 (matches lopEngine).
                    absentDays += isHalfWeeklyOff ? 0.5 : 1;
                    absentDates.push(date);
                    dailyAttendance.push({ date, status: "Absent", isOverride: true, overrideStatus: os, ...(isHalfWeeklyOff ? { isHalfWeeklyOff: true } : {}) }); continue;
                }
                if (os === "Half Day") {
                    halfDays++; presentDays += 0.5;
                    attendanceMapForLop.set(dateTs, 0.5);
                    dailyAttendance.push({ date, status: "Half-Day", isOverride: true, overrideStatus: os }); continue;
                }
                if (os === "Present") {
                    presentDays++;
                    attendanceMapForLop.set(dateTs, 1.0);
                    dailyAttendance.push({ date, status: "Present", isOverride: true, overrideStatus: os }); continue;
                }
                if (os === "Leave-Adjust") {
                    leaveDays++;
                    attendanceMapForLop.set(dateTs, 1.0); // matches getAttendanceWeight — payroll treats this as paid, not a leave-balance day
                    dailyAttendance.push({ date, status: "Leave", isOverride: false, overrideStatus: os }); continue;
                }
                if (["WFH", "OD", "CO"].includes(os)) {
                    presentDays++;
                    attendanceMapForLop.set(dateTs, 1.0);
                    dailyAttendance.push({ date, status: os, isOverride: true, overrideStatus: os }); continue;
                }
                if (os === "CW") {
                    // Display treats CW as present (unchanged from prior behaviour), but
                    // getAttendanceWeight() does NOT include CW in its paid-weight list —
                    // a pre-existing divergence between this engine and payroll. Feed the
                    // LOP formula per payroll's semantics (0 weight) to keep the estimate
                    // faithful to what payroll would actually compute.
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
                dailyAttendance.push({ date, status: "Weekly-Off", ...(woPayable ? { isPreEligibilityWeeklyOff: true } : {}) });
                if (woPayable) {
                    workingDatesForLop.push(date);
                    const { weight } = getAttendanceWeight(att || {}, orgWhc, getShiftDurationHours(empShift));
                    if (weight > 0) attendanceMapForLop.set(dateTs, weight);
                } else {
                    weeklyOffDatesForLop.push(date);
                }
                continue;
            }

            // ── No attendance logs ─────────────────────────────────────────────
            if (!att || !att.logs?.length) {
                workingDatesForLop.push(date);
                if (leave) {
                    const amt = leave.isHalfDay ? 0.5 : 1;
                    leaveDays += amt;
                    if (leave.isPaid) { paidLeaveDays += amt; leaveMapForLop.set(dateTs, amt); }
                    else { unpaidLeaveDays += amt; unpaidLeaveMapForLop.set(dateTs, amt); }
                    if (leave.isHalfDay) { halfDays++; presentDays += 0.5; }
                    dailyAttendance.push({
                        date,
                        status:    leave.isHalfDay ? "Half-Leave" : "Leave",
                        leaveType: leave.leaveType,
                    });
                } else if (isHalfWeeklyOff) {
                    // Half week-off missed: half the day was off; the working half is a
                    // 0.5 absence (lopEngine caps this date's expectation at 0.5).
                    absentDays += 0.5; absentDates.push(date);
                    dailyAttendance.push({ date, status: "Half Weekly-Off", statusAbbr: "HWO", isHalfWeeklyOff: true });
                } else {
                    absentDays++; absentDates.push(date);
                    dailyAttendance.push({ date, status: "Absent" });
                }
                continue;
            }

            // ── Has logs — compute timings ─────────────────────────────────────
            workingDatesForLop.push(date);
            const sortedLogs = [...att.logs].sort(
                (a, b) => new Date(a.checkIn) - new Date(b.checkIn)
            );
            const firstIn = sortedLogs[0]?.checkIn ? new Date(sortedLogs[0].checkIn) : null;
            const lastOut = sortedLogs.reduce((lo, lg) => {
                if (!lg.checkOut) return lo;
                const d = new Date(lg.checkOut);
                return !lo || d > lo ? d : lo;
            }, null);

            // Missed check-out: at least one log has a check-in but never got a
            // check-out. (Missed check-IN cannot be represented — Attendance.logs[]
            // requires checkIn, so a forgotten check-in looks identical to a plain
            // absence at the data-model level; there is no separate signal for it.)
            if (att.logs.some((l) => l.checkIn && !l.checkOut)) missedCheckOutDays++;

            // Late / early are compared in the ORG timezone (shift times are
            // wall-clock local; check-in/out instants are stored UTC).
            // Shift-assigned employees use their Shift's own start/end time; an
            // employee with NO shift assignment falls back to the org's default
            // day start/end time (WorkingHours.dayStartTime/dayEndTime — exists
            // specifically for this case). If the org hasn't configured that
            // either, there is no real basis to judge lateness against, so
            // shiftStartMin stays null — never invent a "09:00" start time nobody
            // configured. `rawLateBy` below already gates on `shiftStartMin !== null`,
            // so an unconfigured org correctly shows no late/band classification for
            // that day rather than a fabricated one. Same rule mirrored in
            // Attendance.controller.js's computeOrgFallbackLate and
            // Admin.controller.js's resolveShiftInfo fallback — keep all three in
            // sync. shiftEndMin follows the identical null-when-unconfigured shape —
            // do NOT invent either default.
            const shiftStartMin = empShift?.startTime ? hhmmToMinutes(empShift.startTime)
                : (orgWhc?.dayStartTime ? hhmmToMinutes(orgWhc.dayStartTime) : null);
            const shiftEndMin   = empShift?.endTime   ? hhmmToMinutes(empShift.endTime)
                : (orgWhc?.dayEndTime   ? hhmmToMinutes(orgWhc.dayEndTime)   : null);

            // Grace-bands config resolves per-day (shift may vary); free-count is
            // tracked per-employee via lateBandFreeUsed above.
            const bandCfg = resolveGraceBandConfig(orgWhc, empShift);
            const rawLateBy = (firstIn && shiftStartMin !== null)
                ? zonedMinutesOfDay(firstIn, orgTz) - shiftStartMin
                : null;

            let isLate = false, lateMinutes = 0;
            if (rawLateBy !== null && bandCfg.mode !== 'Bands') {
                // Simple mode — legacy flat grace (unchanged). `empShift` may be
                // null (shift-less employee using the org day-time fallback above).
                const grace = empShift?.graceMinutes ?? orgWhc?.graceMinutes ?? 0;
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
                if (outcome.payPenaltyDays > 0 && !isExemptOnDate(date)) bandLatePenaltyDaysAccum += outcome.payPenaltyDays;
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

            // A late punch on an exempt day carries no pay consequence, so it must not
            // reach the penalty tallies — checked per day so the tracked portion of a
            // partially exempt month still counts its lates.
            if (isLate && !isExemptOnDate(date)) {
                lateDays++; lateDates.push(date);
                if (bandCfg.mode !== 'Bands') { legacyLateDaysCount++; legacyLateDates.push(date); }
            }
            if (isEarlyGoing) { earlyGoingDays++; earlyGoingDates.push(date); }

            // Band-forced status vs hours-worked status → MORE SEVERE wins (client-confirmed).
            const statusWithBand = bandStatusMark
                ? moreSevereStatus(computedStatus, bandStatusMark)
                : computedStatus;
            const finalStatus = leave?.isHalfDay ? "Half-Day" : statusWithBand;

            // On-time / band-window bucketing — a pure time-window classification of
            // arrival punctuality, independent of any escalation/free-count/pay-
            // consequence semantics. Only counted on days the employee actually
            // attended (Present/Half-Day) — a day that ends up Absent (e.g. left too
            // early despite an on-time arrival) must not inflate On Time/band totals
            // past what Working Days - Absent can support. "On time" = arrived at or
            // before shift start; otherwise the day falls into whichever band the
            // org (or shift) has configured — label text comes straight from admin
            // config, never hardcoded here.
            if (rawLateBy !== null && finalStatus !== "Absent") {
                if (rawLateBy <= 0) {
                    onTimeDays++;
                } else if (bandCfg.mode === 'Bands') {
                    const windowBand = classifyLateBand(rawLateBy, bandCfg.bands);
                    if (windowBand) {
                        const key = windowBand.label || `${windowBand.fromMin}-${windowBand.toMin ?? '∞'}`;
                        const existing = bandCountsMap.get(key);
                        if (existing) { existing.count++; existing.dates.push(date); }
                        else bandCountsMap.set(key, {
                            label: windowBand.label || key,
                            fromMin: windowBand.fromMin,
                            toMin: windowBand.toMin,
                            color: windowBand.color || "",
                            count: 1,
                            dates: [date],
                        });
                    }
                }
            }

            if (finalStatus === "Present") {
                presentDays++;
                attendanceMapForLop.set(dateTs, 1.0);
            } else if (finalStatus === "Half-Day") {
                halfDays++; presentDays += 0.5;
                attendanceMapForLop.set(dateTs, 0.5);
                // Attendance logs present AND a half-day leave forced this — the leave
                // half hasn't been counted anywhere above (no-logs branch only), so
                // count it here too or leaveDays/paid-unpaid split under-reports it.
                // Also feed it into leaveMapForLop: without this, lopEngine only sees
                // the worked half (attW=0.5) and no leave coverage for the other half,
                // wrongly treating a fully-covered half-day-leave day as 0.5 LOP.
                if (leave?.isHalfDay) {
                    leaveDays += 0.5;
                    if (leave.isPaid) { paidLeaveDays += 0.5; leaveMapForLop.set(dateTs, 0.5); }
                    else { unpaidLeaveDays += 0.5; unpaidLeaveMapForLop.set(dateTs, 0.5); }
                }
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
                missedCheckOut: att.logs.some((l) => l.checkIn && !l.checkOut),
                otHours:      Math.round(otHours * 100) / 100,
                leaveType:    leave?.leaveType || null,
                hoursWorked:  Math.round(hoursWorked * 100) / 100
            });
        }

        // Half week-off days contribute 0.5 working day (worked or not).
        const totalWorkingDays = dailyAttendance.reduce((sum, d) => {
            if (d.status === "Holiday" || d.status === "Optional Holiday" ||
                d.status === "Weekly-Off" || d.status === "Not Employed") return sum;
            return sum + (d.isHalfWeeklyOff ? 0.5 : 1);
        }, 0);

        // ── LOP: persisted payroll figure if this month has been calculated,
        //    otherwise the same formula run live off this engine's own day data ──
        const persistedCalc = salaryCalcMap.get(eid);
        let lopDays, autoLeaveDays, autoLeaveBreakdown, lopSource;
        if (persistedCalc) {
            lopDays = persistedCalc.lopDays ?? 0;
            autoLeaveDays = persistedCalc.autoLeaveDays ?? 0;
            autoLeaveBreakdown = persistedCalc.autoLeaveBreakdown ?? [];
            lopSource = "payroll";
        } else {
            // Same rule payroll applies (see notYetElapsedSet in lopEngine.js) — without this,
            // an "estimated" LOP figure here would count future days that salaryEngine.js's own
            // run of the exact same month would not, breaking this engine's documented promise
            // to never drift from what payroll actually pays.
            const lopResult = computeLopForMonth({
                workingDates: workingDatesForLop,
                attendanceMap: attendanceMapForLop,
                leaveMap: leaveMapForLop,
                optionalHolidayTimeSet: optionalHolidayTimeSetForLop,
                weeklyOffDates: weeklyOffDatesForLop,
                halfWeeklyOffDates: halfWeeklyOffDatesForLop,
                holidayDates: holidayDatesForLop,
                workingHoursConfig: orgWhc,
                leaveBalance: emp.leaveBalance,
                leaveTypesByName,
                attendanceExempt: empExempt,
                isExemptOn: isExemptOnDate,
                unpaidLeaveMap: unpaidLeaveMapForLop,
                compOffBalance: emp.compOffBalance,
                notYetElapsedSet: notYetElapsedTimeSet(workingDatesForLop),
            });
            lopDays = Math.round(lopResult.lopDays * 100) / 100;
            autoLeaveDays = Math.round(lopResult.autoLeaveDays * 100) / 100;
            autoLeaveBreakdown = lopResult.autoLeaveBreakdown;
            lopSource = "estimated";
        }

        // ── Late-coming LOP-equivalent days — always live, config-driven, no
        //    leave-balance dependency, so there is no payroll/estimate split. ──
        const legacyPenalty = computeLegacyLatePenaltyDays({
            lateDaysCount: legacyLateDaysCount, lateDates: legacyLateDates, workingHoursConfig: orgWhc,
        });
        const lateLopDays = Math.round((bandLatePenaltyDaysAccum + legacyPenalty.penaltyDays) * 100) / 100;

        const lateBandCounts = Array.from(bandCountsMap.values())
            .sort((a, b) => (a.fromMin ?? 0) - (b.fromMin ?? 0));

        // ── Attendance-exempt post-pass ───────────────────────────────────────
        // Owners/directors/management are not evaluated against attendance, so an
        // unpunched working day is not an absence — it is simply not applicable.
        // Rewriting the already-built day list here (rather than branching at each
        // of the three absent-marking sites above) keeps one rule in one place and
        // guarantees the summary agrees with the day grid.
        //
        // Their real punches are deliberately left untouched: a day they DID mark
        // still reports Present. Only the unworked days are relabelled, so nothing
        // synthetic ever enters the attendance record.
        // Applied per day, so an effective-dated change relabels only the days it
        // actually covers and the tracked portion of the month keeps its real statuses.
        let exemptDayCount = 0;
        for (const d of dailyAttendance) {
            if (!isExemptOnDate(d.date)) continue;
            exemptDayCount++;
            if (d.status === "Absent" || d.status === "Half Weekly-Off") {
                d.status = EXEMPT_DAY_STATUS;
                d.statusAbbr = "EX";
                d.isExempt = true;
                delete d.isOverride;
                delete d.overrideStatus;
            }
        }
        if (exemptDayCount > 0) {
            const exemptTs = new Set(dailyAttendance.filter(d => d.status === EXEMPT_DAY_STATUS)
                .map(d => new Date(d.date).getTime()));
            // Only the relabelled days leave the absent tally; absences on tracked days stay.
            const removed = absentDates.filter(d => exemptTs.has(new Date(d).getTime()));
            absentDays = Math.max(0, absentDays - removed.length);
            for (let i = absentDates.length - 1; i >= 0; i--) {
                if (exemptTs.has(new Date(absentDates[i]).getTime())) absentDates.splice(i, 1);
            }
            // leaveDays covers BOTH paid and unpaid leave, so presentDays + leaveDays
            // + remaining absences reconciles to totalWorkingDays.
            presentDays = Math.max(0, totalWorkingDays - leaveDays - absentDays);
            if (empExempt) halfDays = 0;
            // lopDays is deliberately NOT zeroed: it carries approved-LWP days on exempt
            // days, which must still show as LOP and match what payroll deducted.
            // Auto-absorption figures only clear on a FULLY exempt month — a partial one
            // genuinely absorbed leave against absences in its tracked portion.
            if (empExempt) {
                autoLeaveDays = 0;
                autoLeaveBreakdown = [];
            }
        }
        // Exempt days are already excluded from the tallies feeding lateLopDays above,
        // so this needs no further adjustment for a partially exempt month.
        const effectiveLateLopDays = lateLopDays;

        results.push({
            employee: {
                _id:              emp._id,
                name:             `${emp.firstname}${emp.lastname ? " " + emp.lastname : ""}`,
                empCode:          emp.empCode,
                department:       emp.department,
                designation:      emp.designation,
                organizationID:   emp.organizationID,
                joiningDate:      emp.joiningDate || null,
                exitDate:         emp.lastWorkingDay || null,
                separationStatus: emp.separationStatus || "Active",
            },
            summary: {
                calendarDays:   totalDaysInMonth,
                totalWorkingDays,
                presentDays:    Math.round(presentDays * 10) / 10,
                halfDays,
                absentDays:     Math.round(absentDays * 10) / 10,
                leaveDays:      Math.round(leaveDays * 10) / 10,
                paidLeaveDays:  Math.round(paidLeaveDays * 10) / 10,
                unpaidLeaveDays: Math.round(unpaidLeaveDays * 10) / 10,
                lateDays,
                onTimeDays,
                lateBandCounts,
                earlyGoingDays,
                missedCheckOutDays,
                overtimeHours:  Math.round(totalOT * 100) / 100,
                lopDays, lopSource, autoLeaveDays, autoLeaveBreakdown,
                lateLopDays: effectiveLateLopDays,
                // Lets the UI badge the row and drop it from present%/absent%
                // denominators instead of showing a misleading 0% attendance.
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
