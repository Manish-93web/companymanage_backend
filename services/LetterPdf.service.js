/**
 * LetterPdf.service.js — renders a letter's CANONICAL HTML into a real, text-based PDF.
 *
 * WHY THIS EXISTS
 * ---------------
 * The original materialization path rasterizes in the browser (`lib/letterToPdf.js`:
 * html2canvas → one lossless PNG → jsPDF). Three things break at length:
 *   1. a 3–4 page letter becomes a single ~1640×9000px PNG, comfortably 8–15 MB, which the
 *      15 MB upload cap then rejects — the user-visible **"File is too big"**;
 *   2. past ~8,192px of letter height, `scale: 2` pushes the canvas over Chrome's ~16,384px
 *      per-side limit and `toDataURL` yields a blank or throws, and the letter silently
 *      stays in the Pending tray;
 *   3. every letter is an IMAGE — not searchable, not selectable, and `pageBreak` blocks
 *      have no effect because the slicer cuts at fixed A4 heights.
 *
 * A text PDF of the same letter is ~50–200 KB and has none of those properties.
 *
 * WHY NOT A HEADLESS BROWSER
 * --------------------------
 * LETTER_TEMPLATE_ENGINE_PLAN.md O5 rejected server-side PDF because it assumed CHROMIUM
 * (Puppeteer/Playwright), which Azure App Service zip-deploy cannot host. That reasoning
 * does not extend to a pure-JS engine: `pdfmake` is plain npm, no native binaries, and the
 * standard-14 fonts are recognised BY NAME by the underlying pdfkit, so there are no font
 * files to ship either.
 *
 * WHY IT RENDERS THE HTML AND NOT THE BLOCKS
 * ------------------------------------------
 * `IssuedLetter.renderedHtml` is the letter of record — it is what was previewed, approved
 * and stored. Re-deriving a PDF from `blocks` would create a second rendering path that can
 * drift from the record it claims to represent. So this walks the stored HTML.
 *
 * That is only tractable because the HTML is OURS: `LetterComposer` emits inline styles
 * only, no `<style>` blocks and no CSS classes (both are permanent guards in
 * `verify:letter-compose`). Scanned across all 32 shipped designs, the entire vocabulary is
 * 12 tags and 28 CSS properties — a bounded grammar, not arbitrary HTML. The TipTap body
 * block can add a few inline tags on top, which are handled defensively below.
 *
 * See Docs/LETTERS_AUTOMATION_AND_TEMPLATES_PLAN.md §3 (T1) and D6.2.
 */

import fs from 'fs';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { parse } from 'node-html-parser';
import PdfPrinter from 'pdfmake';

// ─── Fonts ────────────────────────────────────────────────────────────────────

/**
 * ⚠️ THE STANDARD-14 FONTS ARE NOT USABLE HERE, and the reason is worth stating because
 * they are otherwise the obvious choice (pdfkit resolves Helvetica/Times/Courier BY NAME
 * with no font file at all).
 *
 * They are encoded WinAnsi, which has no ₹ (U+20B9). The first render of the appointment
 * letter printed **"¹12,00,000.00"** — the rupee sign silently substituted by a superscript
 * one, on the salary figure of a legal document. Every letter in this engine that carries
 * money carries ₹.
 *
 * Roboto is therefore embedded. It is the family pdfmake itself ships, and it covers ₹
 * along with the en-dash, curly quotes and bullet the shipped designs use. The four faces
 * are extracted into `assets/fonts/` rather than read out of `pdfmake/build/vfs_fonts.js`
 * at runtime, so nothing depends on that package's internal file layout.
 */
const FONT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'fonts');

const fontFile = (name) => {
    const p = path.join(FONT_DIR, name);
    if (!fs.existsSync(p)) {
        // Loud, not silent: a missing font here means every letter renders in a fallback
        // that cannot print a rupee sign, which is precisely the bug this replaced.
        throw new Error(`Letter PDF font missing: ${p}. Restore assets/fonts/ (extracted from pdfmake's bundled Roboto).`);
    }
    return p;
};

let cachedPrinter = null;
const getPrinter = () => {
    if (!cachedPrinter) {
        cachedPrinter = new PdfPrinter({
            Roboto: {
                normal:      fontFile('Roboto-Regular.ttf'),
                bold:        fontFile('Roboto-Medium.ttf'),
                italics:     fontFile('Roboto-Italic.ttf'),
                bolditalics: fontFile('Roboto-MediumItalic.ttf'),
            },
        });
    }
    return cachedPrinter;
};

// ─── Unit conversion ──────────────────────────────────────────────────────────

const PT_PER_MM = 2.834645669;
const PT_PER_PX = 0.75;          // CSS reference pixel at 96dpi
const PT_PER_IN = 72;

/**
 * Convert a CSS length to points.
 *
 * `basisPt` is what `%` and `em` resolve against — the containing width for `%`, the
 * inherited font size for `em`. Returns `null` (not 0) for an unparseable or absent value,
 * because "no margin declared" and "a margin of zero" are different instructions and
 * conflating them is how a layout silently collapses.
 */
const toPt = (value, basisPt = 0) => {
    if (value === null || value === undefined) return null;
    const s = String(value).trim();
    if (!s) return null;
    const m = s.match(/^(-?[\d.]+)\s*(mm|cm|pt|px|in|em|rem|%)?$/);
    if (!m) return null;
    const n = parseFloat(m[1]);
    if (!Number.isFinite(n)) return null;
    switch (m[2]) {
        case 'mm':  return n * PT_PER_MM;
        case 'cm':  return n * PT_PER_MM * 10;
        case 'pt':  return n;
        case 'in':  return n * PT_PER_IN;
        case 'em':
        case 'rem': return n * (basisPt || 0);
        case '%':   return (n / 100) * (basisPt || 0);
        case 'px':
        default:    return n * PT_PER_PX;
    }
};

// ─── Inline style parsing ─────────────────────────────────────────────────────

/** `style="a:b;c:d"` → `{ a: 'b', c: 'd' }`. Declarations without a colon are dropped. */
const parseStyle = (styleAttr) => {
    const out = {};
    for (const decl of String(styleAttr || '').split(';')) {
        const i = decl.indexOf(':');
        if (i === -1) continue;
        const key = decl.slice(0, i).trim().toLowerCase();
        const val = decl.slice(i + 1).trim();
        if (key) out[key] = val;
    }
    return out;
};

/**
 * CSS shorthand expansion: 1–4 values → { top, right, bottom, left }.
 * Used for `margin` and `padding`, both of which the composer emits in shorthand form
 * (`padding:20mm 18mm 20mm 18mm`, `margin:4mm 0 0 0`).
 */
const expandBox = (shorthand, basisPt) => {
    const parts = String(shorthand || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return null;
    const v = parts.map(p => toPt(p, basisPt) ?? 0);
    if (v.length === 1) return { top: v[0], right: v[0], bottom: v[0], left: v[0] };
    if (v.length === 2) return { top: v[0], right: v[1], bottom: v[0], left: v[1] };
    if (v.length === 3) return { top: v[0], right: v[1], bottom: v[2], left: v[1] };
    return { top: v[0], right: v[1], bottom: v[2], left: v[3] };
};

/** A CSS border value is "none" / "0" / "<width> <style> <color>". */
const parseBorder = (value) => {
    const s = String(value || '').trim().toLowerCase();
    if (!s || s === 'none' || s === '0' || /\bnone\b/.test(s) || /\bhidden\b/.test(s)) return null;
    const width = toPt((s.match(/(-?[\d.]+\s*(?:mm|cm|pt|px|in))/) || [])[1], 0);
    const color = (s.match(/#[0-9a-f]{3,8}\b/i) || [])[0]
        || (s.match(/\b(black|gray|grey|silver|darkgray|darkgrey|lightgray|lightgrey)\b/) || [])[0]
        || '#333333';
    return { width: width && width > 0 ? width : PT_PER_PX, color };
};

/**
 * Resolve the four borders of an element, honouring `border` shorthand plus the per-side
 * longhands the designs actually use (`border-top`, `border-bottom`, `border-left`).
 */
const resolveBorders = (style) => {
    const all = 'border' in style ? parseBorder(style.border) : undefined;
    const side = (name) => (name in style ? parseBorder(style[name]) : (all === undefined ? null : all));
    return {
        top:    side('border-top'),
        right:  side('border-right'),
        bottom: side('border-bottom'),
        left:   side('border-left'),
    };
};

// ─── Text style inheritance ───────────────────────────────────────────────────

/**
 * Inheritable text properties only. Box properties (margin, padding, border) belong to the
 * element that declares them and must NOT cascade, or every nested div would repeat its
 * parent's margin.
 */
const inheritStyle = (parent, style) => {
    const fontSize = toPt(style['font-size'], parent.fontSize) ?? parent.fontSize;
    const weight = String(style['font-weight'] || '').toLowerCase();
    const decoration = String(style['text-decoration'] || '').toLowerCase();
    return {
        fontSize,
        lineHeight: parseFloat(style['line-height']) || parent.lineHeight,
        bold:      weight ? (weight === 'bold' || weight === 'bolder' || Number(weight) >= 600) : parent.bold,
        italics:   style['font-style'] ? style['font-style'].toLowerCase() === 'italic' : parent.italics,
        underline: decoration ? /underline/.test(decoration) : parent.underline,
        // Falls back to the parent the same way `underline` does, so `<s><strong>…</strong></s>`
        // (the `<strong>`'s own inheritStyle call has no text-decoration of its own to report)
        // keeps the strike-through instead of losing it the instant a nested tag rebuilds style.
        strike:    decoration ? /line-through/.test(decoration) : parent.strike,
        color:     style.color || parent.color,
        alignment: style['text-align'] || parent.alignment,
    };
};

const ROOT_TEXT_STYLE = {
    fontSize: 11, lineHeight: 1.4, bold: false, italics: false,
    underline: false, strike: false, color: '#111111', alignment: 'left',
};

// ─── HTML entity decoding ─────────────────────────────────────────────────────

const ENTITIES = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
    rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“',
    ndash: '–', mdash: '—', hellip: '…', bull: '•',
    rupee: '₹', deg: '°', copy: '©', reg: '®', trade: '™',
};
const decodeEntities = (s) => String(s ?? '').replace(
    /&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g,
    (whole, body) => {
        if (body[0] === '#') {
            const code = body[1] === 'x' || body[1] === 'X'
                ? parseInt(body.slice(2), 16)
                : parseInt(body.slice(1), 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
        }
        return ENTITIES[body.toLowerCase()] ?? whole;
    },
);

// ─── Node classification ──────────────────────────────────────────────────────

const INLINE_TAGS = new Set(['strong', 'b', 'em', 'i', 'u', 's', 'strike', 'del', 'span', 'a', 'small', 'sub', 'sup', 'code', 'mark']);
const BLOCK_TAGS  = new Set(['div', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'section', 'article', 'header', 'footer', 'blockquote']);
const HEADING_SCALE = { h1: 1.8, h2: 1.5, h3: 1.3, h4: 1.15, h5: 1.05, h6: 1 };

const tagOf = (node) => (node.rawTagName || '').toLowerCase();
const isElement = (node) => node.nodeType === 1;
const isText = (node) => node.nodeType === 3;

/** A `page-break-after` / `break-after` that actually asks for a break. */
const wantsPageBreak = (style) => {
    const v = `${style['page-break-after'] || ''} ${style['break-after'] || ''}`.toLowerCase();
    return /\b(always|page|left|right)\b/.test(v);
};

// ─── Inline collection ────────────────────────────────────────────────────────

/**
 * Flatten an element's inline content into pdfmake text runs.
 * Returns `[]` when the subtree holds nothing but whitespace, so callers can drop the
 * paragraph entirely rather than emit an empty line — the composer leaves a lot of
 * whitespace between blocks, and every one of those would otherwise become a blank line.
 */
const collectRuns = (node, textStyle) => {
    const runs = [];

    const walk = (n, st) => {
        if (isText(n)) {
            // Collapse runs of whitespace the way HTML does; a letter's source is indented.
            const text = decodeEntities(n.rawText).replace(/\s+/g, ' ');
            if (!text) return;
            // pdfmake takes a single value OR an array for combined decorations (e.g. a
            // struck-through underlined run) — never two separate properties.
            const decorations = [];
            if (st.underline) decorations.push('underline');
            if (st.strike) decorations.push('lineThrough');
            runs.push({
                text,
                fontSize: st.fontSize,
                bold: st.bold || undefined,
                italics: st.italics || undefined,
                decoration: decorations.length ? (decorations.length === 1 ? decorations[0] : decorations) : undefined,
                color: st.color,
            });
            return;
        }
        if (!isElement(n)) return;

        const tag = tagOf(n);
        if (tag === 'br') { runs.push({ text: '\n' }); return; }

        let st2 = inheritStyle(st, parseStyle(n.getAttribute('style')));
        if (tag === 'strong' || tag === 'b') st2 = { ...st2, bold: true };
        if (tag === 'em' || tag === 'i')     st2 = { ...st2, italics: true };
        if (tag === 'u')                     st2 = { ...st2, underline: true };
        if (tag === 's' || tag === 'strike' || tag === 'del') st2 = { ...st2, strike: true };
        if (tag === 'small')                 st2 = { ...st2, fontSize: st2.fontSize * 0.85 };

        for (const child of n.childNodes) walk(child, st2);
    };

    for (const child of node.childNodes) walk(child, textStyle);

    // Trim the leading/trailing whitespace introduced by source indentation.
    while (runs.length && !runs[0].text.trim()) runs.shift();
    while (runs.length && !runs[runs.length - 1].text.trim()) runs.pop();
    if (runs.length) {
        runs[0] = { ...runs[0], text: runs[0].text.replace(/^\s+/, '') };
        const last = runs.length - 1;
        runs[last] = { ...runs[last], text: runs[last].text.replace(/\s+$/, '') };
    }
    return runs.filter(r => r.text !== '');
};

/** True when a subtree contains only inline tags and text — i.e. it is one paragraph. */
const isInlineOnly = (node) => {
    for (const child of node.childNodes) {
        if (isText(child)) continue;
        if (!isElement(child)) continue;
        const tag = tagOf(child);
        if (tag === 'br') continue;
        if (!INLINE_TAGS.has(tag)) return false;
        if (!isInlineOnly(child)) return false;
    }
    return true;
};

// ─── Main walker ──────────────────────────────────────────────────────────────

/**
 * Convert one element's children into an array of pdfmake content nodes.
 *
 * `width` is the content width available to this subtree in points. It is threaded down
 * rather than guessed because table columns are declared in PERCENTAGES, and pdfmake has no
 * percentage width — resolving them needs the real containing width at every nesting level.
 */
/**
 * Move every `pageBreak: 'after'` onto the FOLLOWING element as `pageBreak: 'before'`.
 *
 * WHY: an 'after' break has to be CARRIED by an element, and the composer's page-break
 * block is a zero-height one (see the `pageBreak` case above — `{text: '', fontSize: 1}`).
 * When the content above happens to fill the page exactly, that invisible 1pt carrier no
 * longer fits either: it flows onto the NEXT page, and only THEN does its 'after' break
 * fire — pushing the real content one page further and leaving a page holding nothing but
 * the carrier. That is a visually BLANK page in the middle of the letter.
 *
 * The failure is invisible in testing because it depends entirely on whether the body above
 * ended near a page boundary: the same design renders 2 clean pages for one employee and 3
 * with a blank middle for another whose designation wrapped one line further.
 *
 * Re-anchoring the break to the next real element deletes the carrier, so there is nothing
 * left to occupy the skipped page — the following content lands on the next page whether or
 * not the previous one was already full. A trailing break with nothing after it is dropped
 * outright, for the same reason (it would otherwise mint a blank final page).
 *
 * ⚠️ MUST RECURSE. `buildContent` returns the whole letter as a SINGLE `{stack: [...]}` node
 * (the composer wraps every block in one container div), so the breaks are nested one level
 * down, not at the top. A top-level-only pass finds zero of them and silently changes
 * nothing — which is exactly how the first attempt at this fix appeared to work and did not.
 */
const reanchorPageBreaks = (content) => {
    const isEmptyCarrier = (n) => !n.table && !n.image && !n.canvas && !n.ul && !n.ol
        && !n.stack && !n.columns && (n.text === '' || n.text == null);

    const walk = (arr) => {
        const out = [];
        let pending = false;
        for (const original of arr) {
            if (!original || typeof original !== 'object') { out.push(original); continue; }

            // Descend first, so a break nested inside a container is re-anchored against
            // that container's own siblings.
            let node = original;
            if (Array.isArray(node.stack)) node = { ...node, stack: walk(node.stack) };
            else if (Array.isArray(node.columns)) node = { ...node, columns: walk(node.columns) };

            if (node.pageBreak === 'after') {
                pending = true;
                const { pageBreak, ...rest } = node;
                void pageBreak;
                // Keep anything that carried real content; drop a carrier that existed only
                // to hold the break.
                if (!isEmptyCarrier(rest)) out.push(rest);
                continue;
            }

            if (pending) {
                out.push({ ...node, pageBreak: 'before' });
                pending = false;
                continue;
            }
            out.push(node);
        }
        // `pending` still true here means the break was last in THIS list. Dropped rather
        // than carried outward: at the end of the document it would mint a blank final page,
        // and at the end of a nested container the next sibling belongs to the parent, where
        // re-anchoring it would move a break across a container boundary it was never
        // written to cross.
        return out;
    };

    return walk(content);
};

const buildContent = (parent, textStyle, width) => {
    const out = [];

    for (const node of parent.childNodes) {
        if (isText(node)) {
            const text = decodeEntities(node.rawText).replace(/\s+/g, ' ').trim();
            if (text) out.push({ text, fontSize: textStyle.fontSize, color: textStyle.color, alignment: textStyle.alignment });
            continue;
        }
        if (!isElement(node)) continue;

        const tag = tagOf(node);
        const style = parseStyle(node.getAttribute('style'));
        const st = inheritStyle(textStyle, style);

        const margin = expandBox(style.margin, st.fontSize) || { top: 0, right: 0, bottom: 0, left: 0 };
        if (style['margin-top'] !== undefined)    margin.top    = toPt(style['margin-top'], st.fontSize) ?? margin.top;
        if (style['margin-bottom'] !== undefined) margin.bottom = toPt(style['margin-bottom'], st.fontSize) ?? margin.bottom;
        if (style['margin-left'] !== undefined)   margin.left   = toPt(style['margin-left'], st.fontSize) ?? margin.left;
        if (style['margin-right'] !== undefined)  margin.right  = toPt(style['margin-right'], st.fontSize) ?? margin.right;

        const padding = expandBox(style.padding, st.fontSize) || { top: 0, right: 0, bottom: 0, left: 0 };
        if (style['padding-left'] !== undefined) padding.left = toPt(style['padding-left'], st.fontSize) ?? padding.left;

        // pdfmake margin is [left, top, right, bottom]. Padding on a plain block has no
        // separate concept here, so it is folded into the margin — visually equivalent for
        // a borderless block, which is every block the composer emits outside tables.
        const pdfMargin = [
            (margin.left || 0) + (padding.left || 0),
            (margin.top || 0) + (padding.top || 0),
            (margin.right || 0) + (padding.right || 0),
            (margin.bottom || 0) + (padding.bottom || 0),
        ];
        const innerWidth = Math.max(0, width - pdfMargin[0] - pdfMargin[2]);
        const pageBreak = wantsPageBreak(style) ? 'after' : undefined;

        const push = (obj) => {
            if (Array.isArray(obj)) { out.push(...obj); return; }
            out.push(pageBreak ? { ...obj, pageBreak } : obj);
        };

        switch (tag) {
            case 'br':
                push({ text: '\n' });
                break;

            case 'hr': {
                const b = resolveBorders(style);
                const line = b.top || b.bottom || { width: PT_PER_PX, color: '#333333' };
                push({
                    canvas: [{ type: 'line', x1: 0, y1: 0, x2: innerWidth, y2: 0, lineWidth: line.width, lineColor: line.color }],
                    margin: pdfMargin,
                });
                break;
            }

            case 'img': {
                const src = node.getAttribute('src') || '';
                // Only data-URIs are embeddable: the letter is rendered with no network and
                // the stored refs are private blobs. `readAsDataUri` already inlines them
                // upstream, so a remote src here means something upstream failed — skip it
                // rather than throw, exactly as the HTML path does (a missing logo must not
                // fail an issuance).
                //
                // NARROWED TO png/jpeg ON PURPOSE. pdfmake's image support is raster-only —
                // it decodes PNG and JPEG, nothing else. A `data:image/svg+xml` (an org's
                // vector logo — a common upload, since the browser raster path renders any
                // <img> src natively) matched the old `data:image\//` check, reached pdfmake,
                // and pdfmake threw a bare STRING (not an Error — "Invalid image: Error:
                // Unknown image format"), which propagated as `reason: undefined` all the way
                // out to the operator and silently failed materialization for every letter
                // this org issues. Same "skip rather than throw" contract as the line above,
                // just applied to a format this renderer cannot actually decode.
                if (!/^data:image\/(png|jpe?g)/i.test(src)) break;
                const w = toPt(style.width || node.getAttribute('width'), innerWidth);
                const h = toPt(style.height || node.getAttribute('height'), 0);
                const img = { image: src, margin: pdfMargin };
                if (w) img.width = Math.min(w, innerWidth);
                else if (h) img.height = h;
                else img.width = Math.min(120, innerWidth);
                if (st.alignment && st.alignment !== 'left') img.alignment = st.alignment;
                push(img);
                break;
            }

            case 'table':
                push(buildTable(node, st, innerWidth, pdfMargin));
                break;

            case 'ul':
            case 'ol': {
                const items = node.childNodes
                    .filter(c => isElement(c) && tagOf(c) === 'li')
                    .map((li) => {
                        const liStyle = inheritStyle(st, parseStyle(li.getAttribute('style')));
                        return isInlineOnly(li)
                            ? { text: collectRuns(li, liStyle), alignment: liStyle.alignment }
                            : { stack: buildContent(li, liStyle, innerWidth - 14) };
                    })
                    .filter(i => (i.text ? i.text.length : i.stack.length));
                if (!items.length) break;
                push({
                    [tag]: items,
                    margin: pdfMargin,
                    fontSize: st.fontSize,
                    color: st.color,
                });
                break;
            }

            case 'li':
                // A stray <li> outside a list — render it as a plain paragraph rather than
                // dropping content that is on a legal document.
                push({ text: collectRuns(node, st), fontSize: st.fontSize, alignment: st.alignment, margin: pdfMargin });
                break;

            default: {
                if (INLINE_TAGS.has(tag)) {
                    const runs = collectRuns(node, st);
                    if (runs.length) push({ text: runs, alignment: st.alignment, margin: pdfMargin });
                    break;
                }

                const heading = HEADING_SCALE[tag];
                const headStyle = heading ? { ...st, fontSize: st.fontSize * heading, bold: true } : st;

                // A block that is nothing but a bottom border and a height IS the signature
                // rule the designs draw (`<div style="border-bottom:1px solid #333;height:10mm"></div>`).
                // Rendered as an empty paragraph it would vanish, leaving nowhere to sign.
                const borders = resolveBorders(style);
                const isRule = !node.childNodes.some(c => (isText(c) && c.rawText.trim()) || isElement(c))
                    && (borders.bottom || borders.top);

                if (isRule) {
                    const h = toPt(style.height, 0) || 0;
                    const line = borders.bottom || borders.top;
                    push({
                        canvas: [{ type: 'line', x1: 0, y1: 0, x2: innerWidth, y2: 0, lineWidth: line.width, lineColor: line.color }],
                        margin: [pdfMargin[0], pdfMargin[1] + h, pdfMargin[2], pdfMargin[3]],
                    });
                    break;
                }

                if (BLOCK_TAGS.has(tag) || !tag) {
                    if (isInlineOnly(node)) {
                        const runs = collectRuns(node, headStyle);
                        if (!runs.length) {
                            // A PAGE BREAK IS ALL THIS BLOCK IS. The composer emits it as
                            // `<div style="page-break-after:always;height:0"></div>` — no
                            // text, no margin — so the "drop empty blocks" rule below threw
                            // the break away with the empty div that carried it, and a
                            // design that explicitly separated its letter from its annexure
                            // still ran them together. Emit a zero-height carrier instead.
                            if (pageBreak) { push({ text: '', fontSize: 1 }); break; }
                            // Preserve a deliberate spacer (a block with margin but no text);
                            // drop pure source-indentation noise.
                            if (pdfMargin[1] || pdfMargin[3]) push({ text: '', margin: pdfMargin, fontSize: 1 });
                            break;
                        }
                        push({
                            text: runs,
                            alignment: headStyle.alignment,
                            lineHeight: headStyle.lineHeight,
                            margin: pdfMargin,
                        });
                        break;
                    }
                    const inner = buildContent(node, headStyle, innerWidth);
                    if (inner.length) {
                        push({ stack: inner, margin: pdfMargin, alignment: headStyle.alignment === 'left' ? undefined : headStyle.alignment });
                    } else if (pdfMargin[1] || pdfMargin[3]) {
                        push({ text: '', margin: pdfMargin, fontSize: 1 });
                    }
                    break;
                }

                // Unknown tag: descend rather than drop. Losing a clause silently is the one
                // outcome a legal document cannot afford.
                const inner = buildContent(node, st, innerWidth);
                if (inner.length) push({ stack: inner, margin: pdfMargin });
            }
        }
    }

    return out;
};

// ─── Tables ───────────────────────────────────────────────────────────────────

/**
 * The composer uses tables for two different jobs, and they need opposite treatment:
 *   • LAYOUT tables — `border:none` on every cell (the Ref/Date row, signature columns).
 *   • DATA tables — the CTC annexure, with real rules.
 * Both are handled by giving every cell an explicit `border: [l,t,r,b]` array and turning
 * pdfmake's default border off, so neither case has to be detected.
 */
const buildTable = (tableEl, textStyle, width, margin) => {
    const rows = [];
    const collect = (el) => {
        for (const child of el.childNodes) {
            if (!isElement(child)) continue;
            const tag = tagOf(child);
            if (tag === 'tr') rows.push(child);
            else if (tag === 'thead' || tag === 'tbody' || tag === 'tfoot') collect(child);
        }
    };
    collect(tableEl);
    if (!rows.length) return { text: '' };

    const tableStyle = parseStyle(tableEl.getAttribute('style'));
    const tableWidth = toPt(tableStyle.width, width) ?? width;
    const effectiveWidth = Math.min(tableWidth || width, width);

    // Column count is the widest row; a short row is padded so pdfmake never sees a ragged
    // body (it throws on one).
    const cellsOf = (tr) => tr.childNodes.filter(c => isElement(c) && (tagOf(c) === 'td' || tagOf(c) === 'th'));
    const colCount = Math.max(...rows.map(r => cellsOf(r).reduce((n, c) => n + (parseInt(c.getAttribute('colspan'), 10) || 1), 0)));
    if (!colCount) return { text: '' };

    // Widths come from the FIRST row that declares them; percentages resolve against the
    // real containing width, because pdfmake has no percentage unit.
    const declared = new Array(colCount).fill(null);
    for (const tr of rows) {
        let col = 0;
        for (const cell of cellsOf(tr)) {
            const span = parseInt(cell.getAttribute('colspan'), 10) || 1;
            const w = toPt(parseStyle(cell.getAttribute('style')).width, effectiveWidth);
            if (span === 1 && w && declared[col] == null) declared[col] = w;
            col += span;
        }
        if (declared.every(d => d != null)) break;
    }
    const declaredTotal = declared.reduce((a, b) => a + (b || 0), 0);
    const undeclared = declared.filter(d => d == null).length;
    const widths = declared.map((d) => {
        if (d != null) return d;
        // Share whatever the declared columns left over; `*` if there is nothing to share.
        const spare = effectiveWidth - declaredTotal;
        return undeclared > 0 && spare > 0 ? spare / undeclared : '*';
    });

    let maxLineWidth = 0;
    let lineColor = '#333333';

    const body = rows.map((tr) => {
        const rowStyle = inheritStyle(textStyle, parseStyle(tr.getAttribute('style')));
        const cells = cellsOf(tr);
        const built = [];
        let col = 0;
        for (const cell of cells) {
            const cStyle = parseStyle(cell.getAttribute('style'));
            const st = inheritStyle(rowStyle, cStyle);
            const isHeader = tagOf(cell) === 'th';
            const span = parseInt(cell.getAttribute('colspan'), 10) || 1;

            const b = resolveBorders(cStyle);
            for (const side of [b.top, b.right, b.bottom, b.left]) {
                if (side) { maxLineWidth = Math.max(maxLineWidth, side.width); lineColor = side.color; }
            }

            const cellWidth = Math.max(
                20,
                Array.from({ length: span }, (_, k) => widths[col + k])
                    .reduce((a, w) => a + (typeof w === 'number' ? w : effectiveWidth / colCount), 0),
            );

            const cellStyle = isHeader ? { ...st, bold: true } : st;
            const content = isInlineOnly(cell)
                ? { text: collectRuns(cell, cellStyle) }
                : { stack: buildContent(cell, cellStyle, cellWidth) };

            const pad = expandBox(cStyle.padding, st.fontSize) || { top: 2, right: 3, bottom: 2, left: 3 };
            if (cStyle['padding-left'] !== undefined) pad.left = toPt(cStyle['padding-left'], st.fontSize) ?? pad.left;

            built.push({
                ...content,
                colSpan: span > 1 ? span : undefined,
                border: [!!b.left, !!b.top, !!b.right, !!b.bottom],
                fontSize: cellStyle.fontSize,
                color: cellStyle.color,
                bold: cellStyle.bold || undefined,
                alignment: cellStyle.alignment,
                fillColor: cStyle.background || cStyle['background-color'] || undefined,
                margin: [pad.left, pad.top, pad.right, pad.bottom],
            });
            // pdfmake requires the spanned-over cells to be present as placeholders.
            for (let k = 1; k < span; k++) built.push({});
            col += span;
        }
        while (built.length < colCount) built.push({ text: '', border: [false, false, false, false] });
        return built;
    });

    const lw = maxLineWidth || PT_PER_PX;
    return {
        table: { widths, body, headerRows: rows.length && tagOf(rows[0].parentNode || {}) === 'thead' ? 1 : 0 },
        layout: {
            defaultBorder: false,
            hLineWidth: () => lw,
            vLineWidth: () => lw,
            hLineColor: () => lineColor,
            vLineColor: () => lineColor,
            paddingLeft: () => 0, paddingRight: () => 0, paddingTop: () => 0, paddingBottom: () => 0,
        },
        margin,
    };
};

// ─── Page setup ───────────────────────────────────────────────────────────────

const PAGE_SIZES = { A4: [595.28, 841.89], LETTER: [612, 792], LEGAL: [612, 1008] };

/**
 * Page geometry is read off the `.page` wrapper's own inline style, which
 * `LetterComposer` writes from the brand profile's page setup (`page_size`,
 * `page_padding`, `page_font_*`). Reading it back from the HTML rather than taking it as a
 * parameter means the PDF cannot disagree with the letter of record about its own margins.
 */
const resolvePageSetup = (pageEl) => {
    const style = pageEl ? parseStyle(pageEl.getAttribute('style')) : {};
    const declaredWidth = toPt(style.width, 0);

    let size = 'A4';
    if (declaredWidth) {
        let best = Infinity;
        for (const [name, [w]] of Object.entries(PAGE_SIZES)) {
            const d = Math.abs(w - declaredWidth);
            if (d < best) { best = d; size = name; }
        }
    }
    const [pageWidth, pageHeight] = PAGE_SIZES[size];

    const fontSize = toPt(style['font-size'], 11) ?? 11;
    const pad = expandBox(style.padding, fontSize) || { top: 56, right: 51, bottom: 56, left: 51 };

    return {
        pageSize: size,
        pageWidth,
        pageHeight,
        pageMargins: [pad.left, pad.top, pad.right, pad.bottom],
        contentWidth: pageWidth - pad.left - pad.right,
        fontSize,
        lineHeight: parseFloat(style['line-height']) || 1.4,
        color: style.color || '#111111',
    };
};

// ─── Running letterhead ───────────────────────────────────────────────────────

/**
 * THE BUG THIS FIXES.
 *
 * The letterhead was the first element of the content FLOW, so it printed once and every
 * page after the first came out bare — a two-page appointment letter had a blank-topped
 * page 2 carrying the salary annexure and the signatures. On a legal document that reads
 * as an unheaded loose sheet.
 *
 * pdfmake draws `header` on EVERY page, in the top-margin band. So the fix is to lift the
 * letterhead out of the flow and hand it to `header` — but the top margin then has to grow
 * by exactly the letterhead's height, or the body starts underneath it. pdfmake does not
 * measure the header for you, which is the whole difficulty and the reason this was left
 * unwired.
 *
 * Nothing changes for page 1: the letterhead is drawn in the same place, at the same size.
 * A letter whose HTML has no letterhead marker (an already-issued letter composed before
 * the marker existed, or a rawHtml design) renders exactly as it did before.
 */

/** Take the letterhead out of the content flow. Returns the detached element, or null. */
const extractLetterhead = (pageEl) => {
    const el = pageEl?.querySelector?.('[data-block="letterhead"]');
    if (!el) return null;
    // node-html-parser: remove() detaches from the parent, so buildContent below never
    // sees it and it cannot print twice.
    el.remove();
    return el;
};

/**
 * Intrinsic pixel size of a data-URI image, so an image sized by WIDTH alone can still be
 * measured. Both formats are read from their headers — no decoding, no dependency.
 * Returns null for anything unrecognised, and the caller falls back.
 */
const intrinsicImageSize = (dataUri) => {
    try {
        const b64 = String(dataUri).split(',')[1];
        if (!b64) return null;
        const buf = Buffer.from(b64, 'base64');

        // PNG: 8-byte signature, then the IHDR chunk — width and height are big-endian
        // uint32 at byte 16 and 20.
        if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) {
            return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
        }

        // JPEG: walk the marker segments to the first SOFn (0xC0–0xCF, excluding the
        // non-frame markers C4/C8/CC), whose payload carries height then width.
        if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
            let i = 2;
            while (i + 9 < buf.length) {
                if (buf[i] !== 0xff) { i++; continue; }
                const marker = buf[i + 1];
                const len = buf.readUInt16BE(i + 2);
                if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
                    return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
                }
                i += 2 + len;
            }
        }
    } catch { /* unreadable — the caller falls back */ }
    return null;
};

/**
 * The text of a pdfmake text node, whatever shape it is in, plus the largest font size and
 * whether any run is bold — the two properties that decide how tall the line box is.
 *
 * Returns null when the node is not a text node at all, so the caller can fall through to
 * the image / canvas / stack cases.
 */
const flattenTextRuns = (node) => {
    if (typeof node.text === 'string') {
        return { text: node.text, fontSize: node.fontSize, bold: !!node.bold };
    }
    if (!Array.isArray(node.text)) return null;

    let text = '';
    let fontSize = node.fontSize || 0;
    let bold = !!node.bold;
    const walk = (runs) => {
        for (const r of runs) {
            if (typeof r === 'string') { text += r; continue; }
            if (!r || typeof r !== 'object') continue;
            if (r.fontSize > fontSize) fontSize = r.fontSize;
            if (r.bold) bold = true;
            if (typeof r.text === 'string') text += r.text;
            else if (Array.isArray(r.text)) walk(r.text);
        }
    };
    walk(node.text);
    return { text, fontSize: fontSize || undefined, bold };
};

/**
 * How tall a built pdfmake node tree renders, in points.
 *
 * Measured with pdfkit's own `heightOfString` through a scratch document from the SAME
 * printer, so wrapping is computed by the engine that will do the drawing rather than
 * estimated from a character count.
 *
 * DELIBERATELY ROUNDS UP. Under-measuring makes the body overlap the letterhead — text on
 * top of a logo on a legal document. Over-measuring costs a few points of whitespace. The
 * two errors are not remotely equivalent, so every fallback here picks the larger value.
 */
const measureNodes = (nodes, width, ctx) => {
    let total = 0;

    for (const node of (Array.isArray(nodes) ? nodes : [nodes])) {
        if (!node || typeof node !== 'object') continue;

        const m = Array.isArray(node.margin)
            ? { left: node.margin[0] || 0, top: node.margin[1] || 0, right: node.margin[2] || 0, bottom: node.margin[3] || 0 }
            : { left: 0, top: 0, right: 0, bottom: 0 };
        const inner = Math.max(1, width - m.left - m.right);
        let h = 0;

        const runs = flattenTextRuns(node);
        if (runs) {
            // ⚠️ `text` IS OFTEN AN ARRAY, not a string — pdfmake represents a line made of
            // several styled runs ("Ref: " bold + the number plain) as `text: [ … ]`, and
            // `buildContent` emits that shape for every block that mixes inline styles.
            // Treating only the string case as text measured those nodes at ZERO, which put
            // the whole header band under its real height — and pdfmake SILENTLY DROPS a
            // header that does not fit its top-margin band, so the letterhead vanished from
            // every page instead of repeating on all of them. That is the bug this line fixes.
            const size = runs.fontSize || node.fontSize || ctx.fontSize;
            ctx.doc.font(runs.bold ? ctx.boldFont : ctx.regularFont).fontSize(size);
            h = ctx.doc.heightOfString(runs.text || ' ', { width: inner });
            // pdfmake multiplies the natural line box by `lineHeight`; heightOfString does
            // not know about it, so a 1.5-spaced address block would measure two-thirds of
            // its real height.
            const lh = node.lineHeight || ctx.lineHeight || 1;
            if (lh > 1) h *= lh;
        } else if (node.image) {
            if (node.height) {
                h = node.height;
            } else if (node.width) {
                const size = intrinsicImageSize(node.image);
                // A logo with neither dimension resolvable: assume a square, which is the
                // tallest a raster logo realistically is, per the round-up rule above.
                h = size?.width ? node.width * (size.height / size.width) : node.width;
            } else {
                h = 60;
            }
        } else if (Array.isArray(node.canvas)) {
            h = node.canvas.reduce((mx, c) => Math.max(mx, (c.y2 ?? c.y1 ?? 0) + (c.lineWidth || 1)), 0);
        } else if (Array.isArray(node.stack)) {
            h = measureNodes(node.stack, inner, ctx);
        } else if (Array.isArray(node.columns)) {
            // Columns sit side by side, so the row is as tall as its tallest column.
            const each = inner / Math.max(1, node.columns.length);
            h = node.columns.reduce((mx, c) => Math.max(mx, measureNodes(c, each, ctx)), 0);
        } else if (node.table?.body) {
            h = node.table.body.reduce((sum, row) => {
                const cellWidth = inner / Math.max(1, row.length);
                return sum + row.reduce((mx, cell) => Math.max(mx, measureNodes(cell, cellWidth, ctx)), 0);
            }, 0);
        }

        total += h + m.top + m.bottom;
    }

    return total;
};

/**
 * The letterhead as a running header, plus the top margin it needs.
 *
 * `maxHeight` is not defensive decoration: an over-tall letterhead (a full-bleed image, a
 * mis-measured custom HTML header) would push the top margin past the page and leave the
 * body nowhere to go — pdfmake then renders an empty document, and a letter filed as a
 * legal record must never come out blank. Capped, the worst case is a clipped letterhead
 * on a letter that still says what it says.
 */
const buildRunningHeader = (letterheadEl, textStyle, setup) => {
    const nodes = buildContent(letterheadEl, textStyle, setup.contentWidth);
    if (!nodes.length) return null;

    const scratch = getPrinter().createPdfKitDocument({
        pageSize: setup.pageSize,
        content: [{ text: ' ' }],
        defaultStyle: { font: 'Roboto' },
    });

    let height;
    try {
        height = measureNodes(nodes, setup.contentWidth, {
            doc: scratch,
            regularFont: fontFile('Roboto-Regular.ttf'),
            boldFont: fontFile('Roboto-Medium.ttf'),
            fontSize: setup.fontSize,
            lineHeight: setup.lineHeight,
        });
    } finally {
        // The scratch document is never written anywhere; ending it releases its stream.
        try { scratch.end(); } catch { /* already ended */ }
    }

    const maxHeight = setup.pageHeight * 0.35;
    // 6pt of slack. Not cosmetic: pdfmake DISCARDS a header whose laid-out height exceeds
    // the top-margin band it is given — silently, with no error and no header on any page.
    // So the band is deliberately a little generous; the cost of overshooting is a few
    // points of whitespace, the cost of undershooting is no letterhead at all.
    const safeHeight = Math.min(maxHeight, Math.ceil(height) + 6);

    return {
        height: safeHeight,
        // Drawn at the page's ORIGINAL top margin, so page 1 is pixel-identical to the
        // version that had the letterhead first in the flow.
        content: {
            stack: nodes,
            margin: [setup.pageMargins[0], setup.pageMargins[1], setup.pageMargins[2], 0],
        },
    };
};

/**
 * The watermark, lifted out of the content flow and drawn as a page background.
 *
 * WHAT WAS ACTUALLY WRONG. This renderer ignores `position:absolute`, and the composer
 * emits the watermark as an absolutely-positioned div. It was recorded here as "the
 * watermark layer does not print" — but it printed: as an ordinary in-flow block at the
 * point it appears in the markup, i.e. a 64pt heading (or, for an image watermark, a
 * full-width picture) wedged in above the letter, shoving the real content down the page.
 * A wrong-but-plausible note in a limitations list is how that survived.
 *
 * pdfmake's `background` is the right home for it: drawn beneath the content, on EVERY
 * page, without taking part in layout at all.
 */
const extractWatermark = (pageEl) => {
    const el = pageEl?.querySelector?.('[data-block="watermark"]');
    if (!el) return null;
    el.remove();
    return el;
};

/**
 * Build the pdfmake `background` node for a watermark element.
 *
 * Centred on the page by absolute position rather than by alignment, because a background
 * has no containing block to align within.
 *
 * TWO KNOWN DEPARTURES FROM THE HTML, both stated rather than hidden:
 *  • **No rotation.** The HTML rotates the text -30°; pdfmake cannot rotate a content node.
 *    The mark prints horizontally.
 *  • **Text opacity is approximated by colour.** pdfmake supports `opacity` on images and
 *    canvas but not on text, so a text watermark is drawn in a grey mixed toward white by
 *    the configured opacity. An IMAGE watermark gets true opacity.
 */
const buildWatermarkBackground = (watermarkEl, setup) => {
    if (!watermarkEl) return null;

    const style = parseStyle(watermarkEl.getAttribute('style'));
    const opacity = Math.min(1, Math.max(0, parseFloat(style.opacity) || 0.08));

    const img = watermarkEl.querySelector('img');
    const src = img?.getAttribute('src') || '';

    // STATIONERY: the artwork is the sheet, so it covers the page corner to corner. Both
    // width and height are given, which makes pdfmake fill rather than fit — artwork drawn
    // for a different page size stretches instead of leaving a bare strip along one edge.
    if (src && /^data:image\/(png|jpe?g)/i.test(src) && watermarkEl.getAttribute('data-full-page')) {
        return {
            image: src,
            width: setup.pageWidth,
            height: setup.pageHeight,
            opacity,
            absolutePosition: { x: 0, y: 0 },
        };
    }

    if (src && /^data:image\/(png|jpe?g)/i.test(src)) {
        // 60% of the page width, matching the HTML's `max-width:60%`.
        const width = setup.pageWidth * 0.6;
        const size = intrinsicImageSize(src);
        const height = size?.width ? width * (size.height / size.width) : width;
        return {
            image: src,
            width,
            opacity,
            absolutePosition: {
                x: (setup.pageWidth - width) / 2,
                y: Math.max(0, (setup.pageHeight - height) / 2),
            },
        };
    }

    const text = decodeEntities(watermarkEl.text || '').replace(/\s+/g, ' ').trim();
    if (!text) return null;

    // Opacity → a grey blended toward white. 0.08 (the default) lands near #ebebeb, which
    // is what a faint watermark looks like on paper.
    const level = Math.round(255 - (255 - 0x88) * opacity);
    const hex = level.toString(16).padStart(2, '0');
    const fontSize = toPt(style['font-size'], setup.fontSize) || 64;

    return {
        text,
        fontSize,
        bold: true,
        color: `#${hex}${hex}${hex}`,
        alignment: 'center',
        width: setup.pageWidth,
        absolutePosition: { x: 0, y: setup.pageHeight / 2 - fontSize },
    };
};

/**
 * Embed each distinct artwork ONCE and reference it by name.
 *
 * `header` and `background` are called per page and must return a fresh node each time
 * (pdfmake caches measurements onto the tree it is handed). The cost of that is that a
 * data-URI in those nodes is registered as a NEW image on every page: a 2-page Perfeita
 * letter embedded its banner twice and its watermark twice — 5 image objects for 3
 * artworks, and a PDF that grows linearly with page count for artwork that never changes.
 *
 * pdfmake's document-level `images` dictionary is the fix: the bytes live there once, and
 * the nodes carry a key. Keyed by a hash of the data-URI, so the SAME artwork used in both
 * the header and the footer is stored once too.
 *
 * Mutates the node tree in place and returns the dictionary to hand to pdfmake.
 */
const hoistImages = (nodes, store) => {
    for (const node of (Array.isArray(nodes) ? nodes : [nodes])) {
        if (!node || typeof node !== 'object') continue;

        if (typeof node.image === 'string' && node.image.startsWith('data:')) {
            const key = `img${crypto.createHash('sha1').update(node.image).digest('hex').slice(0, 12)}`;
            if (!store[key]) store[key] = node.image;
            node.image = key;
        }
        for (const child of [node.stack, node.columns, node.table?.body]) {
            if (Array.isArray(child)) child.forEach(c => hoistImages(c, store));
        }
    }
    return store;
};

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Render a letter's canonical HTML to a PDF Buffer.
 *
 * @param {Object} params
 * @param {string} params.html   — `IssuedLetter.renderedHtml`
 * @param {string} [params.title] — PDF document title; the reference number is the sensible value
 * @returns {Promise<Buffer>}
 * @throws when the HTML yields no content at all — a zero-page PDF filed as a legal
 *         document is worse than a visible failure.
 */
export const renderLetterHtmlToPdf = async ({ html, title = 'Letter' } = {}) => {
    if (!html || !String(html).trim()) throw new Error('Cannot render a PDF: the letter has no stored content.');

    const root = parse(String(html), {
        lowerCaseTagName: true,
        comment: false,
        blockTextElements: { script: false, noscript: false, style: false, pre: true },
    });

    // The composer wraps every letter in `.page`; fall back to the whole document so a
    // hand-authored rawHtml letter still renders.
    const pageEl = root.querySelector('.page') || root.querySelector('body') || root;
    const setup = resolvePageSetup(root.querySelector('.page'));

    const textStyle = {
        ...ROOT_TEXT_STYLE,
        fontSize: setup.fontSize,
        lineHeight: setup.lineHeight,
        color: setup.color,
    };

    // Lift the letterhead OUT of the flow and into a running page header, so it repeats
    // on page 2 and beyond instead of printing once. Must happen before buildContent, or
    // the letterhead would render twice on page 1. A letter with no marker (issued before
    // the marker existed, or a rawHtml design) simply keeps it in the flow.
    const letterheadEl = extractLetterhead(pageEl);

    // Same treatment, different destination: the watermark becomes a page BACKGROUND. Left
    // in the flow it renders as an ordinary block above the letter — see
    // buildWatermarkBackground for why the old "does not print" note was wrong.
    const watermarkEl = extractWatermark(pageEl);

    const content = reanchorPageBreaks(buildContent(pageEl, textStyle, setup.contentWidth));
    if (!content.length) throw new Error('Cannot render a PDF: the letter produced no printable content.');

    const running = letterheadEl ? buildRunningHeader(letterheadEl, textStyle, setup) : null;
    const watermark = buildWatermarkBackground(watermarkEl, setup);

    // The top margin has to make room for the header band — pdfmake draws `header` in the
    // top margin and does NOT reserve space for it, so without this the first line of the
    // body prints across the logo.
    const pageMargins = running
        ? [setup.pageMargins[0], setup.pageMargins[1] + running.height, setup.pageMargins[2], setup.pageMargins[3]]
        : setup.pageMargins;

    // Artwork that repeats (the running letterhead, the watermark) is embedded once and
    // referenced by key, so a five-page letter is not five copies of the same banner.
    const images = {};
    if (running) hoistImages(running.content, images);
    if (watermark) hoistImages(watermark, images);

    const doc = getPrinter().createPdfKitDocument({
        info: { title, subject: title },
        pageSize: setup.pageSize,
        pageMargins,
        ...(Object.keys(images).length ? { images } : {}),
        defaultStyle: {
            font: 'Roboto',
            fontSize: setup.fontSize,
            lineHeight: setup.lineHeight,
            color: setup.color,
        },
        // A FUNCTION, not a static object. pdfmake mutates the node tree it lays out
        // (it caches measured widths on the nodes themselves), so handing it the SAME
        // object for every page makes page 2 onwards render from page 1's stale layout —
        // in practice a header that renders once and then collapses. Returning a fresh
        // deep copy per page is what makes it genuinely repeat.
        ...(running ? { header: () => JSON.parse(JSON.stringify(running.content)) } : {}),
        // Beneath the content, on every page. A function returning a fresh copy for the
        // same reason as `header` above — pdfmake caches measurements onto the node tree
        // it is handed, so one shared object renders on page 1 only.
        ...(watermark ? { background: () => JSON.parse(JSON.stringify(watermark)) } : {}),
        content,
    });

    return new Promise((resolve, reject) => {
        const chunks = [];
        doc.on('data', (c) => chunks.push(c));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);
        doc.end();
    });
};

/**
 * KNOWN LIMITATIONS — stated rather than discovered later:
 *  • **One font family.** Everything renders in Roboto regardless of the brand profile's
 *    `font-family`. Correctness beat fidelity here: the standard-14 fonts would honour a
 *    serif request but cannot print ₹ (see the font note above), and a wrong currency
 *    symbol on a salary figure is a defect where a substituted typeface is a preference.
 *    A tenant who genuinely needs serif needs a serif TTF shipped alongside Roboto.
 *  • **Latin script only.** Roboto carries no Devanagari/Tamil/Bengali glyphs, so a letter
 *    written in an Indian script renders blank or as boxes. Fixing it means shipping e.g.
 *    Noto Sans Devanagari — deferred until a tenant needs it, since it inflates the deploy.
 *  • **One border colour per table.** pdfmake resolves line colour per LINE, not per cell,
 *    so a table mixing `#333` and `#ddd` rules renders in whichever it saw last. No shipped
 *    design does this.
 *  • **`position`/`z-index` are ignored generally.** The one element that depends on them —
 *    the watermark — is special-cased out of the flow and drawn as a page background
 *    instead (buildWatermarkBackground). Any OTHER absolutely-positioned element in a
 *    custom-HTML block still renders in the flow, where it will not be where its author
 *    put it.
 *  • **The watermark does not rotate, and a TEXT watermark's opacity is approximated** by
 *    blending its grey toward white — pdfmake supports `opacity` on images and canvas, but
 *    not on text. An image watermark gets true opacity.
 *  • **The running letterhead is measured, not laid out twice.** `measureNodes` computes
 *    the header band's height with pdfkit's own text metrics and rounds UP (plus 4pt), so
 *    a letterhead can sit a few points higher on the page than a pixel-perfect two-pass
 *    layout would place it. Deliberate: the alternative failure — under-measuring — prints
 *    the body over the logo.
 */
export default { renderLetterHtmlToPdf };
