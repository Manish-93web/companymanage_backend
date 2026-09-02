// ─────────────────────────────────────────────────────────────────────────────
//  payrollTrueUp — reconcile "assumed paid" days once the month has actually ended
// ─────────────────────────────────────────────────────────────────────────────
//  salaryEngine.js's notYetElapsedSet (see istDate.js) stops a payroll run made
//  before month-end from wrongly docking pay for days that hadn't happened yet —
//  those days are assumed present instead (SalaryCalculation.notYetElapsedDays).
//  That's correct for the run itself, but if the calc gets LOCKED before those
//  days elapse (payday earlier than month-end), nothing ever re-checks whether
//  the employee was actually present on them.
//
//  This closes that gap by reusing the arrear mechanism (utils/arrearTrigger.js)
//  already built for "attendance corrected after a month was locked" — it
//  re-derives the WHOLE month's absence from CURRENT attendance/leave data and
//  posts the delta as a PENDING Arrear, exactly like a late-approved leave does.
//
//  Two ways this runs, both org-configurable via Organization.payrollAutoTrueUp:
//    - AUTO   — services/payrollTrueUpScheduler.js sweeps nightly and calls
//               runTrueUpForCalc directly for every eligible calc.
//    - MANUAL — HR clicks "Recalculate" on the locked, elapsed row in
//               SalaryCalculationPage; HandleCalculateMonthlySalary detects the
//               same eligibility and calls runTrueUpForCalc instead of its usual
//               "locked, cannot recalculate" rejection.
// ─────────────────────────────────────────────────────────────────────────────
import { SalaryCalculation } from "../models/SalaryCalculation.model.js";
import { checkAndCreateArrear } from "./arrearTrigger.js";
import { istTodayDateOnly } from "./istDate.js";

/** Has every calendar day of (month, year) already passed, per IST? */
export const isPeriodFullyElapsed = (month, year) => {
    const lastDayOfMonth = new Date(Date.UTC(year, month, 0)); // day 0 of next month = last day of this one
    return lastDayOfMonth.getTime() < istTodayDateOnly().getTime();
};

/**
 * Locked calcs whose provisional (assumed-paid) days have now actually elapsed
 * and haven't been reconciled yet — the candidate set for the nightly sweep.
 */
export const findDueTrueUps = async () => {
    const candidates = await SalaryCalculation.find({
        isLocked: true,
        notYetElapsedDays: { $gt: 0 },
        trueUpProcessedAt: null,
    }).select('employee organizationID month year notYetElapsedDays').lean();

    return candidates.filter(c => isPeriodFullyElapsed(c.month, c.year));
};

/**
 * Run the true-up for ONE locked calc: re-derive the month's real absence from
 * current attendance/leave data (via checkAndCreateArrear) and mark it resolved
 * either way, so it is never rescanned.
 *
 * @returns {{ arrear: object|null }} arrear is null when no meaningful delta was found
 */
export const runTrueUpForCalc = async (calc, { createdBy = null, createdByModel = 'Admin', reason } = {}) => {
    const arrear = await checkAndCreateArrear({
        employeeID: calc.employee?._id || calc.employee,
        organizationID: calc.organizationID,
        month: calc.month,
        year: calc.year,
        reasonType: 'ATTENDANCE_CORRECTED',
        reason: reason || `Payroll true-up: ${calc.notYetElapsedDays} day(s) assumed paid before the month elapsed`,
        createdBy,
        createdByModel,
    });

    await SalaryCalculation.updateOne(
        { _id: calc._id },
        { $set: { trueUpProcessedAt: new Date(), notYetElapsedDays: 0, notYetElapsedDates: [] } }
    );

    return { arrear };
};

export default { isPeriodFullyElapsed, findDueTrueUps, runTrueUpForCalc };
