import { BankExportConfig } from '../models/BankExportConfig.model.js';
import { guardOrgScope } from '../utils/orgScopeGuard.js';
import { logAction } from '../utils/logger.js';

/**
 * GET /api/v1/bank-export-config
 */
export const HandleGetBankExportConfig = async (req, res) => {
    try {
        // Explicit organizationID (org picker) wins so a scoped principal can view a
        // CHILD org's config; falls back to their own org. guardOrgScope then blocks
        // any org outside the caller's hierarchy (Admin bypasses — cross-tenant by design).
        const orgId = req.query.organizationID || req.ORGID || req.AdminOrgId;
        if (!orgId) {
            return res.status(400).json({ success: false, message: 'Organization ID is required' });
        }
        if (!(await guardOrgScope(req, res, orgId))) return;

        let config = await BankExportConfig.findOne({ organizationID: orgId });
        if (!config) {
            config = await BankExportConfig.create({ organizationID: orgId });
        }
        return res.status(200).json({ success: true, data: config });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

/**
 * PUT /api/v1/bank-export-config
 */
export const HandleUpdateBankExportConfig = async (req, res) => {
    try {
        const orgId = req.query.organizationID || req.body.organizationID || req.ORGID || req.AdminOrgId;
        if (!orgId) {
            return res.status(400).json({ success: false, message: 'Organization ID is required' });
        }
        if (!(await guardOrgScope(req, res, orgId))) return;

        const { debitAccountNumber, debitAccountHolderName, corporateId } = req.body;
        const update = {};
        if (debitAccountNumber !== undefined)     update.debitAccountNumber = debitAccountNumber;
        if (debitAccountHolderName !== undefined) update.debitAccountHolderName = debitAccountHolderName;
        if (corporateId !== undefined)            update.corporateId = corporateId;

        if (!Object.keys(update).length) {
            return res.status(400).json({ success: false, message: 'No fields to update' });
        }

        const config = await BankExportConfig.findOneAndUpdate(
            { organizationID: orgId },
            { $set: update },
            { new: true, upsert: true, runValidators: true }
        );

        logAction(req, 'UPDATE', 'Salary', config._id, 'BankExportConfig',
            {}, update, 'Bank export configuration updated');

        return res.status(200).json({ success: true, message: 'Bank export configuration saved', data: config });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};
