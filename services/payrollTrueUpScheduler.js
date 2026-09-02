// ─────────────────────────────────────────────────────────────────────────────
//  payrollTrueUpScheduler — nightly sweep for utils/payrollTrueUp.js (AUTO mode)
// ─────────────────────────────────────────────────────────────────────────────
//  Runs daily rather than monthly so a calc locked mid-cycle gets reconciled
//  promptly once its assumed-paid days elapse, instead of waiting for a fixed
//  month-boundary run. findDueTrueUps() is a cheap, idempotent query (locked +
//  notYetElapsedDays > 0 + not yet processed + period fully elapsed) — a re-run
//  the same day matches nothing new.
//
//  Only orgs with Organization.payrollAutoTrueUp === true get an Arrear posted
//  automatically here. Everyone else's due calcs are left untouched (still
//  visible via the SalaryCalculationPage banner) for HR to trigger manually by
//  clicking Recalculate on that row — see HandleCalculateMonthlySalary.
// ─────────────────────────────────────────────────────────────────────────────
import cron from 'node-cron'
import { Organization } from '../models/Organization.model.js'
import { findDueTrueUps, runTrueUpForCalc } from '../utils/payrollTrueUp.js'
import { sweepAllTenants } from '../utils/tenantSweep.js'

/**
 * @param {Object}  [opts]
 * @param {boolean} [opts.dryRun]  report only — no writes
 */
export const runPayrollTrueUpJob = async ({ dryRun = false } = {}) => {
    const summary = { scanned: 0, arrearsCreated: 0, leftForManual: 0, dryRun }

    try {
        const due = await findDueTrueUps()
        summary.scanned = due.length
        if (!due.length) return summary

        const orgIds = [...new Set(due.map(c => String(c.organizationID)))]
        const orgs = await Organization.find({ _id: { $in: orgIds } }).select('payrollAutoTrueUp').lean()
        const autoModeByOrg = new Map(orgs.map(o => [String(o._id), !!o.payrollAutoTrueUp]))

        if (dryRun) return { ...summary, due }

        // One calc's failure must not abort the sweep for everyone after it.
        for (const calc of due) {
            const isAuto = autoModeByOrg.get(String(calc.organizationID))
            if (!isAuto) { summary.leftForManual++; continue }
            try {
                const { arrear } = await runTrueUpForCalc(calc, { createdByModel: 'Admin' })
                if (arrear) summary.arrearsCreated++
            } catch (e) {
                console.error(`[PayrollTrueUpCron] failed for calc ${calc._id}:`, e.message)
            }
        }

        console.log(`[PayrollTrueUpCron] ${summary.arrearsCreated} arrear(s) posted, ${summary.leftForManual} left for manual review, ${summary.scanned} scanned`)
        return summary
    } catch (error) {
        console.error('[PayrollTrueUpCron] job error:', error.message)
        return summary
    }
}

/**
 * Registered from index.js. 02:15 IST — after the 00:xx housekeeping cluster
 * (separation, policy, shift rotation) and well before the 07:00+ notification jobs.
 */
export const startPayrollTrueUpScheduler = () => {
    cron.schedule(
        '15 2 * * *',
        sweepAllTenants('payroll-true-up', () => runPayrollTrueUpJob()),
        { timezone: 'Asia/Kolkata' },
    )

    console.log('[PayrollTrueUpCron] Payroll true-up scheduler started (02:15 IST — all tenant databases)')
}

export default { startPayrollTrueUpScheduler, runPayrollTrueUpJob }
