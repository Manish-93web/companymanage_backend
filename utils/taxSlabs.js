/**
 * taxSlabs.js
 *
 * Single source of truth for Indian income-tax slab math.
 *
 * Used by:
 *   - statutoryEngine.computeTDS()        (monthly instalment during payroll)
 *   - IncomeTaxReport.controller.js       (annual computation / regime comparison / bulk summary)
 *
 * Whenever the Finance Bill changes slabs / standard deduction / 87A rebate /
 * surcharge bands, update this file in one place — every consumer picks it up.
 */

// Standard deduction (FY 2025-26). Updated annually with each Finance Bill.
export const STANDARD_DEDUCTION = Object.freeze({
    Old: 50000,
    New: 75000,
});

// Section 87A rebate caps (full rebate when taxable income ≤ this limit).
export const REBATE_87A_LIMIT = Object.freeze({
    Old: 500000,
    New: 1200000,
});

// Health & Education Cess applied on (base tax + surcharge).
export const CESS_RATE = 0.04;

// Slab tables. Each row: { upTo: number | null (for last row), rate: 0..1, base: tax payable when income hits upTo }.
// Cumulative form makes the breakdown clearer and lets us read out the marginal bracket the employee is in.
export const SLABS = Object.freeze({
    Old: [
        { upTo:  250000, rate: 0.00, base: 0      },
        { upTo:  500000, rate: 0.05, base: 0      },
        { upTo: 1000000, rate: 0.20, base: 12500  },
        { upTo:     null, rate: 0.30, base: 112500 },
    ],
    // FY 2025-26 (Budget Feb 2025) New-regime slabs — full rebate up to ₹12L taxable.
    New: [
        { upTo:  400000, rate: 0.00, base: 0      },
        { upTo:  800000, rate: 0.05, base: 0      },
        { upTo: 1200000, rate: 0.10, base: 20000  },
        { upTo: 1600000, rate: 0.15, base: 60000  },
        { upTo: 2000000, rate: 0.20, base: 120000 },
        { upTo: 2400000, rate: 0.25, base: 200000 },
        { upTo:     null, rate: 0.30, base: 300000 },
    ],
});

/**
 * Surcharge bands by taxable income.
 * Note: New regime has a 25% cap (the 37% top band was removed under New regime by Finance Act 2023).
 */
const SURCHARGE_BANDS_OLD = [
    { upTo:   5000000, rate: 0    },
    { upTo:  10000000, rate: 0.10 },
    { upTo:  20000000, rate: 0.15 },
    { upTo:  50000000, rate: 0.25 },
    { upTo:      null, rate: 0.37 },
];
const SURCHARGE_BANDS_NEW = [
    { upTo:   5000000, rate: 0    },
    { upTo:  10000000, rate: 0.10 },
    { upTo:  20000000, rate: 0.15 },
    { upTo:      null, rate: 0.25 },
];

const surchargeRate = (taxableIncome, regime, cfg = null) => {
    const bands = cfg?.surchargeBands?.[regime]
        ?? (regime === "Old" ? SURCHARGE_BANDS_OLD : SURCHARGE_BANDS_NEW);
    for (const b of bands) {
        if (b.upTo === null || taxableIncome <= b.upTo) return b.rate;
    }
    return 0;
};

/**
 * Compute the base slab tax for a given taxable income and regime.
 * Applies Section 87A rebate (full rebate up to the regime's threshold).
 * Does NOT include surcharge or cess.
 */
// Slab tax BEFORE the §87A rebate is applied (raw bracketed tax). Used to surface the
// rebate amount as its own line on Form 16 / computation sheets.
export const computeSlabTaxBeforeRebate = (taxableIncome, regime, cfg = null) => {
    if (!Number.isFinite(taxableIncome) || taxableIncome <= 0) return 0;
    const slabs = cfg?.slabs?.[regime] ?? SLABS[regime] ?? SLABS.New;
    let tax = 0;
    let prevUpTo = 0;
    for (const s of slabs) {
        if (s.upTo === null || taxableIncome <= s.upTo) {
            tax = s.base + (taxableIncome - prevUpTo) * s.rate;
            break;
        }
        prevUpTo = s.upTo;
    }
    return Math.round(tax);
};

export const computeSlabTax = (taxableIncome, regime, cfg = null) => {
    const tax = computeSlabTaxBeforeRebate(taxableIncome, regime, cfg);
    // 87A rebate — applies only if taxable income is at-or-below the rebate limit.
    const rebateLimit = cfg?.rebate87ALimit?.[regime] ?? REBATE_87A_LIMIT[regime] ?? 0;
    if (taxableIncome <= rebateLimit) return 0;
    // §87A marginal relief (New regime, FY2025-26): just above the ₹12L rebate limit the
    // tax payable is capped to the income earned above the limit, so a ₹1 raise past ₹12L
    // never triggers a ₹60k+ cliff. Old regime's ₹5L rebate has no such relief.
    if (regime === 'New') return Math.min(tax, Math.round(taxableIncome - rebateLimit));
    return tax;
};

/**
 * Surcharge after marginal relief. When income just crosses a surcharge threshold
 * (₹50L / ₹1Cr / ₹2Cr / ₹5Cr), the incremental (tax + surcharge) may not exceed the
 * income earned above that threshold plus the tax+surcharge payable exactly at it.
 */
const surchargeWithMarginalRelief = (taxableIncome, baseTax, regime, cfg = null) => {
    const rate = surchargeRate(taxableIncome, regime, cfg);
    if (rate <= 0) return 0;
    let surcharge = baseTax * rate;

    const bands = cfg?.surchargeBands?.[regime]
        ?? (regime === "Old" ? SURCHARGE_BANDS_OLD : SURCHARGE_BANDS_NEW);
    // Threshold just crossed = highest band boundary strictly below this income.
    let threshold = 0;
    for (const b of bands) if (b.upTo !== null && b.upTo < taxableIncome) threshold = b.upTo;

    if (threshold > 0) {
        const taxAtThreshold       = computeSlabTax(threshold, regime, cfg);
        const surchargeAtThreshold = taxAtThreshold * surchargeRate(threshold, regime, cfg);
        const totalAtThreshold     = taxAtThreshold + surchargeAtThreshold;
        const excessIncome         = taxableIncome - threshold;
        if ((baseTax + surcharge) - totalAtThreshold > excessIncome) {
            surcharge = Math.max(0, totalAtThreshold + excessIncome - baseTax);
        }
    }
    return Math.round(surcharge);
};

/**
 * Full annual tax breakdown: base + surcharge + cess + total.
 * Used by Annual Computation, Regime Comparison, and bulk-summary endpoints.
 * `taxBeforeRebate` / `rebate87A` are surfaced for Form 16 line-item display.
 */
export const computeAnnualTaxBreakdown = (taxableIncome, regime, cfg = null) => {
    const taxBeforeRebate = computeSlabTaxBeforeRebate(taxableIncome, regime, cfg);
    const baseTax   = computeSlabTax(taxableIncome, regime, cfg);
    const rebate87A = Math.max(0, taxBeforeRebate - baseTax);
    const surcharge = surchargeWithMarginalRelief(taxableIncome, baseTax, regime, cfg);
    const cessRate  = cfg?.cessRate ?? CESS_RATE;
    const cess      = Math.round((baseTax + surcharge) * cessRate);
    return {
        taxBeforeRebate,
        rebate87A,
        baseTax,
        surcharge,
        cess,
        totalTax: baseTax + surcharge + cess,
    };
};

/**
 * Monthly TDS instalment. Pure formula:
 *   1. Determine annual taxable salary. Two modes:
 *      - Naive annualisation (default): monthlyGross × 12 + one-time taxable amounts.
 *      - YTD projection: caller supplies `projectedAnnualGross` (Σ past actual gross +
 *        current actual + contracted × future months). This is the Zoho/greytHR method.
 *   2. Subtract standard deduction + approved Chapter VI-A deductions.
 *   3. Run the SAME annual breakdown the reports use — base + surcharge + cess —
 *      so the monthly instalment stays in lockstep with the annual computation
 *      (previously surcharge was skipped monthly, causing a large March correction
 *      for high earners).
 *   4. §206AA — if the employee has no valid PAN, TDS is the HIGHER of the normal
 *      computation or a flat 20% of taxable income.
 *   5. Spread the balance liability over the remaining months:
 *      monthlyTDS = max(0, annualTax − ytdTDS) ÷ remainingMonths.
 *      With defaults (ytdTDS=0, remainingMonths=12) this is the plain annualTax ÷ 12.
 *
 * Kept here so payroll TDS and report-side computations share the exact same math.
 *
 * @param {number}  [projectedAnnualGross] – if provided, used instead of monthlyGross×12 (YTD projection mode)
 * @param {number}  [ytdTDS]               – TDS already deducted earlier this FY (subtracted before spreading)
 * @param {number}  [remainingMonths]      – months left in FY incl. current (TDS divisor); default 12
 * @returns {{ tds: number, surcharge: number, pan206aaApplied: boolean }} monthly figures.
 */
export const SEC_206AA_RATE = 0.20;

export const computeMonthlyTDS = ({
    monthlyGross,
    regime,
    approvedDeductions = 0,
    additionalTaxableIncome = 0,
    panValid = true,
    taxCfg = null,
    projectedAnnualGross = null,
    ytdTDS = 0,
    remainingMonths = 12,
}) => {
    if (!monthlyGross) return { tds: 0, surcharge: 0, pan206aaApplied: false };

    const annualGross = (projectedAnnualGross != null ? projectedAnnualGross : monthlyGross * 12) + additionalTaxableIncome;
    const stdDed      = taxCfg?.standardDeduction?.[regime] ?? STANDARD_DEDUCTION[regime] ?? STANDARD_DEDUCTION.New;
    const taxable     = Math.max(0, annualGross - stdDed - approvedDeductions);

    const { totalTax, surcharge } = computeAnnualTaxBreakdown(taxable, regime, taxCfg);
    let annualTax = totalTax;
    let pan206aaApplied = false;

    // §206AA — no valid PAN → deduct at the higher of the normal rate or 20% flat.
    if (!panValid) {
        const rate206aa = taxCfg?.sec206AARate ?? SEC_206AA_RATE;
        const flat206aa = Math.round(taxable * rate206aa);
        if (flat206aa > annualTax) {
            annualTax = flat206aa;
            pan206aaApplied = true;
        }
    }

    // Spread the outstanding liability over the remaining months (YTD true-up). With the
    // defaults this collapses to annualTax ÷ 12, matching the previous naive behaviour.
    const divisor    = remainingMonths > 0 ? remainingMonths : 12;
    const balanceTax = Math.max(0, annualTax - (ytdTDS || 0));

    return {
        tds:             Math.round(balanceTax / divisor),
        surcharge:       Math.round(surcharge / 12),
        pan206aaApplied,
    };
};

/**
 * Returns the step-by-step annual tax computation for display on salary slips and
 * the employee declaration page. Same math as computeMonthlyTDS — no duplication.
 *
 * @returns {{
 *   regime, annualGross, standardDeduction, approvedDeductions, taxableIncome,
 *   baseTax, surcharge, cess, annualTax, monthlyTDS, pan206aaApplied,
 *   declarationBreakdown: [{section, subCategory, approvedAmount}]
 * }}
 */
export const computeTDSBreakdown = ({
    monthlyGross,
    regime,
    approvedDeductions = 0,
    additionalTaxableIncome = 0,
    panValid = true,
    taxCfg = null,
    declarationItems = [],  // TaxDeclaration.declarations array for per-section display
    projectedAnnualGross = null,
    ytdTDS = 0,
    remainingMonths = 12,
}) => {
    if (!monthlyGross) return null;

    const annualGross     = Math.round((projectedAnnualGross != null ? projectedAnnualGross : monthlyGross * 12) + additionalTaxableIncome);
    const stdDed          = taxCfg?.standardDeduction?.[regime] ?? STANDARD_DEDUCTION[regime] ?? STANDARD_DEDUCTION.New;
    const taxableIncome   = Math.max(0, annualGross - stdDed - approvedDeductions);
    const { baseTax, surcharge, cess, totalTax } = computeAnnualTaxBreakdown(taxableIncome, regime, taxCfg);
    let annualTax = totalTax;
    let pan206aaApplied = false;
    if (!panValid) {
        const rate206aa = taxCfg?.sec206AARate ?? SEC_206AA_RATE;
        const flat206aa = Math.round(taxableIncome * rate206aa);
        if (flat206aa > annualTax) { annualTax = flat206aa; pan206aaApplied = true; }
    }

    const divisor    = remainingMonths > 0 ? remainingMonths : 12;
    const balanceTax = Math.max(0, annualTax - (ytdTDS || 0));

    return {
        regime,
        annualGross,
        standardDeduction: stdDed,
        approvedDeductions,
        taxableIncome,
        baseTax,
        surcharge,
        cess,
        annualTax,
        monthlyTDS: Math.round(balanceTax / divisor),
        // Projection context (YTD true-up) — surfaced on slips / declaration UI.
        projectedAnnualGross: projectedAnnualGross != null ? Math.round(projectedAnnualGross) : null,
        ytdTDS: Math.round(ytdTDS || 0),
        remainingMonths: divisor,
        pan206aaApplied,
        declarationBreakdown: (declarationItems || [])
            .filter(i => (i.approvedAmount || 0) > 0)
            .map(i => ({ section: i.section, subCategory: i.subCategory, approvedAmount: i.approvedAmount || 0 })),
    };
};
