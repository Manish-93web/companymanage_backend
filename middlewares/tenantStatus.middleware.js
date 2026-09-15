import jwt from "jsonwebtoken";
import { Organization } from "../models/Organization.model.js";
import { memoryCache } from "../utils/cache.js";
import { fetchAncestorOrganizationIds } from "../utils/hierarchy.js";

/**
 * Resolves the root org for a given orgId.
 * Walks up the hierarchy to find the org where isRootOrg === true.
 * Falls back to the given orgId itself if no root is found.
 */
const resolveRootOrg = async (orgId) => {
    // Use getCachedById to avoid repeated DB hits on every request
    const org = await Organization.getCachedById(orgId);
    if (!org) return null;
    if (org.isRootOrg) return org;

    const ancestorIds = await fetchAncestorOrganizationIds(orgId);
    for (const ancestorId of ancestorIds) {
        const ancestor = await Organization.getCachedById(ancestorId);
        if (ancestor && ancestor.isRootOrg) return ancestor;
    }
    return org;
};

/**
 * Checks whether the org's trial or subscription has expired and auto-updates status.
 * Returns the effective status after the check.
 */
const resolveEffectiveStatus = async (org) => {
    const now = new Date();

    // Trial expiry check
    if (org.status === 'Trial' && org.trialEndsAt && now > new Date(org.trialEndsAt)) {
        await Organization.findByIdAndUpdate(org._id, { status: 'Expired' });
        memoryCache.delete(`Organization:${org._id.toString()}`);
        return 'Expired';
    }

    // Active subscription expiry check
    if (org.status === 'Active' && org.subscriptionExpiresAt && now > new Date(org.subscriptionExpiresAt)) {
        await Organization.findByIdAndUpdate(org._id, { status: 'Expired' });
        memoryCache.delete(`Organization:${org._id.toString()}`);
        return 'Expired';
    }

    return org.status;
};

/**
 * checkTenantActive middleware
 *
 * Enforces org status based on the org's suspensionPolicy:
 *   BlockAll     → 403 for ALL roles when Suspended/Expired
 *   BlockHRAdmin → 403 for Admin/HR roles only; employees pass through
 *   WarnOnly     → all pass but res.locals.orgWarning is set (controller can attach it to response)
 *
 * Attach to any protected route group:
 *   router.use(VerifyHRToken, checkTenantActive)
 */
export const checkTenantActive = async (req, res, next) => {
    try {
        const orgId = req.ORGID;

        // Admin token has no ORGID — skip tenant check for super-admin
        if (!orgId) return next();

        const rootOrg = await resolveRootOrg(orgId);
        if (!rootOrg) return next(); // org not found — let downstream handle it

        const effectiveStatus = await resolveEffectiveStatus(rootOrg);
        const policy = rootOrg.suspensionPolicy || 'BlockAll';

        if (effectiveStatus === 'Active' || effectiveStatus === 'Trial') return next();

        // Status is Suspended or Expired — apply policy
        if (policy === 'WarnOnly') {
            res.locals.orgWarning = true;
            res.locals.orgWarningMessage =
                effectiveStatus === 'Expired'
                    ? "Your organization's subscription has expired. Please renew to continue using all features."
                    : "Your organization account is currently suspended. Please contact support.";
            return next();
        }

        if (policy === 'BlockHRAdmin') {
            const isHROrAdmin = req.HRid || req.AdminId;
            if (isHROrAdmin) {
                return res.status(403).json({
                    success: false,
                    code: effectiveStatus === 'Expired' ? 'ORG_EXPIRED' : 'ORG_SUSPENDED',
                    message:
                        effectiveStatus === 'Expired'
                            ? "Organization subscription expired. HR and Admin access is restricted."
                            : "Organization is suspended. HR and Admin access is restricted."
                });
            }
            // Employees pass through with a warning
            res.locals.orgWarning = true;
            res.locals.orgWarningMessage =
                effectiveStatus === 'Expired'
                    ? "Your organization's subscription has expired."
                    : "Your organization is currently suspended.";
            return next();
        }

        // Default: BlockAll
        return res.status(403).json({
            success: false,
            code: effectiveStatus === 'Expired' ? 'ORG_EXPIRED' : 'ORG_SUSPENDED',
            message:
                effectiveStatus === 'Expired'
                    ? "Your organization's subscription has expired. Please contact your administrator."
                    : "Your organization account has been suspended. Please contact support."
        });

    } catch (error) {
        return res.status(500).json({ success: false, message: "Tenant status check failed.", error: error.message });
    }
};

/**
 * globalTenantGuard
 *
 * App-level variant of checkTenantActive. Mount ONCE in index.js after the auth
 * routers and before the data routers — it self-extracts ORGID from the JWT, so it
 * does not depend on each router's own VerifyXToken having run yet.
 *
 *   - No token / invalid token  → next() (the route's own auth middleware will reject)
 *   - Admin token (no ORGID)    → next() (Digital BrandAI super-admin always passes)
 *   - Org-scoped token          → enforce root org status per suspensionPolicy
 *
 * Keeps login/refresh (mounted above it) and Admin operations unaffected.
 */
export const globalTenantGuard = async (req, res, next) => {
    try {
        const authHeader = req.headers.authorization;
        const token = (authHeader && authHeader.startsWith('Bearer '))
            ? authHeader.substring(7)
            : (req.cookies?.AdminToken || req.cookies?.HRtoken || req.cookies?.EMtoken);

        if (!token) return next(); // unauthenticated — let the route's auth handle it

        let decoded;
        try {
            decoded = jwt.verify(token, process.env.JWT_SECRET);
        } catch {
            return next(); // invalid/expired — route auth will return the proper 401
        }

        // Admin (no org scope) bypasses tenant status entirely
        if (decoded.AdminId || !decoded.ORGID) return next();

        const rootOrg = await resolveRootOrg(decoded.ORGID);
        if (!rootOrg) return next();

        const effectiveStatus = await resolveEffectiveStatus(rootOrg);
        if (effectiveStatus === 'Active' || effectiveStatus === 'Trial') return next();

        const policy = rootOrg.suspensionPolicy || 'BlockAll';
        const isHR = !!decoded.HRid;

        if (policy === 'WarnOnly') {
            res.locals.orgWarning = true;
            res.locals.orgWarningMessage =
                effectiveStatus === 'Expired'
                    ? "Your organization's subscription has expired. Please renew to continue using all features."
                    : "Your organization account is currently suspended. Please contact support.";
            return next();
        }

        if (policy === 'BlockHRAdmin') {
            if (isHR) {
                return res.status(403).json({
                    success: false,
                    code: effectiveStatus === 'Expired' ? 'ORG_EXPIRED' : 'ORG_SUSPENDED',
                    message: effectiveStatus === 'Expired'
                        ? "Organization subscription expired. HR and Admin access is restricted."
                        : "Organization is suspended. HR and Admin access is restricted."
                });
            }
            // Employees pass through with a warning
            res.locals.orgWarning = true;
            res.locals.orgWarningMessage =
                effectiveStatus === 'Expired'
                    ? "Your organization's subscription has expired."
                    : "Your organization is currently suspended.";
            return next();
        }

        // Default: BlockAll
        return res.status(403).json({
            success: false,
            code: effectiveStatus === 'Expired' ? 'ORG_EXPIRED' : 'ORG_SUSPENDED',
            message: effectiveStatus === 'Expired'
                ? "Your organization's subscription has expired. Please contact your administrator."
                : "Your organization account has been suspended. Please contact support."
        });
    } catch (error) {
        // Never hard-fail the whole app on a guard error — let the request through to its own auth.
        return next();
    }
};
