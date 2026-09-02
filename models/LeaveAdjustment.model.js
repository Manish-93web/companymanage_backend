import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose'

// LeaveAdjustment — audit-first event log of manual balance adjustments.
// Balance is DERIVED at read time:
//   balance = openingBalance + accruedGrant + Σ adjustments − taken − encashed
//
// We never mutate `Employee.leaveBalance.balance` directly via adjustments —
// every change is a row here so HR can see who/when/why and reverse if needed.
//
// Reasons live in the Lookup collection (domain "leave.adjustment.reason") so
// admins can add new categories at runtime without code change.

const LeaveAdjustmentSchema = new Schema({
    employeeID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
        required: true,
        index: true
    },
    leaveTypeID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "LeaveType",
        required: true,
        index: true
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true,
        index: true
    },
    // Signed days. Positive = grant extra days. Negative = deduct days.
    days: {
        type: Number,
        required: true
    },
    // First day of the month this adjustment applies to. Stored as month-precision
    // for clean grouping in the leave ledger (Phase 3).
    effectiveMonth: {
        type: Date,
        required: true
    },
    // Reference to a Lookup row in domain "leave.adjustment.reason".
    // Optional — admin may use a free-text reasonNote without picking a category.
    reasonCategoryID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Lookup",
        default: null
    },
    reasonNote: {
        type: String,
        default: ""
    },
    // Reversal trail — undo is itself an adjustment with opposite sign.
    isReversal: {
        type: Boolean,
        default: false
    },
    reversalOfID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "LeaveAdjustment",
        default: null
    },
    // Audit
    adjustedBy: {
        type: mongoose.Schema.Types.ObjectId,
        required: false,
        default: null
    },
    adjustedByType: {
        type: String,
        enum: ["Admin", "HumanResources", "System"],
        default: "HumanResources"
    },
    adjustedByName: {
        type: String,
        default: ""
    },
    // For F4 bulk-import — links rows from the same upload batch for traceability/rollback
    importBatchID: {
        type: String,
        default: null,
        index: true
    }
}, { timestamps: true })

// Hot path: fetch all adjustments for one employee+leaveType (balance computation).
LeaveAdjustmentSchema.index({ employeeID: 1, leaveTypeID: 1, effectiveMonth: 1 })
// Org-wide ledger / report queries
LeaveAdjustmentSchema.index({ organizationID: 1, effectiveMonth: 1 })

export const LeaveAdjustment = tenantModel("LeaveAdjustment", LeaveAdjustmentSchema)
