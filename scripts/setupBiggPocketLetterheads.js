/**
 * setupBiggPocketLetterheads.js — give the BiggPockets group's two operating companies their
 * real printed letterhead, as full-page stationery.
 *
 * WHY STATIONERY AND NOT A HEADER + FOOTER
 * ----------------------------------------
 * `BP Stationary_Letterhead_AW.pdf` is one full-bleed sheet: an orange rule across the very
 * top, the logo, a pale monogram running the height of the page, a curved blue band across
 * the foot carrying the address and the tagline, and an orange strip at the very bottom.
 * Split into header/footer bands it cannot be reproduced — the bands are inset by the page
 * margins so nothing bleeds to the paper edge, and the footer band travels with the content
 * flow instead of sitting at the foot of every page. So the artwork is set as the profile's
 * `watermark.fullPage` image, which LetterPdf draws as the page background on every page,
 * and the header / address block / footer are switched OFF so nothing prints twice.
 *
 * THE MARGINS ARE MEASURED, NOT GUESSED. From the artwork's own vector geometry (A4,
 * 595.28 x 841.89 pt): the logo ends at y=59.8pt (21mm) and the blue footer band begins at
 * y=692.6pt (244mm, i.e. 53mm off the bottom). The body therefore starts at 28mm and stops
 * 55mm above the foot; anything less and the letter prints over the artwork. Left/right stay
 * at a normal 20mm — the monogram is background and text is meant to sit over it.
 *
 * The two sheets differ only in the company named in the footer band, so each child company
 * gets its OWN profile: Aim Advisory Services Pvt. Ltd. (PDF page 1) and BiggPocket Fintech
 * Pvt. Ltd. (page 2). Neither inherits the other's.
 *
 * Idempotent — keyed by (organizationID, name); re-running updates in place rather than
 * creating a second profile. Artwork comes from scripts/extractBiggPocketLetterheadArt.js.
 *
 * USAGE
 *   node scripts/setupBiggPocketLetterheads.js           # dry run — prints the plan
 *   node scripts/setupBiggPocketLetterheads.js --apply
 */
import dotenv from 'dotenv';
dotenv.config();
import fs from 'fs';
import mongoose from 'mongoose';

const APPLY = process.argv.includes('--apply');
const ART = 'D:/SAINT HRMS/_biggpocket_letterhead';

const COMPANIES = [
    {
        orgName: /^Aim Advisory/i,
        profileName: 'Aim Advisory — Letterhead',
        art: 'aim_advisory_300dpi.png',
        description: 'The printed BiggPocket stationery naming Aim Advisory Services Pvt. Ltd. '
                   + '(BP Stationary_Letterhead_AW.pdf, page 1), rendered at 300 DPI.',
    },
    {
        orgName: /^BiggPocket Fintech/i,
        profileName: 'BiggPocket Fintech — Letterhead',
        art: 'biggpocket_fintech_300dpi.png',
        description: 'The printed BiggPocket stationery naming BiggPocket Fintech Pvt. Ltd. '
                   + '(BP Stationary_Letterhead_AW.pdf, page 2), rendered at 300 DPI.',
    },
];

/** Everything the artwork already prints is turned off, so the letter adds only its text. */
const stationeryProfile = (imageDataUri) => ({
    header:       { mode: 'none', showRule: false },
    footer:       { mode: 'none', showPageNumbers: false },
    addressBlock: { useOrgAddress: false, overrideHtml: '' },
    watermark:    { enabled: true, fullPage: true, imageDataUri, text: '', opacity: 1 },
    page: {
        size: 'A4',
        // top clears the logo (21.1mm); bottom clears the blue band, whose highest point is
        // at 244.3mm — so 54mm off the foot leaves ~1mm and nothing prints over the artwork.
        marginsMm: { top: 25, right: 20, bottom: 54, left: 20 },
        fontFamily: 'Arial, Helvetica, sans-serif',
        // 10.5/1.4 rather than the 11/1.5 default. This sheet gives a letter only ~218mm of
        // writable height — the artwork owns the rest — and at the default typography a
        // perfectly ordinary one-page letter spilled a closing paragraph onto page 2, which
        // then pushed the annexure onto a third page. Still a normal business-letter size.
        fontSizePt: 10.5,
        lineHeight: 1.4,
    },
    active: true,
});

const main = async () => {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
    if (!uri) throw new Error('MONGODB_URI is not set');
    await mongoose.connect(uri);
    const db = mongoose.connection.db;
    const orgs = db.collection('organizations');
    const profiles = db.collection('documentbrandprofiles');

    console.log(`\n${APPLY ? '=== APPLYING ===' : '=== DRY RUN (pass --apply to write) ==='}`);
    console.log(`database: ${db.databaseName}\n`);

    for (const c of COMPANIES) {
        const org = await orgs.findOne({ name: c.orgName });
        if (!org) { console.log(`⚠ no organisation matching ${c.orgName} — skipped`); continue; }

        const file = `${ART}/${c.art}`;
        if (!fs.existsSync(file)) {
            console.log(`⚠ artwork missing: ${file} — run scripts/extractBiggPocketLetterheadArt.js first`);
            continue;
        }
        const bytes = fs.readFileSync(file);
        const dataUri = `data:image/png;base64,${bytes.toString('base64')}`;

        const existing = await profiles.findOne({ organizationID: org._id, name: c.profileName });
        console.log(`▸ ${org.name}`);
        console.log(`   profile   : "${c.profileName}" ${existing ? '(updating existing)' : '(creating)'}`);
        console.log(`   artwork   : ${c.art} — ${Math.round(bytes.length / 1024)} KB`);
        console.log('   header/footer/address block: OFF (the sheet already prints them)');
        // Read from the object rather than repeating the numbers in a string — a hardcoded
        // line here reported the old margins for a run that wrote new ones.
        const pg = stationeryProfile('').page;
        console.log(`   margins   : ${pg.marginsMm.top}mm top · ${pg.marginsMm.bottom}mm bottom · ${pg.marginsMm.left}mm sides`
            + ` · ${pg.fontSizePt}pt/${pg.lineHeight}`);
        console.log(`   org default brand profile: ${org.letterConfig?.defaultBrandProfileId
            ? String(org.letterConfig.defaultBrandProfileId) : '(none — will be set)'}`);

        if (!APPLY) { console.log(''); continue; }

        const doc = stationeryProfile(dataUri);
        let profileId;
        if (existing) {
            await profiles.updateOne({ _id: existing._id }, {
                $set: { ...doc, description: c.description, isDefault: true, updatedAt: new Date() },
            });
            profileId = existing._id;
        } else {
            const res = await profiles.insertOne({
                name: c.profileName,
                description: c.description,
                organizationID: org._id,
                isSystemDefault: false,
                isDefault: true,
                ...doc,
                createdBy: null,
                updatedBy: null,
                createdAt: new Date(),
                updatedAt: new Date(),
            });
            profileId = res.insertedId;
        }

        // One default per org — the controller enforces this on its own writes, so a direct
        // write has to do the same or two profiles both claim the default.
        await profiles.updateMany(
            { organizationID: org._id, _id: { $ne: profileId } },
            { $set: { isDefault: false } },
        );
        await orgs.updateOne({ _id: org._id }, { $set: { 'letterConfig.defaultBrandProfileId': profileId } });
        console.log(`   ✓ profile ${profileId} saved and set as this company's letterhead\n`);
    }

    console.log(APPLY
        ? 'Done. Render a proof: node scripts/renderLetterheadProofs.js\n'
        : 'Dry run — nothing was written. Re-run with --apply.\n');
    await mongoose.disconnect();
};

main()
    .then(() => process.exit(0))
    .catch((e) => { console.error('FAILED:', e); process.exit(1); });
