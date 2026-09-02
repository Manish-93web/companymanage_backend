import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";

const ApprovalStageSchema = new mongoose.Schema({
    level: {
        type: Number,
        required: true // 1, 2, 3...
    },
    type: {
        type: String,
        enum: ['ReportingManager', 'SkipLevelManager', 'SpecificUser', 'Role', 'DepartmentHead', 'Permission'],
        required: true
    },
    // Used if type is 'Permission'
    requiredPermission: {
        type: String, // Key from permissions_registry
        default: null
    },
    // Used if type is 'SpecificUser'. userIDs is the current (multi-select) field — a stage
    // can name several people, e.g. "either the Ops Head or the Finance Head". userID (legacy,
    // single) is kept, never removed, purely for backward-compat read of workflows saved
    // before this was pluralized — getStageReviewers() reads userIDs first, falling back to
    // userID only when userIDs is empty. All named users share one userModel (simplification —
    // real-world usage is "a few Employees" or "a few Admins", not a mix).
    // refPath cannot be used inside subdocuments — population is handled manually in workflowEngine.getStageReviewers()
    userID: {
        type: mongoose.Schema.Types.ObjectId,
        default: null
    },
    userIDs: [{ type: mongoose.Schema.Types.ObjectId }],
    userModel: {
        type: String,
        enum: ['Admin', 'HumanResources', 'Employee'],
        default: null
    },
    // Used if type is 'Role'
    roleID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Role',
        default: null
    },
    // FALLBACKS: If the assigned user/role/manager is not available
    fallbackType: {
        type: String,
        enum: ['Skip', 'Role', 'SpecificUser'],
        default: 'Skip'
    },
    fallbackRoleID: { type: mongoose.Schema.Types.ObjectId, ref: 'Role' },
    fallbackUserID: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' }, // Typically root admin
    // Requirement for this stage to pass
    canReject: {
        type: Boolean,
        default: true
    },
    remarksRequired: {
        type: Boolean,
        default: false
    },
    // Whether every resolved reviewer must approve, or the first one to act suffices.
    // Default 'ANY' preserves today's exact behavior for every existing stage.
    approvalMode: {
        type: String,
        enum: ['ANY', 'ALL'],
        default: 'ANY'
    },
    // SLA escalation — opt-in. null = disabled (today's behavior: the stage just waits).
    // When set, a stale (no action for escalateAfterDays) stage WIDENS authorizedReviewerIDs
    // to include the escalation target too — it never auto-approves anything. See
    // Docs/APPROVAL_WORKFLOW_ESCALATION_AND_QUORUM_PLAN.md.
    escalateAfterDays: {
        type: Number,
        default: null
    },
    escalateTo: {
        type: String,
        enum: ['SkipLevelManager', 'Role', 'SpecificUser'],
        default: null
    },
    escalationRoleID: { type: mongoose.Schema.Types.ObjectId, ref: 'Role', default: null },
    // Same userID/userIDs backward-compat pattern as the primary approver above.
    escalationUserID: { type: mongoose.Schema.Types.ObjectId, default: null },
    escalationUserIDs: [{ type: mongoose.Schema.Types.ObjectId }],
    escalationUserModel: {
        type: String,
        enum: ['Admin', 'HumanResources', 'Employee'],
        default: null
    }
}, { _id: true });

const ApprovalWorkflowSchema = new mongoose.Schema({
    name: {
        type: String,
        required: true,
        trim: true
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true
    },
    event: {
        type: String,
        enum: ['LEAVE_REQUEST', 'SALARY_LOCK', 'RESIGNATION', 'EXPENSE_CLAIM', 'LOAN_REQUEST', 'LEAVE_BALANCE_ADJUSTMENT'],
        required: true
    },
    stages: [ApprovalStageSchema],
    isActive: {
        type: Boolean,
        default: true
    },
    description: {
        type: String,
        default: ''
    }
}, { timestamps: true });

// One active workflow per event per organization
ApprovalWorkflowSchema.index({ organizationID: 1, event: 1, isActive: 1 });

export const ApprovalWorkflow = tenantModel('ApprovalWorkflow', ApprovalWorkflowSchema);
