/**
 * backfillSeparationRelieve.js
 *
 * Marks Inactive every employee whose Last Working Day has already passed but who is
 * still `status: 'Active'` — the backlog left behind by `HandleHRInitiateResignation`
 * never touching `status`, and by `HandleRelieveEmployee` being a manual button.
 *
 * This is a THIN WRAPPER, not a second implementation. It calls the very same
 * `runSeparationRelieveJob` the nightly cron calls (services/separationScheduler.js),
 * which selects on "LWD is in the past" rather than "LWD was yesterday" — so the job
 * already handles arbitrarily old records and there is nothing separate to keep in sync.
 * Once this has been run, the cron keeps it that way and this script is only ever needed
 * again for spot checks.
 *
 * Idempotent — the job filters on `status: 'Active'`, which it then clears. Safe to re-run.
 *
 * Usage:
 *   node scripts/backfillSeparationRelieve.js                  # DRY RUN, control-plane (shared) DB
 *   node scripts/backfillSeparationRelieve.js --apply           # writes, control-plane DB
 *   node scripts/backfillSeparationRelieve.js --tenant=ACME     # DRY RUN, one dedicated-DB tenant
 *   node scripts/backfillSeparationRelieve.js --apply --all-tenants   # control plane + every dedicated tenant
 *
 * ALWAYS run without --apply first and read the list. This deactivates real people:
 * a wrong `lastWorkingDay` in the data becomes a locked-out employee on Monday morning.
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { runSeparationRelieveJob } from '../services/separationScheduler.js'
import { TenantRegistry } from '../models/TenantRegistry.model.js'
import { getTenantConnByDbName } from '../utils/tenantConnections.js'
import { runWithTenant } from '../utils/tenantContext.js'

const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
const allTenants = args.includes('--all-tenants')
const onlyTenant = (args.find(a => a.startsWith('--tenant=')) || '').split('=')[1] || null

const fmtDate = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '—')

const runCurrentDb = async (label) => {
    // Always take the dry-run reading first: it is what gets printed, and on an --apply
    // run it is also the record of exactly who was about to be touched.
    const preview = await runSeparationRelieveJob({ dryRun: true })

    if (!preview.scanned) {
        console.log(`  ${label}: nothing past last working day.`)
        return
    }

    console.log(`  ${label}: ${preview.scanned} employee(s) past last working day —`)
    for (const e of preview.employees) {
        const pending = e.pendingClearance.length
            ? `  ⚠ ${e.pendingClearance.length} clearance item(s) pending`
            : ''
        console.log(
            `    ${(e.empCode || '(no code)').padEnd(12)} ${(e.name || '(unnamed)').padEnd(28)}` +
            `  LWD ${fmtDate(e.lastWorkingDay)}  [${e.separationStatus}]${pending}`,
        )
    }

    if (!APPLY) {
        console.log(`  ${label}: [DRY RUN] no changes written.`)
        return
    }

    const result = await runSeparationRelieveJob()
    console.log(`  ${label}: relieved ${result.relieved}/${result.scanned}.`)
}

const main = async () => {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI
    if (!uri) throw new Error('MONGODB_URI is not set')
    await mongoose.connect(uri)
    console.log(`Connected to the control plane.${APPLY ? '' : '  [DRY RUN — pass --apply to write]'}\n`)

    if (onlyTenant) {
        const t = await TenantRegistry.findOne({
            tenantCode: onlyTenant.toUpperCase(),
            dbName: { $exists: true, $ne: '' },
        }).lean()
        if (!t) throw new Error(`No dedicated-DB tenant found for --tenant=${onlyTenant}`)
        const conn = getTenantConnByDbName(t.dbName, t.clusterUri || '')
        await runWithTenant(conn, () => runCurrentDb(`${t.tenantCode} → ${t.dbName}`))
    } else {
        await runCurrentDb('control plane (shared DB)')

        if (allTenants) {
            const tenants = await TenantRegistry.find({ dbName: { $exists: true, $ne: '' } }).lean()
            console.log(`\nFound ${tenants.length} dedicated tenant(s).`)
            for (const t of tenants) {
                const label = `${t.tenantCode || '(no code)'} → ${t.dbName}`
                try {
                    const conn = getTenantConnByDbName(t.dbName, t.clusterUri || '')
                    await runWithTenant(conn, () => runCurrentDb(label))
                } catch (e) {
                    console.error(`  FAIL ${label} — ${e.message}`)
                }
            }
        }
    }

    console.log('\nDone.')
}

main()
    .catch(e => { console.error('Backfill aborted:', e.message); process.exitCode = 1 })
    .finally(async () => {
        await mongoose.disconnect().catch(() => {})
        process.exit(process.exitCode || 0)
    })
