/**
 * Leave / fiscal year window helpers.
 *
 * Single source of truth for "which 12-month window does a given date sit in,
 * given an org's configured year-start month". Previously each caller hardcoded
 * April (month=4) — that bug surfaces only for tenants on non-Indian cycles
 * (e.g. July-June for some MNCs), so it was easy to miss until a report
 * disagreed with the dashboard.
 *
 * `startMonth` is 1-12 (1 = January, 4 = April). Defaults to 4 only when the
 * caller passes null/undefined — falsy 0 is treated the same since it's
 * outside the valid 1-12 range anyway.
 */

const DEFAULT_LEAVE_YEAR_START = 4; // April — Indian standard, matches Organization model default

/** Returns the [start, end] (Date objects) of the leave-year that contains `asOf`. */
export const getLeaveYearWindow = (startMonth, asOf = new Date()) => {
    const m = (startMonth >= 1 && startMonth <= 12) ? startMonth : DEFAULT_LEAVE_YEAR_START;
    const monthIdx = m - 1; // 0-based month index for Date()
    const refYear = asOf.getFullYear();
    const startYear = asOf.getMonth() >= monthIdx ? refYear : refYear - 1;
    const start = new Date(startYear, monthIdx, 1, 0, 0, 0, 0);
    const end   = new Date(startYear + 1, monthIdx, 0, 23, 59, 59, 999); // last day of prev month, next year
    return { start, end };
};
