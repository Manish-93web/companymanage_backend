import mongoose from 'mongoose'
import { Policy } from '../models/Policy.model.js'
import { PolicyAcknowledgment } from '../models/PolicyAcknowledgment.model.js'
import { Employee } from '../models/Employee.model.js'
import { fetchDescendantOrganizationIds } from '../utils/hierarchy.js'
import { resolveScopedOrgIds, guardOrgScope } from '../utils/orgScopeGuard.js'
import { getDepartmentDescendantIds, getDesignationDescendantIds } from '../utils/hierarchyHelpers.js'
import { logAction } from '../utils/logger.js'
import { fillDeputedHostFields } from '../utils/deputationVisibility.js'

// ─── Helpers ─────────────────────────────────────────────────────────────────

// Admin → unrestricted (null); HR/Manager → own tree ∪ any explicit scope grant. Mirrors
// LeaveType.controller.js's identical helper — lets a parent/Group-org HR target a policy at
// one specific child org instead of always falling back to their own login org.
const getAccessibleOrgIDSet = async (req) => {
    if (req.Role === "Admin") return null
    if (!req.ORGID && !(req.scopeOrganizationIDs?.length)) return new Set()
    return await resolveScopedOrgIds(req)
}

const getIp = (req) => {
    const forwarded = req.headers?.['x-forwarded-for']
    if (forwarded) return forwarded.split(',')[0].trim()
    return req.socket?.remoteAddress || req.ip || null
}

const bumpMinorVersion = (version) => {
    const [major, minor] = version.split('.').map(Number)
    return `${major}.${minor + 1}`
}

/**
 * Employee-policy applicability filter.
 * Handles all 4 scopes: all, department, designation, employment_type.
 */
const buildEmployeePolicyFilter = (employee, orgIDs) => ({
    organizationID: { $in: orgIDs },
    status: 'active',
    $or: [
        { 'applicableTo.scope': 'all' },
        { 'applicableTo.scope': 'department',       'applicableTo.ids': employee.department },
        { 'applicableTo.scope': 'designation',      'applicableTo.ids': employee.designation },
        { 'applicableTo.scope': 'employment_type',  'applicableTo.employmentTypes': employee.employmentType }
    ]
})

/**
 * Returns all active employee IDs that a policy applies to.
 * Uses Employee.status: 'Active' (capital A — matches the enum).
 */
const getApplicableEmployeeIds = async (policy) => {
    const baseQuery = { organizationID: policy.organizationID, status: 'Active' }
    const { scope, ids, employmentTypes } = policy.applicableTo

    if (scope === 'all') {
        return (await Employee.find(baseQuery).select('_id')).map(e => e._id)
    }
    if (scope === 'department') {
        // Roll parent depts into all sub-depts so a parent-scoped policy reaches children
        const expanded = (await Promise.all(ids.map(id => getDepartmentDescendantIds(id)))).flat()
        const deptIds = [...new Set(expanded)]
        return (await Employee.find({ ...baseQuery, department: { $in: deptIds } }).select('_id')).map(e => e._id)
    }
    if (scope === 'designation') {
        const expanded = (await Promise.all(ids.map(id => getDesignationDescendantIds(id)))).flat()
        const desigIds = [...new Set(expanded)]
        return (await Employee.find({ ...baseQuery, designation: { $in: desigIds } }).select('_id')).map(e => e._id)
    }
    if (scope === 'employment_type') {
        return (await Employee.find({ ...baseQuery, employmentType: { $in: employmentTypes } }).select('_id')).map(e => e._id)
    }
    return []
}

/**
 * Marks pending acknowledgments as overdue when policy deadline has passed.
 * Called before any read that surfaces acknowledgment status.
 */
const markOverdueAcknowledgments = async (policyIds) => {
    const now = new Date()
    const overduePolicies = await Policy.find({
        _id: { $in: policyIds },
        status: 'active',
        isAcknowledgmentRequired: true,
        acknowledgmentDeadline: { $lt: now, $ne: null }
    }).select('_id')

    if (overduePolicies.length === 0) return

    await PolicyAcknowledgment.updateMany(
        { policy: { $in: overduePolicies.map(p => p._id) }, status: 'pending' },
        { status: 'overdue' }
    )
}

/**
 * Shared helper: activate a policy and create pending acknowledgment records.
 * Used by both HandlePublishPolicy and HandleApprovePolicy.
 */
const activatePolicyAndCreateAcks = async (policy, req) => {
    policy.status = 'active'
    policy.publishedAt = new Date()
    if (!policy.effectiveDate) policy.effectiveDate = new Date()
    await policy.save()

    if (!policy.isAcknowledgmentRequired) return 0

    const employeeIds = await getApplicableEmployeeIds(policy)
    if (employeeIds.length === 0) return 0

    const ackDocs = employeeIds.map(empId => ({
        policy: policy._id,
        employee: empId,
        version: policy.version,
        cycle: 1,
        status: 'pending',
        organizationID: policy.organizationID
    }))

    await PolicyAcknowledgment.insertMany(ackDocs, { ordered: false }).catch(() => {})
    return employeeIds.length
}

// ─── POST /policies/create ────────────────────────────────────────────────────
export const HandleCreatePolicy = async (req, res) => {
    try {
        const {
            title, description, category, policyType,
            fileUrl, content, effectiveDate, reviewDate,
            isAcknowledgmentRequired, acknowledgmentDeadline,
            isLegallyMandated, reAcknowledgmentCycleDays, applicableTo
        } = req.body

        if (!title || !category || !policyType) {
            return res.status(400).json({ success: false, message: "title, category, and policyType are required" })
        }
        if (policyType === 'document' && !fileUrl) {
            return res.status(400).json({ success: false, message: "fileUrl is required for document type policies" })
        }
        if (policyType === 'inline' && !content) {
            return res.status(400).json({ success: false, message: "content is required for inline type policies" })
        }

        const allowedOrgs = await getAccessibleOrgIDSet(req)
        const organizationID = req.Role === 'Admin' ? req.body.organizationID : (req.body.organizationID || req.ORGID)
        if (!organizationID) {
            return res.status(400).json({ success: false, message: "organizationID is required" })
        }
        if (allowedOrgs && !allowedOrgs.has(organizationID.toString())) {
            return res.status(403).json({ success: false, message: "Picked organization is outside your scope" })
        }

        const policy = await Policy.create({
            title,
            description: description || "",
            category,
            policyType,
            fileUrl: fileUrl || null,
            content: content || null,
            version: "1.0",
            status: 'draft',
            effectiveDate: effectiveDate || null,
            reviewDate: reviewDate || null,
            isAcknowledgmentRequired: isAcknowledgmentRequired || false,
            acknowledgmentDeadline: acknowledgmentDeadline || null,
            isLegallyMandated: isLegallyMandated || false,
            reAcknowledgmentCycleDays: reAcknowledgmentCycleDays || null,
            applicableTo: applicableTo || { scope: 'all', ids: [], employmentTypes: [] },
            createdBy: req.HRid || req.AdminId,
            creatorModel: req.Role === 'Admin' ? 'Admin' : 'HumanResources',
            organizationID
        })

        logAction(req, "CREATE", "Policy", policy._id, "Policy", null, policy.toObject(), `Policy Created (Draft): ${policy.title}`)
        return res.status(201).json({ success: true, message: "Policy created as draft", data: policy })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// ─── GET /policies/all ────────────────────────────────────────────────────────
export const HandleAllPolicies = async (req, res) => {
    try {
        const { status, category, isLegallyMandated, reviewDue } = req.query

        let allowedOrgIDs
        if (req.Role === 'Admin') {
            const adminOrgId = req.query.organizationID
            if (adminOrgId && mongoose.Types.ObjectId.isValid(adminOrgId)) {
                const descendants = await fetchDescendantOrganizationIds(adminOrgId)
                allowedOrgIDs = [adminOrgId, ...descendants].map(id => new mongoose.Types.ObjectId(id))
            }
            // No organizationID provided → admin sees all policies across all orgs (no filter)
        } else {
            allowedOrgIDs = [...(await resolveScopedOrgIds(req))].map(id => new mongoose.Types.ObjectId(id))  // own tree ∪ grant — docs/ORG_SCOPE.md
        }

        const filter = {}
        if (allowedOrgIDs) filter.organizationID = { $in: allowedOrgIDs }
        if (status) filter.status = status
        if (category) filter.category = category
        if (isLegallyMandated !== undefined) filter.isLegallyMandated = isLegallyMandated === 'true'

        // Filter: policies whose review date has passed (review overdue)
        if (reviewDue === 'true') {
            filter.reviewDate = { $lt: new Date(), $ne: null }
            filter.status = { $in: ['active', 'draft', 'under_review'] }
        }

        const policies = await Policy.find(filter)
            .populate('createdBy', 'firstname lastname name')
            .sort({ createdAt: -1 })

        // Attach isReviewDue flag to each policy
        const now = new Date()
        const result = policies.map(p => {
            const obj = p.toObject()
            obj.isReviewDue = !!(p.reviewDate && p.reviewDate < now && p.status !== 'archived')
            return obj
        })

        return res.status(200).json({ success: true, message: "Policies retrieved successfully", data: result })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// ─── GET /policies/:policyID ──────────────────────────────────────────────────
export const HandleGetPolicy = async (req, res) => {
    try {
        const { policyID } = req.params

        const orgFilter = req.Role === 'Admin' ? {} : { organizationID: req.ORGID }
        const policy = await Policy.findOne({ _id: policyID, ...orgFilter })
            .populate('createdBy', 'firstname lastname name')

        if (!policy) {
            return res.status(404).json({ success: false, message: "Policy not found" })
        }

        let acknowledgmentStatus = null
        if (req.EMid) {
            const ack = await PolicyAcknowledgment.findOne({
                policy: policyID,
                employee: req.EMid,
                version: policy.version
            }).sort({ cycle: -1 })
            acknowledgmentStatus = ack ? { status: ack.status, cycle: ack.cycle, hasBeenRead: ack.hasBeenRead } : null
        }

        const now = new Date()
        const obj = policy.toObject()
        obj.isReviewDue = !!(policy.reviewDate && policy.reviewDate < now && policy.status !== 'archived')
        obj.acknowledgmentStatus = acknowledgmentStatus

        return res.status(200).json({ success: true, message: "Policy retrieved successfully", data: obj })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// ─── PUT /policies/:policyID ──────────────────────────────────────────────────
export const HandleUpdatePolicy = async (req, res) => {
    try {
        const { policyID } = req.params
        const {
            title, description, category, policyType,
            fileUrl, content, effectiveDate, reviewDate,
            isAcknowledgmentRequired, acknowledgmentDeadline,
            isLegallyMandated, reAcknowledgmentCycleDays, applicableTo, changeNote
        } = req.body

        const policy = await Policy.findById(policyID)
        if (!policy) return res.status(404).json({ success: false, message: "Policy not found" })
        if (!(await guardOrgScope(req, res, policy.organizationID))) return
        if (policy.status === 'archived') {
            return res.status(400).json({ success: false, message: "Archived policies cannot be edited. Unarchive first." })
        }

        const oldData = policy.toObject()
        const contentChanged = (fileUrl && fileUrl !== policy.fileUrl) || (content && content !== policy.content)

        // If active and content changes: archive the old version in previousVersions, bump version,
        // then create NEW pending ack records for new version (old acknowledged records are preserved as audit trail)
        if (policy.status === 'active' && contentChanged) {
            policy.previousVersions.push({
                version: policy.version,
                fileUrl: policy.fileUrl,
                content: policy.content,
                changeNote: changeNote || "",
                updatedAt: new Date(),
                updatedBy: req.HRid || req.AdminId,
                updatedByModel: req.Role === 'Admin' ? 'Admin' : 'HumanResources'
            })
            policy.version = bumpMinorVersion(policy.version)
        }

        if (title !== undefined) policy.title = title
        if (description !== undefined) policy.description = description
        if (category !== undefined) policy.category = category
        if (policyType !== undefined) policy.policyType = policyType
        if (fileUrl !== undefined) policy.fileUrl = fileUrl
        if (content !== undefined) policy.content = content
        if (effectiveDate !== undefined) policy.effectiveDate = effectiveDate
        if (reviewDate !== undefined) policy.reviewDate = reviewDate
        if (isAcknowledgmentRequired !== undefined) policy.isAcknowledgmentRequired = isAcknowledgmentRequired
        if (acknowledgmentDeadline !== undefined) policy.acknowledgmentDeadline = acknowledgmentDeadline
        if (isLegallyMandated !== undefined) policy.isLegallyMandated = isLegallyMandated
        if (reAcknowledgmentCycleDays !== undefined) policy.reAcknowledgmentCycleDays = reAcknowledgmentCycleDays
        if (applicableTo !== undefined) policy.applicableTo = applicableTo

        await policy.save()

        // P0 FIX: Create NEW pending records for the new version — never overwrite old ones.
        // Old version acknowledged records remain untouched as audit trail.
        if (policy.status === 'active' && contentChanged && policy.isAcknowledgmentRequired) {
            const employeeIds = await getApplicableEmployeeIds(policy)
            if (employeeIds.length > 0) {
                const newAckDocs = employeeIds.map(empId => ({
                    policy: policy._id,
                    employee: empId,
                    version: policy.version,
                    cycle: 1,
                    status: 'pending',
                    organizationID: policy.organizationID
                }))
                await PolicyAcknowledgment.insertMany(newAckDocs, { ordered: false }).catch(() => {})
            }
        }

        logAction(req, "UPDATE", "Policy", policy._id, "Policy", oldData, policy.toObject(), `Policy Updated: ${policy.title} (v${policy.version})`)
        return res.status(200).json({ success: true, message: "Policy updated successfully", data: policy })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// ─── DELETE /policies/:policyID  (soft archive) ───────────────────────────────
export const HandleArchivePolicy = async (req, res) => {
    try {
        const { policyID } = req.params

        const policy = await Policy.findById(policyID)
        if (!policy) return res.status(404).json({ success: false, message: "Policy not found" })
        if (!(await guardOrgScope(req, res, policy.organizationID))) return
        if (policy.status === 'archived') {
            return res.status(400).json({ success: false, message: "Policy is already archived" })
        }

        const oldData = policy.toObject()
        policy.status = 'archived'
        await policy.save()

        logAction(req, "UPDATE", "Policy", policy._id, "Policy", oldData, policy.toObject(), `Policy Archived: ${policy.title}`)
        return res.status(200).json({ success: true, message: "Policy archived successfully" })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// ─── PATCH /policies/:policyID/unarchive ──────────────────────────────────────
export const HandleUnarchivePolicy = async (req, res) => {
    try {
        const { policyID } = req.params

        const policy = await Policy.findById(policyID)
        if (!policy) return res.status(404).json({ success: false, message: "Policy not found" })
        if (!(await guardOrgScope(req, res, policy.organizationID))) return
        if (policy.status !== 'archived') {
            return res.status(400).json({ success: false, message: "Policy is not archived" })
        }

        const oldData = policy.toObject()
        policy.status = 'draft'
        await policy.save()

        logAction(req, "UPDATE", "Policy", policy._id, "Policy", oldData, policy.toObject(), `Policy Unarchived (restored to draft): ${policy.title}`)
        return res.status(200).json({ success: true, message: "Policy restored to draft", data: policy })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// ─── POST /policies/:policyID/submit-review ───────────────────────────────────
// HR-HR / HR-Manager submits a draft policy for admin review before publishing
export const HandleSubmitForReview = async (req, res) => {
    try {
        const { policyID } = req.params

        const policy = await Policy.findById(policyID)
        if (!policy) return res.status(404).json({ success: false, message: "Policy not found" })
        if (!(await guardOrgScope(req, res, policy.organizationID))) return

        if (policy.status !== 'draft') {
            return res.status(400).json({
                success: false,
                message: `Cannot submit for review — policy is currently '${policy.status}'. Only drafts can be submitted.`
            })
        }
        if (policy.policyType === 'document' && !policy.fileUrl) {
            return res.status(400).json({ success: false, message: "Cannot submit: no document uploaded" })
        }
        if (policy.policyType === 'inline' && !policy.content) {
            return res.status(400).json({ success: false, message: "Cannot submit: policy content is empty" })
        }

        const oldData = policy.toObject()
        policy.status = 'under_review'
        policy.reviewRejectionNote = null  // clear any previous rejection
        await policy.save()

        logAction(req, "UPDATE", "Policy", policy._id, "Policy", oldData, policy.toObject(), `Policy Submitted for Review: ${policy.title}`)
        return res.status(200).json({ success: true, message: "Policy submitted for review", data: policy })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// ─── POST /policies/:policyID/approve ────────────────────────────────────────
// HR-Admin / Admin approves a policy under review → publishes it
export const HandleApprovePolicy = async (req, res) => {
    try {
        const { policyID } = req.params

        const policy = await Policy.findById(policyID)
        if (!policy) return res.status(404).json({ success: false, message: "Policy not found" })
        if (!(await guardOrgScope(req, res, policy.organizationID))) return

        if (policy.status !== 'under_review') {
            return res.status(400).json({
                success: false,
                message: `Cannot approve — policy is '${policy.status}'. Only policies under review can be approved.`
            })
        }

        const oldData = policy.toObject()
        policy.reviewedBy = req.HRid || req.AdminId
        policy.reviewedByModel = req.Role === 'Admin' ? 'Admin' : 'HumanResources'
        policy.reviewedAt = new Date()
        policy.reviewRejectionNote = null

        const acknowledgedCount = await activatePolicyAndCreateAcks(policy, req)

        logAction(req, "UPDATE", "Policy", policy._id, "Policy", oldData, policy.toObject(),
            `Policy Approved & Published: ${policy.title} — ${acknowledgedCount} acknowledgment records created`)

        return res.status(200).json({
            success: true,
            message: `Policy approved and published. ${policy.isAcknowledgmentRequired ? `${acknowledgedCount} employees assigned for acknowledgment.` : ''}`,
            data: policy
        })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// ─── POST /policies/:policyID/reject-review ───────────────────────────────────
// HR-Admin / Admin rejects a policy under review → returns it to draft with a note
export const HandleRejectReview = async (req, res) => {
    try {
        const { policyID } = req.params
        const { rejectionNote } = req.body

        if (!rejectionNote || !rejectionNote.trim()) {
            return res.status(400).json({ success: false, message: "rejectionNote is required" })
        }

        const policy = await Policy.findById(policyID)
        if (!policy) return res.status(404).json({ success: false, message: "Policy not found" })
        if (!(await guardOrgScope(req, res, policy.organizationID))) return

        if (policy.status !== 'under_review') {
            return res.status(400).json({
                success: false,
                message: `Cannot reject — policy is '${policy.status}'. Only policies under review can be rejected.`
            })
        }

        const oldData = policy.toObject()
        policy.status = 'draft'
        policy.reviewRejectionNote = rejectionNote.trim()
        policy.reviewedBy = req.HRid || req.AdminId
        policy.reviewedByModel = req.Role === 'Admin' ? 'Admin' : 'HumanResources'
        policy.reviewedAt = new Date()
        await policy.save()

        logAction(req, "UPDATE", "Policy", policy._id, "Policy", oldData, policy.toObject(),
            `Policy Review Rejected: ${policy.title} — "${rejectionNote}"`)

        return res.status(200).json({ success: true, message: "Policy returned to draft with rejection note", data: policy })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// ─── POST /policies/:policyID/publish ────────────────────────────────────────
// Direct publish (HR-Admin / Admin bypass — skips review flow)
export const HandlePublishPolicy = async (req, res) => {
    try {
        const { policyID } = req.params

        const policy = await Policy.findById(policyID)
        if (!policy) return res.status(404).json({ success: false, message: "Policy not found" })
        if (!(await guardOrgScope(req, res, policy.organizationID))) return

        if (policy.status === 'active') {
            return res.status(400).json({ success: false, message: "Policy is already published" })
        }
        if (policy.status === 'archived') {
            return res.status(400).json({ success: false, message: "Cannot publish an archived policy. Unarchive first." })
        }
        if (policy.policyType === 'document' && !policy.fileUrl) {
            return res.status(400).json({ success: false, message: "Cannot publish: no document uploaded" })
        }
        if (policy.policyType === 'inline' && !policy.content) {
            return res.status(400).json({ success: false, message: "Cannot publish: policy content is empty" })
        }

        const oldData = policy.toObject()
        const acknowledgedCount = await activatePolicyAndCreateAcks(policy, req)

        logAction(req, "UPDATE", "Policy", policy._id, "Policy", oldData, policy.toObject(),
            `Policy Published (direct): ${policy.title} — ${acknowledgedCount} acknowledgment records created`)

        return res.status(200).json({
            success: true,
            message: `Policy published. ${policy.isAcknowledgmentRequired ? `${acknowledgedCount} employees assigned for acknowledgment.` : ''}`,
            data: policy
        })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// ─── POST /policies/:policyID/mark-read ──────────────────────────────────────
// Employee marks policy as read — unlocks the acknowledge button on the frontend
export const HandleMarkPolicyRead = async (req, res) => {
    try {
        const { policyID } = req.params

        if (!req.EMid) {
            return res.status(403).json({ success: false, message: "Employee access required" })
        }

        const policy = await Policy.findById(policyID)
        if (!policy) return res.status(404).json({ success: false, message: "Policy not found" })
        if (policy.status !== 'active') {
            return res.status(400).json({ success: false, message: "Policy is not active" })
        }

        const ack = await PolicyAcknowledgment.findOne({
            policy: policyID,
            employee: req.EMid,
            version: policy.version
        }).sort({ cycle: -1 })

        if (!ack) {
            return res.status(404).json({
                success: false,
                message: "No acknowledgment record found. This policy may not apply to you."
            })
        }

        if (ack.hasBeenRead) {
            return res.status(200).json({ success: true, message: "Already marked as read", data: { readAt: ack.readAt } })
        }

        ack.hasBeenRead = true
        ack.readAt = new Date()
        await ack.save()

        return res.status(200).json({ success: true, message: "Policy marked as read", data: { readAt: ack.readAt } })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// ─── POST /policies/:policyID/acknowledge ────────────────────────────────────
export const HandleAcknowledgePolicy = async (req, res) => {
    try {
        const { policyID } = req.params

        if (!req.EMid) {
            return res.status(403).json({ success: false, message: "Only employees can acknowledge policies" })
        }

        const policy = await Policy.findById(policyID)
        if (!policy) return res.status(404).json({ success: false, message: "Policy not found" })
        if (policy.status !== 'active') {
            return res.status(400).json({ success: false, message: "Policy is not currently active" })
        }
        if (!policy.isAcknowledgmentRequired) {
            return res.status(400).json({ success: false, message: "This policy does not require acknowledgment" })
        }

        const ack = await PolicyAcknowledgment.findOne({
            policy: policyID,
            employee: req.EMid,
            version: policy.version
        }).sort({ cycle: -1 })

        if (!ack) {
            return res.status(404).json({
                success: false,
                message: "No acknowledgment record found. This policy may not apply to you."
            })
        }
        if (ack.status === 'acknowledged') {
            return res.status(400).json({ success: false, message: "You have already acknowledged this policy" })
        }

        // P2: Read-before-acknowledge gate
        if (!ack.hasBeenRead) {
            return res.status(400).json({
                success: false,
                message: "Please read the policy before acknowledging. Open the policy first."
            })
        }

        ack.status = 'acknowledged'
        ack.acknowledgedAt = new Date()
        ack.ipAddress = getIp(req)
        ack.deviceInfo = req.headers['user-agent'] || null
        await ack.save()

        logAction(req, "UPDATE", "PolicyAcknowledgment", ack._id, "PolicyAcknowledgment", null, ack.toObject(),
            `Employee acknowledged policy: ${policy.title} (v${policy.version}, cycle ${ack.cycle})`)

        return res.status(200).json({
            success: true,
            message: "Policy acknowledged successfully",
            data: { acknowledgedAt: ack.acknowledgedAt, version: ack.version, cycle: ack.cycle }
        })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// ─── GET /policies/:policyID/acknowledgments ──────────────────────────────────
// Compliance report — HR/Admin
export const HandlePolicyAcknowledgments = async (req, res) => {
    try {
        const { policyID } = req.params
        const { status, departmentID } = req.query

        const policy = await Policy.findById(policyID)
        if (!policy) return res.status(404).json({ success: false, message: "Policy not found" })

        await markOverdueAcknowledgments([policy._id])

        const ackFilter = { policy: policyID }
        if (status) ackFilter.status = status

        const acknowledgments = await PolicyAcknowledgment.find(ackFilter)
            .populate({
                path: 'employee',
                select: 'firstname lastname email contactnumber employmentType department designation',
                populate: [
                    { path: 'department', select: 'name' },
                    { path: 'designation', select: 'name' }
                ]
            })
            .sort({ cycle: -1, status: 1, acknowledgedAt: -1 })
        await fillDeputedHostFields(acknowledgments.map(a => a.employee).filter(Boolean))

        const filtered = departmentID
            ? acknowledgments.filter(a => a.employee?.department?._id?.toString() === departmentID)
            : acknowledgments

        const total = filtered.length
        const acknowledged = filtered.filter(a => a.status === 'acknowledged').length
        const pending = filtered.filter(a => a.status === 'pending').length
        const overdue = filtered.filter(a => a.status === 'overdue').length
        const compliancePercent = total > 0 ? Math.round((acknowledged / total) * 100) : 0

        return res.status(200).json({
            success: true,
            message: "Acknowledgment compliance report retrieved",
            data: {
                policy: { _id: policy._id, title: policy.title, version: policy.version },
                summary: { total, acknowledged, pending, overdue, compliancePercent },
                acknowledgments: filtered
            }
        })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// ─── GET /policies/my/list ────────────────────────────────────────────────────
export const HandleMyPolicies = async (req, res) => {
    try {
        if (!req.EMid) return res.status(403).json({ success: false, message: "Employee access required" })

        const employee = await Employee.findById(req.EMid).select('department designation employmentType organizationID')
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" })

        const allowedOrgIDs = [...(await resolveScopedOrgIds(req))].map(id => new mongoose.Types.ObjectId(id))  // own tree ∪ grant — docs/ORG_SCOPE.md

        const policies = await Policy.find(buildEmployeePolicyFilter(employee, allowedOrgIDs))
            .select('title description category policyType version status isAcknowledgmentRequired isLegallyMandated acknowledgmentDeadline effectiveDate reviewDate publishedAt reAcknowledgmentCycleDays')
            .sort({ isLegallyMandated: -1, createdAt: -1 })

        if (policies.length === 0) {
            return res.status(200).json({ success: true, message: "No policies found", data: { pendingAcknowledgmentCount: 0, policies: [] } })
        }

        const policyIds = policies.map(p => p._id)
        await markOverdueAcknowledgments(policyIds)

        // Fetch latest cycle acknowledgment per policy for this employee
        const acknowledgments = await PolicyAcknowledgment.aggregate([
            { $match: { policy: { $in: policyIds }, employee: new mongoose.Types.ObjectId(req.EMid) } },
            { $sort: { cycle: -1 } },
            { $group: { _id: '$policy', status: { $first: '$status' }, acknowledgedAt: { $first: '$acknowledgedAt' }, version: { $first: '$version' }, cycle: { $first: '$cycle' }, hasBeenRead: { $first: '$hasBeenRead' } } }
        ])

        const ackMap = {}
        for (const a of acknowledgments) {
            ackMap[a._id.toString()] = { status: a.status, acknowledgedAt: a.acknowledgedAt, version: a.version, cycle: a.cycle, hasBeenRead: a.hasBeenRead }
        }

        const now = new Date()
        const result = policies.map(p => {
            const obj = p.toObject()
            obj.acknowledgment = ackMap[p._id.toString()] || (p.isAcknowledgmentRequired ? { status: 'pending', acknowledgedAt: null } : null)
            obj.isReviewDue = !!(p.reviewDate && p.reviewDate < now)
            return obj
        })

        const pendingAcknowledgmentCount = result.filter(
            p => p.isAcknowledgmentRequired && p.acknowledgment?.status !== 'acknowledged'
        ).length

        return res.status(200).json({
            success: true,
            message: "Policies retrieved successfully",
            data: { pendingAcknowledgmentCount, policies: result }
        })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// ─── GET /policies/my/acknowledgments ────────────────────────────────────────
export const HandleMyAcknowledgments = async (req, res) => {
    try {
        if (!req.EMid) return res.status(403).json({ success: false, message: "Employee access required" })

        const acks = await PolicyAcknowledgment.find({ employee: req.EMid })
            .populate('policy', 'title category version isLegallyMandated acknowledgmentDeadline effectiveDate')
            .sort({ updatedAt: -1 })

        return res.status(200).json({
            success: true,
            message: "Acknowledgment history retrieved",
            data: {
                summary: {
                    total: acks.length,
                    acknowledged: acks.filter(a => a.status === 'acknowledged').length,
                    pending: acks.filter(a => a.status === 'pending').length,
                    overdue: acks.filter(a => a.status === 'overdue').length
                },
                acknowledgments: acks
            }
        })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// ─── POST /policies/:policyID/trigger-reacknowledgment ───────────────────────
// P1: HR manually triggers an annual re-acknowledgment cycle.
// Creates new pending records (new cycle number) for all applicable employees.
// Old cycle records remain untouched as audit trail.
export const HandleTriggerReAcknowledgmentCycle = async (req, res) => {
    try {
        const { policyID } = req.params

        const policy = await Policy.findById(policyID)
        if (!policy) return res.status(404).json({ success: false, message: "Policy not found" })

        if (policy.status !== 'active') {
            return res.status(400).json({ success: false, message: "Re-acknowledgment can only be triggered for active policies" })
        }
        if (!policy.isAcknowledgmentRequired) {
            return res.status(400).json({ success: false, message: "This policy does not require acknowledgment" })
        }

        // Find the highest cycle number currently in use for this policy
        const maxCycleResult = await PolicyAcknowledgment.aggregate([
            { $match: { policy: new mongoose.Types.ObjectId(policyID) } },
            { $group: { _id: null, maxCycle: { $max: '$cycle' } } }
        ])
        const newCycle = (maxCycleResult[0]?.maxCycle || 0) + 1

        const employeeIds = await getApplicableEmployeeIds(policy)
        if (employeeIds.length === 0) {
            return res.status(200).json({ success: true, message: "No applicable employees found", data: { newCycle, assigned: 0 } })
        }

        const ackDocs = employeeIds.map(empId => ({
            policy: policy._id,
            employee: empId,
            version: policy.version,
            cycle: newCycle,
            status: 'pending',
            organizationID: policy.organizationID
        }))

        await PolicyAcknowledgment.insertMany(ackDocs, { ordered: false }).catch(() => {})

        policy.lastReAcknowledgmentTriggeredAt = new Date()
        await policy.save()

        logAction(req, "UPDATE", "Policy", policy._id, "Policy", {}, { lastReAcknowledgmentTriggeredAt: policy.lastReAcknowledgmentTriggeredAt },
            `Re-acknowledgment cycle ${newCycle} triggered for: ${policy.title} — ${employeeIds.length} employees assigned`)

        return res.status(200).json({
            success: true,
            message: `Re-acknowledgment cycle ${newCycle} triggered. ${employeeIds.length} employees assigned.`,
            data: { newCycle, assigned: employeeIds.length, triggeredAt: policy.lastReAcknowledgmentTriggeredAt }
        })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// ─── GET /policies/compliance/summary ────────────────────────────────────────
export const HandleComplianceSummary = async (req, res) => {
    try {
        const organizationID = req.Role === 'Admin' ? req.query.organizationID : req.ORGID
        if (!organizationID) return res.status(200).json({ success: true, message: "No organization selected", data: [] })

        const activePolicies = await Policy.find({
            organizationID,
            status: 'active',
            isAcknowledgmentRequired: true
        }).select('title category isLegallyMandated version reAcknowledgmentCycleDays lastReAcknowledgmentTriggeredAt reviewDate')

        if (activePolicies.length === 0) {
            return res.status(200).json({ success: true, message: "No active acknowledgment-required policies", data: [] })
        }

        const policyIds = activePolicies.map(p => p._id)

        const aggResult = await PolicyAcknowledgment.aggregate([
            { $match: { policy: { $in: policyIds }, organizationID: new mongoose.Types.ObjectId(organizationID) } },
            {
                $group: {
                    _id: { policy: '$policy', status: '$status' },
                    count: { $sum: 1 }
                }
            }
        ])

        const countMap = {}
        for (const row of aggResult) {
            const pid = row._id.policy.toString()
            if (!countMap[pid]) countMap[pid] = { acknowledged: 0, pending: 0, overdue: 0 }
            countMap[pid][row._id.status] = row.count
        }

        const now = new Date()
        const summary = activePolicies.map(p => {
            const counts = countMap[p._id.toString()] || { acknowledged: 0, pending: 0, overdue: 0 }
            const total = counts.acknowledged + counts.pending + counts.overdue

            // Flag if annual re-acknowledgment cycle is due
            let isReAcknowledgmentDue = false
            if (p.reAcknowledgmentCycleDays && p.lastReAcknowledgmentTriggeredAt) {
                const nextDue = new Date(p.lastReAcknowledgmentTriggeredAt)
                nextDue.setDate(nextDue.getDate() + p.reAcknowledgmentCycleDays)
                isReAcknowledgmentDue = nextDue < now
            } else if (p.reAcknowledgmentCycleDays && p.publishedAt) {
                const nextDue = new Date(p.publishedAt)
                nextDue.setDate(nextDue.getDate() + p.reAcknowledgmentCycleDays)
                isReAcknowledgmentDue = nextDue < now
            }

            return {
                _id: p._id,
                title: p.title,
                category: p.category,
                isLegallyMandated: p.isLegallyMandated,
                version: p.version,
                isReviewDue: !!(p.reviewDate && p.reviewDate < now),
                isReAcknowledgmentDue,
                total,
                acknowledged: counts.acknowledged,
                pending: counts.pending,
                overdue: counts.overdue,
                compliancePercent: total > 0 ? Math.round((counts.acknowledged / total) * 100) : 0
            }
        })

        return res.status(200).json({ success: true, message: "Compliance summary retrieved", data: summary })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// ─── POST /policies/bulk-assign ───────────────────────────────────────────────
// P9: Bulk assign all applicable active policies to a cohort of employees.
// Use case: onboarding a batch of new joiners after import, or assigning policies
// to a new department/designation group.
//
// Body options (pick one):
//   { employeeIds: ['id1','id2',...] }          — specific employees
//   { scope: 'department',  scopeId: 'deptId' } — all employees in a department
//   { scope: 'designation', scopeId: 'desigId'} — all employees in a designation
//   { scope: 'employment_type', employmentTypes: ['Contract','Intern'] }
//
// For each employee, only policies that actually apply to them (via their own
// department/designation/employmentType/all scope) will be assigned.
export const HandleBulkAssignPolicies = async (req, res) => {
    try {
        const { employeeIds, scope, scopeId, employmentTypes } = req.body

        const organizationID = req.Role === 'Admin' ? req.body.organizationID : req.ORGID
        if (!organizationID) {
            return res.status(400).json({ success: false, message: "organizationID is required" })
        }

        // ── Resolve target employee list ──────────────────────────────────────
        let targetEmployeeIds = []

        if (employeeIds && Array.isArray(employeeIds) && employeeIds.length > 0) {
            targetEmployeeIds = employeeIds.map(id => new mongoose.Types.ObjectId(id))

        } else if (scope === 'department' && scopeId) {
            const emps = await Employee.find({
                organizationID,
                department: new mongoose.Types.ObjectId(scopeId),
                status: 'Active'
            }).select('_id')
            targetEmployeeIds = emps.map(e => e._id)

        } else if (scope === 'designation' && scopeId) {
            const emps = await Employee.find({
                organizationID,
                designation: new mongoose.Types.ObjectId(scopeId),
                status: 'Active'
            }).select('_id')
            targetEmployeeIds = emps.map(e => e._id)

        } else if (scope === 'employment_type' && employmentTypes?.length > 0) {
            const emps = await Employee.find({
                organizationID,
                employmentType: { $in: employmentTypes },
                status: 'Active'
            }).select('_id')
            targetEmployeeIds = emps.map(e => e._id)

        } else {
            return res.status(400).json({
                success: false,
                message: "Provide either employeeIds[], or scope + scopeId/employmentTypes"
            })
        }

        if (targetEmployeeIds.length === 0) {
            return res.status(200).json({
                success: true,
                message: "No employees found for the given scope",
                data: { employeesResolved: 0, recordsCreated: 0 }
            })
        }

        // ── Fetch all employees with profile data for per-employee policy matching ──
        const employees = await Employee.find({
            _id: { $in: targetEmployeeIds }
        }).select('_id department designation employmentType organizationID')

        // ── Get all active acknowledgment-required policies for the org ────────
        const activePolicies = await Policy.find({
            organizationID,
            status: 'active',
            isAcknowledgmentRequired: true
        }).select('_id version applicableTo')

        if (activePolicies.length === 0) {
            return res.status(200).json({
                success: true,
                message: "No active acknowledgment-required policies found in this organization",
                data: { employeesResolved: employees.length, policiesFound: 0, recordsCreated: 0 }
            })
        }

        // ── Get current max cycle per policy ──────────────────────────────────
        const policyIds = activePolicies.map(p => p._id)
        const cycleAgg = await PolicyAcknowledgment.aggregate([
            { $match: { policy: { $in: policyIds } } },
            { $group: { _id: '$policy', maxCycle: { $max: '$cycle' } } }
        ])
        const cycleByCycleMap = {}
        for (const row of cycleAgg) {
            cycleByCycleMap[row._id.toString()] = row.maxCycle
        }

        // ── Build acknowledgment records ───────────────────────────────────────
        // For each employee, only assign policies that actually apply to them.
        const ackDocs = []
        for (const employee of employees) {
            for (const policy of activePolicies) {
                const { scope: pScope, ids, employmentTypes: pEmpTypes } = policy.applicableTo

                const applies =
                    pScope === 'all' ||
                    (pScope === 'department'      && employee.department  && ids.some(id => id.equals(employee.department))) ||
                    (pScope === 'designation'     && employee.designation && ids.some(id => id.equals(employee.designation))) ||
                    (pScope === 'employment_type' && employee.employmentType && pEmpTypes.includes(employee.employmentType))

                if (!applies) continue

                ackDocs.push({
                    policy: policy._id,
                    employee: employee._id,
                    version: policy.version,
                    cycle: cycleByCycleMap[policy._id.toString()] || 1,
                    status: 'pending',
                    organizationID
                })
            }
        }

        if (ackDocs.length === 0) {
            return res.status(200).json({
                success: true,
                message: "No applicable policy assignments found for these employees",
                data: { employeesResolved: employees.length, policiesFound: activePolicies.length, recordsCreated: 0 }
            })
        }

        // ordered: false — skip duplicates (employees who already have a record)
        const insertResult = await PolicyAcknowledgment.insertMany(ackDocs, { ordered: false })
            .then(res => ({ insertedCount: res.length }))
            .catch(err => ({ insertedCount: err.result?.nInserted || 0 }))

        logAction(req, "CREATE", "PolicyAcknowledgment", null, "PolicyAcknowledgment", null, null,
            `Bulk policy assignment: ${insertResult.insertedCount} records created for ${employees.length} employees`)

        return res.status(200).json({
            success: true,
            message: `Bulk assignment complete. ${insertResult.insertedCount} new acknowledgment records created.`,
            data: {
                employeesResolved: employees.length,
                policiesFound: activePolicies.length,
                recordsCreated: insertResult.insertedCount,
                skippedAlreadyAssigned: ackDocs.length - insertResult.insertedCount
            }
        })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}
