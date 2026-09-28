/**
 * Template.controller.js
 *
 * CRUD + lifecycle (publish / archive) for Template documents.
 * Every mutating operation:
 *  1. Validates input
 *  2. Checks for concurrent edit conflicts (version mismatch)
 *  3. Snapshots a TemplateVersion
 *  4. Writes an audit log via logAction
 *  5. Returns the standard { success, message, data, type } response
 */

import mongoose from 'mongoose';
import { Template } from '../models/Template.model.js';
import { resolveScopedOrgIds, resolveRequestedOrgInScope } from '../utils/orgScopeGuard.js';
import { Employee } from '../models/Employee.model.js';
import { logAction } from '../utils/logger.js';
import { validateTemplateSyntax, bustTemplateCache } from '../services/TemplateEngine.service.js';
import { snapshotVersion } from '../services/VersionManager.service.js';
import { getVersionHistory, rollbackToVersion } from '../services/VersionManager.service.js';
import { TEMPLATE_VARIABLE_REGISTRY, getRegistryByGroup, getRegistryForLetterType } from '../utils/templateVariableRegistry.js';
import { LetterType } from '../models/LetterType.model.js';
import {
    LETTER_BLOCK_CATALOG, RECIPIENT_FIELD_KEYS,
    composeLetterHtml, validateBlocks, defaultLetterBlocks,
} from '../services/LetterComposer.service.js';
import {
    PAYSLIP_BLOCK_CATALOG, PAYSLIP_INFO_FIELD_KEYS,
    composePayslipHtml, validatePayslipBlocks, defaultSalarySlipBlocks, defaultTaxSlipBlocks,
} from '../services/PayslipComposer.service.js';
import { renderUnsavedContent } from '../services/DocumentGenerator.service.js';
import { renderLetterHtmlToPdf } from '../services/LetterPdf.service.js';
import { resolveLetterScopeOrgIds, buildLetterScopeFilter, buildLetterTypeScopeFilter } from '../utils/letterScope.js';
import { LETTER_SIGNATORY_SLOTS } from '../config/enums.js';
import { parseBool } from '../utils/requestCoerce.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

const resolveOrgID = async (req) => {
    // Admin can supply an explicit orgID in the body — cross-tenant by design, unchanged.
    if (req.Role === 'Admin') return req.body.organizationID || null;

    // Everyone else may target their own org OR any org within their own scope tree (own
    // tree ∪ grant) — the same rule the letter gallery already applies correctly
    // (LetterGallery.controller.js's resolveGalleryOrg), now shared via
    // orgScopeGuard.resolveRequestedOrgInScope. Previously this silently forced every
    // non-Admin onto req.ORGID even when they had explicitly picked a different (in-scope)
    // org in the builder's picker — a Group Owner targeting a child's design would have it
    // silently saved under the Group org instead, no error.
    return resolveRequestedOrgInScope(req, req.body?.organizationID);
};

// `assignedOrganizationIDs` is only ever writable by Admin on a system-default row (see
// call sites). Silently drops anything that is not a real ObjectId rather than 400ing —
// this mirrors how `resolveScopedLetterType` treats a bad id elsewhere in this file.
const sanitizeAssignedOrgIds = (raw) =>
    (Array.isArray(raw) ? raw : []).filter((id) => mongoose.Types.ObjectId.isValid(id));

/**
 * May this caller READ this template? Mirrors `templateWriteDenial`'s org-scope rule but
 * for GET, and additionally honours `assignedOrganizationIDs` on a system default: an
 * unrestricted one (empty list — the default, and every row that predates this field)
 * stays readable by everyone, same as before. A restricted one is readable only by an org
 * inside the assignment (or one of that org's descendants, via resolveLetterScopeOrgIds).
 *
 * Added alongside the assignment feature: without this, `HandleAllTemplates` could hide a
 * restricted template from the list while this endpoint still served it to anyone who
 * already had (or guessed) its id — the list filter would have been cosmetic only.
 *
 * @returns {Promise<string|null>} an error message, or null when the read is allowed
 */
const templateReadDenial = async (req, template) => {
    if (req.Role === 'Admin') return null;

    const orgID = req.ORGID;
    if (!orgID) return 'Organization context required';

    const scopeOrgIds = await resolveLetterScopeOrgIds(orgID);
    const scopeSet = new Set(scopeOrgIds.map(String));

    if (template.isSystemDefault || !template.organizationID) {
        const assigned = template.assignedOrganizationIDs || [];
        if (!assigned.length) return null;
        return assigned.some((id) => scopeSet.has(String(id)))
            ? null
            : 'This template is not available to your organisation.';
    }

    return scopeSet.has(String(template.organizationID))
        ? null
        : 'This template is not available to your organisation.';
};

// ─── Block authoring (Phase 2) ────────────────────────────────────────────────

/**
 * Resolve the letter type a block-authored template renders, scoped to what this
 * caller's org may actually USE (own → ancestors → system default, utils/letterScope.js).
 * Without the scope check, any org could bind a template to another tenant's letter type.
 *
 * ⚠️ `forOrgID` scopes by the org the letter is FOR rather than by the caller, and it is
 * what makes this work for a platform Admin — who has no `req.ORGID` at all, so
 * `resolveOrgID` returns null, `resolveLetterScopeOrgIds(null)` returns [], and the filter
 * becomes `organizationID: { $in: [] }`, matching NOTHING. Every letter type then reads as
 * "not available to this organisation" for the one role that can see every tenant.
 *
 * `IssuedLetter.controller.js` already resolves by the SUBJECT'S org for exactly this
 * reason; the preview did not, so an Admin could issue a letter they were unable to
 * preview. A caller passing `forOrgID` must have established the caller may see that org
 * first — this function scopes, it does not authorise.
 */
const resolveScopedLetterType = async (req, letterTypeID, forOrgID = null) => {
    const scopeOrgIds = await resolveLetterScopeOrgIds(forOrgID || await resolveOrgID(req));
    return LetterType.findOne({
        _id: letterTypeID,
        ...buildLetterTypeScopeFilter(scopeOrgIds),
    }).select('key label subjectType').lean();
};

/**
 * May this caller MUTATE this template?
 *
 * Found while building the block builder: every mutating handler here loaded the
 * template by id alone, with no org check — so any authenticated HR could edit,
 * publish, archive or delete ANOTHER TENANT'S template, or silently rewrite a shared
 * system default for every tenant on the platform. The org-scope rule used across this
 * codebase (see utils/orgScopeGuard.js consumers) is applied here:
 *
 *   • Admin may mutate anything, including system defaults.
 *   • Everyone else may mutate only templates owned by their own org or a descendant.
 *   • Nobody but Admin may mutate a system default — the sanctioned path is to clone it
 *     into the org, which is also how letter types and letterheads behave.
 *
 * @returns {Promise<string|null>} an error message, or null when the write is allowed
 */
const templateWriteDenial = async (req, template) => {
    if (req.Role === 'Admin') return null;

    if (template.isSystemDefault || !template.organizationID) {
        return 'System default templates cannot be edited. Duplicate it into your organisation first, then edit the copy.';
    }

    const orgID = req.ORGID;
    if (!orgID) return 'Organization context required';

    const allowed = await resolveScopedOrgIds(req);  // own tree ∪ grant — docs/ORG_SCOPE.md

    return allowed.has(String(template.organizationID))
        ? null
        : 'You can only modify templates belonging to your organisation or its sub-organisations.';
};

/**
 * Build the persisted fields for a block-authored template.
 *
 * `content` is DERIVED here and never taken from the client: it is the composed output
 * of blocks + bodyHtml, so the two can never drift out of sync (the failure mode would
 * be an editor showing one letter and issuance rendering another).
 *
 * @returns {Promise<{ error?: string, status?: number, fields?: Object }>}
 */
const buildBlockAuthoredFields = async (req, { letterTypeID, blocks, bodyHtml }) => {
    if (!letterTypeID) {
        return { status: 400, error: 'letterTypeID is required for block-authored templates' };
    }

    const letterType = await resolveScopedLetterType(req, letterTypeID);
    if (!letterType) {
        return { status: 404, error: 'Letter type not found, or not available to this organisation' };
    }

    // Only an ABSENT blocks list falls back to the standard layout ("new letter, nothing
    // authored yet"). An explicitly EMPTY array must NOT: on an update it means the user
    // deleted every block, and silently re-seeding the default layout would discard their
    // design and hand back a letter they never wrote. validateBlocks rejects it with a
    // message instead.
    const effectiveBlocks = Array.isArray(blocks) ? blocks : defaultLetterBlocks();

    const blockErrors = validateBlocks(effectiveBlocks);
    if (blockErrors.length) {
        return { status: 400, error: `Invalid blocks: ${blockErrors.join('; ')}` };
    }

    const content = composeLetterHtml({
        blocks: effectiveBlocks,
        bodyHtml: bodyHtml || '',
        subjectType: letterType.subjectType,
    });

    return {
        fields: {
            letterTypeID,
            authoringMode: 'blocks',
            blocks: effectiveBlocks,
            bodyHtml: bodyHtml || '',
            content,
        },
    };
};

/**
 * Build the persisted fields for a block-authored Payslip/Tax-Slip template.
 * Parallel to `buildBlockAuthoredFields`, but keyed on `category` instead of
 * `letterTypeID` — payslip blocks need no LetterType at all. Synchronous: unlike the
 * letter path, there is nothing to look up.
 *
 * `content` is DERIVED here and never taken from the client, for the same reason as the
 * letter path: the stored HTML must never drift from the blocks that produced it.
 */
const buildPayslipBlockFields = ({ category, blocks }) => {
    if (!['Salary Slip', 'Tax Slip'].includes(category)) {
        return { status: 400, error: 'Block-authored payslip templates require category to be "Salary Slip" or "Tax Slip"' };
    }

    // Only an ABSENT blocks list falls back to the starter layout. An explicitly EMPTY
    // array must NOT — same reasoning as buildBlockAuthoredFields: on an update it means
    // the user deleted every block, and re-seeding silently would discard their design.
    const effectiveBlocks = Array.isArray(blocks)
        ? blocks
        : (category === 'Tax Slip' ? defaultTaxSlipBlocks() : defaultSalarySlipBlocks());

    const blockErrors = validatePayslipBlocks(effectiveBlocks);
    if (blockErrors.length) {
        return { status: 400, error: `Invalid blocks: ${blockErrors.join('; ')}` };
    }

    return {
        fields: {
            authoringMode: 'blocks',
            blocks: effectiveBlocks,
            content: composePayslipHtml({ blocks: effectiveBlocks }),
        },
    };
};

// ─── CREATE ───────────────────────────────────────────────────────────────────

export const HandleCreateTemplate = async (req, res) => {
    try {
        const {
            name, category, description = '', tags = [],
            subject = '', outputFormats = ['pdf'],
            requiresApproval = false, triggers = [],
            locale, changeNote = 'Initial version',
            isSystemDefault = false,
            assignedOrganizationIDs = [],
            // Block authoring (Phase 2)
            authoringMode = 'raw', letterTypeID = null, blocks, bodyHtml = '',
            brandProfileID = null,
        } = req.body;

        let { content = '' } = req.body;
        const isBlockMode = authoringMode === 'blocks';
        let blockFields = null;

        if (!name) return res.status(400).json({ success: false, message: 'Template name is required' });

        if (isBlockMode) {
            // Two independent block-authored families share `authoringMode: 'blocks'`:
            // letters (discriminated by `letterTypeID`) and Payslip/Tax-Slip templates
            // (discriminated by `category`, since a payslip design needs no LetterType).
            if (letterTypeID) {
                // `letterTypeID` is the discriminator for block-authored letters, so
                // `category` is not required here — a custom letter type ("Deputation
                // Letter") has no meaningful value in that fixed enum. The model defaults
                // it to 'Custom'.
                const built = await buildBlockAuthoredFields(req, { letterTypeID, blocks, bodyHtml });
                if (built.error) return res.status(built.status).json({ success: false, message: built.error });
                blockFields = built.fields;
                content = blockFields.content;
            } else if (['Salary Slip', 'Tax Slip'].includes(category)) {
                const built = buildPayslipBlockFields({ category, blocks });
                if (built.error) return res.status(built.status).json({ success: false, message: built.error });
                blockFields = built.fields;
                content = blockFields.content;
            } else {
                return res.status(400).json({
                    success: false,
                    message: 'Block-authored templates require either letterTypeID or a category of "Salary Slip"/"Tax Slip"',
                });
            }
        } else {
            if (!category) return res.status(400).json({ success: false, message: 'Category is required' });
            if (!content) return res.status(400).json({ success: false, message: 'Template content cannot be empty' });

            // A raw-authored (non-block-builder) template can still be bound to a LetterType —
            // this is how a plain content textarea associates a category-'Letter' template
            // with its letter type. Previously `letterTypeID` was destructured from the body
            // but only ever consumed inside the block-mode branch above, so a raw-mode create
            // silently dropped it. Validate it the same way the block-mode path does rather
            // than trusting an unchecked client-supplied id.
            if (letterTypeID) {
                const letterType = await resolveScopedLetterType(req, letterTypeID);
                if (!letterType) {
                    return res.status(404).json({ success: false, message: 'Letter type not found, or not available to this organisation' });
                }
            }
        }

        // Validate Handlebars syntax before saving
        const { valid, error } = validateTemplateSyntax(content);
        if (!valid) return res.status(400).json({ success: false, message: `Invalid template syntax: ${error}` });

        const orgID = await resolveOrgID(req);
        const isSystem = (isSystemDefault === true || isSystemDefault === 'true') && req.Role === 'Admin';

        // Duplicate check
        const query = isSystem
            ? { name, isSystemDefault: true }
            : { name, organizationID: orgID };
        const existing = await Template.findOne(query);
        if (existing) return res.status(400).json({ success: false, message: 'A template with this name already exists' });

        const newTemplate = await Template.create({
            name,
            // Undefined lets the schema default apply ('Custom') for block-authored letters.
            category: category || undefined,
            description,
            tags,
            content,
            subject,
            letterTypeID: letterTypeID || undefined,
            ...(blockFields || {}),
            brandProfileID: brandProfileID || null,
            outputFormats,
            requiresApproval,
            triggers,
            locale: locale || undefined,
            organizationID: isSystem ? null : orgID,
            isSystemDefault: isSystem,
            // Only meaningful on a system-default row. Empty = every tenant sees it
            // (unchanged default behaviour); non-empty restricts it to those org trees.
            assignedOrganizationIDs: isSystem ? sanitizeAssignedOrgIds(assignedOrganizationIDs) : [],
            version: 1,
            status: 'draft',
            createdBy: req.HRid || undefined,
            updatedBy: req.HRid || undefined,
        });

        // Snapshot version 1
        const versionDoc = await snapshotVersion({
            templateID:    newTemplate._id,
            versionNumber: 1,
            content,
            subject,
            status:        'draft',
            changedBy:     req.HRid || null,
            changeNote:    changeNote || 'Initial version',
        });

        newTemplate.currentVersionRef = versionDoc._id;
        await newTemplate.save();

        logAction(req, 'CREATE', 'Template', newTemplate._id, 'Template', null, newTemplate.toObject(),
            `Template created: ${newTemplate.name}`);

        return res.status(200).json({
            success: true,
            message: 'Template created successfully',
            data: newTemplate,
            type: 'CreateTemplate',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// ─── BLOCK CATALOG ────────────────────────────────────────────────────────────

/**
 * The block kinds the builder can offer, with their default config and the config
 * fields each one exposes. Served rather than duplicated in the frontend so adding a
 * block kind stays a backend-only change — the same reason letter types are data.
 */
export const HandleGetBlockCatalog = async (req, res) => {
    try {
        return res.status(200).json({
            success: true,
            message: 'Block catalog fetched successfully',
            data: {
                blocks: LETTER_BLOCK_CATALOG,
                // Option sets referenced by `optionsFrom` on a config field.
                options: {
                    // Keyed by the letter type's subjectType: a candidate has no employee
                    // code or department, so the builder must not offer those fields.
                    recipientFields: RECIPIENT_FIELD_KEYS,
                    signatorySlots: LETTER_SIGNATORY_SLOTS,
                },
            },
            type: 'BlockCatalog',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// ─── BLOCK PREVIEW (unsaved) ──────────────────────────────────────────────────

/**
 * Compose + render blocks that have NOT been saved yet, so the builder's live preview
 * shows exactly what issuance would produce. Renders nothing to the database.
 *
 * `useMock` (default) renders against buildMockContext. Passing an employeeID renders
 * against that employee's real data with the full letter context (letterhead,
 * signatory slots, page setup) resolved from the org.
 *
 * ⚠️ A real-data preview is an EMPLOYEE DATA READ: the resolver loads salary, bank
 * account, PAN, UAN and address for whoever is named. `resolveVariables` deliberately
 * resolves the org from the EMPLOYEE (so a letter carries the right employer's
 * letterhead), which means it will happily render an employee from another tenant if
 * the caller supplies their id. The scope check below is therefore not optional.
 */
export const HandlePreviewBlocks = async (req, res) => {
    try {
        const {
            blocks, bodyHtml = '', letterTypeID, brandProfileID = null,
            employeeID = null, useMock = true,
            // 'pdf' additionally returns the letter as a real, paged PDF.
            //
            // WHY THIS EXISTS: the HTML preview is ONE CONTINUOUS PAGE. It cannot show
            // where the letter breaks, and it cannot show the letterhead repeating on
            // page 2 — because in HTML it does not: the repeat is a property of the PDF's
            // running header (LetterPdf.service.js). Previewing paged output by drawing
            // page boundaries in HTML would be a SECOND renderer guessing at the first
            // one's decisions, and the two would drift. Rendering the actual PDF makes
            // "what the preview shows" and "what gets filed" the same bytes.
            format = 'html',
            // The answers HR has typed so far. Without these a real-data preview renders
            // every prompt field BLANK ("with effect from ."), which reads as a broken
            // template rather than an unanswered form — and the whole point of previewing
            // before issuing is to see the actual letter.
            promptValues = {},
        } = req.body;

        if (!letterTypeID) {
            return res.status(400).json({ success: false, message: 'letterTypeID is required' });
        }

        const effectiveBlocks = (Array.isArray(blocks) && blocks.length) ? blocks : defaultLetterBlocks();
        const blockErrors = validateBlocks(effectiveBlocks);
        if (blockErrors.length) {
            return res.status(400).json({ success: false, message: `Invalid blocks: ${blockErrors.join('; ')}` });
        }

        // Real-data preview: the named employee must be inside the caller's own org
        // hierarchy. Without this, any HR could render another tenant's employee and read
        // their salary, bank account and PAN back out of the preview HTML.
        //
        // ⚠️ THIS RUNS BEFORE THE LETTER TYPE IS RESOLVED, and must. The type is now scoped
        // by the SUBJECT'S org (below), so resolving it first would let a caller probe
        // whether a letter type exists in another tenant by naming one of their employees —
        // answered by a 404-vs-403 difference before this check ever ran.
        const wantsRealData = useMock === false && !!employeeID;
        let subjectOrgID = null;
        if (wantsRealData) {
            const subject = await Employee.findById(employeeID).select('organizationID').lean();
            if (req.Role !== 'Admin') {
                if (!req.ORGID) {
                    return res.status(400).json({ success: false, message: 'Organization context required' });
                }
                const allowedOrgIds = [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md

                if (!subject || !allowedOrgIds.includes(String(subject.organizationID))) {
                    return res.status(403).json({
                        success: false,
                        message: 'You can only preview letters for employees in your organisation or its sub-organisations.',
                    });
                }
            }
            subjectOrgID = subject?.organizationID ? String(subject.organizationID) : null;
        }

        // WHICH ORG THIS PREVIEW IS FOR — the subject's own org first, exactly as issuance
        // resolves it (IssuedLetter.controller.js keys off the subject, not the caller), so
        // the preview cannot resolve a different letter type from the one that will issue.
        // Falling back to the org picked in the builder / on the Issue page, then to the
        // caller's own. For a platform Admin the last of those is null, which is what made
        // every preview 404 with "not available to this organisation".
        const previewOrgID = subjectOrgID || (await resolveOrgID(req));

        const letterType = await resolveScopedLetterType(req, letterTypeID, previewOrgID);
        if (!letterType) {
            return res.status(404).json({ success: false, message: 'Letter type not found, or not available to this organisation' });
        }

        const content = composeLetterHtml({
            blocks: effectiveBlocks,
            bodyHtml,
            subjectType: letterType.subjectType,
        });

        const { html, errors } = await renderUnsavedContent({
            content,
            useMock: !wantsRealData,
            employeeID,
            orgID: previewOrgID,
            hrID: req.HRid || null,
            letterTypeID,
            brandProfileID,
            // Typed as the letter type declares them (currency → ₹, date → "01 August 2026"),
            // so the preview formats exactly as issuance will.
            promptValues,
        });

        // The PDF is opt-in per request: it costs a full pdfmake layout, and the builder's
        // live preview re-renders on every keystroke.
        let pdfBase64 = '';
        let pdfError = '';
        if (String(format).toLowerCase() === 'pdf') {
            try {
                const buf = await renderLetterHtmlToPdf({ html, title: letterType.label || 'Letter' });
                pdfBase64 = buf.toString('base64');
            } catch (e) {
                // Non-fatal: the HTML preview is still returned and still useful. A PDF
                // failure here is exactly what the user needs to see BEFORE issuing,
                // rather than at materialization time on a numbered letter.
                pdfError = e.message;
            }
        }

        return res.status(200).json({
            success: true,
            message: 'Preview rendered successfully',
            data: { html, composedContent: content, errors, pdfBase64, pdfError },
            type: 'PreviewBlocks',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// ─── Payslip block builder ────────────────────────────────────────────────────

/**
 * The Payslip/Tax-Slip block kinds the builder can offer. Parallel to
 * `HandleGetBlockCatalog`, served rather than duplicated in the frontend for the same
 * reason — `BlockConfigPanel` renders forms purely from this payload.
 */
export const HandleGetPayslipBlockCatalog = async (req, res) => {
    try {
        return res.status(200).json({
            success: true,
            message: 'Payslip block catalog fetched successfully',
            data: {
                blocks: PAYSLIP_BLOCK_CATALOG,
                options: {
                    employeeInfoFields: PAYSLIP_INFO_FIELD_KEYS,
                },
            },
            type: 'PayslipBlockCatalog',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

/**
 * Compose + render unsaved Payslip/Tax-Slip blocks for the builder's live preview.
 * Persists nothing. Parallel to `HandlePreviewBlocks`, but keyed on `category` instead
 * of `letterTypeID` — no LetterType involved at all.
 *
 * `includeTax` is derived from `category` (not accepted from the client) — a Salary
 * Slip preview never needs the tax context, and a Tax Slip preview always does.
 */
export const HandlePreviewPayslipBlocks = async (req, res) => {
    try {
        const {
            blocks, category, employeeID = null, useMock = true,
        } = req.body;

        if (!['Salary Slip', 'Tax Slip'].includes(category)) {
            return res.status(400).json({ success: false, message: 'category must be "Salary Slip" or "Tax Slip"' });
        }

        const effectiveBlocks = (Array.isArray(blocks) && blocks.length)
            ? blocks
            : (category === 'Tax Slip' ? defaultTaxSlipBlocks() : defaultSalarySlipBlocks());
        const blockErrors = validatePayslipBlocks(effectiveBlocks);
        if (blockErrors.length) {
            return res.status(400).json({ success: false, message: `Invalid blocks: ${blockErrors.join('; ')}` });
        }

        // Real-data preview: the named employee must be inside the caller's own org
        // hierarchy — same guard as HandlePreviewBlocks, for the same reason (a real-data
        // preview is an employee-data read: salary, bank account, PAN).
        const wantsRealData = useMock === false && !!employeeID;
        if (wantsRealData && req.Role !== 'Admin') {
            if (!req.ORGID) {
                return res.status(400).json({ success: false, message: 'Organization context required' });
            }
            const allowedOrgIds = [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md

            const subject = await Employee.findById(employeeID).select('organizationID').lean();
            if (!subject || !allowedOrgIds.includes(String(subject.organizationID))) {
                return res.status(403).json({
                    success: false,
                    message: 'You can only preview payslips for employees in your organisation or its sub-organisations.',
                });
            }
        }

        const content = composePayslipHtml({ blocks: effectiveBlocks });

        const { html, errors } = await renderUnsavedContent({
            content,
            useMock: !wantsRealData,
            employeeID,
            orgID: await resolveOrgID(req),
            hrID: req.HRid || null,
            includeTax: category === 'Tax Slip',
        });

        return res.status(200).json({
            success: true,
            message: 'Preview rendered successfully',
            data: { html, composedContent: content, errors },
            type: 'PreviewPayslipBlocks',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// ─── GET ALL ──────────────────────────────────────────────────────────────────

export const HandleAllTemplates = async (req, res) => {
    try {
        const { category, status, tags, search, organizationID: queryOrgID, letterTypeID, authoringMode, excludeLetters } = req.query;

        let query = {};

        if (req.Role === 'Admin') {
            // Admin sees everything (including every restricted system default, so they
            // can manage the assignment), can filter by org
            if (queryOrgID) query.organizationID = queryOrgID;
        } else {
            // Was `req.ORGID` unconditionally — queryOrgID was destructured above but
            // never consulted here, so a Group Owner switching the builder's org picker to
            // a child never actually loaded that child's design; the list silently stayed
            // scoped to the caller's own org no matter what was picked. Now an explicit,
            // in-scope org (own tree ∪ grant, via orgScopeGuard.resolveRequestedOrgInScope)
            // is honoured, same as HandleLetterGallery already does correctly.
            const orgID = await resolveRequestedOrgInScope(req, queryOrgID);
            if (!orgID) return res.status(400).json({ success: false, message: 'Organization context required' });

            // HR/Owner sees org + ancestors' own templates, plus system defaults that are
            // either unrestricted or explicitly assigned to this org (or an ancestor) — the
            // ONE rule in utils/letterScope.js for "which rows may this org USE". Previously
            // hand-rolled here as its own ancestor walk with no assignment awareness, which
            // is why a system default reached every tenant regardless of who it was meant for.
            const scopeOrgIds = await resolveLetterScopeOrgIds(orgID);
            // Payslip/tax-slip templates DO still ship as system defaults, so the shared
            // leg stays for them. Letter DESIGNS do not — the shipped catalog was retired,
            // and a stale backend copy re-seeding one must not resurface in the letters UI.
            const isLetterQuery = !!letterTypeID || authoringMode === 'blocks';
            query = isLetterQuery
                ? buildLetterTypeScopeFilter(scopeOrgIds)
                : buildLetterScopeFilter(scopeOrgIds);
        }

        // Letter-engine filters: "the design(s) for this letter type", and "only
        // block-authored letters" (so the letters UI never lists payslip templates).
        if (letterTypeID)  query.letterTypeID  = letterTypeID;
        if (authoringMode) query.authoringMode = authoringMode;
        // ...and the INVERSE, for the payroll/document library. A letter design is
        // exactly "a row bound to a LetterType", so `letterTypeID: null` (which matches a
        // missing field as well as an explicit null) is the complete complement — it holds
        // for the block-authored designs AND for any raw letter template the §7.2 migration
        // produced, whereas filtering on `authoringMode` alone would leak the latter.
        // Without this the library lists all 32 shipped letter designs next to the 2 payslip
        // templates and offers a raw editor whose saves the update handler then discards.
        if (parseBool(excludeLetters) === true) query.letterTypeID = null;
        // Exclude archived by default unless caller explicitly requests them
        query.status = status ? status : { $ne: 'archived' };
        if (tags)     query.tags     = { $in: Array.isArray(tags) ? tags : [tags] };
        if (search)   query.name     = { $regex: search, $options: 'i' };

        // The category list the caller may filter by is derived from what is actually in
        // scope, NOT from the deprecated `Template.category` enum: every letter design
        // defaults to 'Custom' (Phase 1, defect 3), so a hardcoded list offers "Offer
        // Letter" and returns nothing. Computed WITHOUT the category filter, or selecting
        // one option would delete every other option.
        const categories = await Template.distinct('category', query);

        if (category) query.category = category;

        const templates = await Template.find(query)
            .populate('createdBy', 'firstname lastname')
            .populate('updatedBy', 'firstname lastname')
            .sort({ updatedAt: -1 })
            .lean();

        return res.status(200).json({
            success: true,
            message: 'Templates fetched successfully',
            data: templates,
            meta: { categories: categories.filter(Boolean).sort() },
            type: 'AllTemplates',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// ─── GET ONE ──────────────────────────────────────────────────────────────────

export const HandleGetTemplate = async (req, res) => {
    try {
        const { templateID } = req.params;
        const template = await Template.findById(templateID)
            .populate('createdBy', 'firstname lastname')
            .populate('updatedBy', 'firstname lastname')
            .populate('currentVersionRef')
            .lean();

        if (!template) return res.status(404).json({ success: false, message: 'Template not found' });

        const readDenial = await templateReadDenial(req, template);
        if (readDenial) return res.status(403).json({ success: false, message: readDenial });

        return res.status(200).json({
            success: true,
            message: 'Template fetched successfully',
            data: template,
            type: 'GetTemplate',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// ─── UPDATE ───────────────────────────────────────────────────────────────────

export const HandleUpdateTemplate = async (req, res) => {
    try {
        const { templateID } = req.params;
        const {
            name, description, tags, subject,
            outputFormats, requiresApproval, triggers, locale,
            changeNote = '', clientVersion,
            assignedOrganizationIDs,
            // Block authoring (Phase 2)
            authoringMode, letterTypeID, blocks, bodyHtml, brandProfileID,
        } = req.body;

        let { content } = req.body;

        const template = await Template.findById(templateID);
        if (!template) return res.status(404).json({ success: false, message: 'Template not found' });

        if (template.status === 'archived') {
            return res.status(400).json({ success: false, message: 'Archived templates cannot be edited' });
        }

        const denial = await templateWriteDenial(req, template);
        if (denial) return res.status(403).json({ success: false, message: denial });

        // Optimistic concurrency: reject if client is editing a stale version
        if (clientVersion !== undefined && Number(clientVersion) !== template.version) {
            return res.status(409).json({
                success: false,
                message: `Concurrent edit detected. Your version (${clientVersion}) is behind the current version (${template.version}). Please refresh and try again.`,
                type: 'VersionMismatch',
            });
        }

        const oldData = template.toObject();

        // Block-authored templates recompose their content from blocks + body. Any
        // `content` sent by the client is ignored here on purpose — it is derived state,
        // and accepting it would let the stored HTML drift from the blocks that produced it.
        //
        // ⚠️ Forced true whenever the row IS (or is becoming) bound to a letter type,
        // regardless of what `authoringMode` string the caller sends. Trusting a
        // client-supplied `authoringMode` here would let a request carrying
        // `{ authoringMode: 'raw', content: '<...>' }` against an existing letter-design row
        // skip this whole branch: `letterTypeID` and `blocks` are only ever written INSIDE
        // it (see the `if (blockFields)` block below), so they would stay untouched in the
        // database while `content` was overwritten directly from the client — precisely the
        // "silent-discard" bypassed in the other direction: instead of an edit being
        // silently ignored, a raw edit would silently STICK on a row every other reader
        // (the builder, the gallery, issuance) still treats as block-authored because
        // `letterTypeID` never left. "Bound to a LetterType" is this engine's own definition
        // of a letter design (see `templateWriteDenial`'s sibling checks) — used here too.
        const targetLetterTypeID = letterTypeID ?? template.letterTypeID;
        const isLetterBlockMode = !!targetLetterTypeID;
        // A payslip block template carries no letterTypeID, ever — so it only takes this
        // branch when the letter one doesn't apply. `category` is immutable via update
        // (not in this handler's writable fields below), so `template.category` is always
        // the right value to check here, same as the create path checks the request body.
        const isPayslipBlockMode = !isLetterBlockMode
            && (authoringMode ?? template.authoringMode) === 'blocks'
            && ['Salary Slip', 'Tax Slip'].includes(template.category);
        let blockFields = null;

        if (isLetterBlockMode) {
            const built = await buildBlockAuthoredFields(req, {
                letterTypeID: targetLetterTypeID,
                blocks: blocks ?? template.blocks,
                bodyHtml: bodyHtml ?? template.bodyHtml,
            });
            if (built.error) return res.status(built.status).json({ success: false, message: built.error });
            blockFields = built.fields;
            content = blockFields.content;
        } else if (isPayslipBlockMode) {
            const built = buildPayslipBlockFields({ category: template.category, blocks: blocks ?? template.blocks });
            if (built.error) return res.status(built.status).json({ success: false, message: built.error });
            blockFields = built.fields;
            content = blockFields.content;
        }

        const newContent = content !== undefined ? content : template.content;

        if (content !== undefined) {
            const { valid, error } = validateTemplateSyntax(content);
            if (!valid) return res.status(400).json({ success: false, message: `Invalid template syntax: ${error}` });
        }

        // Bump version
        const newVersion = template.version + 1;

        // Bust old compiled cache
        bustTemplateCache(String(template._id), template.version);

        // Apply changes
        if (name !== undefined)            template.name            = name;
        if (description !== undefined)     template.description     = description;
        if (tags !== undefined)            template.tags            = tags;
        if (content !== undefined)         template.content         = content;
        if (subject !== undefined)         template.subject         = subject;
        if (outputFormats !== undefined)   template.outputFormats   = outputFormats;
        if (requiresApproval !== undefined) template.requiresApproval = requiresApproval;
        if (triggers !== undefined)        template.triggers        = triggers;
        if (locale !== undefined)          template.locale          = locale;
        if (brandProfileID !== undefined)  template.brandProfileID  = brandProfileID || null;
        // Only meaningful on a system default, and `templateWriteDenial` above already
        // restricts writes to a system-default row to Admin — so reaching here with
        // `template.isSystemDefault` true implies the caller is Admin.
        if (assignedOrganizationIDs !== undefined && template.isSystemDefault) {
            template.assignedOrganizationIDs = sanitizeAssignedOrgIds(assignedOrganizationIDs);
        }

        if (blockFields) {
            // The payslip block path returns no letterTypeID/bodyHtml (not applicable —
            // it needs neither), so only write them when present rather than clobbering
            // the existing values with `undefined`.
            if (blockFields.letterTypeID !== undefined) template.letterTypeID = blockFields.letterTypeID;
            if (blockFields.bodyHtml !== undefined)     template.bodyHtml     = blockFields.bodyHtml;
            template.authoringMode = blockFields.authoringMode;
            template.blocks        = blockFields.blocks;
            template.content       = blockFields.content;
        }

        template.version   = newVersion;
        template.updatedBy = req.HRid || undefined;

        const versionDoc = await snapshotVersion({
            templateID:    template._id,
            versionNumber: newVersion,
            content:       newContent,
            subject:       template.subject,
            status:        template.status,
            changedBy:     req.HRid || null,
            changeNote,
        });

        template.currentVersionRef = versionDoc._id;
        await template.save();

        logAction(req, 'UPDATE', 'Template', template._id, 'Template', oldData, template.toObject(),
            `Template updated: ${template.name} (v${newVersion})`);

        return res.status(200).json({
            success: true,
            message: 'Template updated successfully',
            data: template,
            type: 'UpdateTemplate',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// ─── PUBLISH ─────────────────────────────────────────────────────────────────

export const HandlePublishTemplate = async (req, res) => {
    try {
        const { templateID } = req.params;
        const template = await Template.findById(templateID);
        if (!template) return res.status(404).json({ success: false, message: 'Template not found' });
        if (template.status === 'archived') return res.status(400).json({ success: false, message: 'Archived templates cannot be published' });
        if (!template.content) return res.status(400).json({ success: false, message: 'Cannot publish an empty template' });

        const denial = await templateWriteDenial(req, template);
        if (denial) return res.status(403).json({ success: false, message: denial });

        const oldData = template.toObject();
        template.status    = 'published';
        template.updatedBy = req.HRid || undefined;
        await template.save();

        bustTemplateCache(String(template._id), template.version);

        logAction(req, 'UPDATE', 'Template', template._id, 'Template', oldData, template.toObject(),
            `Template published: ${template.name}`);

        return res.status(200).json({
            success: true,
            message: 'Template published successfully',
            data: template,
            type: 'PublishTemplate',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// ─── ARCHIVE ─────────────────────────────────────────────────────────────────

export const HandleArchiveTemplate = async (req, res) => {
    try {
        const { templateID } = req.params;
        const template = await Template.findById(templateID);
        if (!template) return res.status(404).json({ success: false, message: 'Template not found' });

        const denial = await templateWriteDenial(req, template);
        if (denial) return res.status(403).json({ success: false, message: denial });

        // A letter design (bound to a LetterType) has exactly one door — Letter Types →
        // Design — and Template Library no longer lists it. That is enforced client-side by
        // omission, not by the server, so a direct API call still reached this far and
        // archived a letter type's only design, after which issuing it fails with "no
        // published design exists" for a type that visibly has one in the builder. Same
        // defect the W1 audit closed "by construction" on the frontend; closing it here too.
        if (template.letterTypeID) {
            return res.status(403).json({
                success: false,
                message: 'This is a letter design, not a payslip/tax-slip template. Manage it from Letter Types → Design.',
            });
        }

        const oldData = template.toObject();
        template.status    = 'archived';
        template.updatedBy = req.HRid || undefined;
        await template.save();

        bustTemplateCache(String(template._id), template.version);

        logAction(req, 'UPDATE', 'Template', template._id, 'Template', oldData, template.toObject(),
            `Template archived: ${template.name}`);

        return res.status(200).json({
            success: true,
            message: 'Template archived successfully',
            data: template,
            type: 'ArchiveTemplate',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// ─── DELETE (hard delete) ─────────────────────────────────────────────────────

export const HandleDeleteTemplate = async (req, res) => {
    try {
        const { templateID } = req.params;
        const template = await Template.findById(templateID);
        if (!template) return res.status(404).json({ success: false, message: 'Template not found' });

        const denial = await templateWriteDenial(req, template);
        if (denial) return res.status(403).json({ success: false, message: denial });

        // See the matching guard in HandleArchiveTemplate — a letter design must not be
        // hard-deleted through this route, which Template Library no longer surfaces but
        // whose API a direct call can still reach.
        if (template.letterTypeID) {
            return res.status(403).json({
                success: false,
                message: 'This is a letter design, not a payslip/tax-slip template. Manage it from Letter Types → Design.',
            });
        }

        const oldData = template.toObject();

        bustTemplateCache(String(template._id), template.version);
        await Template.findByIdAndDelete(templateID);

        logAction(req, 'DELETE', 'Template', templateID, 'Template', oldData, null,
            `Template permanently deleted: ${oldData.name}`);

        return res.status(200).json({
            success: true,
            message: 'Template deleted successfully',
            type: 'DeleteTemplate',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// ─── VERSION HISTORY ──────────────────────────────────────────────────────────

export const HandleGetVersionHistory = async (req, res) => {
    try {
        const { templateID } = req.params;

        // Was the one handler in this file with no scope check at all — any authenticated
        // HR/Owner/permitted-Employee could read another tenant's letter/payslip template
        // content and every revision's editor name+email by guessing a templateID.
        const template = await Template.findById(templateID).select('organizationID isSystemDefault').lean();
        if (!template) return res.status(404).json({ success: false, message: 'Template not found' });
        const readDenial = await templateReadDenial(req, template);
        if (readDenial) return res.status(403).json({ success: false, message: readDenial });

        const versions = await getVersionHistory(templateID);
        return res.status(200).json({
            success: true,
            message: 'Version history fetched',
            data: versions,
            type: 'VersionHistory',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};

// ─── ROLLBACK ─────────────────────────────────────────────────────────────────

export const HandleRollbackTemplate = async (req, res) => {
    try {
        const { templateID, versionNumber } = req.params;

        // Rollback rewrites content in place, so it needs the same scope check as update.
        const existing = await Template.findById(templateID).select('organizationID isSystemDefault').lean();
        if (!existing) return res.status(404).json({ success: false, message: 'Template not found' });
        const denial = await templateWriteDenial(req, existing);
        if (denial) return res.status(403).json({ success: false, message: denial });

        const { template, newVersion } = await rollbackToVersion(
            templateID,
            Number(versionNumber),
            req.HRid || null,
        );

        logAction(req, 'UPDATE', 'Template', template._id, 'Template', {}, template.toObject(),
            `Template rolled back to v${versionNumber}: ${template.name}`);

        return res.status(200).json({
            success: true,
            message: `Template rolled back to version ${versionNumber}`,
            data: { template, newVersion },
            type: 'RollbackTemplate',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message || 'Internal server error' });
    }
};

// ─── VARIABLE REGISTRY ────────────────────────────────────────────────────────

export const HandleGetVariableRegistry = async (req, res) => {
    try {
        // Letter-agnostic callers (the Payslip template editor) still get the static
        // catalogue only. A letter builder passes its letterTypeID so the picker also
        // offers THAT type's own prompt fields — otherwise a client-specific field like
        // "Bonus" or "Arrears from" has no way into the click-to-insert list at all, and
        // whoever writes the body still has to be told the exact {{key}} by a developer.
        const { letterTypeID } = req.query;
        const letterType = letterTypeID
            ? await LetterType.findById(letterTypeID).select('promptFields').lean()
            : null;
        const { flat, grouped } = letterType
            ? getRegistryForLetterType(letterType)
            : { flat: TEMPLATE_VARIABLE_REGISTRY, grouped: getRegistryByGroup() };

        return res.status(200).json({
            success: true,
            message: 'Variable registry fetched',
            data: { flat, grouped },
            type: 'VariableRegistry',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};
