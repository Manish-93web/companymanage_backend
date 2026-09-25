/**
 * fixAnshuSainiHomeOrg.js
 *
 * One-off correction for the same class of mistake fixed for Khayingmi Shimreisa and
 * Tiamongba in fixKhayingmiTiamongbaHomeOrg.js: an employee wrongly created directly under
 * a host-like org, with a legacy Deputation (migrated from the old embedded array on
 * 2026-08-05) faking the real employer via payrollOwner:'other' billing instead of via
 * homeOrganizationID.
 *
 * TARGET: Anshu Saini, Employee._id=6930270f42c84574fb3d14d1, empCode=SAINT-0004,
 * email=anshusaini0923@gmail.com. (There is a second, unrelated "Anshu Saini" record,
 * _id=69abb9dd8875f971fc90d1fa/empCode=EMP0006, different email/phone, org="Test
 * Organization", with only historical/Completed deputations — NOT touched by this script.)
 *
 * CURRENT (WRONG) STATE:
 *   - Employee.organizationID = Salon India Technologies Private Limited (should be Salon Basics)
 *   - Deputation (6a72d57995602c3247854db1): homeOrganizationID = hostOrganizationID = Salon
 *     India Technologies (within-org shape), payrollOwner:'other' billing Salon Basics.
 *   - department = "IT Department", designation = "Software Tester" — both masters scoped to
 *     Salon India Technologies, which Salon Basics does not share (separate root orgs).
 *   - empCode SAINT-0004 does not collide with anything already in Salon Basics.
 *
 * FIX (user-confirmed pattern, same as the Khayingmi/Tiamongba correction):
 *   1. Employee.organizationID -> Salon Basics. empCode regenerated via generateEmployeeCode
 *      for Salon Basics's own sequence. department/designation (home-side) cleared to null.
 *   2. Deputation corrected in place (same _id, same movementID):
 *        - homeOrganizationID: Salon India Technologies -> Salon Basics
 *        - hostOrganizationID: unchanged (Salon India Technologies)
 *        - hostDepartmentID / hostDesignationID: set to her actual IT Department / Software
 *          Tester (previously null, relying on home==host being Salon India — no longer true)
 *        - payrollOwner: 'other'+Salon Basics -> 'home' (home is now Salon Basics, so this
 *          preserves "paid by Salon Basics" without the third-party-payer indirection)
 *        - appraisalOwner: 'home' -> 'host' (host is still Salon India — flipping the label
 *          preserves the actual resolved org, since home itself just changed)
 *        - leavePolicyOwner / attendanceOwner / leaveApprovalOwner left as-is ('host'/'host'/
 *          'both') — host is unchanged so these still resolve the same way
 *   3. EmployeeMovement ledger row corrected to match: fromOrganizationID -> Salon Basics,
 *      toOrganizationID stays Salon India Technologies.
 *
 * SAFETY: default (no flags) = DRY RUN, prints the full before/after diff, writes nothing.
 * Pass --apply to write. Uses updateOne (targeted $set), not .save(), so it can't be blocked
 * by unrelated pre-existing schema drift on this record.
 *
 * Usage (from DigitalBrandAI.Hrms.Backend/):
 *   node scripts/fixAnshuSainiHomeOrg.js            # dry run
 *   node scripts/fixAnshuSainiHomeOrg.js --apply    # writes
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { Employee } from '../models/Employee.model.js'
import { Organization } from '../models/Organization.model.js'
import { Deputation } from '../models/Deputation.model.js'
import { EmployeeMovement } from '../models/EmployeeMovement.model.js'
import { generateEmployeeCode } from '../utils/empCodeGenerator.js'

const APPLY = process.argv.includes('--apply')

const SALON_BASICS_ID = '693a7315d6c5c60836ee817f'
const SALON_INDIA_ID = '69030f8c35e719864a89ca98'

const EMPLOYEE_ID = '6930270f42c84574fb3d14d1'
const DEPUTATION_ID = '6a72d57995602c3247854db1'
const MOVEMENT_ID = '6a72d5b595602c3247854db2'

const REMARK = 'Corrected 2026-08-12: home org was wrongly set to Salon India Technologies at creation; moved to Salon Basics (true employer, pays her) with Salon India Technologies as the deputation host.'

const main = async () => {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI
    if (!uri) { console.error('✖ MONGODB_URI not set'); process.exit(1) }
    await mongoose.connect(uri)
    console.log(`✔ Connected  ${APPLY ? '[APPLY MODE]' : '[DRY RUN — nothing will be written]'}\n`)

    const salonBasics = await Organization.findById(SALON_BASICS_ID).select('name').lean()
    const salonIndia = await Organization.findById(SALON_INDIA_ID).select('name').lean()
    if (!salonBasics || !salonIndia) { console.error('✖ Could not resolve one of the two organizations by id — aborting.'); process.exit(1) }
    console.log(`Salon Basics = ${salonBasics.name} (${SALON_BASICS_ID})`)
    console.log(`Salon India Technologies = ${salonIndia.name} (${SALON_INDIA_ID})\n`)

    const emp = await Employee.findById(EMPLOYEE_ID).populate('organizationID', 'name').populate('department', 'name').populate('designation', 'name')
    const dep = await Deputation.findById(DEPUTATION_ID)
    const mov = await EmployeeMovement.findById(MOVEMENT_ID)

    if (!emp || !dep || !mov) {
        console.error('✖ Could not load Employee/Deputation/EmployeeMovement by the hardcoded ids — aborting.')
        process.exit(1)
    }
    if (String(emp.email) !== 'anshusaini0923@gmail.com') {
        console.error(`✖ Safety check failed: expected email anshusaini0923@gmail.com, found "${emp.email}" — aborting.`)
        process.exit(1)
    }

    // Idempotency guard: this script is not safe to blindly re-run — re-applying would call
    // generateEmployeeCode() again and overwrite an already-correct empCode with a new,
    // unnecessary one, and would double-append REMARK onto Deputation/Movement remarks. If
    // the correction has already landed (home org already Salon Basics), skip rather than
    // repeat it.
    if (String(emp.organizationID?._id || emp.organizationID) === SALON_BASICS_ID) {
        console.log(`── Anshu Saini (${emp.empCode}) ── already corrected (organizationID is Salon Basics) — nothing to do.`)
        await mongoose.disconnect()
        return
    }

    console.log(`── Anshu Saini (${emp.empCode}) ──`)
    console.log(`  BEFORE  Employee.organizationID=${emp.organizationID?.name}  empCode=${emp.empCode}  department=${emp.department?.name || 'none'}  designation=${emp.designation?.name || 'none'}  status=${emp.status}`)
    console.log(`  BEFORE  Deputation.home=${dep.homeOrganizationID}  host=${dep.hostOrganizationID}  payrollOwner=${dep.payrollOwner}  payrollOrg=${dep.payrollOrganizationID}  appraisalOwner=${dep.appraisalOwner}  hostDept=${dep.hostDepartmentID}  hostDesig=${dep.hostDesignationID}`)
    console.log(`  BEFORE  EmployeeMovement.from=${mov.fromOrganizationID}  to=${mov.toOrganizationID}`)

    const oldDeptId = emp.department?._id || null
    const oldDesigId = emp.designation?._id || null
    const oldDeptName = emp.department?.name || null
    const oldDesigName = emp.designation?.name || null

    const newCode = await generateEmployeeCode(SALON_BASICS_ID, {})

    console.log(`  AFTER   Employee.organizationID=Salon Basics  empCode=${newCode}  department=none (home-side cleared)  designation=none (home-side cleared)`)
    console.log(`  AFTER   Deputation.home=Salon Basics  host=Salon India Technologies (unchanged)  payrollOwner=home  payrollOrg=null  appraisalOwner=host  hostDept=${oldDeptName || 'none'}  hostDesig=${oldDesigName || 'none'}`)
    console.log(`  AFTER   EmployeeMovement.from=Salon Basics  to=Salon India Technologies (unchanged)`)

    if (APPLY) {
        await Employee.updateOne({ _id: emp._id }, {
            $set: {
                organizationID: SALON_BASICS_ID,
                empCode: newCode,
                department: null,
                designation: null,
            },
        })

        await Deputation.updateOne({ _id: dep._id }, {
            $set: {
                homeOrganizationID: SALON_BASICS_ID,
                hostDepartmentID: oldDeptId,
                hostDesignationID: oldDesigId,
                payrollOwner: 'home',
                payrollOrganizationID: null,
                appraisalOwner: 'host',
                remarks: dep.remarks ? `${dep.remarks} | ${REMARK}` : REMARK,
            },
        })

        await EmployeeMovement.updateOne({ _id: mov._id }, {
            $set: {
                fromOrganizationID: SALON_BASICS_ID,
                remarks: mov.remarks ? `${mov.remarks} | ${REMARK}` : REMARK,
            },
        })

        console.log(`  ✔ APPLIED`)
    }

    if (!APPLY) {
        console.log('\nDry run complete — nothing written. Re-run with --apply to write these changes.')
    } else {
        console.log('\n✔ All writes complete.')
    }

    await mongoose.disconnect()
}

main().catch(e => { console.error(e); process.exit(1) })
