// ─────────────────────────────────────────────────────────────────────────────
//  Deputation  —  standalone collection, source of truth for employee deputations
// ─────────────────────────────────────────────────────────────────────────────
//  Spec: docs/DEPUTATION.md §4.1. Replaces the embedded `Employee.deputations[]`
//  array, which stays readable but deprecated until Phase 5 drops it.
//
//  WHY A COLLECTION AND NOT AN ARRAY
//  The one question a host org actually asks — "who is deputed INTO me?" — is a full
//  Employee scan with `$elemMatch` against the embedded array, and gets slower with
//  every employee added, deputed or not. It also cannot carry an approval trail,
//  extension history, letter links or recharge lines without turning the Employee
//  document into a ledger. The `hostOrganizationID` index below is the concrete
//  reason this file exists.
//
//  READ THIS BEFORE QUERYING IT
//  Nothing outside `utils/assignmentResolver.js` may read this collection to decide
//  an organization (§15.3). One choke point is the only thing that keeps the
//  ownership matrix honest; a local `Deputation.findOne(...)` in a controller is how
//  the matrix quietly stops being true.
// ─────────────────────────────────────────────────────────────────────────────
import mongoose from 'mongoose';
import { tenantModel } from '../utils/modelRegistry.js';
import {
    DEPUTATION_STATUSES,
    DEPUTATION_OWNER_AXES,
    DEPUTATION_PAYROLL_OWNERS,
    DEPUTATION_LEAVE_APPROVAL_OWNERS,
    DEPUTATION_RECHARGE_MODES,
    DEPUTATION_ACTOR_TYPES,
} from '../config/enums.js';

const { Schema } = mongoose;

const orgRef = (extra = {}) => ({ type: Schema.Types.ObjectId, ref: 'Organization', default: null, ...extra });

const DeputationSchema = new Schema({
    employee: { type: Schema.Types.ObjectId, ref: 'Employee', required: true, index: true },

    // Snapshot of employee.organizationID at creation. The legal employer, and the org
    // statutory always follows (§7) — kept on the record so a later transfer of the
    // employee does not silently rewrite the history of this deputation.
    homeOrganizationID: orgRef({ required: true }),

    // MAY equal homeOrganizationID — that is the within-organization (dept-to-dept)
    // case (§9.8), not a special record type. Every live record migrated from the
    // embedded array is exactly this shape.
    hostOrganizationID: orgRef({ required: true }),

    // ── Host-side assignment (null = keep the home value) ────────────────────────
    hostDepartmentID: { type: Schema.Types.ObjectId, ref: 'Department', default: null },
    hostDesignationID: { type: Schema.Types.ObjectId, ref: 'Designation', default: null },
    hostLocationID: { type: Schema.Types.ObjectId, ref: 'ClientLocation', default: null },
    hostShiftID: { type: Schema.Types.ObjectId, ref: 'Shift', default: null },
    hostManagerIDs: [{ type: Schema.Types.ObjectId, ref: 'Employee' }],

    // ── Ownership matrix (§3) ────────────────────────────────────────────────────
    // Which org owns each AXIS of this employee — not "which org owns the employee".
    payrollOwner: { type: String, enum: DEPUTATION_PAYROLL_OWNERS, default: 'host' },

    // Set iff payrollOwner === 'other' (§3.1). Paying is the one axis that needs no
    // presence, so a group paymaster or a third-party cost centre is a real
    // arrangement — and it is what every record in production actually does. Never
    // read this without checking the enum first: the enum is the discriminator, so
    // the nullable-FK trap that `salaryOrganizationID` created cannot come back.
    payrollOrganizationID: orgRef(),

    // Default 'both' (§13 Decided 1): the request lands in BOTH queues and either side may
    // approve. A deputation does not sever the home org's duty of care — it still holds the
    // contract, the leave balance and the statutory position — and 'both' is the union, so
    // nobody who could approve before loses the ability and neither side can block the other.
    leaveApprovalOwner: { type: String, enum: DEPUTATION_LEAVE_APPROVAL_OWNERS, default: 'both' },
    // Default `home` on purpose: the employee keeps the balance they earned.
    leavePolicyOwner: { type: String, enum: DEPUTATION_OWNER_AXES, default: 'home' },
    attendanceOwner: { type: String, enum: DEPUTATION_OWNER_AXES, default: 'host' },
    appraisalOwner: { type: String, enum: DEPUTATION_OWNER_AXES, default: 'host' },
    // Statutory is deliberately NOT here. It is derived and always the home org (§7);
    // making it settable is how you get the wrong PT slab under the wrong TAN.

    // ── Dates ────────────────────────────────────────────────────────────────────
    // Stored at UTC midnight. Every window built against them uses `Date.UTC` (§12.7).
    startDate: { type: Date, required: true },
    endDate: { type: Date, default: null },        // null = open-ended
    actualEndDate: { type: Date, default: null },  // set on repatriation; may differ from planned
    extensionHistory: [{
        previousEndDate: { type: Date, default: null },
        newEndDate: { type: Date, default: null },
        reason: { type: String, default: '' },
        extendedBy: { type: Schema.Types.ObjectId, default: null },
        extendedAt: { type: Date, default: null },
    }],

    // ── Cost & recharge (§8) — Phase 5 populates these; the shape lands now ───────
    deputationAllowance: { type: Number, default: 0 },
    allowanceComponentID: { type: Schema.Types.ObjectId, ref: 'SalarySet', default: null },
    costCenter: { type: String, default: '' },
    rechargeMode: { type: String, enum: DEPUTATION_RECHARGE_MODES, default: 'none' },
    rechargeMarginPct: { type: Number, default: 0 },
    rechargeFixedAmount: { type: Number, default: 0 },

    // ── Workflow (§6) — Phase 3 drives these; Phase 1 writes Active/Completed/Cancelled ──
    status: { type: String, enum: DEPUTATION_STATUSES, default: 'Active' },
    releaseApprovedBy: { type: Schema.Types.ObjectId, default: null },
    releaseApprovedAt: { type: Date, default: null },
    acceptedBy: { type: Schema.Types.ObjectId, default: null },
    acceptedAt: { type: Date, default: null },
    rejectedBy: { type: Schema.Types.ObjectId, default: null },
    rejectedAt: { type: Date, default: null },
    rejectionReason: { type: String, default: '' },

    // ── Linkage ──────────────────────────────────────────────────────────────────
    movementID: { type: Schema.Types.ObjectId, ref: 'EmployeeMovement', default: null },
    deputationLetterID: { type: Schema.Types.ObjectId, ref: 'GeneratedDocument', default: null },
    repatriationLetterID: { type: Schema.Types.ObjectId, ref: 'GeneratedDocument', default: null },
    convertedToTransferID: { type: Schema.Types.ObjectId, ref: 'TransferHistory', default: null },

    reason: { type: String, default: '' },
    remarks: { type: String, default: '' },
    createdBy: { type: Schema.Types.ObjectId, default: null },
    createdByType: { type: String, enum: DEPUTATION_ACTOR_TYPES, default: null },

    // Provenance for the Phase 1 migration: the `_id` of the embedded subdocument this
    // row came from. Makes the migration idempotent and lets a bad run be reversed by
    // `_id`, rather than by guessing which rows were generated.
    migratedFromEmbeddedID: { type: Schema.Types.ObjectId, default: null },

    // Provenance for the Phase 5 migration (`migrate-employee-salary-override.js`): true
    // when this row was synthesized from the deprecated `Employee.salaryOrganizationID`
    // field-level override rather than created through the normal workflow. An employee
    // has at most one such override (a single scalar field, not a list), so
    // `{ employee, migratedFromEmployeeSalaryOverride: true }` is naturally idempotent —
    // no separate unique index needed the way the embedded-array migration required one.
    migratedFromEmployeeSalaryOverride: { type: Boolean, default: false },
}, { timestamps: true });

// ── Indexes (§4.1) ───────────────────────────────────────────────────────────
DeputationSchema.index({ employee: 1, startDate: -1 });                        // an employee's history
DeputationSchema.index({ hostOrganizationID: 1, status: 1, startDate: -1 });   // "who is deputed IN to me"
DeputationSchema.index({ homeOrganizationID: 1, status: 1, startDate: -1 });   // "who is deputed OUT from me"
DeputationSchema.index({ status: 1, endDate: 1 });                             // expiry sweep cron (Phase 3)
DeputationSchema.index({ employee: 1, status: 1, startDate: 1, endDate: 1 });  // resolver hot path
// Payroll selection: `payrollScopedEmployeeIDs` filters on the owner enum, and only
// the 'other' branch touches payrollOrganizationID.
DeputationSchema.index({ payrollOwner: 1, payrollOrganizationID: 1, startDate: 1, endDate: 1 });
// Migration idempotence: one Deputation per embedded subdocument, enforced by the
// database so a re-run of the migration updates instead of duplicating.
//
// PARTIAL, not sparse — this distinction is load-bearing. A sparse index only skips
// documents where the field is MISSING, and this field defaults to `null`, so every
// deputation created through the API carries an explicit null. Under `sparse: true` the
// second such record dies on `E11000 dup key: { migratedFromEmbeddedID: null }` — i.e.
// nobody could create more than one deputation per tenant, ever. The partial filter
// indexes only rows that actually carry a migration provenance id.
DeputationSchema.index(
    { migratedFromEmbeddedID: 1 },
    { unique: true, partialFilterExpression: { migratedFromEmbeddedID: { $type: 'objectId' } } }
);

/**
 * `payrollOwner: 'other'` without an org names nobody, so payroll would resolve to
 * `null` and the employee would fall out of every salary register silently. Validate
 * rather than defaulting: guessing which org meant to pay is not this model's call.
 */
DeputationSchema.pre('validate', function (next) {
    if (this.payrollOwner === 'other' && !this.payrollOrganizationID) {
        return next(new Error("payrollOwner 'other' requires payrollOrganizationID (docs/DEPUTATION.md §3.1)."));
    }
    if (this.payrollOwner !== 'other' && this.payrollOrganizationID) {
        // Not fatal, but a stale org here is a landmine for anyone who reads the field
        // without checking the enum. Clear it so the record has one truth.
        this.payrollOrganizationID = null;
    }
    if (this.endDate && this.startDate && this.endDate < this.startDate) {
        return next(new Error('Deputation endDate cannot be before startDate.'));
    }
    next();
});

export const Deputation = tenantModel('Deputation', DeputationSchema);
