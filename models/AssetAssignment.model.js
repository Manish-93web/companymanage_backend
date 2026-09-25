import mongoose from 'mongoose'
import { Schema } from 'mongoose'
import { tenantModel } from '../utils/modelRegistry.js'

/**
 * AssetAssignment.model.js — the append-only custody ledger. Docs/ASSETS_HELPDESK_MODULE_PLAN.md
 * §A2.
 *
 * A SEPARATE collection from Asset, not an embedded array — custody is the queryable object
 * ("everything Rahul has ever held", "everything unreturned across the org", "who had this
 * laptop when it broke"). An embedded array makes every one of those an `$unwind` and makes the
 * "unreturned assets across 4000 employees" query — the one F&F needs — unindexable.
 *
 * ⚠️ Custody invariant (§10 item 1 of the module plan, enforced in Asset.controller.js, not
 * here): an asset can have AT MOST ONE open (status 'issued'|'acknowledged') assignment at a
 * time. The controller enforces this with an atomic findOneAndUpdate on Asset.status, not a
 * read-then-write — see HandleAssignAsset's own comment.
 */
const AssetAssignmentSchema = new Schema({
    assetID: { type: mongoose.Schema.Types.ObjectId, ref: "Asset", required: true, index: true },
    employeeID: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", required: true, index: true },
    organizationID: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true, index: true },

    issuedAt: { type: Date, default: Date.now },
    issuedBy: { type: mongoose.Schema.Types.ObjectId, refPath: 'issuedByModel', default: null },
    issuedByModel: { type: String, enum: ['HumanResources', 'Admin', 'Employee', 'System'], default: null },
    issueCondition: { type: String, default: "" },
    issueNote: { type: String, default: "" },

    // null = issued but the employee hasn't confirmed receipt yet — a real work-queue state,
    // not a formality (module plan §A4.4's onboarding-bundle drafts rely on this).
    acknowledgedAt: { type: Date, default: null },
    acknowledgementMethod: { type: String, enum: ['portal', 'mobile', 'signed_letter', null], default: null },
    expectedReturnAt: { type: Date, default: null },

    returnedAt: { type: Date, default: null },
    returnedTo: { type: mongoose.Schema.Types.ObjectId, refPath: 'returnedToModel', default: null },
    returnedToModel: { type: String, enum: ['HumanResources', 'Admin', 'Employee', null], default: null },
    returnCondition: { type: String, default: "" },
    returnNote: { type: String, default: "" },

    status: {
        type: String,
        enum: ['issued', 'acknowledged', 'returned', 'lost', 'damaged', 'written_off'],
        default: 'issued',
        index: true,
    },

    // ── Recovery → F&F (§A4.3) — a PROPOSAL, never an auto-deduction from a running payroll. ──
    recoveryAmount: { type: Number, default: null, min: 0 },
    recoveryStatus: {
        type: String,
        enum: ['none', 'pending', 'recovered_ffs', 'recovered_payroll', 'waived'],
        default: 'none',
    },
    recoveryRef: { type: String, default: "" },
    recoveryReason: { type: String, default: "" },

    issuedLetterID: { type: mongoose.Schema.Types.ObjectId, ref: "IssuedLetter", default: null },
}, { timestamps: true })

AssetAssignmentSchema.index({ organizationID: 1, employeeID: 1, status: 1 })
AssetAssignmentSchema.index({ organizationID: 1, assetID: 1, issuedAt: -1 })
AssetAssignmentSchema.index({ organizationID: 1, status: 1, expectedReturnAt: 1 })
AssetAssignmentSchema.index({ organizationID: 1, recoveryStatus: 1 })

export const AssetAssignment = tenantModel("AssetAssignment", AssetAssignmentSchema)
