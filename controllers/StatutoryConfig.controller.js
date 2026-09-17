import { StatutoryConfig } from '../models/StatutoryConfig.model.js';
import { Employee } from '../models/Employee.model.js';
import { Organization } from '../models/Organization.model.js';
import { fetchDescendantOrganizationIds } from '../utils/hierarchy.js';
import { guardOrgScope } from '../utils/orgScopeGuard.js';
import { logAction } from '../utils/logger.js';

// ─── Applicability advisory (headcount vs ESI/PF thresholds) ──────────────────
// Coverage is sticky in Indian law — once ESI/PF applies it stays applying even if
// headcount later drops — so this is informational only, never a gate on *Enabled.
//
// Headcount must match who this config doc ACTUALLY governs, not just orgId's direct
// employees. SalaryCalculation.controller.js's findStatutoryConfigWithFallback() walks a
// child org up its parentOrganization chain and uses the nearest ancestor that HAS a
// StatutoryConfig doc — the same pattern as shared masters (group org configures once,
// children with no config of their own inherit it). So a descendant only counts here if
// neither it nor any closer ancestor between it and orgId has its own StatutoryConfig —
// otherwise that closer config wins first and the descendant's headcount belongs there.
async function resolveGovernedOrgIds(orgId) {
    const descendantIds = await fetchDescendantOrganizationIds(orgId);
    if (!descendantIds.length) return [orgId];

    const [orgs, configuredDocs] = await Promise.all([
        Organization.find({ _id: { $in: descendantIds } }).select('parentOrganization').lean(),
        StatutoryConfig.find({ organizationID: { $in: descendantIds } }).select('organizationID').lean(),
    ]);
    const parentOf = new Map(orgs.map(o => [String(o._id), String(o.parentOrganization || '')]));
    const hasOwnConfig = new Set(configuredDocs.map(c => String(c.organizationID)));
    const rootId = String(orgId);

    const resolvesToRoot = (id) => {
        let cur = String(id);
        const seen = new Set();
        while (cur && cur !== rootId && !seen.has(cur)) {
            if (hasOwnConfig.has(cur)) return false; // a closer ancestor's own config wins first
            seen.add(cur);
            cur = parentOf.get(cur);
        }
        return cur === rootId;
    };

    const inheritingIds = descendantIds.filter(id => !hasOwnConfig.has(String(id)) && resolvesToRoot(id));
    return [orgId, ...inheritingIds];
}

async function buildApplicabilityMeta(orgId, config) {
    const governedOrgIds = await resolveGovernedOrgIds(orgId);
    const activeEmployeeCount = await Employee.countDocuments({
        organizationID: { $in: governedOrgIds },
        status: 'Active',
    });
    const esiMinEmployeeThreshold = config.esiMinEmployeeThreshold ?? 10;
    const pfMinEmployeeThreshold = config.pfMinEmployeeThreshold ?? 20;
    return {
        activeEmployeeCount,
        inheritingOrgCount: governedOrgIds.length - 1, // child orgs with no config of their own that inherit this one
        esiMinEmployeeThreshold,
        pfMinEmployeeThreshold,
        esiThresholdMet: activeEmployeeCount >= esiMinEmployeeThreshold,
        pfThresholdMet: activeEmployeeCount >= pfMinEmployeeThreshold,
    };
}

// ─── Get config (auto-create with defaults if missing) ────────────────────────

/**
 * GET /api/v1/statutory-config
 */
export const HandleGetStatutoryConfig = async (req, res) => {
    try {
        // Explicit organizationID (org picker) wins so a scoped principal can view a
        // CHILD org's config; falls back to their own org. guardOrgScope then blocks
        // any org outside the caller's hierarchy (Admin bypasses — cross-tenant by design).
        const orgId = req.query.organizationID || req.ORGID || req.AdminOrgId;
        if (!orgId) {
            return res.status(400).json({ success: false, message: 'Organization ID is required' });
        }
        if (!(await guardOrgScope(req, res, orgId))) return;
        let config = await StatutoryConfig.findOne({ organizationID: orgId });
        if (!config) {
            config = await StatutoryConfig.create({ organizationID: orgId });
        }
        const meta = await buildApplicabilityMeta(orgId, config);
        return res.status(200).json({ success: true, data: config, meta });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Update config ────────────────────────────────────────────────────────────

/**
 * PUT /api/v1/statutory-config
 */
export const HandleUpdateStatutoryConfig = async (req, res) => {
    try {
        // Explicit organizationID (org picker) wins so a scoped principal can edit a
        // CHILD org's config; falls back to their own org. guardOrgScope then blocks
        // any org outside the caller's hierarchy (Admin bypasses — cross-tenant by design).
        const orgId = req.query.organizationID || req.body.organizationID || req.ORGID || req.AdminOrgId;
        if (!orgId) {
            return res.status(400).json({ success: false, message: 'Organization ID is required' });
        }
        if (!(await guardOrgScope(req, res, orgId))) return;
        const {
            pfEnabled, pfEmployeePercent, pfEmployerPercent,
            pfAdminCharges, pfEDLI, pfWageCeiling, pfApplyOnComponents, pfRestrictToCeiling, pfFlatAtCeiling,
            pfEmployerRestrictToCeiling, pfEmployerFlatAtCeiling,
            pfRateCategory, pfReducedRateReason, pfMinEmployeeThreshold,
            esiEnabled, esiEmployeePercent, esiEmployerPercent, esiWageCeiling, esiMinEmployeeThreshold,
            ptEnabled, ptState, ptSlabs, ptAnnualCap,
            pfEPSPercent, pfEPSWageCeiling, pfAdminChargesMin,
            lwfEnabled, lwfState, lwfEmployeeAmount, lwfEmployerAmount, lwfFrequency, lwfDeductionMonths, lwfProrationMode,
            gratuityEnabled, gratuityEligibilityYears, gratuityEligibilityDaysInFinalYear, gratuityCap,
            leaveEncashmentExemptionLimit,
            tdsEnabled, taxRegime, tdsProjectionMethod,
            pfEstablishmentCode, pfExtensionCode, esiEmployerCode,
            ptRegistrationNumberEC, ptRegistrationNumberRC, lwfRegistrationNumber, signatory,
            taxDeclarationWindow,
        } = req.body;

        const update = {};

        if (pfEnabled !== undefined)              update.pfEnabled = pfEnabled;
        if (pfEmployeePercent !== undefined)      update.pfEmployeePercent = pfEmployeePercent;
        if (pfEmployerPercent !== undefined)      update.pfEmployerPercent = pfEmployerPercent;
        if (pfAdminCharges !== undefined)         update.pfAdminCharges = pfAdminCharges;
        if (pfEDLI !== undefined)                 update.pfEDLI = pfEDLI;
        if (pfWageCeiling !== undefined)          update.pfWageCeiling = pfWageCeiling;
        if (pfRestrictToCeiling !== undefined)    update.pfRestrictToCeiling = !!pfRestrictToCeiling;
        if (pfFlatAtCeiling !== undefined)        update.pfFlatAtCeiling = !!pfFlatAtCeiling;
        // Tri-state: null means "same as employee-side setting above" (the default), so it's
        // preserved as null rather than coerced to false like the employee-side booleans.
        if (pfEmployerRestrictToCeiling !== undefined)
            update.pfEmployerRestrictToCeiling = pfEmployerRestrictToCeiling === null ? null : !!pfEmployerRestrictToCeiling;
        if (pfEmployerFlatAtCeiling !== undefined)
            update.pfEmployerFlatAtCeiling = pfEmployerFlatAtCeiling === null ? null : !!pfEmployerFlatAtCeiling;
        if (pfApplyOnComponents !== undefined)    update.pfApplyOnComponents = pfApplyOnComponents;
        if (pfEPSPercent !== undefined)           update.pfEPSPercent = pfEPSPercent;
        if (pfEPSWageCeiling !== undefined)       update.pfEPSWageCeiling = pfEPSWageCeiling;
        if (pfAdminChargesMin !== undefined)      update.pfAdminChargesMin = pfAdminChargesMin;
        if (pfRateCategory !== undefined)         update.pfRateCategory = pfRateCategory;
        if (pfReducedRateReason !== undefined)    update.pfReducedRateReason = pfReducedRateReason;
        if (pfMinEmployeeThreshold !== undefined) update.pfMinEmployeeThreshold = pfMinEmployeeThreshold;
        if (esiEnabled !== undefined)             update.esiEnabled = esiEnabled;
        if (esiEmployeePercent !== undefined)     update.esiEmployeePercent = esiEmployeePercent;
        if (esiEmployerPercent !== undefined)     update.esiEmployerPercent = esiEmployerPercent;
        if (esiWageCeiling !== undefined)         update.esiWageCeiling = esiWageCeiling;
        if (esiMinEmployeeThreshold !== undefined) update.esiMinEmployeeThreshold = esiMinEmployeeThreshold;
        if (ptEnabled !== undefined)              update.ptEnabled = ptEnabled;
        if (tdsEnabled !== undefined)             update.tdsEnabled = tdsEnabled;
        if (taxRegime !== undefined)              update.taxRegime = taxRegime;
        if (tdsProjectionMethod !== undefined)    update.tdsProjectionMethod = tdsProjectionMethod;

        // PT state: auto-load built-in slabs unless caller sent custom slabs
        if (ptState !== undefined) {
            update.ptState = ptState;
            if (!ptSlabs) {
                update.ptSlabs = StatutoryConfig.getDefaultPTSlabs(ptState);
            }
        }
        if (ptSlabs !== undefined) update.ptSlabs = ptSlabs;
        if (ptAnnualCap !== undefined) update.ptAnnualCap = ptAnnualCap;

        // LWF: enabling + fields. Auto-load built-in state amounts/frequency unless caller
        // sent explicit values (mirrors the PT state → slabs auto-seed above).
        if (lwfEnabled !== undefined) update.lwfEnabled = lwfEnabled;
        if (lwfState !== undefined) {
            update.lwfState = lwfState;
            const def = StatutoryConfig.getDefaultLWF(lwfState);
            if (def && lwfEmployeeAmount === undefined && lwfEmployerAmount === undefined
                    && lwfFrequency === undefined && lwfDeductionMonths === undefined) {
                Object.assign(update, def);
            }
        }
        if (lwfEmployeeAmount !== undefined)  update.lwfEmployeeAmount = lwfEmployeeAmount;
        if (lwfEmployerAmount !== undefined)  update.lwfEmployerAmount = lwfEmployerAmount;
        if (lwfFrequency !== undefined)       update.lwfFrequency = lwfFrequency;
        if (lwfDeductionMonths !== undefined) update.lwfDeductionMonths = lwfDeductionMonths;
        if (lwfProrationMode !== undefined)   update.lwfProrationMode = lwfProrationMode;

        if (gratuityEnabled !== undefined)                    update.gratuityEnabled = !!gratuityEnabled;
        if (gratuityEligibilityYears !== undefined)           update.gratuityEligibilityYears = gratuityEligibilityYears;
        if (gratuityEligibilityDaysInFinalYear !== undefined) update.gratuityEligibilityDaysInFinalYear = gratuityEligibilityDaysInFinalYear;
        if (gratuityCap !== undefined)                        update.gratuityCap = gratuityCap;
        if (leaveEncashmentExemptionLimit !== undefined)      update.leaveEncashmentExemptionLimit = leaveEncashmentExemptionLimit;

        // Establishment registration IDs (report/return headers)
        if (pfEstablishmentCode !== undefined)    update.pfEstablishmentCode = pfEstablishmentCode;
        if (pfExtensionCode !== undefined)        update.pfExtensionCode = pfExtensionCode;
        if (esiEmployerCode !== undefined)        update.esiEmployerCode = esiEmployerCode;
        if (ptRegistrationNumberEC !== undefined) update.ptRegistrationNumberEC = ptRegistrationNumberEC;
        if (ptRegistrationNumberRC !== undefined) update.ptRegistrationNumberRC = ptRegistrationNumberRC;
        if (lwfRegistrationNumber !== undefined)  update.lwfRegistrationNumber = lwfRegistrationNumber;
        if (signatory !== undefined) {
            if (signatory.name !== undefined)        update['signatory.name'] = signatory.name;
            if (signatory.designation !== undefined) update['signatory.designation'] = signatory.designation;
            if (signatory.place !== undefined)       update['signatory.place'] = signatory.place;
        }
        // Bug fix: this field was never destructured/applied at all, despite the web UI
        // (StatutoryConfigPage.jsx) building and PUTting it on every save, and the model
        // schema fully supporting it — every save of this window was a silent no-op.
        if (taxDeclarationWindow !== undefined) {
            if (taxDeclarationWindow.openDate !== undefined)       update['taxDeclarationWindow.openDate'] = taxDeclarationWindow.openDate;
            if (taxDeclarationWindow.closeDate !== undefined)      update['taxDeclarationWindow.closeDate'] = taxDeclarationWindow.closeDate;
            if (taxDeclarationWindow.proofOpenDate !== undefined)  update['taxDeclarationWindow.proofOpenDate'] = taxDeclarationWindow.proofOpenDate;
            if (taxDeclarationWindow.proofCloseDate !== undefined) update['taxDeclarationWindow.proofCloseDate'] = taxDeclarationWindow.proofCloseDate;
            if (taxDeclarationWindow.allowLateEdit !== undefined)  update['taxDeclarationWindow.allowLateEdit'] = !!taxDeclarationWindow.allowLateEdit;
        }

        if (!Object.keys(update).length) {
            return res.status(400).json({ success: false, message: 'No fields to update' });
        }

        const config = await StatutoryConfig.findOneAndUpdate(
            { organizationID: orgId },
            { $set: update },
            { new: true, upsert: true, runValidators: true }
        );

        logAction(req, 'UPDATE', 'StatutoryConfig', config._id, 'StatutoryConfig',
            {}, update, 'Statutory configuration updated');

        const meta = await buildApplicabilityMeta(orgId, config);
        return res.status(200).json({ success: true, message: 'Statutory configuration saved', data: config, meta });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Get default PT slabs for a state ─────────────────────────────────────────

/**
 * GET /api/v1/statutory-config/pt-slabs/:state
 */
export const HandleGetDefaultPTSlabs = async (req, res) => {
    try {
        const slabs = StatutoryConfig.getDefaultPTSlabs(req.params.state);
        if (!slabs.length) {
            return res.status(404).json({ success: false, message: `No default PT slabs available for ${req.params.state}` });
        }
        return res.status(200).json({ success: true, data: slabs });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Get default LWF for a state ──────────────────────────────────────────────

/**
 * GET /api/v1/statutory-config/lwf/:state
 */
export const HandleGetDefaultLWF = async (req, res) => {
    try {
        const lwf = StatutoryConfig.getDefaultLWF(req.params.state);
        if (!lwf) {
            return res.status(404).json({ success: false, message: `No default LWF available for ${req.params.state}` });
        }
        return res.status(200).json({ success: true, data: lwf });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};
