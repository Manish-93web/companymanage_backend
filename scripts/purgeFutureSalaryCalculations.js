/**
 * purgeFutureSalaryCalculations.js
 *
 * Removes SalaryCalculation records for payroll periods that have not started yet.
 *
 * WHY THESE EXIST
 * ---------------
 * Until the `isFuturePeriod` guard was added (utils/istDate.js, enforced in
 * HandleCalculateMonthlySalary and HandleBulkCalculateSalary), nothing stopped a payroll run
 * for a future month. The Month and Year pickers on the Salary Calculation page are two
 * independent selects, so "December" + next year sat one click away from the correct default.
 *
 * A future month has no attendance rows, so the engine reads every working day as absent and
 * writes a 100%-LOP record — full deduction, near-zero net. Downstream that record is
 * indistinguishable from a real one: it shows on the Income Tax Report's month-wise TDS table,
 * counts toward "months processed", and drags the TDS run-rate projection down.
 *
 * There is no UI or API path to remove one — `HandleDeleteCalculation` exists in the
 * controller but is not wired to any route — hence this script.
 *
 * Safety: locked records (isLocked) are never touched, and every record is printed before
 * anything is removed.
 *
 * Usage:
 *   node scripts/purgeFutureSalaryCalculations.js            # dry run — reports only
 *   node scripts/purgeFutureSalaryCalculations.js --apply    # actually remove them
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { SalaryCalculation } from '../models/SalaryCalculation.model.js'
import { Employee } from '../models/Employee.model.js'
import { istCurrentPeriod } from '../utils/istDate.js'

const APPLY = process.argv.includes('--apply')

const run = async () => {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI
    if (!uri) throw new Error('MONGODB_URI is not set')
    await mongoose.connect(uri)
    console.log(`db: ${mongoose.connection.db.databaseName}`)

    const { month, year } = istCurrentPeriod()
    console.log(`current period (IST): ${month}/${year} — anything later is a future period\n`)

    const rows = await SalaryCalculation.find({
        $or: [{ year: { $gt: year } }, { year, month: { $gt: month } }],
    })
        .select('employee month year totalDeductions finalPayableSalary lopDays presentDays isLocked createdAt')
        .lean()

    if (!rows.length) {
        console.log('No future-period salary records found. Nothing to do.')
        return
    }

    const targets = []
    for (const r of rows) {
        const emp = await Employee.findById(r.employee).select('firstname lastname empCode').lean()
        const who = emp ? `${emp.firstname} ${emp.lastname || ''} (${emp.empCode})`.trim() : String(r.employee)
        const flag = r.isLocked ? '  [LOCKED — skipped]' : ''
        console.log(
            `  ${String(r.month).padStart(2)}/${r.year}  ${who}` +
            `  lop=${r.lopDays ?? '-'}d present=${r.presentDays ?? '-'}d` +
            `  deduction=${r.totalDeductions ?? 0}  net=${r.finalPayableSalary ?? 0}` +
            `  created=${r.createdAt?.toISOString?.().slice(0, 10)}${flag}`
        )
        if (!r.isLocked) targets.push(r._id)
    }

    console.log(`\nfound: ${rows.length}   removable: ${targets.length}   locked/skipped: ${rows.length - targets.length}`)

    if (!APPLY) {
        console.log('\nDRY RUN — nothing was changed. Re-run with --apply to remove them.')
        return
    }

    const res = await SalaryCalculation.deleteMany({ _id: { $in: targets } })
    console.log(`\nremoved: ${res.deletedCount}`)
}

run()
    .catch((e) => { console.error(e); process.exitCode = 1 })
    .finally(() => mongoose.disconnect())
