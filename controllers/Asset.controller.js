import mongoose from 'mongoose'
import { Asset, computeCurrentBookValue } from '../models/Asset.model.js'
import { AssetAssignment } from '../models/AssetAssignment.model.js'
import { Employee } from '../models/Employee.model.js'
import { Lookup } from '../models/Lookup.model.js'
import { FullFinalSettlement } from '../models/FullFinalSettlement.model.js'
import { logAction } from '../utils/logger.js'
import { resolveListOrgIds, guardOrgScope } from '../utils/orgScopeGuard.js'
import { fetchAncestorOrganizationIds } from '../utils/hierarchy.js'
import { getDepartmentDescendantIds } from '../utils/hierarchyHelpers.js'
import { allocateAssetCode } from '../utils/assetNumbering.js'
import { performAssetReturn, RETURN_OUTCOMES } from '../utils/assetReturnCore.js'
import { resyncEmployeeMutableFFS } from '../utils/ffsEngine.js'

/**
 * Asset.controller.js — Phase W1 per Docs/ASSETS_HELPDESK_FRONTEND_API_BUILD_PLAN.md §11 and
 * Docs/ASSETS_HELPDESK_MODULE_PLAN.md §A3.
 *
 * Scope shipped now: register CRUD, custody ledger (assign/return/transfer), list/summary/
 * detail, gating, `/my` (employee portal) + acknowledge. Deliberately DEFERRED to later phases
 * per the module plan's own W-phase table: ExitChecklist binding + F&F recovery consumption
 * (W2), bulk import/export (W6), Executive Insights integration (W5).
 */

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const paginate = (q, { defaultLimit = 50, maxLimit = 500 } = {}) => {
    const page = Math.max(1, parseInt(q.page) || 1)
    const limit = Math.max(1, Math.min(maxLimit, parseInt(q.limit) || defaultLimit))
    return { page, limit, skip: (page - 1) * limit }
}

const actorFromReq = (req) => {
    if (req.AdminId) return { actorID: req.AdminId, actorModel: 'Admin' }
    if (req.HRid) return { actorID: req.HRid, actorModel: 'HumanResources' }
    return { actorID: req.EMid, actorModel: 'Employee' }
}

const requireEmployeeIdentity = (req, res) => {
    if (req.EMid) return true
    res.status(403).json({ success: false, message: "This is an employee-only view — sign in as an employee to use it" })
    return false
}

/**
 * Resolve the single EFFECTIVE `asset.category` Lookup row for an org — own override > nearest
 * ancestor's override > DigitalBrandAI-wide default (Shape C). Same precedence
 * Grievance.controller.js's resolveEffectiveCategory uses — reused pattern, not re-derived, per
 * project_grievance_org_scope_audit_clean's checklist item 3.
 */
const resolveEffectiveAssetCategory = async (code, orgID) => {
    const candidateOrgIds = orgID ? [orgID, ...(await fetchAncestorOrganizationIds(orgID))] : []
    for (const id of candidateOrgIds) {
        const row = await Lookup.findOne({ domain: 'asset.category', code, organizationID: id, isActive: true }).lean()
        if (row) return row
    }
    return Lookup.findOne({ domain: 'asset.category', code, organizationID: null, isActive: true }).lean()
}

/** GET /config/categories — read: any authenticated caller; ancestor+descendant rollup (Shape C). */
export const HandleGetAssetCategories = async (req, res) => {
    try {
        const orgID = req.query.organizationID || req.ORGID
        const candidateOrgIds = orgID ? [orgID, ...(await fetchAncestorOrganizationIds(orgID))] : []
        const rows = await Lookup.find({
            domain: 'asset.category',
            isActive: true,
            organizationID: candidateOrgIds.length ? { $in: [...candidateOrgIds, null] } : null,
        }).sort({ sortOrder: 1 }).lean()

        // Own-org override wins over an ancestor's, which wins over the DigitalBrandAI-wide seed —
        // dedupe by `code`, keeping the first (nearest) match, same precedence as
        // resolveEffectiveAssetCategory for the single-row case.
        const orderedOrgIds = [...candidateOrgIds.map(String), null]
        const byCode = new Map()
        for (const orgId of orderedOrgIds) {
            for (const row of rows) {
                const rowOrgId = row.organizationID ? String(row.organizationID) : null
                if (rowOrgId === orgId && !byCode.has(row.code)) byCode.set(row.code, row)
            }
        }
        return res.status(200).json({ success: true, data: [...byCode.values()] })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** PUT /config/categories/:code — natural-key upsert, ASSET_MANAGE-gated per §5. */
export const HandleUpsertAssetCategory = async (req, res) => {
    try {
        const { code } = req.params
        const { label, depreciationYears, isRecoverableAtExit, isActive, sortOrder } = req.body
        if (!code?.trim()) return res.status(400).json({ success: false, message: "code is required" })
        if (!label?.trim()) return res.status(400).json({ success: false, message: "label is required" })

        const organizationID = req.ORGID || req.body.organizationID || null
        const doc = await Lookup.findOneAndUpdate(
            { domain: 'asset.category', code: code.trim(), organizationID },
            {
                $set: {
                    label: label.trim(),
                    isActive: isActive !== false,
                    sortOrder: sortOrder ?? 0,
                    'metadata.depreciationYears': depreciationYears != null ? Number(depreciationYears) : null,
                    'metadata.isRecoverableAtExit': isRecoverableAtExit !== false,
                },
                $setOnInsert: { domain: 'asset.category', code: code.trim(), organizationID },
            },
            { new: true, upsert: true, setDefaultsOnInsert: true },
        )
        logAction(req, "UPDATE", "Asset", doc._id, "Lookup", {}, { code, label }, `Asset category ${code} saved`)
        return res.status(200).json({ success: true, message: "Category saved", data: doc })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Editable register fields — deliberately NEVER includes `status`/`assignedTo`/
// `currentAssignmentID`: those are a guarded state machine reached only through
// assign/return/transfer/exchange/retire, exactly like Grievance's own record (build-plan
// §3.5's documented exception to "one upsert API" — a plain field editor bypassing those
// transitions would skip their side effects).
const ASSET_EDITABLE_FIELDS = ['name', 'make', 'model', 'serialNumber', 'imei', 'specs', 'purchaseDate', 'purchaseCost', 'vendorName', 'invoiceNumber', 'warrantyExpiryDate', 'depreciationYears', 'condition', 'locationNote', 'notes']

/**
 * POST /save — ONE Create/Update API for the register record (feedback_single_upsert_api_
 * not_separate_create_update), not a separate create route + update route. `id` present in the
 * body → update an existing asset (editable fields only); absent → create a new one (category
 * resolution + assetCode allocation). `ASSET_MANAGE`; `requireOrgFeature('assetModuleEnabled')`
 * on the CREATE path only, at the route.
 */
export const HandleSaveAsset = async (req, res) => {
    try {
        const { id, categoryCode, name, make, model, serialNumber, imei, specs, purchaseDate, purchaseCost, vendorName, invoiceNumber, warrantyExpiryDate, condition, locationNote, notes, organizationID: bodyOrgID } = req.body

        if (id) {
            const doc = await Asset.findById(id)
            if (!doc) return res.status(404).json({ success: false, message: "Asset not found" })
            if (!(await guardOrgScope(req, res, doc.organizationID))) return

            const before = ASSET_EDITABLE_FIELDS.reduce((acc, f) => ({ ...acc, [f]: doc[f] }), {})
            for (const field of ASSET_EDITABLE_FIELDS) {
                if (req.body[field] !== undefined) doc[field] = req.body[field]
            }
            await doc.save()

            logAction(req, "UPDATE", "Asset", doc._id, "Asset", before, req.body, `Asset ${doc.assetCode} updated`)
            return res.status(200).json({ success: true, message: "Asset updated", data: doc })
        }

        if (!categoryCode) return res.status(400).json({ success: false, message: "categoryCode is required" })
        if (!name?.trim()) return res.status(400).json({ success: false, message: "name is required" })

        // HR's org is server-derived unconditionally; only Admin's explicit body value is
        // trusted (no req.ORGID to fall back to) — same rule as every Grievance bulk-import
        // entity (project_grievance_org_scope_audit_clean checklist item 5).
        const organizationID = req.ORGID || bodyOrgID
        if (!organizationID) return res.status(400).json({ success: false, message: "organizationID is required" })

        const category = await resolveEffectiveAssetCategory(categoryCode, organizationID)
        if (!category) return res.status(400).json({ success: false, message: "Unknown or inactive asset category" })

        const assetCode = req.body.assetCode?.trim() || await allocateAssetCode(organizationID, categoryCode)

        const doc = await Asset.create({
            assetCode,
            organizationID,
            categoryCode,
            name: name.trim(),
            make: make || "", model: model || "", serialNumber: serialNumber || "", imei: imei || "",
            specs: specs || {},
            purchaseDate: purchaseDate || null,
            purchaseCost: purchaseCost != null ? Number(purchaseCost) : null,
            vendorName: vendorName || "",
            invoiceNumber: invoiceNumber || "",
            warrantyExpiryDate: warrantyExpiryDate || null,
            depreciationYears: category.metadata?.depreciationYears || null,
            status: 'in_stock',
            condition: condition || "",
            locationNote: locationNote || "",
            isRecoverableAtExit: category.metadata?.isRecoverableAtExit !== false,
            notes: notes || "",
        })

        logAction(req, "CREATE", "Asset", doc._id, "Asset", {}, { assetCode, categoryCode }, `Asset ${assetCode} created`)
        return res.status(201).json({ success: true, message: "Asset created", data: doc })
    } catch (error) {
        if (error.code === 11000) return res.status(409).json({ success: false, message: "An asset with this code already exists in this organization" })
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** PATCH /:id/retire — moves a never-assigned or fully-returned asset out of circulation. */
export const HandleRetireAsset = async (req, res) => {
    try {
        const { retiredReason } = req.body
        const doc = await Asset.findById(req.params.id)
        if (!doc) return res.status(404).json({ success: false, message: "Asset not found" })
        if (!(await guardOrgScope(req, res, doc.organizationID))) return
        if (doc.status === 'assigned') return res.status(400).json({ success: false, message: "Return the asset before retiring it" })

        doc.status = 'retired'
        doc.retiredAt = new Date()
        doc.retiredReason = retiredReason || ""
        await doc.save()

        logAction(req, "UPDATE", "Asset", doc._id, "Asset", {}, { status: 'retired' }, `Asset ${doc.assetCode} retired`)
        return res.status(200).json({ success: true, message: "Asset retired", data: doc })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

const buildAssetListMatch = async (req) => {
    const query = {}
    const orgIds = await resolveListOrgIds(req, req.query.organizationID)
    if (orgIds !== null) query.organizationID = { $in: orgIds.map(id => new mongoose.Types.ObjectId(id)) }

    if (req.query.status) query.status = { $in: String(req.query.status).split(',').map(s => s.trim()).filter(Boolean) }
    if (req.query.categoryCode) query.categoryCode = req.query.categoryCode
    if (req.query.assignedTo) query.assignedTo = new mongoose.Types.ObjectId(req.query.assignedTo)
    if (req.query.purchasedFrom || req.query.purchasedTo) {
        query.purchaseDate = {}
        if (req.query.purchasedFrom) query.purchaseDate.$gte = new Date(req.query.purchasedFrom)
        if (req.query.purchasedTo) query.purchaseDate.$lte = new Date(req.query.purchasedTo)
    }
    if (req.query.warrantyExpiringInDays) {
        const days = Number(req.query.warrantyExpiringInDays)
        const until = new Date(Date.now() + days * 24 * 3600000)
        query.warrantyExpiryDate = { $ne: null, $lte: until }
    }
    if (req.query.search?.trim()) {
        const re = new RegExp(escapeRegex(req.query.search.trim()), 'i')
        query.$or = [{ assetCode: re }, { serialNumber: re }, { name: re }]
    }
    if (req.query.departmentID) {
        const ids = await getDepartmentDescendantIds(req.query.departmentID)
        const employeeIds = (await Employee.find({ department: { $in: ids } }).select('_id').lean()).map(e => e._id)
        // AND with an already-set assignedTo filter rather than overwriting it — both
        // filters can legitimately be supplied together (e.g. "this department's assets,
        // narrowed to one employee").
        if (query.assignedTo) query.$and = [...(query.$and || []), { assignedTo: { $in: employeeIds } }]
        else query.assignedTo = { $in: employeeIds }
    }
    return query
}

/** GET /list — paginated register. */
export const HandleListAssets = async (req, res) => {
    try {
        const query = await buildAssetListMatch(req)
        const { page, limit, skip } = paginate(req.query)
        const sortField = ['createdAt', 'purchaseDate', 'warrantyExpiryDate', 'assetCode'].includes(req.query.sortBy) ? req.query.sortBy : 'createdAt'
        const sortDir = req.query.sortDir === 'asc' ? 1 : -1

        const [rows, total] = await Promise.all([
            Asset.find(query).sort({ [sortField]: sortDir }).skip(skip).limit(limit)
                .populate('assignedTo', 'firstname lastname empCode').lean(),
            Asset.countDocuments(query),
        ])

        const now = new Date()
        const data = rows.map(a => ({ ...a, currentBookValue: computeCurrentBookValue(a, now) }))

        return res.status(200).json({
            success: true,
            data,
            meta: {
                pagination: { total, page, limit, pages: Math.ceil(total / limit) || 1 },
                filters: req.query,
                definitions: {
                    currentBookValue: "Straight-line: purchaseCost × max(0, 1 − yearsHeld/depreciationYears). An internal management figure, not a statutory depreciation schedule.",
                },
            },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** GET /summary — aggregates only, zero rows. */
export const HandleGetAssetSummary = async (req, res) => {
    try {
        const query = await buildAssetListMatch(req)
        const now = new Date()

        const [byStatus, byCategory, costAgg, warrantyOut, unreturnedByExited] = await Promise.all([
            Asset.aggregate([{ $match: query }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
            Asset.aggregate([{ $match: query }, { $group: { _id: '$categoryCode', count: { $sum: 1 }, totalPurchaseCost: { $sum: { $ifNull: ['$purchaseCost', 0] } } } }]),
            Asset.aggregate([{ $match: query }, { $group: { _id: null, totalPurchaseCost: { $sum: { $ifNull: ['$purchaseCost', 0] } }, count: { $sum: 1 } } }]),
            Asset.countDocuments({ ...query, warrantyExpiryDate: { $ne: null, $lte: now } }),
            // `status: 'Inactive'` is the canonical "this employee has actually left" signal in
            // this codebase — separationScheduler.js flips it at relieve time (Active→Inactive)
            // alongside separationStatus. Deliberately NOT a guessed separationStatus subset
            // (e.g. ['Relieved','Settled',...]) — that would be inventing a second, parallel
            // definition of "exited" that can silently drift from the one the relieve job
            // itself writes.
            AssetAssignment.aggregate([
                { $match: { status: { $in: ['issued', 'acknowledged'] }, ...(query.organizationID ? { organizationID: query.organizationID } : {}) } },
                { $lookup: { from: 'employees', localField: 'employeeID', foreignField: '_id', as: 'emp' } },
                { $unwind: '$emp' },
                { $match: { 'emp.status': 'Inactive' } },
                { $count: 'count' },
            ]).catch(() => []),
        ])

        // currentBookValue must be computed per-row (depreciationYears/purchaseDate vary) —
        // never approximated in the aggregation itself.
        const rowsForBookValue = await Asset.find(query).select('purchaseCost purchaseDate depreciationYears').lean()
        const totalCurrentBookValue = rowsForBookValue.reduce((sum, a) => {
            const bv = computeCurrentBookValue(a, now)
            return sum + (bv.value || 0)
        }, 0)

        const totalCount = costAgg[0]?.count || 0
        const headcount = query.organizationID ? await Employee.countDocuments({ organizationID: query.organizationID, status: 'Active' }) : null

        return res.status(200).json({
            success: true,
            data: {
                byStatus: Object.fromEntries(byStatus.map(r => [r._id, r.count])),
                byCategory: byCategory.map(r => ({ categoryCode: r._id, count: r.count, totalPurchaseCost: r.totalPurchaseCost })),
                totalPurchaseCost: costAgg[0]?.totalPurchaseCost || 0,
                totalCurrentBookValue: Math.round(totalCurrentBookValue * 100) / 100,
                totalCount,
                outOfWarrantyCount: warrantyOut,
                unreturnedByExitedEmployeesCount: unreturnedByExited[0]?.count || 0,
                costPerHead: headcount ? Math.round(((costAgg[0]?.totalPurchaseCost || 0) / headcount) * 100) / 100 : null,
            },
            meta: { definitions: { costPerHead: "totalPurchaseCost ÷ active headcount in the resolved org scope." } },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** GET /:id — asset + paginated assignment history. */
export const HandleGetAsset = async (req, res) => {
    try {
        const doc = await Asset.findById(req.params.id).populate('assignedTo', 'firstname lastname empCode').lean()
        if (!doc) return res.status(404).json({ success: false, message: "Asset not found" })
        if (!(await guardOrgScope(req, res, doc.organizationID))) return

        const { page, limit, skip } = paginate(req.query, { defaultLimit: 20 })
        const [history, historyTotal] = await Promise.all([
            AssetAssignment.find({ assetID: doc._id }).sort({ issuedAt: -1 }).skip(skip).limit(limit)
                .populate('employeeID', 'firstname lastname empCode').lean(),
            AssetAssignment.countDocuments({ assetID: doc._id }),
        ])

        return res.status(200).json({
            success: true,
            data: {
                ...doc,
                currentBookValue: computeCurrentBookValue(doc),
                assignmentHistory: history,
                // Populated once Ticket.model.js/linkedAssetID ships (W3/W4) — an honest empty
                // array now rather than a field that silently never appears.
                linkedTickets: [],
            },
            meta: { pagination: { total: historyTotal, page, limit, pages: Math.ceil(historyTotal / limit) || 1 } },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * POST /:id/assign — { employeeID, issueCondition, expectedReturnAt, note }
 *
 * Custody invariant (§10 item 1 of the module plan): atomic check-and-set on Asset.status via
 * the findOneAndUpdate FILTER (status: 'in_stock'), not a separate read-then-write — a
 * concurrent double-assign attempt fails the second caller with 409, never creating two open
 * AssetAssignment rows against one asset.
 */
export const HandleAssignAsset = async (req, res) => {
    try {
        const { employeeID, issueCondition, expectedReturnAt, note } = req.body
        if (!employeeID) return res.status(400).json({ success: false, message: "employeeID is required" })

        const asset = await Asset.findById(req.params.id)
        if (!asset) return res.status(404).json({ success: false, message: "Asset not found" })
        if (!(await guardOrgScope(req, res, asset.organizationID))) return

        const employee = await Employee.findById(employeeID).select('organizationID').lean()
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" })

        const { actorID, actorModel } = actorFromReq(req)
        const assignment = await AssetAssignment.create({
            assetID: asset._id, employeeID, organizationID: asset.organizationID,
            issuedAt: new Date(), issuedBy: actorID, issuedByModel: actorModel,
            issueCondition: issueCondition || asset.condition || "",
            issueNote: note || "",
            expectedReturnAt: expectedReturnAt || null,
            status: 'issued',
        })

        const updated = await Asset.findOneAndUpdate(
            { _id: asset._id, status: 'in_stock' },
            { $set: { status: 'assigned', assignedTo: employeeID, currentAssignmentID: assignment._id, condition: issueCondition || asset.condition } },
            { new: true },
        )
        if (!updated) {
            // Lost the race (or the asset moved out of in_stock between the read above and
            // here) — roll back the assignment row we just created rather than leaving an
            // orphan custody record with no matching asset state.
            await AssetAssignment.deleteOne({ _id: assignment._id })
            return res.status(409).json({ success: false, message: "This asset is no longer in stock — it may have just been assigned by someone else" })
        }

        logAction(req, "UPDATE", "Asset", asset._id, "Asset", { status: 'in_stock' }, { status: 'assigned', assignedTo: employeeID }, `Asset ${asset.assetCode} assigned`)
        return res.status(200).json({ success: true, message: "Asset assigned", data: { asset: updated, assignment } })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * POST /:id/return — { returnCondition, note, outcome?, recoveryAmount?, recoveryReason?,
 * waiveRecovery?, waiveReason? }
 *
 * `outcome` (default 'in_stock') is an EXPLICIT caller choice, not inferred from
 * `recoveryAmount` — a scratched asset might carry ₹0 recovery and still need repair, and a
 * lost asset was never physically handed back at all. Bug fixed 2026-09-11: the asset used to
 * be forced back to 'in_stock' on every return regardless of condition, which put a damaged
 * asset straight back into available inventory as if it were fine.
 *
 * The actual state transition lives in utils/assetReturnCore.js, shared verbatim with
 * ExitChecklist.controller.js's item-completion handler (§A4.1) — this handler only resolves
 * org-scope/actor and translates the result to an HTTP response.
 */
export const HandleReturnAsset = async (req, res) => {
    try {
        const { returnCondition, note, recoveryAmount, recoveryReason, outcome = 'in_stock', waiveRecovery, waiveReason } = req.body
        const asset = await Asset.findById(req.params.id).select('organizationID').lean()
        if (!asset) return res.status(404).json({ success: false, message: "Asset not found" })
        if (!(await guardOrgScope(req, res, asset.organizationID))) return

        const { actorID, actorModel } = actorFromReq(req)
        const { asset: updated, assignment } = await performAssetReturn({
            assetID: req.params.id, actorID, actorModel, returnCondition, note, outcome,
            recoveryAmount, recoveryReason, waiveRecovery, waiveReason,
        })

        logAction(req, "UPDATE", "Asset", updated._id, "Asset", { status: 'assigned' }, { status: outcome }, `Asset ${updated.assetCode} returned (${outcome})`)
        return res.status(200).json({ success: true, message: "Asset returned", data: { asset: updated, assignment } })
    } catch (error) {
        return res.status(error.status || 500).json({ success: false, message: error.message })
    }
}

/**
 * POST /:id/transfer — { toEmployeeID, note, expectedReturnAt? } — return-from-A + issue-to-B,
 * one guarded operation.
 *
 * `expectedReturnAt`: a TEMPORARY assignment (module plan §A2's "for temporary issues") must
 * stay temporary across a transfer — bug fixed 2026-09-11: the new assignment used to always
 * be created with no `expectedReturnAt` at all, silently turning a loaner into a permanent
 * issue the moment it moved to a second employee. Omit the field entirely to carry the old
 * assignment's own due date forward (the common case); pass an explicit date, or `null`, to
 * override it.
 */
export const HandleTransferAsset = async (req, res) => {
    try {
        const { toEmployeeID, note, expectedReturnAt } = req.body
        if (!toEmployeeID) return res.status(400).json({ success: false, message: "toEmployeeID is required" })

        const asset = await Asset.findById(req.params.id)
        if (!asset) return res.status(404).json({ success: false, message: "Asset not found" })
        if (!(await guardOrgScope(req, res, asset.organizationID))) return
        if (asset.status !== 'assigned' || !asset.currentAssignmentID) {
            return res.status(400).json({ success: false, message: "Only a currently-assigned asset can be transferred" })
        }

        const employee = await Employee.findById(toEmployeeID).select('_id').lean()
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" })

        const { actorID, actorModel } = actorFromReq(req)
        const oldAssignment = await AssetAssignment.findById(asset.currentAssignmentID)
        if (!oldAssignment) return res.status(404).json({ success: false, message: "Open assignment record not found" })

        oldAssignment.returnedAt = new Date()
        oldAssignment.returnedTo = actorID
        oldAssignment.returnedToModel = actorModel
        oldAssignment.returnNote = `Transferred: ${note || ''}`.trim()
        oldAssignment.status = 'returned'
        await oldAssignment.save()

        const newAssignment = await AssetAssignment.create({
            assetID: asset._id, employeeID: toEmployeeID, organizationID: asset.organizationID,
            issuedAt: new Date(), issuedBy: actorID, issuedByModel: actorModel,
            issueCondition: asset.condition || "", issueNote: `Transferred: ${note || ''}`.trim(),
            expectedReturnAt: expectedReturnAt !== undefined ? (expectedReturnAt || null) : (oldAssignment.expectedReturnAt || null),
            status: 'issued',
        })

        asset.assignedTo = toEmployeeID
        asset.currentAssignmentID = newAssignment._id
        await asset.save()

        logAction(req, "UPDATE", "Asset", asset._id, "Asset", { assignedTo: oldAssignment.employeeID }, { assignedTo: toEmployeeID }, `Asset ${asset.assetCode} transferred`)
        return res.status(200).json({ success: true, message: "Asset transferred", data: { asset, oldAssignment, newAssignment } })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * POST /:id/exchange — { newAssetID, employeeID?, outcomeForOldAsset?, returnCondition, note,
 * recoveryAmount?, recoveryReason?, issueCondition?, expectedReturnAt? }
 *
 * `:id` is the asset being handed BACK; `newAssetID` is the in-stock replacement issued in the
 * same operation, to the SAME employee by default (the common real case — a broken laptop
 * swapped for a working one) or an explicit `employeeID` override. This is the genuinely
 * missing scenario Transfer does not cover: Transfer moves ONE asset between two employees;
 * Exchange moves ONE employee between two assets.
 *
 * The in-stock guard on the NEW asset runs FIRST, atomically (same findOneAndUpdate-on-status
 * pattern as HandleAssignAsset) — if the replacement is no longer available, the OLD asset's
 * assignment/status is never touched, so a failed exchange never leaves the employee holding
 * neither asset.
 *
 * ⚠️ Known limitation, same as HandleTransferAsset: this is two sequential document saves, not
 * one Mongo transaction — a crash between the new-asset flip and the old-asset close-out is a
 * real (if narrow) window. Not solved here because Transfer already carries the identical risk
 * unaddressed; fixing one without the other would be inconsistent, and a proper fix needs a
 * session across all three custody-mutating endpoints together, out of scope for this pass.
 */
export const HandleExchangeAsset = async (req, res) => {
    try {
        const { newAssetID, employeeID: bodyEmployeeID, outcomeForOldAsset = 'under_repair', returnCondition, note, recoveryAmount, recoveryReason, issueCondition, expectedReturnAt } = req.body
        if (!newAssetID) return res.status(400).json({ success: false, message: "newAssetID is required" })
        if (!RETURN_OUTCOMES.includes(outcomeForOldAsset)) {
            return res.status(400).json({ success: false, message: `outcomeForOldAsset must be one of: ${RETURN_OUTCOMES.join(', ')}` })
        }

        const oldAsset = await Asset.findById(req.params.id)
        if (!oldAsset) return res.status(404).json({ success: false, message: "Asset not found" })
        if (!(await guardOrgScope(req, res, oldAsset.organizationID))) return
        if (oldAsset.status !== 'assigned' || !oldAsset.currentAssignmentID) {
            return res.status(400).json({ success: false, message: "Only a currently-assigned asset can be exchanged" })
        }
        if (String(newAssetID) === String(oldAsset._id)) {
            return res.status(400).json({ success: false, message: "Cannot exchange an asset for itself" })
        }

        const employeeID = bodyEmployeeID || oldAsset.assignedTo
        if (!employeeID) return res.status(400).json({ success: false, message: "No employee to issue the replacement to" })

        const newAssetDoc = await Asset.findById(newAssetID)
        if (!newAssetDoc) return res.status(404).json({ success: false, message: "Replacement asset not found" })
        if (!(await guardOrgScope(req, res, newAssetDoc.organizationID))) return
        if (String(newAssetDoc.organizationID) !== String(oldAsset.organizationID)) {
            return res.status(400).json({ success: false, message: "The replacement asset must belong to the same organization" })
        }

        const oldAssignment = await AssetAssignment.findById(oldAsset.currentAssignmentID)
        if (!oldAssignment) return res.status(404).json({ success: false, message: "Open assignment record not found" })

        const { actorID, actorModel } = actorFromReq(req)

        // Guard the REPLACEMENT first, atomically — nothing about the old asset changes unless
        // this succeeds, so a race on the new asset never strands the employee without either.
        const newAssignment = await AssetAssignment.create({
            assetID: newAssetDoc._id, employeeID, organizationID: newAssetDoc.organizationID,
            issuedAt: new Date(), issuedBy: actorID, issuedByModel: actorModel,
            issueCondition: issueCondition || newAssetDoc.condition || "",
            issueNote: `Exchanged for ${oldAsset.assetCode}: ${note || ''}`.trim(),
            expectedReturnAt: expectedReturnAt !== undefined ? (expectedReturnAt || null) : (oldAssignment.expectedReturnAt || null),
            status: 'issued',
        })
        const updatedNewAsset = await Asset.findOneAndUpdate(
            { _id: newAssetDoc._id, status: 'in_stock' },
            { $set: { status: 'assigned', assignedTo: employeeID, currentAssignmentID: newAssignment._id, condition: issueCondition || newAssetDoc.condition } },
            { new: true },
        )
        if (!updatedNewAsset) {
            await AssetAssignment.deleteOne({ _id: newAssignment._id })
            return res.status(409).json({ success: false, message: "The replacement asset is no longer in stock" })
        }

        // Now close out the old side — mirrors HandleReturnAsset exactly.
        oldAssignment.returnedAt = new Date()
        oldAssignment.returnedTo = actorID
        oldAssignment.returnedToModel = actorModel
        oldAssignment.returnCondition = returnCondition || ""
        oldAssignment.returnNote = `Exchanged for ${newAssetDoc.assetCode}: ${note || ''}`.trim()
        oldAssignment.status = outcomeForOldAsset === 'lost' ? 'lost' : (recoveryAmount > 0 ? 'damaged' : 'returned')
        if (recoveryAmount > 0) {
            oldAssignment.recoveryAmount = Number(recoveryAmount)
            oldAssignment.recoveryStatus = 'pending'
            oldAssignment.recoveryReason = recoveryReason || ""
        }
        await oldAssignment.save()

        oldAsset.status = outcomeForOldAsset
        oldAsset.assignedTo = null
        oldAsset.currentAssignmentID = null
        if (returnCondition) oldAsset.condition = returnCondition
        await oldAsset.save()

        // Exchange sets recoveryStatus independently of performAssetReturn (it closes out the
        // OLD asset inline above, not via that shared core) — so it needs its own resync call
        // for the same reason HandleReturnAsset does (§A1: a stale F&F must not settle clean).
        try { await resyncEmployeeMutableFFS(oldAssignment.employeeID) } catch (_) { /* non-fatal */ }

        logAction(req, "UPDATE", "Asset", oldAsset._id, "Asset", { assetCode: oldAsset.assetCode, status: 'assigned' }, { exchangedForAssetCode: newAssetDoc.assetCode, oldStatus: outcomeForOldAsset }, `Asset ${oldAsset.assetCode} exchanged for ${newAssetDoc.assetCode}`)
        return res.status(200).json({
            success: true,
            message: "Asset exchanged",
            data: { oldAsset, oldAssignment, newAsset: updatedNewAsset, newAssignment },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * PATCH /assignments/:id/recovery — { action: 'waive'|'reinstate', reason? }
 *
 * A pending asset recovery is a proposal, never an auto-deduction (§A4.3) — this is the
 * explicit human decision to forgive it (or undo that forgiveness) BEFORE it has been
 * consumed by an approved F&F. Waiving must actually reverse, not just re-status
 * (project_approval_request_cleanup) — 'reinstate' is the literal reversal of 'waive',
 * restoring the assignment to 'pending' so it can still flow into a future F&F.
 *
 * Once a recovery has already been consumed by an Approved/Paid F&F (`recoveryStatus:
 * 'recovered_ffs'`), it is no longer editable here — that settlement is final; reopening it
 * is out of scope (no "unapprove F&F" flow exists in this codebase).
 *
 * ⚠️ A recovery already drafted into a Draft/On-Hold F&F is RESYNCED here (its "Asset
 * Recovery" deduction lines + `assetRecoveryAssignmentIDs` are rebuilt from the CURRENT set of
 * pending recoveries) — without this, waiving a recovery after its F&F was calculated would
 * leave a deduction line for it sitting in the settlement forever, silently understating what
 * the employee is owed. A recovery already inside a Pending-Approval F&F is BLOCKED instead —
 * that settlement's lines are locked (recalculation is refused once Pending-Approval), so there
 * is nothing to resync into; the settlement must be Held or Rejected first.
 */
export const HandleUpdateAssetRecovery = async (req, res) => {
    try {
        const { action, reason } = req.body
        if (!['waive', 'reinstate'].includes(action)) {
            return res.status(400).json({ success: false, message: "action must be 'waive' or 'reinstate'" })
        }
        if (action === 'waive' && !reason?.trim()) {
            return res.status(400).json({ success: false, message: "A reason is required to waive a recovery" })
        }
        const assignment = await AssetAssignment.findById(req.params.id)
        if (!assignment) return res.status(404).json({ success: false, message: "Assignment not found" })
        if (!(await guardOrgScope(req, res, assignment.organizationID))) return

        const fromStatus = action === 'waive' ? 'pending' : 'waived'
        const toStatus = action === 'waive' ? 'waived' : 'pending'
        if (assignment.recoveryStatus !== fromStatus) {
            return res.status(400).json({ success: false, message: `Recovery must be '${fromStatus}' to ${action} it — it is currently '${assignment.recoveryStatus}'` })
        }

        const relatedFFS = await FullFinalSettlement.find({
            employee: assignment.employeeID,
            status: { $in: ['Draft', 'On-Hold', 'Pending-Approval'] },
        })
        const lockedFFS = relatedFFS.find((f) =>
            f.status === 'Pending-Approval' && f.assetRecoveryAssignmentIDs?.some((id) => String(id) === String(assignment._id))
        )
        if (lockedFFS) {
            return res.status(409).json({ success: false, message: "This recovery is part of an F&F pending approval — hold or reject that settlement before changing this recovery" })
        }

        assignment.recoveryStatus = toStatus
        assignment.recoveryReason = reason || assignment.recoveryReason
        await assignment.save()

        await resyncEmployeeMutableFFS(assignment.employeeID)

        logAction(req, "UPDATE", "Asset", assignment.assetID, "Asset", { recoveryStatus: fromStatus }, { recoveryStatus: toStatus }, `Asset recovery ${action}d${reason ? ` — ${reason}` : ''}`)
        return res.status(200).json({ success: true, message: `Recovery ${action}d`, data: assignment })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** GET /assignments — paginated custody ledger across assets. */
export const HandleListAssetAssignments = async (req, res) => {
    try {
        const query = {}
        const orgIds = await resolveListOrgIds(req, req.query.organizationID)
        if (orgIds !== null) query.organizationID = { $in: orgIds.map(id => new mongoose.Types.ObjectId(id)) }
        if (req.query.employeeID) query.employeeID = req.query.employeeID
        if (req.query.status) query.status = { $in: String(req.query.status).split(',').map(s => s.trim()).filter(Boolean) }
        if (req.query.overdueOnly === 'true') {
            query.status = { $in: ['issued', 'acknowledged'] }
            query.expectedReturnAt = { $ne: null, $lt: new Date() }
        }
        if (req.query.departmentID) {
            const ids = await getDepartmentDescendantIds(req.query.departmentID)
            const employeeIds = (await Employee.find({ department: { $in: ids } }).select('_id').lean()).map(e => e._id)
            if (query.employeeID) query.$and = [...(query.$and || []), { employeeID: { $in: employeeIds } }]
            else query.employeeID = { $in: employeeIds }
        }

        const { page, limit, skip } = paginate(req.query)
        const [rows, total] = await Promise.all([
            AssetAssignment.find(query).sort({ issuedAt: -1 }).skip(skip).limit(limit)
                // Extra fields (organizationID/condition/status) let the ledger view act on a
                // row inline (Return/Transfer/Exchange) without a second per-row fetch — the
                // Asset Register + Assignments pages were merged into one screen 2026-09-11
                // specifically so acting on any row never requires navigating elsewhere first.
                .populate('assetID', 'assetCode name categoryCode organizationID condition status')
                .populate('employeeID', 'firstname lastname empCode')
                .lean(),
            AssetAssignment.countDocuments(query),
        ])

        return res.status(200).json({
            success: true,
            data: rows,
            meta: { pagination: { total, page, limit, pages: Math.ceil(total / limit) || 1 }, filters: req.query },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** GET /my — employee portal: assets currently held by req.EMid. */
export const HandleMyAssets = async (req, res) => {
    try {
        if (!requireEmployeeIdentity(req, res)) return
        const { page, limit, skip } = paginate(req.query, { defaultLimit: 20 })

        const query = { employeeID: req.EMid, status: { $in: ['issued', 'acknowledged'] } }
        const [rows, total] = await Promise.all([
            AssetAssignment.find(query).sort({ issuedAt: -1 }).skip(skip).limit(limit)
                .populate('assetID', 'assetCode name categoryCode make model serialNumber')
                .lean(),
            AssetAssignment.countDocuments(query),
        ])

        return res.status(200).json({
            success: true,
            data: rows,
            meta: { pagination: { total, page, limit, pages: Math.ceil(total / limit) || 1 } },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/** POST /my/:assignmentID/acknowledge — employee confirms receipt. */
export const HandleAcknowledgeAssignment = async (req, res) => {
    try {
        if (!requireEmployeeIdentity(req, res)) return
        const assignment = await AssetAssignment.findOne({ _id: req.params.assignmentID, employeeID: req.EMid })
        if (!assignment) return res.status(404).json({ success: false, message: "Assignment not found" })
        if (assignment.acknowledgedAt) return res.status(400).json({ success: false, message: "Already acknowledged" })
        // Bug fixed 2026-09-11: this had no status guard at all — acknowledging an assignment
        // that was already returned/transferred/exchanged away (status no longer 'issued')
        // silently reverted a CLOSED record's status back to 'acknowledged', corrupting history.
        if (assignment.status !== 'issued') {
            return res.status(400).json({ success: false, message: "This assignment is no longer open — it has already been returned, transferred or exchanged" })
        }

        assignment.acknowledgedAt = new Date()
        assignment.acknowledgementMethod = 'portal'
        assignment.status = 'acknowledged'
        await assignment.save()

        logAction(req, "UPDATE", "Asset", assignment.assetID, "AssetAssignment", {}, { acknowledgedAt: assignment.acknowledgedAt }, `Asset assignment acknowledged by employee`)
        return res.status(200).json({ success: true, message: "Receipt acknowledged", data: assignment })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}
