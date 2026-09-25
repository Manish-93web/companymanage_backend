import mongoose from 'mongoose'
import crypto from 'crypto'
import { Grievance, redactAnonymousIdentity } from '../models/Grievance.model.js'
import { Employee } from '../models/Employee.model.js'
import { Lookup } from '../models/Lookup.model.js'
import { logAction } from '../utils/logger.js'
import { resolveListOrgIds, guardOrgScope } from '../utils/orgScopeGuard.js'
import { resolveManagedEmployeeIDs } from '../utils/managerTeamScope.js'
import { getDepartmentDescendantIds } from '../utils/hierarchyHelpers.js'
import { fetchAncestorOrganizationIds } from '../utils/hierarchy.js'
import { resolveSla, computeSlaState, buildSlaAggregationStages, resolutionHoursExcludingPause } from '../utils/caseSla.js'
import { allocateGrievanceNumber } from '../utils/grievanceNumbering.js'
import { buildGrievanceExportWorkbook } from '../utils/grievanceExportExcel.js'
import { Organization } from '../models/Organization.model.js'
import { Department } from '../models/Department.model.js'

/**
 * Grievance.controller.js — Phase 1a per Docs/GRIEVANCE_FRONTEND_API_BUILD_PLAN.md §3 and
 * Docs/GRIEVANCE_MODULE_PLAN.md §3.
 *
 * Scope shipped now: model + POST /raise + /my/* + /list + /:id + assign/status/comment +
 * confidentiality filtering (a safety property of the fields G1's own model already carries,
 * not deferred — see the phase-status note this session added to GRIEVANCE_MODULE_PLAN.md) +
 * PATCH /:id/reopen + NotificationService wiring (raised/assigned/resolved/reopened — see the
 * notifyGrievance* helpers above the Employee section) + PUT /config/categories/:code +
 * GrievanceConfigPage (built 2026-09-10).
 *
 * Deliberately DEFERRED to a later phase, per the module plan's own G2/G3 phase table:
 * PATCH /:id/escalate (+ the escalation cron — the 'escalated'/SLA-due-soon notification types
 * wait on this too), GET /summary, Letter/Policy links, Executive Insights integration.
 */

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const paginate = (q, { defaultLimit = 50, maxLimit = 500 } = {}) => {
    const page = Math.max(1, parseInt(q.page) || 1)
    const limit = Math.max(1, Math.min(maxLimit, parseInt(q.limit) || defaultLimit))
    return { page, limit, skip: (page - 1) * limit }
}

// Exported — HandleGetAnonymousGrievance/HandleMyGrievanceDetail compute a `canComment` meta
// flag from this same set instead of the frontend keeping its own copy of "which statuses are
// terminal" (GrievanceAnonymousStatusPage.jsx used to hardcode this list independently).
export const TERMINAL_STATUSES = ['resolved', 'closed', 'withdrawn']

// The raiser's own withdraw is legal only from open/acknowledged — mirrors
// HandleWithdrawGrievance's own gate, exported so HandleMyGrievanceDetail/HandleMyGrievances
// can compute `canWithdraw` server-side instead of MyGrievancesPage.jsx assuming this set.
export const WITHDRAW_ELIGIBLE_STATUSES = ['open', 'acknowledged']

// Feedback is only accepted once a case is resolved/closed — mirrors HandleGrievanceFeedback's
// own gate. Happens to share the same two values as REOPEN_ELIGIBLE_STATUSES below, but they
// are DIFFERENT rules (raiser feedback vs handler reopen) that could diverge later, so each
// gets its own named export rather than one shared constant standing in for two concepts.
export const FEEDBACK_ELIGIBLE_STATUSES = ['resolved', 'closed']

// The raiser may edit their own grievance only while it is still 'open' — mirrors
// HandleEditGrievance's own gate.
export const EDIT_ELIGIBLE_STATUSES = ['open']

// One exported map, validated on every PATCH /:id/status — GRIEVANCE_MODULE_PLAN.md §4.1.
// Escalation-related transitions (→ 'escalated', 'escalated' → ...) are deliberately absent:
// PATCH /:id/escalate (a separate, deferred endpoint) is the only legitimate way into/out of
// that status, since it also resolves the next `escalationPath` stage and reassigns.
export const GRIEVANCE_STATUS_TRANSITIONS = {
    open: ['acknowledged', 'withdrawn'],
    acknowledged: ['in_progress', 'withdrawn'],
    in_progress: ['awaiting_requester', 'resolved'],
    awaiting_requester: ['in_progress'],
    escalated: ['in_progress', 'resolved'],
    resolved: ['closed'],
    closed: [],
    withdrawn: [],
}

// A handler-facing status change never targets 'withdrawn' — that is reachable ONLY through
// the raiser's own PATCH /my/:id/withdraw (see HandleUpdateGrievanceStatus's own comment on
// this exact filter). Exported so HandleGetGrievance can hand the frontend the already-computed
// allowed-transitions list instead of the frontend keeping its own copy of this state machine.
export const handlerAllowedTransitions = (status) => (GRIEVANCE_STATUS_TRANSITIONS[status] || []).filter(s => s !== 'withdrawn')

// Not 'awaiting_requester' (nobody new needs to review a case blocked on the requester's own
// reply) and not a terminal status (reopen is the only way back into those). 'escalated' itself
// IS included: re-escalating an already-escalated case moves it to the NEXT stage. Exported —
// used by both HandleEscalateGrievance (the actual gate) and HandleGetGrievance (so the
// frontend's Escalate button reflects this rule instead of assuming its own copy of it).
export const ESCALATABLE_STATUSES = ['open', 'acknowledged', 'in_progress', 'escalated']

// Only a resolved or closed case can be reopened — NOT the same set as TERMINAL_STATUSES
// (which also includes 'withdrawn': a raiser's own retraction is deliberately not reopenable).
// Exported for the same reason as the two constants above.
export const REOPEN_ELIGIBLE_STATUSES = ['resolved', 'closed']

const requireEmployeeIdentity = (req, res) => {
    if (req.EMid) return true
    res.status(403).json({ success: false, message: "This is an employee-only view — sign in as an employee to use it" })
    return false
}

/** Who is acting, for timeline snapshots / refPath fields. Mirrors the token's own identity. */
const actorFromReq = (req) => {
    if (req.AdminId) return { actorID: req.AdminId, actorModel: 'Admin' }
    if (req.HRid) return { actorID: req.HRid, actorModel: 'HumanResources' }
    return { actorID: req.EMid, actorModel: 'Employee' }
}

const resolveActorName = async (req) => {
    try {
        if (req.HRid) {
            const { HumanResources } = await import('../models/HR.model.js')
            const hr = await HumanResources.findById(req.HRid).select('firstname lastname').lean()
            return hr ? `${hr.firstname || ''} ${hr.lastname || ''}`.trim() : ''
        }
        if (req.AdminId) {
            const { Admin } = await import('../models/Admin.model.js')
            const a = await Admin.findById(req.AdminId).select('firstname lastname').lean()
            return a ? `${a.firstname || ''} ${a.lastname || ''}`.trim() : ''
        }
        if (req.EMid) {
            const e = await Employee.findById(req.EMid).select('firstname lastname').lean()
            return e ? `${e.firstname || ''} ${e.lastname || ''}`.trim() : ''
        }
    } catch { /* a missing name is not worth failing the request over */ }
    return ''
}

/**
 * Append one timeline entry and apply the two side effects every entry must keep in step:
 * `firstRespondedAt` (set once, on the first non-raiser entry) and `awaiting_requester`
 * pause/resume bookkeeping. Every write path goes through this — a second, hand-rolled
 * `timeline.push` is exactly how `pausedMs`/`firstRespondedAt` drift out of sync.
 */
const pushTimelineEntry = (doc, { actorID, actorModel, actorNameSnapshot, action, fromStatus, toStatus, note, isInternal }) => {
    const now = new Date()
    doc.timeline.push({ at: now, actorID, actorModel, actorNameSnapshot, action, fromStatus, toStatus, note, isInternal: !!isInternal })

    if (!doc.firstRespondedAt && actorID?.toString() !== doc.raisedBy?.toString()) {
        doc.firstRespondedAt = now
    }

    if (fromStatus === 'awaiting_requester' && toStatus !== 'awaiting_requester') {
        doc.pausedMs = (doc.pausedMs || 0) + Math.max(0, now.getTime() - new Date(doc.lastPausedAt || now).getTime())
        doc.lastPausedAt = null
    } else if (toStatus === 'awaiting_requester' && fromStatus !== 'awaiting_requester') {
        doc.lastPausedAt = now
    }
}

/**
 * Confidentiality — filtered at the query level, never fetch-then-strip
 * (GRIEVANCE_MODULE_PLAN.md §4.3). Visible to: an entitled holder (Admin or
 * GRIEVANCE_CONFIDENTIAL), or the currently-assigned handler regardless of entitlement.
 * `includeConfidential=true` is honoured only for an entitled caller — otherwise ignored,
 * never widening access.
 */
const isConfidentialEntitled = (req) => !!req.AdminId || (req.userPermissions || []).includes('GRIEVANCE_CONFIDENTIAL')

const buildConfidentialityMatch = (req, { includeConfidential = false } = {}) => {
    const entitled = isConfidentialEntitled(req)
    if (entitled && includeConfidential) return null
    const clause = { $or: [{ isConfidential: { $ne: true } }] }
    if (req.userId) clause.$or.push({ assignedTo: new mongoose.Types.ObjectId(req.userId) })
    return clause
}

/**
 * Guard for every handler-facing route that addresses an EXISTING confidential doc directly
 * by `:id` (assign/status/comment/get) — `/list`'s query-level filter alone does not stop a
 * caller who already knows (or guesses) the ObjectId from acting on a confidential case they
 * cannot even see in the queue. Writes the 403 itself; caller does `if (!(await ...)) return`.
 */
const assertConfidentialAccess = (req, res, doc) => {
    if (!doc.isConfidential) return true
    const entitled = isConfidentialEntitled(req)
    const isAssignee = doc.assignedTo && req.userId && doc.assignedTo.toString() === req.userId.toString()
    if (entitled || isAssignee) return true
    res.status(403).json({ success: false, message: "This grievance is confidential — you do not have access to it" })
    return false
}

/**
 * Anonymity (§4.3, revisited 2026-09-11) — a high-entropy random token, never stored in
 * readable form. `hashAccessCode` is SHA-256, deliberately NOT bcrypt: the code is generated
 * (not human-chosen, so it's already maximally high-entropy), and it must be LOOKED UP by an
 * unauthenticated caller who has no other identifier for which case is theirs — bcrypt's
 * per-call random salt makes it a verify-only primitive, unusable as a query key.
 */
const generateAccessCode = () => crypto.randomBytes(20).toString('base64url')
const hashAccessCode = (code) => crypto.createHash('sha256').update(code).digest('hex')

// redactAnonymousIdentity itself lives in Grievance.model.js (imported above) and is wired
// into the schema's own toJSON/toObject transforms — every `res.json({ data: doc })` built
// from a hydrated document is redacted automatically, with no per-handler call needed. It is
// called EXPLICITLY only where Mongoose document methods don't run at all: `.lean()` queries
// and `Grievance.aggregate()` results, both plain objects with no `toJSON` of their own — see
// HandleListGrievances below.

/**
 * Resolve the single EFFECTIVE `grievance.category` row for one org — own override > nearest
 * ancestor's override > DigitalBrandAI-wide default (Shape C, same precedence
 * HandleGetGrievanceCategories's list version uses, just for one code). Shared by
 * HandleRaiseGrievance and HandleEditGrievance so a category configured on a GROUP org
 * actually reaches employees raising from a CHILD org, not just the group itself.
 */
const resolveEffectiveCategory = async (code, orgID) => {
    const candidateOrgIds = orgID ? [orgID, ...(await fetchAncestorOrganizationIds(orgID))] : []
    for (const id of candidateOrgIds) {
        const row = await Lookup.findOne({ domain: 'grievance.category', code, organizationID: id, isActive: true }).lean()
        if (row) return row
    }
    return Lookup.findOne({ domain: 'grievance.category', code, organizationID: null, isActive: true }).lean()
}

/**
 * Resolve reviewers for ONE escalation stage — GRIEVANCE_MODULE_PLAN.md §2.2/§4.2. `escalationPath`
 * entries reuse ApprovalWorkflow.model.js's ApprovalStageSchema shape, and this mirrors the SAME
 * per-`stage.type` resolution `workflowEngine.js`'s `getStageReviewers()` implements — but is a
 * hand-rolled second copy, not a shared extraction, because that function is tied to a
 * WorkflowInstance's own fields (`requesterID`/`currentLevel`/`stagesHistory`), and the module
 * plan is explicit that a grievance must never be routed through ApprovalWorkflow/WorkflowInstance
 * itself (§2.2: a grievance is HANDLED, not approved — reuse the reviewer-resolution LOGIC, not
 * the workflow). `raisedForEmployeeID` stands in for a workflow's "requester"
 * (ReportingManager/DepartmentHead both resolve off their `reportingManagerIDs` — DepartmentHead
 * mirrors workflowEngine's own behavior here, which also just reads `reportingManagerIDs` despite
 * the name; not fixed here, out of scope for this module). `currentAssignee` stands in for "the
 * previous stage's reviewer" for SkipLevelManager.
 */
const resolveEscalationStageReviewers = async (stage, { organizationID, raisedForEmployeeID, currentAssigneeID, currentAssigneeModel }) => {
    let reviewers = []
    switch (stage.type) {
        case 'ReportingManager':
        case 'DepartmentHead': {
            const emp = raisedForEmployeeID ? await Employee.findById(raisedForEmployeeID).select('reportingManagerIDs') : null
            if (emp?.reportingManagerIDs?.length) reviewers = emp.reportingManagerIDs.map(id => ({ id, model: 'Employee' }))
            break
        }
        case 'SkipLevelManager': {
            if (currentAssigneeModel === 'Employee' && currentAssigneeID) {
                const prevHandler = await Employee.findById(currentAssigneeID).select('reportingManagerIDs')
                if (prevHandler?.reportingManagerIDs?.length) reviewers = prevHandler.reportingManagerIDs.map(id => ({ id, model: 'Employee' }))
            }
            break
        }
        case 'SpecificUser': {
            const ids = stage.userIDs?.length ? stage.userIDs : (stage.userID ? [stage.userID] : [])
            if (ids.length) reviewers = ids.map(id => ({ id, model: stage.userModel || 'Admin' }))
            break
        }
        case 'Role': {
            if (stage.roleID) {
                const { PermissionAssignment } = await import('../models/PermissionAssignment.model.js')
                const assignments = await PermissionAssignment.find({
                    roles: stage.roleID,
                    $or: [{ scopeOrganizationIDs: organizationID }, { scopeOrganizationIDs: { $size: 0 } }, { scopeOrganizationIDs: { $exists: false } }],
                })
                reviewers = assignments.map(a => ({ id: a.user, model: a.userModel }))
            }
            break
        }
        case 'Permission': {
            if (stage.requiredPermission) {
                const { PermissionAssignment } = await import('../models/PermissionAssignment.model.js')
                const assignments = await PermissionAssignment.find({
                    flattenedPermissions: stage.requiredPermission,
                    $or: [{ scopeOrganizationIDs: organizationID }, { scopeOrganizationIDs: { $size: 0 } }, { scopeOrganizationIDs: { $exists: false } }],
                })
                reviewers = assignments.map(a => ({ id: a.user, model: a.userModel }))
            }
            break
        }
    }

    if (!reviewers.length) {
        if (stage.fallbackType === 'Role' && stage.fallbackRoleID) {
            const { PermissionAssignment } = await import('../models/PermissionAssignment.model.js')
            const assignments = await PermissionAssignment.find({
                roles: stage.fallbackRoleID,
                $or: [{ scopeOrganizationIDs: organizationID }, { scopeOrganizationIDs: { $size: 0 } }, { scopeOrganizationIDs: { $exists: false } }],
            })
            reviewers = assignments.map(a => ({ id: a.user, model: a.userModel }))
        } else if (stage.fallbackType === 'SpecificUser' && stage.fallbackUserID) {
            reviewers = [{ id: stage.fallbackUserID, model: 'Admin' }]
        }
    }
    return reviewers
}

/**
 * Apply ONE escalation step to an already-fetched, hydrated Grievance document — shared by the
 * manual `PATCH /:id/escalate` handler and the daily cron sweep
 * (`services/grievanceEscalationScheduler.js`), so "what escalating means" can never silently
 * diverge between a deliberate click and the unattended sweep. Does NOT save the document —
 * every caller does that itself, after whatever else it needs to set.
 *
 * An escalation with no next stage configured, or one that resolves to nobody (even after
 * fallback), must not silently no-op (§4.2) — both are recorded in the timeline and returned
 * distinctly, so the caller can notify `GRIEVANCE_MANAGE` holders rather than the case quietly
 * going nowhere with no trace.
 *
 * @returns {{outcome: 'escalated', reviewer: {id, model}} | {outcome: 'exhausted'|'no_reviewer'}}
 */
export const applyEscalation = async (doc, { reason, actorID, actorModel, actorNameSnapshot }) => {
    const category = await resolveEffectiveCategory(doc.categoryCode, doc.organizationID)
    const escalationPath = category?.metadata?.escalationPath || []
    const stage = escalationPath[doc.escalationLevel]

    if (!stage) {
        doc.escalationExhausted = true
        pushTimelineEntry(doc, {
            actorID, actorModel, actorNameSnapshot, action: 'escalation_exhausted',
            fromStatus: doc.status, toStatus: doc.status,
            note: reason || 'No further escalation stage is configured for this category.',
        })
        return { outcome: 'exhausted' }
    }

    const reviewers = await resolveEscalationStageReviewers(stage, {
        organizationID: doc.organizationID,
        raisedForEmployeeID: doc.raisedForEmployee,
        currentAssigneeID: doc.assignedTo,
        currentAssigneeModel: doc.assignedToModel,
    })
    if (!reviewers.length) {
        pushTimelineEntry(doc, {
            actorID, actorModel, actorNameSnapshot, action: 'escalation_failed',
            fromStatus: doc.status, toStatus: doc.status,
            note: reason || `Stage ${doc.escalationLevel + 1} of the escalation path resolved to no one.`,
        })
        return { outcome: 'no_reviewer' }
    }

    // First resolved reviewer — Grievance carries a SINGLE `assignedTo`, unlike
    // WorkflowInstance's multi-reviewer `authorizedReviewerIDs`; a documented simplification,
    // same one `workflowEngine.js`'s own `currentReviewerModel = reviewers[0]?.model` implies
    // for display purposes even though that model tracks the full set underneath.
    const reviewer = reviewers[0]
    const fromStatus = doc.status
    doc.escalationLevel += 1
    doc.escalatedAt = new Date()
    doc.escalationReason = reason || ''
    doc.status = 'escalated'
    doc.assignedTo = reviewer.id
    doc.assignedToModel = reviewer.model
    doc.assignedAt = new Date()

    pushTimelineEntry(doc, {
        actorID, actorModel, actorNameSnapshot, action: 'escalated',
        fromStatus, toStatus: 'escalated',
        note: reason || `Escalated to level ${doc.escalationLevel}`,
    })
    return { outcome: 'escalated', reviewer }
}

/**
 * NotificationService wiring — GRIEVANCE_MODULE_PLAN.md §8's "raised / assigned / escalated /
 * resolved / SLA-due-soon" list, minus escalated/SLA-due-soon (both depend on the still-deferred
 * escalation feature). All four helpers are best-effort: notification failure must never fail
 * the write it's attached to, so every call site wraps these in its own try/catch and awaits
 * them AFTER the doc is already saved.
 */

/** Everyone entitled to see this NEW grievance, by permission — mirrors workflowEngine.js's
 *  own 'Permission'-stage PermissionAssignment lookup (org-scoped, or org-unscoped = all-org). */
const resolvePermissionHolderIds = async (permissionKey, orgID) => {
    const { PermissionAssignment } = await import('../models/PermissionAssignment.model.js')
    const assignments = await PermissionAssignment.find({
        flattenedPermissions: permissionKey,
        $or: [
            { scopeOrganizationIDs: orgID },
            { scopeOrganizationIDs: { $size: 0 } },
            { scopeOrganizationIDs: { $exists: false } },
        ],
    }).select('user').lean()
    return assignments.map(a => a.user?.toString()).filter(Boolean)
}

/** New grievance raised — notify whoever can act on it. A confidential case notifies ONLY
 * GRIEVANCE_CONFIDENTIAL holders, with a body that never names the raiser/category — the
 * notification tray is not behind the same access check §4.3 puts on the case itself. */
const notifyGrievanceRaised = async (doc, orgID) => {
    try {
        const { default: NotificationService } = await import('../utils/NotificationService.js')
        const permissionKey = doc.isConfidential ? 'GRIEVANCE_CONFIDENTIAL' : 'GRIEVANCE_MANAGE'
        const userIds = await resolvePermissionHolderIds(permissionKey, orgID)
        if (!userIds.length) return
        await NotificationService.emit({
            type: 'grievanceRaised', orgID,
            title: doc.isConfidential ? 'New Confidential Grievance Raised' : 'New Grievance Raised',
            body: doc.isConfidential
                ? `A confidential grievance (${doc.grievanceNo}) was raised and needs review.`
                : `${doc.raisedByNameSnapshot || 'An employee'} raised a grievance (${doc.grievanceNo}).`,
            recipients: userIds.map(id => ({ user: id })),
            link: '/grievances', relatedModel: 'Grievance', relatedId: doc._id,
        })
    } catch { /* non-fatal — the grievance itself is already saved */ }
}

/** Assigned/reassigned — notify only the (new) assignee; they are entitled to the case by
 * definition (assertConfidentialAccess already allows the current assignee). */
const notifyGrievanceAssigned = async (doc) => {
    try {
        const { default: NotificationService } = await import('../utils/NotificationService.js')
        await NotificationService.emit({
            type: 'grievanceAssigned', orgID: doc.organizationID,
            title: 'Grievance Assigned To You',
            body: `Grievance ${doc.grievanceNo} has been assigned to you.`,
            recipients: [{ user: doc.assignedTo }],
            link: '/grievances', relatedModel: 'Grievance', relatedId: doc._id,
        })
    } catch { /* non-fatal */ }
}

/** Resolved — notify the raiser only (the outcome they've been waiting for). */
const notifyGrievanceResolved = async (doc) => {
    try {
        const { default: NotificationService } = await import('../utils/NotificationService.js')
        await NotificationService.emit({
            type: 'grievanceResolved', orgID: doc.organizationID,
            title: 'Grievance Resolved',
            body: `Your grievance ${doc.grievanceNo} has been resolved.`,
            recipients: [{ user: doc.raisedBy }],
            link: '/my-grievances', relatedModel: 'Grievance', relatedId: doc._id,
        })
    } catch { /* non-fatal */ }
}

/**
 * Best-effort letter trigger — GRIEVANCE_MODULE_PLAN.md §8 "Letter engine": acknowledgement on
 * `grievance.raised`, closure on `grievance.resolved`. Wrapped in try/catch here to match every
 * other call site's own convention (`Resignation.controller.js`, `Probation.controller.js`),
 * even though `services/LetterTrigger.service.js` already guarantees it's non-fatal on its own.
 * A genuine no-op, not an error, when no `LetterType` is bound to the event for this org — that
 * service deliberately logs nothing for an unconfigured event (its own comment: "a row here
 * would be one noise row per hire").
 */
const triggerGrievanceLetter = async (event, doc, req, categoryLabel) => {
    try {
        const { runTrigger } = await import('../services/LetterTrigger.service.js')
        const { actorID, actorModel } = actorFromReq(req)
        await runTrigger({
            event, employeeID: doc.raisedForEmployee, organizationID: doc.organizationID, sourceID: doc._id,
            promptValues: {
                effective_date: new Date(), grievance_no: doc.grievanceNo,
                category_label: categoryLabel || doc.categoryCode,
                ...(event === 'grievance.resolved' ? { resolution_note: doc.resolutionNote || '' } : {}),
            },
            actorId: actorID, actorType: actorModel, role: req.Role,
        })
    } catch { /* non-fatal */ }
}

/** Reopened — notify the current assignee, if any (nobody to notify on an unassigned case). */
const notifyGrievanceReopened = async (doc) => {
    if (!doc.assignedTo) return
    try {
        const { default: NotificationService } = await import('../utils/NotificationService.js')
        await NotificationService.emit({
            type: 'grievanceReopened', orgID: doc.organizationID,
            title: 'Grievance Reopened',
            body: `Grievance ${doc.grievanceNo}, previously assigned to you, has been reopened.`,
            recipients: [{ user: doc.assignedTo }],
            link: '/grievances', relatedModel: 'Grievance', relatedId: doc._id,
        })
    } catch { /* non-fatal */ }
}

/** Escalated — notify only the NEW assignee, same "entitled by definition" reasoning as
 * notifyGrievanceAssigned. Confidential-aware for the same reason `notifyGrievanceRaised` is:
 * the new assignee IS entitled to the case (assertConfidentialAccess already allows the current
 * assignee), so no narrowing is needed here the way `raised` needs it for an audience that
 * doesn't yet include anyone. */
export const notifyGrievanceEscalated = async (doc) => {
    if (!doc.assignedTo) return
    try {
        const { default: NotificationService } = await import('../utils/NotificationService.js')
        await NotificationService.emit({
            type: 'grievanceEscalated', orgID: doc.organizationID,
            title: 'Grievance Escalated To You',
            body: `Grievance ${doc.grievanceNo} has been escalated (level ${doc.escalationLevel}) and assigned to you.`,
            recipients: [{ user: doc.assignedTo }],
            link: '/grievances', relatedModel: 'Grievance', relatedId: doc._id,
        })
    } catch { /* non-fatal */ }
}

/** An escalation attempt that did NOT move the case (§4.2: exhausted path, or a stage that
 * resolved to nobody) — GRIEVANCE_MANAGE holders need to know, since nobody was otherwise
 * notified and the case is now silently stuck. Same audience-resolution helper `raised` uses. */
export const notifyGrievanceEscalationBlocked = async (doc, orgID, outcome) => {
    try {
        const { default: NotificationService } = await import('../utils/NotificationService.js')
        const userIds = await resolvePermissionHolderIds('GRIEVANCE_MANAGE', orgID)
        if (!userIds.length) return
        await NotificationService.emit({
            type: 'grievanceEscalationBlocked', orgID,
            title: 'Grievance Escalation Did Not Move',
            body: outcome === 'exhausted'
                ? `Grievance ${doc.grievanceNo} could not be escalated further — no more escalation stages are configured.`
                : `Grievance ${doc.grievanceNo} could not be escalated — the next stage resolved to no one.`,
            recipients: userIds.map(id => ({ user: id })),
            link: '/grievances', relatedModel: 'Grievance', relatedId: doc._id,
        })
    } catch { /* non-fatal */ }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  EMPLOYEE (self-service)
// ═══════════════════════════════════════════════════════════════════════════════

/** POST /raise */
export const HandleRaiseGrievance = async (req, res) => {
    try {
        if (!requireEmployeeIdentity(req, res)) return

        const { categoryCode, subject, description, priority, againstEmployee, againstNote, attachments, isAnonymous } = req.body
        if (!categoryCode) return res.status(400).json({ success: false, message: "categoryCode is required" })
        if (!subject?.trim()) return res.status(400).json({ success: false, message: "subject is required" })
        if (!description?.trim()) return res.status(400).json({ success: false, message: "description is required" })

        const raiser = await Employee.findById(req.EMid).select('organizationID department firstname lastname').lean()
        if (!raiser) return res.status(404).json({ success: false, message: "Employee not found" })

        const category = await resolveEffectiveCategory(categoryCode, raiser.organizationID)
        if (!category) return res.status(400).json({ success: false, message: "Unknown or inactive grievance category" })

        const sla = resolveSla(category, priority)
        const now = new Date()
        const grievanceNo = await allocateGrievanceNumber(raiser.organizationID, now)

        // §4.3 anonymity — the timeline's own first entry (below) reuses this same snapshot,
        // so an anonymous case reads "Anonymous" everywhere from the moment it's created, not
        // just wherever redactAnonymousIdentity() happens to run later.
        const anonymous = !!isAnonymous
        const accessCode = anonymous ? generateAccessCode() : null

        const doc = new Grievance({
            grievanceNo,
            organizationID: raiser.organizationID,
            raisedBy: req.EMid,
            raisedByModel: 'Employee',
            raisedForEmployee: req.EMid,
            againstEmployee: againstEmployee || null,
            againstNote: againstNote || "",
            categoryCode,
            subject: subject.trim(),
            description,
            attachments: Array.isArray(attachments) ? attachments : [],
            priority: priority || 'Medium',
            isConfidential: !!category.metadata?.isConfidential,
            isAnonymous: anonymous,
            anonymousAccessCodeHash: accessCode ? hashAccessCode(accessCode) : null,
            status: 'open',
            respondDueAt: sla.respondByHours != null ? new Date(now.getTime() + sla.respondByHours * 3600000) : null,
            resolveDueAt: sla.resolveByHours != null ? new Date(now.getTime() + sla.resolveByHours * 3600000) : null,
            raisedByNameSnapshot: anonymous ? 'Anonymous' : `${raiser.firstname || ''} ${raiser.lastname || ''}`.trim(),
            departmentIDSnapshot: raiser.department || null,
        })

        pushTimelineEntry(doc, {
            actorID: req.EMid, actorModel: 'Employee', actorNameSnapshot: doc.raisedByNameSnapshot,
            action: 'raised', toStatus: 'open', note: '',
        })

        await doc.save()
        logAction(req, "CREATE", "Grievance", doc._id, "Grievance", {}, { grievanceNo, categoryCode, isAnonymous: anonymous }, `Grievance ${grievanceNo} raised${anonymous ? ' (anonymous)' : ''}`)
        await notifyGrievanceRaised(doc, raiser.organizationID)
        await triggerGrievanceLetter('grievance.raised', doc, req, category.label)

        // `doc.toObject()` already redacts automatically — the schema's own transform (see
        // Grievance.model.js) — no explicit call needed here.
        const responseDoc = doc.toObject()
        return res.status(201).json({
            success: true,
            message: anonymous ? "Grievance raised anonymously" : "Grievance raised",
            // Shown to the raiser EXACTLY ONCE — the hash is stored, the plain code is not,
            // so there is no "forgot my code" recovery path. The frontend's own raise-dialog
            // success screen is responsible for making that consequence unmissable before the
            // dialog can be dismissed.
            ...(accessCode ? { accessCode } : {}),
            data: responseDoc,
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** GET /my — paginated, own grievances only. */
export const HandleMyGrievances = async (req, res) => {
    try {
        if (!requireEmployeeIdentity(req, res)) return

        const query = { raisedBy: req.EMid }
        if (req.query.status) query.status = { $in: String(req.query.status).split(',').map(s => s.trim()).filter(Boolean) }
        if (req.query.categoryCode) query.categoryCode = req.query.categoryCode
        if (req.query.dateFrom || req.query.dateTo) {
            query.createdAt = {}
            if (req.query.dateFrom) query.createdAt.$gte = new Date(req.query.dateFrom)
            if (req.query.dateTo) query.createdAt.$lte = new Date(req.query.dateTo)
        }

        const { page, limit, skip } = paginate(req.query)
        const [rows, total] = await Promise.all([
            Grievance.find(query).select('-timeline').sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
            Grievance.countDocuments(query),
        ])

        // Annotate each row with whether ITS OWN status currently allows an edit — same
        // "canEdit" convention HandleGetAllOrganizations already uses for write-scope — so the
        // list page's inline Edit affordance reads this instead of assuming EDIT_ELIGIBLE_STATUSES
        // itself.
        for (const row of rows) row.canEdit = EDIT_ELIGIBLE_STATUSES.includes(row.status)

        return res.status(200).json({
            success: true, data: rows,
            meta: { pagination: { total, page, limit, pages: Math.ceil(total / limit) || 1 } },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** GET /my/:id — detail with staff-only timeline entries stripped. */
export const HandleMyGrievanceDetail = async (req, res) => {
    try {
        if (!requireEmployeeIdentity(req, res)) return

        const doc = await Grievance.findOne({ _id: req.params.id, raisedBy: req.EMid })
            .populate('raisedForEmployee', 'firstname lastname empCode')
            .populate('againstEmployee', 'firstname lastname empCode')
            .populate('assignedTo', 'firstname lastname empCode')
            .lean()
        if (!doc) return res.status(404).json({ success: false, message: "Grievance not found" })

        doc.timeline = (doc.timeline || []).filter(t => !t.isInternal)
        doc.sla = computeSlaState(doc)
        // Computed once here from the exported eligibility sets, so MyGrievancesPage.jsx never
        // needs its own copy of "which statuses allow withdraw/feedback/edit/a comment" — see
        // those constants' own doc comments for why each is a distinct rule.
        return res.status(200).json({
            success: true, data: doc,
            meta: {
                canWithdraw: WITHDRAW_ELIGIBLE_STATUSES.includes(doc.status),
                canGiveFeedback: FEEDBACK_ELIGIBLE_STATUSES.includes(doc.status),
                canEdit: EDIT_ELIGIBLE_STATUSES.includes(doc.status),
                canComment: !TERMINAL_STATUSES.includes(doc.status),
            },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** POST /my/:id/comment — a raiser comment; resumes the SLA clock if it was paused. */
export const HandleMyGrievanceComment = async (req, res) => {
    try {
        if (!requireEmployeeIdentity(req, res)) return
        const { note } = req.body
        if (!note?.trim()) return res.status(400).json({ success: false, message: "note is required" })

        const doc = await Grievance.findOne({ _id: req.params.id, raisedBy: req.EMid })
        if (!doc) return res.status(404).json({ success: false, message: "Grievance not found" })
        if (TERMINAL_STATUSES.includes(doc.status)) {
            return res.status(400).json({ success: false, message: `This grievance is ${doc.status} — use feedback instead of a comment` })
        }

        const fromStatus = doc.status
        const toStatus = doc.status === 'awaiting_requester' ? 'in_progress' : doc.status
        pushTimelineEntry(doc, {
            actorID: req.EMid, actorModel: 'Employee', actorNameSnapshot: doc.raisedByNameSnapshot,
            action: 'comment', fromStatus, toStatus, note, isInternal: false,
        })
        doc.status = toStatus
        await doc.save()

        logAction(req, "UPDATE", "Grievance", doc._id, "Grievance", {}, { comment: true }, `Comment added to grievance ${doc.grievanceNo} by raiser`)
        return res.status(200).json({ success: true, message: "Comment added", data: doc })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * GET /anonymous/:accessCode — the anonymous raiser's OWN status-check, deliberately
 * UNAUTHENTICATED (no `VerifyEmployeeToken`) — mirrors `HandleMyGrievanceDetail` almost
 * exactly, just resolved by the one-time access code instead of `req.EMid`. This is not a
 * weaker check than a token: the code is a 160-bit random value nobody could guess, and
 * requiring the raiser's own employee LOGIN here would create a `logAction` trail tying their
 * account to viewing this specific case — exactly the correlation an anonymous complainant is
 * choosing to avoid by using the code at all instead of `/my/:id`, which already works for them
 * with no code needed if they're not worried about that.
 *
 * No `redactAnonymousIdentity` call here on purpose — the code IS the authorization, and the
 * raiser seeing their own identity reflected back is harmless (it's them). `assignedTo` is
 * populated so they can see who's handling it, same as any other case's raiser can.
 */
export const HandleGetAnonymousGrievance = async (req, res) => {
    try {
        const code = req.params.accessCode?.trim()
        if (!code) return res.status(400).json({ success: false, message: "Access code is required" })

        const doc = await Grievance.findOne({ anonymousAccessCodeHash: hashAccessCode(code), isAnonymous: true })
            .populate('assignedTo', 'firstname lastname empCode')
            .lean()
        if (!doc) return res.status(404).json({ success: false, message: "No grievance found for this access code" })

        doc.timeline = (doc.timeline || []).filter(t => !t.isInternal)
        doc.sla = computeSlaState(doc)
        // Same "canComment" meta HandleMyGrievanceDetail returns, from the same exported
        // TERMINAL_STATUSES — GrievanceAnonymousStatusPage.jsx reads this instead of keeping its
        // own copy of which statuses are terminal.
        return res.status(200).json({
            success: true, data: doc,
            meta: { canComment: !TERMINAL_STATUSES.includes(doc.status) },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** POST /anonymous/:accessCode/comment — mirrors HandleMyGrievanceComment exactly (same
 * resume-the-SLA-clock-on-reply behavior via pushTimelineEntry), resolved by access code. */
export const HandleAnonymousGrievanceComment = async (req, res) => {
    try {
        const code = req.params.accessCode?.trim()
        const { note } = req.body
        if (!note?.trim()) return res.status(400).json({ success: false, message: "note is required" })

        const doc = await Grievance.findOne({ anonymousAccessCodeHash: hashAccessCode(code), isAnonymous: true })
        if (!doc) return res.status(404).json({ success: false, message: "No grievance found for this access code" })
        if (TERMINAL_STATUSES.includes(doc.status)) {
            return res.status(400).json({ success: false, message: `This grievance is ${doc.status} — use feedback instead of a comment` })
        }

        const fromStatus = doc.status
        const toStatus = doc.status === 'awaiting_requester' ? 'in_progress' : doc.status
        pushTimelineEntry(doc, {
            actorID: doc.raisedBy, actorModel: 'Employee', actorNameSnapshot: doc.raisedByNameSnapshot,
            action: 'comment', fromStatus, toStatus, note, isInternal: false,
        })
        doc.status = toStatus
        await doc.save()

        // Logged with allowNoOrg-style overrides rather than a real req — there is no
        // authenticated actor here, same reasoning services/separationScheduler.js's own
        // System-actor logAction call already uses for an unattended write.
        logAction({}, "UPDATE", "Grievance", doc._id, "Grievance", {}, { comment: true }, `Comment added to grievance ${doc.grievanceNo} via anonymous access code`, { organizationID: doc.organizationID, performedBy: null, performedByName: 'Anonymous raiser', role: 'Employee' })
        return res.status(200).json({ success: true, message: "Comment added", data: doc })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** PATCH /my/:id/withdraw — only from open/acknowledged. */
export const HandleWithdrawGrievance = async (req, res) => {
    try {
        if (!requireEmployeeIdentity(req, res)) return

        const doc = await Grievance.findOne({ _id: req.params.id, raisedBy: req.EMid })
        if (!doc) return res.status(404).json({ success: false, message: "Grievance not found" })
        if (!WITHDRAW_ELIGIBLE_STATUSES.includes(doc.status)) {
            return res.status(400).json({ success: false, message: `Cannot withdraw from status "${doc.status}"` })
        }

        pushTimelineEntry(doc, {
            actorID: req.EMid, actorModel: 'Employee', actorNameSnapshot: doc.raisedByNameSnapshot,
            action: 'status_change', fromStatus: doc.status, toStatus: 'withdrawn', note: req.body?.note || '',
        })
        doc.status = 'withdrawn'
        await doc.save()

        logAction(req, "UPDATE", "Grievance", doc._id, "Grievance", { status: 'open' }, { status: 'withdrawn' }, `Grievance ${doc.grievanceNo} withdrawn`)
        return res.status(200).json({ success: true, message: "Grievance withdrawn", data: doc })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** POST /my/:id/feedback — only after resolved/closed. */
export const HandleGrievanceFeedback = async (req, res) => {
    try {
        if (!requireEmployeeIdentity(req, res)) return
        const { satisfactionRating, satisfactionComment } = req.body
        const rating = Number(satisfactionRating)
        if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
            return res.status(400).json({ success: false, message: "satisfactionRating must be an integer 1-5" })
        }

        const doc = await Grievance.findOne({ _id: req.params.id, raisedBy: req.EMid })
        if (!doc) return res.status(404).json({ success: false, message: "Grievance not found" })
        if (!FEEDBACK_ELIGIBLE_STATUSES.includes(doc.status)) {
            return res.status(400).json({ success: false, message: "Feedback is only accepted after the grievance is resolved or closed" })
        }

        doc.satisfactionRating = rating
        doc.satisfactionComment = satisfactionComment || ""
        await doc.save()

        logAction(req, "UPDATE", "Grievance", doc._id, "Grievance", {}, { satisfactionRating: rating }, `Feedback (${rating}/5) submitted for grievance ${doc.grievanceNo}`)
        return res.status(200).json({ success: true, message: "Thanks for your feedback", data: doc })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * PATCH /my/:id/edit — before a case leaves 'open', its own author may correct
 * subject/description/priority/categoryCode. A natural-key upsert against the existing
 * document (build-plan §3.5), not a second create route. 403s once acknowledged.
 */
export const HandleEditGrievance = async (req, res) => {
    try {
        if (!requireEmployeeIdentity(req, res)) return

        const doc = await Grievance.findOne({ _id: req.params.id, raisedBy: req.EMid })
        if (!doc) return res.status(404).json({ success: false, message: "Grievance not found" })
        if (!EDIT_ELIGIBLE_STATUSES.includes(doc.status)) {
            return res.status(403).json({ success: false, message: "This grievance has already been acknowledged — add a comment instead of editing it" })
        }

        const { subject, description, priority, categoryCode } = req.body
        const before = { subject: doc.subject, description: doc.description, priority: doc.priority, categoryCode: doc.categoryCode }

        if (subject !== undefined) { if (!subject.trim()) return res.status(400).json({ success: false, message: "subject cannot be empty" }); doc.subject = subject.trim() }
        if (description !== undefined) { if (!description.trim()) return res.status(400).json({ success: false, message: "description cannot be empty" }); doc.description = description }
        if (priority !== undefined) doc.priority = priority

        if (categoryCode !== undefined && categoryCode !== doc.categoryCode) {
            const category = await resolveEffectiveCategory(categoryCode, doc.organizationID)
            if (!category) return res.status(400).json({ success: false, message: "Unknown or inactive grievance category" })
            doc.categoryCode = categoryCode
            const sla = resolveSla(category, doc.priority)
            const raisedAt = doc.createdAt || new Date()
            doc.respondDueAt = sla.respondByHours != null ? new Date(raisedAt.getTime() + sla.respondByHours * 3600000) : null
            doc.resolveDueAt = sla.resolveByHours != null ? new Date(raisedAt.getTime() + sla.resolveByHours * 3600000) : null
            // isConfidential can be RAISED, never lowered (§4.3) — a category change that
            // defaults to confidential still applies even though this is a correction, not
            // a fresh raise.
            if (category.metadata?.isConfidential && !doc.isConfidential) doc.isConfidential = true
        }

        await doc.save()
        logAction(req, "UPDATE", "Grievance", doc._id, "Grievance", before, { subject: doc.subject, description: doc.description, priority: doc.priority, categoryCode: doc.categoryCode }, `Grievance ${doc.grievanceNo} edited by raiser`)
        return res.status(200).json({ success: true, message: "Grievance updated", data: doc })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  HANDLER-FACING (HR / Admin / permitted Employee)
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Shared query-builder for GET /list and GET /export — "one query-builder, two consumers"
 * (build-plan §8), so the export can never silently drift from what the Inbox actually shows.
 * `emptyResult: true` is the ?scope=team-with-zero-managed-employees short-circuit; callers
 * must check it before touching `finalMatch`.
 */
const buildGrievanceListMatch = async (req) => {
    const query = {}

    const orgIds = await resolveListOrgIds(req, req.query.organizationID)
    if (orgIds !== null) query.organizationID = { $in: orgIds.map(id => new mongoose.Types.ObjectId(id)) }

    // Accumulated separately from `query.againstEmployee` so the team-scope's mandatory
    // self-exclusion can never be silently overwritten by an explicit ?againstEmployee=
    // filter — the two must combine (AND), never replace one another.
    const againstEmployeeConditions = []

    // Shape D — TeamGrievancesPage opts into this explicitly via ?scope=team; it never
    // widens access, only narrows an already-permitted (GRIEVANCE_VIEW) caller's own
    // token identity down to their managed team. Per module plan §6: never show a case
    // where the caller themselves is the againstEmployee.
    if (req.query.scope === 'team' && req.EMid) {
        const { allIDs } = await resolveManagedEmployeeIDs(req.EMid)
        if (!allIDs.length) return { emptyResult: true }
        query.raisedForEmployee = { $in: allIDs.map(id => new mongoose.Types.ObjectId(id)) }
        againstEmployeeConditions.push({ $ne: new mongoose.Types.ObjectId(req.EMid) })
    }

    if (req.query.status) query.status = { $in: String(req.query.status).split(',').map(s => s.trim()).filter(Boolean) }
    if (req.query.categoryCode) query.categoryCode = req.query.categoryCode
    if (req.query.priority) query.priority = req.query.priority
    if (req.query.assignedTo) query.assignedTo = new mongoose.Types.ObjectId(req.query.assignedTo)
    if (req.query.againstEmployee) againstEmployeeConditions.push({ $eq: new mongoose.Types.ObjectId(req.query.againstEmployee) })
    if (againstEmployeeConditions.length === 1) query.againstEmployee = againstEmployeeConditions[0]
    else if (againstEmployeeConditions.length > 1) query.$and = [...(query.$and || []), ...againstEmployeeConditions.map(c => ({ againstEmployee: c }))]
    if (req.query.escalationLevelMin) query.escalationLevel = { $gte: Number(req.query.escalationLevelMin) }
    if (req.query.dateFrom || req.query.dateTo) {
        query.createdAt = {}
        if (req.query.dateFrom) query.createdAt.$gte = new Date(req.query.dateFrom)
        if (req.query.dateTo) query.createdAt.$lte = new Date(req.query.dateTo)
    }
    if (req.query.departmentID) {
        const ids = await getDepartmentDescendantIds(req.query.departmentID)
        query.departmentIDSnapshot = { $in: ids.map(id => new mongoose.Types.ObjectId(id)) }
    }
    if (req.query.search?.trim()) {
        const re = new RegExp(escapeRegex(req.query.search.trim()), 'i')
        query.$or = [{ grievanceNo: re }, { subject: re }, { raisedByNameSnapshot: re }]
    }

    const includeConfidential = req.query.includeConfidential === 'true'
    const confidentialityMatch = buildConfidentialityMatch(req, { includeConfidential })
    const finalMatch = confidentialityMatch ? { $and: [query, confidentialityMatch] } : query

    return { emptyResult: false, query, confidentialityMatch, finalMatch }
}

/** GET /list — the main inbox, and (with `scope=team`) TeamGrievancesPage's data source. */
export const HandleListGrievances = async (req, res) => {
    try {
        const built = await buildGrievanceListMatch(req)
        if (built.emptyResult) {
            return res.status(200).json({ success: true, data: [], meta: { pagination: { total: 0, page: 1, limit: 50, pages: 1 }, filters: {}, definitions: {} } })
        }
        const { query, confidentialityMatch, finalMatch } = built

        const { page, limit, skip } = paginate(req.query)
        const sortField = ['createdAt', 'resolveDueAt', 'priority', 'escalationLevel'].includes(req.query.sortBy) ? req.query.sortBy : 'createdAt'
        const sortDir = req.query.sortDir === 'asc' ? 1 : -1

        const pipeline = [
            { $match: finalMatch },
            ...buildSlaAggregationStages(),
        ]
        // CSV, same convention `status=` already uses (e.g. the Grievance Overview tile's
        // "SLA Breached" click-through needs BOTH respond_breached and resolve_breached in
        // one filter — a single-value equality match couldn't express that).
        if (req.query.slaState) {
            const states = String(req.query.slaState).split(',').map(s => s.trim()).filter(Boolean)
            if (states.length) pipeline.push({ $match: { _slaState: { $in: states } } })
        }
        pipeline.push({
            $facet: {
                rows: [
                    { $sort: { [sortField]: sortDir } }, { $skip: skip }, { $limit: limit },
                    { $project: { timeline: 0, _effectivePausedMs: 0, _effectiveRespondDueAt: 0, _effectiveResolveDueAt: 0, _respondBreached: 0, _resolveBreached: 0 } },
                ],
                total: [{ $count: 'count' }],
            },
        })

        const [result] = await Grievance.aggregate(pipeline)
        // §4.3 anonymity — for EVERY caller, no entitlement exception (unlike confidentiality
        // just below, which narrows who sees the ROWS at all; this narrows what a row that IS
        // visible reveals). `timeline` is already excluded from this $project, so raisedBy/
        // raisedForEmployee are the only identity fields a list row can leak.
        const rows = (result?.rows || []).map(redactAnonymousIdentity)
        const total = result?.total?.[0]?.count || 0

        // Confidential cases HIDDEN from this caller — a count, never the rows, and
        // suppressed below 3 to prevent it becoming an identification channel (§3.3).
        let confidentialHiddenCount = 0
        if (confidentialityMatch) {
            confidentialHiddenCount = await Grievance.countDocuments({
                ...query,
                isConfidential: true,
                ...(req.userId ? { assignedTo: { $ne: new mongoose.Types.ObjectId(req.userId) } } : {}),
            })
        }
        if (confidentialHiddenCount < 3) confidentialHiddenCount = 0

        return res.status(200).json({
            success: true,
            data: rows,
            meta: {
                pagination: { total, page, limit, pages: Math.ceil(total / limit) || 1 },
                filters: req.query,
                definitions: {
                    slaState: "on_track | respond_breached | resolve_breached | due_soon — computed live from respondDueAt/resolveDueAt, shifted by any accumulated pause time.",
                    pausedClock: "The SLA clock stops while a case is 'awaiting_requester'.",
                    confidentialHidden: confidentialHiddenCount,
                },
            },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * GET /export — same query-builder as GET /list (build-plan §8's "one query-builder, two
 * consumers"), the whole filtered set (not one page). `againstEmployee` is never populated for
 * a confidential row — enforced again inside buildGrievanceExportWorkbook, not just here.
 */
const MAX_EXPORT_ROWS = 20000
export const HandleExportGrievances = async (req, res) => {
    try {
        const built = await buildGrievanceListMatch(req)
        const rows = built.emptyResult ? [] : await Grievance.aggregate([
            { $match: built.finalMatch },
            ...buildSlaAggregationStages(),
            { $sort: { createdAt: -1 } },
            { $limit: MAX_EXPORT_ROWS },
            { $project: { timeline: 0, _effectivePausedMs: 0, _effectiveRespondDueAt: 0, _effectiveResolveDueAt: 0, _respondBreached: 0, _resolveBreached: 0 } },
        ])

        const orgIds = [...new Set(rows.map(r => String(r.organizationID)).filter(Boolean))]
        const employeeIds = [...new Set(rows.flatMap(r => [r.assignedTo, r.isConfidential ? null : r.againstEmployee]).filter(Boolean).map(String))]
        const categoryCodes = [...new Set(rows.map(r => r.categoryCode).filter(Boolean))]

        const [orgs, employees, categories] = await Promise.all([
            orgIds.length ? Organization.find({ _id: { $in: orgIds } }).select('name').lean() : [],
            employeeIds.length ? Employee.find({ _id: { $in: employeeIds } }).select('firstname lastname empCode').lean() : [],
            categoryCodes.length ? Lookup.find({ domain: 'grievance.category', code: { $in: categoryCodes } }).select('code label organizationID').lean() : [],
        ])

        const orgNameById = Object.fromEntries(orgs.map(o => [String(o._id), o.name]))
        const employeeNameById = Object.fromEntries(employees.map(e => [String(e._id), `${e.firstname || ''} ${e.lastname || ''}`.trim() + (e.empCode ? ` (${e.empCode})` : '')]))
        // Org-specific override wins over the DigitalBrandAI-wide seed for the same code, same rule as
        // HandleGetGrievanceCategories.
        const categoryLabelById = {}
        for (const c of categories) {
            if (!categoryLabelById[c.code] || c.organizationID) categoryLabelById[c.code] = c.label
        }

        const requestedOrgId = req.query.organizationID
        const orgName = requestedOrgId && orgNameById[String(requestedOrgId)] ? orgNameById[String(requestedOrgId)] : (orgIds.length === 1 ? orgNameById[orgIds[0]] : "All Organizations")

        const workbook = buildGrievanceExportWorkbook({ rows, orgNameById, employeeNameById, categoryLabelById, orgName })
        const fileName = `Grievances_${orgName.replace(/\s+/g, '_')}_${new Date().toISOString().slice(0, 10)}.xlsx`

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
        res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`)
        await workbook.xlsx.write(res)
        res.end()

        // An export of confidential cases is at least as sensitive as a salary export — log it
        // even though it "feels" read-only (EXCEL_EXPORT_HOW_IT_WORKS.md §9's lesson).
        logAction(req, "EXPORT", "Grievance", null, "Grievance", {}, { rowCount: rows.length }, `Exported ${rows.length} grievance(s)`, { allowNoOrg: true })
    } catch (error) {
        if (!res.headersSent) return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * GET /summary — aggregates only, zero rows (§3.4). Powers the standalone Grievance Reports
 * view (built separately from Executive Insights per the user's own direction 2026-09-11 —
 * "create Grievance Reports alag se, baad me attach kar denge Executive Insights ke saath").
 * Same query-builder as /list and /export (build-plan §8's "one query-builder, N consumers") —
 * org scope, confidentiality, search, categoryCode/priority/departmentID/dateFrom-dateTo all
 * apply identically here, so the tiles always describe exactly what the filter bar above them
 * says. `dateFrom`/`dateTo` bound WHEN A CASE WAS RAISED (createdAt), not when it was later
 * resolved — `resolvedThisPeriod`/`reopened` both mean "of what was raised in this window,
 * how many...", stated explicitly in meta so it is never confused with a resolvedAt-scoped
 * window. Pause-aware SLA math is NOT reimplemented in aggregation syntax — this reuses the
 * exact same `computeSlaState`/`resolutionHoursExcludingPause` helpers `/list` and `/:id`'s own
 * sla field already use, so a figure here can never silently drift from what those show.
 */
const MIN_SAMPLE_FOR_SUMMARY_AVERAGE = 3
export const HandleGetGrievanceSummary = async (req, res) => {
    try {
        const built = await buildGrievanceListMatch(req)
        const emptyData = {
            open: 0, acknowledged: 0, inProgress: 0, awaitingRequester: 0, escalated: 0,
            resolvedThisPeriod: 0, reopened: 0,
            slaBreached: { respond: 0, resolve: 0 },
            avgResolutionHours: null, avgFirstResponseHours: null,
            byCategory: [], byDepartment: [],
        }
        if (built.emptyResult) {
            return res.status(200).json({
                success: true, data: emptyData,
                meta: { window: { dateFrom: req.query.dateFrom || null, dateTo: req.query.dateTo || null }, filters: req.query, confidentialExcluded: 0, definitions: {} },
            })
        }
        const { query, confidentialityMatch, finalMatch } = built

        const rows = await Grievance.find(finalMatch)
            .select('status categoryCode departmentIDSnapshot reopenCount createdAt resolvedAt pausedMs lastPausedAt firstRespondedAt respondDueAt resolveDueAt')
            .lean()

        const data = { ...emptyData, slaBreached: { respond: 0, resolve: 0 } }
        const categoryCounts = new Map()
        const departmentCounts = new Map()
        const resolutionHours = []
        const responseHours = []

        const STATUS_KEY = { open: 'open', acknowledged: 'acknowledged', in_progress: 'inProgress', awaiting_requester: 'awaitingRequester', escalated: 'escalated' }
        for (const doc of rows) {
            const key = STATUS_KEY[doc.status]
            if (key) data[key]++
            if (['resolved', 'closed'].includes(doc.status)) data.resolvedThisPeriod++
            if (doc.reopenCount > 0) data.reopened++

            const sla = computeSlaState(doc)
            if (sla.respondBreached) data.slaBreached.respond++
            if (sla.resolveBreached) data.slaBreached.resolve++

            if (doc.categoryCode) categoryCounts.set(doc.categoryCode, (categoryCounts.get(doc.categoryCode) || 0) + 1)
            if (doc.departmentIDSnapshot) {
                const deptKey = String(doc.departmentIDSnapshot)
                departmentCounts.set(deptKey, (departmentCounts.get(deptKey) || 0) + 1)
            }

            const resHours = resolutionHoursExcludingPause(doc)
            if (resHours !== null) resolutionHours.push(resHours)
            if (doc.firstRespondedAt && doc.createdAt) {
                responseHours.push((new Date(doc.firstRespondedAt).getTime() - new Date(doc.createdAt).getTime()) / 3600000)
            }
        }

        data.avgResolutionHours = resolutionHours.length >= MIN_SAMPLE_FOR_SUMMARY_AVERAGE
            ? Math.round((resolutionHours.reduce((s, h) => s + h, 0) / resolutionHours.length) * 100) / 100
            : null
        data.avgFirstResponseHours = responseHours.length >= MIN_SAMPLE_FOR_SUMMARY_AVERAGE
            ? Math.round((responseHours.reduce((s, h) => s + h, 0) / responseHours.length) * 100) / 100
            : null

        const categoryCodes = [...categoryCounts.keys()]
        const departmentIds = [...departmentCounts.keys()]
        const [categories, departments] = await Promise.all([
            categoryCodes.length ? Lookup.find({ domain: 'grievance.category', code: { $in: categoryCodes } }).select('code label organizationID').lean() : [],
            departmentIds.length ? Department.find({ _id: { $in: departmentIds } }).select('name').lean() : [],
        ])
        // Org-specific override wins over the DigitalBrandAI-wide seed for the same code — same rule
        // HandleGetGrievanceCategories/HandleExportGrievances both already apply.
        const categoryLabelByCode = {}
        for (const c of categories) {
            if (!categoryLabelByCode[c.code] || c.organizationID) categoryLabelByCode[c.code] = c.label
        }
        const departmentNameById = Object.fromEntries(departments.map(d => [String(d._id), d.name]))

        data.byCategory = [...categoryCounts.entries()]
            .map(([code, count]) => ({ code, label: categoryLabelByCode[code] || code, count }))
            .sort((a, b) => b.count - a.count)
        data.byDepartment = [...departmentCounts.entries()]
            .map(([departmentID, count]) => ({ departmentID, name: departmentNameById[departmentID] || 'Unknown', count }))
            .sort((a, b) => b.count - a.count)

        // Confidential cases excluded from every figure above — a count, never the rows, and
        // suppressed below 3 to prevent it becoming an identification channel, same rule /list
        // applies to its own confidentialHidden count (§3.3/§4.3).
        let confidentialExcluded = 0
        if (confidentialityMatch) {
            confidentialExcluded = await Grievance.countDocuments({
                ...query,
                isConfidential: true,
                ...(req.userId ? { assignedTo: { $ne: new mongoose.Types.ObjectId(req.userId) } } : {}),
            })
        }
        if (confidentialExcluded < 3) confidentialExcluded = 0

        return res.status(200).json({
            success: true,
            data,
            meta: {
                window: {
                    dateFrom: req.query.dateFrom || null, dateTo: req.query.dateTo || null,
                    note: "dateFrom/dateTo bound when a case was RAISED (createdAt) — resolvedThisPeriod and reopened both mean 'of what was raised in this window'.",
                },
                filters: req.query,
                confidentialExcluded,
                definitions: {
                    slaBreached: "Respond/resolve breach flags — the same pause-aware SLA clock GET /list's slaState filter uses.",
                    avgResolutionHours: `Excludes paused (awaiting_requester) time; null below ${MIN_SAMPLE_FOR_SUMMARY_AVERAGE} resolved cases in this window.`,
                    avgFirstResponseHours: `Time from raised to the first non-raiser timeline entry; null below ${MIN_SAMPLE_FOR_SUMMARY_AVERAGE} responded cases in this window.`,
                    reopened: "Count of cases in this window with reopenCount > 0 (reopened at least once) — not a count of reopen events.",
                },
            },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** GET /:id — full document + timeline, confidentiality-checked. */
export const HandleGetGrievance = async (req, res) => {
    try {
        const doc = await Grievance.findById(req.params.id)
        if (!doc) return res.status(404).json({ success: false, message: "Grievance not found" })
        if (!(await guardOrgScope(req, res, doc.organizationID))) return
        // Confidentiality check FIRST, against the raw (unpopulated) doc — populating before
        // this would turn `doc.assignedTo` into an object and silently break the `.toString()`
        // assignee comparison inside assertConfidentialAccess.
        if (!assertConfidentialAccess(req, res, doc)) return

        await doc.populate([
            { path: 'raisedForEmployee', select: 'firstname lastname empCode' },
            { path: 'againstEmployee', select: 'firstname lastname empCode' },
            { path: 'assignedTo', select: 'firstname lastname empCode' },
        ])

        // `doc.toObject()` already redacts identity for an anonymous case — the schema's own
        // transform (Grievance.model.js) — correctly whether `raisedForEmployee` above got
        // populated into a {firstname, lastname, empCode} object or stayed a bare id. No
        // entitlement exception, unlike the confidentiality check above this already passed.
        const lean = doc.toObject()
        lean.sla = computeSlaState(lean)
        // Computed from the exported GRIEVANCE_STATUS_TRANSITIONS/ESCALATABLE_STATUSES/
        // REOPEN_ELIGIBLE_STATUSES — GrievanceDetailPage.jsx reads these instead of keeping its
        // own copy of the state machine (see those constants' own doc comments).
        return res.status(200).json({
            success: true, data: lean,
            meta: {
                allowedTransitions: handlerAllowedTransitions(lean.status),
                canEscalate: ESCALATABLE_STATUSES.includes(lean.status),
                canReopen: REOPEN_ELIGIBLE_STATUSES.includes(lean.status),
            },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** PATCH /:id/assign — { assignedTo, assignedToModel, note } */
export const HandleAssignGrievance = async (req, res) => {
    try {
        const { assignedTo, assignedToModel, note } = req.body
        if (!assignedTo || !assignedToModel) return res.status(400).json({ success: false, message: "assignedTo and assignedToModel are required" })
        if (!['HumanResources', 'Admin', 'Employee'].includes(assignedToModel)) {
            return res.status(400).json({ success: false, message: "assignedToModel must be HumanResources, Admin or Employee" })
        }

        const doc = await Grievance.findById(req.params.id)
        if (!doc) return res.status(404).json({ success: false, message: "Grievance not found" })
        if (!(await guardOrgScope(req, res, doc.organizationID))) return
        if (!assertConfidentialAccess(req, res, doc)) return
        if (TERMINAL_STATUSES.includes(doc.status)) {
            return res.status(400).json({ success: false, message: `Cannot reassign a ${doc.status} grievance` })
        }

        const { actorID, actorModel } = actorFromReq(req)
        const actorName = await resolveActorName(req)
        const wasAssigned = !!doc.assignedTo

        doc.assignedTo = assignedTo
        doc.assignedToModel = assignedToModel
        doc.assignedAt = new Date()
        pushTimelineEntry(doc, {
            actorID, actorModel, actorNameSnapshot: actorName,
            action: wasAssigned ? 'reassigned' : 'assigned', fromStatus: doc.status, toStatus: doc.status,
            note: note || '', isInternal: true,
        })
        await doc.save()

        logAction(req, "UPDATE", "Grievance", doc._id, "Grievance", {}, { assignedTo, assignedToModel }, `Grievance ${doc.grievanceNo} assigned`)
        await notifyGrievanceAssigned(doc)
        return res.status(200).json({ success: true, message: "Grievance assigned", data: doc })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** PATCH /:id/status — the guarded state machine (§4.1). { toStatus, note, resolutionCode? } */
export const HandleUpdateGrievanceStatus = async (req, res) => {
    try {
        const { toStatus, note, resolutionCode, resolutionNote } = req.body
        if (!toStatus) return res.status(400).json({ success: false, message: "toStatus is required" })

        const doc = await Grievance.findById(req.params.id)
        if (!doc) return res.status(404).json({ success: false, message: "Grievance not found" })
        if (!(await guardOrgScope(req, res, doc.organizationID))) return
        if (!assertConfidentialAccess(req, res, doc)) return

        // 'withdrawn' is reachable ONLY through the raiser's own PATCH /my/:id/withdraw — it is
        // the raiser retracting their own complaint, not a handler-side outcome. Excluded here
        // even though GRIEVANCE_STATUS_TRANSITIONS lists it as a legal target from open/
        // acknowledged, so this map stays the single source of truth for the whole diagram.
        const allowed = handlerAllowedTransitions(doc.status)
        if (!allowed.includes(toStatus)) {
            return res.status(400).json({ success: false, message: `Cannot move from "${doc.status}" to "${toStatus}"` })
        }
        if (toStatus === 'resolved' && !resolutionCode) {
            return res.status(400).json({ success: false, message: "resolutionCode is required to resolve a grievance" })
        }

        const { actorID, actorModel } = actorFromReq(req)
        const actorName = await resolveActorName(req)
        const fromStatus = doc.status

        pushTimelineEntry(doc, { actorID, actorModel, actorNameSnapshot: actorName, action: 'status_change', fromStatus, toStatus, note: note || '' })
        doc.status = toStatus

        if (toStatus === 'resolved') {
            doc.resolutionCode = resolutionCode
            doc.resolutionNote = resolutionNote || ''
            doc.resolvedAt = new Date()
            doc.resolvedBy = actorID
            doc.resolvedByModel = actorModel
        }
        if (toStatus === 'closed') doc.closedAt = new Date()

        await doc.save()
        logAction(req, "UPDATE", "Grievance", doc._id, "Grievance", { status: fromStatus }, { status: toStatus }, `Grievance ${doc.grievanceNo}: ${fromStatus} → ${toStatus}`)
        if (toStatus === 'resolved') {
            await notifyGrievanceResolved(doc)
            // One extra query only on the actual resolve action (not a hot path) — the
            // closure letter is a document the employee will read, so the category CODE
            // ("workplace_conduct") isn't good enough where the raise-time label was already
            // sitting in scope for free.
            const category = await resolveEffectiveCategory(doc.categoryCode, doc.organizationID)
            await triggerGrievanceLetter('grievance.resolved', doc, req, category?.label)
        }
        return res.status(200).json({ success: true, message: "Status updated", data: doc })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * PATCH /:id/reopen — { reason }. From resolved/closed only (§4.1's diagram: this is the ONLY
 * path back to in_progress from a terminal state — GRIEVANCE_STATUS_TRANSITIONS deliberately
 * has resolved: ['closed'] and closed: [] with no way back, so /status can never do this).
 * Increments reopenCount and restarts the resolve clock — pausedMs/lastPausedAt reset to zero
 * since the new resolveDueAt is computed fresh from now, not from the old (already-passed)
 * baseline that the stale pausedMs was relative to. respondDueAt is left untouched: a first
 * response already happened, there is nothing left to "restart" there.
 */
export const HandleReopenGrievance = async (req, res) => {
    try {
        const doc = await Grievance.findById(req.params.id)
        if (!doc) return res.status(404).json({ success: false, message: "Grievance not found" })
        if (!(await guardOrgScope(req, res, doc.organizationID))) return
        if (!assertConfidentialAccess(req, res, doc)) return

        if (!REOPEN_ELIGIBLE_STATUSES.includes(doc.status)) {
            return res.status(400).json({ success: false, message: `Cannot reopen from status "${doc.status}" — only a resolved or closed grievance can be reopened` })
        }

        const { reason } = req.body
        const fromStatus = doc.status

        const category = await resolveEffectiveCategory(doc.categoryCode, doc.organizationID)
        const sla = resolveSla(category, doc.priority)
        const now = new Date()

        doc.resolveDueAt = sla.resolveByHours != null ? new Date(now.getTime() + sla.resolveByHours * 3600000) : null
        doc.pausedMs = 0
        doc.lastPausedAt = null
        doc.resolvedAt = null
        doc.resolvedBy = null
        doc.resolvedByModel = null
        doc.closedAt = null
        doc.reopenCount = (doc.reopenCount || 0) + 1
        doc.status = 'in_progress'

        const { actorID, actorModel } = actorFromReq(req)
        const actorName = await resolveActorName(req)
        pushTimelineEntry(doc, { actorID, actorModel, actorNameSnapshot: actorName, action: 'reopened', fromStatus, toStatus: 'in_progress', note: reason || '' })

        await doc.save()
        logAction(req, "UPDATE", "Grievance", doc._id, "Grievance", { status: fromStatus }, { status: 'in_progress', reopenCount: doc.reopenCount }, `Grievance ${doc.grievanceNo} reopened`)
        await notifyGrievanceReopened(doc)
        return res.status(200).json({ success: true, message: "Grievance reopened", data: doc })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * PATCH /:id/escalate — manual escalation (§4.2). Body: `{ reason }`. Shares `applyEscalation`
 * with the daily cron (`services/grievanceEscalationScheduler.js`) — see that function's own
 * doc comment for what escalating actually does.
 *
 * Allowed from `open`/`acknowledged`/`in_progress`/`escalated` (re-escalating an already-
 * escalated case moves it to the NEXT stage) — deliberately NOT from `awaiting_requester`
 * (nobody new needs to review a case that is, right now, blocked on the requester's own
 * reply — same reasoning the escalation cron's own sweep filter excludes that status for), nor
 * from a terminal status (reopen is the only way back into those).
 */
export const HandleEscalateGrievance = async (req, res) => {
    try {
        const doc = await Grievance.findById(req.params.id)
        if (!doc) return res.status(404).json({ success: false, message: "Grievance not found" })
        if (!(await guardOrgScope(req, res, doc.organizationID))) return
        if (!assertConfidentialAccess(req, res, doc)) return

        if (!ESCALATABLE_STATUSES.includes(doc.status)) {
            return res.status(400).json({ success: false, message: `Cannot escalate a grievance that is "${doc.status}"` })
        }

        const { reason } = req.body
        const { actorID, actorModel } = actorFromReq(req)
        const actorNameSnapshot = await resolveActorName(req)
        const before = { status: doc.status, escalationLevel: doc.escalationLevel, assignedTo: doc.assignedTo }

        const result = await applyEscalation(doc, { reason, actorID, actorModel, actorNameSnapshot })
        await doc.save()

        logAction(req, "UPDATE", "Grievance", doc._id, "Grievance", before, { status: doc.status, escalationLevel: doc.escalationLevel, assignedTo: doc.assignedTo }, `Grievance ${doc.grievanceNo} escalation: ${result.outcome}`)

        if (result.outcome === 'escalated') {
            notifyGrievanceEscalated(doc).catch(() => {})
        } else {
            notifyGrievanceEscalationBlocked(doc, doc.organizationID, result.outcome).catch(() => {})
        }

        const message = result.outcome === 'escalated'
            ? "Grievance escalated"
            : result.outcome === 'exhausted'
                ? "No further escalation stage is configured for this category — the case has not moved. GRIEVANCE_MANAGE holders have been notified."
                : "The next escalation stage resolved to no one — the case has not moved. GRIEVANCE_MANAGE holders have been notified."

        return res.status(200).json({ success: true, message, outcome: result.outcome, data: doc })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** POST /:id/comment — { note, isInternal } */
export const HandleAddGrievanceComment = async (req, res) => {
    try {
        const { note, isInternal } = req.body
        if (!note?.trim()) return res.status(400).json({ success: false, message: "note is required" })

        const doc = await Grievance.findById(req.params.id)
        if (!doc) return res.status(404).json({ success: false, message: "Grievance not found" })
        if (!(await guardOrgScope(req, res, doc.organizationID))) return
        if (!assertConfidentialAccess(req, res, doc)) return

        const { actorID, actorModel } = actorFromReq(req)
        const actorName = await resolveActorName(req)
        pushTimelineEntry(doc, {
            actorID, actorModel, actorNameSnapshot: actorName,
            action: 'comment', fromStatus: doc.status, toStatus: doc.status, note, isInternal: !!isInternal,
        })
        await doc.save()

        logAction(req, "UPDATE", "Grievance", doc._id, "Grievance", {}, { comment: true, isInternal: !!isInternal }, `${isInternal ? 'Internal note' : 'Comment'} added to grievance ${doc.grievanceNo}`)
        return res.status(200).json({ success: true, message: "Comment added", data: doc })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  CONFIG
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * GET /config/categories — any authenticated caller (an Employee needs this to see the SLA
 * promise before submitting a grievance, per build-plan §9's 2-click raise flow).
 */
export const HandleGetGrievanceCategories = async (req, res) => {
    try {
        const orgID = req.ORGID || req.query.organizationID
        const match = { domain: 'grievance.category', $or: [{ organizationID: null }] }
        // GrievanceConfigPage passes includeInactive=true to manage every row, including ones an
        // admin has turned off; the raise-flow's default call (no param) only offers active ones.
        if (req.query.includeInactive !== 'true') match.isActive = true

        // Shape C (build-plan §3.3): a category config commonly lives on the GROUP parent, so a
        // child org must inherit it — own override > nearest ancestor's override > DigitalBrandAI-wide
        // default. `?organizationID=` absent (the Admin "System Default" view) intentionally
        // skips this and returns ONLY the null-org seed rows.
        let ancestorIds = []
        if (orgID) {
            match.$or.push({ organizationID: new mongoose.Types.ObjectId(orgID) })
            ancestorIds = await fetchAncestorOrganizationIds(orgID) // nearest-first
            ancestorIds.forEach(id => match.$or.push({ organizationID: new mongoose.Types.ObjectId(id) }))
        }

        const rows = await Lookup.find(match).sort({ sortOrder: 1 }).lean()
        // Precedence: the org's OWN row > nearest ancestor > ... > DigitalBrandAI-wide (null) — a plain
        // "any org-specific beats null" check (correct for 2 tiers) silently breaks once a
        // middle "ancestor" tier exists, so rank explicitly instead.
        const rank = (row) => {
            const rid = row.organizationID ? String(row.organizationID) : null
            if (orgID && rid === String(orgID)) return 0
            const ancestorIdx = ancestorIds.findIndex(a => String(a) === rid)
            if (ancestorIdx >= 0) return 1 + ancestorIdx
            return 1 + ancestorIds.length // DigitalBrandAI-wide default — lowest precedence
        }
        const byCode = new Map()
        for (const row of rows) {
            const existing = byCode.get(row.code)
            if (!existing || rank(row) < rank(existing)) byCode.set(row.code, row)
        }

        return res.status(200).json({ success: true, data: [...byCode.values()] })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Same 6 types ApprovalStageSchema declares (ApprovalWorkflow.model.js) — escalationPath
// entries reuse that shape exactly, per §2.2, so resolveEscalationStageReviewers above can
// resolve them without a translation layer.
const ESCALATION_STAGE_TYPES = ['ReportingManager', 'SkipLevelManager', 'SpecificUser', 'Role', 'DepartmentHead', 'Permission']

/** Reject a malformed `escalationPath` before it ever reaches the document — a stage that
 * can't resolve to anyone would silently no-op every future escalation attempt against it
 * (caught, per §4.2, but only at escalate-TIME; better to catch it here, at config-time). */
const validateEscalationPath = (path) => {
    if (!Array.isArray(path)) return "escalationPath must be an array"
    for (let i = 0; i < path.length; i++) {
        const stage = path[i]
        if (!stage || typeof stage !== 'object') return `Stage ${i + 1} is invalid`
        if (!ESCALATION_STAGE_TYPES.includes(stage.type)) return `Stage ${i + 1}: type must be one of ${ESCALATION_STAGE_TYPES.join(', ')}`
        if (stage.type === 'SpecificUser' && !(stage.userIDs?.length || stage.userID)) return `Stage ${i + 1}: at least one user is required`
        if (stage.type === 'Role' && !stage.roleID) return `Stage ${i + 1}: a role is required`
        if (stage.type === 'Permission' && !stage.requiredPermission) return `Stage ${i + 1}: a permission key is required`
    }
    return null
}

/**
 * PUT /config/categories/:code — natural-key upsert against the Lookup row itself
 * (build-plan §3.4: "no separate create route"). Whitelisted fields only.
 *
 * A non-Admin caller always writes to their OWN org (req.ORGID) — never null/DigitalBrandAI-wide.
 * Admin may target an explicit organizationID, or omit it to edit the DigitalBrandAI-wide default seed
 * itself (organizationID: null) — a deliberate, rare, Admin-only action.
 *
 * `escalationPath` accepted here since 2026-09-11 (§4.2 Escalation shipped) — deliberately NOT
 * whitelisted before that, since editing a stage-builder for a feature with no consumer yet
 * would have been dead config (see this function's own git history / the module plan's G1
 * scope note).
 */
export const HandleUpsertGrievanceCategory = async (req, res) => {
    try {
        const code = req.params.code?.trim()
        if (!code) return res.status(400).json({ success: false, message: "code is required" })

        if (req.Role !== 'Admin' && !req.ORGID) {
            return res.status(400).json({ success: false, message: "organizationID is required" })
        }
        const orgID = req.Role === 'Admin' ? (req.body.organizationID || null) : req.ORGID

        const { label, respondByHours, resolveByHours, isConfidential, isActive, sortOrder, escalationPath, policyID } = req.body

        const existing = await Lookup.findOne({ domain: 'grievance.category', code, organizationID: orgID })
        if (!existing && !label?.trim()) {
            return res.status(400).json({ success: false, message: "label is required to create a new category" })
        }
        if (escalationPath !== undefined) {
            const err = validateEscalationPath(escalationPath)
            if (err) return res.status(400).json({ success: false, message: err })
        }

        const setFields = {}
        if (label !== undefined) setFields.label = label.trim()
        if (isActive !== undefined) setFields.isActive = !!isActive
        if (sortOrder !== undefined) setFields.sortOrder = Number(sortOrder)
        if (respondByHours !== undefined) setFields['metadata.respondByHours'] = Number(respondByHours)
        if (resolveByHours !== undefined) setFields['metadata.resolveByHours'] = Number(resolveByHours)
        if (isConfidential !== undefined) setFields['metadata.isConfidential'] = !!isConfidential
        // §8 "Policy module": the category the complaint about, giving the ICC the exact
        // clause it allegedly violated. `''`/`null` clears the link — a category that never
        // had one, or had one removed, both resolve the same way downstream (no policy shown).
        if (policyID !== undefined) setFields['metadata.policyID'] = policyID || null
        if (escalationPath !== undefined) {
            // `level` is always re-derived from array order (1-based), never trusted from the
            // client, and every OTHER field is explicitly whitelisted per type — the same
            // "no dotted keys, whitelist only" rule this endpoint already applies to every
            // other field (feedback_no_dotted_keys_in_request_body).
            setFields['metadata.escalationPath'] = escalationPath.map((s, i) => ({
                level: i + 1,
                type: s.type,
                requiredPermission: s.requiredPermission || null,
                userIDs: s.userIDs?.length ? s.userIDs : (s.userID ? [s.userID] : []),
                userModel: s.userModel || null,
                roleID: s.roleID || null,
                fallbackType: ['Skip', 'Role', 'SpecificUser'].includes(s.fallbackType) ? s.fallbackType : 'Skip',
                fallbackRoleID: s.fallbackRoleID || null,
                fallbackUserID: s.fallbackUserID || null,
            }))
        }

        const before = existing ? { label: existing.label, metadata: existing.metadata } : {}

        const doc = await Lookup.findOneAndUpdate(
            { domain: 'grievance.category', code, organizationID: orgID },
            {
                $set: setFields,
                $setOnInsert: { domain: 'grievance.category', code, organizationID: orgID, isSystemSeed: false },
            },
            { new: true, upsert: true, setDefaultsOnInsert: true },
        )

        logAction(req, existing ? "UPDATE" : "CREATE", "Grievance", doc._id, "Lookup", before, { label: doc.label, metadata: doc.metadata }, `Grievance category "${code}" ${existing ? 'updated' : 'created'}`)
        return res.status(200).json({ success: true, message: existing ? "Category updated" : "Category created", data: doc })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  Historical record import — GRIEVANCE_FRONTEND_API_BUILD_PLAN.md §6, "a client switching
//  from a spreadsheet-based process". Deliberately its own endpoint, not a `HandleRaiseGrievance`
//  loop: these rows are ALREADY-CLOSED history being migrated, not new complaints entering the
//  live workflow, and they need fields (`grievanceNo` from the client's own legacy reference,
//  a backdated `createdAt`, a `resolvedAt` that may be years old) `/raise` has no way to accept.
// ═══════════════════════════════════════════════════════════════════════════════

const IMPORTABLE_STATUSES = ['resolved', 'closed', 'withdrawn']

/**
 * ⚠️ Why imported rows get their OWN `grievanceNo`, never `allocateGrievanceNumber()`:
 * that allocator's series document (`LetterNumberSeries`) has a UNIQUE INDEX on
 * `{organizationID, letterTypeKey}` ONLY — not `counterCycle` — meaning there is exactly ONE
 * row per org, and its `counterCycle`/`counter` fields are simply OVERWRITTEN whenever the
 * current year rolls over (see grievanceNumbering.js's own duplicate-key "roll over" branch).
 * Calling it with a BACKDATED year (a 2022 historical record, while the org's live counter is
 * already on 2026) would collide with that same unique index, hit the roll-over branch, and
 * RESET the org's LIVE 2026 counter back to `counter: 1, counterCycle: '2022'` — silently
 * corrupting every grievance number issued from that point on, live cases included. A
 * historical import's rows already carry their own case number from the old system anyway, so
 * requiring `grievanceNo` as an explicit column sidesteps the allocator (and its corruption
 * risk) entirely, rather than trying to make it safe for out-of-order dates.
 */

const normalizeIdentifier = (s) => String(s || '').trim().toLowerCase()

/**
 * POST /grievance/import — bulk-create ALREADY-CLOSED historical records. All-or-none
 * (`feedback_bulk_import_all_or_none`): every row is validated against a single batched
 * employee/category lookup before any document is written; one bad row aborts the whole call.
 *
 * `status` is restricted to `IMPORTABLE_STATUSES` (resolved/closed/withdrawn) — importing an
 * "open"/"in_progress" row would drop a live-looking case into every handler's Inbox with no
 * SLA due date, no assignee, and a raised-date years in the past, which is not what a data
 * migration should produce. `respondDueAt`/`resolveDueAt` are deliberately left null for every
 * imported row: no real SLA clock ever ran on these cases, and fabricating one would be
 * dishonest precision. `raisedBy` is always set equal to `raisedForEmployee` (the common case,
 * self-raised) — an HR-raised-on-someone's-behalf historical row is not supported by this pass.
 */
export const HandleImportGrievanceRecords = async (req, res) => {
    try {
        if (req.Role !== 'Admin' && !req.ORGID) {
            return res.status(400).json({ success: false, message: "organizationID is required" })
        }
        const orgID = req.Role === 'Admin' ? (req.body.organizationID || null) : req.ORGID
        if (!orgID) return res.status(400).json({ success: false, message: "organizationID is required" })

        const rows = Array.isArray(req.body.rows) ? req.body.rows : []
        if (!rows.length) return res.status(400).json({ success: false, message: "No rows to import" })

        // ── Batched lookups — ONE query each (or one per DISTINCT category code, bounded by
        //    how many different categories the sheet actually uses, never one per ROW) ──────
        const [employees, existingNos] = await Promise.all([
            Employee.find({ organizationID: orgID }).select('empCode email firstname lastname department').lean(),
            Grievance.find({ organizationID: orgID, grievanceNo: { $in: rows.map(r => String(r.grievanceNo || '').trim()).filter(Boolean) } }).select('grievanceNo').lean(),
        ])
        const employeeByIdentifier = new Map()
        for (const e of employees) {
            if (e.empCode) employeeByIdentifier.set(normalizeIdentifier(e.empCode), e)
            if (e.email) employeeByIdentifier.set(normalizeIdentifier(e.email), e)
        }
        const existingNoSet = new Set(existingNos.map(g => g.grievanceNo))

        // Uses the SAME Shape C (own org > nearest ancestor > DigitalBrandAI-wide) resolution as /raise
        // and /edit — a plain "own org OR null" check would incorrectly reject a category that
        // is only configured on a GROUP-parent org, the exact gap the live raise flow already
        // had fixed for it (see this file's own 2026-09-10 hierarchy fix). Resolved once per
        // DISTINCT code across the whole sheet, not once per row.
        const distinctCategoryCodes = [...new Set(rows.map(r => String(r.categoryCode || '').trim()).filter(Boolean))]
        const validCategoryCodes = new Set()
        for (const code of distinctCategoryCodes) {
            if (await resolveEffectiveCategory(code, orgID)) validCategoryCodes.add(code)
        }

        // ── All-or-none validation — every row checked before ANY write ────────────────
        const errors = []
        const seenNos = new Set()
        const prepared = []
        rows.forEach((row, i) => {
            const rowNum = i + 1
            const grievanceNo = String(row.grievanceNo || '').trim()
            if (!grievanceNo) { errors.push(`Row ${rowNum}: grievanceNo is required`); return }
            if (existingNoSet.has(grievanceNo)) { errors.push(`Row ${rowNum}: grievanceNo "${grievanceNo}" already exists for this organization`); return }
            if (seenNos.has(grievanceNo)) { errors.push(`Row ${rowNum}: grievanceNo "${grievanceNo}" is duplicated within this import`); return }
            seenNos.add(grievanceNo)

            const employee = employeeByIdentifier.get(normalizeIdentifier(row.empCode)) || employeeByIdentifier.get(normalizeIdentifier(row.email))
            if (!employee) { errors.push(`Row ${rowNum}: no employee found for empCode/email "${row.empCode || row.email || ''}"`); return }

            const categoryCode = String(row.categoryCode || '').trim()
            if (!validCategoryCodes.has(categoryCode)) { errors.push(`Row ${rowNum}: unknown or inactive category "${categoryCode}"`); return }

            if (!row.subject?.trim()) { errors.push(`Row ${rowNum}: subject is required`); return }
            if (!row.description?.trim()) { errors.push(`Row ${rowNum}: description is required`); return }

            const status = String(row.status || '').trim()
            if (!IMPORTABLE_STATUSES.includes(status)) { errors.push(`Row ${rowNum}: status must be one of ${IMPORTABLE_STATUSES.join(', ')}`); return }

            const raisedDate = row.raisedDate ? new Date(row.raisedDate) : null
            if (!raisedDate || Number.isNaN(raisedDate.getTime())) { errors.push(`Row ${rowNum}: raisedDate is required and must be a valid date`); return }

            let resolvedDate = null
            if (status === 'resolved' || status === 'closed') {
                if (!row.resolutionCode?.trim()) { errors.push(`Row ${rowNum}: resolutionCode is required when status is ${status}`); return }
                resolvedDate = row.resolvedDate ? new Date(row.resolvedDate) : null
                if (!resolvedDate || Number.isNaN(resolvedDate.getTime())) { errors.push(`Row ${rowNum}: resolvedDate is required and must be a valid date when status is ${status}`); return }
                if (resolvedDate < raisedDate) { errors.push(`Row ${rowNum}: resolvedDate cannot be before raisedDate`); return }
            }

            let againstEmployeeID = null
            if (row.againstEmpCode || row.againstEmail) {
                const against = employeeByIdentifier.get(normalizeIdentifier(row.againstEmpCode)) || employeeByIdentifier.get(normalizeIdentifier(row.againstEmail))
                if (!against) { errors.push(`Row ${rowNum}: no employee found for against-empCode/email "${row.againstEmpCode || row.againstEmail || ''}"`); return }
                againstEmployeeID = against._id
            }

            prepared.push({
                grievanceNo, employee, categoryCode, status, raisedDate, resolvedDate, againstEmployeeID,
                subject: row.subject.trim(), description: row.description,
                priority: ['Low', 'Medium', 'High', 'Critical'].includes(row.priority) ? row.priority : 'Medium',
                // Same case-insensitive true/yes/1 convention AdminImportDialog.jsx's own
                // GrievanceCategory branch uses for this exact field name.
                isConfidential: ['true', 'yes', '1'].includes(String(row.isConfidential ?? '').trim().toLowerCase()),
                resolutionCode: row.resolutionCode?.trim() || null,
                resolutionNote: row.resolutionNote || '',
            })
        })

        if (errors.length) {
            return res.status(400).json({ success: false, message: `${errors.length} row(s) failed validation — nothing was imported`, errors })
        }

        // ── Write — validation already passed for every row ────────────────────────────
        const { actorID, actorModel } = actorFromReq(req)
        const actorNameSnapshot = await resolveActorName(req)
        const docs = prepared.map(p => {
            const timeline = [{
                at: p.raisedDate, actorID: p.employee._id, actorModel: 'Employee',
                actorNameSnapshot: `${p.employee.firstname || ''} ${p.employee.lastname || ''}`.trim(),
                action: 'raised', toStatus: 'open', note: 'Imported as a historical record',
            }]
            if (p.status !== 'withdrawn') {
                timeline.push({
                    at: p.resolvedDate, actorID, actorModel, actorNameSnapshot,
                    action: 'status_change', fromStatus: 'in_progress', toStatus: p.status,
                    note: 'Imported as a historical record', isInternal: true,
                })
            } else {
                timeline[0].toStatus = 'withdrawn'
            }
            return {
                grievanceNo: p.grievanceNo, organizationID: orgID,
                raisedBy: p.employee._id, raisedByModel: 'Employee', raisedForEmployee: p.employee._id,
                againstEmployee: p.againstEmployeeID, categoryCode: p.categoryCode,
                subject: p.subject, description: p.description, priority: p.priority, isConfidential: p.isConfidential,
                status: p.status, respondDueAt: null, resolveDueAt: null,
                resolvedAt: p.status === 'withdrawn' ? null : p.resolvedDate,
                resolvedBy: p.status === 'withdrawn' ? null : actorID,
                resolvedByModel: p.status === 'withdrawn' ? null : actorModel,
                closedAt: p.status === 'closed' ? p.resolvedDate : null,
                resolutionCode: p.resolutionCode, resolutionNote: p.resolutionNote,
                raisedByNameSnapshot: `${p.employee.firstname || ''} ${p.employee.lastname || ''}`.trim(),
                departmentIDSnapshot: p.employee.department || null,
                createdAt: p.raisedDate, timeline,
            }
        })

        // `insertMany` with `timestamps: true` still honors an explicit `createdAt` in the
        // input document — Mongoose only fills timestamps it wasn't given, never overwrites one.
        const inserted = await Grievance.insertMany(docs, { ordered: true })

        logAction(req, "BULK_IMPORT", "Grievance", null, "Grievance", {}, { rowCount: inserted.length }, `Imported ${inserted.length} historical grievance record(s)`, { organizationID: orgID })

        return res.status(201).json({ success: true, message: `${inserted.length} record(s) imported`, data: { count: inserted.length } })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}
