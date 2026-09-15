import mongoose from 'mongoose'
import bcrypt from 'bcrypt'
import { TenantRegistry } from "../models/TenantRegistry.model.js"
import { Organization } from "../models/Organization.model.js"
import { HumanResources } from "../models/HR.model.js"
import OrganizationType from "../models/OrganizationType.model.js"
import { getPlanByCode, planFeature, buildOrgDefaultsFromPlan } from "./planDefaults.js"
import { generateTenantCode } from "./tenantCode.js"
import { withDbName, nextInstancePort, startTenantInstance, stopTenantInstance } from "./tenantOrchestrator.js"
import { addDirectoryEntries, removeDirectoryForTenant } from "./tenantDirectory.js"
import { getTenantConnByDbName } from "./tenantConnections.js"
import { runWithTenant } from "./tenantContext.js"

// Strategy A: seed a freshly-created tenant DB's system masters (permissions/roles/
// lookups) and promote its owner to the Owner role — the work an instance boot used
// to do. Runs with the tenant connection active so the model proxies write into the
// tenant DB, not the control plane.
const seedTenantMastersAndOwner = async (dbName, clusterUri, ownerEmail) => {
    const tConn = getTenantConnByDbName(dbName, clusterUri || '')
    await runWithTenant(tConn, async () => {
        const { seedPermissionsRegistry } = await import('./seedPermissions.js'); await seedPermissionsRegistry()
        const { seedDefaultRoles } = await import('./seedDefaultRoles.js'); await seedDefaultRoles()
        const { seedLookups } = await import('./seedLookups.js'); await seedLookups()

        // System DOCUMENT masters. These are seeded at boot in index.js, but that runs
        // outside any request so it has no tenant context — the model proxies resolve to
        // the CONTROL-PLANE connection and a dedicated tenant DB never receives them.
        // Without these a dedicated tenant opens Letters/Templates to an empty list
        // forever, with no UI path to populate it and no error to explain why.
        // Both seeders are idempotent, so running them here is safe.
        // The system LETTERHEAD only. No letter types are seeded any more — the shipped
        // catalog was removed on 2026-08-18 (see scripts/deleteSystemLetterTypes.js), so a
        // new tenant authors the letter types it actually issues rather than inheriting 41
        // it does not. The letterhead still ships, or every letter renders with no header.
        const { seedLetterBrandProfile } = await import('../seed/seedLetterBrandProfile.js'); await seedLetterBrandProfile()
        const { seedSystemTemplates } = await import('../seed/seedSystemTemplates.js'); await seedSystemTemplates()

        const { bootstrapDedicatedOwner } = await import('./tenantOwnerBootstrap.js'); await bootstrapDedicatedOwner(ownerEmail)

        // Dedicated tenant: the Owner is the top admin of this ISOLATED database, so the
        // seeded default roles must be org-scoped + editable (not global system roles that
        // only a Digital BrandAI admin could touch) — otherwise the Owner hits "You can only edit
        // roles within your own organization." Re-scope every default role to the tenant's
        // root org and mark it non-system. The protected 'Owner' super-role stays global +
        // system so it can't be accidentally nerfed. Owner's assignment is by roleID, so
        // this rescope doesn't affect it.
        const { Role } = await import('../models/Role.model.js')
        const { Organization } = await import('../models/Organization.model.js')
        const rootOrg = await Organization.findOne({ isRootOrg: true }).lean()
        if (rootOrg) {
            await Role.updateMany(
                { organizationID: null, name: { $ne: 'Owner' } },
                { $set: { organizationID: rootOrg._id, isSystemRole: false } }
            )
        }
    })
}

// Database names we must never target for a tenant.
const RESERVED_DBS = new Set(['admin', 'config', 'local', 'ems_saint', 'old-ems_saint'])

/** Build the default dedicated DB name from a tenant code. */
export const defaultDbNameFor = (tenantCode) => `ems_tenant_${String(tenantCode || '').toLowerCase()}`

const makeError = (message, statusCode = 400, extra = {}) => {
    const err = new Error(message)
    err.statusCode = statusCode
    Object.assign(err, extra)
    return err
}

/**
 * provisionDedicatedTenant — create a brand-new database in the cluster, seed it with
 * the root Organization + owner HR, register routing, and bring up the per-tenant
 * backend instance. Fully driven from the Admin UI (no MongoDB Compass).
 *
 * @param {Object} opts
 * @param {Object} opts.orgPayload    { name, description, OrganizationURL, OrganizationMail, plan, tenantCode?, ... }
 * @param {Object} opts.ownerPayload  { firstname, lastname, email, password, contactnumber }
 * @param {String} [opts.dbName]      override DB name (defaults to ems_tenant_<code>)
 * @param {String} [opts.host]        frontend host that maps to this tenant
 * @param {String} [opts.clusterUri]  override cluster (defaults to process.env.MONGODB_URI)
 * @param {Object} [opts.actor]       { adminId } for audit
 * @returns {Promise<TenantRegistry>}
 */
export const provisionDedicatedTenant = async ({ orgPayload = {}, ownerPayload = {}, dbName, host = '', clusterUri, actor = {} }) => {
    const planCode = orgPayload.plan
    // 1. Entitlement gate — only plans with the Dedicated Database feature may provision.
    const plan = await getPlanByCode(planCode)
    if (!planFeature(plan, 'dedicatedDbEnabled')) {
        throw makeError(`Plan '${planCode || '(none)'}' does not include the Dedicated Database entitlement. Move the organization to a plan that enables it (e.g. Enterprise).`, 403)
    }

    // 2. Validate required org + owner fields.
    if (!orgPayload.name) throw makeError('Organization name is required.')
    if (!orgPayload.OrganizationURL) throw makeError('Organization primary domain (OrganizationURL) is required.')
    if (!orgPayload.OrganizationMail) throw makeError('Organization email (OrganizationMail) is required.')
    if (!ownerPayload.email || !ownerPayload.password) throw makeError('Owner email and password are required.')
    if (!ownerPayload.firstname) throw makeError('Owner first name is required.')

    // 3. Resolve tenantCode + dbName + uniqueness (against the control-plane registry).
    const tenantCode = (orgPayload.tenantCode || await generateTenantCode(orgPayload.name)).toUpperCase()
    const resolvedDbName = (dbName || defaultDbNameFor(tenantCode)).trim()
    if (!/^[a-zA-Z0-9_]+$/.test(resolvedDbName)) {
        throw makeError(`Invalid database name '${resolvedDbName}'. Use letters, numbers and underscores only.`)
    }
    if (RESERVED_DBS.has(resolvedDbName.toLowerCase())) {
        throw makeError(`Database name '${resolvedDbName}' is reserved.`)
    }
    const clash = await TenantRegistry.findOne({
        $or: [
            { tenantCode },
            { dbName: resolvedDbName },
            ...(host ? [{ host: host.toLowerCase() }] : []),
        ],
    })
    if (clash) {
        const field = clash.tenantCode === tenantCode ? 'tenant code' : clash.dbName === resolvedDbName ? 'database name' : 'host'
        throw makeError(`A dedicated tenant with this ${field} already exists.`, 409)
    }

    const baseUri = clusterUri || process.env.MONGODB_URI

    // 4. Create the routing row first (status: provisioning) so partial failures are visible.
    const registry = await TenantRegistry.create({
        tenantCode,
        displayName: orgPayload.name,
        ownerEmail: ownerPayload.email,
        isolation: 'dedicated',
        dbName: resolvedDbName,
        clusterUri: clusterUri || '',
        host: host || '',
        status: 'provisioning',
    })

    let conn
    try {
        // 5. Open a connection to the NEW database (created on first write) and seed it.
        conn = await mongoose.createConnection(withDbName(baseUri, resolvedDbName)).asPromise()
        const OrgTypeModel = conn.model('OrganizationType', OrganizationType.schema)
        const OrgModel = conn.model('Organization', Organization.schema)
        const HRModel = conn.model('HumanResources', HumanResources.schema)

        // OrganizationType is required on Organization; the instance boot seeds the full
        // set idempotently, but we need a "Standalone" type now to anchor the root org.
        const stdType = await OrgTypeModel.findOne({ name: 'Standalone' })
            || await OrgTypeModel.create({ name: 'Standalone', description: 'Independent organization with no hierarchy' })

        const planDefaults = await buildOrgDefaultsFromPlan(planCode) // reads control-plane Plan catalog
        const org = await OrgModel.create({
            ...planDefaults,
            ...orgPayload,
            orgType: stdType._id,
            tenantCode,
            isRootOrg: true,
            plan: planCode,
            parentOrganization: null,
            createdByType: 'Admin',
            createdById: actor.adminId || undefined,
        })

        const hashed = await bcrypt.hash(ownerPayload.password, 10)
        await HRModel.create({
            firstname: ownerPayload.firstname,
            lastname: ownerPayload.lastname || '',
            email: ownerPayload.email,
            password: hashed,
            contactnumber: ownerPayload.contactnumber || '',
            role: 'HR',
            isverified: true,
            organizationID: org._id,
            createdByType: 'Admin',
            createdById: actor.adminId || undefined,
        })

        await conn.close()
        conn = null

        // 6. Strategy A (single process, per-request DB switch): NO per-tenant instance
        // to spawn — the single backend serves this DB via the X-Tenant-Code header.
        // Seed the tenant DB's system masters + promote the owner, then mark it active.
        registry.organizationID = org._id
        registry.provisionedAt = new Date()
        registry.status = 'active'
        await registry.save()

        try {
            await seedTenantMastersAndOwner(resolvedDbName, registry.clusterUri, ownerPayload.email)
        } catch (e) {
            // Non-fatal: the owner can still log in (auth needs no masters); role-gated
            // features need them, so surface it for a re-run rather than failing provision.
            registry.notes = `Master seeding incomplete: ${e.message}. Re-run via reconcile/seed.`
            await registry.save()
            console.error(`[TENANT-PROVISION] master seed failed for ${tenantCode}: ${e.message}`)
        }

        // Register the owner in the single-domain login directory immediately, so
        // they can log in by email/mobile right away (full reconcile catches the
        // rest of the users as they're added). Best-effort — never block provision.
        try {
            await addDirectoryEntries(
                tenantCode,
                [{ email: ownerPayload.email, contactnumber: ownerPayload.contactnumber }],
                orgPayload.name
            )
        } catch (e) { console.error(`[TENANT-DIRECTORY] owner index failed for ${tenantCode}: ${e.message}`) }

        return registry
    } catch (err) {
        if (conn) { try { await conn.close() } catch { /* ignore */ } }
        registry.status = 'failed'
        registry.lastError = err.message
        await registry.save()
        // Orphaned DB (if any docs were written) is left for manual cleanup — logged.
        console.error(`[TENANT-PROVISION] Failed for ${tenantCode} (db ${resolvedDbName}): ${err.message}`)
        throw err
    }
}

/**
 * Deprovision a dedicated tenant: stop its instance, optionally DROP its database, and
 * remove the routing row. `dropData:true` is irreversible — the whole tenant DB is deleted.
 *
 * @param {Object} opts
 * @param {String} opts.tenantCode
 * @param {Boolean} [opts.dropData]  also drop the dedicated database (default false)
 * @returns {Promise<{tenantCode,dbName,dropped}>}
 */
export const deprovisionDedicatedTenant = async ({ tenantCode, dropData = false }) => {
    const registry = await TenantRegistry.findOne({ tenantCode: String(tenantCode).toUpperCase() })
    if (!registry) throw makeError('Tenant not found.', 404)

    // Best-effort stop the running process (no-op if PM2 absent).
    try { await stopTenantInstance(registry.tenantCode) } catch { /* ignore */ }

    if (dropData) {
        const baseUri = registry.clusterUri || process.env.MONGODB_URI
        const conn = await mongoose.createConnection(withDbName(baseUri, registry.dbName)).asPromise()
        try { await conn.dropDatabase() } finally { await conn.close() }
    }

    await TenantRegistry.deleteOne({ _id: registry._id })
    // Drop this tenant's login-directory rows so stale identifiers don't route to a gone tenant.
    try { await removeDirectoryForTenant(registry.tenantCode) } catch { /* ignore */ }
    return { tenantCode: registry.tenantCode, dbName: registry.dbName, dropped: !!dropData }
}

/**
 * Locate the owner HR inside a tenant DB. Prefers registry.ownerEmail; falls back to the
 * single HR record (a freshly-provisioned tenant has exactly one — the owner). Backfills
 * registry.ownerEmail when it was empty.
 */
const findOwnerHR = async (HRModel, registry) => {
    if (registry.ownerEmail) {
        const byEmail = await HRModel.findOne({ email: registry.ownerEmail })
        if (byEmail) return byEmail
    }
    const count = await HRModel.countDocuments()
    if (count === 1) {
        const only = await HRModel.findOne()
        if (only && !registry.ownerEmail && only.email) {
            registry.ownerEmail = only.email
            await registry.save()
        }
        return only
    }
    return null
}

/** Read the owner HR profile from a dedicated tenant DB (auto-detects + backfills owner). */
export const getTenantOwner = async ({ tenantCode }) => {
    const registry = await TenantRegistry.findOne({ tenantCode: String(tenantCode).toUpperCase() })
    if (!registry) throw makeError('Tenant not found.', 404)
    const baseUri = registry.clusterUri || process.env.MONGODB_URI
    const conn = await mongoose.createConnection(withDbName(baseUri, registry.dbName)).asPromise()
    try {
        const HRModel = conn.model('HumanResources', HumanResources.schema)
        const hr = await findOwnerHR(HRModel, registry)
        if (!hr) return { found: false }
        return { found: true, owner: { id: hr._id, firstname: hr.firstname, lastname: hr.lastname, email: hr.email, contactnumber: hr.contactnumber } }
    } finally {
        await conn.close()
    }
}

/** Update the owner HR profile (name/email/contact) inside a dedicated tenant DB. */
export const updateTenantOwner = async ({ tenantCode, updates = {} }) => {
    const registry = await TenantRegistry.findOne({ tenantCode: String(tenantCode).toUpperCase() })
    if (!registry) throw makeError('Tenant not found.', 404)
    const baseUri = registry.clusterUri || process.env.MONGODB_URI
    const conn = await mongoose.createConnection(withDbName(baseUri, registry.dbName)).asPromise()
    try {
        const HRModel = conn.model('HumanResources', HumanResources.schema)
        const hr = await findOwnerHR(HRModel, registry)
        if (!hr) throw makeError('Owner user not found in the tenant database.', 404)

        const set = {}
        if (updates.firstname !== undefined && updates.firstname !== '') set.firstname = updates.firstname
        if (updates.lastname !== undefined) set.lastname = updates.lastname
        if (updates.contactnumber !== undefined) set.contactnumber = updates.contactnumber
        if (updates.email !== undefined && updates.email && updates.email !== hr.email) {
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(updates.email)) throw makeError('Invalid owner email.')
            const clash = await HRModel.findOne({ email: updates.email, _id: { $ne: hr._id } })
            if (clash) throw makeError('Another user in this tenant already uses that email.', 409)
            set.email = updates.email
        }
        if (Object.keys(set).length) await HRModel.updateOne({ _id: hr._id }, { $set: set })

        const newEmail = set.email || hr.email
        if (registry.ownerEmail !== newEmail) { registry.ownerEmail = newEmail; await registry.save() }
        return { tenantCode: registry.tenantCode, owner: { id: hr._id, firstname: set.firstname ?? hr.firstname, lastname: set.lastname ?? hr.lastname, email: newEmail, contactnumber: set.contactnumber ?? hr.contactnumber } }
    } finally {
        await conn.close()
    }
}

/**
 * Reset the owner HR's password inside a dedicated tenant DB (control-plane action — no
 * need to log into the tenant). Only works when the tenant has a recorded ownerEmail.
 *
 * @param {Object} opts
 * @param {String} opts.tenantCode
 * @param {String} opts.newPassword
 * @returns {Promise<{tenantCode,ownerEmail}>}
 */
export const resetTenantOwnerPassword = async ({ tenantCode, newPassword }) => {
    if (!newPassword || newPassword.length < 6) throw makeError('New password must be at least 6 characters.')
    const registry = await TenantRegistry.findOne({ tenantCode: String(tenantCode).toUpperCase() })
    if (!registry) throw makeError('Tenant not found.', 404)

    const baseUri = registry.clusterUri || process.env.MONGODB_URI
    const conn = await mongoose.createConnection(withDbName(baseUri, registry.dbName)).asPromise()
    try {
        const HRModel = conn.model('HumanResources', HumanResources.schema)
        const hr = await findOwnerHR(HRModel, registry)  // auto-detects + backfills ownerEmail
        if (!hr) throw makeError('Could not identify the owner in the tenant database. Set the owner via Edit first.', 400)
        const hashed = await bcrypt.hash(newPassword, 10)
        await HRModel.updateOne({ _id: hr._id }, { $set: { password: hashed } })
        return { tenantCode: registry.tenantCode, ownerEmail: hr.email }
    } finally {
        await conn.close()
    }
}
