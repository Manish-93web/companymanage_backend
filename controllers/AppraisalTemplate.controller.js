import { AppraisalTemplate } from '../models/AppraisalTemplate.model.js'
import { AppraisalCycle } from '../models/AppraisalCycle.model.js'
import { logAction } from '../utils/logger.js'
import { fetchAncestorOrganizationIds, fetchDescendantOrganizationIds } from '../utils/hierarchy.js'
import { resolveScopedOrgIds } from '../utils/orgScopeGuard.js'
import mongoose from 'mongoose'

// Case-insensitive substring search — same escaping convention as SalarySet.controller.js.
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// ─── Save (Create or Update) ───────────────────────────────────────────────
// Single upsert endpoint: body.id present → update that template, absent → create a new
// one. Replaces the old separate POST /create + PATCH /update/:id pair — one route to keep
// scope/validation in sync, and the frontend save button never has to branch on which verb
// to call.
/**
 * Validate the 360° block, its optional question set, and the weight budget the three
 * halves of a rating have to share.
 *
 * The KPI criteria take whatever goal + peer haven't claimed, so goal + peer > 100 would
 * push the KPI half's weight negative. Returns an error string, or null when valid.
 * Callers pass MERGED values (existing ∪ submitted) so a partial update cannot land the
 * template in a combination neither request would have been allowed to set on its own.
 */
const validatePeerConfig = (peer, peerCriteria, goalWeightage) => {
    const pw = Number(peer?.weightage) || 0
    if (isNaN(pw) || pw < 0 || pw > 100)
        return "Peer review weightage must be between 0 and 100"

    const gw = Number(goalWeightage) || 0
    if (gw + pw > 100)
        return `Goal weightage (${gw}%) and peer weightage (${pw}%) cannot exceed 100% together — the KPI criteria take the remainder`

    if (pw > 0 && !peer?.enabled)
        return "Peer review must be enabled before it can carry any weightage"

    if (Array.isArray(peerCriteria) && peerCriteria.length > 0) {
        const names = peerCriteria.map(c => c.name?.trim()?.toLowerCase() || "")
        if (names.some(n => !n))
            return "Every peer review question needs a name"
        if (new Set(names).size !== names.length)
            return "Duplicate peer review question names are not allowed"
        if (peerCriteria.some(c => !(Number(c.maxScore) > 0)))
            return "Every peer review question needs a max score above 0"
        const sum = peerCriteria.reduce((acc, c) => acc + (Number(c.weightage) || 0), 0)
        if (Math.abs(sum - 100) > 0.01)
            return `Peer review question weightages must sum to 100. Current sum: ${sum}`
    }
    return null
}

export const HandleSaveAppraisalTemplate = async (req, res) => {
    try {
        const { id } = req.body

        if (id) {
            // ─── Update ───
            const { name, description, ratingScale, criteria, incrementRules, isActive, goalWeightage,
                    peerReview, peerCriteria, potentialRatingEnabled } = req.body
            const query = { _id: id }
            if (req.Role !== "Admin") query.organizationID = { $in: [...(await resolveScopedOrgIds(req))] }   // own tree ∪ grant — docs/ORG_SCOPE.md

            const template = await AppraisalTemplate.findOne(query)
            if (!template) return res.status(404).json({ success: false, message: "Template not found" })

            // Guard: cannot edit a template that is linked to an Active/Completed cycle
            const activeCycle = await AppraisalCycle.findOne({
                templateID: id,
                status: { $in: ["Active", "Completed"] }
            })
            if (activeCycle)
                return res.status(400).json({ success: false, message: "Cannot edit template linked to an active or completed cycle. Create a new template instead." })

            // Re-validate criteria if provided
            if (criteria) {
                const totalWeightage = criteria.reduce((sum, c) => sum + (Number(c.weightage) || 0), 0)
                if (Math.abs(totalWeightage - 100) > 0.01)
                    return res.status(400).json({ success: false, message: `KPI weightages must sum to 100. Current sum: ${totalWeightage}` })

                const criteriaNames = criteria.map(c => c.name?.trim()?.toLowerCase())
                if (new Set(criteriaNames).size !== criteriaNames.length)
                    return res.status(400).json({ success: false, message: "Duplicate KPI criterion names are not allowed" })
            }

            const oldData = template.toObject()
            const updateData = {}
            if (name !== undefined) updateData.name = name.trim()
            if (description !== undefined) updateData.description = description
            if (ratingScale !== undefined) updateData.ratingScale = ratingScale
            if (criteria !== undefined) updateData.criteria = criteria
            if (incrementRules !== undefined) updateData.incrementRules = incrementRules
            if (isActive !== undefined) updateData.isActive = isActive
            if (goalWeightage !== undefined) {
                const gw = Number(goalWeightage)
                if (isNaN(gw) || gw < 0 || gw > 100)
                    return res.status(400).json({ success: false, message: "Goal weightage must be between 0 and 100" })
                updateData.goalWeightage = gw
            }
            if (potentialRatingEnabled !== undefined) updateData.potentialRatingEnabled = !!potentialRatingEnabled

            // 360° block — validated against the MERGED result, not the submitted fragment,
            // so a request that changes only the weightage is still checked against the
            // enabled flag and goal weightage already stored.
            if (peerReview !== undefined || peerCriteria !== undefined || goalWeightage !== undefined) {
                const mergedPeer = {
                    enabled:   peerReview?.enabled   !== undefined ? !!peerReview.enabled   : !!template.peerReview?.enabled,
                    anonymous: peerReview?.anonymous !== undefined ? !!peerReview.anonymous : (template.peerReview?.anonymous !== false),
                    weightage: peerReview?.weightage !== undefined ? Number(peerReview.weightage) : (template.peerReview?.weightage || 0)
                }
                const mergedCriteria = peerCriteria !== undefined ? peerCriteria : (template.peerCriteria || [])
                const mergedGoalWeightage = goalWeightage !== undefined ? Number(goalWeightage) : (template.goalWeightage || 0)

                const peerError = validatePeerConfig(mergedPeer, mergedCriteria, mergedGoalWeightage)
                if (peerError) return res.status(400).json({ success: false, message: peerError })

                if (peerReview !== undefined) updateData.peerReview = mergedPeer
                if (peerCriteria !== undefined) updateData.peerCriteria = peerCriteria
            }

            const updated = await AppraisalTemplate.findByIdAndUpdate(id, updateData, { new: true })
            logAction(req, "UPDATE", "Appraisal", id, "AppraisalTemplate", oldData, updateData, `Appraisal template updated`)
            return res.status(200).json({ success: true, message: "Template updated", data: updated })
        }

        // ─── Create ───
        const { name, description, ratingScale, criteria, incrementRules, goalWeightage,
                peerReview, peerCriteria, potentialRatingEnabled, organizationID: bodyOrgID } = req.body
        // Admin token has no ORGID — they must pass organizationID in the body
        const orgID = req.ORGID || bodyOrgID
        if (!orgID) return res.status(400).json({ success: false, message: "organizationID is required" })

        if (!name || !name.trim()) return res.status(400).json({ success: false, message: "Template name is required" })
        if (!criteria || !Array.isArray(criteria) || criteria.length === 0)
            return res.status(400).json({ success: false, message: "At least one KPI criterion is required" })
        if (!incrementRules || !Array.isArray(incrementRules) || incrementRules.length === 0)
            return res.status(400).json({ success: false, message: "Increment rules are required" })

        // Validate criteria weightage sums to 100
        const totalWeightage = criteria.reduce((sum, c) => sum + (Number(c.weightage) || 0), 0)
        if (Math.abs(totalWeightage - 100) > 0.01)
            return res.status(400).json({ success: false, message: `KPI weightages must sum to 100. Current sum: ${totalWeightage}` })

        // Validate no duplicate criterion names
        const criteriaNames = criteria.map(c => c.name?.trim()?.toLowerCase())
        if (new Set(criteriaNames).size !== criteriaNames.length)
            return res.status(400).json({ success: false, message: "Duplicate KPI criterion names are not allowed" })

        // Goals contribute 0% unless a template opts in — see AppraisalTemplate.goalWeightage.
        const gw = goalWeightage === undefined ? 0 : Number(goalWeightage)
        if (isNaN(gw) || gw < 0 || gw > 100)
            return res.status(400).json({ success: false, message: "Goal weightage must be between 0 and 100" })

        // 360° peer review is off and weightless unless a template opts in — same
        // no-behaviour-change-by-default contract as goalWeightage above.
        const peerBlock = {
            enabled:   !!peerReview?.enabled,
            anonymous: peerReview?.anonymous !== false,
            weightage: Number(peerReview?.weightage) || 0
        }
        const peerError = validatePeerConfig(peerBlock, peerCriteria, gw)
        if (peerError) return res.status(400).json({ success: false, message: peerError })

        const exists = await AppraisalTemplate.findOne({ name: name.trim(), organizationID: orgID })
        if (exists) return res.status(400).json({ success: false, message: "A template with this name already exists" })

        const performedBy = req.HRid || req.EMid || null
        const performedByRole = req.Role || ""

        const template = await AppraisalTemplate.create({
            name: name.trim(),
            description: description || "",
            organizationID: orgID,
            ratingScale: ratingScale || { min: 1, max: 5, labels: [] },
            criteria,
            incrementRules,
            goalWeightage: gw,
            peerReview: peerBlock,
            peerCriteria: Array.isArray(peerCriteria) ? peerCriteria : [],
            potentialRatingEnabled: !!potentialRatingEnabled,
            createdBy: performedBy,
            createdByModel: req.HRid ? 'HumanResources' : 'Employee',
            createdByRole: performedByRole
        })

        logAction(req, "CREATE", "Appraisal", template._id, "AppraisalTemplate", {}, template.toObject(), `Appraisal template "${name}" created`)
        return res.status(200).json({ success: true, message: "Appraisal template created", data: template })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ─── Get All ─────────────────────────────────────────────────────────────────
export const HandleGetAllAppraisalTemplates = async (req, res) => {
    try {
        const { search, page = 1, limit = 20 } = req.query
        const query = {}
        if (req.query.isActive !== undefined) query.isActive = req.query.isActive === 'true'
        if (search && search.trim()) {
            const re = new RegExp(escapeRegex(search.trim()), 'i')
            query.$or = [{ name: re }, { description: re }]
        }

        if (req.Role === "Admin") {
            // Admin: optionally filter by a specific org, else see all
            if (req.query.organizationID) query.organizationID = req.query.organizationID
        } else {
            // HR/Manager: see own org's templates + ancestor org templates + descendant org templates
            // (child can use parent's templates; parent can manage/view child's templates)
            // Template visibility deliberately spans ancestors AND descendants (inheritable
            // config — a child may use a parent's template, a parent may manage a child's).
            // resolveScopedOrgIds already supplies own org + descendants + any explicitly
            // granted org (+ their descendants), so only ancestors need adding on top.
            // Purely additive: an HR with no grant sees exactly what they saw before.
            const [ancestorIds, scopedIds] = await Promise.all([
                fetchAncestorOrganizationIds(req.ORGID),
                resolveScopedOrgIds(req),
            ])
            let visibleOrgIds = new Set([...scopedIds, ...ancestorIds.map(String)])
            // Optional org filter (new): a multi-org-scoped HR can narrow the picker to one
            // company + its descendants, same intersection shape as orgScopeGuard.resolveListOrgIds
            // — a filter must only ever NARROW, never widen, the set computed above.
            if (req.query.organizationID) {
                const requestedDescendants = await fetchDescendantOrganizationIds(req.query.organizationID)
                const requestedSet = new Set([String(req.query.organizationID), ...requestedDescendants.map(String)])
                visibleOrgIds = new Set([...visibleOrgIds].filter(id => requestedSet.has(id)))
            }
            query.organizationID = { $in: [...visibleOrgIds].map(id => new mongoose.Types.ObjectId(id)) }
        }

        const skip = (parseInt(page) - 1) * parseInt(limit)
        const [templates, total] = await Promise.all([
            AppraisalTemplate.find(query)
                .populate('organizationID', 'name')
                .sort({ createdAt: -1 })
                .skip(skip).limit(parseInt(limit)),
            AppraisalTemplate.countDocuments(query),
        ])
        return res.status(200).json({
            success: true,
            data: templates,
            pagination: { total, page: parseInt(page), limit: parseInt(limit), pages: Math.ceil(total / limit) },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ─── Get One ─────────────────────────────────────────────────────────────────
export const HandleGetAppraisalTemplateById = async (req, res) => {
    try {
        const { id } = req.params
        const query = { _id: id }

        if (req.Role !== "Admin") {
            // Allow access to own org + ancestor org templates
            const ancestorIds = await fetchAncestorOrganizationIds(req.ORGID)
            const visibleOrgIds = [req.ORGID, ...ancestorIds].map(i => new mongoose.Types.ObjectId(i))
            query.organizationID = { $in: visibleOrgIds }
        }

        const template = await AppraisalTemplate.findOne(query)
        if (!template) return res.status(404).json({ success: false, message: "Template not found" })
        return res.status(200).json({ success: true, data: template })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ─── Delete ───────────────────────────────────────────────────────────────────
export const HandleDeleteAppraisalTemplate = async (req, res) => {
    try {
        const { id } = req.params
        const query = { _id: id }
        if (req.Role !== "Admin") query.organizationID = { $in: [...(await resolveScopedOrgIds(req))] }   // own tree ∪ grant — docs/ORG_SCOPE.md

        // Guard: cannot delete if any cycle uses this template
        const cycleCount = await AppraisalCycle.countDocuments({ templateID: id })
        if (cycleCount > 0)
            return res.status(400).json({ success: false, message: `Cannot delete template. It is used by ${cycleCount} appraisal cycle(s). Deactivate it instead.` })

        const deleted = await AppraisalTemplate.findOneAndDelete(query)
        if (!deleted) return res.status(404).json({ success: false, message: "Template not found" })

        logAction(req, "DELETE", "Appraisal", id, "AppraisalTemplate", deleted.toObject(), {}, `Appraisal template "${deleted.name}" deleted`)
        return res.status(200).json({ success: true, message: "Template deleted" })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}
