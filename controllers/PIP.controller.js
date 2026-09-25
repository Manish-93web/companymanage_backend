import { PIP } from '../models/PIP.model.js'
import { Employee } from '../models/Employee.model.js'
import { logAction } from '../utils/logger.js'
import { resolveListOrgIds, isOrgInScope } from '../utils/orgScopeGuard.js'
import { resolveManagedEmployeeIDs } from '../utils/managerTeamScope.js'
import mongoose from 'mongoose'

// Case-insensitive substring search — same escaping convention as SalarySet.controller.js.
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const EMP_SELECT = 'firstname lastname empCode organizationID'

/**
 * May this caller WRITE a PIP for `employeeID`?
 *
 * Two tiers, NOT three — the subject is deliberately excluded. An employee cannot open,
 * edit or close their own improvement plan; the only thing they may do is acknowledge it
 * and add a comment (HandleAcknowledgePIP, which has its own self-check).
 *
 * As everywhere else in this module, the manager branch applies NO org filter: a cross-org
 * or matrix manager's report sits in a sibling company, and scoping to the caller's own
 * subtree would 403 a documented, supported relationship (Docs/CROSS_ORG_MANAGERS.md).
 */
const canManagePIPFor = async (req, employeeID) => {
    if (!employeeID) return false
    const empId = String(employeeID)

    const emp = await Employee.findById(employeeID).select('organizationID').lean()
    if (!emp) return false

    if (req.AdminId || req.HRid) return await isOrgInScope(req, emp.organizationID)

    if (req.EMid) {
        const { allIDs } = await resolveManagedEmployeeIDs(req.EMid)
        return allIDs.includes(empId)
    }
    return false
}

/** May this caller READ it? Adds the subject to the two tiers above. */
const canViewPIPFor = async (req, employeeID) => {
    if (req.EMid && String(req.EMid) === String(employeeID)) return true
    return await canManagePIPFor(req, employeeID)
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
    } catch { /* a missing name is never worth failing a PIP write over */ }
    return ''
}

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

const applyCommonFilters = (query, q) => {
    if (q.status) query.status = q.status
    if (q.outcome) query.outcome = q.outcome
    if (q.cycleId) query.appraisalCycleID = q.cycleId
    if (q.search && q.search.trim()) {
        const re = new RegExp(escapeRegex(q.search.trim()), 'i')
        query.$or = [{ title: re }, { reason: re }]
    }
    // "Ending in the next N days" — the question a manager or HR actually has about a PIP,
    // and the one thing that makes an overdue plan visible before it lapses.
    if (q.endingWithinDays) {
        const days = Math.max(0, parseInt(q.endingWithinDays) || 0)
        const until = new Date()
        until.setDate(until.getDate() + days)
        query.endDate = { $lte: until }
        query.status = query.status || "Active"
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
        PIP.find(query)
            .populate('employeeID', EMP_SELECT)
            .populate('organizationID', 'name')
            .populate('managerID', 'firstname lastname')
            .populate('appraisalCycleID', 'name')
            .sort({ endDate: 1, createdAt: -1 })
            .skip(skip).limit(limit),
        PIP.countDocuments(query),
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

/**
 * GET /my — the caller's own plans.
 * Draft plans are hidden: a plan still being written is not yet a plan, and showing a
 * half-drafted one to the employee it is about is the worst possible way for them to find out.
 */
export const HandleGetMyPIPs = async (req, res) => {
    try {
        if (!requireEmployeeIdentity(req, res)) return

        const query = applyCommonFilters({ employeeID: req.EMid }, req.query)
        // Applied AFTER the common filters so a `?status=Draft` in the query string can
        // never ask its way past the exclusion.
        if (query.status === "Draft") {
            return res.status(200).json({ success: true, data: [], pagination: { total: 0, page: 1, limit: 20, pages: 0 } })
        }
        if (!query.status) query.status = { $ne: "Draft" }
        return await listResponse(res, query, req.query)
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** GET /my-team — plans for the caller's resolved team. */
export const HandleGetTeamPIPs = async (req, res) => {
    try {
        if (!requireEmployeeIdentity(req, res)) return

        const { allIDs } = await resolveManagedEmployeeIDs(req.EMid)
        if (!allIDs.length) {
            return res.status(200).json({ success: true, data: [], pagination: { total: 0, page: 1, limit: 20, pages: 0 } })
        }
        const query = applyCommonFilters({
            employeeID: { $in: allIDs.map(id => new mongoose.Types.ObjectId(id)) },
        }, req.query)
        return await listResponse(res, query, req.query)
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** GET /all — HR/Admin, org-scoped, paginated + searchable. */
export const HandleGetAllPIPs = async (req, res) => {
    try {
        const query = applyCommonFilters({}, req.query)

        const orgIds = await resolveListOrgIds(req, req.query.organizationID)
        if (orgIds !== null) {
            query.organizationID = { $in: orgIds.map(id => new mongoose.Types.ObjectId(id)) }
        }
        if (req.query.employeeId) query.employeeID = req.query.employeeId

        return await listResponse(res, query, req.query)
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** GET /one/:id — subject, their manager, or HR in scope. */
export const HandleGetPIPById = async (req, res) => {
    try {
        const pip = await PIP.findById(req.params.id)
            .populate('employeeID', EMP_SELECT)
            .populate('organizationID', 'name')
            .populate('managerID', 'firstname lastname')
            .populate('appraisalCycleID', 'name periodStart periodEnd')
        if (!pip) return res.status(404).json({ success: false, message: "Improvement plan not found" })

        const subjectID = pip.employeeID?._id || pip.employeeID
        if (!(await canViewPIPFor(req, subjectID)))
            return res.status(403).json({ success: false, message: "You are not authorized to view this plan" })

        // A Draft is not yet a plan — the subject must not see one being written.
        if (pip.status === "Draft" && req.EMid && String(req.EMid) === String(subjectID))
            return res.status(403).json({ success: false, message: "This plan is not active yet" })

        return res.status(200).json({ success: true, data: pip })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  WRITES
// ═══════════════════════════════════════════════════════════════════════════════

/** Shared validation for both the create and update paths. Returns an error string or null. */
const validatePIPBody = ({ startDate, endDate, objectives }) => {
    if (startDate && endDate && new Date(endDate) <= new Date(startDate))
        return "The end date must be after the start date"

    if (objectives !== undefined) {
        if (!Array.isArray(objectives) || objectives.length === 0)
            return "A plan needs at least one objective — a PIP with nothing to achieve cannot be judged met or not"
        for (const [i, o] of objectives.entries()) {
            if (!o?.title?.trim()) return `Objective #${i + 1} needs a title`
            if (o.progress !== undefined && o.progress !== null && o.progress !== "") {
                const pr = Number(o.progress)
                if (isNaN(pr) || pr < 0 || pr > 100) return `Objective #${i + 1}: progress must be between 0 and 100`
            }
        }
    }
    return null
}

/**
 * POST /save — single upsert. `id` present updates, absent creates
 * (feedback_single_upsert_api_not_separate_create_update).
 */
export const HandleSavePIP = async (req, res) => {
    try {
        const {
            id, employeeID, appraisalID, appraisalCycleID, managerID,
            title, reason, startDate, endDate, objectives, status,
            hrRemark,
        } = req.body

        // ── Update ──
        if (id) {
            const existing = await PIP.findById(id)
            if (!existing) return res.status(404).json({ success: false, message: "Improvement plan not found" })

            if (!(await canManagePIPFor(req, existing.employeeID)))
                return res.status(403).json({ success: false, message: "You are not authorized to edit this plan" })

            if (["Completed", "Cancelled"].includes(existing.status))
                return res.status(400).json({ success: false, message: `This plan is already ${existing.status} and can no longer be edited` })

            // Validate against the MERGED result, so an update that changes only the end date
            // is still checked against the start date already stored.
            const err = validatePIPBody({
                startDate: startDate ?? existing.startDate,
                endDate: endDate ?? existing.endDate,
                objectives: objectives === undefined ? undefined : objectives,
            })
            if (err) return res.status(400).json({ success: false, message: err })

            const update = {}
            if (title !== undefined) update.title = title
            if (reason !== undefined) update.reason = reason
            if (startDate !== undefined) update.startDate = new Date(startDate)
            if (endDate !== undefined) update.endDate = new Date(endDate)
            if (objectives !== undefined) update.objectives = objectives
            if (appraisalID !== undefined) update.appraisalID = appraisalID || null
            if (appraisalCycleID !== undefined) update.appraisalCycleID = appraisalCycleID || null
            if (managerID !== undefined) update.managerID = managerID || null
            // HR-only field: a manager must not be able to write HR's own remark.
            if (hrRemark !== undefined && (req.HRid || req.AdminId)) update.hrRemark = hrRemark
            if (status !== undefined) {
                if (!["Draft", "Active"].includes(status))
                    return res.status(400).json({ success: false, message: "Use the close endpoint to complete or cancel a plan" })
                update.status = status
            }

            // $set + runValidators, never .save(): save() revalidates the WHOLE document,
            // which fails on legacy rows predating fields added since
            // (project_save_revalidates_whole_document), and findByIdAndUpdate skips
            // validators entirely unless asked (§5b-i finding #11).
            const updated = await PIP.findByIdAndUpdate(id, { $set: update }, { new: true, runValidators: true })
            logAction(req, "UPDATE", "PIP", id, "PIP", { status: existing.status }, update, `Improvement plan updated`)
            return res.status(200).json({ success: true, message: "Plan updated", data: updated })
        }

        // ── Create ──
        if (!employeeID) return res.status(400).json({ success: false, message: "employeeID is required" })
        if (!startDate || !endDate) return res.status(400).json({ success: false, message: "Start and end dates are required" })

        if (!(await canManagePIPFor(req, employeeID)))
            return res.status(403).json({ success: false, message: "You are not authorized to open a plan for this employee" })

        const err = validatePIPBody({ startDate, endDate, objectives })
        if (err) return res.status(400).json({ success: false, message: err })

        const emp = await Employee.findById(employeeID)
            .select('organizationID reportingManagerIDs matrixManagerIDs')
            .lean()
        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" })

        // One open plan at a time. Two concurrent PIPs for the same person is always a
        // mistake, and makes "did they pass?" unanswerable.
        const open = await PIP.findOne({ employeeID, status: { $in: ["Draft", "Active"] } }).select('_id status').lean()
        if (open)
            return res.status(400).json({ success: false, message: `This employee already has a ${open.status} improvement plan. Close it before opening another.` })

        // Default the owning manager to the employee's own, primary preferred over matrix —
        // the same precedence cycle activation uses when picking a reviewer.
        let resolvedManagerID = managerID || emp.reportingManagerIDs?.[0] || emp.matrixManagerIDs?.[0] || null
        let managerName = ""
        if (resolvedManagerID) {
            const mgr = await Employee.findById(resolvedManagerID).select('firstname lastname').lean()
            if (mgr) managerName = `${mgr.firstname || ''} ${mgr.lastname || ''}`.trim()
            else resolvedManagerID = null
        }

        const actorName = await resolveActorName(req)
        const pip = await PIP.create({
            employeeID,
            organizationID: emp.organizationID,
            managerID: resolvedManagerID,
            managerName,
            appraisalID: appraisalID || null,
            appraisalCycleID: appraisalCycleID || null,
            title: title || "Performance Improvement Plan",
            reason: reason || "",
            startDate: new Date(startDate),
            endDate: new Date(endDate),
            objectives: objectives || [],
            // Opens as a Draft unless explicitly activated, so a half-written plan is never
            // the first the employee hears of it.
            status: status === "Active" ? "Active" : "Draft",
            hrRemark: (req.HRid || req.AdminId) ? (hrRemark || "") : "",
            initiatedBy: req.EMid || req.HRid || req.AdminId || null,
            initiatedByName: actorName,
            initiatedByRole: req.Role || "",
            initiatedByModel: req.HRid ? 'HumanResources' : 'Employee',
        })

        logAction(req, "CREATE", "PIP", pip._id, "PIP", {}, { employeeID, status: pip.status }, `Improvement plan opened`)
        return res.status(201).json({ success: true, message: "Improvement plan created", data: pip })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * POST /check-in — record a review conversation.
 * Body: { pipId, notes, onTrack, date }
 */
export const HandleAddPIPCheckIn = async (req, res) => {
    try {
        const { pipId, notes, onTrack, date } = req.body
        if (!pipId) return res.status(400).json({ success: false, message: "pipId is required" })

        const pip = await PIP.findById(pipId)
        if (!pip) return res.status(404).json({ success: false, message: "Improvement plan not found" })

        if (!(await canManagePIPFor(req, pip.employeeID)))
            return res.status(403).json({ success: false, message: "You are not authorized to add a check-in to this plan" })

        if (pip.status !== "Active")
            return res.status(400).json({ success: false, message: `Check-ins can only be recorded on an Active plan (this one is ${pip.status})` })

        if (!notes || !String(notes).trim())
            return res.status(400).json({ success: false, message: "A check-in needs notes — an empty entry is not evidence of a conversation" })

        const actorName = await resolveActorName(req)
        const updated = await PIP.findByIdAndUpdate(pipId, {
            $push: {
                checkIns: {
                    date: date ? new Date(date) : new Date(),
                    notes,
                    onTrack: onTrack === undefined ? null : !!onTrack,
                    byID: req.EMid || req.HRid || req.AdminId || null,
                    byName: actorName,
                }
            }
        }, { new: true, runValidators: true })

        logAction(req, "UPDATE", "PIP", pipId, "PIP", {}, { checkIn: true }, `Improvement plan check-in recorded`)
        return res.status(200).json({ success: true, message: "Check-in recorded", data: updated })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * POST /update-objective — move one objective's status/progress.
 * Body: { pipId, objectiveIndex, status, progress, remark }
 *
 * Indexed rather than by _id because objectives are edited as a whole array by /save, so a
 * subdocument id is not stable across an edit; the index is what the UI is showing.
 */
export const HandleUpdatePIPObjective = async (req, res) => {
    try {
        const { pipId, objectiveIndex, status, progress, remark } = req.body
        if (!pipId) return res.status(400).json({ success: false, message: "pipId is required" })

        const idx = Number(objectiveIndex)
        if (isNaN(idx) || idx < 0) return res.status(400).json({ success: false, message: "objectiveIndex is required" })

        const pip = await PIP.findById(pipId)
        if (!pip) return res.status(404).json({ success: false, message: "Improvement plan not found" })

        if (!(await canManagePIPFor(req, pip.employeeID)))
            return res.status(403).json({ success: false, message: "You are not authorized to update this plan" })

        if (pip.status !== "Active")
            return res.status(400).json({ success: false, message: `Objectives can only be updated on an Active plan (this one is ${pip.status})` })

        if (idx >= (pip.objectives || []).length)
            return res.status(400).json({ success: false, message: "That objective no longer exists on this plan" })

        const set = {}
        if (status !== undefined) {
            if (!["Not-Started", "In-Progress", "Achieved", "Not-Achieved"].includes(status))
                return res.status(400).json({ success: false, message: "Invalid objective status" })
            set[`objectives.${idx}.status`] = status
        }
        if (progress !== undefined) {
            const pr = Number(progress)
            if (isNaN(pr) || pr < 0 || pr > 100)
                return res.status(400).json({ success: false, message: "Progress must be between 0 and 100" })
            set[`objectives.${idx}.progress`] = pr
        }
        if (remark !== undefined) set[`objectives.${idx}.remark`] = remark || ""

        if (Object.keys(set).length === 0)
            return res.status(400).json({ success: false, message: "Nothing to update" })

        const updated = await PIP.findByIdAndUpdate(pipId, { $set: set }, { new: true, runValidators: true })
        logAction(req, "UPDATE", "PIP", pipId, "PIP", {}, set, `Improvement plan objective updated`)
        return res.status(200).json({ success: true, message: "Objective updated", data: updated })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * POST /acknowledge — the SUBJECT confirms the plan was discussed with them.
 * Body: { pipId, employeeComment }
 *
 * The one write an employee may make on their own plan. Not an approval — a PIP cannot be
 * refused — but a plan the employee never saw is the version that falls apart later.
 */
export const HandleAcknowledgePIP = async (req, res) => {
    try {
        if (!requireEmployeeIdentity(req, res)) return

        const { pipId, employeeComment } = req.body
        if (!pipId) return res.status(400).json({ success: false, message: "pipId is required" })

        const pip = await PIP.findById(pipId)
        if (!pip) return res.status(404).json({ success: false, message: "Improvement plan not found" })

        if (!req.EMid || String(pip.employeeID) !== String(req.EMid))
            return res.status(403).json({ success: false, message: "Only the employee this plan is about can acknowledge it" })

        if (pip.status !== "Active")
            return res.status(400).json({ success: false, message: "This plan is not active" })

        const updated = await PIP.findByIdAndUpdate(pipId, {
            $set: {
                employeeAcknowledged: true,
                acknowledgedAt: new Date(),
                employeeComment: employeeComment || "",
            }
        }, { new: true, runValidators: true })

        logAction(req, "UPDATE", "PIP", pipId, "PIP", { employeeAcknowledged: false }, { employeeAcknowledged: true }, `Employee acknowledged their improvement plan`)
        return res.status(200).json({ success: true, message: "Acknowledged", data: updated })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * POST /close — record the outcome and complete (or cancel) the plan.
 * Body: { pipId, outcome, outcomeRemark, cancel }
 */
export const HandleClosePIP = async (req, res) => {
    try {
        const { pipId, outcome, outcomeRemark, cancel } = req.body
        if (!pipId) return res.status(400).json({ success: false, message: "pipId is required" })

        const pip = await PIP.findById(pipId)
        if (!pip) return res.status(404).json({ success: false, message: "Improvement plan not found" })

        if (!(await canManagePIPFor(req, pip.employeeID)))
            return res.status(403).json({ success: false, message: "You are not authorized to close this plan" })

        if (["Completed", "Cancelled"].includes(pip.status))
            return res.status(400).json({ success: false, message: `This plan is already ${pip.status}` })

        if (cancel) {
            const updated = await PIP.findByIdAndUpdate(pipId, {
                $set: {
                    status: "Cancelled",
                    outcomeRemark: outcomeRemark || "",
                    closedAt: new Date(),
                    closedBy: req.EMid || req.HRid || req.AdminId || null,
                    closedByName: await resolveActorName(req),
                }
            }, { new: true, runValidators: true })
            logAction(req, "UPDATE", "PIP", pipId, "PIP", { status: pip.status }, { status: "Cancelled" }, `Improvement plan cancelled`)
            return res.status(200).json({ success: true, message: "Plan cancelled", data: updated })
        }

        if (!["Successful", "Extended", "Unsuccessful"].includes(outcome))
            return res.status(400).json({ success: false, message: "An outcome of Successful, Extended or Unsuccessful is required to complete a plan" })

        const updated = await PIP.findByIdAndUpdate(pipId, {
            $set: {
                status: "Completed",
                outcome,
                outcomeRemark: outcomeRemark || "",
                closedAt: new Date(),
                closedBy: req.EMid || req.HRid || req.AdminId || null,
                closedByName: await resolveActorName(req),
            }
        }, { new: true, runValidators: true })

        logAction(req, "UPDATE", "PIP", pipId, "PIP", { status: pip.status }, { status: "Completed", outcome }, `Improvement plan closed as ${outcome}`)
        return res.status(200).json({ success: true, message: `Plan closed as ${outcome}`, data: updated })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * DELETE /delete/:id — remove a plan.
 * Draft only: once a plan has been Active, the employee has seen it and it is part of the
 * record. Cancel it instead — that keeps the trail and says why.
 */
export const HandleDeletePIP = async (req, res) => {
    try {
        const pip = await PIP.findById(req.params.id)
        if (!pip) return res.status(404).json({ success: false, message: "Improvement plan not found" })

        if (!(await canManagePIPFor(req, pip.employeeID)))
            return res.status(403).json({ success: false, message: "You are not authorized to delete this plan" })

        if (pip.status !== "Draft")
            return res.status(400).json({ success: false, message: `Only a Draft plan can be deleted. Cancel this ${pip.status} plan instead — that keeps the record of what happened.` })

        await PIP.findByIdAndDelete(req.params.id)
        logAction(req, "DELETE", "PIP", pip._id, "PIP", { title: pip.title, status: pip.status }, {}, `Draft improvement plan deleted`)
        return res.status(200).json({ success: true, message: "Draft plan deleted" })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * GET /reports/summary — counts by status and outcome across the caller's org scope.
 * One muted line on the HR page, not a card strip (feedback_no_stat_cards_on_list_pages).
 */
export const HandlePIPSummary = async (req, res) => {
    try {
        const match = {}
        const orgIds = await resolveListOrgIds(req, req.query.organizationID)
        if (orgIds !== null) {
            match.organizationID = { $in: orgIds.map(id => new mongoose.Types.ObjectId(id)) }
        }

        const soon = new Date()
        soon.setDate(soon.getDate() + 7)

        const [byStatus, byOutcome, endingSoon, unacknowledged] = await Promise.all([
            PIP.aggregate([{ $match: match }, { $group: { _id: "$status", count: { $sum: 1 } } }]),
            PIP.aggregate([{ $match: { ...match, status: "Completed" } }, { $group: { _id: "$outcome", count: { $sum: 1 } } }]),
            PIP.countDocuments({ ...match, status: "Active", endDate: { $lte: soon } }),
            PIP.countDocuments({ ...match, status: "Active", employeeAcknowledged: false }),
        ])

        return res.status(200).json({
            success: true,
            data: {
                byStatus: Object.fromEntries(byStatus.map(r => [r._id, r.count])),
                byOutcome: Object.fromEntries(byOutcome.map(r => [r._id || "—", r.count])),
                endingSoon,
                unacknowledged,
            }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}
