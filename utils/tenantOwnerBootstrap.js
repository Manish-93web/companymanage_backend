import { HumanResources } from "../models/HR.model.js"
import { Organization } from "../models/Organization.model.js"
import { PermissionAssignment } from "../models/PermissionAssignment.model.js"
import { assignOwnerRole, findOwnerRole } from "./ownerAssignment.js"

/**
 * bootstrapDedicatedOwner — runs ONLY on a dedicated tenant instance's first boots
 * (gated by the TENANT_OWNER_EMAIL env var the orchestrator sets). Promotes the
 * provisioned owner HR to the seeded "Owner" super-role so they have full access to
 * their own tenant database.
 *
 * Idempotent + safe: a no-op on the shared control-plane (ems_saint), because that
 * process is never started with TENANT_OWNER_EMAIL set. Within a tenant DB it runs
 * AFTER seedDefaultRoles/seedPermissions (Owner role must already exist), and skips
 * if the owner already has roles assigned.
 *
 * @param {String} ownerEmail  process.env.TENANT_OWNER_EMAIL
 */
export const bootstrapDedicatedOwner = async (ownerEmail) => {
    if (!ownerEmail) return
    try {
        const hr = await HumanResources.findOne({ email: ownerEmail })
        if (!hr) {
            console.warn(`[TENANT-OWNER] No HR found for ${ownerEmail}; skipping owner bootstrap.`)
            return
        }

        const existing = await PermissionAssignment.findOne({ user: hr._id, userModel: 'HumanResources' })
        if (existing && Array.isArray(existing.roles) && existing.roles.length) {
            return // already assigned — idempotent
        }

        if (!(await findOwnerRole())) {
            console.warn('[TENANT-OWNER] Owner role not seeded yet; skipping owner bootstrap.')
            return
        }

        // Scope = the tenant's root org (the org the owner belongs to / the root of this DB).
        const rootOrg = await Organization.findOne({ isRootOrg: true })
            || (hr.organizationID && await Organization.findById(hr.organizationID))

        const ownerRole = await assignOwnerRole({
            userId: hr._id,
            userModel: 'HumanResources',
            orgIds: rootOrg ? [rootOrg._id] : [],
        })
        console.log(`[TENANT-OWNER] Assigned Owner role to ${ownerEmail} (${(ownerRole.permissions || []).length} permissions).`)
    } catch (err) {
        console.error('[TENANT-OWNER] bootstrap failed:', err.message)
    }
}
