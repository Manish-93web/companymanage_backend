/**
 * fixKanpekiLetterheads.js — correct two Kanpeki-group letterheads against their SOURCE
 * documents, rather than against what someone typed into the app.
 *
 * WHY THIS IS A SCRIPT AND NOT A UI EDIT
 * --------------------------------------
 * Both changes come from binary source files the app cannot read — the company's own Word
 * letterheads — so the values are transcribed from `Impavido Letter Head.docx` and the
 * header/footer parts of `Perfeita Botanics Pvt Ltd - Offer Letter.docx`. Writing them here
 * keeps the provenance next to the values: anyone asking "why this address?" can see which
 * file it came from, which is not true of a value typed into a form.
 *
 * ── 1. IMPAVIDO: the letterhead printed the wrong address ────────────────────
 *
 * It printed `E-70, SECTOR-7, NOIDA, U.P – 201301, MOB- 9315039700`, while BOTH the
 * company's own `Impavido Letter Head.docx` and its Organization record say
 * `B-6 & 7, Sector-99, Noida, U.P. - 201304`. Confirmed by the product owner (2026-08-18)
 * that the .docx is authoritative. The .docx header/footer read, verbatim:
 *
 *     IMPAVIDO ENTERPRISES PVT. LTD.
 *     GSTIN - 09AAFCI1032G1ZX                    PAN – AAFCI1032G
 *     ADDRESS: B6&7, SECTOR-99, NOIDA, U.P- 201304    CONT. NO- 7428257560
 *
 * The existing red-on-white centred styling is KEPT — that is the company's design choice
 * and nothing about it was reported as wrong. Only the facts change. `PAN` is added because
 * the source letterhead carries it; `CIN` is kept because the source does not contradict it.
 *
 * ── 2. PERFEITA: a three-layer letterhead flattened into one ─────────────────
 *
 * Perfeita's letterhead is not a header — it is three separate artworks, which is why it
 * was described as "kaafi complicated":
 *
 *   • header  — a dark-green angled banner, "PERFEITA BOTANICS PVT. LTD." (1820x271)
 *   • WATERMARK — a very pale "KERASYL" wordmark (2482x2104), which Word stores in the
 *     header layer, and which is easily mistaken for a second header image
 *   • footer  — a band carrying GSTIN, phone and the registered address (1820x240)
 *
 * The stored profile had the artwork in the wrong slots and no watermark at all. Word's
 * `titlePg` is NOT set on the source document, so the DEFAULT header/footer apply to every
 * page — there is no separate first-page design to reproduce.
 *
 * Both bands are set as full-width HTML images rather than through `header.mode: 'logo'`:
 * the logo path caps at `max-width:70%`, which would letterbox an edge-to-edge banner.
 *
 * USAGE
 *   node scripts/fixKanpekiLetterheads.js           # dry run — prints the diff, writes nothing
 *   node scripts/fixKanpekiLetterheads.js --apply
 */

import dotenv from 'dotenv';
dotenv.config();
import fs from 'fs';
import mongoose from 'mongoose';

const APPLY = process.argv.includes('--apply');

// Extracted from the Perfeita offer letter's word/media/ parts. Kept as file paths rather
// than inlined base64 so this script stays readable and the source stays traceable.
const PERFEITA_ART = 'D:/SAINT HRMS/_perfeita';
const dataUri = (file, mime) =>
    `data:${mime};base64,${fs.readFileSync(`${PERFEITA_ART}/${file}`).toString('base64')}`;

/** Verbatim from Impavido Letter Head.docx (header1.xml + footer1.xml). */
const IMPAVIDO_HEADER_HTML = [
    '<div style="text-align:center;color:#cc0000;font-weight:bold;font-size:18pt;">IMPAVIDO ENTERPRISES PVT. LTD.</div>',
    '<div style="text-align:center;color:#cc0000;font-weight:bold;font-size:10pt;margin-top:0.5mm;">GSTIN: 09AAFCI1032G1ZX &nbsp;&nbsp;|&nbsp;&nbsp; PAN: AAFCI1032G</div>',
    '<div style="text-align:center;color:#cc0000;font-weight:bold;font-size:10pt;margin-top:0.5mm;">CIN: U36100UP2018PTC11139</div>',
    '<div style="text-align:center;color:#cc0000;font-weight:bold;font-size:10pt;margin-top:0.5mm;">B-6 &amp; 7, SECTOR-99, NOIDA, U.P. - 201304 &nbsp;&nbsp;|&nbsp;&nbsp; CONT. NO: 7428257560</div>',
].join('\n');

const main = async () => {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
    if (!uri) throw new Error('MONGODB_URI is not set');
    await mongoose.connect(uri);
    const db = mongoose.connection.db;
    const profiles = db.collection('documentbrandprofiles');
    const orgs = db.collection('organizations');

    console.log(`\n${APPLY ? '=== APPLYING ===' : '=== DRY RUN (pass --apply to write) ==='}`);
    console.log(`database: ${db.databaseName}\n`);

    const byOrgName = async (rx) => orgs.findOne({ name: rx });
    const activeProfile = async (org) => {
        const id = org?.letterConfig?.defaultBrandProfileId;
        return id ? profiles.findOne({ _id: id }) : null;
    };

    // ── Impavido ──────────────────────────────────────────────────────────────
    const impavido = await byOrgName(/^Impavido/i);
    const impProfile = await activeProfile(impavido);
    if (!impProfile) {
        console.log('⚠ Impavido has no active letterhead — skipped.');
    } else {
        console.log(`▸ Impavido → "${impProfile.name}"`);
        console.log('   BEFORE:', impProfile.header?.html?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 130));
        console.log('   AFTER :', IMPAVIDO_HEADER_HTML.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim().slice(0, 130));
        if (APPLY) {
            await profiles.updateOne({ _id: impProfile._id }, {
                $set: { 'header.mode': 'html', 'header.html': IMPAVIDO_HEADER_HTML, 'header.showRule': true },
            });
            console.log('   ✓ updated');
        }
    }

    // ── Perfeita ──────────────────────────────────────────────────────────────
    const perfeita = await byOrgName(/^PERFEITA/i);
    const perProfile = await activeProfile(perfeita);
    if (!perProfile) {
        console.log('\n⚠ Perfeita has no active letterhead — skipped.');
    } else {
        const banner = dataUri('image4.jpeg', 'image/jpeg');
        const footerBand = dataUri('image5.jpeg', 'image/jpeg');
        const kerasyl = dataUri('image3.jpeg', 'image/jpeg');

        // Full-bleed: the banner and footer band are edge-to-edge artwork in the source.
        // `display:block` kills the inline-image baseline gap that would otherwise leave a
        // hairline of white under each band.
        const headerHtml = `<div style="margin:0;"><img src="${banner}" alt="Perfeita Botanics Pvt. Ltd." style="width:100%;display:block;" /></div>`;
        const footerHtml = `<div style="margin:0;"><img src="${footerBand}" alt="" style="width:100%;display:block;" /></div>`;

        console.log(`\n▸ Perfeita → "${perProfile.name}"`);
        console.log(`   header : banner image, full width (${Math.round(banner.length / 1024)} KB)`);
        console.log(`   footer : contact band, full width (${Math.round(footerBand.length / 1024)} KB)`);
        console.log(`   watermark: KERASYL wordmark (${Math.round(kerasyl.length / 1024)} KB) @ 10% — was MISSING`);
        console.log('   name   : drop the "(draft)" suffix');
        if (APPLY) {
            await profiles.updateOne({ _id: perProfile._id }, {
                $set: {
                    name: 'Perfeita Botanics — Letterhead',
                    'header.mode': 'html',
                    'header.html': headerHtml,
                    // The artwork already carries the rule; a drawn one would double it.
                    'header.showRule': false,
                    // The band states the address, so the generated address block must not
                    // repeat it underneath.
                    'addressBlock.useOrgAddress': false,
                    'addressBlock.overrideHtml': '',
                    'footer.mode': 'html',
                    'footer.html': footerHtml,
                    'watermark.enabled': true,
                    'watermark.imageDataUri': kerasyl,
                    'watermark.text': '',
                    'watermark.opacity': 0.1,
                    // The bands are edge-to-edge, so the page needs no side margin at the
                    // very top/bottom; the body keeps a normal measure.
                    'page.marginsMm.top': 8,
                    'page.marginsMm.bottom': 8,
                    'page.marginsMm.left': 18,
                    'page.marginsMm.right': 18,
                },
            });
            console.log('   ✓ updated');
        }
    }

    console.log(APPLY
        ? '\nDone. Re-render the proofs to check.\n'
        : '\nDry run — nothing was written. Re-run with --apply.\n');

    await mongoose.disconnect();
};

main()
    .then(() => process.exit(0))
    .catch((e) => { console.error('FAILED:', e); process.exit(1); });
