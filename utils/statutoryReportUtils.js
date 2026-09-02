/**
 * statutoryReportUtils.js
 *
 * Shared helpers for the Statutory Reports suite (PF ECR, ESI MC, PT/LWF returns).
 *
 * These reports READ the statutory amounts already computed by statutoryEngine.js and
 * persisted on SalaryCalculation.statutory — they never recompute contributions. What they
 * DO need, that isn't persisted, is the contribution WAGE bases (EPF/EPS/EDLI wages, ESI
 * wages) and NCP days for the ECR columns. This module derives those from the persisted
 * figures + StatutoryConfig, in ONE place so the report layer can't drift from the engine.
 *
 * Design note on wage derivation: the engine caps the PF base at pfWageCeiling and computes
 * pfEmployee = round(cappedBase × pfEmployeePercent/100). We reverse that exactly to recover
 * the capped base the engine actually used, rather than re-summing components (SalarySet names
 * are fuzzy and would risk divergence). Gross wages come straight from the persisted grossSalary.
 *
 * Employer wage base (EPF/EPS/EDLI, all employer-paid accounts) is reversed from the persisted
 * `pfEmployer` amount specifically, NOT assumed to equal min(uncappedBase, wageCeiling) — PF
 * asymmetric capping (Employee.pfEmployerContributionBasis) lets the employer's basis diverge
 * from the employee's (e.g. employee actual + employer capped, or the reverse), so a hardcoded
 * "always capped" assumption here would misreport EPF/EPS/EDLI wages to EPFO whenever the
 * employer side is actually uncapped. See Docs/PF_ASYMMETRIC_CAPPING_PLAN.md.
 */

import { fetchDescendantOrganizationIds } from './hierarchy.js';
import { SalaryCalculation } from '../models/SalaryCalculation.model.js';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Fetch every processed SalaryCalculation for an org (optionally its whole sub-tree) for a
 * given calendar month/year, with the employee populated for identity columns (UAN, name…).
 *
 * @param {object} p
 * @param {string} p.orgId            – organization _id
 * @param {number} p.month            – calendar month 1–12
 * @param {number} p.year             – calendar year
 * @param {boolean} [p.includeSubOrgs]– roll up descendant orgs (default false)
 * @returns {Promise<Array>} SalaryCalculation docs (lean) with `.employee` populated
 */
export async function getMonthlySalaryCalcs({ orgId, month, year, includeSubOrgs = false }) {
    const orgIds = [orgId];
    if (includeSubOrgs) {
        const descendants = await fetchDescendantOrganizationIds(orgId);
        orgIds.push(...descendants);
    }
    return SalaryCalculation.find({
        organizationID: { $in: orgIds },
        month: Number(month),
        year: Number(year),
    })
        .populate('employee', 'firstname lastname empCode uanNumber epfNumber esiNumber ' +
            'panNumber aadharNumber gender dateOfBirth fatherName spouseName joiningDate ' +
            'lastWorkingDay relievingDate resignationDate separationStatus bankAccountNumber ' +
            'ifscCode bankName bankBranch pfOptOut esiManualExempt tdsManualExempt')
        .lean();
}

/**
 * Derive the PF contribution wage bases the ECR/register need from a persisted calc.
 * All four bases share the same capped base in the engine (EPS may use a different ceiling).
 *
 * @param {object} calc   – SalaryCalculation doc (lean); reads calc.statutory + calc.grossSalary
 * @param {object} config – StatutoryConfig (for percentages + ceilings)
 * @returns {{ grossWages, epfWages, epsWages, edliWages }}
 */
export function derivePFWages(calc, config) {
    const st = calc?.statutory || {};
    const wageCeiling = config?.pfWageCeiling ?? 15000;
    const epsCeiling = config?.pfEPSWageCeiling ?? 15000;

    // Prefer the exact PF wage base persisted by the engine (pfWageBase = uncapped Basic+DA).
    // Fall back to reverse-deriving the EMPLOYEE-side base from the rounded pfEmployee for
    // historical records processed before pfWageBase existed (accurate to ±a few rupees from
    // rounding) — only used as the last-resort fallback below.
    let uncappedBase = Number(st.pfWageBase) || 0;
    if (!uncappedBase) {
        const empPct = (config?.pfEmployeePercent ?? 12) / 100;
        uncappedBase = empPct > 0 && st.pfEmployee ? Math.round(st.pfEmployee / empPct) : 0;
    }

    // EPF/EPS/EDLI are all employer-paid accounts, so their wage base is the EMPLOYER-side
    // capped base, reversed from the actually-persisted pfEmployer (round-trips exactly since
    // pfEmployer = round(employerCappedBase × pfEmployerPercent/100)). This is independent of
    // the employee-side base above — the two can now differ (asymmetric capping) — and also
    // correctly reflects an employer running fully "Actual"/uncapped, which the old hardcoded
    // min(uncappedBase, wageCeiling) could never represent. Falls back to the pre-asymmetric
    // assumption only when pfEmployer isn't usable (opted-out, disabled, or a record predating
    // pfEmployer being persisted).
    const employerPct = (config?.pfEmployerPercent ?? 12) / 100;
    const employerBase = (employerPct > 0 && st.pfEmployer)
        ? Math.round(st.pfEmployer / employerPct)
        : Math.round(Math.min(uncappedBase, wageCeiling));

    return {
        grossWages: r2(calc?.grossSalary),             // total wages paid this month (ECR "Gross Wages")
        epfWages:   employerBase,                       // A/c 1 wage base
        epsWages:   Math.round(Math.min(employerBase, epsCeiling)), // A/c 10 wage base
        edliWages:  employerBase,                       // A/c 21 wage base
    };
}

/**
 * NCP (Non-Contributing Period) days for the ECR — days for which no PF wage was earned.
 * We treat Loss-of-Pay days as NCP (approved paid leave still earns wages, so it is NOT NCP).
 *
 * @param {object} calc – SalaryCalculation doc
 * @returns {number} NCP days (0 for a full-attendance month)
 */
export function deriveNCPDays(calc) {
    // EPFO ECR requires NCP as WHOLE days (half-day NCP is not permitted), and lopDays is stored
    // as a 2-decimal float (half-day absences carry 0.5) — round to the nearest whole day.
    return Math.round(Math.max(0, Number(calc?.lopDays) || 0));
}

/**
 * ESIC "reason for leaving" code map, keyed by our Employee.separationStatus.
 * ONLY terminal (actually-left) statuses map to a reason — 'Resigned' / 'Serving-Notice' are
 * still-employed (resignation submitted, working the notice period) and must NOT emit an exit.
 * ⚠️ VERIFY the numeric codes against the current ESIC IP-leaving reason-code list before filing —
 * codes are portal-defined and revised periodically. Non-terminal/active → null (no exit row).
 */
const ESIC_EXIT_REASON = {
    'Relieved':    { code: '1', label: 'Resignation / Cessation' },
    'Settled':     { code: '1', label: 'Resignation / Cessation' },
    'Terminated':  { code: '2', label: 'Termination' },
    'Absconding':  { code: '4', label: 'Absconding' },
};
export function esicExitReasonCode(separationStatus) {
    return ESIC_EXIT_REASON[separationStatus] || null;
}

/**
 * ESIC Monthly Contribution "Reason Code for Zero working days" (the numeric codes from the
 * official MC template's "Reason" sheet). Used ONLY when an IP has 0 working days in the month:
 *   0 Without Reason · 1 On Leave · 2 Left Service · 3 Retired · 4 Out of Coverage · 5 Expired ·
 *   10 Retrenchment · 12 Doesn't belong to this employer. Codes 2/3/4/5/6/10/12 require the
 *   Last Working Day; 0/1/7/8/9/11 leave it blank.
 * Returns { code: string, needsLWD: boolean }. For an IP with ≥1 working day the caller must
 * use code '0' with a blank LWD (ESIC rule) — this maps the ZERO-day separation case.
 */
const ESIC_MC_REASON = {
    'Relieved':   { code: '2', needsLWD: true },   // Left Service
    'Settled':    { code: '2', needsLWD: true },   // Left Service
    'Terminated': { code: '2', needsLWD: true },   // Left Service (generic separation)
    'Absconding': { code: '2', needsLWD: true },   // Left Service
};
export function esicMCReasonCode(separationStatus) {
    return ESIC_MC_REASON[separationStatus] || null;
}

// True when `date` falls within the given report month (1–12) + year.
export function isInReportMonth(date, month, year) {
    if (!date) return false;
    const d = new Date(date);
    return d.getMonth() + 1 === Number(month) && d.getFullYear() === Number(year);
}

/**
 * Apply the A/c-2 (PF admin charges) statutory MINIMUM at the establishment level (A5).
 * The engine computes 0.5% per employee with no floor; EPFO requires a minimum of ₹500 per
 * establishment per month (₹75 if only exempted employees). This floors the ESTABLISHMENT
 * TOTAL — never the per-employee figure — so it belongs in the ECR/challan layer, not the engine.
 *
 * @param {number} totalAdminCharges – summed per-employee pfAdminCharges for the establishment
 * @param {object} config            – StatutoryConfig (pfAdminChargesMin, default 500)
 * @returns {number} admin charges payable (floored)
 */
export function pfAdminChargesWithMin(totalAdminCharges, config) {
    const floor = config?.pfAdminChargesMin ?? 500;
    return Math.max(r2(totalAdminCharges), floor);
}

/**
 * Pick the canonical "date of exit / leaving" for statutory returns.
 * Precedence: lastWorkingDay → relievingDate → resignationDate (documented choice).
 */
export function exitDateOf(emp) {
    return emp?.lastWorkingDay || emp?.relievingDate || emp?.resignationDate || null;
}

export { r2 as round2 };
