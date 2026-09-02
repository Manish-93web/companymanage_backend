// ─────────────────────────────────────────────────────────────────────────────
//  withTenantAcrossUpload  —  preserve the tenant DB context across multer
// ─────────────────────────────────────────────────────────────────────────────
//  Dedicated-tenant requests run inside an AsyncLocalStorage context (see
//  utils/tenantContext.js) so that tenantModel proxies resolve to the tenant's DB.
//  multer consumes the raw request STREAM to parse multipart/form-data, and the
//  tenant context is NOT reliably preserved across that stream boundary — so a
//  handler running AFTER multer would resolve models on the DEFAULT (control-plane)
//  connection and fail to find tenant data ("… not found").
//
//  This wrapper captures the active tenant connection BEFORE multer (while the
//  context is still intact) and re-enters it AFTER multer finishes, so the route
//  handler resolves models on the correct tenant DB.
//
//  Safe for control-plane / shared requests: when there is no tenant context the
//  wrapper is a pass-through (no behaviour change).
//
//  Usage:  router.post('/x', auth, withTenantAcrossUpload(upload.single('file')), Handler)
// ─────────────────────────────────────────────────────────────────────────────
import { getTenantConn, runWithTenant } from "../utils/tenantContext.js";

export const withTenantAcrossUpload = (uploadMw) => (req, res, next) => {
    const conn = getTenantConn(); // captured while the tenant context is still active
    if (!conn) return uploadMw(req, res, next); // control plane / shared — nothing to preserve
    uploadMw(req, res, (err) => {
        if (err) return next(err);
        runWithTenant(conn, () => next());
    });
};
