import { TenantRegistry } from "../models/TenantRegistry.model.js"
import { provisionDedicatedTenant, deprovisionDedicatedTenant, resetTenantOwnerPassword, getTenantOwner, updateTenantOwner } from "../utils/tenantProvisioning.js"
import { planMigration, migrateOrgToDedicated } from "../utils/tenantMigration.js"
import { stopTenantInstance, restartTenantInstance } from "../utils/tenantOrchestrator.js"
import { resolveTenantByIdentifier, reconcileTenantDirectory } from "../utils/tenantDirectory.js"
import { logAction } from "../utils/logger.js"

/**
 * POST /api/v1/tenant/provision  (Admin)
 * Create a brand-new dedicated database in the cluster, seed it with the root org +
 * owner, and bring up the per-tenant instance. Body: { orgPayload, ownerPayload, dbName?, host? }.
 */
export const HandleProvisionDedicatedTenant = async (req, res) => {
    try {
        const { orgPayload, ownerPayload, dbName, host, clusterUri } = req.body
        if (!orgPayload || !ownerPayload) {
            return res.status(400).json({ success: false, message: "orgPayload and ownerPayload are required." })
        }
        const registry = await provisionDedicatedTenant({
            orgPayload, ownerPayload, dbName, host, clusterUri,
            actor: { adminId: req.AdminId },
        })
        logAction(req, "CREATE", "Tenant", registry._id, "TenantRegistry", {}, registry.toObject(),
            `Provisioned dedicated DB '${registry.dbName}' for tenant ${registry.tenantCode}`,
            { organizationID: registry.organizationID })
        return res.status(201).json({ success: true, message: "Dedicated tenant provisioned.", data: registry })
    } catch (error) {
        return res.status(error.statusCode || 500).json({ success: false, message: error.message })
    }
}

/** GET /api/v1/tenant/registry  (Admin) — list dedicated tenants + status. */
export const HandleListTenantRegistry = async (req, res) => {
    try {
        const rows = await TenantRegistry.find().sort({ createdAt: -1 }).lean()
        return res.status(200).json({ success: true, count: rows.length, data: rows })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * PATCH /api/v1/tenant/:tenantCode/status  (Admin)
 * Suspend / resume / retry a tenant, or update its instance address (used after a
 * manual instance start). Body: { status?, instanceBaseURL?, instancePort?, notes? }.
 */
export const HandleUpdateTenantStatus = async (req, res) => {
    try {
        const { tenantCode } = req.params
        const { status, instanceBaseURL, instancePort, notes, displayName, host, ownerEmail } = req.body
        const registry = await TenantRegistry.findOne({ tenantCode: tenantCode.toUpperCase() })
        if (!registry) return res.status(404).json({ success: false, message: "Tenant not found." })

        if (status) {
            const allowed = ['active', 'suspended', 'provisioning']
            if (!allowed.includes(status)) {
                return res.status(400).json({ success: false, message: `Invalid status. Allowed: ${allowed.join(', ')}` })
            }
            // Best-effort process control for dedicated instances.
            if (status === 'suspended') await stopTenantInstance(registry.tenantCode)
            if (status === 'active' && registry.status === 'suspended') await restartTenantInstance(registry.tenantCode)
            registry.status = status
        }
        // Editable metadata
        if (displayName !== undefined) registry.displayName = displayName
        if (host !== undefined) {
            const h = (host || '').toLowerCase().trim()
            if (h) {
                const clash = await TenantRegistry.findOne({ host: h, _id: { $ne: registry._id } })
                if (clash) return res.status(409).json({ success: false, message: "Another tenant already uses this host." })
            }
            registry.host = h
        }
        if (ownerEmail !== undefined) registry.ownerEmail = (ownerEmail || '').toLowerCase().trim()
        if (instanceBaseURL !== undefined) registry.instanceBaseURL = instanceBaseURL
        if (instancePort !== undefined) registry.instancePort = instancePort
        if (notes !== undefined) registry.notes = notes
        await registry.save()

        logAction(req, "UPDATE", "Tenant", registry._id, "TenantRegistry", {}, { status: registry.status },
            `Updated tenant ${registry.tenantCode} status to ${registry.status}`,
            { organizationID: registry.organizationID })
        return res.status(200).json({ success: true, message: "Tenant updated.", data: registry })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

/**
 * POST /api/v1/tenant/migrate  (Admin)
 * Migrate an existing shared org into a dedicated DB. Body: { rootOrgId, dbName?, host?, force? }.
 * Pass ?dryRun=1 (or body.dryRun) to get the count/conflict report without moving data.
 */
export const HandleMigrateOrgToDedicated = async (req, res) => {
    try {
        const { rootOrgId, dbName, host, clusterUri, force } = req.body
        const dryRun = req.query.dryRun === '1' || req.query.dryRun === 'true' || req.body.dryRun === true
        if (!rootOrgId) return res.status(400).json({ success: false, message: "rootOrgId is required." })

        if (dryRun) {
            const plan = await planMigration({ rootOrgId })
            return res.status(200).json({ success: true, dryRun: true, data: plan })
        }

        const result = await migrateOrgToDedicated({
            rootOrgId, dbName, host, clusterUri, force: !!force, actor: { adminId: req.AdminId },
        })
        logAction(req, "UPDATE", "Tenant", result.registry._id, "TenantRegistry", {}, result.registry.toObject(),
            `Migrated org ${rootOrgId} to dedicated DB '${result.registry.dbName}'`,
            { organizationID: result.registry.organizationID })
        return res.status(200).json({ success: true, message: "Migration complete.", data: result })
    } catch (error) {
        return res.status(error.statusCode || 500).json({ success: false, message: error.message, ...(error.conflicts ? { conflicts: error.conflicts, needsManual: error.needsManual } : {}) })
    }
}

/**
 * DELETE /api/v1/tenant/:tenantCode  (Admin)
 * Deprovision a dedicated tenant: stop instance, remove routing row, and (if ?dropData=1)
 * DROP the dedicated database. dropData is irreversible.
 */
export const HandleDeprovisionTenant = async (req, res) => {
    try {
        const { tenantCode } = req.params
        const dropData = req.query.dropData === '1' || req.query.dropData === 'true' || req.body?.dropData === true
        const result = await deprovisionDedicatedTenant({ tenantCode, dropData })
        logAction(req, "DELETE", "Tenant", null, "TenantRegistry", { tenantCode: result.tenantCode }, {},
            `Deprovisioned tenant ${result.tenantCode}${result.dropped ? ` (dropped DB '${result.dbName}')` : ' (DB retained)'}`)
        return res.status(200).json({ success: true, message: `Tenant ${result.tenantCode} removed${result.dropped ? ' and database dropped' : ' (database retained)'}.`, data: result })
    } catch (error) {
        return res.status(error.statusCode || 500).json({ success: false, message: error.message })
    }
}

/**
 * GET /api/v1/tenant/:tenantCode/owner  (Admin) — read the owner HR profile from the tenant DB.
 */
export const HandleGetTenantOwner = async (req, res) => {
    try {
        const result = await getTenantOwner({ tenantCode: req.params.tenantCode })
        return res.status(200).json({ success: true, ...result })
    } catch (error) {
        return res.status(error.statusCode || 500).json({ success: false, message: error.message })
    }
}

/**
 * PATCH /api/v1/tenant/:tenantCode/owner  (Admin) — update owner HR profile (name/email/contact)
 * inside the tenant DB. Body: { firstname?, lastname?, email?, contactnumber? }.
 */
export const HandleUpdateTenantOwner = async (req, res) => {
    try {
        const { firstname, lastname, email, contactnumber } = req.body
        const result = await updateTenantOwner({ tenantCode: req.params.tenantCode, updates: { firstname, lastname, email, contactnumber } })
        logAction(req, "UPDATE", "Tenant", null, "TenantRegistry", {}, { tenantCode: result.tenantCode },
            `Updated owner profile for tenant ${result.tenantCode}`)
        return res.status(200).json({ success: true, message: "Owner profile updated.", data: result })
    } catch (error) {
        return res.status(error.statusCode || 500).json({ success: false, message: error.message })
    }
}

/**
 * POST /api/v1/tenant/:tenantCode/reset-owner-password  (Admin)
 * Reset the owner HR's password inside the dedicated DB. Body: { newPassword }.
 */
export const HandleResetTenantOwnerPassword = async (req, res) => {
    try {
        const { tenantCode } = req.params
        const { newPassword } = req.body
        const result = await resetTenantOwnerPassword({ tenantCode, newPassword })
        logAction(req, "UPDATE", "Tenant", null, "TenantRegistry", {}, { tenantCode: result.tenantCode },
            `Reset owner password for tenant ${result.tenantCode}`)
        return res.status(200).json({ success: true, message: `Owner password reset for ${result.tenantCode}.`, data: { tenantCode: result.tenantCode, ownerEmail: result.ownerEmail } })
    } catch (error) {
        return res.status(error.statusCode || 500).json({ success: false, message: error.message })
    }
}

/**
 * POST /api/v1/tenant/resolve  (PUBLIC)
 * Frontend calls this at boot to learn its tenant marker. Body: { host?, companyCode? }.
 * Unknown host/code → shared default. Never leaks instance addresses.
 */
export const HandleResolveTenant = async (req, res) => {
    try {
        const host = (req.body.host || '').toLowerCase().trim()
        const companyCode = (req.body.companyCode || req.body.tenantCode || '').toUpperCase().trim()
        let row = null
        if (companyCode) row = await TenantRegistry.findOne({ tenantCode: companyCode }).lean()
        if (!row && host) row = await TenantRegistry.findOne({ host }).lean()

        if (!row || row.isolation !== 'dedicated') {
            return res.status(200).json({ success: true, isolation: 'shared' })
        }
        return res.status(200).json({
            success: true,
            isolation: 'dedicated',
            tenantCode: row.tenantCode,
            status: row.status,
        })
    } catch (error) {
        // Resolve must never hard-fail the app boot — default to shared.
        return res.status(200).json({ success: true, isolation: 'shared' })
    }
}

/**
 * POST /api/v1/tenant/resolve-by-identifier  (PUBLIC)
 * Home-realm discovery for single-domain login: the frontend sends the typed login
 * identifier (email OR mobile) and learns which dedicated tenant to route to BEFORE
 * sending credentials. Body: { identifier }.
 * Returns one of:
 *   { isolation: 'shared' }                                     → log in against pooled control plane
 *   { isolation: 'dedicated', tenantCode }                      → set X-Tenant-Code, then log in
 *   { isolation: 'dedicated', needsCode: true, candidates }     → ask user to pick / type Company Code
 * Never returns whether a password is valid and never exposes instance addresses.
 */
export const HandleResolveTenantByIdentifier = async (req, res) => {
    try {
        const identifier = req.body?.identifier || req.body?.email || req.body?.contactnumber || ''
        if (!identifier) return res.status(200).json({ success: true, isolation: 'shared' })
        const result = await resolveTenantByIdentifier(identifier)
        return res.status(200).json({ success: true, ...result })
    } catch (error) {
        // Discovery must never block login — default to shared (Company Code still works).
        return res.status(200).json({ success: true, isolation: 'shared' })
    }
}

/**
 * POST /api/v1/tenant/directory/reconcile  (Admin)
 * Rebuild the login-identifier → tenant index from every active dedicated tenant's
 * users. Idempotent. Run after bulk user changes, or wire to a periodic cron.
 */
export const HandleReconcileDirectory = async (req, res) => {
    try {
        const result = await reconcileTenantDirectory()
        return res.status(200).json({ success: true, message: "Tenant directory reconciled.", ...result })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}
