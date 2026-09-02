import { checkWeeklyOffFrequency } from './dateUtils.js';
import { isFullWeeklyOffForEmployee } from './weeklyOffs.js';

/**
 * Is `date` a FULL weekly off, given the 5th param in either shape this module accepts:
 *  - a plain rules array (legacy — current-set-only, no effective-dating)
 *  - `{employeeSource, orgSource}` (employee/org docs — resolves per-day via
 *    resolveWeeklyOffsForDate, so an effective-dated personal weekly-off change
 *    resolves correctly on each side of the boundary)
 *  - null/undefined/[] — no weekly-off exclusion at all (matches every 3-arg caller's
 *    long-standing default behaviour: count every calendar day).
 */
const isWeeklyOffDay = (date, weeklyOffsOrSource) => {
    if (Array.isArray(weeklyOffsOrSource)) {
        return weeklyOffsOrSource.length > 0 && checkWeeklyOffFrequency(date, weeklyOffsOrSource);
    }
    return isFullWeeklyOffForEmployee(date, weeklyOffsOrSource?.employeeSource, weeklyOffsOrSource?.orgSource);
};

/**
 * Build the ordered list of countable leave-dates for a request (holidays/weekly-offs
 * excluded, unless sandwichRule is on). Single source of truth for both the day COUNT
 * (calculateLeaveDays) and any caller that needs the actual dates (e.g. splitting a
 * request across a balance boundary for auto-LOP).
 * @param {Date} startDate - Start date of the leave
 * @param {Date} endDate - End date of the leave
 * @param {Boolean} isHalfDay - Whether the leave is a half day
 * @param {Array} holidays - Array of Holiday docs { date } or Date objects for the org
 * @param {Array|Object} weeklyOffs - EITHER a flat rules array [{ day, frequency }] (legacy)
 *   OR `{employeeSource, orgSource}` (employee/org docs, effective-dated resolution) —
 *   see getHolidaysAndWeeklyOffs, which is the usual source of this argument.
 * @param {Boolean} sandwichRule - If true, holidays and weekly-offs sandwiched between leave days are also counted
 * @returns {Date[]} - one entry per counted day, midnight-normalised, in chronological order
 */
export const getLeaveDayList = (startDate, endDate, isHalfDay = false, holidays = [], weeklyOffs = [], sandwichRule = false) => {
    const start = new Date(startDate);
    start.setHours(0, 0, 0, 0);

    if (isHalfDay) {
        return [new Date(start)];
    }

    const end = new Date(endDate);
    end.setHours(0, 0, 0, 0);

    // Sandwich rule: every calendar day in the range counts (no skipping)
    if (sandwichRule) {
        const days = [];
        const cur = new Date(start);
        while (cur <= end) {
            days.push(new Date(cur));
            cur.setDate(cur.getDate() + 1);
        }
        return days;
    }

    // Normalise holiday dates to midnight timestamps for O(1) lookup.
    // Multi-day holidays (endDate set) are expanded to cover every day in the range.
    const holidayTimestamps = new Set();
    for (const h of holidays) {
        const hStart = new Date(h.date || h);
        hStart.setHours(0, 0, 0, 0);
        const hEnd = h.endDate ? new Date(h.endDate) : new Date(hStart);
        hEnd.setHours(0, 0, 0, 0);
        const cur = new Date(hStart);
        while (cur <= hEnd) {
            holidayTimestamps.add(cur.getTime());
            cur.setDate(cur.getDate() + 1);
        }
    }

    const days = [];
    const current = new Date(start);

    while (current <= end) {
        const t = current.getTime();

        // Skip public holidays
        if (holidayTimestamps.has(t)) {
            current.setDate(current.getDate() + 1);
            continue;
        }

        // Skip weekly offs when the caller supplies the config
        if (isWeeklyOffDay(current, weeklyOffs)) {
            current.setDate(current.getDate() + 1);
            continue;
        }

        days.push(new Date(current));
        current.setDate(current.getDate() + 1);
    }

    return days;
};

/**
 * Calculate the number of days for a leave request.
 * @param {Date} startDate - Start date of the leave
 * @param {Date} endDate - End date of the leave
 * @param {Boolean} isHalfDay - Whether the leave is a half day
 * @param {Array} holidays - Array of Holiday docs { date } or Date objects for the org
 * @param {Array|Object} weeklyOffs - EITHER a flat rules array [{ day, frequency }] (legacy)
 *   OR `{employeeSource, orgSource}` (effective-dated) — see getLeaveDayList.
 * @param {Boolean} sandwichRule - If true, holidays and weekly-offs sandwiched between leave days are also counted
 * @returns {Number} - Number of days (0.5 for half day; with sandwichRule, all calendar days in range count)
 */
export const calculateLeaveDays = (startDate, endDate, isHalfDay = false, holidays = [], weeklyOffs = [], sandwichRule = false) => {
    if (isHalfDay) {
        return 0.5;
    }

    const days = getLeaveDayList(startDate, endDate, false, holidays, weeklyOffs, sandwichRule);

    // Guard: if everything was skipped somehow, return at least 1 working day
    return days.length || 1;
};
