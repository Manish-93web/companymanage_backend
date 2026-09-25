/**
 * fixTerminatedStatusDrift.js
 *
 * One-off correction for pre-existing data drift: `Employee.status` is enum-restricted to
 * ["Active","Inactive","Suspend","Block"] today, but 8 live employee records still hold the
 * legacy value "Terminated" there (from before `separationStatus` existed as its own field,
 * or from a raw write that bypassed Mongoose validation). Found while fixing Khayingmi
 * Shimreisa's home org (2026-08-12) — her `.save()` failed full-document validation because
 * of this unrelated stale field.
 *
 * CONFIRMED PATTERN from already-correct terminated employees in the same DB
 * (e.g. Rakhi Bose Chowdhury: status="Inactive", separationStatus="Terminated"):
 * a terminated employee's `status` should be "Inactive" and the actual lifecycle reason
 * ("Terminated") belongs on `separationStatus`, which the current record either still says
 * "Active" on (wrong — contradicts the terminated status) or leaves unset.
 *
 * FIX: for every Employee with status NOT IN the current valid enum, set
 *   status -> "Inactive"
 *   separationStatus -> "Terminated"   (preserves the original intent of the drifted value)
 * Nothing else is touched — no resignationDate/lastWorkingDay/relievingDate is invented,
 * since the user only asked to fix the enum-validity drift, not complete the separation
 * workflow.
 *
 * SAFETY: default (no flags) = DRY RUN, prints every record and its planned before/after,
 * writes nothing. Pass --apply to write. Uses updateOne (targeted $set), not .save(), so it
 * can't be blocked by (or accidentally revalidate/touch) any other latent drift on these
 * records.
 *
 * Usage (from DigitalBrandAI.Hrms.Backend/):
 *   node scripts/fixTerminatedStatusDrift.js            # dry run
 *   node scripts/fixTerminatedStatusDrift.js --apply    # writes
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { Employee } from '../models/Employee.model.js'
// Imported purely so mongoose registers the schema — .populate('organizationID') throws
// "Schema hasn't been registered for model Organization" without it.
import '../models/Organization.model.js'

const APPLY = process.argv.includes('--apply')
const VALID_STATUS = ['Active', 'Inactive', 'Suspend', 'Block']

const main = async () => {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI
    if (!uri) { console.error('✖ MONGODB_URI not set'); process.exit(1) }
    await mongoose.connect(uri)
    console.log(`✔ Connected  ${APPLY ? '[APPLY MODE]' : '[DRY RUN — nothing will be written]'}\n`)

    const drifted = await Employee.find({ status: { $nin: VALID_STATUS } })
        .select('firstname lastname empCode status separationStatus organizationID')
        .populate('organizationID', 'name')
        .lean()

    console.log(`Found ${drifted.length} employee(s) with status outside the current enum.\n`)

    for (const e of drifted) {
        console.log(`── ${e.firstname} ${e.lastname} (${e.empCode}, org=${e.organizationID?.name}) ──`)
        console.log(`  BEFORE  status="${e.status}"  separationStatus="${e.separationStatus}"`)
        console.log(`  AFTER   status="Inactive"  separationStatus="Terminated"`)

        if (APPLY) {
            await Employee.updateOne(
                { _id: e._id },
                { $set: { status: 'Inactive', separationStatus: 'Terminated' } }
            )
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
