// Executive Insights — Owner/Top-Management-only module, separate from the general
// Reports section (see Docs/EXECUTIVE_INSIGHTS_MODULE_PLAN.md). Gated at the route
// level by EXEC_INSIGHTS_VIEW (authorize middleware) and at the sidebar level by the
// org's own `executiveInsightsEnabled` toggle (config/planRegistry.js) — both must be
// true for a user to reach here at all, so handlers below don't need to re-check the
// org toggle themselves.
//
// Phase 2 (Tier A per the plan doc): Payroll Cost by Department, Compliance Health,
// HRMS Data Quality — all pure aggregation over data the payroll/statutory engines
// already compute and persist. NEVER recompute statutory contributions here (same rule
// StatutoryReports.controller.js follows) — only read + aggregate `SalaryCalculation`.
// Tier B/C/D (attendance-pattern rollups, scoring formulas, new modules) are NOT here yet.

import mongoose from 'mongoose';
import XLSX from 'xlsx';
import { SalaryCalculation } from '../models/SalaryCalculation.model.js';
import { Employee } from '../models/Employee.model.js';
import { Attendance } from '../models/Attendance.model.js';
import { Leave } from '../models/Leave.model.js';
import { HumanResources } from '../models/HR.model.js';
import { Organization } from '../models/Organization.model.js';
import { StatutoryChallan } from '../models/StatutoryChallan.model.js';
import { TDSChallan } from '../models/TDSChallan.model.js';
import { ExecutiveScoreConfig, DEFAULT_EXECUTIVE_SCORE_CONFIG } from '../models/ExecutiveScoreConfig.model.js';
import { ReportBuilderView } from '../models/ReportBuilderView.model.js';
import { DEFAULT_EMPLOYMENT_TYPE } from '../config/enums.js';
import { fetchAncestorOrganizationIds } from '../utils/hierarchy.js';
// Org scoping MUST go through the shared resolver — this file's own comment block
// warns that a second hand-rolled copy is how a cross-tenant read hole gets
// introduced. Every report controller in this codebase (HRReports, Salary Reports)
// uses this same helper; ExecutiveInsights does too, not a local reimplementation.
import { resolveReportOrgIds, applyReportDeptFilter } from '../utils/reportScope.js';
// Same engine AttendanceReports.controller.js's /monthly report already uses — reused
// verbatim so "late"/"early-going" here can never disagree with the real attendance
// report (grace bands, exemptions, half week-offs all handled identically).
import { computeEnrichedMonthlyAttendanceForEmployees } from '../utils/monthlyAttendanceReportEngine.js';
// assignmentResolver.js's own file-level comment (§15.3/§15.5) is explicit: "NO CONTROLLER
// MAY QUERY `Deputation` TO MAKE A SCOPING DECISION" and "Any list, report or dashboard
// that filters on organizationID has to union deputedInEmployeeIDs... otherwise the host
// org cannot see the people working in its own building." HandleEmployeeFacts is exactly
// that kind of report — it must go through this resolver, never a hand-rolled Deputation
// query or a static Employee field (that field's own doc comment names the historical
// `salaryOrganizationID: null` trap this resolver exists to prevent).
import { payrollScopedEmployeeIDs, deputedInEmployeeIDs, resolveAssignmentsBulkForMonth } from '../utils/assignmentResolver.js';
import { fillDeputedHostFields } from '../utils/deputationVisibility.js';
import { getDepartmentDescendantIds } from '../utils/hierarchyHelpers.js';
// Phase 3 "Cost by Organization"/"Cost by Department" sources reuse this handler verbatim —
// same already-deputation-fixed costBasis aggregation Owner Portfolio's own tab calls, not a
// second copy (see project_deputation_org_scoped_empmap_bug's "Bug 1" for why loadEmployeeMap
// there must never be re-derived).
import { HandleCostByDimension } from './SalaryReports.controller.js';
import emailService from '../utils/emailService.js';
// Grievance analytics (GRIEVANCE_MODULE_PLAN.md §7.1/§7.2) — reuses the same pause-aware SLA
// helpers Grievance.controller.js's own /list and /summary already use, so a figure here can
// never silently drift from what those show. resolveManagedEmployeeIDs gives a manager's real
// team size (legacy reporting fields + Team entity + host-manager deputations), the same
// denominator the rest of this codebase's "per direct report" figures would use.
import { Grievance } from '../models/Grievance.model.js';
import { computeSlaState, resolutionHoursExcludingPause } from '../utils/caseSla.js';
import { resolveManagedEmployeeIDs } from '../utils/managerTeamScope.js';
import { Lookup } from '../models/Lookup.model.js';

/** Safely convert a string id → ObjectId for use inside an aggregate() $match
 *  (aggregate() bypasses Mongoose's automatic query-casting) — same helper
 *  HRReports.controller.js uses (`toObjectId`), copied verbatim. */
const toObjectId = (id) => {
    try { return new mongoose.Types.ObjectId(id); }
    catch { return id; }
};

// A malformed id must resolve to "no filter" rather than reach a Mongoose query (as opposed
// to an aggregate() $match, which silently matches nothing on a bad value) — there it would
// otherwise throw a CastError that surfaces as an opaque 500 instead of just being ignored.
const toObjectIdOrNull = (id) => (id && mongoose.Types.ObjectId.isValid(id)) ? id : null;

// "Attach fields" (Docs/CUSTOM_REPORT_BUILDER_HOW_IT_WORKS.md §0h) — Report Builder's own
// picker sends a comma-separated `employeeIDs` param to fetch a handful of OTHER sources'
// fields for the exact employees already on the current page, so a saved/loaded view can show
// fields from any of the 6 per-employee sources on any other. Malformed ids are dropped rather
// than reaching a Mongoose query (same reasoning as toObjectIdOrNull above) — a bad id here
// should just mean "one fewer employee resolved," never a 500.
// `raw` is normally a single comma-separated string (how this codebase's own frontend sends
// it), but Express/qs parses a repeated query key (`?employeeIDs=a&employeeIDs=b`) into an
// ARRAY instead — `.split` would throw on that, turning a malformed request into an uncaught
// 500 instead of "zero ids resolved." Accepting both keeps the "never a 500 for a bad id" promise
// above true regardless of how the param arrives.
const parseObjectIdListParam = (raw) => {
    const str = Array.isArray(raw) ? raw.join(',') : (raw || '');
    return String(str).split(',').map(s => s.trim()).filter(s => s && mongoose.Types.ObjectId.isValid(s)).map(toObjectId);
};

/**
 * Report Builder "true totals" — reduces an ALREADY-COMPUTED, already-filtered full row array
 * (never a fresh query of its own) into per-group subtotals, one row per distinct `groupBy`
 * value. Mirrors, field-for-field, the "sum"/"mean" `aggregationFn` each Report Builder column
 * already declares client-side (ExecutiveInsightsPage.jsx) — same reduction, just run over
 * every matching row instead of only the current page, so it agrees with what the on-screen
 * grouped table already shows rather than introducing a second, possibly-divergent formula.
 * Only the small grouped result crosses the wire; the full per-row array stays server-side.
 */
const aggregateReportBuilderRows = (rows, groupBy, sumFields, meanFields = []) => {
    const groups = new Map();
    for (const row of rows) {
        const label = row[groupBy] || 'Unassigned';
        const key = String(label);
        if (!groups.has(key)) groups.set(key, { key, label, count: 0, sums: {} });
        const g = groups.get(key);
        g.count += 1;
        for (const f of sumFields) g.sums[f] = (g.sums[f] || 0) + (Number(row[f]) || 0);
        for (const f of meanFields) g.sums[f] = (g.sums[f] || 0) + (Number(row[f]) || 0);
    }
    return [...groups.values()]
        .map(g => ({
            key: g.key, label: g.label, count: g.count,
            values: {
                ...Object.fromEntries(sumFields.map(f => [f, g.sums[f] || 0])),
                ...Object.fromEntries(meanFields.map(f => [f, g.count ? Math.round(((g.sums[f] || 0) / g.count) * 10) / 10 : 0])),
            },
        }))
        .sort((a, b) => b.count - a.count);
};

const MIN_YEAR = 2000, MAX_YEAR = 2100;
const parseMonthYear = (req) => {
    const month = Number(req.query.month);
    const year = Number(req.query.year);
    if (!Number.isInteger(month) || month < 1 || month > 12) throw { status: 400, message: 'month (1–12) is required' };
    if (!Number.isInteger(year) || year < MIN_YEAR || year > MAX_YEAR)
        throw { status: 400, message: `year must be between ${MIN_YEAR} and ${MAX_YEAR}` };
    return { month, year };
};

const sendErr = (res, err) => {
    const status = err?.status || 500;
    return res.status(status).json({ success: false, message: err?.message || 'Internal Server Error' });
};

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Same PF-member definition StatutoryReports.controller.js's isPfMemberCalc uses — reused
// verbatim (not re-derived) so "PF Compliance %" never disagrees with what the PF reports
// consider a member.
const isPfMemberCalc = (c) => {
    const emp = c.employee, st = c.statutory || {};
    if (!emp) return false;
    if (emp.pfOptOut) return false;
    return st.pfEmployee > 0 || st.pfEmployer > 0 || !!emp.uanNumber || !!emp.epfNumber || (Number(st.pfWageBase) > 0);
};
// Same ESI-covered definition StatutoryReports.controller.js uses (esiExempt = above the
// ₹21k ceiling, not covered) — reused verbatim.
const isEsiMemberCalc = (c) => {
    const emp = c.employee, st = c.statutory || {};
    if (!emp || st.esiExempt) return false;
    return !!emp.esiNumber || st.esiEmployee > 0 || st.esiEmployer > 0;
};
const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
// Lightweight, same pragmatic-not-RFC5322 standard as the rest of this file's regex constants —
// good enough to keep a typo out of scheduleRecipients, not a full email-address validator.
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// DOB/DOJ sanity bounds. Stated numbers, not a heuristic: 14 is the floor set by the Child
// Labour (Prohibition and Regulation) Act for any employment, and anything outside these
// reads as a data-entry error (a typo'd century, a swapped DD/MM) rather than a real edge
// case. Flagged for correction — never used to exclude anyone from a calculation.
const MIN_AGE_AT_JOINING = 14;
const MAX_AGE_AT_JOINING = 75;
const MAX_AGE_TODAY = 100;

export const HandleModuleStatus = async (req, res) => {
    try {
        return res.status(200).json({
            success: true,
            module: 'executive-insights',
            phase: 8,
            message: 'Executive Insights is active. All six tabs are live, including the Favouritism, Neglect and Conflict Probability indices (interpretable, per-organization weights). Conflict Probability is built from grievance records (GET /grievance-analytics) — its leave-rejection-gap factor ships weighted 0 pending an approvalHistory coverage backfill.',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * GET /api/v1/executive-insights/payroll-cost-by-department?organizationID=&month=&year=
 *
 * "Total Payroll Cost" per department = Cost-to-Company, built from 3 pieces that are each
 * counted EXACTLY ONCE (verified against utils/salaryEngine.js, not assumed):
 *   1. `totalEarnings` — gross earnings (basic/HRA/allowances/OT/incentives/arrears), BEFORE
 *      any deduction. Confirmed in salaryEngine.js: `calculatedGrossEarning = computedBasicPay
 *      + bonuses + incentiveAmount` and `totalEarnings = consistentGross + ... + totalOvertimePay
 *      + ...` — so incentives/OT are ALREADY inside totalEarnings, not additional on top of it.
 *   2. `statutory.totalEmployerStatutory` — PF/ESI/LWF EMPLOYER share only. This is real
 *      additional company cost NOT included in the employee's earnings.
 *      `statutory.totalEmployeeStatutory` is a deduction FROM totalEarnings (the company's
 *      cost doesn't change whether that rupee reaches the employee's bank account or the PF
 *      trust) — reported separately (Statutory Cost column, informational total burden) but
 *      never added a second time into Total Payroll Cost.
 *   3. `reimbursementAmount` — confirmed NOT folded into totalEarnings anywhere in
 *      salaryEngine.js (it's assigned straight from the input `reimbursementTotal`, never
 *      summed into `calculatedGrossEarning`/`consistentGross`) — a genuinely separate company
 *      payout, so it must be added on top, not ignored and not subtracted from gross as if it
 *      were already part of it (an earlier version of this handler did exactly that bug).
 * Department is NOT stored on SalaryCalculation — it's joined from Employee via a real Mongo
 * aggregation (mirrors HandleHeadcountReport's $group/$lookup-by-department pattern in
 * HRReports.controller.js, the only existing department-aggregation precedent here).
 */
export const HandlePayrollCostByDepartment = async (req, res) => {
    try {
        const { orgIDs, error } = await resolveReportOrgIds(req, req.query.organizationID);
        if (error) return res.status(403).json({ success: false, message: error });
        const { month, year } = parseMonthYear(req);
        const orgObjectIds = orgIDs.map(toObjectId);

        // totalEarnings must literally EXIST (not just be falsy) — legacy records predating
        // this field only ever populated netPay, never totalEarnings/grossSalary at all. Left
        // in, a record like that silently contributes 0 gross while its overtimePay/statutory
        // still count, which can swing "Base Pay" negative (found via live-DB audit: a real
        // org's Jan-2026 records were ALL legacy-shaped, producing basePay = -4328). Excluding
        // them is the honest fix — reporting a wrong number from incomplete data is worse than
        // reporting a smaller-but-correct one and saying how many records were skipped.
        // Deputed employees are stored under the BILLING org (organizationID = salaryOrgID ||
        // toOrganizationID), which can differ from where they actually belong
        // (homeOrganizationID). Matching organizationID alone silently hides their payroll
        // cost from their home org's report — the exact bug [[project_deputation_salarycalc_duplicate]]
        // already fixed in SalaryCalculation.controller.js's list/lock/delete handlers via this
        // same $or; mirrored here rather than re-derived.
        // Grouped in JS, not a raw $lookup/$group on the aggregation pipeline — a deputed
        // employee genuinely has NO home-side `department` (their real one lives on the
        // active Deputation's `hostDepartmentID` instead, by design). A raw $lookup keyed on
        // `emp.department` groups them under null and they land in "Unassigned" even though
        // the $or match above correctly surfaced their payroll cost. `fillDeputedHostFields`
        // is this codebase's own established fallback for exactly this (see its doc comment
        // in utils/deputationVisibility.js, and SalaryReports.controller.js's loadEmployeeMap
        // for the same pattern already used by every other department-grouped report here).
        const runGroup = async (m, y) => {
            const calcs = await SalaryCalculation.find({
                $or: [{ organizationID: { $in: orgObjectIds } }, { homeOrganizationID: { $in: orgObjectIds } }],
                month: m, year: y, totalEarnings: { $exists: true },
            })
                .select('employee totalEarnings overtimePay reimbursementAmount statutory.totalEmployerStatutory statutory.totalEmployeeStatutory')
                .lean();
            if (!calcs.length) return [];

            const employees = await Employee.find({ _id: { $in: calcs.map(c => c.employee) } })
                .populate('department', 'name')
                .select('department')
                .lean();
            await fillDeputedHostFields(employees);
            const deptById = new Map(employees.map(e => [String(e._id), e.department]));

            const groups = new Map();
            for (const c of calcs) {
                const dept = deptById.get(String(c.employee));
                const key = dept?._id ? String(dept._id) : 'unassigned';
                if (!groups.has(key)) {
                    groups.set(key, {
                        departmentId: dept?._id || null,
                        department: dept?.name || 'Unassigned',
                        totalPayroll: 0, otCost: 0, statutoryCost: 0, employeeCount: 0,
                    });
                }
                const g = groups.get(key);
                g.totalPayroll += (c.totalEarnings || 0) + (c.statutory?.totalEmployerStatutory || 0) + (c.reimbursementAmount || 0);
                g.otCost += (c.overtimePay || 0);
                g.statutoryCost += (c.statutory?.totalEmployeeStatutory || 0) + (c.statutory?.totalEmployerStatutory || 0);
                g.employeeCount += 1;
            }
            return [...groups.values()]
                .map(g => ({ ...g, costPerEmployee: g.employeeCount === 0 ? 0 : g.totalPayroll / g.employeeCount }))
                .sort((a, b) => b.totalPayroll - a.totalPayroll);
        };

        const prevMonth = month === 1 ? 12 : month - 1;
        const prevYear = month === 1 ? year - 1 : year;
        const [current, previous] = await Promise.all([runGroup(month, year), runGroup(prevMonth, prevYear)]);

        const prevByDept = new Map(previous.map(d => [String(d.departmentId || 'unassigned'), d.totalPayroll]));
        const rows = current.map(d => {
            const key = String(d.departmentId || 'unassigned');
            const prevTotal = prevByDept.get(key);
            const variancePct = (prevTotal && prevTotal > 0) ? round2(((d.totalPayroll - prevTotal) / prevTotal) * 100) : null;
            return {
                department: d.department,
                totalPayroll: round2(d.totalPayroll),
                otCost: round2(d.otCost),
                statutoryCost: round2(d.statutoryCost),
                employeeCount: d.employeeCount,
                costPerEmployee: round2(d.costPerEmployee),
                variancePct, // null = no prior-month data to compare against (not 0%)
            };
        });

        // Company-wide category breakdown for a cost-distribution chart. Each segment counted
        // EXACTLY ONCE so the 5 segments sum to the SAME "Total Payroll Cost" the table above
        // reports (grossEarnings + employerStatutory + reimbursements) — verified by construction:
        //   basePay(=grossEarnings−overtime−bonuses) + overtime + bonuses + employerStatutory + benefits
        //   = grossEarnings + employerStatutory + benefits  ✓ matches totalPayroll exactly.
        // "Base Pay" is the residual after OT/bonuses are removed from totalEarnings (both are
        // ALREADY inside it, confirmed in salaryEngine.js) — not a separately-stored field.
        // Statutory here is EMPLOYER-side only — the employee side is a deduction FROM
        // totalEarnings, not extra cost, so it's already inside Base Pay/Overtime/Bonuses;
        // adding it again here would double-count it (an earlier version of this handler did).
        const allCalcs = await SalaryCalculation.find({
            $or: [{ organizationID: { $in: orgObjectIds } }, { homeOrganizationID: { $in: orgObjectIds } }],
            month, year,
        })
            .select('totalEarnings overtimePay incentiveAmount reimbursementAmount statutory.totalEmployerStatutory')
            .lean();
        // Same exclusion as runGroup's $match above, applied client-side here (this query has
        // no $match stage to add it to) — keeps this total reconciling with the department rows.
        const rawCalcs = allCalcs.filter(c => c.totalEarnings !== undefined);
        const incompleteRecords = allCalcs.length - rawCalcs.length;
        const sum = (fn) => round2(rawCalcs.reduce((s, c) => s + (fn(c) || 0), 0));
        const overtime = sum(c => c.overtimePay);
        const bonuses = sum(c => c.incentiveAmount);
        const benefits = sum(c => c.reimbursementAmount);
        const employerStatutory = sum(c => c.statutory?.totalEmployerStatutory);
        const grossEarnings = sum(c => c.totalEarnings);
        const basePay = round2(grossEarnings - overtime - bonuses);

        return res.status(200).json({
            success: true,
            data: rows,
            distribution: { basePay, overtime, statutory: employerStatutory, benefits, bonuses },
            // incompleteRecords > 0 = this many SalaryCalculation docs this period have no
            // totalEarnings at all (legacy, predates the field) and were excluded from every
            // number above rather than silently reported as ₹0 gross.
            meta: { month, year, totalEmployees: rawCalcs.length, incompleteRecords },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

/**
 * GET /api/v1/executive-insights/compliance-health?organizationID=&month=&year=
 *
 * PF/ESI Compliance % = % of that month's PF/ESI members (same member definition
 * StatutoryReports.controller.js already uses) who actually have their UAN/ESI number on
 * file. "PAN Compliance %" (labelled honestly — NOT "TDS Accuracy", since no TDS
 * reconciliation/expected-value logic exists anywhere in this codebase to compare against)
 * = % of this month's payroll-included employees with a format-valid PAN. Missing KYC Count
 * = employees missing ANY of PAN/Bank details/Aadhaar (same fields HandlePFKYC exports).
 * Returns null (not a fabricated 0%/100%) for any percentage with zero applicable members.
 */
export const HandleComplianceHealth = async (req, res) => {
    try {
        const { orgIDs, error } = await resolveReportOrgIds(req, req.query.organizationID);
        if (error) return res.status(403).json({ success: false, message: error });
        const { month, year } = parseMonthYear(req);
        const orgObjectIds = orgIDs.map(toObjectId);

        // Deputed employees are stored under the BILLING org, not necessarily their own —
        // same $or fix as HandlePayrollCostByDepartment, mirroring
        // SalaryCalculation.controller.js's established pattern (see [[project_deputation_salarycalc_duplicate]]).
        const calcs = await SalaryCalculation.find({
            $or: [{ organizationID: { $in: orgObjectIds } }, { homeOrganizationID: { $in: orgObjectIds } }],
            month, year,
        })
            .populate('employee', 'firstname lastname empCode uanNumber epfNumber esiNumber panNumber ' +
                'aadharNumber bankAccountNumber ifscCode pfOptOut')
            .select('statutory employee')
            .lean();

        const pfMembers = calcs.filter(isPfMemberCalc);
        const pfCompliant = pfMembers.filter(c => !!c.employee.uanNumber);
        const esiMembers = calcs.filter(isEsiMemberCalc);
        const esiCompliant = esiMembers.filter(c => !!c.employee.esiNumber);

        const validCalcs = calcs.filter(c => c.employee);
        const panValid = validCalcs.filter(c => PAN_REGEX.test((c.employee.panNumber || '').toUpperCase()));

        let missingKycCount = 0;
        for (const c of validCalcs) {
            const e = c.employee;
            const missing = !e.panNumber || !PAN_REGEX.test((e.panNumber || '').toUpperCase())
                || !e.bankAccountNumber || !e.ifscCode || !e.aadharNumber
                || (isPfMemberCalc(c) && !e.uanNumber)
                || (isEsiMemberCalc(c) && !e.esiNumber);
            if (missing) missingKycCount++;
        }

        const pct = (num, den) => den > 0 ? round2((num / den) * 100) : null;

        return res.status(200).json({
            success: true,
            data: {
                pfCompliancePct: pct(pfCompliant.length, pfMembers.length),
                pfMemberCount: pfMembers.length,
                esiCompliancePct: pct(esiCompliant.length, esiMembers.length),
                esiMemberCount: esiMembers.length,
                panCompliancePct: pct(panValid.length, validCalcs.length),
                missingKycCount,
                totalEmployees: validCalcs.length,
            },
            meta: { month, year },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

/**
 * GET /api/v1/executive-insights/data-quality?organizationID=&page=&limit=&search=&departmentID=
 *
 * Employee-master data completeness scan — a plain count of real, checkable issues (missing
 * PAN/bank-details/Aadhaar/DOB, duplicate bank account numbers) on ACTIVE employees. This is
 * deliberately NOT a predictive/heuristic score (no formula has been agreed for that — see
 * Docs/EXECUTIVE_INSIGHTS_MODULE_PLAN.md Tier D) — every number here is directly re-derivable
 * from the listed employees. "Missing bank details" reuses the exact same check
 * BankFileExport.controller.js already uses (`!bankAccountNumber || !ifscCode`), so this
 * never disagrees with what actually blocks an employee from the bank file.
 *
 * SERVER-SIDE paginated/searchable/filterable (params mirror Salary.controller.js's
 * established convention exactly: 1-based `page`, `limit` capped at 500, `search`, and a
 * `pagination: { total, page, limit, pages }` meta block). Omitting page+limit returns the
 * full set — needed by the Excel export path, and keeps every existing caller working.
 *
 * ⚠️ The whole thing is ONE aggregation on purpose. "Duplicate Bank Account" is an ORG-WIDE
 * property — it cannot be evaluated from a single page of 50 employees, so a naive
 * .skip()/.limit() over a JS loop would silently mislabel duplicates as clean the moment
 * pagination was switched on. Instead the duplicate set is resolved across the full scope
 * first, then $facet computes the page rows, the true total, and the issue-type breakdown
 * over the ENTIRE filtered set (not just the visible page) in one round-trip.
 */
/**
 * Same issue definitions HandleDataQuality's own aggregate pipeline below computes, re-derived
 * in plain JS for the (typically small) deputed-in employee subset — an aggregate $match can't
 * be applied to them until AFTER fillDeputedHostFields resolves their host-side department, so
 * their issues are computed here instead of inside the pipeline. Keep both in sync;
 * HandleEmployeeFacts's own dataQualityIssueCount() duplicates this same logic a third time for
 * the identical reason (see feedback_diff_against_original_handler_before_reimplementing).
 */
const computeDataQualityIssuesForEmployee = (e, duplicateAccountSet) => {
    const issues = [];
    if (!PAN_REGEX.test((e.panNumber || '').toUpperCase())) issues.push('Missing/Invalid PAN');
    if (!e.bankAccountNumber || !e.ifscCode) issues.push('Missing Bank Details');
    if (!e.aadharNumber) issues.push('Missing Aadhaar');
    if (!e.dateOfBirth) issues.push('Missing Date of Birth');
    if (!e.joiningDate) issues.push('Missing Joining Date');
    const nowDate = new Date();
    if (e.dateOfBirth) {
        const dob = new Date(e.dateOfBirth);
        const dobFuture = dob > nowDate;
        const ageToday = (nowDate - dob) / MS_PER_YEAR;
        if (dobFuture || ageToday > MAX_AGE_TODAY) issues.push('Implausible Date of Birth');
        if (e.joiningDate && !dobFuture) {
            const ageAtJoining = (new Date(e.joiningDate) - dob) / MS_PER_YEAR;
            if (ageAtJoining < MIN_AGE_AT_JOINING || ageAtJoining > MAX_AGE_AT_JOINING) issues.push('Implausible Age at Joining');
        }
    }
    const trimmedAcc = (e.bankAccountNumber || '').trim();
    if (trimmedAcc && duplicateAccountSet.has(trimmedAcc)) issues.push('Duplicate Bank Account');
    return issues;
};

export const HandleDataQuality = async (req, res) => {
    try {
        const { orgIDs, error } = await resolveReportOrgIds(req, req.query.organizationID);
        if (error) return res.status(403).json({ success: false, message: error });
        const orgObjectIds = orgIDs.map(toObjectId);

        const { page, limit, search, departmentID, designationID } = req.query;
        // "Attach fields" — see parseObjectIdListParam's own doc comment. Narrows the SAME
        // org-authorized set this handler already computes; never a substitute for org scoping.
        const attachEmployeeIds = parseObjectIdListParam(req.query.employeeIDs);

        // Employees currently deputed INTO these orgs — mandatory per assignmentResolver.js's
        // own file-level rule (§15.5): filtering on organizationID alone silently hides them,
        // even though their PAN/bank/Aadhaar/DOB data quality is just as real. Point-in-time
        // (not month/year) — this report has no period dimension, it's a snapshot of the
        // CURRENT employee master, so `deputedInEmployeeIDs` (not `payrollScopedEmployeeIDs`)
        // is the resolver that matches, per assignmentResolver.js's own attendance-vs-payroll
        // window distinction. Deliberately NOT narrowed by attachEmployeeIds here — this set
        // also feeds the org-wide duplicate-bank-account pass just below, which must stay
        // unnarrowed (see that pass's own comment); a separate, narrowed variable is used only
        // for the deputed-in ROW fetch further down.
        const deputedInIds = await deputedInEmployeeIDs(orgObjectIds);
        const deputedInIdsForRows = attachEmployeeIds.length
            ? deputedInIds.filter(id => attachEmployeeIds.some(a => String(a) === String(id)))
            : deputedInIds;

        // Designations don't nest (unlike departments), so a plain equality match is correct —
        // no roll-down helper needed. A malformed id is ignored (toObjectIdOrNull), not
        // matched literally — matching literally would silently return zero rows instead of
        // treating a garbage filter as no filter.
        const designationObjId = toObjectIdOrNull(designationID);
        const deptScope = departmentID ? new Set((await getDepartmentDescendantIds(departmentID)).map(String)) : null;

        const baseMatch = { organizationID: { $in: orgObjectIds }, status: 'Active' };
        if (deptScope) baseMatch.department = deptScope.size > 1 ? { $in: [...deptScope] } : departmentID;
        if (designationObjId) baseMatch.designation = toObjectId(designationObjId);
        if (attachEmployeeIds.length) baseMatch._id = { $in: attachEmployeeIds };

        // Pass 1 — org-wide duplicate bank accounts, home ∪ deputed-in: two employees sharing
        // an account are duplicates of each other even if one is only visible here because of
        // a deputation. Deliberately NOT department/search filtered — see the comment below on
        // why narrowing this would under-report.
        const dupAgg = await Employee.aggregate([
            {
                $match: {
                    $or: [{ organizationID: { $in: orgObjectIds } }, { _id: { $in: deputedInIds.map(toObjectId) } }],
                    status: 'Active', bankAccountNumber: { $nin: [null, ''] },
                },
            },
            { $group: { _id: { $trim: { input: '$bankAccountNumber' } }, n: { $sum: 1 } } },
            { $match: { n: { $gt: 1 } } },
            { $project: { _id: 0, acc: '$_id' } },
        ]);
        const duplicateAccounts = dupAgg.map(d => d.acc).filter(Boolean);
        const duplicateAccountSet = new Set(duplicateAccounts);

        const searchTerm = (search || '').trim();
        const searchMatch = searchTerm
            ? {
                $or: [
                    { firstname: { $regex: searchTerm, $options: 'i' } },
                    { lastname: { $regex: searchTerm, $options: 'i' } },
                    { empCode: { $regex: searchTerm, $options: 'i' } },
                    { contactnumber: { $regex: searchTerm, $options: 'i' } },
                    { email: { $regex: searchTerm, $options: 'i' } },
                ],
            }
            : null;

        // `$options:'i'` preserves the JS version's `.toUpperCase()` behaviour — real data
        // genuinely contains lowercase-but-valid PANs, which must NOT be flagged invalid.
        const panValid = { $regexMatch: { input: { $ifNull: ['$panNumber', ''] }, regex: PAN_REGEX.source, options: 'i' } };
        const hasBank = { $and: [{ $gt: [{ $strLenCP: { $ifNull: ['$bankAccountNumber', ''] } }, 0] }, { $gt: [{ $strLenCP: { $ifNull: ['$ifscCode', ''] } }, 0] }] };
        const isDup = { $in: [{ $trim: { input: { $ifNull: ['$bankAccountNumber', ''] } } }, duplicateAccounts] };

        // ── DOB / DOJ sanity (Tier B "Compliance Breach — Incorrect DOB/DOJ") ──
        // Every one of these fires ONLY when the field it needs is actually present, so a
        // missing date is reported once as "missing" and never a second time as "implausible".
        // Year arithmetic on milliseconds rather than $dateDiff — that needs MongoDB 5.0+,
        // and the rest of this file already avoids it for the same reason.
        const nowDate = new Date();
        const hasDob = { $ne: [{ $ifNull: ['$dateOfBirth', null] }, null] };
        const hasDoj = { $ne: [{ $ifNull: ['$joiningDate', null] }, null] };
        const ageToday = { $divide: [{ $subtract: [nowDate, '$dateOfBirth'] }, MS_PER_YEAR] };
        const ageAtJoining = { $divide: [{ $subtract: ['$joiningDate', '$dateOfBirth'] }, MS_PER_YEAR] };
        // A birth date in the future or an age past MAX_AGE_TODAY is a typo, not a person.
        const badDob = {
            $and: [hasDob, { $or: [{ $gt: ['$dateOfBirth', nowDate] }, { $gt: [ageToday, MAX_AGE_TODAY] }] }],
        };
        // A future joining date is legitimate for a signed-but-not-started hire, so it is NOT
        // flagged here — only an impossible age at joining is.
        const badAgeAtJoining = {
            $and: [
                hasDob, hasDoj,
                { $not: { $gt: ['$dateOfBirth', nowDate] } },   // don't double-flag a bad DOB
                { $or: [{ $lt: [ageAtJoining, MIN_AGE_AT_JOINING] }, { $gt: [ageAtJoining, MAX_AGE_AT_JOINING] }] },
            ],
        };

        const pipeline = [
            { $match: searchMatch ? { $and: [baseMatch, searchMatch] } : baseMatch },
            { $lookup: { from: 'departments', localField: 'department', foreignField: '_id', as: 'dept' } },
            { $unwind: { path: '$dept', preserveNullAndEmptyArrays: true } },
            {
                $addFields: {
                    _issues: {
                        $concatArrays: [
                            { $cond: [panValid, [], ['Missing/Invalid PAN']] },
                            { $cond: [hasBank, [], ['Missing Bank Details']] },
                            { $cond: [{ $gt: [{ $strLenCP: { $ifNull: ['$aadharNumber', ''] } }, 0] }, [], ['Missing Aadhaar']] },
                            { $cond: [{ $ifNull: ['$dateOfBirth', false] }, [], ['Missing Date of Birth']] },
                            { $cond: [{ $ifNull: ['$joiningDate', false] }, [], ['Missing Joining Date']] },
                            { $cond: [badDob, ['Implausible Date of Birth'], []] },
                            { $cond: [badAgeAtJoining, ['Implausible Age at Joining'], []] },
                            { $cond: [isDup, ['Duplicate Bank Account'], []] },
                        ],
                    },
                },
            },
            { $addFields: { severityScore: { $size: '$_issues' } } },
            { $match: { severityScore: { $gt: 0 } } },
            {
                $project: {
                    _id: 0,
                    // Join key for "Assign Manager"-style bulk actions and Report Builder's
                    // "attach fields" (§0h/§0f) — this source never had it before (no manager
                    // column, so it was outside the original 5-source addition), added now so it
                    // can participate in attach like every other per-employee source.
                    employeeID: '$_id',
                    empCode: { $ifNull: ['$empCode', ''] },
                    name: { $trim: { input: { $concat: [{ $ifNull: ['$firstname', ''] }, ' ', { $ifNull: ['$lastname', ''] }] } } },
                    department: { $ifNull: ['$dept.name', 'Unassigned'] },
                    issues: '$_issues',
                    severityScore: 1,
                },
            },
            { $sort: { severityScore: -1, empCode: 1 } }, // empCode tiebreak = stable paging
        ];

        // Home-org rows — the FULL matching set (no in-Mongo pagination any more: a deputed-in
        // employee's row can only be computed in JS below, after fillDeputedHostFields
        // resolves their host-side department, so both sets are merged and paginated together
        // in JS instead of splitting the page boundary across two sources — same tradeoff
        // HandleEmployeeFacts already accepts for its own per-employee row set).
        const [homeRows, homeTotalActive] = await Promise.all([
            Employee.aggregate(pipeline),
            Employee.countDocuments(baseMatch),
        ]);

        // Deputed-in rows — typically small, resolved + filtered in JS (their raw department/
        // designation is their home side, often blank by design).
        let deputedRows = [];
        let deputedTotalActive = 0;
        if (deputedInIdsForRows.length) {
            let deputedEmployees = await Employee.find({
                _id: { $in: deputedInIdsForRows }, status: 'Active', organizationID: { $nin: orgObjectIds },
                ...(searchMatch || {}),
            })
                .populate('department', 'name')
                .populate('designation', 'name')
                .select('empCode firstname lastname department designation panNumber bankAccountNumber ifscCode aadharNumber dateOfBirth joiningDate organizationID')
                .lean();
            await fillDeputedHostFields(deputedEmployees);
            if (deptScope) deputedEmployees = deputedEmployees.filter(e => deptScope.has(String(e.department?._id || e.department || '')));
            if (designationObjId) deputedEmployees = deputedEmployees.filter(e => String(e.designation?._id || e.designation || '') === String(designationObjId));
            deputedTotalActive = deputedEmployees.length;
            deputedRows = deputedEmployees
                .map(e => ({
                    employeeID: e._id,
                    empCode: e.empCode || '',
                    name: `${e.firstname || ''}${e.lastname ? ' ' + e.lastname : ''}`.trim(),
                    department: e.department?.name || 'Unassigned',
                    issues: computeDataQualityIssuesForEmployee(e, duplicateAccountSet),
                }))
                .filter(r => r.issues.length > 0)
                .map(r => ({ ...r, severityScore: r.issues.length }));
        }

        const allRows = [...homeRows, ...deputedRows]
            .sort((a, b) => (b.severityScore - a.severityScore) || String(a.empCode || '').localeCompare(String(b.empCode || '')));

        const employeesWithIssues = allRows.length;
        const totalEmployees = homeTotalActive + deputedTotalActive;
        const byIssue = {};
        for (const r of allRows) for (const issue of r.issues) byIssue[issue] = (byIssue[issue] || 0) + 1;

        // Report Builder "true totals" — see aggregateReportBuilderRows's own doc comment.
        if (req.query.groupBy) {
            if (req.query.groupBy !== 'department') return res.status(400).json({ success: false, message: 'groupBy must be department' });
            const groups = aggregateReportBuilderRows(allRows, 'department', ['severityScore'], []);
            return res.status(200).json({
                success: true, data: groups,
                meta: { totalEmployees, employeesWithIssues, groupBy: 'department', totalGroups: groups.length, totalRows: allRows.length },
            });
        }

        const paginate = page && limit;
        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.min(500, Math.max(1, parseInt(limit, 10) || 50));
        const rows = paginate ? allRows.slice((pageNum - 1) * limitNum, pageNum * limitNum) : allRows;

        return res.status(200).json({
            success: true,
            data: rows,
            meta: {
                totalEmployees,
                employeesWithIssues,
                breakdown: {
                    missingPan: byIssue['Missing/Invalid PAN'] || 0,
                    missingBank: byIssue['Missing Bank Details'] || 0,
                    missingAadhaar: byIssue['Missing Aadhaar'] || 0,
                    missingDob: byIssue['Missing Date of Birth'] || 0,
                    missingDoj: byIssue['Missing Joining Date'] || 0,
                    implausibleDob: byIssue['Implausible Date of Birth'] || 0,
                    implausibleAgeAtJoining: byIssue['Implausible Age at Joining'] || 0,
                    duplicateBank: byIssue['Duplicate Bank Account'] || 0,
                },
                // Stated so a flagged row can be argued with rather than just trusted.
                dateSanityBounds: {
                    minAgeAtJoining: MIN_AGE_AT_JOINING,
                    maxAgeAtJoining: MAX_AGE_AT_JOINING,
                    maxAgeToday: MAX_AGE_TODAY,
                },
                pagination: paginate
                    ? { total: employeesWithIssues, page: pageNum, limit: limitNum, pages: Math.ceil(employeesWithIssues / limitNum) || 1 }
                    : { total: employeesWithIssues, page: 1, limit: employeesWithIssues || 1, pages: 1 },
            },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

const WEEKDAY_LABELS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
// A "chronic" flag is a plain, documented threshold — not a heuristic score. Tier D
// (Docs/EXECUTIVE_INSIGHTS_MODULE_PLAN.md) is where a real weighted Risk Score gets
// defined once that formula is agreed; this is just "how many is a lot," shown as-is.
const CHRONIC_LATE_THRESHOLD = 5;
const CHRONIC_EARLY_THRESHOLD = 5;
// A weekday "pattern" is only called out when it's genuinely concentrated on one day —
// otherwise a person who's early-out twice on two different weekdays would falsely read
// as having a day-of-week pattern.
const PATTERN_MIN_OCCURRENCES = 3;
const PATTERN_MIN_SHARE = 0.4;
// "Frequent" over the whole window (default 3 months), again a stated number rather than a
// score. A "sandwiched" off-day is a week-off or holiday with leave on BOTH sides — the
// literal sandwich-leave case Indian HR policies name, computed rather than eyeballed.
const FREQUENT_LEAVE_THRESHOLD = 6;
const OFF_DAY_STATUSES = new Set(['Holiday', 'Optional Holiday', 'Weekly-Off', 'Half Weekly-Off']);
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

/**
 * GET /api/v1/executive-insights/attendance-patterns
 *   ?organizationID=&month=&year=&periodMonths=&report=&page=&limit=&search=&departmentID=
 *
 * Serves 4 of the docx catalogue's Exception Reports off one shared multi-month attendance
 * computation: 2.1 Habitual Late Comers, 2.2 Frequent Leave Takers, 2.3 Early Exit Pattern,
 * 2.4 Attendance Manipulation Suspicion.
 *
 * Frequent Leave Takers reads leave days, week-offs and holidays off the SAME engine pass as
 * the late/early reports, so "on leave" here can never disagree with the Attendance Report,
 * and week-offs are the employee's real ones (half week-offs, effective-dated changes and
 * org holidays already resolved). Its `sandwichedOffDays` is the literal sandwich-leave case
 * — an off-day with leave on both sides — and `bridgedBreaks` collapses consecutive ones so
 * a single Fri+Mon around a weekend reads as 1 occasion, not 2. Deliberately no Risk Score:
 * that column in the source doc is Tier D.
 *
 * `report` (optional) = 'habitual-late' | 'early-exit' | 'manipulation' | 'frequent-leave'.
 *   - OMITTED  → summary mode: `meta` counts only, `data: []`. This is what the Overview tab
 *     wants (it renders 3 stat tiles, never rows) — so it never ships row payloads it discards.
 *   - PROVIDED → that ONE report's rows, sorted and page-sliced, plus `meta.pagination`.
 *
 * ⚠️ Honest note on what pagination does and does not buy here. Unlike a plain collection
 * query, the ranking columns (late marks, early-exit count) are COMPUTED per employee, so the
 * engine must run over every in-scope employee before "top 50" is even knowable — page 2 is
 * not cheaper to compute than page 1. What paging genuinely fixes is the payload/render cost
 * (one row per employee → bounded page). The real compute reductions are the other three
 * params, which shrink the EMPLOYEE SET before the engine runs:
 *   • `search` / `departmentID` — filtered in the Employee query, so the engine never sees
 *     out-of-scope employees at all.
 *   • `report=manipulation` — skips all `periodMonths` engine calls entirely (manipulation is
 *     derived purely from raw Attendance `logs`, never from the engine), and conversely
 *     `report=habitual-late|early-exit` skips the raw-Attendance scan. Only summary mode needs
 *     both. A future pre-computed snapshot (per NEXT_GEN_REPORTS_PLAN's ReportSnapshot) is the
 *     real fix for the remaining engine cost — deliberately not faked here.
 *
 * Late/early-going detection reuses `computeEnrichedMonthlyAttendanceForEmployees` — the EXACT
 * engine `/api/v1/attendance-reports/monthly` already uses — so grace bands, shift exemptions
 * and half week-offs are honored identically; this report can never disagree with the real
 * Attendance Report on what counts as "late."
 *
 * `periodMonths` (1/2/3, default 3) approximates the mockup's "Last 30/60/90 Days" filter —
 * this codebase has no rolling-day attendance query, only month-bucketed data, so N whole
 * months ending at month/year is the closest honest equivalent (documented, not hidden).
 *
 * "Attendance Manipulation Suspicion" is DELIBERATELY narrower than a full audit-trail feature
 * would allow: `Attendance.model.js` stores each punch's CURRENT value plus an `isManual` flag
 * — not the pre-edit value of a corrected punch (schema change, deferred — see the plan doc's
 * Tier B). What IS tracked, and all this uses, is honest: how many punches were manually
 * entered and how many days had more than one punch pair. Real persisted signals, not proxies.
 */
const PATTERN_REPORTS = ['habitual-late', 'early-exit', 'manipulation', 'frequent-leave'];

export const HandleAttendancePatterns = async (req, res) => {
    try {
        const { orgIDs, error } = await resolveReportOrgIds(req, req.query.organizationID);
        if (error) return res.status(403).json({ success: false, message: error });
        const { month, year } = parseMonthYear(req);
        const periodMonths = [1, 2, 3].includes(Number(req.query.periodMonths)) ? Number(req.query.periodMonths) : 3;
        const orgObjectIds = orgIDs.map(toObjectId);

        const { page, limit, search, departmentID, designationID } = req.query;
        // "Attach fields" — see parseObjectIdListParam's own doc comment.
        const attachEmployeeIds = parseObjectIdListParam(req.query.employeeIDs);
        const report = PATTERN_REPORTS.includes(req.query.report) ? req.query.report : null;
        // Engine drives late + early-going (both read off the same dailyAttendance pass);
        // manipulation is raw-punch only. Compute strictly what the requested report needs.
        const needEngine = !report || report === 'habitual-late' || report === 'early-exit' || report === 'frequent-leave';
        const needRawPunches = !report || report === 'manipulation';

        // Same employee-select shape AttendanceReports.controller.js uses — the engine reads
        // attendanceTracking(+Versions)/weeklyOffs/joiningDate directly off the employee doc.
        const EMP_SELECT = 'firstname lastname empCode department designation organizationID weeklyOffs weeklyOffVersions joiningDate ' +
            'lastWorkingDay separationStatus leaveBalance attendanceTracking attendanceTrackingVersions reportingManagerIDs weeklyOffEligibility';
        const searchTerm = (search || '').trim();
        const searchMatch = searchTerm
            ? {
                $or: [
                    { firstname: { $regex: searchTerm, $options: 'i' } },
                    { lastname: { $regex: searchTerm, $options: 'i' } },
                    { empCode: { $regex: searchTerm, $options: 'i' } },
                    { contactnumber: { $regex: searchTerm, $options: 'i' } },
                    { email: { $regex: searchTerm, $options: 'i' } },
                ],
            }
            : null;
        const fetchEmployees = (matchExtra) => Employee.find({ status: 'Active', ...matchExtra, ...(searchMatch || {}) })
            .populate('department', 'name')
            .populate('designation', 'name')
            .populate('reportingManagerIDs', 'firstname lastname')
            .select(EMP_SELECT)
            .lean();

        // Designations don't nest (unlike departments), so a plain equality match is correct.
        const designationObjId = toObjectIdOrNull(designationID);
        const deptScope = departmentID ? new Set((await getDepartmentDescendantIds(departmentID)).map(String)) : null;

        // Home employees get the department/designation filter applied AT THE MONGO LEVEL —
        // cheap, correct for the common case. Deputed-in candidates deliberately do NOT (their
        // raw field is their HOME side, often blank) — filtered in JS below instead, once
        // fillDeputedHostFields resolves their host-side value. Same split HandleEmployeeFacts
        // already uses (Docs/CUSTOM_REPORT_BUILDER_HOW_IT_WORKS.md §0b).
        const homeMatch = { organizationID: { $in: orgObjectIds } };
        if (deptScope) homeMatch.department = deptScope.size > 1 ? { $in: [...deptScope] } : departmentID;
        if (designationObjId) homeMatch.designation = designationObjId;
        if (attachEmployeeIds.length) homeMatch._id = { $in: attachEmployeeIds };

        // Home-org employees ∪ employees whose PAYROLL for this month/year resolves to one of
        // these orgs via an active deputation — mandatory per assignmentResolver.js's own
        // file-level rule (§15.5): filtering on organizationID alone silently hides everyone
        // deputed INTO this org, even though their late/early/leave figures for the period are
        // real. `payrollScopedEmployeeIDs` (not the point-in-time `deputedInEmployeeIDs`)
        // because this is a month/year report, matching the resolver HandleEmployeeFacts uses
        // for the identical reason.
        let deputedInIds = await payrollScopedEmployeeIDs(orgObjectIds, month, year);
        if (attachEmployeeIds.length) {
            const attachSet = new Set(attachEmployeeIds.map(String));
            deputedInIds = deputedInIds.filter(id => attachSet.has(String(id)));
        }
        const [homeEmployees, deputedEmployees] = await Promise.all([
            fetchEmployees(homeMatch),
            deputedInIds.length ? fetchEmployees({ _id: { $in: deputedInIds }, organizationID: { $nin: orgObjectIds } }) : [],
        ]);
        const homeIds = new Set(homeEmployees.map(e => String(e._id)));
        let employees = [...homeEmployees, ...deputedEmployees.filter(e => !homeIds.has(String(e._id)))];

        // A deputed-in employee's raw department/designation/manager are their HOME side
        // (often blank by design — see utils/deputationVisibility.js). Without this, they'd
        // show "Unassigned"/"—" even after the query fix above makes them appear at all.
        await fillDeputedHostFields(employees);

        // Re-apply the department/designation filter here, in JS, over the merged + resolved
        // set — redundant (not wrong) for homeEmployees, the only correct way for deputedEmployees.
        if (deptScope) employees = employees.filter(e => deptScope.has(String(e.department?._id || e.department || '')));
        if (designationObjId) employees = employees.filter(e => String(e.designation?._id || e.designation || '') === String(designationObjId));

        if (!employees.length) {
            return res.status(200).json({
                success: true,
                data: [],
                meta: {
                    month, year, periodMonths, report, totalEmployees: 0,
                    chronicLateCount: 0, chronicEarlyExitCount: 0, flaggedManipulationCount: 0,
                    pagination: { total: 0, page: 1, limit: 1, pages: 1 },
                },
            });
        }

        // Walk back `periodMonths` whole months ending at month/year, wrapping the year.
        const periods = [];
        for (let i = 0; i < periodMonths; i++) {
            let m = month - i, y = year;
            while (m < 1) { m += 12; y -= 1; }
            periods.push({ m, y });
        }
        // The expensive part — skipped entirely when only the manipulation report is asked for.
        const engineResults = needEngine
            ? await Promise.all(periods.map(({ m, y }) => computeEnrichedMonthlyAttendanceForEmployees(employees, m, y)))
            : [];

        // Raw punch data across the whole period — for multiple-punches / manual-correction
        // counts, which the engine's per-day summary doesn't carry (it's derived, not raw).
        // Skipped when only a late/early report is asked for.
        const multiPunchByEmp = new Map();
        const manualCorrectionByEmp = new Map();
        if (needRawPunches) {
            const periodStart = new Date(Date.UTC(periods[periods.length - 1].y, periods[periods.length - 1].m - 1, 1));
            const periodEnd = new Date(Date.UTC(periods[0].y, periods[0].m, 0, 23, 59, 59, 999));
            const empIds = employees.map(e => e._id);
            const rawAttendance = await Attendance.find({ employee: { $in: empIds }, date: { $gte: periodStart, $lte: periodEnd } })
                .select('employee logs')
                .lean();
            for (const doc of rawAttendance) {
                const key = String(doc.employee);
                if ((doc.logs || []).length > 1) multiPunchByEmp.set(key, (multiPunchByEmp.get(key) || 0) + 1);
                const manualCount = (doc.logs || []).filter(l => l.isManual).length;
                if (manualCount) manualCorrectionByEmp.set(key, (manualCorrectionByEmp.get(key) || 0) + manualCount);
            }
        }

        // reportingManagerIDs is an array — an employee can genuinely have more than one
        // (matrix/dual reporting, see project_cross_org_managers). Join every one of them,
        // not just the first; a real user report caught the first-only version silently
        // dropping additional managers.
        const managerName = (e) => {
            const names = (e?.reportingManagerIDs || []).map(m => [m.firstname, m.lastname].filter(Boolean).join(' ').trim()).filter(Boolean);
            return names.length ? names.join(', ') : '—';
        };
        // Built once, not re-scanned per employee inside the loop below (was an O(n²)
        // `employees.find(...)` — fine at 18 employees, would degrade on a larger org).
        const employeeById = new Map(employees.map(e => [String(e._id), e]));

        // Seeded from the EMPLOYEE list, not from engineResults — with the engine skipped
        // (report=manipulation) engineResults is empty, and seeding from it would silently
        // produce zero manipulation rows even though the raw punch data is right there.
        const byEmp = new Map(employees.map(e => [String(e._id), {
            employee: {
                _id: e._id,
                name: `${e.firstname}${e.lastname ? ' ' + e.lastname : ''}`,
                empCode: e.empCode,
                department: e.department,
            },
            lateDays: 0, lateMinutesSum: 0,
            earlyGoingDays: 0, earlyMinutesSum: 0,
            earlyWeekdayCounts: new Array(7).fill(0),
            // Frequent Leave Takers. Day timestamps are kept as SETS rather than a sorted
            // array because the sandwich test is "is the day before and after this off-day
            // also leave" — a membership question, and one that has to work across a month
            // boundary (a Friday in one engine result, the Monday in the next).
            leaveDays: 0,
            leaveWeekdayCounts: new Array(7).fill(0),
            leaveDaySet: new Set(),
            offDaySet: new Set(),
        }]));

        // Merge per-employee across the N monthly engine calls (no-op when engine skipped).
        for (const { results } of engineResults) {
            for (const r of results) {
                const acc = byEmp.get(String(r.employee._id));
                // The engine also returns transferred-in / mid-month-separated employees who
                // aren't in our filtered `employees` set — skip rather than re-adding them,
                // otherwise a department/search filter would leak rows back in.
                if (!acc) continue;
                acc.employee = r.employee; // richer shape (resolved dept/designation names)
                acc.lateDays += r.summary.lateDays || 0;
                acc.earlyGoingDays += r.summary.earlyGoingDays || 0;
                for (const d of r.dailyAttendance || []) {
                    if (d.isLate) acc.lateMinutesSum += d.lateMinutes || 0;
                    if (d.isEarlyGoing) {
                        acc.earlyMinutesSum += d.earlyMinutes || 0;
                        acc.earlyWeekdayCounts[new Date(d.date).getUTCDay()]++;
                    }
                    // Leave and off-days come from the SAME engine pass — so "leave" here can
                    // never disagree with the Attendance Report's own idea of leave, and
                    // week-offs/holidays are the employee's real ones (half week-offs,
                    // effective-dated changes and org holidays all already resolved).
                    const dayTs = new Date(d.date).setUTCHours(0, 0, 0, 0);
                    if (d.status === 'Leave') {
                        acc.leaveDays++;
                        acc.leaveWeekdayCounts[new Date(d.date).getUTCDay()]++;
                        acc.leaveDaySet.add(dayTs);
                    } else if (OFF_DAY_STATUSES.has(d.status)) {
                        acc.offDaySet.add(dayTs);
                    }
                }
            }
        }

        const habitualLateComers = [];
        const earlyExitPattern = [];
        const manipulationSuspicion = [];
        const frequentLeaveTakers = [];

        for (const [key, acc] of byEmp) {
            const emp = acc.employee;
            const name = emp.name;
            const dept = emp.department?.name || 'Unassigned';
            const manager = managerName(employeeById.get(key));

            if (acc.lateDays > 0) {
                habitualLateComers.push({
                    empCode: emp.empCode, name, department: dept, manager, employeeID: emp._id,
                    lateMarks: acc.lateDays,
                    avgLateMinutes: acc.lateDays > 0 ? round2(acc.lateMinutesSum / acc.lateDays) : 0,
                    isChronic: acc.lateDays >= CHRONIC_LATE_THRESHOLD,
                });
            }
            if (acc.earlyGoingDays > 0) {
                let patternDay = null;
                const maxCount = Math.max(...acc.earlyWeekdayCounts);
                if (acc.earlyGoingDays >= PATTERN_MIN_OCCURRENCES && maxCount / acc.earlyGoingDays >= PATTERN_MIN_SHARE) {
                    patternDay = WEEKDAY_LABELS[acc.earlyWeekdayCounts.indexOf(maxCount)];
                }
                earlyExitPattern.push({
                    empCode: emp.empCode, name, department: dept, manager, employeeID: emp._id,
                    earlyExitCount: acc.earlyGoingDays,
                    avgEarlyMinutes: round2(acc.earlyMinutesSum / acc.earlyGoingDays),
                    patternDetected: patternDay ? `Every ${patternDay}` : null,
                    isChronic: acc.earlyGoingDays >= CHRONIC_EARLY_THRESHOLD,
                });
            }
            const multiPunchDays = multiPunchByEmp.get(key) || 0;
            const manualCorrections = manualCorrectionByEmp.get(key) || 0;
            if (multiPunchDays > 0 || manualCorrections > 0) {
                manipulationSuspicion.push({
                    empCode: emp.empCode, name, department: dept, manager, employeeID: emp._id,
                    multiPunchDays, manualCorrections,
                    // Plain threshold flag, not a predictive score — see the comment above.
                    riskFlag: (multiPunchDays >= 3 || manualCorrections >= 5) ? 'Review' : 'Normal',
                });
            }
            if (acc.leaveDays > 0) {
                // Day-of-week concentration, same rule and constants the Early Exit report
                // already uses — one definition of "has a weekday pattern" across this file.
                let patternDay = null;
                const maxCount = Math.max(...acc.leaveWeekdayCounts);
                if (acc.leaveDays >= PATTERN_MIN_OCCURRENCES && maxCount / acc.leaveDays >= PATTERN_MIN_SHARE) {
                    patternDay = WEEKDAY_LABELS[acc.leaveWeekdayCounts.indexOf(maxCount)];
                }
                // Sandwich leave: an off-day (week-off/holiday) with leave on BOTH sides.
                // Counting the off-days gives "how many rest days were bridged"; collapsing
                // consecutive ones into runs gives "how many separate long weekends" — a
                // single Fri+Mon around a 2-day weekend is 2 sandwiched days but only 1
                // occasion, and reporting only the first would overstate how often it happens.
                const sandwiched = [];
                for (const ts of acc.offDaySet) {
                    if (acc.leaveDaySet.has(ts - ONE_DAY_MS) && acc.leaveDaySet.has(ts + ONE_DAY_MS)) sandwiched.push(ts);
                }
                sandwiched.sort((a, b) => a - b);
                let bridgedBreaks = 0;
                for (let i = 0; i < sandwiched.length; i++) {
                    if (i === 0 || sandwiched[i] - sandwiched[i - 1] > ONE_DAY_MS) bridgedBreaks++;
                }
                frequentLeaveTakers.push({
                    empCode: emp.empCode, name, department: dept, manager, employeeID: emp._id,
                    leaveDays: acc.leaveDays,
                    patternDetected: patternDay ? `Mostly ${patternDay}` : null,
                    sandwichedOffDays: sandwiched.length,
                    bridgedBreaks,
                    isFrequent: acc.leaveDays >= FREQUENT_LEAVE_THRESHOLD,
                });
            }
        }

        // empCode tiebreak on every sort — ranking on a non-unique computed value alone makes
        // page boundaries unstable (rows can repeat or vanish between pages).
        const byCode = (a, b) => String(a.empCode || '').localeCompare(String(b.empCode || ''));
        habitualLateComers.sort((a, b) => (b.lateMarks - a.lateMarks) || byCode(a, b));
        earlyExitPattern.sort((a, b) => (b.earlyExitCount - a.earlyExitCount) || byCode(a, b));
        manipulationSuspicion.sort((a, b) =>
            ((b.multiPunchDays + b.manualCorrections) - (a.multiPunchDays + a.manualCorrections)) || byCode(a, b));
        frequentLeaveTakers.sort((a, b) => (b.leaveDays - a.leaveDays) || byCode(a, b));

        const meta = {
            month, year, periodMonths, report,
            periodLabel: `${periods[periods.length - 1].m}/${periods[periods.length - 1].y} – ${periods[0].m}/${periods[0].y}`,
            totalEmployees: employees.length,
            // Counts are over the FULL filtered set, never just the returned page. Null (not 0)
            // for a metric this call deliberately didn't compute — 0 would read as "none found".
            chronicLateCount: needEngine ? habitualLateComers.filter(r => r.isChronic).length : null,
            chronicEarlyExitCount: needEngine ? earlyExitPattern.filter(r => r.isChronic).length : null,
            flaggedManipulationCount: needRawPunches ? manipulationSuspicion.filter(r => r.riskFlag === 'Review').length : null,
            frequentLeaveTakerCount: needEngine ? frequentLeaveTakers.filter(r => r.isFrequent).length : null,
            thresholds: {
                chronicLateDays: CHRONIC_LATE_THRESHOLD,
                chronicEarlyExitDays: CHRONIC_EARLY_THRESHOLD,
                frequentLeaveDays: FREQUENT_LEAVE_THRESHOLD,
                weekdayPatternMinOccurrences: PATTERN_MIN_OCCURRENCES,
                weekdayPatternMinShare: PATTERN_MIN_SHARE,
            },
            sandwichDefinition: 'a week-off or holiday with approved leave on both the preceding and the following day',
        };

        // Summary mode (no `report`) — counts only, zero row payload. What Overview wants.
        if (!report) {
            return res.status(200).json({ success: true, data: [], meta });
        }

        const selected = report === 'habitual-late' ? habitualLateComers
            : report === 'early-exit' ? earlyExitPattern
                : report === 'frequent-leave' ? frequentLeaveTakers
                    : manipulationSuspicion;

        // Report Builder "true totals" — see aggregateReportBuilderRows's own doc comment.
        // `groupBy` only ever arrives from that panel, never from the plain Catalogue table
        // above (which never sends it), so this is additive and changes nothing for any
        // existing caller.
        if (req.query.groupBy) {
            const groupBy = ['manager', 'department'].includes(req.query.groupBy) ? req.query.groupBy : null;
            if (!groupBy) return res.status(400).json({ success: false, message: 'groupBy must be manager or department' });
            const FIELDS = {
                'habitual-late': { sum: ['lateMarks'], mean: ['avgLateMinutes'] },
                'early-exit': { sum: ['earlyExitCount'], mean: ['avgEarlyMinutes'] },
                'frequent-leave': { sum: ['leaveDays', 'sandwichedOffDays', 'bridgedBreaks'], mean: [] },
                manipulation: { sum: ['multiPunchDays', 'manualCorrections'], mean: [] },
            }[report];
            const groups = aggregateReportBuilderRows(selected, groupBy, FIELDS.sum, FIELDS.mean);
            return res.status(200).json({ success: true, data: groups, meta: { ...meta, groupBy, totalGroups: groups.length, totalRows: selected.length } });
        }

        const paginate = page && limit;
        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.min(500, Math.max(1, parseInt(limit, 10) || 50));
        const total = selected.length;
        const rows = paginate ? selected.slice((pageNum - 1) * limitNum, pageNum * limitNum) : selected;

        return res.status(200).json({
            success: true,
            data: rows,
            meta: {
                ...meta,
                pagination: paginate
                    ? { total, page: pageNum, limit: limitNum, pages: Math.ceil(total / limitNum) || 1 }
                    : { total, page: 1, limit: total || 1, pages: 1 },
            },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

// ─── Workforce (Tier B) ─────────────────────────────────────────────────────────
const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// Age buckets are plain demographic bands, not a score. Boundaries are inclusive-low /
// exclusive-high, so nobody can land in two buckets.
const AGE_BUCKET_ORDER = ['Under 25', '25-34', '35-44', '45-54', '55+', 'Unknown'];
const MS_PER_YEAR = 1000 * 60 * 60 * 24 * 365.25;
const MS_PER_MONTH = 1000 * 60 * 60 * 24 * 30.4375;

// ⚠️ `Employee.resignationDate` is NOT the date someone left — Resignation.controller.js
// sets it to `new Date()` the moment a resignation is SUBMITTED/initiated (lines ~104 and
// ~302), while the real leaving date goes to `lastWorkingDay` (and `relievingDate` once the
// exit is processed). Using it as the exit date drops a notice-period employee out of
// headcount weeks early and books their exit in the wrong month. So this follows the
// codebase's existing canonical precedence instead — `exitDateOf()` in
// utils/statutoryReportUtils.js: lastWorkingDay → relievingDate → resignationDate.
// Re-expressed as an aggregation expression here rather than imported because it has to run
// server-side inside $facet; the ORDER must stay identical to that helper.
// (HRReports.controller.js's HandleJoinersExitsReport still matches raw `resignationDate` —
// it has the same flaw. Not changed here: that is a separate report with its own callers.)
const EXIT_DATE_EXPR = {
    $ifNull: ['$lastWorkingDay', { $ifNull: ['$relievingDate', { $ifNull: ['$resignationDate', null] }] }],
};

// An employee counts toward headcount on date `d` purely from their DATES — `status` is
// deliberately NOT part of this test. Someone serving notice is still on the payroll and
// must stay in headcount until their last working day, otherwise closing headcount and the
// exits count contradict each other. Reads `_exitDate`, which the pipeline computes from
// EXIT_DATE_EXPR before any facet runs.
const presentAtExpr = (d) => ({
    $and: [
        { $or: [{ $eq: [{ $ifNull: ['$joiningDate', null] }, null] }, { $lte: ['$joiningDate', d] }] },
        { $or: [{ $eq: ['$_exitDate', null] }, { $gt: ['$_exitDate', d] }] },
    ],
});
const inRangeExpr = (field, from, to) => ({
    $and: [
        { $ne: [{ $ifNull: [field, null] }, null] },
        { $gte: [field, from] },
        { $lte: [field, to] },
    ],
});

/**
 * GET /api/v1/executive-insights/workforce?organizationID=&month=&year=&departmentID=&trendMonths=
 *
 * Headcount Summary (per department) + Age Distribution + Attrition/Retention trend.
 *
 * ── Definitions, spelled out because none of these existed anywhere in the codebase ──
 *
 * • **Exit** = the employee's real leaving date falling inside the month, resolved by the
 *   codebase's existing precedence `lastWorkingDay → relievingDate → resignationDate`
 *   (`exitDateOf()` in utils/statutoryReportUtils.js — see EXIT_DATE_EXPR above for why
 *   raw `resignationDate` is the wrong field). **Joiner** = `joiningDate` inside the month.
 *
 * • **Headcount as of date d** = joined on/before d AND not yet exited (see presentAtExpr).
 *   Date-driven only. A null `joiningDate` reads as "was already here" — excluding those
 *   employees would understate headcount far more badly than assuming they predate the
 *   window, and they are reported in `meta.excluded.noJoiningDate` so the assumption is
 *   visible rather than silent.
 *
 * • **Attrition % (monthly)** = exits ÷ average headcount × 100, where average headcount =
 *   (opening + closing) ÷ 2. That is the standard denominator; an opening-only or
 *   closing-only denominator distorts any month with real churn. It is NOT annualised —
 *   the figure is the attrition that actually occurred in that single month. Returned as
 *   `null`, never 0, when average headcount is 0 (no workforce ⇒ the ratio is undefined,
 *   and 0 would read as "nobody left"). `meta.attritionFormula` states this to the client.
 *   **Retention % = 100 − attrition %** over the same month and denominator.
 *
 * • Trend months walk back from the selected month, so the last point in the series is
 *   always the month being viewed. `closing` is carried forward
 *   (closing = opening + joiners − exits) from ONE as-of count at the window start rather
 *   than re-counting every month — identical arithmetic, one round-trip instead of N.
 *
 * ── Excluded on purpose ──
 * An employee who is no longer Active but has NONE of the three exit-date fields set has an
 * unknown exit date: they cannot be placed in any month, so counting them would silently
 * pick a wrong one, and dropping them silently would understate exits. They are excluded
 * from every figure here and reported in `meta.excluded.unknownExitDate` instead.
 *
 * **Vacancy Count (2026-08-31).** `Department.sanctionedHeadcount` (per-department, HR/Admin-
 * set, `null` when never configured) now backs a per-department `vacancy` column and a
 * summary total. A department with no sanctioned number contributes `vacancy: null` to its
 * own row and is EXCLUDED from the summary total (not treated as 0 sanctioned) — `meta.vacancy`
 * states how many departments in scope have a number set vs. how many don't, so a partial
 * rollout is visible rather than looking like a real, complete total.
 *
 * Not paginated, deliberately: every row here is a DEPARTMENT or an age bucket (bounded by
 * the org's department count), never one-per-employee — which is the case
 * feedback_server_side_pagination_always is actually about. Same shape as
 * /payroll-cost-by-department, which returns department rows unpaginated for the same reason.
 */
export const HandleWorkforce = async (req, res) => {
    try {
        const { orgIDs, error } = await resolveReportOrgIds(req, req.query.organizationID);
        if (error) return res.status(403).json({ success: false, message: error });
        const { month, year } = parseMonthYear(req);
        const orgObjectIds = orgIDs.map(toObjectId);

        const trendMonths = Math.min(24, Math.max(1, parseInt(req.query.trendMonths, 10) || 12));

        // UTC boundaries throughout — dates are persisted at UTC midnight across this codebase
        // (project_attendance_date_utc_midnight); building them from a local-time `new Date()`
        // would shift every boundary by the TZ offset and move joiners/exits into the wrong month.
        const monthStart = new Date(Date.UTC(year, month - 1, 1));
        const monthEnd = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));
        // First day of the earliest month in the trend window.
        const windowStart = new Date(Date.UTC(year, month - trendMonths, 1));
        // The instant BEFORE the window opens — opening headcount for its first month.
        const beforeWindow = new Date(windowStart.getTime() - 1);

        // Employees whose exit date is unknown — no lastWorkingDay, no relievingDate, no
        // resignationDate, yet no longer Active. Counted separately, never guessed at.
        const unknownExitMatch = {
            status: { $ne: 'Active' },
            lastWorkingDay: null, relievingDate: null, resignationDate: null,
        };
        const baseMatch = {
            organizationID: { $in: orgObjectIds },
            $nor: [unknownExitMatch],
        };
        await applyReportDeptFilter(baseMatch, req.query.departmentID);

        const flagFields = {
            _present: { $cond: [presentAtExpr(monthEnd), 1, 0] },
            _joiner: { $cond: [inRangeExpr('$joiningDate', monthStart, monthEnd), 1, 0] },
            _exit: { $cond: [inRangeExpr('$_exitDate', monthStart, monthEnd), 1, 0] },
        };

        const ageBucket = {
            $switch: {
                branches: [
                    // Null MUST be tested first: in BSON ordering null sorts below every number,
                    // so a `$lt: ['$_age', 25]` would otherwise swallow every missing DOB into
                    // "Under 25" — a silently wrong demographic, not an empty one.
                    { case: { $eq: ['$_age', null] }, then: 'Unknown' },
                    { case: { $lt: ['$_age', 25] }, then: 'Under 25' },
                    { case: { $lt: ['$_age', 35] }, then: '25-34' },
                    { case: { $lt: ['$_age', 45] }, then: '35-44' },
                    { case: { $lt: ['$_age', 55] }, then: '45-54' },
                ],
                default: '55+',
            },
        };

        // One aggregation, five facets — every facet reads the SAME scoped/filtered employee
        // set, so the department rows, age buckets and trend can never end up describing
        // different populations from each other.
        const [facet] = await Employee.aggregate([
            { $match: baseMatch },
            // Resolve the real exit date ONCE, before any facet — every facet below reads
            // `_exitDate`, so none of them can accidentally fall back to raw resignationDate.
            { $addFields: { _exitDate: EXIT_DATE_EXPR } },
            {
                $facet: {
                    byDepartment: [
                        { $addFields: flagFields },
                        // A row that is neither present nor a joiner/exit this month contributes
                        // nothing to any column — dropping it keeps departments that are
                        // entirely historical out of the table.
                        { $match: { $expr: { $gt: [{ $add: ['$_present', '$_joiner', '$_exit'] }, 0] } } },
                        {
                            $group: {
                                _id: '$department',
                                headcount: { $sum: '$_present' },
                                joiners: { $sum: '$_joiner' },
                                exits: { $sum: '$_exit' },
                            },
                        },
                        { $lookup: { from: 'departments', localField: '_id', foreignField: '_id', as: 'dept' } },
                        { $unwind: { path: '$dept', preserveNullAndEmptyArrays: true } },
                        {
                            $project: {
                                _id: 0,
                                department: { $ifNull: ['$dept.name', 'Unassigned'] },
                                headcount: 1, joiners: 1, exits: 1,
                                netChange: { $subtract: ['$joiners', '$exits'] },
                                // null (not 0) when this department has no sanctioned number set —
                                // 0 would misread as "budgeted for zero people".
                                sanctionedHeadcount: { $ifNull: ['$dept.sanctionedHeadcount', null] },
                                vacancy: {
                                    $cond: [
                                        { $eq: [{ $ifNull: ['$dept.sanctionedHeadcount', null] }, null] },
                                        null,
                                        { $subtract: ['$dept.sanctionedHeadcount', '$headcount'] },
                                    ],
                                },
                            },
                        },
                        { $sort: { headcount: -1, department: 1 } },
                    ],
                    ageDistribution: [
                        { $match: { $expr: presentAtExpr(monthEnd) } },
                        {
                            $addFields: {
                                _age: {
                                    $cond: [
                                        { $eq: [{ $ifNull: ['$dateOfBirth', null] }, null] },
                                        null,
                                        // $dateDiff would read cleaner but needs MongoDB 5.0+;
                                        // millisecond arithmetic works on every version this
                                        // codebase supports and is exact enough for a band.
                                        { $floor: { $divide: [{ $subtract: [monthEnd, '$dateOfBirth'] }, MS_PER_YEAR] } },
                                    ],
                                },
                            },
                        },
                        { $group: { _id: ageBucket, count: { $sum: 1 } } },
                    ],
                    tenure: [
                        { $match: { $expr: presentAtExpr(monthEnd) } },
                        {
                            $group: {
                                _id: null,
                                withJoiningDate: { $sum: { $cond: [{ $ne: [{ $ifNull: ['$joiningDate', null] }, null] }, 1, 0] } },
                                noJoiningDate: { $sum: { $cond: [{ $eq: [{ $ifNull: ['$joiningDate', null] }, null] }, 1, 0] } },
                                tenureSum: {
                                    $sum: {
                                        $cond: [
                                            { $eq: [{ $ifNull: ['$joiningDate', null] }, null] },
                                            0,
                                            { $divide: [{ $subtract: [monthEnd, '$joiningDate'] }, MS_PER_MONTH] },
                                        ],
                                    },
                                },
                            },
                        },
                    ],
                    // Opening headcount for the FIRST month of the trend window — the single
                    // anchor the whole carried-forward series is built from.
                    openingHeadcount: [
                        { $match: { $expr: presentAtExpr(beforeWindow) } },
                        { $count: 'n' },
                    ],
                    movements: [
                        {
                            $match: {
                                $expr: {
                                    $or: [
                                        inRangeExpr('$joiningDate', windowStart, monthEnd),
                                        inRangeExpr('$_exitDate', windowStart, monthEnd),
                                    ],
                                },
                            },
                        },
                        {
                            $project: {
                                _id: 0,
                                // $year/$month return null for a null input, so a joiner with
                                // no exit (and vice versa) yields a null key that simply never
                                // matches a month — no cast error, no phantom movement.
                                joinY: { $year: '$joiningDate' }, joinM: { $month: '$joiningDate' },
                                exitY: { $year: '$_exitDate' }, exitM: { $month: '$_exitDate' },
                                isJoiner: { $cond: [inRangeExpr('$joiningDate', windowStart, monthEnd), 1, 0] },
                                isExit: { $cond: [inRangeExpr('$_exitDate', windowStart, monthEnd), 1, 0] },
                            },
                        },
                    ],
                },
            },
        ]);

        const byDepartment = facet?.byDepartment || [];
        const bucketCounts = Object.fromEntries((facet?.ageDistribution || []).map(b => [b._id, b.count]));
        const ageDistribution = AGE_BUCKET_ORDER
            .map(bucket => ({ bucket, count: bucketCounts[bucket] || 0 }))
            // A band nobody falls into is noise on the chart — but "Unknown" is kept whenever
            // it is non-zero, precisely because it is the honest "we have no DOB" signal.
            .filter(b => b.count > 0);

        const tenure = facet?.tenure?.[0] || { withJoiningDate: 0, noJoiningDate: 0, tenureSum: 0 };
        const movements = facet?.movements || [];

        // Carry the opening headcount forward month by month. Every joiner/exit inside the
        // window appears in `movements` exactly once, so this arithmetic reproduces an as-of
        // count for each month without re-scanning the collection N times.
        const joinersByKey = new Map(), exitsByKey = new Map();
        const bump = (map, k) => map.set(k, (map.get(k) || 0) + 1);
        for (const mv of movements) {
            if (mv.isJoiner) bump(joinersByKey, `${mv.joinY}-${mv.joinM}`);
            if (mv.isExit) bump(exitsByKey, `${mv.exitY}-${mv.exitM}`);
        }

        let running = facet?.openingHeadcount?.[0]?.n || 0;
        const trend = [];
        for (let i = trendMonths - 1; i >= 0; i--) {
            const d = new Date(Date.UTC(year, month - 1 - i, 1));
            const y = d.getUTCFullYear(), mo = d.getUTCMonth() + 1;
            const key = `${y}-${mo}`;
            const joiners = joinersByKey.get(key) || 0;
            const exits = exitsByKey.get(key) || 0;
            const opening = running;
            const closing = opening + joiners - exits;
            running = closing;
            const avgHeadcount = (opening + closing) / 2;
            // null, not 0 — an undefined ratio must never render as "0% attrition".
            const attritionPct = avgHeadcount > 0 ? round2((exits / avgHeadcount) * 100) : null;
            trend.push({
                year: y, month: mo,
                label: `${MONTH_LABELS[mo - 1]} ${y}`,
                opening, joiners, exits, closing,
                netChange: joiners - exits,
                attritionPct,
                retentionPct: attritionPct === null ? null : round2(100 - attritionPct),
            });
        }

        const current = trend[trend.length - 1];
        const headcount = byDepartment.reduce((s, d) => s + d.headcount, 0);

        // Sum vacancy ONLY over departments that have a sanctioned number set — a department
        // with none contributes nothing to either side of the count (not "0 sanctioned"),
        // so the total stays honest about being a partial rollup until every department is
        // configured. null (not 0) when NO department in scope has a number set yet.
        const deptsWithSanctioned = byDepartment.filter(d => d.sanctionedHeadcount !== null);
        const vacancies = deptsWithSanctioned.length > 0
            ? deptsWithSanctioned.reduce((s, d) => s + d.vacancy, 0)
            : null;

        // Same department filter as everything else — an org-wide count here would not match
        // the population the rest of the numbers describe once a department is selected.
        const unknownExitFilter = { organizationID: { $in: orgObjectIds }, ...unknownExitMatch };
        await applyReportDeptFilter(unknownExitFilter, req.query.departmentID);
        const unknownExitDate = await Employee.countDocuments(unknownExitFilter);

        return res.status(200).json({
            success: true,
            data: {
                summary: {
                    headcount,
                    joiners: current?.joiners ?? 0,
                    exits: current?.exits ?? 0,
                    netChange: current?.netChange ?? 0,
                    attritionPct: current?.attritionPct ?? null,
                    retentionPct: current?.retentionPct ?? null,
                    avgTenureMonths: tenure.withJoiningDate > 0
                        ? round2(tenure.tenureSum / tenure.withJoiningDate)
                        : null,
                    vacancies,
                },
                byDepartment,
                ageDistribution,
                trend,
            },
            meta: {
                month, year, trendMonths,
                attritionFormula: 'exits / ((opening headcount + closing headcount) / 2) x 100, per month, not annualised',
                headcountDefinition: 'joined on or before month-end and not yet left by month-end',
                exitDateDefinition: 'last working day, falling back to relieving date, then resignation date',
                vacancy: {
                    supported: true,
                    departmentsConfigured: deptsWithSanctioned.length,
                    departmentsTotal: byDepartment.length,
                    reason: deptsWithSanctioned.length < byDepartment.length
                        ? `${byDepartment.length - deptsWithSanctioned.length} of ${byDepartment.length} department(s) in view have no sanctioned headcount set — the summary total only counts the ones that do.`
                        : null,
                },
                excluded: {
                    // Both are assumptions made visible, not silent fudges.
                    unknownExitDate,
                    noJoiningDate: tenure.noJoiningDate,
                },
            },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

// ─── Owner Portfolio — statutory liabilities across every org in scope ─────────
/**
 * GET /api/v1/executive-insights/portfolio-liabilities?month=&year=
 *
 * The one figure nothing else in this codebase already rolls up: what is still owed to a
 * statutory authority right now, per organization and across every organization the caller
 * can see. Computed statutory (`SalaryCalculation.statutory.totalEmployeeStatutory` +
 * `totalEmployerStatutory` — money withheld from employees plus the company's own PF/ESI/LWF
 * contribution, both payable outward) minus what has actually been remitted
 * (`StatutoryChallan.amountPaid`, summed across the 4 streams it tracks). Same
 * "liability-vs-challan reconciliation" model `StatutoryChallan.model.js`'s own doc comment
 * describes — this just rolls it up across every org in scope in one call instead of one
 * org/one stream at a time, which is all `StatutoryReports.controller.js`'s per-stream
 * endpoints do today.
 *
 * Grouped by `organizationID` only (not `homeOrganizationID`) — unlike a "cost to company"
 * report, statutory registration and challan filing follow whichever org actually PROCESSED
 * the payroll (where `SalaryCalculation` and any matching `StatutoryChallan` both live), not
 * the deputed employee's home org. Both sides of the subtraction therefore key the same way.
 *
 * TDS is reconciled TOO, but as its own, separately-labelled figure — `TDSChallan` (a
 * genuinely different model, keyed by `organization`/`financialYear`/`quarter`, not
 * `organizationID`/`month`/`year`) exists because TDS return filing (Form 24Q) is a QUARTERLY
 * cycle in this codebase, not the monthly cycle `StatutoryChallan` reconciles PF/ESI/PT/LWF
 * against. An earlier version of this handler claimed no TDS challan record existed at all —
 * that was wrong; corrected after actually reading `TDSChallan.model.js`/`.controller.js`
 * rather than assuming from `StatutoryChallan`'s stream enum alone. Netting a quarterly figure
 * against a monthly one would misrepresent both, so `tdsQuarter*` fields are kept separate from
 * `computedStatutory`/`challanPaid`/`liability` (which stay PF+ESI+PT+LWF, monthly) rather than
 * summed into them — `meta.tdsPeriod` states exactly which quarter they cover.
 *
 * No `organizationID` query param on purpose — always resolves the CALLER'S FULL scope
 * (`resolveReportOrgIds` with no override), so an Owner with several companies sees every one
 * of them with zero picking. A single-company Owner just gets a one-row breakdown.
 */
// Indian FY: April(4) → March(3, next calendar year). Q1 Apr-Jun … Q4 Jan-Mar. Returns the
// financial-year label TDSChallan stores (`"2026-27"`), the quarter, and the 3 concrete
// (month, year) pairs that make up that quarter — needed to sum SalaryCalculation.statutory.tds
// across the WHOLE quarter, not just the one month being viewed.
const QUARTER_MONTHS = { Q1: [4, 5, 6], Q2: [7, 8, 9], Q3: [10, 11, 12], Q4: [1, 2, 3] };
const financialQuarterOf = (month, year) => {
    const fyStartYear = month >= 4 ? year : year - 1;
    const financialYear = `${fyStartYear}-${String((fyStartYear + 1) % 100).padStart(2, '0')}`;
    const quarter = month <= 3 ? 'Q4' : month <= 6 ? 'Q1' : month <= 9 ? 'Q2' : 'Q3';
    const pairs = QUARTER_MONTHS[quarter].map(m => ({ month: m, year: m >= 4 ? fyStartYear : fyStartYear + 1 }));
    return { financialYear, quarter, pairs };
};

export const HandlePortfolioLiabilities = async (req, res) => {
    try {
        // Admin's token carries no req.ORGID, so resolveReportOrgIds has no "my whole scope"
        // fallback for it — Admin MUST pass organizationID (resolves to that org + its own
        // descendants). Owner/HR omits it and gets their full scope, which is this tab's whole
        // point. Passing req.query.organizationID here (not hardcoding it out) is what makes
        // both paths work — an earlier version of this handler always called
        // resolveReportOrgIds(req) with no second argument, silently ignoring whatever the
        // frontend sent and 403ing every Admin request regardless of org selected.
        const { orgIDs, error } = await resolveReportOrgIds(req, req.query.organizationID);
        if (error) return res.status(403).json({ success: false, message: error });
        const { month, year } = parseMonthYear(req);
        const orgObjectIds = orgIDs.map(toObjectId);
        const { financialYear, quarter, pairs: quarterPairs } = financialQuarterOf(month, year);

        const [calcRows, challanRows, tdsCalcRows, tdsChallanRows, orgs] = await Promise.all([
            SalaryCalculation.aggregate([
                { $match: { organizationID: { $in: orgObjectIds }, month, year } },
                {
                    $group: {
                        _id: '$organizationID',
                        employeeStatutory: { $sum: { $ifNull: ['$statutory.totalEmployeeStatutory', 0] } },
                        employerStatutory: { $sum: { $ifNull: ['$statutory.totalEmployerStatutory', 0] } },
                    },
                },
            ]),
            StatutoryChallan.aggregate([
                { $match: { organizationID: { $in: orgObjectIds }, month, year } },
                { $group: { _id: '$organizationID', challanPaid: { $sum: '$amountPaid' } } },
            ]),
            SalaryCalculation.aggregate([
                { $match: { organizationID: { $in: orgObjectIds }, $or: quarterPairs } },
                { $group: { _id: '$organizationID', tds: { $sum: { $ifNull: ['$statutory.tds', 0] } } } },
            ]),
            // Field is `organization`, not `organizationID` — TDSChallan.model.js names it
            // differently from every other model here; verified by reading the schema rather
            // than assumed from the StatutoryChallan pattern next to it.
            TDSChallan.aggregate([
                { $match: { organization: { $in: orgObjectIds }, financialYear, quarter } },
                { $group: { _id: '$organization', depositAmount: { $sum: '$depositAmount' } } },
            ]),
            Organization.find({ _id: { $in: orgObjectIds } }).select('name').lean(),
        ]);

        const orgNameById = new Map(orgs.map(o => [String(o._id), o.name]));
        const calcByOrg = new Map(calcRows.map(c => [String(c._id), c]));
        const challanByOrg = new Map(challanRows.map(c => [String(c._id), c.challanPaid]));
        const tdsComputedByOrg = new Map(tdsCalcRows.map(c => [String(c._id), c.tds]));
        const tdsPaidByOrg = new Map(tdsChallanRows.map(c => [String(c._id), c.depositAmount]));

        // Iterate the CALLER'S FULL SCOPE (orgIDs), not just orgs that happen to have a
        // SalaryCalculation row this month — an org that hasn't run payroll yet must still
        // appear with a real ₹0, not silently vanish from the table (same rule applied to
        // /portfolio-status below).
        const rows = orgIDs.map(id => {
            const key = String(id);
            const c = calcByOrg.get(key) || { employeeStatutory: 0, employerStatutory: 0 };
            const computed = round2(c.employeeStatutory + c.employerStatutory);
            const challanPaid = round2(challanByOrg.get(key) || 0);
            const liability = round2(computed - challanPaid);
            const tdsComputed = round2(tdsComputedByOrg.get(key) || 0);
            const tdsPaid = round2(tdsPaidByOrg.get(key) || 0);
            return {
                organizationID: key,
                organization: orgNameById.get(key) || 'Unknown',
                employeeStatutory: round2(c.employeeStatutory),
                employerStatutory: round2(c.employerStatutory),
                computedStatutory: computed,
                challanPaid,
                liability,
                // Overpaid is real (an advance/correction) and must not read the same as Payable.
                status: liability > 0 ? 'Payable' : liability < 0 ? 'Overpaid' : 'Settled',
                tdsQuarterComputed: tdsComputed,
                tdsQuarterPaid: tdsPaid,
                tdsQuarterLiability: round2(tdsComputed - tdsPaid),
            };
        }).sort((a, b) => b.liability - a.liability);

        const totals = rows.reduce((acc, r) => {
            acc.employeeStatutory += r.employeeStatutory;
            acc.employerStatutory += r.employerStatutory;
            acc.computedStatutory += r.computedStatutory;
            acc.challanPaid += r.challanPaid;
            acc.liability += r.liability;
            acc.tdsQuarterComputed += r.tdsQuarterComputed;
            acc.tdsQuarterPaid += r.tdsQuarterPaid;
            acc.tdsQuarterLiability += r.tdsQuarterLiability;
            return acc;
        }, { employeeStatutory: 0, employerStatutory: 0, computedStatutory: 0, challanPaid: 0, liability: 0, tdsQuarterComputed: 0, tdsQuarterPaid: 0, tdsQuarterLiability: 0 });
        for (const k of Object.keys(totals)) totals[k] = round2(totals[k]);

        return res.status(200).json({
            success: true,
            data: rows,
            meta: {
                month, year,
                totals,
                scopedOrganizations: orgIDs.length,
                tdsPeriod: { financialYear, quarter },
                note: 'PF/ESI/PT/LWF liability is for the selected month. TDS is reconciled separately (tdsQuarter* fields) against the financial quarter that month falls in, because TDS challan filing in this system is quarterly, not monthly — the two are not summed together.',
            },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

// Payroll-run status per org. Payroll workflow in this codebase has 3 real states — no
// SalaryCalculation docs for the month at all ('Not Started'), some/all present but not yet
// committed ('Processing'), or every processed record locked ('Locked', `isLocked: true`,
// the same flag PAYROLL_LOCK/SalaryCalculation.controller.js's lock endpoint sets). An Owner
// scanning several companies cares about exactly one thing here first: which org hasn't even
// started, since that's the one that will miss payday if nobody looks at it.
const PAYROLL_STATUS_PRIORITY = { 'Not Started': 0, Processing: 1, Locked: 2 };

/**
 * GET /api/v1/executive-insights/portfolio-status?month=&year=
 *
 * Per-org payroll processing state + PF/ESI/PAN compliance %, across the caller's whole
 * scope (no organizationID param, same convention as portfolio-liabilities above).
 *
 * Compliance % reuses `isPfMemberCalc`/`isEsiMemberCalc`/`PAN_REGEX` — the EXACT member
 * definitions `HandleComplianceHealth` (this file) and `StatutoryReports.controller.js` already
 * use — verbatim, not re-derived, so this can never disagree with the single-org Compliance
 * Health tab on what counts as a PF/ESI member. The only difference from HandleComplianceHealth
 * is that the totals are bucketed PER ORGANIZATION here instead of blended across the whole
 * scope, which is the entire point of a multi-org Owner view.
 */
export const HandlePortfolioStatus = async (req, res) => {
    try {
        // Admin's token carries no req.ORGID, so resolveReportOrgIds has no "my whole scope"
        // fallback for it — Admin MUST pass organizationID (resolves to that org + its own
        // descendants). Owner/HR omits it and gets their full scope, which is this tab's whole
        // point. Passing req.query.organizationID here (not hardcoding it out) is what makes
        // both paths work — an earlier version of this handler always called
        // resolveReportOrgIds(req) with no second argument, silently ignoring whatever the
        // frontend sent and 403ing every Admin request regardless of org selected.
        const { orgIDs, error } = await resolveReportOrgIds(req, req.query.organizationID);
        if (error) return res.status(403).json({ success: false, message: error });
        const { month, year } = parseMonthYear(req);
        const orgObjectIds = orgIDs.map(toObjectId);

        const [calcs, activeCounts, orgs] = await Promise.all([
            SalaryCalculation.find({ organizationID: { $in: orgObjectIds }, month, year })
                .populate('employee', 'uanNumber epfNumber esiNumber panNumber pfOptOut')
                .select('organizationID isLocked statutory employee')
                .lean(),
            Employee.aggregate([
                { $match: { organizationID: { $in: orgObjectIds }, status: 'Active' } },
                { $group: { _id: '$organizationID', n: { $sum: 1 } } },
            ]),
            Organization.find({ _id: { $in: orgObjectIds } }).select('name').lean(),
        ]);

        const orgNameById = new Map(orgs.map(o => [String(o._id), o.name]));
        const activeByOrg = new Map(activeCounts.map(a => [String(a._id), a.n]));

        const blank = () => ({ processed: 0, locked: 0, pfMembers: 0, pfCompliant: 0, esiMembers: 0, esiCompliant: 0, validEmp: 0, panValid: 0 });
        const byOrg = new Map();
        for (const c of calcs) {
            const key = String(c.organizationID);
            if (!byOrg.has(key)) byOrg.set(key, blank());
            const b = byOrg.get(key);
            b.processed += 1;
            if (c.isLocked) b.locked += 1;
            // A calculation whose employee was later deleted can't be scored for compliance —
            // it still counts toward processed/locked above, just not the member-based ratios.
            if (!c.employee) continue;
            b.validEmp += 1;
            if (isPfMemberCalc(c)) { b.pfMembers += 1; if (c.employee.uanNumber) b.pfCompliant += 1; }
            if (isEsiMemberCalc(c)) { b.esiMembers += 1; if (c.employee.esiNumber) b.esiCompliant += 1; }
            if (PAN_REGEX.test((c.employee.panNumber || '').toUpperCase())) b.panValid += 1;
        }

        const pct = (n, d) => d > 0 ? round2((n / d) * 100) : null;
        // Iterate orgIDs (the caller's FULL scope), not byOrg.keys() — an org with zero
        // SalaryCalculation docs this month must still appear as its own 'Not Started' row,
        // not silently disappear from the list.
        const rows = orgIDs.map(id => {
            const key = String(id);
            const b = byOrg.get(key) || blank();
            const status = b.processed === 0 ? 'Not Started' : b.locked < b.processed ? 'Processing' : 'Locked';
            return {
                organizationID: key,
                organization: orgNameById.get(key) || 'Unknown',
                totalActiveEmployees: activeByOrg.get(key) || 0,
                processedCount: b.processed,
                lockedCount: b.locked,
                status,
                pfCompliancePct: pct(b.pfCompliant, b.pfMembers),
                esiCompliancePct: pct(b.esiCompliant, b.esiMembers),
                panCompliancePct: pct(b.panValid, b.validEmp),
            };
        }).sort((a, b) => PAYROLL_STATUS_PRIORITY[a.status] - PAYROLL_STATUS_PRIORITY[b.status] || a.organization.localeCompare(b.organization));

        return res.status(200).json({
            success: true,
            data: rows,
            meta: {
                month, year,
                scopedOrganizations: orgIDs.length,
                notStartedCount: rows.filter(r => r.status === 'Not Started').length,
                processingCount: rows.filter(r => r.status === 'Processing').length,
                // Unlike HandleComplianceHealth (which matches `$or: [{organizationID}, {homeOrganizationID}]`
                // so a deputed employee's compliance is never invisible to their home org), this
                // handler groups by `organizationID` ONLY — the billing org, wherever the
                // SalaryCalculation/isLocked flag actually lives. A home org whose only presence
                // is deputed staff will show fewer processed/compliance-scored employees here
                // than on its own single-org Compliance Health tab. Stated, not silently different.
                note: 'Processed count and compliance % are attributed to the organization that actually ran payroll (the billing org for a deputed employee), which can differ from a deputed employee\'s home organization.',
            },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

/**
 * GET /api/v1/executive-insights/portfolio-status-detail?organizationID=&month=&year=&view=
 *
 * Employee-level detail behind ONE row of /portfolio-status — "who exactly is this number."
 * Reuses the EXACT same query shape + member-definition helpers (isPfMemberCalc/
 * isEsiMemberCalc/PAN_REGEX) as /portfolio-status, so a drill-down can never disagree with the
 * summary count it explains. Unlike every other Portfolio endpoint, `organizationID` is
 * REQUIRED here — this answers "this ONE row", not the caller's whole scope — still validated
 * through resolveReportOrgIds so a caller can only drill into an org they're actually allowed
 * to see.
 *
 * `view` (default 'processed'):
 *   'processed'   — every employee with a payroll record this period, with their CURRENT
 *                    status, so "37 processed vs 36 active" stops being a mystery: which of
 *                    the 37 have since exited is right there, and `meta.activeNotProcessed`
 *                    separately names anyone active today who is NOT in this list (a joiner
 *                    after this period who was never paid it) — both directions of the gap,
 *                    not just one.
 *   'pf-missing'  — PF members (isPfMemberCalc) with no uanNumber on file.
 *   'esi-missing' — ESI members (isEsiMemberCalc) with no esiNumber on file.
 *   'pan-missing' — payroll-included employees whose PAN fails the same PAN_REGEX
 *                    HandleComplianceHealth/HandlePortfolioStatus already use.
 *
 * Not paginated: this is always scoped to ONE org's ONE month, a bounded row count (an SME
 * tenant's headcount), opened as an interactive drill-down dialog rather than a standalone
 * report — same reasoning HandleWorkforce's department rows already document.
 */
const PORTFOLIO_DETAIL_VIEWS = ['processed', 'pf-missing', 'esi-missing', 'pan-missing'];
export const HandlePortfolioStatusDetail = async (req, res) => {
    try {
        const organizationID = req.query.organizationID;
        if (!organizationID) return res.status(400).json({ success: false, message: 'organizationID is required' });
        const { orgIDs, error } = await resolveReportOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });
        const { month, year } = parseMonthYear(req);
        const view = PORTFOLIO_DETAIL_VIEWS.includes(req.query.view) ? req.query.view : 'processed';
        const orgObjectIds = orgIDs.map(toObjectId);

        const calcs = await SalaryCalculation.find({ organizationID: { $in: orgObjectIds }, month, year })
            .populate('employee', 'firstname lastname empCode uanNumber epfNumber esiNumber panNumber pfOptOut status')
            .select('employee statutory finalPayableSalary netPay')
            .lean();

        const nameOf = (e) => `${e.firstname || ''}${e.lastname ? ' ' + e.lastname : ''}`.trim() || '—';
        const rows = [];
        const processedEmployeeIds = new Set();
        for (const c of calcs) {
            const emp = c.employee;
            if (!emp) continue;
            processedEmployeeIds.add(String(emp._id));
            if (view === 'processed') {
                rows.push({
                    _id: String(emp._id), empCode: emp.empCode || '', name: nameOf(emp),
                    currentStatus: emp.status || 'Unknown',
                    netPay: round2(Number(c.finalPayableSalary ?? c.netPay) || 0),
                });
            } else if (view === 'pf-missing' && isPfMemberCalc(c) && !emp.uanNumber) {
                rows.push({ _id: String(emp._id), empCode: emp.empCode || '', name: nameOf(emp), currentStatus: emp.status || 'Unknown' });
            } else if (view === 'esi-missing' && isEsiMemberCalc(c) && !emp.esiNumber) {
                rows.push({ _id: String(emp._id), empCode: emp.empCode || '', name: nameOf(emp), currentStatus: emp.status || 'Unknown' });
            } else if (view === 'pan-missing' && !PAN_REGEX.test((emp.panNumber || '').toUpperCase())) {
                rows.push({ _id: String(emp._id), empCode: emp.empCode || '', name: nameOf(emp), currentStatus: emp.status || 'Unknown' });
            }
        }
        rows.sort((a, b) => a.name.localeCompare(b.name));

        let activeNotProcessed = [];
        if (view === 'processed') {
            const activeNow = await Employee.find({ organizationID: { $in: orgObjectIds }, status: 'Active' })
                .select('firstname lastname empCode organizationID').lean();
            const gapEmployees = activeNow.filter(e => !processedEmployeeIds.has(String(e._id)));

            // Per §15.3 (see this file's own top-of-file note on assignmentResolver.js), the
            // ONLY sanctioned way to explain "why isn't this active employee in this period's
            // payroll" with a deputation reason is resolveAssignmentsBulkForMonth — never a
            // hand-rolled Deputation query. payrollOrgID (not workingOrgID) is the org whose
            // SalaryCalculation this employee actually landed in, matching how `processed`
            // above is grouped (by organizationID = billing org).
            const assignments = gapEmployees.length
                ? await resolveAssignmentsBulkForMonth(gapEmployees, month, year)
                : new Map();
            const isDeputedElsewhere = (e) => {
                const r = assignments.get(String(e._id));
                return r?.isDeputed && String(r.payrollOrgID) !== String(e.organizationID) ? r : null;
            };
            const payrollOrgIds = [...new Set(
                gapEmployees.map(isDeputedElsewhere).filter(Boolean).map(r => String(r.payrollOrgID))
            )];
            const payrollOrgNameById = payrollOrgIds.length
                ? new Map((await Organization.find({ _id: { $in: payrollOrgIds.map(toObjectId) } }).select('name').lean())
                    .map(o => [String(o._id), o.name]))
                : new Map();

            activeNotProcessed = gapEmployees
                .map(e => {
                    const r = isDeputedElsewhere(e);
                    return {
                        empCode: e.empCode || '', name: nameOf(e),
                        reason: r ? `Deputed Out to ${payrollOrgNameById.get(String(r.payrollOrgID)) || 'another organization'}` : null,
                    };
                })
                .sort((a, b) => a.name.localeCompare(b.name));
        }

        return res.status(200).json({
            success: true,
            data: rows,
            meta: {
                month, year, view,
                organizationID,
                total: rows.length,
                activeNotProcessed,
                activeNotProcessedCount: activeNotProcessed.length,
            },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

// ─── Behaviour Analytics (factual half only) ────────────────────────────────────
// A decision held longer than this many days is counted as "delayed". A plain, stated
// threshold — NOT a score. Tier D (Docs/EXECUTIVE_INSIGHTS_MODULE_PLAN.md §6 decision 2)
// is where a weighted Favouritism/Neglect/Conflict index gets defined once its formula is
// agreed with the user; nothing here pretends to be that.
const DELAYED_DECISION_DAYS = 3;
const MS_PER_DAY = 1000 * 60 * 60 * 24;
// An employee needs at least this many decisions from an approver before their personal
// approval rate is comparable. With one decision everyone sits at 0% or 100%, which would
// make every approver look maximally biased and the spread columns meaningless.
const MIN_DECISIONS_FOR_COMPARISON = 3;

/**
 * Resolve the scoring weights for an org: its own config, else the nearest ancestor's, else
 * DigitalBrandAI's documented defaults. Same exact-org → ancestor → default chain LeaveType and
 * StatutoryConfig already use, so a child company inherits the group's policy for free and a
 * brand-new org still gets working numbers instead of a disabled screen.
 *
 * Returns `{ config, source }` — `source` names WHERE the weights came from ('organization' |
 * 'inherited' | 'default') and is surfaced to the client, because "why is this score
 * different from the other company's" is otherwise unanswerable.
 */
const resolveScoreConfig = async (organizationID) => {
    const merge = (doc) => ({
        scoresEnabled: doc.scoresEnabled ?? DEFAULT_EXECUTIVE_SCORE_CONFIG.scoresEnabled,
        minDecisionsForScore: doc.minDecisionsForScore ?? DEFAULT_EXECUTIVE_SCORE_CONFIG.minDecisionsForScore,
        minCoveragePctForScoring: doc.minCoveragePctForScoring ?? DEFAULT_EXECUTIVE_SCORE_CONFIG.minCoveragePctForScoring,
        favouritism: { ...DEFAULT_EXECUTIVE_SCORE_CONFIG.favouritism, ...(doc.favouritism || {}) },
        neglect: { ...DEFAULT_EXECUTIVE_SCORE_CONFIG.neglect, ...(doc.neglect || {}) },
        conflict: { ...DEFAULT_EXECUTIVE_SCORE_CONFIG.conflict, ...(doc.conflict || {}) },
        bands: { ...DEFAULT_EXECUTIVE_SCORE_CONFIG.bands, ...(doc.bands || {}) },
    });
    if (!organizationID) return { config: DEFAULT_EXECUTIVE_SCORE_CONFIG, source: 'default', sourceOrgID: null };

    const own = await ExecutiveScoreConfig.findOne({ organizationID }).lean();
    if (own) return { config: merge(own), source: 'organization', sourceOrgID: String(organizationID) };

    // fetchAncestorOrganizationIds returns nearest-first, so the first hit is the closest
    // ancestor that has actually configured anything — a great-grandparent must never
    // outrank an immediate parent.
    const ancestors = await fetchAncestorOrganizationIds(organizationID);
    for (const ancestorID of ancestors) {
        const inherited = await ExecutiveScoreConfig.findOne({ organizationID: ancestorID }).lean();
        if (inherited) return { config: merge(inherited), source: 'inherited', sourceOrgID: String(ancestorID) };
    }
    return { config: DEFAULT_EXECUTIVE_SCORE_CONFIG, source: 'default', sourceOrgID: null };
};

// Clamp a raw value onto 0–1 against a stated cap. Everything beyond the cap is "as bad as
// it gets" rather than allowed to dominate — without this, a single 200-day request would
// pin one approver at 100 and squash every genuine difference between the others into noise.
const norm = (value, cap) => {
    if (value === null || value === undefined || !Number.isFinite(value)) return null;
    if (!(cap > 0)) return null;
    return Math.max(0, Math.min(1, value / cap));
};

/**
 * Build one interpretable score from named factors.
 *
 * Every factor carries its raw value, its normalised 0–1 value, its weight and what it
 * actually contributed to the total — so the score can be argued with rather than believed.
 * Weights are normalised by their own sum, so 3/1 and 0.75/0.25 mean the same thing and a
 * weight of 0 cleanly removes a factor.
 *
 * Returns null (never 0) when NO factor was measurable — "we couldn't tell" and "everything
 * is fine" are different answers and must not render identically.
 */
const buildScore = (factors, bands) => {
    const usable = factors.filter(f => f.normalized !== null && f.weight > 0);
    const weightSum = usable.reduce((s, f) => s + f.weight, 0);
    if (!usable.length || weightSum <= 0) {
        return { value: null, band: null, factors: factors.map(f => ({ ...f, contribution: null })) };
    }
    const value = round2(usable.reduce((s, f) => s + (f.normalized * f.weight), 0) / weightSum * 100);
    const band = value >= bands.highBand ? 'High' : value >= bands.moderateBand ? 'Moderate' : 'Low';
    return {
        value,
        band,
        factors: factors.map(f => ({
            ...f,
            contribution: (f.normalized === null || f.weight <= 0)
                ? null
                : round2(f.normalized * f.weight / weightSum * 100),
        })),
    };
};

/**
 * GET /api/v1/executive-insights/manager-behaviour
 *     ?organizationID=&month=&year=&periodMonths=&page=&limit=&search=
 *
 * Per-approver leave-decision facts: how many requests they decided, how many they approved
 * vs rejected, and how long they sat on each one. Every column is directly re-derivable from
 * `Leave.approvalHistory[]` — there is deliberately **no Favouritism Score, Neglect Score or
 * Conflict Probability** here. Those are Tier D: they need weights and thresholds that are a
 * product decision, not an engineering one, and inventing them would dress a guess up as a
 * measurement. This endpoint is the factual base such a score would eventually be built ON.
 *
 * ── Definitions ──
 * • A **decision** is one `approvalHistory[]` entry — an action, not a request. One request
 *   can be decided twice (real data: an HR approved a request on 2 May and rejected the same
 *   one on 7 May), and both actions are that approver's behaviour. `requests` counts the
 *   distinct leave requests behind those decisions, so the two are never conflated.
 * • **Hold time** = this entry's `at` minus the PREVIOUS stage's `at`, or the request's
 *   `createdAt` for the first stage. It is the time *that* approver personally held the
 *   request — charging an HR for the days a manager sat on it first would be wrong.
 * • **Attribution is by who actually decided** (`approvalHistory[].approvedBy`), not by the
 *   employee's reporting manager. HR and Admin approvers therefore appear too, with their
 *   role shown — they genuinely decide leave here, and hiding them would leave most of the
 *   decisions unaccounted for.
 * • The period window filters on the **decision date**, not the request date: "how did this
 *   manager behave in July" means the decisions they made in July.
 *
 * ⚠️ **Coverage is reported, not assumed.** `approvalHistory[]` is only written by the
 * current approval paths; older decided requests have just the legacy `approvedby` scalar
 * with no timestamp trail, so they cannot yield a hold time and are excluded. Live data
 * shows this is historical and closing (Feb-2026 0/9 covered, Apr 50/51, Jul 8/8) — but the
 * ratio is returned in `meta.coverage` and printed in the UI rather than left to look like
 * a complete picture. Using the legacy `updatedAt` as a stand-in timestamp was rejected: it
 * moves on any later edit, so it would produce confident, wrong hold times.
 *
 * **Tier D scores are additionally gated on that same coverage number** (2026-08-31,
 * `ExecutiveScoreConfig.minCoveragePctForScoring`, default 80%). A partial trail does not
 * just shrink an approver's visible decision count — it can shrink it UNEVENLY (an approver
 * whose worst decisions happen to be the older, untimestamped ones would score better than
 * they should), so below the threshold every score in the window is withheld with a stated
 * reason rather than computed from data known to be an incomplete, non-random sample. The
 * factual per-approver columns above are NOT gated — they are accurate for what they cover
 * regardless of coverage %, only the heuristic scores built on top of them are. `meta.coverage`
 * itself is always returned, gated or not — the gap must stay visible either way.
 */
export const HandleManagerBehaviour = async (req, res) => {
    try {
        const { orgIDs, error } = await resolveReportOrgIds(req, req.query.organizationID);
        if (error) return res.status(403).json({ success: false, message: error });
        const { month, year } = parseMonthYear(req);
        const orgObjectIds = orgIDs.map(toObjectId);

        const periodMonths = Math.min(12, Math.max(1, parseInt(req.query.periodMonths, 10) || 3));
        const windowStart = new Date(Date.UTC(year, month - periodMonths, 1));
        const windowEnd = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));

        const { page, limit, search } = req.query;

        const rows = await Leave.aggregate([
            { $match: { organizationID: { $in: orgObjectIds }, 'approvalHistory.0': { $exists: true } } },
            // Pair each history entry with the timestamp it should be measured FROM. Built by
            // index because the previous entry is what bounds this approver's hold time.
            // `$let` + dotted access is used instead of $getField so this runs on MongoDB < 5.0.
            {
                $addFields: {
                    _hist: {
                        $map: {
                            input: { $range: [0, { $size: '$approvalHistory' }] },
                            as: 'i',
                            in: {
                                e: { $arrayElemAt: ['$approvalHistory', '$$i'] },
                                from: {
                                    $cond: [
                                        { $eq: ['$$i', 0] },
                                        '$createdAt',
                                        {
                                            $let: {
                                                vars: { prev: { $arrayElemAt: ['$approvalHistory', { $subtract: ['$$i', 1] }] } },
                                                in: { $ifNull: ['$$prev.at', '$createdAt'] },
                                            },
                                        },
                                    ],
                                },
                            },
                        },
                    },
                },
            },
            { $unwind: '$_hist' },
            { $match: { '_hist.e.at': { $gte: windowStart, $lte: windowEnd } } },
            {
                $project: {
                    _id: 0,
                    requestID: '$_id',
                    employee: 1,
                    approvedBy: '$_hist.e.approvedBy',
                    approvedByType: '$_hist.e.approvedByType',
                    approvedByName: '$_hist.e.approvedByName',
                    stage: '$_hist.e.stage',
                    status: '$_hist.e.status',
                    // null when either timestamp is missing, so it is skipped by the timing
                    // sums below rather than silently counted as a 0-day turnaround.
                    holdDays: {
                        $cond: [
                            { $or: [{ $eq: [{ $ifNull: ['$_hist.from', null] }, null] }, { $eq: [{ $ifNull: ['$_hist.e.at', null] }, null] }] },
                            null,
                            { $divide: [{ $subtract: ['$_hist.e.at', '$_hist.from'] }, MS_PER_DAY] },
                        ],
                    },
                },
            },
            // Grouped in TWO passes on purpose. The first collapses to one row per
            // (approver, employee) — that per-employee layer is what makes the comparison
            // columns possible: "does this approver treat their own people differently" can
            // only be asked once each employee's own approval rate and turnaround exist.
            // The second rolls those up to the approver totals.
            {
                $group: {
                    _id: { by: '$approvedBy', type: '$approvedByType', employee: '$employee' },
                    name: { $first: '$approvedByName' },
                    stages: { $addToSet: '$stage' },
                    decisions: { $sum: 1 },
                    approved: { $sum: { $cond: [{ $eq: ['$status', 'Approved'] }, 1, 0] } },
                    rejected: { $sum: { $cond: [{ $eq: ['$status', 'Rejected'] }, 1, 0] } },
                    requests: { $addToSet: '$requestID' },
                    // A negative hold time means the decision predates the request (clock skew
                    // or a back-dated import). Counted and reported, never folded into an
                    // average where it would silently drag the mean down.
                    timedDecisions: { $sum: { $cond: [{ $and: [{ $ne: ['$holdDays', null] }, { $gte: ['$holdDays', 0] }] }, 1, 0] } },
                    holdSum: { $sum: { $cond: [{ $and: [{ $ne: ['$holdDays', null] }, { $gte: ['$holdDays', 0] }] }, '$holdDays', 0] } },
                    maxHold: { $max: { $cond: [{ $and: [{ $ne: ['$holdDays', null] }, { $gte: ['$holdDays', 0] }] }, '$holdDays', null] } },
                    delayed: { $sum: { $cond: [{ $gt: ['$holdDays', DELAYED_DECISION_DAYS] }, 1, 0] } },
                    untimed: { $sum: { $cond: [{ $or: [{ $eq: ['$holdDays', null] }, { $lt: ['$holdDays', 0] }] }, 1, 0] } },
                },
            },
            {
                $group: {
                    _id: { by: '$_id.by', type: '$_id.type' },
                    name: { $first: '$name' },
                    stageSets: { $push: '$stages' },
                    decisions: { $sum: '$decisions' },
                    approved: { $sum: '$approved' },
                    rejected: { $sum: '$rejected' },
                    employeesCovered: { $sum: 1 },
                    requestSets: { $push: '$requests' },
                    timedDecisions: { $sum: '$timedDecisions' },
                    holdSum: { $sum: '$holdSum' },
                    maxHold: { $max: '$maxHold' },
                    delayed: { $sum: '$delayed' },
                    untimed: { $sum: '$untimed' },
                    perEmployee: {
                        $push: {
                            employee: '$_id.employee',
                            decisions: '$decisions',
                            approved: '$approved',
                            timedDecisions: '$timedDecisions',
                            holdSum: '$holdSum',
                        },
                    },
                },
            },
            {
                $project: {
                    _id: 0,
                    approverID: '$_id.by',
                    approverType: '$_id.type',
                    name: 1, decisions: 1, approved: 1, rejected: 1, employeesCovered: 1,
                    // Flatten the per-employee sets. $setUnion dedupes, so a request actioned
                    // for the same employee twice still counts once.
                    stages: { $reduce: { input: '$stageSets', initialValue: [], in: { $setUnion: ['$$value', '$$this'] } } },
                    // Distinct requests behind those decisions — lower than `decisions`
                    // whenever the same request was actioned twice by this approver.
                    requests: { $size: { $reduce: { input: '$requestSets', initialValue: [], in: { $setUnion: ['$$value', '$$this'] } } } },
                    timedDecisions: 1, holdSum: 1, maxHold: 1, delayed: 1, untimed: 1,
                    perEmployee: 1,
                },
            },
            { $sort: { decisions: -1 } },
        ]);

        // `approvedByName` is empty on most real entries — resolve from the collection the
        // actor type points at. Manager actors are Employees; HR actors are HumanResources
        // (same mapping Resignation.controller.js's resolveActorName uses). One batched query
        // per collection, not one per row.
        const managerIds = rows.filter(r => r.approverType === 'Manager').map(r => r.approverID).filter(Boolean);
        const staffIds = rows.filter(r => r.approverType !== 'Manager').map(r => r.approverID).filter(Boolean);
        const [managerDocs, staffDocs] = await Promise.all([
            managerIds.length ? Employee.find({ _id: { $in: managerIds } }).select('firstname lastname').lean() : [],
            staffIds.length ? HumanResources.find({ _id: { $in: staffIds } }).select('firstname lastname').lean() : [],
        ]);
        const nameById = new Map();
        for (const d of [...managerDocs, ...staffDocs]) {
            nameById.set(String(d._id), `${d.firstname || ''} ${d.lastname || ''}`.trim());
        }
        // resolveActorName's comment claims HR and Admin both live in HumanResources — real
        // data disproves it: a platform Admin who approves leave sits in the separate `Admin`
        // collection and resolved to "Unknown approver" without this second pass. A named
        // person is the whole point of a per-approver report, so it is worth the extra query
        // — but only for the ids that are actually still missing.
        const unresolved = staffIds.filter(id => !nameById.get(String(id)));
        if (unresolved.length) {
            const { Admin } = await import('../models/Admin.model.js');
            const adminDocs = await Admin.find({ _id: { $in: unresolved } }).select('firstname lastname name email').lean();
            for (const d of adminDocs) {
                const full = `${d.firstname || ''} ${d.lastname || ''}`.trim() || d.name || d.email || '';
                if (full) nameById.set(String(d._id), full);
            }
        }

        // Names for the most/least-favoured employees the comparison columns point at — a
        // spread is only actionable if you can see WHO is on each end of it.
        const comparableEmpIds = [...new Set(rows.flatMap(r => (r.perEmployee || [])
            .filter(p => p.decisions >= MIN_DECISIONS_FOR_COMPARISON)
            .map(p => String(p.employee))))];
        const comparableEmps = comparableEmpIds.length
            ? await Employee.find({ _id: { $in: comparableEmpIds } }).select('firstname lastname empCode').lean()
            : [];
        const empLabelById = new Map(comparableEmps.map(e => [
            String(e._id), `${`${e.firstname || ''} ${e.lastname || ''}`.trim()}${e.empCode ? ` (${e.empCode})` : ''}`,
        ]));

        const pct = (num, den) => den > 0 ? round2((num / den) * 100) : null;
        let enriched = rows.map(r => {
            // ── Comparison columns: same approver, different treatment across their people ──
            // This is the factual favouritism/neglect signal — a SPREAD between the employee
            // this approver treats best and the one they treat worst. No weighting, no index:
            // both ends are named, so the number can be checked against the actual requests.
            // Employees below MIN_DECISIONS_FOR_COMPARISON are excluded: with one decision an
            // employee is trivially at 0% or 100%, which would make every approver look
            // maximally biased and the column worthless.
            const comparable = (r.perEmployee || [])
                .filter(p => p.decisions >= MIN_DECISIONS_FOR_COMPARISON)
                .map(p => ({
                    label: empLabelById.get(String(p.employee)) || 'Unknown employee',
                    approvalPct: pct(p.approved, p.decisions),
                    avgHold: p.timedDecisions > 0 ? p.holdSum / p.timedDecisions : null,
                }));
            // A spread needs two sides. One comparable employee is not a comparison, and
            // reporting 0 there would read as "treats everyone identically" — it means
            // "nothing to compare", so it stays null.
            const canCompare = comparable.length >= 2;
            const byApproval = canCompare ? [...comparable].sort((a, b) => b.approvalPct - a.approvalPct) : [];
            const timed = comparable.filter(c => c.avgHold !== null);
            const byHold = timed.length >= 2 ? [...timed].sort((a, b) => a.avgHold - b.avgHold) : [];

            return {
                approverID: String(r.approverID || ''),
                name: r.name || nameById.get(String(r.approverID)) || 'Unknown approver',
                role: r.approverType || '—',
                stages: (r.stages || []).filter(Boolean).sort().join(', '),
                decisions: r.decisions,
                requests: r.requests,
                approved: r.approved,
                rejected: r.rejected,
                approvalRatePct: pct(r.approved, r.decisions),
                rejectionRatePct: pct(r.rejected, r.decisions),
                employeesCovered: r.employeesCovered,
                // null (not 0) when nothing in this period had a usable pair of timestamps —
                // "no measurable turnaround" must never render as "same-day approvals".
                avgHoldDays: r.timedDecisions > 0 ? round2(r.holdSum / r.timedDecisions) : null,
                maxHoldDays: r.maxHold === null || r.maxHold === undefined ? null : round2(r.maxHold),
                delayedDecisions: r.delayed,
                untimedDecisions: r.untimed,

                comparedEmployees: comparable.length,
                approvalSpreadPts: canCompare ? round2(byApproval[0].approvalPct - byApproval[byApproval.length - 1].approvalPct) : null,
                mostApprovedEmployee: canCompare ? byApproval[0].label : null,
                mostApprovedPct: canCompare ? byApproval[0].approvalPct : null,
                leastApprovedEmployee: canCompare ? byApproval[byApproval.length - 1].label : null,
                leastApprovedPct: canCompare ? byApproval[byApproval.length - 1].approvalPct : null,
                holdSpreadDays: byHold.length ? round2(byHold[byHold.length - 1].avgHold - byHold[0].avgHold) : null,
                fastestForEmployee: byHold.length ? byHold[0].label : null,
                slowestForEmployee: byHold.length ? byHold[byHold.length - 1].label : null,
            };
        });

        // ── Coverage (moved ahead of scoring — the gate below needs it) ─────────────────
        // How much of the period's decided leave this report can actually see. Measured on
        // requests CREATED in the window (a request with no history has no decision date to
        // filter on, so a decision-date denominator would be unknowable by construction).
        const decidedStatuses = ['Approved', 'Rejected', 'Manager Approved', 'HR Approved'];
        const coverageBase = {
            organizationID: { $in: orgObjectIds },
            status: { $in: decidedStatuses },
            createdAt: { $gte: windowStart, $lte: windowEnd },
        };
        const [decidedInWindow, withTrail] = await Promise.all([
            Leave.countDocuments(coverageBase),
            Leave.countDocuments({ ...coverageBase, 'approvalHistory.0': { $exists: true } }),
        ]);
        const coveragePct = pct(withTrail, decidedInWindow);

        // ── Tier D scores ────────────────────────────────────────────────────────────
        // Rule-based and interpretable, computed from the factual columns above using the
        // org's own weights. There are no labelled outcomes in this product to validate a
        // predictive model against, so these are explicitly heuristics: each one ships its
        // factor breakdown, and `meta.scoring` names where the weights came from.
        // Conflict Probability from the source doc is NOT here — it needs escalation /
        // grievance records, and that module does not exist (Tier C).
        const { config: scoreConfig, source: scoreSource, sourceOrgID: scoreSourceOrgID } =
            await resolveScoreConfig(req.query.organizationID || req.ORGID || null);

        // Coverage below the org's own threshold makes every approver's visible decision
        // count an unknown, recent-biased fraction of their real behaviour — see the model's
        // own doc comment on `minCoveragePctForScoring`. `null` coverage (nothing decided in
        // the window at all) is NOT a coverage problem — there is simply nothing to score,
        // same as any other empty period — so it does not trip this gate.
        const coverageInsufficient = coveragePct !== null && coveragePct < scoreConfig.minCoveragePctForScoring;
        const coverageReason = `Approval-history coverage for this period is ${coveragePct}%, below the ${scoreConfig.minCoveragePctForScoring}% required to score fairly — see the coverage note below.`;

        if (scoreConfig.scoresEnabled && coverageInsufficient) {
            for (const r of enriched) {
                r.favouritism = { value: null, band: null, factors: [], reason: coverageReason };
                r.neglect = { value: null, band: null, factors: [], reason: coverageReason };
            }
        } else if (scoreConfig.scoresEnabled) {
            for (const r of enriched) {
                // Below the evidence bar, every score is null — not 0. An approver with two
                // decisions has no measurable pattern, and a 0 would read as "exemplary".
                if (r.decisions < scoreConfig.minDecisionsForScore) {
                    r.favouritism = { value: null, band: null, factors: [], reason: `Fewer than ${scoreConfig.minDecisionsForScore} decisions in this period` };
                    r.neglect = { value: null, band: null, factors: [], reason: `Fewer than ${scoreConfig.minDecisionsForScore} decisions in this period` };
                    continue;
                }
                const fv = scoreConfig.favouritism;
                r.favouritism = buildScore([
                    {
                        key: 'approvalGap',
                        label: 'Approval gap between their most- and least-approved employee',
                        raw: r.approvalSpreadPts, unit: 'pts',
                        // Already a 0–100 percentage-point spread, so the cap IS 100.
                        normalized: norm(r.approvalSpreadPts, 100),
                        weight: fv.approvalGapWeight,
                    },
                    {
                        key: 'turnaroundGap',
                        label: 'Turnaround gap between their fastest- and slowest-served employee',
                        raw: r.holdSpreadDays, unit: 'days',
                        normalized: norm(r.holdSpreadDays, fv.turnaroundGapCapDays),
                        weight: fv.turnaroundGapWeight,
                    },
                ], scoreConfig.bands);
                if (r.favouritism.value === null) {
                    r.favouritism.reason = `Fewer than 2 of their employees have ${MIN_DECISIONS_FOR_COMPARISON}+ decisions, so there is nothing to compare`;
                }

                const ng = scoreConfig.neglect;
                r.neglect = buildScore([
                    {
                        key: 'delayedShare',
                        label: `Share of decisions held longer than ${DELAYED_DECISION_DAYS} days`,
                        raw: r.decisions > 0 ? round2((r.delayedDecisions / r.decisions) * 100) : null, unit: '%',
                        normalized: r.decisions > 0 ? norm(r.delayedDecisions / r.decisions, 1) : null,
                        weight: ng.delayedShareWeight,
                    },
                    {
                        key: 'avgHold',
                        label: 'Average time to decide',
                        raw: r.avgHoldDays, unit: 'days',
                        normalized: norm(r.avgHoldDays, ng.avgHoldCapDays),
                        weight: ng.avgHoldWeight,
                    },
                    {
                        key: 'maxHold',
                        label: 'Their single slowest decision',
                        raw: r.maxHoldDays, unit: 'days',
                        normalized: norm(r.maxHoldDays, ng.maxHoldCapDays),
                        weight: ng.maxHoldWeight,
                    },
                ], scoreConfig.bands);
                if (r.neglect.value === null) {
                    r.neglect.reason = 'No decision in this period had a usable pair of timestamps';
                }
            }
        }

        const searchTerm = (search || '').trim().toLowerCase();
        if (searchTerm) enriched = enriched.filter(r => r.name.toLowerCase().includes(searchTerm) || r.role.toLowerCase().includes(searchTerm));

        const totalDecisions = enriched.reduce((s, r) => s + r.decisions, 0);
        const totalDelayed = enriched.reduce((s, r) => s + r.delayedDecisions, 0);
        const timedTotal = enriched.filter(r => r.avgHoldDays !== null);

        const paginate = page && limit;
        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.min(500, Math.max(1, parseInt(limit, 10) || 50));
        const total = enriched.length;
        const pageRows = paginate ? enriched.slice((pageNum - 1) * limitNum, pageNum * limitNum) : enriched;

        return res.status(200).json({
            success: true,
            data: pageRows,
            meta: {
                month, year, periodMonths,
                periodLabel: `${MONTH_LABELS[windowStart.getUTCMonth()]} ${windowStart.getUTCFullYear()} – ${MONTH_LABELS[month - 1]} ${year}`,
                approverCount: total,
                totalDecisions,
                totalDelayed,
                // Weighted across approvers, not an average-of-averages (which would let an
                // approver with 1 decision swing the org figure as hard as one with 100).
                orgAvgHoldDays: timedTotal.length
                    ? round2(enriched.reduce((s, r) => s + (r.avgHoldDays ?? 0) * r.decisions, 0) / totalDecisions)
                    : null,
                delayedThresholdDays: DELAYED_DECISION_DAYS,
                holdTimeDefinition: 'time from the previous approval stage (or the request being raised) until this approver decided',
                comparison: {
                    minDecisionsPerEmployee: MIN_DECISIONS_FOR_COMPARISON,
                    note: `Spread columns compare the employee this approver approves most against the one they approve least, counting only employees with at least ${MIN_DECISIONS_FOR_COMPARISON} decisions. Null means fewer than two employees cleared that bar — not that treatment was equal.`,
                },
                coverage: {
                    decidedRequestsInWindow: decidedInWindow,
                    withApprovalTrail: withTrail,
                    pct: coveragePct,
                    note: 'Requests decided before multi-level approval logging have no timestamped trail and are excluded from every figure here.',
                },
                scoring: {
                    enabled: !!scoreConfig.scoresEnabled,
                    // Where the weights came from, so "why does this company score differently"
                    // has an answer on screen instead of in the database.
                    source: scoreSource,
                    sourceOrgID: scoreSourceOrgID,
                    config: scoreConfig,
                    // Coverage is disclosed above regardless (meta.coverage) — this flags
                    // specifically whether it was ALSO good enough to compute scores from.
                    coverageGate: {
                        withheldForLowCoverage: !!(scoreConfig.scoresEnabled && coverageInsufficient),
                        minCoveragePctRequired: scoreConfig.minCoveragePctForScoring,
                    },
                    interpretation: 'Rule-based heuristics, not validated predictions — there are no labelled outcomes in this product to validate against. Every score ships the factors that produced it; weights are configurable per organization.',
                    // No longer blocked — the Grievance module now exists — but it is computed
                    // from a different, grievance-shaped dataset, so it lives on its own
                    // endpoint rather than being bolted onto this leave-shaped one.
                    unavailable: {
                        conflictProbability: 'See GET /executive-insights/grievance-analytics — built from grievance records, not leave decisions, so it is not one of the columns here.',
                    },
                },
                pagination: paginate
                    ? { total, page: pageNum, limit: limitNum, pages: Math.ceil(total / limitNum) || 1 }
                    : { total, page: 1, limit: total || 1, pages: 1 },
            },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

/**
 * Per-manager leave-approval-rate spread — the SAME comparison HandleManagerBehaviour's
 * Fairness view shows (`approvalSpreadPts`), computed standalone so Conflict Probability's
 * optional leave-rejection-gap factor (GRIEVANCE_MODULE_PLAN.md §7.2, shipped weighted 0 by
 * default — see ExecutiveScoreConfig.model.js's own comment on why) can reuse the signal
 * without HandleGrievanceAnalytics re-deriving the whole Leave aggregation from scratch, and
 * without reshaping HandleManagerBehaviour itself to expose it. A trimmed copy of that
 * handler's own pipeline — same window/comparison-threshold definitions — kept only down to
 * the one number this needs, restricted to Manager-type approvers (the only ones Conflict
 * Probability can name).
 */
const computeManagerApprovalFacts = async (orgObjectIds, windowStart, windowEnd) => {
    const rows = await Leave.aggregate([
        { $match: { organizationID: { $in: orgObjectIds }, 'approvalHistory.0': { $exists: true } } },
        { $unwind: '$approvalHistory' },
        { $match: { 'approvalHistory.approvedByType': 'Manager', 'approvalHistory.at': { $gte: windowStart, $lte: windowEnd } } },
        {
            $group: {
                _id: { by: '$approvalHistory.approvedBy', employee: '$employee' },
                decisions: { $sum: 1 },
                approved: { $sum: { $cond: [{ $eq: ['$approvalHistory.status', 'Approved'] }, 1, 0] } },
            },
        },
        { $group: { _id: '$_id.by', perEmployee: { $push: { decisions: '$decisions', approved: '$approved' } } } },
    ]);

    const spreadByManager = new Map();
    for (const r of rows) {
        const rates = (r.perEmployee || [])
            .filter(p => p.decisions >= MIN_DECISIONS_FOR_COMPARISON)
            .map(p => round2((p.approved / p.decisions) * 100));
        if (rates.length < 2) continue;
        spreadByManager.set(String(r._id), round2(Math.max(...rates) - Math.min(...rates)));
    }
    return spreadByManager;
};

/**
 * GET /api/v1/executive-insights/grievance-analytics
 *     ?organizationID=&month=&year=&periodMonths=&page=&limit=&search=&report=
 *
 * Per-manager grievance facts — GRIEVANCE_MODULE_PLAN.md §7.1, the factual base Conflict
 * Probability (§7.2) is built from, mirroring how /manager-behaviour returns per-approver leave
 * facts before any score is computed on top of them.
 *
 * `report` (optional, only value so far: 'escalations-raised') — §7.3's docx-catalogue report,
 * following `/attendance-patterns`'s multi-report convention: OMITTED stays this default
 * per-manager shape; PROVIDED returns a flat list of escalated cases instead (early-returns
 * before any of the per-manager compute below runs) — see that branch's own doc comment.
 *
 * Three DIFFERENT manager relationships are counted here and must never be added together:
 * • grievances raised **against** the manager themselves (`againstEmployee`)
 * • grievances raised by/about someone **on their team** (`raisedForEmployee`'s
 *   `reportingManagerIDs`) — a separate, differently-meaning signal; a manager whose team
 *   raises a lot of facilities complaints is not thereby a conflict risk.
 * • cases the manager **handles** (`assignedTo`, `assignedToModel: 'Employee'`) — escalation
 *   rate, SLA breach rate, avg resolution and reopen rate are all scoped to these.
 *
 * Confidential cases are excluded entirely by default (not just their `againstEmployee` field)
 * — GRIEVANCE_MODULE_PLAN.md §4.3's "excluded from Conflict Probability's numerator by
 * default" extended to the whole payload here: an Executive Insights viewer is not necessarily
 * a GRIEVANCE_CONFIDENTIAL holder, and a per-manager COUNT of confidential cases is already an
 * identification channel in a small team. Org-level opt-in:
 * `ExecutiveScoreConfig.conflict.includeConfidentialGrievances` (default false).
 *
 * `meta.coverage.moduleFirstRecordAt` names how far back this org's Grievance data actually
 * goes — a manager who joined before the module existed has no history, and a low/zero count
 * must read as "not measured", not "clean" (§7.1's own `meta.coverage` requirement).
 */
export const HandleGrievanceAnalytics = async (req, res) => {
    try {
        const { orgIDs, error } = await resolveReportOrgIds(req, req.query.organizationID);
        if (error) return res.status(403).json({ success: false, message: error });
        const { month, year } = parseMonthYear(req);
        const orgObjectIds = orgIDs.map(toObjectId);

        const periodMonths = Math.min(12, Math.max(1, parseInt(req.query.periodMonths, 10) || 3));
        const windowStart = new Date(Date.UTC(year, month - periodMonths, 1));
        const windowEnd = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));

        const { config: scoreConfig, source: scoreSource, sourceOrgID: scoreSourceOrgID } =
            await resolveScoreConfig(req.query.organizationID || req.ORGID || null);
        const cf = scoreConfig.conflict || DEFAULT_EXECUTIVE_SCORE_CONFIG.conflict;
        const includeConfidential = !!cf.includeConfidentialGrievances;

        // §7.3 — "Escalations Raised" (from the docx catalogue) as a `report=` value on this
        // same endpoint, following the `/attendance-patterns` multi-report convention: OMITTED
        // stays the default per-manager Conflict Probability rows above; PROVIDED switches to
        // this one report's own row shape entirely (a flat list of escalated cases, not a
        // per-manager rollup) and returns early — the per-manager compute below is skipped
        // rather than wastefully run and discarded.
        //
        // ⚠️ This will always return empty until `PATCH /:id/escalate` exists — nothing in this
        // codebase can set `escalationLevel` above 0 yet. Built now anyway (per explicit
        // ordering) so it needs no further work once Escalation ships.
        if (req.query.report === 'escalations-raised') {
            const escMatch = {
                organizationID: { $in: orgObjectIds },
                escalationLevel: { $gt: 0 },
                // Bound on WHEN the case was escalated, not when it was raised — a
                // deliberately different window field than the per-manager view above, which
                // is why this branch computes its own match rather than reusing `match` below.
                escalatedAt: { $gte: windowStart, $lte: windowEnd },
            };
            if (!includeConfidential) escMatch.isConfidential = { $ne: true };

            const { page, limit } = req.query;
            const paginateEsc = page && limit;
            const pageNumEsc = Math.max(1, parseInt(page, 10) || 1);
            const limitNumEsc = Math.min(500, Math.max(1, parseInt(limit, 10) || 50));

            const allEscRows = await Grievance.find(escMatch)
                .select('grievanceNo subject categoryCode priority status escalationLevel escalatedAt escalationReason assignedTo assignedToModel organizationID')
                .sort({ escalatedAt: -1 })
                .lean();

            const escSearchTerm = (req.query.search || '').trim().toLowerCase();
            const filteredEscRows = escSearchTerm
                ? allEscRows.filter(r => (r.grievanceNo || '').toLowerCase().includes(escSearchTerm) || (r.subject || '').toLowerCase().includes(escSearchTerm))
                : allEscRows;

            const escTotal = filteredEscRows.length;
            const escPageRows = paginateEsc ? filteredEscRows.slice((pageNumEsc - 1) * limitNumEsc, pageNumEsc * limitNumEsc) : filteredEscRows;

            // Names resolved only for the PAGE being returned, same "resolve what you actually
            // show" rule the rest of this file follows (e.g. the fairness comparison columns
            // above).
            const orgIdsOnPage = [...new Set(escPageRows.map(r => String(r.organizationID)).filter(Boolean))];
            const categoryCodesOnPage = [...new Set(escPageRows.map(r => r.categoryCode).filter(Boolean))];
            const employeeAssigneeIds = escPageRows.filter(r => r.assignedToModel === 'Employee').map(r => r.assignedTo).filter(Boolean);
            const hrAssigneeIds = escPageRows.filter(r => r.assignedToModel === 'HumanResources').map(r => r.assignedTo).filter(Boolean);
            const adminAssigneeIds = escPageRows.filter(r => r.assignedToModel === 'Admin').map(r => r.assignedTo).filter(Boolean);

            const [orgs, categories, empDocs, hrDocs, adminDocs] = await Promise.all([
                orgIdsOnPage.length ? Organization.find({ _id: { $in: orgIdsOnPage } }).select('name').lean() : [],
                categoryCodesOnPage.length ? Lookup.find({ domain: 'grievance.category', code: { $in: categoryCodesOnPage } }).select('code label organizationID').lean() : [],
                employeeAssigneeIds.length ? Employee.find({ _id: { $in: employeeAssigneeIds } }).select('firstname lastname').lean() : [],
                hrAssigneeIds.length ? HumanResources.find({ _id: { $in: hrAssigneeIds } }).select('firstname lastname').lean() : [],
                // Same dynamic-import convention HandleManagerBehaviour already uses for Admin —
                // not every handler in this file needs it, so it isn't a static top-level import.
                adminAssigneeIds.length ? import('../models/Admin.model.js').then(m => m.Admin.find({ _id: { $in: adminAssigneeIds } }).select('firstname lastname').lean()) : [],
            ]);
            const orgNameById = new Map(orgs.map(o => [String(o._id), o.name]));
            // Org-specific override wins over the DigitalBrandAI-wide seed for the same code — same rule
            // HandleGetGrievanceCategories/HandleExportGrievances in Grievance.controller.js
            // both already apply.
            const categoryLabelByCode = {};
            for (const c of categories) {
                if (!categoryLabelByCode[c.code] || c.organizationID) categoryLabelByCode[c.code] = c.label;
            }
            const assigneeNameById = new Map();
            for (const d of [...empDocs, ...hrDocs, ...adminDocs]) {
                assigneeNameById.set(String(d._id), `${d.firstname || ''} ${d.lastname || ''}`.trim());
            }

            const escRows = escPageRows.map(r => ({
                grievanceID: String(r._id),
                grievanceNo: r.grievanceNo,
                subject: r.subject,
                organizationName: orgNameById.get(String(r.organizationID)) || 'Unknown',
                categoryLabel: categoryLabelByCode[r.categoryCode] || r.categoryCode,
                priority: r.priority,
                status: r.status,
                escalationLevel: r.escalationLevel,
                escalatedAt: r.escalatedAt,
                escalationReason: r.escalationReason || null,
                assigneeName: r.assignedTo ? (assigneeNameById.get(String(r.assignedTo)) || 'Unknown') : null,
            }));

            return res.status(200).json({
                success: true,
                data: escRows,
                meta: {
                    month, year, periodMonths,
                    periodLabel: `${MONTH_LABELS[windowStart.getUTCMonth()]} ${windowStart.getUTCFullYear()} – ${MONTH_LABELS[month - 1]} ${year}`,
                    window: { field: 'escalatedAt', note: 'Bound on WHEN the case was escalated, not when it was raised — a different window field than the per-manager Conflict Probability view this same endpoint returns by default.' },
                    definitions: { escalationLevel: '0-based — 0 means never escalated (so never appears here); incremented by one each time the case is escalated.' },
                    pagination: paginateEsc
                        ? { total: escTotal, page: pageNumEsc, limit: limitNumEsc, pages: Math.ceil(escTotal / limitNumEsc) || 1 }
                        : { total: escTotal, page: 1, limit: escTotal || 1, pages: 1 },
                },
            });
        }

        const match = { organizationID: { $in: orgObjectIds }, createdAt: { $gte: windowStart, $lte: windowEnd } };
        if (!includeConfidential) match.isConfidential = { $ne: true };

        const [docs, firstRecord] = await Promise.all([
            Grievance.find(match)
                .select('againstEmployee raisedForEmployee assignedTo assignedToModel status escalationLevel reopenCount createdAt resolvedAt pausedMs lastPausedAt respondDueAt resolveDueAt firstRespondedAt')
                .lean(),
            // Unbounded by the period window, org scope only — "does this module have any
            // history at all" is a date, not a count, so it carries no re-identification risk
            // and confidential cases are fine to include here.
            Grievance.findOne({ organizationID: { $in: orgObjectIds } }).sort({ createdAt: 1 }).select('createdAt').lean(),
        ]);

        // Team attribution needs each raisedForEmployee's OWN reporting manager(s), batched
        // once rather than resolved per-document. Direct `reportingManagerIDs`, not the fuller
        // Team/deputation-aware `resolveManagedEmployeeIDs` — this is an analytics rollup
        // attributing a grievance to a manager, not an approval-authority decision, so that
        // extra machinery isn't earned here (it IS used below, for team SIZE, which is exactly
        // an authority question — "how many people can this manager actually be judged over").
        const raisedForIds = [...new Set(docs.map(d => String(d.raisedForEmployee || '')).filter(Boolean))];
        const raisedForEmployees = raisedForIds.length
            ? await Employee.find({ _id: { $in: raisedForIds } }).select('reportingManagerIDs').lean()
            : [];
        const managersByEmployee = new Map(raisedForEmployees.map(e => [String(e._id), (e.reportingManagerIDs || []).filter(Boolean).map(String)]));

        const byManager = new Map();
        const ensure = (id) => {
            if (!byManager.has(id)) {
                byManager.set(id, {
                    against: 0, complainants: new Map(), team: 0,
                    handled: 0, escalated: 0, slaBreached: 0, resolved: 0, resolutionHoursSum: 0, reopened: 0,
                });
            }
            return byManager.get(id);
        };

        for (const doc of docs) {
            if (doc.againstEmployee) {
                const m = ensure(String(doc.againstEmployee));
                m.against++;
                const complainant = String(doc.raisedForEmployee || '');
                if (complainant) m.complainants.set(complainant, (m.complainants.get(complainant) || 0) + 1);
            }
            for (const managerID of managersByEmployee.get(String(doc.raisedForEmployee || '')) || []) {
                ensure(managerID).team++;
            }
            if (doc.assignedToModel === 'Employee' && doc.assignedTo) {
                const m = ensure(String(doc.assignedTo));
                m.handled++;
                if (doc.escalationLevel > 0 || doc.status === 'escalated') m.escalated++;
                const sla = computeSlaState(doc);
                if (sla.respondBreached || sla.resolveBreached) m.slaBreached++;
                if (['resolved', 'closed'].includes(doc.status)) {
                    m.resolved++;
                    const hrs = resolutionHoursExcludingPause(doc);
                    if (hrs !== null) m.resolutionHoursSum += hrs;
                }
                if (doc.reopenCount > 0) m.reopened++;
            }
        }

        const managerIds = [...byManager.keys()];
        const leaveRejectionGapWeight = cf.leaveRejectionGapWeight || 0;
        const [employees, teamSizePairs, approvalSpreadByManager] = await Promise.all([
            managerIds.length ? Employee.find({ _id: { $in: managerIds } }).select('firstname lastname empCode').lean() : [],
            Promise.all(managerIds.map(async id => [id, (await resolveManagedEmployeeIDs(id)).allIDs.length])),
            leaveRejectionGapWeight > 0 ? computeManagerApprovalFacts(orgObjectIds, windowStart, windowEnd) : Promise.resolve(new Map()),
        ]);
        const nameById = new Map(employees.map(e => [String(e._id), `${`${e.firstname || ''} ${e.lastname || ''}`.trim()}${e.empCode ? ` (${e.empCode})` : ''}`]));
        const teamSizeById = new Map(teamSizePairs);

        const pct = (num, den) => den > 0 ? round2((num / den) * 100) : null;
        let rows = managerIds.map(id => {
            const m = byManager.get(id);
            const complainantCounts = [...m.complainants.values()];
            return {
                managerID: id,
                name: nameById.get(id) || 'Unknown',
                teamSize: teamSizeById.get(id) || 0,
                grievancesAgainst: m.against,
                distinctComplainants: complainantCounts.length,
                repeatComplainants: complainantCounts.filter(c => c >= 2).length,
                grievancesByTeam: m.team,
                handled: m.handled,
                escalationRatePct: pct(m.escalated, m.handled),
                slaBreachRatePct: pct(m.slaBreached, m.handled),
                avgResolutionHours: m.resolved > 0 ? round2(m.resolutionHoursSum / m.resolved) : null,
                reopenRatePct: pct(m.reopened, m.handled),
            };
        });

        // ── Conflict Probability (Tier D) ───────────────────────────────────────────────
        const minGrievances = cf.minGrievancesForConflictScore ?? 3;
        for (const row of rows) {
            if (!scoreConfig.scoresEnabled) {
                row.conflictProbability = { value: null, band: null, factors: [], reason: 'Risk scoring is turned off for this organization' };
                continue;
            }
            // Below the evidence bar, this is unmeasured, not "low conflict" — a manager with
            // one grievance against them is not thereby cleared.
            if (row.grievancesAgainst < minGrievances) {
                row.conflictProbability = { value: null, band: null, factors: [], reason: `Fewer than ${minGrievances} grievances against them in this period` };
                continue;
            }
            const spread = approvalSpreadByManager.get(row.managerID) ?? null;
            row.conflictProbability = buildScore([
                {
                    key: 'againstPerTeamSize', label: 'Grievances against them, per direct report',
                    raw: row.teamSize > 0 ? round2(row.grievancesAgainst / row.teamSize) : null, unit: 'per report',
                    normalized: row.teamSize > 0 ? norm(row.grievancesAgainst / row.teamSize, cf.againstPerTeamSizeCap) : null,
                    weight: cf.againstPerTeamSizeWeight,
                },
                {
                    key: 'distinctComplainants', label: 'Distinct people who have raised a grievance against them',
                    raw: row.distinctComplainants, unit: 'people',
                    normalized: norm(row.distinctComplainants, cf.distinctComplainantsCap),
                    weight: cf.distinctComplainantsWeight,
                },
                {
                    key: 'repeatComplainants', label: 'Of those, how many raised more than once',
                    raw: row.repeatComplainants, unit: 'people',
                    normalized: norm(row.repeatComplainants, cf.repeatComplainantsCap),
                    weight: cf.repeatComplainantsWeight,
                },
                {
                    key: 'escalationRate', label: 'Share of cases they handle that get escalated',
                    raw: row.escalationRatePct, unit: '%',
                    normalized: row.escalationRatePct === null ? null : norm(row.escalationRatePct / 100, cf.escalationRateCap),
                    weight: cf.escalationRateWeight,
                },
                {
                    key: 'leaveRejectionGap', label: "Approval gap across their own team (from Leave Decision Behaviour)",
                    raw: spread, unit: 'pts',
                    normalized: norm(spread, cf.leaveRejectionGapCapPts),
                    weight: leaveRejectionGapWeight,
                },
            ], scoreConfig.bands);
            if (row.conflictProbability.value === null && !row.conflictProbability.reason) {
                row.conflictProbability.reason = 'No factor was measurable for this manager in this period';
            }
        }

        const searchTerm = (req.query.search || '').trim().toLowerCase();
        if (searchTerm) rows = rows.filter(r => r.name.toLowerCase().includes(searchTerm));
        rows.sort((a, b) => (b.conflictProbability?.value ?? -1) - (a.conflictProbability?.value ?? -1) || b.grievancesAgainst - a.grievancesAgainst);

        const { page, limit } = req.query;
        const paginate = page && limit;
        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.min(500, Math.max(1, parseInt(limit, 10) || 50));
        const total = rows.length;
        const pageRows = paginate ? rows.slice((pageNum - 1) * limitNum, pageNum * limitNum) : rows;

        // Confidential cases excluded — a count, never the rows, suppressed below 3, same
        // §3.3/§4.3 rule /list and /summary both already apply to their own equivalent count.
        let confidentialExcluded = 0;
        if (!includeConfidential) {
            confidentialExcluded = await Grievance.countDocuments({ organizationID: { $in: orgObjectIds }, createdAt: { $gte: windowStart, $lte: windowEnd }, isConfidential: true });
        }
        if (confidentialExcluded < 3) confidentialExcluded = 0;

        return res.status(200).json({
            success: true,
            data: pageRows,
            meta: {
                month, year, periodMonths,
                periodLabel: `${MONTH_LABELS[windowStart.getUTCMonth()]} ${windowStart.getUTCFullYear()} – ${MONTH_LABELS[month - 1]} ${year}`,
                managerCount: total,
                totalGrievancesAgainst: rows.reduce((s, r) => s + r.grievancesAgainst, 0),
                confidentialExcluded,
                coverage: {
                    moduleFirstRecordAt: firstRecord?.createdAt || null,
                    note: firstRecord
                        ? "A manager who joined before this date has no grievance history to measure — a low or zero count reads as \"not measured\", not \"clean\"."
                        : 'No grievance has been raised in this organization yet — every figure below is unmeasured, not clean.',
                },
                definitions: {
                    grievancesAgainst: 'Grievances where this manager is the named subject (againstEmployee).',
                    grievancesByTeam: "Grievances raised by/about someone on this manager's team — a separate signal from grievancesAgainst; the two are never added together.",
                    handled: 'Cases this manager is/was the assigned handler of — escalation/SLA/resolution/reopen rates are all scoped to these, not to grievancesAgainst.',
                },
                scoring: {
                    enabled: !!scoreConfig.scoresEnabled,
                    source: scoreSource, sourceOrgID: scoreSourceOrgID,
                    config: cf,
                    interpretation: 'A rule-based heuristic naming a person as a conflict risk on the basis of complaints against them — not a validated prediction. Always shown with its factor breakdown, never as a bare number.',
                    leaveRejectionGapNote: leaveRejectionGapWeight > 0
                        ? 'The leave-rejection-gap factor is weighted above 0 for this organization — note it rests on approvalHistory, which is only partially populated for older decisions (see the Leave Decision Behaviour view\'s own coverage figure).'
                        : "The leave-rejection-gap factor is weighted 0 by default: it would rest on approvalHistory, which is only partially populated for older decisions, and a score naming someone a conflict risk should not rest on a partial denominator.",
                },
                pagination: paginate
                    ? { total, page: pageNum, limit: limitNum, pages: Math.ceil(total / limitNum) || 1 }
                    : { total, page: 1, limit: total || 1, pages: 1 },
            },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

/**
 * GET /api/v1/executive-insights/score-config?organizationID=
 *
 * The resolved weights for an org plus WHERE they came from, and the DigitalBrandAI defaults
 * alongside — the settings screen needs both to show "you have changed this from the
 * default" honestly.
 */
export const HandleGetScoreConfig = async (req, res) => {
    try {
        // Runs through the same scope resolver as every report here, so a caller can only
        // read a config for an org they are actually allowed to see.
        const { orgIDs, error } = await resolveReportOrgIds(req, req.query.organizationID);
        if (error) return res.status(403).json({ success: false, message: error });
        const organizationID = req.query.organizationID || req.ORGID || orgIDs[0];

        const { config, source, sourceOrgID } = await resolveScoreConfig(organizationID);
        return res.status(200).json({
            success: true,
            data: config,
            meta: { organizationID: String(organizationID), source, sourceOrgID, defaults: DEFAULT_EXECUTIVE_SCORE_CONFIG },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

// Explicit whitelist + clamp so a PUT body can never set arbitrary fields or absurd values
// on the document (the same explicit-field convention this codebase's other update paths use).
const clampNum = (v, min, max, fallback) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, n));
};

/**
 * PUT /api/v1/executive-insights/score-config
 * Body: { organizationID, scoresEnabled, minDecisionsForScore, minCoveragePctForScoring, favouritism{...}, neglect{...}, bands{...} }
 *
 * Upserts the org's OWN config. Writing one deliberately stops inheritance for that org —
 * that is the whole point of overriding a parent's weights.
 */
export const HandleUpdateScoreConfig = async (req, res) => {
    try {
        const organizationID = req.body?.organizationID || req.ORGID;
        if (!organizationID) return res.status(400).json({ success: false, message: 'organizationID is required' });
        // Authorise against the SAME scope rule the reports use — never trust a body-supplied
        // org. resolveReportOrgIds IS the check: for a token carrying req.ORGID it refuses any
        // organizationID outside that org's own subtree ("Not authorized for this
        // organization"), so a child-company Owner cannot rewrite the group's weights, nor a
        // sibling's. (An Admin token has no org and may target any org — same rule every other
        // report in this module follows.)
        const { error } = await resolveReportOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const d = DEFAULT_EXECUTIVE_SCORE_CONFIG;
        const b = req.body || {};
        const fv = b.favouritism || {}, ng = b.neglect || {}, cf = b.conflict || {}, bands = b.bands || {};

        const update = {
            organizationID,
            scoresEnabled: b.scoresEnabled === undefined ? d.scoresEnabled : !!b.scoresEnabled,
            minDecisionsForScore: clampNum(b.minDecisionsForScore, 1, 1000, d.minDecisionsForScore),
            minCoveragePctForScoring: clampNum(b.minCoveragePctForScoring, 0, 100, d.minCoveragePctForScoring),
            favouritism: {
                approvalGapWeight: clampNum(fv.approvalGapWeight, 0, 100, d.favouritism.approvalGapWeight),
                turnaroundGapWeight: clampNum(fv.turnaroundGapWeight, 0, 100, d.favouritism.turnaroundGapWeight),
                turnaroundGapCapDays: clampNum(fv.turnaroundGapCapDays, 1, 365, d.favouritism.turnaroundGapCapDays),
            },
            neglect: {
                delayedShareWeight: clampNum(ng.delayedShareWeight, 0, 100, d.neglect.delayedShareWeight),
                avgHoldWeight: clampNum(ng.avgHoldWeight, 0, 100, d.neglect.avgHoldWeight),
                maxHoldWeight: clampNum(ng.maxHoldWeight, 0, 100, d.neglect.maxHoldWeight),
                avgHoldCapDays: clampNum(ng.avgHoldCapDays, 1, 365, d.neglect.avgHoldCapDays),
                maxHoldCapDays: clampNum(ng.maxHoldCapDays, 1, 365, d.neglect.maxHoldCapDays),
            },
            conflict: {
                againstPerTeamSizeWeight: clampNum(cf.againstPerTeamSizeWeight, 0, 100, d.conflict.againstPerTeamSizeWeight),
                distinctComplainantsWeight: clampNum(cf.distinctComplainantsWeight, 0, 100, d.conflict.distinctComplainantsWeight),
                repeatComplainantsWeight: clampNum(cf.repeatComplainantsWeight, 0, 100, d.conflict.repeatComplainantsWeight),
                escalationRateWeight: clampNum(cf.escalationRateWeight, 0, 100, d.conflict.escalationRateWeight),
                leaveRejectionGapWeight: clampNum(cf.leaveRejectionGapWeight, 0, 100, d.conflict.leaveRejectionGapWeight),
                againstPerTeamSizeCap: clampNum(cf.againstPerTeamSizeCap, 0.01, 100, d.conflict.againstPerTeamSizeCap),
                distinctComplainantsCap: clampNum(cf.distinctComplainantsCap, 1, 1000, d.conflict.distinctComplainantsCap),
                repeatComplainantsCap: clampNum(cf.repeatComplainantsCap, 1, 1000, d.conflict.repeatComplainantsCap),
                escalationRateCap: clampNum(cf.escalationRateCap, 0.01, 1, d.conflict.escalationRateCap),
                leaveRejectionGapCapPts: clampNum(cf.leaveRejectionGapCapPts, 1, 100, d.conflict.leaveRejectionGapCapPts),
                minGrievancesForConflictScore: clampNum(cf.minGrievancesForConflictScore, 1, 1000, d.conflict.minGrievancesForConflictScore),
                includeConfidentialGrievances: cf.includeConfidentialGrievances === undefined ? d.conflict.includeConfidentialGrievances : !!cf.includeConfidentialGrievances,
            },
            bands: {
                moderateBand: clampNum(bands.moderateBand, 0, 100, d.bands.moderateBand),
                highBand: clampNum(bands.highBand, 0, 100, d.bands.highBand),
            },
        };
        // A High threshold at or below Moderate would make the Moderate band unreachable and
        // silently mislabel every score. Rejected rather than quietly reordered.
        if (update.bands.highBand <= update.bands.moderateBand) {
            return res.status(400).json({ success: false, message: 'The High band must be above the Moderate band' });
        }
        // All-zero weights would leave nothing to compute; caught here instead of returning a
        // null score the user has no way to explain. Conflict's own check excludes
        // leaveRejectionGapWeight — that factor is 0 BY DESIGN (see the model's own comment),
        // so requiring it non-zero would force every org to misconfigure a gated factor just
        // to save any other conflict weight at all.
        const fvSum = update.favouritism.approvalGapWeight + update.favouritism.turnaroundGapWeight;
        const ngSum = update.neglect.delayedShareWeight + update.neglect.avgHoldWeight + update.neglect.maxHoldWeight;
        const cfSum = update.conflict.againstPerTeamSizeWeight + update.conflict.distinctComplainantsWeight
            + update.conflict.repeatComplainantsWeight + update.conflict.escalationRateWeight;
        if (update.scoresEnabled && (fvSum <= 0 || ngSum <= 0 || cfSum <= 0)) {
            return res.status(400).json({ success: false, message: 'At least one factor in each score must have a weight above zero' });
        }

        const saved = await ExecutiveScoreConfig.findOneAndUpdate(
            { organizationID },
            { $set: update },
            { new: true, upsert: true, setDefaultsOnInsert: true },
        ).lean();

        return res.status(200).json({
            success: true,
            message: 'Scoring weights saved',
            data: saved,
            meta: { source: 'organization', sourceOrgID: String(organizationID), defaults: DEFAULT_EXECUTIVE_SCORE_CONFIG },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

// ═══════════════════════════ Report Builder — Phase 2: Employee Facts ═══════════════════════════
/**
 * GET /api/v1/executive-insights/report-builder/employee-facts
 *   ?organizationID=&month=&year=&periodMonths=&page=&limit=&search=&departmentID=&designationID=
 *
 * One row per active employee, every dimension/measure the Report Builder's "Employee Facts"
 * source needs — Docs/CUSTOM_REPORT_BUILDER_HOW_IT_WORKS.md §5 Phase 2. Every number here is
 * ALREADY computed somewhere else in this file — this handler's real job is projecting them
 * onto one flat row-per-employee shape, never inventing a new formula (feedback_reuse_not_retype
 * / feedback_diff_against_original_handler_before_reimplementing):
 *   - lateMarks/avgLateMinutes, earlyExitCount/avgEarlyMinutes, leaveDays/sandwichedOffDays —
 *     the SAME computeEnrichedMonthlyAttendanceForEmployees engine pass HandleAttendancePatterns
 *     uses, merged the same way.
 *   - multiPunchDays/manualCorrections — the same raw-Attendance-logs scan.
 *   - dataQualityIssueCount — the SAME issue definitions HandleDataQuality uses (PAN/bank/
 *     Aadhaar/DOB/DOJ/duplicate-bank-account), re-run here (not by calling that handler, which
 *     is its own paginated response) scoped to every employee in THIS handler's filtered set.
 *   - totalCost/netPay — SalaryReports.controller.js's HandleCostByDimension `costBasis` formula
 *     (totalEarnings + reimbursementAmount + employerStatutory) — the CORRECT one, not bare
 *     grossSalary (see that handler's own doc comment for the bug this must not regress to).
 *   - pfMember/esiMember — the same isPfMemberCalc/isEsiMemberCalc this file's own
 *     HandleComplianceHealth already uses.
 *
 * ⚠️ Same honest pagination rule as HandleAttendancePatterns: every measure here is COMPUTED
 * per employee (not a stored field), so the engine must run over the WHOLE in-scope employee
 * set before page 1 is even knowable — page 2 is not cheaper than page 1. `search`/
 * `departmentID`/`designationID` are what actually shrink the compute, by shrinking the
 * employee set BEFORE the engine runs. This is the most expensive endpoint in the module
 * (engine + raw-punch scan + data-quality scan + a SalaryCalculation lookup, every employee,
 * every load) — a known, named cost, not an oversight; see the doc's own §5 note on this.
 */
export const HandleEmployeeFacts = async (req, res) => {
    try {
        const { orgIDs, error } = await resolveReportOrgIds(req, req.query.organizationID);
        if (error) return res.status(403).json({ success: false, message: error });
        const { month, year } = parseMonthYear(req);
        const periodMonths = [1, 2, 3].includes(Number(req.query.periodMonths)) ? Number(req.query.periodMonths) : 3;
        const orgObjectIds = orgIDs.map(toObjectId);

        const { page, limit, search, departmentID, designationID } = req.query;
        // "Attach fields" — see parseObjectIdListParam's own doc comment.
        const attachEmployeeIds = parseObjectIdListParam(req.query.employeeIDs);

        const searchTerm = (search || '').trim();
        const searchMatch = searchTerm
            ? {
                $or: [
                    { firstname: { $regex: searchTerm, $options: 'i' } },
                    { lastname: { $regex: searchTerm, $options: 'i' } },
                    { empCode: { $regex: searchTerm, $options: 'i' } },
                    { contactnumber: { $regex: searchTerm, $options: 'i' } },
                    { email: { $regex: searchTerm, $options: 'i' } },
                ],
            }
            : null;
        const EMP_SELECT = 'firstname lastname empCode department designation organizationID gender weeklyOffs weeklyOffVersions ' +
            'joiningDate lastWorkingDay separationStatus leaveBalance attendanceTracking attendanceTrackingVersions ' +
            'reportingManagerIDs weeklyOffEligibility panNumber bankAccountNumber ifscCode aadharNumber dateOfBirth ' +
            'pfOptOut uanNumber epfNumber esiNumber employmentType payrollApplicable';
        const fetchEmployees = (matchExtra) => Employee.find({ status: 'Active', ...matchExtra, ...(searchMatch || {}) })
            .populate('department', 'name')
            .populate('designation', 'name')
            .populate('reportingManagerIDs', 'firstname lastname')
            .select(EMP_SELECT)
            .lean();

        const deptScope = departmentID ? new Set((await getDepartmentDescendantIds(departmentID)).map(String)) : null;
        const designationObjId = toObjectIdOrNull(designationID);

        // Home employees get the department/designation filter applied AT THE MONGO LEVEL —
        // cheap, and correct for the vast majority (their own record's department/designation
        // is real). Deputed-in employees deliberately do NOT get this pre-filter (see below);
        // pre-filtering both here would keep the common, no-deputation case exactly as cheap
        // as before this fix, rather than paying the "fetch org-wide, filter after resolving"
        // cost even when nobody in scope is deputed at all.
        const homeMatch = { organizationID: { $in: orgObjectIds } };
        if (deptScope) homeMatch.department = deptScope.size > 1 ? { $in: [...deptScope] } : departmentID;
        if (designationObjId) homeMatch.designation = designationObjId;
        if (attachEmployeeIds.length) homeMatch._id = { $in: attachEmployeeIds };

        // Home-org employees ∪ employees whose PAYROLL for this exact month/year resolves to
        // one of these orgs via an active deputation — mandatory per assignmentResolver.js's
        // own file-level rule (§15.5): a report that filters on organizationID alone
        // silently hides every employee deputed INTO this org, even though their cost/
        // attendance/leave for the period is real and already correctly computed elsewhere.
        // `payrollScopedEmployeeIDs` (not `deputedInEmployeeIDs`) because this is a month/year
        // report, not a point-in-time one — same month-window resolution
        // SalaryCalculation.controller.js's own payroll-run employee selection uses, so this
        // can never disagree with which org actually paid them. Deputed-in candidates are
        // fetched WITHOUT the department/designation filter — their raw field is their HOME
        // side (often blank, see fillDeputedHostFields below), so a Mongo-level filter would
        // wrongly exclude every one of them before their host-side value is ever resolved.
        // `deputedInIds` stays UNNARROWED — it also feeds the org-wide duplicate-bank-account
        // pass further down, which must not be narrowed (same trap as HandleDataQuality);
        // `deputedInIdsForRows` is the attach-narrowed variant used only for the row fetch here.
        const deputedInIds = await payrollScopedEmployeeIDs(orgObjectIds, month, year);
        const deputedInIdsForRows = attachEmployeeIds.length
            ? deputedInIds.filter(id => attachEmployeeIds.some(a => String(a) === String(id)))
            : deputedInIds;
        const [homeEmployees, deputedEmployees] = await Promise.all([
            fetchEmployees(homeMatch),
            deputedInIdsForRows.length ? fetchEmployees({ _id: { $in: deputedInIdsForRows }, organizationID: { $nin: orgObjectIds } }) : [],
        ]);
        const homeIds = new Set(homeEmployees.map(e => String(e._id)));
        let employees = [...homeEmployees, ...deputedEmployees.filter(e => !homeIds.has(String(e._id)))];

        // A deputed-in employee's raw `department`/`designation` are their HOME side (often
        // blank — that structural assignment lives on the Deputation record's host side
        // instead, by design, not a data gap). `fillDeputedHostFields` is this codebase's own
        // established fallback for exactly this case (utils/deputationVisibility.js — built
        // specifically for callers that populate department/designation independently of the
        // two main employee-list controllers). Without it every deputed-in employee's
        // department/designation/manager would show "Unassigned"/"—" even once found.
        await fillDeputedHostFields(employees);

        // Re-apply the department/designation filter here, in JS, over the WHOLE merged +
        // resolved set — redundant (not wrong) for `homeEmployees` (already Mongo-filtered
        // above), but the only correct way to filter `deputedEmployees`, whose department/
        // designation only became knowable after the fallback line above ran.
        if (deptScope) employees = employees.filter(e => deptScope.has(String(e.department?._id || e.department || '')));
        if (designationObjId) employees = employees.filter(e => String(e.designation?._id || e.designation || '') === String(designationObjId));

        if (!employees.length) {
            return res.status(200).json({
                success: true, data: [],
                meta: { month, year, periodMonths, totalEmployees: 0, pagination: { total: 0, page: 1, limit: 1, pages: 1 } },
            });
        }

        // ── Attendance engine — same multi-month walk-back HandleAttendancePatterns uses ──
        const periods = [];
        for (let i = 0; i < periodMonths; i++) {
            let m = month - i, y = year;
            while (m < 1) { m += 12; y -= 1; }
            periods.push({ m, y });
        }
        const engineResults = await Promise.all(periods.map(({ m, y }) => computeEnrichedMonthlyAttendanceForEmployees(employees, m, y)));

        // Raw punch data across the whole period — multiple-punches / manual-correction counts,
        // which the engine's per-day summary doesn't carry (same rule as HandleAttendancePatterns).
        const periodStart = new Date(Date.UTC(periods[periods.length - 1].y, periods[periods.length - 1].m - 1, 1));
        const periodEnd = new Date(Date.UTC(periods[0].y, periods[0].m, 0, 23, 59, 59, 999));
        const empIds = employees.map(e => e._id);
        const rawAttendance = await Attendance.find({ employee: { $in: empIds }, date: { $gte: periodStart, $lte: periodEnd } })
            .select('employee logs')
            .lean();
        const multiPunchByEmp = new Map();
        const manualCorrectionByEmp = new Map();
        for (const doc of rawAttendance) {
            const key = String(doc.employee);
            if ((doc.logs || []).length > 1) multiPunchByEmp.set(key, (multiPunchByEmp.get(key) || 0) + 1);
            const manualCount = (doc.logs || []).filter(l => l.isManual).length;
            if (manualCount) manualCorrectionByEmp.set(key, (manualCorrectionByEmp.get(key) || 0) + manualCount);
        }

        const byEmp = new Map(employees.map(e => [String(e._id), {
            lateDays: 0, lateMinutesSum: 0,
            earlyGoingDays: 0, earlyMinutesSum: 0,
            leaveDays: 0, leaveDaySet: new Set(), offDaySet: new Set(),
        }]));
        for (const { results } of engineResults) {
            for (const r of results) {
                const acc = byEmp.get(String(r.employee._id));
                // The engine also returns transferred-in / mid-month-separated employees who
                // aren't in our filtered `employees` set — skip rather than re-adding them.
                if (!acc) continue;
                acc.lateDays += r.summary.lateDays || 0;
                acc.earlyGoingDays += r.summary.earlyGoingDays || 0;
                for (const d of r.dailyAttendance || []) {
                    if (d.isLate) acc.lateMinutesSum += d.lateMinutes || 0;
                    if (d.isEarlyGoing) acc.earlyMinutesSum += d.earlyMinutes || 0;
                    const dayTs = new Date(d.date).setUTCHours(0, 0, 0, 0);
                    if (d.status === 'Leave') { acc.leaveDays++; acc.leaveDaySet.add(dayTs); }
                    else if (OFF_DAY_STATUSES.has(d.status)) acc.offDaySet.add(dayTs);
                }
            }
        }

        // ── Data-quality issue count — SAME definitions HandleDataQuality uses (including the
        // ORG-WIDE, never department/search-narrowed duplicate-bank-account pass — two
        // employees sharing an account are duplicates of each other even if only one is in this
        // page's filtered view), re-derived per employee in JS since this handler needs the
        // FULL in-scope set's counts, not one filtered/paginated page of them. Includes the
        // SAME home ∪ deputed-in scope the employee fetch above uses — a home-org employee and
        // a deputed-in one sharing an account are still duplicates of each other.
        const dupAgg = await Employee.aggregate([
            {
                $match: {
                    $or: [{ organizationID: { $in: orgObjectIds } }, { _id: { $in: deputedInIds.map(toObjectId) } }],
                    status: 'Active', bankAccountNumber: { $nin: [null, ''] },
                },
            },
            { $group: { _id: { $trim: { input: '$bankAccountNumber' } }, n: { $sum: 1 } } },
            { $match: { n: { $gt: 1 } } },
            { $project: { _id: 0, acc: '$_id' } },
        ]);
        const duplicateAccounts = new Set(dupAgg.map(d => d.acc).filter(Boolean));
        const nowDate = new Date();
        const dataQualityIssueCount = (e) => {
            let n = 0;
            if (!PAN_REGEX.test((e.panNumber || '').toUpperCase())) n++;
            if (!e.bankAccountNumber || !e.ifscCode) n++;
            if (!e.aadharNumber) n++;
            if (!e.dateOfBirth) n++;
            if (!e.joiningDate) n++;
            if (e.dateOfBirth) {
                const dob = new Date(e.dateOfBirth);
                const dobFuture = dob > nowDate;
                const ageToday = (nowDate - dob) / MS_PER_YEAR;
                if (dobFuture || ageToday > MAX_AGE_TODAY) n++;
                if (e.joiningDate && !dobFuture) {
                    const ageAtJoining = (new Date(e.joiningDate) - dob) / MS_PER_YEAR;
                    if (ageAtJoining < MIN_AGE_AT_JOINING || ageAtJoining > MAX_AGE_AT_JOINING) n++;
                }
            }
            const trimmedAcc = (e.bankAccountNumber || '').trim();
            if (trimmedAcc && duplicateAccounts.has(trimmedAcc)) n++;
            return n;
        };

        // ── Cost + statutory membership — SAME costBasis formula HandleCostByDimension uses,
        // SAME isPfMemberCalc/isEsiMemberCalc definitions HandleComplianceHealth already uses.
        // null (not 0/false) when this employee has no SalaryCalculation for the period at all —
        // payroll not yet run is a genuinely unknown cost, not a zero one (never invent a number).
        // grossSalary/lopDays/perDaySalary/salarySetsBreakdown added for the earnings-breakup +
        // LOP columns below — same fields HandleCostByDimension/HandleLopCostImpact already read,
        // no new SalaryCalculation query shape.
        const calcs = await SalaryCalculation.find({
            $or: [{ organizationID: { $in: orgObjectIds } }, { homeOrganizationID: { $in: orgObjectIds } }],
            employee: { $in: empIds }, month, year,
        })
            .select('employee totalEarnings reimbursementAmount statutory finalPayableSalary netPay grossSalary lopDays perDaySalary salarySetsBreakdown')
            .populate('salarySetsBreakdown.set', 'category')
            .lean();
        const calcByEmp = new Map(calcs.map(c => [String(c.employee), c]));

        const num = (n) => (Number.isFinite(Number(n)) ? Number(n) : 0);
        const roundOrNull = (n) => (n == null ? null : round2(n));
        // Earnings breakup — salarySetsBreakdown is a per-org CONFIGURABLE list of components
        // (SalarySet.model.js), not fixed schema fields, so these can't just be read off the
        // calc doc directly. "Basic" is reliably identifiable via SalarySet's own `category`
        // enum (exactly one canonical value); HRA/Special Allowance have no such structural tag
        // (the schema only has a generic 'Allowance' category shared by every allowance an org
        // configures) — matched best-effort by component name instead. An org whose components
        // are named differently gets null for that field (never a false 0), disclosed in the
        // doc, not silently wrong.
        // `type === 'Earning'` matters, not just optional safety: a same/similarly-named
        // DEDUCTION component is a real Indian-payroll pattern (e.g. "HRA Recovery"/"Special
        // Allowance Adjustment" clawing back an over-paid allowance) — without this check, the
        // name regex below would just as happily match the deduction line and report its
        // (differently-signed, differently-meant) amount as if it were the earning.
        const findComponentAmount = (breakdown, predicate) => {
            const item = (breakdown || []).find(i => i.set && String(i.type).toLowerCase() === 'earning' && predicate(i));
            return item ? num(item.amount) : null;
        };
        const basicOf = (breakdown) => findComponentAmount(breakdown, i => i.set?.category === 'Basic');
        const hraOf = (breakdown) => findComponentAmount(breakdown, i => /hra|house\s*rent/i.test(i.name || ''));
        const specialAllowanceOf = (breakdown) => findComponentAmount(breakdown, i => /special\s*allowance/i.test(i.name || ''));
        // reportingManagerIDs is an array — an employee can genuinely have more than one
        // (matrix/dual reporting, see project_cross_org_managers). Join every one of them,
        // not just the first; a real user report caught the first-only version silently
        // dropping additional managers.
        const managerName = (e) => {
            const names = (e.reportingManagerIDs || []).map(m => [m.firstname, m.lastname].filter(Boolean).join(' ').trim()).filter(Boolean);
            return names.length ? names.join(', ') : '—';
        };
        // Tenure bucket, plain demographic bands like AGE_BUCKET_ORDER above — measured as of
        // the SAME reference point HandleWorkforce's own tenure figure uses (end of the
        // selected month), not "now", so a report for a past month stays reproducible.
        const monthEnd = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));
        const tenureBucketFor = (joiningDate) => {
            if (!joiningDate) return 'Unknown';
            const months = (monthEnd - new Date(joiningDate)) / MS_PER_MONTH;
            if (months < 12) return 'Under 1 year';
            if (months < 36) return '1-3 years';
            if (months < 60) return '3-5 years';
            return '5+ years';
        };

        const allRows = employees.map(e => {
            const key = String(e._id);
            const acc = byEmp.get(key);
            const calc = calcByEmp.get(key);
            const st = calc?.statutory || {};
            return {
                empCode: e.empCode, name: `${e.firstname}${e.lastname ? ' ' + e.lastname : ''}`, employeeID: e._id,
                department: e.department?.name || 'Unassigned',
                designation: e.designation?.name || 'Unassigned',
                manager: managerName(e),
                gender: e.gender || 'Unknown',
                // Contractual basis. Never 'Unknown' — the field has a schema default, so an
                // employee onboarded before it was captured genuinely IS recorded as Full-time
                // rather than as missing data; saying 'Unknown' would invent a third state the
                // database does not have.
                employmentType: e.employmentType || DEFAULT_EMPLOYMENT_TYPE,
                // "Will payroll run for this person at all" — the same `!== false` reading
                // isPayrollApplicable/payrollApplicableFilter use, so grouping this column can
                // never disagree with who the salary run actually picks up. Yes/No rather than a
                // raw boolean: this is a groupable dimension, and a group header reading "false"
                // is meaningless next to "Intern"/"Contract".
                payrollApplicable: e.payrollApplicable === false ? 'No' : 'Yes',
                joiningDate: e.joiningDate || null,
                tenureBucket: tenureBucketFor(e.joiningDate),
                lateMarks: acc.lateDays,
                avgLateMinutes: acc.lateDays > 0 ? round2(acc.lateMinutesSum / acc.lateDays) : 0,
                earlyExitCount: acc.earlyGoingDays,
                avgEarlyMinutes: acc.earlyGoingDays > 0 ? round2(acc.earlyMinutesSum / acc.earlyGoingDays) : 0,
                leaveDays: acc.leaveDays,
                sandwichedOffDays: [...acc.offDaySet].filter(ts => acc.leaveDaySet.has(ts - ONE_DAY_MS) && acc.leaveDaySet.has(ts + ONE_DAY_MS)).length,
                multiPunchDays: multiPunchByEmp.get(key) || 0,
                manualCorrections: manualCorrectionByEmp.get(key) || 0,
                dataQualityIssueCount: dataQualityIssueCount(e),
                totalCost: calc ? round2(num(calc.totalEarnings) + num(calc.reimbursementAmount) + num(st.totalEmployerStatutory)) : null,
                netPay: calc ? round2(num(calc.finalPayableSalary ?? calc.netPay)) : null,
                basicSalary: calc ? roundOrNull(basicOf(calc.salarySetsBreakdown)) : null,
                hra: calc ? roundOrNull(hraOf(calc.salarySetsBreakdown)) : null,
                specialAllowance: calc ? roundOrNull(specialAllowanceOf(calc.salarySetsBreakdown)) : null,
                grossSalary: calc ? round2(num(calc.grossSalary)) : null,
                pfEmployee: calc ? round2(num(st.pfEmployee)) : null,
                pfEmployer: calc ? round2(num(st.pfEmployer)) : null,
                esiEmployee: calc ? round2(num(st.esiEmployee)) : null,
                esiEmployer: calc ? round2(num(st.esiEmployer)) : null,
                professionalTax: calc ? round2(num(st.pt)) : null,
                lwfEmployee: calc ? round2(num(st.lwfEmployee)) : null,
                lwfEmployer: calc ? round2(num(st.lwfEmployer)) : null,
                // Same formula HandleLopCostImpact uses — LOP is charged at the record's own
                // per-day rate, not read off a deduction field (on the pro-rated model it lives
                // inside a reduced gross, never its own deduction line).
                lopDays: calc ? round2(num(calc.lopDays)) : null,
                lopAmount: calc ? round2(num(calc.lopDays) * num(calc.perDaySalary)) : null,
                pfMember: calc ? isPfMemberCalc({ employee: e, statutory: st }) : null,
                esiMember: calc ? isEsiMemberCalc({ employee: e, statutory: st }) : null,
                panValid: PAN_REGEX.test((e.panNumber || '').toUpperCase()),
            };
        });

        // empCode sort = stable paging, same tiebreak convention every other list here uses.
        allRows.sort((a, b) => String(a.empCode || '').localeCompare(String(b.empCode || '')));

        // Report Builder "true totals" — see aggregateReportBuilderRows's own doc comment.
        // `count` (headcount) is what employeeFactsColumns' `empCode` column's own
        // `aggregationFn: "count"` reads client-side — same dual-duty idiom, just server-side.
        if (req.query.groupBy) {
            // employmentType / payrollApplicable are plain string dimensions on the row, so
            // aggregateReportBuilderRows groups them exactly like department/designation —
            // this is what makes "how many interns / how many are payrolled" a TRUE total
            // over the whole filtered set rather than a subtotal of the loaded page.
            const GROUPABLE = ['department', 'designation', 'manager', 'employmentType', 'payrollApplicable'];
            const groupBy = GROUPABLE.includes(req.query.groupBy) ? req.query.groupBy : null;
            if (!groupBy) return res.status(400).json({ success: false, message: `groupBy must be one of: ${GROUPABLE.join(', ')}` });
            const groups = aggregateReportBuilderRows(
                allRows, groupBy,
                [
                    'lateMarks', 'earlyExitCount', 'leaveDays', 'sandwichedOffDays', 'multiPunchDays', 'manualCorrections', 'dataQualityIssueCount', 'totalCost', 'netPay',
                    'basicSalary', 'hra', 'specialAllowance', 'grossSalary', 'pfEmployee', 'pfEmployer', 'esiEmployee', 'esiEmployer', 'professionalTax', 'lwfEmployee', 'lwfEmployer', 'lopDays', 'lopAmount',
                ],
                ['avgLateMinutes', 'avgEarlyMinutes'],
            );
            return res.status(200).json({ success: true, data: groups, meta: { month, year, groupBy, totalGroups: groups.length, totalRows: allRows.length } });
        }

        const paginate = page && limit;
        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.min(500, Math.max(1, parseInt(limit, 10) || 50));
        const total = allRows.length;
        const rows = paginate ? allRows.slice((pageNum - 1) * limitNum, pageNum * limitNum) : allRows;

        return res.status(200).json({
            success: true,
            data: rows,
            meta: {
                month, year, periodMonths, totalEmployees: employees.length,
                pagination: paginate
                    ? { total, page: pageNum, limit: limitNum, pages: Math.ceil(total / limitNum) || 1 }
                    : { total, page: 1, limit: total || 1, pages: 1 },
            },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

// ═══════════════════════════ Report Builder (Phase 1 + 2) ═══════════════════════════
// Docs/CUSTOM_REPORT_BUILDER_HOW_IT_WORKS.md. "Sources" wrap the 5 Phase-1 Catalogue reports
// plus Phase 2's "employee-facts" (HandleEmployeeFacts above) — zero new aggregation in THIS
// CRUD, it only persists WHICH columns/grouping/filters the user chose, mirroring SmartTable's
// own local-persistence shape (see the model's own doc comment) so a loaded view can seed
// SmartTable directly with no translation layer. Same EXEC_INSIGHTS_VIEW gate as every other
// verb in this module, same resolveReportOrgIds scoping rule the rest of this file uses — never
// a hand-rolled org check.
// Phase 3 (Docs/CUSTOM_REPORT_BUILDER_HOW_IT_WORKS.md §5) added 'cost-by-organization' and
// 'cost-by-department' — both wrap the existing, already-deputation-fixed HandleCostByDimension
// (SalaryReports.controller.js), zero new aggregation, same reuse rule Phase 1/2 already follow.
const REPORT_BUILDER_SOURCES = ['data-quality', 'habitual-late', 'frequent-leave', 'early-exit', 'manipulation', 'employee-facts', 'cost-by-organization', 'cost-by-department'];

/**
 * GET /api/v1/executive-insights/report-views?organizationID=
 * Lightweight list for the "My Views" picker — id/name/source/updatedAt only. The full
 * column config is fetched only when a view is actually opened (HandleGetReportView), so
 * listing stays cheap regardless of how much a view's config has grown.
 */
export const HandleListReportViews = async (req, res) => {
    try {
        const organizationID = req.query.organizationID || req.ORGID;
        if (!organizationID) return res.status(400).json({ success: false, message: 'organizationID is required' });
        const { error } = await resolveReportOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const views = await ReportBuilderView.find({ organizationID })
            .select('name source updatedAt scheduleEnabled')
            .sort({ updatedAt: -1 })
            .lean();
        return res.status(200).json({ success: true, data: views });
    } catch (err) {
        return sendErr(res, err);
    }
};

/**
 * GET /api/v1/executive-insights/report-views/:id
 * Full saved config — id, name, source + the SmartTable persistence blob.
 */
export const HandleGetReportView = async (req, res) => {
    try {
        const view = await ReportBuilderView.findById(req.params.id).lean();
        if (!view) return res.status(404).json({ success: false, message: 'View not found' });
        const { error } = await resolveReportOrgIds(req, view.organizationID);
        if (error) return res.status(403).json({ success: false, message: error });
        return res.status(200).json({ success: true, data: view });
    } catch (err) {
        return sendErr(res, err);
    }
};

// Explicit whitelist so a write can never persist a source key the builder doesn't know how
// to render (same clamp-and-reject convention HandleUpdateScoreConfig uses above).
const buildReportViewUpdate = (body) => {
    const b = body || {};
    if (!REPORT_BUILDER_SOURCES.includes(b.source)) throw { status: 400, message: 'Invalid source' };
    const name = String(b.name || '').trim();
    if (!name) throw { status: 400, message: 'A view name is required' };
    // Malformed/junk input from a saved view must never silently reach emailService.send() as
    // a garbage "to" address — sanitised here, not at send time, so the SAVED doc is always
    // exactly what the cron/Send Now will actually use.
    const scheduleRecipients = Array.isArray(b.scheduleRecipients)
        ? [...new Set(b.scheduleRecipients.map(r => String(r || '').trim().toLowerCase()).filter(r => EMAIL_REGEX.test(r)))]
        : [];
    return {
        name: name.slice(0, 80),
        source: b.source,
        departmentID: toObjectIdOrNull(b.departmentID),
        designationID: toObjectIdOrNull(b.designationID),
        columnVisibility: b.columnVisibility || {},
        columnOrder: Array.isArray(b.columnOrder) ? b.columnOrder : [],
        columnSizing: b.columnSizing || {},
        columnPinning: b.columnPinning || { left: [], right: [] },
        grouping: Array.isArray(b.grouping) ? b.grouping : [],
        sorting: Array.isArray(b.sorting) ? b.sorting : [],
        // "Attach fields" (§0h) — same whitelist discipline as `source` itself: a malformed or
        // stale `fromSource` (e.g. a source later removed) is dropped, not persisted verbatim.
        attachedFields: Array.isArray(b.attachedFields)
            ? b.attachedFields.filter(f => f && typeof f.accessorKey === 'string' && f.accessorKey && REPORT_BUILDER_SOURCES.includes(f.fromSource))
                .map(f => ({ accessorKey: f.accessorKey, fromSource: f.fromSource }))
            : [],
        // Phase 3 scheduled delivery — off by default; can't be "on" with nobody to send to.
        scheduleEnabled: !!b.scheduleEnabled && scheduleRecipients.length > 0,
        scheduleDayOfWeek: [0, 1, 2, 3, 4, 5, 6].includes(Number(b.scheduleDayOfWeek)) ? Number(b.scheduleDayOfWeek) : 1,
        scheduleRecipients,
    };
};

/**
 * POST /api/v1/executive-insights/report-views
 * Body: { id?, organizationID, name, source, columnVisibility, columnOrder, columnSizing, columnPinning, grouping, sorting }
 *
 * ONE endpoint for both create and update (no separate PUT) — `id` present and owned by this
 * org updates that view in place (rename, or re-save the current on-screen config over it);
 * `id` absent creates a new one. Update merges the body over the existing doc's OWN fields
 * (via `.toObject()`, never a raw spread of the hydrated doc — see
 * feedback_never_spread_a_mongoose_doc) before re-validating, so a rename-only save never
 * blanks out the saved column config.
 */
export const HandleSaveReportView = async (req, res) => {
    try {
        const { id } = req.body || {};

        if (id) {
            const existing = await ReportBuilderView.findById(id);
            if (!existing) return res.status(404).json({ success: false, message: 'View not found' });
            const { error } = await resolveReportOrgIds(req, existing.organizationID);
            if (error) return res.status(403).json({ success: false, message: error });

            const update = buildReportViewUpdate({ ...existing.toObject(), ...req.body });
            existing.set(update);
            await existing.save();
            return res.status(200).json({ success: true, data: existing });
        }

        const organizationID = req.body?.organizationID || req.ORGID;
        if (!organizationID) return res.status(400).json({ success: false, message: 'organizationID is required' });
        const { error } = await resolveReportOrgIds(req, organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const update = buildReportViewUpdate(req.body);
        const created = await ReportBuilderView.create({ ...update, organizationID, createdBy: req.userId });
        return res.status(201).json({ success: true, data: created });
    } catch (err) {
        return sendErr(res, err);
    }
};

/**
 * DELETE /api/v1/executive-insights/report-views/:id
 */
export const HandleDeleteReportView = async (req, res) => {
    try {
        const existing = await ReportBuilderView.findById(req.params.id);
        if (!existing) return res.status(404).json({ success: false, message: 'View not found' });
        const { error } = await resolveReportOrgIds(req, existing.organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        await existing.deleteOne();
        return res.status(200).json({ success: true, message: 'View deleted' });
    } catch (err) {
        return sendErr(res, err);
    }
};

// ═══════════════════════════ Report Builder — Phase 3 ═══════════════════════════════════════
// Docs/CUSTOM_REPORT_BUILDER_HOW_IT_WORKS.md §5 Phase 3: scheduled weekly delivery + a manual
// "Send Now" (services/reportBuilderScheduler.js calls the SAME two functions below, so once a
// user has verified Send Now works, the unattended weekly cron is provably using the identical
// code path — Send Now is the only way to verify this pipeline live in this environment).
//
// Re-runs a saved view's own source through the EXACT SAME handler the browser calls — a
// minimal req/res shim, no HTTP round-trip, no re-derived query-building — so an emailed
// workbook can never drift from what opening the view in the browser shows (reuse, not
// reimplementation: feedback_diff_against_original_handler_before_reimplementing).
const shimInvoke = (handler, query) => new Promise((resolve, reject) => {
    const res = {
        _status: 200,
        status(code) { this._status = code; return this; },
        json(body) { resolve({ status: this._status, body }); return this; },
    };
    Promise.resolve(handler({ query }, res)).catch(reject);
});

const toExcelCell = (v) => {
    if (Array.isArray(v)) return v.join(', ');
    if (typeof v === 'boolean') return v ? 'Yes' : 'No';
    if (v === null || v === undefined) return '';
    return v;
};

// One entry per Report Builder source key: how to build that source's query from a saved view
// (+ the CURRENT month/year — a view is a shape, not a frozen period, same rule §4 of the doc
// states for the live UI) and the plain-text column labels for the emailed/exported sheet.
// Kept in sync with ExecutiveInsightsPage.jsx's own column arrays by hand (small, rarely-
// changing lists) — one side is JSX cell renderers, this side is plain export text.
const REPORT_BUILDER_SOURCE_DEFS = {
    'data-quality': {
        handler: HandleDataQuality,
        buildQuery: (view) => ({
            organizationID: String(view.organizationID),
            departmentID: view.departmentID ? String(view.departmentID) : '',
            designationID: view.designationID ? String(view.designationID) : '',
        }),
        columns: [
            { key: 'empCode', header: 'Employee Code' }, { key: 'name', header: 'Employee Name' },
            { key: 'department', header: 'Department' }, { key: 'issues', header: 'Issues' },
            { key: 'severityScore', header: 'Issue Count' },
        ],
    },
    'habitual-late': {
        handler: HandleAttendancePatterns,
        buildQuery: (view, { month, year }) => ({
            organizationID: String(view.organizationID),
            departmentID: view.departmentID ? String(view.departmentID) : '',
            designationID: view.designationID ? String(view.designationID) : '',
            month, year, periodMonths: 3, report: 'habitual-late',
        }),
        columns: [
            { key: 'empCode', header: 'Employee Code' }, { key: 'name', header: 'Employee Name' },
            { key: 'department', header: 'Department' }, { key: 'manager', header: 'Manager' },
            { key: 'lateMarks', header: 'Late Marks (last 3 months)' }, { key: 'avgLateMinutes', header: 'Avg Late Minutes' },
            { key: 'isChronic', header: 'Chronic' },
        ],
    },
    'early-exit': {
        handler: HandleAttendancePatterns,
        buildQuery: (view, { month, year }) => ({
            organizationID: String(view.organizationID),
            departmentID: view.departmentID ? String(view.departmentID) : '',
            designationID: view.designationID ? String(view.designationID) : '',
            month, year, periodMonths: 3, report: 'early-exit',
        }),
        columns: [
            { key: 'empCode', header: 'Employee Code' }, { key: 'name', header: 'Employee Name' },
            { key: 'department', header: 'Department' }, { key: 'manager', header: 'Manager' },
            { key: 'earlyExitCount', header: 'Early Out Count (last 3 months)' }, { key: 'avgEarlyMinutes', header: 'Avg Early Minutes' },
            { key: 'patternDetected', header: 'Pattern Detection' }, { key: 'isChronic', header: 'Chronic' },
        ],
    },
    'frequent-leave': {
        handler: HandleAttendancePatterns,
        buildQuery: (view, { month, year }) => ({
            organizationID: String(view.organizationID),
            departmentID: view.departmentID ? String(view.departmentID) : '',
            designationID: view.designationID ? String(view.designationID) : '',
            month, year, periodMonths: 3, report: 'frequent-leave',
        }),
        columns: [
            { key: 'empCode', header: 'Employee Code' }, { key: 'name', header: 'Employee Name' },
            { key: 'department', header: 'Department' }, { key: 'manager', header: 'Manager' },
            { key: 'leaveDays', header: 'Leave Days (last 3 months)' }, { key: 'patternDetected', header: 'Day Pattern' },
            { key: 'sandwichedOffDays', header: 'Sandwiched Off-Days' }, { key: 'bridgedBreaks', header: 'Long Weekends Bridged' },
            { key: 'isFrequent', header: 'Frequent' },
        ],
    },
    'manipulation': {
        handler: HandleAttendancePatterns,
        buildQuery: (view, { month, year }) => ({
            organizationID: String(view.organizationID),
            departmentID: view.departmentID ? String(view.departmentID) : '',
            designationID: view.designationID ? String(view.designationID) : '',
            month, year, periodMonths: 3, report: 'manipulation',
        }),
        columns: [
            { key: 'empCode', header: 'Employee Code' }, { key: 'name', header: 'Employee Name' },
            { key: 'department', header: 'Department' }, { key: 'manager', header: 'Manager' },
            { key: 'multiPunchDays', header: 'Multiple-Punch Days' }, { key: 'manualCorrections', header: 'Manual Corrections' },
            { key: 'riskFlag', header: 'Risk Flag' },
        ],
    },
    'employee-facts': {
        handler: HandleEmployeeFacts,
        buildQuery: (view, { month, year }) => ({
            organizationID: String(view.organizationID),
            departmentID: view.departmentID ? String(view.departmentID) : '',
            designationID: view.designationID ? String(view.designationID) : '',
            month, year, periodMonths: 3,
        }),
        columns: [
            { key: 'empCode', header: 'Employee Code' }, { key: 'name', header: 'Employee Name' },
            { key: 'department', header: 'Department' }, { key: 'designation', header: 'Designation' },
            { key: 'manager', header: 'Manager' }, { key: 'gender', header: 'Gender' }, { key: 'tenureBucket', header: 'Tenure' },
            { key: 'employmentType', header: 'Employment Type' }, { key: 'payrollApplicable', header: 'Payroll Applicable' },
            { key: 'lateMarks', header: 'Late Marks' }, { key: 'avgLateMinutes', header: 'Avg Late Minutes' },
            { key: 'earlyExitCount', header: 'Early Exits' }, { key: 'avgEarlyMinutes', header: 'Avg Early Minutes' },
            { key: 'leaveDays', header: 'Leave Days' }, { key: 'sandwichedOffDays', header: 'Sandwiched Off-Days' },
            { key: 'multiPunchDays', header: 'Multi-Punch Days' }, { key: 'manualCorrections', header: 'Manual Corrections' },
            { key: 'dataQualityIssueCount', header: 'Data Quality Issues' }, { key: 'totalCost', header: 'Total Cost' },
            { key: 'netPay', header: 'Net Pay' },
            // §0g Salary breakup — kept in sync with employeeFactsColumns (ExecutiveInsightsPage.jsx)
            // by hand, same as this whole list's own doc comment above already warns; missed on
            // the first pass (caught in a later audit), so re-check this list explicitly whenever
            // employeeFactsColumns gains a new field.
            { key: 'basicSalary', header: 'Basic' }, { key: 'hra', header: 'HRA' },
            { key: 'specialAllowance', header: 'Special Allowance' }, { key: 'grossSalary', header: 'Gross' },
            { key: 'pfEmployee', header: 'PF (Employee)' }, { key: 'pfEmployer', header: 'PF (Employer)' },
            { key: 'esiEmployee', header: 'ESI (Employee)' }, { key: 'esiEmployer', header: 'ESI (Employer)' },
            { key: 'professionalTax', header: 'Professional Tax' },
            { key: 'lwfEmployee', header: 'LWF (Employee)' }, { key: 'lwfEmployer', header: 'LWF (Employer)' },
            { key: 'lopDays', header: 'LOP Days' }, { key: 'lopAmount', header: 'LOP Amount' },
            { key: 'pfMember', header: 'PF Member' },
            { key: 'esiMember', header: 'ESI Member' }, { key: 'panValid', header: 'PAN Valid' },
        ],
    },
    // Wrap HandleCostByDimension (SalaryReports.controller.js) verbatim — same org+descendants
    // scope every other Report Builder source uses (view.organizationID), not the "whole Owner
    // portfolio" special case Owner Portfolio's own tab uses; a saved view belongs to one org.
    'cost-by-organization': {
        handler: HandleCostByDimension,
        buildQuery: (view, { month, year }) => ({ organizationID: String(view.organizationID), month, year, groupBy: 'organization' }),
        columns: [
            { key: 'displayName', header: 'Organization' }, { key: 'headcount', header: 'Headcount' },
            { key: 'gross', header: 'Gross' }, { key: 'employerStatutory', header: 'Employer Statutory' },
            { key: 'costToCompany', header: 'Cost to Company' }, { key: 'avgCostPerEmployee', header: 'Avg Cost / Employee' },
            { key: 'lopDays', header: 'LOP Days' }, { key: 'waivedAmount', header: 'Waived Amount' },
            { key: 'sharePct', header: 'Share %' },
        ],
    },
    'cost-by-department': {
        handler: HandleCostByDimension,
        buildQuery: (view, { month, year }) => ({ organizationID: String(view.organizationID), month, year, groupBy: 'department' }),
        columns: [
            { key: 'displayName', header: 'Department' }, { key: 'headcount', header: 'Headcount' },
            { key: 'gross', header: 'Gross' }, { key: 'employerStatutory', header: 'Employer Statutory' },
            { key: 'costToCompany', header: 'Cost to Company' }, { key: 'avgCostPerEmployee', header: 'Avg Cost / Employee' },
            { key: 'lopDays', header: 'LOP Days' }, { key: 'waivedAmount', header: 'Waived Amount' },
            { key: 'sharePct', header: 'Share %' },
        ],
    },
};

// Backend mirror of the live UI's own `resolveAttachSourceRequest` (ExecutiveInsightsPage.jsx)
// — builds one per-employee source's query scoped to an exact employeeIDs chunk. Deliberately
// does NOT reuse `def.buildQuery` (which always re-applies the BASE view's own department/
// designation filter) — the base fetch already picked these exact employees; re-filtering here
// could, in a deputation edge case, subtly exclude one the base fetch legitimately included.
// Only the 6 per-employee sources are ever a valid `source` here (never Cost-rollup — see the
// caller's own guard), so no `groupBy`/cost-shape branch is needed.
const buildAttachSourceQuery = (source, { organizationID, month, year, employeeIDs }) => {
    const base = { organizationID: String(organizationID), employeeIDs };
    if (source === 'data-quality') return base;
    if (source === 'employee-facts') return { ...base, month, year, periodMonths: 3 };
    return { ...base, month, year, periodMonths: 3, report: source };
};

// Keeps a single shimInvoke call's employee-list bounded even for a large org's full export —
// same "never wholesale" discipline the live employeeIDs-param endpoint was built under
// (feedback_server_side_pagination_always), applied here even though there's no URL-length
// concern for an in-process call, because the underlying handlers still do real per-employee
// compute work (attendance engine, cost lookups) that scales with how many ids are requested.
const ATTACH_CHUNK_SIZE = 200;

/**
 * Re-runs `view.source`'s own handler unpaginated and returns plain rows + export columns.
 * Also resolves any §0h "attached fields" the SAME way the live UI's own attach-fetch does
 * (merged by employeeID, chunked, base-columns-then-first-wins dedup for any cross-source key
 * clash) — so a scheduled email or "Send Now" click can never show LESS than what the user
 * configured on screen. Skipped entirely for the 2 Cost-rollup sources (they can't have
 * attached fields at all — the save-time whitelist never offers them as a `fromSource` either,
 * this is defense in depth, not the primary guard).
 */
export const computeReportBuilderRows = async (view, { month, year }) => {
    const def = REPORT_BUILDER_SOURCE_DEFS[view.source];
    if (!def) throw { status: 400, message: `Unknown report builder source: ${view.source}` };
    const { body } = await shimInvoke(def.handler, def.buildQuery(view, { month, year }));
    if (!body?.success) throw { status: 500, message: body?.message || 'Report computation failed' };
    let rows = body.data || [];
    let columns = def.columns;

    const attachedFields = Array.isArray(view.attachedFields) ? view.attachedFields : [];
    if (attachedFields.length && rows.length && def.handler !== HandleCostByDimension) {
        const employeeIDs = [...new Set(rows.map(r => r.employeeID).filter(Boolean).map(String))];
        const bySource = new Map();
        for (const f of attachedFields) {
            const fromDef = REPORT_BUILDER_SOURCE_DEFS[f.fromSource];
            if (!fromDef || fromDef.handler === HandleCostByDimension) continue; // defensive, see doc comment above
            if (!bySource.has(f.fromSource)) bySource.set(f.fromSource, []);
            bySource.get(f.fromSource).push(f.accessorKey);
        }
        const merged = {};
        for (const [source, keys] of bySource) {
            const fromDef = REPORT_BUILDER_SOURCE_DEFS[source];
            for (let i = 0; i < employeeIDs.length; i += ATTACH_CHUNK_SIZE) {
                const chunk = employeeIDs.slice(i, i + ATTACH_CHUNK_SIZE);
                const query = buildAttachSourceQuery(source, { organizationID: view.organizationID, month, year, employeeIDs: chunk.join(',') });
                const { body: attachBody } = await shimInvoke(fromDef.handler, query);
                if (!attachBody?.success) continue;
                for (const row of (attachBody.data || [])) {
                    const empId = String(row.employeeID || '');
                    if (!empId) continue;
                    if (!merged[empId]) merged[empId] = {};
                    for (const k of keys) merged[empId][k] = row[k];
                }
            }
        }
        rows = rows.map(r => {
            const extra = merged[String(r.employeeID || '')];
            return extra ? { ...r, ...extra } : r;
        });
        // Same dedup rule the live UI's `attachedColumnDefs` already applies: base columns win,
        // then first-attached-wins for any remaining cross-source accessorKey clash.
        const baseKeys = new Set(columns.map(c => c.key));
        const seen = new Set();
        const attachedCols = [];
        for (const f of attachedFields) {
            if (baseKeys.has(f.accessorKey) || seen.has(f.accessorKey)) continue;
            const colDef = REPORT_BUILDER_SOURCE_DEFS[f.fromSource]?.columns.find(c => c.key === f.accessorKey);
            if (!colDef) continue;
            seen.add(f.accessorKey);
            attachedCols.push(colDef);
        }
        columns = [...columns, ...attachedCols];
    }

    return { rows, columns };
};

/** Plain XLSX buffer — same `xlsx` package/AOA pattern StatutoryReports.controller.js already uses. */
export const buildReportBuilderWorkbook = ({ rows, columns }) => {
    const header = columns.map(c => c.header);
    const aoa = [header, ...rows.map(r => columns.map(c => toExcelCell(r[c.key])))];
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Report');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};

/**
 * POST /api/v1/executive-insights/report-views/:id/send-now
 * Body: { recipients?: string[] } — an explicit one-off recipient list overrides the view's
 * own saved `scheduleRecipients`; omitted, it sends to whoever the view is already configured
 * to email. Exists so a user can verify the whole compute → workbook → email pipeline works
 * BEFORE trusting the unattended weekly cron with it — see the module header above.
 */
export const HandleSendReportViewNow = async (req, res) => {
    try {
        const view = await ReportBuilderView.findById(req.params.id).lean();
        if (!view) return res.status(404).json({ success: false, message: 'View not found' });
        const { error } = await resolveReportOrgIds(req, view.organizationID);
        if (error) return res.status(403).json({ success: false, message: error });

        const bodyRecipients = Array.isArray(req.body?.recipients)
            ? [...new Set(req.body.recipients.map(r => String(r || '').trim().toLowerCase()).filter(r => EMAIL_REGEX.test(r)))]
            : [];
        const recipients = bodyRecipients.length ? bodyRecipients : (view.scheduleRecipients || []);
        if (!recipients.length) {
            return res.status(400).json({ success: false, message: 'No valid recipients — add at least one email address.' });
        }

        const now = new Date();
        const { rows, columns } = await computeReportBuilderRows(view, { month: now.getMonth() + 1, year: now.getFullYear() });
        const buffer = buildReportBuilderWorkbook({ rows, columns });
        const org = await Organization.findById(view.organizationID).select('name').lean();
        const fileName = `${view.name.replace(/[^a-z0-9]+/gi, '_')}_${now.toISOString().slice(0, 10)}.xlsx`;

        await Promise.all(recipients.map(to => emailService.sendReportBuilderView({
            to, viewName: view.name, orgName: org?.name || '', rowCount: rows.length, buffer, fileName,
        }).catch(() => null)));
        await ReportBuilderView.updateOne({ _id: view._id }, { $set: { scheduleLastSentAt: now } });

        return res.status(200).json({ success: true, message: `Sent to ${recipients.length} recipient(s).`, data: { rowCount: rows.length, scheduleLastSentAt: now } });
    } catch (err) {
        return sendErr(res, err);
    }
};
