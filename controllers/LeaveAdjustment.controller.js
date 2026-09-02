import mongoose from "mongoose"
import { LeaveAdjustment } from "../models/LeaveAdjustment.model.js"
import { Leave } from "../models/Leave.model.js"
import { Employee } from "../models/Employee.model.js"
import { LeaveType } from "../models/LeaveType.model.js"
import { Lookup } from "../models/Lookup.model.js"
import { logAction } from "../utils/logger.js"
import { fetchAncestorOrganizationIds } from "../utils/hierarchy.js"
import { resolveScopedOrgIds, resolveListOrgIds } from "../utils/orgScopeGuard.js"
import { normalizeEffectiveMonth } from "../utils/leaveAdjustmentEngine.js"

// ── helpers ─────────────────────────────────────────────────────────────────

const resolveActor = (req) => {
    if (req.AdminId) return { id: req.AdminId, type: "Admin" }
    if (req.HRid) return { id: req.HRid, type: "HumanResources" }
    return { id: req.userId || req.EMid || null, type: "System" }
}

const ensureScopeAccess = async (req, organizationID) => {
    if (req.Role === "Admin") return true
    if (!req.ORGID) return false
    const ownID = req.ORGID.toString()
    const targetID = organizationID?.toString()
    if (ownID === targetID) return true
    // HR of an ancestor org can act on descendants, plus any explicitly granted org
    // (PermissionAssignment.scopeOrganizationIDs) — see docs/ORG_SCOPE.md.
    const allowed = await resolveScopedOrgIds(req)
    return allowed.has(targetID)
}

// ── Create ──────────────────────────────────────────────────────────────────

export const HandleCreateAdjustment = async (req, res) => {
    try {
        const { employeeID, leaveTypeID, days, effectiveMonth, reasonCategoryID, reasonNote } = req.body

        if (!employeeID || !leaveTypeID) {
            return res.status(400).json({ success: false, message: "employeeID and leaveTypeID are required" })
        }
        if (days === undefined || days === null || isNaN(Number(days))) {
            return res.status(400).json({ success: false, message: "days must be a number" })
        }
        if (Number(days) === 0) {
            return res.status(400).json({ success: false, message: "Adjustment cannot be 0 days — would have no effect" })
        }
        // Reason: at least one of category OR note must be provided (audit hygiene)
        if (!reasonCategoryID && !(reasonNote && String(reasonNote).trim())) {
            return res.status(400).json({ success: false, message: "Provide a reason category or a note" })
        }

        const emp = await Employee.findById(employeeID).select("organizationID firstname lastname empCode")
        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" })

        if (!(await ensureScopeAccess(req, emp.organizationID))) {
            return res.status(403).json({ success: false, message: "Cross-organization access denied" })
        }

        // Validate reasonCategoryID points to the right Lookup domain (defense in depth — frontend also restricts)
        if (reasonCategoryID) {
            const lookup = await Lookup.findById(reasonCategoryID).select("domain isActive")
            if (!lookup || lookup.domain !== "leave.adjustment.reason" || !lookup.isActive) {
                return res.status(400).json({ success: false, message: "Invalid reason category" })
            }
        }

        const lt = await LeaveType.findById(leaveTypeID).select("name organizationID isSystemDefault")
        if (!lt) return res.status(404).json({ success: false, message: "Leave type not found" })

        const month = normalizeEffectiveMonth(effectiveMonth || new Date())
        if (!month) return res.status(400).json({ success: false, message: "Invalid effectiveMonth" })

        const actor = resolveActor(req)
        const actorName = req.body.adjustedByName || (actor.type === "Admin" ? "Admin" : "HR")

        const created = await LeaveAdjustment.create({
            employeeID,
            leaveTypeID,
            organizationID: emp.organizationID,
            days: Number(days),
            effectiveMonth: month,
            reasonCategoryID: reasonCategoryID || null,
            reasonNote: reasonNote || "",
            adjustedBy: actor.id,
            adjustedByType: actor.type,
            adjustedByName: actorName,
        })

        logAction(req, "CREATE", "Leave", created._id, "LeaveAdjustment", null, created.toObject(),
            `Leave adjustment ${days > 0 ? "+" : ""}${days}d for ${emp.firstname} ${emp.lastname || ""} on ${lt.name}`)

        return res.status(201).json({ success: true, message: "Adjustment recorded", data: created, type: "CreateAdjustment" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// ── List ────────────────────────────────────────────────────────────────────

export const HandleListAdjustments = async (req, res) => {
    try {
        const { employeeID, leaveTypeID, organizationID, fromMonth, toMonth, importBatchID, page = 1, limit = 100 } = req.query

        const query = {}
        if (employeeID) query.employeeID = employeeID
        if (leaveTypeID) query.leaveTypeID = leaveTypeID
        if (importBatchID) query.importBatchID = importBatchID

        // Org scope: Admin sees everything (or filter narrowed by org param, org+descendants).
        // HR sees own tree ∪ explicit grant, optionally narrowed the same way.
        // Was an EXACT organizationID match on both branches (no descendant rollup) — a
        // Group/parent org picked (or an HR homed to one) never matched its own child
        // orgs' adjustment rows. resolveListOrgIds is the shared list-endpoint resolver.
        if (req.Role !== "Admin" && !req.ORGID) {
            return res.status(400).json({ success: false, message: "Organization context required" })
        }
        const orgIds = await resolveListOrgIds(req, organizationID)
        if (orgIds) query.organizationID = { $in: orgIds }

        if (fromMonth || toMonth) {
            query.effectiveMonth = {}
            if (fromMonth) query.effectiveMonth.$gte = normalizeEffectiveMonth(fromMonth)
            if (toMonth) query.effectiveMonth.$lte = normalizeEffectiveMonth(toMonth)
        }

        const skip = (Math.max(1, Number(page)) - 1) * Math.max(1, Number(limit))
        const [items, total] = await Promise.all([
            LeaveAdjustment.find(query)
                .populate("employeeID", "firstname lastname empCode")
                .populate("leaveTypeID", "name maxDays")
                .populate("organizationID", "name")
                .populate("reasonCategoryID", "label code")
                .populate("reversalOfID", "days effectiveMonth")
                .sort({ effectiveMonth: -1, createdAt: -1 })
                .skip(skip)
                .limit(Math.min(500, Number(limit) || 100)),
            LeaveAdjustment.countDocuments(query)
        ])

        return res.status(200).json({ success: true, data: items, total, page: Number(page), limit: Number(limit), type: "ListAdjustments" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// ── Update ──────────────────────────────────────────────────────────────────
// Allow correcting a non-reversal adjustment in place: days, effectiveMonth,
// reasonCategoryID, reasonNote. Reversals and already-reversed rows are immutable
// (use Reverse + new Create instead) so the audit trail stays clean.

export const HandleUpdateAdjustment = async (req, res) => {
    try {
        const { id } = req.params
        const { days, effectiveMonth, reasonCategoryID, reasonNote } = req.body

        const original = await LeaveAdjustment.findById(id)
        if (!original) return res.status(404).json({ success: false, message: "Adjustment not found" })
        if (original.isReversal) {
            return res.status(400).json({ success: false, message: "Reversals are immutable — create a new adjustment instead" })
        }
        const existingReversal = await LeaveAdjustment.findOne({ reversalOfID: original._id })
        if (existingReversal) {
            return res.status(400).json({ success: false, message: "This adjustment has been reversed and cannot be edited" })
        }
        if (!(await ensureScopeAccess(req, original.organizationID))) {
            return res.status(403).json({ success: false, message: "Cross-organization access denied" })
        }

        const before = original.toObject()

        if (days !== undefined && days !== null) {
            if (isNaN(Number(days))) return res.status(400).json({ success: false, message: "days must be a number" })
            if (Number(days) === 0) return res.status(400).json({ success: false, message: "Adjustment cannot be 0 days" })
            original.days = Number(days)
        }
        if (effectiveMonth !== undefined && effectiveMonth !== null && effectiveMonth !== "") {
            const month = normalizeEffectiveMonth(effectiveMonth)
            if (!month) return res.status(400).json({ success: false, message: "Invalid effectiveMonth" })
            original.effectiveMonth = month
        }
        if (reasonCategoryID !== undefined) {
            if (reasonCategoryID) {
                const lookup = await Lookup.findById(reasonCategoryID).select("domain isActive")
                if (!lookup || lookup.domain !== "leave.adjustment.reason" || !lookup.isActive) {
                    return res.status(400).json({ success: false, message: "Invalid reason category" })
                }
            }
            original.reasonCategoryID = reasonCategoryID || null
        }
        if (reasonNote !== undefined) original.reasonNote = reasonNote || ""

        // Audit hygiene: must still have a reason
        if (!original.reasonCategoryID && !(original.reasonNote && String(original.reasonNote).trim())) {
            return res.status(400).json({ success: false, message: "Provide a reason category or a note" })
        }

        await original.save()

        logAction(req, "UPDATE", "Leave", original._id, "LeaveAdjustment", before, original.toObject(),
            `Updated leave adjustment ${original._id}`)

        return res.status(200).json({ success: true, message: "Adjustment updated", data: original, type: "UpdateAdjustment" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// ── Bulk Update ─────────────────────────────────────────────────────────────
// Apply the SAME field changes to many adjustment rows at once. Each row goes
// through the same validation as single-update; reversals/already-reversed are
// skipped. All-or-nothing: if ANY row fails validation, nothing is written.

export const HandleBulkUpdateAdjustments = async (req, res) => {
    try {
        const { ids, patch } = req.body
        if (!Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json({ success: false, message: "ids array is required" })
        }
        if (ids.length > 1000) {
            return res.status(400).json({ success: false, message: "Max 1000 rows per bulk update" })
        }
        if (!patch || typeof patch !== "object") {
            return res.status(400).json({ success: false, message: "patch object is required" })
        }

        const { days, effectiveMonth, reasonCategoryID, reasonNote } = patch

        // Pre-validate the patch shape ONCE (cheap fail-fast)
        let normalizedDays
        if (days !== undefined && days !== null && days !== "") {
            if (isNaN(Number(days))) return res.status(400).json({ success: false, message: "days must be a number" })
            if (Number(days) === 0) return res.status(400).json({ success: false, message: "Adjustment cannot be 0 days" })
            normalizedDays = Number(days)
        }
        let normalizedMonth
        if (effectiveMonth !== undefined && effectiveMonth !== null && effectiveMonth !== "") {
            normalizedMonth = normalizeEffectiveMonth(effectiveMonth)
            if (!normalizedMonth) return res.status(400).json({ success: false, message: "Invalid effectiveMonth" })
        }
        if (reasonCategoryID) {
            const lookup = await Lookup.findById(reasonCategoryID).select("domain isActive")
            if (!lookup || lookup.domain !== "leave.adjustment.reason" || !lookup.isActive) {
                return res.status(400).json({ success: false, message: "Invalid reason category" })
            }
        }

        const rows = await LeaveAdjustment.find({ _id: { $in: ids } })
        if (rows.length !== ids.length) {
            return res.status(400).json({ success: false, message: `${ids.length - rows.length} adjustment(s) not found — refresh and retry` })
        }

        const reversed = await LeaveAdjustment.find({ reversalOfID: { $in: ids } }).select("reversalOfID")
        const reversedSet = new Set(reversed.map(r => r.reversalOfID.toString()))

        const errors = []
        for (const r of rows) {
            if (r.isReversal) errors.push({ id: r._id, reason: "Row is a reversal — immutable" })
            if (reversedSet.has(r._id.toString())) errors.push({ id: r._id, reason: "Row already reversed — immutable" })
            if (!(await ensureScopeAccess(req, r.organizationID))) errors.push({ id: r._id, reason: "Cross-organization access denied" })
        }
        if (errors.length > 0) {
            return res.status(400).json({ success: false, message: `${errors.length} of ${rows.length} row(s) cannot be edited`, data: { errors } })
        }

        // Build the $set patch (only fields actually provided in the request)
        const $set = {}
        if (normalizedDays !== undefined) $set.days = normalizedDays
        if (normalizedMonth !== undefined) $set.effectiveMonth = normalizedMonth
        if (reasonCategoryID !== undefined) $set.reasonCategoryID = reasonCategoryID || null
        if (reasonNote !== undefined) $set.reasonNote = reasonNote || ""

        if (Object.keys($set).length === 0) {
            return res.status(400).json({ success: false, message: "No fields to update — provide at least one of days, effectiveMonth, reasonCategoryID, reasonNote" })
        }

        // Capture before-state for logging
        const beforeMap = new Map(rows.map(r => [r._id.toString(), r.toObject()]))

        const result = await LeaveAdjustment.updateMany({ _id: { $in: ids } }, { $set })

        logAction(req, "BULK_UPDATE", "Leave", null, "LeaveAdjustment", { count: rows.length, sampleBefore: [...beforeMap.values()].slice(0, 5) }, $set,
            `Bulk updated ${result.modifiedCount} leave adjustments`)

        return res.status(200).json({ success: true, message: `${result.modifiedCount} adjustment(s) updated`, data: { matched: result.matchedCount, modified: result.modifiedCount }, type: "BulkUpdateAdjustments" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// ── Reverse ─────────────────────────────────────────────────────────────────
// Creates a counter-adjustment with opposite sign. Original row is preserved
// for audit. This is the only "undo" path — never hard-delete.

export const HandleReverseAdjustment = async (req, res) => {
    try {
        const { id } = req.params
        const { reasonNote } = req.body

        const original = await LeaveAdjustment.findById(id)
        if (!original) return res.status(404).json({ success: false, message: "Adjustment not found" })
        if (original.isReversal) {
            return res.status(400).json({ success: false, message: "Cannot reverse a reversal — create a new adjustment instead" })
        }

        if (!(await ensureScopeAccess(req, original.organizationID))) {
            return res.status(403).json({ success: false, message: "Cross-organization access denied" })
        }

        // Refuse double-reversal
        const existingReversal = await LeaveAdjustment.findOne({ reversalOfID: original._id })
        if (existingReversal) {
            return res.status(400).json({ success: false, message: "This adjustment has already been reversed" })
        }

        const actor = resolveActor(req)
        const reversal = await LeaveAdjustment.create({
            employeeID: original.employeeID,
            leaveTypeID: original.leaveTypeID,
            organizationID: original.organizationID,
            days: -original.days,
            effectiveMonth: original.effectiveMonth,
            reasonCategoryID: null,
            reasonNote: `Reversal of ${original._id}: ${reasonNote || "(no reason given)"}`,
            isReversal: true,
            reversalOfID: original._id,
            adjustedBy: actor.id,
            adjustedByType: actor.type,
            adjustedByName: req.body.adjustedByName || "",
        })

        logAction(req, "UPDATE", "Leave", reversal._id, "LeaveAdjustment", original.toObject(), reversal.toObject(),
            `Reversed adjustment ${original._id}`)

        return res.status(200).json({ success: true, message: "Adjustment reversed", data: reversal, type: "ReverseAdjustment" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// ── Bulk Import (F4) ────────────────────────────────────────────────────────
// Frontend sends an already-parsed array of rows. Backend validates each, then
// creates N adjustments with a shared importBatchID for traceability/rollback.

export const HandleBulkImportAdjustments = async (req, res) => {
    try {
        const { rows, organizationID: bodyOrgID, importBatchID } = req.body

        if (!Array.isArray(rows) || rows.length === 0) {
            return res.status(400).json({ success: false, message: "rows array is required" })
        }
        if (rows.length > 5000) {
            return res.status(400).json({ success: false, message: "Max 5000 rows per import" })
        }

        const orgID = req.Role === "Admin" ? bodyOrgID : req.ORGID
        if (!orgID) return res.status(400).json({ success: false, message: "Organization ID is required" })
        if (!(await ensureScopeAccess(req, orgID))) {
            return res.status(403).json({ success: false, message: "Cross-organization access denied" })
        }

        const batchID = importBatchID || `import-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        const actor = resolveActor(req)

        // Match employees by MOBILE NUMBER (contactnumber) — unique across the system,
        // robust against empCode mismatches between Excel sources and our data.
        // Normalize: trim + strip spaces + drop leading +91 / 91 / 0 prefixes.
        const normalizeMobile = (m) => {
            const s = String(m || "").trim().replace(/[\s\-()]/g, "")
            // Strip India country code variations
            if (s.startsWith("+91")) return s.slice(3)
            if (s.startsWith("91") && s.length === 12) return s.slice(2)
            if (s.startsWith("0") && s.length === 11) return s.slice(1)
            return s
        }

        const mobiles = [...new Set(rows.map(r => normalizeMobile(r.employeeMobile)).filter(Boolean))]
        const ltNames = [...new Set(rows.map(r => r.leaveTypeName).filter(Boolean))]

        const ancestorIDs = (await fetchAncestorOrganizationIds(orgID)).map(a => a.toString())
        const allowedOrgs = [orgID.toString(), ...ancestorIDs]

        const [employees, leaveTypes] = await Promise.all([
            // Mobile is globally unique among Active employees (per Employee.contactnumber partial index),
            // so we don't restrict to orgID here — but we still tag with org for audit.
            Employee.find({ contactnumber: { $in: mobiles }, status: "Active" })
                .select("_id empCode firstname lastname contactnumber organizationID"),
            LeaveType.find({
                $or: [
                    { organizationID: { $in: allowedOrgs }, name: { $in: ltNames } },
                    { isSystemDefault: true, name: { $in: ltNames } }
                ]
            }).select("_id name organizationID isSystemDefault")
        ])

        const empMap = new Map(employees.map(e => [normalizeMobile(e.contactnumber), e]))
        // Resolution priority: exact-org match > ancestor org > system-default.
        // Earlier we only handled "org vs system-default" — when an ancestor org also
        // had a same-named LeaveType, we'd accidentally pick it up, then balance/adjustment
        // computations (which iterate the EMPLOYEE'S org leave types) silently dropped them.
        const orgIDStr = orgID.toString()
        const buildLtMap = () => {
            const m = new Map()
            for (const lt of leaveTypes) {
                const key = lt.name.toLowerCase()
                const existing = m.get(key)
                const isExact = !lt.isSystemDefault && lt.organizationID?.toString() === orgIDStr
                const existingExact = existing && !existing.isSystemDefault && existing.organizationID?.toString() === orgIDStr
                if (!existing) { m.set(key, lt); continue }
                if (isExact && !existingExact) { m.set(key, lt); continue }
                if (!existing.isSystemDefault) continue   // already an ancestor or exact match — keep it
                m.set(key, lt)                             // existing was system-default, this is at least ancestor
            }
            return m
        }
        const ltMap = buildLtMap()

        const docs = []
        const errors = []

        rows.forEach((row, idx) => {
            const rowNum = idx + 2 // +1 for header, +1 for 1-indexed
            const mobile = normalizeMobile(row.employeeMobile)
            if (!mobile) { errors.push({ row: rowNum, reason: "Missing employeeMobile" }); return }
            const emp = empMap.get(mobile)
            if (!emp) { errors.push({ row: rowNum, reason: `Mobile "${row.employeeMobile}" not matched to any active employee` }); return }
            // Soft warn: employee belongs to a different org than the import target
            if (emp.organizationID && emp.organizationID.toString() !== orgID.toString()) {
                errors.push({ row: rowNum, reason: `Mobile "${row.employeeMobile}" belongs to a different organization` })
                return
            }
            const lt = ltMap.get(String(row.leaveTypeName || "").toLowerCase())
            if (!lt) { errors.push({ row: rowNum, reason: `Leave type "${row.leaveTypeName}" not found` }); return }
            const days = Number(row.days)
            if (isNaN(days) || days === 0) { errors.push({ row: rowNum, reason: `Days must be a non-zero number (got "${row.days}")` }); return }
            const month = normalizeEffectiveMonth(row.effectiveMonth)
            if (!month) { errors.push({ row: rowNum, reason: `Invalid effectiveMonth "${row.effectiveMonth}"` }); return }
            if (!row.reasonNote && !row.reasonCode) { errors.push({ row: rowNum, reason: "Reason required (note or category code)" }); return }

            docs.push({
                employeeID: emp._id,
                leaveTypeID: lt._id,
                organizationID: emp.organizationID || orgID,
                days,
                effectiveMonth: month,
                reasonNote: row.reasonNote || "",
                adjustedBy: actor.id,
                adjustedByType: actor.type,
                adjustedByName: req.body.adjustedByName || "",
                importBatchID: batchID
            })
        })

        // Resolve reason categories from codes if provided (single batched query)
        const reasonCodes = [...new Set(rows.map(r => r.reasonCode).filter(Boolean))]
        if (reasonCodes.length > 0) {
            const lookups = await Lookup.find({
                domain: "leave.adjustment.reason",
                code: { $in: reasonCodes },
                isActive: true,
                $or: [{ organizationID: orgID }, { organizationID: null }]
            })
            const lookupMap = new Map(lookups.map(l => [l.code, l._id]))
            for (let i = 0; i < rows.length; i++) {
                if (rows[i].reasonCode) {
                    const lookupID = lookupMap.get(rows[i].reasonCode)
                    // docs may have skipped this row (validation error); align by index map
                    const empForRow = empMap.get(normalizeMobile(rows[i].employeeMobile))
                    const docIndex = docs.findIndex(d =>
                        d.employeeID.toString() === empForRow?._id.toString() &&
                        d.leaveTypeID.toString() === ltMap.get(String(rows[i].leaveTypeName || "").toLowerCase())?._id.toString() &&
                        d.effectiveMonth.getTime() === normalizeEffectiveMonth(rows[i].effectiveMonth)?.getTime()
                    )
                    if (docIndex >= 0 && lookupID) docs[docIndex].reasonCategoryID = lookupID
                }
            }
        }

        // ── ALL-OR-NOTHING ─────────────────────────────────────────────────
        // If ANY row has errors, reject the entire import. Don't insert anything.
        // Forces admin to fix Excel and re-upload — guarantees no half-imported batches
        // and a clean audit trail (every batch is either fully present or fully absent).
        if (errors.length > 0) {
            logAction(req, "BULK_CREATE_REJECTED", "Leave", null, "LeaveAdjustment", null,
                { batchID, totalRows: rows.length, errorCount: errors.length, firstFiveErrors: errors.slice(0, 5) },
                `Bulk import REJECTED (all-or-nothing): ${errors.length} of ${rows.length} rows invalid (batch ${batchID})`)

            return res.status(400).json({
                success: false,
                message: `Import rejected — ${errors.length} of ${rows.length} row(s) have errors. Fix all errors and re-upload (all-or-nothing policy).`,
                data: { errors, totalRows: rows.length, validRows: docs.length, importBatchID: null },
                type: "BulkImportAdjustments"
            })
        }

        const inserted = await LeaveAdjustment.insertMany(docs, { ordered: false })
        const created = inserted.length

        logAction(req, "BULK_CREATE", "Leave", null, "LeaveAdjustment", null,
            { batchID, created, totalRows: rows.length },
            `Bulk import: ${created} adjustments created (batch ${batchID})`)

        return res.status(200).json({
            success: true,
            message: `${created} adjustments imported successfully`,
            data: { importBatchID: batchID, created, errors: [], totalRows: rows.length },
            type: "BulkImportAdjustments"
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// ── Rollback Bulk Import ────────────────────────────────────────────────────
// Reverses every adjustment in a batch by creating compensating reversals.
// Useful when admin uploads wrong file and wants to undo cleanly.

export const HandleRollbackImport = async (req, res) => {
    try {
        const { importBatchID } = req.params
        if (!importBatchID) return res.status(400).json({ success: false, message: "importBatchID is required" })

        const batchRows = await LeaveAdjustment.find({ importBatchID, isReversal: false })
        if (batchRows.length === 0) {
            return res.status(404).json({ success: false, message: "No active adjustments found for this batch (already rolled back?)" })
        }

        // Org-scope check on first row (all rows in batch share same org by design)
        if (!(await ensureScopeAccess(req, batchRows[0].organizationID))) {
            return res.status(403).json({ success: false, message: "Cross-organization access denied" })
        }

        const actor = resolveActor(req)
        const reversals = batchRows.map(orig => ({
            employeeID: orig.employeeID,
            leaveTypeID: orig.leaveTypeID,
            organizationID: orig.organizationID,
            days: -orig.days,
            effectiveMonth: orig.effectiveMonth,
            reasonNote: `Bulk rollback of batch ${importBatchID}`,
            isReversal: true,
            reversalOfID: orig._id,
            adjustedBy: actor.id,
            adjustedByType: actor.type,
        }))

        const inserted = await LeaveAdjustment.insertMany(reversals)
        logAction(req, "BULK_DELETE", "Leave", null, "LeaveAdjustment", null,
            { batchID: importBatchID, reversed: inserted.length },
            `Bulk rollback batch ${importBatchID}: ${inserted.length} reversals created`)

        return res.status(200).json({ success: true, message: `${inserted.length} adjustments reversed`, data: { reversed: inserted.length }, type: "RollbackImport" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// ── Bulk Mark Used (historical usage import) ────────────────────────────────
// Creates back-dated APPROVED Leave rows so "Total Taken" reflects pre-system
// leave usage. Used for migrating from spreadsheets where the only record of
// past consumption is a "balance after April" column.
//
// Each row → 1 Leave document with:
//   startdate = first day of usedInMonth
//   enddate   = startdate + (usageDays − 1) calendar days
//   status    = "Approved"
//   importBatchID for one-click rollback
//
// All-or-nothing: ANY validation error rejects the entire upload.

const normalizeMobileBulk = (m) => {
    const s = String(m || "").trim().replace(/[\s\-()]/g, "")
    if (s.startsWith("+91")) return s.slice(3)
    if (s.startsWith("91") && s.length === 12) return s.slice(2)
    if (s.startsWith("0") && s.length === 11) return s.slice(1)
    return s
}

export const HandleBulkMarkUsed = async (req, res) => {
    try {
        const { rows, organizationID: bodyOrgID, importBatchID } = req.body

        if (!Array.isArray(rows) || rows.length === 0) {
            return res.status(400).json({ success: false, message: "rows array is required" })
        }
        if (rows.length > 5000) {
            return res.status(400).json({ success: false, message: "Max 5000 rows per import" })
        }

        const orgID = req.Role === "Admin" ? bodyOrgID : req.ORGID
        if (!orgID) return res.status(400).json({ success: false, message: "Organization ID is required" })
        if (!(await ensureScopeAccess(req, orgID))) {
            return res.status(403).json({ success: false, message: "Cross-organization access denied" })
        }

        const batchID = importBatchID || `used-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        const actor = resolveActor(req)
        const actorName = req.body.adjustedByName || (actor.type === "Admin" ? "Admin" : "HR")

        const mobiles = [...new Set(rows.map(r => normalizeMobileBulk(r.employeeMobile)).filter(Boolean))]
        const ltNames = [...new Set(rows.map(r => r.leaveTypeName).filter(Boolean))]

        const ancestorIDs = (await fetchAncestorOrganizationIds(orgID)).map(a => a.toString())
        const allowedOrgs = [orgID.toString(), ...ancestorIDs]

        const [employees, leaveTypes] = await Promise.all([
            Employee.find({ contactnumber: { $in: mobiles }, status: "Active" })
                .select("_id empCode firstname lastname contactnumber organizationID"),
            LeaveType.find({
                $or: [
                    { organizationID: { $in: allowedOrgs }, name: { $in: ltNames } },
                    { isSystemDefault: true, name: { $in: ltNames } }
                ]
            }).select("_id name organizationID isSystemDefault")
        ])

        const empMap = new Map(employees.map(e => [normalizeMobileBulk(e.contactnumber), e]))
        // Resolution priority: exact-org match > ancestor org > system-default. See
        // HandleBulkImportAdjustments above for the why — without this, ancestor-org
        // leave types win randomly and downstream balance computations drop the rows.
        const orgIDStr = orgID.toString()
        const ltMap = new Map()
        for (const lt of leaveTypes) {
            const key = lt.name.toLowerCase()
            const existing = ltMap.get(key)
            const isExact = !lt.isSystemDefault && lt.organizationID?.toString() === orgIDStr
            const existingExact = existing && !existing.isSystemDefault && existing.organizationID?.toString() === orgIDStr
            if (!existing) { ltMap.set(key, lt); continue }
            if (isExact && !existingExact) { ltMap.set(key, lt); continue }
            if (!existing.isSystemDefault) continue
            ltMap.set(key, lt)
        }

        const docs = []
        const errors = []

        rows.forEach((row, idx) => {
            const rowNum = idx + 2
            const mobile = normalizeMobileBulk(row.employeeMobile)
            if (!mobile) { errors.push({ row: rowNum, reason: "Missing employeeMobile" }); return }
            const emp = empMap.get(mobile)
            if (!emp) { errors.push({ row: rowNum, reason: `Mobile "${row.employeeMobile}" not matched to any active employee` }); return }
            if (emp.organizationID && emp.organizationID.toString() !== orgID.toString()) {
                errors.push({ row: rowNum, reason: `Mobile "${row.employeeMobile}" belongs to a different organization` })
                return
            }
            const lt = ltMap.get(String(row.leaveTypeName || "").toLowerCase())
            if (!lt) { errors.push({ row: rowNum, reason: `Leave type "${row.leaveTypeName}" not found` }); return }
            const days = Number(row.usageDays)
            if (isNaN(days) || days <= 0) { errors.push({ row: rowNum, reason: `usageDays must be > 0 (got "${row.usageDays}")` }); return }
            const month = normalizeEffectiveMonth(row.usedInMonth)
            if (!month) { errors.push({ row: rowNum, reason: `Invalid usedInMonth "${row.usedInMonth}"` }); return }

            // Build start/end dates within the month. enddate = start + (days−1).
            // For half-day (0.5), enddate = startdate.
            const start = new Date(month)
            const wholeDays = Math.max(1, Math.ceil(days))
            const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + wholeDays - 1))
            const isHalf = days === 0.5

            docs.push({
                employee: emp._id,
                leaveType: lt._id,
                organizationID: emp.organizationID || orgID,
                startdate: start,
                enddate: end,
                title: "Historical Usage Import",
                reason: row.reason || `Imported historical usage for ${start.toISOString().slice(0, 7)}`,
                durationType: isHalf ? "Half Day" : (wholeDays === 1 ? "Single Day" : "Multiple Days"),
                isHalfDay: isHalf,
                halfDaySession: isHalf ? "First Half" : undefined,
                status: "Approved",
                approvedby: actor.id || undefined,
                approvedByType: actor.type === "Admin" ? "Admin" : "HumanResources",
                approvedByName: actorName,
                importBatchID: batchID
            })
        })

        if (errors.length > 0) {
            logAction(req, "BULK_CREATE_REJECTED", "Leave", null, "Leave", null,
                { batchID, totalRows: rows.length, errorCount: errors.length, firstFiveErrors: errors.slice(0, 5) },
                `Bulk Mark Used REJECTED (all-or-nothing): ${errors.length} of ${rows.length} rows invalid`)
            return res.status(400).json({
                success: false,
                message: `Import rejected — ${errors.length} of ${rows.length} row(s) have errors. Fix all errors and re-upload (all-or-nothing policy).`,
                data: { errors, totalRows: rows.length, validRows: docs.length, importBatchID: null },
                type: "BulkMarkUsed"
            })
        }

        const inserted = await Leave.insertMany(docs, { ordered: false })

        // CRITICAL: Employee.leaverequest is an explicit array of Leave ObjectIds.
        // The leave-balance computation reads `employee.leaverequest` (populated),
        // so unless we push these new IDs into each employee, "Total Taken" stays 0.
        const byEmployee = new Map()
        for (const lv of inserted) {
            const eID = lv.employee.toString()
            if (!byEmployee.has(eID)) byEmployee.set(eID, [])
            byEmployee.get(eID).push(lv._id)
        }
        await Promise.all(
            // $addToSet (not $push) so re-running the same batch never duplicates the link
            [...byEmployee.entries()].map(([eID, leaveIDs]) =>
                Employee.updateOne({ _id: eID }, { $addToSet: { leaverequest: { $each: leaveIDs } } })
            )
        )

        logAction(req, "BULK_CREATE", "Leave", null, "Leave", null,
            { batchID, totalRows: rows.length, created: inserted.length },
            `Bulk Mark Used: ${inserted.length} approved leave rows created (batch ${batchID})`)

        return res.status(201).json({
            success: true,
            message: `${inserted.length} historical leave(s) marked as taken`,
            data: { importBatchID: batchID, created: inserted.length, errors: [], totalRows: rows.length },
            type: "BulkMarkUsed"
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// ── Historical Usage CRUD (back-dated Leave rows) ──────────────────────────
// These manage Leave docs that were created via Bulk Mark Used. We scope by
// `importBatchID != null` so real employee requests are never touched.

const calcDaysFromRange = (start, end, isHalf) => {
    if (isHalf) return 0.5
    const ms = new Date(end).getTime() - new Date(start).getTime()
    return Math.max(1, Math.floor(ms / 86400000) + 1)
}

const buildLeaveDateFields = (usageDays, monthDate) => {
    const start = new Date(monthDate)
    const isHalf = Number(usageDays) === 0.5
    const wholeDays = Math.max(1, Math.ceil(Number(usageDays)))
    const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + wholeDays - 1))
    return {
        startdate: start,
        enddate: end,
        durationType: isHalf ? "Half Day" : (wholeDays === 1 ? "Single Day" : "Multiple Days"),
        isHalfDay: isHalf,
        halfDaySession: isHalf ? "First Half" : undefined
    }
}

export const HandleListHistoricalUsage = async (req, res) => {
    try {
        const { employeeID, leaveTypeID, organizationID, fromMonth, toMonth, importBatchID, page = 1, limit = 100 } = req.query

        // Hard filter: only batch-tagged rows. Real employee requests are excluded by design.
        const query = { importBatchID: { $ne: null } }
        if (importBatchID) query.importBatchID = importBatchID
        if (employeeID) query.employee = employeeID
        if (leaveTypeID) query.leaveType = leaveTypeID

        if (req.Role === "Admin") {
            if (organizationID) query.organizationID = organizationID
        } else {
            if (!req.ORGID) return res.status(400).json({ success: false, message: "Organization context required" })
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            // `allowed` is kept as a named binding because the narrowing branch below reads it;
            // an earlier mechanical edit dropped the declaration and left the read behind, which
            // is a runtime ReferenceError that node --check cannot see.
            const allowed = [...(await resolveScopedOrgIds(req))]
            query.organizationID = { $in: allowed }
            if (organizationID && allowed.includes(organizationID.toString())) {
                query.organizationID = organizationID
            }
        }

        if (fromMonth || toMonth) {
            query.startdate = {}
            if (fromMonth) query.startdate.$gte = normalizeEffectiveMonth(fromMonth)
            if (toMonth) {
                const t = normalizeEffectiveMonth(toMonth)
                if (t) {
                    // include the entire `toMonth`
                    query.startdate.$lte = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0, 23, 59, 59))
                }
            }
        }

        const skip = (Math.max(1, Number(page)) - 1) * Math.max(1, Number(limit))
        const [items, total] = await Promise.all([
            Leave.find(query)
                .populate("employee", "firstname lastname empCode")
                .populate("leaveType", "name maxDays")
                .populate("organizationID", "name")
                .sort({ startdate: -1, createdAt: -1 })
                .skip(skip)
                .limit(Math.min(500, Number(limit) || 100)),
            Leave.countDocuments(query)
        ])

        // Defensive self-heal: any back-dated row whose ID is missing from
        // `Employee.leaverequest` (legacy from pre-fix imports) is silently
        // re-linked here. $addToSet is idempotent so repeats are no-ops.
        if (items.length > 0) {
            const byEmployee = new Map()
            for (const lv of items) {
                const eID = (lv.employee?._id || lv.employee).toString()
                if (!byEmployee.has(eID)) byEmployee.set(eID, [])
                byEmployee.get(eID).push(lv._id)
            }
            await Promise.all(
                [...byEmployee.entries()].map(([eID, leaveIDs]) =>
                    Employee.updateOne({ _id: eID }, { $addToSet: { leaverequest: { $each: leaveIDs } } })
                )
            )
        }

        return res.status(200).json({ success: true, data: items, total, page: Number(page), limit: Number(limit), type: "ListHistoricalUsage" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const HandleUpdateHistoricalUsage = async (req, res) => {
    try {
        const { id } = req.params
        const { usageDays, usedInMonth, reason } = req.body

        const lv = await Leave.findById(id)
        if (!lv) return res.status(404).json({ success: false, message: "Leave not found" })
        if (!lv.importBatchID) {
            return res.status(400).json({ success: false, message: "Only batch-imported historical rows can be edited here. Use the Leaves page for regular requests." })
        }
        if (!(await ensureScopeAccess(req, lv.organizationID))) {
            return res.status(403).json({ success: false, message: "Cross-organization access denied" })
        }

        const before = lv.toObject()

        // If either days or month changed, re-derive start/end together.
        const newDays = usageDays !== undefined && usageDays !== null && usageDays !== ""
            ? Number(usageDays)
            : calcDaysFromRange(lv.startdate, lv.enddate, lv.isHalfDay)
        if (isNaN(newDays) || newDays <= 0) {
            return res.status(400).json({ success: false, message: "usageDays must be > 0" })
        }
        let newMonth = lv.startdate
        if (usedInMonth !== undefined && usedInMonth !== null && usedInMonth !== "") {
            const m = normalizeEffectiveMonth(usedInMonth)
            if (!m) return res.status(400).json({ success: false, message: "Invalid usedInMonth" })
            newMonth = m
        }
        const dateFields = buildLeaveDateFields(newDays, newMonth)
        Object.assign(lv, dateFields)

        if (reason !== undefined) lv.reason = reason || lv.reason

        await lv.save()

        // Self-heal: ensure this back-dated Leave is linked into Employee.leaverequest.
        // Rows imported BEFORE the link-fix can otherwise stay invisible to balance calc.
        // $addToSet is idempotent — safe to run unconditionally on every update.
        await Employee.updateOne({ _id: lv.employee }, { $addToSet: { leaverequest: lv._id } })

        logAction(req, "UPDATE", "Leave", lv._id, "Leave", before, lv.toObject(), `Historical usage updated`)

        return res.status(200).json({ success: true, message: "Historical usage updated", data: lv, type: "UpdateHistoricalUsage" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const HandleBulkUpdateHistoricalUsage = async (req, res) => {
    try {
        const { ids, patch } = req.body
        if (!Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json({ success: false, message: "ids array is required" })
        }
        if (ids.length > 1000) {
            return res.status(400).json({ success: false, message: "Max 1000 rows per bulk update" })
        }
        if (!patch || typeof patch !== "object") {
            return res.status(400).json({ success: false, message: "patch object is required" })
        }

        const { usageDays, usedInMonth, reason } = patch
        let normalizedDays
        if (usageDays !== undefined && usageDays !== null && usageDays !== "") {
            normalizedDays = Number(usageDays)
            if (isNaN(normalizedDays) || normalizedDays <= 0) {
                return res.status(400).json({ success: false, message: "usageDays must be > 0" })
            }
        }
        let normalizedMonth
        if (usedInMonth !== undefined && usedInMonth !== null && usedInMonth !== "") {
            normalizedMonth = normalizeEffectiveMonth(usedInMonth)
            if (!normalizedMonth) return res.status(400).json({ success: false, message: "Invalid usedInMonth" })
        }
        if (normalizedDays === undefined && normalizedMonth === undefined && reason === undefined) {
            return res.status(400).json({ success: false, message: "No fields to update" })
        }

        const rows = await Leave.find({ _id: { $in: ids }, importBatchID: { $ne: null } })
        if (rows.length !== ids.length) {
            return res.status(400).json({ success: false, message: `${ids.length - rows.length} row(s) not found or are not batch-imported` })
        }
        for (const r of rows) {
            if (!(await ensureScopeAccess(req, r.organizationID))) {
                return res.status(403).json({ success: false, message: "Cross-organization access denied" })
            }
        }

        // Save each row individually because date-field rebuild depends on per-row values
        // (existing days/month) when one of the two inputs is missing from the patch.
        const beforeMap = new Map(rows.map(r => [r._id.toString(), r.toObject()]))
        let modified = 0
        for (const r of rows) {
            const days = normalizedDays !== undefined ? normalizedDays : calcDaysFromRange(r.startdate, r.enddate, r.isHalfDay)
            const month = normalizedMonth !== undefined ? normalizedMonth : r.startdate
            Object.assign(r, buildLeaveDateFields(days, month))
            if (reason !== undefined) r.reason = reason || r.reason
            await r.save()
            modified++
        }

        // Self-heal: re-link any orphan rows (legacy from pre-fix imports). Grouped by
        // employee so we issue 1 updateOne per distinct employee, not N per row.
        const byEmployee = new Map()
        for (const r of rows) {
            const eID = r.employee.toString()
            if (!byEmployee.has(eID)) byEmployee.set(eID, [])
            byEmployee.get(eID).push(r._id)
        }
        await Promise.all(
            [...byEmployee.entries()].map(([eID, leaveIDs]) =>
                Employee.updateOne({ _id: eID }, { $addToSet: { leaverequest: { $each: leaveIDs } } })
            )
        )

        logAction(req, "BULK_UPDATE", "Leave", null, "Leave", { count: rows.length, sampleBefore: [...beforeMap.values()].slice(0, 5) }, patch,
            `Bulk updated ${modified} historical usage rows`)
        return res.status(200).json({ success: true, message: `${modified} historical row(s) updated`, data: { modified }, type: "BulkUpdateHistoricalUsage" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

const _unlinkLeavesFromEmployees = async (rows) => {
    const byEmployee = new Map()
    for (const lv of rows) {
        const eID = lv.employee.toString()
        if (!byEmployee.has(eID)) byEmployee.set(eID, [])
        byEmployee.get(eID).push(lv._id)
    }
    await Promise.all(
        [...byEmployee.entries()].map(([eID, leaveIDs]) =>
            Employee.updateOne({ _id: eID }, { $pull: { leaverequest: { $in: leaveIDs } } })
        )
    )
}

export const HandleDeleteHistoricalUsage = async (req, res) => {
    try {
        const { id } = req.params
        const lv = await Leave.findById(id).select("_id employee organizationID importBatchID")
        if (!lv) return res.status(404).json({ success: false, message: "Leave not found" })
        if (!lv.importBatchID) {
            return res.status(400).json({ success: false, message: "Only batch-imported historical rows can be deleted here" })
        }
        if (!(await ensureScopeAccess(req, lv.organizationID))) {
            return res.status(403).json({ success: false, message: "Cross-organization access denied" })
        }

        await _unlinkLeavesFromEmployees([lv])
        await Leave.deleteOne({ _id: lv._id })
        logAction(req, "DELETE", "Leave", lv._id, "Leave", lv.toObject(), null, `Historical usage row deleted`)
        return res.status(200).json({ success: true, message: "Historical usage deleted", type: "DeleteHistoricalUsage" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const HandleBulkDeleteHistoricalUsage = async (req, res) => {
    try {
        const { ids } = req.body
        if (!Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json({ success: false, message: "ids array is required" })
        }
        if (ids.length > 1000) {
            return res.status(400).json({ success: false, message: "Max 1000 rows per bulk delete" })
        }
        const rows = await Leave.find({ _id: { $in: ids }, importBatchID: { $ne: null } }).select("_id employee organizationID")
        if (rows.length === 0) {
            return res.status(404).json({ success: false, message: "No batch-imported rows matched" })
        }
        for (const r of rows) {
            if (!(await ensureScopeAccess(req, r.organizationID))) {
                return res.status(403).json({ success: false, message: "Cross-organization access denied" })
            }
        }

        await _unlinkLeavesFromEmployees(rows)
        const result = await Leave.deleteMany({ _id: { $in: rows.map(r => r._id) } })
        logAction(req, "BULK_DELETE", "Leave", null, "Leave", null, { deleted: result.deletedCount },
            `Bulk deleted ${result.deletedCount} historical usage rows`)
        return res.status(200).json({ success: true, message: `${result.deletedCount} historical row(s) deleted`, data: { deleted: result.deletedCount }, type: "BulkDeleteHistoricalUsage" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// One-shot repair: fix imported rows whose leaveType points to an ANCESTOR org's
// LeaveType instead of the employee's own org's same-named LeaveType. This is the
// fallout of an older resolver bug. Idempotent — only updates rows where the
// employee's org has its own same-named leave type.
//
// Scope: org context (Admin sees all when ?orgID=, HR sees own + descendants).
export const HandleRepairBatchLeaveTypes = async (req, res) => {
    try {
        const orgScopeQuery = {}
        if (req.Role !== "Admin") {
            if (!req.ORGID) return res.status(400).json({ success: false, message: "Organization context required" })
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            orgScopeQuery.organizationID = { $in: [...(await resolveScopedOrgIds(req))] }
        } else if (req.query.organizationID) {
            orgScopeQuery.organizationID = req.query.organizationID
        }

        // Pull every batch-tagged adjustment + leave in scope, with leaveType org info
        const [adjs, leaves, allLts] = await Promise.all([
            LeaveAdjustment.find({ importBatchID: { $ne: null }, ...orgScopeQuery }).select("_id leaveTypeID organizationID"),
            Leave.find({ importBatchID: { $ne: null }, ...orgScopeQuery }).select("_id leaveType organizationID"),
            LeaveType.find({}).select("_id name organizationID isSystemDefault")
        ])

        // Map current leaveType._id → leaveType (so we can read its name)
        const ltById = new Map(allLts.map(lt => [lt._id.toString(), lt]))
        // Map (orgID, lower-name) → exact-org LeaveType (the "right" one)
        const ltByOrgName = new Map()
        for (const lt of allLts) {
            if (lt.isSystemDefault || !lt.organizationID) continue
            ltByOrgName.set(`${lt.organizationID.toString()}|${lt.name.toLowerCase()}`, lt)
        }

        let adjFixed = 0, leaveFixed = 0
        const fixOps = []
        for (const a of adjs) {
            const cur = ltById.get(a.leaveTypeID?.toString())
            if (!cur) continue
            const right = ltByOrgName.get(`${a.organizationID.toString()}|${cur.name.toLowerCase()}`)
            if (right && right._id.toString() !== a.leaveTypeID.toString()) {
                fixOps.push(LeaveAdjustment.updateOne({ _id: a._id }, { $set: { leaveTypeID: right._id } }))
                adjFixed++
            }
        }
        for (const lv of leaves) {
            const cur = ltById.get(lv.leaveType?.toString())
            if (!cur) continue
            const right = ltByOrgName.get(`${lv.organizationID.toString()}|${cur.name.toLowerCase()}`)
            if (right && right._id.toString() !== lv.leaveType.toString()) {
                fixOps.push(Leave.updateOne({ _id: lv._id }, { $set: { leaveType: right._id } }))
                leaveFixed++
            }
        }
        await Promise.all(fixOps)

        logAction(req, "REPAIR", "Leave", null, "Leave", null, { adjFixed, leaveFixed },
            `Batch leaveType repair: ${adjFixed} adjustments + ${leaveFixed} leaves remapped`)

        return res.status(200).json({
            success: true,
            message: `Fixed ${adjFixed} adjustment(s) and ${leaveFixed} leave(s) pointing to wrong org's LeaveType`,
            data: { adjustmentsScanned: adjs.length, leavesScanned: leaves.length, adjustmentsFixed: adjFixed, leavesFixed: leaveFixed }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// One-shot repair: scans EVERY back-dated Leave (importBatchID set) and ensures
// its _id is in `Employee.leaverequest`. Idempotent. Useful when historical
// imports happened before the link-bug was fixed and rows still aren't counted
// in Total Taken. Returns counts of orphans found + repaired.
export const HandleRepairHistoricalLinks = async (req, res) => {
    try {
        // Org scope: Admin sees all; HR sees own + descendants.
        const query = { importBatchID: { $ne: null } }
        if (req.Role !== "Admin") {
            if (!req.ORGID) return res.status(400).json({ success: false, message: "Organization context required" })
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            query.organizationID = { $in: [...(await resolveScopedOrgIds(req))] }
        }

        const all = await Leave.find(query).select("_id employee")
        if (all.length === 0) {
            return res.status(200).json({ success: true, message: "No back-dated rows found", data: { scanned: 0, relinked: 0 } })
        }

        const byEmployee = new Map()
        for (const lv of all) {
            const eID = lv.employee.toString()
            if (!byEmployee.has(eID)) byEmployee.set(eID, [])
            byEmployee.get(eID).push(lv._id)
        }

        let totalLinked = 0
        await Promise.all(
            [...byEmployee.entries()].map(async ([eID, leaveIDs]) => {
                const r = await Employee.updateOne({ _id: eID }, { $addToSet: { leaverequest: { $each: leaveIDs } } })
                if (r.modifiedCount > 0) totalLinked += leaveIDs.length
            })
        )

        logAction(req, "REPAIR", "Leave", null, "Leave", null, { scanned: all.length, repaired: totalLinked },
            `Historical-link repair: scanned ${all.length}, relinked up to ${totalLinked}`)

        return res.status(200).json({
            success: true,
            message: `Scanned ${all.length} historical row(s), repaired links for up to ${totalLinked} leave(s)`,
            data: { scanned: all.length, relinked: totalLinked }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// Hard-delete an entire "Bulk Mark Used" batch. Safe because these rows were
// generated by an importer (no employee approval workflow to preserve).
export const HandleRollbackMarkUsed = async (req, res) => {
    try {
        const { importBatchID } = req.params
        if (!importBatchID) return res.status(400).json({ success: false, message: "importBatchID is required" })

        const batchRows = await Leave.find({ importBatchID }).select("_id employee organizationID")
        if (batchRows.length === 0) {
            return res.status(404).json({ success: false, message: "No leave rows found for this batch (already rolled back?)" })
        }
        if (!(await ensureScopeAccess(req, batchRows[0].organizationID))) {
            return res.status(403).json({ success: false, message: "Cross-organization access denied" })
        }

        // Mirror of the bulk-create: pull these IDs out of each employee's leaverequest array
        // BEFORE deleting the Leave docs, otherwise the balance read will keep counting orphan refs.
        const byEmployee = new Map()
        for (const lv of batchRows) {
            const eID = lv.employee.toString()
            if (!byEmployee.has(eID)) byEmployee.set(eID, [])
            byEmployee.get(eID).push(lv._id)
        }
        await Promise.all(
            [...byEmployee.entries()].map(([eID, leaveIDs]) =>
                Employee.updateOne({ _id: eID }, { $pull: { leaverequest: { $in: leaveIDs } } })
            )
        )

        const result = await Leave.deleteMany({ importBatchID })
        logAction(req, "BULK_DELETE", "Leave", null, "Leave", null,
            { batchID: importBatchID, deleted: result.deletedCount },
            `Bulk Mark Used rollback: ${result.deletedCount} historical leaves deleted`)

        return res.status(200).json({ success: true, message: `${result.deletedCount} historical leave(s) deleted`, data: { deleted: result.deletedCount }, type: "RollbackMarkUsed" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}
