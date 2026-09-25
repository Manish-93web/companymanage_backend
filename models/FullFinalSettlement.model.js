import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";

const EarningLineSchema = new mongoose.Schema({
    type: { type: String, required: true }, // e.g. "Last Month Salary", "Leave Encashment", "Gratuity"
    description: { type: String, default: '' },
    days: { type: Number, default: null },  // null when not day-based
    amount: { type: Number, required: true, default: 0 }
}, { _id: true });

const DeductionLineSchema = new mongoose.Schema({
    type: { type: String, required: true }, // e.g. "Notice Period Recovery", "Loan Recovery", "TDS"
    description: { type: String, default: '' },
    days: { type: Number, default: null },
    amount: { type: Number, required: true, default: 0 }
}, { _id: true });

const FullFinalSettlementSchema = new mongoose.Schema({
    employee: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Employee',
        required: true
    },
    resignation: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Resignation',
        required: true
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true
    },

    // ── Key Dates ─────────────────────────────────────────────────────────────
    lastWorkingDay: {
        type: Date,
        required: true
    },
    settlementDate: {
        type: Date,
        default: null
    },

    // ── Status ────────────────────────────────────────────────────────────────
    status: {
        type: String,
        enum: ['Draft', 'Pending-Approval', 'Approved', 'Paid', 'On-Hold'],
        default: 'Draft'
    },

    // ── Earnings ──────────────────────────────────────────────────────────────
    earnings: [EarningLineSchema],

    // ── Deductions ────────────────────────────────────────────────────────────
    deductions: [DeductionLineSchema],

    // The AssetAssignment rows whose recoveryAmount fed the "Asset Recovery" deduction
    // line(s) above, stamped at Draft/recalculate time (utils/ffsEngine.js). Consumed
    // (flipped pending → recovered_ffs) on approval — kept as an explicit reference rather
    // than re-deriving "which recoveries were pending when this draft was built" from the
    // employee's CURRENT pending recoveries, which could include ones opened after this
    // draft was calculated (module plan §A4.3, §10 item 5 — a waive must reverse cleanly).
    assetRecoveryAssignmentIDs: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AssetAssignment',
        default: []
    }],

    // ── Totals (recomputed on save) ───────────────────────────────────────────
    grossEarnings: { type: Number, default: 0 },
    totalDeductions: { type: Number, default: 0 },
    netPayable: { type: Number, default: 0 },

    // ── Payment ───────────────────────────────────────────────────────────────
    paymentDate: { type: Date, default: null },
    paymentMode: {
        type: String,
        enum: ['Bank Transfer', 'Cheque', 'Cash'],
        default: 'Bank Transfer'
    },
    paymentReference: { type: String, default: '' },

    // ── Approval ──────────────────────────────────────────────────────────────
    approvedBy: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: 'approvedByType',
        default: null
    },
    approvedByType: {
        type: String,
        enum: ['HumanResources', 'Admin'],
        default: null
    },
    approvedAt: { type: Date, default: null },

    generatedBy: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: 'generatedByType',
        default: null
    },
    generatedByType: {
        type: String,
        enum: ['HumanResources', 'Admin'],
        default: null
    },

    // ── Documents Issued ──────────────────────────────────────────────────────
    documents: {
        relievingLetter:   { type: Boolean, default: false },
        experienceLetter:  { type: Boolean, default: false },
        form16:            { type: Boolean, default: false },
        noc:               { type: Boolean, default: false }
    },

    remarks: { type: String, default: '' },

    // ── Employee Acknowledgment ──────────────────────────────────────────────
    // Self-service, informational only — does NOT gate Mark Paid. Some exiting employees
    // are unreachable/uncooperative and HR must still be able to release final dues on
    // schedule. See HandleAcknowledgeFFS.
    employeeAcknowledgedAt:   { type: Date, default: null },
    employeeAcknowledgedName: { type: String, default: '' },
    employeeAcknowledgedIP:   { type: String, default: null }
}, { timestamps: true });

// Auto-recompute totals before save
FullFinalSettlementSchema.pre('save', function (next) {
    this.grossEarnings    = this.earnings.reduce((sum, e) => sum + (e.amount || 0), 0);
    this.totalDeductions  = this.deductions.reduce((sum, d) => sum + (d.amount || 0), 0);
    this.netPayable       = this.grossEarnings - this.totalDeductions;
    next();
});

FullFinalSettlementSchema.index({ employee: 1 });
FullFinalSettlementSchema.index({ resignation: 1 }, { unique: true });
FullFinalSettlementSchema.index({ organizationID: 1, status: 1 });

export const FullFinalSettlement = tenantModel('FullFinalSettlement', FullFinalSettlementSchema);
