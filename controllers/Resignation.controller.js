import { Resignation } from '../models/Resignation.model.js';
import { ExitChecklist, DEFAULT_CHECKLIST_ITEMS } from '../models/ExitChecklist.model.js';
import { FullFinalSettlement } from '../models/FullFinalSettlement.model.js';
import { Employee } from '../models/Employee.model.js';
import { HumanResources } from '../models/HR.model.js';
// Leave / WFHOD / Regularization / CompOff / ShiftSwap / Appraisal / EmployeeShift /
// Deputation are NOT imported here any more — the relieve cascade that used to touch
// them inline now lives in utils/separationEffects.js, shared with the nightly LWD sweep.
import { resolveScopedOrgIds } from '../utils/orgScopeGuard.js';
import { logAction } from '../utils/logger.js';
import {
    EXIT_REASONS,
    EXIT_REASON_CATEGORIES,
    EXIT_REASON_CATEGORY_BY_REASON,
    REHIRE_ELIGIBILITY,
} from '../config/enums.js';
import { isBeforeToday, istStartOfToday } from '../utils/istDate.js';
import { applyRelieveSideEffects } from '../utils/separationEffects.js';
import { bindOpenAssetAssignmentsToChecklistItems } from '../utils/exitAssetBinding.js';

// ─── helpers ──────────────────────────────────────────────────────────────────

/**
 * Employee projection for every resignation read.
 *
 * ONE constant rather than a string re-typed per populate: the list and the detail
 * endpoints feed the same UI, and when they drift the detail view shows a field the
 * list silently omits. `status` is here because a row's real meaning depends on it —
 * separationStatus 'Relieved' with status still 'Active' is precisely the broken state
 * the LWD sweep exists to fix, and the UI cannot flag it if it never receives it.
 */
const EMPLOYEE_SEPARATION_FIELDS =
    'firstname lastname empCode email department designation organizationID ' +
    'status separationStatus lastWorkingDay relievingDate ' +
    'exitReason exitReasonCategory rehireEligible noticePeriodShortfallDays';

const getAllowedOrgIDs = async (req) => {
    if (req.Role === 'Admin') return null; // Admin sees everything
    // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
    return [...(await resolveScopedOrgIds(req))];
};

const getActorRef = (req) => {
    if (req.Role === 'Admin') return { id: req.AdminId || req.userId, type: 'Admin', name: null };
    if (req.Role === 'Manager') return { id: req.EMid || req.userId, type: 'Manager', name: null };
    return { id: req.HRid || req.userId, type: 'HumanResources', name: null };
};

/**
 * Verify HR/Admin is authorised to act on a resignation.
 * Admin: always allowed.
 * HR: their ORGID must be within the resignation's org hierarchy (own org or ancestor).
 * Returns { allowed: bool, isCrossOrg: bool }
 */
const checkHRAuthorization = async (req, resignationOrgId) => {
    if (req.Role === 'Admin') return { allowed: true, isCrossOrg: false };
    if (req.Role === 'Manager') return { allowed: true, isCrossOrg: false }; // Manager checked separately via direct-report
    const allowedOrgIDs = await getAllowedOrgIDs(req);
    const orgIdStr = resignationOrgId?.toString();
    const allowed = allowedOrgIDs.includes(orgIdStr);
    const isCrossOrg = allowed && req.ORGID?.toString() !== orgIdStr;
    return { allowed, isCrossOrg };
};

/**
 * Resolve full name of the actor for timeline/audit display.
 * Manager = Employee model; HR = HumanResources model; Admin = HumanResources model fallback.
 */
const resolveActorName = async (id, type) => {
    try {
        if (!id) return null;
        if (type === 'Manager') {
            const emp = await Employee.findById(id).select('firstname lastname').lean();
            return emp ? `${emp.firstname} ${emp.lastname}`.trim() : null;
        }
        // HumanResources / Admin both live in HumanResources collection
        const hr = await HumanResources.findById(id).select('firstname lastname').lean();
        return hr ? `${hr.firstname} ${hr.lastname}`.trim() : null;
    } catch { return null; }
};

// ─── Employee: submit resignation ─────────────────────────────────────────────

/**
 * POST /api/v1/resignation/submit
 * Employee self-submits their resignation.
 */
export const HandleEmployeeSubmitResignation = async (req, res) => {
    try {
        const employeeId = req.EMid || req.userId;
        const { proposedLastDay, reason, reasonDetails, resignationLetter, noticePeriodDays } = req.body;

        if (!proposedLastDay || !reason) {
            return res.status(400).json({ success: false, message: 'Proposed last day and reason are required' });
        }

        const employee = await Employee.findById(employeeId);
        if (!employee) return res.status(404).json({ success: false, message: 'Employee not found' });

        // Prevent duplicate active resignations
        const existing = await Resignation.findOne({
            employee: employeeId,
            status: { $in: ['Submitted', 'Acknowledged', 'Accepted'] }
        });
        if (existing) {
            return res.status(400).json({ success: false, message: 'You already have an active resignation in progress' });
        }

        const resignation = await Resignation.create({
            employee:          employeeId,
            organizationID:    employee.organizationID,
            proposedLastDay,
            reason,
            reasonDetails:     reasonDetails || '',
            resignationLetter: resignationLetter || '',
            noticePeriodDays:  noticePeriodDays || 30,
            status:            'Submitted'
        });

        // Update employee separation status
        await Employee.findByIdAndUpdate(employeeId, {
            separationStatus: 'Resigned',
            resignationDate:  new Date()
        });

        logAction(req, 'CREATE', 'Resignation', resignation._id, 'Resignation', {}, resignation.toObject(),
            `Employee ${employeeId} submitted resignation`);

        // Attempt workflow-based approval — falls back to legacy HR manual flow if no active workflow configured
        try {
            const { initiateWorkflow } = await import("../utils/workflowEngine.js");
            await initiateWorkflow({
                event: 'RESIGNATION',
                orgId: employee.organizationID,
                targetId: resignation._id,
                targetModel: 'Resignation',
                requesterId: employeeId,
                requesterModel: 'Employee'
            });
        } catch (_) { /* non-fatal — legacy HR flow still works */ }

        // ── Notify HR: resignation submitted (in-app + WhatsApp; non-blocking) ──
        try {
            const { default: NotificationService } = await import("../utils/NotificationService.js");
            const hrs = await HumanResources.find({ organizationID: employee.organizationID })
                .select("firstname contactnumber").lean();
            const empName = `${employee.firstname} ${employee.lastname || ""}`.trim();
            const empCode = employee.empCode || "-";
            const submittedDate = new Date().toLocaleDateString('en-IN');
            const lastWorkingDay = new Date(proposedLastDay).toLocaleDateString('en-IN');

            await NotificationService.emit({
                type: "resignationSubmitted",
                orgID: employee.organizationID,
                title: "Resignation Submitted",
                body: `${empName} has submitted a resignation. Last working day: ${lastWorkingDay}.`,
                recipients: hrs.map(h => ({ user: h._id })),
                link: "/resignations", relatedModel: "Resignation", relatedId: resignation._id,
                priority: "high",
                whatsapp: {
                    event: "resignationSubmitted",
                    to: hrs.map(h => h.contactnumber).filter(Boolean),
                    recipientType: "HR",
                    ctx: { hrName: "Team", empName, empCode, submittedDate, lastWorkingDay },
                },
            });
        } catch (_) { /* non-fatal */ }

        return res.status(201).json({ success: true, message: 'Resignation submitted successfully', data: resignation });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Employee: get own resignations ──────────────────────────────────────────

/**
 * GET /api/v1/resignation/my
 * Employee views their own resignation(s).
 */
export const HandleEmployeeGetMyResignation = async (req, res) => {
    try {
        const employeeId = req.EMid || req.userId;
        const resignations = await Resignation.find({ employee: employeeId })
            .sort({ createdAt: -1 });
        return res.status(200).json({ success: true, data: resignations });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Employee: withdraw resignation ──────────────────────────────────────────

/**
 * PATCH /api/v1/resignation/withdraw/:id
 * Employee withdraws their Submitted resignation (before HR acknowledges).
 */
export const HandleEmployeeWithdrawResignation = async (req, res) => {
    try {
        const employeeId = req.EMid || req.userId;
        const resignation = await Resignation.findById(req.params.id);

        if (!resignation) return res.status(404).json({ success: false, message: 'Resignation not found' });
        if (resignation.employee.toString() !== employeeId.toString()) {
            return res.status(403).json({ success: false, message: 'Unauthorized' });
        }
        if (!['Submitted', 'Acknowledged'].includes(resignation.status)) {
            return res.status(400).json({ success: false, message: `Cannot withdraw a resignation that is ${resignation.status}` });
        }

        resignation.status = 'Withdrawn';
        await resignation.save();

        await Employee.findByIdAndUpdate(employeeId, {
            separationStatus: 'Active',
            resignationDate:  null
        });

        logAction(req, 'UPDATE', 'Resignation', resignation._id, 'Resignation',
            { status: resignation.status }, { status: 'Withdrawn' }, 'Employee withdrew resignation');

        return res.status(200).json({ success: true, message: 'Resignation withdrawn', data: resignation });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── HR / Admin / Manager: initiate separation for an employee ────────────────

/**
 * POST /api/v1/resignation/initiate
 * HR, Admin, or Manager creates a resignation/termination record on behalf of an employee.
 * Supports Termination, Absconding, Contract End, and any standard separation reason.
 * Manager: limited to their direct reports only.
 * HR/Admin: scoped to their org hierarchy (cross-org flagged in audit).
 */
export const HandleHRInitiateResignation = async (req, res) => {
    try {
        const {
            employeeId, proposedLastDay, reason, reasonDetails, hrRemarks,
            noticePeriodDays, noticePeriodWaived,
            exitReasonCategory, rehireEligible,
        } = req.body;

        if (!employeeId || !proposedLastDay || !reason) {
            return res.status(400).json({ success: false, message: 'employeeId, proposedLastDay and reason are required' });
        }

        if (!EXIT_REASONS.includes(reason)) {
            return res.status(400).json({ success: false, message: 'Invalid reason' });
        }
        if (exitReasonCategory && !EXIT_REASON_CATEGORIES.includes(exitReasonCategory)) {
            return res.status(400).json({ success: false, message: 'Invalid exitReasonCategory' });
        }
        if (rehireEligible && !REHIRE_ELIGIBILITY.includes(rehireEligible)) {
            return res.status(400).json({ success: false, message: 'Invalid rehireEligible' });
        }

        const employee = await Employee.findById(employeeId)
            .select('organizationID status firstname lastname empCode separationStatus reportingManagerIDs');
        if (!employee) return res.status(404).json({ success: false, message: 'Employee not found' });
        if (employee.status === 'Inactive') return res.status(400).json({ success: false, message: 'Employee is already inactive' });

        // ── Authorization ──────────────────────────────────────────────────────
        let isCrossOrg = false;

        if (req.Role === 'Manager') {
            // Manager can only act on their direct reports
            const managerId = (req.EMid || req.userId)?.toString();
            const isDirectReport = employee.reportingManagerIDs?.some(mid => mid.toString() === managerId);
            if (!isDirectReport) {
                return res.status(403).json({ success: false, message: 'Unauthorized: employee is not your direct report' });
            }
        } else {
            // HR / Admin: org hierarchy check
            const result = await checkHRAuthorization(req, employee.organizationID);
            if (!result.allowed) return res.status(403).json({ success: false, message: 'Unauthorized: employee does not belong to your organization hierarchy' });
            isCrossOrg = result.isCrossOrg;
        }

        // Prevent duplicate active separations
        const existing = await Resignation.findOne({
            employee: employeeId,
            status: { $in: ['Submitted', 'Acknowledged', 'Accepted'] }
        });
        if (existing) return res.status(400).json({ success: false, message: 'Employee already has an active resignation/termination in progress' });

        const actor = getActorRef(req);
        const actorName = await resolveActorName(actor.id, actor.type);
        const now = new Date();

        const resignation = await Resignation.create({
            employee:           employeeId,
            organizationID:     employee.organizationID,
            proposedLastDay:    new Date(proposedLastDay),
            confirmedLastDay:   new Date(proposedLastDay),
            reason,
            reasonDetails:      reasonDetails || '',
            hrRemarks:          hrRemarks || '',
            noticePeriodDays:   noticePeriodDays ?? 0,
            noticePeriodWaived: noticePeriodWaived ?? true,
            // Skip Submitted/Acknowledged — authority decision is final
            status:             'Accepted',
            acceptedBy:         actor.id,
            acceptedByType:     actor.type,
            acceptedAt:         now,
            acceptedByName:     actorName,
            // Initiation audit fields
            initiatedBy:        actor.id,
            initiatedByType:    actor.type,
            initiatedByName:    actorName,
            initiatedAt:        now,
            // Cross-org audit
            initiatedByOrgID:   isCrossOrg ? req.ORGID : null,
            isCrossOrgAction:   isCrossOrg
        });

        // Employee status — depends on reason.
        //
        // ⚠️ This used to write the past-tense 'Absconded', which Employee.separationStatus'
        // enum does not contain. `findByIdAndUpdate` skips validators by default, so Mongoose
        // never rejected it and the invalid value went straight into the database. Fixed to
        // the enum's 'Absconding'; SEPARATION_IN_PROGRESS_STATUSES still lists the old value
        // so the LWD sweep picks up rows already written the wrong way.
        const separationStatus = reason === 'Termination' ? 'Terminated'
            : reason === 'Absconding'  ? 'Absconding'
            : 'Serving-Notice';

        const lastWorkingDay = new Date(proposedLastDay);

        // Notice shortfall — computed HERE, not taken from the client. It feeds an F&F
        // recovery amount, so it must not be something a caller can post an arbitrary
        // number into. Days served counts from today to the last working day; a waived
        // notice has no shortfall by definition.
        const daysServed = Math.max(0, Math.round((lastWorkingDay - istStartOfToday()) / 86400000));
        const noticeShortfall = (noticePeriodWaived ?? true)
            ? 0
            : Math.max(0, (Number(noticePeriodDays) || 0) - daysServed);

        await Employee.findByIdAndUpdate(employeeId, {
            separationStatus,
            resignationDate: now,
            lastWorkingDay,
            exitReason: reason,
            exitReasonCategory: exitReasonCategory || EXIT_REASON_CATEGORY_BY_REASON[reason],
            noticePeriodShortfallDays: noticeShortfall,
            ...(rehireEligible ? { rehireEligible } : {}),
        });

        // If the last working day is ALREADY behind us — a termination filed after the fact,
        // an absconding recorded a week later, a backdated contract end — there is nothing to
        // wait for. Run the FULL relieve cascade now rather than leaving live credentials,
        // open approvals and active deputations in place until the 00:30 sweep. Doing only
        // the status flip here was the bug: it produced an Inactive employee whose leave
        // requests, deputations and location tracking were all still running.
        if (isBeforeToday(lastWorkingDay)) {
            await applyRelieveSideEffects({
                employeeID: employeeId,
                relievingDate: lastWorkingDay,
                reason,
            });
            resignation.status = 'Relieved';
            await resignation.save();
        }

        // Auto-create exit checklist
        const existingChecklist = await ExitChecklist.findOne({ resignation: resignation._id });
        if (!existingChecklist) {
            const checklistItems = await bindOpenAssetAssignmentsToChecklistItems(
                DEFAULT_CHECKLIST_ITEMS.map(i => ({ ...i, status: 'Pending' })),
                employeeId,
                employee.organizationID
            );
            await ExitChecklist.create({
                employee:       employeeId,
                resignation:    resignation._id,
                organizationID: employee.organizationID,
                items:          checklistItems,
                overallStatus:  'Pending'
            });
        }

        const actionType = isCrossOrg ? 'CROSS_ORG_ACTION' : 'CREATE';
        logAction(req, actionType, 'Resignation', resignation._id, 'Resignation', {}, resignation.toObject(),
            `${actor.type} (${actorName || actor.id}) initiated ${reason} for employee ${employee.empCode || employeeId}` +
            (isCrossOrg ? ` (cross-org: acting org ${req.ORGID} → employee org ${employee.organizationID})` : '')
        );

        return res.status(201).json({ success: true, message: `${reason} initiated successfully`, data: resignation });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── HR / Admin: get all resignations ────────────────────────────────────────

/**
 * GET /api/v1/resignation/all
 * HR/Admin retrieves all resignations within their org hierarchy.
 */
export const HandleGetAllResignations = async (req, res) => {
    try {
        const query = {};

        if (req.Role === 'Manager') {
            // Manager sees only their direct team members' resignations
            const managerId = req.EMid || req.userId;
            const teamMembers = await Employee.find(
                { reportingManagerIDs: managerId },
                '_id'
            );
            query.employee = { $in: teamMembers.map(m => m._id) };
        } else if (req.Role !== 'Admin') {
            // HR: own org + descendants
            const allowedOrgIDs = await getAllowedOrgIDs(req);
            if (allowedOrgIDs) query.organizationID = { $in: allowedOrgIDs };
        }
        // Admin: no filter (sees all)

        if (req.query.status) query.status = req.query.status;

        // Filter by who initiated: 'self' = employee-submitted, 'hr' = HR/Admin initiated, 'manager' = manager initiated
        if (req.query.initiationType) {
            if (req.query.initiationType === 'self') {
                query.initiatedBy = null; // no initiatedBy = self-submitted
            } else if (req.query.initiationType === 'manager') {
                query.initiatedByType = 'Manager';
            } else if (req.query.initiationType === 'hr') {
                query.initiatedByType = { $in: ['HumanResources', 'Admin'] };
            }
        }

        // Filter by reason (e.g. Termination, Absconding, Resignation)
        if (req.query.reason) query.reason = req.query.reason;

        const resignations = await Resignation.find(query)
            .populate('employee', EMPLOYEE_SEPARATION_FIELDS)
            .populate('organizationID', 'name')
            .populate('initiatedByOrgID', 'name')
            .sort({ createdAt: -1 });

        return res.status(200).json({ success: true, data: resignations });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── HR / Admin: get single resignation ──────────────────────────────────────

/**
 * GET /api/v1/resignation/:id
 */
export const HandleGetResignation = async (req, res) => {
    try {
        const resignation = await Resignation.findById(req.params.id)
            .populate('employee', `${EMPLOYEE_SEPARATION_FIELDS} joiningDate`)
            .populate('organizationID', 'name');

        if (!resignation) return res.status(404).json({ success: false, message: 'Resignation not found' });

        // Hierarchy check
        if (req.Role !== 'Admin') {
            const allowedOrgIDs = await getAllowedOrgIDs(req);
            const orgRef = resignation.organizationID;
            const orgId = orgRef && typeof orgRef === 'object' ? orgRef._id?.toString() : orgRef?.toString();
            if (!orgId || !allowedOrgIDs.includes(orgId)) {
                return res.status(403).json({ success: false, message: 'Unauthorized' });
            }
        }

        return res.status(200).json({ success: true, data: resignation });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── HR / Admin: acknowledge resignation ─────────────────────────────────────

/**
 * PATCH /api/v1/resignation/acknowledge/:id
 * HR marks the resignation as acknowledged (first response to employee).
 */
export const HandleAcknowledgeResignation = async (req, res) => {
    try {
        const resignation = await Resignation.findById(req.params.id)
            .populate('employee', 'reportingManagerIDs');
        if (!resignation) return res.status(404).json({ success: false, message: 'Resignation not found' });
        if (resignation.status !== 'Submitted') {
            return res.status(400).json({ success: false, message: `Resignation is already ${resignation.status}` });
        }

        // Manager can only act on their direct reports
        if (req.Role === 'Manager') {
            const managerId = (req.EMid || req.userId)?.toString();
            const isDirectReport = resignation.employee.reportingManagerIDs?.some(
                mid => mid.toString() === managerId
            );
            if (!isDirectReport) {
                return res.status(403).json({ success: false, message: 'You are not authorized to act on this resignation' });
            }
        } else {
            const { allowed, isCrossOrg } = await checkHRAuthorization(req, resignation.organizationID);
            if (!allowed) return res.status(403).json({ success: false, message: 'Unauthorized: resignation does not belong to your organization hierarchy' });
            if (isCrossOrg) { resignation.isCrossOrgAction = true; resignation.initiatedByOrgID = req.ORGID; }
        }

        const actor = getActorRef(req);
        resignation.status             = 'Acknowledged';
        resignation.acknowledgedBy     = actor.id;
        resignation.acknowledgedByType = actor.type;
        resignation.acknowledgedAt     = new Date();
        resignation.acknowledgedByName = await resolveActorName(actor.id, actor.type);
        if (req.body.hrRemarks) resignation.hrRemarks = req.body.hrRemarks;
        await resignation.save();

        await Employee.findByIdAndUpdate(resignation.employee, { separationStatus: 'Serving-Notice' });

        const actionType = resignation.isCrossOrgAction ? 'CROSS_ORG_ACTION' : 'UPDATE';
        logAction(req, actionType, 'Resignation', resignation._id, 'Resignation',
            { status: 'Submitted' }, { status: 'Acknowledged' },
            `HR acknowledged resignation${resignation.isCrossOrgAction ? ` (cross-org: acting org ${req.ORGID} → employee org ${resignation.organizationID})` : ''}`);

        return res.status(200).json({ success: true, message: 'Resignation acknowledged', data: resignation });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── HR / Admin: accept resignation ──────────────────────────────────────────

/**
 * PATCH /api/v1/resignation/accept/:id
 * HR accepts the resignation, sets the confirmed last working day,
 * and auto-creates the exit checklist.
 */
export const HandleAcceptResignation = async (req, res) => {
    try {
        const { confirmedLastDay, noticePeriodWaived, hrRemarks } = req.body;
        if (!confirmedLastDay) {
            return res.status(400).json({ success: false, message: 'Confirmed last day is required' });
        }

        const resignation = await Resignation.findById(req.params.id)
            .populate('employee', 'firstname lastname empCode organizationID reportingManagerIDs');
        if (!resignation) return res.status(404).json({ success: false, message: 'Resignation not found' });
        if (!['Submitted', 'Acknowledged'].includes(resignation.status)) {
            return res.status(400).json({ success: false, message: `Cannot accept a resignation that is ${resignation.status}` });
        }

        // Manager can only act on their direct reports
        if (req.Role === 'Manager') {
            const managerId = (req.EMid || req.userId)?.toString();
            const isDirectReport = resignation.employee.reportingManagerIDs?.some(
                mid => mid.toString() === managerId
            );
            if (!isDirectReport) {
                return res.status(403).json({ success: false, message: 'You are not authorized to act on this resignation' });
            }
        } else {
            const { allowed, isCrossOrg } = await checkHRAuthorization(req, resignation.organizationID);
            if (!allowed) return res.status(403).json({ success: false, message: 'Unauthorized: resignation does not belong to your organization hierarchy' });
            if (isCrossOrg) { resignation.isCrossOrgAction = true; resignation.initiatedByOrgID = req.ORGID; }
        }

        // confirmedLastDay must not be before proposedLastDay
        if (new Date(confirmedLastDay) < new Date(resignation.proposedLastDay)) {
            return res.status(400).json({ success: false, message: 'Confirmed last day cannot be before the proposed last day' });
        }

        const actor = getActorRef(req);
        resignation.status          = 'Accepted';
        resignation.confirmedLastDay = new Date(confirmedLastDay);
        resignation.acceptedBy      = actor.id;
        resignation.acceptedByType  = actor.type;
        resignation.acceptedAt      = new Date();
        resignation.acceptedByName  = await resolveActorName(actor.id, actor.type);
        if (noticePeriodWaived !== undefined) {
            resignation.noticePeriodWaived = noticePeriodWaived;
            if (noticePeriodWaived) {
                resignation.waiverApprovedBy     = actor.id;
                resignation.waiverApprovedByType = actor.type;
            }
        }
        if (hrRemarks) resignation.hrRemarks = hrRemarks;
        await resignation.save();

        // Update employee
        await Employee.findByIdAndUpdate(resignation.employee._id, {
            separationStatus: 'Serving-Notice',
            lastWorkingDay:   new Date(confirmedLastDay)
        });

        // Auto-create exit checklist if not already present
        const existingChecklist = await ExitChecklist.findOne({ resignation: resignation._id });
        if (!existingChecklist) {
            const checklistItems = await bindOpenAssetAssignmentsToChecklistItems(
                DEFAULT_CHECKLIST_ITEMS.map(i => ({ ...i, status: 'Pending' })),
                resignation.employee._id,
                resignation.organizationID
            );
            await ExitChecklist.create({
                employee:       resignation.employee._id,
                resignation:    resignation._id,
                organizationID: resignation.organizationID,
                items:          checklistItems,
                overallStatus:  'Pending'
            });
        }

        const actionType = resignation.isCrossOrgAction ? 'CROSS_ORG_ACTION' : 'UPDATE';
        logAction(req, actionType, 'Resignation', resignation._id, 'Resignation',
            { status: 'Submitted' }, { status: 'Accepted', confirmedLastDay },
            `HR accepted resignation${resignation.isCrossOrgAction ? ` (cross-org: acting org ${req.ORGID} → employee org ${resignation.organizationID})` : ''}`);

        // ── Auto-issue any letter bound to resignation.approved (non-fatal) ──
        // Note `resignation.employee` is POPULATED in this handler (unlike
        // HandleRelieveEmployee in the same file), so the id has to be taken off ._id.
        try {
            const { runTrigger } = await import('../services/LetterTrigger.service.js');
            await runTrigger({
                event: 'resignation.approved',
                employeeID: resignation.employee._id,
                organizationID: resignation.organizationID,
                sourceID: resignation._id,
                promptValues: {
                    effective_date: resignation.confirmedLastDay,
                    last_working_day: resignation.confirmedLastDay,
                },
                actorId: actor.id, actorType: actor.type, role: req.Role,
            });
        } catch (_) { /* non-fatal — a letter must never fail the acceptance */ }

        return res.status(200).json({ success: true, message: 'Resignation accepted and exit checklist created', data: resignation });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── HR / Admin: reject resignation ──────────────────────────────────────────

/**
 * PATCH /api/v1/resignation/reject/:id
 */
export const HandleRejectResignation = async (req, res) => {
    try {
        const { hrRemarks } = req.body;
        if (!hrRemarks?.trim()) {
            return res.status(400).json({ success: false, message: 'HR remarks are required when rejecting' });
        }

        const resignation = await Resignation.findById(req.params.id)
            .populate('employee', 'reportingManagerIDs');
        if (!resignation) return res.status(404).json({ success: false, message: 'Resignation not found' });
        if (!['Submitted', 'Acknowledged'].includes(resignation.status)) {
            return res.status(400).json({ success: false, message: `Cannot reject a resignation that is ${resignation.status}` });
        }

        // Manager can only act on their direct reports
        if (req.Role === 'Manager') {
            const managerId = (req.EMid || req.userId)?.toString();
            const isDirectReport = resignation.employee.reportingManagerIDs?.some(
                mid => mid.toString() === managerId
            );
            if (!isDirectReport) {
                return res.status(403).json({ success: false, message: 'You are not authorized to act on this resignation' });
            }
        } else {
            const { allowed, isCrossOrg } = await checkHRAuthorization(req, resignation.organizationID);
            if (!allowed) return res.status(403).json({ success: false, message: 'Unauthorized: resignation does not belong to your organization hierarchy' });
            if (isCrossOrg) { resignation.isCrossOrgAction = true; resignation.initiatedByOrgID = req.ORGID; }
        }

        const actor = getActorRef(req);
        resignation.status         = 'Rejected';
        resignation.hrRemarks      = hrRemarks;
        resignation.rejectedBy     = actor.id;
        resignation.rejectedByType = actor.type;
        resignation.rejectedAt     = new Date();
        resignation.rejectedByName = await resolveActorName(actor.id, actor.type);
        await resignation.save();

        await Employee.findByIdAndUpdate(resignation.employee, {
            separationStatus: 'Active',
            resignationDate:  null,
            lastWorkingDay:   null
        });

        const actionType = resignation.isCrossOrgAction ? 'CROSS_ORG_ACTION' : 'UPDATE';
        logAction(req, actionType, 'Resignation', resignation._id, 'Resignation',
            { status: resignation.status }, { status: 'Rejected', hrRemarks },
            `HR rejected resignation${resignation.isCrossOrgAction ? ` (cross-org: acting org ${req.ORGID} → employee org ${resignation.organizationID})` : ''}`);

        return res.status(200).json({ success: true, message: 'Resignation rejected', data: resignation });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── HR / Admin: mark as relieved ────────────────────────────────────────────

/**
 * PATCH /api/v1/resignation/relieve/:id
 * Called on or after LWD — marks employee as officially relieved.
 */
export const HandleRelieveEmployee = async (req, res) => {
    try {
        const resignation = await Resignation.findById(req.params.id);
        if (!resignation) return res.status(404).json({ success: false, message: 'Resignation not found' });
        if (resignation.status !== 'Accepted') {
            return res.status(400).json({ success: false, message: `Resignation must be Accepted before relieving (current: ${resignation.status})` });
        }

        // Org hierarchy check
        const { allowed, isCrossOrg } = await checkHRAuthorization(req, resignation.organizationID);
        if (!allowed) return res.status(403).json({ success: false, message: 'Unauthorized: resignation does not belong to your organization hierarchy' });
        if (isCrossOrg) { resignation.isCrossOrgAction = true; resignation.initiatedByOrgID = req.ORGID; }

        // Absconding: employee is gone — checklist enforcement is bypassed (HR marks what they can)
        // Termination & Resignation: checklist must be completed before relieve
        const isAbsconding = resignation.reason === 'Absconding';
        if (!isAbsconding) {
            const checklist = await ExitChecklist.findOne({ resignation: resignation._id }).select('overallStatus items').lean();
            if (checklist && checklist.overallStatus !== 'Completed') {
                const pendingCount = checklist.items?.filter(i => i.status === 'Pending').length || 0;
                return res.status(400).json({
                    success: false,
                    message: `Exit checklist is not complete — ${pendingCount} item(s) still pending. Complete all checklist items before relieving.`
                });
            }
        }

        const { exitInterviewDone, exitInterviewNotes } = req.body;

        resignation.status              = 'Relieved';
        resignation.exitInterviewDone   = exitInterviewDone ?? resignation.exitInterviewDone;
        resignation.exitInterviewNotes  = exitInterviewNotes || resignation.exitInterviewNotes;
        await resignation.save();

        const relievingDate = resignation.confirmedLastDay || new Date();

        // The whole cascade — employee status, pending approvals, deputations, shift
        // assignments, live tracking — lives in utils/separationEffects.js so the nightly
        // LWD sweep (services/separationScheduler.js) runs exactly the same thing. When
        // this was inline here, the sweep marked people Inactive and left everything else
        // running.
        const { separationStatus: finalSeparationStatus } = await applyRelieveSideEffects({
            employeeID: resignation.employee,
            relievingDate,
            reason: resignation.reason,
            resignationID: resignation._id,
        });

        const actionType = resignation.isCrossOrgAction ? 'CROSS_ORG_ACTION' : 'UPDATE';
        logAction(req, actionType, 'Resignation', resignation._id, 'Resignation',
            { status: 'Accepted' }, { status: 'Relieved', separationStatus: finalSeparationStatus },
            `Employee marked as ${finalSeparationStatus} — pending requests auto-cancelled${resignation.isCrossOrgAction ? ` (cross-org: acting org ${req.ORGID} → employee org ${resignation.organizationID})` : ''}`);

        // ── Auto-issue the relieving letter (non-fatal) ──
        // `resignation.employee` is a bare ObjectId here — this handler does not populate
        // it, unlike HandleAcceptResignation above.
        try {
            const { runTrigger } = await import('../services/LetterTrigger.service.js');
            await runTrigger({
                event: 'employee.relieved',
                employeeID: resignation.employee,
                organizationID: resignation.organizationID,
                sourceID: resignation._id,
                promptValues: {
                    effective_date: relievingDate,
                    relieving_date: relievingDate,
                    last_working_day: resignation.confirmedLastDay || relievingDate,
                },
                actorId: req.HRid || req.AdminId,
                actorType: req.AdminId ? 'Admin' : 'HR',
                role: req.Role,
            });
        } catch (_) { /* non-fatal — a letter must never fail the relieving */ }

        return res.status(200).json({ success: true, message: 'Employee relieved successfully', data: resignation });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── HR / Admin: update exit interview ───────────────────────────────────────

/**
 * PATCH /api/v1/resignation/exit-interview/:id
 */
export const HandleUpdateExitInterview = async (req, res) => {
    try {
        const { exitInterviewDone, exitInterviewNotes } = req.body;
        const resignation = await Resignation.findById(req.params.id);
        if (!resignation) return res.status(404).json({ success: false, message: 'Resignation not found' });

        const { allowed, isCrossOrg } = await checkHRAuthorization(req, resignation.organizationID);
        if (!allowed) return res.status(403).json({ success: false, message: 'Unauthorized: resignation does not belong to your organization hierarchy' });
        if (isCrossOrg) { resignation.isCrossOrgAction = true; resignation.initiatedByOrgID = req.ORGID; }

        if (exitInterviewDone !== undefined) resignation.exitInterviewDone = exitInterviewDone;
        if (exitInterviewNotes !== undefined) resignation.exitInterviewNotes = exitInterviewNotes;
        await resignation.save();

        return res.status(200).json({ success: true, message: 'Exit interview updated', data: resignation });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};
