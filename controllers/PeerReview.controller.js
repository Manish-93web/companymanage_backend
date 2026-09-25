import { PeerReview } from '../models/PeerReview.model.js'
import { Appraisal } from '../models/Appraisal.model.js'
import { AppraisalCycle } from '../models/AppraisalCycle.model.js'
import { AppraisalTemplate } from '../models/AppraisalTemplate.model.js'
import { Employee } from '../models/Employee.model.js'
import { logAction } from '../utils/logger.js'
import { resolveListOrgIds, isOrgInScope } from '../utils/orgScopeGuard.js'
import { resolveManagedEmployeeIDs } from '../utils/managerTeamScope.js'
import { computeWeightedScore } from '../utils/appraisalScoring.js'
import mongoose from 'mongoose'

// Case-insensitive substring search — same escaping convention as SalarySet.controller.js.
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const EMP_SELECT = 'firstname lastname empCode organizationID'

/**
 * How many reviews must be in before anonymous review CONTENT is released to the subject
 * or their manager.
 *
 * Without a floor, anonymity is theatre: with one submitted review, whoever can see the
 * nomination list can attribute the single response immediately. Two is the conventional
 * minimum and the point at which unattributed responses stop being self-identifying.
 * HR/Admin always see everything, threshold or not — they own the process and need
 * identity to spot collusion.
 */
const ANON_MIN_REVIEWS = 2

// ═══════════════════════════════════════════════════════════════════════════════
//  AUTHORIZATION
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * May this caller NOMINATE or REMOVE reviewers on `employeeID`'s appraisal?
 *
 * Two tiers only — deliberately NOT three:
 *   1. HR / Admin — anyone inside their org scope.
 *   2. Manager    — their resolved team only.
 *
 * The subject themselves is excluded on purpose. Self-nomination of raters would need to
 * expose a company-wide employee picker to every employee, and letting people choose who
 * grades them is exactly the bias 360° exists to counter. "Manager selects raters" is the
 * standard flow. If self-nomination is wanted later it should be a SUGGESTION queue the
 * manager approves, not a direct write.
 *
 * Never hand-rolls a reportingManagerIDs query — API_ARCHITECTURE.md §5 Shape D — and
 * deliberately applies NO org filter to the manager branch: a cross-org or matrix manager's
 * report sits in a sibling company, and filtering by the caller's own subtree would 403
 * a documented, supported relationship (Docs/CROSS_ORG_MANAGERS.md, and the §5b bug).
 */
const canManageReviewersFor = async (req, employeeID) => {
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

/** May this caller READ the 360° panel on `employeeID`'s appraisal? Adds self to the above. */
const canViewReviewsFor = async (req, employeeID) => {
    if (!employeeID) return false
    if (req.EMid && String(req.EMid) === String(employeeID)) return true
    return await canManageReviewersFor(req, employeeID)
}

/** True when the caller is the process owner, who is never subject to anonymity stripping. */
const isProcessOwner = (req) => !!(req.HRid || req.AdminId)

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
    } catch { /* a missing name is never worth failing a nomination over */ }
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

const paginate = (q) => {
    const page = Math.max(1, parseInt(q.page) || 1)
    const limit = Math.max(1, Math.min(200, parseInt(q.limit) || 20))
    return { page, limit, skip: (page - 1) * limit }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  AGGREGATION
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Recompute `Appraisal.peerScores[]` + `peerRatingScore` from every SUBMITTED review.
 *
 * Called after every submit, decline and delete so the appraisal always carries a current
 * aggregate and the appraisal screens need exactly one read. Idempotent: recomputes from
 * scratch rather than incrementing, so a delete or a re-submit can never leave a stale mean.
 *
 * Per-criterion HR adjustments already recorded on the appraisal are PRESERVED — HR having
 * moderated the peer half must survive a late reviewer submitting.
 *
 * Exported because it is the one piece of PeerReview logic another module would legitimately
 * need (e.g. a repair script after a bulk data fix).
 */
export const recomputePeerAggregate = async (appraisalID) => {
    const appraisal = await Appraisal.findById(appraisalID).select('peerScores').lean()
    if (!appraisal) return null

    const submitted = await PeerReview.find({ appraisalID, status: 'Submitted' }).select('scores').lean()

    // criteriaName → running mean. Keyed by name rather than index because different
    // reviewers can hold snapshots taken at different times; only rows that share a name
    // are the same question.
    const byCriterion = new Map()
    for (const review of submitted) {
        for (const row of (review.scores || [])) {
            if (row.score === null || row.score === undefined || isNaN(row.score)) continue
            const key = row.criteriaName
            const acc = byCriterion.get(key) || {
                criteriaName: key,
                description: row.description || "",
                weightage: row.weightage,
                maxScore: row.maxScore,
                sum: 0,
                count: 0
            }
            acc.sum += Number(row.score)
            acc.count += 1
            byCriterion.set(key, acc)
        }
    }

    const existingHrAdjustments = new Map(
        (appraisal.peerScores || []).map(p => [p.criteriaName, p.hrAdjustedScore])
    )

    const peerScores = [...byCriterion.values()].map(a => ({
        criteriaName: a.criteriaName,
        description: a.description,
        weightage: a.weightage,
        maxScore: a.maxScore,
        peerScore: parseFloat((a.sum / a.count).toFixed(2)),
        reviewCount: a.count,
        hrAdjustedScore: existingHrAdjustments.get(a.criteriaName) ?? null
    }))

    const peerRatingScore = computeWeightedScore(peerScores, 'peerScore')

    // $set, never .save() — save() revalidates the WHOLE document, which fails on legacy
    // appraisals predating fields added since (project_save_revalidates_whole_document).
    await Appraisal.findByIdAndUpdate(appraisalID, { $set: { peerScores, peerRatingScore } }, { runValidators: true })
    return { peerScores, peerRatingScore }
}

/**
 * The question set one reviewer answers, snapshotted at nomination time.
 * Falls back to the template's own KPI criteria when no separate peer question set is
 * configured — see AppraisalTemplate.peerCriteria on why a separate set is usually better.
 */
const buildReviewerScoreRows = (template) => {
    const source = (template?.peerCriteria?.length ? template.peerCriteria : template?.criteria) || []
    return source.map(c => ({
        criteriaName: c.name,
        description: c.description || "",
        weightage: c.weightage,
        maxScore: c.maxScore,
        score: null,
        remark: ""
    }))
}

// ═══════════════════════════════════════════════════════════════════════════════
//  NOMINATION
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * POST /nominate — add one or more reviewers to an appraisal.
 * Body: { appraisalId, reviewers: [{ reviewerID, reviewerType }] }
 *
 * Partial success by design: nominating five people should not fail wholesale because one
 * of them is already nominated. Every rejected row comes back in `skipped` with a reason.
 */
export const HandleNominateReviewers = async (req, res) => {
    try {
        const { appraisalId, reviewers } = req.body

        if (!appraisalId) return res.status(400).json({ success: false, message: "appraisalId is required" })
        if (!Array.isArray(reviewers) || reviewers.length === 0)
            return res.status(400).json({ success: false, message: "At least one reviewer is required" })

        const appraisal = await Appraisal.findById(appraisalId)
        if (!appraisal) return res.status(404).json({ success: false, message: "Appraisal not found" })

        if (!(await canManageReviewersFor(req, appraisal.employeeID)))
            return res.status(403).json({ success: false, message: "You are not authorized to nominate reviewers for this appraisal" })

        if (!appraisal.peerReviewConfig?.enabled)
            return res.status(400).json({ success: false, message: "360° review is not enabled on this appraisal's template" })

        if (["Approved", "Rejected"].includes(appraisal.status))
            return res.status(400).json({ success: false, message: `This appraisal is already ${appraisal.status} — reviewers can no longer be added` })

        const cycle = await AppraisalCycle.findById(appraisal.appraisalCycleID).select('status name').lean()
        if (cycle && cycle.status === "Closed")
            return res.status(400).json({ success: false, message: "This appraisal cycle is closed" })

        const template = await AppraisalTemplate.findById(appraisal.templateID).select('criteria peerCriteria').lean()
        if (!template) return res.status(404).json({ success: false, message: "Appraisal template not found" })

        const scoreRows = buildReviewerScoreRows(template)
        if (scoreRows.length === 0)
            return res.status(400).json({ success: false, message: "This template has no questions for peer reviewers to answer" })

        const actorName = await resolveActorName(req)
        const created = []
        const skipped = []

        for (const r of reviewers) {
            const reviewerID = r?.reviewerID
            if (!reviewerID) { skipped.push({ reviewerID, reason: "Missing reviewerID" }); continue }

            if (String(reviewerID) === String(appraisal.employeeID)) {
                skipped.push({ reviewerID, reason: "An employee cannot be their own peer reviewer" })
                continue
            }

            // No org filter: cross-company peer review is legitimate inside a group, exactly
            // as cross-org reporting is. The reviewer must simply be a real, active employee.
            const reviewer = await Employee.findById(reviewerID).select('firstname lastname status').lean()
            if (!reviewer) { skipped.push({ reviewerID, reason: "Employee not found" }); continue }
            if (reviewer.status !== "Active") {
                skipped.push({ reviewerID, reason: `Employee is ${reviewer.status} and cannot be asked for a review` })
                continue
            }

            const exists = await PeerReview.findOne({ appraisalID: appraisalId, reviewerID })
            if (exists) { skipped.push({ reviewerID, reason: "Already nominated" }); continue }

            const doc = await PeerReview.create({
                appraisalID: appraisal._id,
                employeeID: appraisal.employeeID,
                organizationID: appraisal.organizationID,
                appraisalCycleID: appraisal.appraisalCycleID,
                reviewerID,
                reviewerName: `${reviewer.firstname || ''} ${reviewer.lastname || ''}`.trim(),
                reviewerType: r.reviewerType || "Peer",
                nominatedBy: req.EMid || req.HRid || req.AdminId || null,
                nominatedByName: actorName,
                nominatedByRole: req.Role || "",
                nominatedByModel: req.HRid ? 'HumanResources' : 'Employee',
                nominatedAt: new Date(),
                status: "Invited",
                scores: scoreRows
            })
            created.push(doc)
        }

        if (created.length > 0) {
            logAction(
                req, "CREATE", "PeerReview", appraisal._id, "Appraisal", {},
                { nominated: created.length },
                `Nominated ${created.length} 360° reviewer(s)`
            )
        }

        return res.status(200).json({
            success: true,
            message: `${created.length} reviewer(s) nominated${skipped.length ? `, ${skipped.length} skipped` : ""}`,
            data: created,
            skipped
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * DELETE /delete/:id — remove a nomination.
 * A SUBMITTED review can be removed too (a reviewer who should never have been asked), but
 * doing so re-aggregates immediately so the score stops reflecting it.
 */
export const HandleDeletePeerReview = async (req, res) => {
    try {
        const review = await PeerReview.findById(req.params.id)
        if (!review) return res.status(404).json({ success: false, message: "Peer review not found" })

        if (!(await canManageReviewersFor(req, review.employeeID)))
            return res.status(403).json({ success: false, message: "You are not authorized to remove this reviewer" })

        const appraisal = await Appraisal.findById(review.appraisalID).select('status').lean()
        if (appraisal && ["Approved", "Rejected"].includes(appraisal.status))
            return res.status(400).json({ success: false, message: `This appraisal is already ${appraisal.status} — its reviewers can no longer be changed` })

        const wasSubmitted = review.status === "Submitted"
        await PeerReview.findByIdAndDelete(req.params.id)

        // Only a submitted review was ever part of the aggregate, but recomputing either way
        // costs one query and removes a class of "did I need to?" mistakes.
        await recomputePeerAggregate(review.appraisalID)

        logAction(
            req, "DELETE", "PeerReview", review._id, "PeerReview",
            { reviewerName: review.reviewerName, status: review.status }, {},
            `Removed 360° reviewer${wasSubmitted ? " (their submitted review was withdrawn from the score)" : ""}`
        )
        return res.status(200).json({ success: true, message: "Reviewer removed" })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  THE REVIEWER'S OWN QUEUE
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * GET /my-pending — everything the caller has been asked to review.
 * Query: status (default Invited), cycleId, search, page, limit
 *
 * Deliberately never exposes the subject's scores — a reviewer sees who they must review
 * and the questions, never how anyone else rated them.
 */
export const HandleGetMyPendingReviews = async (req, res) => {
    try {
        if (!requireEmployeeIdentity(req, res)) return

        const query = { reviewerID: new mongoose.Types.ObjectId(String(req.EMid)) }
        query.status = req.query.status || "Invited"
        if (req.query.cycleId) query.appraisalCycleID = req.query.cycleId

        const { page, limit, skip } = paginate(req.query)

        let rows = await PeerReview.find(query)
            .populate('employeeID', EMP_SELECT)
            .populate('appraisalCycleID', 'name periodStart periodEnd status managerReviewDeadline')
            .sort({ nominatedAt: -1 })
            .skip(skip).limit(limit)
        const total = await PeerReview.countDocuments(query)

        // Search is applied on the populated subject's name, which cannot be expressed as a
        // find() filter on this collection. Page-local by design: the reviewer's own queue is
        // a handful of rows, so a full aggregation pipeline would be cost for no benefit.
        if (req.query.search && req.query.search.trim()) {
            const re = new RegExp(escapeRegex(req.query.search.trim()), 'i')
            rows = rows.filter(r => re.test(`${r.employeeID?.firstname || ''} ${r.employeeID?.lastname || ''} ${r.employeeID?.empCode || ''}`))
        }

        return res.status(200).json({
            success: true,
            data: rows,
            pagination: { total, page, limit, pages: Math.ceil(total / limit) }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * GET /one/:id — the review form.
 * Only the nominated reviewer may open it: this is the one place review content is
 * attributable, so nobody else has any business here (HR reads content through
 * /for-appraisal, which is where the anonymity contract is applied).
 */
export const HandleGetPeerReviewById = async (req, res) => {
    try {
        const review = await PeerReview.findById(req.params.id)
            .populate('employeeID', EMP_SELECT)
            .populate('appraisalCycleID', 'name periodStart periodEnd status managerReviewDeadline')
        if (!review) return res.status(404).json({ success: false, message: "Peer review not found" })

        if (!req.EMid || String(review.reviewerID) !== String(req.EMid))
            return res.status(403).json({ success: false, message: "This review was not assigned to you" })

        return res.status(200).json({ success: true, data: review })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * POST /submit — the reviewer submits (or re-edits) their review.
 * Body: { reviewId, scores: [{ criteriaName, score, remark }], strengths, improvements, overallRemark }
 *
 * Re-editable until the appraisal leaves the review window, because a reviewer noticing a
 * mistake immediately after submitting is far more common than one gaming the system.
 */
export const HandleSubmitPeerReview = async (req, res) => {
    try {
        const { reviewId, scores, strengths, improvements, overallRemark } = req.body

        if (!reviewId) return res.status(400).json({ success: false, message: "reviewId is required" })
        if (!Array.isArray(scores)) return res.status(400).json({ success: false, message: "scores array is required" })

        const review = await PeerReview.findById(reviewId)
        if (!review) return res.status(404).json({ success: false, message: "Peer review not found" })

        if (!req.EMid || String(review.reviewerID) !== String(req.EMid))
            return res.status(403).json({ success: false, message: "This review was not assigned to you" })

        if (review.status === "Declined")
            return res.status(400).json({ success: false, message: "You declined this review. Ask the nominator to re-invite you if that was a mistake." })

        const appraisal = await Appraisal.findById(review.appraisalID).select('status appraisalCycleID').lean()
        if (!appraisal) return res.status(404).json({ success: false, message: "The appraisal this review belongs to no longer exists" })
        if (["Approved", "Rejected"].includes(appraisal.status))
            return res.status(400).json({ success: false, message: `This appraisal is already ${appraisal.status} — reviews can no longer be submitted` })

        const cycle = await AppraisalCycle.findById(appraisal.appraisalCycleID).select('status managerReviewDeadline').lean()
        if (cycle?.status === "Closed")
            return res.status(400).json({ success: false, message: "This appraisal cycle is closed" })
        if (cycle?.managerReviewDeadline) {
            // Peer input has to be in before the manager writes their review for it to be
            // worth collecting, so it shares the manager's deadline rather than inventing a
            // second one. Allowed until the end of the deadline day, as everywhere else here.
            const deadline = new Date(cycle.managerReviewDeadline)
            deadline.setHours(23, 59, 59, 999)
            if (new Date() > deadline)
                return res.status(400).json({ success: false, message: "The review deadline for this cycle has passed" })
        }

        // Merge onto the frozen question snapshot — never rebuild it from the template, or a
        // template edited since nomination would silently change what this reviewer answered.
        let scoredCount = 0
        const updatedScores = (review.scores || []).map(existing => {
            const row = existing.toObject ? existing.toObject() : existing
            const submitted = scores.find(s => s.criteriaName === row.criteriaName)
            if (!submitted || submitted.score === undefined || submitted.score === null || submitted.score === "") {
                if (row.score !== null && row.score !== undefined) scoredCount++
                return row
            }
            const score = Number(submitted.score)
            if (isNaN(score) || score < 0 || score > row.maxScore)
                throw new Error(`Score for "${row.criteriaName}" must be between 0 and ${row.maxScore}`)
            scoredCount++
            return { ...row, score, remark: submitted.remark || "" }
        })

        if (scoredCount === 0)
            return res.status(400).json({ success: false, message: "Score at least one question before submitting" })

        const ratingScore = computeWeightedScore(updatedScores, 'score')

        const updated = await PeerReview.findByIdAndUpdate(reviewId, {
            $set: {
                scores: updatedScores,
                ratingScore,
                strengths: strengths || "",
                improvements: improvements || "",
                overallRemark: overallRemark || "",
                status: "Submitted",
                submittedAt: new Date(),
                declineReason: "",
                declinedAt: null
            }
        }, { new: true, runValidators: true })

        await recomputePeerAggregate(review.appraisalID)

        logAction(
            req, "UPDATE", "PeerReview", reviewId, "PeerReview",
            { status: review.status }, { status: "Submitted" },
            `360° review submitted`
        )
        return res.status(200).json({ success: true, message: "Review submitted", data: updated })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * POST /decline — the reviewer declines the invitation.
 * Body: { reviewId, declineReason }
 *
 * A real need: "I've never worked with this person" is a better answer than a guessed
 * rating, and forcing a response is how 360° data becomes noise.
 */
export const HandleDeclinePeerReview = async (req, res) => {
    try {
        const { reviewId, declineReason } = req.body
        if (!reviewId) return res.status(400).json({ success: false, message: "reviewId is required" })

        const review = await PeerReview.findById(reviewId)
        if (!review) return res.status(404).json({ success: false, message: "Peer review not found" })

        if (!req.EMid || String(review.reviewerID) !== String(req.EMid))
            return res.status(403).json({ success: false, message: "This review was not assigned to you" })

        const wasSubmitted = review.status === "Submitted"

        await PeerReview.findByIdAndUpdate(reviewId, {
            $set: {
                status: "Declined",
                declineReason: declineReason || "",
                declinedAt: new Date()
            }
        }, { runValidators: true })

        // Declining after submitting is a legitimate retraction, so the aggregate has to drop
        // what was already counted.
        if (wasSubmitted) await recomputePeerAggregate(review.appraisalID)

        logAction(
            req, "UPDATE", "PeerReview", reviewId, "PeerReview",
            { status: review.status }, { status: "Declined" },
            `360° review declined`
        )
        return res.status(200).json({ success: true, message: "Review declined" })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  READING THE PANEL
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * GET /for-appraisal?appraisalId= — the whole 360° panel for one appraisal.
 *
 * THE ANONYMITY CONTRACT, in one place so it cannot drift:
 *
 *   - The NOMINATION LIST always carries names, for everyone who may see the panel. The
 *     manager picked these people and has to be able to chase them; hiding the list would
 *     make the feature unusable without protecting anything.
 *   - Review CONTENT (scores, comments) is what gets protected. When the appraisal is
 *     anonymous and the caller is not HR/Admin, content comes back with no reviewer
 *     identity, and only once ANON_MIN_REVIEWS reviews are in — below that, one
 *     unattributed response next to a list showing exactly one "Submitted" is not
 *     anonymous at all.
 *   - HR/Admin always see identities. They own the process and need them to spot collusion.
 */
export const HandleGetPeerReviewsForAppraisal = async (req, res) => {
    try {
        const { appraisalId } = req.query
        if (!appraisalId) return res.status(400).json({ success: false, message: "appraisalId is required" })

        const appraisal = await Appraisal.findById(appraisalId)
            .select('employeeID organizationID peerScores peerRatingScore peerReviewConfig status')
            .lean()
        if (!appraisal) return res.status(404).json({ success: false, message: "Appraisal not found" })

        if (!(await canViewReviewsFor(req, appraisal.employeeID)))
            return res.status(403).json({ success: false, message: "You are not authorized to view this appraisal's 360° reviews" })

        const rows = await PeerReview.find({ appraisalID: appraisalId })
            .populate('reviewerID', EMP_SELECT)
            .sort({ nominatedAt: 1 })
            .lean()

        const anonymous = appraisal.peerReviewConfig?.anonymous !== false
        const owner = isProcessOwner(req)
        const submitted = rows.filter(r => r.status === "Submitted")
        // Anonymity applies to everyone who is not the process owner — INCLUDING the manager
        // who nominated them. Knowing who was asked is not the same as knowing who said what.
        const stripIdentity = anonymous && !owner
        const contentWithheld = stripIdentity && submitted.length > 0 && submitted.length < ANON_MIN_REVIEWS

        const reviewers = rows.map(r => ({
            _id: r._id,
            reviewerID: r.reviewerID?._id || r.reviewerID,
            reviewerName: r.reviewerName,
            reviewerType: r.reviewerType,
            status: r.status,
            submittedAt: r.submittedAt,
            declinedAt: r.declinedAt,
            declineReason: r.declineReason,
            nominatedByName: r.nominatedByName
        }))

        const reviews = contentWithheld ? [] : submitted.map(r => ({
            _id: r._id,
            // Identity is DROPPED, not blanked to "", so a client cannot accidentally render
            // an empty name where a real one is expected and imply the reviewer had none.
            ...(stripIdentity ? {} : { reviewerID: r.reviewerID?._id || r.reviewerID, reviewerName: r.reviewerName }),
            reviewerType: r.reviewerType,
            scores: r.scores,
            ratingScore: r.ratingScore,
            strengths: r.strengths,
            improvements: r.improvements,
            overallRemark: r.overallRemark,
            submittedAt: r.submittedAt
        }))

        return res.status(200).json({
            success: true,
            data: {
                config: appraisal.peerReviewConfig || { enabled: false, anonymous: true, weightage: 0 },
                aggregate: appraisal.peerScores || [],
                peerRatingScore: appraisal.peerRatingScore ?? null,
                reviewers,
                reviews,
                counts: {
                    invited: rows.filter(r => r.status === "Invited").length,
                    submitted: submitted.length,
                    declined: rows.filter(r => r.status === "Declined").length
                },
                anonymous,
                identitiesHidden: stripIdentity,
                contentWithheld,
                minReviewsForAnonymity: ANON_MIN_REVIEWS
            }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * GET /all — HR/Admin org-wide list of 360° reviews.
 * Query: organizationID, cycleId, status, employeeId, reviewerType, search, page, limit
 *
 * Names are always present here: this endpoint is HR-only, and HR is never anonymised.
 */
export const HandleGetAllPeerReviews = async (req, res) => {
    try {
        const query = {}

        const orgIds = await resolveListOrgIds(req, req.query.organizationID)
        if (orgIds !== null) {
            query.organizationID = { $in: orgIds.map(id => new mongoose.Types.ObjectId(id)) }
        }
        if (req.query.cycleId) query.appraisalCycleID = req.query.cycleId
        if (req.query.status) query.status = req.query.status
        if (req.query.employeeId) query.employeeID = req.query.employeeId
        if (req.query.reviewerType) query.reviewerType = req.query.reviewerType
        if (req.query.search && req.query.search.trim()) {
            const re = new RegExp(escapeRegex(req.query.search.trim()), 'i')
            query.reviewerName = re
        }

        const { page, limit, skip } = paginate(req.query)

        const [rows, total] = await Promise.all([
            PeerReview.find(query)
                .populate('employeeID', EMP_SELECT)
                .populate('organizationID', 'name')
                .populate('appraisalCycleID', 'name')
                .sort({ nominatedAt: -1 })
                .skip(skip).limit(limit),
            PeerReview.countDocuments(query)
        ])

        return res.status(200).json({
            success: true,
            data: rows,
            pagination: { total, page, limit, pages: Math.ceil(total / limit) }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}
