import { Appraisal } from '../models/Appraisal.model.js'
import { AppraisalCycle } from '../models/AppraisalCycle.model.js'
import { AppraisalTemplate } from '../models/AppraisalTemplate.model.js'
import { Goal } from '../models/Goal.model.js'
import { PeerReview } from '../models/PeerReview.model.js'
import { Employee } from '../models/Employee.model.js'
import { Salary } from '../models/Salary.model.js'
import { SalaryRevision } from '../models/SalaryRevision.model.js'
import { logAction, logSalaryAction } from '../utils/logger.js'
import { resolveScopedOrgIds, resolveListOrgIds } from '../utils/orgScopeGuard.js'
import { clampWeight, computeWeightedScore, blendWeightedHalves, nineBoxCell, NINE_BOX_LABELS } from '../utils/appraisalScoring.js'
import mongoose from 'mongoose'

// Case-insensitive substring search — same escaping convention as SalarySet.controller.js.
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Returns org IDs visible to the requester:
 * - Admin: all (no filter) → returns null
 * - HR/Manager: own org + all descendants (parent can see children)
 */
const getVisibleOrgIds = async (req) => {
    if (req.Role === "Admin") return null   // Admin sees everything
    // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
    return [...(await resolveScopedOrgIds(req))].map(id => new mongoose.Types.ObjectId(id))
}

/**
 * The approving user's display name, for the appraisal record and the increment letter.
 *
 * Lazy-imported so this file does not take a load-time dependency on two more models for a
 * name lookup, and never throws: a name that cannot be resolved is worth an empty string,
 * never a failed appraisal approval.
 */
const resolveApproverName = async (req) => {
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
    } catch { /* a missing name must never fail an approval */ }
    return ''
}

// SECURITY — approve/bulk-approve never compared the acting HR's own identity to the
// appraisal's employeeID. Since this platform supports linking an HR login to its own
// Employee record (HRAccountEndPoints.LINK_EMPLOYEE), an HR-HR/HR-Admin/HR-Manager user who
// is also enrolled in a live appraisal cycle could approve their OWN appraisal once their
// manager pushes it to HR-Pending, immediately materializing their own salary increment as
// an already-Approved SalaryRevision — no second sign-off anywhere in the chain. The
// Manager-review stage can't be self-targeted (its own query filters on reportingManagerID),
// but nothing blocked the HR stage until now.
const isSelfApproval = async (req, appraisalEmployeeID) => {
    if (!req.HRid || !appraisalEmployeeID) return false
    const { HumanResources } = await import('../models/HR.model.js')
    const hr = await HumanResources.findById(req.HRid).select('linkedEmployeeID').lean()
    return !!hr?.linkedEmployeeID && hr.linkedEmployeeID.toString() === appraisalEmployeeID.toString()
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

/**
 * Blend the two halves of a rating: template KPI criteria and per-employee goals.
 *
 *   final = kpiHalf × (100 − goalWeightage)%  +  goalHalf × goalWeightage%
 *
 * goalWeightage 0 (the default on every template) short-circuits to the KPI half, so all
 * pre-Phase-B data and every template that hasn't opted in scores exactly as before.
 *
 * Kept as the two-half entry point used by selfRatingScore / managerRatingScore, which
 * have no peer component by definition — a peer's rating is neither the employee's own
 * view nor the manager's. Peer input enters only at finalRatingScore.
 */
const blendScores = (kpiHalf, goalHalf, goalWeightage) => {
    const gw = clampWeight(goalWeightage)
    return blendWeightedHalves([
        { value: kpiHalf,  weight: 100 - gw },
        { value: goalHalf, weight: gw },
    ])
}

/** Weighted score across BOTH halves for one score field ('selfScore' | 'managerScore'). */
const combineWeightedScore = (kpiScores, goalScores, goalWeightage, scoreField) => blendScores(
    computeWeightedScore(kpiScores || [], scoreField),
    computeWeightedScore(goalScores || [], scoreField),
    goalWeightage
)

/**
 * Lookup increment rule by final score from template.incrementRules.
 */
const lookupIncrementRule = (incrementRules, finalScore) => {
    if (!incrementRules || finalScore === null) return null
    return incrementRules.find(r => finalScore >= r.minScore && finalScore <= r.maxScore) || null
}

/**
 * Resolve an appraisal's final rating score from its kpiScores.
 * Priority: explicit override → HR-adjusted KPI score → manager score.
 * Shared by HandleApproveAppraisal (real approval) and HandleGetAppraisalById's
 * increment preview (read-only) so the two can never drift apart.
 */
const resolveFinalRatingScore = (
    kpiScores, overrideFinalScore, goalScores = [], goalWeightage = 0,
    peerScores = [], peerWeightage = 0
) => {
    if (overrideFinalScore !== undefined && overrideFinalScore !== null) {
        return parseFloat(overrideFinalScore)
    }
    const hasHrAdjusted = (kpiScores || []).some(k => k.hrAdjustedScore !== null)

    // Each half falls back to its own manager score INDEPENDENTLY. Resolving the fallback
    // across the blended result instead would mean an HR adjustment on one KPI silently
    // dropped the goal half out of the weighting entirely.
    const kpiHalf = hasHrAdjusted
        ? (computeWeightedScore(kpiScores || [], 'hrAdjustedScore') ?? computeWeightedScore(kpiScores || [], 'managerScore'))
        : computeWeightedScore(kpiScores || [], 'managerScore')
    const goalHalf = computeWeightedScore(goalScores || [], 'hrAdjustedScore')
        ?? computeWeightedScore(goalScores || [], 'managerScore')
    // The peer half has no self/manager pair — `peerScore` is already the mean across
    // every submitted reviewer, aggregated by recomputePeerAggregate().
    const peerHalf = computeWeightedScore(peerScores || [], 'hrAdjustedScore')
        ?? computeWeightedScore(peerScores || [], 'peerScore')

    // The KPI half takes whatever weight the other two haven't claimed, so peerWeightage 0
    // (every pre-§5c template) leaves the KPI/goal split exactly as it was.
    const gw = clampWeight(goalWeightage)
    const pw = clampWeight(peerWeightage)
    return blendWeightedHalves([
        { value: kpiHalf,  weight: Math.max(0, 100 - gw - pw) },
        { value: goalHalf, weight: gw },
        { value: peerHalf, weight: pw },
    ])
}

/**
 * Bulk-approve's final score.
 *
 * Same three-half blend as resolveFinalRatingScore, but computed off the manager's raw
 * numbers only: a bulk run has no per-row HR input, so per-KPI hrAdjustedScore is
 * deliberately ignored. That is long-standing behaviour and is kept as-is.
 *
 * Peer input is NOT an HR adjustment, so it IS included — without it the same appraisal
 * would score differently depending on whether HR clicked Approve or Bulk Approve.
 */
const resolveBulkRatingScore = (appraisal) => {
    const gw = clampWeight(appraisal.goalWeightage)
    const pw = clampWeight(appraisal.peerReviewConfig?.weightage)
    return blendWeightedHalves([
        { value: computeWeightedScore(appraisal.kpiScores || [], 'managerScore'),  weight: Math.max(0, 100 - gw - pw) },
        { value: computeWeightedScore(appraisal.goalScores || [], 'managerScore'), weight: gw },
        { value: computeWeightedScore(appraisal.peerScores || [], 'peerScore'),    weight: pw },
    ])
}

/**
 * Build `Appraisal.goalScores[]` from the employee's LIVE Goal rows.
 *
 * Runs at self-assessment time rather than at cycle activation because goals are commonly
 * written after the cycle opens — snapshotting at activation would freeze an empty list.
 * Re-running it on a re-edit picks up goals added since, while preserving anything already
 * scored on the existing snapshot.
 *
 * Returns null when the template opted out (goalWeightage 0), meaning "don't touch
 * goalScores at all" — which is every pre-Phase-B appraisal.
 *
 * @throws when a submitted self score is out of range (caught by the handler's try/catch,
 *         same convention as the kpiScores range check directly below it).
 */
const buildGoalScoresSnapshot = async (appraisal, cycle, submitted = []) => {
    if (!(Number(appraisal.goalWeightage) > 0)) return null

    // Goals tagged to this cycle, plus untagged goals due inside its performance period —
    // the same matching rule the employee's own Goals tab uses, so what they saw offered
    // for scoring is exactly what gets scored.
    const or = [{ appraisalCycleID: appraisal.appraisalCycleID }]
    if (cycle?.periodStart && cycle?.periodEnd) {
        or.push({ appraisalCycleID: null, dueDate: { $gte: cycle.periodStart, $lte: cycle.periodEnd } })
    }
    const goals = await Goal.find({
        employeeID: appraisal.employeeID,
        status: { $ne: 'Cancelled' },
        $or: or,
    }).lean()

    const existingByGoal = new Map(
        (appraisal.goalScores || []).map(g => [String(g.goalID), (g.toObject ? g.toObject() : g)])
    )
    const submittedRows = Array.isArray(submitted) ? submitted : []

    return goals.map(g => {
        const prev = existingByGoal.get(String(g._id)) || {}
        const sub = submittedRows.find(s => String(s.goalID) === String(g._id))
        const maxScore = g.maxScore || 5

        let selfScore = sub?.selfScore !== undefined && sub.selfScore !== null
            ? Number(sub.selfScore)
            : (prev.selfScore ?? g.selfScore ?? null)
        if (selfScore !== null && (isNaN(selfScore) || selfScore < 0 || selfScore > maxScore))
            throw new Error(`Score for goal "${g.title}" must be between 0 and ${maxScore}`)

        return {
            goalID: g._id,
            criteriaName: g.title,
            description: g.description || "",
            weightage: g.weightage || 0,
            maxScore,
            progress: g.progress || 0,
            selfScore,
            selfRemark: sub?.selfRemark !== undefined ? (sub.selfRemark || "") : (prev.selfRemark || g.selfRemark || ""),
            managerScore: prev.managerScore ?? g.managerScore ?? null,
            managerRemark: prev.managerRemark || g.managerRemark || "",
            hrAdjustedScore: prev.hrAdjustedScore ?? null,
        }
    })
}

/**
 * Sync AppraisalCycle counters after appraisal status changes.
 */
const syncCycleCounters = async (cycleId) => {
    const [selfPending, managerPending, hrPending, approved, rejected] = await Promise.all([
        Appraisal.countDocuments({ appraisalCycleID: cycleId, status: "Self-Pending" }),
        Appraisal.countDocuments({ appraisalCycleID: cycleId, status: "Manager-Pending" }),
        Appraisal.countDocuments({ appraisalCycleID: cycleId, status: "HR-Pending" }),
        Appraisal.countDocuments({ appraisalCycleID: cycleId, status: "Approved" }),
        Appraisal.countDocuments({ appraisalCycleID: cycleId, status: "Rejected" })
    ])
    await AppraisalCycle.findByIdAndUpdate(cycleId, {
        selfPendingCount: selfPending,
        managerPendingCount: managerPending,
        hrPendingCount: hrPending,
        approvedCount: approved,
        rejectedCount: rejected
    })
    // Auto-complete cycle if all are done
    const total = selfPending + managerPending + hrPending + approved + rejected
    if (total > 0 && selfPending === 0 && managerPending === 0 && hrPending === 0) {
        const cycle = await AppraisalCycle.findById(cycleId)
        if (cycle && cycle.status === "Active") {
            await AppraisalCycle.findByIdAndUpdate(cycleId, {
                status: "Completed",
                completedAt: new Date()
            })
        }
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  EMPLOYEE ACTIONS
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * GET /my — Employee views their own appraisal for a given cycle
 * Query: cycleId
 */
export const HandleGetMyAppraisal = async (req, res) => {
    try {
        const employeeID = req.EMid
        const { cycleId } = req.query

        const query = { employeeID, organizationID: req.ORGID }
        if (cycleId) query.appraisalCycleID = cycleId

        const appraisals = await Appraisal.find(query)
            .populate('appraisalCycleID', 'name periodType periodStart periodEnd selfAssessmentDeadline managerReviewDeadline effectiveFrom status')
            .sort({ createdAt: -1 })

        return res.status(200).json({ success: true, data: appraisals })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * POST /submit-self — Employee submits self-assessment
 * Body: { appraisalId, kpiScores: [{criteriaName, selfScore, selfRemark}],
 *         goalScores: [{goalID, selfScore, selfRemark}], overallRemark, achievements,
 *         challenges, goals }
 *
 * NOTE the two similarly-named body fields: `goals` is the long-standing free-text
 * "goals for next period" narrative on selfAssessment; `goalScores` is the Phase B
 * per-goal rating array. They are unrelated.
 */
export const HandleSubmitSelfAssessment = async (req, res) => {
    try {
        const employeeID = req.EMid
        const { appraisalId, kpiScores, goalScores, overallRemark, achievements, challenges, goals } = req.body

        if (!appraisalId) return res.status(400).json({ success: false, message: "appraisalId is required" })

        const appraisal = await Appraisal.findOne({ _id: appraisalId, employeeID, organizationID: req.ORGID })
        if (!appraisal) return res.status(404).json({ success: false, message: "Appraisal not found" })

        const allowedStatuses = ["Self-Pending", "Manager-Pending"]
        if (!allowedStatuses.includes(appraisal.status))
            return res.status(400).json({ success: false, message: "Self-assessment can only be submitted when status is Self-Pending or Manager-Pending (before manager reviews)" })

        // Allow re-edit during Manager-Pending only if manager hasn't reviewed yet
        if (appraisal.status === "Manager-Pending" && appraisal.managerReview?.reviewedAt)
            return res.status(400).json({ success: false, message: "Cannot edit self-assessment after the manager has already submitted their review" })

        // Check cycle deadline — allow till end of deadline day (23:59:59)
        const cycle = await AppraisalCycle.findById(appraisal.appraisalCycleID)
        if (cycle) {
            const deadline = new Date(cycle.selfAssessmentDeadline)
            deadline.setHours(23, 59, 59, 999)
            if (new Date() > deadline)
                return res.status(400).json({ success: false, message: "Self-assessment deadline has passed" })
        }

        // Validate & merge kpiScores
        if (!kpiScores || !Array.isArray(kpiScores))
            return res.status(400).json({ success: false, message: "kpiScores array is required" })

        const updatedKpiScores = appraisal.kpiScores.map(existing => {
            const submitted = kpiScores.find(k => k.criteriaName === existing.criteriaName)
            if (!submitted) return existing
            // Validate score is within range
            if (submitted.selfScore < 0 || submitted.selfScore > existing.maxScore)
                throw new Error(`Score for "${existing.criteriaName}" must be between 0 and ${existing.maxScore}`)
            return {
                ...existing.toObject(),
                selfScore: submitted.selfScore,
                selfRemark: submitted.selfRemark || ""
            }
        })

        // Snapshot + self-score the employee's goals. Null when the template opted out
        // (goalWeightage 0), in which case goalScores is left untouched entirely.
        const updatedGoalScores = await buildGoalScoresSnapshot(appraisal, cycle, goalScores)

        // Compute self rating score across both halves
        const selfRatingScore = combineWeightedScore(
            updatedKpiScores,
            updatedGoalScores ?? appraisal.goalScores,
            appraisal.goalWeightage,
            'selfScore'
        )

        const isReEdit = appraisal.status === "Manager-Pending"
        const updated = await Appraisal.findByIdAndUpdate(appraisalId, {
            kpiScores: updatedKpiScores,
            ...(updatedGoalScores !== null && { goalScores: updatedGoalScores }),
            selfRatingScore,
            selfAssessment: {
                overallRemark: overallRemark || "",
                achievements: achievements || "",
                challenges: challenges || "",
                goals: goals || "",
                submittedAt: new Date()
            },
            selfSubmittedAt: new Date(),
            status: "Manager-Pending"
        }, { new: true })

        await syncCycleCounters(appraisal.appraisalCycleID)
        const prevStatus = isReEdit ? "Manager-Pending" : "Self-Pending"
        logAction(req, "UPDATE", "Appraisal", appraisalId, "Appraisal", { status: prevStatus }, { status: "Manager-Pending" }, isReEdit ? `Employee re-edited self-assessment` : `Employee submitted self-assessment`)
        return res.status(200).json({ success: true, message: "Self-assessment submitted", data: updated })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  MANAGER ACTIONS
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * GET /my-team — Manager gets appraisals of their direct reports for a cycle
 * Query: cycleId (required)
 */
export const HandleGetMyTeamAppraisals = async (req, res) => {
    try {
        const managerID = req.EMid
        const { cycleId, status } = req.query

        // Subordinate match on the frozen snapshot is authoritative; no org filter
        // (cross-org reporting relationships are legitimate per the cross-org policy).
        const query = {
            'employeeSnapshot.reportingManagerID': new mongoose.Types.ObjectId(managerID)
        }
        if (cycleId) query.appraisalCycleID = cycleId
        if (status) query.status = status

        const appraisals = await Appraisal.find(query)
            .populate('appraisalCycleID', 'name status managerReviewDeadline')
            .sort({ 'employeeSnapshot.firstname': 1 })

        return res.status(200).json({ success: true, data: appraisals })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * POST /submit-manager-review — Manager submits their review
 * Body: { appraisalId, kpiScores: [{criteriaName, managerScore, managerRemark}],
 *         goalScores: [{goalID, managerScore, managerRemark}], overallRemark, strengths,
 *         improvements, recommendation }
 */
export const HandleSubmitManagerReview = async (req, res) => {
    try {
        const managerID = req.EMid
        const { appraisalId, kpiScores, goalScores, overallRemark, strengths, improvements, recommendation,
                potentialRating, potentialRemark } = req.body

        if (!appraisalId) return res.status(400).json({ success: false, message: "appraisalId is required" })

        const appraisal = await Appraisal.findOne({
            _id: appraisalId,
            'employeeSnapshot.reportingManagerID': new mongoose.Types.ObjectId(managerID),
            status: "Manager-Pending"
        })
        if (!appraisal) return res.status(404).json({ success: false, message: "Appraisal not found or not assigned to you" })

        // Check deadline
        const cycle = await AppraisalCycle.findById(appraisal.appraisalCycleID)
        if (cycle) {
            const deadline = new Date(cycle.managerReviewDeadline)
            deadline.setHours(23, 59, 59, 999)
            if (new Date() > deadline)
                return res.status(400).json({ success: false, message: "Manager review deadline has passed" })
        }

        if (!kpiScores || !Array.isArray(kpiScores))
            return res.status(400).json({ success: false, message: "kpiScores array is required" })

        const manager = await Employee.findById(managerID).select('firstname lastname').lean()
        const managerName = manager ? `${manager.firstname} ${manager.lastname || ""}`.trim() : ""

        const updatedKpiScores = appraisal.kpiScores.map(existing => {
            const submitted = kpiScores.find(k => k.criteriaName === existing.criteriaName)
            if (!submitted) return existing
            if (submitted.managerScore < 0 || submitted.managerScore > existing.maxScore)
                throw new Error(`Manager score for "${existing.criteriaName}" must be between 0 and ${existing.maxScore}`)
            return {
                ...existing.toObject(),
                managerScore: submitted.managerScore,
                managerRemark: submitted.managerRemark || ""
            }
        })

        // Merge the manager's goal ratings onto the snapshot the employee already froze at
        // self-assessment time. Deliberately does NOT rebuild the snapshot from live goals:
        // a goal added after the employee submitted must not silently appear in the review
        // the manager is filling in.
        const submittedGoalScores = Array.isArray(goalScores) ? goalScores : []
        const updatedGoalScores = (appraisal.goalScores || []).map(existing => {
            const row = existing.toObject ? existing.toObject() : existing
            const submitted = submittedGoalScores.find(g => String(g.goalID) === String(row.goalID))
            if (!submitted || submitted.managerScore === undefined) return row
            const score = Number(submitted.managerScore)
            if (isNaN(score) || score < 0 || score > row.maxScore)
                throw new Error(`Manager score for goal "${row.criteriaName}" must be between 0 and ${row.maxScore}`)
            return { ...row, managerScore: score, managerRemark: submitted.managerRemark || "" }
        })

        const managerRatingScore = combineWeightedScore(
            updatedKpiScores, updatedGoalScores, appraisal.goalWeightage, 'managerScore'
        )

        // ── Potential rating: the 9-box grid's second axis (§5d) ──
        // Only accepted when the template opted in, and deliberately NOT folded into
        // managerRatingScore — performance and potential are orthogonal axes, and blending
        // them collapses the grid back to one dimension.
        const potentialFields = {}
        if (appraisal.potentialRatingEnabled && potentialRating !== undefined) {
            if (potentialRating === null || potentialRating === "") {
                potentialFields.potentialRating = null
            } else {
                const pr = Number(potentialRating)
                if (isNaN(pr) || pr < 1 || pr > 5)
                    throw new Error("Potential rating must be between 1 and 5")
                potentialFields.potentialRating = pr
            }
        }
        if (appraisal.potentialRatingEnabled && potentialRemark !== undefined) {
            potentialFields.potentialRemark = potentialRemark || ""
        }

        const updated = await Appraisal.findByIdAndUpdate(appraisalId, {
            kpiScores: updatedKpiScores,
            goalScores: updatedGoalScores,
            managerRatingScore,
            ...potentialFields,
            managerReview: {
                reviewerID: managerID,
                reviewerName: managerName,
                overallRemark: overallRemark || "",
                strengths: strengths || "",
                improvements: improvements || "",
                recommendation: recommendation || "",
                reviewedAt: new Date()
            },
            managerReviewedAt: new Date(),
            status: "HR-Pending"
        }, { new: true })

        await syncCycleCounters(appraisal.appraisalCycleID)
        logAction(req, "UPDATE", "Appraisal", appraisalId, "Appraisal", { status: "Manager-Pending" }, { status: "HR-Pending" }, `Manager submitted review`)
        return res.status(200).json({ success: true, message: "Manager review submitted", data: updated })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * DELETE /delete-manager-review/:id — Manager deletes their own review (reverts HR-Pending → Manager-Pending)
 * Allowed only when: status is HR-Pending AND HR has not yet acted (no hrReview.reviewedAt)
 */
export const HandleDeleteManagerReview = async (req, res) => {
    try {
        const managerID = req.EMid
        const { id } = req.params

        const appraisal = await Appraisal.findOne({
            _id: id,
            organizationID: req.ORGID,
            'employeeSnapshot.reportingManagerID': new mongoose.Types.ObjectId(managerID),
            status: "HR-Pending"
        })
        if (!appraisal) return res.status(404).json({ success: false, message: "Appraisal not found or you are not the assigned manager" })

        // Block if HR has already acted
        if (appraisal.hrReview?.reviewedAt)
            return res.status(400).json({ success: false, message: "Cannot delete review — HR has already processed this appraisal" })

        // Reset manager review fields and revert kpi manager scores
        const resetKpiScores = appraisal.kpiScores.map(k => ({
            ...k.toObject(),
            managerScore: null,
            managerRemark: ""
        }))

        const updated = await Appraisal.findByIdAndUpdate(id, {
            kpiScores: resetKpiScores,
            managerRatingScore: null,
            managerReview: {
                reviewerID: null,
                reviewerName: "",
                overallRemark: "",
                strengths: "",
                improvements: "",
                recommendation: "",
                reviewedAt: null
            },
            managerReviewedAt: null,
            status: "Manager-Pending"
        }, { new: true })

        await syncCycleCounters(appraisal.appraisalCycleID)
        logAction(req, "DELETE", "Appraisal", id, "Appraisal", { status: "HR-Pending" }, { status: "Manager-Pending" }, `Manager deleted their review`)
        return res.status(200).json({ success: true, message: "Manager review deleted. Appraisal is back to Manager-Pending.", data: updated })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  HR / ADMIN ACTIONS
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * GET /all — HR/Admin gets all appraisals for a cycle with filters
 * Query: cycleId, status, departmentId, designationId, managerId, grade, page, limit
 */
export const HandleGetAllAppraisals = async (req, res) => {
    try {
        const { cycleId, status, departmentId, designationId, managerId, grade, search, page = 1, limit = 50 } = req.query

        // Own tree ∪ explicit multi-org grant, narrowed to a picked org if one was requested —
        // null (Admin, nothing picked) means no org filter at all. docs/ORG_SCOPE.md.
        const visibleOrgIds = await resolveListOrgIds(req, req.query.organizationID)
        const query = visibleOrgIds
            ? { organizationID: { $in: visibleOrgIds.map(id => new mongoose.Types.ObjectId(id)) } }
            : {}
        if (cycleId) query.appraisalCycleID = cycleId
        if (status) query.status = status
        if (departmentId) query['employeeSnapshot.departmentID'] = departmentId
        if (designationId) query['employeeSnapshot.designationID'] = designationId
        if (managerId) query['employeeSnapshot.reportingManagerID'] = new mongoose.Types.ObjectId(managerId)
        if (grade) query.finalGrade = grade
        if (search && search.trim()) {
            const re = new RegExp(escapeRegex(search.trim()), 'i')
            query.$or = [
                { 'employeeSnapshot.firstname': re },
                { 'employeeSnapshot.lastname': re },
                { 'employeeSnapshot.empCode': re },
            ]
        }

        const skip = (parseInt(page) - 1) * parseInt(limit)
        const [appraisals, total] = await Promise.all([
            Appraisal.find(query)
                .populate('appraisalCycleID', 'name periodType periodStart periodEnd effectiveFrom status')
                .populate('organizationID', 'name')
                .sort({ 'employeeSnapshot.firstname': 1 })
                .skip(skip)
                .limit(parseInt(limit)),
            Appraisal.countDocuments(query)
        ])

        return res.status(200).json({
            success: true,
            data: appraisals,
            pagination: { total, page: parseInt(page), limit: parseInt(limit), pages: Math.ceil(total / limit) }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * GET /one/:id — HR/Admin/Manager gets one appraisal detail
 */
export const HandleGetAppraisalById = async (req, res) => {
    try {
        const { id } = req.params
        const visibleOrgIds = await getVisibleOrgIds(req)
        const orgFilter = visibleOrgIds ? { organizationID: { $in: visibleOrgIds } } : {}
        const appraisal = await Appraisal.findOne({ _id: id, ...orgFilter })
            .populate('appraisalCycleID')
            .populate('templateID', 'name ratingScale incrementRules')
        if (!appraisal) return res.status(404).json({ success: false, message: "Appraisal not found" })

        // Live increment/bonus preview for HR, computed with the exact same pure function
        // HandleApproveAppraisal uses — nothing persisted, additive response field only.
        let incrementPreview = null
        if (appraisal.status === 'HR-Pending' && appraisal.templateID?.incrementRules?.length) {
            const finalRatingScore = resolveFinalRatingScore(appraisal.kpiScores, null, appraisal.goalScores, appraisal.goalWeightage, appraisal.peerScores, appraisal.peerReviewConfig?.weightage)
            incrementPreview = { finalRatingScore, ...computeAppraisalIncrement(appraisal.templateID, finalRatingScore, appraisal.salarySnapshot) }
        }

        return res.status(200).json({ success: true, data: appraisal, incrementPreview })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Pure computation of an appraisal's increment + bonus from the template's increment rule.
// Given the resolved final rating score and the salary snapshot, returns grade/increment/bonus
// and the new basic pay. NO DB writes. Shared by single (HandleApproveAppraisal) + bulk
// (HandleBulkApproveAppraisals) approve — each then applies + persists in its own way.
const computeAppraisalIncrement = (template, finalRatingScore, salarySnapshot) => {
    const rule = lookupIncrementRule(template.incrementRules, finalRatingScore)
    const finalGrade = rule?.grade || ""
    const incrementType = rule?.incrementType || "None"
    const incrementValue = rule?.incrementValue || 0

    // If basicpay = 0 (all-Percentage salary structure) fall back to netpay as the base
    const currentBasicPay = salarySnapshot.basicpay || 0
    const snapshotNetPay = salarySnapshot.netpay || 0
    const incrementBase = currentBasicPay > 0 ? currentBasicPay : snapshotNetPay

    let incrementAmount = 0
    let newBasicPay = currentBasicPay
    if (incrementType === "Percentage") {
        incrementAmount = parseFloat(((incrementBase * incrementValue) / 100).toFixed(2))
        if (currentBasicPay > 0) newBasicPay = parseFloat((currentBasicPay + incrementAmount).toFixed(2))
    } else if (incrementType === "Flat") {
        incrementAmount = incrementValue
        if (currentBasicPay > 0) newBasicPay = currentBasicPay + incrementAmount
    }

    const bonusType = rule?.bonusType || "None"
    const bonusValue = rule?.bonusValue || 0
    let bonusAmount = 0
    if (bonusType === "Percentage") {
        bonusAmount = parseFloat(((incrementBase * bonusValue) / 100).toFixed(2))
    } else if (bonusType === "Flat") {
        bonusAmount = bonusValue
    }

    return { finalGrade, incrementType, incrementValue, incrementBase, incrementAmount, newBasicPay, currentBasicPay, snapshotNetPay, bonusType, bonusValue, bonusAmount }
}

/**
 * Turn an approved appraisal's increment into a real, already-Approved SalaryRevision.
 *
 * The increment arrives as a rupee delta on the CTC. Translating that into a structure means
 * scaling the components the engine reads as ENTERED figures and letting the derived ones
 * (a % of Basic, a formula with caps) recompute off the new base — which is exactly what
 * SalaryRevisionCore.scaleStructureToCTC does for the Bulk Revision grid. Sharing that one
 * implementation is the point: an appraisal raise and a manual raise of the same size must
 * land on the same numbers, or the two screens quietly disagree about what someone earns.
 *
 * Returns the created revision, or null — never throws — when there is no priced structure to
 * scale; the caller falls back and logs. An appraisal approval must not fail because of what
 * happens downstream of it. Returning the revision rather than a boolean lets the caller
 * record the CTC that was actually priced instead of re-deriving it.
 */
const applyAppraisalIncrementAsRevision = async ({
    req, appraisal, latestSalary, orgID, incrementAmount, effectiveFrom,
    approvedBy, approvedByModel, reason,
}) => {
    try {
        if (!Array.isArray(latestSalary.salarySets) || latestSalary.salarySets.length === 0) return null

        const { loadSetDocs, scaleStructureToCTC, sumEarningAmounts, round2 } =
            await import('../services/SalaryRevisionCore.service.js')

        const setDocs = await loadSetDocs([latestSalary.salarySets])
        const oldCTC = sumEarningAmounts(latestSalary.salarySets, setDocs)
        if (!(oldCTC > 0)) return null

        const targetCTC = round2(oldCTC + Number(incrementAmount || 0))
        if (!(targetCTC > 0) || round2(targetCTC) === round2(oldCTC)) return null

        const oldTotalSalary = Number(latestSalary.totalSalary) || 0
        const scaled = scaleStructureToCTC(latestSalary.salarySets, setDocs, oldCTC, targetCTC, oldTotalSalary)
        if (!(scaled.ctc > 0)) return null

        const effDate = new Date(effectiveFrom)

        // Same duplicate rule the manual path enforces: one revision per employee per
        // effective date across Pending/Approved/Applied. Re-approving a corrected appraisal
        // on the same cycle date must not stack a second raise on top of the first.
        const clash = await SalaryRevision.findOne({
            employee: appraisal.employeeID,
            status: { $in: ["Pending", "Approved", "Applied"] },
            effectiveFrom: effDate,
        }).lean()
        if (clash) {
            console.warn(`[Appraisal] Employee ${appraisal.employeeID} already has a ${clash.status} revision effective ${effDate.toDateString()} — increment NOT double-applied.`)
            return null
        }

        const now = new Date()
        const revision = await SalaryRevision.create({
            employee: appraisal.employeeID,
            organizationID: orgID,
            oldSalarySets: latestSalary.salarySets,
            newSalarySets: scaled.usedSets,
            oldCTC,
            newCTC: scaled.ctc,
            oldTotalSalary,
            newTotalSalary: scaled.newTotalSalary,
            effectiveFrom: effDate,
            reason: reason || "Appraisal increment",
            status: "Approved",
            requestedBy: approvedBy,
            requestedByModel: approvedByModel,
            requestedAt: now,
            approvedBy,
            approvedByModel,
            approvedAt: now,
        })

        // Approved means live — the Salary doc has to carry the new structure, exactly as the
        // manual approve path does. Reused rather than reimplemented so the two cannot drift.
        const { writeSalaryFromRevision } = await import('./SalaryRevision.controller.js')
        await writeSalaryFromRevision(revision)

        logAction(req, "CREATE", "SalaryRevision", revision._id, "SalaryRevision", null, revision.toObject(),
            `Appraisal increment applied as salary revision: ₹${oldCTC} → ₹${scaled.ctc} effective ${effDate.toDateString()}`)

        return revision
    } catch (e) {
        console.error('[Appraisal] Increment→revision failed (appraisal still approved):', e.message)
        return null
    }
}

/**
 * POST /approve — HR/Admin approves appraisal, applies increment to Salary model
 * Body: { appraisalId, finalRatingScore (optional override), hrRemark, hrAdjustedKpiScores (optional) }
 */
export const HandleApproveAppraisal = async (req, res) => {
    try {
        const { appraisalId, finalRatingScore: overrideFinalScore, hrRemark, hrAdjustedKpiScores } = req.body
        const orgID = req.ORGID
        const performedBy = req.HRid || req.AdminId || null
        // Was hardcoded to "". It is written into three places on the appraisal —
        // revisionEntry.revisedByName, hrReview.reviewedByName and approvedByName — so
        // every approved appraisal in the database records "approved by <blank>", and the
        // increment letter that prints the approver printed nothing. Which collection to
        // look in is decided by WHICH ID the auth middleware set, not by req.Role.
        const performedByName = await resolveApproverName(req)
        const performedByRole = req.Role || ""

        if (!appraisalId) return res.status(400).json({ success: false, message: "appraisalId is required" })

        const visibleOrgIds = await getVisibleOrgIds(req)
        const orgFilter = visibleOrgIds ? { organizationID: { $in: visibleOrgIds } } : {}
        const appraisal = await Appraisal.findOne({ _id: appraisalId, ...orgFilter, status: "HR-Pending" })
        if (!appraisal) return res.status(404).json({ success: false, message: "Appraisal not found or not in HR-Pending status" })
        if (await isSelfApproval(req, appraisal.employeeID)) {
            return res.status(403).json({ success: false, message: "You cannot approve your own appraisal. Have another HR/Admin user approve it." })
        }

        const template = await AppraisalTemplate.findById(appraisal.templateID)
        if (!template) return res.status(404).json({ success: false, message: "Template not found" })

        // Apply HR-adjusted KPI scores if provided
        let kpiScores = appraisal.kpiScores.map(k => k.toObject())
        if (hrAdjustedKpiScores && Array.isArray(hrAdjustedKpiScores)) {
            kpiScores = kpiScores.map(existing => {
                const adjusted = hrAdjustedKpiScores.find(k => k.criteriaName === existing.criteriaName)
                if (adjusted && adjusted.hrAdjustedScore !== undefined) {
                    return { ...existing, hrAdjustedScore: adjusted.hrAdjustedScore }
                }
                return existing
            })
        }

        // Determine final rating score — priority: HR override → HR-adjusted KPI score → manager score
        const finalRatingScore = resolveFinalRatingScore(kpiScores, overrideFinalScore, appraisal.goalScores, appraisal.goalWeightage, appraisal.peerScores, appraisal.peerReviewConfig?.weightage)

        // Resolve grade / increment / bonus from the template rule — shared pure core.
        const {
            finalGrade, incrementType, incrementValue, incrementAmount, newBasicPay,
            currentBasicPay, snapshotNetPay, bonusType, bonusValue, bonusAmount
        } = computeAppraisalIncrement(template, finalRatingScore, appraisal.salarySnapshot)

        const now = new Date()

        // ── Apply increment to Salary model + capture old values for history ──
        let oldNetPay = snapshotNetPay
        let newNetPay = oldNetPay
        let salaryRevised = false

        // ── Apply the increment as a real salary revision ─────────────────────
        //
        // This used to write `basicpay`/`netpay` onto the Salary doc and stop there. Payroll
        // does not read either: computeEmployeeSalaryCore prices the month from
        // `salarySets` through calculateSalaryStructure, and only falls back to `basicpay`
        // when the structure resolves to nothing. So an approved appraisal moved two display
        // fields and the employee was paid exactly what they were paid before — no error, no
        // warning, and the appraisal screen showing the raise as done.
        //
        // Routing it through SalaryRevision instead buys the whole machinery for free: the
        // structure is scaled and re-priced by the engine, the hike month pro-rates, the row
        // shows up in Salary Revisions and the audit log, and `salary.revised` letters fire.
        // Created already-Approved because the appraisal approval IS the approval — asking HR
        // to approve the same raise twice would just leave rows sitting Pending.
        if (incrementAmount > 0 || incrementType !== "None") {
            const latestSalary = await Salary.findOne({ employee: appraisal.employeeID, organizationID: orgID }).sort({ createdAt: -1 })
            if (latestSalary) {
                oldNetPay = latestSalary.netpay        // capture REAL current value before change
                newNetPay = parseFloat((oldNetPay + incrementAmount).toFixed(2))
                const revision = await applyAppraisalIncrementAsRevision({
                    req, appraisal, latestSalary, orgID, incrementAmount,
                    // `effectiveFrom` is copied onto the appraisal from its cycle at creation.
                    // Falling back to today (rather than to the 1st of some month) keeps the
                    // pro-rata honest when a cycle never carried one.
                    effectiveFrom: appraisal.effectiveFrom || now,
                    approvedBy: performedBy,
                    approvedByModel: req.AdminId ? "Admin" : "HumanResources",
                    reason: `Appraisal ${finalGrade ? `(grade ${finalGrade}) ` : ''}increment`,
                })
                salaryRevised = !!revision
                if (revision) {
                    // Record what the revision ACTUALLY priced, not oldNetPay + increment.
                    // Those two disagree in two ordinary cases — a structure with deduction
                    // components (netpay is net, the increment is on gross) and a formula
                    // component that hit its cap — and the appraisal's history row is what HR
                    // reads back later. Better it agrees with the Salary doc than with a
                    // figure nothing was paid against.
                    oldNetPay = revision.oldCTC
                    newNetPay = revision.newCTC
                } else {
                    // No structure to scale (a record predating CTC pricing). Keep the legacy
                    // write so the appraisal screen is not left blank, but say plainly in the
                    // log that payroll will NOT pick this up.
                    const salaryUpdate = { netpay: newNetPay }
                    if (currentBasicPay > 0) salaryUpdate.basicpay = newBasicPay
                    await Salary.findByIdAndUpdate(latestSalary._id, salaryUpdate)
                    console.warn(`[Appraisal] Employee ${appraisal.employeeID} has no priced salary structure — increment recorded on the appraisal but NOT applied to payroll.`)
                }
            }
        }

        // ── Build revision history entry ──────────────────────────────────────
        const revisionEntry = {
            revisedAt:        now,
            revisedBy:        performedBy,
            revisedByName:    performedByName,
            revisedByRole:    performedByRole,
            oldBasicPay:      currentBasicPay,
            newBasicPay,
            oldNetPay,
            newNetPay,
            incrementAmount,
            incrementType,
            incrementValue,
            finalGrade,
            finalRatingScore,
            remark:           hrRemark || "Appraisal approved"
        }

        const approvedAppraisal = await Appraisal.findByIdAndUpdate(appraisalId, {
            kpiScores,
            finalRatingScore,
            finalGrade,
            incrementType,
            incrementValue,
            incrementAmount,
            newBasicPay,
            newNetPay,
            bonusType,
            bonusValue,
            bonusAmount,
            salaryRevised,
            salaryRevisedAt: salaryRevised ? now : null,
            hrReview: {
                reviewedBy:     performedBy,
                reviewedByName: performedByName,
                reviewedByRole: performedByRole,
                remark:         hrRemark || "",
                reviewedAt:     now
            },
            hrReviewedAt: now,
            status:       "Approved",
            approvedAt:   now,
            approvedBy:   performedBy,
            approvedByName: performedByName,
            approvedByRole: performedByRole,
            $push: { revisionHistory: revisionEntry }   // append to immutable history log
        }, { new: true })

        await syncCycleCounters(appraisal.appraisalCycleID)
        logAction(req, "APPROVE", "Appraisal", appraisalId, "Appraisal",
            { status: "HR-Pending" },
            { status: "Approved", finalGrade, finalRatingScore, incrementType, incrementValue, incrementAmount, bonusType, bonusAmount },
            `Appraisal approved — Grade: ${finalGrade}, Increment: ${incrementType} ${incrementValue}, Bonus: ${bonusType} ${bonusValue}`)
        logSalaryAction(
            req, "APPROVE", "Appraisal", appraisalId, "Appraisal",
            { status: "HR-Pending" },
            { status: "Approved", finalGrade, finalRatingScore, incrementType, incrementValue, incrementAmount, bonusType, bonusAmount },
            `Appraisal approved — Grade: ${finalGrade}, Increment: ${incrementType} ${incrementValue}, Bonus: ${bonusType} ${bonusValue}`,
            {},
            {
                employeeID:      appraisal.employeeID,
                eventType:       "APPRAISAL_INCREMENT",
                source:          "Appraisal",
                sourceRef:       appraisalId,
                sourceModel:     "Appraisal",
                oldBasicPay:     currentBasicPay,
                newBasicPay,
                oldNetPay,
                newNetPay,
                incrementType,
                incrementValue,
                incrementAmount,
                bonusAmount:     bonusAmount || null,
            }
        )
        // ── Auto-issue the increment letter, if this org has one bound (non-fatal) ──
        // This is what replaces the old hardcoded increment-letter generator: the letter
        // now comes out of the Template Library with a real reference number, a stored
        // record and a copy in the employee's vault, instead of an un-persisted HTML
        // download that no audit could see.
        try {
            const { runTrigger } = await import("../services/LetterTrigger.service.js")
            const report = await runTrigger({
                event: "appraisal.completed",
                employeeID: appraisal.employeeID,
                // NOT `orgID` (= req.ORGID) as the fallback: that is the APPROVER's org, so a
                // parent-company HR approving a subsidiary employee's appraisal would resolve the
                // letter type, design and numbering series under the PARENT. The trigger derives
                // the employee's own employer itself; the caller's org would only mislead it.
                organizationID: appraisal.organizationID,
                sourceID: appraisalId,
                promptValues: {
                    effective_date: approvedAppraisal?.effectiveFrom || appraisal.effectiveFrom || new Date(),
                    offered_ctc: newNetPay ? newNetPay * 12 : undefined,
                },
                actorId: performedBy,
                actorType: req.AdminId ? "Admin" : "HR",
                role: performedByRole,
            })
            // Preserve what the retired endpoint used to record, so "when was this
            // employee's increment letter produced?" is still answerable.
            if (report.some(r => r.ok)) {
                await Appraisal.findByIdAndUpdate(appraisalId, {
                    letterGeneratedAt: new Date(),
                    letterGeneratedBy: performedBy,
                }).catch(() => { /* provenance only */ })
            }
        } catch (_) { /* non-fatal — a letter must never fail the approval */ }

        return res.status(200).json({ success: true, message: "Appraisal approved and salary revised", data: approvedAppraisal })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * POST /reject — HR/Admin rejects appraisal (can send back to any stage)
 * Body: { appraisalId, reason, sendBackTo: "Self-Pending" | "Manager-Pending" }
 */
export const HandleRejectAppraisal = async (req, res) => {
    try {
        const { appraisalId, reason, sendBackTo } = req.body
        const orgID = req.ORGID
        const performedBy = req.HRid || req.AdminId || null

        if (!appraisalId) return res.status(400).json({ success: false, message: "appraisalId is required" })
        if (!reason?.trim()) return res.status(400).json({ success: false, message: "Rejection reason is required" })

        const visibleOrgIds = await getVisibleOrgIds(req)
        const orgFilter = visibleOrgIds ? { organizationID: { $in: visibleOrgIds } } : {}
        const appraisal = await Appraisal.findOne({ _id: appraisalId, ...orgFilter })
        if (!appraisal) return res.status(404).json({ success: false, message: "Appraisal not found" })

        const validSendBack = sendBackTo && ["Self-Pending", "Manager-Pending"].includes(sendBackTo)
            ? sendBackTo
            : "Rejected"

        const now = new Date()
        await Appraisal.findByIdAndUpdate(appraisalId, {
            status: validSendBack,
            rejectionReason: reason,
            rejectedBy: performedBy,
            rejectedAt: now,
            ...(validSendBack === "Rejected" && {
                hrReview: { reviewedBy: performedBy, reviewedByRole: req.Role, remark: reason, reviewedAt: now }
            })
        })

        await syncCycleCounters(appraisal.appraisalCycleID)
        logAction(req, "UPDATE", "Appraisal", appraisalId, "Appraisal", { status: appraisal.status }, { status: validSendBack }, `Appraisal rejected: ${reason}`)
        return res.status(200).json({ success: true, message: `Appraisal ${validSendBack === "Rejected" ? "rejected" : `sent back to ${sendBackTo}`}` })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * POST /bulk-approve — HR/Admin bulk-approves all HR-Pending appraisals in a cycle
 * Body: { cycleId }
 */
export const HandleBulkApproveAppraisals = async (req, res) => {
    try {
        const { cycleId } = req.body
        const orgID = req.ORGID

        if (!cycleId) return res.status(400).json({ success: false, message: "cycleId is required" })

        const visibleOrgIds = await getVisibleOrgIds(req)
        const orgFilter = visibleOrgIds ? { organizationID: { $in: visibleOrgIds } } : {}
        const pendingAppraisals = await Appraisal.find({
            appraisalCycleID: cycleId,
            ...orgFilter,
            status: "HR-Pending"
        })

        if (pendingAppraisals.length === 0)
            return res.status(200).json({ success: true, message: "No HR-Pending appraisals found", approved: 0 })

        let approved = 0
        let errors = []
        for (const appraisal of pendingAppraisals) {
            try {
                if (await isSelfApproval(req, appraisal.employeeID)) {
                    errors.push(`${appraisal.employeeID}: cannot approve your own appraisal — skipped`)
                    continue
                }
                // Use the approve handler logic inline
                const template = await AppraisalTemplate.findById(appraisal.templateID)
                if (!template) { errors.push(`${appraisal.employeeID}: template missing`); continue }

                // Goal- and peer-aware, but otherwise the exact previous semantics: bulk
                // approve deliberately ignores per-KPI HR adjustments (there is no per-row
                // HR input in a bulk run) and scores straight off the manager's numbers.
                const finalRatingScore = resolveBulkRatingScore(appraisal)
                // Resolve grade / increment from the template rule — shared pure core.
                const { finalGrade, incrementType, incrementValue, incrementAmount, newBasicPay, currentBasicPay } =
                    computeAppraisalIncrement(template, finalRatingScore, appraisal.salarySnapshot)
                const now = new Date()
                await Appraisal.findByIdAndUpdate(appraisal._id, {
                    finalRatingScore, finalGrade, incrementType, incrementValue, incrementAmount, newBasicPay,
                    status: "Approved", approvedAt: now,
                    approvedBy: req.HRid || req.AdminId || null,
                    approvedByRole: req.Role || ""
                })
                if (incrementAmount > 0) {
                    const latestSalary = await Salary.findOne({ employee: appraisal.employeeID, organizationID: orgID }).sort({ createdAt: -1 })
                    if (latestSalary) {
                        // Same treatment as the single-approve path (see
                        // applyAppraisalIncrementAsRevision): writing basicpay/netpay alone
                        // does NOT reach payroll, which prices from salarySets. This loop had
                        // its own copy of the old, broken write — bulk-approving a cycle raised
                        // nobody's actual pay.
                        const revision = await applyAppraisalIncrementAsRevision({
                            req, appraisal, latestSalary, orgID, incrementAmount,
                            effectiveFrom: appraisal.effectiveFrom || now,
                            approvedBy: req.HRid || req.AdminId || null,
                            approvedByModel: req.AdminId ? "Admin" : "HumanResources",
                            reason: `Appraisal ${finalGrade ? `(grade ${finalGrade}) ` : ''}increment`,
                        })
                        if (!revision) {
                            const salaryUpdate = { netpay: latestSalary.netpay + incrementAmount }
                            if (currentBasicPay > 0) salaryUpdate.basicpay = newBasicPay
                            await Salary.findByIdAndUpdate(latestSalary._id, salaryUpdate)
                            console.warn(`[Appraisal] Employee ${appraisal.employeeID} has no priced salary structure — bulk increment recorded but NOT applied to payroll.`)
                        }
                        await Appraisal.findByIdAndUpdate(appraisal._id, {
                            newNetPay: revision ? revision.newCTC : latestSalary.netpay + incrementAmount,
                            salaryRevised: true,
                            salaryRevisedAt: now
                        })
                    }
                }
                // ── Auto-issue the increment letter for THIS employee (non-fatal) ──
                // Inside the loop, not after it: each employee's letter needs their own
                // effective date and their own subject, and one person's letter failing
                // must not stop the next person's appraisal from being approved. The
                // trigger already reports rather than throws, so this cannot reach the
                // catch below and turn a successful approval into an error row.
                try {
                    const { runTrigger } = await import("../services/LetterTrigger.service.js")
                    await runTrigger({
                        event: "appraisal.completed",
                        employeeID: appraisal.employeeID,
                        // Never `orgID` (the approver's org) -- see the single-approve hook.
                        // Worse in bulk: one parent-HR run across a mixed-org cycle would put
                        // every letter on the parent's numbering series.
                        organizationID: appraisal.organizationID,
                        sourceID: appraisal._id,
                        promptValues: { effective_date: appraisal.effectiveFrom || now },
                        actorId: req.HRid || req.AdminId,
                        actorType: req.AdminId ? "Admin" : "HR",
                        role: req.Role,
                    })
                } catch (_) { /* non-fatal */ }

                approved++
            } catch (e) {
                errors.push(`${appraisal.employeeID}: ${e.message}`)
            }
        }

        await syncCycleCounters(cycleId)
        logAction(req, "UPDATE", "Appraisal", cycleId, "AppraisalCycle", {}, { bulkApproved: approved }, `Bulk approved ${approved} appraisals`)
        return res.status(200).json({ success: true, message: `${approved} appraisals approved`, approved, errors })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  REPORTS — all scoped to organizationID for multi-tenancy
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * REPORT 1: Cycle Summary
 * Status breakdown + completion rate for one cycle
 * GET /reports/cycle-summary?cycleId=xxx
 */
export const ReportCycleSummary = async (req, res) => {
    try {
        const { cycleId } = req.query
        if (!cycleId) return res.status(400).json({ success: false, message: "cycleId is required" })

        const visibleOrgIds = await resolveListOrgIds(req, req.query.organizationID)
        const orgMatch = visibleOrgIds ? { organizationID: { $in: visibleOrgIds.map(id => new mongoose.Types.ObjectId(id)) } } : {}

        const cycle = await AppraisalCycle.findOne({ _id: cycleId, ...orgMatch })
            .populate('templateID', 'name')
        if (!cycle) return res.status(404).json({ success: false, message: "Cycle not found" })

        const statusBreakdown = await Appraisal.aggregate([
            { $match: { appraisalCycleID: new mongoose.Types.ObjectId(cycleId), ...orgMatch } },
            { $group: { _id: "$status", count: { $sum: 1 } } }
        ])

        const total = statusBreakdown.reduce((sum, s) => sum + s.count, 0)
        const approved = statusBreakdown.find(s => s._id === "Approved")?.count || 0

        return res.status(200).json({
            success: true,
            data: {
                cycle: { _id: cycle._id, name: cycle.name, periodType: cycle.periodType, periodStart: cycle.periodStart, periodEnd: cycle.periodEnd, status: cycle.status, effectiveFrom: cycle.effectiveFrom, template: cycle.templateID?.name },
                total,
                completionRate: total > 0 ? parseFloat(((approved / total) * 100).toFixed(1)) : 0,
                statusBreakdown: statusBreakdown.reduce((acc, s) => { acc[s._id] = s.count; return acc }, {})
            }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * REPORT 2: Department-wise Appraisal Status
 * Completion % per department for a cycle
 * GET /reports/department-wise?cycleId=xxx
 */
export const ReportDepartmentWise = async (req, res) => {
    try {
        const { cycleId, search } = req.query
        if (!cycleId) return res.status(400).json({ success: false, message: "cycleId is required" })

        const visibleOrgIds = await resolveListOrgIds(req, req.query.organizationID)
        const orgMatch = visibleOrgIds ? { organizationID: { $in: visibleOrgIds.map(id => new mongoose.Types.ObjectId(id)) } } : {}

        const result = await Appraisal.aggregate([
            { $match: { appraisalCycleID: new mongoose.Types.ObjectId(cycleId), ...orgMatch } },
            {
                $group: {
                    _id: { departmentID: "$employeeSnapshot.departmentID", departmentName: "$employeeSnapshot.departmentName" },
                    total: { $sum: 1 },
                    approved: { $sum: { $cond: [{ $eq: ["$status", "Approved"] }, 1, 0] } },
                    rejected: { $sum: { $cond: [{ $eq: ["$status", "Rejected"] }, 1, 0] } },
                    selfPending: { $sum: { $cond: [{ $eq: ["$status", "Self-Pending"] }, 1, 0] } },
                    managerPending: { $sum: { $cond: [{ $eq: ["$status", "Manager-Pending"] }, 1, 0] } },
                    hrPending: { $sum: { $cond: [{ $eq: ["$status", "HR-Pending"] }, 1, 0] } },
                    avgFinalScore: { $avg: "$finalRatingScore" }
                }
            },
            {
                $project: {
                    departmentID: "$_id.departmentID",
                    departmentName: "$_id.departmentName",
                    total: 1, approved: 1, rejected: 1, selfPending: 1, managerPending: 1, hrPending: 1,
                    avgFinalScore: { $round: ["$avgFinalScore", 2] },
                    completionRate: { $round: [{ $multiply: [{ $divide: ["$approved", "$total"] }, 100] }, 1] }
                }
            },
            ...(search && search.trim() ? [{ $match: { departmentName: new RegExp(escapeRegex(search.trim()), 'i') } }] : []),
            { $sort: { departmentName: 1 } }
        ])

        return res.status(200).json({ success: true, data: result })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * REPORT 3: Rating Distribution (Grade-wise count)
 * How many employees in each grade band
 * GET /reports/rating-distribution?cycleId=xxx
 */
export const ReportRatingDistribution = async (req, res) => {
    try {
        const { cycleId } = req.query
        if (!cycleId) return res.status(400).json({ success: false, message: "cycleId is required" })

        const visibleOrgIds = await resolveListOrgIds(req, req.query.organizationID)
        const orgMatch = visibleOrgIds ? { organizationID: { $in: visibleOrgIds.map(id => new mongoose.Types.ObjectId(id)) } } : {}

        const gradeDistribution = await Appraisal.aggregate([
            {
                $match: {
                    appraisalCycleID: new mongoose.Types.ObjectId(cycleId),
                    ...orgMatch,
                    status: "Approved"
                }
            },
            {
                $group: {
                    _id: "$finalGrade",
                    count: { $sum: 1 },
                    avgScore: { $avg: "$finalRatingScore" },
                    totalIncrementCost: { $sum: "$incrementAmount" },
                    employees: {
                        $push: {
                            empCode: "$employeeSnapshot.empCode",
                            name: { $concat: ["$employeeSnapshot.firstname", " ", "$employeeSnapshot.lastname"] },
                            department: "$employeeSnapshot.departmentName",
                            finalRatingScore: "$finalRatingScore",
                            incrementAmount: "$incrementAmount"
                        }
                    }
                }
            },
            { $sort: { avgScore: -1 } }
        ])

        return res.status(200).json({ success: true, data: gradeDistribution })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * REPORT 4: Increment Impact Report
 * Total salary hike cost by dept / designation / overall for the org
 * GET /reports/increment-impact?cycleId=xxx
 */
export const ReportIncrementImpact = async (req, res) => {
    try {
        const { cycleId } = req.query
        if (!cycleId) return res.status(400).json({ success: false, message: "cycleId is required" })

        const visibleOrgIds = await resolveListOrgIds(req, req.query.organizationID)
        const orgMatch = visibleOrgIds ? { organizationID: { $in: visibleOrgIds.map(id => new mongoose.Types.ObjectId(id)) } } : {}

        const [overall, byDept, byDesignation] = await Promise.all([
            Appraisal.aggregate([
                { $match: { appraisalCycleID: new mongoose.Types.ObjectId(cycleId), ...orgMatch, status: "Approved" } },
                {
                    $group: {
                        _id: null,
                        totalEmployeesRevised: { $sum: { $cond: [{ $gt: ["$incrementAmount", 0] }, 1, 0] } },
                        totalIncrementAmount: { $sum: "$incrementAmount" },
                        avgIncrementAmount: { $avg: "$incrementAmount" },
                        totalOldBasicPay: { $sum: "$salarySnapshot.basicpay" },
                        totalNewBasicPay: { $sum: "$newBasicPay" }
                    }
                }
            ]),
            Appraisal.aggregate([
                { $match: { appraisalCycleID: new mongoose.Types.ObjectId(cycleId), ...orgMatch, status: "Approved", incrementAmount: { $gt: 0 } } },
                {
                    $group: {
                        _id: { departmentID: "$employeeSnapshot.departmentID", departmentName: "$employeeSnapshot.departmentName" },
                        totalIncrementAmount: { $sum: "$incrementAmount" },
                        employeeCount: { $sum: 1 },
                        avgIncrementPercent: { $avg: "$incrementValue" }
                    }
                },
                { $sort: { totalIncrementAmount: -1 } }
            ]),
            Appraisal.aggregate([
                { $match: { appraisalCycleID: new mongoose.Types.ObjectId(cycleId), ...orgMatch, status: "Approved", incrementAmount: { $gt: 0 } } },
                {
                    $group: {
                        _id: { designationID: "$employeeSnapshot.designationID", designationName: "$employeeSnapshot.designationName" },
                        totalIncrementAmount: { $sum: "$incrementAmount" },
                        employeeCount: { $sum: 1 },
                        avgIncrementPercent: { $avg: "$incrementValue" }
                    }
                },
                { $sort: { totalIncrementAmount: -1 } }
            ])
        ])

        return res.status(200).json({
            success: true,
            data: {
                overall: overall[0] || {},
                byDepartment: byDept,
                byDesignation
            }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * REPORT 5: Manager-wise Appraisal Completion
 * Which managers reviewed how many, pending count, avg scores given
 * GET /reports/manager-wise?cycleId=xxx
 */
export const ReportManagerWise = async (req, res) => {
    try {
        const { cycleId, search } = req.query
        if (!cycleId) return res.status(400).json({ success: false, message: "cycleId is required" })

        const visibleOrgIds = await resolveListOrgIds(req, req.query.organizationID)
        const orgMatch = visibleOrgIds ? { organizationID: { $in: visibleOrgIds.map(id => new mongoose.Types.ObjectId(id)) } } : {}

        const result = await Appraisal.aggregate([
            { $match: { appraisalCycleID: new mongoose.Types.ObjectId(cycleId), ...orgMatch } },
            {
                $group: {
                    _id: {
                        managerID: "$employeeSnapshot.reportingManagerID",
                        managerName: "$employeeSnapshot.reportingManagerName"
                    },
                    total: { $sum: 1 },
                    reviewed: { $sum: { $cond: [{ $in: ["$status", ["HR-Pending", "Approved", "Rejected"]] }, 1, 0] } },
                    pending: { $sum: { $cond: [{ $eq: ["$status", "Manager-Pending"] }, 1, 0] } },
                    approved: { $sum: { $cond: [{ $eq: ["$status", "Approved"] }, 1, 0] } },
                    avgManagerScore: { $avg: "$managerRatingScore" }
                }
            },
            {
                $project: {
                    managerID: "$_id.managerID",
                    managerName: "$_id.managerName",
                    total: 1, reviewed: 1, pending: 1, approved: 1,
                    avgManagerScore: { $round: ["$avgManagerScore", 2] },
                    completionRate: { $round: [{ $multiply: [{ $divide: ["$reviewed", "$total"] }, 100] }, 1] }
                }
            },
            ...(search && search.trim() ? [{ $match: { managerName: new RegExp(escapeRegex(search.trim()), 'i') } }] : []),
            { $sort: { completionRate: -1 } }
        ])

        return res.status(200).json({ success: true, data: result })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * REPORT 6: Employee Appraisal History
 * All appraisals for a single employee across all cycles
 * GET /reports/employee-history?employeeId=xxx
 */
export const ReportEmployeeHistory = async (req, res) => {
    try {
        const { employeeId } = req.query

        // Employees can only see their own; HR/Admin/Manager can see any
        const targetEmployee = (req.EMrole === "Employee" || req.userType === "Employee")
            ? req.EMid
            : (employeeId || req.EMid)

        if (!targetEmployee) return res.status(400).json({ success: false, message: "employeeId is required" })

        const visibleOrgIds = await resolveListOrgIds(req, req.query.organizationID)
        const orgFilter = visibleOrgIds ? { organizationID: { $in: visibleOrgIds.map(id => new mongoose.Types.ObjectId(id)) } } : {}

        const history = await Appraisal.find({ employeeID: targetEmployee, ...orgFilter })
            .populate('appraisalCycleID', 'name periodType periodStart periodEnd effectiveFrom status')
            .sort({ createdAt: -1 })
            .lean()

        return res.status(200).json({ success: true, data: history })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * REPORT 7: Top Performers
 * Highest-rated employees for a cycle (approved only)
 * GET /reports/top-performers?cycleId=xxx&limit=10&departmentId=xxx
 */
export const ReportTopPerformers = async (req, res) => {
    try {
        const { cycleId, limit = 10, departmentId, search } = req.query
        if (!cycleId) return res.status(400).json({ success: false, message: "cycleId is required" })

        const visibleOrgIds = await resolveListOrgIds(req, req.query.organizationID)
        const orgMatch = visibleOrgIds ? { organizationID: { $in: visibleOrgIds.map(id => new mongoose.Types.ObjectId(id)) } } : {}

        const matchStage = {
            appraisalCycleID: new mongoose.Types.ObjectId(cycleId),
            ...orgMatch,
            status: "Approved",
            finalRatingScore: { $ne: null }
        }
        if (departmentId) matchStage['employeeSnapshot.departmentID'] = new mongoose.Types.ObjectId(departmentId)
        if (search && search.trim()) {
            const re = new RegExp(escapeRegex(search.trim()), 'i')
            matchStage.$or = [
                { 'employeeSnapshot.firstname': re },
                { 'employeeSnapshot.lastname': re },
                { 'employeeSnapshot.empCode': re },
            ]
        }

        const result = await Appraisal.find(matchStage)
            .select('employeeSnapshot finalRatingScore finalGrade incrementAmount incrementType incrementValue salarySnapshot newBasicPay')
            .sort({ finalRatingScore: -1 })
            .limit(parseInt(limit))
            .lean()

        return res.status(200).json({ success: true, data: result })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * REPORT 8: Pending / Overdue Appraisals
 * Employees who haven't submitted self-assessment or manager hasn't reviewed — past deadlines
 * GET /reports/pending-overdue?cycleId=xxx
 */
export const ReportPendingOverdue = async (req, res) => {
    try {
        const { cycleId } = req.query
        if (!cycleId) return res.status(400).json({ success: false, message: "cycleId is required" })

        const visibleOrgIds = await resolveListOrgIds(req, req.query.organizationID)
        const orgFilter = visibleOrgIds ? { organizationID: { $in: visibleOrgIds.map(id => new mongoose.Types.ObjectId(id)) } } : {}

        const cycle = await AppraisalCycle.findOne({ _id: cycleId, ...orgFilter })
        if (!cycle) return res.status(404).json({ success: false, message: "Cycle not found" })

        const now = new Date()
        const selfOverdue = now > new Date(cycle.selfAssessmentDeadline)
        const managerOverdue = now > new Date(cycle.managerReviewDeadline)

        const [selfPending, managerPending, hrPending] = await Promise.all([
            Appraisal.find({ appraisalCycleID: cycleId, ...orgFilter, status: "Self-Pending" })
                .select('employeeSnapshot selfAssessment.submittedAt')
                .lean(),
            Appraisal.find({ appraisalCycleID: cycleId, ...orgFilter, status: "Manager-Pending" })
                .select('employeeSnapshot selfSubmittedAt managerReview.reviewerName')
                .lean(),
            Appraisal.find({ appraisalCycleID: cycleId, ...orgFilter, status: "HR-Pending" })
                .select('employeeSnapshot managerReviewedAt managerRatingScore')
                .lean()
        ])

        return res.status(200).json({
            success: true,
            data: {
                selfAssessmentDeadline: cycle.selfAssessmentDeadline,
                managerReviewDeadline: cycle.managerReviewDeadline,
                hrApprovalDeadline: cycle.hrApprovalDeadline,
                selfPending: { count: selfPending.length, isOverdue: selfOverdue, employees: selfPending },
                managerPending: { count: managerPending.length, isOverdue: managerOverdue, employees: managerPending },
                hrPending: { count: hrPending.length, employees: hrPending }
            }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * REPORT 9: Salary Revision Report
 * Old salary vs new salary per employee for a cycle
 * GET /reports/salary-revision?cycleId=xxx&departmentId=xxx
 */
export const ReportSalaryRevision = async (req, res) => {
    try {
        const { cycleId, departmentId, search, page = 1, limit = 50 } = req.query
        if (!cycleId) return res.status(400).json({ success: false, message: "cycleId is required" })

        const visibleOrgIds = await resolveListOrgIds(req, req.query.organizationID)
        const orgMatch = visibleOrgIds ? { organizationID: { $in: visibleOrgIds.map(id => new mongoose.Types.ObjectId(id)) } } : {}

        const matchQuery = {
            appraisalCycleID: new mongoose.Types.ObjectId(cycleId),
            ...orgMatch,
            status: "Approved"
        }
        if (departmentId) matchQuery['employeeSnapshot.departmentID'] = new mongoose.Types.ObjectId(departmentId)
        if (search && search.trim()) {
            const re = new RegExp(escapeRegex(search.trim()), 'i')
            matchQuery.$or = [
                { 'employeeSnapshot.firstname': re },
                { 'employeeSnapshot.lastname': re },
                { 'employeeSnapshot.empCode': re },
            ]
        }

        // Summary totals are computed over the WHOLE matched set (not just the paginated
        // page), so the "Total Increment Budget" etc. stay correct regardless of which page
        // of `revisions` is currently loaded.
        const skip = (parseInt(page) - 1) * parseInt(limit)
        const [revisions, total, totalsAgg] = await Promise.all([
            Appraisal.find(matchQuery)
                .select('employeeSnapshot salarySnapshot newBasicPay newNetPay incrementType incrementValue incrementAmount finalGrade finalRatingScore salaryRevised salaryRevisedAt effectiveFrom')
                .sort({ 'employeeSnapshot.departmentName': 1, 'employeeSnapshot.firstname': 1 })
                .skip(skip).limit(parseInt(limit))
                .lean(),
            Appraisal.countDocuments(matchQuery),
            Appraisal.aggregate([
                { $match: matchQuery },
                { $group: { _id: null, totalOldBasicPay: { $sum: "$salarySnapshot.basicpay" }, totalNewBasicPay: { $sum: "$newBasicPay" }, totalIncrementBudget: { $sum: "$incrementAmount" } } }
            ])
        ])
        const { totalOldBasicPay = 0, totalNewBasicPay = 0, totalIncrementBudget = 0 } = totalsAgg[0] || {}

        return res.status(200).json({
            success: true,
            data: {
                summary: {
                    totalEmployees: total,
                    totalOldBasicPay,
                    totalNewBasicPay,
                    totalIncrementBudget,
                    avgIncrementPercent: totalOldBasicPay > 0 ? parseFloat(((totalIncrementBudget / totalOldBasicPay) * 100).toFixed(2)) : 0
                },
                revisions,
                pagination: { total, page: parseInt(page), limit: parseInt(limit), pages: Math.ceil(total / limit) }
            }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * REPORT 10: Cycle Comparison
 * Compare current cycle vs previous cycle — avg score, avg increment, grade distribution
 * GET /reports/cycle-comparison?currentCycleId=xxx&previousCycleId=xxx
 */
export const ReportCycleComparison = async (req, res) => {
    try {
        const { currentCycleId, previousCycleId } = req.query
        if (!currentCycleId || !previousCycleId)
            return res.status(400).json({ success: false, message: "Both currentCycleId and previousCycleId are required" })

        const visibleOrgIds = await resolveListOrgIds(req, req.query.organizationID)
        const orgMatch = visibleOrgIds ? { organizationID: { $in: visibleOrgIds.map(id => new mongoose.Types.ObjectId(id)) } } : {}
        const orgFilter = orgMatch

        const buildCycleStats = async (cycleId) => {
            const cycle = await AppraisalCycle.findOne({ _id: cycleId, ...orgFilter }).lean()
            if (!cycle) return null

            const [stats, gradeBreakdown] = await Promise.all([
                Appraisal.aggregate([
                    { $match: { appraisalCycleID: new mongoose.Types.ObjectId(cycleId), ...orgMatch, status: "Approved" } },
                    {
                        $group: {
                            _id: null,
                            totalApproved: { $sum: 1 },
                            avgFinalScore: { $avg: "$finalRatingScore" },
                            avgIncrementAmount: { $avg: "$incrementAmount" },
                            totalIncrementBudget: { $sum: "$incrementAmount" }
                        }
                    }
                ]),
                Appraisal.aggregate([
                    { $match: { appraisalCycleID: new mongoose.Types.ObjectId(cycleId), ...orgMatch, status: "Approved" } },
                    { $group: { _id: "$finalGrade", count: { $sum: 1 } } },
                    { $sort: { _id: 1 } }
                ])
            ])

            return {
                cycleId,
                cycleName: cycle.name,
                periodStart: cycle.periodStart,
                periodEnd: cycle.periodEnd,
                effectiveFrom: cycle.effectiveFrom,
                ...stats[0],
                gradeBreakdown: gradeBreakdown.reduce((acc, g) => { acc[g._id || "N/A"] = g.count; return acc }, {})
            }
        }

        const [current, previous] = await Promise.all([
            buildCycleStats(currentCycleId),
            buildCycleStats(previousCycleId)
        ])

        if (!current) return res.status(404).json({ success: false, message: "Current cycle not found" })
        if (!previous) return res.status(404).json({ success: false, message: "Previous cycle not found" })

        // Employees who appeared in both cycles — score change
        const commonEmployees = await Appraisal.aggregate([
            { $match: { appraisalCycleID: { $in: [new mongoose.Types.ObjectId(currentCycleId), new mongoose.Types.ObjectId(previousCycleId)] }, ...orgMatch, status: "Approved" } },
            { $group: { _id: "$employeeID", entries: { $push: { cycleId: "$appraisalCycleID", score: "$finalRatingScore", grade: "$finalGrade", increment: "$incrementAmount" } } } },
            { $match: { "entries.1": { $exists: true } } },  // only employees in both cycles
            { $project: { employeeID: "$_id", entries: 1 } }
        ])

        return res.status(200).json({
            success: true,
            data: { current, previous, commonEmployeesCount: commonEmployees.length }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * REPORT 11: KPI-wise Score Analysis
 * Average score per KPI across all employees in a cycle — shows which areas are weak/strong
 * GET /reports/kpi-analysis?cycleId=xxx
 */
export const ReportKpiAnalysis = async (req, res) => {
    try {
        const { cycleId, search } = req.query
        if (!cycleId) return res.status(400).json({ success: false, message: "cycleId is required" })

        const visibleOrgIds = await resolveListOrgIds(req, req.query.organizationID)
        const orgMatch = visibleOrgIds ? { organizationID: { $in: visibleOrgIds.map(id => new mongoose.Types.ObjectId(id)) } } : {}

        const result = await Appraisal.aggregate([
            { $match: { appraisalCycleID: new mongoose.Types.ObjectId(cycleId), ...orgMatch } },
            { $unwind: "$kpiScores" },
            {
                $group: {
                    _id: "$kpiScores.criteriaName",
                    weightage: { $first: "$kpiScores.weightage" },
                    maxScore: { $first: "$kpiScores.maxScore" },
                    avgSelfScore: { $avg: "$kpiScores.selfScore" },
                    avgManagerScore: { $avg: "$kpiScores.managerScore" },
                    avgHrAdjustedScore: { $avg: "$kpiScores.hrAdjustedScore" },
                    totalResponses: { $sum: { $cond: [{ $ne: ["$kpiScores.managerScore", null] }, 1, 0] } }
                }
            },
            {
                $project: {
                    criteriaName: "$_id",
                    weightage: 1, maxScore: 1, totalResponses: 1,
                    avgSelfScore: { $round: ["$avgSelfScore", 2] },
                    avgManagerScore: { $round: ["$avgManagerScore", 2] },
                    avgHrAdjustedScore: { $round: ["$avgHrAdjustedScore", 2] },
                    selfScorePercent: { $round: [{ $multiply: [{ $divide: ["$avgSelfScore", "$maxScore"] }, 100] }, 1] },
                    managerScorePercent: { $round: [{ $multiply: [{ $divide: ["$avgManagerScore", "$maxScore"] }, 100] }, 1] }
                }
            },
            ...(search && search.trim() ? [{ $match: { criteriaName: new RegExp(escapeRegex(search.trim()), 'i') } }] : []),
            { $sort: { managerScorePercent: 1 } }  // weakest KPIs first
        ])

        return res.status(200).json({ success: true, data: result })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * REPORT 12: Self vs Manager Score Variance
 * Employees where self-assessment vs manager score differs the most
 * GET /reports/score-variance?cycleId=xxx&threshold=15
 */
export const ReportScoreVariance = async (req, res) => {
    try {
        const { cycleId, threshold = 15, search, page = 1, limit = 50 } = req.query
        if (!cycleId) return res.status(400).json({ success: false, message: "cycleId is required" })

        const visibleOrgIds = await resolveListOrgIds(req, req.query.organizationID)
        const orgMatch = visibleOrgIds ? { organizationID: { $in: visibleOrgIds.map(id => new mongoose.Types.ObjectId(id)) } } : {}
        const skip = (parseInt(page) - 1) * parseInt(limit)

        const [agg] = await Appraisal.aggregate([
            {
                $match: {
                    appraisalCycleID: new mongoose.Types.ObjectId(cycleId),
                    ...orgMatch,
                    selfRatingScore: { $ne: null },
                    managerRatingScore: { $ne: null }
                }
            },
            {
                $project: {
                    employeeSnapshot: 1,
                    employeeName: {
                        $trim: {
                            input: {
                                $concat: [
                                    { $ifNull: ["$employeeSnapshot.firstname", ""] },
                                    " ",
                                    { $ifNull: ["$employeeSnapshot.lastname", ""] }
                                ]
                            }
                        }
                    },
                    departmentName: "$employeeSnapshot.departmentName",
                    empCode: "$employeeSnapshot.empCode",
                    selfRatingScore: 1,
                    managerRatingScore: 1,
                    finalRatingScore: 1,
                    finalGrade: 1,
                    status: 1,
                    variance: { $abs: { $subtract: ["$selfRatingScore", "$managerRatingScore"] } },
                    selfHigher: { $gt: ["$selfRatingScore", "$managerRatingScore"] }
                }
            },
            { $match: { variance: { $gte: parseFloat(threshold) } } },
            ...(search && search.trim() ? [{
                $match: {
                    $or: [
                        { employeeName: new RegExp(escapeRegex(search.trim()), 'i') },
                        { empCode: new RegExp(escapeRegex(search.trim()), 'i') },
                        { departmentName: new RegExp(escapeRegex(search.trim()), 'i') },
                    ]
                }
            }] : []),
            { $sort: { variance: -1 } },
            {
                $facet: {
                    data: [{ $skip: skip }, { $limit: parseInt(limit) }],
                    totalCount: [{ $count: "count" }],
                }
            }
        ])

        const result = agg?.data || []
        const total = agg?.totalCount?.[0]?.count || 0

        return res.status(200).json({
            success: true,
            data: result,
            pagination: { total, page: parseInt(page), limit: parseInt(limit), pages: Math.ceil(total / limit) },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  INCREMENT LETTER — MIGRATED TO THE LETTER ENGINE (Phase 5b)
// ═══════════════════════════════════════════════════════════════════════════════
//
// `GET /increment-letter/:id` and `utils/incrementLetterTemplate.js` are GONE.
//
// They were a second, parallel letter engine: a 292-line hardcoded HTML template with the
// company header, the signature block and the reference-number format ("HR/APPR/<code>/
// <year>") baked into source. It bypassed the Template Library entirely, so a company
// could not change one word of it; it allocated no reference number from the real series;
// and it persisted NOTHING — the letter it "generated" existed only as a .html file in the
// user's Downloads folder, invisible to the letter history, to the document vault and to
// any audit.
//
// The increment letter is now an ordinary letter type (`key: 'increment'`), auto-issued by
// the `appraisal.completed` trigger in HandleApproveAppraisal above, with a real reference
// number, a stored record and a vault copy. HR issues one by hand from Issue Letter, and
// the employee reads theirs under My Letters.
//
// `letterGeneratedAt` / `letterGeneratedBy` on Appraisal are still written — by the
// trigger — so nothing that reads them broke.

/**
 * REPORT 13: 9-Box Grid (performance x potential)
 * GET /reports/nine-box?cycleId=xxx&organizationID=yyy
 *
 * Closes roadmap gap #5 — Keka and Darwinbox both ship this and DigitalBrandAI's rating
 * distribution was one-dimensional (grade only).
 *
 * Scores off `finalRatingScore ?? managerRatingScore` on purpose: finalRatingScore only
 * exists once HR has approved, and the grid is most useful DURING calibration, while the
 * conversation about who sits where is still open. Potential resolves
 * `hrPotentialRating ?? potentialRating`, mirroring how finalGrade already overrides
 * originalGrade on the performance axis.
 *
 * Employees missing either axis are not silently dropped — they come back in `unrated`
 * with which axis is missing, because "nobody rated potential for half the org" is the
 * single most likely reason this report looks wrong, and it should say so itself.
 */
export const ReportNineBox = async (req, res) => {
    try {
        const { cycleId } = req.query
        if (!cycleId) return res.status(400).json({ success: false, message: "cycleId is required" })

        const visibleOrgIds = await resolveListOrgIds(req, req.query.organizationID)
        const orgMatch = visibleOrgIds ? { organizationID: { $in: visibleOrgIds.map(id => new mongoose.Types.ObjectId(id)) } } : {}

        const rows = await Appraisal.find({
            appraisalCycleID: cycleId,
            ...orgMatch,
            status: { $in: ["Manager-Pending", "HR-Pending", "Approved"] }
        })
            .select('employeeSnapshot finalRatingScore managerRatingScore finalGrade potentialRating hrPotentialRating potentialRemark organizationID')
            .populate('organizationID', 'name')
            .lean()

        // grid[potentialBand][performanceBand] -> employees
        const grid = {}
        for (const pot of ["High", "Medium", "Low"]) {
            grid[pot] = {}
            for (const perf of ["Low", "Medium", "High"]) {
                grid[pot][perf] = { label: NINE_BOX_LABELS[pot][perf], count: 0, employees: [] }
            }
        }

        const unrated = []
        for (const a of rows) {
            const score = a.finalRatingScore ?? a.managerRatingScore ?? null
            const potential = a.hrPotentialRating ?? a.potentialRating ?? null
            const person = {
                appraisalId: a._id,
                empCode: a.employeeSnapshot?.empCode || "",
                name: `${a.employeeSnapshot?.firstname || ""} ${a.employeeSnapshot?.lastname || ""}`.trim(),
                department: a.employeeSnapshot?.departmentName || "",
                designation: a.employeeSnapshot?.designationName || "",
                organizationName: a.organizationID?.name || "",
                ratingScore: score,
                finalGrade: a.finalGrade || "",
                potentialRating: potential,
                potentialRemark: a.potentialRemark || ""
            }

            const cell = nineBoxCell(score, potential)
            if (!cell) {
                unrated.push({
                    ...person,
                    missing: [score === null ? "performance" : null, potential === null ? "potential" : null].filter(Boolean)
                })
                continue
            }
            const bucket = grid[cell.potentialBand][cell.performanceBand]
            bucket.count++
            bucket.employees.push({ ...person, boxLabel: cell.label })
        }

        const placed = rows.length - unrated.length
        return res.status(200).json({
            success: true,
            data: {
                grid,
                unrated,
                summary: {
                    total: rows.length,
                    placed,
                    unratedCount: unrated.length,
                    // The most common failure mode, surfaced rather than left to be inferred
                    // from an empty-looking grid.
                    missingPotential: unrated.filter(u => u.missing.includes("potential")).length
                }
            }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * REPORT 14: 360 Review Completion
 * GET /reports/peer-review-status?cycleId=xxx&organizationID=yyy
 *
 * Who has been nominated, who has answered, and who is still sitting on an invitation —
 * the operational question HR actually has while a 360 round is open. Reviewer NAMES are
 * included: this is an HR-only report, and HR is never anonymised (see the anonymity
 * contract in PeerReview.controller.js).
 */
export const ReportPeerReviewStatus = async (req, res) => {
    try {
        const { cycleId } = req.query
        if (!cycleId) return res.status(400).json({ success: false, message: "cycleId is required" })

        const visibleOrgIds = await resolveListOrgIds(req, req.query.organizationID)
        const orgMatch = visibleOrgIds ? { organizationID: { $in: visibleOrgIds.map(id => new mongoose.Types.ObjectId(id)) } } : {}

        const reviews = await PeerReview.find({ appraisalCycleID: cycleId, ...orgMatch })
            .select('employeeID reviewerName reviewerType status submittedAt nominatedAt')
            .populate('employeeID', 'firstname lastname empCode')
            .lean()

        // subject -> their reviewers
        const bySubject = new Map()
        for (const r of reviews) {
            const key = String(r.employeeID?._id || r.employeeID)
            const entry = bySubject.get(key) || {
                employeeID: key,
                empCode: r.employeeID?.empCode || "",
                name: `${r.employeeID?.firstname || ""} ${r.employeeID?.lastname || ""}`.trim(),
                invited: 0, submitted: 0, declined: 0, reviewers: []
            }
            if (r.status === "Invited") entry.invited++
            else if (r.status === "Submitted") entry.submitted++
            else if (r.status === "Declined") entry.declined++
            entry.reviewers.push({
                reviewerName: r.reviewerName,
                reviewerType: r.reviewerType,
                status: r.status,
                submittedAt: r.submittedAt,
                nominatedAt: r.nominatedAt
            })
            bySubject.set(key, entry)
        }

        const data = [...bySubject.values()].sort((a, b) => b.invited - a.invited)
        return res.status(200).json({
            success: true,
            data,
            summary: {
                subjectsWithReviewers: data.length,
                totalNominations: reviews.length,
                submitted: reviews.filter(r => r.status === "Submitted").length,
                pending: reviews.filter(r => r.status === "Invited").length,
                declined: reviews.filter(r => r.status === "Declined").length
            }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  BONUS PAYOUT
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * POST /pay-bonus
 * HR/Admin pays one-time bonus by creating/updating an Incentive record.
 * Body: { appraisalId, month, year, bonusAmountOverride (optional) }
 */
export const HandlePayBonus = async (req, res) => {
    try {
        const { appraisalId, month, year, bonusAmountOverride } = req.body
        const orgID = req.ORGID
        const performedBy = req.HRid || req.AdminId || null

        if (!appraisalId) return res.status(400).json({ success: false, message: "appraisalId is required" })
        if (!month || !year) return res.status(400).json({ success: false, message: "month and year are required" })

        const visibleOrgIds = await getVisibleOrgIds(req)
        const orgFilter = visibleOrgIds ? { organizationID: { $in: visibleOrgIds } } : {}

        const appraisal = await Appraisal.findOne({ _id: appraisalId, ...orgFilter, status: "Approved" })
        if (!appraisal) return res.status(404).json({ success: false, message: "Approved appraisal not found" })
        if (appraisal.bonusPaid) return res.status(400).json({ success: false, message: "Bonus already paid for this appraisal" })

        const finalBonusAmount = bonusAmountOverride !== undefined
            ? parseFloat(bonusAmountOverride)
            : (appraisal.bonusAmount || 0)

        if (!finalBonusAmount || finalBonusAmount <= 0)
            return res.status(400).json({
                success: false,
                message: "No bonus amount configured. Set bonusAmountOverride or configure bonusType/bonusValue in template increment rules."
            })

        const { Incentive } = await import('../models/Incentive.model.js')

        // Upsert: add bonus on top of any existing incentive for that month/year
        const incentive = await Incentive.findOneAndUpdate(
            { employee: appraisal.employeeID, month: parseInt(month), year: parseInt(year), organizationID: orgID },
            {
                $inc: { amount: finalBonusAmount },
                $set: {
                    remarks:       `Performance bonus — Grade: ${appraisal.finalGrade || 'N/A'}, Score: ${appraisal.finalRatingScore || 'N/A'}`,
                    createdByType: "HR",
                    createdById:   performedBy
                }
            },
            { upsert: true, new: true }
        )

        await Appraisal.findByIdAndUpdate(appraisalId, {
            bonusPaid:      true,
            bonusPaidAt:    new Date(),
            bonusPaidMonth: parseInt(month),
            bonusPaidYear:  parseInt(year),
            incentiveID:    incentive._id,
            bonusAmount:    finalBonusAmount
        })

        logAction(req, "CREATE", "Appraisal", appraisalId, "Appraisal", {},
            { bonusPaid: true, bonusAmount: finalBonusAmount, month, year },
            `Performance bonus ₹${finalBonusAmount} paid for ${month}/${year}`)
        logSalaryAction(
            req, "CREATE", "Appraisal", appraisalId, "Appraisal",
            {}, { bonusPaid: true, bonusAmount: finalBonusAmount, month, year },
            `Performance bonus ₹${finalBonusAmount} paid for ${month}/${year}`,
            {},
            {
                employeeID:     appraisal.employeeID,
                eventType:      "BONUS_PAID",
                source:         "Appraisal",
                sourceRef:      appraisalId,
                sourceModel:    "Appraisal",
                bonusAmount:    finalBonusAmount,
                effectiveMonth: parseInt(month),
                effectiveYear:  parseInt(year),
            }
        )
        return res.status(200).json({
            success: true,
            message: `Bonus of ₹${finalBonusAmount} added to ${month}/${year} incentive`,
            incentive
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  SALARY REVISION HISTORY
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * GET /revision-history/:employeeId
 * Full salary revision trail across all appraisal cycles for one employee.
 * Pulls from Appraisal.revisionHistory[] — immutable append-only audit log.
 * Employees see only their own; HR/Admin see any.
 */
export const HandleGetSalaryRevisionHistory = async (req, res) => {
    try {
        const { employeeId } = req.params

        const visibleOrgIds = await getVisibleOrgIds(req)
        const orgFilter = visibleOrgIds ? { organizationID: { $in: visibleOrgIds } } : {}

        const targetEmployee = (req.userType === "Employee" || req.EMrole === "Employee")
            ? (req.EMid || req.userId)   // VerifyAnyAuthenticatedUser sets userId, not EMid
            : employeeId

        if (!targetEmployee) return res.status(400).json({ success: false, message: "employeeId is required" })

        // Scope-check the SUBJECT, not just the rows.
        //
        // This route is open to any authenticated user and takes the employee id straight from
        // the URL, so the org filter has to be applied to the person being asked about — the
        // per-collection filters below missed the SalaryRevision query entirely, which handed
        // anyone with a session the full CTC history of any employee in any organization just
        // by editing the id. An employee reading their OWN history is exempt: targetEmployee is
        // forced to their own id above, so there is nothing to check.
        const isSelf = (req.userType === "Employee" || req.EMrole === "Employee")
        if (!isSelf && visibleOrgIds) {
            const subject = await Employee.findById(targetEmployee).select("organizationID").lean()
            if (!subject) return res.status(404).json({ success: false, message: "Employee not found" })
            const allowed = visibleOrgIds.some(id => String(id) === String(subject.organizationID))
            if (!allowed) return res.status(403).json({ success: false, message: "Not authorized for this employee's organization" })
        }

        const appraisals = await Appraisal.find({
            employeeID: targetEmployee,
            ...orgFilter,
            status: "Approved",
            'revisionHistory.0': { $exists: true }
        })
            .populate('appraisalCycleID', 'name periodType periodStart periodEnd effectiveFrom')
            .select('appraisalCycleID employeeSnapshot revisionHistory bonusAmount bonusPaid bonusPaidMonth bonusPaidYear effectiveFrom finalGrade finalRatingScore incrementType incrementValue incrementAmount approvedAt')
            .sort({ approvedAt: -1 })
            .lean()

        // Flatten all revision events across all appraisal cycles into a single timeline
        const flatHistory = []
        for (const a of appraisals) {
            for (const rev of (a.revisionHistory || [])) {
                flatHistory.push({
                    source:           "appraisal",
                    appraisalId:      a._id,
                    cycleName:        a.appraisalCycleID?.name || "",
                    periodStart:      a.appraisalCycleID?.periodStart,
                    periodEnd:        a.appraisalCycleID?.periodEnd,
                    effectiveFrom:    a.effectiveFrom || a.appraisalCycleID?.effectiveFrom,
                    finalGrade:       a.finalGrade,
                    finalRatingScore: a.finalRatingScore,
                    incrementType:    a.incrementType,
                    incrementValue:   a.incrementValue,
                    incrementAmount:  a.incrementAmount,
                    bonusAmount:      a.bonusAmount,
                    bonusPaid:        a.bonusPaid,
                    bonusPaidMonth:   a.bonusPaidMonth,
                    bonusPaidYear:    a.bonusPaidYear,
                    ...rev
                })
            }
        }

        // Also include manual salary revisions from the SalaryRevision module (Approved + Applied).
        // Org-filtered like every other query here — it was the one that wasn't.
        const manualRevisions = await SalaryRevision.find({
            employee: targetEmployee,
            ...orgFilter,
            status: { $in: ["Approved", "Applied"] }
        }).sort({ effectiveFrom: -1 }).lean()

        for (const r of manualRevisions) {
            flatHistory.push({
                source:        "manual",
                revisionId:    r._id,
                effectiveFrom: r.effectiveFrom,
                oldCTC:        r.oldCTC,
                newCTC:        r.newCTC,
                reason:        r.reason,
                status:        r.status,
                revisedAt:     r.approvedAt || r.createdAt,
                appliedToMonth: r.appliedToMonth,
                appliedToYear:  r.appliedToYear
            })
        }

        flatHistory.sort((a, b) => new Date(b.revisedAt || b.effectiveFrom) - new Date(a.revisedAt || a.effectiveFrom))

        return res.status(200).json({
            success: true,
            data: { employeeId: targetEmployee, totalRevisions: flatHistory.length, history: flatHistory }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}
