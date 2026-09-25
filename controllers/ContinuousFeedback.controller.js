import { ContinuousFeedback } from '../models/ContinuousFeedback.model.js'
import { Goal } from '../models/Goal.model.js'
import { Employee } from '../models/Employee.model.js'
import { AppraisalCycle } from '../models/AppraisalCycle.model.js'
import { logAction } from '../utils/logger.js'
import { resolveListOrgIds, isOrgInScope } from '../utils/orgScopeGuard.js'
import { resolveManagedEmployeeIDs } from '../utils/managerTeamScope.js'
import mongoose from 'mongoose'

// Case-insensitive substring search — same escaping convention as SalarySet.controller.js.
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const EMP_SELECT = 'firstname lastname empCode organizationID'

/**
 * Visibility contract — deliberately strict, and the same everywhere in this file:
 *
 *   Private → the AUTHOR only. Not the subject, not the subject's manager, not HR.
 *             This is the "manager's own running notes" case; if HR could read it,
 *             nobody would ever use it honestly.
 *   Shared  → the author, the subject, the subject's managers, and HR/Admin in scope.
 *
 * Every list handler ORs `{ authorID: <caller> }` on top of its audience filter so a
 * caller always sees their own notes regardless of visibility.
 */
const callerId = (req) => req.EMid || req.HRid || req.AdminId || null

const withOwnNotes = (audienceFilter, req) => {
    const me = callerId(req)
    if (!me) return audienceFilter
    return { $or: [audienceFilter, { authorID: new mongoose.Types.ObjectId(String(me)) }] }
}

/**
 * Which appraisal cycle's performance period contains `date` for this org?
 *
 * This is the auto-stamp that makes a note written in month 3 show up in month 12's
 * review with no HR action. When periods overlap (a quarterly cycle inside an annual
 * one), the one that STARTED most recently wins — that is the narrower, more specific
 * period. Returns null when no cycle covers the date, which is normal and fine: the note
 * still exists, it just isn't attached to a review.
 */
const resolveCycleForDate = async (organizationID, date) => {
    if (!organizationID || !date) return null
    const cycle = await AppraisalCycle.findOne({
        organizationID,
        periodStart: { $lte: date },
        periodEnd: { $gte: date },
    }).sort({ periodStart: -1 }).select('_id').lean()
    return cycle?._id || null
}

/** May this caller WRITE a note about `employeeID`? Same three tiers as Goal.controller. */
const canWriteAbout = async (req, employeeID) => {
    if (!employeeID) return false
    const empId = String(employeeID)

    if (req.EMid && String(req.EMid) === empId) return true

    const emp = await Employee.findById(employeeID).select('organizationID').lean()
    if (!emp) return false

    if (req.AdminId || req.HRid) return await isOrgInScope(req, emp.organizationID)

    if (req.EMid) {
        const { allIDs } = await resolveManagedEmployeeIDs(req.EMid)
        return allIDs.includes(empId)
    }
    return false
}

const applyCommonFilters = (query, q) => {
    if (q.type) query.type = q.type
    if (q.cycleId) query.appraisalCycleID = q.cycleId
    if (q.goalId) query.goalID = q.goalId
    if (q.sentiment) query.sentiment = q.sentiment
    if (q.from || q.to) {
        query.meetingDate = {}
        if (q.from) query.meetingDate.$gte = new Date(q.from)
        if (q.to) query.meetingDate.$lte = new Date(q.to)
    }
    if (q.search && q.search.trim()) {
        const re = new RegExp(escapeRegex(q.search.trim()), 'i')
        query.$and = [...(query.$and || []), { $or: [{ title: re }, { content: re }, { agenda: re }] }]
    }
    return query
}

const paginate = (q) => {
    const page = Math.max(1, parseInt(q.page) || 1)
    const limit = Math.max(1, Math.min(200, parseInt(q.limit) || 20))
    return { page, limit, skip: (page - 1) * limit }
}

const listResponse = async (res, query, q) => {
    const { page, limit, skip } = paginate(q)
    const [rows, total] = await Promise.all([
        ContinuousFeedback.find(query)
            .populate('employeeID', EMP_SELECT)
            .populate('goalID', 'title progress')
            .populate('appraisalCycleID', 'name')
            .sort({ meetingDate: -1, createdAt: -1 })
            .skip(skip).limit(limit),
        ContinuousFeedback.countDocuments(query),
    ])
    return res.status(200).json({
        success: true,
        data: rows,
        pagination: { total, page, limit, pages: Math.ceil(total / limit) },
    })
}

// ═══════════════════════════════════════════════════════════════════════════════
//  READS
// ═══════════════════════════════════════════════════════════════════════════════

/** GET /my — notes ABOUT the caller (Shared only) plus anything they authored. */
export const HandleGetMyFeedback = async (req, res) => {
    try {
        const base = applyCommonFilters({}, req.query)
        const query = {
            ...base,
            $and: [
                ...(base.$and || []),
                withOwnNotes({ employeeID: new mongoose.Types.ObjectId(String(req.EMid)), visibility: 'Shared' }, req),
            ],
        }
        return await listResponse(res, query, req.query)
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** GET /given — notes the caller wrote, about anyone. */
export const HandleGetGivenFeedback = async (req, res) => {
    try {
        const me = callerId(req)
        if (!me) return res.status(400).json({ success: false, message: "Unable to resolve the current user" })
        const query = applyCommonFilters({ authorID: new mongoose.Types.ObjectId(String(me)) }, req.query)
        return await listResponse(res, query, req.query)
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** GET /my-team — Shared notes about the caller's resolved team, plus their own notes. */
export const HandleGetMyTeamFeedback = async (req, res) => {
    try {
        const { allIDs } = await resolveManagedEmployeeIDs(req.EMid)
        if (allIDs.length === 0) {
            return res.status(200).json({ success: true, data: [], pagination: { total: 0, page: 1, limit: 20, pages: 0 } })
        }

        let scopeIDs = allIDs
        if (req.query.employeeId) {
            if (!allIDs.includes(String(req.query.employeeId)))
                return res.status(403).json({ success: false, message: "That employee is not in your team" })
            scopeIDs = [String(req.query.employeeId)]
        }

        const base = applyCommonFilters({}, req.query)
        const query = {
            ...base,
            $and: [
                ...(base.$and || []),
                withOwnNotes({
                    employeeID: { $in: scopeIDs.map(id => new mongoose.Types.ObjectId(id)) },
                    visibility: 'Shared',
                }, req),
            ],
        }
        return await listResponse(res, query, req.query)
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** GET /all — HR/Admin: Shared notes across their org scope (+ their own). */
export const HandleGetAllFeedback = async (req, res) => {
    try {
        const base = applyCommonFilters({}, req.query)

        const audience = { visibility: 'Shared' }
        const orgIds = await resolveListOrgIds(req, req.query.organizationID)
        if (orgIds !== null) {
            audience.organizationID = { $in: orgIds.map(id => new mongoose.Types.ObjectId(id)) }
        }
        if (req.query.employeeId) audience.employeeID = req.query.employeeId

        const query = {
            ...base,
            $and: [...(base.$and || []), withOwnNotes(audience, req)],
        }
        return await listResponse(res, query, req.query)
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * GET /for-appraisal — the roll-up shown on an appraisal screen: every Shared note about
 * one employee inside one cycle, plus a small tally so the reviewer sees the shape of the
 * year at a glance instead of scrolling.
 * Query: employeeId (defaults to caller), cycleId (required)
 */
export const HandleGetFeedbackForAppraisal = async (req, res) => {
    try {
        const { cycleId } = req.query
        if (!cycleId) return res.status(400).json({ success: false, message: "cycleId is required" })

        const employeeId = req.query.employeeId || req.EMid
        if (!employeeId) return res.status(400).json({ success: false, message: "employeeId is required" })

        // Reading someone else's roll-up needs the same authority as writing about them.
        const isSelf = req.EMid && String(req.EMid) === String(employeeId)
        if (!isSelf && !(await canWriteAbout(req, employeeId)))
            return res.status(403).json({ success: false, message: "You are not authorized to view this employee's feedback" })

        const cycle = await AppraisalCycle.findById(cycleId).select('periodStart periodEnd').lean()
        if (!cycle) return res.status(404).json({ success: false, message: "Cycle not found" })

        // Match on the stamped cycle OR the date window, so notes written before this
        // cycle existed (and therefore stamped null) still roll up into it.
        const rows = await ContinuousFeedback.find({
            employeeID: employeeId,
            visibility: 'Shared',
            $or: [
                { appraisalCycleID: cycleId },
                { appraisalCycleID: null, meetingDate: { $gte: cycle.periodStart, $lte: cycle.periodEnd } },
            ],
        })
            .populate('goalID', 'title progress')
            .sort({ meetingDate: -1 })
            .lean()

        const summary = {
            total: rows.length,
            oneOnOnes: rows.filter(r => r.type === 'OneOnOne').length,
            feedback: rows.filter(r => r.type === 'Feedback').length,
            praise: rows.filter(r => r.type === 'Feedback' && r.sentiment === 'Praise').length,
            constructive: rows.filter(r => r.type === 'Feedback' && r.sentiment === 'Constructive').length,
            openActionItems: rows.reduce(
                (n, r) => n + (r.actionItems || []).filter(a => !a.completed).length, 0),
        }

        return res.status(200).json({ success: true, data: rows, summary })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** GET /one/:id — author, subject (if Shared), the subject's manager, or HR in scope. */
export const HandleGetFeedbackById = async (req, res) => {
    try {
        const row = await ContinuousFeedback.findById(req.params.id)
            .populate('employeeID', EMP_SELECT)
            .populate('goalID', 'title progress')
            .populate('appraisalCycleID', 'name')
        if (!row) return res.status(404).json({ success: false, message: "Note not found" })

        const me = callerId(req)
        const isAuthor = me && String(row.authorID) === String(me)
        if (!isAuthor) {
            if (row.visibility === 'Private')
                return res.status(403).json({ success: false, message: "This note is private to its author" })
            const subjectID = row.employeeID?._id || row.employeeID
            const isSubject = req.EMid && String(req.EMid) === String(subjectID)
            if (!isSubject && !(await canWriteAbout(req, subjectID)))
                return res.status(403).json({ success: false, message: "You are not authorized to view this note" })
        }

        return res.status(200).json({ success: true, data: row })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  WRITES
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * POST /save — single upsert. `body.id` present → update, absent → create.
 * Body: { id?, type, employeeID, goalID, title, content, sentiment, visibility,
 *         meetingDate, agenda, actionItems }
 *
 * Only the AUTHOR may edit a note. HR can read Shared notes but must not rewrite
 * someone else's words — that would make the whole record untrustworthy as evidence in
 * a review.
 */
export const HandleSaveFeedback = async (req, res) => {
    try {
        const {
            id, type, employeeID, goalID, title, content, sentiment,
            visibility, meetingDate, agenda, actionItems
        } = req.body

        // ─── Update ───
        if (id) {
            const row = await ContinuousFeedback.findById(id)
            if (!row) return res.status(404).json({ success: false, message: "Note not found" })

            const me = callerId(req)
            if (!me || String(row.authorID) !== String(me))
                return res.status(403).json({ success: false, message: "Only the author can edit this note" })
            // NOTE: deliberately NO guardOrgScope() here — see the same note in
            // Goal.controller.js. Authorship is a strictly stronger check than org scope, and
            // the generic guard would 403 a cross-org/matrix manager acting on a note they
            // themselves wrote about a report in a sibling company.

            const oldData = row.toObject()
            const set = {}
            if (title !== undefined)       set.title = String(title).trim()
            if (content !== undefined)     set.content = content
            // Coerced exactly as on create. Taking `visibility` raw here would let a typo
            // store a value no read filter matches, hiding the note from everyone but its
            // author with no error raised anywhere.
            if (sentiment !== undefined)
                set.sentiment = ["Praise", "Constructive", "Neutral"].includes(sentiment) ? sentiment : "Neutral"
            if (visibility !== undefined)
                set.visibility = visibility === "Private" ? "Private" : "Shared"
            if (agenda !== undefined)      set.agenda = agenda
            if (goalID !== undefined) {
                if (goalID) {
                    const g = await Goal.findById(goalID).select('employeeID').lean()
                    if (!g || String(g.employeeID) !== String(row.employeeID))
                        return res.status(400).json({ success: false, message: "That goal does not belong to this employee" })
                }
                set.goalID = goalID || null
            }
            if (Array.isArray(actionItems)) set.actionItems = normalizeActionItems(actionItems)
            if (meetingDate !== undefined) {
                set.meetingDate = meetingDate ? new Date(meetingDate) : new Date()
                // The date moved, so the cycle it belongs to may have moved with it.
                set.appraisalCycleID = await resolveCycleForDate(row.organizationID, set.meetingDate)
            }

            const updated = await ContinuousFeedback.findByIdAndUpdate(id, { $set: set }, { new: true, runValidators: true })
            logAction(req, "UPDATE", "ContinuousFeedback", id, "ContinuousFeedback", oldData, set, `${updated.type} note updated`)
            return res.status(200).json({ success: true, message: "Note updated", data: updated })
        }

        // ─── Create ───
        const subjectID = employeeID || req.EMid
        if (!subjectID) return res.status(400).json({ success: false, message: "employeeID is required" })
        if (!content || !String(content).trim())
            return res.status(400).json({ success: false, message: "Note content is required" })
        if (!(await canWriteAbout(req, subjectID)))
            return res.status(403).json({ success: false, message: "You are not authorized to write feedback for this employee" })

        // org comes from the employee record, never the body (cross-tenant write guard).
        const emp = await Employee.findById(subjectID).select('organizationID').lean()
        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" })

        // A goal link must point at a goal that actually belongs to the subject, or the
        // note would surface under an unrelated employee's goal.
        if (goalID) {
            const goal = await Goal.findById(goalID).select('employeeID').lean()
            if (!goal || String(goal.employeeID) !== String(subjectID))
                return res.status(400).json({ success: false, message: "That goal does not belong to this employee" })
        }

        const when = meetingDate ? new Date(meetingDate) : new Date()

        const row = await ContinuousFeedback.create({
            type: type === 'OneOnOne' ? 'OneOnOne' : 'Feedback',
            employeeID: subjectID,
            organizationID: emp.organizationID,
            authorID: callerId(req),
            authorName: await resolveActorName(req),
            authorRole: req.Role || "",
            authorModel: req.HRid ? 'HumanResources' : 'Employee',
            appraisalCycleID: await resolveCycleForDate(emp.organizationID, when),
            goalID: goalID || null,
            title: title ? String(title).trim() : "",
            content: String(content).trim(),
            sentiment: sentiment || "Neutral",
            visibility: visibility === 'Private' ? 'Private' : 'Shared',
            meetingDate: when,
            agenda: agenda || "",
            actionItems: normalizeActionItems(actionItems),
        })

        logAction(req, "CREATE", "ContinuousFeedback", row._id, "ContinuousFeedback", {}, row.toObject(), `${row.type} note recorded`)
        return res.status(200).json({ success: true, message: "Note saved", data: row })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

const normalizeActionItems = (items) => {
    if (!Array.isArray(items)) return []
    return items
        .filter(a => a && String(a.text || '').trim())
        .map(a => ({
            text: String(a.text).trim(),
            dueDate: a.dueDate ? new Date(a.dueDate) : null,
            completed: !!a.completed,
            completedAt: a.completed ? (a.completedAt ? new Date(a.completedAt) : new Date()) : null,
        }))
}

const resolveActorName = async (req) => {
    try {
        if (req.EMid) {
            const e = await Employee.findById(req.EMid).select('firstname lastname').lean()
            if (e) return `${e.firstname || ''} ${e.lastname || ''}`.trim()
        }
        if (req.HRid) {
            const { HumanResources } = await import('../models/HR.model.js')
            const hr = await HumanResources.findById(req.HRid).select('firstname lastname').lean()
            if (hr) return `${hr.firstname || ''} ${hr.lastname || ''}`.trim()
        }
        if (req.AdminId) {
            const { Admin } = await import('../models/Admin.model.js')
            const a = await Admin.findById(req.AdminId).select('firstname lastname').lean()
            if (a) return `${a.firstname || ''} ${a.lastname || ''}`.trim()
        }
    } catch { /* a missing name is never worth failing a note over */ }
    return ''
}

/**
 * POST /toggle-action-item — tick/untick one 1:1 action item.
 * Body: { feedbackId, index, completed }
 *
 * Open to the author AND the subject: an action item is usually the employee's to close,
 * and making them ask their manager to tick it is exactly the friction that kills 1:1s.
 */
export const HandleToggleActionItem = async (req, res) => {
    try {
        const { feedbackId, index, completed } = req.body
        if (!feedbackId) return res.status(400).json({ success: false, message: "feedbackId is required" })
        const i = parseInt(index)
        if (isNaN(i) || i < 0) return res.status(400).json({ success: false, message: "A valid action item index is required" })

        const row = await ContinuousFeedback.findById(feedbackId)
        if (!row) return res.status(404).json({ success: false, message: "Note not found" })
        if (i >= (row.actionItems || []).length)
            return res.status(400).json({ success: false, message: "Action item not found" })

        const me = callerId(req)
        const isAuthor = me && String(row.authorID) === String(me)
        const isSubject = req.EMid && String(req.EMid) === String(row.employeeID)
        if (!isAuthor && !isSubject)
            return res.status(403).json({ success: false, message: "Only the author or the employee can update this action item" })
        // NOTE: deliberately NO guardOrgScope() here — see the same note in
        // Goal.controller.js. Authorship is a strictly stronger check than org scope, and
        // the generic guard would 403 a cross-org/matrix manager acting on a note they
        // themselves wrote about a report in a sibling company.

        const done = !!completed
        const updated = await ContinuousFeedback.findByIdAndUpdate(feedbackId, {
            $set: {
                [`actionItems.${i}.completed`]: done,
                [`actionItems.${i}.completedAt`]: done ? new Date() : null,
            }
        }, { new: true })

        return res.status(200).json({ success: true, message: done ? "Action item completed" : "Action item reopened", data: updated })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** DELETE /delete/:id — author only, same reasoning as edit. */
export const HandleDeleteFeedback = async (req, res) => {
    try {
        const row = await ContinuousFeedback.findById(req.params.id)
        if (!row) return res.status(404).json({ success: false, message: "Note not found" })

        const me = callerId(req)
        if (!me || String(row.authorID) !== String(me))
            return res.status(403).json({ success: false, message: "Only the author can delete this note" })
        // NOTE: deliberately NO guardOrgScope() here — see the same note in
        // Goal.controller.js. Authorship is a strictly stronger check than org scope, and
        // the generic guard would 403 a cross-org/matrix manager acting on a note they
        // themselves wrote about a report in a sibling company.

        await ContinuousFeedback.findByIdAndDelete(row._id)
        logAction(req, "DELETE", "ContinuousFeedback", row._id, "ContinuousFeedback", row.toObject(), {}, `${row.type} note deleted`)
        return res.status(200).json({ success: true, message: "Note deleted" })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}
