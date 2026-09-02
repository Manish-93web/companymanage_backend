/**
 * tdsReconciliation.js — WS2: mid-year TDS reconciliation after a declaration is reviewed.
 *
 * When HR approves/partially-approves/rejects a tax declaration, the employee's approved
 * Chapter VI-A deductions change, so their correct annual tax changes too. Months already
 * processed used the OLD deductions (usually over-deducted). Rather than rewriting finalized
 * payslips, we do FORWARD reconciliation:
 *
 *   1. Project the full-year gross from the months processed so far.
 *   2. Compute the CORRECTED annual tax (latest approved deductions, regime, §206AA).
 *   3. Subtract TDS already deducted this FY.
 *   4. Spread the remainder evenly over the FY's remaining (unprocessed) months.
 *
 * The result is stored on Employee.tdsReconciliation; the payroll engine (salaryEngine)
 * picks it up for those remaining months. Idempotent — re-running with the same inputs
 * produces the same schedule.
 *
 * Reuses the shared slab math (utils/taxSlabs.js) — no tax formulas are duplicated here.
 */

import { SalaryCalculation } from "../models/SalaryCalculation.model.js";
import { Employee } from "../models/Employee.model.js";
import { StatutoryConfig } from "../models/StatutoryConfig.model.js";
import { TaxDeclaration } from "../models/TaxDeclaration.model.js";
import { Organization } from "../models/Organization.model.js";
import { computeAnnualTaxBreakdown, STANDARD_DEDUCTION, SEC_206AA_RATE } from "./taxSlabs.js";
import { getTaxConfig } from "./taxConfigCache.js";
import { isValidPAN } from "./pan.js";

const rupee = (n) => "₹" + Math.round(n || 0).toLocaleString("en-IN");

// FY "YYYY-YY" → [{month, year}] for Apr..Mar (12 entries). Mirrors parseFY in IncomeTaxReport.
const fyMonthPairs = (fy) => {
    const startYear = parseInt(String(fy).slice(0, 4), 10);
    if (!Number.isFinite(startYear)) return [];
    const pairs = [];
    for (let m = 4; m <= 12; m++) pairs.push({ month: m, year: startYear });      // Apr–Dec
    for (let m = 1; m <= 3; m++)  pairs.push({ month: m, year: startYear + 1 });   // Jan–Mar
    return pairs;
};

// StatutoryConfig with parent-org fallback (walks parentOrganization, nearest-first).
// Mirrors findStatutoryConfigWithFallback in SalaryCalculation.controller.js.
const resolveStatutoryConfig = async (orgID) => {
    let config = await StatutoryConfig.findOne({ organizationID: orgID }).lean();
    if (config) return config;
    let currentId = orgID;
    const visited = new Set([String(currentId)]);
    while (true) {
        const org = await Organization.findById(currentId).select("parentOrganization").lean();
        if (!org?.parentOrganization) break;
        const parentId = String(org.parentOrganization);
        if (visited.has(parentId)) break;               // circular guard
        visited.add(parentId);
        config = await StatutoryConfig.findOne({ organizationID: parentId }).lean();
        if (config) return config;
        currentId = parentId;
    }
    return null;
};

/**
 * Pure forward-spread math (no DB) — extracted so it can be unit-tested directly.
 *
 * Given the run-rate so far + latest approved deductions, returns the corrected annual
 * tax and the flat monthly TDS to apply over the FY's remaining months.
 *
 * @returns {{ projectedAnnualGross, taxable, projectedAnnualTax, remainingMonths, remainingLiability, monthlyTDS }}
 */
export function projectReconciliation({ processedMonths, totalGross, totalTaxReimb = 0, tdsDeductedYTD = 0, regime, approvedDeductions = 0, panValid = true, taxCfg = null }) {
    const remainingMonths = 12 - processedMonths;
    const avgMonthlyGross = processedMonths > 0 ? totalGross / processedMonths : 0;
    const projectedAnnualGross = Math.round(avgMonthlyGross * 12 + totalTaxReimb);

    const stdDed  = taxCfg?.standardDeduction?.[regime] ?? STANDARD_DEDUCTION[regime] ?? STANDARD_DEDUCTION.New;
    const taxable = Math.max(0, projectedAnnualGross - stdDed - approvedDeductions);

    const { totalTax } = computeAnnualTaxBreakdown(taxable, regime, taxCfg);
    let projectedAnnualTax = totalTax;
    if (!panValid) {
        const rate206aa = taxCfg?.sec206AARate ?? SEC_206AA_RATE;
        projectedAnnualTax = Math.max(projectedAnnualTax, Math.round(taxable * rate206aa)); // §206AA
    }

    const remainingLiability = Math.max(0, projectedAnnualTax - tdsDeductedYTD);
    const monthlyTDS = remainingMonths > 0 ? Math.round(remainingLiability / remainingMonths) : 0;

    return { projectedAnnualGross, taxable, projectedAnnualTax, remainingMonths, remainingLiability, monthlyTDS };
}

/**
 * Recompute and store the forward TDS reconciliation for one employee + FY.
 *
 * @param {string} employeeID
 * @param {string} fy            – 'YYYY-YY'
 * @param {string} [triggerNote] – human-readable reason (e.g. "Declaration approved")
 * @returns {Promise<{ applied: boolean, skipped?: string, ...summary }>}
 */
export async function reconcileTDS(employeeID, fy, triggerNote = "Tax declaration reviewed") {
    const employee = await Employee.findById(employeeID)
        .select("panNumber taxRegimePreference organizationID tdsReconciliation").exec();
    if (!employee) return { applied: false, skipped: "Employee not found" };

    const config = await resolveStatutoryConfig(employee.organizationID);
    if (!config?.tdsEnabled) {
        // TDS not configured/enabled → clear any stale override so nothing is force-deducted.
        employee.tdsReconciliation = { financialYear: "", monthlyTDS: 0, reconciledAt: new Date(), reason: "TDS disabled for org", projectedAnnualTax: 0, tdsDeductedYTD: 0, remainingMonths: 0 };
        await employee.save();
        return { applied: false, skipped: "TDS not enabled for organization" };
    }

    const monthPairs = fyMonthPairs(fy);
    const calcs = await SalaryCalculation.find({ employee: employeeID, $or: monthPairs })
        .select("grossSalary taxableReimbursementAmount statutory.tds").lean();

    const processedMonths = calcs.length;
    if (processedMonths === 0) {
        // Nothing processed yet — future months already pick up the new approved deductions
        // via the engine's live TaxDeclaration read, so no forward spread is needed.
        employee.tdsReconciliation = { financialYear: "", monthlyTDS: 0, reconciledAt: new Date(), reason: "No processed months yet", projectedAnnualTax: 0, tdsDeductedYTD: 0, remainingMonths: 0 };
        await employee.save();
        return { applied: false, skipped: "No processed payroll months this FY yet" };
    }

    // Latest approved declaration for this FY (matches what the engine uses: totalApproved).
    const declaration = await TaxDeclaration.findOne({ employee: employeeID, financialYear: fy }).lean();
    const approvedDeductions = declaration?.totalApproved || 0;

    // Regime must match what the engine will use going forward (employee pref → org default → New).
    const regime = (employee.taxRegimePreference === "Old" || employee.taxRegimePreference === "New")
        ? employee.taxRegimePreference
        : (config.taxRegime || "New");
    const panValid = isValidPAN(employee.panNumber);

    let totalGross     = calcs.reduce((s, c) => s + (c.grossSalary || 0), 0);
    const totalTaxReimb  = calcs.reduce((s, c) => s + (c.taxableReimbursementAmount || 0), 0);
    let tdsDeductedYTD = calcs.reduce((s, c) => s + (c.statutory?.tds || 0), 0);

    // Previous employer income (Form 12B) — add verified gross + TDS so the
    // annual projection is correct for mid-year joiners. Only applied when HR
    // has verified the Form 16 upload (or when prevEmployer.verifiedByHR is true).
    const prevEmp = declaration?.previousEmployer;
    if (prevEmp?.enabled && (prevEmp.verifiedByHR || prevEmp.grossSalary > 0)) {
        totalGross     += prevEmp.grossSalary || 0;
        tdsDeductedYTD += prevEmp.tdsDeducted || 0;
    }

    const taxCfg = await getTaxConfig(fy);
    const proj = projectReconciliation({ processedMonths, totalGross, totalTaxReimb, tdsDeductedYTD, regime, approvedDeductions, panValid, taxCfg });
    const { projectedAnnualGross, projectedAnnualTax, remainingMonths, remainingLiability, monthlyTDS } = proj;

    if (remainingMonths <= 0) {
        // FY fully processed — nothing left to spread onto. Clear override; any balance
        // is a year-end matter (reflected in the annual computation / Form 16).
        employee.tdsReconciliation = { financialYear: "", monthlyTDS: 0, reconciledAt: new Date(), reason: "FY fully processed", projectedAnnualTax, tdsDeductedYTD, remainingMonths: 0 };
        await employee.save();
        return { applied: false, skipped: "All 12 months already processed", projectedAnnualTax, tdsDeductedYTD };
    }

    employee.tdsReconciliation = {
        financialYear: fy,
        monthlyTDS,
        reconciledAt: new Date(),
        reason: `${triggerNote} — TDS re-spread over ${remainingMonths} remaining month(s)`,
        projectedAnnualTax,
        tdsDeductedYTD,
        remainingMonths,
    };
    await employee.save();

    return {
        applied: true,
        financialYear: fy,
        regime,
        panValid,
        processedMonths,
        remainingMonths,
        projectedAnnualGross,
        approvedDeductions,
        projectedAnnualTax,
        tdsDeductedYTD,
        remainingLiability,
        monthlyTDS,
        // Plain-language line the UI can show to HR / the employee.
        message: `Projected annual tax ${rupee(projectedAnnualTax)}; ${rupee(tdsDeductedYTD)} already deducted. `
            + `Remaining ${rupee(remainingLiability)} spread over ${remainingMonths} month(s) = ${rupee(monthlyTDS)}/month.`,
    };
}
