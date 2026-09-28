import { Role } from "../models/Role.model.js";
import { Permission } from "../models/Permission.model.js";
import { PermissionAssignment } from "../models/PermissionAssignment.model.js";
import { AuthAuditLog } from "../models/AuthAuditLog.model.js";
import { AssignmentRule } from "../models/AssignmentRule.model.js";
import { Employee } from "../models/Employee.model.js";
import { getModel } from "./modelRegistry.js";
import { fetchDescendantOrganizationIds } from "./hierarchy.js";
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

// PII_SECURITY_HARDENING_PLAN.md Workstream A, Session 2 re-audit — legacy-role fallback for
// resolveMaskedFields below. `authorize()`'s own masked-fields step (this file's sibling logic
// inside authorizePermission.js) never runs for a caller with no PermissionAssignment document,
// which is most real traffic today (routes lean on authorizeOrRole's legacy-role bypass, or have
// no permission middleware at all — see the plan doc's "Session 2 re-audit" section). Without
// this fallback, every user still on the fixed-role system would never be masked no matter what
// a Role document says. Keyed on req.Role exactly as Auth.middleware.js sets it.
// Manager -> these 3 fields is a confirmed decision (asked explicitly before relying on it),
// not just a placeholder — Managers should not see direct reports' PAN/Aadhaar/bank account by
// default; an org can still override per-role via the existing Role management UI's
// maskedFields input for anyone who DOES have a PermissionAssignment.
const LEGACY_ROLE_DEFAULT_MASKED_FIELDS = {
    Manager: ['panNumber', 'aadharNumber', 'bankAccountNumber'],
};

/**
 * Resolves which Employee fields should be hidden from the current caller's response,
 * independent of whichever auth middleware ran on this route. Does the same
 * PermissionAssignment -> Role.maskedFields lookup authorize() does internally (also already
 * used standalone in SystemSettings.controller.js's HandleGetMyPermissions), but callable
 * directly by any controller — so it works uniformly whether the route uses authorize(),
 * authorizeOrRole() (which can skip the lookup entirely via its legacy-role bypass), or no
 * permission middleware at all (e.g. Manager/Team's self-scoped "my team" routes).
 */
export const resolveMaskedFields = async (req) => {
    try {
        const userId = req.userId || req.EMid || req.HRid || req.AdminId;
        if (!userId) return [];

        const assignment = await PermissionAssignment.findOne({ user: userId })
            .populate('roles', 'maskedFields')
            .lean();

        if (assignment) {
            return [...new Set(assignment.roles.flatMap(r => r.maskedFields || []))];
        }

        // No PermissionAssignment (legacy fixed-role user) — fall back to the hardcoded default
        // for their role string, if one exists.
        return LEGACY_ROLE_DEFAULT_MASKED_FIELDS[req.Role] || [];
    } catch (error) {
        console.error("[resolveMaskedFields] Error:", error.message);
        return [];
    }
};

// ABAC PII fields — same fields the rest of this workstream masks. Department/cost-center
// scope force-masks these specifically (not a role's whole maskedFields list) for a target
// outside the grant, on top of whatever the role's own list already says. `aadhaarNumber`
// (double-a, step 7) is the DEPENDENT'S own field, distinct from the employee's own
// `aadharNumber` (single-a) — maskResponseData matches by name at any nesting depth, so listing
// it here reaches dependents[].aadhaarNumber wherever it's present in a response, same as the
// top-level fields, with no extra plumbing.
const ABAC_SCOPED_PII_FIELDS = ['panNumber', 'aadharNumber', 'bankAccountNumber', 'ifscCode', 'aadhaarNumber'];

// Salary-figure field names this workstream's band-visibility check masks, across the response
// shapes it's wired into so far (Salary.controller.js's structure view, SalarySlipData's
// payslip). Extend this list as more sites adopt band-based masking.
const ABAC_SCOPED_SALARY_FIELDS = [
    'grossSalary', 'netSalary', 'netPay', 'finalPayableSalary',
    'ctcMonthly', 'ctcAnnual', 'totalEarnings', 'totalDeductions',
];

/**
 * ABAC (Docs/PII_SECURITY_HARDENING_PLAN.md) — resolves the caller's masking context ONCE per
 * request: the same role-derived base `maskedFields` resolveMaskedFields() returns, PLUS an
 * explicit department/cost-center grant (if configured) and the caller's OWN JobGrade level (if
 * they have an Employee record with one). Pass the returned context into
 * resolveMaskedFieldsForEmployee for EACH target employee in a response — that part is a pure,
 * synchronous, per-row function with no further DB calls, so masking a list of employees costs
 * exactly one extra query total (this function), not one per row.
 *
 * Department/cost-center is an EXPLICIT grant (PermissionAssignment.scopeDepartmentIDs /
 * scopeCostCenters) — unset/empty means "no restriction," identical to every call site's
 * behavior before this existed. Salary-band is deliberately a DIFFERENT, self-referential
 * mechanism (the user's own choice when this was scoped): the caller's own JobGrade.level, no
 * separate admin-configured grant. A caller with no JobGrade (HR/Admin have no jobGrade field at
 * all; an Employee who simply has none set) gets no band restriction — fail-open, the same
 * "no scoping signal = allow" convention isOrgInScope already documents for org scope.
 */
export const resolveMaskingContext = async (req) => {
    try {
        const userId = req.userId || req.EMid || req.HRid || req.AdminId;
        if (!userId) {
            return { baseMaskedFields: [], scopeDepartmentIDs: null, scopeCostCenters: null, ownJobGradeLevel: null };
        }

        const assignment = await PermissionAssignment.findOne({ user: userId })
            .populate('roles', 'maskedFields')
            .lean();

        const baseMaskedFields = assignment
            ? [...new Set(assignment.roles.flatMap(r => r.maskedFields || []))]
            : (LEGACY_ROLE_DEFAULT_MASKED_FIELDS[req.Role] || []);

        const scopeDepartmentIDs = assignment?.scopeDepartmentIDs?.length
            ? new Set(assignment.scopeDepartmentIDs.map(String))
            : null;
        const scopeCostCenters = assignment?.scopeCostCenters?.length
            ? new Set(assignment.scopeCostCenters)
            : null;

        let ownJobGradeLevel = null;
        if (req.EMid) {
            const self = await Employee.findById(req.EMid).select('jobGrade').populate('jobGrade', 'level').lean();
            ownJobGradeLevel = self?.jobGrade?.level ?? null;
        }

        return { baseMaskedFields, scopeDepartmentIDs, scopeCostCenters, ownJobGradeLevel };
    } catch (error) {
        console.error("[resolveMaskingContext] Error:", error.message);
        return { baseMaskedFields: [], scopeDepartmentIDs: null, scopeCostCenters: null, ownJobGradeLevel: null };
    }
};

/**
 * Pure, synchronous — derives the effective masked-fields list for ONE target employee from a
 * context already resolved by resolveMaskingContext. `targetEmployee` needs `department`
 * (populated or a bare ObjectId), `costCenter` (string), and — only if band-visibility matters —
 * `jobGrade` populated with `level`. Missing/unpopulated fields fail CLOSED for the department/
 * cost-center grant (no department on record + a grant configured = treated as outside the
 * grant, matches the target-not-in-scope branch) but fail OPEN for job grade (can't compare
 * without a level, so no band restriction is applied rather than guessing).
 */
export const resolveMaskedFieldsForEmployee = (context, targetEmployee) => {
    const fields = new Set(context.baseMaskedFields);

    if (context.scopeDepartmentIDs) {
        const deptId = targetEmployee?.department?._id?.toString() || targetEmployee?.department?.toString() || null;
        if (!deptId || !context.scopeDepartmentIDs.has(deptId)) {
            ABAC_SCOPED_PII_FIELDS.forEach(f => fields.add(f));
        }
    }
    if (context.scopeCostCenters) {
        const cc = targetEmployee?.costCenter || null;
        if (!cc || !context.scopeCostCenters.has(cc)) {
            ABAC_SCOPED_PII_FIELDS.forEach(f => fields.add(f));
        }
    }
    if (context.ownJobGradeLevel != null) {
        const targetLevel = targetEmployee?.jobGrade?.level;
        if (targetLevel != null && targetLevel > context.ownJobGradeLevel) {
            ABAC_SCOPED_SALARY_FIELDS.forEach(f => fields.add(f));
        }
    }

    return [...fields];
};

/**
 * Utility to masks sensitive data based on user permissions
 * Used at the end of controllers or via a global interceptor
 */
// Only plain objects (Mongoose lean sub-documents included) should be spread-cloned and
// recursed into below. A `Date`/`ObjectId`/`Buffer`/etc. is still `typeof === 'object'` but
// spreading one loses its value entirely (`{...new Date()}` === `{}` — Date/ObjectId store
// their value outside of enumerable own properties). Found by testing maskResponseData against
// real data before wiring it into a live response for the first time (PII_SECURITY_HARDENING_PLAN.md
// Session 2) — this function predates that session but had never actually been called anywhere,
// so nobody had run it against a real document and noticed every date/id silently turning into
// `{}`/`{buffer:...}`.
const isPlainObject = (v) => v !== null && typeof v === 'object' && v.constructor === Object;

export const maskResponseData = (data, maskedFields = []) => {
    if (!data || !maskedFields.length) return data;

    // Role.model.js's `maskedFields` schema forces `lowercase: true` on every entry, so
    // whatever a Role document stores is always lowercase (e.g. "pannumber") regardless of the
    // case it was written with — but real document keys are camelCase ("panNumber"). An exact
    // hasOwnProperty(field) check against the stored value would therefore never match anything
    // and silently mask nothing. Found by testing end to end against the local dev DB before
    // trusting this as "wired up" (PII_SECURITY_HARDENING_PLAN.md Session 2) — comparing
    // case-insensitively fixes it without touching the schema's existing lowercase behavior.
    const maskedFieldSet = new Set(maskedFields.map(f => String(f).toLowerCase()));

    const maskObject = (obj) => {
        if (Array.isArray(obj)) {
            return obj.map(item => maskObject(item));
        }
        // Hydrated Mongoose document — convert to a plain object first, then mask that.
        if (obj !== null && typeof obj === 'object' && typeof obj.toObject === 'function') {
            return maskObject(obj.toObject());
        }
        if (isPlainObject(obj)) {
            const maskedObj = { ...obj };
            Object.keys(maskedObj).forEach(key => {
                if (maskedFieldSet.has(key.toLowerCase())) delete maskedObj[key];
            });
            // Recurse into remaining plain-object/array values only — Dates, ObjectIds, etc.
            // pass through the isPlainObject check below unchanged instead of being spread.
            Object.keys(maskedObj).forEach(key => {
                maskedObj[key] = maskObject(maskedObj[key]);
            });
            return maskedObj;
        }
        // Date, ObjectId, string, number, boolean, null, Buffer, etc. — untouched.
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

        // SECURITY — matching used to be purely by department/designation document-ID
        // equality, with no check that the rule's own org actually covers this user's org.
        // A rule built against a SHARED, system-default department/designation (the same
        // doc reused across every org) would match employees in every org using that doc,
        // silently granting one org's rule-defined role to another org's employee. A rule
        // is only eligible if its own org is the user's org or an ancestor of it (the same
        // "Group parent-org rule cascades to descendants" convention used elsewhere).
        const userOrgId = user.organizationID?.toString();
        const ruleOrgDescendantsCache = new Map();
        const ruleCoversUserOrg = async (rule) => {
            const ruleOrgId = rule.organizationID?.toString();
            if (!ruleOrgId || !userOrgId) return false;
            if (ruleOrgId === userOrgId) return true;
            if (!ruleOrgDescendantsCache.has(ruleOrgId)) {
                ruleOrgDescendantsCache.set(ruleOrgId, await fetchDescendantOrganizationIds(ruleOrgId));
            }
            return ruleOrgDescendantsCache.get(ruleOrgId).includes(userOrgId);
        };

        for (const rule of rules) {
            if (!(await ruleCoversUserOrg(rule))) continue;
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
