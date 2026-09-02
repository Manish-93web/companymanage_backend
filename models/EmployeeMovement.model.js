// ─────────────────────────────────────────────────────────────────────────────
//  EmployeeMovement  —  the shared ledger behind transfers AND deputations
// ─────────────────────────────────────────────────────────────────────────────
//  Spec: docs/DEPUTATION.md §2 and §4.2.
//
//  Transfer and Deputation are two types of one thing. They share a request form, an
//  approval chain, an effective-date engine, a letter trigger, an audit trail HR can
//  search, and one "my movement history" the employee reads. What they do NOT share
//  is resolution:
//
//      Transfer   → REPLACES the primary assignment.  No end date.
//      Deputation → ADDS a secondary assignment.      Has an end date.
//
//  So this is the searchable spine, and the type-specific detail stays in
//  `TransferHistory` / `Deputation`, pointed at by `detailModel` + `detailID`.
//  Collapsing the two into one record would break deputation; leaving them as two
//  unrelated modules duplicates approval, letters, pro-rata and audit four times.
//
//  THIS LEDGER IS DERIVED, NEVER AUTHORITATIVE. A row is written alongside the detail
//  record, and the detail record wins on any disagreement. Nothing may resolve an
//  organization from here — that is `utils/assignmentResolver.js` only (§15.3).
// ─────────────────────────────────────────────────────────────────────────────
import mongoose from 'mongoose';
import { tenantModel } from '../utils/modelRegistry.js';
import { MOVEMENT_TYPES, MOVEMENT_DETAIL_MODELS } from '../config/enums.js';

const { Schema } = mongoose;

const EmployeeMovementSchema = new Schema({
    employee: { type: Schema.Types.ObjectId, ref: 'Employee', required: true, index: true },
    movementType: { type: String, enum: MOVEMENT_TYPES, required: true },

    fromOrganizationID: { type: Schema.Types.ObjectId, ref: 'Organization', default: null },
    toOrganizationID: { type: Schema.Types.ObjectId, ref: 'Organization', default: null },

    // Denormalised on purpose: a department renamed or deleted two years from now must
    // not rewrite what this row says happened. Same reasoning as TransferHistory's
    // existing *Path fields.
    fromDepartmentPath: { type: String, default: '' },
    toDepartmentPath: { type: String, default: '' },
    fromDesignationPath: { type: String, default: '' },
    toDesignationPath: { type: String, default: '' },

    effectiveDate: { type: Date, default: null },
    endDate: { type: Date, default: null },   // null for a transfer — it does not end

    // Mirrors the detail record's status. Free-form rather than a shared enum because
    // TransferHistory ('Completed'|'Reversed') and Deputation (seven states) do not
    // share a vocabulary, and forcing one would lose detail on both sides.
    status: { type: String, default: '' },

    detailModel: { type: String, enum: MOVEMENT_DETAIL_MODELS, required: true },
    detailID: { type: Schema.Types.ObjectId, required: true },

    letterID: { type: Schema.Types.ObjectId, ref: 'GeneratedDocument', default: null },

    initiatedBy: { type: Schema.Types.ObjectId, default: null },
    initiatedByName: { type: String, default: '' },
    approvedBy: { type: Schema.Types.ObjectId, default: null },
    approvedByName: { type: String, default: '' },

    reason: { type: String, default: '' },
    remarks: { type: String, default: '' },
}, { timestamps: true });

// An employee's movement history, newest first — the employee-facing view.
EmployeeMovementSchema.index({ employee: 1, effectiveDate: -1 });
// "What moved into / out of this org", for the HR register and reports.
EmployeeMovementSchema.index({ toOrganizationID: 1, movementType: 1, effectiveDate: -1 });
EmployeeMovementSchema.index({ fromOrganizationID: 1, movementType: 1, effectiveDate: -1 });
// One ledger row per detail record. Unique, so a re-run of either backfill migration
// updates rather than duplicates — idempotence enforced by the database, not by the
// migration remembering to check.
EmployeeMovementSchema.index({ detailModel: 1, detailID: 1 }, { unique: true });

export const EmployeeMovement = tenantModel('EmployeeMovement', EmployeeMovementSchema);
