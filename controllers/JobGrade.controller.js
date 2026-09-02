import { JobGrade } from "../models/JobGrade.model.js"
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js"
import { Employee } from "../models/Employee.model.js"
import { Organization } from "../models/Organization.model.js"
import { fetchDescendantOrganizationIds } from "../utils/hierarchy.js"
import { logAction } from "../utils/logger.js"

export const HandleCreateJobGrade = async (req, res) => {
    try {
        const { name, code, level, description, isSystemDefault, organizationID } = req.body
        if (!name) return res.status(400).json({ success: false, message: "Job grade name is required" })
        if (typeof level !== "number" || level < 0) {
            return res.status(400).json({ success: false, message: "Level must be a non-negative number" })
        }

        const isSystem = (isSystemDefault === true || isSystemDefault === "true") && req.Role === "Admin"
        // Admin has NO req.ORGID (unlike HR, whose own org applies automatically) — without
        // reading the body's organizationID, an Admin-created job grade silently saved with
        // organizationID: null while isSystemDefault stayed false, orphaning it from every
        // org-scoped query (same bug found and fixed in IncentiveType.controller.js). Worse
        // than that case: isSystemDefault was never sent by the frontend at all, so EVERY
        // Admin-created job grade hit this, not just an opt-in "system default" case.
        const targetOrgID = isSystem ? null : (req.Role === "Admin" ? organizationID : req.ORGID)
        if (!isSystem && !targetOrgID) {
            return res.status(400).json({ success: false, message: "organizationID is required for a non-system-default job grade" })
        }
        const query = isSystem
            ? { name, isSystemDefault: true }
            : { name, organizationID: targetOrgID }

        const existing = await JobGrade.findOne(query)
        if (existing) return res.status(400).json({ success: false, message: "Job grade with this name already exists" })

        const created = await JobGrade.create({
            name,
            code: code || "",
            level,
            description: description || "",
            organizationID: targetOrgID,
            isSystemDefault: isSystem
        })
        logAction(req, "CREATE", "JobGrade", created._id, "JobGrade", {}, created.toObject(), `Job grade "${name}" (L${level}) created`)
        return res.status(200).json({ success: true, message: "Job grade created successfully", data: created, type: "CreateJobGrade" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error" })
    }
}

export const HandleAllJobGrades = async (req, res) => {
    try {
        let query = {}

        if (req.query.type === "system") {
            query = { isSystemDefault: true }
        } else if (req.Role === "Admin" && !req.query.organizationID) {
            query = {}
        } else {
            const targetOrgID = req.query.organizationID || req.ORGID
            if (!targetOrgID) {
                return res.status(400).json({ success: false, message: "Organization ID is required" })
            }

            const ancestorOrgIDs = [targetOrgID]
            let currentOrg = await Organization.findById(targetOrgID).select("parentOrganization")
            while (currentOrg && currentOrg.parentOrganization) {
                ancestorOrgIDs.push(currentOrg.parentOrganization)
                currentOrg = await Organization.findById(currentOrg.parentOrganization).select("parentOrganization")
            }
            const descendantIDs = await fetchDescendantOrganizationIds(targetOrgID)

            query = {
                $or: [
                    { organizationID: { $in: [...new Set([...ancestorOrgIDs, ...descendantIDs].map(id => id.toString()))] } },
                    { isSystemDefault: true }
                ]
            }
        }

        const grades = await JobGrade.find(query)
            .populate("organizationID", "name organizationType")
            .sort({ level: 1, name: 1 })

        return res.status(200).json({ success: true, message: "Job grades retrieved successfully", data: grades, type: "AllJobGrades" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error" })
    }
}

export const HandleGetJobGrade = async (req, res) => {
    try {
        const { jobGradeID } = req.params
        // Own tree ∪ explicit grant, not exact-org — mirrors Department/Designation. docs/ORG_SCOPE.md
        const query = req.Role === "Admin" ? { _id: jobGradeID } : { _id: jobGradeID, organizationID: { $in: [...(await resolveScopedOrgIds(req))] } }
        const grade = await JobGrade.findOne(query)
        if (!grade) return res.status(404).json({ success: false, message: "Job grade not found" })
        return res.status(200).json({ success: true, data: grade, type: "GetJobGrade" })
    } catch {
        return res.status(500).json({ success: false, message: "Internal server error" })
    }
}

export const HandleUpdateJobGrade = async (req, res) => {
    try {
        const { jobGradeID, UpdatedJobGrade } = req.body
        // Own tree ∪ explicit grant, not exact-org — mirrors Department/Designation. docs/ORG_SCOPE.md
        const query = req.Role === "Admin" ? { _id: jobGradeID } : { _id: jobGradeID, organizationID: { $in: [...(await resolveScopedOrgIds(req))] } }
        const existing = await JobGrade.findOne(query)
        if (!existing) return res.status(404).json({ success: false, message: "Job grade not found" })

        if (UpdatedJobGrade && typeof UpdatedJobGrade.level !== "undefined") {
            if (typeof UpdatedJobGrade.level !== "number" || UpdatedJobGrade.level < 0) {
                return res.status(400).json({ success: false, message: "Level must be a non-negative number" })
            }
        }

        const updated = await JobGrade.findByIdAndUpdate(jobGradeID, UpdatedJobGrade, { new: true })
        logAction(req, "UPDATE", "JobGrade", jobGradeID, "JobGrade", existing.toObject(), UpdatedJobGrade, `Job grade "${existing.name}" updated`)
        return res.status(200).json({ success: true, message: "Job grade updated successfully", data: updated, type: "JobGradeUpdate" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error" })
    }
}

export const HandleDeleteJobGrade = async (req, res) => {
    try {
        const { jobGradeID } = req.body
        // Own tree ∪ explicit grant, not exact-org — mirrors Department/Designation. docs/ORG_SCOPE.md
        const query = req.Role === "Admin" ? { _id: jobGradeID } : { _id: jobGradeID, organizationID: { $in: [...(await resolveScopedOrgIds(req))] } }
        const grade = await JobGrade.findOne(query)
        if (!grade) return res.status(404).json({ success: false, message: "Job grade not found" })

        const inUseCount = await Employee.countDocuments({ jobGrade: jobGradeID })
        if (inUseCount > 0) {
            return res.status(400).json({
                success: false,
                message: `Cannot delete — ${inUseCount} employee(s) currently assigned to this grade. Reassign them first.`
            })
        }

        await JobGrade.findByIdAndDelete(jobGradeID)
        logAction(req, "DELETE", "JobGrade", jobGradeID, "JobGrade", grade.toObject(), {}, `Job grade "${grade.name}" deleted`)
        return res.status(200).json({ success: true, message: "Job grade deleted successfully", type: "JobGradeDelete" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error" })
    }
}
