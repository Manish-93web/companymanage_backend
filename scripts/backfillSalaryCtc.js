/**
 * backfillSalaryCtc.js
 *
 * Prices `ctcMonthly` / `ctcAnnual` onto existing `Salary` records that predate CTC
 * pricing — anything created via Bulk Onboard, Admin bulk-import, or manual create/update
 * before that feature shipped (controllers/Salary.controller.js `computeSalaryCtc`, backed
 * by services/CtcBreakup.service.js). New records already get this at save time; the
 * Salary Breakdown modal also backfills one-by-one the first time it's opened for a legacy
 * record — this script does the same thing for every such record in one pass, so nobody
 * has to open 55 modals by hand.
 *
 * Priced from each record's OWN saved `salarySets[].amount` (already the final, fully
 * resolved monthly figures) — no re-run of the salary engine, so this can never disagree
 * with what's on the record. Records whose org/components can't be priced (no
 * StatutoryConfig-resolvable org, or components outside the org's usable scope) are
 * skipped and reported, never guessed at.
 *
 * Idempotent — only touches records missing ctcMonthly/ctcAnnual, safe to re-run.
 *
 * Usage:
 *   node scripts/backfillSalaryCtc.js                  # DRY RUN, control-plane (shared) DB
 *   node scripts/backfillSalaryCtc.js --apply           # writes, control-plane DB
 *   node scripts/backfillSalaryCtc.js --apply --tenant=ACME       # one dedicated-DB tenant
 *   node scripts/backfillSalaryCtc.js --apply --all-tenants       # control-plane + every dedicated tenant
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { Salary } from '../models/Salary.model.js'
import { computeSalaryCtc } from '../controllers/Salary.controller.js'
import { TenantRegistry } from '../models/TenantRegistry.model.js'
import { getTenantConnByDbName } from '../utils/tenantConnections.js'
import { runWithTenant } from '../utils/tenantContext.js'

const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
const allTenants = args.includes('--all-tenants')
const onlyTenant = (args.find(a => a.startsWith('--tenant=')) || '').split('=')[1] || null

const MISSING_CTC_QUERY = {
    $or: [
        { ctcMonthly: { $exists: false } }, { ctcMonthly: null },
        { ctcAnnual: { $exists: false } }, { ctcAnnual: null },
        // Records CTC-priced before the statutory snapshot existed have the field absent.
        { statutoryDeductions: { $exists: false } },
    ],
}

const backfillCurrentDb = async (label) => {
    const salaries = await Salary.find(MISSING_CTC_QUERY)
    if (!salaries.length) {
        console.log(`  ${label}: nothing to backfill.`)
        return
    }
    let priced = 0, skipped = 0, failed = 0
    for (const salary of salaries) {
        try {
            const ctc = await computeSalaryCtc(salary.organizationID, salary.salarySets)
            if (!ctc) { skipped++; continue }
            if (APPLY) {
                salary.ctcMonthly = ctc.ctcMonthly
                salary.ctcAnnual = ctc.ctcAnnual
                salary.statutoryDeductions = ctc.statutoryDeductions || []
                await salary.save()
            }
            priced++
        } catch (e) {
            failed++
            console.error(`    FAIL salary ${salary._id}: ${e.message}`)
        }
    }
    console.log(`  ${label}: ${salaries.length} missing CTC — ${priced} priced, ${skipped} skipped (no priceable org/components), ${failed} failed.${APPLY ? '' : '  [DRY RUN]'}`)
}

const main = async () => {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI
    if (!uri) throw new Error('MONGODB_URI is not set')
    await mongoose.connect(uri)
    console.log(`Connected to the control plane.${APPLY ? '' : '  [DRY RUN — pass --apply to write]'}\n`)

    if (onlyTenant) {
        const t = await TenantRegistry.findOne({ tenantCode: onlyTenant.toUpperCase(), dbName: { $exists: true, $ne: '' } }).lean()
        if (!t) throw new Error(`No dedicated-DB tenant found for --tenant=${onlyTenant}`)
        const conn = getTenantConnByDbName(t.dbName, t.clusterUri || '')
        await runWithTenant(conn, () => backfillCurrentDb(`${t.tenantCode} → ${t.dbName}`))
    } else {
        await backfillCurrentDb('control plane (shared DB)')

        if (allTenants) {
            const tenants = await TenantRegistry.find({ dbName: { $exists: true, $ne: '' } }).lean()
            console.log(`\nFound ${tenants.length} dedicated tenant(s).`)
            for (const t of tenants) {
                const label = `${t.tenantCode || '(no code)'} → ${t.dbName}`
                try {
                    const conn = getTenantConnByDbName(t.dbName, t.clusterUri || '')
                    await runWithTenant(conn, () => backfillCurrentDb(label))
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
        // Something in the CtcBreakup.service.js dependency chain (a cache/timer) keeps a
        // handle open past disconnect — force the process down once the work is actually done.
        process.exit(process.exitCode || 0)
    })
