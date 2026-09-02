import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";

const PTSlabSchema = new mongoose.Schema({
    from:      { type: Number, required: true },
    to:        { type: Number, default: null }, // null = no upper limit
    monthlyPT: { type: Number, required: true },
    febExtra:  { type: Number, default: 0 }     // extra PT in February (e.g. Maharashtra ₹200→₹300)
}, { _id: false });

const StatutoryConfigSchema = new mongoose.Schema({
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true,
        unique: true
    },

    // ── Provident Fund (PF / EPF) ──────────────────────────────────────────────
    pfEnabled:            { type: Boolean, default: false },
    pfEmployeePercent:    { type: Number,  default: 12 },      // 12% statutory
    pfEmployerPercent:    { type: Number,  default: 12 },      // 12% employer (3.67% EPF + 8.33% EPS)
    // Section 6, EPF Act — BIFR-declared sick units, brick/jute/beedi/gaur-gum/coir(non-power)
    // industries, and establishments whose accumulated losses exceed net worth contribute at
    // 10% instead of 12%. 'Reduced' is a labelled category (not just a retyped percent) so the
    // reason is on record for audits; picking it auto-fills the two percents above to 10 but
    // they stay independently editable. Doesn't change the EPS/EPF split math — EPS is still
    // 8.33% of wages capped at pfEPSWageCeiling, EPF absorbs whatever remains of the employer share.
    pfRateCategory:       { type: String, enum: ['Standard', 'Reduced'], default: 'Standard' },
    pfReducedRateReason: {
        type: String,
        enum: ['', 'BIFR Sick Unit', 'Brick Industry', 'Jute Industry', 'Beedi Industry',
               'Coir Industry (Non-Power)', 'Gaur Gum Industry', 'Net Worth Eroded', 'Other'],
        default: ''
    },
    // Advisory only — PF coverage is "sticky" in law (once covered, stays covered even if
    // headcount later drops), so this never blocks pfEnabled. It just drives a warning on the
    // config screen when an admin enables PF below this headcount (voluntary coverage) or when
    // the org has crossed it while PF is still off. Kept configurable since some notifications
    // extend applicability to smaller establishments in specific sectors.
    pfMinEmployeeThreshold: { type: Number, default: 20 },
    pfEPSPercent:         { type: Number,  default: 8.33 },    // A/c 10 EPS (pension) share of the employer 12%
    pfEPSWageCeiling:     { type: Number,  default: 15000 },   // EPS capped at ₹15,000 wages → max ₹1,250/month
    pfAdminChargesMin:    { type: Number,  default: 500 },     // A/c 2 admin min ₹500/establishment/month (A5, report layer)
    pfAdminCharges:       { type: Number,  default: 0.5 },     // Admin charges on employer side
    pfEDLI:               { type: Number,  default: 0.5 },     // EDLI insurance on employer side
    pfWageCeiling:        { type: Number,  default: 15000 },   // ₹15,000 — PF computed on min(basic, ceiling)
    // true  → contribute on min(PF wages, pfWageCeiling) — what most establishments do
    // false → contribute on FULL PF wages (no cap). Per-employee override lives on
    //         Employee.pfContributionBasis. EPS stays capped at its own ceiling either way.
    pfRestrictToCeiling:  { type: Boolean, default: true },
    // true  → contribute exactly pfWageCeiling * rate for EVERYONE, even if actual PF wages
    //         are below the ceiling (treats the ceiling as a floor too, not just a cap).
    //         NOT standard EPFO practice — most establishments should leave this false.
    //         Only takes effect when pfRestrictToCeiling is also true. Per-employee override
    //         lives on Employee.pfContributionBasis === 'Flat'.
    pfFlatAtCeiling:      { type: Boolean, default: false },
    // Employer-side mirrors of pfRestrictToCeiling/pfFlatAtCeiling, decoupled from the employee
    // side so an org can run e.g. "employee actual, employer capped". null (the default) means
    // "same as the employee-side setting above" — existing orgs get identical behaviour with
    // zero config changes. Per-employee override lives on Employee.pfEmployerContributionBasis.
    pfEmployerRestrictToCeiling: { type: Boolean, default: null },
    pfEmployerFlatAtCeiling:     { type: Boolean, default: null },
    pfApplyOnComponents:  { type: [String], default: ['Basic', 'DA'] }, // legacy keyword fallback; the
                                                                       // authority is SalarySet.includeInPFBase

    // ── Employees' State Insurance (ESI) ──────────────────────────────────────
    esiEnabled:           { type: Boolean, default: false },
    esiEmployeePercent:   { type: Number,  default: 0.75 },    // 0.75% employee contribution
    esiEmployerPercent:   { type: Number,  default: 3.25 },    // 3.25% employer contribution
    esiWageCeiling:       { type: Number,  default: 21000 },   // Auto-exempt if gross > ceiling
    // Advisory only, same rationale as pfMinEmployeeThreshold above — ESI coverage is sticky
    // in law, so this drives a config-screen warning rather than gating esiEnabled.
    esiMinEmployeeThreshold: { type: Number, default: 10 },

    // ── Professional Tax (PT) ─────────────────────────────────────────────────
    ptEnabled: { type: Boolean, default: false },
    ptState: {
        type: String,
        enum: [
            'Andhra Pradesh', 'Assam', 'Gujarat', 'Karnataka', 'Kerala',
            'Madhya Pradesh', 'Maharashtra', 'Manipur', 'Meghalaya', 'Mizoram',
            'Nagaland', 'Odisha', 'Punjab', 'Sikkim', 'Tamil Nadu', 'Telangana',
            'Tripura', 'West Bengal', 'None'
        ],
        default: 'None'
    },
    ptSlabs: [PTSlabSchema], // monthly gross → monthly PT; auto-populated from state
    ptAnnualCap: { type: Number, default: 2500 }, // Constitutional max PT ₹2,500/employee/FY (A9)

    // ── Labour Welfare Fund (LWF) — fixed ₹ amount at a state-specific frequency (A10) ──
    lwfEnabled:         { type: Boolean, default: false },
    lwfState:           { type: String,  default: 'None' },
    lwfEmployeeAmount:  { type: Number,  default: 0 },   // fixed ₹ per contribution (not a %)
    lwfEmployerAmount:  { type: Number,  default: 0 },
    lwfFrequency:       { type: String, enum: ['Monthly', 'HalfYearly', 'Annual'], default: 'HalfYearly' },
    lwfDeductionMonths: { type: [Number], default: [6, 12] }, // calendar months to deduct (ignored when Monthly)
    // 'Flat' = full lwfEmployeeAmount/lwfEmployerAmount every due month regardless of attendance
    // (legacy/default behaviour). 'Actual' = prorated by the same attendance factor used for
    // Basic/HRA, so a partial-attendance month deducts a proportional ₹ amount. Shared by both
    // the employee and employer side (no asymmetric split like PF's ceiling/flat/actual).
    lwfProrationMode:   { type: String, enum: ['Flat', 'Actual'], default: 'Flat' },

    // ── Gratuity (Payment of Gratuity Act, 1972) ──────────────────────────────
    // Previously hardcoded identically in two places (Gratuity Register report +
    // Full & Final Settlement) that had silently drifted apart — see utils/gratuityEngine.js,
    // now the single source both read from.
    gratuityEnabled: { type: Boolean, default: true }, // most establishments (10+ employees) are covered by law
    // Standard Act rule: 5 years. Exists as a field (not just a constant) because some
    // states/establishment types vary it — kept a plain number rather than re-deriving it.
    gratuityEligibilityYears: { type: Number, default: 5 },
    // The "240 days worked in the final qualifying year" rule that lets service round up to the
    // next eligibility year early (Act default 240; below-ground mine work uses 190).
    gratuityEligibilityDaysInFinalYear: { type: Number, default: 240 },
    // Statutory tax-exemption ceiling — ₹20,00,000 since the Payment of Gratuity (Amendment)
    // Act, 2018. An org can pay more, but only this much is exempt; kept configurable since the
    // government has raised it before and will again.
    gratuityCap: { type: Number, default: 2000000 },

    // ── Leave Encashment (Sec 10(10AA)) ───────────────────────────────────────
    // Tax-exemption ceiling on leave encashment paid at separation — ₹25,00,000 per CBDT
    // notification effective 1-Apr-2023. Kept configurable since the government has raised
    // it before. Used only by Full & Final Settlement's estimated-TDS computation
    // (utils/ffsEngine.js) — the encashment AMOUNT itself is unaffected by this field.
    leaveEncashmentExemptionLimit: { type: Number, default: 2500000 },

    // ── TDS / Income Tax ──────────────────────────────────────────────────────
    tdsEnabled: { type: Boolean, default: false },
    taxRegime: {
        type: String,
        enum: ['New', 'Old'],
        default: 'New'
    },
    // TDS calculation method:
    //   'YTD'        → annual projection with year-to-date true-up (Zoho/greytHR-style; default)
    //   'Annualized' → legacy naive: this month's pro-rated gross × 12
    tdsProjectionMethod: {
        type: String,
        enum: ['YTD', 'Annualized'],
        default: 'YTD'
    },

    // ── Establishment registration IDs (for statutory return/report headers) ──
    // These identify the establishment on the EPFO/ESIC/state-PT/LWF portals.
    // Stored per-org here (alongside PAN/TAN/CIN on Organization) so every
    // generated return (ECR, ESI MC, PT/LWF challans, Forms 3A/6A/12A/7) can
    // stamp the correct code in its header without manual entry each time.
    pfEstablishmentCode:   { type: String, default: '' }, // EPFO establishment ID e.g. MHBAN0012345000
    pfExtensionCode:       { type: String, default: '' }, // EPFO extension/sub-code (blank if none)
    esiEmployerCode:       { type: String, default: '' }, // ESIC 17-digit employer code
    ptRegistrationNumberEC:{ type: String, default: '' }, // PT Enrollment Certificate (PTEC — employer's own PT)
    ptRegistrationNumberRC:{ type: String, default: '' }, // PT Registration Certificate (PTRC — deducted-from-employees)
    lwfRegistrationNumber: { type: String, default: '' }, // Labour Welfare Fund establishment/registration no.
    signatory: {
        name:        { type: String, default: '' }, // Authorised signatory printed on forms/challans
        designation: { type: String, default: '' },
        place:       { type: String, default: '' },
    },

    // ── Tax Declaration Window ────────────────────────────────────────────────
    // Controls when employees can submit/edit declarations and upload proofs.
    // If openDate is null, the window is always open (legacy behavior).
    taxDeclarationWindow: {
        openDate:       { type: Date, default: null },   // Declaration submission opens
        closeDate:      { type: Date, default: null },   // Declaration submission closes
        proofOpenDate:  { type: Date, default: null },   // Proof upload opens
        proofCloseDate: { type: Date, default: null },   // Proof upload closes (typically end of Jan)
        allowLateEdit:  { type: Boolean, default: false } // HR override: allow edits after closeDate
    }
}, { timestamps: true });

// ─── Built-in PT slabs per Indian state (FY 2024-25) ─────────────────────────
StatutoryConfigSchema.statics.getDefaultPTSlabs = function (state) {
    const slabs = {
        'Maharashtra': [
            { from: 0,     to: 7500,  monthlyPT: 0 },
            { from: 7501,  to: 10000, monthlyPT: 175 },
            // ₹200 × 11 months + ₹300 in February = ₹2,500/yr (febExtra applies to the top slab).
            { from: 10001, to: null,  monthlyPT: 200, febExtra: 100 },
        ],
        'Karnataka': [
            { from: 0,     to: 15000, monthlyPT: 0 },
            { from: 15001, to: null,  monthlyPT: 200 },
        ],
        'Tamil Nadu': [
            { from: 0,     to: 3500,  monthlyPT: 0 },
            { from: 3501,  to: 5000,  monthlyPT: 22.5 },
            { from: 5001,  to: 7500,  monthlyPT: 52.5 },
            { from: 7501,  to: 10000, monthlyPT: 115 },
            { from: 10001, to: 12500, monthlyPT: 125 },
            { from: 12501, to: null,  monthlyPT: 208 },
        ],
        'West Bengal': [
            { from: 0,     to: 10000, monthlyPT: 0 },
            { from: 10001, to: 15000, monthlyPT: 110 },
            { from: 15001, to: 25000, monthlyPT: 130 },
            { from: 25001, to: 40000, monthlyPT: 150 },
            { from: 40001, to: null,  monthlyPT: 200 },
        ],
        'Andhra Pradesh': [
            { from: 0,     to: 15000, monthlyPT: 0 },
            { from: 15001, to: 20000, monthlyPT: 150 },
            { from: 20001, to: null,  monthlyPT: 200 },
        ],
        'Telangana': [
            { from: 0,     to: 15000, monthlyPT: 0 },
            { from: 15001, to: 20000, monthlyPT: 150 },
            { from: 20001, to: null,  monthlyPT: 200 },
        ],
        'Gujarat': [
            { from: 0,     to: 5999,  monthlyPT: 0 },
            { from: 6000,  to: 8999,  monthlyPT: 80 },
            { from: 9000,  to: 11999, monthlyPT: 150 },
            { from: 12000, to: null,  monthlyPT: 200 },
        ],
        'Madhya Pradesh': [
            { from: 0,     to: 18750, monthlyPT: 0 },
            { from: 18751, to: null,  monthlyPT: 208 },
        ],
        'Kerala': [
            { from: 0,     to: 2000,  monthlyPT: 0 },
            { from: 2001,  to: 3000,  monthlyPT: 20 },
            { from: 3001,  to: 5000,  monthlyPT: 30 },
            { from: 5001,  to: 7500,  monthlyPT: 50 },
            { from: 7501,  to: 10000, monthlyPT: 75 },
            { from: 10001, to: 12500, monthlyPT: 100 },
            { from: 12501, to: 15000, monthlyPT: 125 },
            { from: 15001, to: 20000, monthlyPT: 166 },
            { from: 20001, to: null,  monthlyPT: 208 },
        ],
        'Odisha': [
            { from: 0,     to: 5000,  monthlyPT: 0 },
            { from: 5001,  to: 6000,  monthlyPT: 30 },
            { from: 6001,  to: 8000,  monthlyPT: 50 },
            { from: 8001,  to: 10000, monthlyPT: 75 },
            { from: 10001, to: 15000, monthlyPT: 100 },
            { from: 15001, to: 20000, monthlyPT: 150 },
            { from: 20001, to: null,  monthlyPT: 200 },
        ],
        'Punjab': [
            { from: 0,     to: 7500, monthlyPT: 0 },
            { from: 7501,  to: null, monthlyPT: 200 },
        ],
        'Assam': [
            { from: 0,     to: 10000, monthlyPT: 0 },
            { from: 10001, to: null,  monthlyPT: 208 },
        ],
        'Manipur': [
            { from: 0,     to: 5000,  monthlyPT: 0 },
            { from: 5001,  to: 10000, monthlyPT: 76 },
            { from: 10001, to: null,  monthlyPT: 208 },
        ],
        'Sikkim': [
            { from: 0,     to: 20000, monthlyPT: 0 },
            { from: 20001, to: 30000, monthlyPT: 125 },
            { from: 30001, to: 40000, monthlyPT: 150 },
            { from: 40001, to: null,  monthlyPT: 200 },
        ],
    };
    return slabs[state] || [];
};

// ─── Built-in state-wise LWF (fixed ₹ + frequency) ───────────────────────────
// ⚠️ VERIFY amounts + frequency against latest state notifications before enabling —
// LWF rates are revised periodically. Fully config-driven, so corrections are data edits.
StatutoryConfigSchema.statics.getDefaultLWF = function (state) {
    const H = [6, 12], A = [12], M = [];
    const lwf = {
        'Maharashtra':    { lwfEmployeeAmount: 25,   lwfEmployerAmount: 75,  lwfFrequency: 'HalfYearly', lwfDeductionMonths: H },
        'Karnataka':      { lwfEmployeeAmount: 20,   lwfEmployerAmount: 40,  lwfFrequency: 'Annual',     lwfDeductionMonths: A },
        'Tamil Nadu':     { lwfEmployeeAmount: 20,   lwfEmployerAmount: 40,  lwfFrequency: 'Annual',     lwfDeductionMonths: A },
        'Gujarat':        { lwfEmployeeAmount: 6,    lwfEmployerAmount: 12,  lwfFrequency: 'HalfYearly', lwfDeductionMonths: H },
        'West Bengal':    { lwfEmployeeAmount: 3,    lwfEmployerAmount: 15,  lwfFrequency: 'HalfYearly', lwfDeductionMonths: H },
        'Delhi':          { lwfEmployeeAmount: 0.75, lwfEmployerAmount: 2.25, lwfFrequency: 'HalfYearly', lwfDeductionMonths: H },
        'Andhra Pradesh': { lwfEmployeeAmount: 30,   lwfEmployerAmount: 70,  lwfFrequency: 'Annual',     lwfDeductionMonths: A },
        'Telangana':      { lwfEmployeeAmount: 2,    lwfEmployerAmount: 5,   lwfFrequency: 'Annual',     lwfDeductionMonths: A },
        'Kerala':         { lwfEmployeeAmount: 50,   lwfEmployerAmount: 50,  lwfFrequency: 'Monthly',    lwfDeductionMonths: M },
        'Madhya Pradesh': { lwfEmployeeAmount: 10,   lwfEmployerAmount: 30,  lwfFrequency: 'HalfYearly', lwfDeductionMonths: H },
        'Chhattisgarh':   { lwfEmployeeAmount: 15,   lwfEmployerAmount: 45,  lwfFrequency: 'HalfYearly', lwfDeductionMonths: H },
        'Haryana':        { lwfEmployeeAmount: 31,   lwfEmployerAmount: 62,  lwfFrequency: 'Monthly',    lwfDeductionMonths: M },
        'Punjab':         { lwfEmployeeAmount: 5,    lwfEmployerAmount: 20,  lwfFrequency: 'Monthly',    lwfDeductionMonths: M },
        'Goa':            { lwfEmployeeAmount: 60,   lwfEmployerAmount: 180, lwfFrequency: 'HalfYearly', lwfDeductionMonths: H },
        'Odisha':         { lwfEmployeeAmount: 10,   lwfEmployerAmount: 20,  lwfFrequency: 'HalfYearly', lwfDeductionMonths: H },
    };
    return lwf[state] || null;
};

export const StatutoryConfig = tenantModel('StatutoryConfig', StatutoryConfigSchema);
