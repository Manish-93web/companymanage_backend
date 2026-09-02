/**
 * PdfRenderer.service.js — the seam that keeps "who renders a letter's PDF" a deployment
 * decision rather than an architectural one.
 *
 * NOW: `mode: 'server'` is the DEFAULT and is implemented.
 * ------------------------------------------------------
 * The original reasoning ("no headless browser on Azure App Service zip-deploy, therefore
 * no server-side PDF") conflated *server-side rendering* with *Chromium*. It only ruled out
 * Puppeteer/Playwright. `services/LetterPdf.service.js` renders with pdfmake — pure JS, no
 * native binaries, no browser — so the constraint never applied to it.
 *
 * Why the default flipped:
 *   • the client raster path produced 8–15 MB images for a 3–4 page letter, which the 15 MB
 *     upload cap then rejected as a bare 500 ("File too large") — the reported bug;
 *   • past ~8,192px of letter it silently produced nothing at all;
 *   • the PDF was an IMAGE: unsearchable, and `pageBreak` blocks had no effect.
 *   The server path renders the same letters at ~30 KB as real text.
 *
 * `mode: 'client'` is retained as an escape hatch (LETTER_PDF_MODE=client) and both
 * `/attach` endpoints keep working unchanged, so a tenant mid-release cannot break.
 *
 * See Docs/LETTERS_AUTOMATION_AND_TEMPLATES_PLAN.md §3 (T1) and D6.2.
 */

import { renderLetterHtmlToPdf } from './LetterPdf.service.js';

export const PDF_RENDER_MODES = ['client', 'server'];

/**
 * Anything other than an explicit 'client' means server. The safe default is now the one
 * that produces a correct, small, searchable document without a browser in the path.
 */
export const getPdfRenderMode = () =>
    (process.env.LETTER_PDF_MODE === 'client' ? 'client' : 'server');

/**
 * Render letter HTML to a PDF buffer.
 *
 * @param {Object} params
 * @param {string} params.html    — the canonical letter HTML (`IssuedLetter.renderedHtml`)
 * @param {string} [params.title] — PDF document title; the reference number is the sensible value
 * @returns {Promise<Buffer|null>} null when rendering is deliberately left to the client
 * @throws when server-side rendering is on and the letter cannot be rendered — callers
 *         treat materialization as non-fatal, so this must be visible to them, not swallowed here.
 */
export const renderToPdf = async ({ html, title = 'Letter' } = {}) => {
    if (getPdfRenderMode() === 'client') return null;
    return renderLetterHtmlToPdf({ html, title });
};
