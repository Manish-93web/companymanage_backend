import mongoose from "mongoose";
import { Employee } from "../models/Employee.model.js";
import { Organization } from "../models/Organization.model.js";
import { fetchAncestorOrganizationIds, fetchEntireTreeIds, resolveInheritedOrgFlag } from "./hierarchy.js";
import { memoryCache } from "./cache.js";

const CROSS_ORG_GATE_TTL = 15; // minutes — mirrors hierarchy.js FLAG_TTL; admin-rare setting

/**
 * Clears the cached requiresCrossOrgApproval result for an org. Call whenever
 * Organization.requireCrossOrgApproval (or parentOrganization) changes.
 */
export const clearCrossOrgApprovalCache = (orgId) => {
    memoryCache.deleteByPrefix(`CrossOrgGate:`);
};

/**
 * Resolve whether this employee's org (or any ancestor) requires parent-HR sign-off for
 * cross-org manager assignments. Used to short-circuit Create/Update/Transfer flows —
 * when true, the controller should create a CrossOrgApproval record instead of writing.
 */
export const requiresCrossOrgApproval = async (employeeOrgId) => {
    const idStr = employeeOrgId?.toString();
    const cacheKey = `CrossOrgGate:${idStr}`;
    const cached = memoryCache.get(cacheKey);
    if (cached !== null) return cached.value;

    const selfOrg = await Organization.findById(employeeOrgId).select("requireCrossOrgApproval parentOrganization").lean();
    let result = false;
    if (selfOrg?.requireCrossOrgApproval) {
        result = true;
    } else {
        let currentId = selfOrg?.parentOrganization;
        const visited = new Set([idStr]);
        while (currentId && !visited.has(currentId.toString())) {
            visited.add(currentId.toString());
            const parent = await Organization.findById(currentId).select("requireCrossOrgApproval parentOrganization").lean();
            if (!parent) break;
            if (parent.requireCrossOrgApproval) { result = true; break; }
            currentId = parent.parentOrganization;
        }
    }
    memoryCache.set(cacheKey, { value: result }, CROSS_ORG_GATE_TTL);
    return result;
};

/**
 * Resolves the set of org IDs from which `employeeOrgId` may pick reporting managers,
 * given the employee's target role. Encodes policy:
 *   - employeeRole === "HR" → entire tree (Central HR model, overrides org flag)
 *   - else → entire tree iff resolved allowCrossOrgManagers policy is true
 *            (walks up parent chain for nearest explicit value; default false)
 *
 * Returns { allowedOrgIds: string[], scopeReason: string, crossOrgEnabled: bool, defaultScopeIds: Set<string> }
 * `defaultScopeIds` is always [employeeOrg + ancestors] and can be used to flag a manager
 * as "cross-org" relative to the employee even when the broader scope permits it.
 */
export const resolveManagerScope = async (employeeOrgId, employeeRole) => {
    const ancestorIds = await fetchAncestorOrganizationIds(employeeOrgId);
    const defaultScopeIds = new Set([employeeOrgId.toString(), ...ancestorIds.map(String)]);

    const isHRTarget = employeeRole === "HR";
    const crossOrgEnabled = isHRTarget
        ? true
        : await resolveInheritedOrgFlag(employeeOrgId, "allowCrossOrgManagers", false);

    const allowedOrgIds = crossOrgEnabled
        ? await fetchEntireTreeIds(employeeOrgId)
        : [...defaultScopeIds];

    return {
        allowedOrgIds,
        scopeReason: isHRTarget ? "hr-central" : (crossOrgEnabled ? "policy-enabled" : "default"),
        crossOrgEnabled,
        defaultScopeIds
    };
};

/**
 * Validates a list of manager IDs against the policy scope for the given employee org + role.
 * - All managers must exist and be Active.
 * - HR targets may only have HR/Admin as managers (Central HR chain).
 * - Other targets may have Manager/HR/Admin.
 * - Manager's organizationID must be in the allowed scope.
 * - Circular check: a manager cannot be a descendant in the reporting chain of the
 *   employee being validated (`selfEmployeeId`, optional — pass for edits/transfers).
 *
 * Returns { valid: boolean, errors: string[], managers: [populated docs], crossOrgAssignments: [{managerId, managerOrgId}] }.
 * Does NOT throw — callers decide to 400 or soft-continue.
 * `session`: pass for all-or-none bulk imports — makes a manager created earlier in the SAME
 * uncommitted transaction resolvable here (otherwise it reads as "not found").
 */
export const validateReportingManagers = async ({
    managerIds = [],
    employeeOrgId,
    employeeRole,
    selfEmployeeId = null,
    session = null,
}) => {
    const out = { valid: true, errors: [], managers: [], crossOrgAssignments: [] };

    const cleanedIds = (managerIds || [])
        .filter(id => id && id !== "none" && id !== "")
        .map(id => id.toString());

    if (cleanedIds.length === 0) return out;

    if (!employeeOrgId) {
        out.valid = false;
        out.errors.push("Employee organizationID is required to validate reporting managers.");
        return out;
    }

    const { allowedOrgIds, defaultScopeIds } = await resolveManagerScope(employeeOrgId, employeeRole);
    const allowedSet = new Set(allowedOrgIds.map(String));

    const allowedRoles = employeeRole === "HR" ? ["HR", "Admin"] : ["Manager", "HR", "Admin"];

    const managers = await Employee.find({ _id: { $in: cleanedIds.map(id => new mongoose.Types.ObjectId(id)) } })
        .session(session)
        .select("firstname lastname empCode organizationID role status reportingManagerIDs")
        .lean();

    const foundIds = new Set(managers.map(m => m._id.toString()));
    for (const id of cleanedIds) {
        if (!foundIds.has(id)) {
            out.valid = false;
            out.errors.push(`Reporting manager ${id} not found.`);
        }
    }

    for (const m of managers) {
        const mOrgId = m.organizationID?.toString();
        const mName = `${m.firstname || ""} ${m.lastname || ""}`.trim() || m.empCode || m._id.toString();

        if (m.status !== "Active") {
            out.valid = false;
            out.errors.push(`${mName} is not Active and cannot be a reporting manager.`);
            continue;
        }

        if (!allowedRoles.includes(m.role)) {
            out.valid = false;
            out.errors.push(`${mName} (role: ${m.role}) is not eligible. Allowed roles: ${allowedRoles.join(", ")}.`);
            continue;
        }

        if (!mOrgId || !allowedSet.has(mOrgId)) {
            out.valid = false;
            out.errors.push(`${mName} sits outside the allowed organization scope for this employee.`);
            continue;
        }

        if (selfEmployeeId && m._id.toString() === selfEmployeeId.toString()) {
            out.valid = false;
            out.errors.push(`An employee cannot be their own reporting manager.`);
            continue;
        }

        // Tag cross-org (relative to employee's own org + ancestors)
        if (!defaultScopeIds.has(mOrgId)) {
            out.crossOrgAssignments.push({ managerId: m._id.toString(), managerOrgId: mOrgId, managerName: mName });
        }

        out.managers.push(m);
    }

    // Circular check — walk manager's upward chain; if we see selfEmployeeId, reject.
    if (selfEmployeeId && out.valid) {
        const selfIdStr = selfEmployeeId.toString();
        for (const m of out.managers) {
            const cycle = await isInReportingChain(m._id, selfIdStr);
            if (cycle) {
                out.valid = false;
                out.errors.push(`Assigning ${m.firstname} ${m.lastname || ""} would create a circular reporting loop.`);
            }
        }
    }

    return out;
};

/**
 * Checks whether `targetId` appears anywhere above `managerId` in the reporting chain
 * (managerId's manager, that manager's manager, etc.) — i.e. whether managerId ultimately
 * reports to targetId. Resolved in a single $graphLookup aggregation (any depth, one
 * round-trip) instead of walking the chain level-by-level with sequential queries —
 * that per-level walk was the dominant cost in bulk reporting-manager operations
 * (bulk-assign-managers, Transfer's subordinate-cleanup loop), since it ran once per
 * manager per employee.
 */
const isInReportingChain = async (managerId, targetId) => {
    const result = await Employee.aggregate([
        { $match: { _id: new mongoose.Types.ObjectId(managerId.toString()) } },
        {
            $graphLookup: {
                from: "employees",
                startWith: "$reportingManagerIDs",
                connectFromField: "reportingManagerIDs",
                connectToField: "_id",
                as: "chain",
                maxDepth: 20,
            },
        },
        { $project: { "chain._id": 1 } },
    ]);
    if (!result.length) return false;
    const targetIdStr = targetId.toString();
    if (managerId.toString() === targetIdStr) return true;
    return result[0].chain.some(c => c._id.toString() === targetIdStr);
};

/**
 * Validates matrix (dotted-line) managers. Looser than primary:
 *   - Must exist + Active.
 *   - Must be in the same tree (any org under the same root).
 *   - Same circular-loop protection.
 * Role pool: Manager/HR/Admin (HR targets still allow Manager too, since matrix is functional not structural).
 * Returns same shape as validateReportingManagers.
 */
export const validateMatrixManagers = async ({ managerIds = [], employeeOrgId, selfEmployeeId = null, session = null }) => {
    const out = { valid: true, errors: [], managers: [], crossOrgAssignments: [] };

    const cleanedIds = (managerIds || [])
        .filter(id => id && id !== "none" && id !== "")
        .map(id => id.toString());

    if (cleanedIds.length === 0) return out;
    if (!employeeOrgId) {
        out.valid = false;
        out.errors.push("Employee organizationID is required to validate matrix managers.");
        return out;
    }

    const treeIds = new Set((await fetchEntireTreeIds(employeeOrgId)).map(String));
    const ancestorIds = await fetchAncestorOrganizationIds(employeeOrgId);
    const defaultScopeIds = new Set([employeeOrgId.toString(), ...ancestorIds.map(String)]);

    const managers = await Employee.find({ _id: { $in: cleanedIds.map(id => new mongoose.Types.ObjectId(id)) } })
        .session(session)
        .select("firstname lastname empCode organizationID role status reportingManagerIDs")
        .lean();

    const foundIds = new Set(managers.map(m => m._id.toString()));
    for (const id of cleanedIds) {
        if (!foundIds.has(id)) {
            out.valid = false;
            out.errors.push(`Matrix manager ${id} not found.`);
        }
    }

    for (const m of managers) {
        const mOrgId = m.organizationID?.toString();
        const mName = `${m.firstname || ""} ${m.lastname || ""}`.trim() || m.empCode || m._id.toString();

        if (m.status !== "Active") {
            out.valid = false;
            out.errors.push(`${mName} is not Active.`);
            continue;
        }
        if (!["Manager", "HR", "Admin"].includes(m.role)) {
            out.valid = false;
            out.errors.push(`${mName} (role: ${m.role}) is not eligible as a matrix manager.`);
            continue;
        }
        if (!mOrgId || !treeIds.has(mOrgId)) {
            out.valid = false;
            out.errors.push(`${mName} is outside the employee's company group.`);
            continue;
        }
        if (selfEmployeeId && m._id.toString() === selfEmployeeId.toString()) {
            out.valid = false;
            out.errors.push(`An employee cannot be their own matrix manager.`);
            continue;
        }
        if (!defaultScopeIds.has(mOrgId)) {
            out.crossOrgAssignments.push({ managerId: m._id.toString(), managerOrgId: mOrgId, managerName: mName });
        }
        out.managers.push(m);
    }

    // Circular check — same protection as validateReportingManagers:
    // a matrix manager cannot be a subordinate (via reporting chain) of the target employee.
    if (selfEmployeeId && out.valid) {
        const selfIdStr = selfEmployeeId.toString();
        for (const m of out.managers) {
            const cycle = await isInReportingChain(m._id, selfIdStr);
            if (cycle) {
                out.valid = false;
                out.errors.push(`Assigning ${m.firstname} ${m.lastname || ""} as a matrix manager would create a circular reporting loop.`);
            }
        }
    }

    return out;
};
