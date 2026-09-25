/**
 * grievanceNumbering.js — allocates a grievance's human reference number (e.g. GRV-2026-0042).
 *
 * Reuses the `LetterNumberSeries` per-org atomic-counter pattern (GRIEVANCE_MODULE_PLAN.md
 * §2.2 — "reuses the LetterNumberSeries pattern rather than a new counter") instead of adding
 * a second numbering mechanism. Keyed on `letterTypeKey: 'grievance'`, which the letter engine
 * itself never uses, so the two never collide.
 *
 * Allocation is a single atomic `findOneAndUpdate` with `$inc` + `upsert` — never
 * read-then-write — mirroring services/LetterNumber.service.js's own concurrency handling.
 */
import { LetterNumberSeries } from '../models/LetterNumberSeries.model.js'

const SERIES_KEY = 'grievance'

export const allocateGrievanceNumber = async (organizationID, date = new Date()) => {
    const cycle = String(date.getFullYear())

    let doc
    try {
        doc = await LetterNumberSeries.findOneAndUpdate(
            { organizationID, letterTypeKey: SERIES_KEY, counterCycle: cycle },
            {
                $inc: { counter: 1 },
                $set: { lastAllocatedAt: date },
                $setOnInsert: { organizationID, letterTypeKey: SERIES_KEY, counterCycle: cycle },
            },
            { new: true, upsert: true, setDefaultsOnInsert: true },
        )
    } catch (err) {
        // Duplicate key = a row for this org exists under a DIFFERENT (now-stale) cycle —
        // the year has just rolled over. Reset it, guarded on the OLD cycle so only one
        // concurrent caller performs the reset.
        if (err?.code !== 11000) throw err

        doc = await LetterNumberSeries.findOneAndUpdate(
            { organizationID, letterTypeKey: SERIES_KEY, counterCycle: { $ne: cycle } },
            { $set: { counter: 1, counterCycle: cycle, lastAllocatedAt: date } },
            { new: true },
        )
        if (!doc) {
            // Someone else rolled the cycle over first — take a normal number from the new row.
            doc = await LetterNumberSeries.findOneAndUpdate(
                { organizationID, letterTypeKey: SERIES_KEY, counterCycle: cycle },
                { $inc: { counter: 1 }, $set: { lastAllocatedAt: date } },
                { new: true },
            )
        }
        if (!doc) throw new Error('Could not allocate a grievance number — please retry')
    }

    return `GRV-${cycle}-${String(doc.counter).padStart(4, '0')}`
}
