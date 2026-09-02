/**
 * DocumentGenerator.service.js
 *
 * Orchestrates document generation:
 *  1. Resolves variables (VariableResolver)
 *  2. Renders HTML (TemplateEngine)
 *  3. Persists a GeneratedDocument record
 *  4. For email format — prepares the payload for nodemailer
 *
 * PDF export is handled client-side using html2canvas + jsPDF (same pattern
 * as the existing salary slip module). The backend returns rendered HTML.
 *
 * Public API:
 *  generateDocument(params)   — full generation, persists to DB, returns HTML
 *  previewDocument(params)    — render only, no DB write
 */

import crypto from 'crypto';
import { Template } from '../models/Template.model.js';
import { GeneratedDocument } from '../models/GeneratedDocument.model.js';
import { resolveVariables, buildPreviewContext } from './VariableResolver.service.js';
import { renderTemplate } from './TemplateEngine.service.js';
import { resolveTemplateContextFlags } from '../utils/templateContext.js';

/**
 * Content-addressed cache key for renders of content that has no saved version number.
 * See renderUnsavedContent for why a fixed key is wrong here.
 */
const previewCacheKey = (content) =>
    `preview:${crypto.createHash('sha1').update(String(content ?? '')).digest('hex')}`;

/**
 * generateDocument — Generate and persist a document.
 *
 * @param {Object} params
 * @param {string}      params.templateID    — Template._id
 * @param {string}      params.employeeID    — Target employee
 * @param {string}      params.orgID         — Organisation ID
 * @param {string|null} params.hrID          — HR performing the generation
 * @param {string}      params.outputFormat  — 'pdf' | 'email' | 'html'
 * @param {string}      params.module        — 'payroll' | 'hiring' | 'lifecycle' | 'manual'
 * @param {string|null} params.referenceID   — Triggering document ID
 * @param {string|null} params.salaryCalcID  — For payslip templates
 * @param {Object}      params.overrides     — Extra variables supplied by caller
 * @returns {Promise<{ document: GeneratedDocument, html: string, subject: string }>}
 */
export const generateDocument = async ({
    templateID,
    employeeID,
    orgID,
    hrID          = null,
    outputFormat  = 'pdf',
    module        = 'manual',
    referenceID   = null,
    salaryCalcID  = null,
    overrides     = {},
    // ── Letter issuance (Phase 3) ──
    // Opt-in, so payslip generation pays for none of these queries. `includeLetter` adds
    // the letterhead / signatory-slot / reference-number context; a candidate subject
    // makes the letter renderable for someone who is not an Employee yet.
    includeLetter    = false,
    letterTypeID     = null,
    brandProfileID   = null,
    promptValues     = {},
    referenceNumber  = '',
    candidateID      = null,
    jobApplicationID = null,
}) => {
    const template = await Template.findById(templateID).lean();
    if (!template) throw new Error('Template not found');
    if (template.status !== 'published') throw new Error('Only published templates can be used to generate documents');

    // The FY-wide tax computation is only resolved for tax-slip documents. Which
    // templates those are is decided by letterTypeID first, category second (§7.3).
    const { includeTax } = await resolveTemplateContextFlags(template);

    // Resolve variables and render in parallel (context resolution is async, render is sync after)
    const context = await resolveVariables({
        employeeID,
        orgID,
        hrID,
        salaryCalcID,
        currency: template.locale?.currency || 'INR',
        includeTax,
        overrides,
        includeLetter,
        letterTypeID,
        brandProfileID,
        promptValues,
        referenceNumber,
        candidateID,
        jobApplicationID,
    });

    const { html, errors } = renderTemplate(
        String(template._id),
        template.version,
        template.content,
        context,
    );

    if (errors.length > 0) {
        // Persist a failed generation record for audit trail
        const failedDoc = await GeneratedDocument.create({
            templateID,
            templateVersionNumber: template.version,
            // organizationID closes the tenant-scoping hole on the render log; candidateID is
        // what lets an offer letter be logged against someone with no Employee record.
        generatedFor: { employeeID, candidateID, jobApplicationID, module, referenceID },
        organizationID: orgID || undefined,
            outputFormat,
            resolvedContent: '',
            generatedBy: hrID || undefined,
            status: 'failed',
            errorMessage: errors.join('; '),
        });
        throw new Error(`Template render failed: ${errors.join('; ')}`);
    }

    const generatedDoc = await GeneratedDocument.create({
        templateID,
        templateVersionNumber: template.version,
        // organizationID closes the tenant-scoping hole on the render log; candidateID is
        // what lets an offer letter be logged against someone with no Employee record.
        generatedFor: { employeeID, candidateID, jobApplicationID, module, referenceID },
        organizationID: orgID || undefined,
        outputFormat,
        resolvedContent: html,
        generatedBy: hrID || undefined,
        status: 'generated',
    });

    return {
        document: generatedDoc,
        html,
        subject: template.subject || template.name,
    };
};

/**
 * previewDocument — Render without persisting any DB record.
 * Used by the editor's live preview screen.
 *
 * @param {Object} params
 * @param {string}  params.templateID  — Template._id
 * @param {string|null} params.employeeID — If null, mock data is used
 * @param {string|null} params.orgID
 * @param {string|null} params.hrID
 * @param {boolean} params.useMock     — Force mock data regardless of employeeID
 * @param {string|null} params.salaryCalcID
 * @param {Object}  params.overrides
 * @param {string|null} params.rawContent — If provided, render this instead of saved template content
 * @returns {Promise<{ html: string, errors: string[], subject: string }>}
 */
export const previewDocument = async ({
    templateID,
    employeeID  = null,
    orgID       = null,
    hrID        = null,
    useMock     = false,
    salaryCalcID = null,
    overrides   = {},
    rawContent  = null,
    // Letter context, same opt-in flags as generateDocument. Issuance uses this as a
    // PRE-FLIGHT render: it proves the letter resolves (a missing letterhead throws here)
    // before a reference number is allocated, so a failure never burns a number out of a
    // legally-numbered series.
    includeLetter    = false,
    letterTypeID     = null,
    brandProfileID   = null,
    promptValues     = {},
    referenceNumber  = '',
    candidateID      = null,
    jobApplicationID = null,
}) => {
    const template = await Template.findById(templateID).lean();
    if (!template) throw new Error('Template not found');

    const contentToRender = rawContent || template.content;

    let context;
    // "No employee" is NOT the same as "no subject". A candidate-subject letter (an offer
    // letter) has no employeeID by definition, and falling back to mock data here would
    // make issuance's pre-flight render validate a FAKE letter — the real one could then
    // fail, or worse, succeed with mock names on it. Mock is for a preview with no subject
    // at all, which is what the editor uses.
    const hasSubject = !!(employeeID || candidateID || jobApplicationID);
    if (useMock || !hasSubject) {
        // Sample person, REAL company — the org's own letterhead, address, signatories and
        // page setup, with the mock's placeholder person underneath. A pure mock previewed
        // every tenant's letter on an invented company's letterhead. Falls back to the
        // plain mock when no org is in play. See VariableResolver.buildPreviewContext.
        context = await buildPreviewContext({
            orgID,
            letterTypeID: includeLetter ? letterTypeID : null,
            brandProfileID,
            promptValues,
            hrID,
            currency: template.locale?.currency || 'INR',
        });
    } else {
        const { includeTax } = await resolveTemplateContextFlags(template);
        context = await resolveVariables({
            employeeID,
            orgID,
            hrID,
            salaryCalcID,
            currency: template.locale?.currency || 'INR',
            includeTax,
            overrides,
            includeLetter,
            letterTypeID,
            brandProfileID,
            promptValues,
            referenceNumber,
            candidateID,
            jobApplicationID,
        });
    }

    const { html, errors } = renderTemplate(
        // Unsaved content is cached by content hash, not by (templateID, -1): a fixed
        // version key returned the FIRST preview for the whole cache TTL, so editing the
        // HTML and previewing again showed the previous render.
        rawContent ? previewCacheKey(rawContent) : String(template._id),
        rawContent ? 0 : template.version,
        contentToRender,
        context,
        { isPreview: !!rawContent },
    );

    return {
        html,
        errors,
        subject: template.subject || template.name,
    };
};

/**
 * renderUnsavedContent — render Handlebars content that is not (yet) a saved Template.
 *
 * This is what the block builder's live preview runs on: the composer produces content
 * for blocks the user has not saved, and it must render exactly as issuance would.
 *
 * The compiled-template cache is keyed by CONTENT HASH rather than by a fixed id, which
 * matters more than it looks: the cache key is `tpl:<id>:v<version>`, so any fixed
 * (id, version) pair for unsaved content returns the FIRST render for the whole TTL —
 * the user edits a block, re-previews, and sees the previous letter. Hashing the content
 * makes the key change whenever the content does, and identical previews still hit.
 *
 * @returns {Promise<{ html: string, errors: string[] }>}
 */
export const renderUnsavedContent = async ({
    content,
    useMock        = true,
    employeeID     = null,
    orgID          = null,
    hrID           = null,
    letterTypeID   = null,
    brandProfileID = null,
    promptValues   = {},
    currency       = 'INR',
    // Payslip block preview (opt-in, additive): a Tax Slip block design needs the
    // `tax{}` context, which real-data letter previews never request. Defaulting to
    // false keeps the existing letter-preview caller's behaviour unchanged.
    includeTax     = false,
}) => {
    // "Mock" means a sample PERSON, never a sample COMPANY. `buildPreviewContext` resolves
    // the org's real letterhead, address, signatories and page setup and lays the mock's
    // placeholder person and figures underneath — so the builder preview shows the
    // letterhead this company actually sends on, while still not reading anyone's salary.
    // It used to render `buildMockContext()` alone, which previewed every tenant's letter
    // on an invented company's letterhead. See VariableResolver.buildPreviewContext.
    const context = (useMock || !employeeID)
        ? await buildPreviewContext({ orgID, letterTypeID, brandProfileID, promptValues, hrID, currency })
        : await resolveVariables({
            employeeID, orgID, hrID, currency,
            includeLetter: true, letterTypeID, brandProfileID, promptValues,
            includeTax,
        });

    // The compiled-template cache is keyed on CONTENT, but the CONTEXT now varies by org —
    // two companies previewing the same system design must not share one render. The
    // renderer memoises the compiled template, not the output, so this is only about the
    // key staying honest about what it identifies.
    return renderTemplate(previewCacheKey(content), 0, content, context, { isPreview: true });
};

/**
 * ─── generateForTrigger — REMOVED (Phase 5b) ─────────────────────────────────
 *
 * Lifecycle auto-issue now lives in `services/LetterTrigger.service.js` (`runTrigger`).
 *
 * The old function here predated the letter engine. It matched on `Template.triggers`, and
 * all it produced was a `GeneratedDocument` render-log row — no reference number, no
 * `IssuedLetter`, no document vault copy, nothing an auditor could be shown. It also had
 * zero call sites in its entire lifetime, so removing it breaks nothing, and leaving it
 * would have left two plausible-looking answers to "how does a lifecycle event issue a
 * letter?" with only one of them correct.
 *
 * `runTrigger` resolves the letter type from `LetterType.policy.autoTriggerEvent` in the
 * subject org's scope and runs the SAME issuance pipeline a human does, so an auto-issued
 * letter and a hand-issued one are the same kind of object.
 */
