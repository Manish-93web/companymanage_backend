import mongoose from "mongoose"
import { Role } from "../models/Role.model.js"
import { PermissionAssignment } from "../models/PermissionAssignment.model.js"
import { getModel } from "./modelRegistry.js"

/**
 * Find the seeded global "Owner" super-role for the CURRENT DB connection.
 * seedDefaultRoles seeds it (name:'Owner', organizationID:null, every permission key)
 * on every boot — present in both the shared control-plane and each dedicated tenant DB.
 */
export const findOwnerRole = () => Role.findOne({ name: 'Owner', organizationID: null })

/**
 * assignOwnerRole — grant the global "Owner" super-role to a user, scoped to the given
 * organization(s). Single source of truth for every place an Owner is minted:
 *   - dedicated-tenant bootstrap        (tenantOwnerBootstrap.js)
 *   - shared-DB "Create Owner Account"  (Owner.controller.js → HandleCreateOrgOwner)
 *   - HR create/update "Make Owner"     (frontend → /system-settings/assign-permissions)
 *
 * Upserts the one-per-user PermissionAssignment doc (unique {user,userModel}). Owner
 * already carries every permission key, so its permissions are flattened directly
 * (no dependency resolution needed — it's already the full set).
 *
 * `merge` matters when the user may ALREADY hold roles or own other organizations:
 *   false (default) — replaces roles + scope. Correct when minting a brand-new owner, which
 *                     is what every original caller does (the user is created moments before).
 *   true            — unions the Owner role and orgIds into what's already there. Required for
 *                     "make this existing user an Owner too": replacing would silently strip
 *                     the other organizations they own and any non-Owner roles they hold.
 * For a user with no existing assignment the two are identical.
 *
 * @param {Object}   opts
 * @param {String}   opts.userId      target user _id
 * @param {String}  [opts.userModel]  'HumanResources' (default) | 'Employee' | 'Admin'
 * @param {Array}   [opts.orgIds]     org scope for the assignment
 * @param {Object}  [opts.actor]      { id, model } of who is granting (audit)
 * @param {Boolean} [opts.merge]      union with the existing assignment instead of replacing
 * @returns {Promise<Object>} the Owner Role doc
 * @throws  if the Owner role isn't seeded in this DB
 */
export const assignOwnerRole = async ({ userId, userModel = 'HumanResources', orgIds = [], actor = null, merge = false }) => {
    const ownerRole = await findOwnerRole()
    if (!ownerRole) throw new Error('Owner role is not seeded in this database')

    const existing = merge
        ? await PermissionAssignment.findOne({ user: userId, userModel }).lean()
        : null

    const roles = merge
        ? [...new Set([...(existing?.roles || []).map(String), ownerRole._id.toString()])]
        : [ownerRole._id]

    // A scope that is already EMPTY means group-wide (owns every org) — keep it empty rather
    // than narrowing them down to just the org being added.
    const alreadyGlobal = merge && existing && (existing.scopeOrganizationIDs || []).length === 0
    const scopeOrganizationIDs = alreadyGlobal
        ? []
        : merge
            ? [...new Set([...(existing?.scopeOrganizationIDs || []).map(String), ...(orgIds || []).filter(Boolean).map(String)])]
            : (orgIds || []).filter(Boolean)

    const set = {
        roles,
        scopeOrganizationIDs,
        // Owner already carries every permission key, so the union is just Owner's set.
        flattenedPermissions: [...new Set([
            ...(merge ? (existing?.flattenedPermissions || []) : []),
            ...(ownerRole.permissions || []),
        ])],
        isActive: true,
    }
    if (actor?.id) {
        set.lastUpdatedBy = actor.id
        set.lastUpdatedByModel = actor.model || 'Admin'
    }

    await PermissionAssignment.findOneAndUpdate(
        { user: userId, userModel },
        { $set: set },
        { upsert: true, new: true }
    )
    return ownerRole
}

/**
 * findOwnersForOrg — every user holding the Owner role over `organizationID`, with the contact
 * details a notification channel needs. The inverse of assignOwnerRole, so it covers BOTH mint
 * paths (the Owner form at org-create, and "Make this User Owner" on HR create) without caring
 * which one was used.
 *
 * Hierarchy note: an assignment with an EMPTY scopeOrganizationIDs is a global/group-wide Owner
 * (that is what an empty scope means to assignOwnerRole), so they match every org — matching
 * how the RBAC guards read the same field.
 *
 * @param {String|ObjectId} organizationID
 * @returns {Promise<Array<{_id, name, contactnumber, userModel}>>} deduped; users with no
 *          contact number are dropped by the caller, not here.
 */
export const findOwnersForOrg = async (organizationID) => {
    if (!organizationID) return []
    const ownerRole = await findOwnerRole()
    if (!ownerRole) return []

    const orgId = new mongoose.Types.ObjectId(organizationID.toString())
    const assignments = await PermissionAssignment.find({
        roles: ownerRole._id,
        isActive: true,
        $or: [{ scopeOrganizationIDs: orgId }, { scopeOrganizationIDs: { $size: 0 } }],
    }).select("user userModel").lean()
    if (!assignments.length) return []

    // Owners can live in different collections (HR / Employee / Admin) — group by model so each
    // is a single query rather than one per assignment.
    const byModel = new Map()
    for (const a of assignments) {
        if (!a.user) continue
        const m = a.userModel || "HumanResources"
        if (!byModel.has(m)) byModel.set(m, [])
        byModel.get(m).push(a.user)
    }

    const out = []
    const seen = new Set()
    for (const [modelName, ids] of byModel) {
        let Model
        try {
            // getModel (not mongoose.model) — resolves on the ACTIVE tenant connection, so this
            // stays correct for dedicated-DB tenants instead of reading the control-plane DB.
            Model = getModel(modelName)
        } catch {
            continue // model not registered on this connection — skip rather than throw
        }
        const docs = await Model.find({ _id: { $in: ids } })
            .select("firstname lastname contactnumber email")
            .lean()
        for (const d of docs) {
            const key = d._id.toString()
            if (seen.has(key)) continue
            seen.add(key)
            out.push({
                _id: d._id,
                name: [d.firstname, d.lastname].filter(Boolean).join(" ") || "Owner",
                contactnumber: d.contactnumber || "",
                email: d.email || "",
                userModel: modelName,
            })
        }
    }
    return out
}
