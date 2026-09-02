import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";
const { Schema } = mongoose;

const TransferHistorySchema = new Schema({
    employee: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
        required: true
    },
    fromOrganizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true
    },
    toOrganizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true
    },
    fromDepartment: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Department",
        default: null
    },
    toDepartment: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Department",
        default: null
    },
    fromDesignation: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Designation",
        default: null
    },
    toDesignation: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Designation",
        default: null
    },
    fromJobGrade: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "JobGrade",
        default: null
    },
    toJobGrade: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "JobGrade",
        default: null
    },
    // Denormalized path strings for audit-trail stability (survive rename/delete)
    // Format: "Parent Dept / Sub Dept" or just "Parent Dept" if no hierarchy
    fromDepartmentPath:  { type: String, default: "" },
    toDepartmentPath:    { type: String, default: "" },
    fromDesignationPath: { type: String, default: "" },
    toDesignationPath:   { type: String, default: "" },
    fromJobGradeName:    { type: String, default: "" },
    toJobGradeName:      { type: String, default: "" },
    fromEmpCode: {
        type: String,
        default: null
    },
    toEmpCode: {
        type: String,
        default: null
    },
    // Date + Time when transfer was executed
    transferDate: {
        type: Date,
        required: true
    },
    // Date from which transfer takes effect (for salary pro-rata)
    effectiveDate: {
        type: Date,
        required: true
    },
    // Who performed the transfer
    transferredBy: {
        type: mongoose.Schema.Types.ObjectId,
        required: true
    },
    transferredByType: {
        type: String,
        enum: ["Admin", "HumanResources"],
        required: true
    },
    transferredByName: {
        type: String,
        default: ""
    },
    transferredByDesignation: {
        type: String,
        default: ""
    },
    // Actions chosen during transfer (for audit trail)
    salaryAction: {
        type: String,
        enum: ["clone", "manual"],
        required: true
    },
    pendingLeaveAction: {
        type: String,
        enum: ["move", "keep", "reject", "none"],
        default: "none"
    },
    reportingManagerAction: {
        type: String,
        enum: ["keep", "clear", "set"],
        required: true
    },
    // Cross-org audit: true if the transfer's final reportingManagerIDs include at least
    // one manager whose organizationID sits OUTSIDE the target org + ancestors scope
    // (i.e. a sibling or descendant manager allowed only because the target org's
    // allowCrossOrgManagers policy resolved to true, or because the employee's role is HR).
    crossOrgManagerKept: {
        type: Boolean,
        default: false
    },
    crossOrgManagerIDs: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee"
    }],
    reason: {
        type: String,
        default: ""
    },
    remarks: {
        type: String,
        default: ""
    },
    // 'Deputation' and 'Repatriation' were removed 2026-08-05 (docs/DEPUTATION.md §4.2).
    // They were decorative: no code path could ever produce them, because a deputation
    // does not replace the primary assignment and so is never a TransferHistory row at
    // all. It is a `Deputation` document with an `EmployeeMovement` ledger row. Leaving
    // the values in the enum invited exactly the wrong model of what a deputation is.
    transferType: {
        type: String,
        enum: ["Lateral", "Promotion", "Demotion"],
        default: "Lateral"
    },
    // Row in the shared movement ledger (§4.2). Backfilled for existing transfers by
    // `migrations/backfill-movement-ledger.js`; written alongside new transfers from
    // Phase 3. The ledger is derived — this record stays the source of truth.
    movementID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "EmployeeMovement",
        default: null
    },
    previousSalarySnapshot: {
        type: Number,
        default: 0
    },
    status: {
        type: String,
        enum: ["Completed", "Reversed"],
        default: "Completed"
    },
    reversedBy: {
        type: mongoose.Schema.Types.ObjectId,
        default: null
    },
    reversedByType: {
        type: String,
        enum: ["Admin", "HumanResources"],
        default: null
    },
    reversedAt: {
        type: Date,
        default: null
    },
    reversalReason: {
        type: String,
        default: ""
    }
}, { timestamps: true });

// All transfers for a given employee (chronological, newest first)
TransferHistorySchema.index({ employee: 1, transferDate: -1 });
// All transfers FROM an org (for HR reports)
TransferHistorySchema.index({ fromOrganizationID: 1, transferDate: -1 });
// All transfers TO an org (for HR reports)
TransferHistorySchema.index({ toOrganizationID: 1, transferDate: -1 });
// Effective date lookup for salary pro-rata calculation
TransferHistorySchema.index({ employee: 1, effectiveDate: -1 });

export const TransferHistory = tenantModel("TransferHistory", TransferHistorySchema);
