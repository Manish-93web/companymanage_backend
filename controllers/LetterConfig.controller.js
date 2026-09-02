import mongoose from 'mongoose';
import { Organization } from '../models/Organization.model.js';
import { LetterType } from '../models/LetterType.model.js';
import { DocumentBrandProfile } from '../models/DocumentBrandProfile.model.js';
import { guardOrgScope } from '../utils/orgScopeGuard.js';
import { resolveInheritedOrgString } from '../utils/hierarchy.js';
import { logAction } from '../utils/logger.js';
import { LETTER_SIGNATORY_SLOTS } from '../config/enums.js';
import { resolveLetterScopeOrgIds, buildLetterScopeFilter, buildLetterTypeScopeFilter, mergeByScopePrecedence, resolveEffectiveSignatories } from '../utils/letterScope.js';

import { str, numInRange } from '../utils/requestCoerce.js';
/**
 * LetterConfig.controller.js
 *
 * Per-org letter issuance settings, living on Organization.letterConfig (Group D3).
 * Deliberately mirrors PayslipConfig.controller.js: a dedicated org-scoped GET/PUT so
 * the "Letter Settings" page never goes through the large org-update handler, and every
 * write is a whitelisted dot-notation $set (so unrelated sibling fields are never
 * clobbered — the wholesale-overwrite bug that has bitten this codebase before).
 *
 * The one structural difference from payslipConfig: `signatories` is an ARRAY, so it
 * cannot be dot-notation-merged field by field. It is replaced wholesale — but only
 * when the caller explicitly sends it, and only after full validation. See the note on
 * HandleUpdateLetterConfig.
 *
 * See Docs/LETTER_TEMPLATE_ENGINE_PLAN.md §4.3.
 */

// Slots come from config/enums.js — the same list the Organization schema validates
// against, so the API and the schema can never disagree about what a valid slot is.
const SIGNATORY_SLOTS = LETTER_SIGNATORY_SLOTS;

// Structural defaults ONLY (never business data) — mirrors the schema so orgs created
// before this field existed still return a complete object for the settings form.
// Kept in sync with Organization.model.js `letterConfig`.
const DEFAULT_LETTER_CONFIG = () => ({
    defaultBrandProfileId: null,
    signatories: [],
    defaultFooterNote: '',
    allowEmployeeDownload: true,
    referencePrefix: '',
    // ⚠️ MUST mirror Organization.model.js `letterConfig.automation` values exactly. These
    // are not cosmetic form defaults: `.lean()` reads do not apply schema defaults, so an
    // org that has never opened this page returns whatever is here — and the scheduler is
    // making the same fallback decision independently in `settingOf()`. Two different
    // numbers in those two places means the settings page shows a value the automation is
    // not using.
    automation: {
        enabled: true,
        probationDueDays: 14,
        contractExpiryDays: 30,
        retirementNoticeDays: 60,
        retirementAge: 58,
        acknowledgementChaseDays: 7,
        acknowledgementChaseMax: 3,
    },
});

// Merge a stored config over the structural defaults so the response is always complete.
const withDefaults = (stored = {}) => {
    const d = DEFAULT_LETTER_CONFIG();
    return {
        defaultBrandProfileId: stored.defaultBrandProfileId ?? d.defaultBrandProfileId,
        signatories: Array.isArray(stored.signatories) ? stored.signatories : d.signatories,
        defaultFooterNote: stored.defaultFooterNote ?? d.defaultFooterNote,
        allowEmployeeDownload: stored.allowEmployeeDownload ?? d.allowEmployeeDownload,
        referencePrefix: stored.referencePrefix ?? d.referencePrefix,
        // Per FIELD, not per object: an org that has set one automation value must not have
        // the other six read back as undefined and then be saved as blanks by a settings
        // form that round-trips what it was given.
        automation: { ...d.automation, ...(stored.automation || {}) },
    };
};

// ─── GET /api/v1/letter-config ────────────────────────────────────────────────
/**
 * Returns the org's letterConfig (defaults-merged) plus everything the settings page
 * needs to render its pickers without a second round trip: the available letterheads,
 * the letter types (org rows + system defaults), and the resolved logo sources so a
 * letterhead preview shows exactly what a letter will print.
 */
export const HandleGetLetterConfig = async (req, res) => {
    try {
        const orgId = req.query.organizationID || req.ORGID || req.AdminOrgId;
        if (!orgId) {
            return res.status(400).json({ success: false, message: 'Organization ID is required' });
        }
        if (!(await guardOrgScope(req, res, orgId))) return;

        const org = await Organization.findById(orgId)
            .select('letterConfig brandLogo logo name shortName Address parentOrganization')
            .lean();
        if (!org) {
            return res.status(404).json({ success: false, message: 'Organization not found' });
        }

        // Resolve the inherited brandLogo (child → parent → "") so a letterhead preview
        // shows what will actually render when header.logoSource === 'brandLogo'.
        const resolvedBrandLogo = (org.brandLogo && org.brandLogo.trim())
            ? org.brandLogo
            : await resolveInheritedOrgString(org.parentOrganization, 'brandLogo', '');

        // Resolution is exact org > nearest ancestor > system default (utils/letterScope.js),
        // matching how every other inheritable org setting behaves in this codebase. A
        // subsidiary can therefore use its parent company's letterheads and letter types.
        const scopeOrgIds = await resolveLetterScopeOrgIds(orgId);
        const scopeFilter = buildLetterScopeFilter(scopeOrgIds);

        // NOTE: `active` is deliberately NOT in these queries. Filtering before the merge
        // was a real bug — an inactive org override vanished from the result, so the row
        // it shadows reappeared as if the org had never customised it. Dedupe first,
        // then drop inactive rows.
        const [brandProfiles, letterTypes] = await Promise.all([
            DocumentBrandProfile.find(scopeFilter)
                .select('name description isDefault isSystemDefault organizationID active')
                .sort({ name: 1 }).lean(),
            // Brand profiles above still resolve the shared system letterhead; letter
            // types do NOT — the shipped catalog was retired, so only org-owned rows count.
            LetterType.find(buildLetterTypeScopeFilter(scopeOrgIds))
                .select('key label icon isSystemDefault organizationID order active')
                .sort({ order: 1 }).lean(),
        ]);

        const effectiveProfiles = mergeByScopePrecedence(brandProfiles, scopeOrgIds, 'name')
            .filter(p => p.active !== false);
        const effectiveTypes = mergeByScopePrecedence(letterTypes, scopeOrgIds, 'key')
            .filter(t => t.active !== false);

        // Signatories do NOT get folded into `config.signatories` itself — that field
        // stays exact-org-only (see HandleUpdateLetterConfig's own note: it REPLACES the
        // whole array on save). If GET silently substituted the inherited list in, a
        // no-op "Save" on the settings page would copy the parent's signatories into this
        // org permanently, defeating inheritance the moment the parent's later changes.
        // So this is a separate, read-only field — the frontend must explicitly act
        // ("Customise for this org") to materialize it into a real, editable copy.
        const scopeSignatories = await resolveEffectiveSignatories(scopeOrgIds);

        return res.status(200).json({
            success: true,
            data: {
                config: withDefaults(org.letterConfig),
                logoSources: {
                    brandLogo: resolvedBrandLogo || '',
                    logo: org.logo || '',
                },
                organizationName: org.name || '',
                organizationShortName: org.shortName || '',
                organizationAddress: org.Address || '',
                brandProfiles: effectiveProfiles,
                letterTypes: effectiveTypes,
                signatorySlots: SIGNATORY_SLOTS,
                signatoryInheritance: scopeSignatories.source === 'inherited' ? scopeSignatories : null,
            },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── PUT /api/v1/letter-config ────────────────────────────────────────────────
/**
 * Whitelisted, dot-notation update of Organization.letterConfig. Only fields explicitly
 * present in the body are written.
 *
 * NOTE on `signatories`: unlike payslipConfig's single signatory object, this is an
 * array, so per-field dot-notation is not possible — sending it replaces the whole list.
 * That is intentional (the settings page edits the list as a unit), but it means a
 * caller sending a partial list would drop the rest. Callers MUST send the complete
 * list, and the key is omitted entirely when the caller isn't editing signatories.
 */
export const HandleUpdateLetterConfig = async (req, res) => {
    try {
        const orgId = req.query.organizationID || req.body.organizationID || req.ORGID || req.AdminOrgId;
        if (!orgId) {
            return res.status(400).json({ success: false, message: 'Organization ID is required' });
        }
        if (!(await guardOrgScope(req, res, orgId))) return;

        const cfg = req.body.letterConfig || req.body || {};
        const update = {};

        // Scalars
        if (cfg.defaultFooterNote !== undefined) {
            update['letterConfig.defaultFooterNote'] = str(cfg.defaultFooterNote);
        }
        if (cfg.allowEmployeeDownload !== undefined) {
            update['letterConfig.allowEmployeeDownload'] = !!cfg.allowEmployeeDownload;
        }
        if (cfg.referencePrefix !== undefined) {
            // Becomes part of a reference number, which is unique-indexed and printed on
            // a legal document — keep it to characters that are safe in a filename and URL.
            const prefix = str(cfg.referencePrefix).trim().toUpperCase();
            if (prefix && !/^[A-Z0-9][A-Z0-9\-_]{0,15}$/.test(prefix)) {
                return res.status(400).json({
                    success: false,
                    message: 'Reference prefix must be 1-16 characters: letters, digits, hyphen or underscore',
                });
            }
            update['letterConfig.referencePrefix'] = prefix;
        }

        // ── Time-based automation (services/letterScheduler.js) ──
        // Every value is clamped to the SAME range the schema declares. A number typed into
        // a settings box decides how far ahead a legally-numbered letter is issued, and an
        // unbounded one is not a validation nicety: `retirementNoticeDays: 100000` would
        // sweep every employee who will ever retire into one morning's run, and
        // `retirementAge: 5` would issue superannuation letters to the entire company.
        //
        // Written field by field via dot notation so an unrelated sibling is never dropped
        // — `automation` is a nested object, not an array, so this works where the
        // signatories list could not.
        if (cfg.automation !== undefined && cfg.automation !== null && typeof cfg.automation === 'object') {
            const a = cfg.automation;
            const ranges = {
                probationDueDays:         [1, 180],
                contractExpiryDays:       [1, 365],
                retirementNoticeDays:     [1, 365],
                retirementAge:            [40, 75],
                acknowledgementChaseDays: [1, 90],
                // 0 is meaningful and is the way to switch chasing off entirely.
                acknowledgementChaseMax:  [0, 10],
            };
            if (a.enabled !== undefined) update['letterConfig.automation.enabled'] = !!a.enabled;
            for (const [key, [lo, hi]] of Object.entries(ranges)) {
                if (a[key] === undefined) continue;
                const n = numInRange(a[key], lo, hi);
                if (n === null) {
                    return res.status(400).json({
                        success: false,
                        message: `"${key}" must be a whole number between ${lo} and ${hi}.`,
                    });
                }
                update[`letterConfig.automation.${key}`] = Math.round(n);
            }
        }

        // Default letterhead pointer — must exist, be active, and belong to this org
        // (or be a system default). null/'' clears it.
        if (cfg.defaultBrandProfileId !== undefined) {
            const id = cfg.defaultBrandProfileId;
            if (id === null || id === '') {
                update['letterConfig.defaultBrandProfileId'] = null;
            } else {
                if (!mongoose.Types.ObjectId.isValid(id)) {
                    return res.status(400).json({ success: false, message: 'Invalid letterhead id' });
                }
                const profile = await DocumentBrandProfile.findById(id)
                    .select('organizationID isSystemDefault active').lean();
                if (!profile) {
                    return res.status(400).json({ success: false, message: 'Letterhead not found' });
                }
                if (!profile.active) {
                    return res.status(400).json({ success: false, message: 'Letterhead is not active' });
                }
                // Usable = own org, ANY ancestor org, or a system default. A strict
                // own-org check here would stop a subsidiary from adopting its parent
                // company's letterhead, which is the normal group-company setup.
                const scope = new Set(await resolveLetterScopeOrgIds(orgId));
                const belongs = profile.isSystemDefault || scope.has(String(profile.organizationID));
                if (!belongs) {
                    return res.status(400).json({ success: false, message: 'Letterhead is not available to this organization' });
                }
                update['letterConfig.defaultBrandProfileId'] = id;
            }
        }

        // Signatories — validated then replaced wholesale (see the note above).
        if (cfg.signatories !== undefined) {
            if (!Array.isArray(cfg.signatories)) {
                return res.status(400).json({ success: false, message: 'signatories must be an array' });
            }
            if (cfg.signatories.length > 20) {
                return res.status(400).json({ success: false, message: 'At most 20 signatories are supported' });
            }

            // Validate every letter-type restriction up front, so a bad id fails the whole
            // save rather than silently writing a dangling reference.
            const referencedTypeIds = [...new Set(
                cfg.signatories.flatMap(s => (Array.isArray(s?.appliesToLetterTypes) ? s.appliesToLetterTypes : []))
                    .map(String)
            )];
            if (referencedTypeIds.length) {
                if (referencedTypeIds.some(id => !mongoose.Types.ObjectId.isValid(id))) {
                    return res.status(400).json({ success: false, message: 'Invalid letter type id in signatory restrictions' });
                }
                const found = await LetterType.find({
                    _id: { $in: referencedTypeIds },
                    ...buildLetterTypeScopeFilter(await resolveLetterScopeOrgIds(orgId)),
                }).select('_id').lean();
                if (found.length !== referencedTypeIds.length) {
                    return res.status(400).json({
                        success: false,
                        message: 'One or more letter types in the signatory restrictions do not exist for this organization',
                    });
                }
            }

            const cleaned = [];
            for (const [i, s] of cfg.signatories.entries()) {
                if (!s || typeof s !== 'object') {
                    return res.status(400).json({ success: false, message: `Signatory ${i + 1} is invalid` });
                }
                const slot = String(s.slot || 'primary');
                if (!SIGNATORY_SLOTS.includes(slot)) {
                    return res.status(400).json({
                        success: false,
                        message: `Signatory ${i + 1}: slot must be one of ${SIGNATORY_SLOTS.join(', ')}`,
                    });
                }
                // The 'employee' slot is the counter-signature block the recipient signs —
                // it names no person, so a name is only required for company-side slots.
                const name = String(s.name || '').trim();
                if (slot !== 'employee' && !name) {
                    return res.status(400).json({ success: false, message: `Signatory ${i + 1}: name is required` });
                }
                cleaned.push({
                    slot,
                    name,
                    designation: String(s.designation || '').trim(),
                    signatureImage: String(s.signatureImage || ''),
                    appliesToLetterTypes: Array.isArray(s.appliesToLetterTypes) ? s.appliesToLetterTypes : [],
                    order: Number.isFinite(Number(s.order)) ? Number(s.order) : cleaned.length,
                });
            }
            update['letterConfig.signatories'] = cleaned;
        }

        if (!Object.keys(update).length) {
            return res.status(400).json({ success: false, message: 'No fields to update' });
        }

        const org = await Organization.findByIdAndUpdate(
            orgId,
            { $set: update },
            { new: true, runValidators: true }
        ).select('letterConfig').lean();

        if (!org) {
            return res.status(404).json({ success: false, message: 'Organization not found' });
        }

        // Organization caches resolved docs (see Organization.model.js clearCache) — drop
        // the stale entry so the next letter render reads the new signatories/letterhead.
        if (typeof Organization.clearCache === 'function') {
            try { Organization.clearCache(orgId); } catch { /* cache miss is harmless */ }
        }

        logAction(req, 'UPDATE', 'Organization', orgId, 'Organization',
            {}, update, 'Letter configuration updated');

        return res.status(200).json({
            success: true,
            message: 'Letter configuration saved',
            data: { config: withDefaults(org.letterConfig) },
        });
    } catch (error) {
        return res.status(400).json({ success: false, message: error.message || 'Failed to save letter configuration' });
    }
};
