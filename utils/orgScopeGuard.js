import mongoose from 'mongoose';
import { fetchDescendantOrganizationIds } from './hierarchy.js';

/**
 * Resolves every organization id a caller may act on: their own org (req.ORGID) + its
 * descendants, UNIONED with each org in req.scopeOrganizationIDs (an explicit,
 * non-hierarchical grant from PermissionAssignment) + THOSE orgs' descendants.
 *
 * scopeOrganizationIDs exists for exactly the case a single-org tree walk cannot express:
 * an HR (or Owner) granted an arbitrary SUBSET of sibling companies under a shared Group
 * parent (e.g. 2 of 5 children) rather than the whole subtree from one ancestor. An empty
 * array (no PermissionAssignment, or one with a deliberately empty scope = global grant)
 * contributes nothing here — callers decide what an empty result means for them.
 *
 * If the assignment has excludeOwnOrgFromScope set, the own-org half of the union above
 * is skipped entirely — the result is scopeOrganizationIDs (+ descendants) only.
 *
 * @param {object} req  Express request (req.ORGID / req.scopeOrganizationIDs /
 *   req.excludeOwnOrgFromScope from auth middleware)
 * @returns {Promise<Set<string>>}
 */
export const resolveScopedOrgIds = async (req) => {
    const allowed = new Set();

    // excludeOwnOrgFromScope (PermissionAssignment, opt-in, default false) skips this
    // union — used when a user is granted access to another org's data but their own
    // org's data must stay hidden from org-wide list/report screens. Their own
    // self-service data is unaffected: that goes through a separate self-access check,
    // not this function.
    if (req.ORGID && !req.excludeOwnOrgFromScope) {
        allowed.add(req.ORGID.toString());
        const descendants = await fetchDescendantOrganizationIds(req.ORGID);
        descendants.forEach(id => allowed.add(String(id)));
    }

    const scopeOrgIds = Array.isArray(req.scopeOrganizationIDs) ? req.scopeOrganizationIDs : [];
    for (const scopeOrgId of scopeOrgIds) {
        allowed.add(scopeOrgId.toString());
        const descendants = await fetchDescendantOrganizationIds(scopeOrgId);
        descendants.forEach(id => allowed.add(String(id)));
    }

    return allowed;
};

/**
 * List-endpoint org filter: resolve which orgs a LIST should return, honouring an optional
 * `organizationID` filter the user picked in the UI.
 *
 * Exists because non-Admins can now legitimately span several organizations (own tree ∪ an
 * explicit multi-org grant), so they get the same Organization picker Admin has. The picker
 * must only ever NARROW:
 *
 *   • Org-scoped caller (req.ORGID)  → own tree ∪ grant, INTERSECTED with the requested org's
 *     own subtree when one is given. An out-of-scope request yields [] (matches nothing)
 *     rather than silently falling back to everything — a filter must never widen access.
 *   • Admin (no req.ORGID)           → requested org + its descendants, or `null` when none is
 *     given, meaning "no org filter at all" (cross-tenant by design).
 *
 * @returns {Promise<string[]|null>} null = apply NO org filter; array = use `{ $in: [...] }`
 */
export const resolveListOrgIds = async (req, requestedOrgId) => {
    const requested = requestedOrgId && requestedOrgId !== 'all' ? String(requestedOrgId) : null;

    if (!req.ORGID) {
        // Admin / no org context.
        if (!requested) return null;
        const descendants = await fetchDescendantOrganizationIds(requested);
        return [requested, ...descendants.map(String)];
    }

    const scoped = await resolveScopedOrgIds(req);
    if (!requested) return [...scoped];

    const requestedSet = new Set([
        requested,
        ...(await fetchDescendantOrganizationIds(requested)).map(String),
    ]);
    return [...scoped].filter(id => requestedSet.has(id));
};

/**
 * Tenant-isolation guard for HR/Admin endpoints that load a document by its _id.
 *
 * Without this, any authenticated HR could act on another tenant's record simply by
 * guessing/enumerating its ObjectId (cross-tenant IDOR). Mirrors the descendant-scope
 * pattern already used in Resignation/Loan controllers.
 *
 *  - Admin (req.AdminId set, no req.ORGID)  → always allowed (Digital BrandAI super-admin, cross-tenant by design)
 *  - HR / org-scoped caller                 → allowed when docOrgId is within their own org
 *                                             subtree OR within any explicit scope grant's subtree
 *
 * @param {object} req       Express request (expects req.AdminId / req.ORGID from auth middleware)
 * @param {*} docOrgId       The organizationID stored on the document being acted upon
 * @returns {Promise<boolean>}
 */
export const isOrgInScope = async (req, docOrgId) => {
    // Admin bypasses tenant scoping by design.
    if (req.AdminId) return true;
    if (!docOrgId) return false;

    const allowed = await resolveScopedOrgIds(req);
    // No org-scoping signal at all (no ORGID, no explicit scope grant) — bypass, as before.
    if (allowed.size === 0) return true;

    return allowed.has(docOrgId.toString());
};

/**
 * Resolve "the org this request targets", honouring an optional explicit override the
 * caller supplied — but only if it's within the caller's own scope tree (own tree ∪
 * grant). Falls back to the caller's own org otherwise.
 *
 * This is the ONE place that "validate an explicit org override, else fall back to my
 * own org" rule is written. `LetterGallery.controller.js`'s `resolveGalleryOrg` used to
 * hand-roll this exact shape itself — extracted here so every "which org is this request
 * for" resolver in the letters module (Template create, Template list, the letter
 * gallery) shares one implementation instead of three that can quietly drift apart
 * (see Docs/API_DEDUPLICATION_PLAN.md's rule: fix the one handler, don't grow a second).
 *
 * @param {object} req
 * @param {string} requestedOrgId  an org id the caller explicitly asked to target, or undefined
 * @returns {Promise<string|null>}
 */
export const resolveRequestedOrgInScope = async (req, requestedOrgId) => {
    const valid = requestedOrgId && mongoose.Types.ObjectId.isValid(requestedOrgId);
    if (valid && await isOrgInScope(req, requestedOrgId)) return String(requestedOrgId);
    return req.ORGID ? String(req.ORGID) : null;
};

/**
 * Convenience wrapper: runs isOrgInScope and, when the caller is out of scope, writes a
 * 403 and returns false. Use as:  `if (!(await guardOrgScope(req, res, doc.organizationID))) return;`
 */
export const guardOrgScope = async (req, res, docOrgId) => {
    const allowed = await isOrgInScope(req, docOrgId);
    if (!allowed) {
        res.status(403).json({
            success: false,
            message: "You are not authorized to act on a record outside your organization.",
        });
        return false;
    }
    return true;
};
