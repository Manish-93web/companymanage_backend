/**
 * fixShubhamKanpeki.js
 *
 * One-off fix for Shubham Sharma in Kanpeki Group.
 *
 * UPDATED AFTER THE FIRST DRY RUN (2026-08-11): there is NO HumanResources record for him at
 * all — his "Whole Company HR" access, if real, is almost certainly an RBAC PermissionAssignment
 * sitting directly on one of his Employee records, not a separate HR login. There are TWO
 * Employee records: EMP0031 (org=Packmen Exim, Inactive, 5 real Attendance records) and EMP0004
 * (org=Kanpeki Group, Active, 0 history, salary billed to Packmen via override). Since EMP0031
 * is already at Packmen and has real history, the safe move is to DELETE ONLY EMP0004 (0 history)
 * and reactivate EMP0031 through the app UI — not delete both and recreate from scratch.
 *
 * SAFETY DESIGN — read this before running:
 *   1. Default (no flags) = DRY RUN. Connects, searches, PRINTS what it finds. Writes nothing.
 *   2. It looks up how many Attendance / SalaryCalculation / Leave documents reference each
 *      matched Employee record. If that count is > 0 for ANY of them, it REFUSES to delete
 *      even with --apply, because that means there IS real history and the in-app "Transfer
 *      Employee" feature should be used instead, not a delete+recreate.
 *   3. It also looks up any PermissionAssignment sitting directly on each matched Employee
 *      (userModel: 'Employee') — likely how his group-wide HR access is actually granted. If
 *      the employee you ask to delete holds one, it REFUSES unless you also pass
 *      --movePermissionTo=<survivingEmployeeId> (re-points the grant) or
 *      --movePermissionTo=drop (only if you're sure it should not survive).
 *   4. Deleting anything requires ALL of: --apply AND --hrId=<id-or-none> AND --empId=<id> —
 *      copy these exact ids from the dry-run output first. Running --apply with no ids does
 *      nothing destructive; it just refuses and tells you what's missing.
 *   5. If Kanpeki Group turns out to be a DEDICATED tenant database (not the shared default
 *      DB this connects to via MONGODB_URI), it says so instead of silently checking nothing.
 *
 * Usage (run from the DigitalBrandAI.Hrms.Backend folder, so .env and node_modules resolve):
 *   node scripts/fixShubhamKanpeki.js                                                     # dry run
 *   node scripts/fixShubhamKanpeki.js --apply --hrId=none --empId=<EMP0004 id>            # if no PermissionAssignment on EMP0004
 *   node scripts/fixShubhamKanpeki.js --apply --hrId=none --empId=<EMP0004 id> \
 *       --movePermissionTo=<EMP0031 id>                                                    # if EMP0004 DOES hold the HR grant
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { HumanResources } from '../models/HR.model.js'
import { Employee } from '../models/Employee.model.js'
import { Organization } from '../models/Organization.model.js'
import { Attendance } from '../models/Attendance.model.js'
import { SalaryCalculation } from '../models/SalaryCalculation.model.js'
import { Leave } from '../models/Leave.model.js'
import { TenantRegistry } from '../models/TenantRegistry.model.js'
import { PermissionAssignment } from '../models/PermissionAssignment.model.js'
import { Deputation } from '../models/Deputation.model.js'
import { EmployeeMovement } from '../models/EmployeeMovement.model.js'
// Imported purely so mongoose registers the schema — PermissionAssignment.populate('roles')
// throws "Schema hasn't been registered for model Role" without it.
import '../models/Role.model.js'

const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
const getArg = (name) => args.find(a => a.startsWith(`--${name}=`))?.split('=')[1] || null
const hrIdArg = getArg('hrId')
const empIdArg = getArg('empId')
const CONTACT = '9971801913'

const main = async () => {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI
    if (!uri) {
        console.error('✖ MONGODB_URI is not set.')
        process.exit(1)
    }
    await mongoose.connect(uri)
    console.log(`✔ Connected to the default DB${APPLY ? '  [APPLY MODE]' : '  [DRY RUN — nothing will be written]'}\n`)

    // ── 0. Sanity check: is Kanpeki a dedicated tenant, not this default DB? ──────────────
    const org = await Organization.findOne({ name: /kanpeki/i }).select('name').lean()
    if (!org) {
        const tenantRow = await TenantRegistry.findOne({ displayName: /kanpeki/i }).lean()
        if (tenantRow) {
            console.log(`⚠ "Kanpeki" was NOT found in this default database, but IS registered as a`)
            console.log(`  DEDICATED tenant here: dbName="${tenantRow.dbName}". This script only looks`)
            console.log(`  at the default/shared database and would find nothing real from here.`)
            console.log(`  Stop — point MONGODB_URI at that dbName (or ask me to adjust the script)`)
            console.log(`  before running this again.`)
        } else {
            console.log('⚠ No organization matching "Kanpeki" was found in the shared DB or TenantRegistry.')
            console.log('  Double-check MONGODB_URI / spelling before proceeding.')
        }
        await mongoose.disconnect()
        return
    }
    console.log(`✔ Found organization: ${org.name}  (_id=${org._id})\n`)

    // ── 1. Find candidate HR + Employee records ───────────────────────────────────────────
    const nameQuery = { firstname: /shubham/i, lastname: /sharma/i }
    const hrMatches = await HumanResources.find({
        $or: [{ contactnumber: CONTACT }, nameQuery],
    }).select('firstname lastname email contactnumber organizationID linkedEmployeeID role').populate('organizationID', 'name').lean()

    const empMatches = await Employee.find({
        $or: [{ contactnumber: CONTACT }, nameQuery],
    }).select('firstname lastname email contactnumber empCode organizationID linkedHRID status salaryOrganizationID').populate('organizationID', 'name').populate('salaryOrganizationID', 'name').lean()

    console.log(`── HumanResources matches (${hrMatches.length}) ──`)
    for (const hr of hrMatches) {
        console.log(`  _id=${hr._id}  ${hr.firstname} ${hr.lastname}  <${hr.email}>  contact=${hr.contactnumber}`)
        console.log(`    org=${hr.organizationID?.name || 'NONE'}  role=${hr.role}  linkedEmployeeID=${hr.linkedEmployeeID || 'none'}`)
    }
    console.log(`\n── Employee matches (${empMatches.length}) ──`)
    for (const emp of empMatches) {
        console.log(`  _id=${emp._id}  ${emp.firstname} ${emp.lastname}  <${emp.email}>  contact=${emp.contactnumber}  empCode=${emp.empCode}`)
        console.log(`    org=${emp.organizationID?.name || 'NONE'}  status=${emp.status}  salaryOrg(override)=${emp.salaryOrganizationID?.name || 'none'}  linkedHRID=${emp.linkedHRID || 'none'}`)

        const [attCount, salCount, leaveCount, deputations, movementCount] = await Promise.all([
            Attendance.countDocuments({ employee: emp._id }),
            SalaryCalculation.countDocuments({ employee: emp._id }),
            Leave.countDocuments({ employee: emp._id }),
            // Deputation.employee is REQUIRED — deleting the employee orphans these rows.
            Deputation.find({ employee: emp._id }).select('status startDate endDate hostOrganizationID homeOrganizationID').populate('hostOrganizationID', 'name').lean(),
            EmployeeMovement.countDocuments({ employee: emp._id }),
        ])
        console.log(`    history → Attendance=${attCount}  SalaryCalculation=${salCount}  Leave=${leaveCount}  EmployeeMovement=${movementCount}`)
        for (const d of deputations) {
            console.log(`    DEPUTATION _id=${d._id}  status=${d.status}  host=${d.hostOrganizationID?.name || '?'}  ${d.startDate?.toISOString?.().slice(0, 10)} → ${d.endDate ? d.endDate.toISOString().slice(0, 10) : 'Ongoing'}`)
        }
        if (deputations.length === 0) console.log('    DEPUTATION: none')
        emp._historyCount = attCount + salCount + leaveCount
        emp._deputations = deputations
        emp._movementCount = movementCount

        // No HumanResources record matched at all — his "Whole Company HR" access, if real,
        // is most likely an RBAC PermissionAssignment sitting directly on this Employee doc
        // (the same pattern this codebase already uses for a permitted "Accounts Executive"
        // employee), not a separate HR login. Check it.
        const assignment = await PermissionAssignment.findOne({ user: emp._id, userModel: 'Employee' })
            .populate('roles', 'name')
            .lean()
        if (assignment) {
            const orgNames = assignment.scopeOrganizationIDs?.length
                ? (await Organization.find({ _id: { $in: assignment.scopeOrganizationIDs } }).select('name').lean()).map(o => o.name).join(', ')
                : 'GLOBAL (empty scopeOrganizationIDs)'
            console.log(`    PermissionAssignment: roles=[${(assignment.roles || []).map(r => r.name).join(', ')}]  isActive=${assignment.isActive}  scope=${orgNames}`)
        } else {
            console.log('    PermissionAssignment: none')
        }
    }

    console.log('\n───────────────────────────────────────────────────────')

    if (!APPLY) {
        console.log('Dry run complete. Nothing was changed.')
        console.log('To delete, copy the exact _id values above and run:')
        console.log('  node scripts/fixShubhamKanpeki.js --apply --hrId=<id> --empId=<id-or-none>')
        await mongoose.disconnect()
        return
    }

    // ── 2. Apply mode — only touches the EXACT ids you passed in ─────────────────────────
    if (!hrIdArg) {
        console.error('✖ --apply requires --hrId=<id> (use "none" if there truly is no HR record to delete).')
        await mongoose.disconnect()
        process.exit(1)
    }
    if (!empIdArg) {
        console.error('✖ --apply requires --empId=<id> (use "none" if there is no Employee record to delete).')
        await mongoose.disconnect()
        process.exit(1)
    }

    if (empIdArg !== 'none') {
        const emp = empMatches.find(e => e._id.toString() === empIdArg)
        if (!emp) {
            console.error(`✖ empId=${empIdArg} was not one of the matches printed above. Refusing to guess — aborting.`)
            await mongoose.disconnect()
            process.exit(1)
        }
        if (emp._historyCount > 0) {
            console.error(`✖ Employee ${emp.firstname} ${emp.lastname} (${emp._id}) has ${emp._historyCount} real`)
            console.error(`  history record(s) (attendance/salary/leave). Refusing to delete — use the app's`)
            console.error(`  "Transfer Employee" feature instead, which preserves history. Aborting.`)
            await mongoose.disconnect()
            process.exit(1)
        }

        // Deputation.employee is REQUIRED, so a surviving row would point at a deleted employee
        // and surface as a broken entry on the Deputations page. Require an explicit decision.
        if (emp._deputations?.length > 0 || emp._movementCount > 0) {
            if (!args.includes('--deleteDeputations')) {
                console.error(`✖ Employee ${emp._id} has ${emp._deputations.length} Deputation row(s) and`)
                console.error(`  ${emp._movementCount} EmployeeMovement row(s). Deleting the employee would ORPHAN them.`)
                console.error(`  Re-run adding --deleteDeputations to remove those rows along with the employee.`)
                await mongoose.disconnect()
                process.exit(1)
            }
            const dep = await Deputation.deleteMany({ employee: emp._id })
            const mov = await EmployeeMovement.deleteMany({ employee: emp._id })
            console.log(`  (deleted ${dep.deletedCount} Deputation + ${mov.deletedCount} EmployeeMovement row(s) for ${emp._id})`)
        }

        // A deleted user's PermissionAssignment becomes an orphaned, dead reference — if that
        // assignment is what actually grants his group-wide HR access, deleting it silently
        // strips that access. Refuse unless told where to move it, or that it's fine to drop.
        const assignment = await PermissionAssignment.findOne({ user: emp._id, userModel: 'Employee' })
        if (assignment) {
            const movePermissionTo = getArg('movePermissionTo')
            const setScopeOrg = getArg('setScopeOrg')
            if (movePermissionTo === 'drop') {
                await PermissionAssignment.deleteOne({ _id: assignment._id })
                console.log(`  (dropped the PermissionAssignment on ${emp._id} per --movePermissionTo=drop)`)
            } else if (movePermissionTo) {
                // Moving the assignment ALONE can silently shrink access. This grant has an
                // EMPTY scopeOrganizationIDs ("global"), so today its reach comes entirely from
                // the holder's own req.ORGID tree. Re-pointing it at an employee who sits on a
                // LEAF org would collapse that reach to just that leaf. --setScopeOrg pins the
                // intended org explicitly so the move is reach-preserving in one step.
                const update = { user: movePermissionTo }
                if (setScopeOrg) update.scopeOrganizationIDs = [setScopeOrg]
                await PermissionAssignment.updateOne({ _id: assignment._id }, { $set: update })
                console.log(`  (moved the PermissionAssignment from ${emp._id} to ${movePermissionTo}`
                    + (setScopeOrg ? `, scope pinned to ${setScopeOrg})` : ')'))
                if (!setScopeOrg && (assignment.scopeOrganizationIDs || []).length === 0) {
                    console.log('  ⚠ WARNING: that grant had an EMPTY (global) scope and you did not pass')
                    console.log('    --setScopeOrg. If the destination employee sits on a leaf org, their')
                    console.log('    effective reach just shrank to that org. Set it in Access Control Hub now.')
                }
            } else {
                console.error(`✖ Employee ${emp.firstname} ${emp.lastname} (${emp._id}) HOLDS A PermissionAssignment`)
                console.error(`  (this is very likely his "Whole Company HR" grant). Deleting the employee without`)
                console.error(`  moving it would silently strip that access. Re-run adding either:`)
                console.error(`    --movePermissionTo=<survivingEmployeeId>   (re-point the grant, e.g. the other Employee id)`)
                console.error(`    --movePermissionTo=drop                    (only if you are sure it should not survive)`)
                await mongoose.disconnect()
                process.exit(1)
            }
        }

        const empOrg = emp.organizationID?._id
        await Employee.deleteOne({ _id: emp._id })
        if (empOrg) await Organization.updateOne({ _id: empOrg }, { $pull: { employees: emp._id } })
        console.log(`✔ Deleted Employee ${emp.firstname} ${emp.lastname} (${emp._id}) — 0 history records, safe delete.`)
    } else {
        console.log('— Skipping Employee delete (empId=none).')
    }

    if (hrIdArg !== 'none') {
        const hr = hrMatches.find(h => h._id.toString() === hrIdArg)
        if (!hr) {
            console.error(`✖ hrId=${hrIdArg} was not one of the matches printed above. Refusing to guess — aborting.`)
            await mongoose.disconnect()
            process.exit(1)
        }
        const hrOrg = hr.organizationID?._id
        await HumanResources.deleteOne({ _id: hr._id })
        if (hrOrg) await Organization.updateOne({ _id: hrOrg }, { $pull: { HRs: hr._id } })
        console.log(`✔ Deleted HumanResources ${hr.firstname} ${hr.lastname} (${hr._id}).`)
    } else {
        console.log('— Skipping HR delete (hrId=none).')
    }

    console.log('\nDone. Both his email and contact number are now free — recreate him via')
    console.log('HR Users → Create HR (Organization = Kanpeki Group, check "Create Associated')
    console.log('Employee Profile", Employee Organization = Packmen Exim Private Limited).')

    await mongoose.disconnect()
}

main().catch(async (err) => {
    console.error('✖ Failed:', err.message)
    try { await mongoose.disconnect() } catch { /* already down */ }
    process.exit(1)
})
