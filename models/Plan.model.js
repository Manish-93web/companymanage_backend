import mongoose from "mongoose";
import { Schema } from "mongoose";
import { ORG_SUSPENSION_POLICY } from "../config/enums.js";

/**
 * Plan — a dynamic, admin-managed subscription tier (replaces the old hardcoded
 * ORG_PLAN enum + ProvisioningTemplate). A Plan is BOTH the subscription catalog
 * entry AND the provisioning template: it declares which features an org gets,
 * the quotas it's allowed (metered channels + gauge limits), and the onboard
 * defaults (trial length, suspension policy).
 *
 * `features` and `quotas` are Mongoose Maps keyed by config/planRegistry.js keys,
 * so new flags/quotas are added by editing the registry alone — no schema change.
 *
 *  - features:  Map<featureKey, Boolean>          (e.g. whatsappEnabled → true)
 *  - quotas:    Map<quotaKey, Number|null>        (null = unlimited; e.g. whatsappPerMonth → 1000)
 *
 * `code` is the stable identifier stored on Organization.plan (kept equal to the
 * display name for the seeded tiers so existing org.plan values keep resolving).
 */
const PlanSchema = new Schema({
    code: {
        type: String,
        required: true,
        unique: true,
        trim: true
    },
    name: {
        type: String,
        required: true,
        trim: true
    },
    description: { type: String, default: "" },

    // Display order in the catalog / Plans editor
    order: { type: Number, default: 0 },

    // Inactive plans are hidden from the subscription dropdown and never auto-assigned,
    // but existing orgs already on them keep working.
    isActive: { type: Boolean, default: true },

    // Exactly one plan should be the default — assigned to a new org when no plan
    // is specified at create time. Enforced in the controller (not the schema).
    isDefault: { type: Boolean, default: false },

    // Registry-keyed dynamic config
    features: { type: Map, of: Boolean, default: {} },
    quotas:   { type: Map, of: Schema.Types.Mixed, default: {} }, // Number | null (null = unlimited)

    // Onboard / subscription defaults
    suspensionPolicy: {
        type: String,
        enum: ORG_SUSPENSION_POLICY,
        default: 'BlockAll'
    },
    trialDays: { type: Number, default: 0, min: 0 },

    notes: { type: String, default: "" }
}, { timestamps: true });

export const Plan = mongoose.model("Plan", PlanSchema);
