/**
 * assetNumbering.js — allocates an asset's human reference code (e.g. AST-IT-0041).
 *
 * Reuses the `LetterNumberSeries` per-org atomic-counter pattern (same as
 * utils/grievanceNumbering.js) instead of a new counter mechanism. Keyed on
 * `letterTypeKey: 'asset-<categoryCode>'` — one series PER CATEGORY per org, matching the
 * "AST-IT-0041" shape in Docs/ASSETS_HELPDESK_MODULE_PLAN.md §A2 (the category is part of the
 * code, so its sequence is separate from every other category's).
 *
 * Deliberately NO year-based counterCycle rollover (unlike grievanceNumbering.js) — an asset
 * tag is a permanent equipment label, not a per-year case reference; resetting it every January
 * would produce duplicate codes for physically different assets.
 *
 * Allocation is a single atomic `findOneAndUpdate` with `$inc` + `upsert` — never
 * read-then-write.
 */
import { LetterNumberSeries } from '../models/LetterNumberSeries.model.js'

export const allocateAssetCode = async (organizationID, categoryCode) => {
    const letterTypeKey = `asset-${categoryCode}`

    const doc = await LetterNumberSeries.findOneAndUpdate(
        { organizationID, letterTypeKey },
        {
            $inc: { counter: 1 },
            $set: { lastAllocatedAt: new Date() },
            $setOnInsert: { organizationID, letterTypeKey, counterCycle: '' },
        },
        { new: true, upsert: true, setDefaultsOnInsert: true },
    )

    return `AST-${String(categoryCode).toUpperCase()}-${String(doc.counter).padStart(4, '0')}`
}
