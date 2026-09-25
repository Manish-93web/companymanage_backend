import { Kudos } from '../models/Kudos.model.js'
import { Employee } from '../models/Employee.model.js'
import { logAction } from '../utils/logger.js'
import { resolveListOrgIds } from '../utils/orgScopeGuard.js'
import mongoose from 'mongoose'

// Case-insensitive substring search — same escaping convention as SalarySet.controller.js.
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const EMP_SELECT = 'firstname lastname empCode'

const REACTION_TYPES = ["clap", "celebrate", "heart", "strong", "star"]

/**
 * The wall an employee can see: their OWN organization only.
 *
 * Deliberately not the manager/org-tree scope used elsewhere in this module. A recognition
 * wall is a social space, and a parent-company employee seeing every subsidiary's in-jokes
 * (or vice versa) is not the feature. HR's own list endpoint uses the normal org scope,
 * because moderating does need reach across the tree.
 */
const employeeWallOrg = (req) => req.ORGID

/**
 * Guard for the self-scoped ("/my", "/given", "/my-pending") handlers.
 *
 * VerifyEmployeeToken admits ANY validly-signed token, including an HR or Admin one — it
 * simply leaves req.EMid undefined for those. That matters more than it looks: Mongoose
 * silently DROPS an `undefined` value from a query filter, so `{ employeeID: req.EMid }`
 * degrades into an unfiltered find and returns every row in every organization.
 *
 * Verified, not assumed: `Model.find({ employeeID: undefined }).getFilter()` returns `{}`.
 *
 * So every self-scoped read must assert identity explicitly rather than relying on the
 * filter to be restrictive.
 */
const requireEmployeeIdentity = (req, res) => {
    if (req.EMid) return true
    res.status(403).json({
        success: false,
        message: "This is an employee-only view — sign in as an employee to use it",
    })
    return false
}

const paginate = (q) => {
    const page = Math.max(1, parseInt(q.page) || 1)
    const limit = Math.max(1, Math.min(100, parseInt(q.limit) || 20))
    return { page, limit, skip: (page - 1) * limit }
}

const applyCommonFilters = (query, q) => {
    if (q.value) query.value = q.value
    if (q.fromId) query.fromID = q.fromId
    if (q.toId) query.toIDs = q.toId
    if (q.from || q.to) {
        query.createdAt = {}
        if (q.from) query.createdAt.$gte = new Date(q.from)
        if (q.to) query.createdAt.$lte = new Date(q.to)
    }
    if (q.search && q.search.trim()) {
        const re = new RegExp(escapeRegex(q.search.trim()), 'i')
        query.$or = [{ message: re }, { fromName: re }, { toNames: re }, { value: re }]
    }
    return query
}

const listResponse = async (res, query, q) => {
    const { page, limit, skip } = paginate(q)
    const [rows, total] = await Promise.all([
        Kudos.find(query)
            .populate('fromID', EMP_SELECT)
            .populate('toIDs', EMP_SELECT)
            .populate('organizationID', 'name')
            .sort({ createdAt: -1 })
            .skip(skip).limit(limit),
        Kudos.countDocuments(query),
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

/** GET /wall — the organization's recognition feed. Hidden posts are excluded. */
export const HandleGetKudosWall = async (req, res) => {
    try {
        const orgID = employeeWallOrg(req)
        if (!orgID) return res.status(400).json({ success: false, message: "No organization context" })

        const query = applyCommonFilters({ organizationID: orgID, hidden: { $ne: true } }, req.query)
        return await listResponse(res, query, req.query)
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** GET /my — kudos the caller RECEIVED. */
export const HandleGetMyKudos = async (req, res) => {
    try {
        if (!requireEmployeeIdentity(req, res)) return

        const query = applyCommonFilters({
            toIDs: new mongoose.Types.ObjectId(String(req.EMid)),
            hidden: { $ne: true },
        }, req.query)
        return await listResponse(res, query, req.query)
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** GET /given — kudos the caller GAVE. Includes their own hidden posts, so a moderated
 *  post does not simply vanish for its author with no explanation. */
export const HandleGetGivenKudos = async (req, res) => {
    try {
        if (!requireEmployeeIdentity(req, res)) return

        const query = applyCommonFilters({ fromID: new mongoose.Types.ObjectId(String(req.EMid)) }, req.query)
        return await listResponse(res, query, req.query)
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * GET /values — the distinct company values already used in this org.
 *
 * This is what replaces a hardcoded value list AND a per-org configuration screen: the
 * vocabulary is whatever people have actually used, offered back as suggestions.
 */
export const HandleGetKudosValues = async (req, res) => {
    try {
        const orgID = employeeWallOrg(req)
        if (!orgID) return res.status(200).json({ success: true, data: [] })

        const values = await Kudos.distinct('value', {
            organizationID: orgID,
            value: { $nin: ["", null] },
        })
        return res.status(200).json({ success: true, data: values.sort((a, b) => a.localeCompare(b)) })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** GET /all — HR/Admin, across their org scope, INCLUDING hidden posts (for moderation). */
export const HandleGetAllKudos = async (req, res) => {
    try {
        const query = applyCommonFilters({}, req.query)
        const orgIds = await resolveListOrgIds(req, req.query.organizationID)
        if (orgIds !== null) {
            query.organizationID = { $in: orgIds.map(id => new mongoose.Types.ObjectId(id)) }
        }
        if (req.query.hidden === 'true') query.hidden = true
        else if (req.query.hidden === 'false') query.hidden = { $ne: true }

        return await listResponse(res, query, req.query)
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * GET /reports/summary — who is being recognised, who is giving, and for what.
 *
 * Includes `neverRecognised` on purpose: the useful signal from a recognition wall is not
 * the leaderboard, it is who the wall has never mentioned.
 */
export const HandleKudosSummary = async (req, res) => {
    try {
        const match = { hidden: { $ne: true } }
        const orgIds = await resolveListOrgIds(req, req.query.organizationID)
        if (orgIds !== null) {
            match.organizationID = { $in: orgIds.map(id => new mongoose.Types.ObjectId(id)) }
        }
        if (req.query.from || req.query.to) {
            match.createdAt = {}
            if (req.query.from) match.createdAt.$gte = new Date(req.query.from)
            if (req.query.to) match.createdAt.$lte = new Date(req.query.to)
        }

        const [topReceivers, topGivers, byValue, total] = await Promise.all([
            Kudos.aggregate([
                { $match: match },
                { $unwind: "$toIDs" },
                { $group: { _id: "$toIDs", count: { $sum: 1 } } },
                { $sort: { count: -1 } },
                { $limit: 10 },
                { $lookup: { from: "employees", localField: "_id", foreignField: "_id", as: "emp" } },
                { $unwind: { path: "$emp", preserveNullAndEmptyArrays: true } },
                {
                    $project: {
                        count: 1,
                        empCode: "$emp.empCode",
                        name: { $trim: { input: { $concat: [{ $ifNull: ["$emp.firstname", ""] }, " ", { $ifNull: ["$emp.lastname", ""] }] } } },
                    }
                },
            ]),
            Kudos.aggregate([
                { $match: match },
                { $group: { _id: "$fromID", count: { $sum: 1 }, name: { $first: "$fromName" } } },
                { $sort: { count: -1 } },
                { $limit: 10 },
            ]),
            Kudos.aggregate([
                { $match: { ...match, value: { $nin: ["", null] } } },
                { $group: { _id: "$value", count: { $sum: 1 } } },
                { $sort: { count: -1 } },
                { $limit: 15 },
            ]),
            Kudos.countDocuments(match),
        ])

        // Active employees in scope who have never received one. The point of the report.
        const empMatch = { status: "Active" }
        if (match.organizationID) empMatch.organizationID = match.organizationID
        const [activeCount, recognisedIds] = await Promise.all([
            Employee.countDocuments(empMatch),
            Kudos.distinct('toIDs', match),
        ])

        return res.status(200).json({
            success: true,
            data: {
                total,
                topReceivers,
                topGivers: topGivers.map(g => ({ _id: g._id, name: g.name || "", count: g.count })),
                byValue,
                activeEmployees: activeCount,
                recognisedEmployees: recognisedIds.length,
                neverRecognised: Math.max(0, activeCount - recognisedIds.length),
            }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  WRITES
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * POST /save — give kudos, or edit your own.
 * Body: { id?, toIDs: [employeeId], message, value }
 */
export const HandleSaveKudos = async (req, res) => {
    try {
        if (!requireEmployeeIdentity(req, res)) return

        const { id, toIDs, message, value } = req.body

        if (!message || !String(message).trim())
            return res.status(400).json({ success: false, message: "Say what they did — an empty kudos is not recognition" })
        if (String(message).length > 2000)
            return res.status(400).json({ success: false, message: "Keep it under 2000 characters" })

        // ── Edit (author only) ──
        if (id) {
            const existing = await Kudos.findById(id)
            if (!existing) return res.status(404).json({ success: false, message: "Kudos not found" })
            if (String(existing.fromID) !== String(req.EMid))
                return res.status(403).json({ success: false, message: "You can only edit kudos you gave" })
            if (existing.hidden)
                return res.status(400).json({ success: false, message: "This post was hidden by HR and cannot be edited" })

            // Recipients are deliberately NOT editable. Changing who a kudos was for after
            // people have reacted to it rewrites what they endorsed.
            const updated = await Kudos.findByIdAndUpdate(id, {
                $set: { message: String(message).trim(), value: (value || "").trim() }
            }, { new: true, runValidators: true })

            logAction(req, "UPDATE", "Kudos", id, "Kudos", {}, { edited: true }, `Kudos edited`)
            return res.status(200).json({ success: true, message: "Kudos updated", data: updated })
        }

        // ── Create ──
        if (!Array.isArray(toIDs) || toIDs.length === 0)
            return res.status(400).json({ success: false, message: "Choose at least one person to recognise" })
        if (toIDs.length > 20)
            return res.status(400).json({ success: false, message: "Recognise at most 20 people in one post" })
        if (toIDs.some(t => String(t) === String(req.EMid)))
            return res.status(400).json({ success: false, message: "You cannot give kudos to yourself" })
        if (new Set(toIDs.map(String)).size !== toIDs.length)
            return res.status(400).json({ success: false, message: "The same person is listed twice" })

        const orgID = req.ORGID
        if (!orgID) return res.status(400).json({ success: false, message: "No organization context" })

        // Recipients must be real, active, and in the same organization — the wall is
        // per-org, so a post naming someone nobody there can see would be unreadable.
        const recipients = await Employee.find({
            _id: { $in: toIDs },
            organizationID: orgID,
            status: "Active",
        }).select('firstname lastname').lean()

        if (recipients.length !== toIDs.length)
            return res.status(400).json({ success: false, message: "One or more of the people you picked is not an active employee in your organization" })

        const author = await Employee.findById(req.EMid).select('firstname lastname').lean()

        const kudos = await Kudos.create({
            organizationID: orgID,
            fromID: req.EMid,
            fromName: author ? `${author.firstname || ''} ${author.lastname || ''}`.trim() : "",
            toIDs: recipients.map(r => r._id),
            toNames: recipients.map(r => `${r.firstname || ''} ${r.lastname || ''}`.trim()),
            message: String(message).trim(),
            value: (value || "").trim(),
        })

        logAction(req, "CREATE", "Kudos", kudos._id, "Kudos", {}, { recipients: recipients.length }, `Kudos given`)
        return res.status(201).json({ success: true, message: "Kudos posted", data: kudos })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * POST /react — toggle a reaction.
 * Body: { kudosId, type }
 *
 * Toggling, not adding: reacting again with the same type removes it, and reacting with a
 * different type replaces the previous one. One person, at most one reaction.
 */
export const HandleReactToKudos = async (req, res) => {
    try {
        if (!requireEmployeeIdentity(req, res)) return

        const { kudosId, type } = req.body
        if (!kudosId) return res.status(400).json({ success: false, message: "kudosId is required" })
        if (!REACTION_TYPES.includes(type))
            return res.status(400).json({ success: false, message: "Unknown reaction" })

        const kudos = await Kudos.findById(kudosId)
        if (!kudos) return res.status(404).json({ success: false, message: "Kudos not found" })
        if (kudos.hidden) return res.status(400).json({ success: false, message: "This post is hidden" })

        // Same-org check: the wall is per-org, so a reaction from outside it should not
        // reach a post its author's colleagues cannot see the reactor on.
        if (String(kudos.organizationID) !== String(req.ORGID))
            return res.status(403).json({ success: false, message: "This post is not on your organization's wall" })

        const me = String(req.EMid)
        const existing = (kudos.reactions || []).find(r => String(r.employeeID) === me)

        if (existing && existing.type === type) {
            await Kudos.findByIdAndUpdate(kudosId, { $pull: { reactions: { employeeID: req.EMid } } })
            return res.status(200).json({ success: true, message: "Reaction removed", removed: true })
        }

        // Replace rather than append — $pull then $push, so switching reaction type cannot
        // leave two rows for the same person.
        if (existing) {
            await Kudos.findByIdAndUpdate(kudosId, { $pull: { reactions: { employeeID: req.EMid } } })
        }
        const updated = await Kudos.findByIdAndUpdate(kudosId, {
            $push: { reactions: { employeeID: req.EMid, type, at: new Date() } }
        }, { new: true, runValidators: true })

        return res.status(200).json({ success: true, message: "Reacted", data: updated })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * DELETE /delete/:id — the AUTHOR removes their own post.
 * HR does not delete here; they hide (see /moderate), which keeps the record.
 */
export const HandleDeleteKudos = async (req, res) => {
    try {
        if (!requireEmployeeIdentity(req, res)) return

        const kudos = await Kudos.findById(req.params.id)
        if (!kudos) return res.status(404).json({ success: false, message: "Kudos not found" })

        if (String(kudos.fromID) !== String(req.EMid))
            return res.status(403).json({ success: false, message: "You can only delete kudos you gave" })

        await Kudos.findByIdAndDelete(req.params.id)
        logAction(req, "DELETE", "Kudos", kudos._id, "Kudos", { message: kudos.message }, {}, `Kudos deleted by its author`)
        return res.status(200).json({ success: true, message: "Kudos removed" })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * POST /moderate — HR hides or restores a post.
 * Body: { kudosId, hidden, reason }
 *
 * Hide rather than delete: a moderation decision that erases the evidence of itself is not
 * auditable, and the author is shown their own hidden post with the reason via /given.
 */
export const HandleModerateKudos = async (req, res) => {
    try {
        const { kudosId, hidden, reason } = req.body
        if (!kudosId) return res.status(400).json({ success: false, message: "kudosId is required" })

        const kudos = await Kudos.findById(kudosId)
        if (!kudos) return res.status(404).json({ success: false, message: "Kudos not found" })

        const { isOrgInScope } = await import('../utils/orgScopeGuard.js')
        if (!(await isOrgInScope(req, kudos.organizationID)))
            return res.status(403).json({ success: false, message: "This post is outside your organization scope" })

        const hide = hidden !== false
        if (hide && !String(reason || "").trim())
            return res.status(400).json({ success: false, message: "Give a reason — the author is shown it" })

        let actorName = ""
        try {
            if (req.HRid) {
                const { HumanResources } = await import('../models/HR.model.js')
                const hr = await HumanResources.findById(req.HRid).select('firstname lastname').lean()
                if (hr) actorName = `${hr.firstname || ''} ${hr.lastname || ''}`.trim()
            } else if (req.AdminId) {
                const { Admin } = await import('../models/Admin.model.js')
                const a = await Admin.findById(req.AdminId).select('firstname lastname').lean()
                if (a) actorName = `${a.firstname || ''} ${a.lastname || ''}`.trim()
            }
        } catch { /* a missing name is not worth failing moderation over */ }

        const updated = await Kudos.findByIdAndUpdate(kudosId, {
            $set: {
                hidden: hide,
                hiddenReason: hide ? String(reason).trim() : "",
                hiddenBy: hide ? (req.HRid || req.AdminId || null) : null,
                hiddenByName: hide ? actorName : "",
                hiddenAt: hide ? new Date() : null,
            }
        }, { new: true, runValidators: true })

        logAction(req, "UPDATE", "Kudos", kudosId, "Kudos", { hidden: kudos.hidden }, { hidden: hide }, hide ? `Kudos hidden` : `Kudos restored`)
        return res.status(200).json({ success: true, message: hide ? "Post hidden" : "Post restored", data: updated })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}
