import { AppraisalTemplate } from '../models/AppraisalTemplate.model.js'
import { AppraisalCycle } from '../models/AppraisalCycle.model.js'
import { logAction } from '../utils/logger.js'
import { fetchAncestorOrganizationIds } from '../utils/hierarchy.js'
import { resolveScopedOrgIds } from '../utils/orgScopeGuard.js'
import mongoose from 'mongoose'

// ─── Create ──────────────────────────────────────────────────────────────────
export const HandleCreateAppraisalTemplate = async (req, res) => {
    try {
        const { name, description, ratingScale, criteria, incrementRules, organizationID: bodyOrgID } = req.body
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
        const query = {}
        if (req.query.isActive !== undefined) query.isActive = req.query.isActive === 'true'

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
            const visibleOrgIds = [...new Set([
                ...scopedIds,
                ...ancestorIds.map(String),
            ])].map(id => new mongoose.Types.ObjectId(id))
            query.organizationID = { $in: visibleOrgIds }
        }

        const templates = await AppraisalTemplate.find(query)
            .populate('organizationID', 'name')
            .sort({ createdAt: -1 })
        return res.status(200).json({ success: true, data: templates })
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

// ─── Update ───────────────────────────────────────────────────────────────────
export const HandleUpdateAppraisalTemplate = async (req, res) => {
    try {
        const { id } = req.params
        const { name, description, ratingScale, criteria, incrementRules, isActive } = req.body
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

        const updated = await AppraisalTemplate.findByIdAndUpdate(id, updateData, { new: true })
        logAction(req, "UPDATE", "Appraisal", id, "AppraisalTemplate", oldData, updateData, `Appraisal template updated`)
        return res.status(200).json({ success: true, message: "Template updated", data: updated })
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
