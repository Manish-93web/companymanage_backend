import mongoose from 'mongoose';
import { tenantModel } from '../utils/modelRegistry.js';

/**
 * LetterNumberSeries — the per-organisation reference-number counter for a letter type.
 *
 * WHY THIS IS A SEPARATE COLLECTION
 * ---------------------------------
 * The counter originally lived on `LetterType.numbering.counter`. That was wrong in a
 * way that would not have thrown:
 *
 *   The 15 shipped letter types are system defaults — `organizationID: null`,
 *   `isSystemDefault: true` — i.e. ONE document shared by every tenant. An org is not
 *   required to clone a type before issuing from it. So two tenants issuing offer
 *   letters would have `$inc`-ed the SAME counter, and each would see a gapped series
 *   (…/0001, /0004, /0009) printed on legal documents — while the gaps leak the other
 *   tenant's issuance volume. The unique index on {organizationID, referenceNumber} is
 *   per-org, so it would never have caught the collision; the numbering would just have
 *   been quietly wrong.
 *
 * Keying the counter on (organizationID, letterTypeKey) makes the series inherently
 * per-tenant even when the letter type itself is shared or inherited from a parent org.
 *
 * KEYED BY `letterTypeKey`, NOT `letterTypeID`, deliberately: an org that later clones a
 * system type to customise it must CONTINUE its existing series rather than restart at
 * 1 — the clone is a new _id but the same logical series.
 *
 * Allocation must be atomic. Use findOneAndUpdate with $inc and upsert:true; never
 * read-then-write. See Docs/LETTER_TEMPLATE_ENGINE_PLAN.md §4.1.
 */
const LetterNumberSeriesSchema = new mongoose.Schema({
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true,
        index: true,
    },
    // The LetterType.key this series belongs to ('offer', 'appointment', …).
    letterTypeKey: { type: String, required: true, trim: true },

    // Last allocated sequence number. Advanced ONLY via $inc.
    counter: { type: Number, default: 0, min: 0 },

    // The reset cycle this counter currently belongs to ('2026-27' | '2026' | '').
    // When the allocator computes a different current cycle it resets counter to 0 and
    // stamps the new cycle, in the same atomic update.
    counterCycle: { type: String, default: '' },

    lastAllocatedAt: { type: Date, default: null },
}, { timestamps: true });

// One series per org per letter-type key — also the concurrency guarantee for the
// upsert in the allocator.
LetterNumberSeriesSchema.index({ organizationID: 1, letterTypeKey: 1 }, { unique: true });

export const LetterNumberSeries = tenantModel('LetterNumberSeries', LetterNumberSeriesSchema);
