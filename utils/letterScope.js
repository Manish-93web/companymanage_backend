import { fetchAncestorOrganizationIds } from './hierarchy.js';
import { Organization } from '../models/Organization.model.js';

/**
 * letterScope.js — hierarchy-aware resolution for letter types and letterheads.
 *
 * WHY THIS EXISTS
 * ---------------
 * Letter types (LetterType) and letterheads (DocumentBrandProfile) are org-scoped
 * documents that also ship as shared system defaults. The first implementation resolved
 * them as `exact org OR system default`, which silently skipped the org hierarchy — so a
 * subsidiary could not use the letter types or the letterhead defined by its parent
 * company, even though every other inheritable setting in this codebase does exactly
 * that (`resolveInheritedOrgString` for branding, `resolveInheritedOrgFlag` for policy).
 *
 * The established rule in this codebase is:
 *
 *      exact org  >  nearest ancestor  >  system default
 *
 * ...which is what this module implements, once, for every caller.
 *
 * NOTE ON DIRECTION: this walks UP (ancestors), never DOWN. A parent must not silently
 * inherit a subsidiary's letterhead, and `guardOrgScope` separately governs who may EDIT
 * a row. This module answers "which rows may this org USE", not "which may it change".
 */

/**
 * Org ids a letter document may be inherited from, nearest-first:
 * [ownOrg, parent, grandparent, ...]. Used to build the `$in` for a scoped query.
 */
export const resolveLetterScopeOrgIds = async (orgId) => {
    if (!orgId) return [];
    const ancestors = await fetchAncestorOrganizationIds(orgId);
    return [String(orgId), ...ancestors.map(String)];
};

/**
 * Mongo filter matching every row this org may USE: its own, any ancestor's, or a
 * system default. Callers still apply their own filters (active, category, …) on top.
 *
 * A system default is further gated by `assignedOrganizationIDs`: empty (or absent, for
 * rows written before this field existed) means unrestricted — every tenant sees it,
 * unchanged from the original behaviour. A non-empty list means the row was published to
 * SPECIFIC companies only, and it matches here iff one of those companies is in this
 * caller's own scope chain (itself or an ancestor) — the same "own org or ancestor" test
 * already applied to org-owned rows, just against the assignment list instead of a single
 * `organizationID`. This is the ONLY place that test is written; every caller of this
 * filter (Template, LetterType, and everything built on top of them) inherits it.
 */
export const buildLetterScopeFilter = (scopeOrgIds) => ({
    $or: [
        { organizationID: { $in: scopeOrgIds } },
        {
            isSystemDefault: true,
            $or: [
                { assignedOrganizationIDs: { $exists: false } },
                { assignedOrganizationIDs: { $size: 0 } },
                { assignedOrganizationIDs: { $in: scopeOrgIds } },
            ],
        },
    ],
});

/**
 * The same rule, MINUS the system-default leg — for LetterType only.
 *
 * WHY LETTER TYPES ARE DIFFERENT FROM TEMPLATES NOW. The shipped catalog of 41 system
 * letter types was deleted on 2026-08-18 (Docs/LETTERS_HOW_IT_WORKS.md §0): a company's
 * letter types are the letters IT sends, and a shared row that every tenant sees regardless
 * is exactly what was removed. Payslip/tax-slip Templates still legitimately ship as system
 * defaults, which is why `buildLetterScopeFilter` above is unchanged — the two models had
 * one rule because they used to have one policy, and they no longer do.
 *
 * THIS IS ALSO A GUARD, not just a filter. The seeders are gone from this repo, but a stale
 * copy of the backend running against the same database re-created all 41 rows once already
 * — code deleted in one checkout cannot stop another checkout from writing. Resolving letter
 * types org-owned-only means such a row is inert: it exists, and no company can see or issue
 * it. Deleting the rows fixes today; this is what stops them coming back.
 */
export const buildLetterTypeScopeFilter = (scopeOrgIds) => ({
    organizationID: { $in: scopeOrgIds },
});

/**
 * Collapse rows to one per `dedupeField`, honouring exact > nearest ancestor > system.
 *
 * Each returned row is annotated so the UI can explain where it came from without
 * re-deriving it:
 *   source        'organization' | 'inherited' | 'system'
 *   inheritedFrom the owning org id when source === 'inherited'
 *   isOverride    true when this row shadows a row it outranks (drives a "Customised" badge)
 *
 * IMPORTANT — do NOT pre-filter the input on `active` (or any other predicate that can
 * exclude a shadowing row). Filtering before the merge was a real bug: an inactive org
 * override vanished from the input, so the row it shadows reappeared as if the org had
 * never customised it. Pass everything in, dedupe here, filter afterwards.
 */
export const mergeByScopePrecedence = (rows, scopeOrgIds, dedupeField = 'key') => {
    // Lower rank wins. Own org = 0, parent = 1, … system default = last.
    const rank = new Map(scopeOrgIds.map((id, i) => [String(id), i]));
    const systemRank = scopeOrgIds.length;
    const rankOf = (row) => (row.isSystemDefault
        ? systemRank
        : rank.get(String(row.organizationID)) ?? Number.MAX_SAFE_INTEGER);

    const best = new Map();
    const shadowed = new Set();

    for (const row of rows) {
        const dedupeKey = row[dedupeField];
        if (dedupeKey === undefined || dedupeKey === null) continue;
        const k = String(dedupeKey);
        const current = best.get(k);
        if (!current) { best.set(k, row); continue; }
        shadowed.add(k);
        if (rankOf(row) < rankOf(current)) best.set(k, row);
    }

    return [...best.values()].map((row) => {
        const r = rankOf(row);
        return {
            ...row,
            source: row.isSystemDefault ? 'system' : (r === 0 ? 'organization' : 'inherited'),
            inheritedFrom: (!row.isSystemDefault && r !== 0) ? row.organizationID : null,
            isOverride: shadowed.has(String(row[dedupeField])) && r === 0,
        };
    });
};

/**
 * WHICH DESIGN A LETTER TYPE WOULD ACTUALLY ISSUE WITH.
 *
 * Extracted from `resolveDesign` in IssuedLetter.controller.js so the letter gallery can
 * answer "what does this letter look like?" with the SAME answer issuance gives. It was
 * briefly re-derived there as `own || systemDefault`, which is wrong in three separate ways
 * — every one of them a case where the gallery would show a letter the company does not
 * actually send:
 *
 *   1. DRAFTS DO NOT ISSUE. An org draft alongside a published system design would have
 *      previewed as "what issues" while the system design is what actually goes out.
 *   2. RESOLUTION IS BY LETTER-TYPE **KEY**, NOT `_id`. An org that clones a letter type to
 *      customise it gets a NEW `_id`, while the shipped design still points at the SYSTEM
 *      type's `_id`. Matching on `_id` reported "no design yet" for a type that issues fine.
 *   3. AN INHERITED DESIGN IS NOT "OURS". A parent company's design is usable but not
 *      editable from here, and offering to restore it produced a guaranteed 403.
 *
 * Pure — it does no I/O, so the caller decides how to fetch. Issuance queries per letter
 * type; the gallery batches every type in one query and calls this per row. One rule, two
 * fetch strategies, and no way for them to disagree.
 *
 * @param {Array}  candidates   published, in-scope designs for every letter type sharing this key
 * @param {Object} letterType   the type being resolved (its `_id` breaks same-rank ties)
 * @param {Array}  scopeOrgIds  from resolveLetterScopeOrgIds — nearest first
 * @returns {Object|null}
 */
export const pickDesignForType = (candidates, letterType, scopeOrgIds) => {
    if (!Array.isArray(candidates) || !candidates.length) return null;

    // Ties are broken deterministically: a design bound to the EXACT letter type being
    // resolved is put ahead of one bound to a sibling row with the same key. Without it an
    // org holding two same-rank designs gets whichever the database returned first — a
    // different letter on different days, with nothing to explain it.
    const ordered = [...candidates].sort((a, b) => {
        const aExact = String(a.letterTypeID) === String(letterType._id) ? 0 : 1;
        const bExact = String(b.letterTypeID) === String(letterType._id) ? 0 : 1;
        return aExact - bExact;
    });

    const ranked = mergeByScopePrecedence(
        ordered.map(c => ({ ...c, _designKey: letterType.key })),
        scopeOrgIds,
        '_designKey',
    );
    return ranked[0] || candidates[0];
};

/**
 * Effective signatories for an org: its own if set, else the nearest ancestor's, else
 * none. Unlike Template/LetterType/DocumentBrandProfile, `signatories` lives EMBEDDED on
 * Organization (not a separate queryable collection), so this walks scopeOrgIds directly
 * rather than going through buildLetterScopeFilter/mergeByScopePrecedence — same
 * "exact org > nearest ancestor" rule, just no system-default tier (there is no shipped
 * default signatory to fall back to).
 *
 * ONE implementation, called from BOTH LetterConfig.controller.js (what the settings page
 * displays as "you'd currently be inheriting X") and VariableResolver.service.js (what
 * actually prints on the letter) — they must never compute a different answer.
 *
 * @param {string[]} scopeOrgIds  nearest-first, from resolveLetterScopeOrgIds(orgId)
 * @returns {Promise<{signatories: Array, source: 'organization'|'inherited'|'none', inheritedFrom: string|null}>}
 */
export const resolveEffectiveSignatories = async (scopeOrgIds = []) => {
    if (!scopeOrgIds.length) return { signatories: [], source: 'none', inheritedFrom: null };

    const orgs = await Organization.find({ _id: { $in: scopeOrgIds } })
        .select('letterConfig.signatories').lean();
    const byId = new Map(orgs.map(o => [String(o._id), o.letterConfig?.signatories || []]));

    for (let i = 0; i < scopeOrgIds.length; i++) {
        const list = byId.get(String(scopeOrgIds[i])) || [];
        if (list.length) {
            return {
                signatories: list,
                source: i === 0 ? 'organization' : 'inherited',
                inheritedFrom: i === 0 ? null : String(scopeOrgIds[i]),
            };
        }
    }
    return { signatories: [], source: 'none', inheritedFrom: null };
};
