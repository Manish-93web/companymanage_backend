// ─────────────────────────────────────────────────────────────────────────────
//  separationScheduler  —  retire employees whose Last Working Day has passed
// ─────────────────────────────────────────────────────────────────────────────
//  THE GAP THIS CLOSES
//
//  `HandleHRInitiateResignation` (controllers/Resignation.controller.js) records the
//  separation and writes `lastWorkingDay` onto the Employee — but it never touches
//  `status`. The ONLY place `status` became 'Inactive' was `HandleRelieveEmployee`,
//  a manual button an HR has to remember to press, gated on the exit checklist being
//  complete. Nothing anywhere compared `lastWorkingDay` to today.
//
//  So an employee sailed past their last working day still `status: 'Active'`, and
//  everything that gates on that field kept letting them through:
//    • login            — EmployeeAuth / UnifiedAuth accept `status === 'Active'`
//    • attendance       — check-in, geo-tracking
//    • payroll          — SalaryCalculation processes `status: 'Active'`
//  That is a security and a payroll-accuracy problem, not a cosmetic one.
//
//  ── DESIGN NOTES ────────────────────────────────────────────────────────────
//
//  1. THE CLEARANCE CHECKLIST DOES NOT GATE THE FLIP. An incomplete checklist means
//     someone still owes a laptop — it is not a reason to leave a former employee
//     holding live credentials. The sweep relieves them and NOTIFIES HR about the
//     outstanding items instead. Full & Final settlement stays open independently;
//     'Relieved' is not 'Settled'.
//
//  2. THIS JOB IS ALSO THE BACKFILL. It selects on "LWD is in the past", not "LWD was
//     yesterday", so the first run catches every employee already stuck Active from
//     before this file existed. There is no separate one-off migration to write, run,
//     and then keep forever. `runSeparationRelieveJob({ dryRun: true })` reports what
//     it WOULD do and writes nothing — see scripts/backfillSeparationRelieve.js.
//
//  3. IDEMPOTENT BY CONSTRUCTION. The query requires `status: 'Active'`, which the job
//     itself clears, so a second run in the same day matches nothing. Re-running is safe.
//
//  4. ONE ORG'S BAD DATA IS ONE ORG'S PROBLEM. Notification failures are caught per-org
//     and never abort the sweep — the status flip has already been committed by then,
//     and losing an alert must not mean losing the deactivation.
// ─────────────────────────────────────────────────────────────────────────────
import cron from 'node-cron'
import { Employee } from '../models/Employee.model.js'
import { ExitChecklist } from '../models/ExitChecklist.model.js'
import NotificationService from '../utils/NotificationService.js'
import { logAction } from '../utils/logger.js'
import { sweepAllTenants } from '../utils/tenantSweep.js'
import { istStartOfToday } from '../utils/istDate.js'
import { applyRelieveSideEffects, finalSeparationStatusFor } from '../utils/separationEffects.js'
import { SEPARATION_IN_PROGRESS_STATUSES } from '../config/enums.js'

/**
 * Relieve every employee whose Last Working Day is behind us.
 *
 * @param {Object}  [opts]
 * @param {boolean} [opts.dryRun]  report only — no writes, no notifications
 * @returns {Promise<{scanned:number, relieved:number, dryRun:boolean, employees:Array}>}
 */
export const runSeparationRelieveJob = async ({ dryRun = false } = {}) => {
    const summary = { scanned: 0, relieved: 0, dryRun, employees: [] }

    try {
        const todayStart = istStartOfToday()

        // `lastWorkingDay < today 00:00 IST` — the LWD is a WORKED day, so someone whose
        // last day is today must stay Active until tomorrow. Using `<` rather than `<=`
        // is what makes that true.
        //
        // The separationStatus filter is what separates "an exit is under way" from a
        // `lastWorkingDay` that happens to be set for some other reason (a fixed-term
        // contract end date, an imported legacy field). Relieving on the date alone would
        // deactivate people nobody has actually offboarded.
        const due = await Employee.find({
            status: 'Active',
            lastWorkingDay: { $ne: null, $lt: todayStart },
            separationStatus: { $in: SEPARATION_IN_PROGRESS_STATUSES },
        })
            .select('_id firstname lastname empCode organizationID lastWorkingDay relievingDate separationStatus reportingManagerIDs')
            .lean()

        summary.scanned = due.length
        if (!due.length) return summary

        // Outstanding clearance, resolved in ONE query rather than per employee — this
        // job runs across every tenant database and a per-employee lookup would multiply.
        const checklists = await ExitChecklist.find({
            employee: { $in: due.map(e => e._id) },
            overallStatus: { $ne: 'Completed' },
        }).select('employee items overallStatus').lean()

        const pendingByEmployee = new Map()
        for (const cl of checklists) {
            const pending = (cl.items || [])
                .filter(i => i.status === 'Pending')
                .map(i => i.itemName)
            if (pending.length) pendingByEmployee.set(cl.employee.toString(), pending)
        }

        if (dryRun) {
            summary.employees = due.map(e => ({
                _id: e._id,
                empCode: e.empCode,
                name: `${e.firstname || ''} ${e.lastname || ''}`.trim(),
                organizationID: e.organizationID,
                lastWorkingDay: e.lastWorkingDay,
                separationStatus: e.separationStatus,
                pendingClearance: pendingByEmployee.get(e._id.toString()) || [],
            }))
            return summary
        }

        // ── The relieve ─────────────────────────────────────────────────────────
        // Per employee, not one bulkWrite: relieving is a CASCADE, not a status flip.
        // `applyRelieveSideEffects` closes pending approvals, completes active deputations,
        // ends shift assignments and switches off live tracking — exactly what the manual
        // Relieve button does. An earlier version of this job set only `status` and left
        // all of that running, producing an Inactive employee the rest of the system still
        // treated as staff.
        //
        // The reason comes from the employee's own separation state so a terminated person
        // stays Terminated rather than being flattened to Relieved.
        const { Resignation } = await import('../models/Resignation.model.js')

        const openResignations = await Resignation.find({
            employee: { $in: due.map(e => e._id) },
            status: 'Accepted',
        }).select('_id employee reason').lean()

        const resignationByEmployee = new Map(
            openResignations.map(r => [r.employee.toString(), r]),
        )

        // Only employees the cascade actually completed for. Everything downstream —
        // the audit entries and the HR notification — reads THIS, not `due`: reporting
        // someone as relieved when their cascade threw would be a lie in the audit log.
        const relieved = []

        for (const e of due) {
            try {
                const resignation = resignationByEmployee.get(e._id.toString())
                const { separationStatus } = await applyRelieveSideEffects({
                    employeeID: e._id,
                    // An HR-recorded relieving date is a statement this job must not overwrite.
                    relievingDate: e.relievingDate || e.lastWorkingDay,
                    reason: resignation?.reason,
                    resignationID: resignation?._id,
                    // No resignation record (a lastWorkingDay set some other way) — keep a
                    // Terminated/Absconding employee's own status instead of guessing a reason.
                    separationStatus: resignation
                        ? undefined
                        : finalSeparationStatusFor(
                            e.separationStatus === 'Terminated' ? 'Termination'
                                : (e.separationStatus === 'Absconding' || e.separationStatus === 'Absconded') ? 'Absconding'
                                    : null,
                        ),
                })

                // Close the resignation too, or the list keeps showing them as awaiting
                // relieve and HandleRelieveEmployee would happily run the cascade again.
                if (resignation) {
                    await Resignation.updateOne({ _id: resignation._id }, { $set: { status: 'Relieved' } })
                }

                relieved.push({ ...e, finalStatus: separationStatus })
                summary.relieved++
            } catch (err) {
                console.error(`[SeparationCron] failed to relieve employee ${e._id}:`, err.message)
            }
        }

        if (!relieved.length) return summary

        // ── Audit trail ─────────────────────────────────────────────────────────
        // A status change nobody clicked still needs to be explainable six months later.
        // `logAction` reads its actor from `req`; a cron has none, so pass a synthetic
        // context and name the System actor explicitly through the overrides.
        for (const e of relieved) {
            logAction(
                { ORGID: e.organizationID, Role: 'System', headers: {} },
                'UPDATE', 'Employee', e._id, 'Employee',
                { status: 'Active', separationStatus: e.separationStatus },
                { status: 'Inactive', separationStatus: e.finalStatus },
                `Auto-relieved: last working day (${new Date(e.lastWorkingDay).toISOString().slice(0, 10)}) has passed`,
                { organizationID: e.organizationID, performedBy: null, performedByName: 'System (LWD sweep)', role: 'System' },
            )
        }

        // ── Notify HR, grouped per org ──────────────────────────────────────────
        const byOrg = new Map()
        for (const e of relieved) {
            const key = e.organizationID?.toString()
            if (!key) continue
            if (!byOrg.has(key)) byOrg.set(key, [])
            byOrg.get(key).push(e)
        }

        const { HumanResources } = await import('../models/HR.model.js')

        for (const [orgID, employees] of byOrg.entries()) {
            try {
                const hrs = await HumanResources.find({ organizationID: orgID }).select('_id').lean()
                if (!hrs.length) continue

                const names = employees.slice(0, 3)
                    .map(e => `${e.firstname || ''} ${e.lastname || ''}`.trim() || e.empCode || '?')
                    .join(', ')
                const more = employees.length > 3 ? ` +${employees.length - 3} more` : ''

                const withPending = employees.filter(e => pendingByEmployee.has(e._id.toString()))
                const clearanceNote = withPending.length
                    ? ` ⚠ ${withPending.length} still ${withPending.length === 1 ? 'has' : 'have'} pending clearance — Full & Final is not closed.`
                    : ''

                await NotificationService.emit({
                    // No TYPE_CONFIG_MAP entry on purpose: this is an operational fact, not a
                    // digest. An org must not be able to switch off being told that someone
                    // was deactivated, the same reasoning as `deputationExpiringSoon`.
                    type: 'separationRelieved',
                    orgID,
                    title: `${employees.length} employee(s) auto-relieved`,
                    body: `${names}${more} — last working day passed, now marked Inactive.${clearanceNote}`,
                    recipients: hrs.map(h => ({ user: h._id })),
                    link: '/dashboard/resignations',
                    priority: withPending.length ? 'high' : 'normal',
                    // One notification per org per day, so a re-run cannot spam.
                    aggregationKey: `separation_relieved_${orgID}_${todayStart.toISOString().slice(0, 10)}`,
                })
            } catch (e) {
                console.error(`[SeparationCron] notify failed for org ${orgID}:`, e.message)
            }
        }

        console.log(`[SeparationCron] relieved ${summary.relieved}/${summary.scanned} employee(s) past last working day`)
        return summary
    } catch (error) {
        console.error('[SeparationCron] separation relieve job error:', error.message)
        return summary
    }
}

/**
 * Registered from index.js.
 *
 * Runs at 00:30 IST — after midnight so "yesterday's" last working day is genuinely
 * past, and before the 8–11 AM notification jobs so those already see the corrected
 * Active/Inactive picture rather than chasing people who no longer work here.
 *
 * `sweepAllTenants` is mandatory: a cron tick carries no `X-Tenant-Code`, so a bare
 * registration would run against the default connection only and every dedicated-DB
 * tenant would keep its exited employees Active forever — silently, because a job that
 * finds no data looks exactly like a job with none to find. See utils/tenantSweep.js.
 */
export const startSeparationScheduler = () => {
    cron.schedule(
        '30 0 * * *',
        sweepAllTenants('separation-relieve', () => runSeparationRelieveJob()),
        { timezone: 'Asia/Kolkata' },
    )

    console.log('[SeparationCron] Separation scheduler started (LWD relieve sweep 00:30 IST — all tenant databases)')
}

export default { startSeparationScheduler, runSeparationRelieveJob }
