import cron from 'node-cron'
import { Organization } from '../models/Organization.model.js'
import { generateShiftSchedules } from '../utils/shiftScheduleGenerator.js'
import { getModuleToggle } from '../utils/orgFeatureToggles.js'
import { sweepAllTenants } from '../utils/tenantSweep.js'

// ─── Auto-rotation job ─────────────────────────────────────────────────────────
// Regenerates ShiftSchedule (rotation-aware — see utils/shiftScheduleGenerator.js and
// Docs/SHIFT_HOW_IT_WORKS.md §7) for a rolling [today .. end of next month] window, for
// every org with the Shift module enabled. Without this, a Rotating employee's schedule/
// coverage view only reflects their real rotation if HR remembers to press "Generate
// Schedule" — and doing so with the old, non-rotation-aware generator used to freeze them
// onto their base shift for the whole month (§4).
const runShiftRotationJob = async () => {
    try {
        const now = new Date()
        const startDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0))
        // Last day of NEXT month — covers the rest of this month plus all of next month.
        const endDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 0, 23, 59, 59, 999))

        const orgs = await Organization.find({})
            .select('shiftsEnabled featuresConfig.moduleToggles')
            .lean()

        let totalGenerated = 0
        let orgsProcessed = 0
        for (const org of orgs) {
            if (!getModuleToggle(org, 'shiftsEnabled', { legacyPath: 'shiftsEnabled' })) continue
            try {
                const { generated } = await generateShiftSchedules(org._id, startDate, endDate, {
                    createdByType: 'HumanResources',
                })
                totalGenerated += generated
                orgsProcessed++
            } catch (err) {
                console.error(`[ShiftRotationScheduler] org ${org._id} failed:`, err.message)
            }
        }

        if (totalGenerated > 0) {
            console.log(`[ShiftRotationScheduler] regenerated ${totalGenerated} shift-schedule entries across ${orgsProcessed} org(s)`)
        }
    } catch (err) {
        console.error('[ShiftRotationScheduler] job error:', err.message)
    }
}

/**
 * Registered from index.js. Runs nightly at 00:20 IST.
 *
 * EVERY TENANT DATABASE. A cron tick carries no `X-Tenant-Code`, so a bare registration
 * would only reach the default connection — a dedicated-DB tenant's Rotating employees
 * would silently never get an auto-generated schedule. See utils/tenantSweep.js.
 */
export const startShiftRotationScheduler = () => {
    cron.schedule('20 0 * * *', sweepAllTenants('shift-rotation-generate', runShiftRotationJob), { timezone: 'Asia/Kolkata' })
    console.log('[ShiftRotationScheduler] Shift rotation scheduler started (00:20 IST — all tenant databases)')
}

export default { startShiftRotationScheduler, runShiftRotationJob }
