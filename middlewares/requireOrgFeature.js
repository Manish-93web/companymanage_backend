import { Organization } from '../models/Organization.model.js';
import { FEATURE_REGISTRY } from '../config/planRegistry.js';
import { getModuleToggle } from '../utils/orgFeatureToggles.js';

// ─────────────────────────────────────────────────────────────────────────────
//  requireOrgFeature(toggleKey) — gate a route by the tenant's OWN per-org toggle
//  (e.g. 'shiftsEnabled', 'visitTrackingEnabled' — the bare FEATURE_REGISTRY `key`,
//  not a dotted path), as opposed to requirePlanFeature() which checks the
//  SUBSCRIPTION PLAN. A module can be plan-entitled yet still off for this
//  specific org. This is the API-side twin of the org-toggle gate that already
//  drives sidebar visibility — see FEATURE_REGISTRY in config/planRegistry.js;
//  keep both in sync.
//
//  Reads go through getModuleToggle() (utils/orgFeatureToggles.js): the org's
//  featuresConfig.moduleToggles bucket wins if set, otherwise falls back to the
//  registry row's `legacyOrgField` (pre-migration tenants not yet re-saved).
//
//  - Admin (super-admin) bypasses — they manage every tenant.
//  - Resolution errors fail-OPEN (next) to avoid hard lockouts, matching
//    requirePlanFeature's philosophy.
//  - Use AFTER an auth middleware that sets req.ORGID.
// ─────────────────────────────────────────────────────────────────────────────
export const requireOrgFeature = (toggleKey) => async (req, res, next) => {
    try {
        if (req.Role === 'Admin') return next();
        const orgId = req.ORGID;
        if (!orgId) return next();
        const feat = FEATURE_REGISTRY.find(f => f.key === toggleKey);
        const legacyPath = feat?.legacyOrgField;
        const selectPaths = ['featuresConfig.moduleToggles', legacyPath].filter(Boolean).join(' ');
        const org = await Organization.findById(orgId).select(selectPaths).lean();
        const isOn = getModuleToggle(org, toggleKey, { legacyPath, defaultOn: feat?.defaultOn });
        if (!isOn) {
            return res.status(403).json({
                success: false,
                code: 'module_disabled',
                message: 'This module is turned off for your organization.',
            });
        }
        return next();
    } catch {
        return next(); // fail-open
    }
};
