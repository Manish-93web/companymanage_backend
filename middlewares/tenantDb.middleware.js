// ─────────────────────────────────────────────────────────────────────────────
//  resolveTenantDb  —  per-request tenant database switch (Strategy A)
// ─────────────────────────────────────────────────────────────────────────────
//  Reads X-Tenant-Code. If it maps to a provisioned dedicated tenant, runs the rest
//  of the request inside that tenant's DB connection (via AsyncLocalStorage). No /
//  unknown code → default connection (control plane = pooled/shared tenants), i.e.
//  today's behaviour is unchanged for everyone who isn't a dedicated tenant.
//
//  Mount EARLY (before routes) so every model call downstream resolves correctly.
// ─────────────────────────────────────────────────────────────────────────────
import { TenantRegistry } from "../models/TenantRegistry.model.js"
import { getTenantConnByDbName } from "../utils/tenantConnections.js"
import { runWithTenant } from "../utils/tenantContext.js"

const TTL_MS = 15000
const cache = new Map() // CODE → { reg, at }

const getRegistry = async (code) => {
    const hit = cache.get(code)
    if (hit && Date.now() - hit.at < TTL_MS) return hit.reg
    const reg = await TenantRegistry.findOne(
        { tenantCode: code },
        { tenantCode: 1, dbName: 1, clusterUri: 1, isolation: 1, status: 1 }
    ).lean()
    cache.set(code, { reg, at: Date.now() })
    return reg
}

export const resolveTenantDb = async (req, res, next) => {
    const code = (req.headers["x-tenant-code"] || "").toString().toUpperCase().trim()
    if (!code) return next() // control plane / shared — default connection

    try {
        const reg = await getRegistry(code)
        // Route to any provisioned, non-suspended dedicated tenant (its DB exists).
        if (reg && reg.isolation === "dedicated" && reg.status !== "suspended") {
            const conn = getTenantConnByDbName(reg.dbName, reg.clusterUri)
            if (conn) return runWithTenant(conn, () => next(), code)
        }
    } catch {
        // Never hard-fail on resolution — fall through to control plane.
    }
    return next()
}
