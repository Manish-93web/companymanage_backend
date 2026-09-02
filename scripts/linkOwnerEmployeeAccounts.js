/**
 * linkOwnerEmployeeAccounts.js
 *
 * Makes an Owner's HR login and their Employee login behave like ONE account.
 *
 * WHY THIS IS NEEDED
 * ------------------
 * There is no unified User/Person collection in this system. `availableRoles` on the unified
 * login response is DERIVED at login time (controllers/UnifiedAuth.controller.js): the same
 * identifier + password is tried against the Admin, HumanResources and Employee collections,
 * and every collection it matches contributes a role.
 *
 * So when a client is onboarded as an Owner (an HR record + the Owner RBAC role) and their
 * Employee record is created separately from the Employees page, the two records carry
 * DIFFERENT password hashes. The person then has to remember which password opens which
 * surface, and `availableRoles` only ever contains the one collection their password matched.
 *
 * This script makes the Employee record's password match the HR record's, so a single
 * password logs them in everywhere and `availableRoles` reports both. Nothing is deleted —
 * merging the documents themselves would mean losing either the Owner's RBAC assignment or
 * the employee's attendance/payroll history, which are keyed to their respective _ids.
 *
 * Mobile behaviour is already correct and needs no change here: UnifiedAuth blocks the Admin
 * and HR branches for mobile clients (`isMobileClient`), so an Owner who also has an Employee
 * profile automatically lands on the Employee surface on the phone and the full portal on web.
 *
 * WHAT IT DOES, per matched pair (same email, HR record holding the Owner role):
 *   1. Copies the HR record's password hash onto the Employee record (HR is the source of
 *      truth — that is the credential the Owner was onboarded with).
 *   2. Reports the roles the person will get at login, so the result is verifiable.
 *
 * Idempotent: re-running when the hashes already match changes nothing.
 *
 * Usage:
 *   node scripts/linkOwnerEmployeeAccounts.js --dry-run              # report only (DEFAULT)
 *   node scripts/linkOwnerEmployeeAccounts.js --apply                # write changes
 *   node scripts/linkOwnerEmployeeAccounts.js --apply --email=sid.gupta@biggpocket.com
 *   node scripts/linkOwnerEmployeeAccounts.js --apply --source=employee   # employee pw wins
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { HumanResources } from '../models/HR.model.js'
import { Employee } from '../models/Employee.model.js'
import { Role } from '../models/Role.model.js'
import { PermissionAssignment } from '../models/PermissionAssignment.model.js'

const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
const emailArg = args.find(a => a.startsWith('--email='))?.split('=')[1]?.toLowerCase() || null
const sourceArg = args.find(a => a.startsWith('--source='))?.split('=')[1]?.toLowerCase() || 'hr'

if (!['hr', 'employee'].includes(sourceArg)) {
    console.error(`✖ --source must be "hr" or "employee" (got "${sourceArg}")`)
    process.exit(1)
}

const main = async () => {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI
    if (!uri) {
        console.error('✖ MONGO_URI is not set in the environment.')
        process.exit(1)
    }
    await mongoose.connect(uri)
    console.log(`✔ Connected${APPLY ? '  [APPLY — changes WILL be written]' : '  [DRY RUN — nothing will be written]'}\n`)

    const ownerRole = await Role.findOne({ name: 'Owner', organizationID: null }).lean()
    if (!ownerRole) {
        console.error('✖ The "Owner" role is not seeded in this database — nothing to match against.')
        await mongoose.disconnect()
        process.exit(1)
    }

    // Everyone currently holding the Owner role, grouped by the collection they live in.
    const assignments = await PermissionAssignment.find({ roles: ownerRole._id, isActive: true })
        .select('user userModel scopeOrganizationIDs')
        .lean()

    const hrOwnerIds = assignments.filter(a => (a.userModel || 'HumanResources') === 'HumanResources').map(a => a.user)
    if (hrOwnerIds.length === 0) {
        console.log('No HR-based Owners found. Nothing to do.')
        await mongoose.disconnect()
        return
    }

    const hrQuery = { _id: { $in: hrOwnerIds } }
    if (emailArg) hrQuery.email = emailArg
    const hrOwners = await HumanResources.find(hrQuery).select('firstname lastname email password organizationID').lean()

    let pairs = 0, wouldChange = 0, changed = 0, alreadyOk = 0, noEmployee = 0

    for (const hr of hrOwners) {
        if (!hr.email) continue

        // Same person = same email. Status is not filtered: an inactive employee record still
        // needs the synced password for when it is reactivated.
        const employee = await Employee.findOne({ email: hr.email })
        if (!employee) {
            noEmployee++
            console.log(`—  ${hr.email.padEnd(34)} Owner (HR) with no Employee record — skipped`)
            continue
        }

        pairs++
        const from = sourceArg === 'hr' ? hr : employee
        const to = sourceArg === 'hr' ? employee : hr
        const targetLabel = sourceArg === 'hr' ? 'Employee' : 'HR'

        if (to.password === from.password) {
            alreadyOk++
            console.log(`✔  ${hr.email.padEnd(34)} already linked — one password opens both`)
            continue
        }

        if (!APPLY) {
            wouldChange++
            console.log(`→  ${hr.email.padEnd(34)} would copy ${sourceArg.toUpperCase()} password onto the ${targetLabel} record`)
            continue
        }

        if (sourceArg === 'hr') {
            await Employee.updateOne({ _id: employee._id }, { $set: { password: hr.password } })
        } else {
            await HumanResources.updateOne({ _id: hr._id }, { $set: { password: employee.password } })
        }
        changed++
        console.log(`✔  ${hr.email.padEnd(34)} ${targetLabel} password synced — availableRoles will now be [HR, ${employee.role === 'Manager' ? 'Manager, Employee' : 'Employee'}]`)
    }

    console.log('\n─────────────── Summary ───────────────')
    console.log(`HR-based Owners examined : ${hrOwners.length}`)
    console.log(`Owner+Employee pairs     : ${pairs}`)
    console.log(`Owners with no Employee  : ${noEmployee}`)
    console.log(`Already linked           : ${alreadyOk}`)
    if (APPLY) console.log(`Linked now               : ${changed}`)
    else console.log(`Would be linked          : ${wouldChange}   (re-run with --apply to write)`)
    console.log('───────────────────────────────────────')
    console.log('\nNote: on mobile the Admin/HR branches are blocked by UnifiedAuth, so these')
    console.log('users automatically get the Employee surface on the phone and the full')
    console.log('portal on web — no further change needed for that.')

    await mongoose.disconnect()
}

main().catch(async (err) => {
    console.error('✖ Failed:', err.message)
    try { await mongoose.disconnect() } catch { /* already down */ }
    process.exit(1)
})
