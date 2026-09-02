import { Organization } from "../models/Organization.model.js";
import { resolveInheritedOrgString } from "../utils/hierarchy.js";
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js";

/**
 * Walks the parent chain upward from `startOrg` (a lean org doc) and merges
 * every `attendanceStatusColors` map ROOT→LEAF, so a child org's override wins
 * per-status while unset codes fall through to the nearest ancestor. Codes no
 * org sets are absent — the frontend overlays the result onto its defaults.
 * Direct walk (not resolveInheritedOrgString): that helper is string-only and
 * cached, and colours need a per-key object merge. Circular guard mirrors
 * findStatutoryConfigWithFallback in SalaryCalculation.controller.js.
 */
const resolveAttendanceStatusColors = async (startOrg) => {
    const chain = [startOrg];
    const visited = new Set([String(startOrg._id)]);
    let parentId = startOrg.parentOrganization;
    while (parentId && !visited.has(String(parentId))) {
        visited.add(String(parentId));
        const parent = await Organization.findById(parentId)
            .select("attendanceStatusColors parentOrganization")
            .lean();
        if (!parent) break;
        chain.push(parent);
        parentId = parent.parentOrganization;
    }
    // chain is leaf→root; merge root-first so closer orgs overwrite per-status.
    const merged = {};
    for (let i = chain.length - 1; i >= 0; i--) {
        Object.assign(merged, chain[i].attendanceStatusColors || {});
    }
    return merged;
};

/**
 * GET /api/v1/branding
 *
 * Returns the EFFECTIVE branding for the caller's organization, walking up
 * the parent tree for any field that is empty on the caller's own org.
 *
 * Auth: any logged-in user (Employee, Manager, HR, Admin). For root Admin
 * with no org context, returns empty strings — frontend falls back to defaults.
 */
export const HandleGetBranding = async (req, res) => {
    try {
        let orgId = req.ORGID || req.query.organizationID;
        // Org-scoped callers (HR/Owner/Manager) may ask for a DESCENDANT org's
        // branding (e.g. the scheduler's org filter needs that org's attendance
        // colours). Honor the query param only inside the caller's own subtree —
        // never let it widen scope to unrelated tenants. Root Admin has no ORGID,
        // so the plain query-param fallback above already covers them.
        const requestedOrgId = req.query.organizationID ? String(req.query.organizationID) : "";
        if (req.ORGID && requestedOrgId && requestedOrgId !== String(req.ORGID)) {
            const allowed = await resolveScopedOrgIds(req);  // own tree ∪ grant — docs/ORG_SCOPE.md
            if (allowed.has(requestedOrgId)) orgId = requestedOrgId;
        }

        if (!orgId) {
            return res.status(200).json({
                success: true,
                data: { brandLogo: "", brandPrimary: "", defaultTheme: "", attendanceStatusColors: {} },
                source: "no-org",
            });
        }

        const org = await Organization.findById(orgId)
            .select("brandLogo brandPrimary defaultTheme attendanceStatusColors parentOrganization name")
            .lean();

        if (!org) {
            return res.status(200).json({
                success: true,
                data: { brandLogo: "", brandPrimary: "", defaultTheme: "", attendanceStatusColors: {} },
                source: "org-missing",
            });
        }

        const [brandLogo, brandPrimary, defaultTheme, attendanceStatusColors] = await Promise.all([
            org.brandLogo && org.brandLogo.trim()
                ? Promise.resolve(org.brandLogo)
                : resolveInheritedOrgString(org.parentOrganization, "brandLogo", ""),
            org.brandPrimary && org.brandPrimary.trim()
                ? Promise.resolve(org.brandPrimary)
                : resolveInheritedOrgString(org.parentOrganization, "brandPrimary", ""),
            org.defaultTheme && org.defaultTheme.trim()
                ? Promise.resolve(org.defaultTheme)
                : resolveInheritedOrgString(org.parentOrganization, "defaultTheme", ""),
            resolveAttendanceStatusColors(org),
        ]);

        return res.status(200).json({
            success: true,
            data: { brandLogo, brandPrimary, defaultTheme, attendanceStatusColors },
            organizationID: org._id,
            organizationName: org.name,
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "Error resolving branding",
            error: error.message,
        });
    }
};
