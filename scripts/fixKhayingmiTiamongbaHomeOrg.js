/**
 * fixKhayingmiTiamongbaHomeOrg.js
 *
 * One-off correction for two employees wrongly created directly under Tweak Promenade.
 * They actually belong to Salon Basics and are deputed to Tweak Promenade to work there.
 *
 * CURRENT (WRONG) STATE, confirmed against live data:
 *   - Employee.organizationID = Tweak Promenade for both (should be Salon Basics)
 *   - A legacy Deputation record (migrated from the old embedded array on 2026-08-05) has
 *     homeOrganizationID = hostOrganizationID = Tweak Promenade (within-org shape), with
 *     payrollOwner:'other' billing Salon Basics. I.e. payroll was routed to Salon Basics
 *     without Salon Basics ever being the real (legal/home) employer — the root mistake.
 *   - Salon Basics is a standalone root org; Tweak Promenade sits under a completely
 *     different tree (Geetanjali Group of Companies > Tweak NCR > Tweak Promenade). This is
 *     a genuine cross-company deputation, not a within-org one.
 *   - Their department/designation ("Regional Manager"/"Manager", "Stylist"/"LHD") are
 *     masters that live under Geetanjali Group of Companies (Tweak Promenade's tree) — not
 *     valid/visible under Salon Basics, which only has Warehouse/Accounts-style masters.
 *   - empCode collision: Salon Basics already has EMP0011 (Shubham Rajput) and EMP0009
 *     (Ajay Barman) — the exact codes these two currently hold. New codes are required.
 *
 * PLAN (confirmed with the user 2026-08-12 via 3 explicit decisions):
 *   1. Fix BOTH employees, including Khayingmi even though her status is Terminated (keep
 *      historical/statutory data accurate).
 *   2. Auto-assign the next available empCode under Salon Basics via the real
 *      generateEmployeeCode() util (respects Salon Basics' own empCodeConfig).
 *   3. Employee.organizationID -> Salon Basics. Employee.department/designation (home-side)
 *      cleared to null (not required by schema) — their real job title moves to the
 *      Deputation's host-side fields, which exist for exactly this split.
 *   4. Deputation corrected in place (same _id, same movementID — this is a correction of a
 *      migrated record, not a new deputation event):
 *        - homeOrganizationID: Tweak Promenade -> Salon Basics
 *        - hostOrganizationID: unchanged (Tweak Promenade)
 *        - hostDepartmentID / hostDesignationID: set to their actual current dept/designation
 *          (previously null, relying on home==host being Tweak Promenade — no longer true)
 *        - payrollOwner: 'other'+Salon Basics -> 'home' (home is now Salon Basics, so this
 *          preserves the existing "billed to Salon Basics" arrangement without the fragile
 *          third-party-payer indirection)
 *        - appraisalOwner: 'home' -> 'host' (host is still Tweak Promenade — flipping the
 *          label preserves the ACTUAL resolved org, since home itself just changed)
 *        - leavePolicyOwner / attendanceOwner / leaveApprovalOwner: left as-is ('host'/
 *          'host'/'both') — host is unchanged so these still resolve the same way
 *   5. EmployeeMovement row (the ledger entry) corrected to match: fromOrganizationID ->
 *      Salon Basics, toOrganizationID stays Tweak Promenade.
 *
 * SAFETY: default (no flags) = DRY RUN, connects and prints the full before/after diff,
 * writes nothing. Pass --apply to write. Processes Khayingmi first, then Tiamongba, so the
 * second empCode generation sees the first one's new code already persisted (avoids a
 * same-code collision between the two).
 *
 * Usage (from DigitalBrandAI.Hrms.Backend/):
 *   node scripts/fixKhayingmiTiamongbaHomeOrg.js            # dry run
 *   node scripts/fixKhayingmiTiamongbaHomeOrg.js --apply    # writes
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
const TWEAK_PROMENADE_ID = '6989a7aaa2419f066d90fb1f'

const TARGETS = [
    { employeeId: '6989c6cb4986cce6ffea1fcf', deputationId: '6a72d5b77ca25c81d24cbce9', movementId: '6a72d5b695602c3247854db4', label: 'Khayingmi Shimreisa (EMP0011)' },
    { employeeId: '6989c6c84986cce6ffea1fa3', deputationId: '6a72d5b77ca25c81d24cbce3', movementId: '6a72d5b595602c3247854db3', label: 'Tiamongba (EMP0009)' },
]

const REMARK = 'Corrected 2026-08-12: home org was wrongly set to Tweak Promenade at creation; moved to Salon Basics (true employer) with Tweak Promenade as the deputation host.'

const main = async () => {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI
    if (!uri) { console.error('✖ MONGODB_URI not set'); process.exit(1) }
    await mongoose.connect(uri)
    console.log(`✔ Connected  ${APPLY ? '[APPLY MODE]' : '[DRY RUN — nothing will be written]'}\n`)

    const salonBasics = await Organization.findById(SALON_BASICS_ID).select('name').lean()
    const tweak = await Organization.findById(TWEAK_PROMENADE_ID).select('name').lean()
    if (!salonBasics || !tweak) { console.error('✖ Could not resolve one of the two organizations by id — aborting.'); process.exit(1) }
    console.log(`Salon Basics = ${salonBasics.name} (${SALON_BASICS_ID})`)
    console.log(`Tweak Promenade = ${tweak.name} (${TWEAK_PROMENADE_ID})\n`)

    for (const target of TARGETS) {
        const emp = await Employee.findById(target.employeeId).populate('organizationID', 'name').populate('department', 'name').populate('designation', 'name')
        const dep = await Deputation.findById(target.deputationId)
        const mov = await EmployeeMovement.findById(target.movementId)

        if (!emp || !dep || !mov) {
            console.log(`✖ ${target.label}: could not load one of Employee/Deputation/EmployeeMovement — skipping.`)
            continue
        }

        // Idempotency guard: this script is not safe to blindly re-run — re-applying would
        // call generateEmployeeCode() again and overwrite an already-correct empCode with a
        // new, unnecessary one, and would double-append REMARK onto Deputation/Movement
        // remarks. If the correction has already landed (home org already Salon Basics),
        // skip rather than repeat it.
        if (String(emp.organizationID?._id || emp.organizationID) === SALON_BASICS_ID) {
            console.log(`── ${target.label} ── already corrected (organizationID is Salon Basics) — skipping.\n`)
            continue
        }

        console.log(`── ${target.label} ──`)
        console.log(`  BEFORE  Employee.organizationID=${emp.organizationID?.name}  empCode=${emp.empCode}  department=${emp.department?.name || 'none'}  designation=${emp.designation?.name || 'none'}  status=${emp.status}`)
        console.log(`  BEFORE  Deputation.home=${dep.homeOrganizationID}  host=${dep.hostOrganizationID}  payrollOwner=${dep.payrollOwner}  payrollOrg=${dep.payrollOrganizationID}  appraisalOwner=${dep.appraisalOwner}  hostDept=${dep.hostDepartmentID}  hostDesig=${dep.hostDesignationID}`)
        console.log(`  BEFORE  EmployeeMovement.from=${mov.fromOrganizationID}  to=${mov.toOrganizationID}`)

        const oldDeptId = emp.department?._id || null
        const oldDesigId = emp.designation?._id || null
        const oldDeptName = emp.department?.name || null
        const oldDesigName = emp.designation?.name || null

        const newCode = await generateEmployeeCode(SALON_BASICS_ID, {})

        console.log(`  AFTER   Employee.organizationID=Salon Basics  empCode=${newCode}  department=none (home-side cleared)  designation=none (home-side cleared)`)
        console.log(`  AFTER   Deputation.home=Salon Basics  host=Tweak Promenade (unchanged)  payrollOwner=home  payrollOrg=null  appraisalOwner=host  hostDept=${oldDeptName || 'none'}  hostDesig=${oldDesigName || 'none'}`)
        console.log(`  AFTER   EmployeeMovement.from=Salon Basics  to=Tweak Promenade (unchanged)`)

        if (APPLY) {
            // updateOne (not .save()) deliberately: these are old records and full-document
            // Mongoose validation on save can trip over unrelated pre-existing schema drift
            // (e.g. Khayingmi's `status: "Terminated"`, which predates the current status
            // enum and belongs on `separationStatus` instead — not this task's concern to fix,
            // and not worth blocking this correction on). updateOne only validates/writes the
            // fields named in $set.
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
