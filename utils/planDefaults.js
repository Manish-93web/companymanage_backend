import { Plan } from "../models/Plan.model.js";
import { Organization } from "../models/Organization.model.js";
import { memoryCache } from "./cache.js";
import { fetchAncestorOrganizationIds } from "./hierarchy.js";
import { FEATURE_REGISTRY, QUOTA_REGISTRY, GAUGE_QUOTAS } from "../config/planRegistry.js";

// ── Plan cache (by code) ──────────────────────────────────────────────────────
// Plans change rarely; cache the lean doc 30 min. Cleared on any plan write.
const planKey = (code) => `Plan:${code}`;

export const clearPlanCache = (code) => {
    if (code) memoryCache.delete(planKey(code));
    memoryCache.delete("Plan:__default__");
};

/** Fetch a plan by its code (lean, cached). Returns null if missing/inactive-unknown. */
export const getPlanByCode = async (code) => {
    if (!code) return null;
    const key = planKey(code);
    const cached = memoryCache.get(key);
    if (cached) return cached;
    const plan = await Plan.findOne({ code }).lean();
    if (plan) memoryCache.set(key, plan, 30);
    return plan;
};

/** The default plan a new org gets when none is specified (lean, cached). */
export const getDefaultPlan = async () => {
    const cached = memoryCache.get("Plan:__default__");
    if (cached) return cached;
    const plan = await Plan.findOne({ isDefault: true, isActive: true }).lean()
        || await Plan.findOne({ isActive: true }).sort({ order: 1 }).lean();
    if (plan) memoryCache.set("Plan:__default__", plan, 30);
    return plan;
};

/**
 * Resolve the ROOT (tenant-anchor) org for any org. The subscription Plan is a
 * TENANT-level entitlement held on the root org — child companies in a group
 * inherit it. Walks up the hierarchy to the nearest `isRootOrg`, falling back to
 * the topmost ancestor (then self). Cached lookups (Organization.getCachedById).
 */
export const resolveRootOrgForPlan = async (orgId) => {
    const org = await Organization.getCachedById(orgId);
    if (!org) return null;
    if (org.isRootOrg || !org.parentOrganization) return org;

    const ancestorIds = await fetchAncestorOrganizationIds(orgId); // nearest-parent first → root last
    for (const aid of ancestorIds) {
        const a = await Organization.getCachedById(aid);
        if (a?.isRootOrg) return a;
    }
    // No explicit root flag found — use the topmost ancestor, else self.
    const topId = ancestorIds[ancestorIds.length - 1];
    return (topId && await Organization.getCachedById(topId)) || org;
};

/**
 * Resolve the effective Plan for an organization. Plan/quotas/entitlements are
 * tenant-level, so this resolves the org's ROOT and uses the root's plan code —
 * a child company automatically inherits the head office's plan.
 */
export const resolvePlanForOrg = async (orgId) => {
    if (!orgId) return null;
    const rootOrg = await resolveRootOrgForPlan(orgId);
    return (await getPlanByCode(rootOrg?.plan)) || (await getDefaultPlan());
};

// Lean-safe accessors (Plan stored as Mongoose Maps → plain objects when lean)
export const planFeature = (plan, key) => !!(plan?.features?.[key]);
// Like planFeature, but for a `defaultOn` FEATURE_REGISTRY row — a capability that
// existed before any plan-gating did. A plan that has never defined this key (every
// plan seeded before the row was added) falls back to `fallback` (true) rather than
// the usual "absent key = false", so pre-existing plans/orgs aren't silently degraded.
// An explicit `false` written by an Admin (via the Plans UI) still disables it.
export const planFeatureDefault = (plan, key, fallback = true) => {
    const features = plan?.features;
    if (!features) return fallback;
    const has = Object.prototype.hasOwnProperty.call(features, key);
    return has ? !!features[key] : fallback;
};
export const planQuota = (plan, key) => {
    const v = plan?.quotas?.[key];
    return v === undefined ? null : v;   // missing → unlimited
};

// Set a possibly-dotted path (e.g. "featuresConfig.auditEnabled") on a plain object.
const setPath = (obj, path, value) => {
    const parts = path.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
        cur[parts[i]] = cur[parts[i]] || {};
        cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = value;
};

/**
 * buildOrgDefaultsFromPlan — DRY helper used by every org-create entry point.
 * Maps a plan's feature flags + gauge quotas onto Organization fields. Caller
 * spreads the result FIRST so explicit body/sheet values still override.
 *
 * @param {String} planCode  Organization.plan code (falls back to the default plan)
 * @returns {Promise<Object>} partial Organization fields
 */
export const buildOrgDefaultsFromPlan = async (planCode) => {
    const plan = (planCode && await getPlanByCode(planCode)) || await getDefaultPlan();
    if (!plan) return {};

    const defaults = { plan: plan.code, suspensionPolicy: plan.suspensionPolicy || 'BlockAll' };

    // Feature flags → their real Organization homes
    for (const f of FEATURE_REGISTRY) {
        if (!f.orgField) continue;               // channel-only flags have no org toggle
        const value = f.defaultOn ? planFeatureDefault(plan, f.key, true) : planFeature(plan, f.key);
        setPath(defaults, f.orgField, value);
    }

    // Gauge quotas → org limit fields (null = unlimited)
    for (const q of GAUGE_QUOTAS) {
        if (!q.orgField) continue;
        defaults[q.orgField] = planQuota(plan, q.key);
    }

    // Trial window (only when the plan defines a trial length; explicit trialEndsAt still wins)
    if (plan.trialDays && plan.trialDays > 0) {
        const end = new Date();
        end.setDate(end.getDate() + plan.trialDays);
        defaults.trialEndsAt = end;
    }

    return defaults;
};

/**
 * Seeds the four default plans if the catalog is empty. Idempotent (insert-only).
 * Codes equal the old ORG_PLAN values so existing org.plan strings keep resolving.
 */
export const seedDefaultPlans = async () => {
    const seeds = [
        { code: 'Trial', name: 'Trial', order: 0, isDefault: true, trialDays: 14, suspensionPolicy: 'BlockAll',
          features: { whatsappEnabled: false, emailEnabled: true, smsEnabled: false, visitTrackingEnabled: false, shiftsEnabled: false, auditEnabled: true, dedicatedDbEnabled: false, hrmsEnabled: true, recruitmentEnabled: true, liveTrackingModuleEnabled: true },
          quotas:   { whatsappPerMonth: 100, emailPerMonth: 500, smsPerMonth: 0, storageMB: 100, maxEmployees: 25, maxGroupCompanies: 1, maxHierarchyDepth: 1 } },
        { code: 'Starter', name: 'Starter', order: 1, trialDays: 0, suspensionPolicy: 'BlockAll',
          features: { whatsappEnabled: false, emailEnabled: true, smsEnabled: false, visitTrackingEnabled: false, shiftsEnabled: true, auditEnabled: true, dedicatedDbEnabled: false, hrmsEnabled: true, recruitmentEnabled: false, liveTrackingModuleEnabled: true },
          quotas:   { whatsappPerMonth: 1000, emailPerMonth: 5000, smsPerMonth: 0, storageMB: 1024, maxEmployees: 100, maxGroupCompanies: 1, maxHierarchyDepth: 2 } },
        { code: 'Pro', name: 'Pro', order: 2, trialDays: 0, suspensionPolicy: 'BlockHRAdmin',
          features: { whatsappEnabled: true, emailEnabled: true, smsEnabled: true, visitTrackingEnabled: true, shiftsEnabled: true, auditEnabled: true, dedicatedDbEnabled: false, hrmsEnabled: true, recruitmentEnabled: true, liveTrackingModuleEnabled: true },
          quotas:   { whatsappPerMonth: 10000, emailPerMonth: 50000, smsPerMonth: 2000, storageMB: 10240, maxEmployees: 500, maxGroupCompanies: 5, maxHierarchyDepth: 4 } },
        { code: 'Enterprise', name: 'Enterprise', order: 3, trialDays: 0, suspensionPolicy: 'WarnOnly',
          features: { whatsappEnabled: true, emailEnabled: true, smsEnabled: true, visitTrackingEnabled: true, shiftsEnabled: true, auditEnabled: true, dedicatedDbEnabled: true, hrmsEnabled: true, recruitmentEnabled: true, liveTrackingModuleEnabled: true },
          quotas:   { whatsappPerMonth: null, emailPerMonth: null, smsPerMonth: null, storageMB: null, maxEmployees: null, maxGroupCompanies: null, maxHierarchyDepth: null } },
    ];
    try {
        for (const seed of seeds) {
            await Plan.updateOne({ code: seed.code }, { $setOnInsert: seed }, { upsert: true });
        }
    } catch (err) {
        console.error("seedDefaultPlans error:", err.message);
    }
};
