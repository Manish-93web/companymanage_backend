import { isFullWeeklyOff } from "./weeklyOffs.js";

/**
 * Checks if a date falls on a FULL weekly off based on a collection of weekly off rules.
 * Thin wrapper over utils/weeklyOffs.js (the single source of truth) kept for the many
 * existing callers (Dashboard, Leave, CompOff, workflowHandlers, leaveCalculations).
 *
 * NOTE: a "Half" week-off rule returns FALSE here — a half-working day is a working
 * day for leave counting, dashboards, comp-off scans and check-in blocking.
 *
 * @param {Date} date - The date to check.
 * @param {Array} weeklyOffs - Array of rules {day, frequency, offType?}.
 * @returns {Boolean} - True if it's a full weekly off.
 */
export const checkWeeklyOffFrequency = (date, weeklyOffs) => {
    if (!weeklyOffs || !Array.isArray(weeklyOffs) || weeklyOffs.length === 0) return false;
    return isFullWeeklyOff(date, weeklyOffs);
};
