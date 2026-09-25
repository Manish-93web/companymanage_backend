/**
 * renderLetterheadProofs.js — render every company's CURRENT letterhead to a real PDF.
 *
 * A letterhead is four settings across two screens (header, address block, footer,
 * watermark) plus whatever the organisation record supplies, and none of those screens
 * shows the result. This renders the actual thing — through the same composer, resolver
 * and PDF engine that issue a letter — so "is this company's letterhead right?" is
 * answered by looking at a page instead of by reading config.
 *
 * The fixture is deliberately LONG ENOUGH TO RUN PAST ONE PAGE. A letterhead that prints
 * once and leaves page 2 bare looks perfect on a one-page proof.
 *
 * Writes to _letterhead_proofs/ (PDF + HTML per company). Reads only.
 *
 * Usage: node scripts/renderLetterheadProofs.js [orgNameRegex]
 */
import dotenv from 'dotenv'; dotenv.config();
import fs from 'fs';
import mongoose from 'mongoose';

const OUT = 'D:/SAINT HRMS/_letterhead_proofs';

const main = async () => {
    await mongoose.connect(process.env.MONGODB_URI || process.env.MONGO_URI);
    const { Organization } = await import('../models/Organization.model.js');
    const { composeLetterHtml } = await import('../services/LetterComposer.service.js');
    const { renderTemplate } = await import('../services/TemplateEngine.service.js');
    const { buildPreviewContext } = await import('../services/VariableResolver.service.js');
    const { renderLetterHtmlToPdf } = await import('../services/LetterPdf.service.js');

    fs.mkdirSync(OUT, { recursive: true });

    const blocks = [
        { key: 'letterhead', enabled: true, order: 0, config: { showAddress: true, showRule: true } },
        { key: 'refDate', enabled: true, order: 1, config: { showRef: true, showDate: true } },
        { key: 'recipient', enabled: true, order: 2, config: { fields: ['name', 'designation'], showSalutation: true, salutation: 'Dear' } },
        { key: 'subject', enabled: true, order: 3, config: { text: 'Letterhead proof', showPrefix: true, bold: true } },
        { key: 'body', enabled: true, order: 4, config: { alignment: 'left' } },
        { key: 'signatureRow', enabled: true, order: 5, config: { slots: ['primary'], showLine: true, closing: 'Yours sincerely,' } },
        { key: 'footerNote', enabled: true, order: 6, config: { showProfileFooter: true, showOrgFooterNote: true } },
    ];
    const body = Array.from({ length: 24 }, (_, i) =>
        `<p style="margin:0 0 4mm 0;text-align:justify;">Clause ${i + 1}. Filler text, present only so this proof runs past a single page.</p>`).join('');
    const source = composeLetterHtml({ blocks, bodyHtml: body, subjectType: 'employee' });

    // A name regex proofs ANY company, not only the Kanpeki tree this started life on —
    // every tenant's letterhead is worth looking at before believing it. With no argument
    // the original default stands.
    const filter = process.argv[2] ? new RegExp(process.argv[2], 'i') : null;
    const orgs = filter
        ? await Organization.find({ name: filter }).select('name').sort({ name: 1 }).lean()
        : await (async () => {
            const kg = await Organization.findOne({ name: /^Kanpeki/i }).select('name').lean();
            return [kg, ...await Organization.find({ parentOrganization: kg._id }).select('name').sort({ name: 1 }).lean()]
                .filter(Boolean);
        })();

    for (const o of orgs) {
        const ctx = await buildPreviewContext({ orgID: String(o._id) });
        const { html } = renderTemplate(`proof:${o._id}:${source.length}`, 0, source, ctx);
        const safe = o.name.replace(/[^\w]+/g, '_');
        fs.writeFileSync(`${OUT}/${safe}.html`, html);
        try {
            const pdf = await renderLetterHtmlToPdf({ html, title: `${o.name} — letterhead proof` });
            fs.writeFileSync(`${OUT}/${safe}.pdf`, pdf);
            const s = pdf.toString('latin1');
            console.log(`${o.name.slice(0, 34).padEnd(35)} ${(s.match(/\/Type\s*\/Page[^s]/g) || []).length}pg `
                + `${String(Math.round(pdf.length / 1024)).padStart(4)}KB | header=${ctx.letterhead_mode}`
                + ` | footer=${ctx.footer_html ? 'yes' : 'no'} | watermark=${ctx.watermark_enabled ? 'yes' : 'no'}`
                + ` | signatory=${ctx.signatory_primary?.name || '(none — prints a blank line)'}`);
        } catch (e) {
            console.log(`${o.name.padEnd(35)} FAILED — ${e.message}`);
        }
    }
    console.log(`\nOpen: ${OUT}`);
    await mongoose.disconnect();
};

main().then(() => process.exit(0)).catch(e => { console.error('FAILED:', e); process.exit(1); });
