import { IncentiveType } from "../models/IncentiveType.model.js"
import { Incentive } from "../models/Incentive.model.js"
import { Organization } from "../models/Organization.model.js"
import { fetchDescendantOrganizationIds } from "../utils/hierarchy.js"
import { isOrgInScope } from "../utils/orgScopeGuard.js"
import { logAction } from "../utils/logger.js"

const DEFAULT_TYPES = [
    // ── Credits (add to gross) ─────────────────────────────────────────────
    { name: 'Performance Bonus', color: '#2563eb', icon: 'TrendingUp',  isTaxable: true,  taxSection: '17(1)', direction: 'credit' },
    { name: 'Festival Bonus',    color: '#dc2626', icon: 'PartyPopper', isTaxable: true,  taxSection: '17(1)', direction: 'credit' },
    { name: 'Attendance Bonus',  color: '#16a34a', icon: 'CalendarCheck', isTaxable: true, taxSection: '17(1)', direction: 'credit' },
    { name: 'Project Bonus',     color: '#7c3aed', icon: 'Briefcase',   isTaxable: true,  taxSection: '17(1)', direction: 'credit' },
    { name: 'Referral Bonus',    color: '#f59e0b', icon: 'UserPlus',    isTaxable: true,  taxSection: '17(1)', direction: 'credit' },
    { name: 'Spot Award',        color: '#06b6d4', icon: 'Award',       isTaxable: true,  taxSection: '17(1)', direction: 'credit' },
    { name: 'Joining Bonus',     color: '#ec4899', icon: 'Sparkles',    isTaxable: true,  taxSection: '17(1)', direction: 'credit' },
    { name: 'Retention Bonus',   color: '#0891b2', icon: 'Lock',        isTaxable: true,  taxSection: '17(1)', direction: 'credit' },
    { name: 'Sales Commission',  color: '#0d9488', icon: 'Percent',     isTaxable: true,  taxSection: '17(1)', direction: 'credit' },
    { name: 'Other Earning',     color: '#64748b', icon: 'Plus',        isTaxable: true,  taxSection: '',      direction: 'credit' },
    // ── Debits (subtract from gross) ───────────────────────────────────────
    { name: 'Mess / Canteen Deduction', color: '#b45309', icon: 'Utensils',     isTaxable: false, taxSection: '', direction: 'debit' },
    { name: 'Uniform Recovery',         color: '#7c2d12', icon: 'Shirt',        isTaxable: false, taxSection: '', direction: 'debit' },
    { name: 'Equipment / Asset Recovery', color: '#991b1b', icon: 'Laptop',     isTaxable: false, taxSection: '', direction: 'debit' },
    { name: 'Fine / Penalty',           color: '#dc2626', icon: 'AlertOctagon', isTaxable: false, taxSection: '', direction: 'debit' },
    { name: 'Salary Advance Recovery',  color: '#9a3412', icon: 'Banknote',     isTaxable: false, taxSection: '', direction: 'debit' },
    { name: 'Other Deduction',          color: '#475569', icon: 'Minus',        isTaxable: false, taxSection: '', direction: 'debit' }
]

const ensureSystemDefaults = async () => {
    // Fast path: once the full set is seeded AND every doc has the `direction` field, skip the loop.
    // Without this guard the 16 upserts run on every list/create call.
    const existingCount = await IncentiveType.countDocuments({ isSystemDefault: true })
    const needsBackfill = existingCount > 0
        && (await IncentiveType.exists({ isSystemDefault: true, direction: { $exists: false } }))
    if (existingCount >= DEFAULT_TYPES.length && !needsBackfill) return

    for (const d of DEFAULT_TYPES) {
        await IncentiveType.updateOne(
            { name: d.name, isSystemDefault: true, organizationID: null },
            {
                $setOnInsert: { ...d, isSystemDefault: true, organizationID: null, isActive: true },
                $set: { direction: d.direction }   // backfill entries that pre-date this field
            },
            { upsert: true }
        ).catch(() => { /* concurrent seed — ignore */ })
    }
}

export const buildOrgScope = async (targetOrgID) => {
    const ancestors = [targetOrgID]
    let current = await Organization.findById(targetOrgID).select('parentOrganization')
    while (current && current.parentOrganization) {
        ancestors.push(current.parentOrganization)
        current = await Organization.findById(current.parentOrganization).select('parentOrganization')
    }
    const descendants = await fetchDescendantOrganizationIds(targetOrgID)
    return [...new Set([...ancestors, ...descendants].map(id => id.toString()))]
}

// GET /api/v1/incentive-type/all — admin-facing
export const HandleAllIncentiveTypes = async (req, res) => {
    try {
        await ensureSystemDefaults()
        let query = {}
        if (req.query.type === 'system') {
            query = { isSystemDefault: true }
        } else if (req.Role === 'Admin' && !req.query.organizationID) {
            query = {}
        } else {
            const targetOrgID = req.query.organizationID || req.ORGID
            if (!targetOrgID) return res.status(400).json({ success: false, message: "Organization ID required" })
            const orgIds = await buildOrgScope(targetOrgID)
            query = { $or: [{ organizationID: { $in: orgIds } }, { isSystemDefault: true }] }
        }
        const types = await IncentiveType.find(query)
            .populate('organizationID', 'name')
            .sort({ isSystemDefault: -1, name: 1 })
            .lean()
        return res.status(200).json({ success: true, data: types, type: 'AllIncentiveTypes' })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// GET /api/v1/incentive-type/active — picker-facing (active only)
export const HandleActiveIncentiveTypes = async (req, res) => {
    try {
        await ensureSystemDefaults()
        // Admin has NO req.ORGID, so without an explicit organizationID this returns every
        // tenant's active types — fine for an Admin picker, wrong for a per-org one (the
        // import template would offer another company's incentive types). Honour an explicit
        // organizationID, but only after the shared scope guard approves it, so an HR cannot
        // read a sibling org's types by passing its id.
        const requestedOrgID = req.query.organizationID
        let targetOrgID = req.ORGID
        if (requestedOrgID) {
            if (!(await isOrgInScope(req, requestedOrgID))) {
                return res.status(403).json({ success: false, message: "Organization out of scope" })
            }
            targetOrgID = requestedOrgID
        }
        let query = { isActive: true }
        if (targetOrgID) {
            const orgIds = await buildOrgScope(targetOrgID)
            query.$or = [{ organizationID: { $in: orgIds } }, { isSystemDefault: true }]
        }
        const types = await IncentiveType.find(query)
            .select('name description color icon isTaxable taxSection isSystemDefault direction frequency dailyCalcMode allowMultipleEntriesPerMonth payslipDisplayMode')
            .sort({ direction: 1, name: 1 })   // credits before debits (alpha within each)
            .lean()
        return res.status(200).json({ success: true, data: types, type: 'ActiveIncentiveTypes' })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

export const HandleCreateIncentiveType = async (req, res) => {
    try {
        const {
            name, description, color, icon, isActive, isSystemDefault, isTaxable, taxSection, direction,
            frequency, dailyCalcMode, allowMultipleEntriesPerMonth, payslipDisplayMode, organizationID
        } = req.body
        if (!name?.trim()) return res.status(400).json({ success: false, message: "Name is required" })
        const isSystem = (isSystemDefault === true || isSystemDefault === "true") && req.Role === 'Admin'
        // Admin has NO req.ORGID (unlike HR, whose own org applies automatically) — without
        // reading the body's organizationID, an Admin-created custom type silently saved with
        // organizationID: null while isSystemDefault stayed false, orphaning it from every
        // org-scoped query. req.ORGID still governs HR (who has no org picker in the UI).
        const targetOrgID = isSystem ? null : (req.Role === 'Admin' ? organizationID : req.ORGID)
        if (!isSystem && !targetOrgID) {
            return res.status(400).json({ success: false, message: "organizationID is required for a non-system-default type" })
        }
        const exists = await IncentiveType.findOne(
            isSystem ? { name: name.trim(), isSystemDefault: true } : { name: name.trim(), organizationID: targetOrgID }
        )
        if (exists) return res.status(400).json({ success: false, message: "An incentive type with this name already exists" })

        const dir = direction === 'debit' ? 'debit' : 'credit'
        const created = await IncentiveType.create({
            name: name.trim(),
            description: description || '',
            color: color || '',
            icon: icon || '',
            isActive: isActive !== false,
            isSystemDefault: isSystem,
            organizationID: targetOrgID,
            isTaxable: isTaxable !== false,
            taxSection: taxSection || '',
            direction: dir,
            frequency: ['Daily', 'Weekly'].includes(frequency) ? frequency : 'Monthly',
            // AutoAttendance only makes sense for Daily — Weekly has no equivalent (the engine
            // only tracks present DAYS, not weeks) — force Manual for anything else.
            dailyCalcMode: (frequency === 'Daily' && dailyCalcMode === 'AutoAttendance') ? 'AutoAttendance' : 'Manual',
            allowMultipleEntriesPerMonth: allowMultipleEntriesPerMonth === true || allowMultipleEntriesPerMonth === 'true',
            payslipDisplayMode: payslipDisplayMode === 'Itemized' ? 'Itemized' : 'Summed',
            createdBy: req.AdminId || req.HRid || null,
            createdByModel: req.AdminId ? 'Admin' : req.HRid ? 'HumanResources' : ''
        })
        logAction(req, "CREATE", "IncentiveType", created._id, "IncentiveType", null, created.toObject(),
            `Incentive type "${created.name}" created`)
        return res.status(201).json({ success: true, message: "Incentive type created", data: created, type: 'CreateIncentiveType' })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

export const HandleUpdateIncentiveType = async (req, res) => {
    try {
        const { typeID, UpdatedType } = req.body
        if (!typeID) return res.status(400).json({ success: false, message: "typeID is required" })
        const existing = await IncentiveType.findById(typeID)
        if (!existing) return res.status(404).json({ success: false, message: "Incentive type not found" })
        if (req.Role !== 'Admin' && existing.organizationID?.toString() !== req.ORGID?.toString()) {
            return res.status(403).json({ success: false, message: "Not authorized" })
        }

        const oldName = existing.name
        const newName = UpdatedType?.name?.trim()
        const sanitized = { ...UpdatedType }
        if (newName) sanitized.name = newName

        const updated = await IncentiveType.findByIdAndUpdate(typeID, sanitized, { new: true })

        // Cascade-rename existing Incentive records using old name (within scope)
        if (newName && newName !== oldName) {
            const scope = existing.isSystemDefault ? {} : { organizationID: existing.organizationID }
            await Incentive.updateMany({ incentiveTypeName: oldName, ...scope }, { $set: { incentiveTypeName: newName } })
        }
        logAction(req, "UPDATE", "IncentiveType", typeID, "IncentiveType", existing.toObject(), updated.toObject(),
            `Incentive type "${oldName}" updated`)
        return res.status(200).json({ success: true, message: "Incentive type updated", data: updated, type: 'UpdateIncentiveType' })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

export const HandleDeleteIncentiveType = async (req, res) => {
    try {
        const { typeID } = req.body
        if (!typeID) return res.status(400).json({ success: false, message: "typeID is required" })
        const existing = await IncentiveType.findById(typeID)
        if (!existing) return res.status(404).json({ success: false, message: "Incentive type not found" })
        if (req.Role !== 'Admin' && existing.organizationID?.toString() !== req.ORGID?.toString()) {
            return res.status(403).json({ success: false, message: "Not authorized" })
        }
        const scope = existing.isSystemDefault ? {} : { organizationID: existing.organizationID }
        const inUse = await Incentive.countDocuments({ incentiveTypeName: existing.name, ...scope })
        if (inUse > 0) {
            return res.status(400).json({
                success: false,
                message: `Cannot delete — ${inUse} incentive record(s) use this type. Mark it inactive instead.`
            })
        }
        await IncentiveType.findByIdAndDelete(typeID)
        logAction(req, "DELETE", "IncentiveType", typeID, "IncentiveType", existing.toObject(), null,
            `Incentive type "${existing.name}" deleted`)
        return res.status(200).json({ success: true, message: "Incentive type deleted", type: 'DeleteIncentiveType' })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

export { ensureSystemDefaults as ensureIncentiveTypeDefaults }
