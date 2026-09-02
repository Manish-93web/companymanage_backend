import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose'

// Cross-cutting dynamic-enum store. Anywhere we'd otherwise hardcode an enum
// (reason categories, units, operators, exit reasons) we instead create entries
// in this collection scoped by `domain`.
//
// `domain` is a free-form string (e.g. "leave.adjustment.reason"). Admins can
// register new domains over time without code change — feature controllers ask
// for whatever domain they need.

const LookupSchema = new Schema({
    domain: { type: String, required: true, trim: true, index: true },
    code: { type: String, required: true, trim: true },
    label: { type: String, required: true, trim: true },
    isSystemSeed: { type: Boolean, default: false },
    isActive: { type: Boolean, default: true },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        default: null
    },
    sortOrder: { type: Number, default: 0 },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} }
}, { timestamps: true })

LookupSchema.index({ domain: 1, organizationID: 1, code: 1 }, { unique: true })
LookupSchema.index({ domain: 1, organizationID: 1, isActive: 1 })

export const Lookup = tenantModel("Lookup", LookupSchema)
