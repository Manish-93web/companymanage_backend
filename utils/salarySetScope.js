import { SalarySet } from '../models/SalarySet.model.js';
import { Organization } from '../models/Organization.model.js';

/**
 * salarySetScope.js — which salary components an organisation may USE.
 *
 * A component is very often defined at the GROUP level and used by every child company:
 * one "Basic Pay" on the parent, inherited down. So the usable set is
 * own org → nearest ancestor → … → system default, collapsed BY NAME with the nearest
 * definition winning (an org's own "BASIC PAY" shadows the group's "Basic Pay" rather than
 * both appearing, which would otherwise attach two components to one employee — one of
 * them stuck at 0).
 *
 * EXTRACTED, NOT COPIED. This logic already lived inside `SalarySet.controller.js` and
 * drove the picker lists. The letter engine's CTC annexure then scoped components with a
 * narrower `{ organizationID } | null` rule of its own, so a child org's HR could SEE a
 * group-level component in the picker, enter an amount, and have issuance refuse it as
 * "not available to this organisation". One resolver now, so the list and the pricing
 * cannot disagree about what an org may use.
 */

/** The org itself, then each ancestor, nearest first. */
export const salarySetScopeOrgIds = async (orgID) => {
    const ids = [orgID];
    let current = await Organization.findById(orgID).select('parentOrganization').lean();
    // Guard against a cycle in parentOrganization — a self-referential org would hang here.
    const seen = new Set([String(orgID)]);
    while (current?.parentOrganization && !seen.has(String(current.parentOrganization))) {
        ids.push(current.parentOrganization);
        seen.add(String(current.parentOrganization));
        current = await Organization.findById(current.parentOrganization).select('parentOrganization').lean();
    }
    return ids;
};

/** Normalised for shadowing: "BASIC PAY" and "Basic Pay" are the same component. */
export const normalizeSetName = (name) => String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * Every component this org may use, deduped by name with the nearest definition winning.
 * @returns {Promise<Array>} lean SalarySet docs, sorted by name
 */
export const resolveUsableSalarySets = async (orgID) => {
    const scopeIds = await salarySetScopeOrgIds(orgID);

    const candidates = await SalarySet.find({
        isActive: { $ne: false },
        $or: [{ organizationID: { $in: scopeIds } }, { isSystemDefault: true }],
    }).lean();

    // 0 = the org's own, higher = further up the tree, last = system default.
    const rankOf = (doc) => {
        if (doc.isSystemDefault) return scopeIds.length;
        const idx = scopeIds.findIndex(id => String(id) === String(doc.organizationID));
        return idx === -1 ? scopeIds.length : idx;
    };

    const byName = new Map();
    for (const doc of candidates) {
        const key = normalizeSetName(doc.name);
        const existing = byName.get(key);
        if (!existing || rankOf(doc) < rankOf(existing)) byName.set(key, doc);
    }
    return [...byName.values()].sort((a, b) => String(a.name).localeCompare(String(b.name)));
};
