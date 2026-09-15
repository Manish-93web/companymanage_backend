import mongoose from "mongoose";
import { tenantModel } from "../utils/modelRegistry.js";

/**
 * Per-organization weights for the Executive Insights behaviour scores.
 *
 * These scores are rule-based, interpretable heuristics — NOT predictions validated against
 * labelled outcomes, because no such labels exist in this product. That is exactly why the
 * weights live in a config document rather than as constants: what counts as "favouritism"
 * is a judgement each organization is entitled to make differently, and the numbers below
 * are Digital BrandAI's opening position, not a truth.
 *
 * Resolution is exact-org → nearest ancestor → the Digital BrandAI defaults in this file, matching the
 * hierarchy-fallback convention the rest of the codebase uses (LeaveType, StatutoryConfig).
 * An org that never opens the settings screen therefore still gets working, documented
 * defaults — nothing is disabled for want of configuration.
 *
 * Every score returned to the client ships its own factor breakdown (raw value, normalised
 * value, weight, contribution), so a score is always arguable rather than opaque.
 */

// Weights within a score are relative — they are normalised by their own sum at compute
// time, so an org can set 3/1 or 0.75/0.25 and mean the same thing. A weight of 0 removes
// that factor entirely, which is the supported way to say "we don't count this".
const ExecutiveScoreConfigSchema = new mongoose.Schema({
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true,
        unique: true,
        index: true,
    },

    // Turning this off hides the score columns entirely rather than showing zeros — an org
    // that does not want managers scored should not see a scored table at all.
    scoresEnabled: { type: Boolean, default: true },

    // An approver with a handful of decisions has no measurable pattern. Below this, every
    // score returns null (never 0) and the UI shows "not enough data".
    minDecisionsForScore: { type: Number, default: 5, min: 1 },

    // `approvalHistory[]` (the only source these scores can be computed from) is only ~79%
    // populated for older decisions — pre-trail requests carry just the legacy `approvedby`
    // scalar with no timestamp. Below this coverage %, an approver's visible decisions are too
    // small/recent-biased a sample of their real behaviour to score fairly, so every score in
    // the window is withheld (null + reason) rather than computed from a silently partial
    // denominator. `meta.coverage` is always returned regardless, so the gap stays visible.
    minCoveragePctForScoring: { type: Number, default: 80, min: 0, max: 100 },

    favouritism: {
        // How unevenly an approver treats their OWN people.
        approvalGapWeight: { type: Number, default: 0.6, min: 0 },
        turnaroundGapWeight: { type: Number, default: 0.4, min: 0 },
        // The turnaround gap in days that counts as "as uneven as it gets" (score 100 on
        // that factor). Anything beyond is clamped, so one pathological request cannot make
        // every other approver look spotless by comparison.
        turnaroundGapCapDays: { type: Number, default: 10, min: 1 },
    },

    neglect: {
        // How much an approver leaves their people waiting.
        delayedShareWeight: { type: Number, default: 0.5, min: 0 },
        avgHoldWeight: { type: Number, default: 0.3, min: 0 },
        maxHoldWeight: { type: Number, default: 0.2, min: 0 },
        avgHoldCapDays: { type: Number, default: 7, min: 1 },
        maxHoldCapDays: { type: Number, default: 21, min: 1 },
    },

    // Band boundaries on the 0–100 output. Scores below `moderateBand` read as Low.
    bands: {
        moderateBand: { type: Number, default: 34, min: 0, max: 100 },
        highBand: { type: Number, default: 67, min: 0, max: 100 },
    },
}, { timestamps: true });

/**
 * Digital BrandAI's opening position. Kept as a plain object (not just schema defaults) because it is
 * ALSO the fallback used when an org and all its ancestors have no config document at all —
 * in that case there is no document whose defaults could apply.
 */
export const DEFAULT_EXECUTIVE_SCORE_CONFIG = {
    scoresEnabled: true,
    minDecisionsForScore: 5,
    minCoveragePctForScoring: 80,
    favouritism: { approvalGapWeight: 0.6, turnaroundGapWeight: 0.4, turnaroundGapCapDays: 10 },
    neglect: { delayedShareWeight: 0.5, avgHoldWeight: 0.3, maxHoldWeight: 0.2, avgHoldCapDays: 7, maxHoldCapDays: 21 },
    bands: { moderateBand: 34, highBand: 67 },
};

export const ExecutiveScoreConfig = tenantModel("ExecutiveScoreConfig", ExecutiveScoreConfigSchema);
