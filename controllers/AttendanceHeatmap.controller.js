import { Employee } from '../models/Employee.model.js';
import { Attendance } from '../models/Attendance.model.js';
import { Leave } from '../models/Leave.model.js';
import { buildHolidayIndex } from '../utils/holidayResolver.js';
import { WorkingHours } from '../models/WorkingHours.model.js';
import { ShiftSchedule } from '../models/ShiftSchedule.model.js';
import { Shift } from '../models/Shift.model.js';
import { EmployeeShift } from '../models/EmployeeShift.model.js';
import { ON_LEAVE_STATUSES, buildOnLeaveStatusResolver } from '../utils/leaveStatus.js';
import { resolveGraceBandConfig, resolveDayBandStatus } from '../utils/graceBands.js';
import { getWeeklyOffTypeForEmployee } from '../utils/weeklyOffs.js';
import { normalizeDate } from '../utils/monthlyAttendanceReportEngine.js';
import { resolveListOrgIds } from '../utils/orgScopeGuard.js';

// ── Helpers ───────────────────────────────────────────────────────────────────

// Safe org ID string — handles both raw ObjectId and populated { _id, name } objects
const getOrgIdStr = (orgId) => {
    if (!orgId) return null;
    if (typeof orgId === 'object' && orgId._id) return orgId._id.toString();
    return orgId.toString();
};

// DB dates are stored as IST-midnight in UTC (e.g. "2026-04-23T18:30:00.000Z" = April 24 IST).
// Adding IST offset before extracting the date gives the correct calendar date regardless of server TZ.
const toISTDateStr = (d) => {
    const IST_MS = 5.5 * 60 * 60 * 1000;
    return new Date(new Date(d).getTime() + IST_MS).toISOString().split('T')[0];
};

// Weekly-off TYPE for a date — canonical logic in utils/weeklyOffs.js.
// Priority mirrors getMonthSchedule virtual schedule generation:
//   1. Employee-specific weeklyOffs (exclusive)  2. Org WHC (version-aware)
// Returns "Full" | "Half" | null.
const weeklyOffTypeFor = (emp, date, orgWhcLike) =>
    getWeeklyOffTypeForEmployee(date, emp, orgWhcLike);

// ── Day builder ───────────────────────────────────────────────────────────────
//
// ctx is the per-employee context — never assume globals. Carries:
//   orgWeeklyOffs   : org WHC weeklyOffs array
//   whcGraceMinutes : org WHC graceMinutes (check-in tolerance)
//   weeklyOffPolicy : "Pay" | "Comp-Off" | "None" — drives auto-CW detection
//   resolveShift(date) → shift doc for that day (date-specific overrides honoured)
const buildDaysForEmployee = (emp, year, month, attendanceMap, leavesMap, holidayDates, schedWeeklyOffDates, ctx) => {
    const days = [];
    const daysInMonth = new Date(year, month, 0).getDate(); // month is 1-based

    // Employment window — mirrors monthlyAttendanceReportEngine.js's "Not Employed"
    // clip, so a mid-month joiner/leaver doesn't read as Absent before they existed.
    const joinDate = emp.joiningDate ? normalizeDate(emp.joiningDate) : null;
    const exitDate = emp.lastWorkingDay ? normalizeDate(emp.lastWorkingDay) : null;

    for (let d = 1; d <= daysInMonth; d++) {
        const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        const date = new Date(dateStr); // UTC midnight — getDay() is timezone-independent

        if ((joinDate && date < joinDate) || (exitDate && date > exitDate)) {
            days.push({ date: dateStr, status: 'NotEmployed', checkIn: null, checkOut: null, workingHours: null, lateBandApplied: null });
            continue;
        }

        const att = attendanceMap[dateStr];
        let checkIn = null;
        let checkOut = null;
        let workingHours = null;
        let status;
        let dayLateBand = null;

        // Pre-compute weekly-off decision — needed for both the empty-day branch
        // and the auto-CW upgrade for a present employee on a weekly-off day.
        // Half week-off is a WORKING day (no auto-CW, no Weekend cell) — it only
        // renders as HalfWeekend when the employee has no attendance at all.
        const isSchedWO = schedWeeklyOffDates.has(dateStr);
        const woType = weeklyOffTypeFor(emp, date, ctx.orgWhc);
        const isWOForEmp = isSchedWO || woType === 'Full';

        if (att) {
            const firstLog = att.logs?.[0];
            const lastLog = att.logs?.[att.logs?.length - 1];
            checkIn = firstLog?.checkIn || null;
            checkOut = lastLog?.checkOut || null;
            if (checkIn && checkOut) {
                workingHours = parseFloat(((new Date(checkOut) - new Date(checkIn)) / 3600000).toFixed(2));
            }

            const ov = att.overrideStatus;
            if (ov === 'Half Day') {
                status = 'HalfDay';
            } else if (ov === 'Absent') {
                status = 'Absent';
            } else if (ov === 'WFH') {
                status = 'WFH';
            } else if (ov === 'OD') {
                status = 'OD';
            } else if (ov === 'CW') {
                status = 'CW';
            } else if (ov === 'CO') {
                status = 'CO';
            } else if (ov === 'Leave-Adjust') {
                status = 'Leave';
            } else if (att.status === 'Leave') {
                status = 'Leave';
            } else if (att.status === 'Incomplete') {
                status = 'MI';
            } else if (checkIn) {
                // Late detection: use the employee's actual shift for the day
                // (date-specific schedule > assigned shift). Falls back to "no
                // late detection" rather than the previous hardcoded 09:30 — that
                // hardcoded threshold incorrectly flagged anyone on a 10AM+ shift.
                const shift = ctx.resolveShift(date);
                if (shift?.startTime) {
                    const [sh, sm] = shift.startTime.split(':').map(Number);
                    const startMin = sh * 60 + sm;
                    const ci = new Date(checkIn);
                    const ciMin = ci.getHours() * 60 + ci.getMinutes();
                    const rawLateBy = ciMin - startMin;
                    // Per-day shift band override, else the org-level band config.
                    const bandCfg = (shift.lateComingMode === 'Bands' && shift.graceBands?.length)
                        ? resolveGraceBandConfig(ctx.orgWhcRaw, shift) : ctx.bandCfg;
                    if (bandCfg?.mode === 'Bands') {
                        let worked = checkOut ? (new Date(checkOut) - ci) / 3600000 : 0;
                        if (worked < 0) worked += 24;
                        const res = resolveDayBandStatus({
                            bandCfg, rawLateByMin: rawLateBy,
                            effectiveHoursMet: checkOut ? worked >= ctx.thresholdPresent : false,
                            date, freeUsed: ctx.freeUsed,
                        });
                        if (res?.statusMark === 'Half-Day') status = 'HalfDay';
                        else if (res?.statusMark === 'Absent') status = 'Absent';
                        else status = res?.isLate ? 'Late' : 'Present';
                        dayLateBand = res?.lateBandApplied || null;
                    } else {
                        const grace = (shift.graceMinutes ?? ctx.whcGraceMinutes ?? 0);
                        status = ciMin > startMin + grace ? 'Late' : 'Present';
                    }
                } else {
                    status = 'Present';
                }

                // Auto-CW: mirrors Attendance.controller.js — when an employee
                // works on their weekly-off day and the org's policy is Comp-Off,
                // promote Present → CW so it shows up correctly on the heatmap.
                // The override flag isn't persisted in the DB for auto-CW, so
                // this must be recomputed at read time on every report.
                if ((status === 'Present' || status === 'Late') && isWOForEmp && ctx.weeklyOffPolicy === 'Comp-Off') {
                    status = 'CW';
                }
            } else {
                // Att record exists but no check-in
                status = 'MI';
            }
        } else if (date > new Date()) {
            status = null; // future
        } else if (isWOForEmp) {
            status = 'Weekend';
        } else if (holidayDates.has(dateStr)) {
            status = 'Holiday';
        } else if (leavesMap[dateStr]) {
            status = 'Leave';
        } else if (woType === 'Half') {
            status = 'HalfWeekend'; // half week-off, not worked — 0.5-day expectation missed
        } else {
            status = 'Absent';
        }

        days.push({ date: dateStr, status, checkIn, checkOut, workingHours, lateBandApplied: dayLateBand });
    }
    return days;
};

// ── Main handler ──────────────────────────────────────────────────────────────
export const GetAttendanceHeatmap = async (req, res) => {
    try {
        const { employeeID, month, year, orgID } = req.query;

        const now = new Date();
        const targetYear = year ? parseInt(year) : now.getFullYear();
        const targetMonth = month
            ? parseInt(month.split('-')[1] || month)
            : now.getMonth() + 1;

        const monthStart = new Date(targetYear, targetMonth - 1, 1);
        const monthEnd = new Date(targetYear, targetMonth, 0, 23, 59, 59, 999);

        // ── Resolve employee list ─────────────────────────────────────────────
        let employees = [];

        if (req.EMid) {
            const filter = {
                $or: [{ reportingManagerIDs: req.EMid }, { matrixManagerIDs: req.EMid }],
                status: 'Active'
            };
            if (employeeID) filter._id = employeeID;
            employees = await Employee.find(filter).select('firstname lastname empCode weeklyOffs weeklyOffVersions organizationID department designation workLocation joiningDate lastWorkingDay').lean();
        } else {
            const filter = { status: 'Active' };
            if (employeeID) {
                filter._id = employeeID;
            } else {
                // Was an EXACT organizationID match (no descendant rollup) for both the
                // explicit ?orgID filter AND an HR's own default org — so a Group/parent
                // org either picked or homed to only ever matched itself, never its child
                // companies. resolveListOrgIds is the shared "list-endpoint org filter"
                // resolver (own tree ∪ explicit grant, narrowed by an optional org pick).
                const orgIds = await resolveListOrgIds(req, orgID);
                if (orgIds) filter.organizationID = { $in: orgIds };
            }
            employees = await Employee.find(filter).select('firstname lastname empCode weeklyOffs weeklyOffVersions organizationID department designation workLocation joiningDate lastWorkingDay').lean();
        }

        if (employees.length === 0) {
            return res.status(200).json({ success: true, data: [] });
        }

        const employeeIDs = employees.map(e => e._id);
        const uniqueOrgIds = [...new Set(
            employees.map(e => getOrgIdStr(e.organizationID)).filter(Boolean)
        )];

        // ── Fetch all data in parallel ────────────────────────────────────────
        const [
            attendanceRecords, leaveRecords, holidayIndex,
            schedRecords,         // any ShiftSchedule for the month (WeeklyOff + shift overrides)
            workingHoursConfigs,
            empShiftAssignments,  // EmployeeShift rows that overlap with the month
        ] = await Promise.all([
            Attendance.find({
                employee: { $in: employeeIDs },
                date: { $gte: monthStart, $lte: monthEnd }
            }).select('employee date logs overrideStatus status').lean(),

            // Superset query; per-employee-org filter (leaveApprovalMode) applied when building leaveByEmp.
            Leave.find({
                employee: { $in: employeeIDs },
                status: { $in: ON_LEAVE_STATUSES },
                startdate: { $lte: monthEnd },
                enddate: { $gte: monthStart }
            }).select('employee startdate enddate status').lean(),

            // Per-EMPLOYEE holiday resolution (department/designation/location calendars).
            buildHolidayIndex(employees, monthStart, monthEnd),

            // ALL schedule rows for the month — both WeeklyOff entries AND
            // date-specific shift overrides (the latter is what drives correct
            // late detection for employees whose shift was swapped on a day).
            ShiftSchedule.find({
                employeeID: { $in: employeeIDs },
                date: { $gte: monthStart, $lte: monthEnd },
                status:     { $in: ["Scheduled", "Confirmed"] }
            }).populate('shiftID').select('employeeID date type shiftID').lean(),

            // WorkingHours per org — pull weeklyOffWorkPolicy + graceMinutes too
            // so auto-CW and late detection can be driven by config, not hardcodes.
            WorkingHours.find({
                organizationID: { $in: uniqueOrgIds },
                isActive: true
            }).select('organizationID weeklyOffs weeklyOffVersions weeklyOffWorkPolicy graceMinutes standardWorkingHours thresholdPresentPct checkOutGraceMinutes lateComingMode graceBands lateCycle ignoreIfEffectiveHoursMet').lean(),

            // Regular EmployeeShift assignments active in the period — late
            // detection's source of truth for an employee's shift start time.
            EmployeeShift.find({
                employeeID: { $in: employeeIDs },
                isActive: true,
                effectiveFrom: { $lte: monthEnd },
                $or: [{ effectiveTo: null }, { effectiveTo: { $gte: monthStart } }],
            }).select('employeeID shiftID assignmentType effectiveFrom effectiveTo rotationPattern rotationCycleWeeks priority').lean(),
        ]);

        // Round 2: fetch every referenced Shift doc in one query (start/end/grace)
        const shiftIdSet = new Set();
        for (const a of empShiftAssignments) {
            if (a.shiftID) shiftIdSet.add(a.shiftID.toString());
            for (const p of a.rotationPattern || []) if (p.shiftID) shiftIdSet.add(p.shiftID.toString());
        }
        const shiftDocs = shiftIdSet.size
            ? await Shift.find({ _id: { $in: [...shiftIdSet] } })
                .select('shiftName startTime endTime graceMinutes lateComingMode graceBands lateCycle ignoreIfEffectiveHoursMet')
                .lean()
            : [];
        const shiftMap = new Map(shiftDocs.map(s => [s._id.toString(), s]));

        // assignmentMap: empId → EmployeeShift[] sorted priority↓ effectiveFrom↓
        const assignmentMap = new Map();
        for (const a of empShiftAssignments) {
            const eid = a.employeeID.toString();
            if (!assignmentMap.has(eid)) assignmentMap.set(eid, []);
            assignmentMap.get(eid).push(a);
        }
        for (const arr of assignmentMap.values()) {
            arr.sort((a, b) =>
                (b.priority - a.priority) ||
                (new Date(b.effectiveFrom) - new Date(a.effectiveFrom))
            );
        }

        // scheduleByEmp[empId][YYYY-MM-DD] = schedule doc (for shift override + WO detection)
        const scheduleByEmp = {};
        const schedWOByEmp = {}; // backward-compat — WeeklyOff-only dates
        for (const sch of schedRecords) {
            const eid = sch.employeeID.toString();
            const ds = toISTDateStr(sch.date);
            (scheduleByEmp[eid] ||= {})[ds] = sch;
            if (sch.type === 'WeeklyOff') {
                (schedWOByEmp[eid] ||= new Set()).add(ds);
            }
        }

        // orgId → full WHC subset needed for context
        const workingHoursMap = {};
        workingHoursConfigs.forEach(wh => {
            workingHoursMap[getOrgIdStr(wh.organizationID)] = wh;
        });

        // Resolve which shift applies to a given employee on a given Date.
        // Priority: date-specific ShiftSchedule override > rotating > regular assignment.
        const resolveShiftForEmpDay = (eid, date) => {
            const ds = toISTDateStr(date);
            const sched = scheduleByEmp[eid]?.[ds];
            if (sched) {
                if (sched.type === 'WeeklyOff') return null;
                if (sched.shiftID) {
                    return sched.shiftID._id ? sched.shiftID : shiftMap.get(sched.shiftID.toString());
                }
            }
            const t = date.getTime();
            const assignment = (assignmentMap.get(eid) || []).find(a => {
                const from = new Date(a.effectiveFrom).getTime();
                const to   = a.effectiveTo ? new Date(a.effectiveTo).getTime() : Infinity;
                return from <= t && t <= to;
            });
            if (!assignment) return null;
            if (assignment.assignmentType === 'Rotating' && assignment.rotationPattern?.length) {
                const daysSinceStart = Math.floor((t - new Date(assignment.effectiveFrom).getTime()) / 86400000);
                const weekNumber = Math.floor(daysSinceStart / 7) % (assignment.rotationCycleWeeks ?? 4) + 1;
                const dow = date.getDay();
                const pattern = assignment.rotationPattern.find(p => p.weekNumber === weekNumber && p.daysOfWeek?.includes(dow));
                const sid = (pattern?.shiftID || assignment.shiftID)?.toString();
                return sid ? shiftMap.get(sid) || null : null;
            }
            const sid = assignment.shiftID?.toString();
            return sid ? shiftMap.get(sid) || null : null;
        };

        // ── Build lookup maps ─────────────────────────────────────────────────
        // empId → Set<IST date string> of that employee's OWN resolved holidays.
        const holidaySetByEmp = {};
        for (const emp of employees) {
            const empId = emp._id.toString();
            const set = new Set();
            for (const h of holidayIndex.listFor(emp._id)) set.add(toISTDateStr(h.date));
            holidaySetByEmp[empId] = set;
        }

        const attByEmp = {};
        for (const att of attendanceRecords) {
            const eid = att.employee.toString();
            const ds = toISTDateStr(att.date);
            if (!attByEmp[eid]) attByEmp[eid] = {};
            attByEmp[eid][ds] = att;
        }

        const empOrgIdMap = new Map(employees.map(e => [e._id.toString(), getOrgIdStr(e.organizationID)]));
        // Hierarchy-aware per-employee-org leaveApprovalMode resolver (group config cascades to children).
        const onLeaveStatusesFor = await buildOnLeaveStatusResolver(uniqueOrgIds);

        const leaveByEmp = {};
        for (const leave of leaveRecords) {
            const eid = leave.employee.toString();
            // Honour this employee's org leaveApprovalMode (FinalApproval drops "Manager Approved").
            if (!onLeaveStatusesFor(empOrgIdMap.get(eid)).includes(leave.status)) continue;
            if (!leaveByEmp[eid]) leaveByEmp[eid] = {};
            const startStr = toISTDateStr(leave.startdate);
            const endStr = toISTDateStr(leave.enddate);
            const [sy, sm, sd] = startStr.split('-').map(Number);
            const [ey, em, ed] = endStr.split('-').map(Number);
            let cur = new Date(Date.UTC(sy, sm - 1, sd));
            const end = new Date(Date.UTC(ey, em - 1, ed));
            while (cur <= end) {
                leaveByEmp[eid][cur.toISOString().split('T')[0]] = true;
                cur.setUTCDate(cur.getUTCDate() + 1);
            }
        }

        // ── Build response ────────────────────────────────────────────────────
        const data = employees.map(emp => {
            const empId = emp._id.toString();
            const orgWhc = workingHoursMap[getOrgIdStr(emp.organizationID)] || {};
            return {
                employeeID: emp._id,
                employeeName: `${emp.firstname} ${emp.lastname || ''}`.trim(),
                empCode: emp.empCode,
                year: targetYear,
                month: targetMonth,
                days: buildDaysForEmployee(
                    emp,
                    targetYear,
                    targetMonth,
                    attByEmp[empId] || {},
                    leaveByEmp[empId] || {},
                    holidaySetByEmp[empId] || new Set(),
                    schedWOByEmp[empId] || new Set(),
                    {
                        orgWhc:          orgWhc, // whole lean WHC — version-aware weekly-off resolution
                        whcGraceMinutes: orgWhc.graceMinutes ?? 0,
                        weeklyOffPolicy: orgWhc.weeklyOffWorkPolicy ?? 'Comp-Off',
                        resolveShift:    (date) => resolveShiftForEmpDay(empId, date),
                        // Tiered grace-bands context (org-level; per-day shift override honoured inside)
                        orgWhcRaw:       orgWhc,
                        bandCfg:         resolveGraceBandConfig(orgWhc, null),
                        thresholdPresent: (orgWhc.standardWorkingHours ?? 9) * ((orgWhc.thresholdPresentPct ?? 85) / 100),
                        freeUsed:        new Map(),
                    }
                )
            };
        });

        return res.status(200).json({ success: true, data });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};
