import { Role } from "../models/Role.model.js";
import { Permission } from "../models/Permission.model.js";
import { PermissionAssignment } from "../models/PermissionAssignment.model.js";
import { AuthAuditLog } from "../models/AuthAuditLog.model.js";
import { AssignmentRule } from "../models/AssignmentRule.model.js";
import { getModel } from "./modelRegistry.js";
import mongoose from 'mongoose';

/**
 * Recursively resolves all permissions for a role, including inherited ones
 */
export const resolveAllRolePermissions = async (roleId, visited = new Set()) => {
    if (visited.has(roleId.toString())) return [];
    visited.add(roleId.toString());

    const role = await Role.findById(roleId).lean();
    if (!role) return [];

    let perms = [...(role.permissions || [])];
    if (role.parentRole) {
        const inherited = await resolveAllRolePermissions(role.parentRole, visited);
        perms = [...perms, ...inherited];
    }
    return perms;
};

/**
 * Utility to masks sensitive data based on user permissions
 * Used at the end of controllers or via a global interceptor
 */
export const maskResponseData = (data, maskedFields = []) => {
    if (!data || !maskedFields.length) return data;

    const maskObject = (obj) => {
        if (Array.isArray(obj)) {
            return obj.map(item => maskObject(item));
        } else if (obj !== null && typeof obj === 'object') {
            const maskedObj = { ...obj };
            // Handle Mongoose documents
            if (typeof obj.toObject === 'function') {
                const leanObj = obj.toObject();
                maskedFields.forEach(field => {
                    if (leanObj.hasOwnProperty(field)) {
                        delete leanObj[field];
                    }
                });
                // Recursive check for nested objects
                Object.keys(leanObj).forEach(key => {
                    leanObj[key] = maskObject(leanObj[key]);
                });
                return leanObj;
            }

            maskedFields.forEach(field => {
                if (maskedObj.hasOwnProperty(field)) {
                    delete maskedObj[field];
                }
            });
            
            // Recursive check
            Object.keys(maskedObj).forEach(key => {
                maskedObj[key] = maskObject(maskedObj[key]);
            });
            
            return maskedObj;
        }
        return obj;
    };

    return maskObject(data);
};

/**
 * Recalculates and updates the flattenedPermissions cache for ALL users 
 * who are affected by a change in a specific role (including all sub-roles).
 */
export const syncPermissionCacheForRole = async (roleId) => {
    try {
        console.log(`[AUTH-SYNC] Deep-syncing hierarchy for Role: ${roleId}`);
        
        // 1. Recursive helper to find all roles that inherit from this one (the whole family tree)
        const findDescendantRoles = async (parentId, allDescendants = new Set()) => {
            const children = await Role.find({ parentRole: parentId }).select('_id').lean();
            for (const child of children) {
                if (!allDescendants.has(child._id.toString())) {
                    allDescendants.add(child._id.toString());
                    await findDescendantRoles(child._id, allDescendants);
                }
            }
            return allDescendants;
        };

        const descendantRoleIdsStrings = await findDescendantRoles(roleId);
        const affectedRoleIds = [roleId, ...Array.from(descendantRoleIdsStrings)];

        // 2. Find all assignments linked to ANY of these roles
        const assignments = await PermissionAssignment.find({ 
            roles: { $in: affectedRoleIds } 
        });

        console.log(`[AUTH-SYNC] Found ${assignments.length} assignments across the inheritance forest.`);

        // 3. Trigger re-calculation for each assignment
        for (const assignment of assignments) {
            const newFlattened = await recalculateFlattenedPermissions(
                assignment.roles, 
                assignment.customPermissions, 
                assignment.deniedPermissions
            );
            
            await PermissionAssignment.updateOne(
                { _id: assignment._id },
                { $set: { flattenedPermissions: newFlattened } }
            );
        }
        
        return true;
    } catch (error) {
        console.error("[AUTH-SYNC] Error:", error.message);
        return false;
    }
};

/**
 * Triggers a GLOBAL refresh for ALL permission assignments in the system.
 * Use this only when core Permission Registry or Dependencies change.
 */
export const syncAllAssignmentsGlobally = async () => {
    try {
        console.log(`[AUTH-GLOBAL-SYNC] Starting global permission refresh...`);
        const BATCH_SIZE = 20;
        let processed = 0;

        const assignments = await PermissionAssignment.find({ isActive: true }).select('_id roles customPermissions deniedPermissions').lean();

        for (let i = 0; i < assignments.length; i += BATCH_SIZE) {
            const batch = assignments.slice(i, i + BATCH_SIZE);
            await Promise.all(batch.map(async (assignment) => {
                const newFlattened = await recalculateFlattenedPermissions(
                    assignment.roles,
                    assignment.customPermissions,
                    assignment.deniedPermissions
                );
                await PermissionAssignment.updateOne(
                    { _id: assignment._id },
                    { $set: { flattenedPermissions: newFlattened } }
                );
            }));
            processed += batch.length;
            console.log(`[AUTH-GLOBAL-SYNC] Progress: ${processed}/${assignments.length}`);
        }

        console.log(`[AUTH-GLOBAL-SYNC] Finished. Processed ${processed} users.`);
        return true;
    } catch (error) {
        console.error("[AUTH-GLOBAL-SYNC] Failed:", error.message);
        return false;
    }
};

/**
 * Automatically evaluates assignment rules against a user's attributes (Dept/Desg)
 * and provisions the appropriate roles.
 */
/**
 * Collect self + all ancestor IDs by walking parentField chain.
 * e.g. "IT-Frontend" → ["IT-Frontend", "IT", "Engineering"]
 */
const getAncestorChain = async (id, Model, parentField) => {
    const ids = new Set();
    let current = await Model.findById(id).select(`_id ${parentField}`).lean();
    while (current) {
        ids.add(current._id.toString());
        const parentRef = current[parentField];
        const parentId  = parentRef?._id || parentRef || null;
        if (!parentId) break;
        current = await Model.findById(parentId).select(`_id ${parentField}`).lean();
    }
    return ids;
};

export const applyAssignmentRulesToUser = async (userId, userModel = 'Employee') => {
    try {
        console.log(`[AUTH-AUTO] Checking rules for User: ${userId}`);

        // 1. Fetch user data (models resolved on the active tenant connection)
        const User = getModel(userModel);
        const user = await User.findById(userId).populate('department designation');
        if (!user) return false;

        // Pre-build ancestor chains for user's dept and desig (includes self + all parents)
        const Department  = getModel('Department');
        const Designation = getModel('Designation');

        const userDeptAncestors  = user.department?._id
            ? await getAncestorChain(user.department._id, Department,  'parentDepartment')
            : new Set();
        const userDesigAncestors = user.designation?._id
            ? await getAncestorChain(user.designation._id, Designation, 'parentDesignation')
            : new Set();

        // 2. Find matching rules sorted by priority (highest first)
        const rules = await AssignmentRule.find({ isActive: true }).sort({ priority: -1 });
        let matchedRoleIds = [];

        for (const rule of rules) {
            const { criteria } = rule;
            let isMatch = true;

            // Rule's dept list — user matches if their dept OR any of its ancestors is in the list
            // e.g. rule targets "IT Dept" → also matches users in "IT-Frontend" (sub-dept of IT)
            if (criteria.departmentIDs?.length > 0) {
                const match = criteria.departmentIDs.some(id => userDeptAncestors.has(id.toString()));
                if (!match) isMatch = false;
            }
            // Same logic for designations
            if (criteria.designationIDs?.length > 0) {
                const match = criteria.designationIDs.some(id => userDesigAncestors.has(id.toString()));
                if (!match) isMatch = false;
            }
            if (criteria.jobGrades?.length > 0 && !criteria.jobGrades.includes(user.jobGrade)) isMatch = false;
            if (criteria.employeeStatus && user.employeeStatus !== criteria.employeeStatus) isMatch = false;
            if (criteria.employmentType && user.employmentType !== criteria.employmentType) isMatch = false;

            if (isMatch) matchedRoleIds.push(rule.targetRoleID);
        }

        if (matchedRoleIds.length === 0) return false;

        // 3. Apply roles — collect unique scope org IDs from matched rules
        const matchedRules = rules.filter(r => matchedRoleIds.some(id => id.toString() === r.targetRoleID.toString()));
        const scopeOrganizationIDs = [...new Set(matchedRules.map(r => r.scopeOrganizationID?.toString()).filter(Boolean))];
        const flattenedPermissions = await recalculateFlattenedPermissions(matchedRoleIds, [], []);

        await PermissionAssignment.findOneAndUpdate(
            { user: userId, userModel },
            {
                roles: matchedRoleIds,
                scopeOrganizationIDs,
                flattenedPermissions,
                lastUpdatedBy: null,
                lastUpdatedByModel: 'Admin'
            },
            { upsert: true }
        );

        console.log(`[AUTH-AUTO] Successfully assigned ${matchedRoleIds.length} roles via automation.`);
        return true;
    } catch (error) {
        console.error("[AUTH-AUTO] Error:", error.message);
        return false;
    }
};

/**
 * Re-shaper to calculate flattened permissions for an assignment
 * Includes Role inheritance + Dependency recursion + Custom overrides
 */
export const recalculateFlattenedPermissions = async (roles, customPermissions, deniedPermissions) => {
    let allPermsSet = new Set();
        
    // 1. Collect all permissions from roles (including inheritance)
    for (const roleId of roles) {
        const perms = await resolveAllRolePermissions(roleId);
        perms.forEach(p => allPermsSet.add(p));
    }

    // 2. Add custom perms
    if (customPermissions) customPermissions.forEach(p => allPermsSet.add(p));
    
    // 3. RECURSIVE DEPENDENCY RESOLUTION
    // If user has 'LOCK', they must get 'VIEW' automatically
    const resolveDependencies = async (keys, visited = new Set()) => {
        let expanded = new Set(keys);
        
        for (const key of keys) {
            const normalizedKey = key.toUpperCase();
            if (visited.has(normalizedKey)) continue;
            visited.add(normalizedKey);

            const perm = await Permission.findOne({ key: normalizedKey }).lean();
            if (perm && perm.dependencies && perm.dependencies.length > 0) {
                const subDeps = await resolveDependencies(perm.dependencies, visited);
                subDeps.forEach(d => expanded.add(d.toUpperCase()));
            }
        }
        return expanded;
    };

    const finalPermsWithDeps = await resolveDependencies(Array.from(allPermsSet));

    // 4. Remove denied ones (Explicit deny has highest priority)
    if (deniedPermissions) deniedPermissions.forEach(p => finalPermsWithDeps.delete(p));

    return Array.from(finalPermsWithDeps);
};

/**
 * Log an authorization change to the audit trail
 */
export const logAuthChange = async (meta) => {
    try {
        await AuthAuditLog.create(meta);
    } catch (e) {
        console.error("Auth Audit Logging Failed:", e.message, JSON.stringify(meta, null, 2));
    }
};
