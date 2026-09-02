// ─────────────────────────────────────────────────────────────────────────────
//  Tenant connection cache  —  one Mongoose connection per dedicated tenant DB
// ─────────────────────────────────────────────────────────────────────────────
//  Strategy A: the single backend keeps the control-plane DB on the default
//  connection and opens an additional connection per dedicated tenant DB on demand.
//  Same cluster → connection.useDb() (shares the existing pool — cheap). Different
//  cluster (rare; tenant.clusterUri set) → a dedicated createConnection.
//
//  On first open, ALL tenant schemas are registered on the connection so that
//  cross-model populate() works inside that tenant DB.
// ─────────────────────────────────────────────────────────────────────────────
import mongoose from 'mongoose'
import { getAllTenantSchemas } from './modelRegistry.js'
import { withDbName } from './tenantOrchestrator.js'

const byDb = new Map() // dbName → connection

const registerAllSchemas = (conn) => {
    for (const [name, schema] of getAllTenantSchemas()) {
        if (!conn.models[name]) conn.model(name, schema)
    }
}

/**
 * Get (or open + cache) the connection for a tenant database.
 * @param {string} dbName     e.g. "ems_tenant_demo"
 * @param {string} [clusterUri] override cluster; defaults to the control-plane cluster
 * @returns {mongoose.Connection}
 */
export const getTenantConnByDbName = (dbName, clusterUri = '') => {
    if (!dbName) return null
    if (byDb.has(dbName)) return byDb.get(dbName)

    const base = process.env.MONGODB_URI
    let conn
    if (clusterUri && clusterUri !== base) {
        // Different cluster — open its own connection (lazy; queries await readiness).
        conn = mongoose.createConnection(withDbName(clusterUri, dbName))
    } else {
        // Same cluster — reuse the default connection's pool, different DB.
        conn = mongoose.connection.useDb(dbName, { useCache: true })
    }
    registerAllSchemas(conn)
    byDb.set(dbName, conn)
    return conn
}
