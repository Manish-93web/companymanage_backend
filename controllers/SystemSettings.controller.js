import { PermissionAssignment } from "../models/PermissionAssignment.model.js";
import { AuthAuditLog } from "../models/AuthAuditLog.model.js";
import { seedPermissionsRegistry } from "../utils/seedPermissions.js";
import { 
    recalculateFlattenedPermissions, 
    syncPermissionCacheForRole, 
    syncAllAssignmentsGlobally,
    applyAssignmentRulesToUser,
    logAuthChange 
} from "../utils/authUtils.js";
import { Permission } from "../models/Permission.model.js";
import { Role } from "../models/Role.model.js";
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js";
import { fetchEntireTreeIds } from "../utils/hierarchy.js";

// ── RBAC ORG-SCOPE GUARD (DRY) ───────────────────────────────────────────────
// An Owner/HR may only manage roles & assignments within their own org tree
// (own org + descendants). DigitalBrandAI Admin is unrestricted.
//   getManageableOrgIds → null = unrestricted (Admin); [] = no org; else [orgId, ...descendants]
//   inScope(scopeIds, orgId) → true if Admin (null) or orgId is within the tree
const getManageableOrgIds = async (req) => {
    if (req.AdminId) return null;
    if (!req.ORGID) return [];
    return [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md
};
const inScope = (scopeIds, orgId) => scopeIds === null || (orgId != null && scopeIds.includes(orgId.toString()));

// Clone a shared (`organizationID: null`) role into `targetOrgId`, reusing an existing
// copy there if one already exists, and repoint every PermissionAssignment currently on
// the global role — for a user whose org falls in `scopeOrgIds` — onto the clone. Shared
// by the Owner/HR auto-clone path (HandleUpdateRole) and Admin's explicit "clone for one
// org" choice (§6b in Docs/ROLES_AND_PERMISSIONS.md).
const cloneGlobalRole = async (oldRole, targetOrgId, scopeOrgIds, req) => {
    let orgRole = await Role.findOne({ name: oldRole.name, organizationID: targetOrgId });
    if (orgRole) return orgRole;

    // This is a synchronous, user-facing request, so the clone path overlaps independent
    // DB round trips instead of awaiting them one at a time — measured >10s end-to-end
    // when this was fully sequential.
    const { Employee } = await import('../models/Employee.model.js');
    const { HumanResources } = await import('../models/HR.model.js');
    const orgUsersPromise = Promise.all([
        Employee.find({ organizationID: { $in: scopeOrgIds } }).select('_id').lean(),
        HumanResources.find({ organizationID: { $in: scopeOrgIds } }).select('_id').lean(),
    ]);

    // Prefer the org's own copy of the parent role (by name) if one already exists, so
    // inheritance keeps resolving once HandleGetRolesByOrg's dedup hides the global parent.
    let newParentRole = oldRole.parentRole || null;
    if (oldRole.parentRole) {
        const parentGlobal = await Role.findById(oldRole.parentRole).select('name').lean();
        if (parentGlobal) {
            const orgParent = await Role.findOne({ name: parentGlobal.name, organizationID: targetOrgId }).select('_id').lean();
            if (orgParent) newParentRole = orgParent._id;
        }
    }
    try {
        orgRole = await Role.create({
            name: oldRole.name,
            organizationID: targetOrgId,
            description: oldRole.description,
            permissions: oldRole.permissions,
            maskedFields: oldRole.maskedFields,
            parentRole: newParentRole,
            isSystemRole: false,
            isActive: true,
        });
    } catch (e) {
        if (e.code === 11000) {
            orgRole = await Role.findOne({ name: oldRole.name, organizationID: targetOrgId });
        } else {
            throw e;
        }
    }

    const [emps, hrs] = await orgUsersPromise;
    const empIds = emps.map(e => e._id);
    const hrIds = hrs.map(h => h._id);
    await Promise.all([['Employee', empIds], ['HumanResources', hrIds]].map(async ([userModel, ids]) => {
        const affected = await PermissionAssignment.find({ userModel, user: { $in: ids }, roles: oldRole._id }).select('user').lean();
        const affectedIds = affected.map(a => a.user);
        if (!affectedIds.length) return;
        // $pull and $addToSet touch different values on the same array field — safe to
        // fire together, MongoDB serializes per-document writes.
        await Promise.all([
            PermissionAssignment.updateMany({ userModel, user: { $in: affectedIds } }, { $pull: { roles: oldRole._id } }),
            PermissionAssignment.updateMany({ userModel, user: { $in: affectedIds } }, { $addToSet: { roles: orgRole._id } }),
        ]);
    }));

    await logAuthChange({
        performedBy: req.userId,
        performedByModel: req.AdminId ? 'Admin' : 'HumanResources',
        targetUser: orgRole._id,
        targetUserModel: 'Role',
        action: 'ROLE_ORG_CLONED',
        changes: { roleName: orgRole.name }
    });

    return orgRole;
};

// How many distinct orgs currently use `roleId` — via their Employee/HumanResources
// PermissionAssignment — used to warn an Admin before they edit a shared global role in
// place, since that role has no single "owning" org to fall back on (Admin has no
// req.ORGID) and the edit would otherwise silently change everyone's access at once.
const getRoleUsageOrgs = async (roleId) => {
    const { Employee } = await import('../models/Employee.model.js');
    const { HumanResources } = await import('../models/HR.model.js');
    const { Organization } = await import('../models/Organization.model.js');

    const assignments = await PermissionAssignment.find({ roles: roleId }).select('user userModel').lean();
    const empIds = assignments.filter(a => a.userModel === 'Employee').map(a => a.user);
    const hrIds = assignments.filter(a => a.userModel === 'HumanResources').map(a => a.user);

    const [emps, hrs] = await Promise.all([
        Employee.find({ _id: { $in: empIds } }).select('organizationID').lean(),
        HumanResources.find({ _id: { $in: hrIds } }).select('organizationID').lean(),
    ]);
    const orgIds = [...new Set([...emps, ...hrs].map(d => d.organizationID?.toString()).filter(Boolean))];
    const orgs = await Organization.find({ _id: { $in: orgIds } }).select('name').lean();
    return { count: orgs.length, orgs: orgs.map(o => ({ _id: o._id, name: o.name })) };
};

// Resolve a target user's organizationID (Employee/HR). Admin/unknown → null.
const getUserOrgId = async (userId, userModel) => {
    try {
        if (userModel === 'Employee') {
            const { Employee } = await import('../models/Employee.model.js');
            return (await Employee.findById(userId).select('organizationID').lean())?.organizationID || null;
        }
        if (userModel === 'HumanResources' || userModel === 'HR') {
            const { HumanResources } = await import('../models/HR.model.js');
            return (await HumanResources.findById(userId).select('organizationID').lean())?.organizationID || null;
        }
        return null;
    } catch { return null; }
};

// ── PERMISSION REGISTRY ──

export const HandleSeedPermissions = async (req, res) => {
    const result = await seedPermissionsRegistry();
    if (result.success) {
        return res.status(200).json({ success: true, message: "Permissions seeded successfully", data: result });
    } else {
        return res.status(500).json({ success: false, message: result.error });
    }
};

export const HandleGetPermissions = async (req, res) => {
    try {
        const permissions = await Permission.find().sort({ module: 1, 'uiConfig.sortOrder': 1 });
        return res.status(200).json({ success: true, data: permissions });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const HandleCreatePermission = async (req, res) => {
    try {
        const data = req.body;
        if (data.key) data.key = data.key.trim().toUpperCase();
        
        const permission = await Permission.create(data);
        return res.status(201).json({ success: true, data: permission });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const HandleUpdatePermission = async (req, res) => {
    try {
        const { id } = req.params;
        const data = req.body;
        if (data.key) data.key = data.key.trim().toUpperCase();

        const permission = await Permission.findByIdAndUpdate(id, data, { new: true });
        
        // CRITICAL: Any change to permission registry (like dependencies) 
        // requires a global re-flattening for all users.
        setImmediate(async () => {
             await syncAllAssignmentsGlobally();
        });

        return res.status(200).json({ success: true, data: permission });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const HandleDeletePermission = async (req, res) => {
    try {
        const { id } = req.params;
        const perm = await Permission.findById(id);
        if (!perm) return res.status(404).json({ success: false, message: "Permission not found" });

        const permKey = perm.key;

        // 1. Delete the permission record
        await Permission.findByIdAndDelete(id);

        // 2. Remove this key from all Roles (Clean Registry)
        await Role.updateMany(
            { permissions: permKey },
            { $pull: { permissions: permKey } }
        );

        // 3. Trigger Global Sync to clean up User Caches
        setImmediate(async () => {
             await syncAllAssignmentsGlobally();
        });

        return res.status(200).json({ success: true, message: "Permission deleted and system-wide sync triggered" });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── ROLE MANAGEMENT ──

export const HandleCreateRole = async (req, res) => {
    try {
        const { name, organizationID, permissions, description, parentRole, maskedFields } = req.body;
        // HR/Owner can only create roles for their OWN org (ignore any client-supplied orgID).
        // Admin may target any org or null (= global system role).
        const orgId = req.AdminId ? (organizationID || null) : req.ORGID;
        if (!req.AdminId && !orgId) {
            return res.status(400).json({ success: false, message: "No organization context for role creation." });
        }
        const role = await Role.create({ name, organizationID: orgId, permissions, description, parentRole, maskedFields });
        return res.status(201).json({ success: true, data: role });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const HandleUpdateRole = async (req, res) => {
    try {
        const { id } = req.params;
        const { name, permissions, description, parentRole, maskedFields, confirmGlobalEdit, cloneForOrgId } = req.body;

        const oldRole = await Role.findById(id).lean();
        if (!oldRole) return res.status(404).json({ success: false, message: "Role not found" });

        // Org-scope guard: HR/Owner may only edit roles inside their own org tree (not global/other-org).
        // A shared GLOBAL role (organizationID: null) is the special case: rather than 403, we
        // transparently clone it into the editor's own org (reusing an existing copy if one is
        // already there) and redirect the edit onto that copy — see docs in the plan for this
        // feature. Every other tenant's use of the original global row is untouched.
        const scopeIds = await getManageableOrgIds(req);
        let targetId = id;

        if (scopeIds !== null) { // non-Admin (Owner/HR) — always auto-clones, unchanged
            if (oldRole.organizationID === null) {
                const orgRole = await cloneGlobalRole(oldRole, req.ORGID, scopeIds, req);
                targetId = orgRole._id;
            } else if (!inScope(scopeIds, oldRole.organizationID)) {
                return res.status(403).json({ success: false, message: "You can only edit roles within your own organization." });
            }
            // else: already the org's own role — falls through to the normal in-place edit below
        } else if (req.AdminId && oldRole.organizationID === null) {
            // Admin editing a role shared by every tenant on the platform. Admin has no
            // req.ORGID to auto-clone into (unlike Owner/HR above), so an in-place edit here
            // used to silently change every org still on the global row at once — that's how
            // "HR Executive" drifted to include ORG_MANAGE/ROLE_MANAGE/full payroll over several
            // unrelated edits. Now it requires an explicit choice from the caller instead.
            if (cloneForOrgId) {
                const { fetchDescendantOrganizationIds } = await import('../utils/hierarchy.js');
                const scopeOrgIds = [cloneForOrgId, ...(await fetchDescendantOrganizationIds(cloneForOrgId)).map(String)];
                const orgRole = await cloneGlobalRole(oldRole, cloneForOrgId, scopeOrgIds, req);
                targetId = orgRole._id;
            } else if (!confirmGlobalEdit) {
                const usage = await getRoleUsageOrgs(oldRole._id);
                return res.status(409).json({
                    success: false,
                    needsConfirmation: true,
                    roleName: oldRole.name,
                    affectedOrgCount: usage.count,
                    affectedOrgs: usage.orgs,
                    message: `"${oldRole.name}" is a shared role currently used by ${usage.count} organization(s). Edit the shared copy (changes apply to all of them), or clone it for one organization instead?`
                });
            }
            // confirmGlobalEdit === true: fall through, targetId stays `id` — edits the
            // global row in place, same as before this change, but now a deliberate choice.
        }

        if (targetId === id && oldRole.isSystemRole && !req.AdminId) {
            return res.status(403).json({ success: false, message: "System roles can only be edited by a DigitalBrandAI administrator." });
        }

        const role = await Role.findByIdAndUpdate(targetId, {
            name, permissions, description, parentRole, maskedFields
        }, { new: true });

        // Compute permission diff for audit (before sync so we capture the delta)
        const oldPerms = oldRole.permissions || [];
        const newPerms = permissions || [];
        const added   = newPerms.filter(p => !oldPerms.includes(p));
        const removed = oldPerms.filter(p => !newPerms.includes(p));

        // Sync BEFORE responding — ensures User Provisioning reflects the update immediately
        await syncPermissionCacheForRole(role._id);

        await logAuthChange({
            performedBy: req.userId,
            performedByModel: req.AdminId ? 'Admin' : 'HumanResources',
            targetUser: role._id,
            targetUserModel: 'Role',
            action: 'ROLE_PERMISSIONS_UPDATED',
            changes: { permissionsAdded: added, permissionsRemoved: removed, roleName: role.name }
        });

        return res.status(200).json({ success: true, message: "Role updated and permissions synced", data: role });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const HandleGetRolesByOrg = async (req, res) => {
    try {
        const { organizationID } = req.query;
        const scopeIds = await getManageableOrgIds(req);
        let query;
        if (scopeIds === null) {
            // Admin: optional filter by requested org (+ global), else everything.
            query = organizationID ? { $or: [{ organizationID }, { organizationID: null }] } : {};
        } else {
            // HR/Owner: only their own org tree + global system roles (read-only reference).
            query = { $or: [{ organizationID: { $in: scopeIds } }, { organizationID: null }] };
        }

        const roles = await Role.find(query).populate('parentRole').populate('organizationID', 'name');

        // Dedup by name, preferring an org's own copy over the shared global default of the
        // same name — once an org has customized "HR Executive", the list should show that
        // copy INSTEAD OF the global one, not both. Only applies when the query is scoped to
        // one org's tree; skipped for Admin's unfiltered cross-tenant view, where two unrelated
        // orgs' same-named roles must stay distinct rows.
        const shouldDedup = scopeIds !== null || !!organizationID;
        if (!shouldDedup) {
            return res.status(200).json({ success: true, data: roles });
        }

        const preferred = new Map();
        for (const r of roles) {
            const existing = preferred.get(r.name);
            if (!existing || (existing.organizationID === null && r.organizationID !== null)) {
                preferred.set(r.name, r);
            }
        }

        return res.status(200).json({ success: true, data: [...preferred.values()] });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── ASSIGNMENT & CACHING ──

export const HandleAssignPermissions = async (req, res) => {
    try {
        const { userId, userModel, roles, scopeOrganizationIDs, customPermissions, deniedPermissions, excludeOwnOrgFromScope, scopeDepartmentIDs, scopeCostCenters } = req.body;

        // Org-scope guard for HR/Owner: target user must be in their org tree, assigned roles must be
        // own-org or global, and any scope orgs are clamped to their tree. Admin = unrestricted.
        const scopeIds = await getManageableOrgIds(req);
        const targetOrg = await getUserOrgId(userId, userModel);
        let finalScopeOrgIds = scopeOrganizationIDs;
        if (scopeIds !== null) {
            if (!inScope(scopeIds, targetOrg)) {
                return res.status(403).json({ success: false, message: "You can only assign roles to users within your own organization." });
            }
            if (roles?.length) {
                const roleDocs = await Role.find({ _id: { $in: roles } }).select('organizationID').lean();
                const badRole = roleDocs.find(r => r.organizationID != null && !inScope(scopeIds, r.organizationID));
                if (badRole) {
                    return res.status(403).json({ success: false, message: "You can only assign roles from your own organization (or global roles)." });
                }
            }
        }

        // Same-group validation — a scope grant is only ever meaningful as "an arbitrary
        // subset of sibling companies under one Group" (docs/ORG_SCOPE.md); an org outside
        // the target user's own group/tenant would be a cross-tenant leak, exactly the bug
        // class this codebase's org-scope audit exists to prevent. Applied for EVERY caller,
        // Admin included — there's no legitimate cross-group scope grant. Fails loud (400,
        // names the offending orgs) instead of silently dropping them.
        if (Array.isArray(scopeOrganizationIDs) && scopeOrganizationIDs.length > 0 && targetOrg) {
            const groupTreeIds = new Set(await fetchEntireTreeIds(targetOrg));
            const outOfGroup = [...new Set(scopeOrganizationIDs.map(String))].filter(id => !groupTreeIds.has(id));
            if (outOfGroup.length > 0) {
                return res.status(400).json({ success: false, message: `Scope must be within the same group as the user's own organization. Not in that group: ${outOfGroup.join(", ")}` });
            }
        }

        // Caller-scope clamp for a non-Admin caller — fails loud instead of silently
        // dropping: a caller trying to grant scope over an org outside their OWN authority
        // now gets a clear 403 naming what was rejected, not a request that quietly succeeds
        // with less than what they asked for.
        if (scopeIds !== null && Array.isArray(scopeOrganizationIDs) && scopeOrganizationIDs.length > 0) {
            const outOfCallerScope = [...new Set(scopeOrganizationIDs.map(String))].filter(o => !inScope(scopeIds, o));
            if (outOfCallerScope.length > 0) {
                return res.status(403).json({ success: false, message: `You are not authorized to grant scope over: ${outOfCallerScope.join(", ")}` });
            }
        }

        // 0. CAPTURE OLD STATE FOR AUDIT
        const oldAssignment = await PermissionAssignment.findOne({ user: userId, userModel }).lean();
        const oldRoles = oldAssignment ? oldAssignment.roles : [];

        // PRESERVE an existing multi-org grant when the caller isn't managing scope.
        //
        // Several dialogs (Create HR, Edit HR profile, the HR-create toast flow) call this
        // endpoint purely to set ROLES, and send `scopeOrganizationIDs: [theirSingleOrgId]`
        // as a side effect. Writing that unconditionally silently SHRANK a deliberate
        // multi-org grant (e.g. "manages 3 of 5 sibling companies", set in Access Control
        // Hub) back down to one org — the grant would just quietly stop working the next
        // time anyone edited that user's basic profile.
        //
        // Rule: only overwrite scope when the caller explicitly supplies an array. Omitting
        // the field (or sending a non-array) now means "leave scope alone". Access Control
        // Hub always sends an explicit array, so managing scope there still works — including
        // clearing it, by sending [].
        if (!Array.isArray(scopeOrganizationIDs) && oldAssignment) {
            finalScopeOrgIds = oldAssignment.scopeOrganizationIDs || [];
        }

        // Same preserve rule as scopeOrganizationIDs above — dialogs that call this
        // endpoint purely to set roles never send this field, so omitting it must mean
        // "leave it alone", not "reset to false".
        let finalExcludeOwnOrg = excludeOwnOrgFromScope;
        if (typeof excludeOwnOrgFromScope !== 'boolean' && oldAssignment) {
            finalExcludeOwnOrg = oldAssignment.excludeOwnOrgFromScope ?? false;
        }

        // ABAC (Docs/PII_SECURITY_HARDENING_PLAN.md) — same preserve rule as scopeOrganizationIDs
        // above: dialogs that call this endpoint purely to set roles never send these fields, so
        // omitting them must mean "leave alone", not "reset to unrestricted".
        let finalScopeDepartmentIDs = scopeDepartmentIDs;
        if (!Array.isArray(scopeDepartmentIDs) && oldAssignment) {
            finalScopeDepartmentIDs = oldAssignment.scopeDepartmentIDs || [];
        }
        let finalScopeCostCenters = scopeCostCenters;
        if (!Array.isArray(scopeCostCenters) && oldAssignment) {
            finalScopeCostCenters = oldAssignment.scopeCostCenters || [];
        }

        // 1. Calculate Flattened Permissions (The Speed Cache) via Utility (Now with Auto-Dependencies!)
        const flattenedPermissions = await recalculateFlattenedPermissions(roles, customPermissions, deniedPermissions);

        const assignment = await PermissionAssignment.findOneAndUpdate(
            { user: userId, userModel },
            {
                roles,
                scopeOrganizationIDs: finalScopeOrgIds,
                excludeOwnOrgFromScope: finalExcludeOwnOrg,
                scopeDepartmentIDs: finalScopeDepartmentIDs,
                scopeCostCenters: finalScopeCostCenters,
                customPermissions,
                deniedPermissions,
                flattenedPermissions,
                // Assigning permissions REACTIVATES the assignment. Both runtime lookups
                // (authorizePermission's findOne and Auth.middleware's attachScope) filter on
                // `isActive: true`, while the employee-update path could set it false. Without
                // this line an assignment that got deactivated was UNRECOVERABLE from the UI:
                // an admin would tick the role, hit Save, and the user still had no
                // permissions and no org grant, with nothing on screen explaining why.
                isActive: true,
                lastUpdatedBy: req.userId,
                lastUpdatedByModel: req.AdminId ? 'Admin' : 'HumanResources'
            },
            { upsert: true, new: true }
        );

        // 2. Log Audit Trail WITH COMPARISON
        await logAuthChange({
            performedBy: req.userId,
            performedByModel: req.AdminId ? 'Admin' : 'HumanResources',
            targetUser: userId,
            targetUserModel: userModel,
            action: oldAssignment ? 'ROLE_ASSIGNED' : 'INITIAL_ASSIGNMENT',
            changes: { 
                oldRoles: oldRoles,
                newRoles: roles, 
                customPermissions 
            },
            ipAddress: req.ip || req.connection.remoteAddress,
            userAgent: req.headers['user-agent']
        });

        return res.status(200).json({ success: true, data: assignment });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * Endpoint for Frontend to get Sidebar config dynamically
 * Returns only modules and paths authorized for the user
 */
export const HandleGetMyDynamicSidebar = async (req, res) => {
    try {
        const userId = req.userId || req.EMid || req.HRid || req.AdminId;
        const assignment = await PermissionAssignment.findOne({ user: userId }).lean();
        
        if (!assignment && req.AdminId) {
            // Super admin placeholder if no assignment - typically they get everything
            const allPermsWithUI = await Permission.find({ 'uiConfig.isVisibleInSidebar': true }).sort({ module: 1, 'uiConfig.sortOrder': 1 });
            return res.status(200).json({ success: true, data: allPermsWithUI });
        }

        if (!assignment) return res.status(200).json({ success: true, data: [] });

        const myPerms = assignment.flattenedPermissions;
        const authorizedUI = await Permission.find({ 
            key: { $in: myPerms },
            'uiConfig.isVisibleInSidebar': true 
        }).sort({ module: 1, 'uiConfig.sortOrder': 1 });

        return res.status(200).json({ success: true, data: authorizedUI });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * Get full authorization profile of the current logged-in user
 */
export const HandleGetMyPermissions = async (req, res) => {
    try {
        const userId = req.userId || req.EMid || req.HRid || req.AdminId;
        const assignment = await PermissionAssignment.findOne({ user: userId })
            .populate('roles', 'name maskedFields')
            .lean();

        if (!assignment) {
            // Legacy fallbacks if no dynamic setup
            if (req.AdminId) return res.json({ success: true, isSuperAdmin: true, permissions: ['*'], maskedFields: [], roleNames: [] });
            return res.json({ success: true, permissions: [], maskedFields: [], roleNames: [] });
        }

        return res.status(200).json({
            success: true,
            permissions: assignment.flattenedPermissions,
            maskedFields: assignment.roles.flatMap(r => r.maskedFields || []),
            roleNames: (assignment.roles || []).map(r => r.name).filter(Boolean),
            scopes: assignment.scopeOrganizationIDs,
            validUntil: assignment.validUntil
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const HandleDeleteRole = async (req, res) => {
    try {
        const { id } = req.params;

        const role = await Role.findById(id).lean();
        if (!role) return res.status(404).json({ success: false, message: "Role not found" });

        // Org-scope guard: HR/Owner may only delete roles in their own org tree; never system/global roles.
        const scopeIds = await getManageableOrgIds(req);
        if (!inScope(scopeIds, role.organizationID)) {
            return res.status(403).json({ success: false, message: "You can only delete roles within your own organization." });
        }
        if (role.isSystemRole && !req.AdminId) {
            return res.status(403).json({ success: false, message: "System roles cannot be deleted." });
        }

        // Safety: Check if role is in use
        const isInUse = await PermissionAssignment.findOne({ roles: id });
        if (isInUse) {
            return res.status(400).json({ success: false, message: "Cannot delete role while it is assigned to users." });
        }

        await Role.findByIdAndDelete(id);
        return res.status(200).json({ success: true, message: "Role deleted successfully" });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const HandleGetUserPermissions = async (req, res) => {
    try {
        const { userId } = req.params;
        const assignment = await PermissionAssignment.findOne({ user: userId })
            .populate('roles', 'name maskedFields')
            .lean();

        if (!assignment) return res.json({ success: true, permissions: [], maskedFields: [] });

        return res.status(200).json({
            success: true,
            permissions: assignment.flattenedPermissions,
            maskedFields: assignment.roles.flatMap(r => r.maskedFields || []),
            scopes: assignment.scopeOrganizationIDs,
            excludeOwnOrgFromScope: assignment.excludeOwnOrgFromScope ?? false
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const HandleGetUserAssignment = async (req, res) => {
    try {
        const { userId } = req.params;
        const assignment = await PermissionAssignment.findOne({ user: userId })
            .populate('roles', '_id name parentRole permissions')
            .lean();

        return res.status(200).json({ success: true, data: assignment || null });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const HandleGetAuthAuditLogs = async (req, res) => {
    try {
        const logs = await AuthAuditLog.find()
            .populate('performedBy', 'firstname lastname email')
            .populate('targetUser', 'firstname lastname email')
            .populate('changes.oldRoles', 'name')
            .populate('changes.newRoles', 'name')
            .sort({ createdAt: -1 })
            .limit(100);
        return res.status(200).json({ success: true, data: logs });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const HandleApplyAutoRules = async (req, res) => {
    try {
        const { userId, userModel } = req.params;
        const result = await applyAssignmentRulesToUser(userId, userModel || 'Employee');
        if (result) {
            return res.status(200).json({ success: true, message: "Auto-assignment rules applied successfully" });
        } else {
            return res.status(200).json({ success: false, message: "No matching rules found for this user" });
        }
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};
