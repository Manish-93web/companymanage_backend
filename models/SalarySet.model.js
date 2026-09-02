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

