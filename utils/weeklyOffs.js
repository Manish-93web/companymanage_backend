/**
 * weeklyOffs.js — SINGLE SOURCE OF TRUTH for weekly-off resolution.
 *
 * Supersedes the (previously ~10) duplicated frequency parsers spread across
 * models/controllers/engines. Everything weekly-off related must go through here.
 *
 * Concepts
 * ────────
 *  Rule        : { day: "Saturday", frequency: "All" | "1st" | "2nd, 4th" | "Last", offType: "Full" | "Half" }
 *                offType is optional — missing/unknown ⇒ "Full" (backward compatible).
 *                "Half" = half-working day (Keka/greytHR "half day week-off"): the employee
 *                is expected to work HALF the standard hours; missing it costs 0.5 day.
 *  Version     : { effectiveFrom: Date, weeklyOffs: [Rule] } — org-level effective-dated rule sets
 *                stored on WorkingHours.weeklyOffVersions. The set whose effectiveFrom is the
 *                latest one ≤ the queried date wins. WorkingHours.weeklyOffs always mirrors the
 *                CURRENTLY effective set (so legacy "today" consumers keep working unchanged).
 *
 * Boolean semantics (IMPORTANT)
 * ─────────────────────────────
 *  Every boolean helper here answers "is this a FULL weekly off?". A Half week-off day is a
 *  WORKING day for check-in blocking, dashboards, comp-off scans, leave-day skipping, etc.
 *  Only the attendance/payroll engines care about "Half" — they use getWeeklyOffType*().
 *
 * "Last" frequency
 * ────────────────
 *  Uses the correct "date + 7 days crosses the month" test (true last occurrence of that
 *  weekday). The old week-number-equality variant missed the last occurrence whenever it
 *  fell in the second-to-last week row (e.g. a 30-day month starting on Monday).
 */

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Week-of-month (1-indexed, calendar-row based) — kept for "1st".."5th" tokens. */
export const getWeekOfMonth = (date) => {
    const firstDayOfWeek = new Date(date.getFullYear(), date.getMonth(), 1).getDay();
    return Math.ceil((date.getDate() + firstDayOfWeek) / 7);
};

/** True if `date` is the LAST occurrence of its weekday in its month. */
const isLastOccurrenceOfWeekday = (date) => {
    const nextWeek = new Date(date);
    nextWeek.setDate(date.getDate() + 7);
    return nextWeek.getMonth() !== date.getMonth();
};

/** Does a single rule's frequency string match this date? (day already matched by caller) */
const frequencyMatches = (date, frequency) => {
    if (!frequency || frequency === "All") return true;
    const weekNum = getWeekOfMonth(date);
    return frequency.split(",").map((f) => f.trim()).some((freq) => {
        if (/^last$/i.test(freq)) return isLastOccurrenceOfWeekday(date);
        const weekNumber = parseInt(freq.replace(/\D/g, ""), 10);
        return !isNaN(weekNumber) && weekNum === weekNumber;
    });
};

/**
 * Match `date` against a plain rules array.
 * @returns {"Full"|"Half"|null} — if BOTH a Full and a Half rule match the same date,
 *          Full wins (the stronger "off" is honoured).
 */
export const getWeeklyOffType = (date, rules) => {
    if (!rules?.length) return null;
    const dayName = DAY_NAMES[date.getDay()];
    let found = null;
    for (const rule of rules) {
        if (rule.day !== dayName) continue;
        if (!frequencyMatches(date, rule.frequency)) continue;
        if (rule.offType !== "Half") return "Full";   // missing/"Full"/unknown ⇒ Full
        found = "Half";
    }
    return found;
};

/** Boolean: FULL weekly off only (Half = working day). */
export const isFullWeeklyOff = (date, rules) => getWeeklyOffType(date, rules) === "Full";

/** Y-M-D ordinal for date comparison. `utc` — read UTC components (stored calendar dates). */
const dayKey = (d, utc) =>
    utc ? d.getUTCFullYear() * 10000 + d.getUTCMonth() * 100 + d.getUTCDate()
        : d.getFullYear() * 10000 + d.getMonth() * 100 + d.getDate();

/**
 * Resolve the org OR employee rule set effective ON `date`.
 * @param {Object} whcLike — anything carrying { weeklyOffs, weeklyOffVersions } (doc or lean) —
 * a WorkingHours config or an Employee doc, the two shapes are identical.
 * Versions' effectiveFrom are stored as UTC-midnight calendar dates; `date` is a local
 * engine-iteration date — both are compared as calendar days.
 * No versions ⇒ legacy behaviour (the flat weeklyOffs array applies to all dates).
 */
export const resolveWeeklyOffsForDate = (whcLike, date) => {
    if (!whcLike) return [];
    if (Array.isArray(whcLike)) return whcLike; // legacy callers pass the raw rules array
    const versions = whcLike.weeklyOffVersions;
    if (versions?.length) {
        const key = dayKey(date, false);
        let best = null;
        for (const v of versions) {
            if (!v?.effectiveFrom) continue;
            const vKey = dayKey(new Date(v.effectiveFrom), true);
            if (vKey <= key && (!best || vKey > best.key)) best = { key: vKey, weeklyOffs: v.weeklyOffs };
        }
        if (best) return best.weeklyOffs || [];
        // date precedes every version → fall through to the flat set (pre-versioning era)
    }
    return whcLike.weeklyOffs || [];
};

/**
 * Per-employee weekly-off TYPE for a date, honouring the codebase-wide precedence:
 *   1. Personal employee.weeklyOffs — if any defined ON THIS DATE they are the SOLE
 *      source (no org fallback). Effective-dated via weeklyOffVersions when present.
 *   2. Org WorkingHours rules — version-aware via resolveWeeklyOffsForDate.
 *   3. Nothing configured → working day (never invent a "Sunday default").
 * @param {Date} date
 * @param {Array|Object} empWeeklyOffsOrDoc — EITHER the raw employee.weeklyOffs array
 *        (legacy, non-versioned — kept for callers not yet migrated) OR the employee
 *        doc/lean-object itself (carrying weeklyOffs + weeklyOffVersions) for
 *        effective-dated resolution.
 * @param {Array|Object} orgWhcLike — WorkingHours doc/lean object, or a raw array.
 * @returns {"Full"|"Half"|null}
 */
export const getWeeklyOffTypeForEmployee = (date, empWeeklyOffsOrDoc, orgWhcLike) => {
    const empRules = resolveWeeklyOffsForDate(empWeeklyOffsOrDoc, date);
    if (empRules?.length) return getWeeklyOffType(date, empRules);
    return getWeeklyOffType(date, resolveWeeklyOffsForDate(orgWhcLike, date));
};

/** Boolean wrapper: FULL weekly off only. */
export const isFullWeeklyOffForEmployee = (date, empWeeklyOffs, orgWhcLike) =>
    getWeeklyOffTypeForEmployee(date, empWeeklyOffs, orgWhcLike) === "Full";

/**
 * Whether `date` falls inside the employee's post-joining weekly-off waiting
 * period, per the org's WorkingHours config AND the employee's own override.
 * Pure — no DB calls, mirrors utils/probationResolver.js's derive-don't-store
 * pattern: never write this back to Employee, always recompute.
 *
 * `employee.weeklyOffEligibility` ("Default"|"Exempt"|"Gated") is the per-employee
 * exception to the org's on/off setting — same idiom as employee.attendanceTracking
 * overriding WorkingHours.attendanceTrackingDefault. "Exempt" always wins (never
 * gated, even if the org has it on); "Gated" forces the check even if the org's
 * `weeklyOffEligibilityEnabled` is off. In both override cases the waiting-DAYS
 * count and treatment still come from the org config — only whether the gate
 * applies at all is per-employee.
 * @param {Date} date
 * @param {Object} employee — needs .joiningDate and .weeklyOffEligibility
 * @param {Object} orgWhcLike — WorkingHours doc/lean carrying the 3 eligibility fields
 * @returns {boolean} true = still inside the waiting period on `date`
 */
export const isWithinWeeklyOffWaitingPeriod = (date, employee, orgWhcLike) => {
    const empOverride = employee?.weeklyOffEligibility;
    if (empOverride === 'Exempt') return false;
    if (empOverride !== 'Gated' && !orgWhcLike?.weeklyOffEligibilityEnabled) return false;
    const waitDays = Number(orgWhcLike?.weeklyOffEligibilityWaitingDays);
    if (!Number.isFinite(waitDays) || waitDays <= 0) return false;
    if (!employee?.joiningDate) return false; // no joining date on record — never invent a threshold
    const join = new Date(employee.joiningDate);
    if (isNaN(join.getTime())) return false;
    // `join` is a STORED calendar date (read via UTC getters, like dayKey(d, true) above) —
    // `date` is the caller's engine-iteration date, always itself UTC-midnight-constructed
    // (Date.UTC(year, month, day)) by every call site, so its LOCAL getters already return
    // that same calendar day (like dayKey(d, false)). Same utc/local distinction this file's
    // dayKey() documents; do not "simplify" both sides to the same getter set.
    const joinUtc = Date.UTC(join.getUTCFullYear(), join.getUTCMonth(), join.getUTCDate());
    const dateUtc = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
    return dateUtc < joinUtc + waitDays * 86400000;
};


export const VALID_WO_DAYS = DAY_NAMES;
export const VALID_WO_FREQUENCIES = ["All", "1st", "2nd", "3rd", "4th", "5th", "Last"];
export const VALID_WO_OFF_TYPES = ["Full", "Half"];

/**
 * Validate a weeklyOffs rules array (shared by WorkingHours + Employee write paths).
 * @returns {string|null} error message, or null when valid.
 */
export const validateWeeklyOffRules = (rules) => {
    if (rules == null) return null;
    if (!Array.isArray(rules)) return "weeklyOffs must be an array";
    for (const rule of rules) {
        if (!rule?.day || !VALID_WO_DAYS.includes(rule.day))
            return `Invalid weekly off day: ${rule?.day}`;
        if (rule.frequency) {
            const bad = rule.frequency.split(",").map((f) => f.trim())
                .find((f) => !VALID_WO_FREQUENCIES.includes(f));
            if (bad) return `Invalid weekly off frequency: ${bad}`;
        }
        if (rule.offType && !VALID_WO_OFF_TYPES.includes(rule.offType))
            return `Invalid weekly off type: ${rule.offType} (allowed: Full, Half)`;
    }
    return null;
};

/** Normalize a rule array to just the persisted shape (drops any extraneous client fields). */
const normalizeWoRules = (rules) =>
    (rules || []).map((w) => ({ day: w.day, frequency: w.frequency || "All", offType: w.offType || "Full" }));

/** Date → UTC-midnight, or null if unparsable. */
export const toUtcMidnight = (v) => {
    const d = new Date(v);
    return isNaN(d.getTime()) ? null : new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
};

/**
 * Compute the persistence fragment for an effective-dated weekly-off change on ONE
 * employee. Mirrors WorkingHours.controller.js HandleUpdateWorkingHours's algorithm
 * exactly, generalized to any single doc carrying {weeklyOffs, weeklyOffVersions}:
 *  - no effectiveFrom AND no prior version history ⇒ plain flat overwrite (unchanged
 *    legacy path — behaviour for anyone not using this feature is untouched).
 *  - effectiveFrom given, OR the doc already has version history ⇒ versioned:
 *      • first-ever versioned save snapshots the CURRENT flat set as an
 *        effectiveFrom:new Date(0) baseline, so every historical date keeps resolving
 *        to what was actually in force before this change.
 *      • same-day resave replaces the matching version (edit of a scheduled change).
 *      • future-dated: the flat weeklyOffs is left untouched (stays "current") until
 *        the date arrives — callers that read the flat field keep seeing today's
 *        value; date-aware readers (resolveWeeklyOffsForDate) already resolve future
 *        dates correctly off the version list regardless.
 * Works identically for a single-employee edit or one employee inside a bulk loop —
 * the caller always passes ONE employee's existing doc/lean and gets back that one
 * employee's {weeklyOffs?, weeklyOffVersions?} fragment to write.
 * @param {Object} existingDoc - current employee doc/lean; needs weeklyOffs, weeklyOffVersions, createdAt
 * @param {Array} newWeeklyOffs - already-validated incoming rules array
 * @param {string|Date|null} [rawEffectiveFrom]
 * @param {Object} [meta] - { changedBy }
 * @returns {{ok:true, weeklyOffs?:Array, weeklyOffVersions?:Array} | {ok:false, error:string}}
 */
export const buildWeeklyOffVersionUpdate = (existingDoc, newWeeklyOffs, rawEffectiveFrom, meta = {}) => {
    const todayUtc = toUtcMidnight(new Date());
    const effDate = rawEffectiveFrom ? toUtcMidnight(rawEffectiveFrom) : null;
    if (rawEffectiveFrom && !effDate) return { ok: false, error: "Invalid effective-from date" };

    const useVersioning = !!effDate || (existingDoc?.weeklyOffVersions?.length > 0);
    if (!useVersioning) return { ok: true, weeklyOffs: newWeeklyOffs };

    const versionDate = effDate || todayUtc;
    const versions = (existingDoc.weeklyOffVersions || []).map((v) => ({
        effectiveFrom: v.effectiveFrom,
        weeklyOffs: normalizeWoRules(v.weeklyOffs),
        changedBy: v.changedBy ?? null,
        changedAt: v.changedAt ?? null,
    }));
    if (versions.length === 0) {
        versions.push({
            effectiveFrom: new Date(0),
            weeklyOffs: normalizeWoRules(existingDoc.weeklyOffs),
            changedBy: null,
            changedAt: existingDoc.createdAt || new Date(0),
        });
    }
    const filtered = versions.filter((v) => toUtcMidnight(v.effectiveFrom).getTime() !== versionDate.getTime());
    filtered.push({ effectiveFrom: versionDate, weeklyOffs: newWeeklyOffs, changedBy: meta.changedBy ?? null, changedAt: new Date() });
    filtered.sort((a, b) => new Date(a.effectiveFrom) - new Date(b.effectiveFrom));

    const result = { ok: true, weeklyOffVersions: filtered };
    if (!(effDate && effDate.getTime() > todayUtc.getTime())) result.weeklyOffs = newWeeklyOffs;
    return result;
};
