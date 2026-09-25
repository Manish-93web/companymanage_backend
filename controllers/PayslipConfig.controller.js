import { Organization } from '../models/Organization.model.js';
import { Template } from '../models/Template.model.js';
import { guardOrgScope } from '../utils/orgScopeGuard.js';
import { resolveInheritedOrgString } from '../utils/hierarchy.js';
import { logAction } from '../utils/logger.js';

/**
 * PayslipConfig.controller.js
 *
 * Per-org payslip / tax-slip presentation settings. The data lives on
 * Organization.payslipConfig (see Organization.model.js Group D2). This gives
 * that sub-document a dedicated, org-scoped GET/PUT so the "Payslip Settings"
 * page can read and save it without going through the large org-update handler
 * (and without risking the wholesale-overwrite bug — updates use dot-notation).
 *
 * See Docs/PAYSLIP_TEMPLATE_ENGINE_PLAN.md.
 */

// Structural defaults ONLY (never business data) — mirrors the schema so that
// orgs created before this field existed still return a complete object for the
// settings form. Kept in sync with Organization.model.js `payslipConfig`.
const DEFAULT_PAYSLIP_CONFIG = () => ({
    logoSource: 'brandLogo',
    signatory: { name: '', designation: '', signatureImage: '' },
    showSystemGeneratedNote: true,
    systemGeneratedNoteText: '',
    show: {
        leaveBalance: true, uan: true, pfNumber: true, esiNumber: true,
        bankAccount: true, ytdBlock: true, taxComputation: true, loanDetails: true,
    },
    defaultTemplateId: null,
    defaultTaxTemplateId: null,
    labels: { totalSalary: '' },
});

// Merge a stored config over the structural defaults so the response is always
// complete (legacy orgs / partially-saved configs).
const withDefaults = (stored = {}) => {
    const d = DEFAULT_PAYSLIP_CONFIG();
    return {
        logoSource: stored.logoSource ?? d.logoSource,
        signatory: { ...d.signatory, ...(stored.signatory || {}) },
        showSystemGeneratedNote: stored.showSystemGeneratedNote ?? d.showSystemGeneratedNote,
        systemGeneratedNoteText: stored.systemGeneratedNoteText ?? d.systemGeneratedNoteText,
        show: { ...d.show, ...(stored.show || {}) },
        defaultTemplateId: stored.defaultTemplateId ?? d.defaultTemplateId,
        defaultTaxTemplateId: stored.defaultTaxTemplateId ?? d.defaultTaxTemplateId,
        labels: { ...d.labels, ...(stored.labels || {}) },
    };
};

// ─── GET /api/v1/payslip-config ───────────────────────────────────────────────
/**
 * Returns the org's payslipConfig (defaults-merged), the resolved logo sources
 * for live preview, and the published templates available for the default-template
 * pickers (Salary Slip + Tax Slip categories, org-scoped + system defaults).
 */
export const HandleGetPayslipConfig = async (req, res) => {
    try {
        const orgId = req.query.organizationID || req.ORGID || req.AdminOrgId;
        if (!orgId) {
            return res.status(400).json({ success: false, message: 'Organization ID is required' });
        }
        if (!(await guardOrgScope(req, res, orgId))) return;

        const org = await Organization.findById(orgId)
            .select('payslipConfig brandLogo logo name parentOrganization')
            .lean();
        if (!org) {
            return res.status(404).json({ success: false, message: 'Organization not found' });
        }

        // Resolve the inherited brandLogo (child → parent → "") so the preview shows
        // exactly what the slip will render when logoSource === 'brandLogo'.
        const resolvedBrandLogo = (org.brandLogo && org.brandLogo.trim())
            ? org.brandLogo
            : await resolveInheritedOrgString(org.parentOrganization, 'brandLogo', '');

        // Published templates usable as defaults (this org + system defaults). A
        // system-default row is further gated by `assignedOrganizationIDs` — same rule as
        // templateReadDenial/buildLetterScopeFilter (utils/letterScope.js) and
        // HandleGetSalarySlipTemplates: empty/absent = unrestricted, non-empty = published to
        // specific companies only. Without this, an org could still pick a template as its
        // default here even after Admin restricted it to other tenants.
        const templates = await Template.find({
            category: { $in: ['Salary Slip', 'Tax Slip'] },
            status: 'published',
            $or: [
                { organizationID: orgId },
                {
                    isSystemDefault: true,
                    $or: [
                        { assignedOrganizationIDs: { $exists: false } },
                        { assignedOrganizationIDs: { $size: 0 } },
                        { assignedOrganizationIDs: { $in: [orgId] } },
                    ],
                },
            ],
        }).select('name category isSystemDefault').lean();

        return res.status(200).json({
            success: true,
            data: {
                config: withDefaults(org.payslipConfig),
                logoSources: {
                    brandLogo: resolvedBrandLogo || '',
                    logo: org.logo || '',
                },
                organizationName: org.name || '',
                templates: {
                    salarySlip: templates.filter(t => t.category === 'Salary Slip'),
                    taxSlip: templates.filter(t => t.category === 'Tax Slip'),
                },
            },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── PUT /api/v1/payslip-config ───────────────────────────────────────────────
/**
 * Whitelisted, dot-notation update of Organization.payslipConfig. Only the fields
 * explicitly present in the body are written, so unrelated sibling fields are
 * never clobbered.
 */
export const HandleUpdatePayslipConfig = async (req, res) => {
    try {
        const orgId = req.query.organizationID || req.body.organizationID || req.ORGID || req.AdminOrgId;
        if (!orgId) {
            return res.status(400).json({ success: false, message: 'Organization ID is required' });
        }
        if (!(await guardOrgScope(req, res, orgId))) return;

        const cfg = req.body.payslipConfig || req.body || {};
        const update = {};

        // Scalars
        if (cfg.logoSource !== undefined) {
            if (!['brandLogo', 'logo', 'none'].includes(cfg.logoSource)) {
                return res.status(400).json({ success: false, message: 'Invalid logoSource' });
            }
            update['payslipConfig.logoSource'] = cfg.logoSource;
        }
        if (cfg.showSystemGeneratedNote !== undefined) {
            update['payslipConfig.showSystemGeneratedNote'] = !!cfg.showSystemGeneratedNote;
        }
        if (cfg.systemGeneratedNoteText !== undefined) {
            update['payslipConfig.systemGeneratedNoteText'] = String(cfg.systemGeneratedNoteText);
        }

        // Signatory (nested — dot-notation per field, no wholesale replace)
        if (cfg.signatory && typeof cfg.signatory === 'object') {
            if (cfg.signatory.name !== undefined)           update['payslipConfig.signatory.name'] = String(cfg.signatory.name);
            if (cfg.signatory.designation !== undefined)    update['payslipConfig.signatory.designation'] = String(cfg.signatory.designation);
            if (cfg.signatory.signatureImage !== undefined) update['payslipConfig.signatory.signatureImage'] = String(cfg.signatory.signatureImage);
        }

        // Footer label overrides (e.g. "Total Salary" → "Total Monthly CTC")
        if (cfg.labels && typeof cfg.labels === 'object') {
            if (cfg.labels.totalSalary !== undefined) {
                update['payslipConfig.labels.totalSalary'] = String(cfg.labels.totalSalary);
            }
        }

        // Per-block visibility toggles
        if (cfg.show && typeof cfg.show === 'object') {
            const SHOW_KEYS = ['leaveBalance', 'uan', 'pfNumber', 'esiNumber', 'bankAccount', 'ytdBlock', 'taxComputation', 'loanDetails'];
            for (const k of SHOW_KEYS) {
                if (cfg.show[k] !== undefined) update[`payslipConfig.show.${k}`] = !!cfg.show[k];
            }
        }

        // Default template pointers — validate they exist, are published, right category,
        // and belong to this org (or are system defaults). null clears the pointer.
        const validateTemplatePointer = async (id, category) => {
            if (id === null || id === '') return null;
            const tpl = await Template.findById(id).select('category status organizationID isSystemDefault').lean();
            if (!tpl) throw new Error(`Template not found for ${category}`);
            if (tpl.category !== category) throw new Error(`Template is not a ${category}`);
            if (tpl.status !== 'published') throw new Error(`Template for ${category} is not published`);
            const belongs = tpl.isSystemDefault || String(tpl.organizationID) === String(orgId);
            if (!belongs) throw new Error(`Template for ${category} does not belong to this organization`);
            return id;
        };

        if (cfg.defaultTemplateId !== undefined) {
            update['payslipConfig.defaultTemplateId'] = await validateTemplatePointer(cfg.defaultTemplateId, 'Salary Slip');
        }
        if (cfg.defaultTaxTemplateId !== undefined) {
            update['payslipConfig.defaultTaxTemplateId'] = await validateTemplatePointer(cfg.defaultTaxTemplateId, 'Tax Slip');
        }

        if (!Object.keys(update).length) {
            return res.status(400).json({ success: false, message: 'No fields to update' });
        }

        const org = await Organization.findByIdAndUpdate(
            orgId,
            { $set: update },
            { new: true, runValidators: true }
        ).select('payslipConfig').lean();

        if (!org) {
            return res.status(404).json({ success: false, message: 'Organization not found' });
        }

        logAction(req, 'UPDATE', 'Organization', orgId, 'Organization',
            {}, update, 'Payslip configuration updated');

        return res.status(200).json({
            success: true,
            message: 'Payslip configuration saved',
            data: { config: withDefaults(org.payslipConfig) },
        });
    } catch (error) {
        return res.status(400).json({ success: false, message: error.message || 'Failed to save payslip configuration' });
    }
};
