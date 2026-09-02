// ─────────────────────────────────────────────────────────────────────────────
//  tenantSweep  —  run a background job once per tenant DATABASE
// ─────────────────────────────────────────────────────────────────────────────
//  THE GAP THIS CLOSES
//
//  Strategy A (utils/tenantContext.js): ONE process serves every tenant, and the
//  `resolveTenantDb` middleware picks the right database per REQUEST from the
//  `X-Tenant-Code` header. Model proxies read that AsyncLocalStorage store at call
//  time to decide which connection to use.
//
//  A cron tick is not a request. It carries no header, so there is no store, so every
//  model call falls through to the DEFAULT connection — the control-plane / pooled-tenant
//  database. Every scheduled job in this codebase therefore runs for shared tenants only,
//  and a dedicated-database tenant silently gets NO scheduled anything: no letters on a
//  date, no attendance-missing alerts, no birthday wishes. Nothing errors. Nothing logs.
//  The jobs simply find no data, which is indistinguishable from there being none.
//
//  `runWithTenant` already exists and is exactly the tool: it sets the same store the
//  middleware sets. This wraps it in the loop, so a job written for one database runs
//  correctly against all of them without knowing tenancy exists.
//
//  ── RULES ───────────────────────────────────────────────────────────────────
//
//  1. THE DEFAULT CONNECTION IS SWEPT FIRST, ALWAYS. It holds the shared/pooled tenants,
//     which is where most orgs live. A registry that fails to load must never stop them
//     being processed — so the default pass does not depend on the registry read at all.
//
//  2. ONE TENANT'S FAILURE IS ONE TENANT'S FAILURE. Each database is processed in its own
//     try/catch. An unguarded loop lets a single tenant with bad data abort the sweep for
//     everyone after it in the list — and, being a cron, nobody would notice for a day.
//
//  3. SUSPENDED AND HALF-PROVISIONED TENANTS ARE SKIPPED, matching `resolveTenantDb`
//     exactly. A suspended tenant must not have letters issued in its name, and a
//     `provisioning` database may not have collections yet.
//
//  See Docs/DEDICATED_DB_TENANTS.md and Docs/LETTERS_AUTOMATION_AND_TEMPLATES_PLAN.md §5.
// ─────────────────────────────────────────────────────────────────────────────
import { TenantRegistry } from '../models/TenantRegistry.model.js'
import { getTenantConnByDbName } from './tenantConnections.js'
import { runWithTenant } from './tenantContext.js'

/**
 * Run `job` once against every tenant database this process can reach.
 *
 * @param {string}   label  for the log line, e.g. 'probation.due'
 * @param {Function} job    async () => any — called with NO arguments, exactly as a
 *                          single-database job would be written
 * @returns {Promise<{databases: number, failures: number}>} never throws
 */
export const forEachTenantDb = async (label, job) => {
    let databases = 0
    let failures = 0

    // ── 1. The default connection: control plane + every shared/pooled tenant ──
    try {
        await job()
        databases++
    } catch (e) {
        failures++
        console.error(`[TenantSweep] ${label} failed on the shared database:`, e.message)
    }

    // ── 2. Every dedicated tenant database ──
    let tenants = []
    try {
        tenants = await TenantRegistry.find(
            { isolation: 'dedicated', status: { $nin: ['suspended', 'provisioning', 'failed'] } },
            { tenantCode: 1, dbName: 1, clusterUri: 1 },
        ).lean()
    } catch (e) {
        // The registry lives in the control plane. If it cannot be read, the shared pass
        // above has already run — that is the point of doing it first.
        console.error(`[TenantSweep] ${label}: could not read the tenant registry:`, e.message)
        return { databases, failures }
    }

    for (const t of tenants) {
        if (!t.dbName) continue
        try {
            const conn = getTenantConnByDbName(t.dbName, t.clusterUri)
            if (!conn) continue
            // Same store the request middleware sets, so every model proxy inside `job`
            // resolves to this tenant's database with no knowledge that it is doing so.
            await runWithTenant(conn, () => job())
            databases++
        } catch (e) {
            failures++
            console.error(`[TenantSweep] ${label} failed for tenant ${t.tenantCode}:`, e.message)
        }
    }

    return { databases, failures }
}

/**
 * Wrap a job so it sweeps every tenant database, for handing straight to `cron.schedule`.
 *
 *   cron.schedule('5 7 * * *', sweepAllTenants('probation.due', runProbationDueJob), …)
 *
 * The job itself stays a plain function that can be imported and run against one database
 * in a test or a one-off script — which is why this is a wrapper and not something baked
 * into the jobs.
 */
export const sweepAllTenants = (label, job) => async () => {
    const { databases, failures } = await forEachTenantDb(label, job)
    if (failures) console.error(`[TenantSweep] ${label}: ${databases} database(s) done, ${failures} failed`)
}

export default { forEachTenantDb, sweepAllTenants }
