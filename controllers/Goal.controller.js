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
 * May this caller create/edit/delete goals for `employeeID`?
 *
 * Three tiers, checked in order:
 *   1. Self       — an employee always owns their own goals.
 *   2. HR / Admin — anyone inside their org scope (isOrgInScope handles Admin's
 *                   "no req.ORGID, cross-tenant by design" case).
 *   3. Manager    — their resolved team only (never hand-roll a reportingManagerIDs
 *                   query — API_ARCHITECTURE.md §5 Shape D).
 *
 * Deliberately checked in the handler rather than as route middleware: this one endpoint
 * legitimately serves all three caller classes, exactly like the Appraisal module's own
 * mixed-audience routes (`/reports/employee-history`, `/revision-history/:employeeId`).
 */
const canManageGoalsFor = async (req, employeeID) => {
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

/** Actor identity for audit fields — mirrors AppraisalTemplate.controller.js's shape. */
const actorFields = (req) => ({
    createdBy: req.HRid || req.EMid || req.AdminId || null,
    createdByModel: req.HRid ? 'HumanResources' : 'Employee',
    createdByRole: req.Role || ""
})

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
    } catch { /* a missing name is never worth failing a goal write over */ }
    return ''
}

/** Shared list filters applied on top of whichever audience scope the caller has. */
const applyCommonFilters = (query, q) => {
    if (q.cycleId) query.appraisalCycleID = q.cycleId
    if (q.status) query.status = q.status
    if (q.category) query.category = q.category
    if (q.search && q.search.trim()) {
        const re = new RegExp(escapeRegex(q.search.trim()), 'i')
        query.$or = [{ title: re }, { description: re }]
    }
    return query
}

const paginate = (q) => {
    const page = Math.max(1, parseInt(q.page) || 1)
    const limit = Math.max(1, Math.min(200, parseInt(q.limit) || 20))
    return { page, limit, skip: (page - 1) * limit }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  EMPLOYEE
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * GET /my — the caller's own goals.
 * Query: cycleId, status, category, search, page, limit
 */
export const HandleGetMyGoals = async (req, res) => {
    try {
        // PRE-EXISTING LEAK, fixed 2026-09-03 alongside the identical one in PIP's /my.
        // VerifyEmployeeToken admits any validly-signed token — including an HR or Admin
        // one — and simply leaves req.EMid undefined for those. Mongoose then silently
        // DROPS `employeeID: undefined` from the filter (verified:
        // `find({employeeID: undefined}).getFilter()` returns `{}`), so this handler was
        // returning EVERY goal in EVERY organization to any HR/Admin token that called it.
        // A self-scoped read has to assert identity; it cannot rely on the filter.
        if (!req.EMid) {
            return res.status(403).json({
                success: false,
                message: "This is an employee-only view — sign in as an employee to use it",
            })
        }
        const query = applyCommonFilters({ employeeID: req.EMid }, req.query)
        const { page, limit, skip } = paginate(req.query)

        const [goals, total] = await Promise.all([
            Goal.find(query)
                .populate('appraisalCycleID', 'name periodStart periodEnd status')
                .populate('parentGoalID', 'title')
                .sort({ dueDate: 1, createdAt: -1 })
                .skip(skip).limit(limit),
            Goal.countDocuments(query),
        ])

        return res.status(200).json({
            success: true,
            data: goals,
            pagination: { total, page, limit, pages: Math.ceil(total / limit) },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  MANAGER
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * GET /my-team — goals of the caller's resolved team (reporting + matrix + team entity
 * + host-manager deputations, via resolveManagedEmployeeIDs).
 * Query: employeeId (narrow to one report), cycleId, status, category, search, page, limit
 */
export const HandleGetMyTeamGoals = async (req, res) => {
    try {
        const { allIDs } = await resolveManagedEmployeeIDs(req.EMid)
        if (allIDs.length === 0) {
            return res.status(200).json({
                success: true, data: [],
                pagination: { total: 0, page: 1, limit: 20, pages: 0 },
            })
        }

        let scopeIDs = allIDs
        // Narrowing to a single report must stay INSIDE the team — a filter never widens.
        if (req.query.employeeId) {
            if (!allIDs.includes(String(req.query.employeeId))) {
                return res.status(403).json({ success: false, message: "That employee is not in your team" })
            }
            scopeIDs = [String(req.query.employeeId)]
        }

        const query = applyCommonFilters(
            { employeeID: { $in: scopeIDs.map(id => new mongoose.Types.ObjectId(id)) } },
            req.query
        )
        const { page, limit, skip } = paginate(req.query)

        const [goals, total] = await Promise.all([
            Goal.find(query)
                .populate('employeeID', EMP_SELECT)
                .populate('appraisalCycleID', 'name periodStart periodEnd status')
                .populate('parentGoalID', 'title')
                .sort({ dueDate: 1, createdAt: -1 })
                .skip(skip).limit(limit),
            Goal.countDocuments(query),
        ])

        return res.status(200).json({
            success: true,
            data: goals,
            pagination: { total, page, limit, pages: Math.ceil(total / limit) },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  HR / ADMIN
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * GET /all — every goal in the caller's org scope.
 * Query: organizationID, employeeId, cycleId, status, category, search, page, limit
 */
export const HandleGetAllGoals = async (req, res) => {
    try {
        const query = applyCommonFilters({}, req.query)

        const orgIds = await resolveListOrgIds(req, req.query.organizationID)
        if (orgIds !== null) {
            query.organizationID = { $in: orgIds.map(id => new mongoose.Types.ObjectId(id)) }
        }
        if (req.query.employeeId) query.employeeID = req.query.employeeId

        const { page, limit, skip } = paginate(req.query)

        const [goals, total] = await Promise.all([
            Goal.find(query)
                .populate('employeeID', EMP_SELECT)
                .populate('organizationID', 'name')
                .populate('appraisalCycleID', 'name periodStart periodEnd status')
                .populate('parentGoalID', 'title')
                .sort({ dueDate: 1, createdAt: -1 })
                .skip(skip).limit(limit),
            Goal.countDocuments(query),
        ])

        return res.status(200).json({
            success: true,
            data: goals,
            pagination: { total, page, limit, pages: Math.ceil(total / limit) },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** GET /one/:id — single goal, subject to the same three-tier access check as writes. */
export const HandleGetGoalById = async (req, res) => {
    try {
        const goal = await Goal.findById(req.params.id)
            .populate('employeeID', EMP_SELECT)
            .populate('appraisalCycleID', 'name periodStart periodEnd status')
            .populate('parentGoalID', 'title')
        if (!goal) return res.status(404).json({ success: false, message: "Goal not found" })

        const subjectID = goal.employeeID?._id || goal.employeeID
        if (!(await canManageGoalsFor(req, subjectID)))
            return res.status(403).json({ success: false, message: "You are not authorized to view this goal" })

        return res.status(200).json({ success: true, data: goal })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  WRITES
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * POST /save — single upsert. `body.id` present → update, absent → create.
 * Body: { id?, employeeID, title, description, category, weightage, measurementType,
 *         targetValue, currentValue, unit, progress, startDate, dueDate, status,
 *         maxScore, appraisalCycleID, parentGoalID }
 */
export const HandleSaveGoal = async (req, res) => {
    try {
        const {
            id, employeeID, title, description, category, weightage, measurementType,
            targetValue, currentValue, unit, progress, startDate, dueDate, status,
            maxScore, appraisalCycleID, parentGoalID
        } = req.body

        // ─── Update ───
        if (id) {
            const goal = await Goal.findById(id)
            if (!goal) return res.status(404).json({ success: false, message: "Goal not found" })
            if (!(await canManageGoalsFor(req, goal.employeeID)))
                return res.status(403).json({ success: false, message: "You are not authorized to edit this goal" })
            // NOTE: deliberately NO guardOrgScope() here. canManageGoalsFor() is the
            // authoritative check and already applies isOrgInScope() on its HR/Admin branch —
            // the branch that actually needs tenant isolation. Adding the generic org guard on
            // top would 403 a legitimate CROSS-ORG or MATRIX manager: their req.ORGID is their
            // own company, the goal's organizationID is the report's, and a sibling org is not
            // in their own subtree. Cross-org reporting is supported by design
            // (Docs/CROSS_ORG_MANAGERS.md; matrix managers are always tree-wide), and
            // HandleGetMyTeamAppraisals already omits an org filter for exactly this reason.

            const oldData = goal.toObject()
            const set = {}
            if (title !== undefined)           set.title = String(title).trim()
            if (description !== undefined)     set.description = description
            if (category !== undefined)        set.category = category
            if (weightage !== undefined)       set.weightage = Number(weightage) || 0
            if (measurementType !== undefined) set.measurementType = measurementType
            if (targetValue !== undefined)     set.targetValue = Number(targetValue) || 0
            if (currentValue !== undefined)    set.currentValue = Number(currentValue) || 0
            if (unit !== undefined)            set.unit = unit
            if (progress !== undefined)        set.progress = Math.max(0, Math.min(100, Number(progress) || 0))
            if (startDate !== undefined)       set.startDate = startDate || null
            if (dueDate !== undefined)         set.dueDate = dueDate || null
            if (status !== undefined)          set.status = status
            if (maxScore !== undefined)        set.maxScore = Math.max(1, Number(maxScore) || 5)
            if (appraisalCycleID !== undefined) set.appraisalCycleID = appraisalCycleID || null
            if (parentGoalID !== undefined)    set.parentGoalID = parentGoalID || null

            if (set.title === "") return res.status(400).json({ success: false, message: "Goal title is required" })
            // Explicit range checks so the caller gets a readable message rather than a raw
            // Mongoose ValidationError string from runValidators below.
            if (set.weightage !== undefined && (set.weightage < 0 || set.weightage > 100))
                return res.status(400).json({ success: false, message: "Weightage must be between 0 and 100" })
            if (set.targetValue !== undefined && set.targetValue < 0)
                return res.status(400).json({ success: false, message: "Target value cannot be negative" })
            if (set.currentValue !== undefined && set.currentValue < 0)
                return res.status(400).json({ success: false, message: "Current value cannot be negative" })
            // Compare against whatever the OTHER end will be after this update, not just the
            // values in the body — editing only the due date must still be checked against
            // the goal's stored start date.
            const nextStart = set.startDate !== undefined ? set.startDate : goal.startDate
            const nextDue   = set.dueDate   !== undefined ? set.dueDate   : goal.dueDate
            if (nextStart && nextDue && new Date(nextDue) < new Date(nextStart))
                return res.status(400).json({ success: false, message: "Due date cannot be before the start date" })
            // A goal cannot be its own parent — the cascade view would recurse forever.
            if (set.parentGoalID && String(set.parentGoalID) === String(id))
                return res.status(400).json({ success: false, message: "A goal cannot be its own parent goal" })

            // $set, never doc.save() — save() revalidates the whole document, which would
            // reject legacy rows that predate a later schema tightening.
            const updated = await Goal.findByIdAndUpdate(id, { $set: set }, { new: true, runValidators: true })
            logAction(req, "UPDATE", "Goal", id, "Goal", oldData, set, `Goal "${updated.title}" updated`)
            return res.status(200).json({ success: true, message: "Goal updated", data: updated })
        }

        // ─── Create ───
        // Default the subject to the caller when they didn't name one (employee writing
        // their own goal), so the common self-service case needs no employeeID in the body.
        const subjectID = employeeID || req.EMid
        if (!subjectID) return res.status(400).json({ success: false, message: "employeeID is required" })
        if (!title || !String(title).trim())
            return res.status(400).json({ success: false, message: "Goal title is required" })
        if (!(await canManageGoalsFor(req, subjectID)))
            return res.status(403).json({ success: false, message: "You are not authorized to create goals for this employee" })

        if (weightage !== undefined && (Number(weightage) < 0 || Number(weightage) > 100))
            return res.status(400).json({ success: false, message: "Weightage must be between 0 and 100" })
        if (Number(targetValue) < 0 || Number(currentValue) < 0)
            return res.status(400).json({ success: false, message: "Target and current values cannot be negative" })
        if (startDate && dueDate && new Date(dueDate) < new Date(startDate))
            return res.status(400).json({ success: false, message: "Due date cannot be before the start date" })

        // organizationID comes from the employee record, never the request body — a
        // client-supplied org id here would be a cross-tenant write (API_ARCHITECTURE.md §12.6).
        const emp = await Employee.findById(subjectID).select('organizationID').lean()
        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" })

        const goal = await Goal.create({
            employeeID: subjectID,
            organizationID: emp.organizationID,
            appraisalCycleID: appraisalCycleID || null,
            parentGoalID: parentGoalID || null,
            title: String(title).trim(),
            description: description || "",
            category: category || "Individual",
            weightage: weightage !== undefined ? Number(weightage) || 0 : 10,
            measurementType: measurementType || "Percentage",
            targetValue: Number(targetValue) || 0,
            currentValue: Number(currentValue) || 0,
            unit: unit || "",
            progress: Math.max(0, Math.min(100, Number(progress) || 0)),
            startDate: startDate || null,
            dueDate: dueDate || null,
            status: status || "Not-Started",
            maxScore: Math.max(1, Number(maxScore) || 5),
            ...actorFields(req),
            createdByName: await resolveActorName(req),
        })

        logAction(req, "CREATE", "Goal", goal._id, "Goal", {}, goal.toObject(), `Goal "${goal.title}" created`)
        return res.status(200).json({ success: true, message: "Goal created", data: goal })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * POST /check-in — log a progress update against a goal.
 * Body: { goalId, progress, currentValue, note }
 *
 * Appends to `checkIns[]` AND moves the goal's own progress/status forward, so the list
 * view never has to derive "where is this now" from the log.
 */
export const HandleAddGoalCheckIn = async (req, res) => {
    try {
        const { goalId, progress, currentValue, note } = req.body
        if (!goalId) return res.status(400).json({ success: false, message: "goalId is required" })

        const goal = await Goal.findById(goalId)
        if (!goal) return res.status(404).json({ success: false, message: "Goal not found" })
        if (!(await canManageGoalsFor(req, goal.employeeID)))
            return res.status(403).json({ success: false, message: "You are not authorized to update this goal" })
        // NOTE: deliberately NO guardOrgScope() here. canManageGoalsFor() is the
        // authoritative check and already applies isOrgInScope() on its HR/Admin branch —
        // the branch that actually needs tenant isolation. Adding the generic org guard on
        // top would 403 a legitimate CROSS-ORG or MATRIX manager: their req.ORGID is their
        // own company, the goal's organizationID is the report's, and a sibling org is not
        // in their own subtree. Cross-org reporting is supported by design
        // (Docs/CROSS_ORG_MANAGERS.md; matrix managers are always tree-wide), and
        // HandleGetMyTeamAppraisals already omits an org filter for exactly this reason.

        const newProgress = progress !== undefined
            ? Math.max(0, Math.min(100, Number(progress) || 0))
            : goal.progress
        const newCurrent = currentValue !== undefined ? Number(currentValue) || 0 : goal.currentValue

        const checkIn = {
            date: new Date(),
            progress: newProgress,
            currentValue: newCurrent,
            note: note || "",
            byID: req.EMid || req.HRid || req.AdminId || null,
            byName: await resolveActorName(req),
            byRole: req.Role || ""
        }

        // Cancelled is a deliberate end-state — a check-in must not silently revive it.
        let nextStatus = goal.status
        if (goal.status !== "Cancelled") {
            if (newProgress >= 100) nextStatus = "Completed"
            else if (newProgress > 0) nextStatus = "In-Progress"
        }

        const updated = await Goal.findByIdAndUpdate(goalId, {
            $push: { checkIns: checkIn },
            $set: { progress: newProgress, currentValue: newCurrent, status: nextStatus }
        }, { new: true })

        logAction(req, "UPDATE", "Goal", goalId, "Goal",
            { progress: goal.progress, status: goal.status },
            { progress: newProgress, status: nextStatus },
            `Goal check-in: "${goal.title}" at ${newProgress}%`)
        return res.status(200).json({ success: true, message: "Progress updated", data: updated })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * POST /score — manager/HR rates a goal, or the employee self-rates it.
 * Body: { goalId, selfScore?, selfRemark?, managerScore?, managerRemark? }
 *
 * Kept separate from /save because the two have different authorization shapes:
 * anyone who owns the goal may edit its definition, but only the manager/HR side may
 * write managerScore, and only the subject may write selfScore.
 */
export const HandleScoreGoal = async (req, res) => {
    try {
        const { goalId, selfScore, selfRemark, managerScore, managerRemark } = req.body
        if (!goalId) return res.status(400).json({ success: false, message: "goalId is required" })

        const goal = await Goal.findById(goalId)
        if (!goal) return res.status(404).json({ success: false, message: "Goal not found" })
        if (!(await canManageGoalsFor(req, goal.employeeID)))
            return res.status(403).json({ success: false, message: "You are not authorized to score this goal" })
        // NOTE: deliberately NO guardOrgScope() here. canManageGoalsFor() is the
        // authoritative check and already applies isOrgInScope() on its HR/Admin branch —
        // the branch that actually needs tenant isolation. Adding the generic org guard on
        // top would 403 a legitimate CROSS-ORG or MATRIX manager: their req.ORGID is their
        // own company, the goal's organizationID is the report's, and a sibling org is not
        // in their own subtree. Cross-org reporting is supported by design
        // (Docs/CROSS_ORG_MANAGERS.md; matrix managers are always tree-wide), and
        // HandleGetMyTeamAppraisals already omits an org filter for exactly this reason.

        const isSubject = req.EMid && String(req.EMid) === String(goal.employeeID)
        const set = {}

        if (selfScore !== undefined || selfRemark !== undefined) {
            if (!isSubject)
                return res.status(403).json({ success: false, message: "Only the employee can write their own self-score" })
            if (selfScore !== undefined) {
                const s = Number(selfScore)
                if (isNaN(s) || s < 0 || s > goal.maxScore)
                    return res.status(400).json({ success: false, message: `Self score must be between 0 and ${goal.maxScore}` })
                set.selfScore = s
            }
            if (selfRemark !== undefined) set.selfRemark = selfRemark || ""
        }

        if (managerScore !== undefined || managerRemark !== undefined) {
            if (isSubject)
                return res.status(403).json({ success: false, message: "You cannot write the manager score on your own goal" })
            if (managerScore !== undefined) {
                const s = Number(managerScore)
                if (isNaN(s) || s < 0 || s > goal.maxScore)
                    return res.status(400).json({ success: false, message: `Manager score must be between 0 and ${goal.maxScore}` })
                set.managerScore = s
            }
            if (managerRemark !== undefined) set.managerRemark = managerRemark || ""
        }

        if (Object.keys(set).length === 0)
            return res.status(400).json({ success: false, message: "Nothing to score" })

        const updated = await Goal.findByIdAndUpdate(goalId, { $set: set }, { new: true, runValidators: true })
        logAction(req, "UPDATE", "Goal", goalId, "Goal", {}, set, `Goal "${goal.title}" scored`)
        return res.status(200).json({ success: true, message: "Goal scored", data: updated })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** DELETE /delete/:id */
export const HandleDeleteGoal = async (req, res) => {
    try {
        const goal = await Goal.findById(req.params.id)
        if (!goal) return res.status(404).json({ success: false, message: "Goal not found" })
        if (!(await canManageGoalsFor(req, goal.employeeID)))
            return res.status(403).json({ success: false, message: "You are not authorized to delete this goal" })
        // NOTE: deliberately NO guardOrgScope() here. canManageGoalsFor() is the
        // authoritative check and already applies isOrgInScope() on its HR/Admin branch —
        // the branch that actually needs tenant isolation. Adding the generic org guard on
        // top would 403 a legitimate CROSS-ORG or MATRIX manager: their req.ORGID is their
        // own company, the goal's organizationID is the report's, and a sibling org is not
        // in their own subtree. Cross-org reporting is supported by design
        // (Docs/CROSS_ORG_MANAGERS.md; matrix managers are always tree-wide), and
        // HandleGetMyTeamAppraisals already omits an org filter for exactly this reason.

        // A goal already snapshotted into a submitted appraisal must not vanish from under
        // it. The snapshot itself is immutable (Appraisal.goalScores), so history is safe
        // either way — but deleting the live row would break the cascade of any child goal.
        const childCount = await Goal.countDocuments({ parentGoalID: goal._id })
        if (childCount > 0)
            return res.status(400).json({ success: false, message: `Cannot delete. ${childCount} goal(s) cascade from this one. Reassign or delete those first.` })

        await Goal.findByIdAndDelete(goal._id)
        logAction(req, "DELETE", "Goal", goal._id, "Goal", goal.toObject(), {}, `Goal "${goal.title}" deleted`)
        return res.status(200).json({ success: true, message: "Goal deleted" })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  REPORT
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * GET /reports/progress-summary — goal completion roll-up for a cycle / org.
 * Query: organizationID, cycleId
 *
 * Answers the one question HR actually asks of a goals module ("is anyone tracking
 * these, and who is behind"), without becoming a second reports suite.
 */
export const HandleGoalProgressSummary = async (req, res) => {
    try {
        const match = {}
        const orgIds = await resolveListOrgIds(req, req.query.organizationID)
        if (orgIds !== null) {
            match.organizationID = { $in: orgIds.map(id => new mongoose.Types.ObjectId(id)) }
        }
        if (req.query.cycleId) match.appraisalCycleID = new mongoose.Types.ObjectId(req.query.cycleId)

        const now = new Date()
        const [byStatus, overall, overdue] = await Promise.all([
            Goal.aggregate([
                { $match: match },
                { $group: { _id: "$status", count: { $sum: 1 }, avgProgress: { $avg: "$progress" } } },
            ]),
            Goal.aggregate([
                { $match: match },
                { $group: {
                    _id: null,
                    totalGoals: { $sum: 1 },
                    avgProgress: { $avg: "$progress" },
                    employees: { $addToSet: "$employeeID" },
                } },
            ]),
            Goal.countDocuments({
                ...match,
                dueDate: { $ne: null, $lt: now },
                status: { $nin: ["Completed", "Cancelled"] },
            }),
        ])

        const o = overall[0] || {}
        return res.status(200).json({
            success: true,
            data: {
                totalGoals: o.totalGoals || 0,
                employeesWithGoals: (o.employees || []).length,
                avgProgress: o.avgProgress ? parseFloat(o.avgProgress.toFixed(2)) : 0,
                overdueGoals: overdue,
                byStatus: byStatus.map(s => ({
                    status: s._id,
                    count: s.count,
                    avgProgress: s.avgProgress ? parseFloat(s.avgProgress.toFixed(2)) : 0,
                })),
            },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * GET /for-cycle/:cycleId — the caller's own goals attached to one cycle, in the exact
 * shape the self-assessment screen scores them in. Used by MyAppraisalPage's Goals tab.
 */
export const HandleGetMyGoalsForCycle = async (req, res) => {
    try {
        const { cycleId } = req.params
        const cycle = await AppraisalCycle.findById(cycleId).select('periodStart periodEnd').lean()
        if (!cycle) return res.status(404).json({ success: false, message: "Cycle not found" })

        // Goals explicitly tagged to this cycle, plus untagged goals whose due date falls
        // inside the cycle's performance period — an employee who wrote a goal before the
        // cycle existed should still see it offered for scoring.
        const goals = await Goal.find({
            employeeID: req.EMid,
            status: { $ne: "Cancelled" },
            $or: [
                { appraisalCycleID: cycleId },
                { appraisalCycleID: null, dueDate: { $gte: cycle.periodStart, $lte: cycle.periodEnd } },
            ],
        }).sort({ dueDate: 1, createdAt: -1 })

        return res.status(200).json({ success: true, data: goals })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}
