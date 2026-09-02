// ─────────────────────────────────────────────────────────────────────────────
//  istDate  —  IST-anchored day boundaries that are correct on a UTC server
// ─────────────────────────────────────────────────────────────────────────────
//  Production hosts run UTC. `new Date().setHours(0,0,0,0)` there gives UTC midnight,
//  which is 05:30 IST — so anything comparing "is this date in the past" against it is
//  wrong for five and a half hours every single day. Depending on when a cron fires,
//  that is an employee deactivated a day early or a day late.
//
//  The trick: render the instant as a date string in IST, then re-parse it with an
//  explicit +05:30 offset. The result is the true UTC instant of IST midnight, whatever
//  the server's own timezone happens to be.
//
//  Mirrors `normalizeDate` in services/notificationScheduler.js, which predates this file
//  and keeps its local copy; new callers should import from here.
// ─────────────────────────────────────────────────────────────────────────────

/** 00:00:00 IST on the day `d` falls on, as the correct UTC instant. */
export const istStartOfDay = (d = new Date()) => {
    const istDateStr = new Date(d).toLocaleDateString('en-US', { timeZone: 'Asia/Kolkata' })
    return new Date(`${istDateStr} 00:00:00 GMT+0530`)
}

/** 00:00:00 IST today, as the correct UTC instant. */
export const istStartOfToday = () => istStartOfDay(new Date())

/**
 * Has this date fully passed in IST?
 *
 * True only once the whole day is behind us — a last working day of TODAY is not past,
 * because it is a day the employee still works. That is why this compares against the
 * start of today rather than against `now`.
 */
export const isBeforeToday = (d) => !!d && new Date(d) < istStartOfToday()

/**
 * The payroll period (month 1-12 + year) we are currently in, per IST.
 *
 * `en-US` renders as M/D/YYYY, which is what `istStartOfDay` above already relies on
 * when it re-parses the string — same assumption, kept in one place.
 */
export const istCurrentPeriod = () => {
    const [month, , year] = new Date()
        .toLocaleDateString('en-US', { timeZone: 'Asia/Kolkata' })
        .split('/')
        .map(Number)
    return { month, year }
}

/**
 * Is (month, year) a payroll period that has not begun yet in IST?
 *
 * The CURRENT month is deliberately allowed — payroll is routinely run in the last days
 * of the month it pays for. Only periods that are wholly in the future are rejected.
 *
 * Why this exists: an unprocessed month has no attendance rows, so the salary engine reads
 * every working day as absent and writes a 100%-LOP record. That record then looks
 * indistinguishable from a real one to every downstream reader (payslips, the Income Tax
 * Report's month-wise TDS table, run-rate projections), so it must never be created.
 */
export const isFuturePeriod = (month, year) => {
    const current = istCurrentPeriod()
    return year > current.year || (year === current.year && month > current.month)
}

/**
 * Today's calendar date in IST, expressed as the UTC-midnight instant that every
 * date-only field in this codebase already keys on (workingDates / attendanceMap /
 * leaveMap — see salaryEngine.js's `normalizeDate`, duplicated verbatim in
 * lopEngine.js and monthlyAttendanceReportEngine.js). NOT the same instant as
 * istStartOfToday() unless the server itself runs UTC.
 */
export const istTodayDateOnly = () => {
    const [month, day, year] = new Date()
        .toLocaleDateString('en-US', { timeZone: 'Asia/Kolkata' })
        .split('/')
        .map(Number)
    return new Date(Date.UTC(year, month - 1, day))
}

/**
 * Of a month's working dates, which ones are still ahead of today in IST — i.e.
 * haven't happened yet, so they can't have real attendance. Payroll run in the
 * closing days of the month it pays for (isFuturePeriod above deliberately allows
 * this) would otherwise read every one of these as an unpunched absence and dock
 * pay for a day that hasn't occurred. Returns a Set of getTime() values so callers
 * can `.has(t)` directly against their own normalized date maps.
 */
export const notYetElapsedTimeSet = (workingDates) => {
    const cutoff = istTodayDateOnly().getTime()
    const set = new Set()
    for (const wd of workingDates || []) {
        const d = new Date(wd)
        const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())).getTime()
        if (t > cutoff) set.add(t)
    }
    return set
}

export default { istStartOfDay, istStartOfToday, isBeforeToday, istCurrentPeriod, isFuturePeriod, istTodayDateOnly, notYetElapsedTimeSet }
