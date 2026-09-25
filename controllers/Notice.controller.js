import { Department } from "../models/Department.model.js"
import { Designation } from "../models/Designation.model.js"
import { Employee } from "../models/Employee.model.js"
import { Team } from "../models/Team.model.js"
import { Notice } from "../models/Notice.model.js"
import { NoticeAcknowledgment } from "../models/NoticeAcknowledgment.model.js"
import { Organization } from "../models/Organization.model.js"
import { fetchDescendantOrganizationIds } from "../utils/hierarchy.js"
import { resolveScopedOrgIds, guardOrgScope } from "../utils/orgScopeGuard.js"
import { resolveManagedEmployeeIDs } from "../utils/managerTeamScope.js"
import { deputedInEmployeeIDs } from "../utils/assignmentResolver.js"
import { fillDeputedHostFields } from "../utils/deputationVisibility.js"
import { logAction } from "../utils/logger.js"
import NotificationService from "../utils/NotificationService.js"
import {
    resolveNoticeRecipients, buildNoticeVisibilityClauses, resolveEmployeeTeamIDs,
} from "../utils/noticeAudienceResolver.js"
import {
    NOTICE_AUDIENCES, NOTICE_CATEGORIES, NOTICE_PRIORITIES, NOTICE_STATUSES,
} from "../config/enums.js"

// ── Helpers ───────────────────────────────────────────────────────────────────

const resolveCreatorContext = (req) => {
    if (req.Role === "Admin") {
        return { creatorId: req.AdminId, creatorModel: "Admin", isAdmin: true, isManager: false }
    }
    if (req.HRid) {
        return { creatorId: req.HRid, creatorModel: "HumanResources", isAdmin: false, isManager: false }
    }
    if (req.EMid) {
        return { creatorId: req.EMid, creatorModel: "Employee", isAdmin: false, isManager: true }
    }
    return { creatorId: null, creatorModel: null, isAdmin: false, isManager: false }
}

const uniq = (arr = []) => Array.from(new Set((arr || []).filter(Boolean).map(v => v.toString())))

// Returns set of allowed org IDs (string) for a notice scoped to `targetOrgID` — the org itself plus all descendants.
// Exported: also reused by SalaryCalculation.controller.js's bulk payslip send, which needs
// the identical org-tree boundary check for its Department/Employee/Team target validation.
export const buildAllowedOrgSet = async (targetOrgID) => {
    const descendants = await fetchDescendantOrganizationIds(targetOrgID)
    return new Set([targetOrgID.toString(), ...descendants.map(d => d.toString())])
}

// Verify every doc has organizationID inside the allowedOrgSet — or, when `deputedIDs` is
// given, is a currently deputed-in employee (home org outside the tree, but working inside
// it). Returns boolean.
export const allBelongToOrgTree = (docs, allowedOrgSet, deputedIDs = null) => {
    for (const d of docs) {
        const orgId = (d.organizationID?._id || d.organizationID)?.toString()
        if (orgId && allowedOrgSet.has(orgId)) continue
        if (deputedIDs && deputedIDs.has(d._id.toString())) continue
        return false
    }
    return true
}

/**
 * What an EMPLOYEE is allowed to see, on top of matching the audience.
 *
 * ⚠️ `status: { $exists: false }` is load-bearing, not defensive noise. `status` was added
 * in the four-module parity build; every notice created before it has NO such field, and a
 * Mongoose default only applies when a document is created, never retroactively to rows
 * already in the collection. A plain `{ status: 'Published' }` filter would therefore hide
 * every pre-existing notice from every employee the day this deploys. Remove this only
 * after a migration has backfilled the field.
 *
 * Expiry is filtered HERE rather than trusted from `status: 'Expired'`, because the cron
 * that flips that status could be down — and an expired notice staying visible is a real
 * failure (stale holiday lists, superseded policies), whereas the query costs nothing.
 * The cron's status flip is tidy-up so HR can filter on it; this is the actual guard.
 */
const employeeVisibilityFilter = (now = new Date()) => ([
    { $or: [{ status: "Published" }, { status: { $exists: false } }] },
    { $or: [{ expiresAt: null }, { expiresAt: { $exists: false } }, { expiresAt: { $gt: now } }] },
])

// Pinned first, then newest. Used by every list so the board and the table cannot disagree.
const NOTICE_SORT = { isPinned: -1, createdAt: -1 }

const asDate = (v) => {
    if (!v) return null
    const d = new Date(v)
    return Number.isNaN(d.getTime()) ? null : d
}

const oneOf = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback)

/**
 * Normalise the parity fields off a request body. Shared by create and update so the two
 * cannot drift — the client-side hack in Phase 3's salary dialog is what happens when they do.
 * Returns only the keys actually present in `body`, so update stays a genuine PATCH.
 */
const readParityFields = (body = {}, { isCreate = false } = {}) => {
    const out = {}

    if (isCreate || "category" in body) out.category = oneOf(body.category, NOTICE_CATEGORIES, "General")
    if (isCreate || "priority" in body) out.priority = oneOf(body.priority, NOTICE_PRIORITIES, "Normal")
    if (isCreate || "isPinned" in body) out.isPinned = body.isPinned === true
    if (isCreate || "requireAcknowledgment" in body) out.requireAcknowledgment = body.requireAcknowledgment === true
    if (isCreate || "publishAt" in body) out.publishAt = asDate(body.publishAt)
    if (isCreate || "expiresAt" in body) out.expiresAt = asDate(body.expiresAt)

    if (isCreate || "channels" in body) {
        const c = body.channels || {}
        out.channels = {
            // inApp is never off: it IS the notification record. A notice with it disabled
            // would publish to nobody while reporting success.
            inApp: true,
            push: c.push !== false,
            whatsapp: c.whatsapp === true,
        }
    }

    if (isCreate || "attachments" in body) {
        out.attachments = (Array.isArray(body.attachments) ? body.attachments : [])
            .filter(a => a && (a.fileUrl || a.fileName))
            .slice(0, 10)
            .map(a => ({
                fileName: String(a.fileName || "").slice(0, 255),
                fileUrl: String(a.fileUrl || ""),
                fileType: String(a.fileType || ""),
                fileSize: Number(a.fileSize) || 0,
            }))
    }

    return out
}

/**
 * Decide the lifecycle state a notice should be saved in.
 *
 * A future `publishAt` ALWAYS wins over a requested status: someone who sets a date next
 * Monday and leaves the status on "Published" means "publish it Monday", and honouring the
 * literal status would fire it immediately — the one mistake in this feature that cannot be
 * taken back once 400 phones have buzzed.
 */
const resolveStatus = (requested, publishAt, now = new Date()) => {
    const wanted = oneOf(requested, NOTICE_STATUSES, "Published")
    if (wanted === "Draft") return "Draft"
    if (publishAt && publishAt.getTime() > now.getTime()) return "Scheduled"
    return wanted === "Scheduled" ? "Published" : wanted
}

// ── Publish (the ONE delivery path) ───────────────────────────────────────────

/**
 * Fan a notice out to its audience: in-app + push via NotificationService, WhatsApp via the
 * bulk sender (each recipient needs their own name in the template, which the single-context
 * `whatsapp` block on emit() cannot express).
 *
 * ⚠️ THE ONLY PLACE A NOTICE IS DELIVERED. Create, update-to-Published and the scheduler cron
 * all call this — Phase 1's audit found two bugs (#1 and #4) that existed purely because one
 * behaviour had been reimplemented at a second entry point instead of extracted. Do not
 * inline "just the emit" anywhere.
 *
 * Idempotent by `publishedAt`: a notice that has already gone out never goes out again, no
 * matter how its status is subsequently edited. Editing a published notice updates the text
 * for anyone who opens it; it deliberately does not re-buzz the whole company.
 *
 * @returns {Promise<{published: boolean, reason?: string, recipientCount?: number}>}
 */
export const publishNotice = async (notice) => {
    if (!notice) return { published: false, reason: "no_notice" }
    if (notice.publishedAt) return { published: false, reason: "already_published" }

    const orgID = notice.organizationID?._id || notice.organizationID
    const recipients = await resolveNoticeRecipients(notice)

    // Stamp the notice BEFORE dispatching. If a dispatcher throws, the notice is still
    // published and readable in-app — the alternative (stamp last) would leave a notice that
    // notified people but reads as unpublished, and the cron would then publish it again.
    //
    // ⚠️ The `publishedAt: null` in the FILTER is the real idempotency guard, not the early
    // return above. That early return is a read-then-write, which two app instances running
    // the same cron tick both pass before either writes — and the whole company gets the
    // notice twice. Here the database decides: exactly one caller matches an unpublished
    // notice, and the loser stops. (`{publishedAt: null}` also matches rows where the field
    // is absent, so notices predating this field are claimed correctly too.)
    const publishedAt = new Date()
    const claim = await Notice.updateOne(
        { _id: notice._id, publishedAt: null },
        { $set: { status: "Published", publishedAt, recipientCount: recipients.length } }
    )
    if (!claim.modifiedCount) {
        return { published: false, reason: "already_published" }
    }
    notice.status = "Published"
    notice.publishedAt = publishedAt
    notice.recipientCount = recipients.length

    if (!recipients.length) {
        console.warn(`[Notice] published "${notice.title}" (${notice._id}) but its audience resolved to 0 employees`)
        return { published: true, recipientCount: 0 }
    }

    const isUrgent = notice.priority === "Urgent" || notice.priority === "High"
    const channels = notice.channels || {}

    // Plain-text preview for the push body — the content may carry HTML from the editor.
    const preview = String(notice.content || "")
        .replace(/<[^>]*>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 160)

    await NotificationService.emit({
        type: "noticePublished",
        orgID,
        title: notice.title,
        body: preview || "A new notice has been published.",
        recipients: recipients.map(id => ({ user: id, userType: "Employee" })),
        link: "/dashboard/notices",
        relatedModel: "Notice",
        relatedId: notice._id,
        priority: isUrgent ? "high" : "normal",
        // Honour the author's channel choice. `push: false` still writes the in-app record —
        // the notice remains readable in the app, it just does not buzz the device.
        push: channels.push !== false,
        expiresAt: notice.expiresAt || null,
    })

    // WhatsApp is opt-in per notice AND gated inside sendWhatsAppBulk on the org's master
    // switch plus `whatsapp.noticePublished`. All three must be on; any one off is a clean skip.
    //
    // ⚠️ Deliberately NOT awaited. sendWhatsAppBulk sends one HTTP request per recipient,
    // sequentially — on an org-wide notice that is hundreds of round trips to Meta, and
    // awaiting it here would hold the HTTP response (or the cron tick) open for minutes.
    // This is the same fire-and-forget contract NotificationService._dispatchWhatsApp uses
    // for every other event; the function swallows its own errors, so nothing can escape.
    if (channels.whatsapp === true) {
        dispatchNoticeWhatsApp(notice, recipients, orgID)
    }

    return { published: true, recipientCount: recipients.length }
}

/**
 * Per-recipient WhatsApp fan-out. Separate from publishNotice only to keep that function
 * readable — it has no other caller.
 */
const dispatchNoticeWhatsApp = async (notice, recipientIDs, orgID) => {
    try {
        const [org, emps] = await Promise.all([
            Organization.findById(orgID).select("name").lean(),
            // Same opt-out contract as NotificationService._dispatchWhatsApp: an employee who
            // set whatsappOptIn false is skipped, and no phone number means nothing to send to.
            Employee.find({ _id: { $in: recipientIDs }, whatsappOptIn: { $ne: false } })
                .select("firstname lastname contactnumber").lean(),
        ])

        const publishedOn = new Date().toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" })
        const items = emps
            .filter(e => e.contactnumber)
            .map(e => ({
                to: e.contactnumber,
                employeeID: e._id,
                recipientType: "Employee",
                // One message per employee per notice, even if the publish path somehow runs twice.
                dedupKey: `notice_${notice._id}_${e._id}`,
                ctx: {
                    companyName: org?.name || "Your Company",
                    name: [e.firstname, e.lastname].filter(Boolean).join(" ").trim() || "there",
                    category: notice.category || "General",
                    title: notice.title,
                    publishedOn,
                },
            }))

        if (!items.length) return
        await NotificationService.sendWhatsAppBulk({ orgID, event: "noticePublished", items })
    } catch (e) {
        // Never let a paid-channel failure break publication — the notice is already live.
        console.error("[Notice] WhatsApp dispatch error:", e.message)
    }
}

// ── Create ────────────────────────────────────────────────────────────────────

export const HandleCreateNotice = async (req, res) => {
    try {
        const { title, content, audience } = req.body
        const departments = uniq(req.body.departments)
        const designations = uniq(req.body.designations)
        const employees   = uniq(req.body.employees)
        const teams       = uniq(req.body.teams)

        if (!title?.trim() || !content?.trim() || !audience) {
            return res.status(400).json({ success: false, message: "Title, content and audience are required" })
        }
        if (!NOTICE_AUDIENCES.includes(audience)) {
            return res.status(400).json({ success: false, message: "Invalid audience" })
        }

        const ctx = resolveCreatorContext(req)
        if (!ctx.creatorId) {
            return res.status(401).json({ success: false, message: "Unauthorized" })
        }

        // Admin must supply organizationID; HR/Manager fall back to their req.ORGID.
        const organizationID = ctx.isAdmin ? req.body.organizationID : req.ORGID
        if (!organizationID) {
            return res.status(400).json({ success: false, message: "Organization is required" })
        }
        // Admin picks the org from the body, so it must be re-checked rather than trusted —
        // HR/Manager come from req.ORGID, which is already their own scope.
        if (ctx.isAdmin && !(await guardOrgScope(req, res, organizationID))) return

        // Manager guardrails: limited audience, must only target their own people/teams.
        // Designation-Specific is deliberately NOT opened up here — it is a broadcast across
        // the whole company, which is exactly what the manager restriction exists to prevent.
        if (ctx.isManager) {
            if (audience !== "Employee-Specific" && audience !== "Team-Specific") {
                return res.status(403).json({ success: false, message: "Manager can only post to selected employees or own teams" })
            }
            const { allIDs } = await resolveManagedEmployeeIDs(ctx.creatorId)
            const managedSet = new Set(allIDs)
            if (audience === "Employee-Specific") {
                const stray = employees.find(e => !managedSet.has(e))
                if (stray) {
                    return res.status(403).json({ success: false, message: "One or more selected employees are not in your team" })
                }
            }
            if (audience === "Team-Specific") {
                const ownTeams = await Team.find({
                    _id: { $in: teams },
                    $or: [{ manager: ctx.creatorId }, { teamLead: ctx.creatorId }]
                }).select("_id").lean()
                if (ownTeams.length !== teams.length) {
                    return res.status(403).json({ success: false, message: "One or more selected teams are not yours" })
                }
            }
        }

        // Per-audience validation. Targets must belong to organizationID OR a descendant org.
        const allowedOrgSet = await buildAllowedOrgSet(organizationID)
        const parity = readParityFields(req.body, { isCreate: true })
        const doc = {
            title: title.trim(), content: content.trim(), audience, organizationID,
            createdby: ctx.creatorId, creatorModel: ctx.creatorModel,
            ...parity,
            status: resolveStatus(req.body.status, parity.publishAt),
        }

        if (audience === "Organization") {
            // Nothing else required — organizationID itself is the target. Descendants resolved at read time.
        } else if (audience === "Department-Specific") {
            if (!departments.length) {
                return res.status(400).json({ success: false, message: "Select at least one department" })
            }
            const found = await Department.find({ _id: { $in: departments } }).select("_id organizationID").lean()
            if (found.length !== departments.length) {
                return res.status(404).json({ success: false, message: "One or more departments not found" })
            }
            if (!allBelongToOrgTree(found, allowedOrgSet)) {
                return res.status(403).json({ success: false, message: "One or more departments do not belong to the target organization tree" })
            }
            doc.departments = departments
            doc.department  = departments[0] // legacy mirror
        } else if (audience === "Designation-Specific") {
            if (!designations.length) {
                return res.status(400).json({ success: false, message: "Select at least one designation" })
            }
            const found = await Designation.find({ _id: { $in: designations } }).select("_id organizationID").lean()
            if (found.length !== designations.length) {
                return res.status(404).json({ success: false, message: "One or more designations not found" })
            }
            if (!allBelongToOrgTree(found, allowedOrgSet)) {
                return res.status(403).json({ success: false, message: "One or more designations do not belong to the target organization tree" })
            }
            doc.designations = designations
        } else if (audience === "Employee-Specific") {
            if (!employees.length) {
                return res.status(400).json({ success: false, message: "Select at least one employee" })
            }
            const found = await Employee.find({ _id: { $in: employees } }).select("_id organizationID").lean()
            if (found.length !== employees.length) {
                return res.status(404).json({ success: false, message: "One or more employees not found" })
            }
            // Deputed-in employees keep their home organizationID — the picker already offers
            // them ("cross-org allowed"), so the org-tree check must accept them too.
            const deputedIDs = new Set((await deputedInEmployeeIDs([...allowedOrgSet])).map(id => id.toString()))
            if (!allBelongToOrgTree(found, allowedOrgSet, deputedIDs)) {
                return res.status(403).json({ success: false, message: "One or more employees do not belong to the target organization tree" })
            }
            doc.employees = employees
            doc.employee  = employees[0] // legacy mirror
        } else if (audience === "Team-Specific") {
            if (!teams.length) {
                return res.status(400).json({ success: false, message: "Select at least one team" })
            }
            const found = await Team.find({ _id: { $in: teams } }).select("_id organizationID").lean()
            if (found.length !== teams.length) {
                return res.status(404).json({ success: false, message: "One or more teams not found" })
            }
            if (!allBelongToOrgTree(found, allowedOrgSet)) {
                return res.status(403).json({ success: false, message: "One or more teams do not belong to the target organization tree" })
            }
            doc.teams = teams
        } else {
            // Unreachable today — the NOTICE_AUDIENCES check above admits exactly the five
            // branches. It exists so that ADDING a sixth audience to config/enums.js without
            // teaching this function about it fails loudly here, instead of quietly creating a
            // notice with no targets that publishes to nobody.
            return res.status(400).json({ success: false, message: `Audience "${audience}" has no target handling` })
        }

        const notice = await Notice.create(doc)

        // Mirror into Department/Employee/Team.notice arrays where applicable (for backward-compat dashboards)
        if (audience === "Department-Specific") {
            await Department.updateMany({ _id: { $in: departments } }, { $addToSet: { notice: notice._id } })
        } else if (audience === "Employee-Specific") {
            await Employee.updateMany({ _id: { $in: employees } }, { $addToSet: { notice: notice._id } })
        }

        // Deliver now unless the author asked for a draft or a future date.
        let delivery = { published: false, reason: notice.status.toLowerCase() }
        if (notice.status === "Published") {
            delivery = await publishNotice(notice)
        }

        logAction(req, "CREATE", "Notice", notice._id, "Notice", null, notice.toObject(),
            `Notice Created: ${notice.title} (${audience}, ${notice.status}${delivery.published ? `, delivered to ${delivery.recipientCount}` : ""})`)
        return res.status(200).json({
            success: true,
            message: notice.status === "Published"
                ? `Notice published to ${delivery.recipientCount || 0} employee(s)`
                : `Notice saved as ${notice.status}`,
            data: notice,
            meta: { delivery },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// ── List ──────────────────────────────────────────────────────────────────────

export const HandleAllNotice = async (req, res) => {
    try {
        let query = {}
        const now = new Date()

        if (req.Role === "Admin") {
            // Admin can optionally scope to a chosen organization (and its descendants)
            const scopeOrg = req.query.organizationID
            if (scopeOrg) {
                const scopeDescendants = await fetchDescendantOrganizationIds(scopeOrg)
                query.organizationID = { $in: [scopeOrg, ...scopeDescendants] }
            }
        } else if (req.HRid) {
            query.organizationID = { $in: [...(await resolveScopedOrgIds(req))] }  // own tree ∪ grant — docs/ORG_SCOPE.md
        } else if (req.EMid) {
            // Employee/Manager: notices they created OR notices targeting them.
            // Audience matching is delegated to utils/noticeAudienceResolver.js, which also owns
            // the publish-time fan-out — the two directions live together so they cannot drift.
            const emp = await Employee.findById(req.EMid).select("department designation organizationID").lean()
            const teamIDs = await resolveEmployeeTeamIDs(req.EMid)

            const audienceClauses = await buildNoticeVisibilityClauses({
                employeeID: req.EMid,
                department: emp?.department,
                designation: emp?.designation,
                organizationID: emp?.organizationID,
                teamIDs,
            })

            query.$or = [
                // Their own notices at every status — a manager must be able to see the draft
                // they are still writing, which the published-only filter below would hide.
                { createdby: req.EMid, creatorModel: "Employee" },
                // Mongo REJECTS an empty `$or` outright ("must be a nonempty array"), so an
                // employee record with no org, department, designation or team would 500 the
                // whole list rather than simply matching nothing. Only add the branch when
                // there is something in it.
                ...(audienceClauses.length
                    ? [{ $and: [{ $or: audienceClauses }, ...employeeVisibilityFilter(now)] }]
                    : []),
            ]
        }

        // Optional filters — shared by every caller. `status`/`category` narrow the manage
        // views; an employee is already narrowed to Published by the clause above, so passing
        // status=Draft there matches nothing rather than leaking a draft.
        if (req.query.category && NOTICE_CATEGORIES.includes(req.query.category)) {
            query.category = req.query.category
        }
        if (req.query.status && NOTICE_STATUSES.includes(req.query.status)) {
            query.status = req.query.status
        }

        const notices = await Notice.find(query)
            .populate("employee employees", "firstname lastname empCode")
            .populate("department departments", "name")
            .populate("designations", "name")
            .populate("teams", "name color")
            .populate("organizationID", "name")
            .populate("createdby", "firstname lastname name")
            .sort(NOTICE_SORT)

        // Keep legacy response shape (department_notices / employee_notices) but include new buckets too.
        const data = {
            department_notices: [],
            designation_notices: [],
            employee_notices: [],
            organization_notices: [],
            team_notices: []
        }
        for (const n of notices) {
            if (n.audience === "Department-Specific") data.department_notices.push(n)
            else if (n.audience === "Designation-Specific") data.designation_notices.push(n)
            else if (n.audience === "Employee-Specific") data.employee_notices.push(n)
            else if (n.audience === "Organization") data.organization_notices.push(n)
            else if (n.audience === "Team-Specific") data.team_notices.push(n)
            else if (n.department) data.department_notices.push(n)
            else if (n.employee) data.employee_notices.push(n)
        }

        return res.status(200).json({ success: true, message: "All notice records retrieved successfully", data })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// ── Single ────────────────────────────────────────────────────────────────────

export const HandleNotice = async (req, res) => {
    try {
        const { noticeID } = req.params
        const notice = await Notice.findById(noticeID)
        if (!notice) {
            return res.status(404).json({ success: false, message: "Notice not found" })
        }
        if (!(await canReadNotice(req, notice))) {
            return res.status(404).json({ success: false, message: "Notice not found" })
        }

        await notice.populate([
            { path: "employee employees", select: "firstname lastname empCode" },
            { path: "department departments", select: "name" },
            { path: "designations", select: "name" },
            { path: "teams", select: "name color" },
            { path: "organizationID", select: "name" },
            { path: "createdby", select: "firstname lastname name" }
        ])
        return res.status(200).json({ success: true, message: "Notice record retrieved successfully", data: notice })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

/**
 * May this caller read this notice?
 *
 * For HR/Admin the test is org scope, as before. For an EMPLOYEE it is audience membership,
 * re-checked against the same resolver the list uses — the old handler tested only the org
 * tree, which let any employee open any notice in their company by id, including one
 * addressed to a single named colleague. Deliberately returns a plain boolean so both
 * callers can answer 404 rather than 403 (a 403 confirms the notice exists).
 */
const canReadNotice = async (req, notice) => {
    const noticeOrg = (notice.organizationID?._id || notice.organizationID)?.toString()

    if (req.Role === "Admin") return true

    if (req.HRid) {
        const scoped = await resolveScopedOrgIds(req)
        return !noticeOrg || scoped.has(noticeOrg)
    }

    if (req.EMid) {
        if (notice.createdby?.toString() === req.EMid.toString() && notice.creatorModel === "Employee") return true

        // Same two rules employeeVisibilityFilter() applies to the list, expressed against a
        // single in-memory document. `status === undefined` is the pre-parity-build row case
        // documented on that function — those notices are published and must stay readable.
        const isPublished = notice.status === "Published" || notice.status === undefined
        const notExpired = !notice.expiresAt || new Date(notice.expiresAt) > new Date()
        if (!isPublished || !notExpired) return false

        const emp = await Employee.findById(req.EMid).select("department designation organizationID").lean()
        const teamIDs = await resolveEmployeeTeamIDs(req.EMid)
        const clauses = await buildNoticeVisibilityClauses({
            employeeID: req.EMid,
            department: emp?.department,
            designation: emp?.designation,
            organizationID: emp?.organizationID,
            teamIDs,
        })
        if (!clauses.length) return false
        // Re-run the same $or the list uses, narrowed to this one document — so "can I open
        // it" and "does it appear in my list" can never give different answers.
        const match = await Notice.exists({ _id: notice._id, $or: clauses })
        return !!match
    }

    return false
}

// ── Update ────────────────────────────────────────────────────────────────────

export const HandleUpdateNotice = async (req, res) => {
    try {
        const { noticeID, UpdatedData = {} } = req.body
        const existing = await Notice.findById(noticeID)
        if (!existing) {
            return res.status(404).json({ success: false, message: "Notice not found" })
        }
        if (existing.organizationID && !(await guardOrgScope(req, res, existing.organizationID))) return

        const ctx = resolveCreatorContext(req)

        // Managers can only update their own notices AND cannot escalate audience.
        if (ctx.isManager) {
            if (existing.createdby?.toString() !== ctx.creatorId.toString()) {
                return res.status(403).json({ success: false, message: "You can only update notices you created" })
            }
            if ("audience" in UpdatedData && UpdatedData.audience !== "Employee-Specific" && UpdatedData.audience !== "Team-Specific") {
                return res.status(403).json({ success: false, message: "Manager can only set audience to Employee-Specific or Team-Specific" })
            }
        }

        // Whitelist patchable fields only
        const allowed = ["title", "content", "audience", "departments", "designations", "employees", "teams", "department", "employee"]
        const patch = {}
        for (const k of allowed) {
            if (k in UpdatedData) patch[k] = UpdatedData[k]
        }
        Object.assign(patch, readParityFields(UpdatedData))

        // Normalize new arrays
        const newDepartments  = "departments"  in patch ? uniq(patch.departments)  : null
        const newDesignations = "designations" in patch ? uniq(patch.designations) : null
        const newEmployees    = "employees"    in patch ? uniq(patch.employees)    : null
        const newTeams        = "teams"        in patch ? uniq(patch.teams)        : null

        const finalAudience = patch.audience || existing.audience
        const finalOrgID    = existing.organizationID

        if ("audience" in patch && !NOTICE_AUDIENCES.includes(patch.audience)) {
            return res.status(400).json({ success: false, message: "Invalid audience" })
        }

        // Re-validate target arrays vs org tree
        if (finalOrgID && (newDepartments || newDesignations || newEmployees || newTeams)) {
            const allowedOrgSet = await buildAllowedOrgSet(finalOrgID)

            if (finalAudience === "Department-Specific" && newDepartments) {
                if (!newDepartments.length) return res.status(400).json({ success: false, message: "Select at least one department" })
                const found = await Department.find({ _id: { $in: newDepartments } }).select("_id organizationID").lean()
                if (found.length !== newDepartments.length) return res.status(404).json({ success: false, message: "One or more departments not found" })
                if (!allBelongToOrgTree(found, allowedOrgSet)) return res.status(403).json({ success: false, message: "Departments do not belong to the notice's org tree" })
            }
            if (finalAudience === "Designation-Specific" && newDesignations) {
                if (!newDesignations.length) return res.status(400).json({ success: false, message: "Select at least one designation" })
                const found = await Designation.find({ _id: { $in: newDesignations } }).select("_id organizationID").lean()
                if (found.length !== newDesignations.length) return res.status(404).json({ success: false, message: "One or more designations not found" })
                if (!allBelongToOrgTree(found, allowedOrgSet)) return res.status(403).json({ success: false, message: "Designations do not belong to the notice's org tree" })
            }
            if (finalAudience === "Employee-Specific" && newEmployees) {
                if (!newEmployees.length) return res.status(400).json({ success: false, message: "Select at least one employee" })
                const found = await Employee.find({ _id: { $in: newEmployees } }).select("_id organizationID").lean()
                if (found.length !== newEmployees.length) return res.status(404).json({ success: false, message: "One or more employees not found" })
                const deputedIDs = new Set((await deputedInEmployeeIDs([...allowedOrgSet])).map(id => id.toString()))
                if (!allBelongToOrgTree(found, allowedOrgSet, deputedIDs)) return res.status(403).json({ success: false, message: "Employees do not belong to the notice's org tree" })
            }
            if (finalAudience === "Team-Specific" && newTeams) {
                if (!newTeams.length) return res.status(400).json({ success: false, message: "Select at least one team" })
                const found = await Team.find({ _id: { $in: newTeams } }).select("_id organizationID").lean()
                if (found.length !== newTeams.length) return res.status(404).json({ success: false, message: "One or more teams not found" })
                if (!allBelongToOrgTree(found, allowedOrgSet)) return res.status(403).json({ success: false, message: "Teams do not belong to the notice's org tree" })
            }
        }

        // Manager scope on new targets
        if (ctx.isManager && (newEmployees || newTeams)) {
            const { allIDs } = await resolveManagedEmployeeIDs(ctx.creatorId)
            const managedSet = new Set(allIDs)
            if (finalAudience === "Employee-Specific" && newEmployees && newEmployees.some(id => !managedSet.has(id))) {
                return res.status(403).json({ success: false, message: "One or more selected employees are not in your team" })
            }
            if (finalAudience === "Team-Specific" && newTeams) {
                const ownTeams = await Team.find({ _id: { $in: newTeams }, $or: [{ manager: ctx.creatorId }, { teamLead: ctx.creatorId }] }).select("_id").lean()
                if (ownTeams.length !== newTeams.length) {
                    return res.status(403).json({ success: false, message: "One or more selected teams are not yours" })
                }
            }
        }

        // Trim text. Checked explicitly rather than left to `runValidators` below: the schema's
        // `required` would reject an emptied title with a Mongoose ValidationError, which the
        // catch block turns into an opaque 500. A 400 that names the field is the same guard
        // with an answer the user can act on.
        if ("title" in patch) {
            patch.title = (patch.title || "").trim()
            if (!patch.title) return res.status(400).json({ success: false, message: "Title cannot be empty" })
        }
        if ("content" in patch) {
            patch.content = (patch.content || "").trim()
            if (!patch.content) return res.status(400).json({ success: false, message: "Content cannot be empty" })
        }

        // Sync legacy singular mirrors on audience change.
        //
        // The CLEARING half matters as much as the setting half. Switching a notice from
        // Department-Specific to Organization empties `departments` but used to leave the
        // singular `department` pointing at the old target — and because the back-reference
        // diff below reads `updated.department` too, that stale id kept the notice in
        // `Department.notice` forever, on a department it no longer addresses.
        if (finalAudience === "Department-Specific") {
            if (newDepartments) patch.department = newDepartments[0]
        } else {
            patch.department = null
        }
        if (finalAudience === "Employee-Specific") {
            if (newEmployees) patch.employee = newEmployees[0]
        } else {
            patch.employee = null
        }

        /**
         * Lifecycle on update.
         *
         * A notice that has ALREADY been delivered keeps its status — `publishedAt` is set, so
         * publishNotice() would refuse anyway, and letting an edit write status back to 'Draft'
         * would produce a notice that reads as undelivered while 400 people have already been
         * pushed it. Only an undelivered notice can still change lifecycle.
         */
        const wantsStatusChange = "status" in UpdatedData || "publishAt" in UpdatedData
        if (!existing.publishedAt && wantsStatusChange) {
            const nextPublishAt = "publishAt" in patch ? patch.publishAt : existing.publishAt
            patch.status = resolveStatus(UpdatedData.status ?? existing.status, nextPublishAt)
        }

        const updated = await Notice.findByIdAndUpdate(noticeID, patch, { new: true, runValidators: true })

        // Sync back-references (Department.notice / Employee.notice)
        const oldDeptIds = [...(existing.departments || []), ...(existing.department ? [existing.department] : [])].map(v => v.toString())
        const newDeptIds = [...(updated.departments || []), ...(updated.department ? [updated.department] : [])].map(v => v.toString())
        const oldEmpIds  = [...(existing.employees || []),  ...(existing.employee  ? [existing.employee]  : [])].map(v => v.toString())
        const newEmpIds  = [...(updated.employees || []),  ...(updated.employee  ? [updated.employee]  : [])].map(v => v.toString())

        const removedDepts = oldDeptIds.filter(id => !newDeptIds.includes(id))
        const addedDepts   = newDeptIds.filter(id => !oldDeptIds.includes(id))
        const removedEmps  = oldEmpIds.filter(id => !newEmpIds.includes(id))
        const addedEmps    = newEmpIds.filter(id => !oldEmpIds.includes(id))

        if (removedDepts.length) await Department.updateMany({ _id: { $in: removedDepts } }, { $pull: { notice: updated._id } })
        if (addedDepts.length)   await Department.updateMany({ _id: { $in: addedDepts }   }, { $addToSet: { notice: updated._id } })
        if (removedEmps.length)  await Employee.updateMany({   _id: { $in: removedEmps }  }, { $pull: { notice: updated._id } })
        if (addedEmps.length)    await Employee.updateMany({   _id: { $in: addedEmps }    }, { $addToSet: { notice: updated._id } })

        // A draft (or a scheduled notice brought forward) that is now Published goes out here.
        // Anything already delivered is a no-op — publishNotice() guards on publishedAt.
        let delivery = { published: false, reason: "no_transition" }
        if (updated.status === "Published" && !updated.publishedAt) {
            delivery = await publishNotice(updated)
        }

        logAction(req, "UPDATE", "Notice", updated._id, "Notice", existing.toObject(), updated.toObject(),
            `Notice Updated: ${updated.title}${delivery.published ? ` (published to ${delivery.recipientCount})` : ""}`)
        return res.status(200).json({ success: true, message: "Notice updated successfully", data: updated, meta: { delivery } })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// ── Delete ────────────────────────────────────────────────────────────────────

export const HandleDeleteNotice = async (req, res) => {
    try {
        const { noticeID } = req.params
        const notice = await Notice.findById(noticeID)
        if (!notice) {
            return res.status(404).json({ success: false, message: "Notice Record Not Found" })
        }
        if (notice.organizationID && !(await guardOrgScope(req, res, notice.organizationID))) return

        // Managers can only delete their own notices
        if (req.EMid && notice.createdby?.toString() !== req.EMid.toString()) {
            return res.status(403).json({ success: false, message: "You can only delete notices you created" })
        }

        // Clean back-references where we mirrored
        if (notice.department || (notice.departments && notice.departments.length)) {
            const ids = [...(notice.departments || []), ...(notice.department ? [notice.department] : [])]
            await Department.updateMany({ _id: { $in: ids } }, { $pull: { notice: notice._id } })
        }
        if (notice.employee || (notice.employees && notice.employees.length)) {
            const ids = [...(notice.employees || []), ...(notice.employee ? [notice.employee] : [])]
            await Employee.updateMany({ _id: { $in: ids } }, { $pull: { notice: notice._id } })
        }

        // Acknowledgment rows are meaningless without their notice and would otherwise
        // accumulate forever — the same "delete must reverse everything it created" rule
        // project_approval_request_cleanup exists for.
        await NoticeAcknowledgment.deleteMany({ noticeID: notice._id })

        await notice.deleteOne()
        logAction(req, "DELETE", "Notice", notice._id, "Notice", notice.toObject(), null, `Notice Deleted: ${notice.title}`)
        return res.status(200).json({ success: true, message: "Notice deleted successfully" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// ── Acknowledgment ────────────────────────────────────────────────────────────

/**
 * POST /notice/:noticeID/acknowledge — the employee has read (and optionally acknowledged) it.
 *
 * `readAt` is stamped on first touch and never moved; `acknowledgedAt` only on an explicit
 * acknowledge. Keeping them apart is the whole point — a compliance notice needs to
 * distinguish "opened" from "confirmed", and one timestamp cannot say both.
 */
export const HandleAcknowledgeNotice = async (req, res) => {
    try {
        const { noticeID } = req.params
        const acknowledge = req.body?.acknowledge !== false

        if (!req.EMid) {
            return res.status(403).json({ success: false, message: "Only an employee can acknowledge a notice" })
        }

        const notice = await Notice.findById(noticeID).select("organizationID audience departments department designations employees employee teams status expiresAt createdby creatorModel")
        if (!notice) {
            return res.status(404).json({ success: false, message: "Notice not found" })
        }
        // Acknowledging is a write, so membership matters more here than anywhere: without
        // this an employee could acknowledge a notice addressed to someone else and pollute
        // its compliance stats.
        if (!(await canReadNotice(req, notice))) {
            return res.status(404).json({ success: false, message: "Notice not found" })
        }

        const now = new Date()
        const update = {
            // readAt only on insert — re-opening a notice must not reset when it was
            // first seen, which is the number an audit actually cares about.
            $setOnInsert: { readAt: now, organizationID: notice.organizationID },
            ...(acknowledge ? { $set: { acknowledgedAt: now } } : {}),
        }
        // NO setDefaultsOnInsert. Every default on this schema is `null`, so it buys nothing —
        // and it makes Mongoose inject `acknowledgedAt: null` into $setOnInsert while $set is
        // already writing that same path, which Mongo rejects outright ("would create a
        // conflict at 'acknowledgedAt'"). Nothing to gain, a 500 to lose.
        const opts = { upsert: true, new: true }

        let row
        try {
            row = await NoticeAcknowledgment.findOneAndUpdate({ noticeID: notice._id, employeeID: req.EMid }, update, opts)
        } catch (e) {
            // Two concurrent upserts (a double-clicked Acknowledge button is the common case)
            // race past the same "not found" and both try to insert; the unique index rejects
            // the loser with E11000. The row now definitively exists, so retrying updates it
            // instead of inserting. Anything else is a real error and rethrows.
            if (e?.code !== 11000) throw e
            row = await NoticeAcknowledgment.findOneAndUpdate({ noticeID: notice._id, employeeID: req.EMid }, update, { new: true })
        }

        // An existing row created by a previous "mark read" has no readAt only if it was
        // written before this field existed; fill it rather than leaving a null.
        if (!row.readAt) {
            row.readAt = now
            await row.save()
        }

        return res.status(200).json({
            success: true,
            message: acknowledge ? "Notice acknowledged" : "Notice marked as read",
            data: { readAt: row.readAt, acknowledgedAt: row.acknowledgedAt },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

/**
 * GET /notice/:noticeID/acknowledgments — who has read / acknowledged / not yet.
 *
 * Server-paginated (`page`, `limit`, `search`, `status`). The audience is re-resolved live
 * rather than read from a stored recipient list, so someone who joined the department after
 * publication shows up as pending instead of silently missing — that is the number HR chases.
 * `recipientCountAtPublish` is reported alongside as the audit stamp of what was actually
 * delivered; the two differing is information, not an inconsistency.
 */
export const HandleNoticeAcknowledgments = async (req, res) => {
    try {
        const { noticeID } = req.params
        const notice = await Notice.findById(noticeID)
        if (!notice) {
            return res.status(404).json({ success: false, message: "Notice not found" })
        }
        if (notice.organizationID && !(await guardOrgScope(req, res, notice.organizationID))) return

        const page  = Math.max(1, parseInt(req.query.page, 10) || 1)
        const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 25))
        const search = (req.query.search || "").trim()
        const statusFilter = ["read", "acknowledged", "pending"].includes(req.query.status) ? req.query.status : null

        const recipientIDs = await resolveNoticeRecipients(notice)
        const rows = await NoticeAcknowledgment.find({ noticeID: notice._id })
            .select("employeeID readAt acknowledgedAt").lean()
        const byEmp = new Map(rows.map(r => [String(r.employeeID), r]))

        const ackedCount = rows.filter(r => r.acknowledgedAt).length
        const readCount  = rows.filter(r => r.readAt).length

        // Narrow the id set to the requested bucket BEFORE paging, so page 2 of "pending"
        // is page 2 of pending rather than page 2 of everyone.
        let scopedIDs = recipientIDs
        if (statusFilter === "acknowledged") scopedIDs = recipientIDs.filter(id => byEmp.get(String(id))?.acknowledgedAt)
        else if (statusFilter === "read")    scopedIDs = recipientIDs.filter(id => byEmp.get(String(id))?.readAt)
        else if (statusFilter === "pending") scopedIDs = recipientIDs.filter(id => !byEmp.has(String(id)))

        const empQuery = { _id: { $in: scopedIDs } }
        if (search) {
            const rx = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")
            empQuery.$or = [{ firstname: rx }, { lastname: rx }, { empCode: rx }, { email: rx }]
        }

        const [total, employees] = await Promise.all([
            Employee.countDocuments(empQuery),
            Employee.find(empQuery)
                .select("firstname lastname empCode email department designation organizationID")
                .populate("department", "name")
                .populate("designation", "name")
                .populate("organizationID", "name")
                .sort({ firstname: 1, lastname: 1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean(),
        ])
        await fillDeputedHostFields(employees)

        const data = employees.map(e => {
            const r = byEmp.get(String(e._id))
            return {
                _id: e._id,
                name: [e.firstname, e.lastname].filter(Boolean).join(" ").trim() || "—",
                empCode: e.empCode || "",
                email: e.email || "",
                department: e.department?.name || "",
                designation: e.designation?.name || "",
                organization: e.organizationID?.name || "",
                readAt: r?.readAt || null,
                acknowledgedAt: r?.acknowledgedAt || null,
                status: r?.acknowledgedAt ? "acknowledged" : (r?.readAt ? "read" : "pending"),
            }
        })

        return res.status(200).json({
            success: true,
            data,
            meta: {
                page, limit, total,
                totalPages: Math.max(1, Math.ceil(total / limit)),
                stats: {
                    recipients: recipientIDs.length,
                    recipientCountAtPublish: notice.recipientCount || 0,
                    read: readCount,
                    acknowledged: ackedCount,
                    pending: Math.max(0, recipientIDs.length - rows.length),
                },
                requireAcknowledgment: notice.requireAcknowledgment === true,
            },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

/**
 * GET /notice/channels — which delivery channels are actually available for an org.
 *
 * The create dialog needs this to render the WhatsApp checkbox as disabled-with-a-reason
 * rather than letting HR tick a channel that will silently never send. Deliberately its own
 * tiny endpoint: the settings config route it would otherwise read is gated on ROLE_MANAGE,
 * which whoever writes notices generally does not have.
 */
export const HandleNoticeChannels = async (req, res) => {
    try {
        const orgID = req.query.organizationID || req.ORGID
        if (!orgID) {
            return res.status(400).json({ success: false, message: "Organization is required" })
        }
        if (!(await guardOrgScope(req, res, orgID))) return

        const { NotificationConfig } = await import("../models/NotificationConfig.model.js")
        const [org, config] = await Promise.all([
            Organization.findById(orgID).select("whatsappEnabled").lean(),
            NotificationConfig.findOne({ organizationID: orgID }).select("notices whatsapp.noticePublished").lean(),
        ])

        // Both defaults mirror the schema: `notices` is unset-means-on, the WhatsApp
        // sub-toggle is unset-means-on but only ever consulted when the master switch is on.
        const orgWhatsApp = org?.whatsappEnabled === true
        const eventWhatsApp = config?.whatsapp?.noticePublished !== false

        return res.status(200).json({
            success: true,
            data: {
                inApp: true,
                push: config?.notices?.enabled !== false,
                whatsapp: orgWhatsApp && eventWhatsApp,
                whatsappReason: !orgWhatsApp
                    ? "WhatsApp is switched off for this organization"
                    : (!eventWhatsApp ? "WhatsApp notices are switched off in notification settings" : ""),
                noticesEnabled: config?.notices?.enabled !== false,
            },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}
