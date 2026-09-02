/**
 * TaxConfig.controller.js
 *
 * Admin-only CRUD for the tax configuration that drives all TDS / income-tax math.
 * One document per financial year. Falls back to hardcoded statutory defaults when
 * no doc exists for a given FY.
 *
 * Saving a config also invalidates the in-memory cache so the next salary calc
 * or tax report picks up the new values immediately.
 */

import { TaxConfig } from "../models/TaxConfig.model.js";
import { DEFAULT_TAX_CONFIG, invalidateTaxConfig } from "../utils/taxConfigCache.js";
import { logAction } from "../utils/logger.js";

// ── GET /api/v1/tax-config — list all saved FY configs ───────────────────────
export const HandleListTaxConfigs = async (req, res) => {
    try {
        const docs = await TaxConfig.find({}).sort({ financialYear: -1 }).lean();
        return res.status(200).json({ success: true, data: docs, defaults: DEFAULT_TAX_CONFIG });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── GET /api/v1/tax-config/:fy — get config for a specific FY ────────────────
// Returns DB doc if exists, otherwise returns the statutory defaults so the
// frontend can show the current effective values even before Admin saves anything.
export const HandleGetTaxConfig = async (req, res) => {
    try {
        const { fy } = req.params;
        const doc = await TaxConfig.findOne({ financialYear: fy }).lean();
        return res.status(200).json({
            success:   true,
            data:      doc || null,
            defaults:  DEFAULT_TAX_CONFIG,
            effective: doc ? _toEffective(doc) : DEFAULT_TAX_CONFIG,
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── helpers ───────────────────────────────────────────────────────────────────
function validateRate(val, name) {
    if (val == null) return null;
    const n = Number(val);
    if (isNaN(n) || n < 0 || n > 1) return `${name} must be between 0 and 1 (e.g. 0.04 for 4%)`;
    return null;
}

function validateSlabs(slabs, regimeName) {
    if (!Array.isArray(slabs) || slabs.length === 0)
        return `${regimeName} slabs must be a non-empty array`;

    for (let i = 0; i < slabs.length; i++) {
        const s = slabs[i];
        const rateN = Number(s.rate);
        if (isNaN(rateN) || rateN < 0 || rateN > 1)
            return `${regimeName} slab[${i}] rate must be between 0 and 1`;
        const baseN = Number(s.base);
        if (isNaN(baseN) || baseN < 0)
            return `${regimeName} slab[${i}] base must be >= 0`;
        if (s.upTo !== null && s.upTo !== undefined) {
            const upToN = Number(s.upTo);
            if (isNaN(upToN) || upToN <= 0)
                return `${regimeName} slab[${i}] upTo must be a positive number (or null for the last bracket)`;
        }
    }

    // Last bracket must be the "unlimited" one
    const last = slabs[slabs.length - 1];
    if (last.upTo !== null && last.upTo !== undefined && last.upTo !== "")
        return `${regimeName} slabs: the last bracket must have upTo = null (unlimited)`;

    // Check ascending order (ignore null at end)
    for (let i = 1; i < slabs.length - 1; i++) {
        if (Number(slabs[i].upTo) <= Number(slabs[i - 1].upTo))
            return `${regimeName} slabs must be in ascending order of upTo`;
    }

    return null;
}

function validateBands(bands, regimeName) {
    if (!Array.isArray(bands) || bands.length === 0)
        return `${regimeName} surcharge bands must be a non-empty array`;

    for (let i = 0; i < bands.length; i++) {
        const b = bands[i];
        const rateN = Number(b.rate);
        if (isNaN(rateN) || rateN < 0 || rateN > 1)
            return `${regimeName} band[${i}] rate must be between 0 and 1`;
        if (b.upTo !== null && b.upTo !== undefined) {
            const upToN = Number(b.upTo);
            if (isNaN(upToN) || upToN <= 0)
                return `${regimeName} band[${i}] upTo must be a positive number (or null for the last band)`;
        }
    }

    const last = bands[bands.length - 1];
    if (last.upTo !== null && last.upTo !== undefined && last.upTo !== "")
        return `${regimeName} surcharge bands: the last band must have upTo = null (unlimited)`;

    for (let i = 1; i < bands.length - 1; i++) {
        if (Number(bands[i].upTo) <= Number(bands[i - 1].upTo))
            return `${regimeName} surcharge bands must be in ascending order of upTo`;
    }

    return null;
}

// ── PUT /api/v1/tax-config/:fy — upsert config for a FY (Admin only) ─────────
export const HandleSaveTaxConfig = async (req, res) => {
    try {
        const { fy } = req.params;
        if (!fy || !/^\d{4}-\d{2}$/.test(fy))
            return res.status(400).json({ success: false, message: "fy must be in YYYY-YY format (e.g. 2025-26)" });

        // Validate FY year consistency (e.g. 2025-26, not 2025-28)
        const [startYear, endSuffix] = fy.split('-');
        if (Number(endSuffix) !== (Number(startYear) + 1) % 100)
            return res.status(400).json({ success: false, message: `Invalid FY: ${fy}. End year must be the next year (e.g. 2025-26)` });

        const { cessRate, sec206AARate, standardDeduction, rebate87ALimit, slabs, surchargeBands } = req.body;

        // Rate validations
        const cessErr = validateRate(cessRate, 'cessRate');
        if (cessErr) return res.status(400).json({ success: false, message: cessErr });
        const panErr = validateRate(sec206AARate, 'sec206AARate');
        if (panErr) return res.status(400).json({ success: false, message: panErr });

        // standardDeduction
        if (standardDeduction != null) {
            if (standardDeduction.Old != null && (isNaN(Number(standardDeduction.Old)) || Number(standardDeduction.Old) < 0))
                return res.status(400).json({ success: false, message: 'standardDeduction.Old must be >= 0' });
            if (standardDeduction.New != null && (isNaN(Number(standardDeduction.New)) || Number(standardDeduction.New) < 0))
                return res.status(400).json({ success: false, message: 'standardDeduction.New must be >= 0' });
        }

        // rebate87ALimit
        if (rebate87ALimit != null) {
            if (rebate87ALimit.Old != null && (isNaN(Number(rebate87ALimit.Old)) || Number(rebate87ALimit.Old) < 0))
                return res.status(400).json({ success: false, message: 'rebate87ALimit.Old must be >= 0' });
            if (rebate87ALimit.New != null && (isNaN(Number(rebate87ALimit.New)) || Number(rebate87ALimit.New) < 0))
                return res.status(400).json({ success: false, message: 'rebate87ALimit.New must be >= 0' });
        }

        // Slabs
        if (slabs) {
            for (const regime of ['Old', 'New']) {
                if (slabs[regime]) {
                    const err = validateSlabs(slabs[regime], `${regime} regime`);
                    if (err) return res.status(400).json({ success: false, message: err });
                }
            }
        }

        // Surcharge bands
        if (surchargeBands) {
            for (const regime of ['Old', 'New']) {
                if (surchargeBands[regime]) {
                    const err = validateBands(surchargeBands[regime], `${regime} regime`);
                    if (err) return res.status(400).json({ success: false, message: err });
                }
            }
        }

        const updaterId = req.AdminId;

        const update = { updatedBy: updaterId };
        if (cessRate != null)       update.cessRate       = cessRate;
        if (sec206AARate != null)   update.sec206AARate   = sec206AARate;
        if (standardDeduction)      update.standardDeduction = standardDeduction;
        if (rebate87ALimit)         update.rebate87ALimit = rebate87ALimit;
        if (slabs)                  update.slabs          = slabs;
        if (surchargeBands)         update.surchargeBands = surchargeBands;

        const doc = await TaxConfig.findOneAndUpdate(
            { financialYear: fy },
            { $set: update },
            { upsert: true, new: true, runValidators: true }
        );

        // Invalidate cache so next calculation picks up new values immediately.
        invalidateTaxConfig(fy);

        logAction(req, 'UPDATE', 'TaxConfig', doc._id, 'SaveTaxConfig', null, null,
            `Tax config saved for FY ${fy}`);

        return res.status(200).json({ success: true, message: `Tax configuration saved for FY ${fy}`, data: doc });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── DELETE /api/v1/tax-config/:fy — revert to statutory defaults ──────────────
export const HandleDeleteTaxConfig = async (req, res) => {
    try {
        const { fy } = req.params;
        await TaxConfig.deleteOne({ financialYear: fy });
        invalidateTaxConfig(fy);
        logAction(req, 'DELETE', 'TaxConfig', null, 'DeleteTaxConfig', null, null,
            `Tax config deleted for FY ${fy} — reverted to statutory defaults`);
        return res.status(200).json({ success: true, message: `Tax config for FY ${fy} deleted. Statutory defaults will be used.` });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
};

// Merge DB doc fields onto defaults (same logic as taxConfigCache._merge)
function _toEffective(doc) {
    const d = DEFAULT_TAX_CONFIG;
    return {
        cessRate:     doc.cessRate     ?? d.cessRate,
        sec206AARate: doc.sec206AARate ?? d.sec206AARate,
        standardDeduction: {
            Old: doc.standardDeduction?.Old ?? d.standardDeduction.Old,
            New: doc.standardDeduction?.New ?? d.standardDeduction.New,
        },
        rebate87ALimit: {
            Old: doc.rebate87ALimit?.Old ?? d.rebate87ALimit.Old,
            New: doc.rebate87ALimit?.New ?? d.rebate87ALimit.New,
        },
        slabs: {
            Old: doc.slabs?.Old?.length ? doc.slabs.Old : d.slabs.Old,
            New: doc.slabs?.New?.length ? doc.slabs.New : d.slabs.New,
        },
        surchargeBands: {
            Old: doc.surchargeBands?.Old?.length ? doc.surchargeBands.Old : d.surchargeBands.Old,
            New: doc.surchargeBands?.New?.length ? doc.surchargeBands.New : d.surchargeBands.New,
        },
    };
}
