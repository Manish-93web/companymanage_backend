/**
 * verifyLetterRunningHeader.js — proves the letterhead repeats on every page of the PDF.
 *
 * Runs with NO database and NO server: the composer, the resolver's mock context, the
 * Handlebars engine and the PDF renderer are all pure enough to drive offline.
 *
 * WHAT IT CHECKS, and why each check exists:
 *
 *  1. The composed HTML carries the `data-block="letterhead"` marker. Without it the PDF
 *     renderer cannot find the letterhead and silently falls back to printing it once on
 *     page 1 — a regression that looks like nothing at all.
 *  2. A letter long enough to need several pages actually produces several pages. A
 *     single-page fixture would make every other assertion here vacuously true.
 *  3. The letterhead appears on EVERY page of the rendered PDF. Checked against the
 *     produced document rather than the document definition, because pdfmake accepts a
 *     `header` and then **silently discards it** if its laid-out height exceeds the
 *     top-margin band it was given. That is exactly how this shipped broken the first
 *     time: the header was measured 13pt short, so it was dropped from every page with no
 *     error anywhere.
 *  4. It appears exactly ONCE per page — the failure on the other side is the letterhead
 *     printing twice on page 1, once from the header band and once from the content flow
 *     it should have been lifted out of.
 *  5. A letter with no marker still prints exactly one letterhead, so the 6 letters already
 *     issued and filed are not re-laid-out by this change.
 *  6. Both letterhead modes repeat — a text/address header and a logo image header go
 *     through different branches of `measureNodes`.
 *
 * Usage: node scripts/verifyLetterRunningHeader.js
 */

import { createRequire } from 'module';
import { composeLetterHtml } from '../services/LetterComposer.service.js';
import { renderTemplate } from '../services/TemplateEngine.service.js';
import { buildMockContext } from '../services/VariableResolver.service.js';
import { renderLetterHtmlToPdf } from '../services/LetterPdf.service.js';

// pdfkit SUBSETS the embedded font, so the letter's text is stored as glyph ids — grepping
// the raw PDF bytes for a word finds nothing even when the word is plainly on the page.
// (Not hypothetical: the first version of this file asserted on raw bytes and reported
// "0 occurrences" for a letterhead that was, at that point, genuinely absent AND for one
// that was present.) pdf-parse maps the glyphs back, so these assertions read the letter
// the way a person opening it would.
const pdfParse = createRequire(import.meta.url)('pdf-parse');

let failures = 0;
const assert = (cond, label, detail = '') => {
    if (cond) { console.log(`  OK   ${label}`); return; }
    failures++;
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
};

const readPdf = async (buf) => {
    const parsed = await pdfParse(buf);
    return { pages: parsed.numpages, text: parsed.text };
};

const countIn = (text, needle) => (text.match(new RegExp(needle, 'g')) || []).length;

// A 1×1 transparent PNG is enough: the check is that an IMAGE letterhead is measured and
// repeated, not what it depicts.
const LOGO_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const MARK = 'ACMEWIDGETS';
const ADDRESS_BLOCK =
    `<div style="font-size:10pt;line-height:1.4;">${MARK} TOWER, Sector 99, Noida 201304</div>`
    + '<div style="font-size:10pt;line-height:1.4;">+91 120 4000 1234 | hr@acmewidgets.example</div>';

const run = async () => {
    console.log('\n── The composed letterhead is findable ──');

    const blocks = [
        { key: 'letterhead', enabled: true, order: 0, config: { showAddress: true, showRule: true } },
        { key: 'refDate', enabled: true, order: 1, config: { showRef: true, showDate: true } },
        { key: 'recipient', enabled: true, order: 2, config: { fields: ['name', 'code'], showSalutation: true, salutation: 'Dear' } },
        { key: 'subject', enabled: true, order: 3, config: { text: 'Appointment', showPrefix: true, bold: true } },
        { key: 'body', enabled: true, order: 4, config: { alignment: 'left' } },
        { key: 'signatureRow', enabled: true, order: 5, config: { slots: ['primary'], showLine: true, closing: 'Yours sincerely,' } },
    ];

    // Long enough to force page breaks — the whole point is what happens on page 2+.
    const longBody = Array.from({ length: 26 }, (_, i) =>
        `<p style="margin:0 0 4mm 0;text-align:justify;">Clause ${i + 1}. `
        + 'The terms and conditions of your employment are set out in this letter and in the '
        + 'policies of the Company as amended from time to time. You are required to devote '
        + 'your whole time and attention to the business of the Company and to comply with '
        + 'all lawful and reasonable instructions given to you.</p>').join('');

    const source = composeLetterHtml({ blocks, bodyHtml: longBody, subjectType: 'employee' });

    assert(/data-block="letterhead"/.test(source),
        'the composer marks the letterhead block',
        'without the marker the PDF renderer cannot hoist it into a running header');

    const render = (extra, key) => renderTemplate(`verify:runheader:${key}`, 0, source, {
        ...buildMockContext(),
        letterhead_html: '',
        company_address_block: ADDRESS_BLOCK,
        ...extra,
    });

    const { html, errors } = render({ letterhead_mode: 'text' }, 'text');
    assert(!errors.length, 'the letter renders with no unresolved merge fields', errors.join('; '));

    console.log('\n── The PDF repeats it ──');

    const pdf = await renderLetterHtmlToPdf({ html, title: 'Running header check' });
    assert(Buffer.isBuffer(pdf) && pdf.length > 1000, 'a PDF is produced', `${pdf?.length} bytes`);

    const { pages, text } = await readPdf(pdf);
    assert(pages >= 2, 'the fixture is genuinely multi-page', `rendered ${pages} page(s)`);

    const occurrences = countIn(text, MARK);
    assert(occurrences >= pages,
        'the letterhead appears on every page',
        `found ${occurrences} of ${pages} — pdfmake DISCARDS a header taller than its`
        + ' top-margin band, so 0 is what an under-measured band looks like');
    assert(occurrences <= pages,
        'the letterhead is not drawn twice on any page',
        `found ${occurrences} across ${pages} page(s) — it is still in the content flow too`);

    assert(/Clause 1\./.test(text) && /Clause 26\./.test(text),
        'the body still renders in full, start to finish');

    console.log('\n── Without a marker, nothing changes ──');

    const unmarked = html.replace(/data-block="letterhead"/g, '');
    const legacy = await readPdf(await renderLetterHtmlToPdf({ html: unmarked, title: 'Legacy check' }));
    assert(countIn(legacy.text, MARK) === 1,
        'an already-issued letter (no marker) prints the letterhead exactly once',
        'letters already filed must not be re-laid-out by this change');

    console.log('\n── A logo letterhead repeats too ──');

    const logoHtml = render({
        letterhead_mode: 'logo',
        letterhead_logo: LOGO_PNG,
        letterhead_logo_height: '18mm',
    }, 'logo').html;
    const logo = await readPdf(await renderLetterHtmlToPdf({ html: logoHtml, title: 'Logo header check' }));
    assert(countIn(logo.text, MARK) === logo.pages,
        'a logo letterhead repeats on every page and is not doubled',
        `found ${countIn(logo.text, MARK)} across ${logo.pages} page(s)`);

    console.log(
        failures
            ? `\nFAILED — ${failures} check(s) failed.\n`
            : '\nOK — the letterhead repeats on every page, in both letterhead modes.\n',
    );
    process.exit(failures ? 1 : 0);
};

run().catch((e) => { console.error('FAILED:', e); process.exit(1); });
