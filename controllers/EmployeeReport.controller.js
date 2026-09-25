/**
 * EmployeeReport.controller.js
 *
 * Per-employee 360° report — all data for one employee across time.
 *
 * Routes (all :employeeId in URL):
 *  1. GET /profile/:id   — Bio, current role, YTD salary summary
 *  2. GET /salary/:id    — Month-wise salary history (period filter)
 *  3. GET /attendance/:id— Month-wise attendance summary (period filter)
 *  4. GET /leaves/:id    — Current balances + leave transactions
 *  5. GET /shifts/:id    — Shift assignment history (all time)
 *  6. GET /journey/:id   — Employment journey via TransferHistory
 */

import { Employee }          from "../models/Employee.model.js";
import { SalaryCalculation } from "../models/SalaryCalculation.model.js";
import { EmployeeDocument }  from "../models/EmployeeDocument.model.js";
import { Attendance }        from "../models/Attendance.model.js";
import { Leave }             from "../models/Leave.model.js";
import { EmployeeShift }     from "../models/EmployeeShift.model.js";
import { TransferHistory }   from "../models/TransferHistory.model.js";
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js";
import { fillDeputedHostFields } from "../utils/deputationVisibility.js";
import { logAction }         from "../utils/logger.js";
import { resolveMaskingContext, resolveMaskedFieldsForEmployee, maskResponseData } from "../utils/authUtils.js";

// ─── Auth helper ──────────────────────────────────────────────────────────────
// Returns true if the requesting HR/Admin is allowed to see this employee.
// Admin (no req.ORGID) can see anyone. HR is limited to their org tree.
const canAccessEmployee = async (req, empOrgId) => {
    if (!req.ORGID) return true; // Admin
    const allowed = await resolveScopedOrgIds(req);  // own tree ∪ grant — docs/ORG_SCOPE.md
    return allowed.has(empOrgId?.toString());
};

// Build a flat list of { month, year } pairs covering fromMonth/Year → toMonth/Year
const buildMonthRange = (fMonth, fYear, tMonth, tYear) => {
    const pairs = [];
    let y = fYear, m = fMonth;
    while (y < tYear || (y === tYear && m <= tMonth)) {
        pairs.push({ month: m, year: y });
        if (++m > 12) { m = 1; y++; }
    }
    return pairs;
};

// ─────────────────────────────────────────────────────────────────────────────
// 1. PROFILE
//    GET /api/v1/employee-report/profile/:employeeId
// ─────────────────────────────────────────────────────────────────────────────
export const HandleEmployeeReportProfile = async (req, res) => {
    try {
        const { employeeId } = req.params;

        const emp = await Employee.findById(employeeId)
            .populate("department",    "name")
            .populate("designation",   "name")
            .populate("organizationID","name logo")
            .populate("jobGrade",      "name")
            .populate("leaveBalance.leaveType", "name isPaid isCompOff")
            .select([
                "firstname lastname empCode email contactnumber gender",
                "joiningDate dateOfBirth bloodGroup nationality maritalStatus",
                "status role department designation jobGrade organizationID",
                "leaveBalance compOffBalance noticePeriodDays",
                "profilePhoto ot_enabled",
            ].join(" "))
            .lean();

        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" });
        await fillDeputedHostFields([emp]);

        const empOrgId = emp.organizationID?._id?.toString() ?? emp.organizationID?.toString();
        if (!await canAccessEmployee(req, empOrgId))
            return res.status(403).json({ success: false, message: "Not authorized for this employee" });

        // Current shift
        const now = new Date();
        const currentShift = await EmployeeShift.findOne({
            employeeID: employeeId,
            effectiveFrom: { $lte: now },
            $or: [{ effectiveTo: null }, { effectiveTo: { $gte: now } }],
        })
            .populate("shiftID", "shiftName startTime endTime")
            .sort({ effectiveFrom: -1 })
            .lean();

        // YTD salary (current calendar year)
        const ytdCalcs = await SalaryCalculation.find({
            employee: employeeId,
            year: now.getFullYear(),
        })
            .select("month year finalPayableSalary grossSalary totalDeductions presentDays lopDays")
            .lean();

        const ytd = ytdCalcs.reduce((a, c) => {
            a.totalPaid       += c.finalPayableSalary || 0;
            a.totalGross      += c.grossSalary        || 0;
            a.totalDeductions += c.totalDeductions     || 0;
            return a;
        }, { totalPaid: 0, totalGross: 0, totalDeductions: 0 });

        logAction(req, "READ", "EmployeeReport", employeeId, "Profile", null, null,
            `Employee report profile — ${emp.empCode}`);

        return res.status(200).json({
            success: true,
            data: {
                employee:     emp,
                currentShift: currentShift || null,
                ytdSummary: {
                    year:            now.getFullYear(),
                    monthsProcessed: ytdCalcs.length,
                    ...ytd,
                },
            },
        });
    } catch (err) {
        console.error("[EmployeeReport/profile]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 2. SALARY HISTORY
//    GET /api/v1/employee-report/salary/:employeeId
//    Query: fromMonth, fromYear, toMonth, toYear  (default: current year, all months)
// ─────────────────────────────────────────────────────────────────────────────
export const HandleEmployeeReportSalary = async (req, res) => {
    try {
        const { employeeId } = req.params;
        const now = new Date();
        const {
            fromMonth = 1,
            fromYear  = now.getFullYear(),
            toMonth   = now.getMonth() + 1,
            toYear    = now.getFullYear(),
        } = req.query;

        // Auth
        const emp = await Employee.findById(employeeId)
            .select("organizationID firstname lastname empCode")
            .lean();
        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" });
        if (!await canAccessEmployee(req, emp.organizationID?.toString()))
            return res.status(403).json({ success: false, message: "Not authorized" });

        const monthPairs = buildMonthRange(
            parseInt(fromMonth, 10), parseInt(fromYear, 10),
            parseInt(toMonth,   10), parseInt(toYear,   10),
        );

        const salaryCalcs = await SalaryCalculation.find({
            employee: employeeId,
            $or: monthPairs,
        })
            .select([
                "month year",
                "grossSalary totalEarnings totalDeductions finalPayableSalary",
                "presentDays absentDays approvedLeaveDays lopDays totalWorkingDays",
                "weeklyOffs publicHolidays overtimeHours overtimePay",
                "latePenaltyDeduction loanDeduction",
                "isHold holdReason",
                "salarySetsBreakdown adjustments",
                "manualAdjustmentAmount manualAdjustmentReason",
                "reimbursementAmount reimbursementBreakdown arrearAmount revisionInfo",
            ].join(" "))
            .sort({ year: -1, month: -1 })
            .lean();

        const totals = salaryCalcs.reduce((a, c) => {
            a.totalGross      += c.grossSalary      || 0;
            a.totalDeductions += c.totalDeductions  || 0;
            a.totalNet        += c.finalPayableSalary || 0;
            a.totalOTPay      += c.overtimePay      || 0;
            return a;
        }, { totalGross: 0, totalDeductions: 0, totalNet: 0, totalOTPay: 0 });

        logAction(req, "READ", "EmployeeReport", employeeId, "Salary", null, null,
            `Employee salary history — ${emp.empCode}, ${salaryCalcs.length} records`);

        return res.status(200).json({
            success: true,
            data: salaryCalcs,
            meta: { records: salaryCalcs.length, totals },
        });
    } catch (err) {
        console.error("[EmployeeReport/salary]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 3. ATTENDANCE SUMMARY
//    GET /api/v1/employee-report/attendance/:employeeId
//    Query: fromMonth, fromYear, toMonth, toYear
//
//    Uses SalaryCalculation for processed months (authoritative), falls back
//    to raw Attendance count for unprocessed months.
// ─────────────────────────────────────────────────────────────────────────────
export const HandleEmployeeReportAttendance = async (req, res) => {
    try {
        const { employeeId } = req.params;
        const now = new Date();
        const {
            fromMonth = 1,
            fromYear  = now.getFullYear(),
            toMonth   = now.getMonth() + 1,
            toYear    = now.getFullYear(),
        } = req.query;

        const fM = parseInt(fromMonth, 10), fY = parseInt(fromYear, 10);
        const tM = parseInt(toMonth,   10), tY = parseInt(toYear,   10);

        // Auth
        const emp = await Employee.findById(employeeId).select("organizationID").lean();
        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" });
        if (!await canAccessEmployee(req, emp.organizationID?.toString()))
            return res.status(403).json({ success: false, message: "Not authorized" });

        const monthPairs = buildMonthRange(fM, fY, tM, tY);
        const startDate  = new Date(Date.UTC(fY, fM - 1, 1));
        const endDate    = new Date(Date.UTC(tY, tM, 0, 23, 59, 59, 999));

        const [salaryCalcs, rawAttendance] = await Promise.all([
            SalaryCalculation.find({ employee: employeeId, $or: monthPairs })
                .select("month year totalWorkingDays presentDays absentDays approvedLeaveDays lopDays weeklyOffs publicHolidays overtimeHours")
                .lean(),

            Attendance.find({ employee: employeeId, date: { $gte: startDate, $lte: endDate } })
                .select("date logs status")
                .lean(),
        ]);

        // Group raw attendance by "year-month"
        const rawByMonth = new Map();
        for (const att of rawAttendance) {
            const d = new Date(att.date);
            const key = `${d.getFullYear()}-${d.getMonth() + 1}`;
            if (!rawByMonth.has(key)) rawByMonth.set(key, []);
            rawByMonth.get(key).push(att);
        }

        const calcMap = new Map(salaryCalcs.map(c => [`${c.year}-${c.month}`, c]));

        const data = monthPairs.map(({ month, year }) => {
            const key  = `${year}-${month}`;
            const calc = calcMap.get(key);
            if (calc) {
                return {
                    month, year, source: "payroll",
                    totalWorkingDays: calc.totalWorkingDays    || 0,
                    presentDays:      calc.presentDays         || 0,
                    absentDays:       calc.absentDays          || 0,
                    leaveDays:        calc.approvedLeaveDays   || 0,
                    lopDays:          calc.lopDays             || 0,
                    weeklyOffs:       calc.weeklyOffs          || 0,
                    holidays:         calc.publicHolidays      || 0,
                    overtimeHours:    calc.overtimeHours       || 0,
                };
            }
            const recs = rawByMonth.get(key) || [];
            return {
                month, year, source: "raw",
                totalWorkingDays: null,
                presentDays:      recs.filter(r => r.logs?.length > 0).length,
                absentDays:       null,
                leaveDays:        null,
                lopDays:          null,
                weeklyOffs:       null,
                holidays:         null,
                overtimeHours:    null,
            };
        });

        const totals = data.reduce((a, r) => {
            a.totalPresent  += r.presentDays   || 0;
            a.totalAbsent   += r.absentDays    || 0;
            a.totalLOP      += r.lopDays       || 0;
            a.totalOTHours  += r.overtimeHours || 0;
            return a;
        }, { totalPresent: 0, totalAbsent: 0, totalLOP: 0, totalOTHours: 0 });

        return res.status(200).json({
            success: true,
            data,
            meta: { fromMonth: fM, fromYear: fY, toMonth: tM, toYear: tY, totals },
        });
    } catch (err) {
        console.error("[EmployeeReport/attendance]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 4. LEAVE HISTORY
//    GET /api/v1/employee-report/leaves/:employeeId
//    Query: year?, status?
// ─────────────────────────────────────────────────────────────────────────────
export const HandleEmployeeReportLeaves = async (req, res) => {
    try {
        const { employeeId } = req.params;
        const { year, status } = req.query;

        const emp = await Employee.findById(employeeId)
            .populate("leaveBalance.leaveType", "name isPaid isCompOff")
            .select("organizationID leaveBalance compOffBalance firstname lastname empCode")
            .lean();

        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" });
        if (!await canAccessEmployee(req, emp.organizationID?.toString()))
            return res.status(403).json({ success: false, message: "Not authorized" });

        const leaveQuery = { employee: employeeId };
        if (year) {
            const y = parseInt(year, 10);
            leaveQuery.startdate = {
                $gte: new Date(Date.UTC(y, 0, 1)),
                $lte: new Date(Date.UTC(y, 11, 31, 23, 59, 59, 999)),
            };
        }
        if (status) leaveQuery.status = status;

        const leaves = await Leave.find(leaveQuery)
            .populate("leaveType", "name isPaid")
            .select("leaveType startdate enddate durationType isHalfDay status totalDays reason createdAt")
            .sort({ startdate: -1 })
            .lean();

        const statusCounts = leaves.reduce((a, l) => {
            a[l.status] = (a[l.status] || 0) + 1;
            return a;
        }, {});

        logAction(req, "READ", "EmployeeReport", employeeId, "Leaves", null, null,
            `Leave history — ${emp.empCode}, ${leaves.length} records`);

        return res.status(200).json({
            success: true,
            data: {
                balances:      emp.leaveBalance || [],
                compOffBalance: emp.compOffBalance || 0,
                transactions:  leaves,
            },
            meta: { totalTransactions: leaves.length, statusCounts },
        });
    } catch (err) {
        console.error("[EmployeeReport/leaves]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 5. SHIFT HISTORY
//    GET /api/v1/employee-report/shifts/:employeeId
// ─────────────────────────────────────────────────────────────────────────────
export const HandleEmployeeReportShifts = async (req, res) => {
    try {
        const { employeeId } = req.params;

        const emp = await Employee.findById(employeeId).select("organizationID empCode").lean();
        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" });
        if (!await canAccessEmployee(req, emp.organizationID?.toString()))
            return res.status(403).json({ success: false, message: "Not authorized" });

        const shifts = await EmployeeShift.find({ employeeID: employeeId })
            .populate("shiftID", "shiftName startTime endTime")
            .select("shiftID assignmentType effectiveFrom effectiveTo isActive")
            .sort({ effectiveFrom: -1 })
            .lean();

        logAction(req, "READ", "EmployeeReport", employeeId, "Shifts", null, null,
            `Shift history — ${emp.empCode}, ${shifts.length} assignments`);

        return res.status(200).json({
            success: true,
            data: shifts,
            meta: { total: shifts.length },
        });
    } catch (err) {
        console.error("[EmployeeReport/shifts]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 6. EMPLOYMENT JOURNEY
//    GET /api/v1/employee-report/journey/:employeeId
//    Returns: current state + full TransferHistory
// ─────────────────────────────────────────────────────────────────────────────
export const HandleEmployeeReportJourney = async (req, res) => {
    try {
        const { employeeId } = req.params;

        const emp = await Employee.findById(employeeId)
            .populate("department",    "name")
            .populate("designation",   "name")
            .populate("organizationID","name")
            .populate("jobGrade",      "name")
            .select("organizationID department designation jobGrade joiningDate empCode firstname lastname status")
            .lean();

        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" });
        await fillDeputedHostFields([emp]);

        const empOrgId = emp.organizationID?._id?.toString() ?? emp.organizationID?.toString();
        if (!await canAccessEmployee(req, empOrgId))
            return res.status(403).json({ success: false, message: "Not authorized" });

        const transfers = await TransferHistory.find({ employee: employeeId })
            .populate("fromOrganizationID", "name")
            .populate("toOrganizationID",   "name")
            .populate("fromDepartment",      "name")
            .populate("toDepartment",        "name")
            .populate("fromDesignation",     "name")
            .populate("toDesignation",       "name")
            .populate("fromJobGrade",        "name")
            .populate("toJobGrade",          "name")
            .sort({ transferDate: -1 })
            .lean();

        logAction(req, "READ", "EmployeeReport", employeeId, "Journey", null, null,
            `Journey — ${emp.empCode}, ${transfers.length} transfer(s)`);

        return res.status(200).json({
            success: true,
            data: {
                currentState: emp,
                transfers,
            },
            meta: { totalTransfers: transfers.length },
        });
    } catch (err) {
        console.error("[EmployeeReport/journey]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 7. DAILY ATTENDANCE LOG
//    GET /api/v1/employee-report/daily-log/:employeeId
//    Query: month, year  (default: current month/year)
//
//    Uses SalaryCalculation.attendanceDetails for processed months (authoritative),
//    falls back to raw Attendance records for unprocessed months.
// ─────────────────────────────────────────────────────────────────────────────
export const HandleEmployeeReportDailyLog = async (req, res) => {
    try {
        const { employeeId } = req.params;
        const now = new Date();
        const {
            month = now.getMonth() + 1,
            year  = now.getFullYear(),
        } = req.query;

        const m = parseInt(month, 10);
        const y = parseInt(year,  10);

        const emp = await Employee.findById(employeeId).select("organizationID").lean();
        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" });
        if (!await canAccessEmployee(req, emp.organizationID?.toString()))
            return res.status(403).json({ success: false, message: "Not authorized" });

        const startDate = new Date(Date.UTC(y, m - 1, 1));
        const endDate   = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));

        const [rawDays, calc] = await Promise.all([
            Attendance.find({ employee: employeeId, date: { $gte: startDate, $lte: endDate } })
                .select("date logs overrideStatus remarks")
                .sort({ date: 1 })
                .lean(),
            SalaryCalculation.findOne({ employee: employeeId, month: m, year: y })
                .select("attendanceDetails attendanceDates absentDates lopDates leaveDates weeklyOffDates holidayDates")
                .lean(),
        ]);

        // Build status map from payroll-computed data
        const statusMap = new Map();
        if (calc?.attendanceDetails?.length) {
            for (const d of calc.attendanceDetails) {
                statusMap.set(new Date(d.date).toISOString().slice(0, 10), d.status);
            }
        } else if (calc) {
            const mark = (arr, status) =>
                (arr || []).forEach(d => statusMap.set(new Date(d).toISOString().slice(0, 10), status));
            mark(calc.attendanceDates,  "Present");
            mark(calc.absentDates,      "Absent");
            mark(calc.lopDates,         "LOP");
            mark(calc.weeklyOffDates,   "Weekly Off");
            mark(calc.holidayDates,     "Holiday");
            (calc.leaveDates || []).forEach(ld =>
                statusMap.set(
                    new Date(ld.date).toISOString().slice(0, 10),
                    ld.isHalfDay ? "Half Day" : "Leave",
                )
            );
        }

        const rawMap = new Map(rawDays.map(a => [new Date(a.date).toISOString().slice(0, 10), a]));

        // Generate every calendar day in the requested month
        const days = [];
        const cur = new Date(Date.UTC(y, m - 1, 1));
        while (cur.getUTCMonth() === m - 1) {
            const key = cur.toISOString().slice(0, 10);
            const raw = rawMap.get(key);

            let checkIn = null, checkOut = null, workMinutes = null;
            if (raw?.logs?.length) {
                checkIn  = raw.logs[0].checkIn || null;
                checkOut = raw.logs[raw.logs.length - 1].checkOut || null;
                if (checkIn && checkOut) {
                    workMinutes = Math.round((new Date(checkOut) - new Date(checkIn)) / 60000);
                }
            }

            const computedStatus = statusMap.get(key);
            const rawStatus = raw
                ? (raw.overrideStatus || (raw.logs?.length ? "Present" : "No Record"))
                : "No Record";

            days.push({
                date:        key,
                dayName:     cur.toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" }),
                status:      computedStatus || rawStatus,
                source:      calc ? "payroll" : "raw",
                checkIn,
                checkOut,
                workMinutes,
                remarks:     raw?.remarks || null,
            });

            cur.setUTCDate(cur.getUTCDate() + 1);
        }

        const summary = days.reduce((a, d) => {
            if      (d.status === "Present")                         a.present++;
            else if (d.status === "Absent")                          a.absent++;
            else if (d.status === "LOP")                             a.lop++;
            else if (d.status === "Leave" || d.status === "Half Day") a.leave++;
            else if (d.status === "Weekly Off")                      a.weeklyOff++;
            else if (d.status === "Holiday")                         a.holiday++;
            return a;
        }, { present: 0, absent: 0, lop: 0, leave: 0, weeklyOff: 0, holiday: 0 });

        return res.status(200).json({
            success: true,
            data:    days,
            meta:    { month: m, year: y, source: calc ? "payroll" : "raw", summary },
        });
    } catch (err) {
        console.error("[EmployeeReport/daily-log]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 9. BULK SUMMARY (multi-employee comparison)
//    GET /api/v1/employee-report/bulk-summary
//    Query:
//      employeeIds  CSV of employee ObjectIds         (required, unless allInOrg=1)
//      allInOrg     "1" → use every Active employee in organizationID
//      organizationID  required when allInOrg=1
//      fromMonth, fromYear, toMonth, toYear   (default: YTD)
//
//    Returns: one summary row per employee with aggregated metrics across the
//    period — totalGross, totalDeductions, totalNet, totalPresent, totalLOP,
//    totalLeave, totalOT, PF/ESI/PT/TDS totals — designed for a single
//    comparison table in the UI.
// ─────────────────────────────────────────────────────────────────────────────
export const HandleEmployeeReportBulkSummary = async (req, res) => {
    try {
        const now = new Date();
        const {
            employeeIds,
            allInOrg,
            organizationID,
            fromMonth = 1,
            fromYear  = now.getFullYear(),
            toMonth   = now.getMonth() + 1,
            toYear    = now.getFullYear(),
        } = req.query;

        const fM = parseInt(fromMonth, 10), fY = parseInt(fromYear, 10);
        const tM = parseInt(toMonth,   10), tY = parseInt(toYear,   10);
        const monthPairs = buildMonthRange(fM, fY, tM, tY);

        // Build the candidate id list
        let ids = [];
        if (allInOrg === "1" || allInOrg === "true") {
            if (!organizationID)
                return res.status(400).json({ success: false, message: "organizationID required with allInOrg" });
            // Honor cross-org access — Admins always see all, HR limited to their tree
            const descendants = req.ORGID ? await resolveScopedOrgIds(req) : null;  // own tree ∪ grant — docs/ORG_SCOPE.md
            if (descendants && !descendants.has(organizationID.toString()))
                return res.status(403).json({ success: false, message: "Not authorized for this organization" });
            const list = await Employee.find({ organizationID, status: "Active" }).select("_id").lean();
            ids = list.map(e => e._id.toString());
        } else {
            if (!employeeIds)
                return res.status(400).json({ success: false, message: "employeeIds required" });
            ids = employeeIds.split(",").map(s => s.trim()).filter(Boolean);
        }
        if (!ids.length)
            return res.status(200).json({ success: true, data: [], meta: { records: 0, totals: {} } });

        // Pre-fetch employees + auth-filter to those the caller is allowed to see
        const employees = await Employee.find({ _id: { $in: ids } })
            .populate("department",    "name")
            .populate("designation",   "name")
            .populate("organizationID","name")
            .select("firstname lastname empCode organizationID department designation status")
            .lean();
        await fillDeputedHostFields(employees);

        const allowedEmployees = [];
        for (const e of employees) {
            const orgId = e.organizationID?._id?.toString() ?? e.organizationID?.toString();
            if (await canAccessEmployee(req, orgId)) allowedEmployees.push(e);
        }
        if (!allowedEmployees.length)
            return res.status(403).json({ success: false, message: "Not authorized for any of the selected employees" });

        const allowedIds = allowedEmployees.map(e => e._id);

        // Single query → bucket per employee
        const calcs = await SalaryCalculation.find({
            employee: { $in: allowedIds },
            $or: monthPairs,
        })
            .select("employee month year grossSalary totalDeductions finalPayableSalary presentDays absentDays approvedLeaveDays lopDays overtimeHours overtimePay statutory")
            .lean();

        const byEmp = new Map();
        for (const c of calcs) {
            const k = c.employee.toString();
            if (!byEmp.has(k)) byEmp.set(k, []);
            byEmp.get(k).push(c);
        }

        const data = allowedEmployees.map(emp => {
            const rows = byEmp.get(emp._id.toString()) || [];
            const agg = rows.reduce((a, c) => {
                a.monthsProcessed   += 1;
                a.totalGross        += c.grossSalary        || 0;
                a.totalDeductions   += c.totalDeductions    || 0;
                a.totalNet          += c.finalPayableSalary || 0;
                a.totalPresent      += c.presentDays        || 0;
                a.totalAbsent       += c.absentDays         || 0;
                a.totalLeave        += c.approvedLeaveDays  || 0;
                a.totalLOP          += c.lopDays            || 0;
                a.totalOTHours      += c.overtimeHours      || 0;
                a.totalOTPay        += c.overtimePay        || 0;
                const s = c.statutory || {};
                a.pfEmployee  += s.pfEmployee  || 0;
                a.pfEmployer  += s.pfEmployer  || 0;
                a.esiEmployee += s.esiEmployee || 0;
                a.esiEmployer += s.esiEmployer || 0;
                a.pt          += s.pt          || 0;
                a.tds         += s.tds         || 0;
                return a;
            }, {
                monthsProcessed: 0,
                totalGross: 0, totalDeductions: 0, totalNet: 0,
                totalPresent: 0, totalAbsent: 0, totalLeave: 0, totalLOP: 0,
                totalOTHours: 0, totalOTPay: 0,
                pfEmployee: 0, pfEmployer: 0, esiEmployee: 0, esiEmployer: 0, pt: 0, tds: 0,
            });

            return {
                employee: {
                    _id:          emp._id,
                    empCode:      emp.empCode,
                    firstname:    emp.firstname,
                    lastname:     emp.lastname,
                    status:       emp.status,
                    organization: emp.organizationID?.name || null,
                    department:   emp.department?.name     || null,
                    designation:  emp.designation?.name    || null,
                },
                ...agg,
            };
        });

        // Page-level totals
        const totals = data.reduce((a, r) => {
            a.totalGross      += r.totalGross;
            a.totalDeductions += r.totalDeductions;
            a.totalNet        += r.totalNet;
            a.totalPresent    += r.totalPresent;
            a.totalLOP        += r.totalLOP;
            a.totalLeave      += r.totalLeave;
            a.totalOTHours    += r.totalOTHours;
            a.totalOTPay      += r.totalOTPay;
            a.pfEmployee      += r.pfEmployee;
            a.pfEmployer      += r.pfEmployer;
            a.esiEmployee     += r.esiEmployee;
            a.esiEmployer     += r.esiEmployer;
            a.pt              += r.pt;
            a.tds             += r.tds;
            return a;
        }, {
            totalGross: 0, totalDeductions: 0, totalNet: 0,
            totalPresent: 0, totalLOP: 0, totalLeave: 0,
            totalOTHours: 0, totalOTPay: 0,
            pfEmployee: 0, pfEmployer: 0, esiEmployee: 0, esiEmployer: 0, pt: 0, tds: 0,
        });

        logAction(req, "READ", "EmployeeReport", null, "BulkSummary", null, null,
            `Bulk summary — ${data.length} employee(s), ${calcs.length} calc rows`);

        return res.status(200).json({
            success: true,
            data,
            meta: {
                fromMonth: fM, fromYear: fY, toMonth: tM, toYear: tY,
                records:   data.length,
                totals,
            },
        });
    } catch (err) {
        console.error("[EmployeeReport/bulk-summary]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 8. STATUTORY CONTRIBUTIONS
//    GET /api/v1/employee-report/statutory/:employeeId
//    Query: fromMonth, fromYear, toMonth, toYear
// ─────────────────────────────────────────────────────────────────────────────
export const HandleEmployeeReportStatutory = async (req, res) => {
    try {
        const { employeeId } = req.params;
        const now = new Date();
        const {
            fromMonth = 1,
            fromYear  = now.getFullYear(),
            toMonth   = now.getMonth() + 1,
            toYear    = now.getFullYear(),
        } = req.query;

        const emp = await Employee.findById(employeeId).select("organizationID empCode").lean();
        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" });
        if (!await canAccessEmployee(req, emp.organizationID?.toString()))
            return res.status(403).json({ success: false, message: "Not authorized" });

        const monthPairs = buildMonthRange(
            parseInt(fromMonth, 10), parseInt(fromYear, 10),
            parseInt(toMonth,   10), parseInt(toYear,   10),
        );

        const calcs = await SalaryCalculation.find({ employee: employeeId, $or: monthPairs })
            .select("month year grossSalary statutory")
            .sort({ year: -1, month: -1 })
            .lean();

        const totals = calcs.reduce((a, c) => {
            const s = c.statutory || {};
            a.pfEmployee             += s.pfEmployee             || 0;
            a.pfEmployer             += s.pfEmployer             || 0;
            a.esiEmployee            += s.esiEmployee            || 0;
            a.esiEmployer            += s.esiEmployer            || 0;
            a.pt                     += s.pt                     || 0;
            a.lwfEmployee            += s.lwfEmployee            || 0;
            a.lwfEmployer            += s.lwfEmployer            || 0;
            a.tds                    += s.tds                    || 0;
            a.totalEmployeeStatutory += s.totalEmployeeStatutory || 0;
            a.totalEmployerStatutory += s.totalEmployerStatutory || 0;
            return a;
        }, { pfEmployee: 0, pfEmployer: 0, esiEmployee: 0, esiEmployer: 0, pt: 0, lwfEmployee: 0, lwfEmployer: 0, tds: 0, totalEmployeeStatutory: 0, totalEmployerStatutory: 0 });

        logAction(req, "READ", "EmployeeReport", employeeId, "Statutory", null, null,
            `Statutory — ${emp.empCode}, ${calcs.length} records`);

        return res.status(200).json({
            success: true,
            data: calcs.map(c => ({
                month: c.month,
                year:  c.year,
                grossSalary: c.grossSalary,
                ...(c.statutory || {}),
            })),
            meta: { records: calcs.length, totals },
        });
    } catch (err) {
        console.error("[EmployeeReport/statutory]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 9. EMPLOYEE MASTER REPORT
//    GET /api/v1/employee-report/master
//    Query: organizationID?, status? (Active|Inactive|All, default Active), search?
//
//    One row per employee with ALL master details (personal, contact, job, statutory
//    IDs, education, bank) + a per-employee document summary (total/verified/expiring)
//    and latest-month compensation. Powers the Employee Master Report table (§G2).
// ─────────────────────────────────────────────────────────────────────────────
export const HandleEmployeeMasterReport = async (req, res) => {
    try {
        const { organizationID, status = "Active", search = "" } = req.query;

        // ── Org scope ──
        const query = {};
        let allowedOrgIds = null; // null = Admin (unrestricted)
        if (req.ORGID) {
            allowedOrgIds = await resolveScopedOrgIds(req);  // own tree ∪ grant — docs/ORG_SCOPE.md
            query.organizationID = { $in: [...allowedOrgIds] };
        }
        if (organizationID) {
            if (allowedOrgIds && !allowedOrgIds.has(organizationID.toString()))
                return res.status(403).json({ success: false, message: "Not authorized for this organization" });
            query.organizationID = organizationID;
        }
        if (status && status !== "All") query.status = status;
        if (search && search.trim()) {
            const rx = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
            query.$or = [
                { firstname: rx }, { lastname: rx }, { empCode: rx }, { email: rx },
                { panNumber: rx }, { uanNumber: rx }, { aadharNumber: rx }, { esiNumber: rx },
            ];
        }

        const employees = await Employee.find(query)
            .populate("department",     "name")
            .populate("designation",    "name")
            .populate("organizationID", "name")
            .populate("jobGrade",       "name")
            .populate("reportingManagerIDs", "firstname lastname empCode")
            .select([
                "firstname lastname empCode email contactnumber gender dateOfBirth bloodGroup",
                "maritalStatus nationality joiningDate status role",
                "department designation jobGrade organizationID reportingManagerIDs",
                "currentAddress permanentAddress",
                "panNumber uanNumber epfNumber esiNumber aadharNumber passportNumber passportExpiry drivingLicenseNumber",
                "pfOptOut esiManualExempt tdsManualExempt taxRegimePreference",
                "bankAccountNumber bankName ifscCode bankBranch",
                "highestQualification university yearOfPassing",
                "noticePeriodDays probationPeriodDays costCenter",
            ].join(" "))
            .sort({ empCode: 1, firstname: 1 })
            .lean();
        await fillDeputedHostFields(employees);

        const empIds = employees.map(e => e._id);
        const now = new Date();
        const soon = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

        // ── Per-employee document summary ──
        const docAgg = empIds.length ? await EmployeeDocument.aggregate([
            { $match: { employee: { $in: empIds } } },
            { $group: {
                _id: "$employee",
                total:    { $sum: 1 },
                verified: { $sum: { $cond: ["$verified", 1, 0] } },
                expiring: { $sum: { $cond: [{ $and: [
                    { $ne: ["$expiryDate", null] },
                    { $lte: ["$expiryDate", soon] },
                ] }, 1, 0] } },
            } },
        ]) : [];
        const docByEmp = new Map(docAgg.map(d => [d._id.toString(), d]));

        // ── Latest-month compensation per employee ──
        const salAgg = empIds.length ? await SalaryCalculation.aggregate([
            { $match: { employee: { $in: empIds } } },
            { $sort: { year: -1, month: -1 } },
            { $group: {
                _id:   "$employee",
                month: { $first: "$month" },
                year:  { $first: "$year" },
                gross: { $first: "$grossSalary" },
                net:   { $first: "$finalPayableSalary" },
            } },
        ]) : [];
        const salByEmp = new Map(salAgg.map(s => [s._id.toString(), s]));

        let data = employees.map(e => {
            const d = docByEmp.get(e._id.toString());
            const s = salByEmp.get(e._id.toString());
            const total = d?.total || 0, verified = d?.verified || 0;
            return {
                ...e,
                docSummary: { total, verified, pending: total - verified, expiring: d?.expiring || 0 },
                latestSalary: s ? { month: s.month, year: s.year, gross: s.gross || 0, net: s.net || 0 } : null,
            };
        });

        // PII_SECURITY_HARDENING_PLAN.md Workstream A Phase 2 — this is the feed behind
        // EmployeeMasterReportPage.jsx's table; ...e above spreads panNumber/aadharNumber/
        // bankAccountNumber/ifscCode verbatim, so masking by field name applies directly here.
        // ABAC (department/cost-center) applied PER ROW. Salary-band deliberately NOT wired
        // into this site's `latestSalary.gross/net` fields — different key names than the
        // shared ABAC_SCOPED_SALARY_FIELDS list (grossSalary/netPay/...), and this report's
        // main content is master employee data, not a salary view; not worth growing the shared
        // field-name list with report-specific generic names (gross/net) for one supplementary
        // field on one report.
        const maskingContext = await resolveMaskingContext(req);
        data = data.map(row => maskResponseData(row, resolveMaskedFieldsForEmployee(maskingContext, row)));

        // Admin tokens carry no req.ORGID → pass the queried org (if any) as an override so
        // the read is still audited (logAction skips writes that resolve to no organization).
        logAction(req, "READ", "EmployeeReport", null, "MasterReport", null, null,
            `Employee master report — ${data.length} employee(s)`,
            { organizationID: req.ORGID || organizationID || undefined });

        return res.status(200).json({ success: true, data, meta: { records: data.length } });
    } catch (err) {
        console.error("[EmployeeReport/master]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};
