// ─────────────────────────────────────────────────────────────────────────────
//  Tenant request context  —  AsyncLocalStorage holding the active tenant DB conn
// ─────────────────────────────────────────────────────────────────────────────
//  Strategy A (single process, per-request DB switch): one backend serves every
//  tenant. The resolveTenantDb middleware reads X-Tenant-Code, picks the tenant's
//  Mongoose connection, and runs the rest of the request inside als.run(conn).
//  Model proxies (utils/modelRegistry.js) read this store at call time to decide
//  which connection to use. No store → default connection (control plane / shared).
// ─────────────────────────────────────────────────────────────────────────────
import { AsyncLocalStorage } from 'node:async_hooks'

const als = new AsyncLocalStorage()

/** Run `fn` with `conn` as the active tenant connection for everything it spawns. */
export const runWithTenant = (conn, fn, tenantCode) => als.run({ conn, tenantCode }, fn)

/** The active tenant connection for the current request, or null (= default conn). */
export const getTenantConn = () => als.getStore()?.conn || null

/** The X-Tenant-Code for the current request, or null (= control plane / shared). */
export const getTenantCode = () => als.getStore()?.tenantCode || null

/**
 * A stable, filesystem/blob-safe namespace for the current request's tenant.
 * Dedicated-DB tenants → their database name; control-plane / shared → "shared".
 * Used to isolate uploaded files per tenant inside the shared blob container.
 */
export const getTenantPrefix = () => {
    const name = getTenantConn()?.name || "shared"
    return String(name).replace(/[^a-zA-Z0-9._-]/g, "_")
}
