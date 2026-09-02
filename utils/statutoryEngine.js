/**
 * statutoryEngine.js
 *
 * Pure math utility for Indian statutory payroll deductions.
 * No DB calls — accepts pre-fetched config + employee flags.
 *
 * Deductions computed:
 *   PF   → Employee 12% + Employer 12% (capped at pfWageCeiling)
 *   ESI  → Employee 0.75% + Employer 3.25% (exempt if gross > esiWageCeiling or esiManualExempt)
 *   PT   → Monthly Professional Tax per state slab
 *   TDS  → Monthly instalment via annual projection (conservative baseline, no investment deductions)
 */

/**
 * Compute Provident Fund contributions.
 *
 * @param {number} pfBase        – Sum of PF-applicable earning components (Basic + DA), already prorated
 * @param {object} config        – StatutoryConfig document (or POJO)
 * @param {boolean} pfOptOut     – Employee-level PF opt-out flag
 * @param {boolean} [restrictToCeiling] – Per-employee override of config.pfRestrictToCeiling.
 *                                  true  → contribute on min(PF wages, ₹15,000) — the common choice
 *                                  false → contribute on FULL PF wages (no cap)
 *                                  null/undefined → follow the org config
 * @param {boolean} [flatAtCeiling] – Per-employee override of config.pfFlatAtCeiling.
 *                                  true  → always contribute exactly ₹1,800 (ceiling * rate),
 *                                          even if actual PF wages are below the ceiling.
 *                                          NOT standard EPFO practice — opt-in only.
 *                                  false → normal min(pfBase, ceiling) behaviour
 *                                  null/undefined → follow the org config
 * @param {boolean} [employerRestrictToCeiling] – Per-employee override of the EMPLOYER share's
 *                                  restrict-to-ceiling, independent of the employee share above.
 *                                  null/undefined → follow config.pfEmployerRestrictToCeiling,
 *                                  which itself falls back to the resolved employee-side value
 *                                  when unset — so omitting this reproduces today's symmetric
 *                                  (single cappedBase) behaviour exactly.
 * @param {boolean} [employerFlatAtCeiling] – Employer-share equivalent of flatAtCeiling, same
 *                                  fallback chain as employerRestrictToCeiling.
 * @returns {{ pfEmployee, pfEmployer, pfEmployerEPS, pfEmployerEPF, pfAdminCharges, pfEDLI }}
 */
export function computePF(pfBase, config, pfOptOut = false, restrictToCeiling = null, flatAtCeiling = null, employerRestrictToCeiling = null, employerFlatAtCeiling = null) {
    if (!config?.pfEnabled || pfOptOut) {
        return { pfEmployee: 0, pfEmployer: 0, pfEmployerEPS: 0, pfEmployerEPF: 0, pfAdminCharges: 0, pfEDLI: 0 };
    }

    const wageCeiling = config.pfWageCeiling ?? 15000;
    // The ceiling is a MAXIMUM, never a floor, UNLESS "flat" mode is on: an employee whose PF
    // wages are ₹14,550 normally contributes 12% of ₹14,550 (₹1,746), not ₹1,800. Turning the
    // restriction off only raises contributions for those ABOVE the ceiling. "Flat" mode is the
    // one opt-in exception — it always uses the ceiling itself as the base, cap AND floor.
    const restrict    = restrictToCeiling == null
        ? (config.pfRestrictToCeiling !== false)
        : !!restrictToCeiling;
    const flat        = flatAtCeiling == null
        ? !!config.pfFlatAtCeiling
        : !!flatAtCeiling;
    const employeeCappedBase = flat ? wageCeiling : (restrict ? Math.min(pfBase, wageCeiling) : pfBase);

    // Employer share resolves independently, falling back to the org's employer-side config and
    // finally to the already-resolved employee-side restrict/flat — so an org/employee that never
    // touches the employer-side fields gets identical employer == employee basis, as before.
    const restrictEmployer = employerRestrictToCeiling == null
        ? (config.pfEmployerRestrictToCeiling == null ? restrict : config.pfEmployerRestrictToCeiling !== false)
        : !!employerRestrictToCeiling;
    const flatEmployer     = employerFlatAtCeiling == null
        ? (config.pfEmployerFlatAtCeiling == null ? flat : !!config.pfEmployerFlatAtCeiling)
        : !!employerFlatAtCeiling;
    const employerCappedBase = flatEmployer ? wageCeiling : (restrictEmployer ? Math.min(pfBase, wageCeiling) : pfBase);

    const pfEmployee     = Math.round(employeeCappedBase * (config.pfEmployeePercent ?? 12) / 100);
    const pfEmployer     = Math.round(employerCappedBase * (config.pfEmployerPercent ?? 12) / 100);

    // Employer 12% splits into EPS (A/c 10, pension) + EPF (A/c 1). EPS is 8.33% of PF
    // wages but capped at its own ceiling (₹15,000 → max ₹1,250/month). EPF is the
    // remainder (employer − EPS), so the two always sum to the employer share exactly.
    // EPS/admin charges/EDLI are all employer-side costs, so they ride the employer base.
    const epsBase        = Math.min(employerCappedBase, config.pfEPSWageCeiling ?? 15000);
    const pfEmployerEPS  = Math.round(epsBase * (config.pfEPSPercent ?? 8.33) / 100);
    const pfEmployerEPF  = Math.max(0, pfEmployer - pfEmployerEPS);

    const pfAdminCharges = Math.round(employerCappedBase * (config.pfAdminCharges ?? 0.5) / 100 * 100) / 100;
    const pfEDLI         = Math.round(employerCappedBase * (config.pfEDLI         ?? 0.5) / 100 * 100) / 100;

    return { pfEmployee, pfEmployer, pfEmployerEPS, pfEmployerEPF, pfAdminCharges, pfEDLI };
}

/**
 * Compute ESI contributions.
 *
 * @param {number} grossSalary       – Monthly gross salary (prorated) — the CONTRIBUTION base
 * @param {object} config            – StatutoryConfig document
 * @param {boolean} esiManualExempt  – Employee-level manual ESI exemption
 * @param {boolean} esiPeriodContributing – Was contributing at the start of this period (A6)
 * @param {number} [esiWageRate]     – Full-month contracted gross (attendanceFactor 1.0). Drives
 *                                     the COVERAGE test. Falls back to grossSalary when omitted.
 * @returns {{ esiEmployee, esiEmployer, esiExempt }}
 */
export function computeESI(grossSalary, config, esiManualExempt = false, esiPeriodContributing = false, esiWageRate = null) {
    if (!config?.esiEnabled || esiManualExempt) {
        return { esiEmployee: 0, esiEmployer: 0, esiExempt: true };
    }

    const esiCeiling = config.esiWageCeiling ?? 21000;

    // Coverage is decided on the WAGE RATE (contracted full-month gross), not on what the
    // employee actually earned this month. Otherwise a ₹68k employee with a near-zero
    // attendance month pro-rates down to ~₹11k, slips under the ceiling and gets wrongly
    // pulled into ESI. Contributions still run on the ACTUAL wages paid (grossSalary).
    const coverageWage = Number.isFinite(esiWageRate) && esiWageRate > 0 ? esiWageRate : grossSalary;

    // Above the wage ceiling → exempt, UNLESS the employee was already contributing at the
    // start of the current contribution period (Apr–Sep / Oct–Mar). ESIC's continuation rule
    // keeps them contributing on actual wages until the period ends (A6).
    if (coverageWage > esiCeiling && !esiPeriodContributing) {
        return { esiEmployee: 0, esiEmployer: 0, esiExempt: true };
    }

    // ESIC requires rounding UP to the next whole rupee per contribution (A7).
    const esiEmployee = Math.ceil(grossSalary * (config.esiEmployeePercent ?? 0.75) / 100);
    const esiEmployer = Math.ceil(grossSalary * (config.esiEmployerPercent ?? 3.25) / 100);

    return { esiEmployee, esiEmployer, esiExempt: false };
}

/**
 * Compute Professional Tax based on monthly PT slabs for the configured state.
 *
 * @param {number} grossSalary – Monthly gross salary (prorated)
 * @param {object} config      – StatutoryConfig document
 * @param {number} [month]     – Calendar month 1–12 (for state February specials, e.g. MH ₹300)
 * @param {number} [ytdPT]     – PT already deducted earlier this FY (for the annual cap)
 * @returns {{ pt: number }}
 */
export function computePT(grossSalary, config, month = null, ytdPT = 0) {
    if (!config?.ptEnabled || !Array.isArray(config.ptSlabs) || config.ptSlabs.length === 0) {
        return { pt: 0 };
    }

    let pt = 0;
    for (const slab of config.ptSlabs) {
        const withinLower = grossSalary >= slab.from;
        const withinUpper = slab.to === null || slab.to === undefined || grossSalary <= slab.to;
        if (withinLower && withinUpper) {
            pt = slab.monthlyPT ?? 0;
            // State February special (e.g. Maharashtra ₹200→₹300 in Feb) via per-slab febExtra (A8).
            if (month === 2 && pt > 0) pt += slab.febExtra ?? 0;
            break;
        }
    }

    // Constitutional annual PT cap (₹2,500/employee/FY) — never let YTD PT exceed it (A9).
    const annualCap = config.ptAnnualCap ?? 2500;
    if (annualCap > 0) pt = Math.min(pt, Math.max(0, annualCap - (ytdPT || 0)));

    return { pt };
}

/**
 * Compute Labour Welfare Fund (LWF) — a fixed rupee amount (not a %) deducted at a
 * state-specific frequency. For Monthly states it applies every month; for HalfYearly /
 * Annual states only in the configured deduction month(s).
 *
 * `lwfProrationMode === 'Actual'` scales both amounts by `attendanceFactor` (the same
 * ratio used to prorate Basic/HRA for partial-attendance months) and rounds to the
 * nearest rupee — e.g. 8 days worked out of 30 on a ₹35 amount → ₹9. Default 'Flat'
 * keeps the legacy behaviour: full amount regardless of attendance.
 *
 * @param {object} config – StatutoryConfig document
 * @param {number} [month] – Calendar month 1–12
 * @param {number} [attendanceFactor] – Attendance proration ratio (0–1), 1.0 = full month
 * @returns {{ lwfEmployee: number, lwfEmployer: number }}
 */
export function computeLWF(config, month = null, attendanceFactor = 1) {
    if (!config?.lwfEnabled) return { lwfEmployee: 0, lwfEmployer: 0 };

    const freq = config.lwfFrequency || 'HalfYearly';
    const due = freq === 'Monthly'
        ? true
        : (Array.isArray(config.lwfDeductionMonths) && config.lwfDeductionMonths.includes(month));

    if (!due) return { lwfEmployee: 0, lwfEmployer: 0 };

    const factor = config.lwfProrationMode === 'Actual' ? Math.max(0, Math.min(1, attendanceFactor ?? 1)) : 1;
    return {
        lwfEmployee: Math.round((config.lwfEmployeeAmount ?? 0) * factor),
        lwfEmployer: Math.round((config.lwfEmployerAmount ?? 0) * factor),
    };
}

import { computeMonthlyTDS } from "./taxSlabs.js";

/**
 * Compute TDS (monthly instalment) using Indian income tax slabs.
 * Slab + std-deduction + cess math lives in utils/taxSlabs.js — this wrapper just
 * resolves the effective regime from caller override / org config and gates on tdsEnabled.
 * Conservative baseline: no investment deductions (80C, 80D, HRA etc.).
 *
 * @param {number}  monthlyGross – Monthly gross earnings (prorated)
 * @param {object}  config       – StatutoryConfig document
 * @param {boolean} panValid     – false → apply §206AA 20% higher-rate floor
 * @param {boolean} tdsManualExempt – Employee-level manual TDS exemption
 * @returns {{ tds: number, surcharge: number, pan206aaApplied: boolean }} monthly figures
 */
export function computeTDS(monthlyGross, config, approvedDeductions = 0, taxRegimeOverride = null, additionalTaxableIncome = 0, panValid = true, taxCfg = null, projection = null, tdsManualExempt = false) {
    if (!config?.tdsEnabled || !monthlyGross || tdsManualExempt) return { tds: 0, surcharge: 0, pan206aaApplied: false };

    // Employee-level override wins over the org default. Pass '' or null to fall back to config.taxRegime.
    const effectiveRegime = (taxRegimeOverride === 'Old' || taxRegimeOverride === 'New')
        ? taxRegimeOverride
        : (config.taxRegime || 'New');

    return computeMonthlyTDS({
        monthlyGross,
        regime: effectiveRegime,
        approvedDeductions,
        additionalTaxableIncome,
        panValid,
        taxCfg,
        // YTD projection inputs (null → naive ×12 ÷12 as before)
        projectedAnnualGross: projection?.projectedAnnualGross ?? null,
        ytdTDS:               projection?.ytdTDS ?? 0,
        remainingMonths:      projection?.remainingMonths ?? 12,
    });
}

/**
 * computeStatutory — master function that returns the full statutory block.
 *
 * The returned object maps 1:1 onto SalaryCalculation.statutory schema fields.
 *
 * @param {object} params
 * @param {number}  params.grossSalary      – Monthly gross earnings (prorated)
 * @param {number}  params.pfBase           – Sum of PF-applicable components (Basic + DA), prorated
 * @param {object}  params.config           – StatutoryConfig doc for the org (may be null if not configured)
 * @param {boolean} params.pfOptOut         – Employee.pfOptOut
 * @param {boolean} params.esiManualExempt  – Employee.esiManualExempt
 * @param {boolean} params.tdsManualExempt  – Employee.tdsManualExempt
 * @returns {object} Statutory block matching SalaryCalculation schema
 */
export function computeStatutory({ grossSalary, pfBase, config, pfOptOut = false, pfRestrictToCeiling = null, pfFlatAtCeiling = null, pfEmployerRestrictToCeiling = null, pfEmployerFlatAtCeiling = null, esiManualExempt = false, tdsManualExempt = false, approvedDeductions = 0, taxRegimeOverride = null, tdsGrossAdjustment = 0, panValid = true, tdsMonthlyOverride = null, taxCfg = null, tdsProjection = null, tdsMonthlyGross = null, esiPeriodContributing = false, esiWageRate = null, month = null, ptYtd = 0, attendanceFactor = 1 }) {
    // No config → all zeroes (statutory not set up for org)
    if (!config) {
        return {
            pfEmployee: 0, pfEmployer: 0, pfEmployerEPS: 0, pfEmployerEPF: 0, pfAdminCharges: 0, pfEDLI: 0,
            esiEmployee: 0, esiEmployer: 0, esiExempt: true,
            pt: 0, lwfEmployee: 0, lwfEmployer: 0, tds: 0, surcharge: 0, pan206aaApplied: false, tdsExempt: true,
            totalEmployeeStatutory: 0,
            totalEmployerStatutory: 0,
            effectiveTaxRegime: null,
        };
    }

    const pf  = computePF(pfBase, config, pfOptOut, pfRestrictToCeiling, pfFlatAtCeiling, pfEmployerRestrictToCeiling, pfEmployerFlatAtCeiling);
    const esi = computeESI(grossSalary, config, esiManualExempt, esiPeriodContributing, esiWageRate);
    const pt  = computePT(grossSalary, config, month, ptYtd);
    const lwf = computeLWF(config, month, attendanceFactor);

    // Mid-year reconciliation (WS2): when a per-employee/FY override is supplied, use the
    // reconciled flat monthly TDS instead of the naive slab ÷12 — this recovers past
    // over/under-deduction forward so the year-end total lands correctly. Guarded by
    // tdsEnabled so a stale override never deducts when TDS is switched off. A manual TDS
    // exemption wins over the override too — otherwise a carried-forward reconciliation
    // figure would keep deducting from an employee who was just marked exempt.
    const useOverride = config.tdsEnabled && !tdsManualExempt && Number.isFinite(tdsMonthlyOverride) && tdsMonthlyOverride >= 0;
    // TDS runs on TAXABLE earnings (NonTaxable components excluded, PartiallyTaxable
    // reduced) — not raw gross like ESI/PT. Falls back to grossSalary when the caller
    // doesn't supply a taxable base.
    const tdsBase = Number.isFinite(tdsMonthlyGross) ? tdsMonthlyGross : grossSalary;
    const { tds, surcharge, pan206aaApplied } = useOverride
        ? { tds: Math.round(tdsMonthlyOverride), surcharge: 0, pan206aaApplied: false }
        : computeTDS(tdsBase, config, approvedDeductions, taxRegimeOverride, tdsGrossAdjustment, panValid, taxCfg, tdsProjection, tdsManualExempt);
    const tdsExempt = !config.tdsEnabled || tdsManualExempt;
    const effectiveTaxRegime = (taxRegimeOverride === 'Old' || taxRegimeOverride === 'New')
        ? taxRegimeOverride
        : config.taxRegime;

    const totalEmployeeStatutory = pf.pfEmployee + esi.esiEmployee + pt.pt + tds + lwf.lwfEmployee;
    const totalEmployerStatutory = pf.pfEmployer + pf.pfAdminCharges + pf.pfEDLI + esi.esiEmployer + lwf.lwfEmployer;

    return {
        pfEmployee:             pf.pfEmployee,
        pfEmployer:             pf.pfEmployer,
        pfEmployerEPS:          pf.pfEmployerEPS,
        pfEmployerEPF:          pf.pfEmployerEPF,
        pfAdminCharges:         pf.pfAdminCharges,
        pfEDLI:                 pf.pfEDLI,
        esiEmployee:            esi.esiEmployee,
        esiEmployer:            esi.esiEmployer,
        esiExempt:              esi.esiExempt,
        pt:                     pt.pt,
        lwfEmployee:            lwf.lwfEmployee,
        lwfEmployer:            lwf.lwfEmployer,
        tds,
        surcharge,              // monthly surcharge portion (already included in tds)
        pan206aaApplied,        // §206AA higher-rate floor was binding this month
        tdsExempt,              // true = tdsEnabled is off OR employee is manually exempt
        totalEmployeeStatutory,
        totalEmployerStatutory,
        effectiveTaxRegime,
    };
}

/**
 * Build the PF base salary from the salary sets breakdown array.
 *
 * Resolution order:
 *  1. Components with explicit `includeInPFBase === true` → always included.
 *     Components with explicit `includeInPFBase === false` → always excluded.
 *  2. Components with undefined flag (legacy SalarySets) → fall back to keyword matching
 *     against `pfApplyOnComponents` (e.g. ['Basic', 'DA']).
 *
 * This lets orgs migrate to flag-driven config at their own pace.
 *
 * @param {Array}  salarySetsBreakdown  – { name, amount, type, includeInPFBase? }
 * @param {Array}  pfApplyOnComponents  – legacy keyword list (e.g. ['Basic','DA'])
 * @returns {number}
 */
export function computePFBase(salarySetsBreakdown, pfApplyOnComponents = ['Basic', 'DA']) {
    if (!Array.isArray(salarySetsBreakdown)) return 0;
    const kw = Array.isArray(pfApplyOnComponents)
        ? pfApplyOnComponents.map(c => c.trim().toLowerCase())
        : [];

    return salarySetsBreakdown
        .filter(item => {
            if (item.type !== 'Earning') return false;
            if (item.includeInPFBase === true) return true;
            if (item.includeInPFBase === false) return false;
            return kw.some(c => item.name?.trim().toLowerCase().includes(c));  // legacy
        })
        .reduce((sum, item) => sum + (item.amount ?? 0), 0);
}

/**
 * ESI base — gross salary (all earnings) unless a component explicitly excludes itself.
 */
export function computeESIBase(salarySetsBreakdown) {
    if (!Array.isArray(salarySetsBreakdown)) return 0;
    return salarySetsBreakdown
        .filter(item => {
            if (item.type !== 'Earning') return false;
            if (item.includeInESIBase === false) return false;  // explicit exclude
            return true;  // default include (true or undefined)
        })
        .reduce((sum, item) => sum + (item.amount ?? 0), 0);
}

/**
 * Gratuity base — strictly Basic + DA (Payment of Gratuity Act). Uses flag if any component
 * defines it; otherwise falls back to keyword match on Basic/DA/Dearness.
 */
export function computeGratuityBase(salarySetsBreakdown) {
    if (!Array.isArray(salarySetsBreakdown)) return 0;
    const flagDefined = salarySetsBreakdown.some(i => typeof i.includeInGratuityBase === 'boolean');
    if (flagDefined) {
        return salarySetsBreakdown
            .filter(i => i.type === 'Earning' && i.includeInGratuityBase === true)
            .reduce((sum, i) => sum + (i.amount ?? 0), 0);
    }
    // Match Basic / DA by WORD (not substring) — a bare `includes('da')` wrongly catches
    // "Standard Allowance", "Holiday Allowance", etc. and inflates the gratuity/bonus base.
    const isBasicOrDA = (name) => {
        const n = (name || '').toLowerCase();
        return n.includes('basic') || n.includes('dearness') || /\bda\b/.test(n);
    };
    return salarySetsBreakdown
        .filter(i => i.type === 'Earning' && isBasicOrDA(i.name))
        .reduce((sum, i) => sum + (i.amount ?? 0), 0);
}

/**
 * Names of the synthetic Deduction rows the engine injects into salarySetsBreakdown for
 * statutory heads. They carry `set: null` (no SalarySet behind them) — that's how the
 * payslip and the revise layer tell them apart from real salary-set deductions.
 */
export const STATUTORY_ROW_NAMES = new Set([
    'Provident Fund (PF)', 'ESI', 'Professional Tax (PT)', 'Labour Welfare Fund (LWF)', 'TDS (Income Tax)',
]);

/** True for a breakdown row that is an engine-injected statutory row. */
export const isStatutoryRow = (item) =>
    String(item?.type).toLowerCase() === 'deduction' && item?.set == null && STATUTORY_ROW_NAMES.has(item?.name);

/**
 * Build the statutory display rows for a computeStatutory() result. Zero heads are omitted —
 * a ₹0 row reads as "this deduction applies and happens to be nil", which it isn't.
 * Single source of truth: the engine, its waiver re-run, and the revise path all use this.
 */
export function buildStatutoryRows(stat) {
    if (!stat) return [];
    const row = (name, amount) => ({ set: null, name, value: amount, amount, masterValue: amount, type: 'Deduction' });
    return [
        stat.pfEmployee  > 0 && row('Provident Fund (PF)', stat.pfEmployee),
        stat.esiEmployee > 0 && row('ESI', stat.esiEmployee),
        stat.pt          > 0 && row('Professional Tax (PT)', stat.pt),
        stat.lwfEmployee > 0 && row('Labour Welfare Fund (LWF)', stat.lwfEmployee),
        stat.tds         > 0 && row('TDS (Income Tax)', stat.tds),
    ].filter(Boolean);
}

/**
 * TDS-eligible (taxable) monthly earnings. Honors `taxability` flag on each component:
 *   - NonTaxable → skipped entirely
 *   - PartiallyTaxable → taxes only the portion above (taxExemptionLimit / 12) per month
 *   - Taxable / undefined → fully taxed
 */
export function computeTaxableEarnings(salarySetsBreakdown) {
    if (!Array.isArray(salarySetsBreakdown)) return 0;
    return salarySetsBreakdown
        .filter(i => i.type === 'Earning')
        .reduce((sum, item) => {
            const tax = item.taxability;
            const amt = item.amount || 0;
            if (tax === 'NonTaxable') return sum;
            if (tax === 'PartiallyTaxable' && Number.isFinite(item.taxExemptionLimit)) {
                const monthlyExempt = Math.min(amt, (item.taxExemptionLimit || 0) / 12);
                return sum + Math.max(0, amt - monthlyExempt);
            }
            return sum + amt;
        }, 0);
}
