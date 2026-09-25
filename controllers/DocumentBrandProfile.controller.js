/**
 * DocumentBrandProfile.controller.js
 *
 * CRUD for the letterhead (header / footer / watermark / page setup / address block)
 * that every letter and document inherits. See models/DocumentBrandProfile.model.js
 * and Docs/LETTER_TEMPLATE_ENGINE_PLAN.md §4.2.
 *
 * Policy, mirroring LetterType.controller.js:
 *   - System defaults (`isSystemDefault: true`, organizationID null) are SHARED across
 *     tenants and are therefore read-only to them. A write returns 400 with
 *     `requiresClone: true`; use POST /clone/:profileID to copy one into your org.
 *   - `isDefault: true` is enforced one-per-org, and the org must always have EXACTLY one
 *     default. `enforceSingleDefault` is therefore written to be self-healing and
 *     order-independent: it picks a single winner and unsets everything else in one
 *     updateMany, so two concurrent creates that both believed they were "the first"
 *     converge on one default instead of cancelling each other out to zero. (The earlier
 *     comment here claimed there was no read-then-write; there was — the create path read
 *     `countDocuments` and then wrote, which races.)
 *   - A profile still referenced by Organization.letterConfig.defaultBrandProfileId, by
 *     any Template.brandProfileID, or by any IssuedLetter.brandProfileID cannot be
 *     deleted (409 + counts) — the composer would then have no letterhead to wrap the
 *     body in, and a re-render of an already-issued letter would silently come out
 *     letterhead-less.
 *   - Updates use whitelisted dot-notation $set, so saving one tab of the settings form
 *     never clobbers the sub-documents belonging to the other tabs.
 */

import mongoose from 'mongoose';
import {
    DocumentBrandProfile,
    PAGE_SIZES,
    FONT_FAMILIES,
    HEADER_MODES,
    FOOTER_MODES,
    LOGO_SOURCES,
    ALIGNMENTS,
    LINE2_LAYOUTS,
} from '../models/DocumentBrandProfile.model.js';
import { Organization } from '../models/Organization.model.js';
import { Template } from '../models/Template.model.js';
import { IssuedLetter } from '../models/IssuedLetter.model.js';
import { guardOrgScope } from '../utils/orgScopeGuard.js';
import { fetchDescendantOrganizationIds } from '../utils/hierarchy.js';
import { logAction } from '../utils/logger.js';
import { composeLetterHtml } from '../services/LetterComposer.service.js';
import { renderTemplate } from '../services/TemplateEngine.service.js';
import { buildPreviewContext } from '../services/VariableResolver.service.js';
import { renderLetterHtmlToPdf } from '../services/LetterPdf.service.js';

import { str, parseBool, isPlainObject, numInRange, isHexColor } from '../utils/requestCoerce.js';
// ─── Helpers ──────────────────────────────────────────────────────────────────

const resolveOrgId = (req) =>
    req.query.organizationID || req.body.organizationID || req.ORGID || req.AdminOrgId || null;

const currentUserId = (req) => req.userId || req.HRid || req.AdminId || req.EMid || null;

const isSuperAdmin = (req) => !!req.AdminId && !req.ORGID;

const isValidId = (id) => mongoose.Types.ObjectId.isValid(id);

const bad = (res, message, extra = {}) => res.status(400).json({ success: false, message, ...extra });

/** Parse a section boolean or report the offending path. Returns { error } or { value }. */
const sectionBool = (v, pathName) => {
    const b = parseBool(v);
    return b === undefined ? { error: `${pathName} must be true or false` } : { value: b };
};

// Accepts '' (meaning "unset / inherit") or a 3- or 6-digit hex colour.
const isHexColorOrEmpty = (v) => v === '' || isHexColor(v);

/**
 * Build the whitelisted dot-notation $set for the nested brand sections.
 * `prefix` lets the same routine serve both create (flat objects) and update.
 * Returns { error } or { value: { 'header.mode': ..., ... } }.
 */
const buildSectionUpdate = (body) => {
    const set = {};

    // ── header ────────────────────────────────────────────────────────────────
    if (body.header !== undefined) {
        const h = body.header;
        if (!isPlainObject(h)) return { error: 'header must be an object' };
        if (h.mode !== undefined) {
            if (!HEADER_MODES.includes(h.mode)) return { error: `header.mode must be one of: ${HEADER_MODES.join(', ')}` };
            set['header.mode'] = h.mode;
        }
        if (h.logoSource !== undefined) {
            if (!LOGO_SOURCES.includes(h.logoSource)) return { error: `header.logoSource must be one of: ${LOGO_SOURCES.join(', ')}` };
            set['header.logoSource'] = h.logoSource;
        }
        if (h.logoDataUri !== undefined) set['header.logoDataUri'] = str(h.logoDataUri);
        if (h.alignment !== undefined) {
            if (!ALIGNMENTS.includes(h.alignment)) return { error: `header.alignment must be one of: ${ALIGNMENTS.join(', ')}` };
            set['header.alignment'] = h.alignment;
        }
        if (h.heightMm !== undefined) {
            const v = numInRange(h.heightMm, 5, 60);
            if (v === null) return { error: 'header.heightMm must be between 5 and 60' };
            set['header.heightMm'] = v;
        }
        if (h.text !== undefined) {
            const t = h.text;
            if (!isPlainObject(t)) return { error: 'header.text must be an object' };
            if (t.useOrgName !== undefined) {
                const b = sectionBool(t.useOrgName, 'header.text.useOrgName');
                if (b.error) return b;
                set['header.text.useOrgName'] = b.value;
            }
            if (t.line1 !== undefined) set['header.text.line1'] = str(t.line1);
            if (t.useOrgIdentifiers !== undefined) {
                const b = sectionBool(t.useOrgIdentifiers, 'header.text.useOrgIdentifiers');
                if (b.error) return b;
                set['header.text.useOrgIdentifiers'] = b.value;
            }
            if (t.line2Layout !== undefined) {
                if (!LINE2_LAYOUTS.includes(t.line2Layout)) return { error: `header.text.line2Layout must be one of: ${LINE2_LAYOUTS.join(', ')}` };
                set['header.text.line2Layout'] = t.line2Layout;
            }
            if (t.line2Left !== undefined) set['header.text.line2Left'] = str(t.line2Left);
            if (t.line2Right !== undefined) set['header.text.line2Right'] = str(t.line2Right);
            if (t.color !== undefined) {
                if (!isHexColorOrEmpty(t.color)) return { error: 'header.text.color must be a hex colour (e.g. #cc0000)' };
                set['header.text.color'] = t.color || '#111111';
            }
            if (t.bold !== undefined) {
                const b = sectionBool(t.bold, 'header.text.bold');
                if (b.error) return b;
                set['header.text.bold'] = b.value;
            }
            if (t.fontSizePt !== undefined) {
                const v = numInRange(t.fontSizePt, 8, 40);
                if (v === null) return { error: 'header.text.fontSizePt must be between 8 and 40' };
                set['header.text.fontSizePt'] = v;
            }
        }
        if (h.html !== undefined) set['header.html'] = str(h.html);
        if (h.showRule !== undefined) {
            const b = sectionBool(h.showRule, 'header.showRule');
            if (b.error) return b;
            set['header.showRule'] = b.value;
        }
    }

    // ── footer ────────────────────────────────────────────────────────────────
    if (body.footer !== undefined) {
        const f = body.footer;
        if (!isPlainObject(f)) return { error: 'footer must be an object' };
        if (f.mode !== undefined) {
            if (!FOOTER_MODES.includes(f.mode)) return { error: `footer.mode must be one of: ${FOOTER_MODES.join(', ')}` };
            set['footer.mode'] = f.mode;
        }
        if (f.html !== undefined) set['footer.html'] = str(f.html);
        if (f.showPageNumbers !== undefined) {
            const b = sectionBool(f.showPageNumbers, 'footer.showPageNumbers');
            if (b.error) return b;
            set['footer.showPageNumbers'] = b.value;
        }
        if (f.alignment !== undefined) {
            if (!ALIGNMENTS.includes(f.alignment)) return { error: `footer.alignment must be one of: ${ALIGNMENTS.join(', ')}` };
            set['footer.alignment'] = f.alignment;
        }
        if (f.backgroundColor !== undefined) {
            if (!isHexColorOrEmpty(f.backgroundColor)) return { error: 'footer.backgroundColor must be a hex colour (e.g. #2b2b2b) or empty' };
            set['footer.backgroundColor'] = f.backgroundColor;
        }
        if (f.textColor !== undefined) {
            if (!isHexColorOrEmpty(f.textColor)) return { error: 'footer.textColor must be a hex colour (e.g. #cc0000) or empty' };
            set['footer.textColor'] = f.textColor;
        }
        if (f.bold !== undefined) {
            const b = sectionBool(f.bold, 'footer.bold');
            if (b.error) return b;
            set['footer.bold'] = b.value;
        }
    }

    // ── watermark ─────────────────────────────────────────────────────────────
    if (body.watermark !== undefined) {
        const w = body.watermark;
        if (!isPlainObject(w)) return { error: 'watermark must be an object' };
        if (w.enabled !== undefined) {
            const b = sectionBool(w.enabled, 'watermark.enabled');
            if (b.error) return b;
            set['watermark.enabled'] = b.value;
        }
        if (w.text !== undefined) set['watermark.text'] = str(w.text);
        if (w.imageDataUri !== undefined) set['watermark.imageDataUri'] = str(w.imageDataUri);
        if (w.opacity !== undefined) {
            const v = numInRange(w.opacity, 0.01, 1);
            if (v === null) return { error: 'watermark.opacity must be between 0.01 and 1' };
            set['watermark.opacity'] = v;
        }
        if (w.fullPage !== undefined) {
            const b = sectionBool(w.fullPage, 'watermark.fullPage');
            if (b.error) return b;
            set['watermark.fullPage'] = b.value;
        }
    }

    // ── page ──────────────────────────────────────────────────────────────────
    if (body.page !== undefined) {
        const p = body.page;
        if (!isPlainObject(p)) return { error: 'page must be an object' };
        if (p.size !== undefined) {
            if (!PAGE_SIZES.includes(p.size)) return { error: `page.size must be one of: ${PAGE_SIZES.join(', ')}` };
            set['page.size'] = p.size;
        }
        if (p.marginsMm !== undefined) {
            const m = p.marginsMm;
            if (!isPlainObject(m)) return { error: 'page.marginsMm must be an object' };
            for (const side of ['top', 'right', 'bottom', 'left']) {
                if (m[side] === undefined) continue;
                const v = numInRange(m[side], 0, 60);
                if (v === null) return { error: `page.marginsMm.${side} must be between 0 and 60` };
                set[`page.marginsMm.${side}`] = v;
            }
        }
        if (p.fontFamily !== undefined) {
            // Validated against the catalog, the same way page.size is. It used to accept
            // any string, so a typo ('Ariel, sans-serif') saved cleanly and then silently
            // fell back to the browser default on every letter — no error, nothing to
            // notice. '' is allowed and means "use the app default".
            const font = str(p.fontFamily).trim();
            if (font && !FONT_FAMILIES.some(f => f.value === font)) {
                return { error: `page.fontFamily must be one of the available fonts: ${FONT_FAMILIES.map(f => f.label).join(', ')}` };
            }
            set['page.fontFamily'] = font;
        }
        if (p.fontSizePt !== undefined) {
            const v = numInRange(p.fontSizePt, 6, 24);
            if (v === null) return { error: 'page.fontSizePt must be between 6 and 24' };
            set['page.fontSizePt'] = v;
        }
        if (p.lineHeight !== undefined) {
            const v = numInRange(p.lineHeight, 1, 3);
            if (v === null) return { error: 'page.lineHeight must be between 1 and 3' };
            set['page.lineHeight'] = v;
        }
    }

    // ── addressBlock ──────────────────────────────────────────────────────────
    if (body.addressBlock !== undefined) {
        const a = body.addressBlock;
        if (!isPlainObject(a)) return { error: 'addressBlock must be an object' };
        if (a.useOrgAddress !== undefined) {
            const b = sectionBool(a.useOrgAddress, 'addressBlock.useOrgAddress');
            if (b.error) return b;
            set['addressBlock.useOrgAddress'] = b.value;
        }
        if (a.overrideHtml !== undefined) set['addressBlock.overrideHtml'] = str(a.overrideHtml);
        for (const flag of ['showGst', 'showCin', 'showPan', 'showPhone', 'showEmail', 'showWebsite']) {
            if (a[flag] === undefined) continue;
            const b = sectionBool(a[flag], `addressBlock.${flag}`);
            if (b.error) return b;
            set[`addressBlock.${flag}`] = b.value;
        }
        if (a.alignment !== undefined) {
            if (!ALIGNMENTS.includes(a.alignment)) return { error: `addressBlock.alignment must be one of: ${ALIGNMENTS.join(', ')}` };
            set['addressBlock.alignment'] = a.alignment;
        }
        if (a.backgroundColor !== undefined) {
            if (!isHexColorOrEmpty(a.backgroundColor)) return { error: 'addressBlock.backgroundColor must be a hex colour (e.g. #2b2b2b) or empty' };
            set['addressBlock.backgroundColor'] = a.backgroundColor;
        }
        if (a.textColor !== undefined) {
            if (!isHexColorOrEmpty(a.textColor)) return { error: 'addressBlock.textColor must be a hex colour (e.g. #cc0000) or empty' };
            set['addressBlock.textColor'] = a.textColor;
        }
        if (a.bold !== undefined) {
            const b = sectionBool(a.bold, 'addressBlock.bold');
            if (b.error) return b;
            set['addressBlock.bold'] = b.value;
        }
    }

    return { value: set };
};

/** Turn a dot-notation set into a nested object (used at CREATE time). */
const nestDotted = (dotted) => {
    const out = {};
    for (const [path, val] of Object.entries(dotted)) {
        const parts = path.split('.');
        let cur = out;
        for (let i = 0; i < parts.length - 1; i++) {
            cur[parts[i]] = cur[parts[i]] || {};
            cur = cur[parts[i]];
        }
        cur[parts[parts.length - 1]] = val;
    }
    return out;
};

const systemDefaultBlock = (res, doc, verb) =>
    res.status(400).json({
        success: false,
        message: `"${doc.name}" is a system default brand profile and cannot be ${verb} directly. Clone it to your organization first, then edit your copy.`,
        requiresClone: true,
        data: { profileID: doc._id, name: doc.name },
    });

/**
 * Converge the org on EXACTLY ONE default, deterministically.
 *
 * Runs after the target row is written. `preferredID` is the row the caller intends to
 * win; if it is missing or is not (or no longer) a default, we fall back to the oldest
 * flagged sibling. Then everything else is unset in a single `updateMany`.
 *
 * WHY NOT just "unset every sibling of preferredID": that is what this used to do, and it
 * is not safe under concurrency. Two creates racing on an empty org both read
 * `countDocuments() === 0`, both write `isDefault: true`, then each unsets the other and
 * the org ends up with ZERO defaults. Re-deriving the winner from what is actually in the
 * collection makes the end state independent of which call lands last.
 */
const enforceSingleDefault = async (orgId, preferredID) => {
    if (!orgId) return;
    const flagged = await DocumentBrandProfile
        .find({ organizationID: orgId, isDefault: true })
        .sort({ createdAt: 1 }).select('_id').lean();

    let winner = preferredID
        && flagged.some((r) => String(r._id) === String(preferredID))
        ? preferredID
        : flagged[0]?._id;

    // Nothing is flagged (the race above, or a stale row): re-assert the preferred row.
    if (!winner && preferredID) {
        await DocumentBrandProfile.updateOne({ _id: preferredID }, { $set: { isDefault: true } });
        winner = preferredID;
    }
    if (!winner) return;

    await DocumentBrandProfile.updateMany(
        { organizationID: orgId, _id: { $ne: winner }, isDefault: true },
        { $set: { isDefault: false } }
    );
};

/**
 * Who still points at this profile? Blocks deletion / deactivation.
 * IssuedLetter.brandProfileID counts too: without it a letterhead could be deleted out
 * from under already-issued letters, and re-rendering one would silently produce a
 * letterhead-less document — no error, just a blank page top.
 */
const countReferences = async (profileID) => {
    const [orgRefs, templateRefs, issuedRefs] = await Promise.all([
        Organization.countDocuments({ 'letterConfig.defaultBrandProfileId': profileID }),
        Template.countDocuments({ brandProfileID: profileID }),
        IssuedLetter.countDocuments({ brandProfileID: profileID }),
    ]);
    return { orgRefs, templateRefs, issuedRefs, total: orgRefs + templateRefs + issuedRefs };
};

/** The "still in use" clause shared by the delete and deactivate 409s. */
const describeRefs = (r) =>
    `${r.orgRefs} organization default${r.orgRefs === 1 ? '' : 's'}, `
    + `${r.templateRefs} template${r.templateRefs === 1 ? '' : 's'}, `
    + `${r.issuedRefs} issued letter${r.issuedRefs === 1 ? '' : 's'}`;

// ─── LIST ─────────────────────────────────────────────────────────────────────
/**
 * GET /api/v1/brand-profile/all
 * Returns the org's own profiles plus the shared system defaults (which the org can clone).
 *
 * `includeChildren=true` ALSO returns every descendant company's letterheads. Without it,
 * selecting the group showed only the group's own — which reads as "the group has no
 * subsidiaries with letterheads", when in fact each of them has one. A group Owner asking
 * "what does each of my companies send on?" had to switch the picker six times and hold the
 * answer in their head. Each row is annotated with `organizationName`, so the UI can say
 * whose letterhead it is instead of showing six cards that look alike.
 *
 * Query: ?organizationID= &includeChildren=true &active=true|false &search=
 */
export const HandleAllBrandProfiles = async (req, res) => {
    try {
        const orgId = resolveOrgId(req);
        if (!orgId && !isSuperAdmin(req)) return bad(res, 'Organization ID is required');
        if (orgId && !(await guardOrgScope(req, res, orgId))) return;

        const filter = {};
        if (req.query.active !== undefined && req.query.active !== '') {
            filter.active = req.query.active === 'true' || req.query.active === true;
        }
        if (req.query.search) {
            const rx = new RegExp(String(req.query.search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
            filter.$or = [{ name: rx }, { description: rx }];
        }

        // The set of companies whose letterheads to return: just this one, or this one plus
        // every descendant. Descendants come from the shared hierarchy walk, so this cannot
        // disagree with the rest of the app about who is inside a group.
        const wantsChildren = req.query.includeChildren === 'true' || req.query.includeChildren === true;
        let scopeIds = orgId ? [orgId] : [];
        if (orgId && wantsChildren) {
            scopeIds = [orgId, ...(await fetchDescendantOrganizationIds(orgId))];
        }

        const [orgRows, systemRows] = await Promise.all([
            scopeIds.length
                ? DocumentBrandProfile.find({ ...filter, organizationID: { $in: scopeIds } }).lean()
                : Promise.resolve([]),
            DocumentBrandProfile.find({ ...filter, isSystemDefault: true, organizationID: null }).lean(),
        ]);

        // Which company each row belongs to, and which one it is that company's DEFAULT for.
        // Both are needed to render a group view honestly: a letterhead can be one company's
        // default and simply exist for another.
        const ownerIds = [...new Set(orgRows.map(r => String(r.organizationID)))];
        const owners = ownerIds.length
            ? await Organization.find({ _id: { $in: ownerIds } })
                .select('name letterConfig.defaultBrandProfileId').lean()
            : [];
        const ownerById = new Map(owners.map(o => [String(o._id), o]));

        const data = [
            ...orgRows.map((r) => {
                const owner = ownerById.get(String(r.organizationID));
                return {
                    ...r,
                    source: 'organization',
                    organizationName: owner?.name || '',
                    // `isDefault` is the row's own flag; this says whether the OWNING company
                    // actually points at it, which is the thing that decides what prints.
                    isCompanyDefault: String(owner?.letterConfig?.defaultBrandProfileId || '') === String(r._id),
                    isOwnOrg: String(r.organizationID) === String(orgId),
                };
            }),
            ...systemRows.map((r) => ({ ...r, source: 'system', organizationName: '', isOwnOrg: false })),
        ].sort((a, b) =>
            String(a.organizationName).localeCompare(String(b.organizationName))
            || Number(b.isDefault) - Number(a.isDefault)
            || String(a.name).localeCompare(String(b.name)));

        return res.status(200).json({
            success: true,
            message: 'Brand profiles fetched successfully',
            data,
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── GET ONE ──────────────────────────────────────────────────────────────────
export const HandleGetBrandProfile = async (req, res) => {
    try {
        const { profileID } = req.params;
        if (!isValidId(profileID)) return bad(res, 'Invalid brand profile ID');

        const doc = await DocumentBrandProfile.findById(profileID).lean();
        if (!doc) return res.status(404).json({ success: false, message: 'Brand profile not found' });

        if (!doc.isSystemDefault && !(await guardOrgScope(req, res, doc.organizationID))) return;

        return res.status(200).json({
            success: true,
            message: 'Brand profile fetched successfully',
            data: { ...doc, source: doc.isSystemDefault ? 'system' : 'organization' },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── CREATE ───────────────────────────────────────────────────────────────────
export const HandleCreateBrandProfile = async (req, res) => {
    try {
        const body = req.body || {};
        const wantsSystem = body.isSystemDefault === true || body.isSystemDefault === 'true';

        if (wantsSystem && !isSuperAdmin(req)) {
            return res.status(403).json({
                success: false,
                message: 'Only a DigitalBrandAI super-admin can create a system-default brand profile.',
            });
        }

        const orgId = wantsSystem ? null : resolveOrgId(req);
        if (!wantsSystem) {
            if (!orgId) return bad(res, 'Organization ID is required');
            if (!(await guardOrgScope(req, res, orgId))) return;
        }

        const name = str(body.name).trim();
        if (!name) return bad(res, 'name is required');

        const duplicate = await DocumentBrandProfile.findOne({ organizationID: orgId, name }).select('_id').lean();
        if (duplicate) return bad(res, `A brand profile named "${name}" already exists in this organization`);

        const sections = buildSectionUpdate(body);
        if (sections.error) return bad(res, sections.error);

        const activeFlag = body.active === undefined ? true : parseBool(body.active);
        if (activeFlag === undefined) return bad(res, 'active must be true or false');

        const requestedDefault = body.isDefault === undefined ? undefined : parseBool(body.isDefault);
        if (body.isDefault !== undefined && requestedDefault === undefined) {
            return bad(res, 'isDefault must be true or false');
        }

        // The first profile an org creates is ALWAYS its default, even if the caller
        // explicitly said `isDefault: false` — honouring that would leave the org with
        // zero defaults and every letter would render with no letterhead. Nothing else
        // exists to fall back on, so there is no meaningful "false" here.
        const existingCount = orgId ? await DocumentBrandProfile.countDocuments({ organizationID: orgId }) : 0;
        const isFirstForOrg = !!orgId && existingCount === 0;
        const isDefault = isFirstForOrg ? true : (requestedDefault ?? false);

        const created = await DocumentBrandProfile.create({
            name,
            description: str(body.description),
            organizationID: orgId,
            isSystemDefault: wantsSystem,
            isDefault,
            ...nestDotted(sections.value),
            active: activeFlag,
            createdBy: currentUserId(req),
            updatedBy: currentUserId(req),
        });

        // Always reconcile when this org gained a default — `enforceSingleDefault` now
        // re-derives the winner from the collection, which is what makes two concurrent
        // "first profile" creates settle on one default instead of zero.
        if (isDefault && orgId) await enforceSingleDefault(orgId, created._id);

        logAction(req, 'CREATE', 'DocumentBrandProfile', created._id, 'DocumentBrandProfile', null,
            created.toObject(), `Brand profile created: ${created.name}`);

        return res.status(201).json({
            success: true,
            message: 'Brand profile created successfully',
            data: created,
        });
    } catch (error) {
        if (error?.code === 11000) return bad(res, 'A brand profile with this name already exists in this organization');
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── UPDATE ───────────────────────────────────────────────────────────────────
export const HandleUpdateBrandProfile = async (req, res) => {
    try {
        const { profileID } = req.params;
        if (!isValidId(profileID)) return bad(res, 'Invalid brand profile ID');

        const doc = await DocumentBrandProfile.findById(profileID).lean();
        if (!doc) return res.status(404).json({ success: false, message: 'Brand profile not found' });

        if (doc.isSystemDefault && !isSuperAdmin(req)) return systemDefaultBlock(res, doc, 'edited');
        if (!doc.isSystemDefault && !(await guardOrgScope(req, res, doc.organizationID))) return;

        const body = req.body || {};
        const update = {};

        if (body.name !== undefined) {
            // `String(null).trim()` is "null" — truthy — so `{name: null}` used to slip
            // past this check and rename the letterhead to the word "null".
            const name = str(body.name).trim();
            if (!name) return bad(res, 'name cannot be empty');
            if (name !== doc.name) {
                const clash = await DocumentBrandProfile.findOne({
                    organizationID: doc.organizationID, name, _id: { $ne: doc._id },
                }).select('_id').lean();
                if (clash) return bad(res, `A brand profile named "${name}" already exists in this organization`);
            }
            update.name = name;
        }
        if (body.description !== undefined) update.description = str(body.description);

        const sections = buildSectionUpdate(body);
        if (sections.error) return bad(res, sections.error);
        Object.assign(update, sections.value);

        // Deactivating / un-defaulting the profile the org actually depends on would leave
        // letters with no letterhead — same referential guard as delete.
        let nextActive;
        if (body.active !== undefined) {
            // Strict parse: `!!"false"` was `true`, so a form-encoded deactivate silently
            // became an activate and never reached the guard below.
            nextActive = parseBool(body.active);
            if (nextActive === undefined) return bad(res, 'active must be true or false');
            if (doc.active && !nextActive) {
                const refs = await countReferences(doc._id);
                if (refs.total > 0) {
                    return res.status(409).json({
                        success: false,
                        message: `Cannot deactivate "${doc.name}" — it is still in use (${describeRefs(refs)}).`,
                        data: refs,
                    });
                }
            }
            update.active = nextActive;
        }

        let clearedSiblings = false;
        if (body.isDefault !== undefined) {
            const nextDefault = parseBool(body.isDefault);
            if (nextDefault === undefined) return bad(res, 'isDefault must be true or false');
            if (!nextDefault && doc.isDefault) {
                // Refuse to leave the org with no default — flip another profile instead.
                return bad(res, 'Cannot un-set the default brand profile directly. Mark another profile as default instead.');
            }
            if (nextDefault) {
                // Same rule as PATCH /:profileID/default, which already enforced it: an
                // inactive letterhead as the org default means every letter renders from a
                // profile the UI considers switched off. Covers the single-body case
                // `{isDefault: true, active: false}` too — `nextActive` wins when present.
                const willBeActive = nextActive === undefined ? doc.active : nextActive;
                if (!willBeActive) return bad(res, 'An inactive brand profile cannot be made the default');
            }
            update.isDefault = nextDefault;
            clearedSiblings = nextDefault;
        }

        if (!Object.keys(update).length) return bad(res, 'No fields to update');

        update.updatedBy = currentUserId(req);

        const updated = await DocumentBrandProfile.findByIdAndUpdate(
            profileID,
            { $set: update },
            { new: true, runValidators: true }
        ).lean();

        // One pass, after the write, excluding this row by _id.
        if (clearedSiblings && doc.organizationID) await enforceSingleDefault(doc.organizationID, profileID);

        logAction(req, 'UPDATE', 'DocumentBrandProfile', profileID, 'DocumentBrandProfile', doc, update,
            `Brand profile updated: ${updated.name}`);

        return res.status(200).json({
            success: true,
            message: 'Brand profile updated successfully',
            data: updated,
        });
    } catch (error) {
        if (error?.code === 11000) return bad(res, 'A brand profile with this name already exists in this organization');
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── SET DEFAULT ──────────────────────────────────────────────────────────────
/**
 * PATCH /api/v1/brand-profile/:profileID/default
 * Convenience endpoint for the "Make default" row action — same single-pass semantics.
 */
export const HandleSetDefaultBrandProfile = async (req, res) => {
    try {
        const { profileID } = req.params;
        if (!isValidId(profileID)) return bad(res, 'Invalid brand profile ID');

        const doc = await DocumentBrandProfile.findById(profileID).lean();
        if (!doc) return res.status(404).json({ success: false, message: 'Brand profile not found' });

        if (doc.isSystemDefault) {
            return systemDefaultBlock(res, doc, 'set as your organization default');
        }
        if (!(await guardOrgScope(req, res, doc.organizationID))) return;
        if (!doc.active) return bad(res, 'An inactive brand profile cannot be made the default');

        await DocumentBrandProfile.findByIdAndUpdate(profileID, {
            $set: { isDefault: true, updatedBy: currentUserId(req) },
        });
        await enforceSingleDefault(doc.organizationID, profileID);

        logAction(req, 'UPDATE', 'DocumentBrandProfile', profileID, 'DocumentBrandProfile',
            { isDefault: doc.isDefault }, { isDefault: true }, `Brand profile set as default: ${doc.name}`);

        return res.status(200).json({
            success: true,
            message: `"${doc.name}" is now the default brand profile`,
            data: { _id: profileID },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── CLONE ────────────────────────────────────────────────────────────────────
/**
 * POST /api/v1/brand-profile/clone/:profileID
 * The sanctioned way to "edit" a system default: copy it into the caller's org.
 */
export const HandleCloneBrandProfile = async (req, res) => {
    try {
        const { profileID } = req.params;
        if (!isValidId(profileID)) return bad(res, 'Invalid brand profile ID');

        const source = await DocumentBrandProfile.findById(profileID).lean();
        if (!source) return res.status(404).json({ success: false, message: 'Brand profile not found' });
        if (!source.isSystemDefault && !(await guardOrgScope(req, res, source.organizationID))) return;

        const orgId = resolveOrgId(req);
        if (!orgId) return bad(res, 'Organization ID is required');
        if (!(await guardOrgScope(req, res, orgId))) return;

        // A name the CALLER typed is a decision, not a suggestion — if it collides we say
        // so (409) instead of quietly saving something else and letting them discover the
        // rename later. Only the auto-derived "<source> (Copy)" gets suffixed, because
        // there nobody chose anything and cloning is a one-click action in the UI.
        const requestedName = str(req.body?.name).trim();
        if (req.body?.name !== undefined && !requestedName) {
            return bad(res, 'name cannot be empty');
        }

        let name;
        if (requestedName) {
            name = requestedName;
            if (await DocumentBrandProfile.exists({ organizationID: orgId, name })) {
                return res.status(409).json({
                    success: false,
                    message: `A brand profile named "${name}" already exists in this organization. Choose a different name.`,
                    data: { name },
                });
            }
        } else {
            name = `${source.name} (Copy)`;
            for (let i = 2; await DocumentBrandProfile.exists({ organizationID: orgId, name }); i++) {
                name = `${source.name} (Copy ${i})`;
            }
        }

        const existingCount = await DocumentBrandProfile.countDocuments({ organizationID: orgId });

        const clone = await DocumentBrandProfile.create({
            name,
            description: source.description || '',
            organizationID: orgId,
            isSystemDefault: false,
            isDefault: existingCount === 0,
            header: source.header,
            footer: source.footer,
            watermark: source.watermark,
            page: source.page,
            addressBlock: source.addressBlock,
            active: true,
            createdBy: currentUserId(req),
            updatedBy: currentUserId(req),
        });

        if (clone.isDefault) await enforceSingleDefault(orgId, clone._id);

        logAction(req, 'CREATE', 'DocumentBrandProfile', clone._id, 'DocumentBrandProfile', null,
            clone.toObject(), `Brand profile cloned: ${clone.name}`);

        return res.status(201).json({
            success: true,
            message: 'Brand profile cloned to your organization',
            data: clone,
        });
    } catch (error) {
        if (error?.code === 11000) return bad(res, 'A brand profile with this name already exists in this organization');
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── DELETE ───────────────────────────────────────────────────────────────────
export const HandleDeleteBrandProfile = async (req, res) => {
    try {
        const { profileID } = req.params;
        if (!isValidId(profileID)) return bad(res, 'Invalid brand profile ID');

        const doc = await DocumentBrandProfile.findById(profileID).lean();
        if (!doc) return res.status(404).json({ success: false, message: 'Brand profile not found' });

        if (doc.isSystemDefault && !isSuperAdmin(req)) return systemDefaultBlock(res, doc, 'deleted');
        if (!doc.isSystemDefault && !(await guardOrgScope(req, res, doc.organizationID))) return;

        const refs = await countReferences(doc._id);
        if (refs.total > 0) {
            return res.status(409).json({
                success: false,
                message: `Cannot delete "${doc.name}" — it is still in use (${describeRefs(refs)}). Point them at another profile first.`,
                data: refs,
            });
        }

        // Never leave an org with zero profiles / no default.
        if (doc.organizationID) {
            const siblings = await DocumentBrandProfile.countDocuments({
                organizationID: doc.organizationID, _id: { $ne: doc._id },
            });
            if (siblings === 0) {
                return res.status(409).json({
                    success: false,
                    message: `Cannot delete "${doc.name}" — it is the only brand profile in this organization. Create a replacement first.`,
                    data: { ...refs, remainingProfiles: 0 },
                });
            }
        }

        await DocumentBrandProfile.findByIdAndDelete(profileID);

        // If the deleted row was the default, promote a replacement. Prefer the oldest
        // ACTIVE sibling, but fall back to the oldest sibling of any state: the guard above
        // proves at least one exists, and "no default at all" is strictly worse than "the
        // default is currently inactive" — the latter is visible and fixable in the UI, the
        // former makes every letter render with no letterhead and no explanation.
        let promoted = null;
        if (doc.isDefault && doc.organizationID) {
            const next = await DocumentBrandProfile.findOne({ organizationID: doc.organizationID, active: true })
                .sort({ createdAt: 1 }).select('_id name active').lean()
                || await DocumentBrandProfile.findOne({ organizationID: doc.organizationID })
                    .sort({ createdAt: 1 }).select('_id name active').lean();
            if (next) {
                await DocumentBrandProfile.updateOne({ _id: next._id }, { $set: { isDefault: true } });
                await enforceSingleDefault(doc.organizationID, next._id);
                promoted = { _id: next._id, name: next.name, active: !!next.active };
            }
        }

        logAction(req, 'DELETE', 'DocumentBrandProfile', profileID, 'DocumentBrandProfile', doc, null,
            `Brand profile deleted: ${doc.name}`);

        return res.status(200).json({
            success: true,
            message: promoted && !promoted.active
                ? `Brand profile deleted. "${promoted.name}" is now the default — note that it is currently inactive.`
                : 'Brand profile deleted successfully',
            data: { _id: profileID, promotedDefault: promoted },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── PREVIEW ──────────────────────────────────────────────────────────────────
/**
 * GET /api/v1/brand-profile/:profileID/preview?organizationID=
 *
 * WHAT THIS LETTERHEAD ACTUALLY PRINTS.
 *
 * A letterhead is four groups of settings across two tabs — header, address block, footer,
 * watermark — plus whatever the organisation record supplies, and NO screen showed the
 * result. "Edit" and "Clone" both assume you already know what you are looking at. This
 * renders the real thing through the same composer, resolver and PDF engine that issue a
 * letter, so the answer is a page rather than a config dump.
 *
 * The fixture is deliberately long enough to run past one page: a letterhead that prints
 * once and leaves page 2 bare looks perfect on a single-page proof.
 *
 * `organizationID` matters and is not cosmetic — a letterhead resolves the LOGO, address
 * and signatories of whichever company is printing on it, so the same profile previewed
 * for two companies is legitimately two different pages.
 */
export const HandlePreviewBrandProfile = async (req, res) => {
    try {
        const { profileID } = req.params;
        if (!isValidId(profileID)) return bad(res, 'A valid letterhead is required');

        const profile = await DocumentBrandProfile.findById(profileID).lean();
        if (!profile) return res.status(404).json({ success: false, message: 'Letterhead not found' });

        // A system default is readable by anyone; an org row is scoped as everywhere else.
        if (!profile.isSystemDefault && !(await guardOrgScope(req, res, profile.organizationID))) return;

        // Preview it AS the company that will print on it. Defaults to the profile's owner,
        // then to the caller's own org — a system default has neither, so the caller's org
        // is what makes it renderable at all.
        const orgId = resolveOrgId(req) || profile.organizationID;
        if (!orgId) return bad(res, 'Select a company to preview this letterhead for');
        if (!(await guardOrgScope(req, res, orgId))) return;

        const blocks = [
            { key: 'letterhead', enabled: true, order: 0, config: { showAddress: true, showRule: true } },
            { key: 'refDate', enabled: true, order: 1, config: { showRef: true, showDate: true } },
            { key: 'recipient', enabled: true, order: 2, config: { fields: ['name', 'designation'], showSalutation: true, salutation: 'Dear' } },
            { key: 'subject', enabled: true, order: 3, config: { text: 'Letterhead preview', showPrefix: true, bold: true } },
            { key: 'body', enabled: true, order: 4, config: { alignment: 'left' } },
            { key: 'signatureRow', enabled: true, order: 5, config: { slots: ['primary'], showLine: true, showDesignation: true, closing: 'Yours sincerely,' } },
            { key: 'footerNote', enabled: true, order: 6, config: { showProfileFooter: true, showOrgFooterNote: true } },
        ];
        const bodyHtml = Array.from({ length: 22 }, (_, i) =>
            `<p style="margin:0 0 4mm 0;text-align:justify;">Paragraph ${i + 1}. Filler text, present only so this preview runs past a single page — which is where a letterhead that does not repeat becomes visible.</p>`).join('');

        const content = composeLetterHtml({ blocks, bodyHtml, subjectType: 'employee' });
        const context = await buildPreviewContext({ orgID: String(orgId), brandProfileID: String(profileID) });
        const { html, errors } = renderTemplate(`bp:${profileID}:${orgId}`, 0, content, context, { isPreview: true });

        let pdfBase64 = '';
        let pdfError = '';
        try {
            pdfBase64 = (await renderLetterHtmlToPdf({ html, title: profile.name })).toString('base64');
        } catch (e) {
            // Non-fatal — the HTML preview still answers most of the question, and a PDF
            // failure is itself worth seeing here rather than at issue time.
            pdfError = e.message;
        }

        return res.status(200).json({
            success: true,
            message: 'Letterhead preview rendered successfully',
            data: { html, pdfBase64, pdfError, errors, profileName: profile.name },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── OPTIONS / ENUM REGISTRY ──────────────────────────────────────────────────
export const HandleGetBrandProfileOptions = async (_req, res) => {
    return res.status(200).json({
        success: true,
        message: 'Brand profile options fetched successfully',
        data: {
            pageSizes: PAGE_SIZES,
            // {label, value} pairs, unlike the bare-string enums around them: a CSS font
            // stack is not a label anyone should read off a dropdown.
            fontFamilies: FONT_FAMILIES,
            headerModes: HEADER_MODES,
            footerModes: FOOTER_MODES,
            logoSources: LOGO_SOURCES,
            alignments: ALIGNMENTS,
            line2Layouts: LINE2_LAYOUTS,
        },
    });
};
