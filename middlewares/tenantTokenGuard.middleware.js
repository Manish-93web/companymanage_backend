// ─────────────────────────────────────────────────────────────────────────────
//  tenantTokenGuard  —  fail loudly on a tenant/token mismatch
// ─────────────────────────────────────────────────────────────────────────────
//  Dedicated-DB tenants route every request by the X-Tenant-Code header
//  (resolveTenantDb). The JWT is now minted with the tenantCode it was issued for
//  (see utils/generatejwttokenandsetcookies.js). If a client — especially the mobile
//  app — ever sends the wrong header or forgets it, the request would otherwise run
//  against the WRONG database and silently return empty/not-found with no error.
//
//  This guard closes that footgun: when the bearer token carries a `tenantCode`, the
//  X-Tenant-Code header MUST match it, else 401. Tokens WITHOUT a tenantCode
//  (control-plane / pooled tenants, and any legacy token issued before this change)
//  are unaffected — nothing is enforced for them, so this is backward-compatible.
//
//  Mount app-wide, right after resolveTenantDb. It only inspects the Authorization
//  bearer token; unauthenticated / cookie-only / multi-token requests fall through
//  and are handled by the route's own auth middleware.
// ─────────────────────────────────────────────────────────────────────────────
import jwt from "jsonwebtoken";

export const tenantTokenGuard = (req, res, next) => {
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith("Bearer ")) return next();

    let decoded;
    try {
        decoded = jwt.verify(auth.slice(7), process.env.JWT_SECRET);
    } catch {
        // Malformed/expired token, or a multi-session JSON header — let the route's
        // own auth middleware produce the real 401. Don't double-handle here.
        return next();
    }

    const tokenTenant = decoded?.tenantCode;
    if (!tokenTenant) return next(); // control-plane / legacy token → no enforcement

    const headerTenant = (req.headers["x-tenant-code"] || "").toString().toUpperCase().trim();
    if (headerTenant !== tokenTenant) {
        return res.status(401).json({
            success: false,
            tenantMismatch: true,
            message:
                "Session tenant mismatch — your X-Tenant-Code header does not match your login. " +
                "Re-send the correct company code, or sign in again.",
        });
    }
    return next();
};
