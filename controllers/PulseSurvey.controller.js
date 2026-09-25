import { PulseSurvey } from '../models/PulseSurvey.model.js'
import { PulseResponse } from '../models/PulseResponse.model.js'
import { Employee } from '../models/Employee.model.js'
import { logAction } from '../utils/logger.js'
import { resolveListOrgIds, isOrgInScope } from '../utils/orgScopeGuard.js'
import mongoose from 'mongoose'

// Case-insensitive substring search — same escaping convention as SalarySet.controller.js.
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The standard eNPS question, defined once here so every eNPS survey in the system asks it
 * identically. A comparable score is the entire reason the metric is worth collecting; a
 * per-survey wording makes cross-cycle comparison meaningless.
 */
const ENPS_QUESTION = {
    text: "How likely are you to recommend working here to a friend?",
    type: "Scale",
    required: true,
    isENPSQuestion: true,
}

/** Minimum responses before results are shown on an ANONYMOUS survey. */
const ANON_MIN_RESPONSES = 3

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

/** Does this survey's audience include this employee? Empty arrays mean everyone. */
const audienceMatch = (survey, emp) => {
    if (!emp) return false
    if (String(emp.organizationID) !== String(survey.organizationID)) return false
    const depts = (survey.departments || []).map(String)
    const desigs = (survey.designations || []).map(String)
    if (depts.length && !depts.includes(String(emp.department?._id || emp.department))) return false
    if (desigs.length && !desigs.includes(String(emp.designation?._id || emp.designation))) return false
    return true
}

/** Employee filter for one survey's audience — used for the frozen audienceCount. */
const audienceFilter = (survey) => {
    const f = { organizationID: survey.organizationID, status: "Active" }
    if ((survey.departments || []).length) f.department = { $in: survey.departments }
    if ((survey.designations || []).length) f.designation = { $in: survey.designations }
    return f
}

// ═══════════════════════════════════════════════════════════════════════════════
//  HR / ADMIN
// ═══════════════════════════════════════════════════════════════════════════════

/** GET /all — surveys across the caller's org scope. */
export const HandleGetAllSurveys = async (req, res) => {
    try {
        const query = {}
        const orgIds = await resolveListOrgIds(req, req.query.organizationID)
        if (orgIds !== null) {
            query.organizationID = { $in: orgIds.map(id => new mongoose.Types.ObjectId(id)) }
        }
        if (req.query.status) query.status = req.query.status
        if (req.query.search && req.query.search.trim()) {
            const re = new RegExp(escapeRegex(req.query.search.trim()), 'i')
            query.$or = [{ title: re }, { description: re }]
        }

        const { page, limit, skip } = paginate(req.query)
        const [rows, total] = await Promise.all([
            PulseSurvey.find(query)
                .populate('organizationID', 'name')
                .sort({ createdAt: -1 })
                .skip(skip).limit(limit),
            PulseSurvey.countDocuments(query),
        ])

        return res.status(200).json({
            success: true,
            data: rows,
            pagination: { total, page, limit, pages: Math.ceil(total / limit) },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * POST /save — single upsert. `id` present updates, absent creates.
 *
 * An Active survey's questions are frozen: changing a question after people have answered
 * it silently re-labels their answers.
 */
export const HandleSaveSurvey = async (req, res) => {
    try {
        const {
            id, title, description, isENPS, questions,
            departments, designations, anonymous, startDate, endDate,
            organizationID: bodyOrgID,
        } = req.body

        // ── Update ──
        if (id) {
            const existing = await PulseSurvey.findById(id)
            if (!existing) return res.status(404).json({ success: false, message: "Survey not found" })
            if (!(await isOrgInScope(req, existing.organizationID)))
                return res.status(403).json({ success: false, message: "This survey is outside your organization scope" })

            if (existing.status === "Closed")
                return res.status(400).json({ success: false, message: "A closed survey cannot be edited" })

            const update = {}
            if (title !== undefined) update.title = String(title).trim()
            if (description !== undefined) update.description = description
            if (anonymous !== undefined) update.anonymous = !!anonymous
            if (startDate !== undefined) update.startDate = startDate ? new Date(startDate) : null
            if (endDate !== undefined) update.endDate = endDate ? new Date(endDate) : null

            // Everything below reshapes what is being ASKED, so it is Draft-only.
            if (existing.status === "Active") {
                const frozen = ["questions", "isENPS", "departments", "designations"]
                    .filter(k => req.body[k] !== undefined)
                if (frozen.length)
                    return res.status(400).json({ success: false, message: `Cannot change ${frozen.join(", ")} on an active survey — people have already answered. Close it and start a new one.` })
                if (anonymous !== undefined && !!anonymous !== existing.anonymous)
                    return res.status(400).json({ success: false, message: "Cannot change anonymity on an active survey — respondents answered under the setting they were shown" })
            } else {
                if (questions !== undefined) {
                    const err = validateQuestions(questions)
                    if (err) return res.status(400).json({ success: false, message: err })
                    update.questions = questions
                }
                if (isENPS !== undefined) update.isENPS = !!isENPS
                if (departments !== undefined) update.departments = departments || []
                if (designations !== undefined) update.designations = designations || []
            }

            if (update.startDate && update.endDate && update.endDate <= update.startDate)
                return res.status(400).json({ success: false, message: "The end date must be after the start date" })

            const updated = await PulseSurvey.findByIdAndUpdate(id, { $set: update }, { new: true, runValidators: true })
            logAction(req, "UPDATE", "PulseSurvey", id, "PulseSurvey", { status: existing.status }, update, `Pulse survey updated`)
            return res.status(200).json({ success: true, message: "Survey updated", data: updated })
        }

        // ── Create ──
        const orgID = req.ORGID || bodyOrgID
        if (!orgID) return res.status(400).json({ success: false, message: "organizationID is required" })
        if (!title || !String(title).trim()) return res.status(400).json({ success: false, message: "A title is required" })

        const err = validateQuestions(questions, !!isENPS)
        if (err) return res.status(400).json({ success: false, message: err })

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
        } catch { /* a missing name is not worth failing a survey create over */ }

        const survey = await PulseSurvey.create({
            organizationID: orgID,
            title: String(title).trim(),
            description: description || "",
            isENPS: !!isENPS,
            questions: questions || [],
            departments: departments || [],
            designations: designations || [],
            anonymous: anonymous === undefined ? true : !!anonymous,
            startDate: startDate ? new Date(startDate) : null,
            endDate: endDate ? new Date(endDate) : null,
            status: "Draft",
            createdBy: req.HRid || req.AdminId || null,
            createdByName: actorName,
            createdByRole: req.Role || "",
            createdByModel: req.HRid ? 'HumanResources' : 'Employee',
        })

        logAction(req, "CREATE", "PulseSurvey", survey._id, "PulseSurvey", {}, { title: survey.title }, `Pulse survey created`)
        return res.status(201).json({ success: true, message: "Survey created", data: survey })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** Shared question validation. Returns an error string or null. */
const validateQuestions = (questions, isENPS = false) => {
    // An eNPS survey is valid with no questions of its own — the standard question is
    // prepended at activation.
    if (!Array.isArray(questions) || questions.length === 0) {
        return isENPS ? null : "Add at least one question"
    }
    if (questions.length > 15)
        return "Keep a pulse survey to 15 questions or fewer — beyond that the response rate is the thing you are measuring"
    for (const [i, q] of questions.entries()) {
        if (!q?.text?.trim()) return `Question #${i + 1} needs text`
        if (q.type && !["Rating", "Scale", "YesNo", "Text"].includes(q.type))
            return `Question #${i + 1} has an unknown type`
    }
    return null
}

/**
 * POST /activate/:id — open the survey for responses.
 * Freezes the audience size so the response rate has a stable denominator, and prepends the
 * standard eNPS question when the survey is in eNPS mode.
 */
export const HandleActivateSurvey = async (req, res) => {
    try {
        const survey = await PulseSurvey.findById(req.params.id)
        if (!survey) return res.status(404).json({ success: false, message: "Survey not found" })
        if (!(await isOrgInScope(req, survey.organizationID)))
            return res.status(403).json({ success: false, message: "This survey is outside your organization scope" })
        if (survey.status !== "Draft")
            return res.status(400).json({ success: false, message: `This survey is already ${survey.status}` })

        let questions = survey.questions || []
        if (survey.isENPS && !questions.some(q => q.isENPSQuestion)) {
            questions = [ENPS_QUESTION, ...questions]
        }
        if (questions.length === 0)
            return res.status(400).json({ success: false, message: "Add at least one question before activating" })

        const audienceCount = await Employee.countDocuments(audienceFilter(survey))

        const updated = await PulseSurvey.findByIdAndUpdate(req.params.id, {
            $set: {
                questions,
                status: "Active",
                activatedAt: new Date(),
                audienceCount,
                startDate: survey.startDate || new Date(),
            }
        }, { new: true, runValidators: true })

        logAction(req, "UPDATE", "PulseSurvey", survey._id, "PulseSurvey", { status: "Draft" }, { status: "Active" }, `Pulse survey activated for ${audienceCount} employee(s)`)
        return res.status(200).json({ success: true, message: `Survey is live for ${audienceCount} employee(s)`, data: updated })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** POST /close/:id — stop accepting responses. */
export const HandleCloseSurvey = async (req, res) => {
    try {
        const survey = await PulseSurvey.findById(req.params.id)
        if (!survey) return res.status(404).json({ success: false, message: "Survey not found" })
        if (!(await isOrgInScope(req, survey.organizationID)))
            return res.status(403).json({ success: false, message: "This survey is outside your organization scope" })
        if (survey.status !== "Active")
            return res.status(400).json({ success: false, message: "Only an active survey can be closed" })

        const updated = await PulseSurvey.findByIdAndUpdate(req.params.id, {
            $set: { status: "Closed", closedAt: new Date() }
        }, { new: true, runValidators: true })

        logAction(req, "UPDATE", "PulseSurvey", survey._id, "PulseSurvey", { status: "Active" }, { status: "Closed" }, `Pulse survey closed`)
        return res.status(200).json({ success: true, message: "Survey closed", data: updated })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** DELETE /delete/:id — Draft only. An Active or Closed survey holds real responses. */
export const HandleDeleteSurvey = async (req, res) => {
    try {
        const survey = await PulseSurvey.findById(req.params.id)
        if (!survey) return res.status(404).json({ success: false, message: "Survey not found" })
        if (!(await isOrgInScope(req, survey.organizationID)))
            return res.status(403).json({ success: false, message: "This survey is outside your organization scope" })
        if (survey.status !== "Draft")
            return res.status(400).json({ success: false, message: `Only a Draft survey can be deleted. Close this ${survey.status} one instead — its responses are real data.` })

        await PulseSurvey.findByIdAndDelete(req.params.id)
        logAction(req, "DELETE", "PulseSurvey", survey._id, "PulseSurvey", { title: survey.title }, {}, `Draft pulse survey deleted`)
        return res.status(200).json({ success: true, message: "Draft survey deleted" })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * GET /results/:id — aggregated results.
 *
 * THE ANONYMITY CONTRACT lives here, in one place:
 *   - No per-respondent row is ever returned for an anonymous survey, and employeeID is
 *     never projected. The aggregation groups by question, not by person.
 *   - Results are withheld entirely below ANON_MIN_RESPONSES: with one or two answers,
 *     "the anonymous results" plus a small team is not anonymous.
 *   - Free-text answers ARE returned (they are the useful part) but unattributed, and only
 *     once the threshold is met.
 */
export const HandleGetSurveyResults = async (req, res) => {
    try {
        const survey = await PulseSurvey.findById(req.params.id).populate('organizationID', 'name')
        if (!survey) return res.status(404).json({ success: false, message: "Survey not found" })
        if (!(await isOrgInScope(req, survey.organizationID?._id || survey.organizationID)))
            return res.status(403).json({ success: false, message: "This survey is outside your organization scope" })

        const responses = await PulseResponse.find({ surveyID: survey._id })
            .select('answers submittedAt')   // never employeeID — see the contract above
            .lean()

        const total = responses.length
        const withheld = survey.anonymous && total > 0 && total < ANON_MIN_RESPONSES

        const questions = (survey.questions || []).map((q, idx) => {
            const answers = responses
                .map(r => (r.answers || []).find(a => a.questionIndex === idx))
                .filter(Boolean)

            const base = {
                index: idx,
                text: q.text,
                type: q.type,
                isENPSQuestion: !!q.isENPSQuestion,
                answered: answers.length,
            }
            if (withheld) return base

            if (q.type === "Rating" || q.type === "Scale") {
                const nums = answers.map(a => a.value).filter(v => v !== null && v !== undefined && !isNaN(v))
                const distribution = {}
                for (const n of nums) distribution[n] = (distribution[n] || 0) + 1
                return {
                    ...base,
                    average: nums.length ? parseFloat((nums.reduce((s, n) => s + n, 0) / nums.length).toFixed(2)) : null,
                    distribution,
                }
            }
            if (q.type === "YesNo") {
                const yes = answers.filter(a => a.boolValue === true).length
                const no = answers.filter(a => a.boolValue === false).length
                return { ...base, yes, no }
            }
            // Text — unattributed, and only past the threshold.
            return { ...base, texts: answers.map(a => a.text).filter(t => t && t.trim()) }
        })

        // eNPS = %promoters (9–10) − %detractors (0–6), on the 0–10 scale question.
        let enps = null
        const enpsIdx = (survey.questions || []).findIndex(q => q.isENPSQuestion)
        if (survey.isENPS && enpsIdx >= 0 && !withheld) {
            const scores = responses
                .map(r => (r.answers || []).find(a => a.questionIndex === enpsIdx)?.value)
                .filter(v => v !== null && v !== undefined && !isNaN(v))
            if (scores.length) {
                const promoters = scores.filter(v => v >= 9).length
                const detractors = scores.filter(v => v <= 6).length
                const passives = scores.length - promoters - detractors
                enps = {
                    score: Math.round((promoters / scores.length) * 100 - (detractors / scores.length) * 100),
                    promoters, passives, detractors, responses: scores.length,
                }
            }
        }

        return res.status(200).json({
            success: true,
            data: {
                survey: {
                    _id: survey._id, title: survey.title, description: survey.description,
                    status: survey.status, isENPS: survey.isENPS, anonymous: survey.anonymous,
                    startDate: survey.startDate, endDate: survey.endDate,
                    organizationName: survey.organizationID?.name || "",
                },
                totalResponses: total,
                audienceCount: survey.audienceCount || 0,
                responseRate: survey.audienceCount
                    ? Math.round((total / survey.audienceCount) * 100)
                    : null,
                questions,
                enps,
                contentWithheld: withheld,
                minResponsesForAnonymity: ANON_MIN_RESPONSES,
            }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
//  EMPLOYEE
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * GET /my-pending — active surveys addressed to the caller that they have not answered.
 * Answered surveys come back too, flagged, so the page can show "done" rather than an
 * empty list that looks broken.
 */
export const HandleGetMySurveys = async (req, res) => {
    try {
        if (!requireEmployeeIdentity(req, res)) return

        const emp = await Employee.findById(req.EMid)
            .select('organizationID department designation')
            .lean()
        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" })

        const now = new Date()
        const surveys = await PulseSurvey.find({
            organizationID: emp.organizationID,
            status: "Active",
            $or: [{ endDate: null }, { endDate: { $gte: now } }],
        }).sort({ createdAt: -1 }).lean()

        const eligible = surveys.filter(s => audienceMatch(s, emp))
        if (!eligible.length) return res.status(200).json({ success: true, data: [] })

        const answered = await PulseResponse.find({
            surveyID: { $in: eligible.map(s => s._id) },
            employeeID: req.EMid,
        }).select('surveyID submittedAt').lean()
        const answeredMap = new Map(answered.map(a => [String(a.surveyID), a.submittedAt]))

        return res.status(200).json({
            success: true,
            data: eligible.map(s => ({
                _id: s._id,
                title: s.title,
                description: s.description,
                isENPS: s.isENPS,
                anonymous: s.anonymous,
                endDate: s.endDate,
                questions: s.questions,
                answered: answeredMap.has(String(s._id)),
                answeredAt: answeredMap.get(String(s._id)) || null,
            }))
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * POST /respond — submit answers.
 * Body: { surveyId, answers: [{ questionIndex, value, boolValue, text }] }
 *
 * One response per person, enforced by a unique index as well as the check here — the check
 * gives a readable message, the index is what actually holds under a double-click.
 */
export const HandleSubmitResponse = async (req, res) => {
    try {
        if (!requireEmployeeIdentity(req, res)) return

        const { surveyId, answers } = req.body
        if (!surveyId) return res.status(400).json({ success: false, message: "surveyId is required" })
        if (!Array.isArray(answers)) return res.status(400).json({ success: false, message: "answers array is required" })

        const survey = await PulseSurvey.findById(surveyId).lean()
        if (!survey) return res.status(404).json({ success: false, message: "Survey not found" })
        if (survey.status !== "Active")
            return res.status(400).json({ success: false, message: "This survey is not accepting responses" })
        if (survey.endDate && new Date() > new Date(survey.endDate))
            return res.status(400).json({ success: false, message: "This survey has closed" })

        const emp = await Employee.findById(req.EMid).select('organizationID department designation').lean()
        if (!audienceMatch(survey, emp))
            return res.status(403).json({ success: false, message: "This survey was not sent to you" })

        const existing = await PulseResponse.findOne({ surveyID: surveyId, employeeID: req.EMid }).select('_id').lean()
        if (existing)
            return res.status(400).json({ success: false, message: "You have already answered this survey" })

        // Validate each answer against its question, and enforce `required`.
        const clean = []
        for (const [idx, q] of (survey.questions || []).entries()) {
            const a = answers.find(x => Number(x.questionIndex) === idx)
            const hasValue = a && (
                (a.value !== undefined && a.value !== null && a.value !== "") ||
                (a.boolValue !== undefined && a.boolValue !== null) ||
                (a.text && String(a.text).trim())
            )
            if (!hasValue) {
                if (q.required) return res.status(400).json({ success: false, message: `"${q.text}" needs an answer` })
                continue
            }

            const row = { questionIndex: idx, value: null, boolValue: null, text: a.text ? String(a.text) : "" }
            if (q.type === "Rating") {
                const v = Number(a.value)
                if (isNaN(v) || v < 1 || v > 5)
                    return res.status(400).json({ success: false, message: `"${q.text}" must be rated 1 to 5` })
                row.value = v
            } else if (q.type === "Scale") {
                const v = Number(a.value)
                if (isNaN(v) || v < 0 || v > 10)
                    return res.status(400).json({ success: false, message: `"${q.text}" must be answered 0 to 10` })
                row.value = v
            } else if (q.type === "YesNo") {
                if (typeof a.boolValue !== "boolean")
                    return res.status(400).json({ success: false, message: `"${q.text}" needs a yes or no` })
                row.boolValue = a.boolValue
            } else if (!row.text.trim() && q.required) {
                return res.status(400).json({ success: false, message: `"${q.text}" needs an answer` })
            }
            clean.push(row)
        }

        try {
            await PulseResponse.create({
                surveyID: surveyId,
                organizationID: survey.organizationID,
                employeeID: req.EMid,
                answers: clean,
                submittedAt: new Date(),
            })
        } catch (e) {
            // The unique index is the real guard; a double-click races past the check above.
            if (e?.code === 11000)
                return res.status(400).json({ success: false, message: "You have already answered this survey" })
            throw e
        }

        await PulseSurvey.findByIdAndUpdate(surveyId, { $inc: { responseCount: 1 } })

        // An anonymous response is NOT logged at all, and that is deliberate.
        //
        // logAction derives performedBy / performedByName / ipAddress from `req`, and its
        // overrides use `??` — so passing null for them falls straight back through to
        // req.EMid and the real IP. There is no way to write a non-attributable audit row
        // through it. An audit entry reading "Employee X responded to anonymous survey Y"
        // breaks exactly the guarantee this feature is sold on, so the only correct choice
        // is not to write one. The auditable fact survives regardless: responseCount above
        // records that a response happened, without recording whose.
        if (!survey.anonymous) {
            logAction(
                req, "CREATE", "PulseSurvey", surveyId, "PulseSurvey", {},
                { responded: true }, `Pulse survey response submitted`
            )
        }
        return res.status(201).json({ success: true, message: "Thanks — your response has been recorded" })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}
