import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";

const WorkflowInstanceSchema = new mongoose.Schema({
    workflowID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'ApprovalWorkflow',
        required: true
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true
    },
    // The object being approved (e.g. Leave ID, Loan ID)
    targetID: {
        type: mongoose.Schema.Types.ObjectId,
        required: true
    },
    targetModel: {
        type: String,
        enum: ['Leave', 'Loan', 'SalaryCalculation', 'Resignation', 'Reimbursement', 'LeaveBalanceAdjustmentRequest'],
        required: true
    },
    requesterID: {
        type: mongoose.Schema.Types.ObjectId,
        required: true
    },
    requesterModel: {
        type: String,
        enum: ['Employee', 'Admin', 'HumanResources'],
        default: 'Employee'
    },
    currentLevel: {
        type: Number,
        default: 1
    },
    // Reset every time currentLevel changes — the SLA-escalation sweep's clock.
    currentLevelEnteredAt: {
        type: Date,
        default: Date.now
    },
    // Idempotency guard so the escalation sweep never re-escalates the same level twice.
    escalatedLevels: [{ type: Number }],
    // Running tally of who has approved the CURRENT level, for 'ALL' (unanimous) stages —
    // cleared whenever currentLevel changes. Unused ('ANY' mode, the default) stages never
    // populate this.
    currentLevelApprovals: [{
        reviewerID: { type: mongoose.Schema.Types.ObjectId },
        reviewerModel: { type: String },
        reviewerName: { type: String },
        remarks: { type: String },
        actionDate: { type: Date, default: Date.now }
    }],
    status: {
        type: String,
        enum: ['Pending', 'In Progress', 'Approved', 'Rejected', 'Cancelled'],
        default: 'Pending'
    },
    authorizedReviewerIDs: [{
        type: mongoose.Schema.Types.ObjectId,
        index: true // Optimized for inbox queries
    }],
    currentReviewerModel: {
        type: String,
        enum: ['Employee', 'Admin', 'HumanResources', 'System'],
        default: 'Employee'
    },
    stagesHistory: [{
        level: Number,
        // 'Escalated' does NOT close the stage (it stays Pending/In Progress) — it records that
        // the SLA sweep widened authorizedReviewerIDs. See escalateStaleInstances() in workflowEngine.js.
        status: { type: String, enum: ['Approved', 'Rejected', 'Escalated'] },
        reviewerID: { type: mongoose.Schema.Types.ObjectId },
        // 'System' covers the Auto-Skip fallback (checkAndAdvanceWorkflow in workflowEngine.js,
        // when a stage has zero eligible reviewers) and the escalation sweep — omitting it here
        // made every auto-skip throw a ValidationError on save, breaking the whole workflow instance.
        reviewerModel: { type: String, enum: ['Admin', 'HumanResources', 'Employee', 'System'] },
        reviewerName: String,
        remarks: String,
        actionDate: { type: Date, default: Date.now }
    }],
    metadata: {
        type: mongoose.Schema.Types.Mixed,
        default: {}
    }
}, { timestamps: true });

// Index for fast lookup of pending items for a user
WorkflowInstanceSchema.index({ status: 1, currentLevel: 1 });
WorkflowInstanceSchema.index({ targetID: 1, targetModel: 1 });

export const WorkflowInstance = tenantModel('WorkflowInstance', WorkflowInstanceSchema);
