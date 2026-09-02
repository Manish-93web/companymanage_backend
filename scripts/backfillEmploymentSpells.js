/**
 * backfillEmploymentSpells.js
 *
 * Creates an EmploymentSpell audit record for every Employee that has
 * `previousSpellEmployeeID` set (i.e. was created via the "Rejoining Employee?" flow) but has
 * no matching EmploymentSpell record yet — the gap that opens whenever the pointer existed
 * before this model did, or a future direct-DB import sets the pointer without going through
 * HandleCreateEmployeeForAdmin.
 *
 * Conservative defaults are used since no rejoin policy was ever actually captured for these
 * records: `restoreTenure:false, restoreBalances:false, resetEligibility:true` — i.e. exactly
 * today's real behavior (a rejoin is treated as a fresh hire), so backfilling never silently
 * changes anyone's gratuity/eligibility/balance figures. Prior-spell dates/tenure are
 * reconstructed from whatever the OLD (previousSpellEmployeeID) employee record still has.
 *
 * Idempotent — matches on `employeeID` (unique-indexed on EmploymentSpell), so re-running only
 * ever fills in employees still missing a record. Safe to re-run.
 *
 * Usage:
 *   node scripts/backfillEmploymentSpells.js                  # DRY RUN, control-plane (shared) DB
 *   node scripts/backfillEmploymentSpells.js --apply           # writes, control-plane DB
 *   node scripts/backfillEmploymentSpells.js --tenant=ACME     # DRY RUN, one dedicated-DB tenant
 *   node scripts/backfillEmploymentSpells.js --apply --all-tenants   # control plane + every dedicated tenant
 *
 * ALWAYS run without --apply first and read the list.
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { Employee } from '../models/Employee.model.js'
import { EmploymentSpell } from '../models/EmploymentSpell.model.js'
import { computeTenureDays } from '../utils/employmentSpellResolver.js'
import { exitDateOf } from '../utils/statutoryReportUtils.js'
import { TenantRegistry } from '../models/TenantRegistry.model.js'
import { getTenantConnByDbName } from '../utils/tenantConnections.js'
import { runWithTenant } from '../utils/tenantContext.js'

const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
const allTenants = args.includes('--all-tenants')
const onlyTenant = (args.find(a => a.startsWith('--tenant=')) || '').split('=')[1] || null

const fmtDate = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '—')

const findMissingSpells = async () => {
    const candidates = await Employee.find({ previousSpellEmployeeID: { $ne: null } })
        .select('firstname lastname empCode organizationID joiningDate previousSpellEmployeeID')
        .lean()
    if (!candidates.length) return []

    const existingSpellEmployeeIds = new Set(
        (await EmploymentSpell.find({ employeeID: { $in: candidates.map(c => c._id) } }).select('employeeID').lean())
            .map(s => s.employeeID.toString())
    )
    const missing = candidates.filter(c => !existingSpellEmployeeIds.has(c._id.toString()))
    if (!missing.length) return []

    const priorIds = missing.map(m => m.previousSpellEmployeeID)
    const priorById = new Map(
        (await Employee.find({ _id: { $in: priorIds } })
            .select('joiningDate relievingDate lastWorkingDay resignationDate exitReason')
            .lean())
            .map(p => [p._id.toString(), p])
    )

    return missing.map(emp => {
        const prior = priorById.get(emp.previousSpellEmployeeID.toString()) || null
        const priorSpellStartDate = prior?.joiningDate || null
        const priorSpellEndDate = prior ? exitDateOf(prior) : null
        return {
            employeeID: emp._id,
            previousSpellEmployeeID: emp.previousSpellEmployeeID,
            organizationID: emp.organizationID,
            name: `${emp.firstname || ''} ${emp.lastname || ''}`.trim(),
            empCode: emp.empCode,
            rejoinDate: emp.joiningDate || new Date(),
            priorSpellStartDate,
            priorSpellEndDate,
            priorTenureDays: computeTenureDays(priorSpellStartDate, priorSpellEndDate),
            exitReason: prior?.exitReason || null,
        }
    })
}

const runCurrentDb = async (label) => {
    const rows = await findMissingSpells()

    if (!rows.length) {
        console.log(`  ${label}: no gaps — every rejoin-linked employee already has a spell record.`)
        return
    }

    console.log(`  ${label}: ${rows.length} employee(s) missing an EmploymentSpell record —`)
    for (const r of rows) {
        console.log(
            `    ${(r.empCode || '(no code)').padEnd(12)} ${(r.name || '(unnamed)').padEnd(28)}` +
            `  prior spell ${fmtDate(r.priorSpellStartDate)} → ${fmtDate(r.priorSpellEndDate)}  (${r.priorTenureDays}d)`,
        )
    }

    if (!APPLY) {
        console.log(`  ${label}: [DRY RUN] no changes written.`)
        return
    }

    let created = 0
    for (const r of rows) {
        await EmploymentSpell.create({
            employeeID: r.employeeID,
            previousSpellEmployeeID: r.previousSpellEmployeeID,
            organizationID: r.organizationID,
            priorSpellStartDate: r.priorSpellStartDate,
            priorSpellEndDate: r.priorSpellEndDate,
            priorTenureDays: r.priorTenureDays,
            exitReason: r.exitReason,
            rejoinDate: r.rejoinDate,
            rejoinPolicy: { restoreTenure: false, restoreBalances: false, resetEligibility: true },
            notes: 'Backfilled — no rejoin policy was captured when this link was originally created.',
        })
        created++
    }
    console.log(`  ${label}: created ${created}/${rows.length}.`)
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
