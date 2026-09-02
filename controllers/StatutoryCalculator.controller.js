import { Employee } from "../models/Employee.model.js";
import { Salary } from "../models/Salary.model.js";
import { computeStatutory, computePFBase, computeESIBase, computeGratuityBase } from "../utils/statutoryEngine.js";
import { computeGratuityAmount } from "../utils/gratuityEngine.js";
import { getEffectiveJoiningDateForTenure } from "../utils/employmentSpellResolver.js";
import { getTaxConfig } from "../utils/taxConfigCache.js";
import { guardOrgScope } from "../utils/orgScopeGuard.js";
import { findStatutoryConfigWithFallback } from "./SalaryCalculation.controller.js";

/**
 * Real PF base / ESI base / Gross for an employee, derived the SAME way real payroll does —
 * from the org's own "PF/ESI Applicable On" component flags (StatutoryConfig page), never by
 * guessing component names like "Basic"/"DA". A different org can name its PF-applicable
 * components anything; only `SalarySet.includeInPFBase`/`includeInESIBase` (or the legacy
 * `pfApplyOnComponents` keyword fallback inside computePFBase itself) says what counts.
 */
const deriveRealBases = async (employeeID, pfApplyOnComponents) => {
    const latest = await Salary.findOne({ employee: employeeID })
        .populate({ path: "salarySets.set", select: "name type includeInPFBase includeInESIBase includeInGratuityBase" })
        .sort({ createdAt: -1 })
        .lean();
    const breakdown = (latest?.salarySets || [])
        .filter(row => row.set)
        .map(row => ({
            name: row.set.name,
            type: row.set.type,
            amount: Number(row.amount) || 0,
            includeInPFBase: row.set.includeInPFBase,
            includeInESIBase: row.set.includeInESIBase,
            includeInGratuityBase: row.set.includeInGratuityBase,
        }));
    const gross = breakdown.filter(i => i.type === "Earning").reduce((sum, i) => sum + i.amount, 0);
    return {
        pfBase: computePFBase(breakdown, pfApplyOnComponents),
        esiBase: computeESIBase(breakdown) || gross,
        gratuityBase: computeGratuityBase(breakdown),
        gross,
    };
};

/**
 * POST /api/v1/statutory-calculator/estimate
 *
 * Read-only "what would this produce?" preview for the Employee Statutory Calculator page.
 * Given just { organizationID, employeeID }, it derives the employee's real PF/ESI base and
 * gross from their actual Salary Sets and returns both the derived figures AND the computed
 * PF/ESI/TDS/Gratuity — so the frontend can pre-fill editable fields with real numbers. Passing
 * `pfBase`/`gross` back in on a later call overrides the derived figures for what-if exploration.
 *
 * `employeeID` is optional: omitting it (manual-entry mode) runs the exact same org-configured
 * PF/ESI/PT/LWF/TDS/Gratuity rules against caller-supplied figures — e.g. "what would this
 * offer cost us" for someone not yet in the system. In that mode `taxRegime` and
 * `yearsOfService` (used to synthesize a joining date the gratuity engine can date-diff
 * against) substitute for the employee-record fields that would otherwise supply them.
 *
 * Deliberately a thin wrapper: every number comes straight out of utils/statutoryEngine.js +
 * utils/gratuityEngine.js, the same functions real payroll runs use — no statutory math is
 * duplicated here.
 */
export const HandleEstimate = async (req, res) => {
    try {
        const {
            organizationID, employeeID, pfBase: pfBaseOverride, gross: grossOverride, month, year,
            approvedDeductions, taxRegime: manualTaxRegime, yearsOfService,
        } = req.body;
        if (!organizationID) {
            return res.status(400).json({ success: false, message: "organizationID is required" });
        }
        if (!(await guardOrgScope(req, res, organizationID))) return;

        let employee = null;
        if (employeeID) {
            employee = await Employee.findById(employeeID)
                .select("pfOptOut pfContributionBasis pfEmployerContributionBasis esiManualExempt tdsManualExempt taxRegimePreference joiningDate organizationID")
                .lean();
            if (employee && !(await guardOrgScope(req, res, employee.organizationID))) return;
        }

        // Statutory rules follow the EMPLOYEE's own organisation (with parent-org fallback),
        // never the org picker's selection — a group org's picker commonly lists employees
        // belonging to child companies, and each child can have its own distinct config
        // (or none, inheriting the group's). Same resolution real payroll uses. Falls back to
        // the picked org only when no employee is selected yet.
        const { config, sourceOrgID } = await findStatutoryConfigWithFallback(employee?.organizationID || organizationID);

        let derived = { pfBase: 0, esiBase: 0, gratuityBase: 0, gross: 0 };
        if (employeeID) {
            derived = await deriveRealBases(employeeID, config?.pfApplyOnComponents);
        }

        const pfBase = pfBaseOverride !== undefined ? Number(pfBaseOverride) || 0 : derived.pfBase;
        const grossNum = grossOverride !== undefined ? Number(grossOverride) || 0 : (derived.gross || derived.esiBase);
        // Gratuity wages follow the same edited/derived PF-base figure — a separate third
        // input for "gratuity base" would rarely differ from PF base in practice (both are
        // Basic+DA in the overwhelming majority of orgs) and isn't worth the extra field.
        const gratuityWages = pfBaseOverride !== undefined ? pfBase : (derived.gratuityBase || pfBase);

        const now = new Date();
        const fyStart = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
        const taxCfg = await getTaxConfig(`${fyStart}-${String((fyStart + 1) % 100).padStart(2, "0")}`).catch(() => null);

        const stat = computeStatutory({
            grossSalary: grossNum,
            pfBase,
            config,
            pfOptOut: employee?.pfOptOut || false,
            pfRestrictToCeiling: employee?.pfContributionBasis === "Actual" ? false
                : (employee?.pfContributionBasis === "Ceiling" || employee?.pfContributionBasis === "Flat") ? true : null,
            pfFlatAtCeiling: employee?.pfContributionBasis === "Flat" ? true
                : (employee?.pfContributionBasis === "Ceiling" || employee?.pfContributionBasis === "Actual") ? false : null,
            pfEmployerRestrictToCeiling: employee?.pfEmployerContributionBasis === "Actual" ? false
                : (employee?.pfEmployerContributionBasis === "Ceiling" || employee?.pfEmployerContributionBasis === "Flat") ? true : null,
            pfEmployerFlatAtCeiling: employee?.pfEmployerContributionBasis === "Flat" ? true
                : (employee?.pfEmployerContributionBasis === "Ceiling" || employee?.pfEmployerContributionBasis === "Actual") ? false : null,
            esiManualExempt: employee?.esiManualExempt || false,
            tdsManualExempt: employee?.tdsManualExempt || false,
            // Manual entry (no employeeID) has no employee record to carry a regime
            // preference, so the caller-supplied `taxRegime` fills that role instead.
            taxRegimeOverride: employee?.taxRegimePreference || (!employeeID ? (manualTaxRegime || null) : null),
            approvedDeductions: Number(approvedDeductions) || 0,
            esiWageRate: grossNum,
            taxCfg,
            month: Number(month) || now.getMonth() + 1,
        });

        const asOn = year && month ? new Date(Number(year), Number(month) - 1) : now;
        let gratuity = 0;
        if (employee?.joiningDate) {
            // Rejoin continuity: shifts the effective joining date back by any restored prior
            // tenure (rejoinPolicy.restoreTenure) — no-op for an employee who was never a
            // rejoin. See utils/employmentSpellResolver.js.
            const gratuityJoiningDate = await getEffectiveJoiningDateForTenure(employee);
            gratuity = computeGratuityAmount(gratuityWages, gratuityJoiningDate, asOn, config);
        } else if (!employeeID && Number(yearsOfService) > 0) {
            // No employee record to date-diff against — synthesize a joining date exactly
            // N years back from `asOn` so gratuityEngine's rounding/eligibility rules
            // (>6 months rounds up, N-1 years + finalYearDays) apply identically to a
            // manually-entered "years of service" as they would to a real employee.
            const yrs = Number(yearsOfService);
            const synthJoiningDate = new Date(asOn);
            synthJoiningDate.setFullYear(synthJoiningDate.getFullYear() - Math.floor(yrs));
            synthJoiningDate.setDate(synthJoiningDate.getDate() - Math.round((yrs % 1) * 365.25));
            gratuity = computeGratuityAmount(gratuityWages, synthJoiningDate, asOn, config);
        }

        return res.status(200).json({
            success: true,
            data: {
                derived: { pfBase: derived.pfBase, gross: derived.gross || derived.esiBase },
                employeeOrgID: employee?.organizationID || null,
                configSourceOrgID: sourceOrgID,
                pf: { employee: stat.pfEmployee, employer: stat.pfEmployer, eps: stat.pfEmployerEPS, epf: stat.pfEmployerEPF, adminCharges: stat.pfAdminCharges, edli: stat.pfEDLI },
                esi: { employee: stat.esiEmployee, employer: stat.esiEmployer, exempt: stat.esiExempt },
                pt: { amount: stat.pt, applicable: !!config?.ptEnabled },
                lwf: { employee: stat.lwfEmployee, employer: stat.lwfEmployer, due: (stat.lwfEmployee + stat.lwfEmployer) > 0, applicable: !!config?.lwfEnabled },
                tds: { monthly: stat.tds, surcharge: stat.surcharge, regime: stat.effectiveTaxRegime, exempt: stat.tdsExempt },
                gratuity: { estimate: gratuity, eligible: gratuity > 0 },
            },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};
