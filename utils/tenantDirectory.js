// ─────────────────────────────────────────────────────────────────────────────
//  Tenant Directory  —  control-plane login-identifier → dedicated-tenant index
// ─────────────────────────────────────────────────────────────────────────────
//  Implements the "home-realm discovery / tenant catalog" pattern so a SINGLE
//  public domain (e.g. a DigitalBrandAI-hosted domain) can route a login to the correct dedicated
//  database WITHOUT a per-tenant subdomain.
//
//  Resolution order at login (see Tenant.controller HandleResolveTenantByIdentifier):
//    1. identifier (email OR mobile) → this index → unique tenant ? auto-route
//    2. ambiguous (same identifier in 2 tenants) → ask for Company Code
//    3. not found → shared control plane (pooled), which handles multi-org itself
//
//  This index covers ONLY dedicated tenants and is a CACHE. It's rebuilt by
//  reconcileTenantDirectory() on provision/migration and via an admin/cron job.
//  The Company-Code fallback in the UI means a stale/missing row never blocks a
//  login — it just degrades to one extra field. So eventual consistency is fine.
// ─────────────────────────────────────────────────────────────────────────────

import mongoose from 'mongoose'
import { TenantDirectory } from "../models/TenantDirectory.model.js"
import { TenantRegistry } from "../models/TenantRegistry.model.js"
import { Employee } from "../models/Employee.model.js"
import { HumanResources } from "../models/HR.model.js"
import { withDbName } from "./tenantOrchestrator.js"

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * Normalize a raw login identifier into { identifier, type } or null.
 * - email  → lowercased, trimmed
 * - phone  → digits only (must be at least 6 digits to be a plausible number)
 */
export const normalizeIdentifier = (raw) => {
    const s = String(raw || '').trim()
    if (!s) return null
    if (EMAIL_RE.test(s)) return { identifier: s.toLowerCase(), type: 'email' }
    const digits = s.replace(/\D/g, '')
    if (digits.length >= 6) return { identifier: digits, type: 'phone' }
    return null
}

// Build the de-duplicated identifier rows for one tenant from its users' emails +
// contact numbers. `displayName` is stamped on every row for the ambiguity picker.
const buildRows = (users, tenantCode, displayName) => {
    const seen = new Set()
    const rows = []
    for (const u of users) {
        for (const raw of [u.email, u.contactnumber]) {
            const n = normalizeIdentifier(raw)
            if (!n) continue
            const key = n.identifier
            if (seen.has(key)) continue
            seen.add(key)
            rows.push({ identifier: n.identifier, type: n.type, tenantCode, displayName })
        }
    }
    return rows
}

/**
 * Rebuild the directory rows for ONE dedicated tenant by reading its users from
 * the tenant database. Replaces (delete + insert) that tenant's rows atomically
 * enough for our purposes (login always has the Company-Code fallback).
 * @returns {Promise<number>} number of identifier rows written
 */
export const reconcileOneTenant = async (registry) => {
    if (!registry || registry.isolation !== 'dedicated') return 0
    const tenantCode = registry.tenantCode.toUpperCase()
    const displayName = registry.displayName || ''
    const baseUri = registry.clusterUri || process.env.MONGODB_URI
    const conn = await mongoose.createConnection(withDbName(baseUri, registry.dbName)).asPromise()
    try {
        const EmployeeModel = conn.model('Employee', Employee.schema)
        const HRModel = conn.model('HumanResources', HumanResources.schema)
        const [emps, hrs] = await Promise.all([
            EmployeeModel.find({ status: 'Active' }, { email: 1, contactnumber: 1 }).lean(),
            HRModel.find({}, { email: 1, contactnumber: 1 }).lean(),
        ])
        const rows = buildRows([...emps, ...hrs], tenantCode, displayName)

        await TenantDirectory.deleteMany({ tenantCode })
        if (rows.length) {
            // ordered:false → one duplicate doesn't abort the whole batch.
            await TenantDirectory.insertMany(rows, { ordered: false }).catch(() => {})
        }
        return rows.length
    } finally {
        await conn.close()
    }
}

/**
 * Rebuild the directory for ALL active dedicated tenants. Safe to run repeatedly
 * (manual admin action or a periodic cron). Returns a per-tenant summary.
 */
export const reconcileTenantDirectory = async () => {
    const registries = await TenantRegistry.find({ isolation: 'dedicated', status: { $ne: 'suspended' } })
    const summary = []
    for (const reg of registries) {
        try {
            const count = await reconcileOneTenant(reg)
            summary.push({ tenantCode: reg.tenantCode, rows: count })
        } catch (err) {
            summary.push({ tenantCode: reg.tenantCode, error: err?.message || String(err) })
        }
    }
    return { tenants: summary.length, summary }
}

/**
 * Best-effort: add identifier rows for a small set of users in one tenant WITHOUT
 * a full reconcile (used right after provisioning to register the owner instantly).
 * @param {string} tenantCode
 * @param {Array<{email?:string, contactnumber?:string}>} users
 * @param {string} [displayName]
 */
export const addDirectoryEntries = async (tenantCode, users = [], displayName = '') => {
    const code = String(tenantCode || '').toUpperCase()
    if (!code) return 0
    const rows = buildRows(users, code, displayName)
    if (!rows.length) return 0
    const ops = rows.map(r => ({
        updateOne: {
            filter: { identifier: r.identifier, tenantCode: code },
            update: { $set: r },
            upsert: true,
        },
    }))
    await TenantDirectory.bulkWrite(ops, { ordered: false }).catch(() => {})
    return rows.length
}

/** Remove all directory rows for a tenant (used on deprovision/suspend). */
export const removeDirectoryForTenant = async (tenantCode) => {
    const code = String(tenantCode || '').toUpperCase()
    if (!code) return
    await TenantDirectory.deleteMany({ tenantCode: code })
}

/**
 * Resolve a login identifier (email OR mobile) to its dedicated tenant.
 * @returns one of:
 *   { isolation: 'shared' }                                   not a dedicated user (or unknown)
 *   { isolation: 'dedicated', tenantCode }                    unique match → auto-route
 *   { isolation: 'dedicated', needsCode: true, candidates }   ambiguous → ask for Company Code
 */
export const resolveTenantByIdentifier = async (raw) => {
    const n = normalizeIdentifier(raw)
    if (!n) return { isolation: 'shared' }

    const rows = await TenantDirectory.find({ identifier: n.identifier }).lean()
    if (!rows.length) return { isolation: 'shared' }

    const byCode = new Map()
    for (const r of rows) byCode.set(r.tenantCode, r.displayName || '')

    // Only consider tenants that are still routable. In Strategy A (single process,
    // per-request DB switch) a provisioned dedicated tenant's DB is reachable as soon
    // as it exists — there's no separate instance to be "active" — so we route any
    // non-suspended dedicated tenant.
    const active = await TenantRegistry.find(
        { tenantCode: { $in: [...byCode.keys()] }, isolation: 'dedicated', status: { $ne: 'suspended' } },
        { tenantCode: 1, displayName: 1 }
    ).lean()
    if (!active.length) return { isolation: 'shared' }

    if (active.length === 1) {
        return { isolation: 'dedicated', tenantCode: active[0].tenantCode }
    }
    return {
        isolation: 'dedicated',
        needsCode: true,
        candidates: active.map(a => ({ tenantCode: a.tenantCode, displayName: a.displayName || byCode.get(a.tenantCode) || '' })),
    }
}
