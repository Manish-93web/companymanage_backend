import mongoose from 'mongoose'
import { Schema } from 'mongoose'
import { tenantModel } from '../utils/modelRegistry.js'

/**
 * Asset.model.js — the company asset register, one row per physical thing.
 * Docs/ASSETS_HELPDESK_MODULE_PLAN.md §A2.
 *
 * `currentBookValue` is deliberately NOT a field here — it is computed on every read from
 * purchaseCost/purchaseDate/the category's depreciationYears (A4.2). A stored value goes stale
 * the day after it's written and quietly disagrees with itself across reports.
 *
 * `assignedTo`/`currentAssignmentID` are denormalised mirrors of the open row in
 * AssetAssignment (a separate collection — see that model's own header for why custody is not
 * an embedded array). They are written INSIDE the same operation as the assignment transition
 * in Asset.controller.js — verify them after every assign/return/transfer, not just on a clean
 * path (§10 item 2 of the module plan).
 */
const AttachmentSchema = new Schema({
    fileUrl: { type: String, required: true },
    fileName: { type: String, default: "" },
    kind: { type: String, enum: ['invoice', 'photo', 'warranty_card', 'other'], default: 'other' },
    uploadedAt: { type: Date, default: Date.now },
    uploadedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
}, { _id: false })

const AssetSchema = new Schema({
    assetCode: { type: String, required: true, trim: true },
    organizationID: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true, index: true },

    // Lookup domain 'asset.category', NOT a schema enum — an org renames/adds categories
    // without a code change (feedback_no_hardcoding). depreciationYears/isRecoverableAtExit
    // default FROM the category's Lookup.metadata at creation, then live on the asset itself
    // (a category's default changing later must not retroactively reclassify existing assets).
    categoryCode: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true },
    make: { type: String, default: "" },
    model: { type: String, default: "" },
    serialNumber: { type: String, default: "" },
    imei: { type: String, default: "" },
    // Deliberately unstructured — RAM/CPU/size vary by category, a fixed schema here would
    // force every category into IT-asset shape.
    specs: { type: mongoose.Schema.Types.Mixed, default: {} },

    purchaseDate: { type: Date, default: null },
    purchaseCost: { type: Number, default: null, min: 0 },
    vendorName: { type: String, default: "" },
    invoiceNumber: { type: String, default: "" },
    warrantyExpiryDate: { type: Date, default: null },
    depreciationYears: { type: Number, default: null, min: 1 },

    status: {
        type: String,
        enum: ['in_stock', 'assigned', 'under_repair', 'retired', 'lost', 'disposed'],
        default: 'in_stock',
        index: true,
    },
    // Lookup domain 'asset.condition' (e.g. New/Good/Fair/Poor) — a display/grouping field,
    // not a state machine input, so a Lookup rather than an enum.
    condition: { type: String, default: "" },
    locationNote: { type: String, default: "" },

    assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", default: null },
    currentAssignmentID: { type: mongoose.Schema.Types.ObjectId, ref: "AssetAssignment", default: null },
    isRecoverableAtExit: { type: Boolean, default: true },

    attachments: { type: [AttachmentSchema], default: [] },
    notes: { type: String, default: "" },

    retiredAt: { type: Date, default: null },
    retiredReason: { type: String, default: "" },
}, { timestamps: true })

AssetSchema.index({ organizationID: 1, status: 1, categoryCode: 1 })
AssetSchema.index({ organizationID: 1, assignedTo: 1, status: 1 })
AssetSchema.index({ organizationID: 1, warrantyExpiryDate: 1 })
AssetSchema.index({ assetCode: 1, organizationID: 1 }, { unique: true })
AssetSchema.index({ organizationID: 1, serialNumber: 1 }, { sparse: true })

/**
 * Straight-line book value — the ONLY depreciation method this module implements (module plan
 * §A4.2/§12 open decision #2). Explicitly an internal management figure, not a Companies-Act
 * depreciation schedule. Returns `{ value: null, reason }` (never `0`) when the inputs needed to
 * compute it are missing — a missing purchaseCost is not the same fact as a fully depreciated
 * asset, and reports must be able to tell the two apart.
 */
export const computeCurrentBookValue = (asset, now = new Date()) => {
    if (asset.purchaseCost == null) return { value: null, reason: 'purchaseCost not recorded' }
    if (!asset.purchaseDate) return { value: null, reason: 'purchaseDate not recorded' }
    if (!asset.depreciationYears) return { value: asset.purchaseCost, reason: 'no depreciationYears configured — showing purchase cost' }

    const yearsHeld = (now.getTime() - new Date(asset.purchaseDate).getTime()) / (365.25 * 24 * 3600000)
    const fraction = Math.max(0, 1 - yearsHeld / asset.depreciationYears)
    return { value: Math.round(asset.purchaseCost * fraction * 100) / 100, reason: null }
}

export const Asset = tenantModel("Asset", AssetSchema)
