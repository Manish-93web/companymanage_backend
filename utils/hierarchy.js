import { OrganizationHierarchy } from "../models/OrganizationHierarchy.model.js";
import { Organization } from "../models/Organization.model.js";
import { memoryCache } from "./cache.js";
import mongoose from "mongoose";

// ── Cache TTLs (minutes) ──────────────────────────────────────────────────────
const ANCESTOR_TTL = 30   // hierarchy changes are rare (admin-only operations)
const DESCENDANT_TTL = 15 // slightly more dynamic
const FLAG_TTL = 15       // inherited policy flags (allowCrossOrgManagers, etc.) — same admin-rarity as hierarchy

/**
 * Clears all hierarchy-related cache entries for an org and optionally its descendants.
 * Call this whenever an org's parentOrganization field changes, OR whenever any inherited
 * policy flag/string (allowCrossOrgManagers, requireCrossOrgApproval, enforceGroupUniqueEmpCodes,
 * branding strings, ...) changes on an org — since descendants may have cached a value resolved
 * through this org.
 */
export const clearHierarchyCache = (orgId, descendantIds = []) => {
    const id = orgId?.toString()
    if (!id) return
    memoryCache.delete(`AncestorIds:${id}`)
    memoryCache.delete(`DescendantIds:${id}`)
    memoryCache.delete(`RootId:${id}`)
    memoryCache.deleteByPrefix(`Flag:`) // flags are cheap to recompute; clear broadly to avoid missing a fieldName
    for (const did of descendantIds) {
        const d = did?.toString()
        if (d) {
            memoryCache.delete(`AncestorIds:${d}`)
            memoryCache.delete(`RootId:${d}`)
        }
    }
};

/**
 * Fetches ALL descendant organization IDs for a given parent in a single
 * MongoDB $graphLookup aggregation (one round-trip, any depth).
 *
 * Primary graph: Organization.parentOrganization field (always up-to-date).
 * The OrganizationHierarchy collection is kept as an optional explicit-sync
 * layer but is no longer required for hierarchy traversal.
 */
export const fetchDescendantOrganizationIds = async (parentId) => {
    const cacheKey = `DescendantIds:${parentId?.toString()}`
    const cached = memoryCache.get(cacheKey)
    if (cached) return cached

    const id = typeof parentId === "string"
        ? new mongoose.Types.ObjectId(parentId)
        : parentId;

    const result = await Organization.aggregate([
        { $match: { _id: id } },
        {
            $graphLookup: {
                from:             "organizations",
                startWith:        "$_id",
                connectFromField: "_id",
                connectToField:   "parentOrganization",
                as:               "descendants",
                maxDepth:         10,
            },
        },
        { $project: { "descendants._id": 1, _id: 0 } },
    ]);

    const ids = result.length ? result[0].descendants.map(d => d._id.toString()) : []
    memoryCache.set(cacheKey, ids, DESCENDANT_TTL)
    return ids
};

/**
 * Recursively fetches all ancestor organization IDs (parents) for a given child ID.
 * Primary source: OrganizationHierarchy collection.
 * Fallback: Organization.parentOrganization field.
 */
export const fetchAncestorOrganizationIds = async (childId) => {
    const cacheKey = `AncestorIds:${childId?.toString()}`
    const cached = memoryCache.get(cacheKey)
    if (cached) return cached

    const ids = await _fetchAncestorsRaw(childId)
    memoryCache.set(cacheKey, ids, ANCESTOR_TTL)
    return ids
};

// Internal recursive implementation — not exported, no cache layer (avoids double-caching)
const _fetchAncestorsRaw = async (childId) => {
    let ancestors = [];

    // ── Primary ────────────────────────────────────────────────────────────────
    const hierarchyParent = await OrganizationHierarchy.findOne({ childOrganizationID: childId }).lean();

    if (hierarchyParent) {
        ancestors.push(hierarchyParent.parentOrganizationID.toString());
        const subAncestors = await _fetchAncestorsRaw(hierarchyParent.parentOrganizationID);
        return ancestors.concat(subAncestors);
    }

    // ── Fallback ───────────────────────────────────────────────────────────────
    const org = await Organization.findById(childId).select("parentOrganization").lean();
    if (org?.parentOrganization) {
        ancestors.push(org.parentOrganization.toString());
        const subAncestors = await _fetchAncestorsRaw(org.parentOrganization);
        ancestors = ancestors.concat(subAncestors);
    }

    return ancestors;
};

/**
 * Resolves a string org-level setting (e.g. branding fields) by walking up the
 * parent chain until a non-empty string is found. Empty string ("") on any org
 * means "inherit from parent". Returns `fallback` if no ancestor sets it.
 */
export const resolveInheritedOrgString = async (orgId, fieldName, fallback = "") => {
    const rootIdStr = orgId?.toString();
    const cacheKey = `Flag:${fieldName}:${rootIdStr}`;
    const cached = memoryCache.get(cacheKey);
    if (cached !== null) return cached.value;

    let currentId = rootIdStr;
    const visited = new Set();
    let result = fallback;
    while (currentId && !visited.has(currentId)) {
        visited.add(currentId);
        const org = await Organization.findById(currentId).select(`${fieldName} parentOrganization`).lean();
        if (!org) break;
        const val = org[fieldName];
        if (typeof val === "string" && val.trim()) { result = val; break; }
        if (!org.parentOrganization) break;
        currentId = org.parentOrganization.toString();
    }
    memoryCache.set(cacheKey, { value: result }, FLAG_TTL);
    return result;
};

/**
 * Resolves a tri-state org-level policy by walking up the parent chain until an
 * explicit (non-null, non-undefined) value is found. Returns `fallback` if no
 * ancestor sets it. Used e.g. for `allowCrossOrgManagers` (boolean) and
 * `deputationApprovalMode` (`'direct' | 'release' | 'both'`) — null means "inherit
 * from parent" on both. The check is `!= null` rather than `=== true || === false`
 * so a set STRING value (not just a set boolean) stops the walk; `false` itself
 * still stops it, since `false != null` is true.
 */
export const resolveInheritedOrgFlag = async (orgId, fieldName, fallback = false) => {
    const rootIdStr = orgId?.toString();
    const cacheKey = `Flag:${fieldName}:${rootIdStr}`;
    const cached = memoryCache.get(cacheKey);
    if (cached !== null) return cached.value;

    let currentId = rootIdStr;
    const visited = new Set();
    let result = fallback;
    while (currentId && !visited.has(currentId)) {
        visited.add(currentId);
        const org = await Organization.findById(currentId).select(`${fieldName} parentOrganization`).lean();
        if (!org) break;
        if (org[fieldName] !== null && org[fieldName] !== undefined) { result = org[fieldName]; break; }
        if (!org.parentOrganization) break;
        currentId = org.parentOrganization.toString();
    }
    memoryCache.set(cacheKey, { value: result }, FLAG_TTL);
    return result;
};

/**
 * Finds the ROOT organization of any org in a hierarchy, then returns ALL org IDs
 * in that entire tree (root + all descendants). Used for "same group" validation.
 *
 * Example: If Group A → Child A, B, C — calling with Child B returns [Group A, A, B, C]
 */
export const fetchEntireTreeIds = async (orgId) => {
    const orgIdStr = orgId.toString();
    const cacheKey = `RootId:${orgIdStr}`;
    let rootId = memoryCache.get(cacheKey);

    if (!rootId) {
        // Walk up to find the root
        let currentId = orgIdStr;
        let visited = new Set([currentId]);

        while (true) {
            const org = await Organization.findById(currentId).select("parentOrganization").lean();
            if (!org) break; // org deleted/missing — treat current as root
            if (!org.parentOrganization) break; // reached true root
            const parentStr = org.parentOrganization.toString();
            if (visited.has(parentStr)) break; // circular guard
            visited.add(parentStr);
            currentId = parentStr;
        }
        rootId = currentId;
        memoryCache.set(cacheKey, rootId, ANCESTOR_TTL);
    }

    // currentId is now the root — get all descendants
    const descendants = await fetchDescendantOrganizationIds(rootId);
    return [rootId, ...descendants];
};
