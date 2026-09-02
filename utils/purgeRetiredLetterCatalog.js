/**
 * purgeRetiredLetterCatalog.js — remove system-default letter types and their designs.
 *
 * WHY THIS RUNS AT BOOT, AND IS NOT JUST A ONE-OFF SCRIPT
 * ------------------------------------------------------
 * The shipped catalog of 41 "standard Indian HR letter" types was deleted on 2026-08-18 at
 * the product owner's decision: every company saw the same 41 letters whether it issued
 * them or not. Each company now authors the letters it actually sends.
 *
 * Deleting the rows once was not enough, and the reason is worth stating because it will
 * be true again for anything else retired from this product: **more than one deployment
 * writes to this database.** A stale production instance still carrying `seedLetterTypes()`
 * re-created all 41 rows THREE HOURS after the seeder was removed from this repo — code
 * deleted in one checkout cannot stop another checkout from writing.
 *
 * So the removal is a standing state, not an event. Every boot re-asserts it.
 *
 * WHAT IT WILL NOT TOUCH — each of these would be a real loss:
 *   • org-owned letter types (`organizationID` set) — a company's own letters
 *   • `IssuedLetter` rows — the register of documents actually issued and filed; each
 *     snapshots its own `letterTypeKey`/`letterTypeLabel`, so it still reads correctly
 *   • `LetterNumberSeries` counters — keyed on (org, letterTypeKey), so deleting them
 *     would restart a legally-numbered series at 0001
 *   • `DocumentBrandProfile` letterheads, and system PAYSLIP/tax-slip templates, which
 *     legitimately ship as system defaults (a `Template` with no `letterTypeID`)
 *
 * WHAT IT REPAIRS: `Organization.letterConfig.signatories[].appliesToLetterTypes` holds
 * letter-type ids, and `VariableResolver` FILTERS the signature block on that list — an id
 * pointing at a deleted type makes the signatory silently DISAPPEAR from every letter, with
 * no error. References to purged types are pulled; `$pullAll` rather than a rewrite, so a
 * signatory restricted to both a purged and a surviving type keeps the surviving one.
 *
 * Never throws. A boot-time tidy-up that can take the server down is worse than the mess it
 * cleans, so failures are logged and swallowed by the caller's try/catch.
 */

import { LetterType } from '../models/LetterType.model.js';
import { Template } from '../models/Template.model.js';
import { Organization } from '../models/Organization.model.js';

/**
 * @param {Object}  [opts]
 * @param {boolean} [opts.dryRun]  report what would go, change nothing
 * @param {boolean} [opts.quiet]   suppress the log line when there was nothing to do
 * @returns {Promise<{types:number, designs:number, signatoriesRepaired:number}>}
 */
export const purgeRetiredLetterCatalog = async ({ dryRun = false, quiet = false } = {}) => {
    const result = { types: 0, designs: 0, signatoriesRepaired: 0 };

    const systemTypes = await LetterType
        .find({ organizationID: null, isSystemDefault: true })
        .select('_id').lean();

    if (!systemTypes.length) {
        if (!quiet) console.log('[LetterCatalog] No system letter types present — nothing to purge.');
        return result;
    }

    const ids = systemTypes.map(t => t._id);

    // Designs FIRST, so nothing is ever left bound to a type that no longer exists even if
    // this aborts halfway. Restricted to system rows: a company's own design bound to a
    // shipped type is that company's work and is left for them to decide about.
    const designs = await Template
        .find({ letterTypeID: { $in: ids }, isSystemDefault: true })
        .select('_id').lean();

    result.types = ids.length;
    result.designs = designs.length;

    if (dryRun) return result;

    if (designs.length) await Template.deleteMany({ _id: { $in: designs.map(d => d._id) } });
    await LetterType.deleteMany({ _id: { $in: ids } });

    const repaired = await Organization.updateMany(
        { 'letterConfig.signatories.appliesToLetterTypes': { $in: ids } },
        { $pullAll: { 'letterConfig.signatories.$[].appliesToLetterTypes': ids } },
    );
    result.signatoriesRepaired = repaired?.modifiedCount || 0;

    // Loud on purpose. If this line appears on a normal boot, something re-seeded the
    // catalog since the last restart — which is the signal that a stale deployment is
    // still running against this database.
    console.log(
        `[LetterCatalog] Purged ${result.types} retired system letter type(s) `
        + `and ${result.designs} design(s)`
        + (result.signatoriesRepaired ? `; repaired ${result.signatoriesRepaired} org signatory list(s)` : '')
        + ' — a stale deployment re-seeded them.',
    );

    return result;
};

export default purgeRetiredLetterCatalog;
