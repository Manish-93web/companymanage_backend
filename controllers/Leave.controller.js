import { Employee } from "../models/Employee.model.js"
import { HumanResources } from "../models/HR.model.js"
import { Admin } from "../models/Admin.model.js"
import { Organization } from "../models/Organization.model.js"
import { Leave } from "../models/Leave.model.js"
import { LeaveType } from "../models/LeaveType.model.js"
import { getHolidaysAndWeeklyOffs } from "../utils/leaveDayContext.js"
import { buildHolidayIndex } from "../utils/holidayResolver.js"
import { Attendance } from "../models/Attendance.model.js"
import { WorkingHours } from "../models/WorkingHours.model.js"
import { getOnLeaveStatuses, buildLeaveStatusMatch } from "../utils/leaveStatus.js"
import { calculateLeaveDays } from "../utils/leaveCalculations.js"
import { getEffectiveGrant, getPeriodStartDate } from "../utils/leaveProRata.js"
import { applyLeaveBalanceDeduction } from "../utils/leaveBalanceCore.js"
import { isFullWeeklyOffForEmployee } from "../utils/weeklyOffs.js"
import { logAction } from "../utils/logger.js"
import { fetchDescendantOrganizationIds, fetchAncestorOrganizationIds } from "../utils/hierarchy.js"
import { resolveScopedOrgIds, isOrgInScope } from "../utils/orgScopeGuard.js"
import { PermissionAssignment } from "../models/PermissionAssignment.model.js"
import { checkAndCreateArrear, getLeaveMonths } from "../utils/arrearTrigger.js"
import { resolveAssignment, resolveAssignmentsBulk, deputedInEmployeeIDs } from "../utils/assignmentResolver.js"
import { annotateDeputationBadges } from "../utils/deputationVisibility.js"
import { getEmployeeLeaveBalanceList } from "../utils/leaveBalanceList.js"
import { sumAdjustments } from "../utils/leaveAdjustmentEngine.js"


// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Normalize a date to midnight UTC so comparisons are day-accurate.
 *  MUST use setUTCHours (not setHours): leave dates are stored as UTC-midnight
 *  (date-only strings parse to `YYYY-MM-DDT00:00:00Z`) and the frontend reads the
 *  day via `record.date.split('T')[0]` (UTC). Using local setHours on a non-UTC
 *  server (e.g. IST +5:30) shifted each leave-attendance record back a day
 *  (15→14), so a 15–17 leave showed starting on the 14th. */
const normalizeDate = (date) => {
    const d = new Date(date);
    d.setUTCHours(0, 0, 0, 0);
    return d;
};



/**
 * After a leave is approved, upsert attendance records for every working day in
 * the leave range so that the salary engine sees them as Leave-Adjust days.
 * Skips holidays and weekly-offs. Overwrites any prior override (manual or otherwise) —
 * an approved leave is the newer, authoritative decision for that day.
 */
const linkLeaveToAttendance = async (leave, leaveTypeDoc, employee, orgID) => {
    const { holidays, employeeSource, orgSource } = await getHolidaysAndWeeklyOffs(
        orgID, leave.startdate, leave.enddate, employee
    );

    const holidayTimestamps = new Set(
        holidays.map(h => normalizeDate(h.date).getTime())
    );

    const current = normalizeDate(leave.startdate);
    const end = normalizeDate(leave.enddate);

    while (current <= end) {
        const t = current.getTime();

        // Skip public holidays
        if (!holidayTimestamps.has(t)) {
            // Skip weekly offs (effective-dated, per day)
            const isWeeklyOff = isFullWeeklyOffForEmployee(current, employeeSource, orgSource);

            if (!isWeeklyOff) {
                const existingRecord = await Attendance.findOne({
                    employee: leave.employee,
                    date: new Date(current)
                });

                if (existingRecord) {
                    // Approval always wins — overwrite whatever override (or lack of one) was there before.
                    const update = {
                        'overrideDetails.linkedLeaveID': leave._id,
                        overrideStatus: leaveTypeDoc.isCompOff ? 'CO' : (leave.isHalfDay ? 'Half Day' : 'Leave-Adjust'),
                        'overrideDetails.reason': `Leave approved: ${leaveTypeDoc.name}`,
                        'overrideDetails.markedBy': 'System',
                        'overrideDetails.markedAt': new Date(),
                    };
                    if (leave.isHalfDay) {
                        update['overrideDetails.halfDayPart'] = leave.halfDaySession || null;
                    }
                    await Attendance.findByIdAndUpdate(existingRecord._id, { $set: update });
                } else {
                    // Create a stub attendance record so the salary engine picks it up
                    await Attendance.create({
                        employee: leave.employee,
                        date: new Date(current),
                        organizationID: orgID,
                        logs: [],
                        overrideStatus: leaveTypeDoc.isCompOff ? 'CO' : (leave.isHalfDay ? 'Half Day' : 'Leave-Adjust'),
                        overrideDetails: {
                            linkedLeaveID: leave._id,
                            reason: `Leave approved: ${leaveTypeDoc.name}`,
                            markedBy: 'System',
                            markedAt: new Date(),
                            halfDayPart: leave.isHalfDay ? (leave.halfDaySession || null) : null
                        }
                    });
                }
            }
        }

        current.setDate(current.getDate() + 1);
    }
};

/**
 * Revert attendance override for days that were linked to a given leave ID.
 * Called when a previously-approved leave is rejected or cancelled.
 */
const unlinkLeaveFromAttendance = async (leaveId) => {
    // Clear only records whose linkedLeaveID matches this leave
    await Attendance.updateMany(
        { 'overrideDetails.linkedLeaveID': leaveId },
        {
            $set: {
                overrideStatus: null,
                'overrideDetails.linkedLeaveID': null,
                'overrideDetails.reason': null,
                'overrideDetails.markedBy': null,
                'overrideDetails.markedAt': null,
                'overrideDetails.halfDayPart': null
            }
        }
    );
};


// ---------------------------------------------------------------------------
// Leave-approval balance: the balance math lives in utils/leaveBalanceCore.js (shared with
// the workflow finalization in workflowHandlers.js). This thin wrapper adds the attendance
// link/unlink step the direct HR/Admin/bulk approval paths need. enforceSufficiency:true →
// may reject (INSUFFICIENT/CONFLICT); the caller maps that to res 400/409 or results.push.
// ---------------------------------------------------------------------------
const applyLeaveBalanceTransition = async (leave, leaveTypeDoc, employee, orgID, daysRequested, targetStatus, previousStatus) => {
    const leaveTypeId = leaveTypeDoc._id || leaveTypeDoc;
    const isApproving = targetStatus === "Approved" && previousStatus !== "Approved";
    // Covers both a straight rejection and reverting an already-Approved leave back to
    // Pending — both un-decide a leave that was previously counted as "on leave".
    const isReverting = (targetStatus === "Rejected" || targetStatus === "Pending") && previousStatus === "Approved";

    const result = await applyLeaveBalanceDeduction({
        employee, leaveTypeDoc, leaveTypeId, daysRequested, targetStatus, previousStatus,
        excludeLeaveId: leave._id, enforceSufficiency: true, lopDays: leave.lopDays || 0,
    });
    if (!result.ok) return result;

    if (isApproving) {
        try {
            await linkLeaveToAttendance(leave, leaveTypeDoc, employee, orgID);
        } catch (attErr) {
            console.error("[LeaveApproval] Attendance linking error (non-fatal):", attErr.message);
        }
    } else if (isReverting) {
        try {
            await unlinkLeaveFromAttendance(leave._id);
        } catch (attErr) {
            console.error("[LeaveRejection] Attendance unlink error (non-fatal):", attErr.message);
        }
    }
    return { ok: true };
};

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

export const HandleCreateLeave = async (req, res) => {
    try {
        const { startdate, enddate, title, reason, employeeID, leaveType, durationType, halfDaySession } = req.body

        let targetEmployeeId = employeeID || req.userId || req.EMid

        if (!targetEmployeeId) {
            return res.status(400).json({ success: false, message: "Employee ID is required" })
        }

        if (!startdate || !enddate || !title || !reason || !leaveType) {
            return res.status(400).json({ success: false, message: "All fields are required including leaveType" })
        }

        // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
        const allowedOrgIDs = [...(await resolveScopedOrgIds(req))];

        // When Manager applies leave on BEHALF of another employee, authorise only if
        // that employee is their primary subordinate (matrix can't submit-on-behalf).
        // Self-apply is always allowed. Admin bypasses. HR sticks to org-scope.
        const isSelfApply = targetEmployeeId?.toString() === (req.userId || req.EMid)?.toString();
        let employeeQuery;
        if (req.Role === "Admin") {
            employeeQuery = { _id: targetEmployeeId };
        } else if (req.Role === "Manager" && !isSelfApply) {
            employeeQuery = { _id: targetEmployeeId, reportingManagerIDs: req.EMid };
        } else {
            employeeQuery = { _id: targetEmployeeId, organizationID: { $in: allowedOrgIDs } };
        }

        const employee = await Employee.findOne(employeeQuery);

        if (!employee || employee.status !== 'Active') {
            return res.status(403).json({ success: false, message: "Leave request denied: Employee is not active, not found, or outside your authority" })
        }

        const homeOrgID = employee.organizationID;
        // Use working org during deputation so holiday calendar and leave types reflect the deputed org
        const leaveDate = new Date(startdate);
        // Phase 2 (DEPUTATION.md §3, §5.2a): the LEAVE POLICY axis, asked at the leave's own
        // date. Two corrections in one call, both flagged here through Phase 1:
        //   axis   — was `workingOrgID` (always the host); now `leavePolicyOrgID`, which
        //            defaults to the HOME org so a deputed employee keeps the leave types,
        //            quotas and balance they actually earned.
        //   window — was the whole MONTH, so a deputation starting on the 15th governed a
        //            leave taken on the 3rd. Now the specific day.
        const { leavePolicyOrgID: effectiveOrgID } = await resolveAssignment(employee, leaveDate);
        const ancestorOrgIDs = await fetchAncestorOrganizationIds(effectiveOrgID);
        const allowedTypeOrgIDs = [effectiveOrgID, homeOrgID, ...ancestorOrgIDs];

        const leaveTypeDoc = await LeaveType.findOne({
            _id: leaveType,
            $or: [
                { organizationID: { $in: allowedTypeOrgIDs } },
                { isSystemDefault: true }
            ],
            isActive: true
        })

        if (!leaveTypeDoc) {
            return res.status(404).json({ success: false, message: "Leave type not found or inactive" })
        }

        // F1+F2 eligibility gate — applies to leave application, not just balance display.
        // Blocks at submission so employees get a friendly message instead of a silent
        // approval that later causes balance confusion. Comp-off types skip this gate
        // (their eligibility is implicit in compOffBalance > 0).
        if (!leaveTypeDoc.isCompOff) {
            const { isEmployeeEligibleForLeaveType } = await import("../utils/eligibilityResolver.js")
            // Rejoin continuity: if this employee's rejoin was recorded with
            // rejoinPolicy.resetEligibility:false, the waiting-period clock should NOT
            // restart from this (new) joiningDate — use the effective (shifted-back) date
            // instead. No-op for the default (resetEligibility:true, or never rejoined).
            const { withEffectiveJoiningDateForEligibility } = await import("../utils/employmentSpellResolver.js")
            const employeeForEligibility = await withEffectiveJoiningDateForEligibility(employee)
            const eligibility = await isEmployeeEligibleForLeaveType(employeeForEligibility, leaveTypeDoc, leaveDate)
            if (!eligibility.allowed) {
                return res.status(400).json({
                    success: false,
                    message: `Cannot apply for ${leaveTypeDoc.name}: ${eligibility.reason}`,
                    eligibilityDate: eligibility.eligibilityDate || null
                })
            }
        }

        // F2 plan context — used by every getEffectiveGrant call below to apply
        // per-plan maxDaysOverride. Fetched once per request to avoid N×lookups.
        const { getPlanContext, applyPlanOverrideToLeaveType } = await import("../utils/leavePlanResolver.js")
        const planCtx = await getPlanContext(employee)

        // Determine isHalfDay based on durationType
        let finalIsHalfDay = false
        const finalDurationType = durationType || "Single Day"

        if (finalDurationType === "Half Day") {
            finalIsHalfDay = true
            if (!halfDaySession) {
                return res.status(400).json({ success: false, message: "Session (First/Second Half) is required for Half Day leave" })
            }
        } else if (leaveTypeDoc.isHalfDay && !durationType) {
            finalIsHalfDay = true
        }

        // Fetch holidays and employee weekly-offs for accurate day count
        const { holidays, employeeSource, orgSource, sandwichRuleEnabled } = await getHolidaysAndWeeklyOffs(
            effectiveOrgID, startdate, enddate, employee
        );
        const weeklyOffs = { employeeSource, orgSource }

        const daysRequested = calculateLeaveDays(startdate, enddate, finalIsHalfDay, holidays, weeklyOffs, sandwichRuleEnabled)

        // --------------- Comp-Off leave type handling ---------------
        if (leaveTypeDoc.isCompOff) {
            const compOffBalance = employee.compOffBalance || 0;
            if (compOffBalance < daysRequested) {
                // Check for setoff (fallback) leave type
                const leaveTypeWithSetoff = await LeaveType.findById(leaveType).populate('setoffLeaveTypeID')
                const setoffType = leaveTypeWithSetoff?.setoffLeaveTypeID

                if (setoffType && setoffType.isActive && !setoffType.isCompOff) {
                    // Validate setoff balance
                    const setoffEntry = employee.leaveBalance.find(e => e.leaveType.toString() === setoffType._id.toString())
                    const setoffOpening = setoffEntry ? (setoffEntry.openingBalance || 0) : 0
                    const setoffManual = setoffEntry ? (setoffEntry.taken || 0) : 0
                    const setoffEncashed = setoffEntry ? (setoffEntry.encashedDays || 0) : 0
                    const setoffOverrideCO = planCtx.overrides.get(setoffType._id?.toString()) || null
                    const setoffForCalcCO = applyPlanOverrideToLeaveType(setoffType, setoffOverrideCO)
                    const setoffAllocated = getEffectiveGrant(setoffForCalcCO, setoffEntry, employee, { planOverride: setoffOverrideCO })
                    const setoffApproved = await Leave.find({
                        employee: targetEmployeeId,
                        leaveType: setoffType._id,
                        status: 'Approved'
                    }).select("startdate enddate isHalfDay")
                    const setoffSystemTaken = setoffApproved.reduce((sum, l) =>
                        sum + calculateLeaveDays(l.startdate, l.enddate, l.isHalfDay), 0
                    )
                    const setoffBalance = Math.max(0, setoffOpening + setoffAllocated - setoffManual - setoffSystemTaken - setoffEncashed)

                    if (setoffBalance < daysRequested) {
                        const empName = `${employee.firstname} ${employee.lastname || ""}`.trim()
                        return res.status(400).json({
                            success: false,
                            message: `${empName} has insufficient Comp-Off balance (${compOffBalance} day(s)) and its setoff type ${setoffType.name} (${setoffBalance} day(s)). Requested: ${daysRequested}`
                        })
                    }

                    effectiveLeaveTypeIdSetoff = setoffType._id
                    effectiveLeaveTypeNameSetoff = setoffType.name
                    originalLeaveTypeIdSetoff = leaveType
                } else {
                    return res.status(400).json({
                        success: false,
                        message: `Insufficient Comp-Off balance. Available: ${compOffBalance} day(s), Requested: ${daysRequested}`
                    })
                }
            }
        } else if (leaveTypeDoc.isPaid === false) {
            // --------------- Unpaid (LWP) leave type handling ---------------
            // Unpaid leave types have no quota/balance concept — an application must
            // never be rejected for insufficient balance. The day's pay impact is
            // handled separately by the payroll engine's unpaidLeaveMap logic
            // (untouched here). No setoff needed since there's nothing to be short on;
            // effectiveLeaveTypeIdSetoff etc. stay undefined (var-hoisted from the
            // sibling branch below) so the resolution after this if/else falls back
            // to the original leaveType, exactly as intended.
        } else {
            // Standard leave balance check — Model 2 formula:
            // available = openingBalance + maxDays − manualTaken − systemTaken
            var effectiveLeaveTypeIdSetoff, effectiveLeaveTypeNameSetoff, originalLeaveTypeIdSetoff
            var lopDaysForLeave = 0 // negative-balance/auto-LOP shortfall (0 = fully paid, unchanged behavior)
            const balanceEntry = employee.leaveBalance.find(
                entry => entry.leaveType.toString() === leaveType.toString()
            )

            const openingBalance = balanceEntry ? (balanceEntry.openingBalance || 0) : 0
            const manualTaken = balanceEntry ? (balanceEntry.taken || 0) : 0
            const encashedDays = balanceEntry ? (balanceEntry.encashedDays || 0) : 0
            const ltOverride = planCtx.overrides.get(leaveTypeDoc._id?.toString()) || null
            const ltForCalc = applyPlanOverrideToLeaveType(leaveTypeDoc, ltOverride)
            const allocated = getEffectiveGrant(ltForCalc, balanceEntry, employee, { planOverride: ltOverride })
            // F3 manual HR adjustments — must be included here too, since the employee-facing
            // balance display (leaveBalanceList.js) already adds these in. Without this, an
            // employee whose "remaining" shown on the Apply Leave screen relies on a manual
            // adjustment gets a false "insufficient balance" rejection at submission.
            const adjustmentDays = await sumAdjustments(targetEmployeeId, leaveType, leaveDate)

            const approvedLeaves = await Leave.find({
                employee: targetEmployeeId,
                leaveType: leaveType,
                status: 'Approved'
            }).select("startdate enddate isHalfDay lopDays")

            // LOP-flagged days were never deducted from this type's balance — exclude them
            // from "taken" or a past auto-LOP leave would wrongly shrink future balance checks.
            const systemTaken = approvedLeaves.reduce((sum, l) =>
                sum + Math.max(0, calculateLeaveDays(l.startdate, l.enddate, l.isHalfDay) - (l.lopDays || 0)), 0
            )

            const currentBalance = Math.max(0, openingBalance + allocated + adjustmentDays - manualTaken - systemTaken - encashedDays)

            if (currentBalance < daysRequested) {
                // Check if this leave type has a setoff (fallback) type configured
                const leaveTypeWithSetoff = await LeaveType.findById(leaveType).populate('setoffLeaveTypeID')
                const setoffType = leaveTypeWithSetoff?.setoffLeaveTypeID
                let setoffCovers = false

                if (setoffType && setoffType.isActive && !setoffType.isCompOff) {
                    // Check setoff type balance
                    const setoffEntry = employee.leaveBalance.find(e => e.leaveType.toString() === setoffType._id.toString())
                    const setoffOpening = setoffEntry ? (setoffEntry.openingBalance || 0) : 0
                    const setoffManual = setoffEntry ? (setoffEntry.taken || 0) : 0
                    const setoffEncashed = setoffEntry ? (setoffEntry.encashedDays || 0) : 0
                    const setoffOverride2 = planCtx.overrides.get(setoffType._id?.toString()) || null
                    const setoffForCalc2 = applyPlanOverrideToLeaveType(setoffType, setoffOverride2)
                    const setoffAllocated = getEffectiveGrant(setoffForCalc2, setoffEntry, employee, { planOverride: setoffOverride2 })
                    const setoffAdjustmentDays = await sumAdjustments(targetEmployeeId, setoffType._id, leaveDate)

                    const setoffApproved = await Leave.find({
                        employee: targetEmployeeId,
                        leaveType: setoffType._id,
                        status: 'Approved'
                    }).select("startdate enddate isHalfDay lopDays")

                    const setoffSystemTaken = setoffApproved.reduce((sum, l) =>
                        sum + Math.max(0, calculateLeaveDays(l.startdate, l.enddate, l.isHalfDay) - (l.lopDays || 0)), 0
                    )
                    const setoffBalance = Math.max(0, setoffOpening + setoffAllocated + setoffAdjustmentDays - setoffManual - setoffSystemTaken - setoffEncashed)

                    if (setoffBalance >= daysRequested) {
                        setoffCovers = true
                        // Auto-setoff: use setoff type, record original
                        effectiveLeaveTypeIdSetoff = setoffType._id
                        effectiveLeaveTypeNameSetoff = setoffType.name
                        originalLeaveTypeIdSetoff = leaveType
                    }
                }

                if (!setoffCovers) {
                    // Neither this type's own balance nor its setoff (if any) fully covers the
                    // request. Last resort before a hard reject: the negative-balance/auto-LOP
                    // policy — opt-in per leave type, defaults to today's hard-reject behavior.
                    const shortfall = daysRequested - currentBalance
                    const policy = leaveTypeDoc.negativeBalancePolicy
                    const capOk = !policy?.maxNegativeDays || shortfall <= policy.maxNegativeDays
                    if (policy?.allowNegative && capOk) {
                        lopDaysForLeave = shortfall
                        // Falls through — leave proceeds against the ORIGINAL leaveType (no
                        // setoff redirect), with the excess days flagged Loss-of-Pay below.
                    } else {
                        const empName = `${employee.firstname} ${employee.lastname || ""}`.trim()
                        const message = setoffType
                            ? `${empName} has insufficient balance for ${leaveTypeDoc.name} (${currentBalance} day(s)) and its setoff type ${setoffType.name}. Requested: ${daysRequested}`
                            : `${empName} has ${currentBalance} ${leaveTypeDoc.name} leave(s) remaining. Requested: ${daysRequested}`
                        return res.status(400).json({ success: false, message })
                    }
                }
            }
        }

        // Resolve effective leave type (may have been changed by setoff logic)
        const effectiveLeaveTypeId = typeof effectiveLeaveTypeIdSetoff !== 'undefined' ? effectiveLeaveTypeIdSetoff : leaveType
        const effectiveLeaveTypeName = typeof effectiveLeaveTypeNameSetoff !== 'undefined' ? effectiveLeaveTypeNameSetoff : leaveTypeDoc.name
        const originalLeaveTypeId = typeof originalLeaveTypeIdSetoff !== 'undefined' ? originalLeaveTypeIdSetoff : null
        const setoffApplied = !!originalLeaveTypeId

        // ── Overlap check ─────────────────────────────────────────────────────────
        // Reject if employee already has a Pending or Approved leave that overlaps
        // the requested date range (any overlap: existing.start <= new.end AND existing.end >= new.start)
        const overlappingLeave = await Leave.findOne({
            employee: targetEmployeeId,
            status: { $in: ['Pending', 'Approved'] },
            startdate: { $lte: new Date(enddate) },
            enddate:   { $gte: new Date(startdate) }
        }).populate('leaveType', 'name').lean();

        if (overlappingLeave) {
            const overlapStart = new Date(overlappingLeave.startdate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
            const overlapEnd   = new Date(overlappingLeave.enddate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
            return res.status(400).json({
                success: false,
                message: `Overlapping leave exists: a ${overlappingLeave.status} "${overlappingLeave.leaveType?.name || 'leave'}" already covers ${overlapStart} – ${overlapEnd}. Please withdraw it or choose non-overlapping dates.`,
                overlappingLeaveID: overlappingLeave._id
            });
        }

        const finalLopDays = typeof lopDaysForLeave !== 'undefined' ? lopDaysForLeave : 0

        const leave = await Leave.create({
            employee: targetEmployeeId,
            startdate: new Date(startdate),
            enddate: new Date(enddate),
            title,
            reason,
            leaveType: effectiveLeaveTypeId,
            originalLeaveTypeID: originalLeaveTypeId,
            durationType: finalDurationType,
            halfDaySession: finalIsHalfDay ? halfDaySession : undefined,
            isHalfDay: finalIsHalfDay,
            organizationID: homeOrgID,
            lopDays: finalLopDays
        })

        // ── Dynamic Workflow Integration ─────────────────────────────────────────
        const { initiateWorkflow } = await import("../utils/workflowEngine.js");
        const workflowInstance = await initiateWorkflow({
            event: 'LEAVE_REQUEST',
            orgId: effectiveOrgID,
            targetId: leave._id,
            targetModel: 'Leave',
            requesterId: targetEmployeeId
        });

        if (workflowInstance) {
            leave.workflowInstanceID = workflowInstance._id;
            leave.status = 'Pending'; // Explicitly set to Pending for visibility
            await leave.save();
        } else {
            // No workflow defined — fallback to legacy logic (auto-approve if by Admin, else Pending)
            // But usually, no workflow means it stays Pending until HR manually approves?
            // Existing logic:
            leave.status = 'Pending';
            await leave.save();
        }

        employee.leaverequest.push(leave._id)
        await employee.save()

        const responseMsg = setoffApplied
            ? `Leave request submitted using setoff type (${effectiveLeaveTypeName}). Original type had insufficient balance.`
            : finalLopDays > 0
                ? `Leave request submitted. ${finalLopDays} of ${daysRequested} day(s) exceed your balance and will be Loss-of-Pay.`
                : "Leave request submitted successfully"

        // ── Notify managers: leave applied (non-blocking) ──
        // Primary managers are approvers. Matrix managers get an FYI only.
        // Per-recipient cross-org check: if the manager's org differs from the employee's,
        // the notification is flagged so UI/email can render a cross-company badge.
        try {
            const { default: NotificationService } = await import("../utils/NotificationService.js");
            const { resolveEmployeeManagers } = await import("../utils/managerTeamScope.js");
            const empName = `${employee.firstname} ${employee.lastname || ""}`.trim();
            const orgID = employee.organizationID;
            // Union legacy reportingManagerIDs/matrixManagerIDs WITH Team entity manager/teamLead
            const { primaryIds, matrixIds } = await resolveEmployeeManagers(employee);
            // Smart date format: single-day → "15/04/2026", multi-day → "15/04/2026 – 17/04/2026"
            const startStr = new Date(leave.startdate).toLocaleDateString('en-IN');
            const endStr = new Date(leave.enddate).toLocaleDateString('en-IN');
            const dateRange = startStr === endStr ? startStr : `${startStr} – ${endStr}`;
            const allRecipientIds = [...primaryIds, ...matrixIds];
            let crossOrgRecipients = new Set();
            if (allRecipientIds.length) {
                const mgrs = await Employee.find({ _id: { $in: allRecipientIds } }).select("_id organizationID").lean();
                for (const m of mgrs) {
                    if (m.organizationID?.toString() !== orgID?.toString()) crossOrgRecipients.add(m._id.toString());
                }
            }
            const emitOne = async (ids, title, body) => {
                // Split by cross-org flag so each group can carry the correct branding.
                const crossOrg = ids.filter(id => crossOrgRecipients.has(id));
                const sameOrg = ids.filter(id => !crossOrgRecipients.has(id));
                if (sameOrg.length) {
                    await NotificationService.emit({
                        type: "leaveApplied", orgID, title, body,
                        recipients: sameOrg.map(id => ({ user: id })),
                        link: "/team-leaves", relatedModel: "Leave", relatedId: leave._id,
                    });
                }
                if (crossOrg.length) {
                    await NotificationService.emit({
                        type: "leaveApplied", orgID,
                        title: `🔀 ${title}`,
                        body: `[Cross-Company] ${body}`,
                        recipients: crossOrg.map(id => ({ user: id })),
                        link: "/team-leaves", relatedModel: "Leave", relatedId: leave._id,
                        isCrossOrg: true, crossOrgSourceOrgID: orgID,
                    });
                }
            };
            if (primaryIds.length > 0) {
                await emitOne(primaryIds, "Leave Request", `${empName} applied for ${effectiveLeaveTypeName || "Leave"} on ${dateRange}`);
            }
            if (matrixIds.length > 0) {
                await emitOne(matrixIds, "Leave Request (FYI)", `${empName} (matrix report) applied for ${effectiveLeaveTypeName || "Leave"} on ${dateRange}. Primary manager will approve.`);
            }
        } catch (_) { /* non-fatal */ }

        logAction(req, "CREATE", "Leave", leave._id, "Leave", null, leave.toObject(),
            `Leave applied: ${effectiveLeaveTypeName || "Leave"} (${new Date(leave.startdate).toLocaleDateString('en-IN')} - ${new Date(leave.enddate).toLocaleDateString('en-IN')})${setoffApplied ? " via setoff" : ""}`);

        return res.status(200).json({ success: true, message: responseMsg, data: leave, setoffApplied })

    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

export const HandleAllLeaves = async (req, res) => {
    try {
        // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
        const allowedOrgIDs = [...(await resolveScopedOrgIds(req))];
        const query = {};
        const managerId = req.EMid || req.userId;

        // For Manager role: subordinate match authorizes visibility regardless of org
        // (cross-org reporting relationships are legitimate per the cross-org policy).
        // Includes both primary (approver) and matrix (read-only) subordinates.
        let activeEmployees;
        let managedPrimarySet = null;
        // The org filter actually applied for HR/Admin (may be narrower than `allowedOrgIDs`
        // after an explicit organizationID/hrID query param) — hoisted so the deputed-in
        // union and badge-annotation pass after this if/else read the NARROWED set, not the
        // caller's whole base scope.
        let orgFilterIDs = allowedOrgIDs;
        // Populated only for Manager (see below) — the distinct set of orgs across the
        // manager's own team, for the frontend's org-filter dropdown. Empty for HR/Admin,
        // who already source their org picker from a separate full-hierarchy endpoint.
        let teamOrganizations = [];
        if (req.Role === "Manager") {
            // Phase 2: routed through `resolveManagedEmployeeIDs` rather than an inline
            // reportingManagerIDs/matrixManagerIDs query, so a HOST manager's deputed-in
            // reports reach this list. It also picks up Team-entity membership, which the
            // inline query here never covered — a pre-existing gap this closes in passing.
            const { resolveManagedEmployeeIDs } = await import("../utils/managerTeamScope.js");
            const { allIDs, primarySet } = await resolveManagedEmployeeIDs(managerId);
            activeEmployees = await Employee.find({ _id: { $in: allIDs }, status: 'Active' })
                .select("_id reportingManagerIDs matrixManagerIDs organizationID");
            managedPrimarySet = primarySet;

            // Distinct orgs across the FULL managed set, computed BEFORE the organizationID
            // narrowing below — so the dropdown's own option list never shrinks to just
            // whichever org is currently selected.
            const distinctOrgIds = [...new Set(activeEmployees.map(e => e.organizationID?.toString()).filter(Boolean))];
            if (distinctOrgIds.length > 0) {
                teamOrganizations = await Organization.find({ _id: { $in: distinctOrgIds } }).select("name parentOrganization").lean();
            }

            // Explicit organizationID narrowing — mirrors the HR/Admin branch's own handling
            // below so a cross-org manager (subordinates spanning multiple companies) can
            // filter down. Narrowing only ever shrinks `activeEmployees`, which already came
            // from resolveManagedEmployeeIDs — picking an org this manager has no subordinate
            // in just yields zero rows, never wider visibility.
            const qOrgID = req.query.organizationID;
            if (qOrgID && qOrgID !== "all") {
                const [descendantIds, ancestorIds] = await Promise.all([
                    fetchDescendantOrganizationIds(qOrgID),
                    fetchAncestorOrganizationIds(qOrgID),
                ]);
                const allowedOrgSet = new Set([qOrgID, ...descendantIds, ...ancestorIds].map(id => id.toString()));
                activeEmployees = activeEmployees.filter(e => allowedOrgSet.has(e.organizationID?.toString()));
            }
        } else {
            // HR/Admin: scoped to own org + descendants. Admin has neither req.ORGID nor
            // scopeOrganizationIDs, so resolveScopedOrgIds() returns an EMPTY Set for them —
            // "no org-scoping signal", the same convention isOrgInScope() already treats as
            // unrestricted (utils/orgScopeGuard.js: "No org-scoping signal at all — bypass,
            // as before"), NOT "scoped to nothing". Filtering on an empty $in previously
            // turned this into "no leaves ever" for any Admin call without an explicit org
            // filter — the bug API_DEDUPLICATION_PLAN.md §3a flagged (2026-08-05, in a
            // different shape — the function has since been rewritten onto
            // resolveScopedOrgIds, and the missing Admin branch came back in the rewrite).
            // Fixed here rather than left to the caller, so every consumer of this endpoint
            // benefits, not just the one that happened to file the bug.
            // Explicit organizationID/hrID narrowing — mirrors HandleGetAllLeavesForAdmin's
            // own query params (Admin.controller.js) so that Admin-only duplicate can retire
            // onto this endpoint. Admin may narrow to any org; HR/Manager narrowing stays
            // constrained to their own allowedOrgIDs — an out-of-scope pick is ignored
            // (fail closed) rather than silently widening their access.
            const qOrgID = req.query.organizationID;
            const qHrID = req.query.hrID;
            if (qHrID && qHrID !== "all") {
                const hr = await HumanResources.findById(qHrID).select("organizationID");
                if (hr?.organizationID) orgFilterIDs = [hr.organizationID];
            } else if (qOrgID && qOrgID !== "all") {
                const isAdmin = req.Role === "Admin";
                const inOwnScope = allowedOrgIDs.some(id => id.toString() === qOrgID.toString());
                if (isAdmin || inOwnScope) {
                    const [descendantIds, ancestorIds] = await Promise.all([
                        fetchDescendantOrganizationIds(qOrgID),
                        fetchAncestorOrganizationIds(qOrgID),
                    ]);
                    orgFilterIDs = [qOrgID, ...descendantIds, ...ancestorIds];
                }
            }

            if (orgFilterIDs.length > 0) {
                query.organizationID = { $in: orgFilterIDs };
            }
            activeEmployees = await Employee.find({
                ...(orgFilterIDs.length > 0 ? { organizationID: { $in: orgFilterIDs } } : {}),
                status: 'Active'
            }).select("_id");
        }
        const activeEmployeeIds = activeEmployees.map(member => member._id);
        query.employee = { $in: activeEmployeeIds };

        // ── Phase 2 (§3): deputed-in employees whose LEAVE APPROVAL resolves to this org ──
        //
        // Why this has to become an $or rather than a wider $in: `Leave.organizationID` is
        // stamped with the employee's HOME org at creation and never changes. A deputed-in
        // employee's leave therefore fails `organizationID ∈ allowedOrgIDs` no matter how
        // far `employee` is widened — the two filters are ANDed, so the home-org constraint
        // vetoes every row the union was meant to add.
        //
        // Gated on orgFilterIDs (the org filter actually applied), NOT req.ORGID — Admin
        // never has req.ORGID, so that gate skipped this union even when Admin explicitly
        // narrowed to one org, and a host-deputed employee's leave vanished from the host
        // org's own view (same class of bug fixed 2026-08-17 in HandleGetAllAttendance).
        // An Admin call with NO org filter still legitimately skips this: orgFilterIDs stays
        // equal to allowedOrgIDs, which is empty for Admin in that case.
        if (req.Role !== "Manager" && orgFilterIDs.length > 0) {
            const candidateIDs = await deputedInEmployeeIDs(orgFilterIDs);
            if (candidateIDs.length > 0) {
                // Keep only those whose leaveApprovalOwner actually points here. 'both'
                // resolves to an array, so normalise before testing membership.
                const resolved = await resolveAssignmentsBulk(candidateIDs, new Date());
                const allowed = new Set(orgFilterIDs.map(o => o?.toString()));
                const approvableHere = candidateIDs.filter(id => {
                    const r = resolved.get(id.toString());
                    if (!r?.isDeputed) return false;
                    const owners = Array.isArray(r.leaveApprovalOrgID) ? r.leaveApprovalOrgID : [r.leaveApprovalOrgID];
                    return owners.some(o => allowed.has(o?.toString()));
                });

                if (approvableHere.length > 0) {
                    const activeDeputed = await Employee.find({ _id: { $in: approvableHere }, status: 'Active' }).select("_id");
                    if (activeDeputed.length > 0) {
                        query.$or = [
                            { organizationID: query.organizationID, employee: query.employee },
                            { employee: { $in: activeDeputed.map(e => e._id) } },
                        ];
                        delete query.organizationID;
                        delete query.employee;
                    }
                }
            }
        }

        // Explicit status narrowing — mirrors HandleGetAllLeavesForAdmin's own `status`
        // param. Added as a top-level field (not inside the $or above) so it ANDs with
        // whichever branch of the deputation union matched, applying regardless.
        const qStatus = req.query.status;
        if (qStatus && qStatus !== "all") {
            query.status = qStatus;
        }

        // Date-range narrowing (overlap, not exact match — a leave spanning multiple days
        // matches a range if ANY of its days fall inside it). Applied as a top-level `$and`
        // entry, which is a distinct key from the deputation branch's top-level `$or` above —
        // Mongo ANDs separate top-level `$or`/`$and` keys, so this narrows regardless of
        // which branch built `query`.
        const qStartDate = req.query.startDate;
        const qEndDate = req.query.endDate;
        if (qStartDate || qEndDate) {
            const overlap = {};
            if (qEndDate) overlap.startdate = { $lte: normalizeDate(qEndDate) };
            if (qStartDate) overlap.enddate = { $gte: normalizeDate(qStartDate) };
            query.$and = [...(query.$and || []), overlap];
        }

        // Search across employee name/email or the leave's own reason text — mirrors
        // HandleAllSalary's employee-search pattern, extended with a `reason` match since
        // this list's search box also matches free-text reasons.
        const qSearch = (req.query.search || "").trim();
        if (qSearch) {
            const escaped = qSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const rx = new RegExp(escaped, "i");
            const matchingEmployees = await Employee.find({
                $or: [
                    { firstname: rx }, { lastname: rx }, { email: rx },
                    { $expr: { $regexMatch: { input: { $concat: [{ $ifNull: ["$firstname", ""] }, " ", { $ifNull: ["$lastname", ""] }] }, regex: escaped, options: "i" } } },
                ],
            }).select("_id");
            query.$and = [...(query.$and || []), {
                $or: [
                    { employee: { $in: matchingEmployees.map(e => e._id) } },
                    { reason: rx },
                ],
            }];
        }

        const total = await Leave.countDocuments(query);
        let leavesQuery = Leave.find(query).sort({ createdAt: -1 });
        let pagination = { total, page: 1, limit: total || 1, pages: 1 };
        const qPage = req.query.page;
        const qLimit = req.query.limit;
        if (qPage && qLimit) {
            const pageNum = Math.max(1, parseInt(qPage, 10) || 1);
            const limitNum = Math.min(500, Math.max(1, parseInt(qLimit, 10) || 50));
            leavesQuery = leavesQuery.skip((pageNum - 1) * limitNum).limit(limitNum);
            pagination = { total, page: pageNum, limit: limitNum, pages: Math.ceil(total / limitNum) || 1 };
        }

        // Build a primary-subordinate set so the client/UI can hide approve buttons on matrix rows.
        // Taken from `resolveManagedEmployeeIDs` rather than re-derived from reportingManagerIDs:
        // a host manager's approval authority comes from the deputation record, not from a
        // reportingManagerIDs entry, so re-deriving here would mark every deputed-in report as
        // matrix-only (read-only) and hide the approve button from the person who should have it.
        const primarySubordinateIds = managedPrimarySet;

        const leavesDocs = await leavesQuery
            .populate("employee", "firstname lastname department empCode organizationID reportingManagerIDs matrixManagerIDs")
            .populate("leaveType", "name description maxDays")
            .populate("originalLeaveTypeID", "name")
            .populate("organizationID", "name")
            .lean();

        // Phase 2 (§3): badge each row's populated `employee` sub-document the same way the
        // employee-list endpoints do. Skipped for Manager — the badge means "in/out relative
        // to an ORG", and a manager's view is subordinate-scoped, not org-scoped, so there is
        // no caller org to badge against.
        if (req.Role !== "Manager" && orgFilterIDs.length > 0) {
            const employeeSubdocs = leavesDocs.map(l => l.employee).filter(Boolean);
            if (employeeSubdocs.length > 0) await annotateDeputationBadges(employeeSubdocs, orgFilterIDs);
        }

        // ── Resolve a reliable "Approved By" display name for every non-pending leave ──
        // The approve paths are inconsistent: HR/Admin/bulk approval set approvedByName, but
        // workflow-engine approvals and some historical imports leave it empty. Derive it here
        // (read-time, batched — no N+1) so the list always shows the real approver, not "N/A".
        const unresolved = leavesDocs.filter(l => l.status !== "Pending" && !l.approvedByName && l.approvedby);
        if (unresolved.length) {
            // First fall back to the last approvalHistory sign-off name (free, no DB hit)
            for (const l of unresolved) {
                if (l.approvalHistory?.length) {
                    const last = l.approvalHistory[l.approvalHistory.length - 1];
                    if (last?.approvedByName) l.approvedByName = last.approvedByName;
                }
            }
            // Whatever is still unresolved → batch-fetch the approver by its model type
            // (approvedByType: Admin | HumanResources | Employee | Manager → Manager lives in Employee)
            const adminIDs = new Set(), hrIDs = new Set(), empIDs = new Set();
            for (const l of unresolved) {
                if (l.approvedByName) continue;
                const id = l.approvedby.toString();
                if (l.approvedByType === "Admin") adminIDs.add(id);
                else if (l.approvedByType === "HumanResources") hrIDs.add(id);
                else empIDs.add(id); // Employee or Manager
            }
            const [admins, hrs, emps] = await Promise.all([
                adminIDs.size ? Admin.find({ _id: { $in: [...adminIDs] } }).select("firstname lastname").lean() : [],
                hrIDs.size ? HumanResources.find({ _id: { $in: [...hrIDs] } }).select("firstname lastname").lean() : [],
                empIDs.size ? Employee.find({ _id: { $in: [...empIDs] } }).select("firstname lastname").lean() : [],
            ]);
            const nameMap = new Map();
            for (const p of [...admins, ...hrs, ...emps]) {
                nameMap.set(p._id.toString(), `${p.firstname || ""} ${p.lastname || ""}`.trim());
            }
            for (const l of unresolved) {
                if (!l.approvedByName) l.approvedByName = nameMap.get(l.approvedby.toString()) || "";
            }
        }

        const leaves = req.Role === "Manager"
            ? leavesDocs.map(l => ({
                ...l,
                isMatrixOnly: !primarySubordinateIds.has(l.employee?._id?.toString()),
            }))
            : leavesDocs;

        return res.status(200).json({ success: true, message: "All leave records retrieved successfully", data: leaves, approvalHistoryIncluded: true, pagination, teamOrganizations })
    } catch (error) {
        console.error("Error in HandleAllLeaves:", error);
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const HandleLeave = async (req, res) => {
    try {
        const { leaveID } = req.params
        let query;
        if (req.Role === "Admin") {
            query = { _id: leaveID }
        } else {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            const allowedOrgIDs = [...(await resolveScopedOrgIds(req))]
            query = { _id: leaveID, organizationID: { $in: allowedOrgIDs } }
        }
        const leave = await Leave.findOne(query)
            .populate("employee", "firstname lastname department empCode")
            .populate("leaveType", "name description maxDays isHalfDay")

        if (!leave) {
            return res.status(404).json({ success: false, message: "Leave record not found" })
        }

        return res.status(200).json({ success: true, message: "Leave record retrieved successfully", data: leave })
    } catch (error) {
        console.error("Error in HandleLeave:", error);
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const HandleUpdateLeaveByEmployee = async (req, res) => {
    try {
        const { leaveID, startdate, enddate, title, reason, leaveType, durationType, halfDaySession } = req.body

        if (!leaveID || !startdate || !enddate || !title || !reason || !leaveType) {
            return res.status(400).json({ success: false, message: "All fields are required including leaveType" })
        }

        // Was `organizationID: req.ORGID` — exact-org only, so a parent-org HR (or one with an
        // explicit multi-org grant) could see the leave but not edit it. isOrgInScope is the
        // shared guard: own tree ∪ granted orgs, Admin bypasses inside.
        const leave = await Leave.findOne({ _id: leaveID })

        if (!leave) {
            return res.status(404).json({ success: false, message: "Leave record not found" })
        }
        if (!(await isOrgInScope(req, leave.organizationID))) {
            return res.status(404).json({ success: false, message: "Leave record not found" })
        }

        if (leave.status !== "Pending") {
            return res.status(400).json({ success: false, message: "Cannot update leave request. Status is not Pending" })
        }

        const ancestorOrgIDs = await fetchAncestorOrganizationIds(req.ORGID);
        const allowedOrgIDs = [req.ORGID, ...ancestorOrgIDs];

        const leaveTypeDoc = await LeaveType.findOne({
            _id: leaveType,
            $or: [
                { organizationID: { $in: allowedOrgIDs } },
                { isSystemDefault: true }
            ],
            isActive: true
        })
        if (!leaveTypeDoc) {
            return res.status(404).json({ success: false, message: "Leave type not found or inactive" })
        }

        let finalIsHalfDay = false
        const finalDurationType = durationType || "Single Day"

        if (finalDurationType === "Half Day") {
            finalIsHalfDay = true
            if (!halfDaySession) {
                return res.status(400).json({ success: false, message: "Session (First/Second Half) is required for Half Day leave" })
            }
        } else if (leaveTypeDoc.isHalfDay && !durationType) {
            finalIsHalfDay = true
        }

        leave.startdate = new Date(startdate)
        leave.enddate = new Date(enddate)
        leave.title = title
        leave.reason = reason
        leave.leaveType = leaveType
        leave.durationType = finalDurationType
        leave.halfDaySession = finalIsHalfDay ? halfDaySession : undefined
        leave.isHalfDay = finalIsHalfDay

        await leave.save()

        return res.status(200).json({ success: true, message: "Leave record updated successfully", data: leave })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error" })
    }
}

export const HandleUpdateLeavebyHR = async (req, res) => {
    try {
        const { leaveID, status, UpdatedData, HRID, remark } = req.body

        const finalLeaveID = leaveID
        const finalStatus = status || UpdatedData?.status
        const finalRemark = remark || UpdatedData?.remark || ""
        const finalHRID = HRID || req.HRid || req.AdminId || req.EMid || req.userId

        if (!finalLeaveID || !finalStatus) {
            return res.status(400).json({ success: false, message: "Leave ID and status are required" })
        }

        if (!finalHRID) {
            return res.status(400).json({ success: false, message: "Approver ID is required" })
        }

        if (finalStatus === "Rejected" && !finalRemark.trim()) {
            return res.status(400).json({ success: false, message: "Remark is required when rejecting a leave" })
        }

        let query;
        if (req.Role === "Admin") {
            query = { _id: finalLeaveID }
        } else if (req.Role === "Manager") {
            // Manager can approve ONLY primary subordinates — matrix reports are read-only.
            // Subordinate match authorises access regardless of org (cross-org policy).
            // Also includes any manager who has an active LEAVE/ALL Approval Delegation
            // naming this manager as delegatee — same reportingManagerIDs-only scope as the
            // caller's own, just applied to the delegator instead (see getActiveDelegatorIDs).
            const managerId = req.EMid || req.userId;
            const { getActiveDelegatorIDs } = await import("../utils/managerTeamScope.js");
            const delegatorIDs = await getActiveDelegatorIDs(managerId, 'LEAVE');
            const primarySubs = await Employee.find({ reportingManagerIDs: { $in: [managerId, ...delegatorIDs] } }).select("_id");
            const primarySubIds = primarySubs.map(m => m._id);
            if (primarySubIds.length === 0) {
                return res.status(403).json({ success: false, message: "You have no primary subordinates to approve leaves for." });
            }
            query = { _id: finalLeaveID, employee: { $in: primarySubIds } };
        } else {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            const allowedOrgIDs = [...(await resolveScopedOrgIds(req))]
            query = { _id: finalLeaveID, organizationID: { $in: allowedOrgIDs } }
        }

        let leave = await Leave.findOne(query).populate("leaveType")

        // ── Phase 2 (§3, §10.2): deputation fallback for the HR/Admin org check ──
        //
        // The query above authorizes on `Leave.organizationID`, which is always the
        // employee's HOME org. A host org that owns leave approval for a deputed-in employee
        // therefore fails it and gets a spurious 404 — the record exists, they are simply
        // being checked against the wrong org.
        //
        // Resolved at the LEAVE'S OWN start date, not today: approving a leave from a
        // deputation that has since ended must be judged by who held authority when the
        // leave falls, not by who holds it now.
        if (!leave && req.Role !== "Admin" && req.Role !== "Manager" && req.ORGID) {
            const candidate = await Leave.findById(finalLeaveID).populate("leaveType");
            if (candidate) {
                const employee = await Employee.findById(candidate.employee).select("organizationID salaryOrganizationID").lean();
                const r = employee ? await resolveAssignment(employee, candidate.startdate) : null;
                if (r?.isDeputed) {
                    // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
                    const allowed = await resolveScopedOrgIds(req);
                    const owners = Array.isArray(r.leaveApprovalOrgID) ? r.leaveApprovalOrgID : [r.leaveApprovalOrgID];
                    if (owners.some(o => allowed.has(o?.toString()))) leave = candidate;
                }
            }
        }

        if (!leave) return res.status(404).json({ success: false, message: "Leave record not found" })

        // ── Dynamic Workflow Redirect ──────────────────────────────────────────
        // If this leave is tied to a dynamic workflow, use the engine to process it.
        // This allows existing UI/Approvals to work via the new engine.
        if (leave.workflowInstanceID) {
            // The engine only understands APPROVE/REJECT — it has no "revert to Pending"
            // concept (that's a legacy-state-machine-only feature, see §5/§14#9 of
            // Docs/LEAVE_MODULE_HOW_IT_WORKS.md). Without this guard, `action` below would
            // default to 'APPROVE' for any non-Rejected finalStatus, so picking "Pending"
            // would silently re-approve/advance the workflow instead of reverting it —
            // fail loudly instead of doing the wrong thing quietly.
            if (finalStatus === "Pending") {
                return res.status(400).json({
                    success: false,
                    message: "This leave is managed by the approval workflow engine and can't be reverted to Pending from here. Use \"Undo\" on the approval action instead (Unified Approval Center / Workflow Inbox)."
                });
            }
            const { processWorkflowAction, getStageReviewers } = await import("../utils/workflowEngine.js");
            // Same per-stage reviewer check `HandleProcessAction` (the dedicated workflow-action
            // route) enforces — without it, anyone holding the broad LEAVE_APPROVE permission
            // could approve/reject a stage configured for a specific Role/SpecificUser/
            // DepartmentHead reviewer, defeating the whole point of a configured chain. Admin
            // bypasses, same exception `HandleProcessAction` grants.
            if (req.Role !== 'Admin') {
                const reviewers = await getStageReviewers(leave.workflowInstanceID);
                const isAuthorized = reviewers.some(r => r.id.toString() === finalHRID.toString());
                if (!isAuthorized) {
                    return res.status(403).json({ success: false, message: "You are not an authorized reviewer for this leave's current approval stage." });
                }
            }
            const result = await processWorkflowAction({
                instanceId: leave.workflowInstanceID,
                reviewerId: finalHRID,
                reviewerModel: req.Role === 'Admin' ? 'Admin' : req.Role === 'Manager' ? 'Employee' : 'HumanResources',
                reviewerName: req.firstname || 'Authorized Approver',
                action: finalStatus === 'Rejected' ? 'REJECT' : 'APPROVE',
                remarks: finalRemark
            });
            return res.status(200).json({ success: true, message: `Workflow processed: ${result.status}`, data: result });
        }

        const oldLogData = leave.toObject();

        // Gated on the TOKEN, not on req.Role (= the structural Employee.role field). This
        // used to read `req.Role !== "Admin" && req.Role !== "Manager"`, so an Employee-token
        // caller whose role was anything but the literal "Manager" had their EMPLOYEE _id
        // looked up in the HumanResources collection — which of course misses, returning a
        // misleading 404 "HR not found". A genuine reporting manager whose Employee.role is
        // "Employee"/"Admin" (a display-only value, see empAuthRole in UnifiedAuth) was
        // therefore hard-blocked from approving their own team's leave, as was any employee
        // legitimately granted LEAVE_APPROVE via RBAC — even though this route's own
        // authorize("LEAVE_APPROVE") had already admitted them. Only an HR token needs its
        // HumanResources record verified.
        if (req.HRid) {
            const HR = await HumanResources.findById(finalHRID)
            if (!HR) {
                return res.status(404).json({ success: false, message: "HR not found" })
            }
        }

        const employee = await Employee.findById(leave.employee)
        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" })
        }

        const validStatuses = ["Pending", "Rejected", "Approved","Manager Approved"]
        if (!validStatuses.includes(finalStatus)) {
            return res.status(400).json({ success: false, message: "Invalid status. Must be one of: Pending, Rejected, Approved,Manager Approved" })
        }

        const previousStatus = leave.status
        const leaveTypeDoc = leave.leaveType  // already populated
        const leaveTypeId = leaveTypeDoc._id || leaveTypeDoc

        // ── State machine: block impossible transitions ────────────────────────
        // Note: frontend Manager action may send "Manager Approved" directly OR send
        // "Approved" and rely on the role-based conversion below. Both are valid
        // first-tier sign-offs from a Pending leave.
        const ALLOWED_TRANSITIONS = {
            "Pending":          ["Approved", "Manager Approved", "Rejected"],
            "Manager Approved": ["Approved", "Rejected"],
            "Approved":         ["Rejected", "Pending"],  // Pending = revert an approval decision
            "Rejected":         [],  // Rejected is final — cannot re-approve
        };
        const allowedNext = ALLOWED_TRANSITIONS[previousStatus] || [];
        if (!allowedNext.includes(finalStatus)) {
            return res.status(400).json({
                success: false,
                message: `Cannot change leave from "${previousStatus}" to "${finalStatus}". ${previousStatus === "Rejected" ? "Rejected leaves cannot be re-approved. Please create a new leave request." : ""}`
            });
        }

        // Reverting a final "Approved" decision back to Pending needs a reason on record,
        // same as rejecting one — it un-deducts balance and un-marks attendance, so it
        // should never happen silently.
        if (finalStatus === "Pending" && previousStatus === "Approved" && !finalRemark.trim()) {
            return res.status(400).json({ success: false, message: "Remark is required when reverting an approved leave to Pending" })
        }

        const orgID = leave.organizationID || employee.organizationID

        // Org-level toggle: does a Manager's sign-off finalize the leave outright,
        // or does it still need a second HR confirmation? Single source of truth
        // is WorkingHours.leaveApprovalMode (see utils/leaveStatus.js).
        const managerApprovalIsFinal = (await WorkingHours.getActiveConfig(orgID))?.leaveApprovalMode === "ManagerApproval"

        // Which approval TIER is the caller acting at? `req.Role` here is the Employee token's
        // EMrole, i.e. the structural `Employee.role` field — which is NOT the source of truth
        // for who can approve (that's RBAC / reportingManagerIDs). A real reporting manager
        // whose Employee.role happens to be "Employee" therefore used to fall through to the
        // HR branch below and finalize the leave outright, skipping the "Manager Approved"
        // tier the org configured — and got stamped approvedByType:"HumanResources" with an
        // Employee _id, which breaks the refPath populate. Purely additive: role "Manager"
        // still counts, we just also recognise an actual primary-manager relationship.
        // (An HR/Admin token can never reach this — those set req.Role to "HR-*"/"Admin".)
        let actingAsManager = req.Role === "Manager"
        if (!actingAsManager && req.EMid && !req.HRid && !req.AdminId) {
            const { resolveManagedEmployeeIDs } = await import("../utils/managerTeamScope.js");
            const { primarySet } = await resolveManagedEmployeeIDs(req.EMid);
            actingAsManager = primarySet.has(leave.employee.toString());
        }

        // Acting on a leave that is ALREADY "Manager Approved" is by definition a tier-2
        // action, so the manager conversion below must not apply — it would recompute the
        // same "Manager Approved" value, leaving the request unchanged while the UI reports
        // "Approved", and the row would return to the inbox forever with no way to clear it.
        //
        // Who may take that tier-2 action is the org-level LEAVE_APPROVE permission, NOT the
        // reporting line: plenty of real managers hold both hats (checked against live data —
        // e.g. a Manager who also carries LEAVE_APPROVE across their org), and blocking them
        // outright would just move the un-clearable queue rather than fix it. A manager who
        // holds no such permission still cannot self-finalize what they signed off, so the
        // two-tier intent of leaveApprovalMode:"FinalApproval" is preserved.
        // Rejecting stays allowed for everyone (ALLOWED_TRANSITIONS permits it).
        if (actingAsManager && previousStatus === "Manager Approved" && finalStatus !== "Rejected" && !managerApprovalIsFinal) {
            const { PermissionAssignment } = await import("../models/PermissionAssignment.model.js");
            const assignment = await PermissionAssignment
                .findOne({ user: req.EMid || req.userId, userModel: "Employee", isActive: true })
                .select("flattenedPermissions").lean();
            if (!(assignment?.flattenedPermissions || []).includes("LEAVE_APPROVE")) {
                return res.status(400).json({
                    success: false,
                    message: "You have already approved this leave. It is now awaiting final HR/Admin approval."
                })
            }
            actingAsManager = false   // finalize this call at the HR tier
        }

        // ── Multi-level approval: determine effective new status ───────────────
        // Manager Approves  → "Approved" if org's leaveApprovalMode is ManagerApproval (final),
        //                      else "Manager Approved" (awaits HR confirmation)
        // HR Approves a "Manager Approved" or "Pending" leave → "Approved"
        // Admin always → "Approved" regardless of prior stage
        // Any role rejects → "Rejected"
        let effectiveStatus = finalStatus
        if (actingAsManager && (finalStatus === "Approved" || finalStatus === "Manager Approved")) {
            effectiveStatus = managerApprovalIsFinal ? "Approved" : "Manager Approved"
        } else if (finalStatus === "Approved") {
            // HR / Admin — always finalizes
            effectiveStatus = "Approved"
        }

        // Fetch holidays + weeklyoffs for accurate day count
        const { holidays, employeeSource, orgSource, sandwichRuleEnabled } = await getHolidaysAndWeeklyOffs(
            orgID, leave.startdate, leave.enddate, employee
        );
        const weeklyOffs = { employeeSource, orgSource }
        const daysRequested = calculateLeaveDays(leave.startdate, leave.enddate, leave.isHalfDay, holidays, weeklyOffs, sandwichRuleEnabled)

        // Apply the balance effect (deduct on final Approved / restore on reject-of-approved) — shared core.
        const balanceResult = await applyLeaveBalanceTransition(leave, leaveTypeDoc, employee, orgID, daysRequested, effectiveStatus, previousStatus);
        if (!balanceResult.ok) {
            return res.status(balanceResult.code === 'CONFLICT' ? 409 : 400).json({ success: false, message: balanceResult.message });
        }

        // Determine approver role type for schema
        // Which COLLECTION finalHRID actually lives in — driven by the token, not by the
        // structural Employee.role. An Employee-token approver is always an Employee document
        // whether or not their role field says "Manager" ("Manager" is this schema's label for
        // the Employee collection — see the lookup below and approvalHistory's own enum).
        // Previously this read req.Role, so a real manager whose role was "Employee"/"Admin"
        // got stamped "HumanResources" with an Employee _id, which breaks the refPath populate.
        const approverRoleType = req.AdminId ? "Admin" : req.HRid ? "HumanResources" : "Manager"
        // Which TIER the action was recorded at — deliberately separate from the collection
        // above, because a manager who also holds LEAVE_APPROVE acts at the HR tier on the
        // second pass (see the tier-2 branch above, which clears actingAsManager).
        const approverStage    = req.AdminId ? "Admin" : actingAsManager ? "Manager" : "HR"

        // Resolve approver display name — the bulk path and the workflow path
        // both store this on the leave; the single-approval path was skipping
        // it, so the UI's "Approved By" column rendered blank (bug #12).
        let approverDisplayName = "";
        try {
            const lookup = approverRoleType === "Admin"
                ? Admin
                : approverRoleType === "Manager"
                    ? Employee
                    : HumanResources;
            const person = await lookup.findById(finalHRID).select("firstname lastname").lean();
            if (person) approverDisplayName = `${person.firstname || ""}${person.lastname ? " " + person.lastname : ""}`.trim();
        } catch (_) { /* non-fatal — fall back to empty string */ }

        leave.status = effectiveStatus
        if (effectiveStatus === "Pending") {
            // Back to awaiting a decision — no one has "approved" it, so clear the
            // approver fields rather than crediting the person who reverted it.
            leave.approvedby = null
            leave.approvedByType = undefined
            leave.approvedByName = ""
        } else {
            leave.approvedby = finalHRID
            leave.approvedByType = approverRoleType
            leave.approvedByName = approverDisplayName
        }
        leave.remark = (effectiveStatus === "Rejected" || effectiveStatus === "Pending") ? finalRemark.trim() : (leave.remark || "")

        // Append to approval history
        if (!Array.isArray(leave.approvalHistory)) leave.approvalHistory = []
        leave.approvalHistory.push({
            stage: approverStage,
            status: finalStatus === "Rejected" ? "Rejected" : finalStatus === "Pending" ? "Pending" : "Approved",
            approvedBy: finalHRID,
            approvedByType: approverRoleType,
            approvedByName: approverDisplayName,
            remark: finalRemark?.trim() || "",
            at: new Date()
        })

        await leave.save()

        // ── Arrear Trigger: if leave affects a locked salary month, flag arrear ──
        if (effectiveStatus === "Approved" || ((effectiveStatus === "Rejected" || effectiveStatus === "Pending") && previousStatus === "Approved")) {
            try {
                const leaveMonths = getLeaveMonths(leave.startdate, leave.enddate);
                const createdById = req.AdminId || req.HRid || req.EMid || req.userId;
                const createdByModelType = req.AdminId ? 'Admin' : req.HRid ? 'HumanResources' : 'Employee';
                for (const { month: lm, year: ly } of leaveMonths) {
                    await checkAndCreateArrear({
                        employeeID: leave.employee._id || leave.employee,
                        organizationID: orgID,
                        month: lm,
                        year: ly,
                        reasonType: 'LEAVE_APPROVED_LATE',
                        reason: `Leave ${effectiveStatus === "Approved" ? 'approved' : 'revoked'} after salary lock (${leave.startdate?.toISOString?.()?.split('T')[0] || leave.startdate} to ${leave.enddate?.toISOString?.()?.split('T')[0] || leave.enddate})`,
                        createdBy: createdById,
                        createdByModel: createdByModelType
                    });
                }
            } catch (arrErr) {
                console.error("[LeaveApproval] Arrear trigger error (non-fatal):", arrErr.message);
            }
        }

        logAction(req, effectiveStatus === "Approved" ? "APPROVE" : effectiveStatus === "Rejected" ? "REJECT" : "UPDATE",
            "Leave", leave._id, "Leave", oldLogData, leave.toObject(), `Leave status updated to ${effectiveStatus} by ${approverRoleType}`);

        // ── System Notification (non-blocking) ──
        try {
            const { default: NotificationService } = await import("../utils/NotificationService.js");
            const empName = `${employee.firstname} ${employee.lastname || ""}`.trim();
            const ltName = leaveTypeDoc?.name || "Leave";
            const orgID = leave.organizationID || employee.organizationID;
            const dateRange = `${new Date(leave.startdate).toLocaleDateString('en-IN')} - ${new Date(leave.enddate).toLocaleDateString('en-IN')}`;
            // Actual approver name (e.g. "Rahul Sharma"); fall back to the role label if blank.
            const approverName = approverDisplayName || (approverRoleType === "HumanResources" ? "HR" : approverRoleType);

            if (effectiveStatus === "Approved") {
                // Notify employee: your leave was approved
                await NotificationService.emit({
                    type: "leaveApproved", orgID,
                    title: "Leave Approved",
                    body: `Your ${ltName} (${dateRange}) has been approved.`,
                    recipients: [{ user: leave.employee._id || leave.employee }],
                    link: "/leaves", relatedModel: "Leave", relatedId: leave._id,
                    whatsapp: {
                        event: "leaveApproved",
                        ctx: { name: employee.firstname, leaveType: ltName, dateRange, approver: approverName },
                    },
                });
            } else if (effectiveStatus === "Rejected") {
                // Notify employee: your leave was rejected
                await NotificationService.emit({
                    type: "leaveRejected", orgID,
                    title: "Leave Rejected",
                    body: `Your ${ltName} (${dateRange}) has been rejected.`,
                    recipients: [{ user: leave.employee._id || leave.employee }],
                    link: "/leaves", relatedModel: "Leave", relatedId: leave._id,
                    whatsapp: {
                        event: "leaveRejected",
                        ctx: { name: employee.firstname, leaveType: ltName, dateRange, approver: approverName, reason: (finalRemark && finalRemark.trim()) || "Not specified" },
                    },
                });
            } else if (effectiveStatus === "Pending" && previousStatus === "Approved") {
                // Notify employee: a prior approval was reversed, back to awaiting review
                await NotificationService.emit({
                    type: "leavePendingReverted", orgID,
                    title: "Leave Reverted to Pending",
                    body: `Your ${ltName} (${dateRange}) approval was reversed and is pending review again.${(finalRemark && finalRemark.trim()) ? ` Reason: ${finalRemark.trim()}` : ""}`,
                    recipients: [{ user: leave.employee._id || leave.employee }],
                    link: "/leaves", relatedModel: "Leave", relatedId: leave._id,
                });
            } else if (effectiveStatus === "Manager Approved") {
                // Notify employee: manager approved (first level), awaiting HR confirmation
                await NotificationService.emit({
                    type: "leaveApproved", orgID,
                    title: "Leave: Manager Approved",
                    body: `Your ${ltName} has been approved by manager. Awaiting HR final approval.`,
                    recipients: [{ user: leave.employee._id || leave.employee }],
                    link: "/leaves", relatedModel: "Leave", relatedId: leave._id,
                    whatsapp: {
                        event: "leaveManagerApproved",
                        ctx: { name: employee.firstname, leaveType: ltName, dateRange, manager: approverName },
                    },
                });
            }
        } catch (_) { /* non-fatal */ }

        return res.status(200).json({ success: true, message: "Leave record updated successfully", data: leave })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

/**
 * HR/Manager: Edit an already-approved leave (e.g. convert full-day → half-day).
 * Unlinks old attendance overrides, applies changes, re-links attendance.
 * Balance recalculates automatically via the dynamic systemTaken query.
 */
export const HandleEditApprovedLeave = async (req, res) => {
    try {
        const { leaveID, durationType, halfDaySession, startdate, enddate } = req.body;

        if (!leaveID) {
            return res.status(400).json({ success: false, message: "leaveID is required" });
        }

        // Employee self-service: reached only via /employee-edit-approved-leave
        // (VerifyEmployeeToken, no LEAVE_APPROVE gate). Manager is also authenticated via an
        // Employee token but is caught by the "Manager" branch below first, so this only ever
        // matches a plain employee acting on their own leave.
        const isEmployeeSelfEdit = req.userType === "Employee" && req.Role !== "Manager" && req.Role !== "Admin";

        let query;
        if (req.Role === "Admin") {
            query = { _id: leaveID };
        } else if (req.Role === "Manager") {
            // Subordinate match authorises access regardless of org (cross-org policy).
            // Primary-only since this edits an approved leave.
            const teamMembers = await Employee.find({ reportingManagerIDs: req.EMid || req.userId }).select("_id");
            const teamMemberIds = teamMembers.map(m => m._id);
            if (teamMemberIds.length === 0) {
                return res.status(403).json({ success: false, message: "You have no primary subordinates." });
            }
            query = { _id: leaveID, employee: { $in: teamMemberIds } };
        } else if (isEmployeeSelfEdit) {
            query = { _id: leaveID, employee: req.userId };
        } else {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            const allowedOrgIDs = [...(await resolveScopedOrgIds(req))];
            query = { _id: leaveID, organizationID: { $in: allowedOrgIDs } };
        }

        const leave = await Leave.findOne(query).populate("leaveType");

        if (!leave) {
            return res.status(404).json({ success: false, message: "Leave record not found" });
        }

        if (leave.status !== "Approved") {
            return res.status(400).json({ success: false, message: "Only approved leaves can be edited" });
        }

        const employee = await Employee.findById(leave.employee);
        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" });
        }

        let finalDurationType = durationType || leave.durationType;
        let finalIsHalfDay = finalDurationType === "Half Day";
        let finalHalfDaySession = finalIsHalfDay ? (halfDaySession || leave.halfDaySession || "First Half") : undefined;
        let finalStartdate = startdate ? new Date(startdate) : leave.startdate;
        let finalEnddate = enddate ? new Date(enddate) : leave.enddate;

        if (isEmployeeSelfEdit) {
            // Self-service is locked to ONE operation: shortening the end date of your own
            // ongoing/upcoming multi-day leave (the "returned early" case). Everything else
            // (start date, duration type, lengthening) still requires HR/Manager.
            // Fall back to inferring "Multiple Days" for records that predate the durationType
            // field (same inference EmployeeUpdateLeaveDialogBox uses on the frontend), so this
            // never rejects a leave the UI already decided to show the Shorten action for.
            const isMultiDayLeave = leave.durationType
                ? leave.durationType === "Multiple Days"
                : (!leave.isHalfDay && new Date(leave.startdate).getTime() !== new Date(leave.enddate).getTime());
            if (!isMultiDayLeave) {
                return res.status(400).json({ success: false, message: "Only multi-day leaves can be shortened this way. Contact HR or your Manager for other changes." });
            }
            if (!enddate) {
                return res.status(400).json({ success: false, message: "enddate is required" });
            }
            const today = new Date();
            today.setHours(0, 0, 0, 0);
            if (new Date(leave.enddate) < today) {
                return res.status(400).json({ success: false, message: "This leave has already been completed. Contact HR for corrections." });
            }
            finalDurationType = leave.durationType;
            finalIsHalfDay = false;
            finalHalfDaySession = undefined;
            finalStartdate = leave.startdate;
            finalEnddate = new Date(enddate);
            if (finalEnddate >= new Date(leave.enddate)) {
                return res.status(400).json({ success: false, message: "New end date must be earlier than the current end date." });
            }
            if (finalEnddate < new Date(leave.startdate)) {
                return res.status(400).json({ success: false, message: "New end date cannot be before the leave's start date." });
            }
        }

        if (finalIsHalfDay && !finalHalfDaySession) {
            return res.status(400).json({ success: false, message: "Session (First/Second Half) is required for Half Day leave" });
        }

        const orgID = leave.organizationID || employee.organizationID;
        const leaveTypeDoc = leave.leaveType;

        // Calculate OLD day count before edit
        const { holidays, employeeSource, orgSource, sandwichRuleEnabled } = await getHolidaysAndWeeklyOffs(orgID, leave.startdate, leave.enddate, employee);
        const weeklyOffs = { employeeSource, orgSource }
        const oldDays = calculateLeaveDays(leave.startdate, leave.enddate, leave.isHalfDay, holidays, weeklyOffs, sandwichRuleEnabled);

        // Unlink old attendance overrides
        await unlinkLeaveFromAttendance(leave._id);

        // Apply edits
        leave.durationType = finalDurationType;
        leave.isHalfDay = finalIsHalfDay;
        leave.halfDaySession = finalHalfDaySession;
        leave.startdate = finalStartdate;
        leave.enddate = finalEnddate;

        // Calculate NEW day count after edit
        const { holidays: newHolidays, employeeSource: newEmpSrc, orgSource: newOrgSrc, sandwichRuleEnabled: newSR } = await getHolidaysAndWeeklyOffs(orgID, finalStartdate, finalEnddate, employee);
        const newWOs = { employeeSource: newEmpSrc, orgSource: newOrgSrc }
        const newDays = calculateLeaveDays(finalStartdate, finalEnddate, finalIsHalfDay, newHolidays, newWOs, newSR);

        // The OLD leave's LOP tail (if any) was never deducted from balance — only the
        // payable portion was (see applyLeaveBalanceDeduction's payableDays). Clamp any
        // stale lopDays to the NEW total first (a shrunk leave can't carry a LOP count
        // bigger than its own new day count), then adjust the cache by the PAYABLE delta,
        // not the raw day delta, or an edited LOP leave would over/under-adjust the cache.
        const oldLopDays = leave.lopDays || 0;
        const payableOldDays = Math.max(0, oldDays - oldLopDays);
        const newLopDays = Math.min(oldLopDays, newDays);
        leave.lopDays = newLopDays;
        const payableNewDays = Math.max(0, newDays - newLopDays);

        // Adjust balance if the PAYABLE day count changed
        const dayDiff = payableOldDays - payableNewDays; // positive = days returned, negative = more days used
        if (dayDiff !== 0) {
            const leaveTypeId = leaveTypeDoc._id || leave.leaveType;
            if (leaveTypeDoc.isCompOff) {
                employee.compOffBalance = Math.max(0, (employee.compOffBalance || 0) + dayDiff);
                await employee.save();
            } else if (leaveTypeDoc.isPaid === false) {
                // Unpaid (LWP) types are uncapped — no cached balance entry to adjust, and
                // getEffectiveGrant already makes the insufficient-balance check below a no-op
                // for them, so there's nothing to validate or write here either.
            } else {
                // Validate sufficient balance if more days are being used
                if (dayDiff < 0) {
                    const balEntry = employee.leaveBalance?.find(e => e.leaveType?.toString() === leaveTypeId.toString());
                    const openBal = balEntry?.openingBalance || 0;
                    const manTaken = balEntry?.taken || 0;
                    const encashedDays = balEntry?.encashedDays || 0;
                    const otherApproved = await Leave.find({ employee: employee._id, leaveType: leaveTypeId, status: 'Approved', _id: { $ne: leave._id } }).select("startdate enddate isHalfDay lopDays");
                    const sysTaken = otherApproved.reduce((s, l) => s + Math.max(0, calculateLeaveDays(l.startdate, l.enddate, l.isHalfDay) - (l.lopDays || 0)), 0);
                    const available = Math.max(0, openBal + getEffectiveGrant(leaveTypeDoc, balEntry, employee) - manTaken - sysTaken - encashedDays);
                    if (available < Math.abs(dayDiff)) {
                        // Revert edits
                        return res.status(400).json({ success: false, message: `Insufficient balance. Available: ${available} day(s), need ${Math.abs(dayDiff)} more day(s).` });
                    }
                }
                // Adjust cached balance field (dayDiff positive = restore, negative = deduct)
                await Employee.updateOne(
                    { _id: employee._id, 'leaveBalance.leaveType': leaveTypeId },
                    { $inc: { 'leaveBalance.$.balance': dayDiff } }
                );
            }
        }

        await leave.save();

        // Re-link attendance with updated leave details
        const oldLeaveSnapshot = { durationType: leave.durationType, startdate: leave.startdate, enddate: leave.enddate, isHalfDay: leave.isHalfDay };
        try {
            await linkLeaveToAttendance(leave, leaveTypeDoc, employee, orgID);
        } catch (attErr) {
            console.error("[LeaveEdit] Attendance re-link error (non-fatal):", attErr.message);
        }

        logAction(req, "UPDATE", "Leave", leave._id, "Leave", oldLeaveSnapshot, leave.toObject(),
            `Approved leave edited (duration/dates) by ${req.Role || req.userType}`);

        return res.status(200).json({ success: true, message: "Leave updated successfully", data: leave });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message });
    }
}

/**
 * HR/Admin/Manager: Change the leave type of an already-approved leave.
 * Handles CompOff balance restoration/deduction, re-links attendance overrides.
 */
export const HandleChangeLeaveType = async (req, res) => {
    try {
        const { leaveID, newLeaveTypeID } = req.body

        if (!leaveID || !newLeaveTypeID) {
            return res.status(400).json({ success: false, message: "leaveID and newLeaveTypeID are required" })
        }

        let query;
        if (req.Role === "Admin") {
            query = { _id: leaveID }
        } else if (req.Role === "Manager") {
            // Subordinate match authorises access regardless of org (cross-org policy).
            const teamMembers = await Employee.find({ reportingManagerIDs: req.EMid || req.userId }).select("_id")
            const teamMemberIds = teamMembers.map(m => m._id);
            if (teamMemberIds.length === 0) {
                return res.status(403).json({ success: false, message: "You have no primary subordinates." });
            }
            query = { _id: leaveID, employee: { $in: teamMemberIds } }
        } else {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            const allowedOrgIDs = [...(await resolveScopedOrgIds(req))]
            query = { _id: leaveID, organizationID: { $in: allowedOrgIDs } }
        }


        const leave = await Leave.findOne(query).populate("leaveType")
        if (!leave) {
            return res.status(404).json({ success: false, message: "Leave record not found" })
        }
        if (leave.status !== "Approved") {
            return res.status(400).json({ success: false, message: "Only approved leaves can have their type changed" })
        }
        if (leave.leaveType._id.toString() === newLeaveTypeID.toString()) {
            return res.status(400).json({ success: false, message: "New leave type is the same as the current type" })
        }

        const employee = await Employee.findById(leave.employee)
        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" })
        }

        const newLeaveTypeDoc = await LeaveType.findById(newLeaveTypeID)
        if (!newLeaveTypeDoc || !newLeaveTypeDoc.isActive) {
            return res.status(404).json({ success: false, message: "New leave type not found or inactive" })
        }

        const orgID = leave.organizationID || employee.organizationID
        const { holidays, employeeSource, orgSource } = await getHolidaysAndWeeklyOffs(orgID, leave.startdate, leave.enddate, employee)
        const weeklyOffs = { employeeSource, orgSource }
        const daysRequested = calculateLeaveDays(leave.startdate, leave.enddate, leave.isHalfDay, holidays, weeklyOffs)

        const oldLeaveTypeDoc = leave.leaveType

        // --- Validate new type balance ---
        if (newLeaveTypeDoc.isCompOff) {
            const available = employee.compOffBalance || 0
            if (available < daysRequested) {
                return res.status(400).json({
                    success: false,
                    message: `Insufficient Comp-Off balance. Available: ${available} day(s), Requested: ${daysRequested}`
                })
            }
        } else {
            const balanceEntry = employee.leaveBalance.find(e => e.leaveType.toString() === newLeaveTypeID.toString())
            const openingBalance = balanceEntry ? (balanceEntry.openingBalance || 0) : 0
            const manualTaken = balanceEntry ? (balanceEntry.taken || 0) : 0
            const encashedDays = balanceEntry ? (balanceEntry.encashedDays || 0) : 0
            const allocated = getEffectiveGrant(newLeaveTypeDoc, balanceEntry, employee)

            const otherApproved = await Leave.find({
                employee: employee._id,
                leaveType: newLeaveTypeID,
                status: 'Approved',
                _id: { $ne: leave._id }
            }).select("startdate enddate isHalfDay lopDays")

            const systemTaken = otherApproved.reduce((sum, l) =>
                sum + Math.max(0, calculateLeaveDays(l.startdate, l.enddate, l.isHalfDay) - (l.lopDays || 0)), 0
            )
            const available = Math.max(0, openingBalance + allocated - manualTaken - systemTaken - encashedDays)

            if (available < daysRequested) {
                return res.status(400).json({
                    success: false,
                    message: `Insufficient ${newLeaveTypeDoc.name} balance. Available: ${available} day(s), Requested: ${daysRequested}`
                })
            }
        }

        // --- Adjust CompOff balance for type changes ---
        if (oldLeaveTypeDoc.isCompOff && !newLeaveTypeDoc.isCompOff) {
            // Restore comp-off that was deducted
            employee.compOffBalance = (employee.compOffBalance || 0) + daysRequested
            await employee.save()
        } else if (!oldLeaveTypeDoc.isCompOff && newLeaveTypeDoc.isCompOff) {
            // Deduct from comp-off for new type
            employee.compOffBalance = (employee.compOffBalance || 0) - daysRequested
            await employee.save()
        }
        // Standard → Standard: no balance adjustment needed (dynamic calculation handles it)

        // Unlink old attendance overrides
        await unlinkLeaveFromAttendance(leave._id)

        // Update leave type (clear setoff tracking since HR manually changed it). The balance
        // check just above required the NEW type to cover the FULL daysRequested, so any LOP
        // tail carried over from the OLD type no longer applies — clear it, or every downstream
        // systemTaken/payroll computation for the new type would keep treating those days as
        // unpaid even though full balance was just reserved for them.
        leave.leaveType = newLeaveTypeID
        leave.originalLeaveTypeID = null
        leave.lopDays = 0
        await leave.save()

        // Re-link attendance with new leave type
        try {
            await linkLeaveToAttendance(leave, newLeaveTypeDoc, employee, orgID)
        } catch (attErr) {
            console.error("[ChangeLeaveType] Attendance re-link error (non-fatal):", attErr.message)
        }

        logAction(req, "UPDATE", "Leave", leave._id, "Leave",
            { leaveType: oldLeaveTypeDoc._id, leaveTypeName: oldLeaveTypeDoc.name },
            { leaveType: newLeaveTypeDoc._id, leaveTypeName: newLeaveTypeDoc.name },
            `Leave type changed from ${oldLeaveTypeDoc.name} to ${newLeaveTypeDoc.name}`)

        return res.status(200).json({
            success: true,
            message: `Leave type changed from ${oldLeaveTypeDoc.name} to ${newLeaveTypeDoc.name} successfully`,
            data: leave
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const HandleDeleteLeave = async (req, res) => {
    try {
        const { leaveID } = req.params;
        let query;
        if (req.Role === "Admin") {
            query = { _id: leaveID };
        } else if (req.Role === "Manager") {
            // Same primary-subordinate scoping HandleEditApprovedLeave/HandleUpdateLeavebyHR
            // already use. Without this branch a Manager fell through to the generic org-scope
            // query below, then got 403'd anyway by the ownership check further down (which
            // treats every Employee-type caller as self-only) — so a Manager deleting a
            // subordinate's leave was simply broken, not overly permissive.
            const teamMembers = await Employee.find({ reportingManagerIDs: req.EMid || req.userId }).select("_id");
            const teamMemberIds = teamMembers.map(m => m._id);
            if (teamMemberIds.length === 0) {
                return res.status(403).json({ success: false, message: "You have no primary subordinates." });
            }
            query = { _id: leaveID, employee: { $in: teamMemberIds } };
        } else {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            const allowedOrgIDs = [...(await resolveScopedOrgIds(req))];
            query = { _id: leaveID, organizationID: { $in: allowedOrgIDs } };
        }
        const leave = await Leave.findOne(query);

        if (!leave) {
            return res.status(404).json({ success: false, message: "Leave record not found" });
        }

        // Manager is authenticated via an Employee token too, but is already scoped to primary
        // subordinates by the query above — this self-only check is only meant for a genuine
        // employee acting on their own leave.
        if (req.userType === "Employee" && req.Role !== "Manager" && leave.employee.toString() !== req.userId.toString()) {
            return res.status(403).json({ success: false, message: "You are not authorized to delete this leave request" });
        }

        // Nobody — Employee, Manager, HR or Admin — may fully delete an Approved leave that has
        // already started. A full delete restores its ENTIRE day count, which would wrongly
        // re-credit days already taken for an ongoing/completed leave. The safe operation for an
        // in-progress leave is shortening it (see HandleEditApprovedLeave / the employee
        // self-service "shorten" endpoint), not deleting it outright.
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const leaveAlreadyStarted = leave.status === "Approved" && new Date(leave.startdate) <= today;

        if (leaveAlreadyStarted) {
            return res.status(400).json({ success: false, message: "This leave has already started and cannot be deleted outright, since that would incorrectly restore days already taken. Use 'Edit Approved Leave' to shorten the remaining days instead." });
        }

        const employee = await Employee.findById(leave.employee);

        // The guard above guarantees any remaining Approved leave here hasn't started yet, so
        // the full day count is still unconsumed — a full balance restore is always safe.
        if (leave.status === "Approved" && employee) {
            const leaveTypeDoc = await LeaveType.findById(leave.leaveType).lean();
            const orgID = leave.organizationID || employee.organizationID;
            const { holidays, employeeSource, orgSource, sandwichRuleEnabled } = await getHolidaysAndWeeklyOffs(orgID, leave.startdate, leave.enddate, employee);
            const weeklyOffs = { employeeSource, orgSource }
            const daysRequested = calculateLeaveDays(leave.startdate, leave.enddate, leave.isHalfDay, holidays, weeklyOffs, sandwichRuleEnabled);

            if (leaveTypeDoc?.isCompOff) {
                employee.compOffBalance = (employee.compOffBalance || 0) + daysRequested;
            } else if (leaveTypeDoc && leaveTypeDoc.isPaid !== false) {
                // Unpaid (LWP) types are uncapped — no cached balance entry to restore.
                await Employee.updateOne(
                    { _id: employee._id, 'leaveBalance.leaveType': leave.leaveType },
                    { $inc: { 'leaveBalance.$.balance': daysRequested } }
                );
            }
        }

        if (leave.status === "Approved") {
            try { await unlinkLeaveFromAttendance(leave._id); } catch (_) {}
        }

        if (employee) {
            const index = employee.leaverequest.indexOf(leaveID);
            if (index > -1) {
                employee.leaverequest.splice(index, 1);
            }
            await employee.save();
        }

        await leave.deleteOne();

        return res.status(200).json({ success: true, message: "Leave record deleted successfully" });
    } catch (error) {
        console.error("Error deleting leave:", error);
        return res.status(500).json({ success: false, message: "Internal server error" });
    }
}

export const HandleGetEmployeeLeaves = async (req, res) => {
    try {
        const employeeID = req.EMid
        const organizationID = req.ORGID

        const {
            search = "",
            status = "",
            startDate = "",
            endDate = "",
            page = 1,
            pageSize = 10,
            sortBy = "createdAt",
            sortOrder = "desc"
        } = req.query

        const filter = { employee: employeeID, organizationID }

        if (status && status !== "all") filter.status = status
        if (startDate) filter.startdate = { $gte: new Date(startDate) }
        if (endDate) filter.enddate = { $lte: new Date(endDate) }

        let searchFilter = {}
        if (search) {
            searchFilter = {
                $or: [
                    { title: { $regex: search, $options: "i" } },
                    { reason: { $regex: search, $options: "i" } }
                ]
            }
        }

        const finalFilter = { ...filter, ...searchFilter }
        const pageNum = parseInt(page) || 1
        const limit = parseInt(pageSize) || 10
        const skip = (pageNum - 1) * limit
        const sortOptions = { [sortBy]: sortOrder === "asc" ? 1 : -1 }

        const totalCount = await Leave.countDocuments(finalFilter)

        const leaves = await Leave.find(finalFilter)
            .select("title reason startdate enddate status createdAt updatedAt approvedby approvedByName remark leaveType isHalfDay durationType originalLeaveTypeID lopDays")
            .populate("leaveType", "name description maxDays isHalfDay")
            .populate("originalLeaveTypeID", "name")
            .sort(sortOptions)
            .skip(skip)
            .limit(limit)
            .lean()

        const totalPages = Math.ceil(totalCount / limit)

        return res.status(200).json({
            success: true,
            message: "Employee leave requests retrieved successfully",
            data: leaves,
            pagination: {
                currentPage: pageNum,
                pageSize: limit,
                totalCount,
                totalPages,
                hasNextPage: pageNum < totalPages,
                hasPrevPage: pageNum > 1
            }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const HandleGetEmployeeLeaveBalance = async (req, res) => {
    try {
        let { employeeId } = req.params;

        if (!employeeId || employeeId === "me") {
            employeeId = req.userId || req.EMid;
        }

        if (!employeeId) {
            return res.status(400).json({ success: false, message: "Employee ID is required" });
        }

        const employee = await Employee.findById(employeeId).lean();
        if (!employee || employee.status !== 'Active') {
            return res.status(403).json({ success: false, message: "Leave balance access denied: Employee is not active" });
        }

        // This route accepts ANY authenticated token (VerifyAnyAuthenticatedUser). Viewing
        // your own balance ("me" or your own id) is always fine; viewing someone else's
        // requires real authority over them — previously any logged-in employee could read
        // any other employee's (even another tenant's) leave balance via the URL id.
        const selfId = req.userId || req.EMid;
        if (String(employeeId) !== String(selfId || '')) {
            if (req.AdminId) {
                // Admin: unrestricted, matches isOrgInScope's own bypass.
            } else if (req.HRid) {
                if (!(await isOrgInScope(req, employee.organizationID))) {
                    return res.status(403).json({ success: false, message: "You are not authorized to view this employee's leave balance." });
                }
            } else if (req.EMid) {
                const { resolveManagedEmployeeIDs } = await import("../utils/managerTeamScope.js");
                const { allIDs } = await resolveManagedEmployeeIDs(req.EMid);
                let authorized = allIDs.includes(String(employeeId));
                if (!authorized) {
                    // A permitted Employee (RBAC grant via Access Control Hub, not a real
                    // manager relationship) — same LEAVE_VIEW + org-scope check the HR
                    // branch above uses, so an RBAC grant works here too, not just team-management.
                    const assignment = await PermissionAssignment.findOne({ user: req.EMid, userModel: 'Employee', isActive: true }).lean();
                    const permissions = assignment?.flattenedPermissions || [];
                    if (permissions.includes('LEAVE_VIEW') && (await isOrgInScope(req, employee.organizationID))) {
                        authorized = true;
                    }
                }
                if (!authorized) {
                    return res.status(403).json({ success: false, message: "You are not authorized to view this employee's leave balance." });
                }
            } else {
                return res.status(403).json({ success: false, message: "You are not authorized to view this employee's leave balance." });
            }
        }

        // Shared computation (also used by VariableResolver's leave_balance[]).
        // Pure compute — returns the per-leave-type list plus the write-through ops
        // we fire below. callerOrgId drives ancestor scoping (was req.ORGID inline).
        const { result, balanceSyncOps } = await getEmployeeLeaveBalanceList({
            employeeId,
            callerOrgId: req.ORGID
        });

        // Write computed balances back to leaveBalance.balance (write-through cache).
        // Fire-and-forget: keeps the stored field accurate for atomic approval checks.
        if (balanceSyncOps.length > 0) {
            Employee.bulkWrite(balanceSyncOps).catch(err =>
                console.error('[LeaveBalance] Balance sync error:', err.message)
            );
        }

        return res.status(200).json({ success: true, data: result });

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message });
    }
};

export const HandleCheckHalfDayLeave = async (req, res) => {
    try {
        const { employeeID, date } = req.query;

        if (!employeeID || !date) {
            return res.status(400).json({ success: false, message: "Employee ID and date are required" });
        }

        const employeeForScope = await Employee.findById(employeeID).select("organizationID").lean();
        if (!employeeForScope) {
            return res.status(404).json({ success: false, message: "Employee not found" });
        }
        if (!(await isOrgInScope(req, employeeForScope.organizationID))) {
            return res.status(403).json({ success: false, message: "You are not authorized to view this employee's leave." });
        }

        const targetDate = normalizeDate(new Date(date));

        const pendingHalfDayLeave = await Leave.findOne({
            employee: employeeID,
            status: "Pending",
            isHalfDay: true,
            startdate: { $lte: targetDate },
            enddate: { $gte: targetDate }
        }).populate("leaveType", "name");

        return res.status(200).json({
            success: true,
            hasPending: !!pendingHalfDayLeave,
            leave: pendingHalfDayLeave
        });
    } catch (error) {
        console.error("Error in HandleCheckHalfDayLeave:", error);
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message });
    }
};

// ---------------------------------------------------------------------------
// Read-only dry-run of HandleCreateLeave's balance/LOP decision — lets the frontend show
// "3 of 5 days will be Loss-of-Pay" (or the block reason) BEFORE the employee submits.
// Deliberately NOT shared code with HandleCreateLeave (duplicated, read-only subset only) —
// this is advisory UI sugar; the real create endpoint stays the sole source of enforcement,
// so a rare drift between the two here never has a financial consequence.
// ---------------------------------------------------------------------------
export const HandlePreviewLeaveApplication = async (req, res) => {
    try {
        const { startdate, enddate, employeeID, leaveType, durationType, halfDaySession } = req.query
        let targetEmployeeId = employeeID || req.userId || req.EMid

        if (!targetEmployeeId || !startdate || !enddate || !leaveType) {
            return res.status(400).json({ success: false, message: "employeeID, startdate, enddate and leaveType are required" })
        }

        const employee = await Employee.findById(targetEmployeeId)
        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" })
        }

        // Same authorization shape as HandleGetEmployeeLeaveBalance — this route also
        // accepts any authenticated token, and self-view must not require it.
        const previewSelfId = req.userId || req.EMid
        if (String(targetEmployeeId) !== String(previewSelfId || '')) {
            if (req.AdminId) {
                // Admin: unrestricted.
            } else if (req.HRid) {
                if (!(await isOrgInScope(req, employee.organizationID))) {
                    return res.status(403).json({ success: false, message: "You are not authorized to preview leave for this employee." })
                }
            } else if (req.EMid) {
                const { resolveManagedEmployeeIDs } = await import("../utils/managerTeamScope.js")
                const { allIDs } = await resolveManagedEmployeeIDs(req.EMid)
                if (!allIDs.includes(String(targetEmployeeId))) {
                    return res.status(403).json({ success: false, message: "You are not authorized to preview leave for this employee." })
                }
            } else {
                return res.status(403).json({ success: false, message: "You are not authorized to preview leave for this employee." })
            }
        }

        const leaveDate = new Date(startdate)
        const { leavePolicyOrgID: effectiveOrgID } = await resolveAssignment(employee, leaveDate)
        const leaveTypeDoc = await LeaveType.findById(leaveType)
        if (!leaveTypeDoc) {
            return res.status(404).json({ success: false, message: "Leave type not found" })
        }

        let finalIsHalfDay = false
        const finalDurationType = durationType || "Single Day"
        if (finalDurationType === "Half Day") {
            finalIsHalfDay = true
        } else if (leaveTypeDoc.isHalfDay && !durationType) {
            finalIsHalfDay = true
        }

        const { holidays, employeeSource, orgSource, sandwichRuleEnabled } = await getHolidaysAndWeeklyOffs(
            effectiveOrgID, startdate, enddate, employee
        )
        const weeklyOffs = { employeeSource, orgSource }
        const daysRequested = calculateLeaveDays(startdate, enddate, finalIsHalfDay, holidays, weeklyOffs, sandwichRuleEnabled)

        // Comp-off / unpaid types have no negative-balance concept — nothing to preview beyond the count.
        if (leaveTypeDoc.isCompOff) {
            const available = employee.compOffBalance || 0
            return res.status(200).json({
                success: true,
                data: { daysRequested, currentBalance: available, paidDays: Math.min(available, daysRequested), lopDays: 0, blocked: available < daysRequested, usesSetoff: false }
            })
        }
        if (leaveTypeDoc.isPaid === false) {
            return res.status(200).json({ success: true, data: { daysRequested, currentBalance: null, paidDays: 0, lopDays: 0, blocked: false, usesSetoff: false } })
        }

        const { getPlanContext, applyPlanOverrideToLeaveType } = await import("../utils/leavePlanResolver.js")
        const planCtx = await getPlanContext(employee)
        const balanceEntry = employee.leaveBalance.find(e => e.leaveType.toString() === leaveType.toString())
        const openingBalance = balanceEntry ? (balanceEntry.openingBalance || 0) : 0
        const manualTaken = balanceEntry ? (balanceEntry.taken || 0) : 0
        const encashedDays = balanceEntry ? (balanceEntry.encashedDays || 0) : 0
        const ltOverride = planCtx.overrides.get(leaveTypeDoc._id?.toString()) || null
        const ltForCalc = applyPlanOverrideToLeaveType(leaveTypeDoc, ltOverride)
        const allocated = getEffectiveGrant(ltForCalc, balanceEntry, employee, { planOverride: ltOverride })

        const approvedLeaves = await Leave.find({ employee: targetEmployeeId, leaveType, status: 'Approved' }).select("startdate enddate isHalfDay lopDays")
        const systemTaken = approvedLeaves.reduce((sum, l) =>
            sum + Math.max(0, calculateLeaveDays(l.startdate, l.enddate, l.isHalfDay) - (l.lopDays || 0)), 0
        )
        const currentBalance = Math.max(0, openingBalance + allocated - manualTaken - systemTaken - encashedDays)

        if (currentBalance >= daysRequested) {
            return res.status(200).json({ success: true, data: { daysRequested, currentBalance, paidDays: daysRequested, lopDays: 0, blocked: false, usesSetoff: false } })
        }

        // Insufficient — check setoff (informational only; the real endpoint applies it).
        const leaveTypeWithSetoff = await LeaveType.findById(leaveType).populate('setoffLeaveTypeID')
        const setoffType = leaveTypeWithSetoff?.setoffLeaveTypeID
        if (setoffType && setoffType.isActive && !setoffType.isCompOff) {
            const setoffEntry = employee.leaveBalance.find(e => e.leaveType.toString() === setoffType._id.toString())
            const setoffOverride = planCtx.overrides.get(setoffType._id?.toString()) || null
            const setoffForCalc = applyPlanOverrideToLeaveType(setoffType, setoffOverride)
            const setoffAllocated = getEffectiveGrant(setoffForCalc, setoffEntry, employee, { planOverride: setoffOverride })
            const setoffApproved = await Leave.find({ employee: targetEmployeeId, leaveType: setoffType._id, status: 'Approved' }).select("startdate enddate isHalfDay lopDays")
            const setoffSystemTaken = setoffApproved.reduce((sum, l) =>
                sum + Math.max(0, calculateLeaveDays(l.startdate, l.enddate, l.isHalfDay) - (l.lopDays || 0)), 0
            )
            const setoffBalance = Math.max(0,
                (setoffEntry?.openingBalance || 0) + setoffAllocated - (setoffEntry?.taken || 0) - setoffSystemTaken - (setoffEntry?.encashedDays || 0)
            )
            if (setoffBalance >= daysRequested) {
                return res.status(200).json({
                    success: true,
                    data: { daysRequested, currentBalance, paidDays: daysRequested, lopDays: 0, blocked: false, usesSetoff: true, setoffTypeName: setoffType.name }
                })
            }
        }

        // Neither own balance nor setoff covers it — negative-balance/auto-LOP policy is the last option.
        const shortfall = daysRequested - currentBalance
        const policy = leaveTypeDoc.negativeBalancePolicy
        const capOk = !policy?.maxNegativeDays || shortfall <= policy.maxNegativeDays
        if (policy?.allowNegative && capOk) {
            return res.status(200).json({
                success: true,
                data: { daysRequested, currentBalance, paidDays: currentBalance, lopDays: shortfall, blocked: false, usesSetoff: false }
            })
        }

        return res.status(200).json({
            success: true,
            data: { daysRequested, currentBalance, paidDays: 0, lopDays: 0, blocked: true, usesSetoff: false, setoffTypeName: setoffType?.name || null }
        })
    } catch (error) {
        console.error("Error in HandlePreviewLeaveApplication:", error)
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// ---------------------------------------------------------------------------
// Year-end carry-forward
// ---------------------------------------------------------------------------

/**
 * POST /api/v1/leave/carry-forward
 * HR triggers this at year-end to:
 *   - Roll eligible balances (carryForward=true) up to maxCarryForward cap
 *   - Lapse non-carry-forward balances
 * Body: { organizationID? } — defaults to the HR's own org.
 */
export const HandleYearEndCarryForward = async (req, res) => {
    try {
        const targetOrgID = req.body.organizationID || req.ORGID;

        if (!targetOrgID) {
            return res.status(400).json({ success: false, message: "Organization ID is required" });
        }
        if (!(await isOrgInScope(req, targetOrgID))) {
            return res.status(403).json({ success: false, message: "You are not authorized to run carry-forward for this organization." });
        }

        // Collect all org IDs in scope (target + descendants)
        const descendants = await fetchDescendantOrganizationIds(targetOrgID);
        const allOrgIDs = [targetOrgID.toString(), ...descendants.map(id => id.toString())];

        // Collect leave types accessible to this org (own + ancestor defaults)
        const ancestorOrgIDs = await fetchAncestorOrganizationIds(targetOrgID);
        const leaveTypes = await LeaveType.find({
            $or: [
                { organizationID: { $in: [targetOrgID, ...ancestorOrgIDs] } },
                { isSystemDefault: true }
            ],
            isActive: true
        }).lean();
        const leaveTypeMap = new Map(leaveTypes.map(lt => [lt._id.toString(), lt]));

        // Fetch org config for CompOff year-end lapse setting
        const workingHours = await WorkingHours.getActiveConfig(targetOrgID);
        const compOffYearEndLapse = workingHours?.compOffYearEndLapse || false;

        // Fetch all active employees in scope
        const employees = await Employee.find({
            organizationID: { $in: allOrgIDs },
            status: 'Active'
        });

        if (employees.length === 0) {
            return res.status(200).json({
                success: true,
                message: "No active employees found to process.",
                data: []
            });
        }

        // Compute period start per leave type and find the earliest one for the query window
        const ltPeriodStartMap = new Map();
        for (const [id, lt] of leaveTypeMap) {
            ltPeriodStartMap.set(id, getPeriodStartDate(lt.carryForwardPeriod || "April-March"));
        }
        const periodStarts = [...ltPeriodStartMap.values()];
        const earliestPeriodStart = periodStarts.length
            ? new Date(Math.min(...periodStarts.map(d => d.getTime())))
            : getPeriodStartDate("April-March");

        // Fetch WorkingHours for each unique employee org (getActiveConfig is memory-cached)
        const uniqueEmpOrgIDs = [...new Set(employees.map(e => e.organizationID.toString()))];
        const orgWHList = await Promise.all(uniqueEmpOrgIDs.map(id => WorkingHours.getActiveConfig(id)));
        const orgWHMap = new Map(uniqueEmpOrgIDs.map((id, i) => [id, orgWHList[i]]));

        // Build employee → weeklyOffs using their own org config (not the target org's)
        const empWeeklyOffsMap = new Map(employees.map(emp => {
            const orgId = emp.organizationID.toString();
            const orgWH = orgWHMap.get(orgId);
            return [emp._id.toString(), { employeeSource: emp, orgSource: orgWH }];
        }));

        // Fetch holidays per org from the period start; scope each employee to their own org's calendar
        // Per-EMPLOYEE holiday lists (was per-org): the leave days already consumed
        // depend on which days were holidays for that person, so two employees in one
        // org on different calendars must not be scored off the same list.
        // Upper bound = today; these are leaves already taken within the period.
        const periodHolidayIndex = await buildHolidayIndex(
            employees, earliestPeriodStart, new Date()
        );

        // Fetch approved leaves only from current period window (excludes all-time history)
        const employeeIDs = employees.map(e => e._id);
        const approvedLeaves = await Leave.find({
            employee: { $in: employeeIDs },
            status: "Approved",
            startdate: { $gte: earliestPeriodStart }
        }).select("employee leaveType startdate enddate isHalfDay").lean();

        // Build map: `${employeeID}_${leaveTypeID}` → system-tracked taken days in this period
        const systemTakenMap = new Map();
        for (const leave of approvedLeaves) {
            const ltId = leave.leaveType?.toString();
            const periodStart = ltPeriodStartMap.get(ltId);
            if (!periodStart) continue;
            if (normalizeDate(leave.startdate) < periodStart) continue;

            const empId = leave.employee?.toString();
            const weeklyOffs = empWeeklyOffsMap.get(empId) || {};
            const empHolidays = periodHolidayIndex.listFor(empId);
            const days = calculateLeaveDays(leave.startdate, leave.enddate, leave.isHalfDay, empHolidays, weeklyOffs);
            const key = `${leave.employee}_${leave.leaveType}`;
            systemTakenMap.set(key, (systemTakenMap.get(key) || 0) + days);
        }

        let processedCount = 0;
        const summary = [];
        const { getPlanContext: _getPlanCtxYE, applyPlanOverrideToLeaveType: _applyOverrideYE } = await import("../utils/leavePlanResolver.js")

        for (const employee of employees) {
            const changes = [];
            const planCtxYE = await _getPlanCtxYE(employee)

            for (const entry of employee.leaveBalance) {
                const lt = leaveTypeMap.get(entry.leaveType.toString());
                if (!lt) continue;
                // Unpaid (LWP) types have no opening-balance/carry-forward concept — they're
                // always uncapped (getEffectiveGrant returns Infinity for them). Without this
                // skip, `available`/`newOpening` below compute to Infinity and get written
                // straight into these Number fields — a real, permanent corruption.
                if (lt.isPaid === false) continue;
                // Skip leave types not in this employee's plan (F2)
                if (planCtxYE.allowedIDs && !planCtxYE.allowedIDs.has(lt._id?.toString())) continue;

                // Actual available = opening + annual grant − (manual taken + system taken + encashed)
                const manualTaken = entry.taken || 0;
                const systemTaken = systemTakenMap.get(`${employee._id}_${entry.leaveType}`) || 0;
                const totalTaken = manualTaken + systemTaken;
                const encashedDays = entry.encashedDays || 0;
                const currentOpening = entry.openingBalance || 0;
                const ltOverrideYE = planCtxYE.overrides.get(lt._id?.toString()) || null;
                const ltForCalcYE = _applyOverrideYE(lt, ltOverrideYE);
                const allocated = getEffectiveGrant(ltForCalcYE, entry, employee, { planOverride: ltOverrideYE });
                const available = Math.max(0, currentOpening + allocated - totalTaken - encashedDays);

                let newOpening;
                if (lt.carryForward) {
                    // maxCarryForward = 0 means "use annual grant as cap" (unlimited within year's worth)
                    const cap = lt.maxCarryForward > 0 ? lt.maxCarryForward : allocated;
                    newOpening = Math.min(available, cap);
                } else {
                    // No carry-forward — all unused days lapse
                    newOpening = 0;
                }

                changes.push({
                    leaveType: lt.name,
                    previousOpening: currentOpening,
                    available,
                    newOpening,
                    lapsed: available > 0 && newOpening < available
                });

                // Apply for new year
                entry.openingBalance = newOpening;
                entry.taken = 0;          // reset manual taken — new year starts clean
                entry.encashedDays = 0;   // reset encashment counter for new period
                entry.balance = newOpening + (lt.maxDays || 0); // stored balance for new year's full allocation
            }

            // Lapse comp-off balance at year-end if org policy requires it
            if (compOffYearEndLapse && employee.compOffBalance > 0) {
                changes.push({
                    leaveType: 'Comp-Off',
                    previousOpening: employee.compOffBalance,
                    available: employee.compOffBalance,
                    newOpening: 0,
                    lapsed: true
                });
                employee.compOffBalance = 0;
            }

            if (changes.length > 0) {
                await employee.save();
                summary.push({ employeeId: employee._id, empCode: employee.empCode, changes });
                processedCount++;
            }
        }

        logAction(req, "UPDATE", "LeaveBalance", targetOrgID, "Organization", {}, { carryForward: true },
            `Year-end carry-forward processed for ${processedCount} employees`);

        return res.status(200).json({
            success: true,
            message: `Year-end carry-forward processed for ${processedCount} employee(s)`,
            data: summary
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message });
    }
};

/**
 * PATCH /api/v1/leave/bulk-update  (HR/Admin/Manager)
 * Body: { leaveIDs: string[], status: "Approved"|"Rejected", remark?: string }
 * Processes each leave via the same logic as HandleUpdateLeavebyHR — returns per-leave results.
 */
export const HandleBulkUpdateLeaves = async (req, res) => {
    try {
        const { leaveIDs, status, remark } = req.body;

        if (!Array.isArray(leaveIDs) || leaveIDs.length === 0) {
            return res.status(400).json({ success: false, message: "leaveIDs array is required and must not be empty" });
        }
        if (!status || !["Approved", "Rejected"].includes(status)) {
            return res.status(400).json({ success: false, message: "status must be 'Approved' or 'Rejected'" });
        }
        if (status === "Rejected" && !remark?.trim()) {
            return res.status(400).json({ success: false, message: "Remark is required when rejecting leaves" });
        }

        const approverId = req.HRid || req.AdminId || req.EMid || req.userId;

        // Legacy (non-workflow) two-tier approval — same Manager→HR/Admin distinction
        // HandleUpdateLeavebyHR makes. Without this, a Manager bulk-approving here (including
        // the single-row "quick approve" button, which calls this same endpoint with a
        // one-item array) always finalized straight to "Approved", silently bypassing the
        // org's configured leaveApprovalMode:'FinalApproval' second sign-off requirement —
        // the exact same request approved via the Approval Inbox correctly stopped at
        // "Manager Approved". Resolved once here (not per-leave) since it only depends on
        // the caller, not the leave being acted on.
        const isManagerCaller = req.Role === "Manager";
        let managerHoldsLeaveApprove = false;
        if (isManagerCaller) {
            const assignment = await PermissionAssignment
                .findOne({ user: req.EMid || req.userId, userModel: "Employee", isActive: true })
                .select("flattenedPermissions").lean();
            managerHoldsLeaveApprove = (assignment?.flattenedPermissions || []).includes("LEAVE_APPROVE");
        }

        // Resolve approver display name once for all leaves in batch
        let approverDisplayName = "";
        try {
            if (req.Role === "Admin") {
                const a = await Admin.findById(approverId).select("firstname lastname").lean();
                if (a) approverDisplayName = `${a.firstname || ""} ${a.lastname || ""}`.trim();
            } else if (req.Role === "HumanResources") {
                const h = await HumanResources.findById(approverId).select("firstname lastname").lean();
                if (h) approverDisplayName = `${h.firstname || ""} ${h.lastname || ""}`.trim();
            } else {
                const e = await Employee.findById(approverId).select("firstname lastname").lean();
                if (e) approverDisplayName = `${e.firstname || ""} ${e.lastname || ""}`.trim();
            }
        } catch (_) {}

        let teamMemberIds = null;
        if (req.Role === "Manager") {
            // Bulk approval restricted to PRIMARY subordinates (cross-org authorised by relationship).
            const teamMembers = await Employee.find({ reportingManagerIDs: req.EMid || req.userId }).select("_id");
            teamMemberIds = teamMembers.map(m => m._id.toString());
        }

        let allowedOrgIDs = null;
        if (req.Role !== "Admin" && req.Role !== "Manager" && req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            allowedOrgIDs = [...(await resolveScopedOrgIds(req))];
        }

        // Notifications (in-app + push + WhatsApp) per successful leave — non-blocking.
        const { default: NotificationService } = await import("../utils/NotificationService.js");
        const { processWorkflowAction, getStageReviewers } = await import("../utils/workflowEngine.js");
        const approverLabel = approverDisplayName || (req.Role === "Admin" ? "Admin" : req.Role === "Manager" ? "Manager" : "HR");

        const results = [];

        for (const leaveID of leaveIDs) {
            try {
                const query = req.Role === "Admin" ? { _id: leaveID } : { _id: leaveID, organizationID: { $in: allowedOrgIDs } };
                if (teamMemberIds) query.employee = { $in: teamMemberIds };

                let leave = await Leave.findOne(query).populate("leaveType");

                // Phase 2 (§3): same deputation fallback as the single-approval path — the
                // org filter tests Leave.organizationID (always the HOME org), so a host org
                // that owns leave approval is otherwise rejected on its own employee.
                // Resolved at the leave's own start date, not today.
                if (!leave && req.Role !== "Admin" && !teamMemberIds && req.ORGID) {
                    const candidate = await Leave.findById(leaveID).populate("leaveType");
                    if (candidate) {
                        const emp = await Employee.findById(candidate.employee).select("organizationID salaryOrganizationID").lean();
                        const r = emp ? await resolveAssignment(emp, candidate.startdate) : null;
                        if (r?.isDeputed) {
                            const allowed = new Set((allowedOrgIDs || []).map(o => o?.toString()));
                            const owners = Array.isArray(r.leaveApprovalOrgID) ? r.leaveApprovalOrgID : [r.leaveApprovalOrgID];
                            if (owners.some(o => allowed.has(o?.toString()))) leave = candidate;
                        }
                    }
                }

                if (!leave) { results.push({ leaveID, success: false, message: "Not found or unauthorized" }); continue; }
                if (leave.status === status) { results.push({ leaveID, success: false, message: `Already ${status}` }); continue; }

                // ── Dynamic Workflow Redirect (same rule as the single-approval path,
                // HandleUpdateLeavebyHR) — a leave tied to a dynamic workflow must be
                // processed through the engine's own stages, never mutated directly here.
                // Without this, a bulk approve/reject (including the Manager's single-row
                // "quick approve" button, which calls this same endpoint with leaveIDs:[id])
                // would silently skip every configured approval stage and leave the
                // WorkflowInstance orphaned mid-flight.
                if (leave.workflowInstanceID) {
                    try {
                        // Same per-stage reviewer check HandleProcessAction enforces — Admin
                        // bypasses, everyone else must actually be an authorized reviewer for
                        // the CURRENT stage, not just hold the broad LEAVE_APPROVE permission.
                        if (req.Role !== 'Admin') {
                            const reviewers = await getStageReviewers(leave.workflowInstanceID);
                            const isAuthorized = reviewers.some(r => r.id.toString() === approverId.toString());
                            if (!isAuthorized) {
                                results.push({ leaveID, success: false, message: "You are not an authorized reviewer for this leave's current approval stage." });
                                continue;
                            }
                        }
                        const wfResult = await processWorkflowAction({
                            instanceId: leave.workflowInstanceID,
                            reviewerId: approverId,
                            reviewerModel: req.Role === 'Admin' ? 'Admin' : req.Role === 'Manager' ? 'Employee' : 'HumanResources',
                            reviewerName: approverDisplayName || 'Authorized Approver',
                            action: status === 'Rejected' ? 'REJECT' : 'APPROVE',
                            remarks: remark || ''
                        });
                        results.push({ leaveID, success: true, message: `Workflow processed: ${wfResult.status}` });
                    } catch (wfErr) {
                        results.push({ leaveID, success: false, message: wfErr.message || 'Workflow processing failed' });
                    }
                    continue;
                }

                const employee = await Employee.findById(leave.employee);
                if (!employee) { results.push({ leaveID, success: false, message: "Employee not found" }); continue; }

                const orgID = leave.organizationID || employee.organizationID;
                const leaveTypeDoc = leave.leaveType;
                const leaveTypeId = leaveTypeDoc._id || leaveTypeDoc;
                const { holidays, employeeSource, orgSource, sandwichRuleEnabled } = await getHolidaysAndWeeklyOffs(orgID, leave.startdate, leave.enddate, employee);
                const weeklyOffs = { employeeSource, orgSource }
                const daysRequested = calculateLeaveDays(leave.startdate, leave.enddate, leave.isHalfDay, holidays, weeklyOffs, sandwichRuleEnabled);

                const previousStatus = leave.status;

                // State machine: block impossible transitions
                const BULK_ALLOWED = {
                    "Pending": ["Approved", "Rejected"],
                    "Manager Approved": ["Approved", "Rejected"],
                    "Approved": ["Rejected"],
                    "Rejected": [],
                };
                if (!(BULK_ALLOWED[previousStatus] || []).includes(status)) {
                    results.push({ leaveID, success: false, message: `Cannot ${status.toLowerCase()} a "${previousStatus}" leave` }); continue;
                }

                // Same tier-2 gate as HandleUpdateLeavebyHR: a plain Manager (no org-wide
                // LEAVE_APPROVE) acting on a leave already at "Manager Approved" is trying to
                // finalize a decision that isn't theirs to make — that belongs to whoever holds
                // LEAVE_APPROVE for the org.
                const managerApprovalIsFinal = (await WorkingHours.getActiveConfig(orgID))?.leaveApprovalMode === "ManagerApproval";
                if (isManagerCaller && previousStatus === "Manager Approved" && status !== "Rejected" && !managerApprovalIsFinal && !managerHoldsLeaveApprove) {
                    results.push({ leaveID, success: false, message: "You have already approved this leave. It is now awaiting final HR/Admin approval." });
                    continue;
                }
                // A Manager who also holds LEAVE_APPROVE finalizing a "Manager Approved" leave
                // acts at the HR tier for THIS call, same as the single-approval path.
                const actingAsManager = isManagerCaller && !(previousStatus === "Manager Approved" && managerHoldsLeaveApprove);

                let effectiveStatus = status;
                if (actingAsManager && status === "Approved") {
                    effectiveStatus = managerApprovalIsFinal ? "Approved" : "Manager Approved";
                }

                // Apply the balance effect (deduct on final Approved / restore on reject-of-approved) —
                // shared core. Must use effectiveStatus: a Manager-tier "Manager Approved" outcome
                // has no balance effect yet, same as the single-approval path.
                const balanceResult = await applyLeaveBalanceTransition(leave, leaveTypeDoc, employee, orgID, daysRequested, effectiveStatus, previousStatus);
                if (!balanceResult.ok) { results.push({ leaveID, success: false, message: balanceResult.message }); continue; }

                leave.status = effectiveStatus;
                leave.approvedby = approverId;
                leave.approvedByType = req.Role === "Admin" ? "Admin" : req.Role === "Manager" ? "Manager" : "HumanResources";
                leave.approvedByName = approverDisplayName;
                leave.remark = effectiveStatus === "Rejected" ? remark.trim() : (leave.remark || "");
                await leave.save();

                // ── Arrear Trigger: if leave affects a locked salary month, flag arrear ──
                if (effectiveStatus === "Approved" || (effectiveStatus === "Rejected" && previousStatus === "Approved")) {
                    try {
                        const leaveMonths = getLeaveMonths(leave.startdate, leave.enddate);
                        const createdByModelType = req.AdminId ? 'Admin' : req.HRid ? 'HumanResources' : 'Employee';
                        for (const { month: lm, year: ly } of leaveMonths) {
                            await checkAndCreateArrear({
                                employeeID: leave.employee._id || leave.employee,
                                organizationID: orgID,
                                month: lm,
                                year: ly,
                                reasonType: 'LEAVE_APPROVED_LATE',
                                reason: `Bulk leave ${status.toLowerCase()} after salary lock`,
                                createdBy: approverId,
                                createdByModel: createdByModelType
                            });
                        }
                    } catch (_) {}
                }

                // ── Notify employee (in-app + push + WhatsApp) — non-blocking ──
                try {
                    const ltName = leaveTypeDoc?.name || "Leave";
                    const dateRange = `${new Date(leave.startdate).toLocaleDateString('en-IN')} - ${new Date(leave.enddate).toLocaleDateString('en-IN')}`;
                    if (effectiveStatus === "Approved") {
                        await NotificationService.emit({
                            type: "leaveApproved", orgID,
                            title: "Leave Approved",
                            body: `Your ${ltName} (${dateRange}) has been approved.`,
                            recipients: [{ user: leave.employee._id || leave.employee }],
                            link: "/leaves", relatedModel: "Leave", relatedId: leave._id,
                            whatsapp: { event: "leaveApproved", ctx: { name: employee.firstname, leaveType: ltName, dateRange, approver: approverLabel } },
                        });
                    } else if (effectiveStatus === "Rejected") {
                        await NotificationService.emit({
                            type: "leaveRejected", orgID,
                            title: "Leave Rejected",
                            body: `Your ${ltName} (${dateRange}) has been rejected.`,
                            recipients: [{ user: leave.employee._id || leave.employee }],
                            link: "/leaves", relatedModel: "Leave", relatedId: leave._id,
                            whatsapp: { event: "leaveRejected", ctx: { name: employee.firstname, leaveType: ltName, dateRange, approver: approverLabel, reason: remark?.trim() || "Not specified" } },
                        });
                    } else if (effectiveStatus === "Manager Approved") {
                        // First-level sign-off only — mirrors HandleUpdateLeavebyHR's own
                        // "Manager Approved" notification, so the employee isn't wrongly told
                        // "approved" when a second, final HR/Admin sign-off is still required.
                        await NotificationService.emit({
                            type: "leaveApproved", orgID,
                            title: "Leave: Manager Approved",
                            body: `Your ${ltName} has been approved by manager. Awaiting HR final approval.`,
                            recipients: [{ user: leave.employee._id || leave.employee }],
                            link: "/leaves", relatedModel: "Leave", relatedId: leave._id,
                            whatsapp: { event: "leaveManagerApproved", ctx: { name: employee.firstname, leaveType: ltName, dateRange, manager: approverLabel } },
                        });
                    }
                } catch (_) { /* non-fatal */ }

                results.push({ leaveID, success: true, status: effectiveStatus });
            } catch (err) {
                results.push({ leaveID, success: false, message: err.message });
            }
        }

        const succeeded = results.filter(r => r.success).length;
        const failed = results.filter(r => !r.success).length;

        logAction(req, "BULK_UPDATE", "Leave", null, "Leave", null,
            { succeeded, failed, status, approverDisplayName, total: leaveIDs.length },
            `Bulk leave ${status} by ${req.Role}: ${succeeded} succeeded, ${failed} failed`);

        return res.status(200).json({
            success: true,
            message: `Bulk update: ${succeeded} succeeded, ${failed} failed`,
            results
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message });
    }
};

/**
 * GET /api/v1/leave/carry-forward-preview
 * Dry-run of year-end carry-forward — identical logic but NO writes.
 * Returns per-employee impact so HR can review before executing.
 */
export const HandleCarryForwardPreview = async (req, res) => {
    try {
        const targetOrgID = req.query.organizationID || req.ORGID;

        if (!targetOrgID) {
            return res.status(400).json({ success: false, message: "Organization ID is required" });
        }
        if (!(await isOrgInScope(req, targetOrgID))) {
            return res.status(403).json({ success: false, message: "You are not authorized to preview carry-forward for this organization." });
        }

        const descendants = await fetchDescendantOrganizationIds(targetOrgID);
        const allOrgIDs = [targetOrgID.toString(), ...descendants.map(id => id.toString())];

        const ancestorOrgIDs = await fetchAncestorOrganizationIds(targetOrgID);
        const leaveTypes = await LeaveType.find({
            $or: [
                { organizationID: { $in: [targetOrgID, ...ancestorOrgIDs] } },
                { isSystemDefault: true }
            ],
            isActive: true
        }).lean();
        const leaveTypeMap = new Map(leaveTypes.map(lt => [lt._id.toString(), lt]));

        const workingHours = await WorkingHours.getActiveConfig(targetOrgID);
        const compOffYearEndLapse = workingHours?.compOffYearEndLapse || false;

        const employees = await Employee.find({
            organizationID: { $in: allOrgIDs },
            status: 'Active'
        }).lean();

        if (employees.length === 0) {
            return res.status(200).json({ success: true, message: "No active employees found.", data: [], totalEmployees: 0 });
        }

        // Compute period start per leave type
        const ltPeriodStartMap = new Map();
        for (const [id, lt] of leaveTypeMap) {
            ltPeriodStartMap.set(id, getPeriodStartDate(lt.carryForwardPeriod || "April-March"));
        }
        const periodStarts = [...ltPeriodStartMap.values()];
        const earliestPeriodStart = periodStarts.length
            ? new Date(Math.min(...periodStarts.map(d => d.getTime())))
            : getPeriodStartDate("April-March");

        const uniqueEmpOrgIDs = [...new Set(employees.map(e => e.organizationID.toString()))];
        const orgWHList = await Promise.all(uniqueEmpOrgIDs.map(id => WorkingHours.getActiveConfig(id)));
        const orgWHMap = new Map(uniqueEmpOrgIDs.map((id, i) => [id, orgWHList[i]]));

        const empWeeklyOffsMap = new Map(employees.map(emp => {
            const orgId = emp.organizationID.toString();
            const orgWH = orgWHMap.get(orgId);
            return [emp._id.toString(), { employeeSource: emp, orgSource: orgWH }];
        }));

        // Per-EMPLOYEE holiday lists (was per-org): the leave days already consumed
        // depend on which days were holidays for that person, so two employees in one
        // org on different calendars must not be scored off the same list.
        // Upper bound = today; these are leaves already taken within the period.
        const periodHolidayIndex = await buildHolidayIndex(
            employees, earliestPeriodStart, new Date()
        );

        const employeeIDs = employees.map(e => e._id);
        const approvedLeaves = await Leave.find({
            employee: { $in: employeeIDs },
            status: "Approved",
            startdate: { $gte: earliestPeriodStart }
        }).select("employee leaveType startdate enddate isHalfDay").lean();

        const systemTakenMap = new Map();
        for (const leave of approvedLeaves) {
            const ltId = leave.leaveType?.toString();
            const periodStart = ltPeriodStartMap.get(ltId);
            if (!periodStart) continue;
            if (normalizeDate(leave.startdate) < periodStart) continue;

            const empId = leave.employee?.toString();
            const weeklyOffs = empWeeklyOffsMap.get(empId) || {};
            const empHolidays = periodHolidayIndex.listFor(empId);
            const days = calculateLeaveDays(leave.startdate, leave.enddate, leave.isHalfDay, empHolidays, weeklyOffs);
            const key = `${leave.employee}_${leave.leaveType}`;
            systemTakenMap.set(key, (systemTakenMap.get(key) || 0) + days);
        }

        const preview = [];
        let lapsedCount = 0;
        const { getPlanContext: _getPlanCtxCFP, applyPlanOverrideToLeaveType: _applyOverrideCFP } = await import("../utils/leavePlanResolver.js")

        for (const employee of employees) {
            const changes = [];
            const planCtxCFP = await _getPlanCtxCFP(employee)

            for (const entry of (employee.leaveBalance || [])) {
                const lt = leaveTypeMap.get(entry.leaveType?.toString());
                if (!lt) continue;
                if (planCtxCFP.allowedIDs && !planCtxCFP.allowedIDs.has(lt._id?.toString())) continue;

                const manualTaken = entry.taken || 0;
                const systemTaken = systemTakenMap.get(`${employee._id}_${entry.leaveType}`) || 0;
                const encashedDays = entry.encashedDays || 0;
                const ltOverrideCFP = planCtxCFP.overrides.get(lt._id?.toString()) || null;
                const ltForCalcCFP = _applyOverrideCFP(lt, ltOverrideCFP);
                const allocated = getEffectiveGrant(ltForCalcCFP, entry, employee, { planOverride: ltOverrideCFP });
                const available = Math.max(0, (entry.openingBalance || 0) + allocated - manualTaken - systemTaken - encashedDays);

                let newOpening;
                if (lt.carryForward) {
                    const cap = lt.maxCarryForward > 0 ? lt.maxCarryForward : allocated;
                    newOpening = Math.min(available, cap);
                } else {
                    newOpening = 0;
                }

                const willLapse = available > 0 && newOpening < available;
                if (willLapse) lapsedCount++;

                changes.push({
                    leaveType: lt.name,
                    carryForward: lt.carryForward,
                    currentOpening: entry.openingBalance || 0,
                    available,
                    newOpening,
                    lapsedDays: Math.max(0, available - newOpening),
                    willLapse
                });
            }

            if (compOffYearEndLapse && (employee.compOffBalance || 0) > 0) {
                changes.push({
                    leaveType: 'Comp-Off',
                    carryForward: false,
                    currentOpening: employee.compOffBalance,
                    available: employee.compOffBalance,
                    newOpening: 0,
                    lapsedDays: employee.compOffBalance,
                    willLapse: true
                });
                lapsedCount++;
            }

            if (changes.length > 0) {
                preview.push({
                    employeeId: employee._id,
                    empCode: employee.empCode,
                    name: `${employee.firstname} ${employee.lastname || ''}`.trim(),
                    department: employee.department || '',
                    changes
                });
            }
        }

        return res.status(200).json({
            success: true,
            message: `Preview ready — ${preview.length} employees affected, ${lapsedCount} leave type(s) will have days lapsed.`,
            data: preview,
            totalEmployees: preview.length,
            lapsedCount
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message });
    }
};
