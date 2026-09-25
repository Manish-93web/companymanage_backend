import { ReimbursementCategory } from "../models/ReimbursementCategory.model.js"
import { Reimbursement } from "../models/Reimbursement.model.js"
import { Organization } from "../models/Organization.model.js"
import { fetchDescendantOrganizationIds } from "../utils/hierarchy.js"
import { logAction } from "../utils/logger.js"
import { isOrgInScope } from "../utils/orgScopeGuard.js"

const DEFAULT_CATEGORIES = [
    { name: 'Travel',     color: '#2563eb', icon: 'Plane' },
    { name: 'Medical',    color: '#dc2626', icon: 'HeartPulse' },
    { name: 'Food',       color: '#f59e0b', icon: 'Utensils' },
    { name: 'Fuel',       color: '#65a30d', icon: 'Fuel' },
    { name: 'Phone',      color: '#7c3aed', icon: 'Phone' },
    { name: 'Internet',   color: '#0891b2', icon: 'Wifi' },
    { name: 'Relocation', color: '#db2777', icon: 'Truck' },
    { name: 'Other',      color: '#64748b', icon: 'Package' }
]

// Seed system defaults on first hit of the GET endpoints so the app is usable immediately.
// Idempotent; safe to call repeatedly.
const ensureSystemDefaults = async () => {
    const existing = await ReimbursementCategory.countDocuments({ isSystemDefault: true })
    if (existing >= DEFAULT_CATEGORIES.length) return
    for (const d of DEFAULT_CATEGORIES) {
        await ReimbursementCategory.updateOne(
            { name: d.name, isSystemDefault: true, organizationID: null },
            { $setOnInsert: { ...d, isSystemDefault: true, organizationID: null, isActive: true } },
            { upsert: true }
        ).catch(() => { /* unique collision — another request already seeded — ignore */ })
    }
}

// Build org scope: self + ancestors + descendants + system defaults (matches Department visibility)
const buildOrgScope = async (targetOrgID) => {
    const ancestors = [targetOrgID]
    let current = await Organization.findById(targetOrgID).select('parentOrganization')
    while (current && current.parentOrganization) {
        ancestors.push(current.parentOrganization)
        current = await Organization.findById(current.parentOrganization).select('parentOrganization')
    }
    const descendants = await fetchDescendantOrganizationIds(targetOrgID)
    return [...new Set([...ancestors, ...descendants].map(id => id.toString()))]
}

// GET /api/v1/reimbursement-category/all — admin-facing list (includes inactive)
export const HandleAllCategories = async (req, res) => {
    try {
        await ensureSystemDefaults()

        let query = {}
        if (req.query.type === 'system') {
            query = { isSystemDefault: true }
        } else if (req.Role === 'Admin' && !req.query.organizationID) {
            query = {}
        } else {
            const targetOrgID = req.query.organizationID || req.ORGID
            if (!targetOrgID) {
                return res.status(400).json({ success: false, message: "Organization ID is required" })
            }
            const orgIds = await buildOrgScope(targetOrgID)
            query = {
                $or: [
                    { organizationID: { $in: orgIds } },
                    { isSystemDefault: true }
                ]
            }
        }
        const categories = await ReimbursementCategory.find(query)
            .populate('organizationID', 'name')
            .sort({ isSystemDefault: -1, name: 1 })
            .lean()
        return res.status(200).json({ success: true, data: categories, type: 'AllReimbursementCategories' })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// GET /api/v1/reimbursement-category/active — employee-facing list (active only, for picker)
export const HandleActiveCategories = async (req, res) => {
    try {
        await ensureSystemDefaults()
        // Admin has NO req.ORGID, so without an explicit organizationID this returns every
        // tenant's active categories — fine for an Admin-wide picker, wrong for a per-org one
        // (e.g. the Salary Bulk Workspace org selector). Honour an explicit organizationID,
        // but only after the shared scope guard approves it — mirrors IncentiveType's
        // HandleActiveIncentiveTypes (IncentiveType.controller.js).
        const requestedOrgID = req.query.organizationID
        let targetOrgID = req.ORGID
        if (requestedOrgID) {
            if (!(await isOrgInScope(req, requestedOrgID))) {
                return res.status(403).json({ success: false, message: "Organization out of scope" })
            }
            targetOrgID = requestedOrgID
        }
        if (!targetOrgID && req.Role !== 'Admin') {
            return res.status(400).json({ success: false, message: "Organization ID is required" })
        }
        let query = { isActive: true }
        if (targetOrgID) {
            const orgIds = await buildOrgScope(targetOrgID)
            query.$or = [
                { organizationID: { $in: orgIds } },
                { isSystemDefault: true }
            ]
        }
        const categories = await ReimbursementCategory.find(query)
            .select('name description color icon isSystemDefault')
            .sort({ name: 1 })
            .lean()
        return res.status(200).json({ success: true, data: categories, type: 'ActiveReimbursementCategories' })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// POST /api/v1/reimbursement-category/create
export const HandleCreateCategory = async (req, res) => {
    try {
        const { name, description, color, icon, isActive, isSystemDefault, isTaxable, includeInSalaryCalc, ratePerKm, organizationID } = req.body
        if (!name || !name.trim()) {
            return res.status(400).json({ success: false, message: "Name is required" })
        }
        const isSystem = (isSystemDefault === true || isSystemDefault === "true") && req.Role === 'Admin'
        // Admin has NO req.ORGID (unlike HR, whose own org applies automatically) — without
        // reading the body's organizationID, an Admin-created custom category silently saved
        // with organizationID: null while isSystemDefault stayed false, orphaning it from every
        // org-scoped query (same bug found and fixed in IncentiveType.controller.js).
        const targetOrgID = isSystem ? null : (req.Role === 'Admin' ? organizationID : req.ORGID)
        if (!isSystem && !targetOrgID) {
            return res.status(400).json({ success: false, message: "organizationID is required for a non-system-default category" })
        }

        const exists = await ReimbursementCategory.findOne(
            isSystem ? { name: name.trim(), isSystemDefault: true } : { name: name.trim(), organizationID: targetOrgID }
        )
        if (exists) return res.status(400).json({ success: false, message: "A category with this name already exists in this scope" })

        const created = await ReimbursementCategory.create({
            name: name.trim(),
            description: description || '',
            color: color || '',
            icon: icon || '',
            isActive: isActive !== false,
            isSystemDefault: isSystem,
            isTaxable: isTaxable === true || isTaxable === "true",
            includeInSalaryCalc: includeInSalaryCalc === false || includeInSalaryCalc === "false" ? false : true,
            ratePerKm: ratePerKm !== undefined && ratePerKm !== null && ratePerKm !== "" ? Number(ratePerKm) : null,
            organizationID: targetOrgID,
            createdBy: req.AdminId || req.HRid || null,
            createdByModel: req.AdminId ? 'Admin' : req.HRid ? 'HumanResources' : ''
        })
        logAction(req, "CREATE", "ReimbursementCategory", created._id, "ReimbursementCategory", null, created.toObject(),
            `Reimbursement category "${created.name}" created`)
        return res.status(201).json({ success: true, message: "Category created", data: created, type: 'CreateReimbursementCategory' })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// PATCH /api/v1/reimbursement-category/update
export const HandleUpdateCategory = async (req, res) => {
    try {
        const { categoryID, UpdatedCategory } = req.body
        if (!categoryID) return res.status(400).json({ success: false, message: "categoryID is required" })

        const existing = await ReimbursementCategory.findById(categoryID)
        if (!existing) return res.status(404).json({ success: false, message: "Category not found" })

        // Non-admin can only update own-org categories
        if (req.Role !== 'Admin' && existing.organizationID?.toString() !== req.ORGID?.toString()) {
            return res.status(403).json({ success: false, message: "Not authorized" })
        }

        // If name is changed, cascade-update any existing Reimbursement docs using the old name so
        // history stays consistent with the new label.
        const oldName = existing.name
        const newName = UpdatedCategory?.name?.trim()
        const sanitized = { ...UpdatedCategory }
        if (newName) sanitized.name = newName

        const updated = await ReimbursementCategory.findByIdAndUpdate(categoryID, sanitized, { new: true })
        if (newName && newName !== oldName) {
            const scope = existing.isSystemDefault ? {} : { organizationID: existing.organizationID }
            await Reimbursement.updateMany({ category: oldName, ...scope }, { $set: { category: newName } })
        }
        logAction(req, "UPDATE", "ReimbursementCategory", categoryID, "ReimbursementCategory", existing.toObject(), updated.toObject(),
            `Reimbursement category "${oldName}" updated`)
        return res.status(200).json({ success: true, message: "Category updated", data: updated, type: 'UpdateReimbursementCategory' })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// DELETE /api/v1/reimbursement-category/delete
export const HandleDeleteCategory = async (req, res) => {
    try {
        const { categoryID } = req.body
        if (!categoryID) return res.status(400).json({ success: false, message: "categoryID is required" })

        const existing = await ReimbursementCategory.findById(categoryID)
        if (!existing) return res.status(404).json({ success: false, message: "Category not found" })
        if (req.Role !== 'Admin' && existing.organizationID?.toString() !== req.ORGID?.toString()) {
            return res.status(403).json({ success: false, message: "Not authorized" })
        }

        // Guard: reject if any existing reimbursement uses this category (non-system default)
        // System defaults: we only allow deletion if no record uses the name across any org.
        const scope = existing.isSystemDefault ? {} : { organizationID: existing.organizationID }
        const inUse = await Reimbursement.countDocuments({ category: existing.name, ...scope })
        if (inUse > 0) {
            return res.status(400).json({
                success: false,
                message: `Cannot delete — ${inUse} reimbursement record(s) use this category. Mark it inactive instead.`
            })
        }

        await ReimbursementCategory.findByIdAndDelete(categoryID)
        logAction(req, "DELETE", "ReimbursementCategory", categoryID, "ReimbursementCategory", existing.toObject(), null,
            `Reimbursement category "${existing.name}" deleted`)
        return res.status(200).json({ success: true, message: "Category deleted", type: 'DeleteReimbursementCategory' })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

export { ensureSystemDefaults }
