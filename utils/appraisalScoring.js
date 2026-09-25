/**
 * Pure scoring maths shared by the appraisal controllers.
 *
 * Extracted here (not duplicated) when 360° peer review made PeerReview.controller.js need
 * the same weighted-average logic Appraisal.controller.js already had. This codebase has no
 * controller-to-controller imports, and two copies of a scoring formula is precisely the
 * drift the §5b-i audit round was full of.
 *
 * Everything in this file is pure: no models, no req, no I/O.
 * See Docs/APPRAISAL_MODULE_ROADMAP.md §5c.
 */

export const clampWeight = (w) => Math.max(0, Math.min(100, Number(w) || 0))

/**
 * Weighted score (0–100) across an array of scored rows.
 *
 * Works unchanged on kpiScores, goalScores and peerScores because all three deliberately
 * share the same { weightage, maxScore, <scoreField> } shape.
 *
 * Rows with no value in `scoreField` are skipped entirely — they drop out of the
 * denominator rather than counting as zero, so a half-filled review is scored on what was
 * actually filled. Returns null when nothing was scored at all.
 *
 * @param rows       array of { weightage, maxScore, [scoreField] }
 * @param scoreField 'selfScore' | 'managerScore' | 'hrAdjustedScore' | 'peerScore'
 */
export const computeWeightedScore = (rows, scoreField) => {
    let totalWeight = 0
    let weightedSum = 0
    for (const k of (rows || [])) {
        const score = k[scoreField]
        if (score !== null && score !== undefined && !isNaN(score)) {
            weightedSum += (score / k.maxScore) * k.weightage
            totalWeight += k.weightage
        }
    }
    if (totalWeight === 0) return null
    return parseFloat(((weightedSum / totalWeight) * 100).toFixed(2))
}

const halfHasValue = (h) => h && h.value !== null && h.value !== undefined && !isNaN(h.value)

/**
 * Blend N independently-weighted halves of a rating into one 0–100 score.
 *
 * `halves` is ordered, and halves[0] is the BASELINE half (the template KPI criteria) —
 * see the fallback below. Each entry is { value, weight }.
 *
 * A missing half never drags the score down: the halves that DO have values renormalize
 * across their own weights, because "this employee recorded no goals" must not read as
 * "this employee scored zero". A half weighted 0 never contributes, whatever its value.
 *
 * Generalized from the original two-half (KPI + goals) version when 360° peer review added
 * a third. Returns identical results to that version for every input when the peer weight
 * is 0, which is every pre-§5c appraisal.
 */
export const blendWeightedHalves = (halves) => {
    const weighted = halves.filter(h => halfHasValue(h) && clampWeight(h.weight) > 0)
    if (weighted.length) {
        const totalWeight = weighted.reduce((s, h) => s + clampWeight(h.weight), 0)
        // Each term is divided by the total BEFORE summing, reproducing the exact operation
        // order of the original two-half formula (`kpi × w/100 + goal × gw/100`). Summing
        // first and dividing once is mathematically identical but lands on the other side of
        // the rounding boundary for inputs like (1, 60.5, 15) — 9.92 vs 9.93. A 0.01 drift is
        // invisible until a score sits exactly on an incrementRules band edge, at which point
        // it silently changes someone's increment. Not worth the tidier expression.
        const blended = weighted.reduce((s, h) => s + (Number(h.value) * clampWeight(h.weight)) / totalWeight, 0)
        return parseFloat(blended.toFixed(2))
    }
    // Nothing carrying weight has a value — e.g. goalWeightage 100 on an appraisal where
    // no goals were ever recorded. Fall back to the baseline half rather than null: a
    // config that puts all the weight on a half nobody filled must not leave the appraisal
    // permanently unapprovable. Deliberately does NOT scan the other halves — a half
    // explicitly weighted 0 was excluded on purpose and must stay excluded.
    return halfHasValue(halves[0]) ? parseFloat(Number(halves[0].value).toFixed(2)) : null
}

// ─── 9-box grid banding (roadmap gap #5, §5d) ─────────────────────────────────

/**
 * Performance band from a 0–100 rating score. Fixed thirds, deliberately NOT configurable:
 * the grid has to mean the same thing in every org for a group-level portfolio view of it
 * to be worth anything.
 */
export const performanceBand = (score) => {
    if (score === null || score === undefined || isNaN(score)) return null
    const s = Number(score)
    if (s < 60) return "Low"
    if (s < 80) return "Medium"
    return "High"
}

/**
 * Potential band from the manager's fixed 1–5 potential rating.
 * Effective potential is `hrPotentialRating ?? potentialRating` — resolve that before
 * calling, the same way finalGrade already overrides originalGrade on the performance axis.
 */
export const potentialBand = (rating) => {
    if (rating === null || rating === undefined || isNaN(rating)) return null
    const r = Number(rating)
    if (r <= 2) return "Low"
    if (r <= 3) return "Medium"
    return "High"
}

/**
 * Standard 9-box cell names, indexed [potentialBand][performanceBand].
 * These are the conventional labels used by Keka/Darwinbox and the wider talent-management
 * literature — kept verbatim so the grid reads as familiar to an HR who has used either.
 */
export const NINE_BOX_LABELS = {
    High:   { Low: "Potential Gem",      Medium: "High Potential",   High: "Star" },
    Medium: { Low: "Inconsistent Player", Medium: "Core Player",     High: "High Performer" },
    Low:    { Low: "Risk",                Medium: "Average Performer", High: "Solid Performer" },
}

/** The 9-box cell for one appraisal, or null when either axis is unrated. */
export const nineBoxCell = (ratingScore, potentialRating) => {
    const perf = performanceBand(ratingScore)
    const pot = potentialBand(potentialRating)
    if (!perf || !pot) return null
    return { performanceBand: perf, potentialBand: pot, label: NINE_BOX_LABELS[pot][perf] }
}
