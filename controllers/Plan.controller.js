import { Plan } from "../models/Plan.model.js";
import { Organization } from "../models/Organization.model.js";
import { clearPlanCache } from "../utils/planDefaults.js";
import { getUsage } from "../utils/quota.js";
import { ORG_SUSPENSION_POLICY } from "../config/enums.js";
import { FEATURE_REGISTRY, QUOTA_REGISTRY, FEATURE_KEYS, QUOTA_KEYS } from "../config/planRegistry.js";

// kebab/upper slug from a free-text name → stable plan code
const slugify = (s) => String(s || "").trim().replace(/\s+/g, "-").replace(/[^A-Za-z0-9-]/g, "");

// Keep only registry-known keys; coerce to the right type.
const sanitizeFeatures = (input = {}) => {
    const out = {};
    for (const k of FEATURE_KEYS) out[k] = !!input[k];
    return out;
};
const sanitizeQuotas = (input = {}) => {
    const out = {};
    for (const k of QUOTA_KEYS) {
        const v = input[k];
        if (v === null || v === "" || v === undefined) { out[k] = null; continue; }   // null = unlimited
        const n = Number(v);
        out[k] = (isNaN(n) || n < 0) ? null : n;
    }
    return out;
};

/** GET /plan/registry — feature + quota dimensions the editor renders dynamically. */
export const HandleGetPlanRegistry = async (req, res) => {
    return res.status(200).json({ success: true, data: { features: FEATURE_REGISTRY, quotas: QUOTA_REGISTRY } });
};

/** GET /plan — all plans (ordered). */
export const HandleGetPlans = async (req, res) => {
    try {
        const plans = await Plan.find().sort({ order: 1, createdAt: 1 }).lean();
        return res.status(200).json({ success: true, data: plans });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

/** POST /plan — create a new plan. */
export const HandleCreatePlan = async (req, res) => {
    try {
        const { name, code, description, order, isActive, isDefault, features, quotas, suspensionPolicy, trialDays, notes } = req.body;
        if (!name || !String(name).trim()) {
            return res.status(400).json({ success: false, message: "Plan name is required" });
        }
        const resolvedCode = slugify(code || name);
        if (!resolvedCode) return res.status(400).json({ success: false, message: "Could not derive a valid plan code from the name" });

        const exists = await Plan.findOne({ code: resolvedCode });
        if (exists) return res.status(400).json({ success: false, message: `A plan with code '${resolvedCode}' already exists` });

        if (suspensionPolicy && !ORG_SUSPENSION_POLICY.includes(suspensionPolicy)) {
            return res.status(400).json({ success: false, message: `Invalid suspensionPolicy. Allowed: ${ORG_SUSPENSION_POLICY.join(", ")}` });
        }

        // Only one default plan — clear the flag elsewhere if this one claims it.
        if (isDefault === true) await Plan.updateMany({ isDefault: true }, { $set: { isDefault: false } });

        const plan = await Plan.create({
            code: resolvedCode,
            name: String(name).trim(),
            description: description || "",
            order: Number(order) || 0,
            isActive: isActive !== false,
            isDefault: isDefault === true,
            features: sanitizeFeatures(features),
            quotas: sanitizeQuotas(quotas),
            suspensionPolicy: suspensionPolicy || "BlockAll",
            trialDays: Number(trialDays) || 0,
            notes: notes || ""
        });
        clearPlanCache(resolvedCode);
        return res.status(201).json({ success: true, message: `Plan '${plan.name}' created`, data: plan });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

/** PATCH /plan/:id — update a plan (code is immutable to keep org.plan refs stable). */
export const HandleUpdatePlan = async (req, res) => {
    try {
        const { id } = req.params;
        const plan = await Plan.findById(id);
        if (!plan) return res.status(404).json({ success: false, message: "Plan not found" });

        const { name, description, order, isActive, isDefault, features, quotas, suspensionPolicy, trialDays, notes } = req.body;

        if (suspensionPolicy !== undefined) {
            if (!ORG_SUSPENSION_POLICY.includes(suspensionPolicy)) {
                return res.status(400).json({ success: false, message: `Invalid suspensionPolicy. Allowed: ${ORG_SUSPENSION_POLICY.join(", ")}` });
            }
            plan.suspensionPolicy = suspensionPolicy;
        }
        if (name !== undefined) plan.name = String(name).trim() || plan.name;
        if (description !== undefined) plan.description = description;
        if (order !== undefined) plan.order = Number(order) || 0;
        if (isActive !== undefined) plan.isActive = !!isActive;
        if (features !== undefined) plan.features = sanitizeFeatures(features);
        if (quotas !== undefined) plan.quotas = sanitizeQuotas(quotas);
        if (trialDays !== undefined) plan.trialDays = Number(trialDays) || 0;
        if (notes !== undefined) plan.notes = notes;

        if (isDefault === true) {
            await Plan.updateMany({ _id: { $ne: plan._id }, isDefault: true }, { $set: { isDefault: false } });
            plan.isDefault = true;
        } else if (isDefault === false) {
            plan.isDefault = false;
        }

        await plan.save();
        clearPlanCache(plan.code);
        return res.status(200).json({ success: true, message: `Plan '${plan.name}' updated`, data: plan });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

/** DELETE /plan/:id — only when no org is on it (and it isn't the last/default plan). */
export const HandleDeletePlan = async (req, res) => {
    try {
        const { id } = req.params;
        const plan = await Plan.findById(id);
        if (!plan) return res.status(404).json({ success: false, message: "Plan not found" });

        const inUse = await Organization.countDocuments({ plan: plan.code });
        if (inUse > 0) {
            return res.status(409).json({ success: false, message: `Cannot delete: ${inUse} organization(s) are on the '${plan.name}' plan. Move them to another plan first.` });
        }
        if (plan.isDefault) {
            return res.status(409).json({ success: false, message: "Cannot delete the default plan. Mark another plan as default first." });
        }

        await Plan.deleteOne({ _id: id });
        clearPlanCache(plan.code);
        return res.status(200).json({ success: true, message: `Plan '${plan.name}' deleted` });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

/** GET /plan/usage/:organizationID — current-month metered usage for an org (display). */
export const HandleGetOrgUsage = async (req, res) => {
    try {
        const { organizationID } = req.params;
        const usage = await getUsage(organizationID);
        return res.status(200).json({ success: true, data: usage });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};
