/**
 * taxConfigCache.js
 *
 * Loads tax configuration (slabs, surcharge bands, cess, §206AA rate, standard deduction,
 * 87A rebate limit) from DB for a given financial year, with an in-memory cache.
 *
 * Falls back to hardcoded statutory defaults when no DB record exists for that FY.
 * Cache is invalidated when Admin saves a new config (call invalidateTaxConfig).
 */

import { TaxConfig } from '../models/TaxConfig.model.js';

// ─── Hardcoded statutory defaults (FY 2025-26 Finance Bill) ─────────────────
// These are used when no DB record has been saved for a given FY.
export const DEFAULT_TAX_CONFIG = Object.freeze({
    cessRate:     0.04,
    sec206AARate: 0.20,
    standardDeduction: Object.freeze({ Old: 50000,  New: 75000  }),
    rebate87ALimit:    Object.freeze({ Old: 500000, New: 1200000 }),
    slabs: Object.freeze({
        Old: Object.freeze([
            { upTo:  250000, rate: 0.00, base: 0      },
            { upTo:  500000, rate: 0.05, base: 0      },
            { upTo: 1000000, rate: 0.20, base: 12500  },
            { upTo:    null, rate: 0.30, base: 112500 },
        ]),
        // FY 2025-26 (Budget Feb 2025) New-regime slabs — full rebate up to ₹12L taxable.
        New: Object.freeze([
            { upTo:  400000, rate: 0.00, base: 0      },
            { upTo:  800000, rate: 0.05, base: 0      },
            { upTo: 1200000, rate: 0.10, base: 20000  },
            { upTo: 1600000, rate: 0.15, base: 60000  },
            { upTo: 2000000, rate: 0.20, base: 120000 },
            { upTo: 2400000, rate: 0.25, base: 200000 },
            { upTo:    null, rate: 0.30, base: 300000 },
        ]),
    }),
    surchargeBands: Object.freeze({
        Old: Object.freeze([
            { upTo:  5000000, rate: 0    },
            { upTo: 10000000, rate: 0.10 },
            { upTo: 20000000, rate: 0.15 },
            { upTo: 50000000, rate: 0.25 },
            { upTo:     null, rate: 0.37 },
        ]),
        New: Object.freeze([
            { upTo:  5000000, rate: 0    },
            { upTo: 10000000, rate: 0.10 },
            { upTo: 20000000, rate: 0.15 },
            { upTo:     null, rate: 0.25 },
        ]),
    }),
});

// ─── In-memory cache (fy → config object) ────────────────────────────────────
const _cache = new Map();

/**
 * Get the tax config for a financial year.
 * Returns DB config if one exists, otherwise returns DEFAULT_TAX_CONFIG.
 * Result is cached in memory until invalidated.
 */
export async function getTaxConfig(fy) {
    if (!fy) return DEFAULT_TAX_CONFIG;
    if (_cache.has(fy)) return _cache.get(fy);

    try {
        const doc = await TaxConfig.findOne({ financialYear: fy }).lean();
        const cfg = doc ? _merge(doc) : DEFAULT_TAX_CONFIG;
        _cache.set(fy, cfg);
        return cfg;
    } catch {
        return DEFAULT_TAX_CONFIG;
    }
}

/**
 * Invalidate the cache for a specific FY (or all FYs if fy is omitted).
 * Call this after Admin saves a new config.
 */
export function invalidateTaxConfig(fy) {
    if (fy) _cache.delete(fy);
    else _cache.clear();
}

// Merge DB doc onto defaults — any missing/empty field falls back to default.
function _merge(doc) {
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
