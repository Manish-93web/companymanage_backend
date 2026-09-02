import { Leave } from '../models/Leave.model.js';
import { Employee } from '../models/Employee.model.js';
import { LeaveType } from '../models/LeaveType.model.js';
import { getHolidaysAndWeeklyOffs } from './leaveDayContext.js';
import { Attendance } from '../models/Attendance.model.js';
import { WorkingHours } from '../models/WorkingHours.model.js';
import { calculateLeaveDays } from './leaveCalculations.js';
import { applyLeaveBalanceDeduction } from './leaveBalanceCore.js';
import { isFullWeeklyOffForEmployee } from './weeklyOffs.js';
import { fetchAncestorOrganizationIds } from './hierarchy.js';
import NotificationService from './NotificationService.js';

// Where the requester goes to see THEIR OWN request — one per targetModel this workflow
// engine finalizes (see the targetModel === '...' branches in handleWorkflowFinalization
// below). Falls back to /dashboard/leaves for any future targetModel added here without a
// matching entry, rather than breaking the notification.
const REQUEST_STATUS_LINKS = {
    Leave: '/dashboard/leaves',
    Loan: '/dashboard/my-loans',
    Resignation: '/dashboard/resignation',
    LeaveBalanceAdjustmentRequest: '/dashboard/my-leave-balances',
    Reimbursement: '/dashboard/my-reimbursements',
};

const notifyRequester = async ({ requesterID, requesterModel, orgID, targetModel, status, targetID }) => {
    try {
        const isApproved = status === 'Approved';
        await NotificationService.emit({
            type: isApproved ? 'requestApproved' : 'requestRejected',
            orgID,
            title: `${targetModel} ${isApproved ? 'Approved' : 'Rejected'}`,
            body: `Your ${targetModel} request has been ${isApproved ? 'approved' : 'rejected'}.`,
            recipients: [{ user: requesterID, userType: requesterModel }],
            link: REQUEST_STATUS_LINKS[targetModel] || '/dashboard/leaves',
            relatedModel: targetModel,
            relatedId: targetID
        });
    } catch (_) { /* non-fatal */ }
};

/**
 * Normalizes a date to midnight UTC.
 * MUST use setUTCHours (not setHours): the normalized date is persisted as the
 * Attendance `date` field, and leave dates are UTC-midnight. Local setHours on a
 * non-UTC server (e.g. IST) shifted leave-attendance records back a day.
 */
const normalizeDate = (date) => {
    const d = new Date(date);
    d.setUTCHours(0, 0, 0, 0);
    return d;
};


/**
 * Link leave to attendance.
 */
const linkLeaveToAttendance = async (leave, leaveTypeDoc, employee, orgID) => {
    const { holidays, employeeSource, orgSource } = await getHolidaysAndWeeklyOffs(orgID, leave.startdate, leave.enddate, employee);
    const holidayTimestamps = new Set(holidays.map(h => normalizeDate(h.date).getTime()));
    const current = normalizeDate(leave.startdate);
    const end = normalizeDate(leave.enddate);

    while (current <= end) {
        const t = current.getTime();
        if (!holidayTimestamps.has(t)) {
            const isWeeklyOff = isFullWeeklyOffForEmployee(current, employeeSource, orgSource);
            if (!isWeeklyOff) {
                const existingRecord = await Attendance.findOne({ employee: leave.employee, date: new Date(current) });
                const update = { 'overrideDetails.linkedLeaveID': leave._id };
                if (!existingRecord || !existingRecord.overrideStatus) {
                    const status = leaveTypeDoc.isCompOff ? 'CO' : (leave.isHalfDay ? 'Half Day' : 'Leave-Adjust');
                    if (existingRecord) {
                         await Attendance.findByIdAndUpdate(existingRecord._id, { 
                            $set: { 
                                overrideStatus: status, 
                                ...update,
                                'overrideDetails.reason': `Leave approved via Workflow`,
                                'overrideDetails.markedBy': 'System'
                            } 
                        });
                    } else {
                        await Attendance.create({
                            employee: leave.employee,
                            date: new Date(current),
                            organizationID: orgID,
                            overrideStatus: status,
                            overrideDetails: {
                                linkedLeaveID: leave._id,
                                reason: `Leave approved via Workflow`,
                                markedBy: 'System',
                                markedAt: new Date()
                            }
                        });
                    }
                }
            }
        }
        current.setDate(current.getDate() + 1);
    }
};

/**
 * Main switchboard for finalized actions
 */
export const handleWorkflowFinalization = async (instance) => {
    const { targetID, targetModel, status, organizationID, stagesHistory } = instance;
    const lastHistory = stagesHistory[stagesHistory.length - 1];
    const finalRemark = lastHistory?.remarks || "";
    // Captured by whichever branch below actually runs, persisted onto the instance at the
    // end — Undo (reverseWorkflowFinalization) restores THIS exact value rather than
    // guessing a single hardcoded default per model. Matters because some target models have
    // a genuine intermediate status independent of this workflow's own stages — e.g.
    // Resignation's 'Acknowledged' (set by a separate HandleAcknowledgeResignation action
    // that can happen before this workflow ever finalizes) — a hardcoded reset would silently
    // discard that milestone on undo.
    let previousTargetStatus = null;

    if (targetModel === 'Leave') {
        const leave = await Leave.findById(targetID).populate('leaveType');
        if (!leave) return;
        previousTargetStatus = leave.status;

        // Populate legacy approval fields so older clients reading approvedby/approvedByName still work
        const lastStage = stagesHistory[stagesHistory.length - 1];
        if (lastStage && lastStage.reviewerModel !== 'System') {
            leave.approvedby = lastStage.reviewerID;
            leave.approvedByType = lastStage.reviewerModel;
            leave.approvedByName = lastStage.reviewerName || '';
            if (!Array.isArray(leave.approvalHistory)) leave.approvalHistory = [];
            leave.approvalHistory.push({
                stage: 'Workflow',
                status: status === 'Approved' ? 'Approved' : 'Rejected',
                approvedBy: lastStage.reviewerID,
                approvedByType: lastStage.reviewerModel,
                approvedByName: lastStage.reviewerName || '',
                remark: finalRemark,
                at: new Date()
            });
        }

        if (status === 'Approved') {
            const employee = await Employee.findById(leave.employee);
            const { holidays, employeeSource, orgSource, sandwichRuleEnabled } = await getHolidaysAndWeeklyOffs(organizationID, leave.startdate, leave.enddate, employee);
            const weeklyOffs = { employeeSource, orgSource };
            const daysRequested = calculateLeaveDays(leave.startdate, leave.enddate, leave.isHalfDay, holidays, weeklyOffs, sandwichRuleEnabled);

            // Shared balance core in FORCE mode — the approval decision is already final at
            // finalization, so it never rejects; it ensures the balance entry exists and clamps
            // at 0 (fixes the prior bugs: silent no-deduct when no entry, and negative balance).
            // Idempotent: passing previousStatus=leave.status makes it a no-op if already Approved.
            await applyLeaveBalanceDeduction({
                employee, leaveTypeDoc: leave.leaveType, leaveTypeId: leave.leaveType._id,
                daysRequested, targetStatus: 'Approved', previousStatus: leave.status,
                excludeLeaveId: leave._id, enforceSufficiency: false, lopDays: leave.lopDays || 0,
            });

            leave.status = 'Approved';
            leave.remark = finalRemark;
            await leave.save();

            await linkLeaveToAttendance(leave, leave.leaveType, employee, organizationID);
        } else if (status === 'Rejected') {
            // Bug fix: if the leave was already in 'Approved' state when the
            // workflow rejects it (e.g. re-opened workflow, late rejection
            // after first-tier approval already deducted balance), the cached
            // leaveBalance.balance was decremented but NEVER restored — leaving
            // the employee permanently short on balance for a rejected leave.
            if (leave.status === 'Approved') {
                const employee = await Employee.findById(leave.employee);
                const { holidays, employeeSource, orgSource, sandwichRuleEnabled } = await getHolidaysAndWeeklyOffs(organizationID, leave.startdate, leave.enddate, employee);
                const weeklyOffs = { employeeSource, orgSource };
                const daysRequested = calculateLeaveDays(leave.startdate, leave.enddate, leave.isHalfDay, holidays, weeklyOffs, sandwichRuleEnabled);

                // Shared balance core — restore (force mode, never rejects).
                await applyLeaveBalanceDeduction({
                    employee, leaveTypeDoc: leave.leaveType, leaveTypeId: leave.leaveType._id,
                    daysRequested, targetStatus: 'Rejected', previousStatus: 'Approved',
                    excludeLeaveId: leave._id, enforceSufficiency: false, lopDays: leave.lopDays || 0,
                });

                // Unlink the attendance overrides this leave previously created
                try {
                    const { Attendance } = await import('../models/Attendance.model.js');
                    await Attendance.updateMany(
                        { 'overrideDetails.linkedLeaveID': leave._id },
                        { $unset: { overrideStatus: "", overrideDetails: "" } }
                    );
                } catch (_) { /* non-fatal */ }
            }

            leave.status = 'Rejected';
            leave.remark = finalRemark;
            await leave.save();
        }
    }

    if (targetModel === 'Loan') {
        const { Loan } = await import('../models/Loan.model.js');
        const loan = await Loan.findById(targetID);
        if (loan) {
            previousTargetStatus = loan.status;
            loan.status = status === 'Approved' ? 'Approved' : 'Rejected';
            if (status === 'Rejected') loan.rejectionReason = finalRemark;
            await loan.save();
        }
    }

    if (targetModel === 'Resignation') {
        const { Resignation } = await import('../models/Resignation.model.js');
        const resignation = await Resignation.findById(targetID);
        if (resignation) {
            previousTargetStatus = resignation.status;
            // Approved → HR processes exit; Rejected → resignation is withdrawn
            resignation.status = status === 'Approved' ? 'Approved' : 'Rejected';
            resignation.approvalRemark = finalRemark;
            if (status === 'Approved' && lastHistory?.reviewerID) {
                resignation.approvedBy = lastHistory.reviewerID;
                resignation.approvedAt = new Date();
            }
            await resignation.save();
        }
    }

    if (targetModel === 'LeaveBalanceAdjustmentRequest') {
        const { LeaveBalanceAdjustmentRequest } = await import('../models/LeaveBalanceAdjustmentRequest.model.js');
        const request = await LeaveBalanceAdjustmentRequest.findById(targetID);
        if (request) {
            previousTargetStatus = request.status;
            if (status === 'Approved') {
                const employee = await Employee.findById(request.employeeID);
                if (employee) {
                    for (const adj of request.leaveAdjustments) {
                        const existing = employee.leaveBalance.find(lb => lb.leaveType?.toString() === adj.leaveTypeID.toString());
                        if (existing) {
                            existing.taken = adj.taken;
                            existing.openingBalance = adj.openingBalance;
                        } else {
                            employee.leaveBalance.push({ leaveType: adj.leaveTypeID, openingBalance: adj.openingBalance, taken: adj.taken, balance: 0 });
                        }
                    }
                    if (request.compOffBalance !== null && request.compOffBalance !== undefined) {
                        employee.compOffBalance = request.compOffBalance;
                    }
                    await employee.save();
                }
                request.appliedAt = new Date();
            }
            request.status = status === 'Approved' ? 'Approved' : 'Rejected';
            await request.save();
        }
    }

    if (targetModel === 'Reimbursement') {
        const { Reimbursement } = await import('../models/Reimbursement.model.js');
        const claim = await Reimbursement.findById(targetID);
        if (claim) {
            previousTargetStatus = claim.status;
            claim.status = status === 'Approved' ? 'Approved' : 'Rejected';
            claim.approvalRemark = finalRemark;
            if (status === 'Approved' && lastHistory?.reviewerID) {
                claim.approvedBy = lastHistory.reviewerID;
                claim.approvedAt = new Date();
            }
            await claim.save();
        }
    }

    // Persist so Undo can restore the exact pre-finalization status.
    if (previousTargetStatus !== null) {
        instance.metadata = { ...(instance.metadata || {}), previousTargetStatus };
        await instance.save();
    }

    // Notify requester about final outcome
    await notifyRequester({
        requesterID: instance.requesterID,
        requesterModel: instance.requesterModel,
        orgID: organizationID,
        targetModel,
        status,
        targetID
    });
};

/**
 * Reverses the side effects handleWorkflowFinalization applied — used by the Undo feature
 * (HandleUndoWorkflowAction, ApprovalWorkflow.controller.js) when the action being undone was
 * the one that finalized the instance. Restores the target document, and any cascaded state
 * (leave balance, attendance links), to what it was immediately before that finalization.
 * Does NOT touch the WorkflowInstance itself — the caller reopens the stage/history.
 */
export const reverseWorkflowFinalization = async (instance) => {
    const { targetID, targetModel, status, organizationID } = instance;
    // Set by handleWorkflowFinalization at the moment it finalized — the ACTUAL status the
    // target doc had right before finalization overwrote it. Some models have a genuine
    // intermediate status independent of this workflow (Resignation's 'Acknowledged', set by
    // a separate action that can happen before the workflow ever finalizes) — restoring a
    // single hardcoded default per model would silently discard that. Falls back to the old
    // hardcoded default only for an instance that finalized before this field existed.
    const previousTargetStatus = instance.metadata?.previousTargetStatus;

    if (targetModel === 'Leave') {
        const leave = await Leave.findById(targetID).populate('leaveType');
        if (!leave) return;

        if (status === 'Approved') {
            // Undo the deduction + attendance link the exact way a late-rejection already does.
            const employee = await Employee.findById(leave.employee);
            const { holidays, employeeSource, orgSource, sandwichRuleEnabled } = await getHolidaysAndWeeklyOffs(organizationID, leave.startdate, leave.enddate, employee);
            const weeklyOffs = { employeeSource, orgSource };
            const daysRequested = calculateLeaveDays(leave.startdate, leave.enddate, leave.isHalfDay, holidays, weeklyOffs, sandwichRuleEnabled);
            await applyLeaveBalanceDeduction({
                employee, leaveTypeDoc: leave.leaveType, leaveTypeId: leave.leaveType._id,
                daysRequested, targetStatus: 'Rejected', previousStatus: 'Approved',
                excludeLeaveId: leave._id, enforceSufficiency: false, lopDays: leave.lopDays || 0,
            });
            await Attendance.updateMany(
                { 'overrideDetails.linkedLeaveID': leave._id },
                { $unset: { overrideStatus: "", overrideDetails: "" } }
            );
        }

        leave.status = previousTargetStatus || 'Pending';
        leave.remark = '';
        if (Array.isArray(leave.approvalHistory) && leave.approvalHistory.length) leave.approvalHistory.pop();
        await leave.save();
    }

    if (targetModel === 'Loan') {
        const { Loan } = await import('../models/Loan.model.js');
        const loan = await Loan.findById(targetID);
        if (loan) {
            loan.status = previousTargetStatus || 'Pending';
            loan.rejectionReason = '';
            await loan.save();
        }
    }

    if (targetModel === 'Resignation') {
        const { Resignation } = await import('../models/Resignation.model.js');
        const resignation = await Resignation.findById(targetID);
        if (resignation) {
            resignation.status = previousTargetStatus || 'Submitted';
            resignation.approvalRemark = '';
            resignation.approvedBy = null;
            resignation.approvedAt = null;
            await resignation.save();
        }
    }

    if (targetModel === 'LeaveBalanceAdjustmentRequest') {
        const { LeaveBalanceAdjustmentRequest } = await import('../models/LeaveBalanceAdjustmentRequest.model.js');
        const request = await LeaveBalanceAdjustmentRequest.findById(targetID);
        if (request) {
            if (status === 'Approved') {
                // Restore the employee's PRE-approval snapshot — exactly what these fields
                // were captured for at submission time.
                const employee = await Employee.findById(request.employeeID);
                if (employee) {
                    const prevMap = new Map((request.previousLeaveAdjustments || []).map(p => [p.leaveTypeID?.toString(), p]));
                    for (const adj of request.leaveAdjustments) {
                        const key = adj.leaveTypeID?.toString();
                        const prev = prevMap.get(key);
                        if (prev) {
                            const existing = employee.leaveBalance.find(lb => lb.leaveType?.toString() === key);
                            if (existing) { existing.taken = prev.taken; existing.openingBalance = prev.openingBalance; }
                        } else {
                            // This leaveType entry didn't exist before — the approval created it, so undo removes it.
                            employee.leaveBalance = employee.leaveBalance.filter(lb => lb.leaveType?.toString() !== key);
                        }
                    }
                    if (request.previousCompOffBalance !== null && request.previousCompOffBalance !== undefined) {
                        employee.compOffBalance = request.previousCompOffBalance;
                    }
                    await employee.save();
                }
                request.appliedAt = null;
            }
            request.status = previousTargetStatus || 'Pending';
            await request.save();
        }
    }

    if (targetModel === 'Reimbursement') {
        const { Reimbursement } = await import('../models/Reimbursement.model.js');
        const claim = await Reimbursement.findById(targetID);
        if (claim) {
            claim.status = previousTargetStatus || 'Submitted';
            claim.approvalRemark = '';
            claim.approvedBy = null;
            claim.approvedAt = null;
            await claim.save();
        }
    }
};
