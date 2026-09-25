/**
 * HRReports.controller.js
 *
 * HR report handlers — built for 1L+ employee scale.
 *
 * Optimization principles:
 *  - .lean() on every read-only query  → plain JS, 5-10× less memory
 *  - Promise.all for independent queries → parallel DB round-trips
 *  - In-memory Map for O(1) lookups    → zero sequential loops
 *  - fetchDescendantOrganizationIds    → full hierarchy awareness
 *  - $facet aggregation where grouping is needed (one DB call, multiple results)
 *
 * Reports:
 *  1. GET /leave-balance           — Leave balance per employee
 *  2. GET /salary-register         — Monthly salary register
 *  3. GET /headcount               — Headcount analytics (dept / desig / gender / status)
 *  4. GET /joiners-exits           — New joiners & exits in a period
 *  5. GET /wfh-od-summary          — WFH / OD approved days summary
 *  6. GET /overtime-report         — OT hours & pay per employee/dept
 *  7. GET /early-going             — Employees leaving before shift end
 *  8. GET /holiday-utilization     — Declared holidays taken vs optional
 *  9. GET /wfh-office-ratio        — Remote vs in-office days per employee/dept
 * 10. GET /regularization-report   — Punch correction stats
 * 11. GET /compoff-report          — Comp-off earned vs current balance
 * 12. GET /leave-utilization       — Leave utilization % per type per employee
 * 13. GET /leave-trend             — Month-wise leave concentration in a year
 * 14. GET /lop-analysis            — Employees with LOP days in a month
 * 15. GET /pending-leave-aging     — Pending leaves & their age in days
 * 16. GET /leave-encashment        — Leave encashment from salary adjustments
 * 17. GET /payroll-mom             — Month-on-month payroll comparison + variance drivers
 * 18. GET /salary-revisions        — Compensation growth — CTC revision history + roll-up
 */

import mongoose                          from "mongoose";
import { Employee }                      from "../models/Employee.model.js";
import { Department }                    from "../models/Department.model.js";
import { SalaryCalculation }             from "../models/SalaryCalculation.model.js";
import { SalaryRevision }                from "../models/SalaryRevision.model.js";
import { WFHODRequest }                  from "../models/WFHODRequest.model.js";
import { LeaveType }                     from "../models/LeaveType.model.js";
import { Leave }                         from "../models/Leave.model.js";
import { LeaveAdjustment }               from "../models/LeaveAdjustment.model.js";
import { LeaveEncashment }               from "../models/LeaveEncashment.model.js";
import { Attendance }                    from "../models/Attendance.model.js";
import { buildHolidayIndex }             from "../utils/holidayResolver.js";
import { RegularizationRequest }         from "../models/RegularizationRequest.model.js";
import { CompOffRequest }                from "../models/CompOffRequest.model.js";
import { EmployeeShift }                 from "../models/EmployeeShift.model.js";
import { getDepartmentDescendantIds } from "../utils/hierarchyHelpers.js";
import { fillDeputedHostFields } from "../utils/deputationVisibility.js";

// Org/department scoping lives in utils/reportScope.js so this suite and the
// Salary Reports suite can never drift apart on who is allowed to read what.
import { resolveReportOrgIds, applyReportDeptFilter as applyDeptFilter } from "../utils/reportScope.js";
import { logAction }                     from "../utils/logger.js";
import { resolveMaskingContext, resolveMaskedFieldsForEmployee, maskResponseData } from "../utils/authUtils.js";
import { calculateLeaveDays }            from "../utils/leaveCalculations.js";
import { getEffectiveGrant }             from "../utils/leaveProRata.js";
import { ON_LEAVE_STATUSES, buildOnLeaveStatusResolverForEmployees, buildLeaveStatusMatch } from "../utils/leaveStatus.js";

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Safely convert a string id → ObjectId (used in aggregation pipelines) */
const toObjectId = (id) => {
    try { return new mongoose.Types.ObjectId(id); }
    catch { return id; }
};

/** Resolve the list of allowed org IDs from the request context. @see utils/reportScope.js */
const resolveOrgIds = resolveReportOrgIds;

/**
 * Round to 2 decimals for display/export.
 *
 * Accrual leave grants are `completedMonths * (maxDays / 12)` — a 2-day accrual
 * type five months in is 0.8333333333333333, and summing 90 of those produced
 * "777.8333333333333" in a report cell and in the Excel export. Every number
 * this report emits goes through here so no raw float ever reaches a consumer.
 */
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Build a per-employee resolver for "which leave types can this person accrue".
 *
 * A group-org report pulls in every child company's LeaveTypes. Without this
 * narrowing, an employee of one subsidiary was handed every SIBLING company's
 * leave types as well — each returning full `maxDays` from getEffectiveGrant()
 * because an absent balance entry is indistinguishable from a zero one. That
 * inflated allocations and wrecked every utilization percentage derived from them.
 *
 * Narrowing, in order: own org → LeavePlan membership (F2) → eligibility rule
 * (F1) → maternity/paternity gender+marital gates. Mirrors the Leaves Balances
 * admin page so the reports and that page can't drift.
 *
 * Employee docs must select `gender maritalStatus leavePlanID` for the gates to work.
 *
 * @returns {Promise<(emp) => {eligible: Object[], planOverrides: Map}>}
 */
const buildEligibleLeaveTypeResolver = async (employees, leaveTypes, asOf) => {
    const { LeavePlan }      = await import("../models/LeavePlan.model.js");
    const { isEligibleAsOf } = await import("../utils/eligibilityResolver.js");

    const ltByOrg = new Map();
    for (const lt of leaveTypes) {
        const oid = lt.organizationID?.toString();
        if (!oid) continue;
        if (!ltByOrg.has(oid)) ltByOrg.set(oid, []);
        ltByOrg.get(oid).push(lt);
    }

    const planIds = [...new Set(employees.filter(e => e.leavePlanID).map(e => e.leavePlanID.toString()))];
    const planById = new Map();
    if (planIds.length) {
        const plans = await LeavePlan.find({ _id: { $in: planIds }, isActive: true }).lean();
        for (const p of plans) planById.set(p._id.toString(), p);
    }

    return (emp) => {
        const empOrgId = emp.organizationID?._id?.toString() || emp.organizationID?.toString();
        const orgLts   = ltByOrg.get(empOrgId) || [];

        const empPlan = emp.leavePlanID ? planById.get(emp.leavePlanID.toString()) : null;
        const planAllowedIDs = empPlan
            ? new Set((empPlan.leaveTypes || []).map(e => e.leaveTypeID?.toString()).filter(Boolean))
            : null;
        const planOverrides = new Map();
        if (empPlan) {
            for (const e of (empPlan.leaveTypes || [])) {
                if (e.leaveTypeID) planOverrides.set(e.leaveTypeID.toString(), e);
            }
        }

        const eligible = orgLts.filter(lt => {
            if (planAllowedIDs && !planAllowedIDs.has(lt._id.toString())) return false;
            const planOverride = planOverrides.get(lt._id.toString()) || null;
            if (!isEligibleAsOf(lt, emp, asOf, planOverride)) return false;

            const ltName   = (lt.name || "").toLowerCase();
            const isMatern = ltName.includes("maternity");
            const isPatern = ltName.includes("paternity");
            const forMatch = lt.leaveFor === "All" || lt.leaveFor === emp.gender;
            if (isMatern) return forMatch && emp.gender === "Female" && emp.maritalStatus === "Married";
            if (isPatern) return forMatch && emp.gender === "Male"   && emp.maritalStatus === "Married";
            return forMatch;
        });

        return { eligible, planOverrides };
    };
};

/**
 * Suffix the owning org onto any group-by bucket label that repeats.
 *
 * Departments/designations are per-org masters, so a group-org report legitimately
 * yields four separate "Sales Department" buckets. They are distinct rows with
 * distinct counts — identical labels just make the chart unreadable.
 * Rows need `name` and `organizationName`; `displayName` is what the client renders.
 */
const disambiguateBuckets = (rows) => {
    const counts = rows.reduce((a, r) => a.set(r.name, (a.get(r.name) || 0) + 1), new Map());
    return rows.map(r => ({
        ...r,
        displayName: counts.get(r.name) > 1 && r.organizationName ? `${r.name} (${r.organizationName})` : r.name,
    }));
};

/**
 * Column set for the leave reports. Same-named types across sibling orgs are
 * legitimate — `{organizationID, name}` is the unique index — so keep every id,
 * drop the ones nobody in scope is eligible for (they render as an all-"—"
 * column), and suffix the org onto any name that still appears more than once.
 */
const buildLeaveTypeMeta = (rows, leaveTypes, orgNameMap) => {
    const covered = new Set();
    for (const row of rows)
        for (const lb of row.leaveBreakdown) covered.add(lb.leaveTypeID.toString());

    const visible    = leaveTypes.filter(lt => covered.has(lt._id.toString()));
    const nameCounts = visible.reduce((acc, lt) => acc.set(lt.name, (acc.get(lt.name) || 0) + 1), new Map());

    return visible.map(lt => {
        const orgName = orgNameMap.get(lt.organizationID?.toString()) || "";
        return {
            _id:              lt._id,
            name:             lt.name,
            // What the client renders as the column header / KPI label.
            displayName:      nameCounts.get(lt.name) > 1 && orgName ? `${lt.name} (${orgName})` : lt.name,
            isPaid:           lt.isPaid ?? false,
            organizationID:   lt.organizationID,
            organizationName: orgName,
        };
    });
};

// A payroll/attendance/leave year outside this band is never a legitimate
// query — SalaryCalculation/Attendance/Leave records don't predate 2000 and
// nobody runs a report for the year 2400. Bounding it turns a typo'd year
// into a clear 400 instead of a silent zero-row scan across the collection.
const MIN_REPORT_YEAR = 2000, MAX_REPORT_YEAR = 2100;

/**
 * Validate a required month(1-12)+year pair.
 *
 * parseInt("5abc", 10) === 5, and `NaN < 1` / `NaN > 12` are both false — so
 * the previous pattern of `parseInt(month, 10)` followed by `if (m < 1 || m
 * > 12)` neither rejected truncated garbage ("5abc") nor rejected non-numeric
 * input ("abc") at all. Both silently sailed through and scoped the Mongo
 * query to a month/year nobody asked for, which then simply matched zero
 * documents — indistinguishable from a legitimately empty period.
 * Number.isInteger(Number(v)) has no such truncation.
 *
 * @returns {{m: number, y: number}|{error: string}}
 */
const parseMonthYear = (month, year) => {
    if (month === undefined || month === null || month === "" || year === undefined || year === null || year === "")
        return { error: "month and year are required" };
    const m = Number(month), y = Number(year);
    if (!Number.isInteger(m) || m < 1 || m > 12) return { error: "month must be an integer between 1 and 12" };
    if (!Number.isInteger(y) || y < MIN_REPORT_YEAR || y > MAX_REPORT_YEAR) return { error: `year must be between ${MIN_REPORT_YEAR} and ${MAX_REPORT_YEAR}` };
    return { m, y };
};

/** Validate a required year-only query (reports grouped/windowed by calendar year). */
const parseYear = (year) => {
    if (year === undefined || year === null || year === "") return { error: "year is required" };
    const y = Number(year);
    if (!Number.isInteger(y) || y < MIN_REPORT_YEAR || y > MAX_REPORT_YEAR) return { error: `year must be between ${MIN_REPORT_YEAR} and ${MAX_REPORT_YEAR}` };
    return { y };
};

// ─────────────────────────────────────────────────────────────────────────────
// 1. LEAVE BALANCE REPORT
//    GET /api/v1/hr-reports/leave-balance
//    Query: organizationID?, departmentID?
//
//    leaveBalance[] is embedded in Employee — no separate collection join needed.
//    DB round-trips: 1 resolve + 1 Promise.all([employees, leaveTypes]) = 2 total
// ─────────────────────────────────────────────────────────────────────────────
export const HandleLeaveBalanceReport = async (req, res) => {
    try {
        const { organizationID, departmentID } = req.query;
        const { orgIDs, error } = await resolveOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const empQuery = { organizationID: { $in: orgIDs }, status: "Active" };
        await applyDeptFilter(empQuery, departmentID);

        // Lazy-import the same helpers the Leaves Balances page uses, so this
        // report's numbers match that page byte-for-byte instead of drifting.
        const { Organization }                    = await import("../models/Organization.model.js");
        const { sumAdjustmentsBulk, getAdjustmentsForPair } = await import("../utils/leaveAdjustmentEngine.js");
        const { getLeaveYearWindow }              = await import("../utils/fiscalYear.js");

        // Parallel: employees + leave types + orgs (for per-org leaveYearStart)
        const [employees, leaveTypes, orgDocs] = await Promise.all([
            Employee.find(empQuery)
                .populate("department",  "name")
                .populate("designation", "name")
                // A group-org selection spans every child company, so the row must
                // name its own org — otherwise identically-named leave types across
                // siblings are indistinguishable in the table.
                .populate("organizationID", "name")
                .populate("leaveBalance.leaveType", "name isPaid")
                .select("firstname lastname empCode department designation organizationID joiningDate gender maritalStatus leaveBalance compOffBalance leavePlanID")
                .lean(),

            // Full LeaveType doc — getEffectiveGrant needs maxDays/accrual/eligibility config
            LeaveType.find({ organizationID: { $in: orgIDs }, isActive: true })
                .lean(),

            // leaveYearStart is per-org config (Organization model) — never assume April.
            // `name` is also used to disambiguate same-named leave types across siblings.
            Organization.find({ _id: { $in: orgIDs } })
                .select("leaveYearStart name")
                .lean(),
        ]);
        await fillDeputedHostFields(employees);

        const orgNameMap = new Map(orgDocs.map(o => [o._id.toString(), o.name || ""]));

        // Per-org leave-year window: respects Organization.leaveYearStart so a
        // mid-year-cycle tenant (e.g. July-June) doesn't silently get April-March.
        const _now = new Date();
        const orgWindowMap = new Map();
        for (const o of orgDocs) orgWindowMap.set(o._id.toString(), getLeaveYearWindow(o.leaveYearStart, _now));
        // Compute the broadest [earliest start, latest end] across all orgs to
        // bound the Mongo query — per-employee filtering happens in memory.
        let earliestStart = null, latestEnd = null;
        for (const w of orgWindowMap.values()) {
            if (!earliestStart || w.start < earliestStart) earliestStart = w.start;
            if (!latestEnd     || w.end   > latestEnd)     latestEnd   = w.end;
        }

        const empObjIds = employees.map(e => e._id);
        // Superset at DB (status added to select); re-filtered per employee's org (leaveApprovalMode) below.
        const approvedLeaves = earliestStart
            ? await Leave.find({
                employee: { $in: empObjIds },
                status:   { $in: ON_LEAVE_STATUSES },
                startdate: { $gte: earliestStart, $lte: latestEnd },
            }).select("employee leaveType startdate enddate isHalfDay organizationID status").lean()
            : [];

        // Per-employee bucketing — each leave is counted only if it lands inside
        // its own organization's leave-year window (handles cross-org transfers).
        const empOrgMap = new Map(
            employees.map(e => [e._id.toString(), (e.organizationID?._id || e.organizationID)?.toString()])
        );
        // Hierarchy-aware per-EMPLOYEE leaveApprovalMode resolver (group config cascades to
        // children; a deputed employee resolves through `leavePolicyOrgID`, not their home org).
        const onLeaveStatusesFor = await buildOnLeaveStatusResolverForEmployees(employees);
        const systemTakenMap = new Map(); // key: `${empId}|${ltId}` → days
        for (const l of approvedLeaves) {
            const eid = l.employee.toString();
            const orgId = empOrgMap.get(eid);
            if (!onLeaveStatusesFor(eid).includes(l.status)) continue;
            const window = orgWindowMap.get(orgId);
            if (!window) continue;
            if (l.startdate < window.start || l.startdate > window.end) continue;
            const key = `${eid}|${l.leaveType.toString()}`;
            const days = calculateLeaveDays(l.startdate, l.enddate, l.isHalfDay);
            systemTakenMap.set(key, (systemTakenMap.get(key) || 0) + days);
        }

        // Bulk-load manual leave adjustments — one query for all (emp × type) pairs
        const adjMap = await sumAdjustmentsBulk(empObjIds, leaveTypes.map(lt => lt._id), _now);

        // Own org → plan membership → eligibility rule → gender/marital gates.
        const resolveEligible = await buildEligibleLeaveTypeResolver(employees, leaveTypes, _now);

        // Comp-off's real "earned" total lives in CompOffRequest.compOffDays (approved),
        // not in leaveBalance[] — same source of truth HandleCompOffReport already uses,
        // so this report's percentage never disagrees with that one.
        const hasCompOffType = leaveTypes.some(lt => lt.isCompOff);
        const compOffEarnedMap = new Map();
        if (hasCompOffType) {
            const compOffRequests = await CompOffRequest.find({
                organizationID: { $in: orgIDs }, status: "Approved",
            }).select("employee compOffDays").lean();
            for (const r of compOffRequests) {
                const eid = r.employee?.toString();
                if (!eid) continue;
                compOffEarnedMap.set(eid, (compOffEarnedMap.get(eid) || 0) + (r.compOffDays || 0));
            }
        }

        const data = employees.map(emp => {
            const { eligible, planOverrides } = resolveEligible(emp);

            const balanceMap = new Map(
                (emp.leaveBalance || []).map(lb => [
                    lb.leaveType?._id?.toString() ?? lb.leaveType?.toString(),
                    lb,
                ])
            );

            const leaveBreakdown = eligible.map(lt => {
                const entry        = balanceMap.get(lt._id.toString());
                const planOverride = planOverrides.get(lt._id.toString()) || null;
                const ltForCalc    = planOverride && planOverride.maxDaysOverride != null
                    ? { ...lt, maxDays: planOverride.maxDaysOverride }
                    : lt;

                // Comp-Off leave types use Employee.compOffBalance, not leaveBalance[]
                if (lt.isCompOff) {
                    const remaining = emp.compOffBalance ?? 0;
                    const manual    = entry?.taken ?? 0;
                    const sysTaken  = systemTakenMap.get(`${emp._id}|${lt._id}`) || 0;
                    const taken     = manual + sysTaken;
                    // `taken` only ever reflects redemptions made THIS leave year via a
                    // Leave application — deriving "allocated" as taken+remaining was
                    // circular, so anyone who hadn't redeemed yet always priced out at
                    // "remaining/remaining = 100%" no matter how much they'd actually
                    // earned lifetime. Use the real lifetime-earned total instead; only
                    // fall back to taken+remaining if that total is somehow smaller
                    // (never show an "allocated" the employee has already exceeded).
                    const lifetimeEarned = compOffEarnedMap.get(emp._id.toString()) || 0;
                    const allocated = Math.max(lifetimeEarned, taken + remaining);
                    return {
                        // ID is what the client keys a column on. Name alone collides:
                        // four sibling orgs each own a distinct "Casual Leave" type.
                        leaveTypeID:   lt._id,
                        leaveTypeName: lt.name,
                        isPaid:        lt.isPaid ?? false,
                        allocated:     round2(allocated),
                        taken:         round2(taken),
                        remaining:     round2(remaining),
                    };
                }

                const openingBalance  = entry?.openingBalance ?? 0;
                const manualTaken     = entry?.taken          ?? 0;
                const encashedDays    = entry?.encashedDays   ?? 0;
                const systemTaken     = systemTakenMap.get(`${emp._id}|${lt._id}`) || 0;
                const allocated       = getEffectiveGrant(ltForCalc, entry, emp, { planOverride });
                const adjustmentDays  = getAdjustmentsForPair(adjMap, emp._id, lt._id);
                const totalAllocation = openingBalance + allocated + adjustmentDays;
                const taken           = manualTaken + systemTaken;
                const remaining       = Math.max(0, totalAllocation - taken - encashedDays);

                return {
                    leaveTypeID:   lt._id,
                    leaveTypeName: lt.name,
                    isPaid:        lt.isPaid ?? false,
                    allocated:     round2(totalAllocation),
                    taken:         round2(taken),
                    remaining:     round2(remaining),
                };
            });

            // Sum the rounded components, then round again — adding 90 accrual
            // floats reintroduces drift (0.83 × 3 = 2.4899999999999998).
            const totalTaken     = round2(leaveBreakdown.reduce((s, l) => s + l.taken,     0));
            const totalRemaining = round2(leaveBreakdown.reduce((s, l) => s + l.remaining, 0));

            return {
                employee: {
                    _id:          emp._id,
                    name:         `${emp.firstname}${emp.lastname ? " " + emp.lastname : ""}`,
                    empCode:      emp.empCode,
                    department:   emp.department,
                    designation:  emp.designation,
                    organization: emp.organizationID?.name || "",
                },
                leaveBreakdown,
                summary: {
                    totalAllocated: round2(totalTaken + totalRemaining),
                    totalTaken,
                    totalRemaining,
                },
                compOffBalance: round2(emp.compOffBalance ?? 0),
            };
        });

        logAction(req, "READ", "Report", null, "LeaveBalance", null, null,
            `Leave balance report — ${orgIDs.length} org(s), ${data.length} employee(s)`);

        return res.status(200).json({
            success: true,
            data,
            meta: {
                leaveTypes: buildLeaveTypeMeta(data, leaveTypes, orgNameMap),
                totalEmployees: data.length,
            },
        });

    } catch (err) {
        console.error("[HRReports/leave-balance]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 2. SALARY REGISTER
//    GET /api/v1/hr-reports/salary-register
//    Query: month (1-12), year, organizationID?, departmentID?
//
//    Uses existing index { month, year, organizationID } on SalaryCalculation.
//    DB round-trips: 1 resolve + 1 Promise.all([employees, salaryCalcs]) = 2 total
// ─────────────────────────────────────────────────────────────────────────────
export const HandleSalaryRegister = async (req, res) => {
    try {
        const { month, year, organizationID, departmentID } = req.query;

        const { m, y, error: monthYearError } = parseMonthYear(month, year);
        if (monthYearError) return res.status(400).json({ success: false, message: monthYearError });

        const { orgIDs, error } = await resolveOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        // Deputation: payroll record sits under the paying org while the employee's
        // home organizationID may be outside `orgIDs`. So drive the query off
        // SalaryCalculation (which IS in scope) and resolve employees by id —
        // never filter the employee fetch by org here.
        const salaryCalcs = await SalaryCalculation.find({ month: m, year: y, organizationID: { $in: orgIDs } })
                .select([
                    "employee organizationID",
                    "grossSalary totalEarnings totalDeductions finalPayableSalary netPay",
                    "presentDays absentDays approvedLeaveDays totalWorkingDays",
                    "weeklyOffs publicHolidays overtimeHours overtimePay",
                    "latePenaltyDeduction loanDeduction lopDays",
                    "manualAdjustmentAmount manualAdjustmentReason",
                    "isHold holdReason salarySetsBreakdown adjustments",
                ].join(" "))
                .lean();

        const empIds = [...new Set(salaryCalcs.map(c => c.employee?.toString()).filter(Boolean))];
        let employees = await Employee.find({ _id: { $in: empIds } })
            .populate("department",  "name")
            .populate("designation", "name")
            .populate("organizationID", "name")
            .populate("jobGrade", "level")
            .select("firstname lastname empCode department designation organizationID bankName bankAccountNumber costCenter jobGrade")
            .lean();
        await fillDeputedHostFields(employees);

        // PII_SECURITY_HARDENING_PLAN.md Workstream A Phase 2 — resolved PER EMPLOYEE (ABAC:
        // department/cost-center/salary-band all differ row by row) and cached by id so the SAME
        // decision is reused below for the final combined row's salary figures
        // (grossSalary/totalEarnings/totalDeductions/finalPayableSalary — already the exact
        // field names ABAC_SCOPED_SALARY_FIELDS masks). Mask before the .map() below renames
        // bankAccountNumber -> bankAccount, so masking by field name still applies (masking the
        // renamed output field afterward would never match a Role's maskedFields list, which is
        // keyed on the real Employee field names).
        const maskingContext = await resolveMaskingContext(req);
        const maskedFieldsByEmpId = new Map(employees.map(e => [e._id.toString(), resolveMaskedFieldsForEmployee(maskingContext, e)]));
        employees = employees.map(e => maskResponseData(e, maskedFieldsByEmpId.get(e._id.toString()) || []));

        // empMap for O(1) lookup when joining
        const empMap = new Map(employees.map(e => [e._id.toString(), e]));

        // If departmentID is set, filter salary calcs to that dept tree (parent rolls into children)
        const deptScope = departmentID ? new Set(await getDepartmentDescendantIds(departmentID)) : null;
        const filteredCalcs = deptScope
            ? salaryCalcs.filter(sc => {
                const emp = empMap.get(sc.employee?.toString());
                const did = emp?.department?._id?.toString() || emp?.department?.toString();
                return did && deptScope.has(did);
            })
            : salaryCalcs;

        const data = filteredCalcs.map(sc => {
            const emp = empMap.get(sc.employee?.toString()) || {};
            return {
                employee: {
                    _id:         sc.employee,
                    name:        emp.firstname
                        ? `${emp.firstname}${emp.lastname ? " " + emp.lastname : ""}`
                        : "—",
                    firstname:   emp.firstname || "",
                    lastname:    emp.lastname  || "",
                    empCode:     emp.empCode     || "—",
                    department:  emp.department,
                    designation: emp.designation,
                    organization: emp.organizationID?.name || "",
                    isDeputation: emp.organizationID && sc.organizationID
                        && emp.organizationID._id?.toString() !== sc.organizationID?.toString(),
                    bankName:    emp.bankName           || "",
                    bankAccount: emp.bankAccountNumber  || "",
                },
                attendance: {
                    totalWorkingDays: sc.totalWorkingDays,
                    presentDays:      sc.presentDays,
                    absentDays:       sc.absentDays,
                    leaveDays:        sc.approvedLeaveDays,
                    lopDays:          sc.lopDays    ?? 0,
                    weeklyOffs:       sc.weeklyOffs,
                    holidays:         sc.publicHolidays,
                    overtimeHours:    sc.overtimeHours,
                },
                earnings: {
                    grossSalary:     sc.grossSalary   ?? 0,
                    totalEarnings:   sc.totalEarnings  ?? 0,
                    overtimePay:     sc.overtimePay   ?? 0,
                    breakdown: (sc.salarySetsBreakdown || [])
                        .filter(s => s.type === "Earning")
                        .map(s => ({ name: s.name, amount: s.amount })),
                    adjustments: (sc.adjustments || [])
                        .filter(a => a.type === "Earning"),
                },
                deductions: {
                    totalDeductions:      sc.totalDeductions      ?? 0,
                    latePenaltyDeduction: sc.latePenaltyDeduction ?? 0,
                    loanDeduction:        sc.loanDeduction        ?? 0,
                    breakdown: (sc.salarySetsBreakdown || [])
                        .filter(s => s.type === "Deduction")
                        .map(s => ({ name: s.name, amount: s.amount })),
                    adjustments: (sc.adjustments || [])
                        .filter(a => a.type === "Deduction"),
                },
                finalPayableSalary: sc.finalPayableSalary ?? sc.netPay ?? 0,
                isHold:     sc.isHold    || false,
                holdReason: sc.holdReason || "",
            };
        }).map((row, i) => {
            // Salary-band masking (grossSalary/totalEarnings/totalDeductions/finalPayableSalary,
            // nested under earnings/deductions here) reuses the SAME per-employee decision the
            // employee sub-object was already masked with above.
            const empId = filteredCalcs[i].employee?.toString();
            return maskResponseData(row, maskedFieldsByEmpId.get(empId) || []);
        });

        // Aggregate register totals for summary row
        const totals = data.reduce((acc, row) => {
            acc.grossSalary        += row.earnings.grossSalary;
            acc.totalDeductions    += row.deductions.totalDeductions;
            acc.finalPayableSalary += row.finalPayableSalary;
            acc.overtimePay        += row.earnings.overtimePay;
            acc.loanDeduction      += row.deductions.loanDeduction;
            return acc;
        }, { grossSalary: 0, totalDeductions: 0, finalPayableSalary: 0, overtimePay: 0, loanDeduction: 0 });

        logAction(req, "READ", "Report", null, "SalaryRegister", null, null,
            `Salary register — ${m}/${y}, ${orgIDs.length} org(s), ${data.length} record(s)`);

        return res.status(200).json({
            success: true,
            data,
            meta: { month: m, year: y, totalRecords: data.length, totals },
        });

    } catch (err) {
        console.error("[HRReports/salary-register]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 3. HEADCOUNT REPORT
//    GET /api/v1/hr-reports/headcount
//    Query: organizationID?
//
//    Single $facet aggregation — all breakdowns in ONE round-trip.
//    Uses indexes: { organizationID, status } on Employee.
// ─────────────────────────────────────────────────────────────────────────────
export const HandleHeadcountReport = async (req, res) => {
    try {
        const { organizationID } = req.query;
        const { orgIDs, error } = await resolveOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const orgObjectIds = orgIDs.map(toObjectId);

        const [result] = await Employee.aggregate([
            { $match: { organizationID: { $in: orgObjectIds } } },
            {
                $facet: {
                    // Total by status
                    byStatus: [
                        { $group: { _id: "$status", count: { $sum: 1 } } },
                        { $sort:  { _id: 1 } },
                    ],

                    // Active employees by designation — same disambiguation as above.
                    byDesignation: [
                        { $match: { status: "Active" } },
                        { $group: { _id: "$designation", count: { $sum: 1 } } },
                        {
                            $lookup: {
                                from: "designations",
                                localField: "_id", foreignField: "_id",
                                as: "desig",
                            },
                        },
                        { $unwind: { path: "$desig", preserveNullAndEmptyArrays: true } },
                        {
                            $lookup: {
                                from: "organizations",
                                localField: "desig.organizationID", foreignField: "_id",
                                as: "desigOrg",
                            },
                        },
                        { $unwind: { path: "$desigOrg", preserveNullAndEmptyArrays: true } },
                        {
                            $project: {
                                _id: 0,
                                name:  { $ifNull: ["$desig.name", "Unassigned"] },
                                organizationName: { $ifNull: ["$desigOrg.name", ""] },
                                count: 1,
                            },
                        },
                        { $sort: { count: -1 } },
                    ],

                    // Active employees by gender
                    byGender: [
                        { $match: { status: "Active" } },
                        {
                            $group: {
                                _id: {
                                    $cond: [
                                        { $in: ["$gender", ["Male", "Female", "Other"]] },
                                        "$gender",
                                        "Not Specified",
                                    ],
                                },
                                count: { $sum: 1 },
                            },
                        },
                        { $project: { _id: 0, gender: "$_id", count: 1 } },
                        { $sort: { count: -1 } },
                    ],

                    // Active employees by organization (useful for multi-org view)
                    byOrganization: [
                        { $match: { status: "Active" } },
                        { $group: { _id: "$organizationID", count: { $sum: 1 } } },
                        {
                            $lookup: {
                                from: "organizations",
                                localField: "_id", foreignField: "_id",
                                as: "org",
                            },
                        },
                        { $unwind: { path: "$org", preserveNullAndEmptyArrays: true } },
                        {
                            $project: {
                                _id: 0,
                                name:  { $ifNull: ["$org.name", "Unknown"] },
                                count: 1,
                            },
                        },
                        { $sort: { count: -1 } },
                    ],

                    // Overall summary counts
                    summary: [
                        {
                            $group: {
                                _id:      null,
                                total:    { $sum: 1 },
                                active:   { $sum: { $cond: [{ $eq: ["$status", "Active"]   }, 1, 0] } },
                                inactive: { $sum: { $cond: [{ $eq: ["$status", "Inactive"] }, 1, 0] } },
                                otEnabled: { $sum: { $cond: ["$ot_enabled", 1, 0] } },
                            },
                        },
                        { $project: { _id: 0 } },
                    ],
                },
            },
        ]);

        logAction(req, "READ", "Report", null, "Headcount", null, null,
            `Headcount report — ${orgIDs.length} org(s)`);

        // Grouped in JS, not the aggregation's raw $group on Employee.department — a deputed
        // employee genuinely has no home-side department (their real one lives on the active
        // Deputation's hostDepartmentID instead, by design — see utils/deputationVisibility.js's
        // doc comment). A raw $group on the unresolved field puts them under "Unassigned" even
        // though they are correctly counted as Active in this org. fillDeputedHostFields is
        // this codebase's own established fallback for exactly this (same pattern
        // SalaryReports.controller.js's loadEmployeeMap already uses for every
        // department-grouped payroll report).
        const deptEmployees = await Employee.find({ organizationID: { $in: orgObjectIds }, status: "Active" })
            .select("department")
            .lean();
        await fillDeputedHostFields(deptEmployees);
        const deptIds = [...new Set(deptEmployees
            .map(e => e.department?._id || e.department)
            .filter(Boolean)
            .map(String))];
        const deptDocs = await Department.find({ _id: { $in: deptIds } })
            .select("name organizationID sanctionedHeadcount")
            .populate("organizationID", "name")
            .lean();
        const deptByID = new Map(deptDocs.map(d => [String(d._id), d]));
        const deptCounts = new Map();
        for (const e of deptEmployees) {
            const id = e.department?._id || e.department;
            const key = id ? String(id) : "unassigned";
            deptCounts.set(key, (deptCounts.get(key) || 0) + 1);
        }
        const byDepartmentRaw = [...deptCounts.entries()].map(([key, count]) => {
            const dept = key === "unassigned" ? null : deptByID.get(key);
            // null (not 0) when this department has no sanctioned number set — 0 would
            // misread as "budgeted for zero people".
            const sanctionedHeadcount = dept?.sanctionedHeadcount ?? null;
            return {
                name: dept?.name || "Unassigned",
                organizationName: dept?.organizationID?.name || "",
                count,
                sanctionedHeadcount,
                vacancy: sanctionedHeadcount === null ? null : sanctionedHeadcount - count,
            };
        }).sort((a, b) => b.count - a.count);
        const byDepartment = disambiguateBuckets(byDepartmentRaw);

        // Sum vacancy ONLY over departments that have a sanctioned number set — a department
        // with none contributes nothing to either side of the count (not "0 sanctioned"), and
        // the total is null (not 0) when NO department in scope is configured yet. Same
        // convention as Executive Insights' /workforce vacancy total.
        const deptsWithSanctioned = byDepartment.filter(d => d.sanctionedHeadcount !== null);
        const vacancies = deptsWithSanctioned.length > 0
            ? deptsWithSanctioned.reduce((s, d) => s + d.vacancy, 0)
            : null;

        return res.status(200).json({
            success: true,
            data: {
                summary: {
                    ...(result?.summary?.[0] || { total: 0, active: 0, inactive: 0, otEnabled: 0 }),
                    vacancies,
                },
                byStatus:       result?.byStatus       || [],
                byDepartment,
                byDesignation:  disambiguateBuckets(result?.byDesignation || []),
                byGender:       result?.byGender       || [],
                byOrganization: result?.byOrganization || [],
            },
            meta: {
                vacancy: {
                    departmentsConfigured: deptsWithSanctioned.length,
                    departmentsTotal: byDepartment.length,
                    reason: deptsWithSanctioned.length < byDepartment.length
                        ? `${byDepartment.length - deptsWithSanctioned.length} of ${byDepartment.length} department(s) in view have no sanctioned headcount set — the total only counts the ones that do.`
                        : null,
                },
            },
        });

    } catch (err) {
        console.error("[HRReports/headcount]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 4. JOINERS & EXITS REPORT
//    GET /api/v1/hr-reports/joiners-exits
//    Query: month (1-12), year, organizationID?, type? (joiners|exits|both)
//
//    DB round-trips: 1 resolve + 1 Promise.all([joiners, exits]) = 2 total
// ─────────────────────────────────────────────────────────────────────────────
export const HandleJoinersExitsReport = async (req, res) => {
    try {
        const { month, year, organizationID, type = "both" } = req.query;

        const { m, y, error: monthYearError } = parseMonthYear(month, year);
        if (monthYearError) return res.status(400).json({ success: false, message: monthYearError });

        const { orgIDs, error } = await resolveOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const startDate = new Date(Date.UTC(y, m - 1, 1));
        const endDate   = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));

        const basePopulate = [
            { path: "department",  select: "name" },
            { path: "designation", select: "name" },
            { path: "organizationID", select: "name" }, // row must name its own company under a group org
        ];
        const baseSelect = "firstname lastname empCode department designation joiningDate organizationID " +
            "resignationDate lastWorkingDay relievingDate status gender";

        // ⚠️ An exit is NOT `resignationDate`. Resignation.controller.js writes that field the
        // moment a resignation is SUBMITTED/initiated (`resignationDate: new Date()`), while
        // the real leaving date goes to `lastWorkingDay` and, once processed, `relievingDate`.
        // Matching the raw field listed someone as an exit in the month they FILED (often a
        // full notice period early) and missed anyone relieved without a resignationDate
        // entirely. Now uses the codebase's canonical precedence — `exitDateOf()` in
        // utils/statutoryReportUtils.js: lastWorkingDay → relievingDate → resignationDate —
        // expressed as $ifNull so the whole thing stays one indexed-ish query.
        // (Same bug and same fix as ExecutiveInsights' /workforce endpoint.)
        const EXIT_DATE = {
            $ifNull: ["$lastWorkingDay", { $ifNull: ["$relievingDate", { $ifNull: ["$resignationDate", null] }] }],
        };

        // Run both queries in parallel, skip whichever is not needed
        const [joiners, exits] = await Promise.all([
            type === "exits" ? Promise.resolve([]) :
                Employee.find({
                    organizationID: { $in: orgIDs },
                    joiningDate: { $gte: startDate, $lte: endDate },
                })
                    .populate(basePopulate)
                    .select(baseSelect)
                    .lean(),

            type === "joiners" ? Promise.resolve([]) :
                Employee.find({
                    organizationID: { $in: orgIDs },
                    $expr: {
                        $and: [
                            { $ne: [EXIT_DATE, null] },
                            { $gte: [EXIT_DATE, startDate] },
                            { $lte: [EXIT_DATE, endDate] },
                        ],
                    },
                })
                    .populate(basePopulate)
                    .select(baseSelect)
                    .lean(),
        ]);

        const exitDateOf = (emp) => emp.lastWorkingDay || emp.relievingDate || emp.resignationDate || null;

        const fmt = (emp, dateField) => ({
            _id:         emp._id,
            name:        `${emp.firstname}${emp.lastname ? " " + emp.lastname : ""}`,
            empCode:     emp.empCode,
            department:  emp.department,
            designation: emp.designation,
            organization: emp.organizationID?.name || "",
            gender:      emp.gender || "Not Specified",
            date:        dateField === "exit" ? exitDateOf(emp) : emp[dateField],
            status:      emp.status,
        });

        logAction(req, "READ", "Report", null, "JoinersExits", null, null,
            `Joiners/Exits — ${m}/${y}, ${orgIDs.length} org(s), type:${type}`);

        return res.status(200).json({
            success: true,
            data: {
                joiners: joiners.map(e => fmt(e, "joiningDate")),
                exits:   exits.map(e   => fmt(e, "exit")),
            },
            meta: {
                month: m, year: y,
                joinerCount: joiners.length,
                exitCount:   exits.length,
                netChange:   joiners.length - exits.length,
            },
        });

    } catch (err) {
        console.error("[HRReports/joiners-exits]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 5. WFH / OD SUMMARY REPORT
//    GET /api/v1/hr-reports/wfh-od-summary
//    Query: month (1-12), year, organizationID?, departmentID?
//
//    DB round-trips: 1 resolve + 1 Promise.all([employees, requests]) = 2 total
//    Recommend adding index: { organizationID, date, status } on WFHODRequest
//    for org-scale queries (currently only { employee, date } exists).
// ─────────────────────────────────────────────────────────────────────────────
export const HandleWFHODSummaryReport = async (req, res) => {
    try {
        const { month, year, organizationID, departmentID } = req.query;

        const { m, y, error: monthYearError } = parseMonthYear(month, year);
        if (monthYearError) return res.status(400).json({ success: false, message: monthYearError });

        const { orgIDs, error } = await resolveOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const startDate = new Date(Date.UTC(y, m - 1, 1));
        const endDate   = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));

        const empQuery = { organizationID: { $in: orgIDs }, status: "Active" };
        await applyDeptFilter(empQuery, departmentID);

        const [employees, requests] = await Promise.all([
            Employee.find(empQuery)
                .populate("department",  "name")
                .populate("designation", "name")
                .populate("organizationID", "name") // row must name its own company under a group org
                .select("firstname lastname empCode department designation organizationID")
                .lean(),

            WFHODRequest.find({
                organizationID: { $in: orgIDs },
                status: "Approved",
                date:   { $gte: startDate, $lte: endDate },
            })
                .select("employee date requestType")
                .lean(),
        ]);
        await fillDeputedHostFields(employees);

        // Employee ID set for department-filtered lookups
        const empIdSet = new Set(employees.map(e => e._id.toString()));

        // Aggregate WFH / OD counts per employee — O(n) over requests
        const requestMap = new Map();
        for (const r of requests) {
            const eid = r.employee?.toString();
            if (!eid || !empIdSet.has(eid)) continue;
            if (!requestMap.has(eid)) requestMap.set(eid, { wfh: 0, od: 0, dates: [] });
            const entry = requestMap.get(eid);
            if (r.requestType === "WFH") entry.wfh++;
            else if (r.requestType === "OD") entry.od++;
            entry.dates.push({ date: r.date, type: r.requestType });
        }

        const data = employees.map(emp => {
            const eid     = emp._id.toString();
            const summary = requestMap.get(eid) || { wfh: 0, od: 0, dates: [] };
            return {
                employee: {
                    _id:         emp._id,
                    name:        `${emp.firstname}${emp.lastname ? " " + emp.lastname : ""}`,
                    empCode:     emp.empCode,
                    department:  emp.department,
                    designation: emp.designation,
                    organization: emp.organizationID?.name || "",
                },
                wfhDays:   summary.wfh,
                odDays:    summary.od,
                totalDays: summary.wfh + summary.od,
                dates:     summary.dates.sort((a, b) => new Date(a.date) - new Date(b.date)),
            };
        });

        const totalWFH = data.reduce((s, r) => s + r.wfhDays, 0);
        const totalOD  = data.reduce((s, r) => s + r.odDays,  0);

        logAction(req, "READ", "Report", null, "WFHODSummary", null, null,
            `WFH/OD summary — ${m}/${y}, ${orgIDs.length} org(s), ${data.length} employee(s)`);

        return res.status(200).json({
            success: true,
            data,
            meta: {
                month: m, year: y,
                totalEmployees:  data.length,
                totalWFH,
                totalOD,
                totalRemoteDays: totalWFH + totalOD,
            },
        });

    } catch (err) {
        console.error("[HRReports/wfh-od-summary]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 6. OVERTIME REPORT
//    GET /api/v1/hr-reports/overtime-report
//    Query: month (1-12), year, organizationID?, departmentID?
//
//    Pulls from SalaryCalculation — OT hours/pay already computed during payroll.
//    DB round-trips: 1 resolve + 1 Promise.all([employees, salaryCalcs]) = 2 total
// ─────────────────────────────────────────────────────────────────────────────
export const HandleOvertimeReport = async (req, res) => {
    try {
        const { month, year, organizationID, departmentID } = req.query;
        const { m, y, error: monthYearError } = parseMonthYear(month, year);
        if (monthYearError) return res.status(400).json({ success: false, message: monthYearError });

        const { orgIDs, error } = await resolveOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        // Deputation: payroll runs under the paying org while the employee's home
        // organizationID can sit outside `orgIDs` (mirrors HandleSalaryRegister
        // above). Fetching employees by the SAME org filter used for
        // SalaryCalculation silently dropped deputed employees out of empMap —
        // their OT hours still landed in the totals, but the row rendered with
        // name/department "—", and a departmentID filter below dropped the row
        // entirely because `did` came back undefined. Scope on SalaryCalculation
        // (which IS in scope) and resolve employees by id instead.
        const salaryCalcs = await SalaryCalculation.find({
            month: m, year: y,
            organizationID: { $in: orgIDs },
            overtimeHours: { $gt: 0 },
        })
            .select("employee overtimeHours overtimePay overtimeBreakdown weeklyOffWorkingDays weeklyOffWorkingPay holidayWorkingDays holidayWorkingPay")
            .lean();

        const empIds = [...new Set(salaryCalcs.map(c => c.employee?.toString()).filter(Boolean))];
        const employees = await Employee.find({ _id: { $in: empIds } })
            .populate("department",  "name")
            .populate("designation", "name")
            .populate("organizationID", "name") // row must name its own company under a group org
            .select("firstname lastname empCode department designation organizationID")
            .lean();
        await fillDeputedHostFields(employees);

        const empMap = new Map(employees.map(e => [e._id.toString(), e]));
        let filteredCalcs = salaryCalcs;
        if (departmentID) {
            const deptScope = new Set(await getDepartmentDescendantIds(departmentID));
            filteredCalcs = salaryCalcs.filter(sc => {
                const emp = empMap.get(sc.employee?.toString());
                const did = emp?.department?._id?.toString() || emp?.department?.toString();
                return did && deptScope.has(did);
            });
        }

        const data = filteredCalcs.map(sc => {
            const emp = empMap.get(sc.employee?.toString()) || {};
            return {
                employee: {
                    _id:         sc.employee,
                    name:        emp.firstname ? `${emp.firstname}${emp.lastname ? " " + emp.lastname : ""}` : "—",
                    empCode:     emp.empCode     || "—",
                    department:  emp.department,
                    designation: emp.designation,
                    organization: emp.organizationID?.name || "",
                },
                overtimeHours:        sc.overtimeHours        || 0,
                overtimePay:          sc.overtimePay          || 0,
                weeklyOffWorkingDays: sc.weeklyOffWorkingDays || 0,
                weeklyOffWorkingPay:  sc.weeklyOffWorkingPay  || 0,
                holidayWorkingDays:   sc.holidayWorkingDays   || 0,
                holidayWorkingPay:    sc.holidayWorkingPay    || 0,
                totalExtraPay:        (sc.overtimePay || 0) + (sc.weeklyOffWorkingPay || 0) + (sc.holidayWorkingPay || 0),
                breakdown:            sc.overtimeBreakdown    || [],
            };
        });

        // Dept-level aggregation
        const deptMap = new Map();
        for (const row of data) {
            const dname = row.employee.department?.name || "Unassigned";
            if (!deptMap.has(dname)) deptMap.set(dname, { department: dname, totalOTHours: 0, totalOTPay: 0, employees: 0 });
            const d = deptMap.get(dname);
            d.totalOTHours += row.overtimeHours;
            d.totalOTPay   += row.overtimePay;
            d.employees++;
        }

        const totals = data.reduce((a, r) => {
            a.totalOTHours += r.overtimeHours;
            a.totalOTPay   += r.overtimePay;
            return a;
        }, { totalOTHours: 0, totalOTPay: 0 });

        logAction(req, "READ", "Report", null, "OvertimeReport", null, null,
            `Overtime report — ${m}/${y}, ${orgIDs.length} org(s), ${data.length} employee(s)`);

        return res.status(200).json({
            success: true,
            data,
            meta: { month: m, year: y, totalRecords: data.length, totals, byDepartment: [...deptMap.values()] },
        });
    } catch (err) {
        console.error("[HRReports/overtime-report]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 7. EARLY GOING REPORT
//    GET /api/v1/hr-reports/early-going
//    Query: month (1-12), year, organizationID?, departmentID?, graceMins (default 0)
//
//    Compares last checkOut of each attendance record against the employee's
//    assigned shift endTime.  Uses in-memory join to avoid N+1 lookups.
//    DB round-trips: 1 resolve + Promise.all([employees, shiftAssignments, attendance]) = 2 total
// ─────────────────────────────────────────────────────────────────────────────
export const HandleEarlyGoingReport = async (req, res) => {
    try {
        const { month, year, organizationID, departmentID, graceMins = "0" } = req.query;
        const { m, y, error: monthYearError } = parseMonthYear(month, year);
        if (monthYearError) return res.status(400).json({ success: false, message: monthYearError });

        const userGrace = parseInt(graceMins, 10) || 0;
        const { orgIDs, error } = await resolveOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const startDate = new Date(Date.UTC(y, m - 1, 1));
        const endDate   = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));

        const empQuery = { organizationID: { $in: orgIDs }, status: "Active" };
        await applyDeptFilter(empQuery, departmentID);

        // Lazy import — only used by this report and the keepers of WHC/Schedule logic
        const { WorkingHours }  = await import("../models/WorkingHours.model.js");
        const { Shift }         = await import("../models/Shift.model.js");
        const { ShiftSchedule } = await import("../models/ShiftSchedule.model.js");

        const [employees, attendance, whcDocs] = await Promise.all([
            Employee.find(empQuery)
                .populate("department", "name")
                .populate("designation", "name")
                .populate("organizationID", "name") // row must name its own company under a group org
                .select("firstname lastname empCode department designation organizationID")
                .lean(),

            Attendance.find({
                organizationID: { $in: orgIDs },
                date: { $gte: startDate, $lte: endDate },
                "logs.0": { $exists: true },
            })
                .select("employee organizationID date logs")
                .lean(),

            // WHC drives stdHrs (flex-time guard) and checkOutGrace
            WorkingHours.find({ organizationID: { $in: orgIDs }, isActive: true })
                .select("organizationID standardWorkingHours checkOutGraceMinutes")
                .lean(),
        ]);
        await fillDeputedHostFields(employees);

        const empIds = employees.map(e => e._id);

        // ── Parallel: EmployeeShift assignments + ShiftSchedule overrides ──────
        // ShiftSchedule was previously ignored — that silently dropped every
        // employee whose shift was set via a date-specific schedule instead of
        // an assignment, which is why "data not coming" for shift-schedule orgs.
        const [shiftAssignments, allSchedules] = await Promise.all([
            EmployeeShift.find({
                employeeID: { $in: empIds },
                isActive:   true,
                $or: [{ effectiveTo: null }, { effectiveTo: { $gte: startDate } }],
                effectiveFrom: { $lte: endDate },
            })
                .select("employeeID shiftID assignmentType effectiveFrom effectiveTo rotationPattern rotationCycleWeeks priority")
                .lean(),

            ShiftSchedule.find({
                employeeID: { $in: empIds },
                date:       { $gte: startDate, $lte: endDate },
                status:     { $in: ["Scheduled", "Confirmed"] },
            })
                .populate("shiftID")
                .select("employeeID date shiftID type")
                .lean(),
        ]);

        // Round 2: fetch every Shift doc referenced by either source — single query
        const shiftIdSet = new Set();
        for (const a of shiftAssignments) {
            if (a.shiftID) shiftIdSet.add(a.shiftID.toString());
            for (const p of a.rotationPattern || []) if (p.shiftID) shiftIdSet.add(p.shiftID.toString());
        }
        const shiftDocs = shiftIdSet.size
            ? await Shift.find({ _id: { $in: [...shiftIdSet] } })
                .select("shiftName startTime endTime")
                .lean()
            : [];
        const shiftMap = new Map(shiftDocs.map(s => [s._id.toString(), s]));

        // assignmentMap: empId → EmployeeShift[] sorted priority↓ effectiveFrom↓
        const assignmentMap = new Map();
        for (const a of shiftAssignments) {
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

        // scheduleMap: empId → Map<dateTs, ShiftSchedule>
        const normalizeDay = d => {
            const dt = new Date(d);
            return Date.UTC(dt.getFullYear(), dt.getMonth(), dt.getDate());
        };
        const scheduleMap = new Map();
        for (const s of allSchedules) {
            const eid = s.employeeID.toString();
            if (!scheduleMap.has(eid)) scheduleMap.set(eid, new Map());
            scheduleMap.get(eid).set(normalizeDay(s.date), s);
        }

        // Resolve the shift document that actually applies to an employee on a date.
        // Schedule override > rotating > regular assignment.
        const resolveShiftForDay = (empId, date) => {
            const dayTs = normalizeDay(date);

            const empSched = scheduleMap.get(empId);
            if (empSched) {
                const sched = empSched.get(dayTs);
                if (sched) {
                    if (sched.type === "WeeklyOff") return null;
                    if (sched.shiftID) {
                        return sched.shiftID._id ? sched.shiftID : shiftMap.get(sched.shiftID.toString());
                    }
                }
            }

            const assignment = (assignmentMap.get(empId) || []).find(a => {
                const from = new Date(a.effectiveFrom).getTime();
                const to   = a.effectiveTo ? new Date(a.effectiveTo).getTime() : Infinity;
                const t    = new Date(date).getTime();
                return from <= t && t <= to;
            });
            if (!assignment) return null;

            if (assignment.assignmentType === "Rotating" && assignment.rotationPattern?.length) {
                const daysSinceStart = Math.floor(
                    (new Date(date).getTime() - new Date(assignment.effectiveFrom).getTime()) / 86400000
                );
                const weekNumber = Math.floor(daysSinceStart / 7) % (assignment.rotationCycleWeeks ?? 4) + 1;
                const dow        = new Date(date).getDay();
                const pattern    = assignment.rotationPattern.find(p => p.weekNumber === weekNumber && p.daysOfWeek?.includes(dow));
                const sid        = (pattern?.shiftID || assignment.shiftID)?.toString();
                return sid ? shiftMap.get(sid) || null : null;
            }

            const sid = assignment.shiftID?.toString();
            return sid ? shiftMap.get(sid) || null : null;
        };

        const whcMap   = new Map(whcDocs.map(w => [w.organizationID.toString(), w]));
        const empMap   = new Map(employees.map(e => [e._id.toString(), e]));
        const empIdSet = new Set(empIds.map(i => i.toString()));

        // Per-record evaluation — early-going only fires when:
        //  (a) the employee had a resolvable shift on that day, AND
        //  (b) they didn't complete standard working hours (flex-time guard), AND
        //  (c) checkOut was earlier than shiftEnd minus checkOutGrace (WHC) and
        //      the user-supplied grace filter.
        const earlyRecords = [];
        for (const att of attendance) {
            const eid = att.employee?.toString();
            if (!empIdSet.has(eid)) continue;

            const shift = resolveShiftForDay(eid, att.date);
            if (!shift?.endTime) continue;

            const lastLog = [...att.logs].reverse().find(l => l.checkOut);
            if (!lastLog?.checkOut) continue;

            // Sum total worked hours — same formula as Attendance Reports
            let workedMin = 0;
            for (const log of att.logs) {
                if (log.checkIn && log.checkOut) {
                    let diff = new Date(log.checkOut) - new Date(log.checkIn);
                    if (diff < 0) diff += 24 * 60 * 60 * 1000;
                    workedMin += diff / 60000;
                }
            }
            const rawHoursWorked = workedMin / 60;

            // organizationID on the employee is populated (for the org column), so unwrap
            // `_id` before stringifying — a populated doc stringifies to "[object Object]"
            // and would silently miss the WHC lookup, falling back to the 9h default.
            const empOrg   = att.organizationID || empMap.get(eid)?.organizationID;
            const empOrgId = (empOrg?._id || empOrg)?.toString();
            const orgWhc   = whcMap.get(empOrgId);
            const stdHrs   = orgWhc?.standardWorkingHours ?? 9;
            if (rawHoursWorked >= stdHrs) continue; // flex-time → not an early-going incident

            const checkOut = new Date(lastLog.checkOut);
            let checkOutMins = checkOut.getHours() * 60 + checkOut.getMinutes();

            const [shiftEndH,   shiftEndM]   = shift.endTime.split(":").map(Number);
            const [shiftStartH, shiftStartM] = (shift.startTime || "00:00").split(":").map(Number);
            let   shiftEndMins   = shiftEndH   * 60 + shiftEndM;
            const shiftStartMins = shiftStartH * 60 + shiftStartM;

            // Night-shift normalisation (same logic as Attendance.controller.js)
            if (shiftStartMins > shiftEndMins) {
                if (checkOutMins >= shiftStartMins) shiftEndMins += 24 * 60;
                else                                checkOutMins += 24 * 60;
            }

            // Honour BOTH the WHC-configured checkOut grace AND the user's filter slider.
            const whcGrace = orgWhc?.checkOutGraceMinutes ?? 0;
            const effectiveShiftEnd = shiftEndMins - whcGrace - userGrace;

            if (checkOutMins < effectiveShiftEnd) {
                const emp = empMap.get(eid);
                const earlyByMins = effectiveShiftEnd - checkOutMins;
                earlyRecords.push({
                    employee: {
                        _id:         emp._id,
                        name:        `${emp.firstname}${emp.lastname ? " " + emp.lastname : ""}`,
                        empCode:     emp.empCode,
                        department:  emp.department,
                        designation: emp.designation,
                        organization: emp.organizationID?.name || "",
                    },
                    date:         att.date,
                    checkOutTime: checkOut,
                    shiftEndTime: shift.endTime,
                    earlyByMins,
                    earlyByHHMM: `${String(Math.floor(earlyByMins / 60)).padStart(2, "0")}:${String(earlyByMins % 60).padStart(2, "0")}`,
                });
            }
        }

        // Aggregate by employee
        const summaryMap = new Map();
        for (const r of earlyRecords) {
            const eid = r.employee._id.toString();
            if (!summaryMap.has(eid)) summaryMap.set(eid, { employee: r.employee, count: 0, totalEarlyMins: 0, instances: [] });
            const s = summaryMap.get(eid);
            s.count++;
            s.totalEarlyMins += r.earlyByMins;
            s.instances.push({ date: r.date, checkOutTime: r.checkOutTime, earlyByMins: r.earlyByMins, earlyByHHMM: r.earlyByHHMM });
        }

        const data = [...summaryMap.values()].sort((a, b) => b.count - a.count);

        logAction(req, "READ", "Report", null, "EarlyGoing", null, null,
            `Early going report — ${m}/${y}, ${data.length} employee(s)`);

        return res.status(200).json({
            success: true,
            data,
            meta: { month: m, year: y, graceMins: userGrace, totalInstances: earlyRecords.length, totalEmployees: data.length },
        });
    } catch (err) {
        console.error("[HRReports/early-going]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 8. HOLIDAY UTILIZATION
//    GET /api/v1/hr-reports/holiday-utilization
//    Query: year, organizationID?
//
//    For each holiday: show type (mandatory/optional) and how many employees
//    worked on that day (didn't avail) vs those who took it off.
//    DB round-trips: 1 resolve + Promise.all([employees, holidays, attendance]) = 2 total
// ─────────────────────────────────────────────────────────────────────────────
export const HandleHolidayUtilization = async (req, res) => {
    try {
        const { year, organizationID } = req.query;
        const { y, error: yearError } = parseYear(year);
        if (yearError) return res.status(400).json({ success: false, message: yearError });

        const { orgIDs, error } = await resolveOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const yearStart = new Date(Date.UTC(y, 0, 1));
        const yearEnd   = new Date(Date.UTC(y, 11, 31, 23, 59, 59, 999));

        const employees = await Employee.find({ organizationID: { $in: orgIDs }, status: "Active" })
            .select("_id organizationID department designation workLocation")
            .lean();

        const empIdSet = new Set(employees.map(e => e._id.toString()));

        // Each holiday now applies to whichever employees RESOLVE to its calendar —
        // a department calendar's holiday covers only that department, not the whole
        // org tree. Built once per employee, then inverted below into per-holiday
        // coverage, which is what "cascades to children" meant before named calendars
        // existed and remains true for the org-default path.
        const holidayIndex = await buildHolidayIndex(employees, yearStart, yearEnd);
        const holidaysByID = new Map()      // holidayID → holiday doc
        const coveredEmpIDs = new Map()     // holidayID → Set<employeeID>
        for (const emp of employees) {
            const eid = emp._id.toString()
            for (const h of holidayIndex.listFor(emp._id)) {
                const hid = h._id.toString()
                if (!holidaysByID.has(hid)) holidaysByID.set(hid, h)
                if (!coveredEmpIDs.has(hid)) coveredEmpIDs.set(hid, new Set())
                coveredEmpIDs.get(hid).add(eid)
            }
        }
        const holidays = [...holidaysByID.values()].sort((a, b) => new Date(a.date) - new Date(b.date))

        if (!holidays.length) {
            return res.status(200).json({
                success: true, data: [], meta: { year: y, totalHolidays: 0, mandatoryCount: 0, optionalCount: 0 },
            });
        }

        // Batch: one query for attendance on any holiday date (date range covers full year)
        const allAttendance = await Attendance.find({
            organizationID: { $in: orgIDs },
            date: { $gte: yearStart, $lte: yearEnd },
            "logs.0": { $exists: true },
        }).select("employee date").lean();

        // Group attendance by date string
        const attByDate = new Map();
        for (const att of allAttendance) {
            const eid  = att.employee?.toString();
            if (!empIdSet.has(eid)) continue;
            const dKey = new Date(att.date).toISOString().slice(0, 10);
            if (!attByDate.has(dKey)) attByDate.set(dKey, new Set());
            attByDate.get(dKey).add(eid);
        }

        // Which org's name to show — the holiday's own org when set, else the calendar
        // that carries it (an org-default-path holiday keeps its own organizationID).
        const { Organization: OrgModel } = await import("../models/Organization.model.js");
        const holidayOrgIDs = [...new Set(holidays.map(h => h.organizationID?.toString()).filter(Boolean))];
        const holidayOrgDocs = holidayOrgIDs.length
            ? await OrgModel.find({ _id: { $in: holidayOrgIDs } }).select("name").lean()
            : [];
        const holidayOrgNames = new Map(holidayOrgDocs.map(o => [o._id.toString(), o.name || ""]));

        const rows = holidays.map(h => {
            const dKey    = new Date(h.date).toISOString().slice(0, 10);
            const hOrgId  = h.organizationID?.toString();
            // Employees who actually resolve to this holiday — a department calendar's
            // holiday covers only that department, not the whole org tree. Falls back to
            // every requested-scope employee for a holiday nobody currently resolves to
            // (e.g. a calendar with no assignments left after a reorg) rather than 0/0.
            const covered = coveredEmpIDs.get(h._id.toString()) || empIdSet;
            const totalActive = covered.size;

            // Only staff this holiday actually applies to count as having worked it.
            let workedCount = 0;
            for (const eid of (attByDate.get(dKey) || [])) if (covered.has(eid)) workedCount += 1;
            const availed = Math.max(0, totalActive - workedCount);

            return {
                _id:          h._id,
                name:         h.name,
                date:         h.date,
                isOptional:   h.isOptional,
                description:  h.description || "",
                organizationName: holidayOrgNames.get(hOrgId) || "",
                totalActive,
                workedCount,
                availedCount: availed,
                utilizationPct: totalActive > 0 ? Math.round((availed / totalActive) * 100) : 0,
            };
        });

        // Same holiday name declared by several sibling companies → distinct rows.
        const data = disambiguateBuckets(rows);

        const mandatoryCount = holidays.filter(h => !h.isOptional).length;
        const optionalCount  = holidays.filter(h =>  h.isOptional).length;

        logAction(req, "READ", "Report", null, "HolidayUtilization", null, null,
            `Holiday utilization — ${y}, ${orgIDs.length} org(s), ${holidays.length} holidays`);

        return res.status(200).json({
            success: true,
            data,
            // totalActive here is headcount across the whole requested scope (for the
            // "Active Employees" summary card) — NOT the denominator used per-holiday
            // above, which is scoped to that holiday's own org + descendants.
            meta: { year: y, totalHolidays: holidays.length, mandatoryCount, optionalCount, totalActive: employees.length },
        });
    } catch (err) {
        console.error("[HRReports/holiday-utilization]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 9. WFH vs OFFICE RATIO
//    GET /api/v1/hr-reports/wfh-office-ratio
//    Query: month (1-12), year, organizationID?, departmentID?
//
//    Counts remote days (Approved WFH/OD) vs present days from Attendance.
//    DB round-trips: 1 resolve + Promise.all([employees, attendance, wfhRequests]) = 2 total
// ─────────────────────────────────────────────────────────────────────────────
export const HandleWFHOfficeRatio = async (req, res) => {
    try {
        const { month, year, organizationID, departmentID } = req.query;
        const { m, y, error: monthYearError } = parseMonthYear(month, year);
        if (monthYearError) return res.status(400).json({ success: false, message: monthYearError });

        const { orgIDs, error } = await resolveOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const startDate = new Date(Date.UTC(y, m - 1, 1));
        const endDate   = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));

        const empQuery = { organizationID: { $in: orgIDs }, status: "Active" };
        await applyDeptFilter(empQuery, departmentID);

        const [employees, attendanceRecs, wfhRequests] = await Promise.all([
            Employee.find(empQuery)
                .populate("department", "name")
                .populate("designation", "name")
                .populate("organizationID", "name") // row must name its own company under a group org
                .select("firstname lastname empCode department designation organizationID")
                .lean(),

            Attendance.find({
                organizationID: { $in: orgIDs },
                date: { $gte: startDate, $lte: endDate },
                "logs.0": { $exists: true },
            })
                .select("employee date")
                .lean(),

            WFHODRequest.find({
                organizationID: { $in: orgIDs },
                status: "Approved",
                date:   { $gte: startDate, $lte: endDate },
            })
                .select("employee requestType")
                .lean(),
        ]);
        await fillDeputedHostFields(employees);

        const empIdSet = new Set(employees.map(e => e._id.toString()));

        // Count present days per employee
        const presentMap = new Map();
        for (const att of attendanceRecs) {
            const eid = att.employee?.toString();
            if (!empIdSet.has(eid)) continue;
            presentMap.set(eid, (presentMap.get(eid) || 0) + 1);
        }

        // Count WFH/OD days per employee
        const remoteMap = new Map();
        for (const r of wfhRequests) {
            const eid = r.employee?.toString();
            if (!empIdSet.has(eid)) continue;
            if (!remoteMap.has(eid)) remoteMap.set(eid, { wfh: 0, od: 0 });
            if (r.requestType === "WFH") remoteMap.get(eid).wfh++;
            else if (r.requestType === "OD") remoteMap.get(eid).od++;
        }

        const data = employees.map(emp => {
            const eid       = emp._id.toString();
            const present   = presentMap.get(eid) || 0;
            const remote    = remoteMap.get(eid) || { wfh: 0, od: 0 };
            const remoteDays = remote.wfh + remote.od;
            const officeDays = Math.max(0, present - remoteDays);
            const remotePct  = present > 0 ? Math.round((remoteDays / present) * 100) : 0;
            return {
                employee: {
                    _id:         emp._id,
                    name:        `${emp.firstname}${emp.lastname ? " " + emp.lastname : ""}`,
                    empCode:     emp.empCode,
                    department:  emp.department,
                    designation: emp.designation,
                    organization: emp.organizationID?.name || "",
                },
                presentDays: present,
                wfhDays:     remote.wfh,
                odDays:      remote.od,
                remoteDays,
                officeDays,
                remotePct,
                officePct:   100 - remotePct,
            };
        });

        // Dept aggregation
        const deptMap = new Map();
        for (const row of data) {
            const dname = row.employee.department?.name || "Unassigned";
            if (!deptMap.has(dname)) deptMap.set(dname, { department: dname, totalPresent: 0, totalRemote: 0, totalOffice: 0, employees: 0 });
            const d = deptMap.get(dname);
            d.totalPresent += row.presentDays;
            d.totalRemote  += row.remoteDays;
            d.totalOffice  += row.officeDays;
            d.employees++;
        }

        logAction(req, "READ", "Report", null, "WFHOfficeRatio", null, null,
            `WFH/Office ratio — ${m}/${y}, ${orgIDs.length} org(s), ${data.length} employee(s)`);

        return res.status(200).json({
            success: true,
            data,
            meta: {
                month: m, year: y, totalEmployees: data.length,
                byDepartment: [...deptMap.values()],
                totals: data.reduce((a, r) => {
                    a.totalPresent += r.presentDays;
                    a.totalRemote  += r.remoteDays;
                    a.totalOffice  += r.officeDays;
                    return a;
                }, { totalPresent: 0, totalRemote: 0, totalOffice: 0 }),
            },
        });
    } catch (err) {
        console.error("[HRReports/wfh-office-ratio]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 10. REGULARIZATION REPORT
//     GET /api/v1/hr-reports/regularization-report
//     Query: month (YYYY-MM), organizationID?
//
//     DB round-trips: 1 resolve + Promise.all([employees, regularizations]) = 2 total
// ─────────────────────────────────────────────────────────────────────────────
export const HandleRegularizationReport = async (req, res) => {
    try {
        const { month, year, organizationID } = req.query;
        const { m, y, error: monthYearError } = parseMonthYear(month, year);
        if (monthYearError) return res.status(400).json({ success: false, message: monthYearError });
        const monthYear = `${y}-${String(m).padStart(2, "0")}`;

        const { orgIDs, error } = await resolveOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const [employees, requests] = await Promise.all([
            Employee.find({ organizationID: { $in: orgIDs }, status: "Active" })
                .populate("department", "name")
                .populate("designation", "name")
                .populate("organizationID", "name") // row must name its own company under a group org
                .select("firstname lastname empCode department designation organizationID")
                .lean(),

            RegularizationRequest.find({
                organizationID: { $in: orgIDs },
                monthYear,
            })
                .select("employeeID status requestType reason date createdAt")
                .lean(),
        ]);
        await fillDeputedHostFields(employees);

        const empMap    = new Map(employees.map(e => [e._id.toString(), e]));
        const empIdSet  = new Set(employees.map(e => e._id.toString()));

        // Aggregate per employee
        const empReqMap = new Map();
        const statusCounts = { Pending: 0, Approved: 0, Rejected: 0 };

        for (const r of requests) {
            const eid = r.employeeID?.toString();
            if (!empIdSet.has(eid)) continue;
            statusCounts[r.status] = (statusCounts[r.status] || 0) + 1;
            if (!empReqMap.has(eid)) empReqMap.set(eid, { pending: 0, approved: 0, rejected: 0, requests: [] });
            const e = empReqMap.get(eid);
            e[r.status.toLowerCase()]++;
            e.requests.push({ date: r.date, requestType: r.requestType, status: r.status, reason: r.reason });
        }

        const data = [...empReqMap.entries()].map(([eid, stats]) => {
            const emp = empMap.get(eid) || {};
            return {
                employee: {
                    _id:         eid,
                    name:        emp.firstname ? `${emp.firstname}${emp.lastname ? " " + emp.lastname : ""}` : "—",
                    empCode:     emp.empCode     || "—",
                    department:  emp.department,
                    designation: emp.designation,
                    organization: emp.organizationID?.name || "",
                },
                pending:  stats.pending,
                approved: stats.approved,
                rejected: stats.rejected,
                total:    stats.pending + stats.approved + stats.rejected,
                requests: stats.requests.sort((a, b) => new Date(a.date) - new Date(b.date)),
            };
        }).sort((a, b) => b.total - a.total);

        logAction(req, "READ", "Report", null, "RegularizationReport", null, null,
            `Regularization report — ${monthYear}, ${data.length} employee(s)`);

        return res.status(200).json({
            success: true,
            data,
            meta: {
                month: m, year: y, monthYear,
                totalRequests: requests.length,
                ...statusCounts,
                totalEmployeesWithRequests: data.length,
            },
        });
    } catch (err) {
        console.error("[HRReports/regularization-report]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 11. COMP-OFF BALANCE & UTILIZATION
//     GET /api/v1/hr-reports/compoff-report
//     Query: organizationID?, departmentID?
//
//     Shows comp-off earned (approved CompOffRequest) vs current balance.
//     DB round-trips: 1 resolve + Promise.all([employees, compOffRequests]) = 2 total
// ─────────────────────────────────────────────────────────────────────────────
export const HandleCompOffReport = async (req, res) => {
    try {
        const { month, year, organizationID, departmentID } = req.query;
        const { orgIDs, error } = await resolveOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        // Period scope (also used for Leave-side "redeemed" lookup)
        let periodStart = null, periodEnd = null;
        let reportTitle = "Comp-Off Balance";
        if (month || year) {
            // Both-or-neither: a lone month/year, or a garbage value, must 400 —
            // not silently fall back to the lifetime view as if no period had
            // been requested at all.
            const { m, y, error: monthYearError } = parseMonthYear(month, year);
            if (monthYearError) return res.status(400).json({ success: false, message: monthYearError });
            periodStart = new Date(Date.UTC(y, m - 1, 1));
            periodEnd   = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));
            reportTitle += ` — ${m}/${y}`;
        }

        const empQuery = { organizationID: { $in: orgIDs }, status: "Active" };
        await applyDeptFilter(empQuery, departmentID);

        // Identify comp-off leave types so we can sum approved comp-off Leave records
        const compOffLeaveTypes = await LeaveType.find({
            organizationID: { $in: orgIDs },
            isCompOff:      true,
        }).select("_id").lean();
        const compOffLeaveTypeIds = compOffLeaveTypes.map(lt => lt._id);

        // We need BOTH lifetime sums (for an accurate live balance — independent of
        // Employee.compOffBalance which can drift if the Leave/CompOffRequest hooks
        // miss an update) AND period-scoped sums for "this month" display.
        const lifetimeCRQuery = { organizationID: { $in: orgIDs }, status: "Approved" };
        const lifetimeLeaveQ  = compOffLeaveTypeIds.length
            ? { leaveType: { $in: compOffLeaveTypeIds }, status: "Approved" }
            : null;

        const periodCRQuery = periodStart
            ? { ...lifetimeCRQuery, workedDate: { $gte: periodStart, $lte: periodEnd } }
            : null;
        const periodLeaveQ = periodStart && lifetimeLeaveQ
            ? { ...lifetimeLeaveQ, startdate: { $gte: periodStart, $lte: periodEnd } }
            : null;

        const [employees, lifetimeCRs, lifetimeLeaves, periodCRs, periodLeaves] = await Promise.all([
            Employee.find(empQuery)
                .populate("department", "name")
                .populate("designation", "name")
                .populate("organizationID", "name") // row must name its own company under a group org
                .select("firstname lastname empCode department designation organizationID compOffBalance")
                .lean(),

            CompOffRequest.find(lifetimeCRQuery)
                .select("employee compOffDays workedDate dayType policyApplied expiryDate")
                .lean(),

            lifetimeLeaveQ
                ? Leave.find(lifetimeLeaveQ)
                    .select("employee startdate enddate isHalfDay totalDays")
                    .lean()
                : Promise.resolve([]),

            periodCRQuery
                ? CompOffRequest.find(periodCRQuery)
                    .select("employee compOffDays workedDate dayType policyApplied expiryDate")
                    .lean()
                : Promise.resolve(null),

            periodLeaveQ
                ? Leave.find(periodLeaveQ)
                    .select("employee startdate enddate isHalfDay totalDays")
                    .lean()
                : Promise.resolve(null),
        ]);
        await fillDeputedHostFields(employees);

        const empIdSet = new Set(employees.map(e => e._id.toString()));

        // Derive Leave-record days the same way SalaryCalculation does:
        // prefer totalDays, else half-day shortcut, else inclusive date diff.
        const leaveDays = l =>
            (typeof l.totalDays === "number" && l.totalDays > 0)
                ? l.totalDays
                : (l.isHalfDay ? 0.5 :
                    Math.max(0, Math.round((new Date(l.enddate) - new Date(l.startdate)) / 86400000) + 1));

        // Lifetime sums per employee — used to compute live balance independent of
        // the snapshot field on Employee (which may be stale).
        const lifetimeEarnedMap = new Map();
        for (const r of lifetimeCRs) {
            const eid = r.employee?.toString();
            if (!empIdSet.has(eid)) continue;
            lifetimeEarnedMap.set(eid, (lifetimeEarnedMap.get(eid) || 0) + (r.compOffDays || 0));
        }
        const lifetimeRedeemedMap = new Map();
        for (const l of lifetimeLeaves) {
            const eid = l.employee?.toString();
            if (!empIdSet.has(eid)) continue;
            lifetimeRedeemedMap.set(eid, (lifetimeRedeemedMap.get(eid) || 0) + leaveDays(l));
        }

        // Period-scoped sums — what gets displayed as "earned/redeemed" when a
        // month is selected. Without a period, these reduce to the lifetime sums.
        const earnedMap = new Map();
        const sourceCRs = periodCRs ?? lifetimeCRs;
        for (const r of sourceCRs) {
            const eid = r.employee?.toString();
            if (!empIdSet.has(eid)) continue;
            if (!earnedMap.has(eid)) earnedMap.set(eid, { earned: 0, requests: [] });
            const e = earnedMap.get(eid);
            e.earned += r.compOffDays || 0;
            e.requests.push({ date: r.workedDate, days: r.compOffDays, dayType: r.dayType, expiryDate: r.expiryDate });
        }
        const redeemedMap = new Map();
        const sourceLeaves = periodLeaves ?? lifetimeLeaves;
        for (const l of sourceLeaves) {
            const eid = l.employee?.toString();
            if (!empIdSet.has(eid)) continue;
            redeemedMap.set(eid, (redeemedMap.get(eid) || 0) + leaveDays(l));
        }

        const data = employees.map(emp => {
            const eid             = emp._id.toString();
            const stats           = earnedMap.get(eid) || { earned: 0, requests: [] };
            const redeemed        = redeemedMap.get(eid) || 0;
            const lifetimeEarned  = lifetimeEarnedMap.get(eid) || 0;
            const lifetimeRedeemed = lifetimeRedeemedMap.get(eid) || 0;
            // Derive live balance from the source-of-truth tables. We expose the
            // Employee.compOffBalance snapshot separately so HR can spot drift
            // (snapshot ≠ derived ⇒ a hook somewhere missed an update).
            const derivedBalance = Math.max(0, lifetimeEarned - lifetimeRedeemed);
            return {
                employee: {
                    _id:         emp._id,
                    name:        `${emp.firstname}${emp.lastname ? " " + emp.lastname : ""}`,
                    empCode:     emp.empCode,
                    department:  emp.department,
                    designation: emp.designation,
                    organization: emp.organizationID?.name || "",
                },
                earned:           stats.earned,
                redeemed,
                balance:          derivedBalance,
                snapshotBalance:  emp.compOffBalance || 0,
                lifetimeEarned,
                lifetimeRedeemed,
                requests:         stats.requests,
            };
        }).filter(r => r.earned > 0 || r.balance > 0 || r.redeemed > 0 || r.lifetimeEarned > 0);

        const totals = data.reduce((a, r) => {
            a.totalEarned   += r.earned;
            a.totalRedeemed += r.redeemed;
            a.totalBalance  += r.balance;
            return a;
        }, { totalEarned: 0, totalRedeemed: 0, totalBalance: 0 });

        logAction(req, "READ", "Report", null, "CompOffReport", null, null,
            `CompOff report — ${orgIDs.length} org(s), ${data.length} employee(s)`);

        return res.status(200).json({
            success: true,
            data,
            meta: { totalEmployees: data.length, ...totals },
        });
    } catch (err) {
        console.error("[HRReports/compoff-report]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 12. LEAVE UTILIZATION REPORT
//     GET /api/v1/hr-reports/leave-utilization
//     Query: organizationID?, departmentID?
//
//     Shows taken/allocated % per leave type per employee.
//     Reuses leaveBalance embedded in Employee — no extra Leave collection join.
//     DB round-trips: 1 resolve + Promise.all([employees, leaveTypes]) = 2 total
// ─────────────────────────────────────────────────────────────────────────────
export const HandleLeaveUtilizationReport = async (req, res) => {
    try {
        const { month, year, organizationID, departmentID } = req.query;

        // Both month and year are OPTIONAL here (three modes below), but a
        // value that IS supplied must still be a real month/year — otherwise
        // it was previously dropped silently and the report fell back to
        // "today's leave year" as if nothing had been asked for at all.
        let parsedYear = null;
        if (year !== undefined && year !== null && year !== "") {
            const { y: py, error: yearError } = parseYear(year);
            if (yearError) return res.status(400).json({ success: false, message: yearError });
            parsedYear = py;
        }
        let parsedMonth = null;
        if (month !== undefined && month !== null && month !== "") {
            const mo = Number(month);
            if (!Number.isInteger(mo) || mo < 1 || mo > 12)
                return res.status(400).json({ success: false, message: "month must be an integer between 1 and 12" });
            parsedMonth = mo;
        }

        const { orgIDs, error } = await resolveOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const empQuery = { organizationID: { $in: orgIDs }, status: "Active" };
        await applyDeptFilter(empQuery, departmentID);

        const { Organization }       = await import("../models/Organization.model.js");
        const { getLeaveYearWindow } = await import("../utils/fiscalYear.js");

        const [employees, leaveTypes, orgDocs] = await Promise.all([
            Employee.find(empQuery)
                .populate("department", "name")
                .populate("designation", "name")
                .populate("organizationID", "name")
                .populate("leaveBalance.leaveType", "name isPaid")
                // gender/maritalStatus/leavePlanID feed the eligibility gates in
                // buildEligibleLeaveTypeResolver — without them every employee
                // silently qualifies for every type.
                .select("firstname lastname empCode department designation organizationID leaveBalance joiningDate gender maritalStatus leavePlanID")
                .lean(),

            LeaveType.find({ organizationID: { $in: orgIDs }, isActive: true })
                .lean(),

            Organization.find({ _id: { $in: orgIDs } }).select("leaveYearStart name").lean(),
        ]);
        await fillDeputedHostFields(employees);

        const orgNameMap = new Map(orgDocs.map(o => [o._id.toString(), o.name || ""]));

        // Per-org window. Three modes drive the reference date:
        //   1. month + year supplied  → monthly mode (per-month slice, see below).
        //   2. year only (no month)   → "Annual / Leave Year" mode — frontend's
        //      Period toggle sends just year. Use July 1 of selected year as
        //      reference so the resolved window unambiguously falls inside
        //      both calendar-year and April-March orgs' year buckets.
        //   3. neither                → current leave-year (today as reference).
        const _now = new Date();
        const annualRefDate = (parsedYear && !parsedMonth)
            ? new Date(Date.UTC(parsedYear, 6, 1)) // Jul 1 of selected year
            : _now;
        const orgWindowMap = new Map();
        for (const o of orgDocs) orgWindowMap.set(o._id.toString(), getLeaveYearWindow(o.leaveYearStart, annualRefDate));

        let monthFilter = null;
        if (parsedMonth && parsedYear) {
            monthFilter = {
                start: new Date(Date.UTC(parsedYear, parsedMonth - 1, 1)),
                end:   new Date(Date.UTC(parsedYear, parsedMonth, 0, 23, 59, 59, 999)),
            };
        }

        // Bound the Mongo query by the widest applicable window
        let qStart = null, qEnd = null;
        if (monthFilter) {
            qStart = monthFilter.start;
            qEnd   = monthFilter.end;
        } else {
            for (const w of orgWindowMap.values()) {
                if (!qStart || w.start < qStart) qStart = w.start;
                if (!qEnd   || w.end   > qEnd)   qEnd   = w.end;
            }
        }

        const empObjIds = employees.map(e => e._id);
        // Superset at DB (status added to select); re-filtered per employee's org (leaveApprovalMode) below.
        const leaves = qStart
            ? await Leave.find({
                employee: { $in: empObjIds },
                status:   { $in: ON_LEAVE_STATUSES },
                startdate: { $gte: qStart, $lte: qEnd },
            }).select("employee leaveType startdate enddate isHalfDay totalDays status organizationID").lean()
            : [];

        // Per-employee window (their org's config or the global month filter)
        const empOrgMap = new Map(
            employees.map(e => [e._id.toString(), (e.organizationID?._id || e.organizationID)?.toString()])
        );
        // Hierarchy-aware per-EMPLOYEE leaveApprovalMode resolver (group config cascades to
        // children; a deputed employee resolves through `leavePolicyOrgID`, not their home org).
        const onLeaveStatusesFor = await buildOnLeaveStatusResolverForEmployees(employees);

        const systemTakenMap = new Map(); // key: `${eid}|${ltid}` → days
        for (const l of leaves) {
            const eid  = l.employee?.toString();
            const ltid = l.leaveType?.toString();
            if (!eid || !ltid) continue;
            if (!onLeaveStatusesFor(eid).includes(l.status)) continue;
            const window = monthFilter || orgWindowMap.get(empOrgMap.get(eid));
            if (!window) continue;
            if (l.startdate < window.start || l.startdate > window.end) continue;
            // Prefer stored totalDays — fallback for older Leave records that
            // lacked the field (cause of the "0 days taken" bug).
            const days = (typeof l.totalDays === "number" && l.totalDays > 0)
                ? l.totalDays
                : calculateLeaveDays(l.startdate, l.enddate, l.isHalfDay);
            const key = `${eid}|${ltid}`;
            systemTakenMap.set(key, (systemTakenMap.get(key) || 0) + days);
        }

        // Same narrowing as the Leave Balance report. Mapping the FULL leaveTypes
        // list here handed every employee each sibling org's types, and an absent
        // balance entry still yields the type's full maxDays from getEffectiveGrant
        // — so allocations, and every utilization % built on them, were inflated.
        const resolveEligible = await buildEligibleLeaveTypeResolver(employees, leaveTypes, annualRefDate);

        const data = employees.map(emp => {
            const { eligible, planOverrides } = resolveEligible(emp);

            const balanceMap = new Map(
                (emp.leaveBalance || []).map(lb => [lb.leaveType?._id?.toString() ?? lb.leaveType?.toString(), lb])
            );

            const leaveBreakdown = eligible.map(lt => {
                const ltid     = lt._id.toString();
                const entry    = balanceMap.get(ltid);
                const opening  = entry?.openingBalance ?? 0;
                const encashed = entry?.encashedDays   ?? 0;
                const manualTaken  = entry?.taken      ?? 0;
                const systemTaken  = systemTakenMap.get(`${emp._id.toString()}|${ltid}`) || 0;
                const planOverride = planOverrides.get(ltid) || null;
                const grant     = getEffectiveGrant(lt, entry, emp, { planOverride });
                const allocated = opening + grant;
                const taken     = manualTaken + systemTaken;
                const remaining = Math.max(0, allocated - taken - encashed);
                const usedPct   = allocated > 0 ? Math.round((taken / allocated) * 100) : 0;
                return {
                    leaveTypeID:   lt._id,
                    leaveTypeName: lt.name,
                    isPaid:        lt.isPaid ?? false,
                    allocated:     round2(allocated),
                    taken:         round2(taken),
                    remaining:     round2(remaining),
                    usedPct,
                };
            });

            const totalAllocated = round2(leaveBreakdown.reduce((s, l) => s + l.allocated, 0));
            const totalTaken     = round2(leaveBreakdown.reduce((s, l) => s + l.taken,     0));
            const overallPct     = totalAllocated > 0 ? Math.round((totalTaken / totalAllocated) * 100) : 0;

            return {
                employee: {
                    _id:          emp._id,
                    name:         `${emp.firstname}${emp.lastname ? " " + emp.lastname : ""}`,
                    empCode:      emp.empCode,
                    department:   emp.department,
                    designation:  emp.designation,
                    organization: emp.organizationID?.name || "",
                },
                leaveBreakdown,
                summary: { totalAllocated, totalTaken, totalRemaining: round2(totalAllocated - totalTaken), overallPct },
            };
        });

        logAction(req, "READ", "Report", null, "LeaveUtilization", null, null,
            `Leave utilization — ${orgIDs.length} org(s), ${data.length} employee(s)`);

        return res.status(200).json({
            success: true,
            data,
            meta: { leaveTypes: buildLeaveTypeMeta(data, leaveTypes, orgNameMap), totalEmployees: data.length },
        });
    } catch (err) {
        console.error("[HRReports/leave-utilization]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 13. LEAVE TREND ANALYSIS
//     GET /api/v1/hr-reports/leave-trend
//     Query: year, organizationID?
//
//     Groups approved leaves by month to show seasonal patterns.
//     DB round-trips: 1 resolve + 1 aggregation = 2 total
// ─────────────────────────────────────────────────────────────────────────────
export const HandleLeaveTrend = async (req, res) => {
    try {
        const { year, organizationID } = req.query;
        const { y, error: yearError } = parseYear(year);
        if (yearError) return res.status(400).json({ success: false, message: yearError });

        const { orgIDs, error } = await resolveOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const yearStart    = new Date(Date.UTC(y, 0, 1));
        const yearEnd      = new Date(Date.UTC(y, 11, 31, 23, 59, 59, 999));
        // Per-org-correct status match (each org matched with its own leaveApprovalMode set,
        // hierarchy-aware). Replaces the flat `organizationID:{$in}, status:"Approved"`.
        const trendStatusMatch = await buildLeaveStatusMatch(orgIDs);

        const [trendResult, topLeaveTypes] = await Promise.all([
            Leave.aggregate([
                {
                    $match: {
                        ...trendStatusMatch,
                        startdate: { $gte: yearStart, $lte: yearEnd },
                    },
                },
                {
                    $group: {
                        _id: { month: { $month: "$startdate" }, leaveType: "$leaveType" },
                        count: { $sum: 1 },
                    },
                },
                { $sort: { "_id.month": 1 } },
                {
                    $group: {
                        _id: "$_id.month",
                        totalLeaves: { $sum: "$count" },
                        byType: { $push: { leaveType: "$_id.leaveType", count: "$count" } },
                    },
                },
                { $sort: { _id: 1 } },
            ]),

            Leave.aggregate([
                {
                    $match: {
                        ...trendStatusMatch,
                        startdate: { $gte: yearStart, $lte: yearEnd },
                    },
                },
                { $group: { _id: "$leaveType", count: { $sum: 1 } } },
                { $sort: { count: -1 } },
                { $limit: 5 },
                {
                    $lookup: {
                        from: "leavetypes",
                        localField: "_id", foreignField: "_id",
                        as: "lt",
                    },
                },
                { $unwind: { path: "$lt", preserveNullAndEmptyArrays: true } },
                {
                    $lookup: {
                        from: "organizations",
                        localField: "lt.organizationID", foreignField: "_id",
                        as: "ltOrg",
                    },
                },
                { $unwind: { path: "$ltOrg", preserveNullAndEmptyArrays: true } },
                {
                    $project: {
                        _id: 0,
                        name:  { $ifNull: ["$lt.name", "Unknown"] },
                        organizationName: { $ifNull: ["$ltOrg.name", ""] },
                        count: 1,
                    },
                },
            ]),
        ]);

        // Leave type names for the monthly breakdown. Selected WITH the owning org —
        // a group tenant's top-5 came back as three separate rows all reading
        // "Casual Leave", which is four different companies' types, not one.
        const leaveTypeIds = [...new Set(trendResult.flatMap(r => r.byType.map(b => b.leaveType?.toString())))];
        const leaveTypes = await LeaveType.find({ _id: { $in: leaveTypeIds } })
            .populate("organizationID", "name")
            .select("name organizationID")
            .lean();
        const ltNameCounts = leaveTypes.reduce((a, lt) => a.set(lt.name, (a.get(lt.name) || 0) + 1), new Map());
        const ltMap = new Map(leaveTypes.map(lt => [
            lt._id.toString(),
            ltNameCounts.get(lt.name) > 1 && lt.organizationID?.name
                ? `${lt.name} (${lt.organizationID.name})`
                : lt.name,
        ]));

        const MONTH_NAMES = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];

        // Ensure all 12 months are represented
        const trendMap = new Map(trendResult.map(r => [r._id, r]));
        const trend = Array.from({ length: 12 }, (_, i) => {
            const monthNum = i + 1;
            const entry    = trendMap.get(monthNum);
            return {
                month:      monthNum,
                monthName:  MONTH_NAMES[i],
                totalLeaves: entry?.totalLeaves || 0,
                byType:     (entry?.byType || []).map(b => ({
                    leaveType: ltMap.get(b.leaveType?.toString()) || "Unknown",
                    count: b.count,
                })),
            };
        });

        const peakMonth = trend.reduce((a, b) => b.totalLeaves > a.totalLeaves ? b : a, trend[0]);

        logAction(req, "READ", "Report", null, "LeaveTrend", null, null,
            `Leave trend — ${y}, ${orgIDs.length} org(s)`);

        return res.status(200).json({
            success: true,
            data: trend,
            meta: {
                year: y,
                totalLeaves:  trend.reduce((s, m) => s + m.totalLeaves, 0),
                peakMonth:    peakMonth.monthName,
                topLeaveTypes: disambiguateBuckets(topLeaveTypes),
            },
        });
    } catch (err) {
        console.error("[HRReports/leave-trend]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 14. LOP (Leave Without Pay) ANALYSIS
//     GET /api/v1/hr-reports/lop-analysis
//     Query: month (1-12), year, organizationID?, departmentID?
//
//     Shows employees with LOP days in payroll — pulled from SalaryCalculation.
//     DB round-trips: 1 resolve + Promise.all([employees, salaryCalcs]) = 2 total
// ─────────────────────────────────────────────────────────────────────────────
export const HandleLOPAnalysis = async (req, res) => {
    try {
        const { month, year, organizationID, departmentID } = req.query;
        const { m, y, error: monthYearError } = parseMonthYear(month, year);
        if (monthYearError) return res.status(400).json({ success: false, message: monthYearError });

        const { orgIDs, error } = await resolveOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        // Deputation: payroll runs under the paying org while the employee's home
        // organizationID can sit outside `orgIDs` (mirrors HandleSalaryRegister
        // above). Fetching employees by the SAME org filter used for
        // SalaryCalculation silently dropped deputed employees out of empMap —
        // confirmed against live data (deputed employees with real LOP days
        // whose paying org differs from their home org). Their LOP days still
        // landed in the totals, but the row rendered with name/department "—",
        // and a departmentID filter below dropped the row entirely because `did`
        // came back undefined. Scope on SalaryCalculation (which IS in scope)
        // and resolve employees by id instead.
        const salaryCalcs = await SalaryCalculation.find({
            month: m, year: y,
            organizationID: { $in: orgIDs },
            lopDays: { $gt: 0 },
        })
            .select("employee lopDays latePenaltyDeduction totalDeductions finalPayableSalary grossSalary attendanceExempt")
            .lean();

        const empIds = [...new Set(salaryCalcs.map(c => c.employee?.toString()).filter(Boolean))];
        const employees = await Employee.find({ _id: { $in: empIds } })
            .populate("department", "name")
            .populate("designation", "name")
            .populate("organizationID", "name") // row must name its own company under a group org
            .select("firstname lastname empCode department designation organizationID")
            .lean();
        await fillDeputedHostFields(employees);

        const empMap = new Map(employees.map(e => [e._id.toString(), e]));
        let filteredCalcs = salaryCalcs;
        if (departmentID) {
            const deptScope = new Set(await getDepartmentDescendantIds(departmentID));
            filteredCalcs = salaryCalcs.filter(sc => {
                const emp = empMap.get(sc.employee?.toString());
                const did = emp?.department?._id?.toString() || emp?.department?.toString();
                return did && deptScope.has(did);
            });
        }

        const data = filteredCalcs.map(sc => {
            const emp = empMap.get(sc.employee?.toString()) || {};
            return {
                employee: {
                    _id:         sc.employee,
                    name:        emp.firstname ? `${emp.firstname}${emp.lastname ? " " + emp.lastname : ""}` : "—",
                    empCode:     emp.empCode     || "—",
                    department:  emp.department,
                    designation: emp.designation,
                    organization: emp.organizationID?.name || "",
                },
                lopDays:        sc.lopDays              || 0,
                // An exempt employee reaching this report did NOT fail to punch — their
                // LOP can only be approved Leave Without Pay. Flagged so the reader does
                // not chase an owner over an attendance problem that does not exist.
                attendanceExempt: sc.attendanceExempt === true,
                grossSalary:    sc.grossSalary           || 0,
                totalDeductions: sc.totalDeductions      || 0,
                finalPayableSalary: sc.finalPayableSalary || 0,
            };
        }).sort((a, b) => b.lopDays - a.lopDays);

        const totals = data.reduce((a, r) => { a.totalLOPDays += r.lopDays; return a; }, { totalLOPDays: 0 });

        logAction(req, "READ", "Report", null, "LOPAnalysis", null, null,
            `LOP analysis — ${m}/${y}, ${data.length} employee(s)`);

        return res.status(200).json({
            success: true,
            data,
            meta: { month: m, year: y, totalRecords: data.length, ...totals },
        });
    } catch (err) {
        console.error("[HRReports/lop-analysis]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 15. PENDING LEAVE AGING
//     GET /api/v1/hr-reports/pending-leave-aging
//     Query: organizationID?, minAgeDays (default 0)
//
//     Shows all pending leave requests with age (days since submitted).
//     DB round-trips: 1 resolve + Promise.all([pendingLeaves]) = 2 total
// ─────────────────────────────────────────────────────────────────────────────
export const HandlePendingLeaveAging = async (req, res) => {
    try {
        const { organizationID, minAgeDays = "0" } = req.query;
        const { orgIDs, error } = await resolveOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const minAge = parseInt(minAgeDays, 10) || 0;
        const now    = new Date();

        const pendingLeaves = await Leave.find({
            organizationID: { $in: orgIDs },
            status: "Pending",
        })
            .populate({
                path: "employee",
                select: "firstname lastname empCode department designation organizationID",
                populate: [
                    { path: "department",  select: "name" },
                    { path: "designation", select: "name" },
                    { path: "organizationID", select: "name" }, // row must name its own company
                ],
            })
            .populate("leaveType", "name isPaid")
            .select("employee leaveType startdate enddate durationType isHalfDay reason createdAt")
            .sort({ createdAt: 1 })
            .lean();

        const data = pendingLeaves
            .map(l => {
                const ageDays = Math.floor((now - new Date(l.createdAt)) / (1000 * 60 * 60 * 24));
                return {
                    _id:    l._id,
                    employee: {
                        _id:         l.employee?._id,
                        name:        l.employee ? `${l.employee.firstname}${l.employee.lastname ? " " + l.employee.lastname : ""}` : "—",
                        empCode:     l.employee?.empCode || "—",
                        department:  l.employee?.department,
                        designation: l.employee?.designation,
                        organization: l.employee?.organizationID?.name || "",
                    },
                    leaveType:    l.leaveType,
                    startdate:    l.startdate,
                    enddate:      l.enddate,
                    durationType: l.durationType,
                    isHalfDay:    l.isHalfDay,
                    reason:       l.reason,
                    submittedAt:  l.createdAt,
                    ageDays,
                    ageBucket: ageDays <= 1 ? "0-1 days" : ageDays <= 3 ? "2-3 days" : ageDays <= 7 ? "4-7 days" : "> 7 days",
                };
            })
            .filter(r => r.ageDays >= minAge)
            .sort((a, b) => b.ageDays - a.ageDays);

        const ageBuckets = data.reduce((a, r) => {
            a[r.ageBucket] = (a[r.ageBucket] || 0) + 1;
            return a;
        }, {});

        logAction(req, "READ", "Report", null, "PendingLeaveAging", null, null,
            `Pending leave aging — ${data.length} pending request(s)`);

        return res.status(200).json({
            success: true,
            data,
            meta: { totalPending: data.length, ageBuckets, minAgeDays: minAge },
        });
    } catch (err) {
        console.error("[HRReports/pending-leave-aging]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 16. LEAVE ENCASHMENT REPORT
//     GET /api/v1/hr-reports/leave-encashment
//     Query: month (1-12), year, organizationID?
//
//     Pulls encashment amounts from SalaryCalculation.adjustments (type=Earning)
//     where name includes "encash" — added during salary revision.
//     DB round-trips: 1 resolve + Promise.all([employees, salaryCalcs]) = 2 total
// ─────────────────────────────────────────────────────────────────────────────
export const HandleLeaveEncashmentReport = async (req, res) => {
    try {
        const { month, year, organizationID } = req.query;
        const { m, y, error: monthYearError } = parseMonthYear(month, year);
        if (monthYearError) return res.status(400).json({ success: false, message: monthYearError });

        const { orgIDs, error } = await resolveOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        // Deputation: payroll runs under the paying org while the employee's home
        // organizationID can sit outside `orgIDs` (mirrors HandleSalaryRegister
        // above). Fetching employees by the SAME org filter used for
        // SalaryCalculation silently dropped deputed employees out of empMap —
        // their encashment amount still landed in the totals, but the row
        // rendered with name/department "—". Scope on SalaryCalculation (which
        // IS in scope) and resolve employees by id instead.
        const salaryCalcs = await SalaryCalculation.find({
            month: m, year: y,
            organizationID: { $in: orgIDs },
        })
            .select("employee adjustments salarySetsBreakdown")
            .lean();

        const empIds = [...new Set(salaryCalcs.map(c => c.employee?.toString()).filter(Boolean))];
        const employees = await Employee.find({ _id: { $in: empIds } })
            .populate("department", "name")
            .populate("designation", "name")
            .populate("organizationID", "name") // row must name its own company under a group org
            .select("firstname lastname empCode department designation organizationID")
            .lean();
        await fillDeputedHostFields(employees);

        const empMap = new Map(employees.map(e => [e._id.toString(), e]));

        const data = salaryCalcs
            .map(sc => {
                const encashItems = (sc.adjustments || [])
                    .filter(a => a.type === "Earning" && /encash/i.test(a.name));
                const encashFromBreakdown = (sc.salarySetsBreakdown || [])
                    .filter(s => /encash/i.test(s.name));
                const allItems  = [...encashItems, ...encashFromBreakdown];
                const totalAmt  = allItems.reduce((s, a) => s + (a.amount || 0), 0);
                if (totalAmt === 0) return null;

                const emp = empMap.get(sc.employee?.toString()) || {};
                return {
                    employee: {
                        _id:         sc.employee,
                        name:        emp.firstname ? `${emp.firstname}${emp.lastname ? " " + emp.lastname : ""}` : "—",
                        empCode:     emp.empCode     || "—",
                        department:  emp.department,
                        designation: emp.designation,
                        organization: emp.organizationID?.name || "",
                    },
                    encashmentAmount: totalAmt,
                    breakdown: allItems.map(a => ({ name: a.name, amount: a.amount })),
                };
            })
            .filter(Boolean);

        const totalEncashment = data.reduce((s, r) => s + r.encashmentAmount, 0);

        logAction(req, "READ", "Report", null, "LeaveEncashment", null, null,
            `Leave encashment — ${m}/${y}, ${data.length} record(s), total ₹${totalEncashment}`);

        return res.status(200).json({
            success: true,
            data,
            meta: { month: m, year: y, totalRecords: data.length, totalEncashment },
        });
    } catch (err) {
        console.error("[HRReports/leave-encashment]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 17. PAYROLL MONTH-ON-MONTH COMPARISON
//    GET /api/v1/hr-reports/payroll-mom
//    Query: month (1-12), year, organizationID?
//
//    Compares total company payout for the selected month against the
//    previous month and explains the delta — new joiners, exits, salary
//    revisions, arrears, incentives, attendance/LOP swings — bucketed so the
//    buckets sum exactly to the total delta (each employee's delta is
//    attributed to exactly one driver, picked by priority). Also returns a
//    trailing 6-month payout trend (org total) AND a per-employee monthly
//    payout grid for the same 6 months, both sourced off one query.
//
//    DB round-trips: 1 resolve + 1 salaryCalcs (6-month window) + 1 employees = 3 total
// ─────────────────────────────────────────────────────────────────────────────
const PAYROLL_MOM_REASON_LABELS = {
    newJoiner:     "New Joiner",
    resumed:       "Resumed / First Payroll Run",
    exit:          "Exit",
    notProcessed:  "Not Yet Processed",
    revision:      "Salary Revised",
    arrears:       "Arrears Paid",
    incentive:     "Incentive / Bonus",
    attendance:    "Attendance (LOP) Change",
    manual:        "Manual Adjustment",
    other:         "Other Adjustment",
    noChange:      "No Change",
};
const PAYROLL_MOM_DRIVER_ORDER = [
    "newJoiner", "exit", "resumed", "notProcessed",
    "revision", "arrears", "incentive", "attendance", "manual", "other", "noChange",
];

export const HandlePayrollMoMReport = async (req, res) => {
    try {
        const { month, year, organizationID } = req.query;
        const { m, y, error: monthYearError } = parseMonthYear(month, year);
        if (monthYearError) return res.status(400).json({ success: false, message: monthYearError });

        const { orgIDs, error } = await resolveOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const pm = m === 1 ? 12 : m - 1;
        const py = m === 1 ? y - 1 : y;

        // Trailing 6-month window (oldest → newest, current month last) — drives
        // the trend chart AND the per-employee monthly grid off one query.
        const TREND_MONTHS = 6;
        const pairs = [];
        { let tm = m, ty = y;
            for (let i = 0; i < TREND_MONTHS; i++) {
                pairs.push({ month: tm, year: ty });
                tm -= 1;
                if (tm < 1) { tm = 12; ty -= 1; }
            }
        }
        pairs.reverse();

        const calcs = await SalaryCalculation.find({
            organizationID: { $in: orgIDs },
            $or: pairs,
        })
            .select([
                "employee organizationID month year",
                "finalPayableSalary netPay",
                "arrearAmount incentiveAmount manualAdjustmentAmount",
                "lopDays absentDays isRevised",
            ].join(" "))
            .lean();

        const empIds = [...new Set(calcs.map(c => c.employee?.toString()).filter(Boolean))];
        const employees = await Employee.find({ _id: { $in: empIds } })
            .populate("department", "name")
            .populate("organizationID", "name")
            .select("firstname lastname empCode department organizationID status separationStatus joiningDate")
            .lean();
        await fillDeputedHostFields(employees);
        const empMap = new Map(employees.map(e => [e._id.toString(), e]));

        // employeeId → Map("month-year" → calc), spans the full 6-month window
        const byEmp = new Map();
        for (const c of calcs) {
            const id = c.employee?.toString();
            if (!id) continue;
            if (!byEmp.has(id)) byEmp.set(id, new Map());
            byEmp.get(id).set(`${c.month}-${c.year}`, c);
        }
        const currKey = `${m}-${y}`, prevKey = `${pm}-${py}`;

        const startOfMonth = new Date(Date.UTC(y, m - 1, 1));
        const endOfMonth   = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));
        const EPS = 5; // ₹5 — rounding-level noise, not a real change

        const driverTotals = {};
        const bump = (key, amount) => {
            if (!driverTotals[key]) driverTotals[key] = { amount: 0, count: 0 };
            driverTotals[key].amount += amount;
            driverTotals[key].count  += 1;
        };

        const rows = [];
        for (const [id, monthsMap] of byEmp) {
            const emp  = empMap.get(id) || {};
            const curr = monthsMap.get(currKey);
            const prev = monthsMap.get(prevKey);
            // Rounded at the point of subtraction — two rupee amounts that each look
            // clean still differ by 0.000000001 in binary float, which surfaced in the
            // table as "₹-14,161.720000000001".
            const prevPay  = round2(prev?.finalPayableSalary ?? prev?.netPay ?? 0);
            const currPay  = round2(curr?.finalPayableSalary ?? curr?.netPay ?? 0);
            const delta    = round2(currPay - prevPay);
            const deltaPct = prevPay ? Number(((delta / prevPay) * 100).toFixed(1)) : null;

            let reasonKey;
            if (!prev && curr) {
                const joiningDate = emp.joiningDate ? new Date(emp.joiningDate) : null;
                reasonKey = (joiningDate && joiningDate >= startOfMonth && joiningDate <= endOfMonth)
                    ? "newJoiner" : "resumed";
            } else if (prev && !curr) {
                const isExited = (emp.status && emp.status !== "Active")
                    || (emp.separationStatus && emp.separationStatus !== "Active");
                reasonKey = isExited ? "exit" : "notProcessed";
            } else if (curr?.isRevised) {
                reasonKey = "revision";
            } else if ((curr?.arrearAmount || 0) !== (prev?.arrearAmount || 0)) {
                reasonKey = "arrears";
            } else if ((curr?.incentiveAmount || 0) !== (prev?.incentiveAmount || 0)) {
                reasonKey = "incentive";
            } else if ((curr?.lopDays || 0) !== (prev?.lopDays || 0) || (curr?.absentDays || 0) !== (prev?.absentDays || 0)) {
                reasonKey = "attendance";
            } else if ((curr?.manualAdjustmentAmount || 0) !== (prev?.manualAdjustmentAmount || 0)) {
                reasonKey = "manual";
            } else if (Math.abs(delta) < EPS) {
                reasonKey = "noChange";
            } else {
                reasonKey = "other";
            }
            bump(reasonKey, delta);

            const monthly = pairs.map(p => {
                const c = monthsMap.get(`${p.month}-${p.year}`);
                return c ? Math.round(c.finalPayableSalary ?? c.netPay ?? 0) : null;
            });

            rows.push({
                employee: {
                    _id: id,
                    name: emp.firstname ? `${emp.firstname}${emp.lastname ? " " + emp.lastname : ""}` : "—",
                    empCode: emp.empCode || "—",
                    department: emp.department || null,
                    organization: emp.organizationID?.name || "",
                },
                prevPay, currPay, delta, deltaPct,
                prevProcessed: !!prev, currProcessed: !!curr,
                reasonKey, reasonLabel: PAYROLL_MOM_REASON_LABELS[reasonKey],
                monthly,
            });
        }
        rows.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));

        const totals = rows.reduce((acc, r) => {
            acc.prevTotal += r.prevPay;
            acc.currTotal += r.currPay;
            if (r.prevProcessed) acc.prevCount += 1;
            if (r.currProcessed) acc.currCount += 1;
            return acc;
        }, { prevTotal: 0, currTotal: 0, prevCount: 0, currCount: 0 });
        totals.prevTotal = round2(totals.prevTotal);
        totals.currTotal = round2(totals.currTotal);
        const totalDelta    = round2(totals.currTotal - totals.prevTotal);
        const totalDeltaPct = totals.prevTotal ? Number(((totalDelta / totals.prevTotal) * 100).toFixed(1)) : null;

        const drivers = PAYROLL_MOM_DRIVER_ORDER
            .filter(k => driverTotals[k])
            .map(k => ({ key: k, label: PAYROLL_MOM_REASON_LABELS[k], amount: Math.round(driverTotals[k].amount), count: driverTotals[k].count }));

        // ── Trailing payout trend — same 6-month window, summed from the per-employee grid above ──
        const trend = pairs.map(p => {
            const key = `${p.month}-${p.year}`;
            let total = 0, count = 0;
            for (const monthsMap of byEmp.values()) {
                const c = monthsMap.get(key);
                if (c) { total += (c.finalPayableSalary ?? c.netPay ?? 0); count += 1; }
            }
            return { month: p.month, year: p.year, total: Math.round(total), count };
        });

        logAction(req, "READ", "Report", null, "PayrollMoM",
            null, null, `Payroll MoM — ${m}/${y} vs ${pm}/${py}, ${orgIDs.length} org(s), delta ₹${Math.round(totalDelta)}`);

        return res.status(200).json({
            success: true,
            data: rows,
            meta: {
                month: m, year: y,
                prevMonth: pm, prevYear: py,
                totals: { ...totals, delta: Math.round(totalDelta), deltaPct: totalDeltaPct },
                drivers,
                trend,
            },
        });
    } catch (err) {
        console.error("[HRReports/payroll-mom]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 18. COMPENSATION GROWTH — SALARY REVISION HISTORY
//    GET /api/v1/hr-reports/salary-revisions
//    Query: year (calendar year), organizationID?
//
//    Every approved/applied CTC change in the selected year — old CTC → new CTC,
//    ₹ and % change, reason, effective date — plus an org-wide roll-up (total
//    revisions, total ₹ increase, avg % hike, employees given a raise). This is
//    the "who got revised, by how much, and what's the growth" view a business
//    owner needs and the per-employee Year-on-Year tab doesn't answer org-wide.
//
//    DB round-trips: 1 resolve + 1 SalaryRevision.find (with populate) = 2 total
// ─────────────────────────────────────────────────────────────────────────────
export const HandleSalaryRevisionsReport = async (req, res) => {
    try {
        const { year, organizationID } = req.query;
        const { y, error: yearError } = parseYear(year);
        if (yearError) return res.status(400).json({ success: false, message: yearError });

        const { orgIDs, error } = await resolveOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const startOfYear = new Date(Date.UTC(y, 0, 1));
        const endOfYear   = new Date(Date.UTC(y, 11, 31, 23, 59, 59, 999));

        const revisions = await SalaryRevision.find({
            organizationID: { $in: orgIDs },
            status: { $in: ["Approved", "Applied"] },
            effectiveFrom: { $gte: startOfYear, $lte: endOfYear },
        })
            .populate({
                path: "employee", select: "firstname lastname empCode department organizationID",
                populate: [{ path: "department", select: "name" }, { path: "organizationID", select: "name" }],
            })
            .select("employee organizationID oldCTC newCTC effectiveFrom reason status")
            .sort({ effectiveFrom: -1 })
            .lean();

        const data = revisions
            .filter(r => r.employee) // guard against an employee record that was later deleted
            .map(r => {
                const changeAmount = (r.newCTC || 0) - (r.oldCTC || 0);
                const changePct    = r.oldCTC ? Number(((changeAmount / r.oldCTC) * 100).toFixed(1)) : null;
                return {
                    employee: {
                        _id: r.employee._id,
                        name: `${r.employee.firstname || ""}${r.employee.lastname ? " " + r.employee.lastname : ""}`,
                        empCode: r.employee.empCode || "—",
                        department: r.employee.department || null,
                        organization: r.employee.organizationID?.name || "",
                    },
                    oldCTC: r.oldCTC || 0,
                    newCTC: r.newCTC || 0,
                    changeAmount,
                    changePct,
                    effectiveFrom: r.effectiveFrom,
                    reason: r.reason || "",
                    status: r.status,
                };
            });

        const employeesRaised = new Set(
            data.filter(d => d.changeAmount > 0).map(d => d.employee._id.toString())
        ).size;
        const totalIncrease = data.reduce((s, d) => s + d.changeAmount, 0);
        const pctValues = data.map(d => d.changePct).filter(p => p != null);
        const avgPct = pctValues.length
            ? Number((pctValues.reduce((s, p) => s + p, 0) / pctValues.length).toFixed(1))
            : 0;

        logAction(req, "READ", "Report", null, "SalaryRevisions",
            null, null, `Salary revisions — CY ${y}, ${orgIDs.length} org(s), ${data.length} revision(s)`);

        return res.status(200).json({
            success: true,
            data,
            meta: {
                year: y,
                totalRevisions: data.length,
                employeesRaised,
                totalIncrease: Math.round(totalIncrease),
                avgPct,
            },
        });
    } catch (err) {
        console.error("[HRReports/salary-revisions]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 19. LATEST PAYROLL PERIOD
//     GET /api/v1/hr-reports/latest-payroll-period
//     Query: organizationID?
//
//     The page opens on today's calendar month by default, but payroll for the
//     current month is usually still in progress — Salary Register/Payroll MoM
//     then land on a guaranteed-empty screen ("No payroll data. Select month &
//     year..."). This resolves the most recent month that actually HAS a
//     SalaryCalculation record, so the frontend can default to real data
//     instead of an empty state the user has to click past.
// ─────────────────────────────────────────────────────────────────────────────
export const HandleLatestPayrollPeriod = async (req, res) => {
    try {
        const { organizationID } = req.query;
        const { orgIDs, error } = await resolveOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const latest = await SalaryCalculation.findOne({ organizationID: { $in: orgIDs } })
            .sort({ year: -1, month: -1 })
            .select("month year")
            .lean();

        return res.status(200).json({
            success: true,
            data: latest ? { month: latest.month, year: latest.year } : null,
        });
    } catch (err) {
        console.error("[HRReports/latest-payroll-period]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 19. LEAVE LEDGER / REGISTER REPORT
//    GET /api/v1/hr-reports/leave-ledger
//    View A (Employee Card):  employeeID, fromMonth (YYYY-MM), toMonth (YYYY-MM)
//    View B (Org Register):   organizationID, fromMonth, toMonth, leaveTypeIDs[]?,
//                              departmentID?, page?, limit? (paginated — row count multiplies
//                              by month count, unlike the other leave reports above)
//    Month range capped at 12 (per Docs/LEAVE_ENTERPRISE_FEATURES_PLAN.md F5 scalability guard).
//    One row per employee per month: Opening / Accrued / Adjustment / Taken / LOP / Encashed / Closing.
// ─────────────────────────────────────────────────────────────────────────────
const LEDGER_MONTH_TOKEN = /^(\d{4})-(0[1-9]|1[0-2])$/;
const LEDGER_MONTH_NAMES = ["January","February","March","April","May","June","July","August","September","October","November","December"];

const parseLedgerMonthToken = (token) => {
    const m = LEDGER_MONTH_TOKEN.exec(String(token || "").trim());
    if (!m) return null;
    return { y: Number(m[1]), m: Number(m[2]) };
};
const ledgerMonthKey = ({ y, m }) => `${y}-${String(m).padStart(2, "0")}`;
const ledgerEndOfMonth = ({ y, m }) => new Date(y, m, 0, 23, 59, 59, 999); // m is 1-indexed → day 0 of next month = last day of this one
const ledgerStartOfMonth = ({ y, m }) => new Date(y, m - 1, 1);
const ledgerPrevMonth = ({ y, m }) => (m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 });
const ledgerMonthsInRange = (from, to) => {
    const out = [];
    let cur = { ...from };
    // Bounded by the caller's own 12-month cap check — this loop cannot run away.
    while (cur.y < to.y || (cur.y === to.y && cur.m <= to.m)) {
        out.push({ ...cur });
        cur = cur.m === 12 ? { y: cur.y + 1, m: 1 } : { y: cur.y, m: cur.m + 1 };
    }
    return out;
};

// getEffectiveGrant's accrual branch hardcodes `new Date()` for "now" (it only ever answers
// "what has accrued AS OF TODAY"), so it cannot price a PAST month-end for this historical
// ledger. This mirrors that branch's math exactly, parameterized by an explicit asOf date,
// without touching the shared utility other balance surfaces depend on.
const ledgerPeriodStartAsOf = (period, asOf) => {
    const idx = LEDGER_MONTH_NAMES.indexOf((period || "").split("-")[0]);
    const effectiveIdx = idx !== -1 ? idx : 3; // default April
    const y = asOf.getFullYear(), m = asOf.getMonth();
    return m >= effectiveIdx ? new Date(y, effectiveIdx, 1) : new Date(y - 1, effectiveIdx, 1);
};
const ledgerAccrualGrantAsOf = (lt, employee, asOf) => {
    const maxDays = lt.maxDays || 0;
    const periodStart = ledgerPeriodStartAsOf(lt.carryForwardPeriod || "April-March", asOf);
    const joiningDate = employee?.joiningDate ? new Date(employee.joiningDate) : null;
    const accrualStart = (joiningDate && joiningDate > periodStart) ? joiningDate : periodStart;
    if (asOf < accrualStart) return 0;
    const rawMonths = (asOf.getFullYear() - accrualStart.getFullYear()) * 12 + asOf.getMonth() - accrualStart.getMonth();
    const accrualDay = accrualStart.getDate();
    const lastDayOfAsOfMonth = new Date(asOf.getFullYear(), asOf.getMonth() + 1, 0).getDate();
    const effectiveAccrualDay = Math.min(accrualDay, lastDayOfAsOfMonth);
    const completedMonths = Math.max(0, asOf.getDate() >= effectiveAccrualDay ? rawMonths + 1 : rawMonths);
    return Math.min(completedMonths * (maxDays / 12), maxDays);
};
// getEffectiveGrant's PRO-RATA branch also can't answer a historical asOf: it derives its
// period window via the same `getPeriodStartDate(period)` that hardcodes `new Date()` (see
// utils/leaveProRata.js). Mirrors calculateProRataAllocation's math exactly, parameterized by
// an explicit historical periodStart instead of recomputing it from "today".
const ledgerProRataGrantAsOf = (lt, entry, employee, asOf) => {
    const maxDays = lt.maxDays || 0;
    const hasCarryForward = (entry?.openingBalance || 0) > 0;
    if (hasCarryForward || !employee?.joiningDate) return maxDays;
    const periodStart = ledgerPeriodStartAsOf(lt.carryForwardPeriod || "April-March", asOf);
    const joining = new Date(employee.joiningDate);
    if (joining < periodStart) return maxDays;
    const periodEnd = new Date(periodStart.getFullYear() + 1, periodStart.getMonth(), 0);
    if (joining >= periodEnd) return 0;
    const remainingMonths = (periodEnd.getFullYear() - joining.getFullYear()) * 12 + periodEnd.getMonth() - joining.getMonth() + 1;
    if (remainingMonths >= 12) return maxDays;
    return Math.ceil((remainingMonths / 12) * maxDays);
};
// Unified grant-as-of for the ledger: accrual and pro-rata both use the local
// historical-aware math above (works around the "now"-hardcoding bugs noted there); only
// lump-sum is safe to delegate to the real getEffectiveGrant (flat maxDays regardless of
// "today", varying only via the eligibility gate, which IS correctly asOf-aware for any date).
const ledgerGrantAsOf = async (lt, entry, employee, asOf, planOverride, isEligibleAsOf) => {
    if (lt.isPaid === false) return 0; // unpaid types have no ledger-worthy grant figure
    if (!isEligibleAsOf(lt, employee, asOf, planOverride)) return 0;
    if (lt.allocationMode === "accrual") return ledgerAccrualGrantAsOf(lt, employee, asOf);
    if (lt.allocationMode === "pro-rata") return ledgerProRataGrantAsOf(lt, entry, employee, asOf);
    return getEffectiveGrant(lt, entry, employee, { asOfDate: asOf, planOverride });
};

export const HandleLeaveLedgerReport = async (req, res) => {
    try {
        const { employeeID, organizationID, departmentID, fromMonth, toMonth } = req.query;
        const view = employeeID ? "card" : "register";
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
        const leaveTypeIDs = Array.isArray(req.query.leaveTypeIDs)
            ? req.query.leaveTypeIDs
            : (req.query.leaveTypeIDs ? [req.query.leaveTypeIDs] : null);

        const from = parseLedgerMonthToken(fromMonth);
        const to = parseLedgerMonthToken(toMonth);
        if (!from || !to) return res.status(400).json({ success: false, message: "fromMonth and toMonth are required, format YYYY-MM" });
        const monthCount = (to.y - from.y) * 12 + (to.m - from.m) + 1;
        if (monthCount < 1 || monthCount > 12) return res.status(400).json({ success: false, message: "Range must be 1-12 months" });

        let orgIDs;
        if (view === "card") {
            const emp = await Employee.findById(employeeID).select("organizationID").lean();
            if (!emp) return res.status(404).json({ success: false, message: "Employee not found" });
            const { orgIDs: scoped, error } = await resolveOrgIds(req, emp.organizationID);
            if (error) return res.status(403).json({ success: false, message: error });
            orgIDs = scoped;
        } else {
            const { orgIDs: scoped, error } = await resolveOrgIds(req, organizationID);
            if (error) return res.status(403).json({ success: false, message: error });
            orgIDs = scoped;
        }

        const empQuery = view === "card"
            ? { _id: employeeID }
            : { organizationID: { $in: orgIDs }, status: "Active" };
        if (view === "register") await applyDeptFilter(empQuery, departmentID);

        const { isEligibleAsOf } = await import("../utils/eligibilityResolver.js");
        const { getPlanContext, applyPlanOverrideToLeaveType } = await import("../utils/leavePlanResolver.js");

        let employeesQuery = Employee.find(empQuery)
            .select("firstname lastname empCode department designation organizationID joiningDate gender maritalStatus leaveBalance leavePlanID")
            .populate("organizationID", "name")
            .populate("leaveBalance.leaveType", "name isPaid")
            .sort({ firstname: 1 });
        if (view === "register") employeesQuery = employeesQuery.skip((page - 1) * limit).limit(limit);

        let [employees, totalEmployees, leaveTypesAll] = await Promise.all([
            employeesQuery.lean(),
            view === "register" ? Employee.countDocuments(empQuery) : Promise.resolve(1),
            // isPaid:true (not $ne:false) would silently drop any LeaveType saved before that
            // field existed on the schema — Mongo matches the literal filter, not the schema
            // default, so a doc with no `isPaid` key at all fails `isPaid: true`. Real incident:
            // Sick Leave/Earned Leave (no isPaid field in DB) vanished from the ledger while
            // Casual Leave (isPaid: true explicitly) showed — same 3 leave types, same org.
            LeaveType.find({ organizationID: { $in: orgIDs }, isActive: true, isPaid: { $ne: false } }).lean(),
        ]);
        if (!employees.length) return res.status(200).json({ success: true, data: [], meta: { leaveTypes: [], totalEmployees: 0, months: ledgerMonthsInRange(from, to).map(ledgerMonthKey) } });

        // Card view: the employee's OWN leaveBalance can reference a LeaveType owned by an
        // ancestor org (group-shared masters) outside `orgIDs` (which is emp's org + ITS
        // descendants only, never ancestors) — without this, any such type silently vanishes
        // from the ledger while still showing correctly on the Leave Balances page, which
        // reads emp.leaveBalance directly instead of re-deriving the type list by org.
        if (view === "card") {
            const known = new Set(leaveTypesAll.map(lt => lt._id.toString()));
            const missingIds = [...new Set((employees[0].leaveBalance || [])
                .map(b => (b.leaveType?._id || b.leaveType)?.toString())
                .filter(id => id && !known.has(id)))];
            if (missingIds.length) {
                const extra = await LeaveType.find({ _id: { $in: missingIds }, isPaid: { $ne: false } }).lean();
                leaveTypesAll = [...leaveTypesAll, ...extra];
            }
        }

        const leaveTypes = leaveTypeIDs
            ? leaveTypesAll.filter(lt => leaveTypeIDs.includes(lt._id.toString()))
            : leaveTypesAll;

        const empIds = employees.map(e => e._id);
        const ltIds = leaveTypes.map(lt => lt._id);
        const rangeStart = ledgerStartOfMonth(from);
        const rangeEnd = ledgerEndOfMonth(to);
        const beforeRangeMonth = ledgerPrevMonth(from);
        const asOfRangeStart = ledgerEndOfMonth(beforeRangeMonth);

        // Bulk-load every event this ledger needs, ONCE, then bucket in memory —
        // same "1 query, N in-memory lookups" shape as the other reports in this file.
        const [allLeaves, allAdjustments, allEncashments] = await Promise.all([
            Leave.find({ employee: { $in: empIds }, leaveType: { $in: ltIds }, status: "Approved" })
                .select("employee leaveType startdate enddate isHalfDay lopDays")
                .lean(),
            LeaveAdjustment.find({ employeeID: { $in: empIds }, leaveTypeID: { $in: ltIds } })
                .select("employeeID leaveTypeID days effectiveMonth adjustedByName reasonNote isReversal")
                .lean(),
            LeaveEncashment.find({ employee: { $in: empIds }, leaveType: { $in: ltIds } })
                .select("employee leaveType daysEncashed createdAt")
                .lean(),
        ]);

        const months = ledgerMonthsInRange(from, to);
        const rows = [];
        const planCtxCache = new Map();

        for (const emp of employees) {
            let planCtx = planCtxCache.get(emp._id.toString());
            if (!planCtx) { planCtx = await getPlanContext(emp); planCtxCache.set(emp._id.toString(), planCtx); }

            for (const lt of leaveTypes) {
                const empKey = emp._id.toString(), ltKey = lt._id.toString();
                const override = planCtx.overrides.get(ltKey) || null;
                const ltForCalc = applyPlanOverrideToLeaveType(lt, override);
                const entry = (emp.leaveBalance || []).find(b => (b.leaveType?._id || b.leaveType)?.toString() === ltKey);

                // Skip a leave type this employee was never eligible for at all (keeps the
                // register from filling with all-zero rows for irrelevant types).
                if (!isEligibleAsOf(lt, emp, rangeEnd, override) && !entry) continue;

                const empLeaves = allLeaves.filter(l => l.employee.toString() === empKey && l.leaveType.toString() === ltKey);
                const empAdjustments = allAdjustments.filter(a => a.employeeID.toString() === empKey && a.leaveTypeID.toString() === ltKey);
                const empEncashments = allEncashments.filter(e => e.employee.toString() === empKey && e.leaveType.toString() === ltKey);

                const baseOpening = entry?.openingBalance || 0;
                const manualTaken = entry?.taken || 0; // legacy bulk-import baseline — pre-range by convention
                const grantBeforeRange = await ledgerGrantAsOf(ltForCalc, entry, emp, asOfRangeStart, override, isEligibleAsOf);
                const takenBeforeRange = empLeaves
                    .filter(l => new Date(l.startdate) < rangeStart)
                    .reduce((s, l) => s + Math.max(0, calculateLeaveDays(l.startdate, l.enddate, l.isHalfDay) - (l.lopDays || 0)), 0);
                const adjustmentBeforeRange = empAdjustments
                    .filter(a => new Date(a.effectiveMonth) < rangeStart)
                    .reduce((s, a) => s + (a.days || 0), 0);
                const encashedBeforeRange = empEncashments
                    .filter(e => new Date(e.createdAt) < rangeStart)
                    .reduce((s, e) => s + (e.daysEncashed || 0), 0);

                let runningOpening = round2(baseOpening + grantBeforeRange - manualTaken - takenBeforeRange + adjustmentBeforeRange - encashedBeforeRange);
                let prevGrant = grantBeforeRange;
                // Accrual mode's cumulative grant is "since the CURRENT leave-year period
                // started" — it legitimately DROPS (e.g. from ~maxDays in March back down to
                // ~1 month's worth in April) the instant the report range crosses a period
                // boundary. A plain delta of two cumulative figures from DIFFERENT periods is
                // meaningless (and got clamped to 0 by the Math.max(0,...) guard, silently
                // losing that month's real accrual). Track the period-start alongside the
                // grant so a crossing month uses its own fresh cumulative as "accrued",
                // instead of diffing against the prior period's much larger figure.
                let prevPeriodStart = ledgerPeriodStartAsOf(ltForCalc.carryForwardPeriod || "April-March", asOfRangeStart);

                const monthRows = [];
                for (const mo of months) {
                    const moEndDate = ledgerEndOfMonth(mo);
                    const grantThisMonth = await ledgerGrantAsOf(ltForCalc, entry, emp, moEndDate, override, isEligibleAsOf);
                    const periodStartThisMonth = ledgerPeriodStartAsOf(ltForCalc.carryForwardPeriod || "April-March", moEndDate);
                    const crossedPeriodBoundary = ltForCalc.allocationMode === "accrual" && periodStartThisMonth.getTime() !== prevPeriodStart.getTime();
                    const accrued = round2(Math.max(0, crossedPeriodBoundary ? grantThisMonth : grantThisMonth - prevGrant));
                    prevGrant = grantThisMonth;
                    prevPeriodStart = periodStartThisMonth;

                    const moStart = ledgerStartOfMonth(mo), moEnd = ledgerEndOfMonth(mo);
                    const empLeavesThisMonth = empLeaves.filter(l => { const d = new Date(l.startdate); return d >= moStart && d <= moEnd; });
                    // Per-request breakdown behind the "Availed" figure — lets the UI answer
                    // "which date(s)" on click instead of only showing the monthly total.
                    const leavesDetail = empLeavesThisMonth.map(l => ({
                        startdate: l.startdate, enddate: l.enddate, isHalfDay: !!l.isHalfDay,
                        days: round2(Math.max(0, calculateLeaveDays(l.startdate, l.enddate, l.isHalfDay) - (l.lopDays || 0))),
                    }));
                    const taken = round2(leavesDetail.reduce((s, l) => s + l.days, 0));
                    const lopDays = round2(empLeavesThisMonth.reduce((s, l) => s + (l.lopDays || 0), 0));
                    const adjustmentsThisMonth = empAdjustments
                        .filter(a => { const d = new Date(a.effectiveMonth); return d >= moStart && d <= moEnd; });
                    const adjustment = round2(adjustmentsThisMonth.reduce((s, a) => s + (a.days || 0), 0));
                    // Count + who/why, capped at 10 — an SME org's manual adjustments in one
                    // employee-month won't exceed that; this is a tooltip, not a report.
                    const overrideCount = adjustmentsThisMonth.length;
                    const overrides = adjustmentsThisMonth.slice(0, 10).map(a => ({
                        days: a.days || 0, byName: a.adjustedByName || "", reason: a.reasonNote || "", isReversal: !!a.isReversal,
                    }));
                    const encashed = round2(empEncashments
                        .filter(e => { const d = new Date(e.createdAt); return d >= moStart && d <= moEnd; })
                        .reduce((s, e) => s + (e.daysEncashed || 0), 0));

                    const opening = runningOpening;
                    const closing = round2(opening + accrued + adjustment - taken - encashed);
                    runningOpening = closing;

                    monthRows.push({ month: ledgerMonthKey(mo), opening, accrued, adjustment, overrideCount, overrides, taken, leaves: leavesDetail, lopDays, encashed, closing });
                }

                rows.push({
                    employee: { _id: emp._id, name: `${emp.firstname || ""} ${emp.lastname || ""}`.trim(), empCode: emp.empCode, organization: emp.organizationID?.name || "" },
                    leaveType: { _id: lt._id, name: lt.name },
                    months: monthRows,
                });
            }
        }

        return res.status(200).json({
            success: true,
            data: rows,
            meta: {
                view,
                months: months.map(ledgerMonthKey),
                leaveTypes: leaveTypes.map(lt => ({ _id: lt._id, name: lt.name })),
                totalEmployees: view === "register" ? totalEmployees : 1,
                page, limit,
            },
        });
    } catch (err) {
        console.error("[HRReports/leave-ledger]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};
