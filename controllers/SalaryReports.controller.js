/**
 * SalaryReports.controller.js
 *
 * Owner-facing payroll reporting suite. Mounted at /api/v1/salary-reports.
 *
 * The centre of gravity is the LOP & Waiver family — "which employee's LOP was
 * waived, by how much, by whom, month on month, and what did it cost". Payroll
 * discretion is the one place in an HRMS where a single person can move real
 * money with no counter-signature, and until now the system kept no answerable
 * record of it: `lopDays` is overwritten in place by an override,
 * `waivedDeductionDates` is replaced wholesale on every revise, and the generic
 * audit Log stores `before: null` on that path.
 *
 * TWO SOURCES, DELIBERATELY:
 *  1. SalaryAuditEvent — append-only, written from today onward at the moment of
 *     the action. Carries actor, before/after LOP, and the rupee impact.
 *  2. Derived fallback — reconstructed from what SalaryCalculation still holds
 *     (manualLopDays/SetBy/SetAt, waivedDeductionDates, waivedLatePenaltySets,
 *     holdHistory). Covers months that pre-date the audit trail, but cannot know
 *     the actor for older per-date waivers, nor the pre-override baseline where
 *     `autoLopDays` was not yet being snapshotted.
 *
 * Every row therefore carries `provenance: "audit" | "derived"` and every
 * unknowable field is null — never a zero, which would read as a real figure and
 * quietly corrupt the totals an owner is about to act on.
 *
 * Reports:
 *  1. GET /lop-waiver-audit    — event trail: who waived what, when, for how much
 *  2. GET /lop-waiver-mom      — employee × month matrix of LOP and waivers
 *  3. GET /waiver-by-actor     — per-approver totals + concentration risk
 *  4. GET /lop-cost-impact     — org/dept/month LOP cost and cost of waivers
 *  5. GET /hold-register       — held salaries, ageing, hold/release provenance
 *  6. GET /component-summary   — salary head-wise register (earnings/deductions)
 *  7. GET /cost-by-dimension   — payroll cost by department / designation / org
 *  8. GET /arrears-adjustments — arrears, incentives, manual adjustments, reimb.
 *  9. GET /payroll-exceptions  — data-health checks before payout is committed
 * 10. GET /deputation-recharge — inter-company deputation cost recharge schedule
 */

import mongoose from "mongoose";
import { Employee } from "../models/Employee.model.js";
import { SalaryCalculation } from "../models/SalaryCalculation.model.js";
import { SalaryAuditEvent } from "../models/SalaryAuditEvent.model.js";
import { Deputation } from "../models/Deputation.model.js";
import { getModel } from "../utils/modelRegistry.js";
import { getDepartmentDescendantIds } from "../utils/hierarchyHelpers.js";
import { resolveReportOrgIds, applyReportDeptFilter } from "../utils/reportScope.js";
import { buildPayrollEmployeeQuery } from "../utils/attendanceExemption.js";
import { utcMonthBounds, payrollOrgOf } from "../utils/assignmentResolver.js";
import { DEPUTATION_RESOLVING_STATUSES } from "../config/enums.js";
import { logAction } from "../utils/logger.js";
import { fillDeputedHostFields } from "../utils/deputationVisibility.js";

// ─────────────────────────────────────────────────────────────────────────────
// Shared helpers
// ─────────────────────────────────────────────────────────────────────────────

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (n) => (Number.isFinite(Number(n)) ? Number(n) : 0);

const MONTH_LABELS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Full name from any actor/employee-shaped doc. */
const fullName = (d) =>
    (d?.name || `${d?.firstname || ""}${d?.lastname ? " " + d.lastname : ""}`.trim()) || "";

/**
 * Build the inclusive list of {month, year} pairs a report covers, oldest first.
 *
 * Accepts either a single month/year, or a from→to range. Capped at MAX_WINDOW
 * months: an unbounded range on a 1L-employee tenant is a full-collection scan,
 * and no owner reads a 60-month grid anyway. The cap is reported back in `meta`
 * so a truncated window never silently masquerades as the whole history.
 */
const MAX_WINDOW = 24;
// Business thresholds, named rather than buried as inline magic numbers so the
// figure an owner is being alerted on is the one written here.
const REPEAT_WAIVER_MONTHS = 3;   // forgiven in ≥3 months of the window → pattern, not incident
const HOLD_AGEING_DAYS     = 30;  // held longer than a pay cycle → dispute risk
const NET_OVER_GROSS_TOL   = 1.05; // OT/incentive can legitimately exceed gross; 5% filters noise
// A payroll year outside this band is never a legitimate query — SalaryCalculation
// records don't predate the system, and nobody runs a report for the year 2400.
// Bounding it turns a typo'd year into a clear error instead of a silent zero-row scan.
const MIN_PAYROLL_YEAR = 2000, MAX_PAYROLL_YEAR = 2100;

/**
 * Strict integer parse — rejects anything parseInt would silently truncate.
 * parseInt("5abc", 10) === 5, so a malformed query string like month=5abc would
 * sail through a parseInt-based check and quietly scope the report to month 5.
 * Number() has no such truncation: Number("5abc") is NaN.
 */
const strictInt = (v) => {
    if (v === undefined || v === null || v === "") return NaN;
    const n = Number(v);
    return Number.isInteger(n) ? n : NaN;
};

const buildMonthWindow = ({ month, year, fromMonth, fromYear, toMonth, toYear, months }) => {
    const endM = strictInt(toMonth || month);
    const endY = strictInt(toYear || year);
    if (!Number.isFinite(endM) || endM < 1 || endM > 12) return { error: "month must be an integer between 1 and 12" };
    if (!Number.isFinite(endY) || endY < MIN_PAYROLL_YEAR || endY > MAX_PAYROLL_YEAR)
        return { error: `year must be between ${MIN_PAYROLL_YEAR} and ${MAX_PAYROLL_YEAR}` };

    let startM, startY;
    if (fromMonth && fromYear) {
        startM = strictInt(fromMonth);
        startY = strictInt(fromYear);
        if (!Number.isFinite(startM) || startM < 1 || startM > 12)
            return { error: "fromMonth must be an integer between 1 and 12" };
        if (!Number.isFinite(startY) || startY < MIN_PAYROLL_YEAR || startY > MAX_PAYROLL_YEAR)
            return { error: `fromYear must be between ${MIN_PAYROLL_YEAR} and ${MAX_PAYROLL_YEAR}` };
    } else {
        // `months` = trailing window ending at the selected month (default 1 = that month only).
        // Absent/blank is a legitimate default (1); anything present but non-numeric is not.
        if (months !== undefined && months !== null && months !== "" && !Number.isFinite(strictInt(months)))
            return { error: "months must be an integer" };
        const back = Math.max(1, Math.min(MAX_WINDOW, strictInt(months) || 1));
        let m = endM, y = endY;
        for (let i = 1; i < back; i++) { m -= 1; if (m < 1) { m = 12; y -= 1; } }
        startM = m; startY = y;
    }

    const pairs = [];
    let m = startM, y = startY;
    let truncated = false;
    while (y < endY || (y === endY && m <= endM)) {
        pairs.push({ month: m, year: y });
        if (pairs.length >= MAX_WINDOW) {
            truncated = !(y === endY && m === endM);
            break;
        }
        m += 1; if (m > 12) { m = 1; y += 1; }
    }
    if (!pairs.length) return { error: "Range start is after range end" };
    return { pairs, truncated, start: { month: startM, year: startY }, end: { month: endM, year: endY } };
};

/**
 * Resolve display names for a mixed bag of actor ids. The acting principal on a
 * payroll override can be an Admin, an HR user, or an elevated Employee, and the
 * stored id carries no discriminator — so all three collections are probed in
 * parallel and the first hit wins.
 *
 * Returns Map(idString → { name, role }). Unresolvable ids are simply absent;
 * callers must render those as "Unknown", never as an empty-but-real actor.
 */
const resolveActorNames = async (ids) => {
    const unique = [...new Set(ids.filter(Boolean).map(String))];
    if (!unique.length) return new Map();
    const objectIds = unique.map(id => { try { return new mongoose.Types.ObjectId(id); } catch { return null; } }).filter(Boolean);
    if (!objectIds.length) return new Map();

    const probe = async (modelName, role) => {
        try {
            const docs = await getModel(modelName).find({ _id: { $in: objectIds } })
                .select("firstname lastname name email organizationID")
                .populate("organizationID", "name")
                .lean();
            return docs.map(d => [String(d._id), {
                name: fullName(d) || d.email || "",
                role,
                organizationID: d.organizationID?._id || d.organizationID || null,
                organizationName: d.organizationID?.name || null,
            }]);
        } catch { return []; }
    };

    const [admins, hrs, emps] = await Promise.all([
        probe("Admin", "Admin"),
        probe("HumanResources", "HR"),
        probe("Employee", "Employee"),
    ]);

    const map = new Map();
    // Employee first, then HR, then Admin — later writes win, so the most
    // privileged identity is the one shown when an id somehow exists in two
    // collections (possible on shared-DB tenants with recycled ids).
    for (const [id, v] of [...emps, ...hrs, ...admins]) map.set(id, v);
    return map;
};

/**
 * Employee lookup map keyed by id string, with department/designation/org populated.
 *
 * A fully-deputed employee genuinely has NO home-side department/designation — that
 * structural assignment lives on their Deputation record's host side instead (by
 * design, not a data gap). `fillDeputedHostFields` is this codebase's own established
 * fallback for exactly that case (see its doc comment in utils/deputationVisibility.js,
 * written specifically for callers like this one that populate department/designation
 * independently of the two main employee-list controllers) — without it, every report
 * in this file would show a deputed employee's department/designation as "Unassigned"
 * even once the employee lookup itself succeeds.
 */
const loadEmployeeMap = async (empQuery) => {
    const employees = await Employee.find(empQuery)
        .populate("department", "name")
        .populate("designation", "name")
        .populate("organizationID", "name")
        .select("firstname lastname empCode department designation organizationID status separationStatus joiningDate bankAccountNumber ifscCode paymentMode")
        .lean();
    await fillDeputedHostFields(employees);
    return new Map(employees.map(e => [String(e._id), e]));
};

/** Compact employee descriptor every report row embeds. */
const empDescriptor = (emp, id) => ({
    _id: id,
    name: emp ? fullName(emp) || "—" : "—",
    empCode: emp?.empCode || "—",
    department: emp?.department || null,
    designation: emp?.designation || null,
    organization: emp?.organizationID?.name || "",
});

/**
 * Days of LOP that were forgiven on a calculation.
 *
 * `autoLopDays` is the attendance-derived baseline snapshotted by the engine;
 * `lopDays` is what survived the waiver/override. Their difference is the single
 * unified measure that works for BOTH mechanisms (a per-date waiver trims
 * lopDates, an override replaces the count outright).
 *
 * Returns null — not 0 — when the baseline pre-dates the snapshot field, because
 * "we don't know" and "nothing was waived" must not add up to the same total.
 */
const waivedDaysOf = (calc) => {
    if (calc.autoLopDays != null) return r2(Math.max(0, num(calc.autoLopDays) - num(calc.lopDays)));
    const fromDates = (calc.waivedDeductionDates || []).reduce((s, w) => s + (num(w.waiveDays) || 1), 0);
    if (fromDates > 0) return r2(fromDates);
    return calc.manualLopDays != null ? null : 0;
};

/** Rupees of LOP forgiven. Exact when per-date amounts exist; estimated otherwise. */
const waivedAmountOf = (calc) => {
    const fromDates = (calc.waivedDeductionDates || []).reduce((s, w) => {
        const a = num(w.amount);
        return s + (a > 0 ? a : 0);
    }, 0);
    if (fromDates > 0) return { amount: r2(fromDates), estimated: false };
    const days = waivedDaysOf(calc);
    if (days == null || days <= 0) return { amount: days == null ? null : 0, estimated: false };
    // No stored per-date amount (override path) — price the forgiven days at the
    // record's own per-day rate. Flagged so the UI can mark it as an estimate.
    return { amount: r2(days * num(calc.perDaySalary)), estimated: true };
};

/** Net payable, tolerating the legacy records that only carry netPay. */
const netOf = (calc) => num(calc.finalPayableSalary ?? calc.netPay);

/**
 * Filter calculations down to a department scope. Applied post-query because the
 * department lives on Employee, not on the calculation.
 */
const scopeCalcsToDept = async (calcs, empMap, departmentID) => {
    if (!departmentID) return calcs;
    const deptScope = new Set((await getDepartmentDescendantIds(departmentID)).map(String));
    return calcs.filter(c => {
        const emp = empMap.get(String(c.employee));
        const did = String(emp?.department?._id || emp?.department || "");
        return did && deptScope.has(did);
    });
};

/** Standard 500 handler — one shape for every endpoint. */
const fail = (res, tag, err) => {
    console.error(`[SalaryReports/${tag}]`, err);
    return res.status(500).json({ success: false, message: err.message });
};

/**
 * Validate month/year together. Used by every single-period report.
 *
 * Without this, `parseInt("abc", 10)` → NaN, or month=13, simply matches no
 * SalaryCalculation document — the endpoint returns 200 with an empty `data`,
 * which is indistinguishable from "this org genuinely ran no payroll that
 * month". A malformed request must fail loudly, not masquerade as a clean
 * report with nothing in it.
 *
 * @returns {{m: number, y: number}|{error: string}}
 */
const parseMonthYear = (month, year) => {
    if (month === undefined || month === null || month === "" || year === undefined || year === null || year === "")
        return { error: "month and year are required" };
    const m = Number(month), y = Number(year);
    if (!Number.isInteger(m) || m < 1 || m > 12) return { error: "month must be an integer between 1 and 12" };
    if (!Number.isInteger(y) || y < MIN_PAYROLL_YEAR || y > MAX_PAYROLL_YEAR) return { error: `year must be between ${MIN_PAYROLL_YEAR} and ${MAX_PAYROLL_YEAR}` };
    return { m, y };
};

const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(String(id));

// ─────────────────────────────────────────────────────────────────────────────
// 1. LOP & WAIVER AUDIT TRAIL
//    GET /api/v1/salary-reports/lop-waiver-audit
//    Query: month, year | fromMonth,fromYear,toMonth,toYear | months (trailing N)
//           organizationID?, departmentID?, eventType?, employeeID?, actorID?
//
//    One row per intervention. Audit events are authoritative; anything the
//    audit trail does not cover is reconstructed from the calculation document
//    and marked provenance:"derived" so an owner can see exactly which rows
//    carry a verified actor and which pre-date the trail.
// ─────────────────────────────────────────────────────────────────────────────
const EVENT_LABELS = {
    MANUAL_LOP:          "Manual LOP Override",
    DATE_WAIVER:         "LOP Date Waiver",
    LATE_PENALTY_WAIVER: "Late-Penalty Waiver",
    HOLD:                "Salary Held",
    RELEASE:             "Salary Released",
    MANUAL_ADJUSTMENT:      "Manual Salary Adjustment",
    STRUCTURED_ADJUSTMENT:  "Structured Adjustment",
};
const SOURCE_LABELS = {
    REVISE:      "Revise Salary",
    BULK_LOP:    "Bulk LOP",
    BULK_REVISE: "Bulk Revise Salary",
    QUICK_LOP:   "Quick LOP Edit",
    HOLD_ACTION: "Hold / Release",
    UNKNOWN:     "Unknown (pre-audit)",
    QUICK_ADJUSTMENT: "Quick Adjustment Edit",
    BULK_ADJUSTMENT:  "Bulk Adjustment",
};

export const HandleLopWaiverAudit = async (req, res) => {
    try {
        const { organizationID, departmentID, eventType, employeeID, actorID } = req.query;
        const win = buildMonthWindow(req.query);
        if (win.error) return res.status(400).json({ success: false, message: win.error });
        // A typo'd eventType/employeeID/actorID must fail loudly — silently filtering
        // to zero rows would read as "no waivers this period" instead of "bad filter".
        if (eventType && !EVENT_LABELS[eventType])
            return res.status(400).json({ success: false, message: `eventType must be one of: ${Object.keys(EVENT_LABELS).join(", ")}` });
        if (employeeID && !isValidObjectId(employeeID))
            return res.status(400).json({ success: false, message: "employeeID is not a valid id" });
        if (actorID && !isValidObjectId(actorID))
            return res.status(400).json({ success: false, message: "actorID is not a valid id" });

        const { orgIDs, error } = await resolveReportOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const calcMatch = { organizationID: { $in: orgIDs }, $or: win.pairs };
        if (employeeID) calcMatch.employee = employeeID;

        const [auditEvents, rawCalcs] = await Promise.all([
            SalaryAuditEvent.find({
                organizationID: { $in: orgIDs },
                $or: win.pairs,
                ...(employeeID ? { employee: employeeID } : {}),
                ...(actorID ? { actorId: actorID } : {}),
            }).sort({ at: -1 }).lean(),

            SalaryCalculation.find(calcMatch)
                .select([
                    "employee organizationID month year",
                    "lopDays autoLopDays manualLopDays manualLopReason manualLopSetBy manualLopSetAt",
                    "waivedDeductionDates waivedLatePenaltySets waivedLatePenalty latePenaltyDeduction latePenaltySets",
                    "holdHistory isHold holdReason",
                    "manualAdjustmentAmount manualAdjustmentReason adjustments",
                    "finalPayableSalary netPay grossSalary perDaySalary isLocked",
                ].join(" "))
                .lean(),
        ]);

        // Employees are looked up by the exact set the in-scope audit events/calculations
        // reference — NOT re-scoped by organizationID. A deputed employee's
        // SalaryCalculation.organizationID is the BILLING org (already what scopes the
        // queries above); Employee.organizationID is their permanent HOME org, which can
        // differ. Re-scoping this lookup by org independently silently dropped every
        // deputed employee from `empMap` whenever a report was viewed from the billing-org
        // side, showing them as "Unassigned"/"—" despite their cost being correctly found.
        // See [[project_deputation_salarycalc_duplicate]] for the same class of bug already
        // fixed on the calculation-query side of these reports.
        const empIds = new Set([...auditEvents.map(e => String(e.employee)), ...rawCalcs.map(c => String(c.employee))]);
        const empQuery = { _id: { $in: [...empIds] } };
        await applyReportDeptFilter(empQuery, departmentID);
        const empMap = await loadEmployeeMap(empQuery);

        const calcs = await scopeCalcsToDept(rawCalcs, empMap, departmentID);
        const calcById = new Map(calcs.map(c => [String(c._id), c]));
        // Department scoping is applied to the calculations; audit events must be
        // held to the same scope or a dept filter would leak rows from outside it.
        const inScopeCalcIds = new Set(calcById.keys());

        const rows = [];

        // ── Authoritative audit events ────────────────────────────────────────
        const covered = new Set();
        for (const ev of auditEvents) {
            if (!inScopeCalcIds.has(String(ev.calculationID))) continue;
            covered.add(`${ev.calculationID}|${ev.eventType}`);
            const emp = empMap.get(String(ev.employee));
            rows.push({
                _id: String(ev._id),
                provenance: "audit",
                employee: empDescriptor(emp, String(ev.employee)),
                month: ev.month, year: ev.year,
                periodLabel: `${MONTH_LABELS[ev.month - 1]} ${ev.year}`,
                eventType: ev.eventType,
                eventLabel: EVENT_LABELS[ev.eventType] || ev.eventType,
                source: ev.source,
                sourceLabel: SOURCE_LABELS[ev.source] || ev.source,
                autoLopDays:   ev.autoLopDays,
                beforeLopDays: ev.beforeLopDays,
                afterLopDays:  ev.afterLopDays,
                lopDaysWaived: ev.lopDaysWaived,
                waivedAmount:  ev.eventType === "DATE_WAIVER"
                    ? r2((ev.waivedDates || []).reduce((s, w) => s + num(w.amount), 0))
                    : ev.eventType === "LATE_PENALTY_WAIVER"
                        ? r2(num(ev.latePenaltyBefore) - num(ev.latePenaltyAfter))
                        : ev.eventType === "MANUAL_ADJUSTMENT"
                            ? r2(Math.abs(num(ev.afterManualAdjustment) - num(ev.beforeManualAdjustment)))
                            : ev.eventType === "STRUCTURED_ADJUSTMENT"
                                ? r2((ev.adjustmentEntries || []).reduce((s, a) => s + num(a.amount), 0))
                                : null,
                waivedAmountEstimated: false,
                beforeNetPay: ev.beforeNetPay,
                afterNetPay:  ev.afterNetPay,
                salaryImpact: ev.salaryImpact,
                reason: ev.reason || "",
                actor: {
                    _id:  ev.actorId ? String(ev.actorId) : null,
                    name: ev.actorName || "Unknown",
                    role: ev.actorRole || ev.actorModel || "",
                },
                at: ev.at,
                calculationID: String(ev.calculationID),
            });
        }

        // ── Derived fallback for anything the trail does not cover ────────────
        const derivedActorIds = [];
        const derived = [];
        for (const c of calcs) {
            const emp = empMap.get(String(c.employee));
            const key = (t) => `${c._id}|${t}`;
            const baseRow = {
                provenance: "derived",
                employee: empDescriptor(emp, String(c.employee)),
                month: c.month, year: c.year,
                periodLabel: `${MONTH_LABELS[c.month - 1]} ${c.year}`,
                source: "UNKNOWN",
                sourceLabel: SOURCE_LABELS.UNKNOWN,
                autoLopDays: c.autoLopDays ?? null,
                // Not knowable after the fact — the pre-action net pay was overwritten.
                beforeNetPay: null,
                afterNetPay: netOf(c),
                salaryImpact: null,
                calculationID: String(c._id),
            };

            if (c.manualLopDays != null && !covered.has(key("MANUAL_LOP"))) {
                const waived = c.autoLopDays != null ? r2(Math.max(0, num(c.autoLopDays) - num(c.manualLopDays))) : null;
                derivedActorIds.push(c.manualLopSetBy);
                derived.push({
                    ...baseRow,
                    _id: `${c._id}-MANUAL_LOP`,
                    eventType: "MANUAL_LOP",
                    eventLabel: EVENT_LABELS.MANUAL_LOP,
                    beforeLopDays: c.autoLopDays ?? null,
                    afterLopDays: r2(num(c.manualLopDays)),
                    lopDaysWaived: waived,
                    waivedAmount: waived == null ? null : r2(waived * num(c.perDaySalary)),
                    waivedAmountEstimated: waived != null,
                    reason: c.manualLopReason || "",
                    _actorId: c.manualLopSetBy || null,
                    at: c.manualLopSetAt || null,
                });
            }

            if ((c.waivedDeductionDates || []).length && !covered.has(key("DATE_WAIVER"))) {
                const days = (c.waivedDeductionDates || []).reduce((s, w) => s + (num(w.waiveDays) || 1), 0);
                const amt = (c.waivedDeductionDates || []).reduce((s, w) => s + Math.max(0, num(w.amount)), 0);
                // Every entry carries its own actor stamp; the newest one is shown and
                // a multi-actor set is flagged rather than silently attributed to one.
                const stampedBy = [...new Set((c.waivedDeductionDates || []).map(w => w.waivedBy).filter(Boolean).map(String))];
                const latestAt = (c.waivedDeductionDates || [])
                    .map(w => w.waivedAt).filter(Boolean)
                    .sort((a, b) => new Date(b) - new Date(a))[0] || null;
                derivedActorIds.push(...stampedBy);
                derived.push({
                    ...baseRow,
                    _id: `${c._id}-DATE_WAIVER`,
                    eventType: "DATE_WAIVER",
                    eventLabel: EVENT_LABELS.DATE_WAIVER,
                    beforeLopDays: c.autoLopDays ?? null,
                    afterLopDays: r2(num(c.lopDays)),
                    lopDaysWaived: r2(days),
                    waivedAmount: r2(amt),
                    waivedAmountEstimated: false,
                    waivedDates: (c.waivedDeductionDates || []).map(w => ({
                        date: w.date, waiveDays: w.waiveDays, reason: w.reason, amount: w.amount,
                    })),
                    reason: [...new Set((c.waivedDeductionDates || []).map(w => w.reason).filter(Boolean))].join("; "),
                    _actorId: stampedBy[0] || null,
                    _multiActor: stampedBy.length > 1,
                    at: latestAt,
                });
            }

            if (num(c.waivedLatePenaltySets) > 0 && !covered.has(key("LATE_PENALTY_WAIVER"))) {
                const originalPenalty = (c.latePenaltySets || []).reduce((s, p) => s + Math.abs(num(p.amount)), 0);
                derived.push({
                    ...baseRow,
                    _id: `${c._id}-LATE_PENALTY_WAIVER`,
                    eventType: "LATE_PENALTY_WAIVER",
                    eventLabel: EVENT_LABELS.LATE_PENALTY_WAIVER,
                    beforeLopDays: null, afterLopDays: null, lopDaysWaived: 0,
                    latePenaltySetsWaived: num(c.waivedLatePenaltySets),
                    waivedAmount: r2(Math.max(0, originalPenalty - num(c.latePenaltyDeduction))),
                    waivedAmountEstimated: false,
                    reason: "",
                    _actorId: null,
                    at: null,
                });
            }

            // Manual/structured adjustments applied before this audit trail was wired up
            // (2026-08) have no per-field provenance stored on the calculation itself —
            // unlike manualLopDays, manualAdjustmentAmount never had a SetBy/SetAt pair —
            // so actor/at are honestly unknowable here, same as the late-penalty branch above.
            if (num(c.manualAdjustmentAmount) !== 0 && !covered.has(key("MANUAL_ADJUSTMENT"))) {
                derived.push({
                    ...baseRow,
                    _id: `${c._id}-MANUAL_ADJUSTMENT`,
                    eventType: "MANUAL_ADJUSTMENT",
                    eventLabel: EVENT_LABELS.MANUAL_ADJUSTMENT,
                    beforeLopDays: null, afterLopDays: null, lopDaysWaived: 0,
                    beforeManualAdjustment: null,
                    afterManualAdjustment: r2(num(c.manualAdjustmentAmount)),
                    waivedAmount: r2(Math.abs(num(c.manualAdjustmentAmount))),
                    waivedAmountEstimated: false,
                    reason: c.manualAdjustmentReason || "",
                    _actorId: null,
                    at: null,
                });
            }

            if ((c.adjustments || []).length && !covered.has(key("STRUCTURED_ADJUSTMENT"))) {
                derived.push({
                    ...baseRow,
                    _id: `${c._id}-STRUCTURED_ADJUSTMENT`,
                    eventType: "STRUCTURED_ADJUSTMENT",
                    eventLabel: EVENT_LABELS.STRUCTURED_ADJUSTMENT,
                    beforeLopDays: null, afterLopDays: null, lopDaysWaived: 0,
                    adjustmentEntries: (c.adjustments || []).map(a => ({
                        category: a.category, amount: r2(a.amount), type: a.type, reason: a.reason || "",
                    })),
                    waivedAmount: r2((c.adjustments || []).reduce((s, a) => s + num(a.amount), 0)),
                    waivedAmountEstimated: false,
                    reason: [...new Set((c.adjustments || []).map(a => a.reason).filter(Boolean))].join("; "),
                    _actorId: null,
                    at: null,
                });
            }

            // Hold / Release never writes to SalaryAuditEvent — holdHistory is already
            // append-only and carries by / byName / at / reason, so it IS the trail.
            for (const [i, h] of (c.holdHistory || []).entries()) {
                const t = h.action === "release" ? "RELEASE" : "HOLD";
                derivedActorIds.push(h.by);
                derived.push({
                    ...baseRow,
                    _id: `${c._id}-HOLD-${i}`,
                    provenance: "audit", // holdHistory is a first-class trail, not a reconstruction
                    eventType: t,
                    eventLabel: EVENT_LABELS[t],
                    source: "HOLD_ACTION",
                    sourceLabel: SOURCE_LABELS.HOLD_ACTION,
                    beforeLopDays: null, afterLopDays: null, lopDaysWaived: 0,
                    waivedAmount: null, waivedAmountEstimated: false,
                    // A hold moves no money — it defers the whole net payable.
                    amountHeld: t === "HOLD" ? netOf(c) : null,
                    reason: h.reason || "",
                    _actorId: h.by || null,
                    _actorName: h.byName || "",
                    _actorRole: h.byModel === "Admin" ? "Admin" : h.byModel === "HumanResources" ? "HR" : "",
                    at: h.at || null,
                });
            }
        }

        const actorMap = await resolveActorNames(derivedActorIds);
        for (const d of derived) {
            const { _actorId, _actorName, _actorRole, _multiActor, ...row } = d;
            const resolved = _actorId ? actorMap.get(String(_actorId)) : null;
            rows.push({
                ...row,
                actor: {
                    _id: _actorId ? String(_actorId) : null,
                    name: _actorName || resolved?.name || (_actorId ? "Unknown user" : "Not recorded"),
                    role: _actorRole || resolved?.role || "",
                    multiple: !!_multiActor,
                },
            });
        }

        // Filters that apply equally to both sources are applied after the merge
        // so an audit row and its derived twin can never be judged by different rules.
        let data = rows;
        if (eventType) data = data.filter(r => r.eventType === eventType);
        if (actorID)   data = data.filter(r => r.actor?._id === String(actorID));

        // Newest first; rows with no recorded timestamp sink to the bottom rather
        // than sorting as epoch-zero and burying the real history.
        data.sort((a, b) => {
            if (!a.at && !b.at) return 0;
            if (!a.at) return 1;
            if (!b.at) return -1;
            return new Date(b.at) - new Date(a.at);
        });

        const totals = data.reduce((acc, r) => {
            if (r.lopDaysWaived != null) acc.totalDaysWaived += r.lopDaysWaived;
            if (r.waivedAmount != null)  acc.totalAmountWaived += r.waivedAmount;
            if (r.provenance === "derived") acc.derivedRows += 1;
            if (r.waivedAmountEstimated) acc.estimatedRows += 1;
            acc.byType[r.eventType] = (acc.byType[r.eventType] || 0) + 1;
            acc.employees.add(r.employee._id);
            if (r.actor?._id) acc.actors.add(r.actor._id);
            return acc;
        }, { totalDaysWaived: 0, totalAmountWaived: 0, derivedRows: 0, estimatedRows: 0, byType: {}, employees: new Set(), actors: new Set() });

        logAction(req, "READ", "Report", null, "SalaryLopWaiverAudit", null, null,
            `LOP waiver audit — ${win.pairs.length} month(s), ${data.length} event(s)`);

        return res.status(200).json({
            success: true,
            data,
            meta: {
                window: win.pairs, windowTruncated: win.truncated,
                start: win.start, end: win.end,
                totalRecords: data.length,
                totalDaysWaived: r2(totals.totalDaysWaived),
                totalAmountWaived: r2(totals.totalAmountWaived),
                employeesAffected: totals.employees.size,
                distinctActors: totals.actors.size,
                derivedRows: totals.derivedRows,
                estimatedAmountRows: totals.estimatedRows,
                byType: Object.entries(totals.byType).map(([k, v]) => ({ key: k, label: EVENT_LABELS[k] || k, count: v })),
            },
        });
    } catch (err) { return fail(res, "lop-waiver-audit", err); }
};

// ─────────────────────────────────────────────────────────────────────────────
// 2. LOP & WAIVER — MONTH ON MONTH
//    GET /api/v1/salary-reports/lop-waiver-mom
//    Query: month, year, months (trailing window, default 6), organizationID?, departmentID?
//
//    The grid an owner actually asks for: one row per employee, one cell per
//    month, showing LOP carried vs LOP waived vs rupees forgiven. Repeat
//    offenders and repeatedly-forgiven employees both surface as a horizontal
//    streak, which no single-month report can show.
// ─────────────────────────────────────────────────────────────────────────────
export const HandleLopWaiverMoM = async (req, res) => {
    try {
        const { organizationID, departmentID } = req.query;
        const win = buildMonthWindow({ ...req.query, months: req.query.months || 6 });
        if (win.error) return res.status(400).json({ success: false, message: win.error });

        const { orgIDs, error } = await resolveReportOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const rawCalcs = await SalaryCalculation.find({ organizationID: { $in: orgIDs }, $or: win.pairs })
            .select([
                "employee month year lopDays autoLopDays manualLopDays manualLopReason",
                "waivedDeductionDates perDaySalary finalPayableSalary netPay grossSalary attendanceExempt",
            ].join(" "))
            .lean();

        // Employees are looked up by the exact set the in-scope calculations reference —
        // NOT re-scoped by organizationID. A deputed employee's SalaryCalculation.organizationID
        // is the BILLING org (already what scopes the query above); Employee.organizationID
        // is their permanent HOME org, which can differ. Re-scoping this lookup by org
        // independently silently dropped every deputed employee from `empMap` whenever a
        // report was viewed from the billing-org side, showing them as "Unassigned"/"—"
        // despite their cost being correctly found. See
        // [[project_deputation_salarycalc_duplicate]] for the same class of bug already
        // fixed on the calculation-query side of these reports.
        const empQuery = { _id: { $in: rawCalcs.map(c => c.employee) } };
        await applyReportDeptFilter(empQuery, departmentID);
        const empMap = await loadEmployeeMap(empQuery);
        const calcs = await scopeCalcsToDept(rawCalcs, empMap, departmentID);

        // employeeId → periodKey → cell
        const byEmp = new Map();
        for (const c of calcs) {
            const id = String(c.employee);
            if (!byEmp.has(id)) byEmp.set(id, new Map());
            const waived = waivedDaysOf(c);
            const { amount, estimated } = waivedAmountOf(c);
            byEmp.get(id).set(`${c.month}-${c.year}`, {
                lopDays: r2(num(c.lopDays)),
                autoLopDays: c.autoLopDays ?? null,
                waivedDays: waived,
                waivedAmount: amount,
                waivedAmountEstimated: estimated,
                isOverride: c.manualLopDays != null,
                reason: c.manualLopReason || [...new Set((c.waivedDeductionDates || []).map(w => w.reason).filter(Boolean))].join("; "),
                netPay: netOf(c),
            });
        }

        const rows = [];
        for (const [id, cells] of byEmp) {
            const emp = empMap.get(id);
            const monthly = win.pairs.map(p => cells.get(`${p.month}-${p.year}`) || null);
            const totalLop        = monthly.reduce((s, c) => s + (c ? c.lopDays : 0), 0);
            // Sum only cells with a KNOWN waiver figure — a cell can be null
            // (pre-override baseline never snapshotted) without the true amount
            // being zero, so `|| 0` here would silently understate the total.
            const totalWaivedDays = monthly.reduce((s, c) => s + (c && c.waivedDays != null ? c.waivedDays : 0), 0);
            const totalWaivedAmt  = monthly.reduce((s, c) => s + (c && c.waivedAmount != null ? c.waivedAmount : 0), 0);
            const waiverMonths    = monthly.filter(c => (c?.waivedDays || 0) > 0).length;
            const lopMonths       = monthly.filter(c => (c?.lopDays || 0) > 0).length;
            const unknownMonths   = monthly.filter(c => c && c.waivedDays == null).length;

            // Rows with neither LOP, nor a known waiver, nor an unknown-impact
            // override anywhere in the window are noise in a report about exactly
            // those things. An unknown-impact override (e.g. a legacy override to
            // 0 days) must still surface — dropping it here would make a real
            // intervention vanish from the report entirely just because its
            // rupee/day figure can't be reconstructed.
            if (totalLop === 0 && totalWaivedDays === 0 && unknownMonths === 0) continue;

            rows.push({
                employee: empDescriptor(emp, id),
                monthly,
                totalLopDays: r2(totalLop),
                totalWaivedDays: r2(totalWaivedDays),
                totalWaivedAmount: r2(totalWaivedAmt),
                waiverMonths,
                lopMonths,
                unknownMonths,
                // Repeatedly forgiven — the pattern a one-month view structurally cannot show.
                repeatWaiver: waiverMonths >= REPEAT_WAIVER_MONTHS,
            });
        }
        rows.sort((a, b) => b.totalWaivedAmount - a.totalWaivedAmount || b.totalWaivedDays - a.totalWaivedDays);

        const monthTotals = win.pairs.map((p, i) => {
            let lopDays = 0, waivedDays = 0, waivedAmount = 0, employees = 0, unknownRows = 0;
            for (const r of rows) {
                const c = r.monthly[i];
                if (!c) continue;
                employees += 1;
                lopDays += c.lopDays;
                if (c.waivedDays != null) waivedDays += c.waivedDays;
                if (c.waivedAmount != null) waivedAmount += c.waivedAmount;
                else if (c.waivedDays == null) unknownRows += 1;
            }
            return {
                month: p.month, year: p.year,
                label: `${MONTH_LABELS[p.month - 1]} ${String(p.year).slice(2)}`,
                lopDays: r2(lopDays), waivedDays: r2(waivedDays), waivedAmount: r2(waivedAmount), employees,
                unknownRows,
            };
        });

        logAction(req, "READ", "Report", null, "SalaryLopWaiverMoM", null, null,
            `LOP waiver MoM — ${win.pairs.length} month(s), ${rows.length} employee(s)`);

        return res.status(200).json({
            success: true,
            data: rows,
            meta: {
                window: win.pairs.map(p => ({ ...p, label: `${MONTH_LABELS[p.month - 1]} ${String(p.year).slice(2)}` })),
                windowTruncated: win.truncated,
                totalRecords: rows.length,
                monthTotals,
                totalWaivedDays: r2(rows.reduce((s, r) => s + r.totalWaivedDays, 0)),
                totalWaivedAmount: r2(rows.reduce((s, r) => s + r.totalWaivedAmount, 0)),
                repeatWaiverEmployees: rows.filter(r => r.repeatWaiver).length,
                // Cells excluded from every total above because the pre-override
                // baseline was never snapshotted — real intervention, unknown size.
                totalUnknownMonths: rows.reduce((s, r) => s + r.unknownMonths, 0),
            },
        });
    } catch (err) { return fail(res, "lop-waiver-mom", err); }
};

// ─────────────────────────────────────────────────────────────────────────────
// 3. WAIVER BY ACTOR  ("kisne waive kiya")
//    GET /api/v1/salary-reports/waiver-by-actor
//    Query: same window params, organizationID?, departmentID?
//
//    Per-approver totals plus a concentration figure. One person authorising the
//    overwhelming majority of payroll relief is the single most useful internal
//    -control signal this data can produce, and it is invisible in any per-
//    employee view.
// ─────────────────────────────────────────────────────────────────────────────
export const HandleWaiverByActor = async (req, res) => {
    try {
        const { organizationID, departmentID } = req.query;
        const win = buildMonthWindow({ ...req.query, months: req.query.months || 6 });
        if (win.error) return res.status(400).json({ success: false, message: win.error });

        const { orgIDs, error } = await resolveReportOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const [auditEvents, rawCalcs] = await Promise.all([
            SalaryAuditEvent.find({ organizationID: { $in: orgIDs }, $or: win.pairs }).lean(),
            SalaryCalculation.find({ organizationID: { $in: orgIDs }, $or: win.pairs })
                .select("employee month year lopDays autoLopDays manualLopDays manualLopSetBy manualLopSetAt waivedDeductionDates perDaySalary")
                .lean(),
        ]);

        // Employees are looked up by the exact set the in-scope audit events/calculations
        // reference — NOT re-scoped by organizationID. A deputed employee's
        // SalaryCalculation.organizationID is the BILLING org (already what scopes the
        // queries above); Employee.organizationID is their permanent HOME org, which can
        // differ. Re-scoping this lookup by org independently silently dropped every
        // deputed employee from `empMap` whenever a report was viewed from the billing-org
        // side, showing them as "Unassigned"/"—" despite their cost being correctly found.
        // See [[project_deputation_salarycalc_duplicate]] for the same class of bug already
        // fixed on the calculation-query side of these reports.
        const empIds = new Set([...auditEvents.map(e => String(e.employee)), ...rawCalcs.map(c => String(c.employee))]);
        const empQuery = { _id: { $in: [...empIds] } };
        await applyReportDeptFilter(empQuery, departmentID);
        const empMap = await loadEmployeeMap(empQuery);

        const calcs = await scopeCalcsToDept(rawCalcs, empMap, departmentID);
        const inScope = new Set(calcs.map(c => String(c._id)));

        // actorKey → aggregate. Unattributable relief is bucketed under a single
        // explicit "Not recorded" actor rather than dropped — hiding it would make
        // the attributed totals look complete when they are not.
        const UNATTRIBUTED = "__unattributed__";
        const agg = new Map();
        const bump = (actorId, patch) => {
            const key = actorId ? String(actorId) : UNATTRIBUTED;
            if (!agg.has(key)) {
                agg.set(key, {
                    actorId: actorId ? String(actorId) : null,
                    actions: 0, daysWaived: 0, amountWaived: 0,
                    employees: new Set(), byType: {}, bySource: {},
                    firstAt: null, lastAt: null, bulkActions: 0,
                    // Actions this actor genuinely took, whose day/rupee size can't be
                    // reconstructed (legacy override, no pre-snapshot baseline). Tracked
                    // separately so their impact is disclosed as "unknown", never folded
                    // into daysWaived/amountWaived as an implicit, wrong zero.
                    unknownImpactActions: 0,
                    // Per-action rows behind this actor's totals — "who exactly, doing what,
                    // when" — for the drill-down. Not paginated: bounded by one actor's one-
                    // month action count, same reasoning as Executive Insights' own status
                    // drill-downs (an SME tenant's month, not a standalone report).
                    detail: [],
                });
            }
            const a = agg.get(key);
            a.actions += 1;
            a.daysWaived += patch.days || 0;
            a.amountWaived += patch.amount || 0;
            if (patch.unknown) a.unknownImpactActions += 1;
            if (patch.employee) a.employees.add(String(patch.employee));
            if (patch.type)   a.byType[patch.type]     = (a.byType[patch.type] || 0) + 1;
            if (patch.source) a.bySource[patch.source] = (a.bySource[patch.source] || 0) + 1;
            if (patch.source === "BULK_LOP" || patch.source === "BULK_REVISE") a.bulkActions += 1;
            if (patch.at) {
                const t = new Date(patch.at);
                if (!a.firstAt || t < a.firstAt) a.firstAt = t;
                if (!a.lastAt  || t > a.lastAt)  a.lastAt  = t;
            }
            a.detail.push({
                employee: patch.employee ? String(patch.employee) : null,
                type: patch.type || null, source: patch.source || null, at: patch.at || null,
                days: patch.unknown ? null : (patch.days || 0),
                amount: patch.unknown ? null : (patch.amount || 0),
                unknown: !!patch.unknown,
            });
        };

        // One revise/bulk/quick call can write MULTIPLE audit-event rows — e.g. a manual LOP
        // override that ALSO waives a late penalty produces both a MANUAL_LOP row and a
        // LATE_PENALTY_WAIVER row. `salaryWaiverAudit.js`'s recordWaiverAudit stamps every row
        // from that ONE call with the SAME shared `salaryImpact` (the whole action's net-pay
        // change) — correct for auditing "what changed", but summing `amount` per EVENT here
        // double-counts the same rupees under each event type. Verified against live data: one
        // action (net pay 16,927.97 → 26,980.26) produced a MANUAL_LOP row and a
        // LATE_PENALTY_WAIVER row; naively summing both inflated one actor's month from a real
        // ~₹2,04,510 to ~₹2,91,099. Fix: attribute the rupee amount ONCE per distinct action
        // (calculationID + at — identical across every row `recordWaiverAudit` writes in one
        // call) — `days`/`byType`/`bySource` still increment per event, since "how many kinds
        // of intervention" and "how much money" are genuinely different questions.
        const covered = new Set();
        const amountAttributedFor = new Set();
        for (const ev of auditEvents) {
            if (!inScope.has(String(ev.calculationID))) continue;
            covered.add(`${ev.calculationID}|${ev.eventType}`);
            const actionKey = `${ev.calculationID}|${ev.at ? new Date(ev.at).getTime() : String(ev._id)}`;
            const alreadyCounted = amountAttributedFor.has(actionKey);
            if (!alreadyCounted) amountAttributedFor.add(actionKey);
            const amount = alreadyCounted ? 0 : Math.max(0, num(ev.salaryImpact));
            bump(ev.actorId, {
                days: Math.max(0, num(ev.lopDaysWaived)),
                amount,
                employee: ev.employee, type: ev.eventType, source: ev.source, at: ev.at,
            });
        }

        for (const c of calcs) {
            if (c.manualLopDays != null && !covered.has(`${c._id}|MANUAL_LOP`)) {
                // A legacy override with no autoLopDays snapshot has a real, unknown
                // impact — NOT zero. Passing days:0 here would silently attribute
                // "0 days waived" to an actor who genuinely overrode this employee's
                // LOP, making their true impact invisible in both the row and the
                // org-wide total. Omit the numeric contribution and flag it instead.
                const isUnknown = c.autoLopDays == null;
                const days = isUnknown ? undefined : Math.max(0, num(c.autoLopDays) - num(c.manualLopDays));
                bump(c.manualLopSetBy, {
                    days, amount: isUnknown ? undefined : days * num(c.perDaySalary),
                    employee: c.employee, type: "MANUAL_LOP", source: "UNKNOWN", at: c.manualLopSetAt,
                    unknown: isUnknown,
                });
            }
            if ((c.waivedDeductionDates || []).length && !covered.has(`${c._id}|DATE_WAIVER`)) {
                // Attribute each stamped entry to its own actor; entries with no
                // stamp fall to the unattributed bucket instead of borrowing one.
                for (const w of c.waivedDeductionDates) {
                    bump(w.waivedBy, {
                        days: num(w.waiveDays) || 1,
                        amount: Math.max(0, num(w.amount)),
                        employee: c.employee, type: "DATE_WAIVER", source: "UNKNOWN", at: w.waivedAt,
                    });
                }
            }
        }

        const actorMap = await resolveActorNames([...agg.keys()].filter(k => k !== UNATTRIBUTED));
        const data = [...agg.entries()].map(([key, a]) => {
            const resolved = key === UNATTRIBUTED ? null : actorMap.get(key);
            return {
                actor: {
                    _id: a.actorId,
                    name: key === UNATTRIBUTED ? "Not recorded (pre-audit)" : (resolved?.name || "Unknown user"),
                    role: resolved?.role || "",
                    attributable: key !== UNATTRIBUTED,
                },
                actions: a.actions,
                employeesTouched: a.employees.size,
                daysWaived: r2(a.daysWaived),
                amountWaived: r2(a.amountWaived),
                unknownImpactActions: a.unknownImpactActions,
                bulkActions: a.bulkActions,
                byType:   Object.entries(a.byType).map(([k, v]) => ({ key: k, label: EVENT_LABELS[k] || k, count: v })),
                bySource: Object.entries(a.bySource).map(([k, v]) => ({ key: k, label: SOURCE_LABELS[k] || k, count: v })),
                detail: a.detail
                    .map(d => ({
                        employee: empDescriptor(d.employee ? empMap.get(d.employee) : null, d.employee),
                        type: d.type, typeLabel: EVENT_LABELS[d.type] || d.type,
                        source: d.source, sourceLabel: SOURCE_LABELS[d.source] || d.source,
                        at: d.at, days: d.days, amount: d.amount, unknown: d.unknown,
                    }))
                    .sort((x, y) => new Date(y.at || 0) - new Date(x.at || 0)),
                firstAt: a.firstAt, lastAt: a.lastAt,
            };
        }).sort((x, y) => y.amountWaived - x.amountWaived || y.actions - x.actions);

        const totalAmount = data.reduce((s, d) => s + d.amountWaived, 0);
        const attributable = data.filter(d => d.actor.attributable);
        const topActor = attributable[0] || null;

        logAction(req, "READ", "Report", null, "SalaryWaiverByActor", null, null,
            `Waiver by actor — ${win.pairs.length} month(s), ${data.length} actor(s)`);

        return res.status(200).json({
            success: true,
            data,
            meta: {
                window: win.pairs, windowTruncated: win.truncated,
                totalActors: attributable.length,
                totalActions: data.reduce((s, d) => s + d.actions, 0),
                totalDaysWaived: r2(data.reduce((s, d) => s + d.daysWaived, 0)),
                totalAmountWaived: r2(totalAmount),
                unattributedAmount: r2(data.find(d => !d.actor.attributable)?.amountWaived || 0),
                // Real actions whose day/rupee size is unrecoverable — excluded from
                // every total above, disclosed here so the totals are never mistaken
                // for complete.
                unknownImpactActions: data.reduce((s, d) => s + d.unknownImpactActions, 0),
                // Share of all forgiven money authorised by the single busiest approver.
                topActorName: topActor?.actor.name || null,
                topActorSharePct: totalAmount > 0 && topActor
                    ? Number(((topActor.amountWaived / totalAmount) * 100).toFixed(1))
                    : null,
            },
        });
    } catch (err) { return fail(res, "waiver-by-actor", err); }
};

// ─────────────────────────────────────────────────────────────────────────────
// 4. LOP COST & SALARY IMPACT
//    GET /api/v1/salary-reports/lop-cost-impact
//    Query: window params, organizationID?, departmentID?
//
//    What LOP actually saved, what waivers gave back, and what the month would
//    have cost had nothing been forgiven — per month and per department.
// ─────────────────────────────────────────────────────────────────────────────
export const HandleLopCostImpact = async (req, res) => {
    try {
        const { organizationID, departmentID } = req.query;
        const win = buildMonthWindow({ ...req.query, months: req.query.months || 6 });
        if (win.error) return res.status(400).json({ success: false, message: win.error });

        const { orgIDs, error } = await resolveReportOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const rawCalcs = await SalaryCalculation.find({ organizationID: { $in: orgIDs }, $or: win.pairs })
            .select("employee organizationID month year lopDays autoLopDays manualLopDays waivedDeductionDates perDaySalary grossSalary finalPayableSalary netPay totalDaysInMonth")
            .lean();

        // Employees are looked up by the exact set the in-scope calculations reference —
        // NOT re-scoped by organizationID. A deputed employee's SalaryCalculation.organizationID
        // is the BILLING org (already what scopes the query above); Employee.organizationID
        // is their permanent HOME org, which can differ. Re-scoping this lookup by org
        // independently silently dropped every deputed employee from `empMap` whenever a
        // report was viewed from the billing-org side, showing them as "Unassigned"/"—"
        // despite their cost being correctly found. See
        // [[project_deputation_salarycalc_duplicate]] for the same class of bug already
        // fixed on the calculation-query side of these reports.
        const empQuery = { _id: { $in: rawCalcs.map(c => c.employee) } };
        await applyReportDeptFilter(empQuery, departmentID);
        const empMap = await loadEmployeeMap(empQuery);
        const calcs = await scopeCalcsToDept(rawCalcs, empMap, departmentID);

        const blank = () => ({
            employees: new Set(), lopDays: 0, lopAmount: 0,
            waivedDays: 0, waivedAmount: 0, netPaid: 0, estimatedRows: 0,
            // Records where a manual LOP override exists but its pre-override
            // baseline (autoLopDays) was never snapshotted — pre-dates that field.
            // Their waived days/amount are UNKNOWN, not zero, and must not be
            // silently summed as zero: that would understate every bucket's total
            // by exactly the forgiven days on every legacy override, with no sign
            // anything was left out. Counted separately and disclosed in `meta`.
            unknownWaiverRows: 0,
        });
        const byMonth = new Map(win.pairs.map(p => [`${p.month}-${p.year}`, { ...blank(), month: p.month, year: p.year }]));
        const byDept = new Map();
        const byOrg = new Map();
        const org = blank();

        for (const c of calcs) {
            const emp = empMap.get(String(c.employee));
            const lopDays = num(c.lopDays);
            // LOP is charged at the record's own per-day rate. Not read off a
            // deduction field: on the pro-rated model the LOP lives inside a
            // reduced gross and never appears as a deduction line at all.
            const lopAmount = r2(lopDays * num(c.perDaySalary));
            const { amount: wAmt, estimated } = waivedAmountOf(c);
            const rawWDays = waivedDaysOf(c);
            const wDays = rawWDays || 0;
            const isUnknownWaiver = rawWDays == null;

            const apply = (bucket) => {
                bucket.employees.add(String(c.employee));
                bucket.lopDays += lopDays;
                bucket.lopAmount += lopAmount;
                bucket.waivedDays += wDays;
                bucket.waivedAmount += (wAmt || 0);
                bucket.netPaid += netOf(c);
                if (estimated) bucket.estimatedRows += 1;
                if (isUnknownWaiver) bucket.unknownWaiverRows += 1;
            };

            apply(org);
            const mk = `${c.month}-${c.year}`;
            if (byMonth.has(mk)) apply(byMonth.get(mk));

            const deptName = emp?.department?.name || "Unassigned";
            if (!byDept.has(deptName)) byDept.set(deptName, { ...blank(), department: deptName });
            apply(byDept.get(deptName));

            // Per-company breakdown alongside the combined total — a Group-level
            // owner sees BOTH in one response: `totals` is the whole hierarchy
            // rolled up, `organizations` is each company under it individually.
            // Meaningless (and omitted) for a single-company tenant.
            const orgKey = String(c.organizationID || emp?.organizationID?._id || "");
            const orgName = emp?.organizationID?.name || "Unassigned";
            if (!byOrg.has(orgKey)) byOrg.set(orgKey, { ...blank(), organizationID: orgKey, organization: orgName });
            apply(byOrg.get(orgKey));
        }

        const shape = (b, extra = {}) => ({
            ...extra,
            employees: b.employees.size,
            lopDays: r2(b.lopDays),
            lopAmount: r2(b.lopAmount),
            waivedDays: r2(b.waivedDays),
            waivedAmount: r2(b.waivedAmount),
            netPaid: r2(b.netPaid),
            // What payroll would have been had nothing been forgiven.
            netWithoutWaiver: r2(b.netPaid - b.waivedAmount),
            estimatedRows: b.estimatedRows,
            unknownWaiverRows: b.unknownWaiverRows,
        });

        const monthly = win.pairs.map(p => {
            const b = byMonth.get(`${p.month}-${p.year}`);
            return shape(b, { month: p.month, year: p.year, label: `${MONTH_LABELS[p.month - 1]} ${String(p.year).slice(2)}` });
        });
        const departments = [...byDept.values()]
            .map(b => shape(b, { department: b.department }))
            .sort((a, b) => b.waivedAmount - a.waivedAmount);
        // Per-company rows — omitted entirely (not just empty) when the resolved
        // scope is a single organization, so the frontend can tell "not applicable"
        // apart from "group of one with nothing to show".
        const organizationsBreakdown = orgIDs.length > 1
            ? [...byOrg.values()].map(b => shape(b, { organizationID: b.organizationID, organization: b.organization }))
                .sort((a, b) => b.waivedAmount - a.waivedAmount)
            : null;

        logAction(req, "READ", "Report", null, "SalaryLopCostImpact", null, null,
            `LOP cost & impact — ${win.pairs.length} month(s)`);

        return res.status(200).json({
            success: true,
            data: monthly,
            meta: {
                window: win.pairs, windowTruncated: win.truncated,
                // `totals` is the WHOLE resolved scope rolled up — for a Group-level
                // owner viewing "All Companies" this is the group total; for a single
                // company it is that company's total. `organizations` (below) is the
                // same figures broken out per company, so both views are available
                // from one request without re-querying.
                totals: shape(org),
                departments,
                organizations: organizationsBreakdown,
                scopedOrganizations: orgIDs.length,
                // Share of attendance-derived LOP that was forgiven rather than charged.
                waiverRatePct: org.lopDays + org.waivedDays > 0
                    ? Number(((org.waivedDays / (org.lopDays + org.waivedDays)) * 100).toFixed(1))
                    : 0,
            },
        });
    } catch (err) { return fail(res, "lop-cost-impact", err); }
};

// ─────────────────────────────────────────────────────────────────────────────
// 5. SALARY HOLD REGISTER
//    GET /api/v1/salary-reports/hold-register
//    Query: window params, organizationID?, departmentID?, status? (held|released|all)
//
//    Money withheld from employees, how long it has been withheld, who withheld
//    it and who released it. Sourced entirely from holdHistory, which is already
//    append-only with full provenance.
// ─────────────────────────────────────────────────────────────────────────────
export const HandleHoldRegister = async (req, res) => {
    try {
        const { organizationID, departmentID, status = "all" } = req.query;
        // Bad status value must not silently fall through the held/released ternary
        // below and get reinterpreted as "released" — reject it outright.
        if (!["all", "held", "released"].includes(status))
            return res.status(400).json({ success: false, message: "status must be one of: all, held, released" });
        const win = buildMonthWindow({ ...req.query, months: req.query.months || 6 });
        if (win.error) return res.status(400).json({ success: false, message: win.error });

        const { orgIDs, error } = await resolveReportOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const rawCalcs = await SalaryCalculation.find({
            organizationID: { $in: orgIDs },
            $or: win.pairs,
            // Currently held, or held at some point in the past.
            $and: [{ $or: [{ isHold: true }, { "holdHistory.0": { $exists: true } }] }],
        })
            .select("employee month year isHold holdReason heldBy heldByModel heldAt holdReleasedBy holdReleasedByModel holdReleasedAt holdHistory finalPayableSalary netPay grossSalary")
            .lean();

        // Employees are looked up by the exact set the in-scope calculations reference —
        // NOT re-scoped by organizationID. A deputed employee's SalaryCalculation.organizationID
        // is the BILLING org (already what scopes the query above); Employee.organizationID
        // is their permanent HOME org, which can differ. Re-scoping this lookup by org
        // independently silently dropped every deputed employee from `empMap` whenever a
        // report was viewed from the billing-org side, showing them as "Unassigned"/"—"
        // despite their cost being correctly found. See
        // [[project_deputation_salarycalc_duplicate]] for the same class of bug already
        // fixed on the calculation-query side of these reports.
        const empQuery = { _id: { $in: rawCalcs.map(c => c.employee) } };
        await applyReportDeptFilter(empQuery, departmentID);
        const empMap = await loadEmployeeMap(empQuery);
        const calcs = await scopeCalcsToDept(rawCalcs, empMap, departmentID);

        const now = new Date();
        const actorIds = [];
        for (const c of calcs) {
            actorIds.push(c.heldBy, c.holdReleasedBy, ...(c.holdHistory || []).map(h => h.by));
        }
        const actorMap = await resolveActorNames(actorIds);
        const nameOf = (id, fallbackName) =>
            fallbackName || (id ? actorMap.get(String(id))?.name || "Unknown user" : "Not recorded");

        const data = calcs.map(c => {
            const emp = empMap.get(String(c.employee));
            const history = (c.holdHistory || []).slice().sort((a, b) => new Date(a.at) - new Date(b.at));
            const lastHold    = [...history].reverse().find(h => h.action === "hold");
            const lastRelease = [...history].reverse().find(h => h.action === "release");
            const heldAt = c.heldAt || lastHold?.at || null;
            const releasedAt = c.isHold ? null : (c.holdReleasedAt || lastRelease?.at || null);
            // Still held → ageing to today. Released → how long it was withheld.
            const endRef = c.isHold ? now : releasedAt;
            const daysOnHold = heldAt && endRef
                ? Math.max(0, Math.round((new Date(endRef) - new Date(heldAt)) / 86400000))
                : null;

            return {
                employee: empDescriptor(emp, String(c.employee)),
                month: c.month, year: c.year,
                periodLabel: `${MONTH_LABELS[c.month - 1]} ${c.year}`,
                amountHeld: netOf(c),
                grossSalary: num(c.grossSalary),
                isHold: !!c.isHold,
                statusLabel: c.isHold ? "On Hold" : "Released",
                holdReason: c.holdReason || lastHold?.reason || "",
                heldBy: nameOf(c.heldBy || lastHold?.by, lastHold?.byName),
                heldAt,
                releaseReason: lastRelease?.reason || "",
                releasedBy: c.isHold ? null : nameOf(c.holdReleasedBy || lastRelease?.by, lastRelease?.byName),
                releasedAt,
                daysOnHold,
                // A hold with no stated reason is an audit failure regardless of amount.
                missingReason: !(c.holdReason || lastHold?.reason || "").trim(),
                holdCount: history.filter(h => h.action === "hold").length,
                history: history.map(h => ({
                    action: h.action, at: h.at, reason: h.reason || "",
                    by: nameOf(h.by, h.byName),
                })),
                calculationID: String(c._id),
            };
        }).filter(r => status === "all" || (status === "held" ? r.isHold : !r.isHold))
          .sort((a, b) => (b.isHold - a.isHold) || (b.daysOnHold || 0) - (a.daysOnHold || 0));

        const currentlyHeld = data.filter(r => r.isHold);

        logAction(req, "READ", "Report", null, "SalaryHoldRegister", null, null,
            `Hold register — ${win.pairs.length} month(s), ${data.length} record(s)`);

        return res.status(200).json({
            success: true,
            data,
            meta: {
                window: win.pairs, windowTruncated: win.truncated,
                totalRecords: data.length,
                currentlyHeldCount: currentlyHeld.length,
                currentlyHeldAmount: r2(currentlyHeld.reduce((s, r) => s + r.amountHeld, 0)),
                releasedCount: data.length - currentlyHeld.length,
                // Held past a month with no release is where an unpaid employee turns
                // into a dispute — surfaced as its own number, not buried in the list.
                agedOver30: currentlyHeld.filter(r => (r.daysOnHold || 0) > HOLD_AGEING_DAYS).length,
                missingReasonCount: data.filter(r => r.missingReason).length,
            },
        });
    } catch (err) { return fail(res, "hold-register", err); }
};

// ─────────────────────────────────────────────────────────────────────────────
// 6. SALARY HEAD-WISE SUMMARY (component register)
//    GET /api/v1/salary-reports/component-summary
//    Query: month, year, organizationID?, departmentID?
//
//    Every earning and deduction head with its org-wide total and headcount —
//    the greytHR "salary head-wise" view. Statutory rows carry set === null and
//    are folded in from the statutory block so the sheet reconciles to gross.
// ─────────────────────────────────────────────────────────────────────────────
export const HandleComponentSummary = async (req, res) => {
    try {
        const { month, year, organizationID, departmentID } = req.query;
        const parsed = parseMonthYear(month, year);
        if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
        const { m, y } = parsed;

        const { orgIDs, error } = await resolveReportOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const rawCalcs = await SalaryCalculation.find({ organizationID: { $in: orgIDs }, month: m, year: y })
            .select("employee salarySetsBreakdown statutory grossSalary totalEarnings totalDeductions finalPayableSalary netPay overtimePay arrearAmount incentiveAmount reimbursementAmount manualAdjustmentAmount")
            .lean();

        // Employees are looked up by the exact set the in-scope calculations reference —
        // NOT re-scoped by organizationID. A deputed employee's SalaryCalculation.organizationID
        // is the BILLING org (already what scopes the query above); Employee.organizationID
        // is their permanent HOME org, which can differ. Re-scoping this lookup by org
        // independently silently dropped every deputed employee from `empMap` whenever a
        // report was viewed from the billing-org side, showing them as "Unassigned"/"—"
        // despite their cost being correctly found. See
        // [[project_deputation_salarycalc_duplicate]] for the same class of bug already
        // fixed on the calculation-query side of these reports.
        const empQuery = { _id: { $in: rawCalcs.map(c => c.employee) } };
        await applyReportDeptFilter(empQuery, departmentID);
        const empMap = await loadEmployeeMap(empQuery);
        const calcs = await scopeCalcsToDept(rawCalcs, empMap, departmentID);

        const heads = new Map(); // "type|name" → { name, type, total, employees }
        const addHead = (name, type, amount) => {
            if (!name || !Number.isFinite(Number(amount)) || Number(amount) === 0) return;
            const key = `${type}|${name}`;
            if (!heads.has(key)) heads.set(key, { name, type, total: 0, employees: 0 });
            const h = heads.get(key);
            h.total += Number(amount);
            h.employees += 1;
        };

        for (const c of calcs) {
            for (const item of (c.salarySetsBreakdown || [])) {
                const type = String(item.type).toLowerCase() === "deduction" ? "Deduction" : "Earning";
                // Statutory rows are pushed into the breakdown with set === null by the
                // engine. Skipping them here and taking them from the statutory block
                // below is what stops PF/PT/TDS being counted twice.
                if (!item.set) continue;
                addHead(item.name, type, item.amount);
            }
            const s = c.statutory || {};
            addHead("Provident Fund (Employee)", "Deduction", s.pfEmployee);
            addHead("ESI (Employee)",            "Deduction", s.esiEmployee);
            addHead("Professional Tax",          "Deduction", s.pt);
            addHead("Labour Welfare Fund",       "Deduction", s.lwfEmployee);
            addHead("TDS / Income Tax",          "Deduction", s.tds);
            addHead("Overtime Pay",              "Earning",   c.overtimePay);
            addHead("Arrears",                   "Earning",   c.arrearAmount);
            addHead("Incentive / Bonus",         "Earning",   c.incentiveAmount);
            addHead("Reimbursement",             "Earning",   c.reimbursementAmount);
            addHead("Manual Adjustment",         "Earning",   c.manualAdjustmentAmount);
            // Employer-side contributions are cost to the company, not employee
            // deductions — kept as their own type so they never net into gross.
            addHead("PF (Employer)",   "Employer Cost", s.pfEmployer);
            addHead("ESI (Employer)",  "Employer Cost", s.esiEmployer);
            addHead("EDLI",            "Employer Cost", s.pfEDLI);
            addHead("PF Admin Charges","Employer Cost", s.pfAdminCharges);
            addHead("LWF (Employer)",  "Employer Cost", s.lwfEmployer);
        }

        const data = [...heads.values()]
            .map(h => ({ ...h, total: r2(h.total), average: r2(h.total / Math.max(1, h.employees)) }))
            .sort((a, b) => a.type.localeCompare(b.type) || b.total - a.total);

        const sumOf = (type) => r2(data.filter(d => d.type === type).reduce((s, d) => s + d.total, 0));

        logAction(req, "READ", "Report", null, "SalaryComponentSummary", null, null,
            `Salary head-wise summary — ${m}/${y}, ${data.length} head(s)`);

        return res.status(200).json({
            success: true,
            data,
            meta: {
                month: m, year: y,
                totalRecords: data.length,
                employeesProcessed: calcs.length,
                totalEarnings:    sumOf("Earning"),
                totalDeductions:  sumOf("Deduction"),
                totalEmployerCost: sumOf("Employer Cost"),
                grossPayroll: r2(calcs.reduce((s, c) => s + num(c.grossSalary), 0)),
                netPayroll:   r2(calcs.reduce((s, c) => s + netOf(c), 0)),
            },
        });
    } catch (err) { return fail(res, "component-summary", err); }
};

// ─────────────────────────────────────────────────────────────────────────────
// 7. PAYROLL COST BY DIMENSION
//    GET /api/v1/salary-reports/cost-by-dimension
//    Query: month, year, groupBy (department|designation|organization), organizationID?
//
//    Where the payroll rupee goes, including employer-side statutory, which the
//    net-pay-only views leave out — so "cost to company" is actually cost.
// ─────────────────────────────────────────────────────────────────────────────
export const HandleCostByDimension = async (req, res) => {
    try {
        const { month, year, organizationID, departmentID, designationID, groupBy = "department" } = req.query;
        if (!["department", "designation", "organization"].includes(groupBy))
            return res.status(400).json({ success: false, message: "groupBy must be department, designation or organization" });
        const parsed = parseMonthYear(month, year);
        if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
        const { m, y } = parsed;

        const { orgIDs, error } = await resolveReportOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const rawCalcs = await SalaryCalculation.find({ organizationID: { $in: orgIDs }, month: m, year: y })
            .select("employee organizationID grossSalary totalEarnings reimbursementAmount totalDeductions finalPayableSalary netPay statutory overtimePay lopDays autoLopDays waivedDeductionDates perDaySalary manualLopDays")
            .populate("organizationID", "name")
            .lean();

        // Employees are looked up by the exact set the in-scope calculations reference —
        // NOT re-scoped by organizationID. A deputed employee's SalaryCalculation.organizationID
        // is the BILLING org (already what scopes the query above); Employee.organizationID
        // is their permanent HOME org, which can differ. Re-scoping this lookup by org
        // independently silently dropped every deputed employee from `empMap` whenever a
        // report was viewed from the billing-org side, showing them as "Unassigned"/"—"
        // despite their cost being correctly found. See
        // [[project_deputation_salarycalc_duplicate]] for the same class of bug already
        // fixed on the calculation-query side of these reports.
        const empQuery = { _id: { $in: rawCalcs.map(c => c.employee) } };
        await applyReportDeptFilter(empQuery, departmentID);
        // Designations don't nest (unlike departments), so a plain equality match is correct —
        // no roll-down helper needed, same reasoning HandleDataQuality/HandleAttendancePatterns
        // already use for this exact param elsewhere in the Report Builder. A malformed id is
        // ignored, not matched literally (which would silently return zero rows instead of
        // treating a garbage filter as no filter).
        const designationObjId = (designationID && mongoose.Types.ObjectId.isValid(designationID)) ? designationID : null;
        if (designationObjId) empQuery.designation = designationObjId;
        const empMap = await loadEmployeeMap(empQuery);
        let calcs = await scopeCalcsToDept(rawCalcs, empMap, departmentID);
        // Mirrors scopeCalcsToDept's own reasoning above: the Mongo-level `empQuery.designation`
        // match just above ran against each employee's raw record, before `loadEmployeeMap`'s
        // `fillDeputedHostFields` call resolves a deputed-in employee's designation to their
        // HOST value — so a deputed-in employee whose true (host) designation matches the filter
        // could still be missing from empMap, and without this re-check would fall through to
        // the `emp?.designation` ?? "Unassigned" branch below instead of being correctly excluded
        // when their resolved designation does NOT match.
        if (designationObjId) {
            calcs = calcs.filter(c => String(empMap.get(String(c.employee))?.designation?._id || "") === String(designationObjId));
        }

        const buckets = new Map();
        for (const c of calcs) {
            const emp = empMap.get(String(c.employee));
            // Department/designation are per-org masters (see docs/ORG_SCOPE.md) — a
            // group-org selection spans sibling companies that each legitimately have
            // their own "Sales Department". Keying the bucket by NAME merged those
            // separate departments' headcount and cost into one row; keying by _id
            // keeps them apart, and the org name disambiguates the label below.
            //
            // "organization" buckets off the CALCULATION's own `organizationID` — the
            // billing org this specific payroll cost is actually attributed to — not the
            // employee's home `organizationID`. For a deputed employee those differ; the
            // calc's own field is the authoritative, historically-correct one (it reflects
            // whichever org was billed AT THE TIME, not the employee's current org state),
            // and unlike `emp?.organizationID` it needs no join to have been correct.
            const bucket   = groupBy === "department"  ? emp?.department
                            : groupBy === "designation" ? emp?.designation
                            : c.organizationID;
            const key      = bucket?._id?.toString() || "unassigned";
            const orgName  = groupBy === "organization" ? "" : (emp?.organizationID?.name || "");
            if (!buckets.has(key)) {
                buckets.set(key, {
                    name: bucket?.name || "Unassigned", organizationName: orgName,
                    headcount: 0, gross: 0, costBasis: 0, deductions: 0, net: 0,
                    overtime: 0, employerStatutory: 0, lopDays: 0, waivedDays: 0, waivedAmount: 0,
                    // A legacy manual-LOP override with no autoLopDays snapshot has a real,
                    // UNKNOWN waived amount (see waivedAmountOf's own doc comment) — same class
                    // of row HandleLopCostImpact already tracks separately as
                    // `unknownWaiverRows` rather than silently folding into the sum as 0.
                    unknownWaiverRows: 0,
                });
            }
            const b = buckets.get(key);
            const s = c.statutory || {};
            b.headcount += 1;
            b.gross += num(c.grossSalary);
            // costToCompany was built from `gross` (grossSalary) alone — but
            // salaryEngine.js's own totalEarnings computation is `consistentGross +
            // structuredAdjTotal + totalOvertimePay + weeklyOffWorkingPay + holidayWorkingPay
            // + preservedManualAdj`, i.e. grossSalary is DELIBERATELY the narrower figure and
            // does not carry overtime/adjustments/holiday-working-pay at all. Cost-to-company
            // was therefore silently understating real cost by every one of those components,
            // AND missing reimbursementAmount (confirmed elsewhere never folded into either
            // gross field) — while `payroll-cost-by-department`'s already-verified formula
            // (totalEarnings + employerStatutory + reimbursementAmount, see that handler's own
            // doc comment) got this right. `costBasis` mirrors that exact formula so this
            // report's Cost to Company can no longer disagree with the Payroll & Cost tab for
            // the same org/period. `gross` (grossSalary) is left as its own column — it is a
            // real, narrower figure (base pay before OT/adjustments), not being removed.
            b.costBasis += num(c.totalEarnings) + num(c.reimbursementAmount);
            b.deductions += num(c.totalDeductions);
            b.net += netOf(c);
            b.overtime += num(c.overtimePay);
            // Prefer the engine's own roll-up; fall back to summing the parts for
            // records written before that field existed.
            b.employerStatutory += num(s.totalEmployerStatutory)
                || (num(s.pfEmployer) + num(s.esiEmployer) + num(s.pfEDLI) + num(s.pfAdminCharges) + num(s.lwfEmployer));
            b.lopDays += num(c.lopDays);
            b.waivedDays += waivedDaysOf(c) || 0;
            const { amount: wAmt } = waivedAmountOf(c);
            if (wAmt != null) b.waivedAmount += wAmt;
            else b.unknownWaiverRows += 1;
        }

        const nameCounts = [...buckets.values()].reduce((a, b) => a.set(b.name, (a.get(b.name) || 0) + 1), new Map());
        const rows = [...buckets.values()].map(b => ({
            name: b.name,
            displayName: nameCounts.get(b.name) > 1 && b.organizationName ? `${b.name} (${b.organizationName})` : b.name,
            organizationName: b.organizationName,
            headcount: b.headcount,
            gross: r2(b.gross),
            deductions: r2(b.deductions),
            net: r2(b.net),
            overtime: r2(b.overtime),
            employerStatutory: r2(b.employerStatutory),
            costToCompany: r2(b.costBasis + b.employerStatutory),
            avgCostPerEmployee: r2((b.costBasis + b.employerStatutory) / Math.max(1, b.headcount)),
            lopDays: r2(b.lopDays),
            waivedDays: r2(b.waivedDays),
            waivedAmount: r2(b.waivedAmount),
            unknownWaiverRows: b.unknownWaiverRows,
        })).sort((a, b) => b.costToCompany - a.costToCompany);

        const grandCost = rows.reduce((s, r) => s + r.costToCompany, 0);
        for (const r of rows) r.sharePct = grandCost > 0 ? Number(((r.costToCompany / grandCost) * 100).toFixed(1)) : 0;

        logAction(req, "READ", "Report", null, "SalaryCostByDimension", null, null,
            `Payroll cost by ${groupBy} — ${m}/${y}, ${rows.length} group(s)`);

        return res.status(200).json({
            success: true,
            data: rows,
            meta: {
                month: m, year: y, groupBy,
                totalRecords: rows.length,
                headcount: rows.reduce((s, r) => s + r.headcount, 0),
                totalGross: r2(rows.reduce((s, r) => s + r.gross, 0)),
                totalNet: r2(rows.reduce((s, r) => s + r.net, 0)),
                totalEmployerStatutory: r2(rows.reduce((s, r) => s + r.employerStatutory, 0)),
                totalCostToCompany: r2(grandCost),
                // Real interventions whose rupee size can't be reconstructed (legacy manual-LOP
                // override, no pre-snapshot baseline) — excluded from every waivedAmount above,
                // disclosed here so the totals are never mistaken for complete.
                unknownWaiverRows: rows.reduce((s, r) => s + r.unknownWaiverRows, 0),
            },
        });
    } catch (err) { return fail(res, "cost-by-dimension", err); }
};

// ─────────────────────────────────────────────────────────────────────────────
// 8. ARREARS & ADJUSTMENTS REGISTER
//    GET /api/v1/salary-reports/arrears-adjustments
//    Query: window params, organizationID?, departmentID?
//
//    Every rupee added to or removed from a payslip outside the salary structure
//    — arrears, incentives, reimbursements, manual adjustments and structured
//    adjustment lines — with the reason attached.
// ─────────────────────────────────────────────────────────────────────────────
export const HandleArrearsAdjustments = async (req, res) => {
    try {
        const { organizationID, departmentID } = req.query;
        const win = buildMonthWindow({ ...req.query, months: req.query.months || 1 });
        if (win.error) return res.status(400).json({ success: false, message: win.error });

        const { orgIDs, error } = await resolveReportOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const rawCalcs = await SalaryCalculation.find({
            organizationID: { $in: orgIDs },
            $or: win.pairs,
            // Only records that actually carry an off-structure amount.
            $and: [{
                $or: [
                    { arrearAmount: { $ne: 0 } },
                    { incentiveAmount: { $ne: 0 } },
                    { reimbursementAmount: { $ne: 0 } },
                    { manualAdjustmentAmount: { $ne: 0 } },
                    { "adjustments.0": { $exists: true } },
                ],
            }],
        })
            .select("employee month year arrearAmount incentiveAmount incentiveBreakdown reimbursementAmount manualAdjustmentAmount manualAdjustmentReason adjustments finalPayableSalary netPay grossSalary")
            .lean();

        // Employees are looked up by the exact set the in-scope calculations reference —
        // NOT re-scoped by organizationID. A deputed employee's SalaryCalculation.organizationID
        // is the BILLING org (already what scopes the query above); Employee.organizationID
        // is their permanent HOME org, which can differ. Re-scoping this lookup by org
        // independently silently dropped every deputed employee from `empMap` whenever a
        // report was viewed from the billing-org side, showing them as "Unassigned"/"—"
        // despite their cost being correctly found. See
        // [[project_deputation_salarycalc_duplicate]] for the same class of bug already
        // fixed on the calculation-query side of these reports.
        const empQuery = { _id: { $in: rawCalcs.map(c => c.employee) } };
        await applyReportDeptFilter(empQuery, departmentID);
        const empMap = await loadEmployeeMap(empQuery);
        const calcs = await scopeCalcsToDept(rawCalcs, empMap, departmentID);

        const data = calcs.map(c => {
            const adjustments = (c.adjustments || []).map(a => ({
                category: a.category || "", amount: num(a.amount), type: a.type || "Earning",
            }));
            // Structured adjustment lines net out by type — a Deduction line reduces pay.
            const structuredNet = adjustments.reduce((s, a) => s + (a.type === "Deduction" ? -a.amount : a.amount), 0);
            const total = num(c.arrearAmount) + num(c.incentiveAmount) + num(c.reimbursementAmount)
                + num(c.manualAdjustmentAmount) + structuredNet;
            return {
                employee: empDescriptor(empMap.get(String(c.employee)), String(c.employee)),
                month: c.month, year: c.year,
                periodLabel: `${MONTH_LABELS[c.month - 1]} ${c.year}`,
                arrearAmount: r2(c.arrearAmount),
                incentiveAmount: r2(c.incentiveAmount),
                incentiveBreakdown: (c.incentiveBreakdown || []).map(i => ({ name: i.name || i.type || "", amount: num(i.amount) })),
                reimbursementAmount: r2(c.reimbursementAmount),
                manualAdjustmentAmount: r2(c.manualAdjustmentAmount),
                manualAdjustmentReason: c.manualAdjustmentReason || "",
                adjustments,
                structuredNet: r2(structuredNet),
                totalAdjustment: r2(total),
                netPay: netOf(c),
                // An adjustment with no stated reason is unauditable, and manual
                // adjustments are the easiest line on a payslip to abuse.
                missingReason: num(c.manualAdjustmentAmount) !== 0 && !(c.manualAdjustmentReason || "").trim(),
                calculationID: String(c._id),
            };
        }).sort((a, b) => Math.abs(b.totalAdjustment) - Math.abs(a.totalAdjustment));

        const sum = (k) => r2(data.reduce((s, d) => s + d[k], 0));

        logAction(req, "READ", "Report", null, "SalaryArrearsAdjustments", null, null,
            `Arrears & adjustments — ${win.pairs.length} month(s), ${data.length} record(s)`);

        return res.status(200).json({
            success: true,
            data,
            meta: {
                window: win.pairs, windowTruncated: win.truncated,
                totalRecords: data.length,
                totalArrears: sum("arrearAmount"),
                totalIncentives: sum("incentiveAmount"),
                totalReimbursements: sum("reimbursementAmount"),
                totalManualAdjustments: sum("manualAdjustmentAmount"),
                totalAdjustment: sum("totalAdjustment"),
                missingReasonCount: data.filter(d => d.missingReason).length,
            },
        });
    } catch (err) { return fail(res, "arrears-adjustments", err); }
};

// ─────────────────────────────────────────────────────────────────────────────
// 9. PAYROLL EXCEPTIONS / DATA HEALTH
//    GET /api/v1/salary-reports/payroll-exceptions
//    Query: month, year, organizationID?, departmentID?
//
//    Everything that should be looked at before the month is paid out. Each
//    finding names the employee, the check that fired, and the figure that
//    triggered it — a bare count is not actionable.
// ─────────────────────────────────────────────────────────────────────────────
const EXCEPTION_DEFS = {
    NEGATIVE_OR_ZERO_NET: { severity: "high",   label: "Zero or negative net pay" },
    NET_EXCEEDS_GROSS:    { severity: "medium", label: "Net pay exceeds gross" },
    LOP_EXCEEDS_MONTH:    { severity: "high",   label: "LOP days exceed days in month" },
    OVERRIDE_NO_REASON:   { severity: "medium", label: "Manual LOP override with no reason" },
    WAIVER_NO_REASON:     { severity: "low",    label: "LOP waiver with no reason" },
    HOLD_NO_REASON:       { severity: "medium", label: "Salary held with no reason" },
    HOLD_AGED:            { severity: "high",   label: `Held over ${HOLD_AGEING_DAYS} days` },
    NOT_PROCESSED:        { severity: "high",   label: "Active employee with no salary record" },
    INACTIVE_PAID:        { severity: "medium", label: "Salary processed for a non-active employee" },
    MISSING_BANK:         { severity: "high",   label: "Bank transfer with missing account/IFSC" },
    DUPLICATE_CALC:       { severity: "high",   label: "Duplicate salary record for the month" },
};

export const HandlePayrollExceptions = async (req, res) => {
    try {
        const { month, year, organizationID, departmentID } = req.query;
        const parsed = parseMonthYear(month, year);
        if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
        const { m, y } = parsed;

        const { orgIDs, error } = await resolveReportOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const rawCalcs = await SalaryCalculation.find({ organizationID: { $in: orgIDs }, month: m, year: y })
            .select("employee organizationID billingOrganizationID isDeputed month year grossSalary finalPayableSalary netPay lopDays autoLopDays manualLopDays manualLopReason waivedDeductionDates totalDaysInMonth isHold holdReason heldAt holdHistory")
            .lean();

        // Employees for the CALC rows above are looked up by the exact set those
        // calculations reference — NOT re-scoped by organizationID. A deputed employee's
        // SalaryCalculation.organizationID is the BILLING org (already what scopes the
        // query above); Employee.organizationID is their permanent HOME org, which can
        // differ. Re-scoping this lookup by org independently silently dropped every
        // deputed employee from `empMap` whenever a report was viewed from the billing-org
        // side, showing them as "Unassigned"/"—" despite their cost being correctly found.
        // See [[project_deputation_salarycalc_duplicate]] for the same class of bug already
        // fixed on the calculation-query side of these reports. NOTE: this is deliberately
        // a DIFFERENT query object from `orgScopedEmpQuery` below — the NOT_PROCESSED check
        // has no calc to derive an employee id from, so it genuinely needs its own
        // org-scoped query; that one still only sees an employee under their HOME org (a
        // real, separate, un-fixed gap for a deputed employee with a missing payslip — see
        // that query's own comment).
        const empQuery = { _id: { $in: rawCalcs.map(c => c.employee) } };
        await applyReportDeptFilter(empQuery, departmentID);
        const empMap = await loadEmployeeMap(empQuery);
        const calcs = await scopeCalcsToDept(rawCalcs, empMap, departmentID);

        const now = new Date();
        const findings = [];
        const add = (code, emp, empId, detail, value, calcId) => findings.push({
            code,
            label: EXCEPTION_DEFS[code].label,
            severity: EXCEPTION_DEFS[code].severity,
            employee: empDescriptor(emp, empId),
            detail, value,
            month: m, year: y,
            calculationID: calcId ? String(calcId) : null,
        });

        // Deputation legitimately produces two records for one employee (home +
        // billing org). Only a repeat within the SAME billing org is a duplicate.
        const seen = new Map();
        for (const c of calcs) {
            const emp = empMap.get(String(c.employee));
            const empId = String(c.employee);
            const net = netOf(c);
            const gross = num(c.grossSalary);

            const dupKey = `${empId}|${String(c.billingOrganizationID || c.organizationID)}`;
            if (seen.has(dupKey)) {
                add("DUPLICATE_CALC", emp, empId,
                    `Two records for the same employee in the same billing organization`, 2, c._id);
            } else seen.set(dupKey, c._id);

            if (net <= 0) add("NEGATIVE_OR_ZERO_NET", emp, empId, `Net payable is ${r2(net)}`, r2(net), c._id);
            // Adjustments and OT can legitimately push net past gross; flag only a
            // material gap so a ₹100 incentive does not generate noise every month.
            if (gross > 0 && net > gross * NET_OVER_GROSS_TOL)
                add("NET_EXCEEDS_GROSS", emp, empId, `Net ${r2(net)} vs gross ${r2(gross)}`, r2(net - gross), c._id);

            // Derived from the actual calendar month, never a fixed 30/31 — a
            // February record judged against 31 would hide a real over-count.
            const daysInMonth = num(c.totalDaysInMonth) || new Date(Date.UTC(y, m, 0)).getUTCDate();
            if (num(c.lopDays) > daysInMonth)
                add("LOP_EXCEEDS_MONTH", emp, empId, `${r2(c.lopDays)} LOP days in a ${daysInMonth}-day month`, r2(c.lopDays), c._id);

            if (c.manualLopDays != null && !(c.manualLopReason || "").trim())
                add("OVERRIDE_NO_REASON", emp, empId, `LOP overridden to ${r2(c.manualLopDays)} days`, r2(c.manualLopDays), c._id);

            const unreasoned = (c.waivedDeductionDates || []).filter(w => !(w.reason || "").trim()).length;
            if (unreasoned > 0)
                add("WAIVER_NO_REASON", emp, empId, `${unreasoned} waived date(s) with no reason`, unreasoned, c._id);

            if (c.isHold) {
                if (!(c.holdReason || "").trim())
                    add("HOLD_NO_REASON", emp, empId, `${r2(net)} held with no stated reason`, r2(net), c._id);
                const heldAt = c.heldAt || (c.holdHistory || []).filter(h => h.action === "hold").slice(-1)[0]?.at;
                const days = heldAt ? Math.round((now - new Date(heldAt)) / 86400000) : null;
                if (days != null && days > HOLD_AGEING_DAYS)
                    add("HOLD_AGED", emp, empId, `Held ${days} days — ${r2(net)} unpaid`, days, c._id);
            }

            const status = emp?.status;
            const sep = emp?.separationStatus;
            if (emp && ((status && status !== "Active") || (sep && sep !== "Active")))
                add("INACTIVE_PAID", emp, empId, `Employee status: ${sep && sep !== "Active" ? sep : status}`, r2(net), c._id);

            if (emp && (emp.paymentMode || "Bank") === "Bank" && net > 0
                && (!emp.bankAccountNumber || !emp.ifscCode))
                add("MISSING_BANK", emp, empId,
                    `${!emp.bankAccountNumber ? "Account number" : "IFSC"} missing — ${r2(net)} cannot be transferred`, r2(net), c._id);
        }

        // Active-but-unprocessed. buildPayrollEmployeeQuery is the same filter the
        // calculate run uses (drops payrollApplicable:false, keeps mid-month leavers),
        // so "should have been paid" means exactly what payroll means by it — not a
        // second, drifting definition of an active employee. Unlike `empQuery` above,
        // this genuinely has no calculation to derive an employee id from (that's the
        // whole point — it's finding people who DON'T have one), so it has to stay
        // org-scoped via Employee.organizationID (home org). A deputed employee viewed
        // from their BILLING org who is missing a payslip will not be caught by this
        // specific check — a real, separate gap, not fixed by this pass (see
        // Docs — this would need the same Deputation-aware resolution
        // HandleDeputationRechargeReport already uses via `payrollOrgOf`, not a plain
        // Employee query).
        const orgScopedEmpQuery = { organizationID: { $in: orgIDs } };
        await applyReportDeptFilter(orgScopedEmpQuery, departmentID);
        const payrollQuery = buildPayrollEmployeeQuery({
            monthStartDate: new Date(Date.UTC(y, m - 1, 1)),
            extra: orgScopedEmpQuery,
        });
        const expected = await Employee.find(payrollQuery)
            .populate("department", "name").populate("designation", "name").populate("organizationID", "name")
            .select("firstname lastname empCode department designation organizationID status separationStatus joiningDate")
            .lean();
        const processed = new Set(calcs.map(c => String(c.employee)));
        const monthEnd = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));
        for (const e of expected) {
            if (processed.has(String(e._id))) continue;
            // Someone who joined after the month ended was never due a salary for it.
            if (e.joiningDate && new Date(e.joiningDate) > monthEnd) continue;
            add("NOT_PROCESSED", e, String(e._id), `No salary record for ${MONTH_LABELS[m - 1]} ${y}`, null, null);
        }

        const order = { high: 0, medium: 1, low: 2 };
        findings.sort((a, b) => order[a.severity] - order[b.severity] || a.code.localeCompare(b.code));

        const byCode = Object.entries(
            findings.reduce((acc, f) => { acc[f.code] = (acc[f.code] || 0) + 1; return acc; }, {})
        ).map(([code, count]) => ({ code, label: EXCEPTION_DEFS[code].label, severity: EXCEPTION_DEFS[code].severity, count }))
         .sort((a, b) => order[a.severity] - order[b.severity] || b.count - a.count);

        logAction(req, "READ", "Report", null, "SalaryPayrollExceptions", null, null,
            `Payroll exceptions — ${m}/${y}, ${findings.length} finding(s)`);

        return res.status(200).json({
            success: true,
            data: findings,
            meta: {
                month: m, year: y,
                totalRecords: findings.length,
                employeesProcessed: calcs.length,
                employeesExpected: expected.length,
                high:   findings.filter(f => f.severity === "high").length,
                medium: findings.filter(f => f.severity === "medium").length,
                low:    findings.filter(f => f.severity === "low").length,
                affectedEmployees: new Set(findings.map(f => f.employee._id)).size,
                byCode,
            },
        });
    } catch (err) { return fail(res, "payroll-exceptions", err); }
};

// ─────────────────────────────────────────────────────────────────────────────
// 10. DEPUTATION RECHARGE REPORT (docs/DEPUTATION.md §8)
//    GET /api/v1/salary-reports/deputation-recharge
//    Query: month, year, organizationID?
//
//    Where a deputation's payer org differs from the org the employee actually
//    works at (self-pay needs no recharge — excluded), and `rechargeMode` is not
//    'none': the payer org, the host org, days deputed this month, base cost, and
//    the recharge amount per §8's formula. Read-only — this is the backing
//    schedule for an inter-company debit note, not an accounting entry.
//
//    "Payer" is resolved with the exact same rule payroll itself uses
//    (`payrollOrgOf`, utils/assignmentResolver.js) rather than re-deriving it —
//    the report and the payroll run must never be able to disagree on who paid.
//    Visible if the caller's scope covers EITHER side of the bill (both orgs
//    read, the owner writes — same rule as the deputation register itself).
// ─────────────────────────────────────────────────────────────────────────────
const daysInCalendarMonth = (m, y) => new Date(Date.UTC(y, m, 0)).getUTCDate();

export const HandleDeputationRechargeReport = async (req, res) => {
    try {
        const { month, year, organizationID } = req.query;
        const parsed = parseMonthYear(month, year);
        if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
        const { m, y } = parsed;

        const { orgIDs, error } = await resolveReportOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });
        const orgIdSet = new Set(orgIDs.map(String));

        const { start, end } = utcMonthBounds(m, y);
        const totalDaysInMonth = daysInCalendarMonth(m, y);

        const deputations = await Deputation.find({
            rechargeMode: { $ne: "none" },
            status: { $in: DEPUTATION_RESOLVING_STATUSES },
            startDate: { $lte: end },
            $or: [{ endDate: null }, { endDate: { $gte: start } }],
        })
            .select("employee homeOrganizationID hostOrganizationID payrollOwner payrollOrganizationID rechargeMode rechargeMarginPct rechargeFixedAmount costCenter startDate endDate")
            .populate("employee", "firstname lastname empCode")
            .populate("homeOrganizationID", "name")
            .populate("hostOrganizationID", "name")
            .populate("payrollOrganizationID", "name")
            .lean();

        if (deputations.length === 0) {
            return res.status(200).json({ success: true, data: [], meta: { month: m, year: y, totalRecords: 0, totalRecharge: 0 } });
        }

        const employeeIds = deputations.map(d => d.employee?._id || d.employee).filter(Boolean);
        const calcs = await SalaryCalculation.find({ employee: { $in: employeeIds }, month: m, year: y })
            .select("employee grossSalary statutory")
            .lean();
        const calcByEmployee = new Map(calcs.map(c => [String(c.employee), c]));

        const data = [];
        for (const dep of deputations) {
            const legalOrgID = String(dep.homeOrganizationID?._id || dep.homeOrganizationID || "");
            const hostOrgDoc = dep.hostOrganizationID;
            const hostOrgID = String(hostOrgDoc?._id || hostOrgDoc || "");
            const payerOrgDoc = dep.payrollOwner === "home" ? dep.homeOrganizationID
                : dep.payrollOwner === "other" ? dep.payrollOrganizationID
                : dep.hostOrganizationID;
            const payerOrgID = String(payerOrgDoc?._id || payerOrgDoc || "");
            // Self-pay — the org that works with them is the org that pays them, so
            // there is nothing to recharge regardless of what rechargeMode says.
            if (!payerOrgID || !hostOrgID || payerOrgID === hostOrgID) continue;
            if (!orgIdSet.has(payerOrgID) && !orgIdSet.has(hostOrgID)) continue;

            const depStartMs = new Date(dep.startDate).getTime();
            const depEndMs = dep.endDate ? new Date(dep.endDate).getTime() : end.getTime();
            const windowStartMs = Math.max(depStartMs, start.getTime());
            const windowEndMs = Math.min(depEndMs, end.getTime());
            const daysDeputed = Math.floor((windowEndMs - windowStartMs) / 86400000) + 1;
            if (daysDeputed <= 0) continue;

            const calc = calcByEmployee.get(String(dep.employee?._id || dep.employee));

            let baseCost = 0, rechargeAmount = 0;
            if (dep.rechargeMode === "fixed") {
                baseCost = num(dep.rechargeFixedAmount);
                rechargeAmount = r2(baseCost * (daysDeputed / totalDaysInMonth));
            } else {
                // 'actual' / 'actual_plus_margin' price off the real payroll cost — with
                // no SalaryCalculation for this employee/month yet, there is nothing to
                // price off (not a zero-cost row worth reporting).
                if (!calc) continue;
                const actualCost = num(calc.grossSalary) + num(calc.statutory?.totalEmployerStatutory);
                baseCost = r2(actualCost * (daysDeputed / totalDaysInMonth));
                rechargeAmount = dep.rechargeMode === "actual_plus_margin"
                    ? r2(baseCost * (1 + num(dep.rechargeMarginPct) / 100))
                    : baseCost;
            }

            data.push({
                deputationID: dep._id,
                employee: {
                    _id: dep.employee?._id || dep.employee,
                    name: fullName(dep.employee),
                    empCode: dep.employee?.empCode || "",
                },
                payerOrganization: { _id: payerOrgID, name: payerOrgDoc?.name || "" },
                hostOrganization: { _id: hostOrgID, name: hostOrgDoc?.name || "" },
                legalOrganizationID: legalOrgID,
                rechargeMode: dep.rechargeMode,
                daysDeputed, totalDaysInMonth,
                baseCost,
                marginPct: dep.rechargeMode === "actual_plus_margin" ? num(dep.rechargeMarginPct) : 0,
                rechargeAmount,
                costCenter: dep.costCenter || "",
            });
        }

        data.sort((a, b) =>
            a.payerOrganization.name.localeCompare(b.payerOrganization.name) ||
            a.hostOrganization.name.localeCompare(b.hostOrganization.name) ||
            a.employee.name.localeCompare(b.employee.name));

        logAction(req, "READ", "Report", null, "DeputationRechargeReport", null, null,
            `Deputation recharge report — ${m}/${y}, ${data.length} row(s)`);

        return res.status(200).json({
            success: true,
            data,
            meta: {
                month: m, year: y,
                totalRecords: data.length,
                totalRecharge: r2(data.reduce((s, d) => s + d.rechargeAmount, 0)),
                totalBaseCost: r2(data.reduce((s, d) => s + d.baseCost, 0)),
                orgPairs: new Set(data.map(d => `${d.payerOrganization._id}|${d.hostOrganization._id}`)).size,
            },
        });
    } catch (err) { return fail(res, "deputation-recharge", err); }
};

// ─────────────────────────────────────────────────────────────────────────────
// Filter support — actors and organizations available for the picker.
//    GET /api/v1/salary-reports/filters
// ─────────────────────────────────────────────────────────────────────────────
export const HandleReportFilters = async (req, res) => {
    try {
        const { organizationID } = req.query;
        const { orgIDs, error } = await resolveReportOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        // manualLopSetBy alone misses two real actor sources: per-date waivers stamp
        // their actor on EACH array entry (waivedDeductionDates.waivedBy), and
        // hold/release stamps its actor on holdHistory.by — both are legitimate
        // "who touched this payroll record" answers. Omitting them wouldn't just
        // shrink the filter list, it would make waiver-only approvers impossible to
        // filter by even though their actions are already visible in the audit trail.
        const [actorIdsFromEvents, actorIdsFromManualLop, actorIdsFromWaivers, actorIdsFromHolds] = await Promise.all([
            SalaryAuditEvent.distinct("actorId", { organizationID: { $in: orgIDs } }),
            SalaryCalculation.distinct("manualLopSetBy", { organizationID: { $in: orgIDs } }),
            SalaryCalculation.distinct("waivedDeductionDates.waivedBy", { organizationID: { $in: orgIDs } }),
            SalaryCalculation.distinct("holdHistory.by", { organizationID: { $in: orgIDs } }),
        ]);
        const allActorIds = [...new Set(
            [...actorIdsFromEvents, ...actorIdsFromManualLop, ...actorIdsFromWaivers, ...actorIdsFromHolds]
                .filter(Boolean).map(String)
        )];
        const actorMap = await resolveActorNames(allActorIds);

        return res.status(200).json({
            success: true,
            data: {
                // Iterate the RAW id list, not actorMap.entries() — resolveActorNames'
                // map only contains ids it could resolve to a name (Admin/HR/Employee
                // lookup hit). An id that genuinely performed an action but belongs to
                // a deleted user (or isn't in those 3 collections) would otherwise be
                // silently absent from this picker, even though the SAME id already
                // appears as a real, filterable row in the audit trail and By Approver
                // reports — "can't find the approver" while their actions are visible
                // elsewhere is exactly the kind of gap that erodes trust in the report.
                // `organizationName` lets the frontend disambiguate two same-named approvers
                // from different child companies when `orgIDs` (above) spans more than one org —
                // null for Admin actors, who aren't tied to a single org.
                actors: allActorIds
                    .map(id => ({
                        _id: id,
                        name: actorMap.get(id)?.name || "Unknown user",
                        role: actorMap.get(id)?.role || "",
                        organizationName: actorMap.get(id)?.organizationName || null,
                    }))
                    .sort((a, b) => a.name.localeCompare(b.name)),
                eventTypes: Object.entries(EVENT_LABELS).map(([key, label]) => ({ key, label })),
            },
        });
    } catch (err) { return fail(res, "filters", err); }
};
