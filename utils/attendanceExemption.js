/**
 * attendanceExemption.js
 *
 * Single source of truth for the two "this person is not a normal payroll
 * employee" questions:
 *
 *   1. isAttendanceExempt(employee, workingHoursConfig)
 *        Does attendance drive this person's pay?
 *        Owners, directors and senior management draw a fixed salary and never
 *        punch. For them LOP, absent days and late penalties must all be zero
 *        and the month pays in full — the industry "exempt employee" model
 *        (US FLSA exempt/non-exempt; greytHR, Keka and Darwinbox each expose
 *        the same concept under their own label).
 *
 *   2. payrollApplicableFilter() / isPayrollApplicable(employee)
 *        Does this person run through payroll AT ALL?
 *        A director drawing no salary stays in the employee master (login, org
 *        chart, approvals) but must never receive a ₹0 salary record: a zero
 *        payslip flows into PF/ESI/PT registers, the EPFO ECR and Form 16/24Q
 *        and misstates all of them. In India such remuneration, when it exists,
 *        is director's remuneration (TDS u/s 194J), not salary u/s 192.
 *
 * These are deliberately INDEPENDENT axes — an owner who takes a salary is
 * exempt-but-payrolled, while an owner who takes nothing is simply not
 * payrolled. Conflating them is what produces the "record exists but Net
 * Payable is 0" bug.
 *
 * DESIGN NOTE — we never fabricate attendance. Auto-marking an exempt employee
 * "Present" would corrupt biometric reconciliation, destroy the audit trail
 * (no way to tell a real punch from a synthetic one) and double up the day if
 * they ever do start punching. Instead attendance simply stops feeding pay, and
 * the day reports as EXEMPT_DAY_STATUS rather than "Absent".
 *
 * Pure: no DB access, no mutation of caller-owned inputs.
 */

/** Daily status reported for an exempt employee instead of Present/Absent. */
export const EXEMPT_DAY_STATUS = 'Exempt';

/** Collapse a datetime to a comparable UTC-midnight day key. */
const dayKey = (d) => {
    const dt = new Date(d);
    return Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate());
};

/**
 * The employee's attendanceTracking value in force ON a given date.
 *
 * Mirrors weeklyOffs.js resolveWeeklyOffsForDate: pick the latest version whose
 * effectiveFrom is on or before `date`; if the date precedes every version (or
 * there are none), fall back to the flat field, which always holds the current
 * value. Passing no date resolves "as of now" — i.e. the flat field.
 *
 * @param {Object} employee
 * @param {Date}   [date]
 * @returns {'Default'|'Tracked'|'Exempt'}
 */
export const resolveAttendanceTrackingForDate = (employee, date = null) => {
    const flat = employee?.attendanceTracking || 'Default';
    const versions = employee?.attendanceTrackingVersions;
    if (!date || !versions?.length) return flat;

    const key = dayKey(date);
    let best = null;
    for (const v of versions) {
        if (!v?.effectiveFrom || !v?.attendanceTracking) continue;
        const vKey = dayKey(v.effectiveFrom);
        if (vKey <= key && (!best || vKey > best.key)) best = { key: vKey, value: v.attendanceTracking };
    }
    return best ? best.value : flat;
};

/**
 * Resolve whether attendance drives pay for this employee.
 *
 * Employee.attendanceTracking is a three-state enum mirroring the existing
 * weeklyOffWorkPolicy/holidayWorkPolicy idiom: an explicit 'Tracked'/'Exempt'
 * wins, and 'Default' (the default) defers to the org's WorkingHours setting.
 *
 * @param {Object} employee            Employee doc or lean object.
 * @param {Object} [workingHoursConfig] Resolved WorkingHours for the employee's org.
 * @param {Date}   [date]              Resolve as of this date (effective-dated
 *                                     history). Omit for "as of now".
 * @returns {boolean} true when attendance must NOT reduce pay.
 */
export const isAttendanceExempt = (employee, workingHoursConfig = null, date = null) => {
    const mode = resolveAttendanceTrackingForDate(employee, date);
    if (mode === 'Exempt') return true;
    if (mode === 'Tracked') return false;
    return (workingHoursConfig?.attendanceTrackingDefault || 'Tracked') === 'Exempt';
};

/**
 * Per-day exemption predicate for a whole payroll month.
 *
 * Returns a function `(date) => boolean`. When the employee has no dated history
 * the answer is constant, so the common case costs nothing; when they do, a
 * mid-month change splits the month correctly instead of applying retroactively
 * to days that were already worked under the old rule.
 */
export const buildExemptionPredicate = (employee, workingHoursConfig = null) => {
    const versions = employee?.attendanceTrackingVersions;
    if (!versions?.length) {
        const constant = isAttendanceExempt(employee, workingHoursConfig);
        return () => constant;
    }
    return (date) => isAttendanceExempt(employee, workingHoursConfig, date);
};

/**
 * Is this person processed by payroll at all?
 * Defaults to true so every pre-existing employee keeps its current behaviour.
 */
export const isPayrollApplicable = (employee) => employee?.payrollApplicable !== false;

/**
 * Mongo filter fragment excluding non-payrolled people from payroll queries.
 *
 * Uses $ne:false rather than {payrollApplicable:true} so that documents written
 * before this field existed (where the key is absent) are still included.
 *
 * @returns {Object} spread into an Employee.find() query.
 */
export const payrollApplicableFilter = () => ({ payrollApplicable: { $ne: false } });

/**
 * Mongo filter fragment selecting only employees whose attendance IS tracked.
 *
 * Use for attendance nudges — check-in/check-out reminders, the WhatsApp
 * attendance digest — so exempt employees are never chased for a punch the
 * system does not expect from them.
 *
 * Pass the org's WorkingHours when available so an all-exempt org resolves
 * correctly; without it the 'Default' state is read as Tracked, matching
 * isAttendanceExempt's own fallback.
 *
 * @param {Object} [workingHoursConfig]
 * @returns {Object} spread into an Employee.find() query.
 */
export const attendanceTrackedFilter = (workingHoursConfig = null) => (
    (workingHoursConfig?.attendanceTrackingDefault || 'Tracked') === 'Exempt'
        ? { attendanceTracking: 'Tracked' }              // org-wide exempt: only explicit opt-ins
        : { attendanceTracking: { $ne: 'Exempt' } }      // usual case: everyone but explicit exempts
);

/**
 * Build the standard "employees payroll should process this month" query.
 *
 * Centralises the Active / relieved-mid-month / payroll-applicable predicate
 * that salary generation needs in several places, so the rule can never drift
 * between them.
 *
 * @param {Object}   p
 * @param {Date}     p.monthStartDate First day of the payroll month.
 * @param {Object}   [p.extra]        Additional query keys merged in (e.g. organizationID).
 * @returns {Object} Employee.find() query object.
 */
export const buildPayrollEmployeeQuery = ({ monthStartDate, extra = {} }) => ({
    ...extra,
    ...payrollApplicableFilter(),
    $or: [
        { status: 'Active' },
        { status: 'Inactive', relievingDate: { $gte: monthStartDate } }
    ]
});

export default isAttendanceExempt;
