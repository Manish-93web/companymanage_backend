import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose'
import {
    SALARY_SET_TYPES,
    SALARY_SET_CALC_TYPES,
    SALARY_SET_TAXABILITY,
    SALARY_SET_CATEGORIES,
    SALARY_SET_BASE_TYPES
} from '../config/enums.js'

const SalarySetSchema = new Schema({
    name: {
        type: String,
        required: true,
        trim: true
    },
    type: {
        type: String,
        required: true,
        enum: SALARY_SET_TYPES,
        default: "Earning"
    },
    calcType: {
        type: String,
        enum: SALARY_SET_CALC_TYPES,
        required: true,
        default: "Flat"
    },
    baseComponents: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'SalarySet'
    }],
    // For calcType 'Percentage' only: what the percentage is taken OF.
    //   'Components'  → the summed Flat earnings, or `baseComponents` when set. The default,
    //                   so every component that existed before this field keeps behaving
    //                   exactly as it did.
    //   'TotalSalary' → the Total Salary entered on the employee's Salary record. The engine
    //                   reads that from `options.totalSalary`; a component set to
    //                   'TotalSalary' priced with no total available resolves to 0, so every
    //                   engine call site has to pass it (see utils/salaryEngine.js).
    // Meaningless for Flat (user-entered rupees) and Formula (drives itself off
    // formulaConfig.percentage + baseComponents), and ignored there.
    baseType: {
        type: String,
        enum: SALARY_SET_BASE_TYPES,
        default: 'Components'
    },
    // The component that ABSORBS the remainder when a structure is solved backwards from a
    // target CTC (services/CtcBreakup.service.js). "Special Allowance = whatever is left of
    // the CTC after Basic, HRA and the employer's PF/ESI" is the ordinary Indian structure,
    // and it is the one thing the solve cannot infer: it picks the flat earning that the most
    // other components are computed FROM, which is right when Basic is flat and wrong the
    // moment the structure is built out of '% of Total Salary' components — nothing then
    // references any flat earning, every candidate ties at zero, and the residual lands in
    // whichever allowance sorts first alphabetically.
    //
    // Only meaningful on a Flat Earning (nothing else can absorb a remainder) and only for
    // the CTC solve — monthly payroll never reads it, because by then the amount is stored.
    // At most one per org should carry it; the solve takes the first and falls back to the
    // old reference-count heuristic when none does, so existing orgs are unaffected.
    isBalancingComponent: {
        type: Boolean,
        default: false
    },
    // Held at its current amount when a salary is revised. Children Education / Hostel
    // Allowance and similar are benefit CEILINGS fixed by policy (and often by the tax
    // exemption they sit under) — not merit pay — so a 20% raise must not carry them from
    // ₹6,000 to ₹7,215. The raise still TARGETS the whole package: an excluded component
    // counts toward both the old and the new total, so the increase it does not absorb is
    // redistributed across the components that do, and the revision still lands exactly on
    // the requested CTC.
    //
    // Only meaningful on an Earning, and only for revisions — monthly payroll never reads it.
    excludeFromHike: {
        type: Boolean,
        default: false
    },
    // Employer-side statutory the component subtracts from its base, so a balancing allowance
    // can be "whatever is left of the CTC after Basic, HRA and what the employer pays on top".
    //
    // The AMOUNTS are never stored here and never typed by HR — they come from
    // utils/statutoryEngine.js against the org's StatutoryConfig and the employee's own
    // pfContributionBasis / esiManualExempt. A hardcoded "minus 1800" is right only for an
    // employee at the PF ceiling on Flat basis; someone on 'Actual' contributes 12% of their
    // Basic, and ESI depends on gross and stops entirely above the coverage ceiling. So HR
    // ticks WHICH statutory lines come out, and the engine decides how much.
    //
    // Meaningful only on a Formula component (the one calc type with a base to subtract from).
    subtractStatutory: {
        employerPF:  { type: Boolean, default: false },
        employerESI: { type: Boolean, default: false }
    },
    formulaConfig: {
        percentage: { type: Number, default: null },
        maxLimit: { type: Number, default: null },
        minLimit: { type: Number, default: null },
        includeIncentive: { type: Boolean, default: false },
        roundUp: { type: Boolean, default: false },
        condition: {
            field: { type: String, enum: ['GrossSalary', 'None'], default: 'None' },
            operator: { type: String, enum: ['<', '<=', '>', '>=', '==', '!='], default: '<' },
            value: { type: Number, default: 0 }
        },
        subtractComponents: [{
            type: mongoose.Schema.Types.ObjectId,
            ref: 'SalarySet'
        }]
    },
    defaultValue: {
        type: Number,
        default: null
    },
    description: {
        type: String,
        default: ""
    },
    isActive: {
        type: Boolean,
        default: true
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization'
    },
    isSystemDefault: {
        type: Boolean,
        default: false
    },

    // ─── Tax classification (drives TDS calc) ────────────────────────────────────
    taxability: {
        type: String,
        enum: SALARY_SET_TAXABILITY,
        default: 'Taxable'
    },
    taxSection: { type: String, default: '' },          // e.g. "10(13A)" for HRA
    taxExemptionLimit: { type: Number, default: null }, // annual cap for partially-taxable items

    // ─── Statutory base inclusion (drives PF/ESI/Gratuity calc) ──────────────────
    includeInPFBase: { type: Boolean, default: false },        // typically only Basic + DA
    includeInESIBase: { type: Boolean, default: false },       // most earnings except one-offs
    includeInGratuityBase: { type: Boolean, default: false },  // strictly Basic + DA
    includeInBonusBase: { type: Boolean, default: false },     // per Bonus Act — Basic + DA

    // ─── Semantic grouping (for payslip ordering + reports) ──────────────────────
    category: {
        type: String,
        enum: SALARY_SET_CATEGORIES,
        default: 'Other'
    }
}, { timestamps: true })

export const SalarySet = tenantModel('SalarySet', SalarySetSchema)

