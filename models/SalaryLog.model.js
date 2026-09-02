import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
const { Schema } = mongoose

/**
 * SalaryLog — dedicated salary audit table.
 *
 * Every salary-touching operation writes here in addition to the general Log table.
 * This gives HR / Finance a focused, queryable history of all compensation changes
 * without sifting through unrelated audit events.
 *
 * Salary events captured:
 *   SALARY_CREATED       → new Salary record created for employee
 *   SALARY_UPDATED       → manual update to a Salary record
 *   SALARY_DELETED       → Salary record removed
 *   SALARY_CALCULATED    → SalaryCalculation run (monthly payroll)
 *   SALARY_REVISED       → SalaryCalculation manual revision / adjustment
 *   APPRAISAL_INCREMENT  → increment applied at appraisal approval
 *   BONUS_PAID           → one-time performance bonus pushed to Incentive
 */

const SalaryLogSchema = new Schema({

    // ── Organisation & Employee ────────────────────────────────────────────────
    organizationID: {
        type: Schema.Types.ObjectId,
        ref: 'Organization',
        required: true,
        index: true
    },
    employeeID: {
        type: Schema.Types.ObjectId,
        ref: 'Employee',
        required: true,
        index: true
    },

    // ── Salary record reference (nullable for calculation / bonus events) ──────
    salaryID: {
        type: Schema.Types.ObjectId,
        ref: 'Salary',
        default: null
    },

    // ── Event classification ───────────────────────────────────────────────────
    eventType: {
        type: String,
        enum: [
            'SALARY_CREATED',
            'SALARY_UPDATED',
            'SALARY_DELETED',
            'SALARY_CALCULATED',
            'SALARY_REVISED',
            'APPRAISAL_INCREMENT',
            'BONUS_PAID'
        ],
        required: true,
        index: true
    },

    // ── Trigger source ────────────────────────────────────────────────────────
    source: {
        type: String,
        enum: ['Manual', 'Appraisal', 'Calculation', 'System'],
        default: 'Manual'
    },
    sourceRef: {
        type: Schema.Types.ObjectId,
        default: null          // e.g. appraisalId, salaryCalculationId
    },
    sourceModel: {
        type: String,
        default: null          // e.g. 'Appraisal', 'SalaryCalculation'
    },

    // ── Before / After salary values ─────────────────────────────────────────
    oldBasicPay: { type: Number, default: null },
    newBasicPay: { type: Number, default: null },
    oldNetPay:   { type: Number, default: null },
    newNetPay:   { type: Number, default: null },

    // ── Increment details (APPRAISAL_INCREMENT only) ─────────────────────────
    incrementType:   { type: String, default: null },   // 'Percentage' | 'Flat' | 'None'
    incrementValue:  { type: Number, default: null },   // % or flat
    incrementAmount: { type: Number, default: null },   // actual ₹ change

    // ── Bonus details (BONUS_PAID only) ──────────────────────────────────────
    bonusAmount:     { type: Number, default: null },
    effectiveMonth:  { type: Number, min: 1, max: 12, default: null },
    effectiveYear:   { type: Number, default: null },

    // ── Actor info (snapshot at time of action) ───────────────────────────────
    performedBy:     { type: Schema.Types.ObjectId, default: null },
    performedByName: { type: String, default: null },
    role: {
        type: String,
        enum: ['Admin', 'HR', 'Owner', 'Employee', 'Manager', 'HR-Admin', 'HR-Manager', 'HR-HR', 'System'],
        default: 'System'
    },
    ipAddress:  { type: String, default: null },

    // ── Cross-reference to general Log entry ─────────────────────────────────
    logRef: {
        type: Schema.Types.ObjectId,
        ref: 'Log',
        default: null
    },

    // ── Human-readable note ───────────────────────────────────────────────────
    description: { type: String, default: '' }

}, { timestamps: true })

// ── Indexes for HR audit queries ──────────────────────────────────────────────
SalaryLogSchema.index({ organizationID: 1, createdAt: -1 })
SalaryLogSchema.index({ employeeID: 1, createdAt: -1 })
SalaryLogSchema.index({ organizationID: 1, eventType: 1, createdAt: -1 })
SalaryLogSchema.index({ organizationID: 1, employeeID: 1, createdAt: -1 })
SalaryLogSchema.index({ sourceRef: 1 })   // look up all logs for a given appraisal / calculation

export const SalaryLog = tenantModel('SalaryLog', SalaryLogSchema)
