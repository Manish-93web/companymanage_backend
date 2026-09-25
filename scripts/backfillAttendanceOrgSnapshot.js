/**
 * backfillAttendanceOrgSnapshot.js
 *
 * Follow-up to fixKhayingmiTiamongbaHomeOrg.js / fixAnshuSainiHomeOrg.js. Those scripts
 * corrected Employee.organizationID (home org) for 3 employees, but Attendance/Leave
 * documents snapshot `organizationID` AT THE TIME they were first created
 * (`saveCheckInLog`: `organizationID: employee.organizationID`) — they are not a live
 * reference, so correcting the Employee record does not retroactively update history
 * already written under the old (wrong) org. Discovered because the Admin Attendance
 * Calendar, filtered to Salon Basics, showed these employees as blank/Absent for their
 * whole history — their real check-ins are stamped with the OLD org and become invisible
 * once the org filter changes.
 *
 * SCOPE (confirmed via read-only aggregation against live data, 2026-08-12):
 *   - Anshu Saini      (employee=6930270f42c84574fb3d14d1): 194 Attendance + 6 Leave,
 *     all under Salon India Technologies (69030f8c35e719864a89ca98) -> Salon Basics.
 *   - Khayingmi Shimreisa (employee=6989c6cb4986cce6ffea1fcf): 4 Attendance, 0 Leave,
 *     under Tweak Promenade (6989a7aaa2419f066d90fb1f) -> Salon Basics.
 *   - Tiamongba        (employee=6989c6c84986cce6ffea1fa3): 159 Attendance, 0 Leave,
 *     under Tweak Promenade -> Salon Basics.
 *
 * DELIBERATELY OUT OF SCOPE: SalaryCalculation documents. Anshu and Khayingmi each have
 * 2 SalaryCalculation records still under their old org (their remaining records are
 * already correctly under Salon Basics, via the pre-existing payroll-billing override).
 * Those 2-each are real, completed payroll runs — retroactively changing which legal
 * entity a completed payroll run belonged to has statutory/filing implications (PF/ESI/PT
 * would appear remitted by a different entity than actually filed) that this script does
 * not decide unilaterally. Left untouched pending an explicit decision.
 *
 * SAFETY: default (no flags) = DRY RUN, prints per-employee counts before/after, writes
 * nothing. Pass --apply to write. Uses updateMany (targeted $set on organizationID only).
 *
 * Usage (from DigitalBrandAI.Hrms.Backend/):
 *   node scripts/backfillAttendanceOrgSnapshot.js            # dry run
 *   node scripts/backfillAttendanceOrgSnapshot.js --apply    # writes
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { Attendance } from '../models/Attendance.model.js'
import { Leave } from '../models/Leave.model.js'

const APPLY = process.argv.includes('--apply')
const SALON_BASICS_ID = '693a7315d6c5c60836ee817f'

const TARGETS = [
    { employeeId: '6930270f42c84574fb3d14d1', oldOrgId: '69030f8c35e719864a89ca98', label: 'Anshu Saini (EMP0026)' },
    { employeeId: '6989c6cb4986cce6ffea1fcf', oldOrgId: '6989a7aaa2419f066d90fb1f', label: 'Khayingmi Shimreisa (EMP0024)' },
    { employeeId: '6989c6c84986cce6ffea1fa3', oldOrgId: '6989a7aaa2419f066d90fb1f', label: 'Tiamongba (EMP0025)' },
]

const main = async () => {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI
    if (!uri) { console.error('✖ MONGODB_URI not set'); process.exit(1) }
    await mongoose.connect(uri)
    console.log(`✔ Connected  ${APPLY ? '[APPLY MODE]' : '[DRY RUN — nothing will be written]'}\n`)

    for (const t of TARGETS) {
        console.log(`── ${t.label} ──`)

        const attCount = await Attendance.countDocuments({ employee: t.employeeId, organizationID: t.oldOrgId })
        const leaveCount = await Leave.countDocuments({ employee: t.employeeId, organizationID: t.oldOrgId })
        console.log(`  Attendance under old org: ${attCount}   Leave under old org: ${leaveCount}`)

        if (APPLY) {
            const attResult = await Attendance.updateMany(
                { employee: t.employeeId, organizationID: t.oldOrgId },
                { $set: { organizationID: SALON_BASICS_ID } }
            )
            const leaveResult = await Leave.updateMany(
                { employee: t.employeeId, organizationID: t.oldOrgId },
                { $set: { organizationID: SALON_BASICS_ID } }
            )
            console.log(`  ✔ Attendance matched=${attResult.matchedCount} modified=${attResult.modifiedCount}`)
            console.log(`  ✔ Leave matched=${leaveResult.matchedCount} modified=${leaveResult.modifiedCount}`)
        }
        console.log('')
    }

    if (!APPLY) {
        console.log('Dry run complete — nothing written. Re-run with --apply to write these changes.')
    } else {
        console.log('✔ All writes complete.')
    }

    await mongoose.disconnect()
}

main().catch(e => { console.error(e); process.exit(1) })
