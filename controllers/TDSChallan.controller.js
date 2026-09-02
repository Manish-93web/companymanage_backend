/**
 * TDSChallan.controller.js
 *
 * CRUD for TDS deposit challans (BSR code, date, serial, amount per quarter).
 * These are used for Form 24Q export and TDS reconciliation.
 */

import { TDSChallan } from '../models/TDSChallan.model.js';
import { fetchDescendantOrganizationIds } from '../utils/hierarchy.js';
import { guardOrgScope } from '../utils/orgScopeGuard.js';
import { logAction }     from '../utils/logger.js';

const resolveOrgId = (req) =>
    req.body?.organizationID || req.query?.organizationID || req.ORGID?.toString();

// ── LIST ──────────────────────────────────────────────────────────────────────
export const HandleListChallans = async (req, res) => {
    try {
        const orgId   = resolveOrgId(req);
        const { fy, quarter } = req.query;

        let orgIds;
        if (orgId) {
            const descendants = await fetchDescendantOrganizationIds(orgId);
            orgIds = [orgId, ...descendants];
        } else if (req.ORGID) {
            const descendants = await fetchDescendantOrganizationIds(req.ORGID.toString());
            orgIds = [req.ORGID.toString(), ...descendants];
        }

        const filter = {};
        if (orgIds?.length) filter.organization = { $in: orgIds };
        if (fy)      filter.financialYear = fy;
        if (quarter) filter.quarter       = quarter;

        const challans = await TDSChallan.find(filter)
            .sort({ challanDate: 1 })
            .populate('organization', 'name')
            .lean();

        return res.status(200).json({ success: true, data: challans });
    } catch (err) {
        console.error('[TDSChallan/list]', err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── CREATE ────────────────────────────────────────────────────────────────────
export const HandleCreateChallan = async (req, res) => {
    try {
        const orgId = resolveOrgId(req);
        if (!orgId) return res.status(400).json({ success: false, message: 'organizationID required' });

        if (!(await guardOrgScope(req, res, orgId))) return;

        const { financialYear, quarter, bsrCode, challanDate, challanSerialNo, depositAmount, section, sectionCode, remarks } = req.body;
        if (!financialYear || !quarter || !bsrCode || !challanDate || !challanSerialNo || depositAmount == null)
            return res.status(400).json({ success: false, message: 'financialYear, quarter, bsrCode, challanDate, challanSerialNo, depositAmount are required' });

        const creatorId = req.HRid || req.AdminId || null;
        const challan = await TDSChallan.create({
            organization: orgId,
            financialYear,
            quarter,
            bsrCode:          bsrCode.trim().toUpperCase(),
            challanDate:      new Date(challanDate),
            challanSerialNo:  challanSerialNo.trim(),
            depositAmount:    Number(depositAmount),
            section:          section || '192A',
            sectionCode:      sectionCode || '92A',
            remarks:          remarks || '',
            createdBy:        creatorId,
        });

        logAction(req, 'CREATE', 'TDSChallan', challan._id, 'Create', null, null,
            `Challan ${bsrCode}/${challanSerialNo} — FY ${financialYear} ${quarter}`);

        return res.status(201).json({ success: true, message: 'Challan created', data: challan });
    } catch (err) {
        if (err.code === 11000)
            return res.status(409).json({ success: false, message: 'A challan with the same BSR code and serial already exists' });
        console.error('[TDSChallan/create]', err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── UPDATE ────────────────────────────────────────────────────────────────────
export const HandleUpdateChallan = async (req, res) => {
    try {
        const { id } = req.params;
        const challan = await TDSChallan.findById(id).lean();
        if (!challan) return res.status(404).json({ success: false, message: 'Challan not found' });

        if (!(await guardOrgScope(req, res, challan.organization.toString()))) return;

        const allowed = ['bsrCode', 'challanDate', 'challanSerialNo', 'depositAmount', 'section', 'sectionCode', 'remarks'];
        const update  = {};
        for (const k of allowed) {
            if (req.body[k] !== undefined) update[k] = req.body[k];
        }
        if (update.bsrCode)          update.bsrCode         = update.bsrCode.trim().toUpperCase();
        if (update.challanSerialNo)  update.challanSerialNo  = update.challanSerialNo.trim();
        if (update.challanDate)      update.challanDate       = new Date(update.challanDate);
        if (update.depositAmount !== undefined) update.depositAmount = Number(update.depositAmount);

        const updated = await TDSChallan.findByIdAndUpdate(id, { $set: update }, { new: true }).lean();

        logAction(req, 'UPDATE', 'TDSChallan', id, 'Update', null, null,
            `Updated challan ${updated.bsrCode}/${updated.challanSerialNo}`);

        return res.status(200).json({ success: true, message: 'Challan updated', data: updated });
    } catch (err) {
        console.error('[TDSChallan/update]', err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── DELETE ────────────────────────────────────────────────────────────────────
export const HandleDeleteChallan = async (req, res) => {
    try {
        const { id } = req.params;
        const challan = await TDSChallan.findById(id).lean();
        if (!challan) return res.status(404).json({ success: false, message: 'Challan not found' });

        if (!(await guardOrgScope(req, res, challan.organization.toString()))) return;

        await TDSChallan.findByIdAndDelete(id);

        logAction(req, 'DELETE', 'TDSChallan', id, 'Delete', null, null,
            `Deleted challan ${challan.bsrCode}/${challan.challanSerialNo}`);

        return res.status(200).json({ success: true, message: 'Challan deleted' });
    } catch (err) {
        console.error('[TDSChallan/delete]', err);
        return res.status(500).json({ success: false, message: err.message });
    }
};
