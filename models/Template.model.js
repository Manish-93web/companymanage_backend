import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose';
import { LETTER_TRIGGER_CATALOG_EVENTS } from '../config/letterTriggerCatalog.js';

const TemplateSchema = new Schema({
    name: {
        type: String,
        required: true,
    },
    // DEPRECATED in favour of `letterTypeID` — kept populated (dual-write) for one
    // release so existing payslip/tax-slip flows and saved templates keep working.
    // Readers resolve letterTypeID first and fall back to this.
    // See Docs/LETTER_TEMPLATE_ENGINE_PLAN.md §7 (migration).
    // No longer `required`: `letterTypeID` is the real discriminator now, and a
    // block-authored letter type ("Deputation Letter") has no meaningful value in this
    // fixed enum — forcing one would mean writing a fake category on every new letter.
    // Existing rows keep their value, and the payslip/tax-slip queries that filter on
    // `category` are unaffected because the seeded templates still set it.
    category: {
        type: String,
        enum: ['Offer Letter', 'Salary Slip', 'Tax Slip', 'Experience Letter', 'Increment Letter', 'HR Notice', 'Custom'],
        default: 'Custom',
    },
    // The letter/document kind this template renders. Replaces the `category` enum —
    // letter kinds are now DATA (LetterType), so a company can add its own without a
    // schema change. Null on legacy rows until backfilled.
    letterTypeID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'LetterType',
        default: null,
        index: true,
    },
    description: {
        type: String,
        default: '',
    },
    tags: {
        type: [String],
        default: [],
    },
    // Handlebars HTML content — the live/current content of the template.
    // In 'blocks' authoring mode this holds the COMPOSED output (blocks + bodyHtml
    // assembled by LetterComposer), so every existing consumer — TemplateEngine,
    // DocumentGenerator, the version snapshots — keeps working unchanged.
    content: {
        type: String,
        required: true,
        default: '',
    },
    // How this template is authored. 'raw' = hand-written Handlebars in `content`
    // (every pre-existing template, incl. the seeded payslip/tax-slip). 'blocks' =
    // structured blocks + a rich-text body, composed into `content` on save.
    authoringMode: {
        type: String,
        enum: ['raw', 'blocks'],
        default: 'raw',
    },
    // Ordered layout blocks — only meaningful when authoringMode === 'blocks'.
    // `config` is per-block and deliberately schemaless: block kinds are added over
    // time and each carries its own settings (see plan §5). Structure is validated by
    // the composer, not here, so adding a block kind needs no migration.
    blocks: {
        type: [new Schema({
            key:     { type: String, required: true },   // 'letterhead' | 'refDate' | 'body' | …
            enabled: { type: Boolean, default: true },
            order:   { type: Number, default: 0 },
            config:  { type: mongoose.Schema.Types.Mixed, default: {} },
            // Names a BOOLEAN prompt field; composeLetterHtml (LetterComposer.service.js)
            // wraps this block's output in {{#if <this>}}, so its whole presence is a
            // per-issuance answer instead of a fixed design choice. `enabled` above is the
            // design-time twin — permanently on/off vs decided at issue time. Left
            // undeclared here once already silently stripped it on every save (mongoose
            // drops fields a sub-schema doesn't define), so a design edited afterwards in
            // the Letter Builder would have quietly lost the gate — see
            // Docs/LETTERS_HOW_IT_WORKS.md §3c.
            visibleIf: { type: String, default: '' },
        }, { _id: false })],
        default: [],
    },
    // The rich-text letter body (the only free-form block). Merge fields allowed.
    // INLINE STYLES ONLY — DOMPurify is called with no config in every frontend render
    // path, so <style> blocks are silently stripped (payslip doc §11a).
    bodyHtml: {
        type: String,
        default: '',
    },
    // Letterhead/page setup. Null → the org's default profile (Organization.letterConfig).
    brandProfileID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'DocumentBrandProfile',
        default: null,
    },
    // Email subject line — used when outputFormat includes 'email'
    subject: {
        type: String,
        default: '',
    },
    outputFormats: {
        type: [String],
        enum: ['pdf', 'email', 'html'],
        default: ['pdf'],
    },
    status: {
        type: String,
        enum: ['draft', 'published', 'archived'],
        default: 'draft',
    },
    // Monotonically incrementing version counter. Every save bumps this.
    version: {
        type: Number,
        default: 1,
        min: 1,
    },
    /**
     * SHA-1 of `content` as this row was last written BY THE SEEDER. System-default rows
     * only; null everywhere else.
     *
     * It answers one question the seeder cannot otherwise answer safely: "has a human
     * changed this shipped design?" When the shipped content is improved, an untouched row
     * should pick the improvement up — otherwise every company that booted earlier keeps
     * the old text forever and the improvement reaches nobody. But a row a super-admin has
     * customised must never be reverted on deploy.
     *
     * Why not `updatedBy`: the Template controller sets it from `req.HRid`, so a DigitalBrandAI
     * super-admin's edit (which carries `req.AdminId`) leaves it null — the row would look
     * untouched and their work would be overwritten.
     * Why not `version === 1`: a seeder-driven upgrade has to bump the version to bust the
     * compiled-template cache, which would then permanently disqualify the row from any
     * future upgrade.
     *
     * Comparing the hash is immune to both: the row is upgradeable if and only if its
     * content is still byte-for-byte what we last shipped.
     */
    seedContentHash: {
        type: String,
        default: null,
    },
    // Pointer to the TemplateVersion snapshot that matches the current content
    currentVersionRef: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'TemplateVersion',
        default: null,
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        default: null,
    },
    isSystemDefault: {
        type: Boolean,
        default: false,
    },
    // Meaningful ONLY when isSystemDefault is true. Empty (default) = visible to every
    // tenant, same as this row behaved before the field existed. A non-empty list
    // restricts the row to exactly those org trees (own + descendants) — an Admin
    // publishing a template to specific companies rather than the whole platform.
    // Mirrors PermissionAssignment.scopeOrganizationIDs' empty-means-unrestricted
    // convention. See utils/letterScope.js buildLetterScopeFilter, the one place this
    // is enforced for every reader.
    assignedOrganizationIDs: {
        type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Organization' }],
        default: [],
    },
    locale: {
        language: { type: String, default: 'en' },
        currency: { type: String, default: 'INR' },
        timezone: { type: String, default: 'Asia/Kolkata' },
    },
    // If true, generating a document from this template requires HR-Admin/Admin approval
    requiresApproval: {
        type: Boolean,
        default: false,
    },
    // Lifecycle events that auto-trigger document generation.
    // Reads the SAME list as LetterType.policy.autoTriggerEvent — both derive from
    // config/letterTriggerCatalog.js. This was a second hand-written copy of the strings
    // "kept in sync" by a comment, which is how `payroll.processed` lived in both enums
    // for a whole phase with nothing anywhere emitting it.
    triggers: {
        type: [String],
        enum: LETTER_TRIGGER_CATALOG_EVENTS,
        default: [],
    },
    createdBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'HumanResources',
        default: null,
    },
    updatedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'HumanResources',
        default: null,
    },
}, { timestamps: true });

// Unique name per org (null orgID = system default)
TemplateSchema.index({ organizationID: 1, name: 1 }, { unique: true });
// Fast queries by category + status
TemplateSchema.index({ organizationID: 1, category: 1, status: 1 });
// Resolve "the published template for this letter type in this org"
TemplateSchema.index({ organizationID: 1, letterTypeID: 1, status: 1 });

export const Template = tenantModel('Template', TemplateSchema);
