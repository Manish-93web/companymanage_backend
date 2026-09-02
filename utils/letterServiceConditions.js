/**
 * letterServiceConditions.js — resolves the auto-sourced prompt answers described in
 * config/letterAutoSources.js against a real organisation.
 *
 * The catalog (which tokens exist, and how each formats into a sentence) is pure and lives
 * in config/; this is the half that touches the database, kept separate so the LetterType
 * model can validate the token list without importing models it is itself imported by.
 *
 * INHERITANCE IS NOT REIMPLEMENTED HERE. `WorkingHours.getActiveConfig` already resolves
 * exact org → nearest ancestor (the same child-beats-group rule as every other inheritable
 * setting), so a child company with its own working hours prints its own, and one without
 * prints the group's. Duplicating that walk here is how the letter and the attendance
 * engine would eventually disagree about the same company's week.
 */

import { WorkingHours } from '../models/WorkingHours.model.js';
import { Organization } from '../models/Organization.model.js';
import { AUTO_SOURCES } from '../config/letterAutoSources.js';

export {
    AUTO_SOURCES, AUTO_SOURCE_TOKENS, isAutoSource, applyAutoSourceDefaults,
    formatWorkingHours, formatWeeklyOffs,
} from '../config/letterAutoSources.js';

/**
 * Resolve every auto-sourced value for one organisation.
 *
 * ONE WorkingHours lookup serves every token (and the model memory-caches it anyway), and
 * the result carries WHERE it came from, so the issue form can say "from Kanpeki Group"
 * instead of presenting an inherited value as though the child had configured it.
 *
 * Never throws: a letter must still be issuable for a company that has not configured
 * working hours at all. An unresolvable token yields '' and the shipped clause's {{#if}}
 * fallback ("as prescribed by the Company from time to time") prints instead — a vaguer
 * sentence beats a blank in the middle of a binding term.
 *
 * @param {string} orgID
 * @returns {Promise<{values: Object, source: {organizationID: string|null, organizationName: string, inherited: boolean}|null}>}
 */
export const resolveAutoSourceValues = async (orgID) => {
    const empty = { values: {}, source: null };
    if (!orgID) return empty;

    let config = null;
    try {
        config = await WorkingHours.getActiveConfig(orgID);
    } catch (e) {
        console.error('[letterServiceConditions] WorkingHours lookup failed:', e.message);
        return empty;
    }
    if (!config) return empty;

    const values = {};
    for (const [token, def] of Object.entries(AUTO_SOURCES)) {
        values[token] = def.format(config) || '';
    }

    const sourceOrgID = config.organizationID ? String(config.organizationID) : null;
    const inherited = !!sourceOrgID && sourceOrgID !== String(orgID);

    // The name is only needed to SAY where an inherited value came from, so the query is
    // skipped for the common case where the org configured its own.
    let organizationName = '';
    if (inherited) {
        const org = await Organization.findById(sourceOrgID).select('name').lean().catch(() => null);
        organizationName = org?.name || '';
    }

    return { values, source: { organizationID: sourceOrgID, organizationName, inherited } };
};
