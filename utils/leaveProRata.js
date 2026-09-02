import { isEligibleAsOf } from "./eligibilityResolver.js"

const MONTH_NAMES = ["January","February","March","April","May","June",
                     "July","August","September","October","November","December"];

export const getPeriodStartDate = (period) => {
    const startMonthName = period?.split("-")[0];
    const startMonthIdx = MONTH_NAMES.indexOf(startMonthName);
    const effectiveIdx = startMonthIdx !== -1 ? startMonthIdx : 3; // default April
    const now = new Date();
    const y = now.getFullYear();
    const m = now.getMonth();
    return m >= effectiveIdx ? new Date(y, effectiveIdx, 1) : new Date(y - 1, effectiveIdx, 1);
};

// Calculate days a new joiner earns in their first leave year (pro-rata)
export const calculateProRataAllocation = (joiningDate, period, maxDays) => {
    const joining = new Date(joiningDate);
    const periodStart = getPeriodStartDate(period);
    const periodEnd = new Date(periodStart.getFullYear() + 1, periodStart.getMonth(), 0);

    if (joining >= periodEnd) return 0;

    const remainingMonths = (periodEnd.getFullYear() - joining.getFullYear()) * 12
                          + periodEnd.getMonth() - joining.getMonth() + 1;

    if (remainingMonths >= 12) return maxDays;
    return Math.ceil((remainingMonths / 12) * maxDays);
};

/**
 * Returns the effective annual leave grant for an employee for the current period.
 * Covers three allocation modes: lump-sum (default), pro-rata (first year), accrual (month-by-month).
 * Also gates by F1 eligibility rule — returns 0 if employee is not yet eligible.
 *
 * @param {Object} lt       - LeaveType document (must have allocationMode, maxDays, carryForwardPeriod, optional eligibilityRule)
 * @param {Object} entry    - Employee's leaveBalance subdoc entry (openingBalance)
 * @param {Object} employee - Employee document (joiningDate, confirmationDate, etc.)
 * @param {Object} [opts]   - { asOfDate, planOverride } — planOverride is the per-plan eligibility override if any
 * @returns {number}
 */
export const getEffectiveGrant = (lt, entry, employee, opts = {}) => {
    const maxDays = lt.maxDays || 0;
    const period = lt.carryForwardPeriod || "April-March";
    const asOf = opts.asOfDate || new Date();

    // F1 eligibility gate — if rule says employee not yet eligible, no grant accrues.
    // Plan membership (F2) is checked by callers before invoking this function.
    if (!isEligibleAsOf(lt, employee, asOf, opts.planOverride || null)) {
        return 0;
    }

    // Unpaid (LWP) leave types have no quota/balance concept — once eligible, the
    // grant is effectively unlimited so an employee is never blocked from applying.
    // maxDays is optional/no-cap for these types (see LeaveType.controller.js); the
    // day's pay impact is handled separately by the payroll engine's unpaidLeaveMap
    // logic (untouched here). Bypasses accrual/pro-rata/lump-sum maxDays math entirely.
    if (lt.isPaid === false) {
        return Infinity;
    }

    if (lt.allocationMode === "accrual") {
        const periodStart = getPeriodStartDate(period);
        const joiningDate = employee?.joiningDate ? new Date(employee.joiningDate) : null;
        const accrualStart = (joiningDate && joiningDate > periodStart) ? joiningDate : periodStart;
        const now = new Date();
        const rawMonths = (now.getFullYear() - accrualStart.getFullYear()) * 12
                        + now.getMonth() - accrualStart.getMonth();
        // A month is "completed" once the current date reaches the accrual day.
        // Cap to the actual last day of the current month to handle 31st joiners
        // in shorter months (e.g. join Mar 31, April only has 30 days → day 30 completes it).
        const accrualDay = accrualStart.getDate();
        const lastDayOfCurrentMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
        const effectiveAccrualDay = Math.min(accrualDay, lastDayOfCurrentMonth);
        const completedMonths = Math.max(0, now.getDate() >= effectiveAccrualDay ? rawMonths + 1 : rawMonths);
        return Math.min(completedMonths * (maxDays / 12), maxDays);
    }

    if (lt.allocationMode === "pro-rata" && employee?.joiningDate) {
        const periodStart = getPeriodStartDate(period);
        const joining = new Date(employee.joiningDate);
        // Pro-rata only in first leave year; once carry-forward runs, openingBalance > 0 → full grant
        const hasCarryForward = (entry?.openingBalance || 0) > 0;
        if (!hasCarryForward && joining >= periodStart) {
            return calculateProRataAllocation(joining, period, maxDays);
        }
    }

    return maxDays; // lump-sum (default)
};
