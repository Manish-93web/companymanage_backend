import mongoose from 'mongoose';
import { tenantModel } from '../utils/modelRegistry.js';

/**
 * DocumentBrandProfile — a company's letterhead, defined ONCE and inherited by every letter.
 *
 * Without this, each template re-embeds its own logo/header/footer, so onboarding a new
 * company means editing every template it owns. Here a template carries only the BODY;
 * the composer wraps it in the org's brand profile at render time.
 *
 * A group with several legal entities can hold several profiles (one per entity) and
 * point different letter types at different ones.
 *
 * Images are stored as data-URIs, deliberately — the same decision made for payslips
 * (see Docs/PAYSLIP_TEMPLATE_ENGINE_PLAN.md change log 2026-07-16): a data-URI renders
 * reliably in the client-side html2canvas PDF, whereas a private Azure blob needs CORS +
 * auth and comes out blank. Reuses the BrandLogoUpload component's ≤200KB constraint.
 *
 * See Docs/LETTER_TEMPLATE_ENGINE_PLAN.md §4.2.
 */

export const PAGE_SIZES = ['A4', 'Letter', 'Legal'];

/**
 * The font stacks a letterhead may choose from.
 *
 * DATA, NOT A FREE-TEXT BOX. `page.fontFamily` used to be a plain input, so the value on a
 * legal document's page setup was whatever someone typed — a misspelt family name silently
 * falls back to the browser's default, and there is no error and nothing to notice. Every
 * entry here is a complete CSS stack with its own fallbacks, so a family that is missing on
 * the reader's machine degrades to a related one instead of to whatever the browser picks.
 *
 * ⚠️ AFFECTS THE HTML RENDER, NOT THE PDF. services/LetterPdf.service.js embeds Roboto and
 * only Roboto — a documented limitation there, taken deliberately because the standard-14
 * fonts cannot print ₹. The UI says so next to the field rather than letting the choice
 * look more powerful than it is. Shipping a serif TTF is what would make this apply to PDFs.
 */
export const FONT_FAMILIES = [
    { label: 'Arial (sans-serif)',        value: 'Arial, Helvetica, sans-serif' },
    { label: 'Calibri (sans-serif)',      value: 'Calibri, Candara, Segoe UI, sans-serif' },
    { label: 'Verdana (sans-serif)',      value: 'Verdana, Geneva, sans-serif' },
    { label: 'Tahoma (sans-serif)',       value: 'Tahoma, Geneva, sans-serif' },
    { label: 'Trebuchet MS (sans-serif)', value: '"Trebuchet MS", Helvetica, sans-serif' },
    { label: 'Times New Roman (serif)',   value: '"Times New Roman", Times, serif' },
    { label: 'Georgia (serif)',           value: 'Georgia, "Times New Roman", serif' },
    { label: 'Cambria (serif)',           value: 'Cambria, Georgia, serif' },
    { label: 'Garamond (serif)',          value: 'Garamond, "Times New Roman", serif' },
    { label: 'Courier New (monospace)',   value: '"Courier New", Courier, monospace' },
];
export const HEADER_MODES = ['logo', 'text', 'html', 'none'];
export const FOOTER_MODES = ['html', 'none'];
export const LOGO_SOURCES = ['brandLogo', 'logo', 'upload'];   // mirrors payslipConfig.logoSource + an own upload
export const ALIGNMENTS = ['left', 'center', 'right'];
export const LINE2_LAYOUTS = ['split', 'single'];

const headerSchema = new mongoose.Schema({
    mode:        { type: String, enum: HEADER_MODES, default: 'logo' },
    // Where the logo comes from when mode === 'logo'. 'brandLogo'/'logo' read the
    // Organization fields (brandLogo inherits child→parent); 'upload' uses logoDataUri.
    logoSource:  { type: String, enum: LOGO_SOURCES, default: 'brandLogo' },
    logoDataUri: { type: String, default: '' },
    // Governs the logo (mode === 'logo') AND the structured text banner (mode === 'text').
    // A free-form html header is expected to set its own alignment inline.
    alignment:   { type: String, enum: ALIGNMENTS, default: 'left' },
    heightMm:    { type: Number, default: 18, min: 5, max: 60 },
    // Structured company-name banner when mode === 'text' — the no-HTML-required path to a
    // coloured/bold/centred header line (e.g. "IMPAVIDO ENTERPRISES PVT. LTD." in red).
    //
    // useOrgName / useOrgIdentifiers are what let ONE profile, saved once on a GROUP org,
    // be shared by every child company and still print each child's OWN name and GSTIN/PAN
    // — the same pattern addressBlock.useOrgAddress already uses. Without this a shared
    // profile would print one hardcoded name on every child's letters, which is wrong: each
    // child is its own legal entity and its own GST/PAN must appear on its own documents.
    text: {
        useOrgName:        { type: Boolean, default: true },
        line1:             { type: String, default: '' },   // used when useOrgName is false
        useOrgIdentifiers: { type: Boolean, default: false },
        // 'split' prints line2Left/line2Right at opposite ends of the line (the GSTIN-left/
        // PAN-right convention); 'single' joins them into one line that follows `alignment`
        // above (e.g. centred). An explicit choice, not inferred from what's filled in —
        // filling both fields under 'single' still centres them together.
        line2Layout: { type: String, enum: LINE2_LAYOUTS, default: 'split' },
        line2Left:   { type: String, default: '' },
        line2Right:  { type: String, default: '' },
        color:      { type: String, default: '#111111' },
        bold:       { type: Boolean, default: true },
        fontSizePt: { type: Number, default: 16, min: 8, max: 40 },
    },
    // Free-form header markup when mode === 'html'. INLINE STYLES ONLY — DOMPurify is
    // called with no config in every frontend render path, so <style> blocks are stripped
    // (see plan §2.2 / payslip doc §11a).
    html:        { type: String, default: '' },
    // Divider rule under the header.
    showRule:    { type: Boolean, default: true },
}, { _id: false });

const footerSchema = new mongoose.Schema({
    mode:            { type: String, enum: FOOTER_MODES, default: 'html' },
    html:            { type: String, default: '' },
    showPageNumbers: { type: Boolean, default: true },
    // Presentation for the html content — same no-HTML-required pattern as addressBlock,
    // so a footer note (e.g. a relocated address bar) doesn't require hand-written
    // inline styles to be centred, coloured or put on a background bar.
    alignment:       { type: String, enum: ALIGNMENTS, default: 'left' },
    backgroundColor: { type: String, default: '' },
    textColor:       { type: String, default: '' },
    bold:            { type: Boolean, default: false },
}, { _id: false });

const watermarkSchema = new mongoose.Schema({
    enabled:      { type: Boolean, default: false },
    text:         { type: String, default: '' },
    imageDataUri: { type: String, default: '' },
    opacity:      { type: Number, default: 0.08, min: 0.01, max: 1 },
    // The image IS the company's pre-printed stationery, not a mark stamped on the middle of
    // the page: draw it edge-to-edge at full page size instead of centred at 60% width.
    //
    // A designed letterhead is frequently one full-bleed artwork — a top rule, the logo, a
    // pale monogram down the page, a shaped footer band — where every element is positioned
    // relative to the whole sheet. Splitting that into header/footer bands cannot reproduce
    // it: the bands are inset by the page margins (no bleed), and the footer band travels
    // with the content flow instead of sitting at the foot of every page.
    fullPage:     { type: Boolean, default: false },
}, { _id: false });

const pageSchema = new mongoose.Schema({
    size:       { type: String, enum: PAGE_SIZES, default: 'A4' },
    marginsMm:  {
        top:    { type: Number, default: 20, min: 0, max: 60 },
        right:  { type: Number, default: 18, min: 0, max: 60 },
        bottom: { type: Number, default: 20, min: 0, max: 60 },
        left:   { type: Number, default: 18, min: 0, max: 60 },
    },
    fontFamily: { type: String, default: 'Arial, Helvetica, sans-serif' },
    fontSizePt: { type: Number, default: 11, min: 6, max: 24 },
    lineHeight: { type: Number, default: 1.5, min: 1, max: 3 },
}, { _id: false });

/**
 * The registered-address block printed on the letterhead.
 *
 * Organization has only a flat `Address` string — no city/state/pincode (verified,
 * plan §2.2). Rather than churn the Organization schema, a profile may override the
 * whole block with its own markup; this also handles the common case where the
 * registered address differs from the work address, and differs per legal entity.
 * Decision O4 in the plan doc.
 */
const addressBlockSchema = new mongoose.Schema({
    useOrgAddress: { type: Boolean, default: true },   // false → use overrideHtml
    overrideHtml:  { type: String, default: '' },
    // Which org identifiers to print alongside the address.
    showGst:       { type: Boolean, default: false },
    showCin:       { type: Boolean, default: false },
    showPan:       { type: Boolean, default: false },
    showPhone:     { type: Boolean, default: true },
    showEmail:     { type: Boolean, default: true },
    showWebsite:   { type: Boolean, default: true },
    // Presentation — applies whether the address comes from the org fields above or from
    // overrideHtml, so a plain typed address (no markup needed) can still be centred /
    // put on a coloured bar (e.g. the dark address strip on a printed letterhead).
    alignment:       { type: String, enum: ALIGNMENTS, default: 'left' },
    backgroundColor: { type: String, default: '' },   // '' = no bar, transparent
    textColor:       { type: String, default: '' },   // '' = inherit (default black)
    bold:            { type: Boolean, default: false },
}, { _id: false });

const DocumentBrandProfileSchema = new mongoose.Schema({
    name:           { type: String, required: true, trim: true },
    description:    { type: String, default: '' },

    organizationID: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', default: null, index: true },
    isSystemDefault:{ type: Boolean, default: false },
    // The profile used when a letter type names none. Enforced to one-per-org by the
    // controller (a partial unique index would also fire on the shared system row).
    isDefault:      { type: Boolean, default: false },

    header:       { type: headerSchema,       default: () => ({}) },
    footer:       { type: footerSchema,       default: () => ({}) },
    watermark:    { type: watermarkSchema,    default: () => ({}) },
    page:         { type: pageSchema,         default: () => ({}) },
    addressBlock: { type: addressBlockSchema, default: () => ({}) },

    active:    { type: Boolean, default: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, default: null },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
}, { timestamps: true });

DocumentBrandProfileSchema.index({ organizationID: 1, name: 1 }, { unique: true });
DocumentBrandProfileSchema.index({ organizationID: 1, isDefault: 1 });

export const DocumentBrandProfile = tenantModel('DocumentBrandProfile', DocumentBrandProfileSchema);
