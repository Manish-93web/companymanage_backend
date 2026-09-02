/**
 * deleteSystemLetterTypes.js — permanently remove the shipped letter-type catalog.
 *
 * WHY
 * ---
 * The product shipped 41 "standard Indian HR letter" types as system defaults
 * (`organizationID: null`), so EVERY company saw the same 41 letters in Letters →
 * Your Letters and in the Issue Letter dropdown, whether it issued them or not. In
 * practice each company sends three or four letters of its own wording. The product owner's
 * decision (2026-08-18) is that the catalog goes, and each company authors the letter types
 * it actually uses.
 *
 * WHAT THIS DELETES
 *   • `LetterType`  rows where organizationID: null AND isSystemDefault: true
 *   • `Template`    rows bound to those types (the shipped block designs)
 *
 * WHAT THIS DELIBERATELY DOES NOT DELETE — and why each one would be a mistake
 *   • ORG-OWNED letter types (organizationID set). A company that already authored or
 *     cloned a type owns it; that is precisely the state this change is moving everyone
 *     towards.
 *   • `IssuedLetter` rows. These are the register of documents that were actually issued,
 *     numbered and filed — legal records. Each one SNAPSHOTS its `letterTypeKey` and
 *     `letterTypeLabel`, so the register still reads correctly with the type gone.
 *   • `LetterNumberSeries` counters. Keyed on (organizationID, letterTypeKey), not on the
 *     type's `_id`. Deleting them would restart a legally-numbered series at 0001 and
 *     produce a duplicate reference number the day someone re-creates a type with the same
 *     key.
 *   • `DocumentBrandProfile` (letterheads). A different layer entirely — what a letter
 *     prints ON, in active use, and cloned/customised by these companies.
 *
 * WHAT IT REPAIRS ON THE WAY OUT
 *   `Organization.letterConfig.signatories[].appliesToLetterTypes` holds letter-type _ids.
 *   VariableResolver FILTERS the signature block on that list, so an id pointing at a
 *   deleted type makes the signatory silently DISAPPEAR from every letter — a letter that
 *   issues and files with no signature and no error. Any reference to a deleted type is
 *   stripped; a signatory left with an empty list applies to every letter type, which is
 *   the correct reading of "restricted to letters that no longer exist".
 *
 * THE SEEDERS ARE GONE FROM THIS REPO — index.js, utils/tenantProvisioning.js and
 * scripts/backfillTenantDocumentMasters.js no longer call seedLetterTypes/seedLetterDesigns.
 * That was not sufficient on its own: **more than one deployment writes to this database**,
 * and a stale instance still carrying the seeder re-created all 41 rows three hours after
 * they were first deleted. Code deleted in one checkout cannot stop another checkout from
 * writing.
 *
 * So this script is now the MANUAL entry point to a removal that also re-asserts itself on
 * every backend boot (see utils/purgeRetiredLetterCatalog.js, called from index.js). Running
 * it is only needed when you want the report, or want the rows gone before the next restart.
 *
 * USAGE
 *   node scripts/deleteSystemLetterTypes.js            # dry run — reports, changes nothing
 *   node scripts/deleteSystemLetterTypes.js --apply    # actually deletes
 */

import dotenv from 'dotenv';
dotenv.config();
import mongoose from 'mongoose';
// ONE implementation of the actual removal, shared with the boot-time re-assertion wired
// into index.js. This script adds the reporting and the dry run; it must not re-derive WHAT
// gets deleted, or the two would eventually disagree about which rows are safe to remove.
import { purgeRetiredLetterCatalog } from '../utils/purgeRetiredLetterCatalog.js';

const APPLY = process.argv.includes('--apply');

const main = async () => {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
    if (!uri) throw new Error('MONGODB_URI is not set');
    await mongoose.connect(uri);
    const db = mongoose.connection.db;

    console.log(`\n${APPLY ? '=== APPLYING ===' : '=== DRY RUN (pass --apply to delete) ==='}`);
    console.log(`database: ${db.databaseName}\n`);

    const letterTypes = db.collection('lettertypes');
    const templates = db.collection('templates');
    const organizations = db.collection('organizations');

    const systemTypes = await letterTypes
        .find({ organizationID: null, isSystemDefault: true })
        .project({ _id: 1, key: 1, label: 1 })
        .toArray();
    const systemTypeIds = systemTypes.map(t => t._id);

    if (!systemTypes.length) {
        console.log('Nothing to do — no system letter types exist.');
        await mongoose.disconnect();
        return;
    }

    const designs = await templates
        .find({ letterTypeID: { $in: systemTypeIds }, isSystemDefault: true })
        .project({ _id: 1, name: 1 })
        .toArray();

    // A NON-system template bound to a system type is a company's own design for a shipped
    // letter. Deleting the type orphans it, so it is REPORTED rather than quietly removed —
    // the company authored it and should decide.
    const orgDesigns = await templates
        .find({ letterTypeID: { $in: systemTypeIds }, isSystemDefault: { $ne: true } })
        .project({ _id: 1, name: 1, organizationID: 1 })
        .toArray();

    const issued = await db.collection('issuedletters')
        .countDocuments({ letterTypeID: { $in: systemTypeIds } });

    const orgsWithRefs = await organizations
        .find({ 'letterConfig.signatories.appliesToLetterTypes': { $in: systemTypeIds } })
        .project({ _id: 1, name: 1 })
        .toArray();

    const survivingTypes = await letterTypes.countDocuments({ organizationID: { $ne: null } });

    console.log(`system letter types to delete : ${systemTypes.length}`);
    console.log(`shipped designs to delete     : ${designs.length}`);
    console.log(`org-authored types kept       : ${survivingTypes}`);
    console.log(`issued letters kept (register): ${issued}`);
    console.log(`signatory restrictions to fix : ${orgsWithRefs.length}${orgsWithRefs.length ? ` (${orgsWithRefs.map(o => o.name).join(', ')})` : ''}`);
    if (orgDesigns.length) {
        console.log(`\n⚠ ${orgDesigns.length} COMPANY-AUTHORED design(s) are bound to a type being deleted`);
        console.log('  and will be left orphaned rather than deleted — review them:');
        for (const d of orgDesigns) console.log(`    · ${d.name} (org ${d.organizationID})`);
    }

    if (!APPLY) {
        console.log('\nDry run — nothing was changed. Re-run with --apply to delete.\n');
        await mongoose.disconnect();
        return;
    }

    const purged = await purgeRetiredLetterCatalog({ quiet: true });

    console.log(`\ndeleted designs        : ${purged.designs}`);
    console.log(`deleted letter types   : ${purged.types}`);
    console.log(`orgs signatory-repaired: ${purged.signatoriesRepaired}`);
    console.log('\nDone. Letter types are now per-company only.');
    console.log('This also re-runs on every backend boot, so a stale deployment that');
    console.log('re-seeds the catalog is undone automatically — see');
    console.log('utils/purgeRetiredLetterCatalog.js.\n');

    await mongoose.disconnect();
};

main()
    .then(() => process.exit(0))
    .catch((e) => { console.error('FAILED:', e); process.exit(1); });
