import mongoose from 'mongoose';
import { WorkflowInstance } from '../models/WorkflowInstance.model.js';
import { ApprovalWorkflow } from '../models/ApprovalWorkflow.model.js';
import { Employee } from '../models/Employee.model.js';
import { HumanResources } from '../models/HR.model.js';
import { Role } from '../models/Role.model.js';
import { PermissionAssignment } from '../models/PermissionAssignment.model.js';
import NotificationService from './NotificationService.js';
import { handleWorkflowFinalization } from './workflowHandlers.js';
import { getTenantConn } from './tenantContext.js';
import { fetchAncestorOrganizationIds } from './hierarchy.js';

/**
 * Resolve the active ApprovalWorkflow that actually governs `orgId` for `event` — the org's
 * own config wins if it has one; otherwise the closest ancestor's cascades down (a workflow
 * built on a Group org applies to every child org that hasn't configured its own), same
 * ancestor-fallback convention as `WorkingHours.getActiveConfig` and LeavePlan resolution
 * elsewhere in the codebase. A child CAN still override by creating its own active workflow
 * for the same event — that's checked first and always wins.
 */
export const findActiveWorkflow = async (orgId, event) => {
    if (!orgId) return null;

    let workflow = await ApprovalWorkflow.findOne({ organizationID: orgId, event, isActive: true });
    if (workflow) return workflow;

    const ancestorOrgIDs = await fetchAncestorOrganizationIds(orgId);
    for (const ancestorID of ancestorOrgIDs) {
        workflow = await ApprovalWorkflow.findOne({ organizationID: ancestorID, event, isActive: true });
        if (workflow) return workflow;
    }
    return null;
};

/**
 * Initiate a workflow for a specific event
 */
export const initiateWorkflow = async ({ event, orgId, targetId, targetModel, requesterId, requesterModel = 'Employee' }) => {
    try {
        const workflow = await findActiveWorkflow(orgId, event);
        if (!workflow || !workflow.stages || workflow.stages.length === 0) {
            return null;
        }

        const instance = await WorkflowInstance.create({
            workflowID: workflow._id,
            organizationID: orgId,
            targetID: targetId,
            targetModel: targetModel,
            requesterID: requesterId,
            requesterModel: requesterModel,
            currentLevel: 1,
            status: 'Pending'
        });

        await checkAndAdvanceWorkflow(instance._id);

        return instance;
    } catch (error) {
        console.error("Error initiating workflow:", error);
        throw error;
    }
};

/**
 * Check if the current stage should be auto-skipped and advance if needed.
 * Self-approval is NOT allowed — if requester is a reviewer, they are removed
 * from the reviewer list. If no other reviewers remain, fallback logic applies.
 */
export const checkAndAdvanceWorkflow = async (instanceId) => {
    const instance = await WorkflowInstance.findById(instanceId).populate('workflowID');
    if (!instance || (instance.status !== 'Pending' && instance.status !== 'In Progress')) return;

    const allReviewers = await getStageReviewers(instanceId);
    const stage = instance.workflowID.stages.find(s => s.level === instance.currentLevel);

    // Remove requester from reviewer list — segregation of duties
    const reviewers = allReviewers.filter(r => r.id.toString() !== instance.requesterID.toString());

    if (reviewers.length === 0) {
        // No valid reviewers after removing requester conflict
        if (stage && stage.fallbackType === 'Skip') {
            return await processWorkflowAction({
                instanceId,
                reviewerId: instance.requesterID,
                reviewerModel: 'System',
                reviewerName: 'Auto-Skip (No Eligible Reviewer)',
                action: 'APPROVE',
                remarks: 'System auto-skip: no eligible reviewer found at this stage (requester conflict removed)'
            });
        }
        // If fallback is a role/user it was already fetched inside getStageReviewers,
        // but those reviewers are also empty here — hold the instance and notify admin.
        console.warn(`[WORKFLOW] Instance ${instanceId} at level ${instance.currentLevel} has no eligible reviewers and no skip fallback. Holding for manual intervention.`);
        return;
    }

    // Save eligible reviewers and notify. This is the single choke point every stage entry
    // passes through (fresh initiateWorkflow AND advancing from the previous level) — so it's
    // also where the SLA-escalation clock and the unanimous-approval tally reset for the newly
    // entered level.
    instance.authorizedReviewerIDs = reviewers.map(r => r.id);
    instance.currentReviewerModel = reviewers[0]?.model || 'Employee';
    instance.currentLevelEnteredAt = new Date();
    instance.currentLevelApprovals = [];
    await instance.save();

    await notifyReviewers(instance, reviewers);
};

/**
 * Get reviewers for the current stage of an instance.
 * Does NOT filter out the requester — that is done in checkAndAdvanceWorkflow.
 */
export const getStageReviewers = async (instanceId) => {
    try {
        const instance = await WorkflowInstance.findById(instanceId).populate('workflowID');
        if (!instance) return [];

        const stage = instance.workflowID.stages.find(s => s.level === instance.currentLevel);
        if (!stage) return [];

        let reviewers = [];

        switch (stage.type) {
            case 'ReportingManager': {
                // An HR requester (e.g. LEAVE_BALANCE_ADJUSTMENT, where the editor is an
                // HR account, not an Employee) has no manager field of their own —
                // HumanResources.model.js carries no reporting-manager/hierarchy field.
                // Resolve through their OPTIONAL linkedEmployeeID (project_hr_employee_link)
                // instead: that Employee record's own reportingManagerIDs is who actually
                // sits above this HR person day-to-day. No link set → no reviewers here,
                // same as any other requester with an empty reportingManagerIDs; the
                // stage's fallbackType (Role/SpecificUser/Skip) takes over below.
                let requester;
                if (instance.requesterModel === 'HumanResources') {
                    const hr = await HumanResources.findById(instance.requesterID).select('linkedEmployeeID');
                    requester = hr?.linkedEmployeeID ? await Employee.findById(hr.linkedEmployeeID) : null;
                } else {
                    requester = await Employee.findById(instance.requesterID);
                }
                if (requester && requester.reportingManagerIDs?.length > 0) {
                    reviewers = requester.reportingManagerIDs.map(id => ({ id, model: 'Employee' }));
                }
                break;
            }

            case 'SkipLevelManager': {
                // Resolves to the PREVIOUS stage's reviewer's own manager (i.e. "my approver's
                // approver") — distinct from 'ReportingManager', which always resolves the
                // requester's own direct manager regardless of level.
                const prevEntry = instance.stagesHistory.find(h => h.level === instance.currentLevel - 1);
                if (prevEntry && prevEntry.reviewerModel === 'Employee' && prevEntry.reviewerID) {
                    const prevApprover = await Employee.findById(prevEntry.reviewerID);
                    if (prevApprover && prevApprover.reportingManagerIDs?.length > 0) {
                        reviewers = prevApprover.reportingManagerIDs.map(id => ({ id, model: 'Employee' }));
                    }
                }
                break;
            }

            case 'SpecificUser': {
                // userIDs (multi-select) is current; userID (legacy single) is read as a
                // fallback for workflows saved before this was pluralized.
                const ids = stage.userIDs?.length ? stage.userIDs : (stage.userID ? [stage.userID] : []);
                if (ids.length) reviewers = ids.map(id => ({ id, model: stage.userModel || 'Admin' }));
                break;
            }

            case 'Role':
                if (stage.roleID) {
                    const assignments = await PermissionAssignment.find({
                        roles: stage.roleID,
                        $or: [
                            { scopeOrganizationIDs: instance.organizationID },
                            { scopeOrganizationIDs: { $eq: [] } },
                            { scopeOrganizationIDs: { $exists: false } }
                        ]
                    });
                    reviewers = assignments.map(a => ({ id: a.user, model: a.userModel }));
                }
                break;

            case 'Permission':
                if (stage.requiredPermission) {
                    const assignments = await PermissionAssignment.find({
                        flattenedPermissions: stage.requiredPermission,
                        $or: [
                            { scopeOrganizationIDs: instance.organizationID },
                            { scopeOrganizationIDs: { $size: 0 } },
                            { scopeOrganizationIDs: { $exists: false } }
                        ]
                    });
                    reviewers = assignments.map(a => ({ id: a.user, model: a.userModel }));
                }
                break;

            case 'DepartmentHead': {
                const emp = await Employee.findById(instance.requesterID).populate('department');
                if (emp && emp.reportingManagerIDs?.length > 0) {
                    reviewers = emp.reportingManagerIDs.map(id => ({ id, model: 'Employee' }));
                }
                break;
            }
        }

        // Apply fallbacks if primary reviewer list is empty
        if (reviewers.length === 0) {
            if (stage.fallbackType === 'Role' && stage.fallbackRoleID) {
                const assignments = await PermissionAssignment.find({
                    roles: stage.fallbackRoleID,
                    $or: [
                        { scopeOrganizationIDs: instance.organizationID },
                        { scopeOrganizationIDs: { $eq: [] } },
                        { scopeOrganizationIDs: { $exists: false } }
                    ]
                });
                reviewers = assignments.map(a => ({ id: a.user, model: a.userModel }));
            } else if (stage.fallbackType === 'SpecificUser' && stage.fallbackUserID) {
                reviewers = [{ id: stage.fallbackUserID, model: 'Admin' }];
            }
        }

        return reviewers;
    } catch (error) {
        console.error("Error getting reviewers:", error);
        return [];
    }
};

/**
 * Notify authorized reviewers
 */
const notifyReviewers = async (instance, reviewers) => {
    if (!reviewers.length) return;

    await NotificationService.emit({
        type: 'workflowActionRequired',
        orgID: instance.organizationID,
        title: `Approval Required: ${instance.targetModel}`,
        body: `New ${instance.targetModel} request requires your review at Stage ${instance.currentLevel}.`,
        recipients: reviewers.map(r => ({ user: r.id, userType: r.model })),
        link: '/admin/dashboard/approval-flows',
        relatedModel: instance.targetModel,
        relatedId: instance.targetID
    });
};

/**
 * Process an approval/rejection action with full transaction safety.
 * Uses a MongoDB session so a crash mid-workflow leaves no partial state.
 */
export const processWorkflowAction = async ({ instanceId, reviewerId, reviewerModel, reviewerName, action, remarks }) => {
    // The session MUST come from the same connection the (tenant-routed) models use,
    // else the transaction and the queries run on different connections.
    const session = await (getTenantConn() || mongoose.connection).startSession();
    try {
        let result;
        await session.withTransaction(async () => {
            const instance = await WorkflowInstance.findById(instanceId).populate('workflowID').session(session);
            if (!instance) throw new Error("Workflow instance not found");

            instance.stagesHistory.push({
                level: instance.currentLevel,
                status: action === 'APPROVE' ? 'Approved' : 'Rejected',
                reviewerID: reviewerId,
                reviewerModel: reviewerModel,
                reviewerName: reviewerName,
                remarks: remarks
            });

            if (action === 'REJECT') {
                // A single rejection ends the stage immediately regardless of approvalMode — a
                // stage requiring unanimous approval does NOT require unanimous rejection; one
                // veto is enough, matching standard practice everywhere this was researched
                // (see Docs/APPROVAL_WORKFLOW_ESCALATION_AND_QUORUM_PLAN.md).
                instance.status = 'Rejected';
                instance.authorizedReviewerIDs = [];
                await instance.save({ session });
                result = { status: 'Rejected', finalized: true };
                return; // finalization happens outside transaction (it touches other collections)
            }

            // 'ALL' (unanimous) stages don't advance on the first approval — they need every
            // reviewer who was authorized when the stage opened to sign off. This reviewer is
            // removed from authorizedReviewerIDs (so HandleGetMyPendingTasks's existing
            // authorizedReviewerIDs-based query stops showing it to them for free — same
            // semantics as someone outside the reviewer set entirely); if anyone else is still
            // pending, the stage stays open at the SAME level and we stop here.
            const stage = instance.workflowID.stages.find(s => s.level === instance.currentLevel);
            if (stage?.approvalMode === 'ALL') {
                instance.currentLevelApprovals.push({ reviewerID: reviewerId, reviewerModel, reviewerName, remarks });
                instance.authorizedReviewerIDs = instance.authorizedReviewerIDs.filter(
                    id => id.toString() !== reviewerId.toString()
                );
                if (instance.authorizedReviewerIDs.length > 0) {
                    await instance.save({ session });
                    result = { status: instance.status, finalized: false, waitingOnMore: true };
                    return;
                }
                // Everyone required has now approved — fall through to the normal
                // advance/finalize logic below, same as an 'ANY' stage's single approval.
            }

            const nextStage = instance.workflowID.stages.find(s => s.level === instance.currentLevel + 1);
            if (nextStage) {
                instance.currentLevel += 1;
                instance.status = 'In Progress';
                await instance.save({ session });
                result = { status: 'In Progress', finalized: false };
            } else {
                instance.status = 'Approved';
                instance.authorizedReviewerIDs = [];
                await instance.save({ session });
                result = { status: 'Approved', finalized: true };
            }
        });

        // A partial 'ALL'-mode approval never advances a level — checkAndAdvanceWorkflow would
        // wrongly RE-RESOLVE and reset authorizedReviewerIDs back to the full original set,
        // undoing the removal above. Return early instead.
        if (result.waitingOnMore) return result;

        // Post-transaction: advance to next stage or finalize
        if (result.status === 'In Progress') {
            return await checkAndAdvanceWorkflow(instanceId);
        }

        if (result.finalized) {
            const finalInstance = await WorkflowInstance.findById(instanceId);
            await handleWorkflowFinalization(finalInstance);
        }

        return result;
    } catch (error) {
        console.error("Error in processWorkflowAction:", error);
        throw error;
    } finally {
        session.endSession();
    }
};

/**
 * Resolve the escalation-target reviewers for a stage's escalateTo setting. Mirrors the
 * SkipLevelManager/Role/SpecificUser resolution getStageReviewers already has for a stage's
 * primary `type` — kept separate (not reused via a shared call) because it's keyed off a
 * different field (`escalateTo`, not `type`) and only needs 3 of the 6 reviewer types.
 */
const getEscalationReviewers = async (instance, stage) => {
    switch (stage.escalateTo) {
        case 'SkipLevelManager': {
            const prevEntry = instance.stagesHistory.find(
                h => h.level === instance.currentLevel - 1 && h.status === 'Approved'
            );
            if (prevEntry?.reviewerModel === 'Employee' && prevEntry.reviewerID) {
                const prevApprover = await Employee.findById(prevEntry.reviewerID);
                if (prevApprover?.reportingManagerIDs?.length > 0) {
                    return prevApprover.reportingManagerIDs.map(id => ({ id, model: 'Employee' }));
                }
            }
            return [];
        }
        case 'Role': {
            if (!stage.escalationRoleID) return [];
            const assignments = await PermissionAssignment.find({
                roles: stage.escalationRoleID,
                $or: [
                    { scopeOrganizationIDs: instance.organizationID },
                    { scopeOrganizationIDs: { $eq: [] } },
                    { scopeOrganizationIDs: { $exists: false } }
                ]
            });
            return assignments.map(a => ({ id: a.user, model: a.userModel }));
        }
        case 'SpecificUser': {
            const ids = stage.escalationUserIDs?.length ? stage.escalationUserIDs : (stage.escalationUserID ? [stage.escalationUserID] : []);
            return ids.map(id => ({ id, model: stage.escalationUserModel || 'Admin' }));
        }
        default:
            return [];
    }
};

/**
 * SLA-escalation sweep — called from a cron job (services/notificationScheduler.js), once per
 * tenant. Finds instances whose CURRENT stage has escalateAfterDays configured and has sat with
 * no action past that window, and WIDENS authorizedReviewerIDs to include the escalation
 * target. Never auto-approves anything — a human still has to act, just possibly a different
 * one. Idempotent per level via escalatedLevels. See
 * Docs/APPROVAL_WORKFLOW_ESCALATION_AND_QUORUM_PLAN.md.
 */
export const escalateStaleInstances = async () => {
    const instances = await WorkflowInstance.find({
        status: { $in: ['Pending', 'In Progress'] }
    }).populate('workflowID');

    let escalatedCount = 0;
    for (const instance of instances) {
        try {
            if (!instance.workflowID) continue;
            const stage = instance.workflowID.stages.find(s => s.level === instance.currentLevel);
            if (!stage || !stage.escalateAfterDays || !stage.escalateTo) continue;
            if (instance.escalatedLevels?.includes(instance.currentLevel)) continue;

            const enteredAt = instance.currentLevelEnteredAt || instance.createdAt;
            const ageMs = Date.now() - new Date(enteredAt).getTime();
            if (ageMs < stage.escalateAfterDays * 86400000) continue;

            const escalationReviewers = await getEscalationReviewers(instance, stage);
            // Exclude the requester (same segregation-of-duties rule as every other reviewer
            // resolution) and anyone already authorized — nothing left to widen to.
            const newReviewers = escalationReviewers.filter(r =>
                r.id.toString() !== instance.requesterID.toString() &&
                !instance.authorizedReviewerIDs.some(id => id.toString() === r.id.toString())
            );
            if (!newReviewers.length) continue;

            instance.authorizedReviewerIDs = [...instance.authorizedReviewerIDs, ...newReviewers.map(r => r.id)];
            instance.escalatedLevels = [...(instance.escalatedLevels || []), instance.currentLevel];
            instance.stagesHistory.push({
                level: instance.currentLevel,
                status: 'Escalated',
                reviewerModel: 'System',
                reviewerName: 'SLA Escalation',
                remarks: `No action for ${stage.escalateAfterDays} day(s) — escalated to ${newReviewers.length} additional reviewer(s).`
            });
            await instance.save();

            await NotificationService.emit({
                type: 'workflowActionRequired',
                orgID: instance.organizationID,
                title: `Escalated: ${instance.targetModel} approval overdue`,
                body: `No action for ${stage.escalateAfterDays} day(s) — this request now also needs your review.`,
                recipients: newReviewers.map(r => ({ user: r.id, userType: r.model })),
                link: '/admin/dashboard/approval-flows',
                relatedModel: instance.targetModel,
                relatedId: instance.targetID
            });

            escalatedCount++;
        } catch (err) {
            console.error(`[WorkflowEscalation] instance ${instance._id}:`, err.message);
        }
    }
    return escalatedCount;
};
