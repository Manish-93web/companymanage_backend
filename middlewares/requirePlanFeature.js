import { resolvePlanForOrg, planFeature } from '../utils/planDefaults.js';

// ─────────────────────────────────────────────────────────────────────────────
//  requirePlanFeature(featureKey) — gate a route by the tenant's Plan entitlement.
//  Drives the 3-SKU model (HRMS / Recruitment / both): a feature flag from
//  config/planRegistry.js (e.g. 'recruitmentEnabled') must be enabled on the org's
//  resolved (root) Plan, else 403 feature_disabled.
//
//  - Admin (super-admin) bypasses — they manage every tenant.
//  - Resolution errors fail-OPEN (next) to avoid hard lockouts, matching the
//    resolveTenantDb philosophy; the org-level toggle + UI gate still apply.
//  - Use AFTER an auth middleware that sets req.ORGID (VerifyHRorAdminToken).
// ─────────────────────────────────────────────────────────────────────────────
export const requirePlanFeature = (featureKey) => async (req, res, next) => {
    try {
        if (req.Role === 'Admin') return next();
        const orgId = req.ORGID;
        if (!orgId) return next();
        const plan = await resolvePlanForOrg(orgId);
        if (!planFeature(plan, featureKey)) {
            return res.status(403).json({
                success: false,
                code: 'feature_disabled',
                message: 'This module is not enabled on your subscription plan.',
            });
        }
        return next();
    } catch {
        return next(); // fail-open
    }
};

// Boolean helper for controllers (e.g. the hire-bridge checks hrmsEnabled directly).
export const orgHasFeature = async (orgId, featureKey) => {
    try {
        if (!orgId) return false;
        const plan = await resolvePlanForOrg(orgId);
        return planFeature(plan, featureKey);
    } catch {
        return false;
    }
};
