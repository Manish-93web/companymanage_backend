/**
 * fixPptPackmenAddresses.js — verify PPT's and Packmen's letterheads against their SOURCE
 * documents, and correct the one thing that turned out to be wrong.
 *
 * WHAT THE SOURCES ACTUALLY SAY
 * -----------------------------
 * Both companies' offer letters carry their letterhead in the Word header/footer parts.
 * Neither document sets `w:titlePg`, so the DEFAULT header/footer applies to every page —
 * there is no separate first-page design in either.
 *
 *   PPT — `PPT - Offer Letter.docx`
 *     default header (header2.xml), as TEXT:
 *       PPT INC / GSTIN: 09ABAFP6081D1ZA / Mob. No: 9818299156
 *     default footer (footer2.xml), as TEXT:
 *       402, Ecotech-III, Udyog Kendra-II, Greater Noida, Uttar Pradesh - 201306
 *
 *   PACKMEN — `Packmen Exim Pvt Ltd - Offer Letter.docx`
 *     default header (header2.xml): the "Packmen — From Developement to Delivery" script
 *       logo (image1.jpeg, 679x482)
 *     default footer (footer2.xml): a band (image2.jpeg, 2048x159) reading
 *       II PACKMEN EXIM ( P ) LTD. II
 *       II E-70, Sector-7, Noida-201301 II 8826100465, 8826100493 II 0120-242307 II
 *
 * BOTH LETTERHEADS IN THE APP ALREADY MATCH THAT, EXACTLY — PPT's header and footer text
 * are the source text verbatim, and Packmen's uploaded logo is that same image with the
 * footer band transcribed word for word. So neither letterhead is edited here. They are
 * only renamed off "(draft)", because "draft" is what stopped anyone trusting them.
 *
 * ⚠️ `New Packmen Letter Head.docx` IS A RED HERRING. Its footer reads
 * "B6&7, SECTOR-99, NOIDA, U.P- 201304 CONT. NO- 7428257560" — byte-identical to
 * Impavido's, i.e. a copy-paste that was never updated. Packmen's own offer-letter artwork
 * says E-70, Sector-7, Noida-201301, and Packmen's Organization record already says the
 * same. The stale .docx is NOT followed.
 *
 * THE ONE REAL DEFECT: PPT's Organization record holds Packmen's address
 * ("E70 sector 7, ... Noida ... 201301") rather than its own. That does not show on its
 * letters — its letterhead sets `addressBlock.useOrgAddress: false` — but `{{company_address}}`
 * resolves from the record, so any document that prints the company address (and anything
 * outside Letters that reads it) states the wrong place of business.
 *
 * PERFEITA and INDEBO were added after the first run, each on the same finding: their
 * Organization records carried the SAME wrong address (Packmen's), and each company's own
 * footer artwork gives the right one. FOUR of the six companies in this group had that one
 * address copy-pasted onto them at setup; only Packmen's was actually Packmen's.
 *
 * Neither company's LETTERHEAD is edited here — Perfeita's was rebuilt in
 * scripts/fixKanpekiLetterheads.js, and Indebo's stored images proved byte-identical (md5)
 * to the ones in its source document.
 *
 * (The filename is historical — this started as a PPT/Packmen check and grew as each
 * company was verified against its own source document.)
 *
 * USAGE
 *   node scripts/fixPptPackmenAddresses.js           # dry run
 *   node scripts/fixPptPackmenAddresses.js --apply
 */

import dotenv from 'dotenv';
dotenv.config();
import mongoose from 'mongoose';

const APPLY = process.argv.includes('--apply');

// Transcribed from word/footer2.xml of PPT - Offer Letter.docx.
const PPT_ADDRESS = '402, Ecotech-III, Udyog Kendra-II, Greater Noida, Uttar Pradesh - 201306';

/**
 * Transcribed from Perfeita's own footer band (image5.jpeg inside
 * `Perfeita Botanics Pvt Ltd - Offer Letter.docx`). Added on the product owner's go-ahead
 * after this script's first run reported the defect.
 *
 * TWO DELIBERATE DEPARTURES FROM THE ARTWORK, because this is a DATA FIELD rather than a
 * reproduction of the artwork:
 *   • The band is set in all-caps as a design choice; the record uses normal case, matching
 *     how PPT's is stored.
 *   • The band reads "UDYOG KENRA-II". That is a typo in the artwork — the estate is Udyog
 *     KENDRA-II, and PPT's own band for the same estate spells it correctly. The RECORD
 *     carries the correct spelling; the artwork is left exactly as the company drew it,
 *     because correcting someone's logo is not this script's job.
 */
const PERFEITA_ADDRESS = 'Plot No 428, Ecotech-III, Udyog Kendra-II, Greater Noida, G.B. Nagar, Uttar Pradesh - 201306';

/**
 * Transcribed from Indebo's own footer band (image3.jpeg inside `Indebo - Offer Letter.docx`),
 * which reads:
 *
 *     PLOT NO. 402, UDYOG KENDRA-II,
 *     ECOTECH-III, GREATER NOIDA
 *     GAUTAM BUDDHA NAGAR, U P 201308
 *
 * Its record held Packmen's address — the fourth company with that same copy-paste. Its
 * LETTERHEAD needed nothing: the stored header and footer images are byte-identical (md5) to
 * the ones in the source document.
 */
const INDEBO_ADDRESS = 'Plot No. 402, Udyog Kendra-II, Ecotech-III, Greater Noida, Gautam Buddha Nagar, Uttar Pradesh - 201308';

const main = async () => {
    await mongoose.connect(process.env.MONGODB_URI || process.env.MONGO_URI);
    const db = mongoose.connection.db;
    const orgs = db.collection('organizations');
    const profiles = db.collection('documentbrandprofiles');

    console.log(`\n${APPLY ? '=== APPLYING ===' : '=== DRY RUN (pass --apply to write) ==='}`);
    console.log(`database: ${db.databaseName}\n`);

    // ── PPT: letterhead verified, organization record corrected ───────────────
    const ppt = await orgs.findOne({ name: /^PPT/i });
    console.log('▸ PPT INC');
    console.log('   letterhead : matches PPT - Offer Letter.docx verbatim — unchanged');
    console.log(`   address BEFORE: ${ppt.Address}`);
    console.log(`   address AFTER : ${PPT_ADDRESS}`);
    if (APPLY) {
        await orgs.updateOne({ _id: ppt._id }, { $set: { Address: PPT_ADDRESS } });
        await profiles.updateOne(
            { _id: ppt.letterConfig.defaultBrandProfileId },
            { $set: { name: 'PPT INC — Letterhead' } },
        );
        console.log('   ✓ address updated, profile renamed off "(draft)"');
    }

    // ── Packmen: nothing wrong ────────────────────────────────────────────────
    const packmen = await orgs.findOne({ name: /^Packmen/i });
    console.log('\n▸ Packmen Exim Private Limited');
    console.log('   letterhead : logo + footer band match the offer-letter artwork verbatim — unchanged');
    console.log(`   address    : ${packmen.Address}  ✓ already agrees with its own footer artwork`);
    if (APPLY) {
        await profiles.updateOne(
            { _id: packmen.letterConfig.defaultBrandProfileId },
            { $set: { name: 'Packmen Exim — Letterhead' } },
        );
        console.log('   ✓ profile renamed off "(draft)"');
    }

    // ── Perfeita: the same defect PPT had ─────────────────────────────────────
    const perfeita = await orgs.findOne({ name: /^PERFEITA/i });
    console.log('\n▸ PERFEITA BOTANICS');
    console.log('   letterhead : unchanged — rebuilt separately in fixKanpekiLetterheads.js');
    console.log(`   address BEFORE: ${perfeita.Address}`);
    console.log(`   address AFTER : ${PERFEITA_ADDRESS}`);
    console.log('   source: its own footer band — "PLOT NO 428, ECOTECH-III, UDYOG KENRA-II, GREATER NOIDA, G B NAGAR, U.P-201306"');
    if (APPLY) {
        await orgs.updateOne({ _id: perfeita._id }, { $set: { Address: PERFEITA_ADDRESS } });
        console.log('   ✓ address updated');
    }

    // ── Indebo: the fourth record carrying Packmen's address ──────────────────
    const indebo = await orgs.findOne({ name: /^Indebo/i });
    console.log('\n▸ Indebo Care LLP');
    console.log('   letterhead : header + footer images are byte-identical to the source .docx — unchanged');
    console.log(`   address BEFORE: ${indebo.Address}`);
    console.log(`   address AFTER : ${INDEBO_ADDRESS}`);
    if (APPLY) {
        await orgs.updateOne({ _id: indebo._id }, { $set: { Address: INDEBO_ADDRESS } });
        await profiles.updateOne(
            { _id: indebo.letterConfig.defaultBrandProfileId },
            { $set: { name: 'Indebo Care — Letterhead' } },
        );
        console.log('   ✓ address updated, profile renamed off "(draft)"');
    }

    // ── Left for a human: differences that are not obviously defects ──────────
    console.log('\n── Reported, NOT changed ──');
    console.log(`   Indebo email  : record "${indebo.OrganizationMail}" vs letterhead "accounts@indebocare.com"`);
    console.log('                   Both are plausible company addresses — which one is the contact of record is a business call.');
    console.log('   Indebo phone  : record has none; its letterhead prints +91-7683062384');
    console.log('   ⚠ PPT and Indebo BOTH state plot 402 in Udyog Kendra-II, Ecotech-III, Greater Noida,');
    console.log('     with different PINs (201306 vs 201308). Each is transcribed from that company\'s OWN');
    console.log('     artwork, so both are reproduced faithfully — but one of the two source documents may');
    console.log('     itself be a copy-paste. Worth confirming against the GST registrations.');

    console.log(APPLY ? '\nDone.\n' : '\nDry run — nothing was written.\n');
    await mongoose.disconnect();
};

main().then(() => process.exit(0)).catch(e => { console.error('FAILED:', e); process.exit(1); });
