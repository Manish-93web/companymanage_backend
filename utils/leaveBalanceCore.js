// Shared leave-balance core — the single source of truth for the Model-2 balance
// computation and the approval/rejection balance mutation, used by ALL THREE approval
// routes: HandleUpdateLeavebyHR (single), HandleBulkUpdateLeaves (bulk), and the workflow
// finalization in workflowHandlers.js.
//
// This module deliberately handles BALANCE ONLY — it never touches attendance. Each caller
// keeps its own attendance link/unlink step (they differ slightly), so this util has no
// dependency on the controller and stays cycle-free.

import { Leave } from "../models/Leave.model.js"
import { Employee } from "../models/Employee.model.js"
import { getEffectiveGrant } from "./leaveProRata.js"
import { calculateLeaveDays } from "./leaveCalculations.js"
import { getOnLeaveStatusesForEmployee } from "./leaveStatus.js"
import { getPlanContext, applyPlanOverrideToLeaveType } from "./leavePlanResolver.js"
import { sumAdjustments } from "./leaveAdjustmentEngine.js"

// Model-2 available balance for one leave type:
//   available = openingBalance + grant − manualTaken − systemTaken − encashedDays   (clamped ≥ 0)
// systemTaken = sum of OTHER approved leaves of this type (excludes excludeLeaveId — the leave
// currently being acted on — so it isn't double-counted).
// The F2 per-plan maxDays override is applied here (via getPlanContext) so the approval grant
// matches the create/validation + employee-view paths — required by the entitlement-parity rule
// (no-plan orgs resolve override→null, so this is behaviour-neutral for them).
export const computeModel2Available = async (employee, leaveTypeDoc, leaveTypeId, excludeLeaveId) => {
    const balanceEntry = employee.leaveBalance.find(e => e.leaveType.toString() === leaveTypeId.toString());
    const openingBalance = balanceEntry ? (balanceEntry.openingBalance || 0) : 0;
    const manualTaken = balanceEntry ? (balanceEntry.taken || 0) : 0;
    const encashedDays = balanceEntry ? (balanceEntry.encashedDays || 0) : 0;

    const planCtx = await getPlanContext(employee);
    const override = planCtx.overrides.get(leaveTypeId.toString()) || null;
    const ltForCalc = applyPlanOverrideToLeaveType(leaveTypeDoc, override);
    const allocated = getEffectiveGrant(ltForCalc, balanceEntry, employee, { planOverride: override });
    // F3 manual HR adjustments — must match the employee-facing balance display
    // (leaveBalanceList.js) and the create-leave validation (Leave.controller.js), or an
    // approval can reject a leave the employee was correctly allowed to apply for.
    const adjustmentDays = await sumAdjustments(employee._id, leaveTypeId);

    // Which statuses count as "taken" is org-configurable (WorkingHours.leaveApprovalMode).
    // Default 'FinalApproval' → ['Approved'] (behaviour-neutral vs the historical hardcoded value).
    // Resolved from the EMPLOYEE's `leavePolicyOrgID`, so a deputed employee's balance counts the
    // same statuses their calendar and payroll do (utils/leaveStatus.js).
    const otherApproved = await Leave.find({
        employee: employee._id, leaveType: leaveTypeId, status: { $in: await getOnLeaveStatusesForEmployee(employee) }, _id: { $ne: excludeLeaveId }
    }).select("startdate enddate isHalfDay lopDays");
    // LOP-flagged days were never deducted from balance — exclude them from "taken".
    const systemTaken = otherApproved.reduce((sum, l) =>
        sum + Math.max(0, calculateLeaveDays(l.startdate, l.enddate, l.isHalfDay) - (l.lopDays || 0)), 0
    );
    return { available: Math.max(0, openingBalance + allocated + adjustmentDays - manualTaken - systemTaken - encashedDays), balanceEntry };
};

// Apply the BALANCE effect of an approval/rejection transition for ONE leave (no attendance).
// Only a final "Approved" (from a non-Approved state) deducts; "Rejected" OR "Pending" of a
// prior-"Approved" restores (reverting an approved leave back to Pending un-deducts the same
// way rejecting it does — Pending is never counted as "on leave"). Returns:
//   { ok:true }                                  → proceed
//   { ok:false, code:'INSUFFICIENT', message }   → balance can't cover the request
//   { ok:false, code:'CONFLICT', message }       → concurrent modification, retry
//
// enforceSufficiency (default true): direct HR/Admin/bulk approvals validate and may reject.
// enforceSufficiency:false — for the WORKFLOW finalization, where the approval decision is
// already final and cannot be rejected: never returns {ok:false}; instead it guarantees a
// balance entry exists and CLAMPS at 0 so the cached balance can never go negative.
export const applyLeaveBalanceDeduction = async ({
    employee, leaveTypeDoc, leaveTypeId, daysRequested, targetStatus, previousStatus, excludeLeaveId, enforceSufficiency = true, lopDays = 0,
}) => {
    // The LOP portion of a leave was never priced against this type's balance (see
    // Leave.controller.js HandleCreateLeave's negative-balance/auto-LOP handling) — only the
    // payable remainder should ever be deducted or restored. compOff/unpaid types ignore this
    // (auto-LOP only applies to standard paid leave types), so daysRequested is used there.
    const payableDays = Math.max(0, daysRequested - (lopDays || 0));

    if (targetStatus === "Approved" && previousStatus !== "Approved") {
        if (leaveTypeDoc.isCompOff) {
            const compOffBalance = employee.compOffBalance || 0;
            if (compOffBalance < daysRequested && enforceSufficiency) {
                return { ok: false, code: 'INSUFFICIENT', message: `Insufficient Comp-Off balance. Available: ${compOffBalance} day(s), Requested: ${daysRequested}` };
            }
            employee.compOffBalance = Math.max(0, compOffBalance - daysRequested);
            await employee.save();
            return { ok: true };
        }

        if (leaveTypeDoc.isPaid === false) {
            // Unpaid (LWP) leave types have no quota/balance concept — nothing to
            // deduct from employee.leaveBalance[]. The day's pay impact is handled
            // separately by the payroll engine's unpaidLeaveMap logic (untouched here).
            return { ok: true };
        }

        if (payableDays === 0) {
            // Fully LOP (e.g. balance was already 0 at application time) — nothing to deduct.
            return { ok: true };
        }

        const { available, balanceEntry } = await computeModel2Available(employee, leaveTypeDoc, leaveTypeId, excludeLeaveId);
        if (available < payableDays && enforceSufficiency) {
            return { ok: false, code: 'INSUFFICIENT', message: `Insufficient leave balance. Available: ${available} day(s), Requested: ${payableDays}` };
        }

        // Atomic deduct from the write-through cache to prevent concurrent over-approval.
        let atomicResult = await Employee.findOneAndUpdate(
            { _id: employee._id, leaveBalance: { $elemMatch: { leaveType: leaveTypeId, balance: { $gte: payableDays } } } },
            { $inc: { 'leaveBalance.$.balance': -payableDays } }
        );
        if (!atomicResult) {
            // Cache uninitialized (0) or entry missing — sync from computed, then retry once.
            if (balanceEntry) {
                await Employee.updateOne({ _id: employee._id, 'leaveBalance.leaveType': leaveTypeId }, { $set: { 'leaveBalance.$.balance': available } });
            } else {
                await Employee.updateOne({ _id: employee._id }, { $push: { leaveBalance: { leaveType: leaveTypeId, openingBalance: 0, balance: available, taken: 0 } } });
            }
            atomicResult = await Employee.findOneAndUpdate(
                { _id: employee._id, leaveBalance: { $elemMatch: { leaveType: leaveTypeId, balance: { $gte: payableDays } } } },
                { $inc: { 'leaveBalance.$.balance': -payableDays } }
            );
            if (!atomicResult) {
                if (enforceSufficiency) {
                    return { ok: false, code: 'CONFLICT', message: 'Concurrent approval conflict: balance was modified by another approval. Please refresh and retry.' };
                }
                // Force mode (decision already final): clamp at 0 — the entry now exists, never go negative.
                await Employee.updateOne(
                    { _id: employee._id, 'leaveBalance.leaveType': leaveTypeId },
                    { $set: { 'leaveBalance.$.balance': Math.max(0, available - payableDays) } }
                );
            }
        }
        return { ok: true };
    }

    if ((targetStatus === "Rejected" || targetStatus === "Pending") && previousStatus === "Approved") {
        if (leaveTypeDoc.isCompOff) {
            employee.compOffBalance = (employee.compOffBalance || 0) + daysRequested;
            await employee.save();
            return { ok: true };
        }
        if (leaveTypeDoc.isPaid === false) {
            // Nothing was deducted on approval (see the Approved branch above), so
            // there's nothing to restore on rejection either.
            return { ok: true };
        }
        if (payableDays === 0) {
            return { ok: true };
        }
        const restoreResult = await Employee.updateOne(
            { _id: employee._id, 'leaveBalance.leaveType': leaveTypeId },
            { $inc: { 'leaveBalance.$.balance': payableDays } }
        );
        if (restoreResult.matchedCount === 0) {
            // No matching cache entry — resync from dynamic computation
            const { available } = await computeModel2Available(employee, leaveTypeDoc, leaveTypeId, excludeLeaveId);
            await Employee.updateOne(
                { _id: employee._id, 'leaveBalance.leaveType': leaveTypeId },
                { $set: { 'leaveBalance.$.balance': available } }
            ).catch(e => console.error("[LeaveBalance] Restore resync failed:", e.message));
        }
        return { ok: true };
    }

    // No balance effect for this transition (e.g. Pending → Manager Approved, no-op).
    return { ok: true };
};
