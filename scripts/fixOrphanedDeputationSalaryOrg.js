/**
 * fixOrphanedDeputationSalaryOrg.js
 *
 * Completes fixAnshuSainiHomeOrg.js / fixKhayingmiTiamongbaHomeOrg.js (2026-08-12): those
 * scripts corrected Employee.organizationID (home org), the Deputation, and the
 * EmployeeMovement ledger row for three employees who were wrongly created directly under
 * their deputation host org. They did NOT touch the employee's existing `Salary` (structure/
 * CTC) document, which was created earlier under the then-current (wrong) organizationID and
 * was never migrated to the corrected home org.
 *
 * Every other write path treats Salary.organizationID as "always the employee's home org",
 * independent of who bills for payroll that month (HandleCreateSalary / SalaryRevision's
 * writeSalaryFromRevision upsert / SalaryCalculation.controller's bulk-calc org grouping all
 * key off home org) — see SalaryCalculation.controller.js:738's own comment, "salary stays
 * with employee". So a Salary doc left under the pre-correction org becomes unreachable the
 * next time anyone runs that employee's payroll: `SalaryCalculation.controller.js`'s single
 * calculate looks up `Salary.findOne({ employee, organizationID: homeOrgID })`, which no
 * longer matches.
 *
 * Confirmed symptom: Anshu Saini's April–July 2026 SalaryCalculation runs all predate the
 * 2026-08-12 fix (last one created 2026-08-04); her August 2026 calculate — the first
 * attempt since the fix — fails with "No salary record found for this employee." Khayingmi
 * and Tiamongba are in the identical state and will hit the same wall on their next run.
 *
 * FIX: for each target employee, if their (single, current) Salary doc's organizationID does
 * not match Employee.organizationID (the corrected home org), retag it to match.
 *
 * SAFETY: default (no flags) = DRY RUN, prints the full before/after diff, writes nothing.
 * Pass --apply to write. Uses updateOne (targeted $set) on Salary only — does not touch
 * Employee/Deputation/EmployeeMovement, which are already correct.
 *
 * Usage (from DigitalBrandAI.Hrms.Backend/):
 *   node scripts/fixOrphanedDeputationSalaryOrg.js            # dry run
 *   node scripts/fixOrphanedDeputationSalaryOrg.js --apply    # writes
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { Employee } from '../models/Employee.model.js'
import { Salary } from '../models/Salary.model.js'
import { Organization } from '../models/Organization.model.js'

const APPLY = process.argv.includes('--apply')

const TARGETS = [
    { employeeId: '6930270f42c84574fb3d14d1', label: 'Anshu Saini (EMP0026)' },
    { employeeId: '6989c6cb4986cce6ffea1fcf', label: 'Khayingmi Shimreisa' },
    { employeeId: '6989c6c84986cce6ffea1fa3', label: 'Tiamongba' },
]

const main = async () => {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI
    if (!uri) { console.error('✖ MONGODB_URI not set'); process.exit(1) }
    await mongoose.connect(uri)
    console.log(`✔ Connected  ${APPLY ? '[APPLY MODE]' : '[DRY RUN — nothing will be written]'}\n`)

    const orgNameCache = new Map()
    const orgName = async (id) => {
        if (!id) return 'none'
        const key = id.toString()
        if (!orgNameCache.has(key)) {
            const o = await Organization.findById(key).select('name').lean()
            orgNameCache.set(key, o?.name || key)
        }
        return orgNameCache.get(key)
    }

    for (const target of TARGETS) {
        const emp = await Employee.findById(target.employeeId).select('organizationID empCode').lean()
        if (!emp) {
            console.log(`✖ ${target.label}: employee not found — skipping.\n`)
            continue
        }
        const homeOrgID = String(emp.organizationID)

        // Every employee here has exactly one Salary doc today (confirmed against live data
        // before writing this script) — but loop over all of them defensively rather than
        // assuming that stays true.
        const salaries = await Salary.find({ employee: target.employeeId })
        if (salaries.length === 0) {
            console.log(`── ${target.label} (${emp.empCode}) ── no Salary doc — nothing to do.\n`)
            continue
        }

        for (const sal of salaries) {
            const salOrgID = String(sal.organizationID)
            if (salOrgID === homeOrgID) {
                console.log(`── ${target.label} (${emp.empCode}) ── Salary ${sal._id} already on home org (${await orgName(homeOrgID)}) — skipping.\n`)
                continue
            }
            console.log(`── ${target.label} (${emp.empCode}) ── Salary ${sal._id}`)
            console.log(`  BEFORE  organizationID=${await orgName(salOrgID)}`)
            console.log(`  AFTER   organizationID=${await orgName(homeOrgID)}`)
            if (APPLY) {
                await Salary.updateOne({ _id: sal._id }, { $set: { organizationID: homeOrgID } })
                console.log('  ✔ APPLIED')
            }
            console.log('')
        }
    }

    if (!APPLY) {
        console.log('Dry run complete — nothing written. Re-run with --apply to write these changes.')
    } else {
        console.log('✔ All writes complete.')
    }

    await mongoose.disconnect()
}

main().catch(e => { console.error(e); process.exit(1) })
