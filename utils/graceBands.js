/**
 * graceBands.js
 *
 * Tiered grace-bands late-coming policy (greytHR / Keka style).
 *
 * SINGLE source of truth for band resolution — shared by BOTH the attendance
 * engine (utils/monthlyAttendanceEngine.js, which turns a late arrival into a
 * day status) and the salary engine (utils/salaryEngine.js, which turns it into
 * a pay penalty). Keeping the logic here guarantees the two never diverge.
 *
 * Model shape (WorkingHours.graceBands[], optionally overridden on Shift):
 *   lateComingMode: 'Simple' | 'Bands'   ('Simple' = legacy flat grace + count penalty)
 *   graceBands[]:   ordered minute-bands, each with a consequence.
 *   lateCycle:      'Monthly' | 'Weekly'  (free-count reset window)
 *   ignoreIfEffectiveHoursMet: bool       (Keka: full effective day worked ⇒ no penalty)
 *
 * In 'Bands' mode the flat `graceMinutes` is NOT applied — the mildest
 * ("Allowed") band IS the grace window (its `monthlyFreeCount` is the number of
 * tolerated late arrivals per cycle before it escalates).
 *
 * Behaviour confirmed with the client (2026-07-15):
 *   - Free-count exhausted ⇒ escalate to BOTH an attendance mark AND a pay penalty.
 *   - Band status vs hours-worked status ⇒ the MORE SEVERE wins.
 *   - ignoreIfEffectiveHoursMet defaults OFF (strict).
 */

const STATUS_SEVERITY = { "Present": 0, "Half-Day": 1, "Absent": 2 };

// Map a band consequence / escalation token to the attendance status it forces.
// 'Allowed' and 'LOP' never change the day status (LOP is a pay-only penalty).
const consequenceToStatus = (token) => {
    if (token === "HalfDay") return "Half-Day";
    if (token === "FullDay") return "Absent";
    return null;
};

// Default LOP fraction (in days) when a band forces a pay penalty but the admin
// left `deductionDays` at 0.
const defaultDeduction = (token) => {
    if (token === "HalfDay") return 0.5;
    if (token === "FullDay" || token === "LOP") return 1.0;
    return 0;
};

/**
 * Resolve the effective band config for a day. A Shift that opts into 'Bands'
 * with its own `graceBands` overrides the org WorkingHours (mirrors how
 * `graceMinutes` already resolves shift-over-org).
 */
export const resolveGraceBandConfig = (orgWhc, shift = null) => {
    const shiftOverrides = shift?.lateComingMode === "Bands" && shift?.graceBands?.length;
    const src = shiftOverrides ? shift : orgWhc;
    const mode = src?.lateComingMode || "Simple";

    if (mode !== "Bands" || !src?.graceBands?.length) {
        return { mode: "Simple", bands: [] };
    }

    const bands = [...src.graceBands]
        .map((b) => (typeof b.toObject === "function" ? b.toObject() : b))
        .sort((a, b) => (a.fromMin ?? 0) - (b.fromMin ?? 0));

    return {
        mode: "Bands",
        bands,
        cycle: src.lateCycle || orgWhc?.lateCycle || "Monthly",
        ignoreIfEffectiveHoursMet: !!(src.ignoreIfEffectiveHoursMet ?? orgWhc?.ignoreIfEffectiveHoursMet),
    };
};

/**
 * Find the band whose [fromMin, toMin) contains `lateByMin`.
 * Returns null when the arrival is on-time/early (lateByMin <= 0) or no band matches.
 * Bands are assumed pre-sorted ascending by fromMin (resolveGraceBandConfig does this).
 */
export const classifyLateBand = (lateByMin, bands) => {
    if (!(lateByMin > 0) || !bands?.length) return null;
    for (const b of bands) {
        const from = b.fromMin ?? 0;
        const to = (b.toMin === null || b.toMin === undefined) ? Infinity : b.toMin;
        if (lateByMin >= from && lateByMin < to) return b;
    }
    return null;
};

/**
 * Cycle bucket key for the free-count reset. `date` may be a UTC-midnight Date.
 * Weekly buckets by ISO week (Monday-anchored); Monthly by calendar month.
 */
export const cycleKeyFor = (date, cycle) => {
    const d = new Date(date);
    if (cycle === "Weekly") {
        const dow = (d.getUTCDay() + 6) % 7; // Mon = 0
        const monday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - dow));
        return `W:${monday.getUTCFullYear()}-${monday.getUTCMonth()}-${monday.getUTCDate()}`;
    }
    return `M:${d.getUTCFullYear()}-${d.getUTCMonth()}`;
};

/**
 * Resolve a single late day into a concrete outcome. Mutates `freeUsed`
 * (Map<cycleKey, count>) so the caller can track the monthly/weekly allowance
 * as it walks the days IN DATE ORDER.
 *
 * @returns {{ isLate:boolean, label:string|null, statusMark:string|null,
 *             payPenaltyDays:number, escalated:boolean }}
 *   statusMark     — attendance status the band forces (null = no change).
 *   payPenaltyDays — extra LOP fraction (days) for salary, SEPARATE from statusMark.
 */
export const resolveBandOutcome = ({ lateByMin, band, date, cfg, freeUsed, effectiveHoursMet }) => {
    const NONE = { isLate: false, label: null, statusMark: null, payPenaltyDays: 0, escalated: false };
    if (!band) return NONE;

    const countsAsLate = band.countsAsLate !== false;
    const label = band.label || null;

    // Keka-style waiver: a full effective day worked ⇒ no status/pay penalty
    // (still flagged as late). Default OFF, so usually skipped.
    if (cfg.ignoreIfEffectiveHoursMet && effectiveHoursMet) {
        return { isLate: countsAsLate, label, statusMark: null, payPenaltyDays: 0, escalated: false };
    }

    if (band.consequence === "Allowed") {
        const free = band.monthlyFreeCount;
        // Unlimited allowance — a tolerated late, never penalised.
        if (free === null || free === undefined) {
            return { isLate: countsAsLate, label, statusMark: null, payPenaltyDays: 0, escalated: false };
        }
        const key = cycleKeyFor(date, cfg.cycle);
        const used = (freeUsed.get(key) || 0) + 1;
        freeUsed.set(key, used);
        if (used <= free) {
            // Within the free allowance for this cycle.
            return { isLate: countsAsLate, label, statusMark: null, payPenaltyDays: 0, escalated: false };
        }
        // Allowance exhausted → escalate. Client confirmed BOTH: attendance mark + pay penalty.
        const escToken = band.escalateTo || "HalfDay";
        const statusMark = band.markStatus || consequenceToStatus(escToken);
        const payPenaltyDays = band.deductionDays > 0 ? band.deductionDays : defaultDeduction(escToken);
        return { isLate: countsAsLate, label, statusMark, payPenaltyDays, escalated: true };
    }

    // Explicit consequence band (HalfDay / FullDay / LOP).
    const statusMark = band.markStatus || consequenceToStatus(band.consequence);
    const payPenaltyDays = band.deductionDays > 0
        ? band.deductionDays
        : (band.consequence === "LOP" ? defaultDeduction("LOP") : 0);
    return { isLate: countsAsLate, label, statusMark, payPenaltyDays, escalated: false };
};

/**
 * Minutes after shift start at which a STILL-MISSING check-in is treated as Absent for
 * live/intra-day consumers (the WhatsApp attendance digest). Derived from the SAME policy
 * the attendance + salary engines use, so the digest can never disagree with the payslip.
 *
 * Resolution (mirrors resolveGraceBandConfig's shift-over-org precedence):
 *   Bands mode  → fromMin of the first band whose consequence is "FullDay" (arriving that
 *                 late already costs the whole day, so waiting longer changes nothing).
 *                 If the org defined no FullDay band, the last (most severe) band's fromMin.
 *   Simple mode → the flat grace window: shift.graceMinutes, else org graceMinutes.
 *
 * NOTE: "Allowed" bands with an `escalateTo` of FullDay are deliberately NOT used as the
 * cutoff — escalation depends on per-employee free-count state that only a full-cycle walk
 * can know, which an intra-day digest has no basis to evaluate.
 *
 * @returns {number} minutes (>= 0). 0 when nothing is configured anywhere.
 */
export const resolveAbsentCutoffMinutes = (orgWhc, shift = null) => {
    const cfg = resolveGraceBandConfig(orgWhc, shift);

    if (cfg.mode === "Bands" && cfg.bands.length) {
        const fullDay = cfg.bands.find((b) => consequenceToStatus(b.consequence) === "Absent");
        const chosen = fullDay || cfg.bands[cfg.bands.length - 1];
        return Math.max(0, chosen.fromMin ?? 0);
    }

    // Simple mode — shift override wins over the org default, same as graceMinutes elsewhere.
    const shiftGrace = shift?.graceMinutes;
    if (typeof shiftGrace === "number" && shiftGrace >= 0) return shiftGrace;
    const orgGrace = orgWhc?.graceMinutes;
    if (typeof orgGrace === "number" && orgGrace >= 0) return orgGrace;
    return 0;
};

/** More-severe-wins merge of two attendance statuses (Present < Half-Day < Absent). */
export const moreSevereStatus = (a, b) => {
    if (!a) return b;
    if (!b) return a;
    return (STATUS_SEVERITY[a] ?? 0) >= (STATUS_SEVERITY[b] ?? 0) ? a : b;
};

/**
 * Display-side convenience: resolve ONE day's band-adjusted status/late for the
 * read grids (Detailed Report, attendance grids, heatmap). Pure — the caller owns
 * the per-employee `freeUsed` Map and MUST feed days in ascending date order for
 * the monthly free-count to be correct.
 *
 * Returns the raw `statusMark` ('Half-Day' | 'Absent' | null) rather than a
 * merged status, so each caller can apply more-severe-wins in its OWN status
 * vocabulary (grids use 'Half Day' with a space, the engine uses 'Half-Day').
 *
 * @returns null when not in Bands mode (caller keeps its flat result), else
 *   { statusMark, isLate, lateMinutes, lateBandApplied }.
 */
export const resolveDayBandStatus = ({ bandCfg, rawLateByMin, effectiveHoursMet, date, freeUsed }) => {
    if (!bandCfg || bandCfg.mode !== "Bands") return null;
    const band = classifyLateBand(rawLateByMin, bandCfg.bands);
    const outcome = resolveBandOutcome({
        lateByMin: rawLateByMin, band, date, cfg: bandCfg, freeUsed,
        effectiveHoursMet: !!effectiveHoursMet,
    });
    const statusMark = (outcome.statusMark === "Half-Day" || outcome.statusMark === "Absent")
        ? outcome.statusMark : null;
    return {
        statusMark,
        isLate: outcome.isLate,
        lateMinutes: outcome.isLate ? Math.max(0, Math.round(rawLateByMin)) : 0,
        lateBandApplied: band
            ? { label: outcome.label, consequence: band.consequence, statusMark: outcome.statusMark, escalated: outcome.escalated, color: band.color || "" }
            : null,
    };
};

/**
 * Lower bound (UTC midnight) to which a grid must expand its band pre-pass so the
 * monthly/weekly free-count is accurate for PARTIAL date ranges. Walking only the
 * requested range would reset the free-count mid-cycle; instead we prepend every
 * day back to whichever is earlier — the 1st of the range-start's month, or 7 days
 * before it (covers a week that straddles a month boundary). Prefix days advance
 * the counter but are never displayed.
 */
export const bandCycleFloor = (rangeStartDate) => {
    const d = new Date(rangeStartDate);
    const firstOfMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
    const weekFloor = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - 7));
    return firstOfMonth < weekFloor ? firstOfMonth : weekFloor;
};

/** Sensible default band set matching the client's 10/20-minute example. */
export const DEFAULT_GRACE_BANDS = [
    { label: "Allowed", fromMin: 0, toMin: 10, consequence: "Allowed", monthlyFreeCount: 7, escalateTo: "HalfDay", deductionDays: 0.5, color: "#3b82f6" },
    { label: "Half-Day zone", fromMin: 10, toMin: 20, consequence: "HalfDay", deductionDays: 0, color: "#eab308" },
    { label: "Full-Day loss", fromMin: 20, toMin: null, consequence: "FullDay", deductionDays: 0, color: "#ef4444" },
];
