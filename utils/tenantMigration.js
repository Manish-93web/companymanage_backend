import mongoose from 'mongoose'
import { fetchEntireTreeIds } from "./hierarchy.js"
import { Organization } from "../models/Organization.model.js"
import { TenantRegistry } from "../models/TenantRegistry.model.js"
import { withDbName, nextInstancePort, startTenantInstance } from "./tenantOrchestrator.js"
import { defaultDbNameFor } from "./tenantProvisioning.js"
import { reconcileOneTenant } from "./tenantDirectory.js"

/**
 * Migrate an EXISTING shared org (and its whole subtree) out of the pooled DB
 * (ems_saint) into a brand-new dedicated database. Opt-in, higher-risk, run
 * deliberately per client.
 *
 * Safety model:
 *  - `dryRun` reports per-collection in-scope counts + anything it cannot safely
 *    move (collections without an organizationID discriminator, dangling cross-org
 *    references) and writes nothing.
 *  - Execution copies org-scoped docs PRESERVING _id (so references stay intact),
 *    verifies per-collection counts, then flips routing. It does NOT purge the
 *    source — purge is a separate, deliberate step after a retention window.
 *
 * Collections WITHOUT organizationID:
 *  - System masters (organizationID:null) — OrganizationType/Permission/Role/Lookup/Plan
 *    are re-seeded by the dedicated instance's own boot, so they are intentionally
 *    skipped here.
 *  - Anything else without organizationID is reported under `needsManual` and NOT moved.
 */

const makeError = (message, statusCode = 400, extra = {}) => {
    const err = new Error(message); err.statusCode = statusCode; Object.assign(err, extra); return err
}

// Master/global collections the dedicated instance re-seeds on boot — skip copying.
const INSTANCE_SEEDED = new Set([
    'organizationtypes', 'permissions', 'roles', 'lookups', 'plans',
])

const toObjectId = (v) => { try { return new mongoose.Types.ObjectId(String(v)) } catch { return null } }

/** Build the in-scope org-id set (ObjectIds + string forms) for the subtree. */
const resolveScope = async (rootOrgId) => {
    const ids = await fetchEntireTreeIds(rootOrgId) // [root, ...descendants]
    const objectIds = ids.map(toObjectId).filter(Boolean)
    const stringIds = new Set(objectIds.map(o => o.toString()))
    return { objectIds, stringIds }
}

/**
 * Plan the migration: per-collection in-scope counts + collections we cannot move
 * automatically. Reads the live (source) connection only.
 */
export const planMigration = async ({ rootOrgId }) => {
    const root = await Organization.findById(rootOrgId).lean()
    if (!root) throw makeError('Root organization not found.', 404)

    const { objectIds } = await resolveScope(rootOrgId)
    const db = mongoose.connection.db
    const collections = await db.listCollections().toArray()

    const copyPlan = []     // { name, count }
    const needsManual = []  // { name, reason, count }
    let totalDocs = 0

    for (const c of collections) {
        const name = c.name
        if (name.startsWith('system.')) continue
        if (INSTANCE_SEEDED.has(name.toLowerCase())) continue
        const coll = db.collection(name)

        // Probe whether this collection is org-scoped via organizationID.
        const sample = await coll.findOne({ organizationID: { $exists: true } }, { projection: { _id: 1 } })
        if (sample) {
            const count = await coll.countDocuments({ organizationID: { $in: objectIds } })
            if (count > 0) { copyPlan.push({ name, count }); totalDocs += count }
            continue
        }
        // No organizationID anywhere in this collection.
        const any = await coll.estimatedDocumentCount()
        if (any > 0) {
            needsManual.push({
                name,
                count: any,
                reason: 'No organizationID discriminator — cannot scope automatically (handle by reference, e.g. PermissionAssignment by user/scopeOrganizationIDs).',
            })
        }
    }

    // Best-effort dangling cross-org reference check (reporting managers pointing outside scope).
    const conflicts = await detectCrossOrgConflicts(objectIds)

    return {
        root: { _id: root._id, name: root.name, tenantCode: root.tenantCode },
        scopeOrgCount: objectIds.length,
        copyPlan,
        needsManual,
        conflicts,
        totalDocs,
    }
}

/** Detect employees in scope whose reporting managers live outside the subtree. */
const detectCrossOrgConflicts = async (objectIds) => {
    try {
        const db = mongoose.connection.db
        const employees = db.collection('employees')
        const sample = await employees.findOne({}, { projection: { reportingManagerIDs: 1 } })
        if (!sample || !('reportingManagerIDs' in sample)) return []
        const inScope = await employees.find(
            { organizationID: { $in: objectIds }, reportingManagerIDs: { $exists: true, $ne: [] } },
            { projection: { _id: 1, empCode: 1, reportingManagerIDs: 1, organizationID: 1 } }
        ).toArray()
        const scopeEmpIds = new Set((await employees.find({ organizationID: { $in: objectIds } }, { projection: { _id: 1 } }).toArray()).map(e => e._id.toString()))
        const conflicts = []
        for (const e of inScope) {
            const outside = (e.reportingManagerIDs || []).filter(m => !scopeEmpIds.has(m.toString()))
            if (outside.length) conflicts.push({ employee: e._id, empCode: e.empCode, outsideManagers: outside })
        }
        return conflicts
    } catch {
        return []
    }
}

/**
 * Execute the migration. Provisions a dedicated DB+instance, copies in-scope docs
 * preserving _id, verifies counts, and flips routing. Source data is left intact.
 *
 * @param {Object}  opts
 * @param {String}  opts.rootOrgId
 * @param {String}  [opts.dbName]
 * @param {String}  [opts.host]
 * @param {String}  [opts.clusterUri]
 * @param {Boolean} [opts.force]  proceed even if cross-org conflicts are detected
 * @param {Object}  [opts.actor]
 */
export const migrateOrgToDedicated = async ({ rootOrgId, dbName, host = '', clusterUri, force = false, actor = {} }) => {
    const root = await Organization.findById(rootOrgId)
    if (!root) throw makeError('Root organization not found.', 404)
    if (!root.tenantCode) throw makeError('Root organization has no tenantCode — set one before migrating.')

    const plan = await planMigration({ rootOrgId })
    if (plan.conflicts.length && !force) {
        throw makeError(
            `${plan.conflicts.length} employee(s) have reporting managers outside this org tree; they cannot follow the org into an isolated database. Resolve them or pass force=true.`,
            409,
            { conflicts: plan.conflicts, needsManual: plan.needsManual }
        )
    }

    const tenantCode = root.tenantCode.toUpperCase()
    const resolvedDbName = (dbName || defaultDbNameFor(tenantCode)).trim()
    if (!/^[a-zA-Z0-9_]+$/.test(resolvedDbName)) throw makeError(`Invalid database name '${resolvedDbName}'.`)
    const existing = await TenantRegistry.findOne({ $or: [{ tenantCode }, { dbName: resolvedDbName }] })
    if (existing) throw makeError('A dedicated tenant with this tenant code or database name already exists.', 409)

    const baseUri = clusterUri || process.env.MONGODB_URI
    const { objectIds } = await resolveScope(rootOrgId)

    const registry = await TenantRegistry.create({
        tenantCode, organizationID: root._id, displayName: root.name, isolation: 'dedicated',
        dbName: resolvedDbName, clusterUri: clusterUri || '', host: host || '', status: 'migrating',
    })

    let destConn
    const report = { copied: [], mismatches: [] }
    try {
        destConn = await mongoose.createConnection(withDbName(baseUri, resolvedDbName)).asPromise()
        const srcDb = mongoose.connection.db
        const destDb = destConn.db

        for (const { name } of plan.copyPlan) {
            const src = srcDb.collection(name)
            const dest = destDb.collection(name)
            const docs = await src.find({ organizationID: { $in: objectIds } }).toArray()
            if (docs.length) {
                // Preserve _id so cross-document references remain valid.
                await dest.insertMany(docs, { ordered: false })
            }
            const destCount = await dest.countDocuments({ organizationID: { $in: objectIds } })
            report.copied.push({ name, source: docs.length, dest: destCount })
            if (destCount !== docs.length) report.mismatches.push({ name, source: docs.length, dest: destCount })
        }

        if (report.mismatches.length) {
            throw makeError('Per-collection count verification failed — counts do not match.', 500, { report })
        }

        await destConn.close(); destConn = null

        // Bring up the instance. Masters/roles are seeded by its boot; the owner already
        // exists (copied with assignments), so no TENANT_OWNER_EMAIL bootstrap needed.
        const usedPorts = (await TenantRegistry.find({ instancePort: { $ne: null } }).select('instancePort').lean()).map(r => r.instancePort)
        const port = nextInstancePort(usedPorts)
        const spawn = await startTenantInstance({ clusterUri: baseUri, dbName: resolvedDbName, tenantCode, port, ownerEmail: '' })

        registry.instanceBaseURL = spawn.instanceBaseURL
        registry.instancePort = spawn.instancePort
        registry.jwtSecretRef = spawn.jwtSecretRef
        registry.provisionedAt = new Date()
        registry.status = spawn.mode === 'pm2' ? 'active' : 'provisioning'
        if (spawn.mode !== 'pm2') {
            registry.notes = `Manual instance start required (PM2 unavailable). Source data retained in ems_saint for rollback.`
        }
        await registry.save()

        // Index all migrated users for single-domain login (email/mobile → tenant).
        // Best-effort — the Company-Code fallback covers any miss.
        try { await reconcileOneTenant(registry) } catch (e) { console.error(`[TENANT-DIRECTORY] migrate index failed for ${tenantCode}: ${e.message}`) }

        return { registry, report, plan: { copyPlan: plan.copyPlan, needsManual: plan.needsManual, conflicts: plan.conflicts } }
    } catch (err) {
        if (destConn) { try { await destConn.close() } catch { /* ignore */ } }
        registry.status = 'failed'
        registry.lastError = err.message
        await registry.save()
        console.error(`[TENANT-MIGRATE] Failed for ${tenantCode}: ${err.message}`)
        throw err
    }
}
