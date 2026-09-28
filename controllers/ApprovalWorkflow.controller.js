import { ApprovalWorkflow } from "../models/ApprovalWorkflow.model.js";
import { WorkflowInstance } from "../models/WorkflowInstance.model.js";
import { logAction } from "../utils/logger.js";
import { getStageReviewers, processWorkflowAction, checkAndAdvanceWorkflow } from "../utils/workflowEngine.js";
import { reverseWorkflowFinalization } from "../utils/workflowHandlers.js";
import { guardOrgScope } from "../utils/orgScopeGuard.js";
import { getActiveDelegatorIDs } from "../utils/managerTeamScope.js";

// WorkflowInstance.targetModel → the Approval Delegation type that covers it. Only Leave
// and Reimbursement route through this dynamic engine today (see targetModel's enum on
// WorkflowInstance.model.js) — Loan/SalaryCalculation/Resignation/LeaveBalanceAdjustmentRequest
// are deliberately never affected by a delegation, matching the same scope
// UnifiedApprovals.controller.js's DELEGATION_TYPE_MODULES promises for the legacy path.
const DELEGATION_TYPE_FOR_TARGET_MODEL = { Leave: 'LEAVE', Reimbursement: 'EXPENSE' };

// A reviewer may recall their own most recent action only within this window — bounds the
// risk of undoing something someone else has since built on, and matches the common
// "Undo Send"-style grace-period pattern. Admin bypasses the window (see HandleUndoWorkflowAction).
const UNDO_WINDOW_MS = 15 * 60 * 1000;

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/**
 * Undoing an APPROVED Leave reverses its balance deduction and attendance link
 * (reverseWorkflowFinalization) — but if a SalaryCalculation for the affected employee has
 * already been locked for a month that leave falls in, payroll priced in the (now-reversed)
 * attendance state and nothing re-notices automatically (the true-up sweep only reconciles
 * days that hadn't elapsed yet at lock time, not an already-elapsed day whose leave decision
 * changes afterward — see project_workflow_undo_and_race_safeguards memory). Returns the
 * human-readable list of locked months touched, or [] if none — the caller decides what to
 * do with a non-empty result (warn-and-require-confirmation, in HandleUndoWorkflowAction).
 */
const findLockedSalaryMonthsForLeave = async (leaveId) => {
    const { Leave } = await import('../models/Leave.model.js');
    const { SalaryCalculation } = await import('../models/SalaryCalculation.model.js');

    const leave = await Leave.findById(leaveId).select('employee startdate enddate').lean();
    if (!leave?.startdate || !leave?.enddate) return [];

    const monthYearPairs = [];
    const cur = new Date(Date.UTC(leave.startdate.getUTCFullYear(), leave.startdate.getUTCMonth(), 1));
    const endMonth = new Date(Date.UTC(leave.enddate.getUTCFullYear(), leave.enddate.getUTCMonth(), 1));
    while (cur <= endMonth) {
        monthYearPairs.push({ month: cur.getUTCMonth() + 1, year: cur.getUTCFullYear() });
        cur.setUTCMonth(cur.getUTCMonth() + 1);
    }
    if (!monthYearPairs.length) return [];

    const locked = await SalaryCalculation.find({
        employee: leave.employee,
        isLocked: true,
        $or: monthYearPairs,
    }).select('month year').lean();

    return locked.map(l => `${MONTH_NAMES[l.month - 1]} ${l.year}`);
};

/**
 * Create a new approval workflow
 */
export const HandleCreateWorkflow = async (req, res) => {
    try {
        const { name, organizationID, event, stages, isActive, description } = req.body;

        if (!name || !organizationID || !event) {
            return res.status(400).json({ success: false, message: "Name, Organization, and Event are required" });
        }
        if (!(await guardOrgScope(req, res, organizationID))) return;

        if (isActive !== false) {
            const existingActive = await ApprovalWorkflow.findOne({ organizationID, event, isActive: true });
            if (existingActive) {
                return res.status(400).json({ 
                    success: false, 
                    message: `An active workflow already exists for '${event}' in this organization.` 
                });
            }
        }

        const workflow = await ApprovalWorkflow.create({
            name, organizationID, event, stages: stages || [],
            isActive: isActive !== undefined ? isActive : true,
            description: description || ""
        });

        logAction(req, "CREATE", "ApprovalWorkflow", workflow._id, "Workflow", {}, workflow.toObject(), `Workflow "${name}" created`);
        return res.status(201).json({ success: true, data: workflow });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * Handle Action (Approve/Reject) from the Inbox
 */
export const HandleProcessAction = async (req, res) => {
    try {
        const { instanceId } = req.params;
        const { action, remarks } = req.body;
        const { currentLevel } = req.query; // Client should send current level to prevent race conditions
        
        const reviewerId = req.AdminId || req.HRid || req.EMid || req.userId;
        const reviewerModel = req.AdminId ? 'Admin' : req.HRid ? 'HumanResources' : 'Employee';
        const reviewerName = req.firstname || 'Authorized Reviewer';

        // 1. Concurrency Check: Ensure we are still at the level the user sees
        const instance = await WorkflowInstance.findById(instanceId);
        if (!instance) return res.status(404).json({ success: false, message: "Workflow instance not found" });
        
        if (currentLevel && instance.currentLevel !== Number(currentLevel)) {
            return res.status(409).json({ success: false, message: "This stage has already been processed by someone else." });
        }

        // 2. Authorization Check
        const reviewers = await getStageReviewers(instanceId);
        let isAuthorized = reviewers.some(r => r.id.toString() === reviewerId.toString());

        // Also authorized via an active Approval Delegation naming this caller as
        // delegatee, for the type this instance's targetModel maps to — checked against
        // the LIVE `reviewers` list above (not the instance's stored authorizedReviewerIDs
        // snapshot, which is only refreshed on stage-advance and would miss a delegation
        // that started after this stage was entered).
        if (!isAuthorized && req.EMid) {
            const delegationType = DELEGATION_TYPE_FOR_TARGET_MODEL[instance.targetModel];
            if (delegationType) {
                const delegatorIDs = (await getActiveDelegatorIDs(req.EMid, delegationType)).map(id => id.toString());
                isAuthorized = reviewers.some(r => delegatorIDs.includes(r.id.toString()));
            }
        }

        if (!isAuthorized && req.Role !== 'Admin') {
            return res.status(403).json({ success: false, message: "You are not an authorized reviewer for this stage" });
        }

        const result = await processWorkflowAction({
            instanceId,
            reviewerId,
            reviewerModel,
            reviewerName,
            action,
            remarks
        });

        logAction(req, "WORKFLOW_ACTION", "WorkflowInstance", instanceId, "Workflow", {}, result, `Workflow ${action} at level ${instance.currentLevel}`);

        return res.status(200).json({ success: true, data: result });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * Undo/recall the MOST RECENT action on a workflow instance — only the reviewer who took it
 * (or an Admin, unbounded by the time window), only while it's genuinely still the last thing
 * that happened (nobody has acted since), and only within UNDO_WINDOW_MS of acting.
 *
 * If that action had FINALIZED the instance (Approved/Rejected), the target document's side
 * effects (leave balance deduction, attendance linking, etc.) are reversed first via
 * reverseWorkflowFinalization — never left half-applied. The stage the action belonged to is
 * then reopened for a fresh decision. Deliberately simple for a stage using 'ALL' (unanimous)
 * quorum: undoing ANY one action at that level reopens the WHOLE level (everyone who'd already
 * approved must re-approve), rather than surgically preserving only the other approvals — a
 * much smaller, easier-to-reason-about surface than partial reconstruction.
 *
 * Salary-lock guard: undoing an Approved Leave whose dates overlap an already-locked
 * SalaryCalculation returns 409 requiresConfirmation the FIRST time, without undoing
 * anything — the caller must resubmit with `acknowledgeLockedSalary: true` to proceed. This
 * matters most for Admin, whose undo has no time window and could reverse a decision long
 * after that month's payroll was locked.
 */
export const HandleUndoWorkflowAction = async (req, res) => {
    try {
        const { instanceId } = req.params;
        const { acknowledgeLockedSalary } = req.body || {};
        const reviewerId = req.AdminId || req.HRid || req.EMid || req.userId;
        const isAdmin = req.Role === 'Admin';

        const instance = await WorkflowInstance.findById(instanceId).populate('workflowID');
        if (!instance) return res.status(404).json({ success: false, message: "Workflow instance not found" });

        const lastEntry = instance.stagesHistory[instance.stagesHistory.length - 1];
        if (!lastEntry) return res.status(400).json({ success: false, message: "No action on this request to undo." });
        if (lastEntry.reviewerModel === 'System') {
            return res.status(400).json({ success: false, message: "System actions (auto-skip, escalation) cannot be undone." });
        }
        if (!isAdmin && (!lastEntry.reviewerID || lastEntry.reviewerID.toString() !== String(reviewerId))) {
            return res.status(403).json({ success: false, message: "You can only undo your own most recent action, and only if nobody has acted since." });
        }
        const ageMs = Date.now() - new Date(lastEntry.actionDate).getTime();
        if (!isAdmin && ageMs > UNDO_WINDOW_MS) {
            return res.status(400).json({ success: false, message: `This can only be undone within ${Math.round(UNDO_WINDOW_MS / 60000)} minutes of acting.` });
        }

        const undoneLevel = lastEntry.level;
        const wasFinalized = instance.status === 'Approved' || instance.status === 'Rejected';

        if (wasFinalized && instance.targetModel === 'Leave' && instance.status === 'Approved' && !acknowledgeLockedSalary) {
            const lockedMonths = await findLockedSalaryMonthsForLeave(instance.targetID);
            if (lockedMonths.length) {
                return res.status(409).json({
                    success: false,
                    requiresConfirmation: true,
                    lockedMonths,
                    message: `Salary for ${lockedMonths.join(', ')} is already locked and was calculated with this leave already approved. Undoing it will NOT automatically update that salary — you'll need to Recalculate it manually afterward. Proceed anyway?`,
                });
            }
        }

        if (wasFinalized) {
            await reverseWorkflowFinalization(instance);
        }

        instance.stagesHistory.pop();
        instance.currentLevel = undoneLevel;
        instance.status = undoneLevel === 1 ? 'Pending' : 'In Progress';
        instance.currentLevelApprovals = [];
        instance.escalatedLevels = (instance.escalatedLevels || []).filter(l => l !== undoneLevel);
        await instance.save();

        // Re-resolves and (re-)notifies this level's reviewers fresh.
        await checkAndAdvanceWorkflow(instance._id);

        logAction(req, "WORKFLOW_UNDO", "WorkflowInstance", instanceId, "Workflow", {}, {},
            `Undid ${lastEntry.status} action by ${lastEntry.reviewerName || 'reviewer'} at level ${undoneLevel}${wasFinalized ? ' (finalization reversed)' : ''}${acknowledgeLockedSalary ? ' — proceeded despite an already-locked salary month, needs manual Recalculate' : ''}`);

        return res.status(200).json({ success: true, message: "Action undone — the request is open for review again." });
    } catch (error) {
        console.error('[HandleUndoWorkflowAction]', error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * Get all workflows for/**
 * Standard CRUD exports
 */
/**
 * Get a single workflow by ID
 */
// SECURITY — this endpoint had no org-scope check at all: any authenticated user of any
// role could read any other tenant's workflow DEFINITION (stage reviewers, fallback chains)
// by guessing an id. Workflow definitions are an HR/Admin config concept, not a per-employee
// one, so a plain Employee/Manager caller (no req.ORGID, only req.EMid) is denied outright
// rather than relying on guardOrgScope's documented "no org-scoping signal → bypass" default
// (correct for genuine self-service reads, wrong here — there's no legitimate employee use
// case for reading a raw workflow definition).
export const HandleGetWorkflowById = async (req, res) => {
    try {
        if (req.EMid && !req.ORGID) {
            return res.status(403).json({ success: false, message: "Not authorized to view workflow definitions." });
        }
        const workflow = await ApprovalWorkflow.findById(req.params.id)
            .populate("organizationID", "name")
            .populate("stages.roleID", "name")
            .populate("stages.userID", "firstname lastname")
            .populate("stages.fallbackRoleID", "name")
            .populate("stages.fallbackUserID", "firstname lastname");

        if (!workflow) return res.status(404).json({ success: false, message: "Not found" });
        if (!(await guardOrgScope(req, res, workflow.organizationID?._id || workflow.organizationID))) return;
        return res.status(200).json({ success: true, data: workflow });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * Get all workflows for an organization
 */
export const HandleGetAllWorkflows = async (req, res) => {
    try {
        const { organizationID } = req.query;
        let query = {};

        if (req.Role === "Admin" && !organizationID) {
            query = {};
        } else if (req.Role === "Admin") {
            query = { organizationID };
        } else {
            // A non-Admin caller previously could pass ANY ?organizationID and see that
            // org's workflow definitions with no check it was actually in their scope.
            const targetOrgID = organizationID || req.ORGID;
            if (!(await guardOrgScope(req, res, targetOrgID))) return;
            query = { organizationID: targetOrgID };
        }

        const workflows = await ApprovalWorkflow.find(query)
            .populate("organizationID", "name")
            .populate("stages.roleID", "name")
            .populate("stages.userID", "firstname lastname empid")
            .populate("stages.fallbackRoleID", "name")
            .populate("stages.fallbackUserID", "firstname lastname")
            .sort({ createdAt: -1 });

        return res.status(200).json({ success: true, data: workflows });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * Update a workflow
 */
export const HandleUpdateWorkflow = async (req, res) => {
    try {
        const { id } = req.params;
        const updates = req.body;

        const original = await ApprovalWorkflow.findById(id);
        if (!original) return res.status(404).json({ success: false, message: "Workflow not found" });
        if (!(await guardOrgScope(req, res, original.organizationID))) return;
        // Block reassigning the workflow to an org outside the caller's own tree.
        if (updates.organizationID && String(updates.organizationID) !== String(original.organizationID)) {
            if (!(await guardOrgScope(req, res, updates.organizationID))) return;
        }

        // If activating, check for conflicts
        if (updates.isActive === true) {
            const existingActive = await ApprovalWorkflow.findOne({ 
                organizationID: original.organizationID, 
                event: original.event, 
                isActive: true,
                _id: { $ne: id }
            });
            if (existingActive) {
                return res.status(400).json({ 
                    success: false, 
                    message: `Another active workflow exists for this event in this organization.` 
                });
            }
        }

        const updated = await ApprovalWorkflow.findByIdAndUpdate(id, updates, { new: true });
        
        logAction(req, "UPDATE", "ApprovalWorkflow", id, "Workflow", original.toObject(), updates, `Workflow "${updated.name}" updated`);

        return res.status(200).json({ success: true, data: updated });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * Get pending tasks for current user
 */
export const HandleGetMyPendingTasks = async (req, res) => {
    try {
        const userId = req.AdminId || req.HRid || req.EMid || req.userId;
        
        // Direct MongoDB query using index! No more in-memory filtering.
        const myPending = await WorkflowInstance.find({ 
            status: { $in: ['Pending', 'In Progress'] },
            authorizedReviewerIDs: userId
        })
        .populate('workflowID')
        .populate('requesterID', 'firstname lastname empCode photo profilePhoto')
        .sort({ createdAt: -1 });

        return res.status(200).json({ success: true, data: myPending });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const HandleDeleteWorkflow = async (req, res) => {
    try {
        const { id } = req.params;
        const workflow = await ApprovalWorkflow.findById(id);
        if (!workflow) return res.status(404).json({ success: false, message: "Not found" });
        if (!(await guardOrgScope(req, res, workflow.organizationID))) return;

        await ApprovalWorkflow.findByIdAndDelete(id);
        logAction(req, "DELETE", "ApprovalWorkflow", id, "Workflow", workflow.toObject(), {}, `Workflow "${workflow.name}" deleted`);
        
        return res.status(200).json({ success: true, message: "Workflow deleted successfully" });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * Get a specific workflow instance by ID (for Timeline)
 */
// Shared by HandleGetWorkflowInstanceById/ByTarget below. SECURITY — neither endpoint had
// any check at all: any authenticated user of any role could read any org's approval
// history/target details by guessing an id, or by guessing a targetID+targetModel pair.
// HR/Admin are scoped by guardOrgScope; an Employee-model caller (no req.ORGID, so
// guardOrgScope's own "no signal → bypass" default would otherwise let them through) is
// instead restricted to instances where they're the requester or an authorized reviewer —
// authorizedReviewerIDs is the same indexed field HandleGetMyPendingTasks already uses.
const canViewWorkflowInstance = async (req, res, instance) => {
    if (req.EMid && !req.ORGID) {
        const uid = req.EMid.toString();
        const isRequester = instance.requesterID?._id?.toString() === uid || instance.requesterID?.toString() === uid;
        const isReviewer = (instance.authorizedReviewerIDs || []).some((r) => r.toString() === uid);
        if (!isRequester && !isReviewer) {
            res.status(403).json({ success: false, message: "Not authorized to view this workflow instance." });
            return false;
        }
        return true;
    }
    return guardOrgScope(req, res, instance.organizationID);
};

export const HandleGetWorkflowInstanceById = async (req, res) => {
    try {
        const { id } = req.params;
        const instance = await WorkflowInstance.findById(id)
            .populate('workflowID')
            .populate('requesterID', 'firstname lastname empCode');

        if (!instance) return res.status(404).json({ success: false, message: "Instance not found" });
        if (!(await canViewWorkflowInstance(req, res, instance))) return;
        return res.status(200).json({ success: true, data: instance });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * Get workflow instance by Target (e.g. Leave ID)
 */
export const HandleGetWorkflowInstanceByTarget = async (req, res) => {
    try {
        const { targetID, targetModel } = req.query;
        if (!targetID || !targetModel) {
            return res.status(400).json({ success: false, message: "targetID and targetModel are required" });
        }

        const instance = await WorkflowInstance.findOne({ targetID, targetModel })
            .populate('workflowID')
            .populate('requesterID', 'firstname lastname empCode')
            .sort({ createdAt: -1 }); // Get latest if multiple exist (unlikely but safe)

        if (!instance) return res.status(404).json({ success: false, message: "No workflow instance found for this target" });
        if (!(await canViewWorkflowInstance(req, res, instance))) return;
        return res.status(200).json({ success: true, data: instance });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};
