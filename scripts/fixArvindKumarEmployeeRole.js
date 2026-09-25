/**
 * fixArvindKumarEmployeeRole.js
 *
 * One-off correction. On 2026-08-26 an Admin gave Arvind Kumar (Employee, EMP0003, Indebo
 * Care LLP) elevated permissions via "Associate with HR Users" from the Employee edit page.
 * That UI section (and the "Permission Roles" field next to it) is only shown when
 * `formdata.role !== 'Employee'` (EmployeesPage.jsx ~line 273), so the Admin first changed
 * Employee.role from "Employee" to "HR" just to unlock it — not because HR-ness was actually
 * intended for his structural role.
 *
 * That role flip had a real side effect: reportingManagerValidator.js treats role:"HR" as the
 * "Central HR chain" (only HR/Admin may be a reporting manager for an HR-role employee), which
 * broke Sanjay Vanjani (role: Manager) as Arvind's manager in HandleBulkAssignManagers.
 *
 * FIX (user-confirmed 2026-09-02): Employee.role "HR" -> "Employee". Nothing else touched —
 * per docs/hr_employee_link phase 3 notes, "role" is deliberately never synced between
 * HumanResources and Employee (unrelated concepts sharing a field name), so his linked
 * HumanResources login, its Owner rights, and his PermissionAssignment (HR Executive role,
 * scope PPT INC) are untouched by this and keep working exactly as before. Sanjay Vanjani
 * remains his reporting manager (already set, becomes valid again once role reverts).
 *
 * Side effect to expect: the "Permission Roles" field and "Associated with HR Users" badge in
 * the Employee edit dialog are gated on role !== 'Employee', so they'll stop showing there —
 * his permissions are still fully manageable via Access Control Hub / the HR Users page.
 *
 * SAFETY: default (no flags) = DRY RUN, prints before/after, writes nothing. Pass --apply to
 * write. Uses updateOne ($set), not .save().
 *
 * Usage (from DigitalBrandAI.Hrms.Backend/):
 *   node scripts/fixArvindKumarEmployeeRole.js            # dry run
 *   node scripts/fixArvindKumarEmployeeRole.js --apply    # writes
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { Employee } from '../models/Employee.model.js'

const APPLY = process.argv.includes('--apply')
const EMPLOYEE_ID = '6a01adb5902443401b3b6468'

const main = async () => {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI
    if (!uri) { console.error('✖ MONGODB_URI not set'); process.exit(1) }
    await mongoose.connect(uri)
    console.log(`✔ Connected  ${APPLY ? '[APPLY MODE]' : '[DRY RUN — nothing will be written]'}\n`)

    const emp = await Employee.findById(EMPLOYEE_ID).select('firstname lastname empCode role status linkedHRID')
    if (!emp) { console.error('✖ Employee not found — aborting.'); process.exit(1) }
    if (String(emp.empCode) !== 'EMP0003' || emp.firstname !== 'Arvind') {
        console.error(`✖ Safety check failed: expected Arvind Kumar / EMP0003, found "${emp.firstname} ${emp.lastname}" / ${emp.empCode} — aborting.`)
        process.exit(1)
    }

    if (emp.role === 'Employee') {
        console.log(`── ${emp.firstname} ${emp.lastname} (${emp.empCode}) ── already Employee — nothing to do.`)
        await mongoose.disconnect()
        return
    }

    console.log(`── ${emp.firstname} ${emp.lastname} (${emp.empCode}) ──`)
    console.log(`  BEFORE  role=${emp.role}  linkedHRID=${emp.linkedHRID || 'none'}`)
    console.log(`  AFTER   role=Employee  linkedHRID=${emp.linkedHRID || 'none'} (unchanged)`)

    if (APPLY) {
        await Employee.updateOne({ _id: emp._id }, { $set: { role: 'Employee' } })
        console.log(`  ✔ APPLIED`)
    }

    if (!APPLY) {
        console.log('\nDry run complete — nothing written. Re-run with --apply to write this change.')
    } else {
        console.log('\n✔ Write complete.')
    }

    await mongoose.disconnect()
}

main().catch(e => { console.error(e); process.exit(1) })
