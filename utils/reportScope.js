/**
 * reportScope.js
 *
 * Org / department scoping shared by every reporting controller.
 *
 * Extracted from HRReports.controller.js so the Salary Reports suite enforces
 * byte-identical scoping rules. These two helpers are the ONLY place a report is
 * allowed to decide which organizations it may read — a second, hand-rolled copy
 * is how a cross-tenant read hole gets introduced (see the guardOrgScope sweep).
 */
import { fetchDescendantOrganizationIds } from "./hierarchy.js";
import { getDepartmentDescendantIds } from "./hierarchyHelpers.js";
import { resolveScopedOrgIds } from "./orgScopeGuard.js";

/**
 * Resolve the organizations a report may read.
 *
 * ACT-ON scope semantics: the requester's own org + everything below it, UNIONED with any
 * explicitly granted org (PermissionAssignment.scopeOrganizationIDs) + its descendants — see
 * docs/ORG_SCOPE.md. An HR employed by one child company may be granted an arbitrary subset of
 * SIBLING companies, which a tree walk from req.ORGID alone can never reach; without the union
 * every report silently excluded those granted orgs.
 *
 * Admin holds no req.ORGID, so an explicit organizationID is mandatory for that
 * role — there is no "all organizations" default to fall back on.
 *
 * @returns {Promise<{orgIDs?: string[], error?: string}>} caller MUST check .error
 */
export const resolveReportOrgIds = async (req, organizationID) => {
    if (req.ORGID) {
        const all = [...(await resolveScopedOrgIds(req))];
        if (organizationID) {
            if (!all.includes(organizationID.toString()))
                return { error: "Not authorized for this organization" };
            const selectedDescendants = await fetchDescendantOrganizationIds(organizationID);
            return { orgIDs: [organizationID.toString(), ...selectedDescendants] };
        }
        return { orgIDs: all };
    }
    if (!organizationID) return { error: "organizationID is required" };
    const selectedDescendants = await fetchDescendantOrganizationIds(organizationID);
    return { orgIDs: [organizationID.toString(), ...selectedDescendants] };
};

/**
 * Assign a department filter onto an Employee query, rolling a parent-department
 * selection down into all of its sub-departments. Mutates `query` in place.
 */
export const applyReportDeptFilter = async (query, departmentID) => {
    if (!departmentID) return;
    const ids = await getDepartmentDescendantIds(departmentID);
    query.department = ids.length > 1 ? { $in: ids } : departmentID;
};
