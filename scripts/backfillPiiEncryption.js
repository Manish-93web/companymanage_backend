/**
 * backfillPiiEncryption.js
 *
 * Docs/PII_SECURITY_HARDENING_PLAN.md, Workstream A — staged migration, catch-up pass.
 *
 * The write choke points (utils/employeeFactory.js's buildEmployeeDoc,
 * Employee.controller.js's HandleEmployeeUpdate/HandleBulkUpdateEmployeeFields,
 * Admin.controller.js's HandleUpdateEmployee) now dual-write panNumberEnc/aadharNumberEnc/
 * bankAccountNumberEnc/ifscCodeEnc going forward, but every employee record created or last
 * touched BEFORE those changes shipped has the plaintext fields and NO ciphertext sibling yet.
 * This script backfills those from the current plaintext value — the plaintext fields
 * themselves are never read for anything else and never modified.
 *
 * Idempotent — only targets documents where a plaintext field is non-empty AND its ciphertext
 * sibling is still empty, so a re-run only picks up whatever the first run's --apply missed
 * (a crash mid-run, PII_ENCRYPTION_KEY provisioned after a partial run, etc.). Any employee
 * whose Enc field is already populated (by a live write, or a prior run of this script) is
 * left untouched.
 *
 * Usage:
 *   node scripts/backfillPiiEncryption.js                  # DRY RUN, control-plane (shared) DB
 *   node scripts/backfillPiiEncryption.js --apply           # writes, control-plane DB
 *   node scripts/backfillPiiEncryption.js --tenant=ACME     # DRY RUN, one dedicated-DB tenant
 *   node scripts/backfillPiiEncryption.js --apply --all-tenants   # control plane + every dedicated tenant
 *
 * ALWAYS run without --apply first and read the count. Per project convention
 * (project_db_access_available_live_prod / project_local_db_fallback_copy memory), test
 * against the local Mongo copy before ever pointing this at a live/prod MONGODB_URI.
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { Employee } from '../models/Employee.model.js'
import { buildPiiEncMirror, isPiiCryptoConfigured, encryptPii } from '../utils/piiCrypto.js'
import { TenantRegistry } from '../models/TenantRegistry.model.js'
import { getTenantConnByDbName } from '../utils/tenantConnections.js'
import { runWithTenant } from '../utils/tenantContext.js'

const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
const allTenants = args.includes('--all-tenants')
const onlyTenant = (args.find(a => a.startsWith('--tenant=')) || '').split('=')[1] || null

const BATCH_SIZE = 200

// Any one of the plaintext fields present with its sibling still empty is enough to
// pull the document in — buildPiiEncMirror below only fills in whichever fields actually
// need it, so a document that's already half-backfilled (e.g. panNumberEnc set, the others
// not) is handled correctly without re-encrypting the ones already done.
const NEEDS_BACKFILL_QUERY = {
    $or: [
        { panNumber: { $type: 'string', $ne: '' }, panNumberEnc: { $in: ['', null] } },
        { aadharNumber: { $type: 'string', $ne: '' }, aadharNumberEnc: { $in: ['', null] } },
        { bankAccountNumber: { $type: 'string', $ne: '' }, bankAccountNumberEnc: { $in: ['', null] } },
        { ifscCode: { $type: 'string', $ne: '' }, ifscCodeEnc: { $in: ['', null] } },
        // dependents[].aadhaarNumber (step 7) — a nested array, so its own $elemMatch clause.
        { dependents: { $elemMatch: { aadhaarNumber: { $type: 'string', $ne: '' }, aadhaarNumberEnc: { $in: ['', null] } } } },
    ],
}

const runCurrentDb = async (label) => {
    const total = await Employee.countDocuments(NEEDS_BACKFILL_QUERY)
    if (!total) {
        console.log(`  ${label}: nothing to backfill.`)
        return
    }
    console.log(`  ${label}: ${total} employee(s) need backfilling.`)

    if (!APPLY) {
        console.log(`  ${label}: [DRY RUN] no changes written.`)
        return
    }

    let processed = 0
    let updated = 0
    const cursor = Employee
        .find(NEEDS_BACKFILL_QUERY)
        .select('panNumber aadharNumber bankAccountNumber ifscCode panNumberEnc aadharNumberEnc bankAccountNumberEnc ifscCodeEnc dependents')
        .lean()
        .cursor()

    let ops = []
    const flush = async () => {
        if (!ops.length) return
        const res = await Employee.bulkWrite(ops, { ordered: false })
        updated += res.modifiedCount || 0
        ops = []
    }

    for await (const emp of cursor) {
        processed++
        // Only mirror whichever fields are missing their sibling — never re-encrypt one
        // that's already set (would rotate its IV for no reason and cost a write).
        const toMirror = {}
        if (emp.panNumber && !emp.panNumberEnc) toMirror.panNumber = emp.panNumber
        if (emp.aadharNumber && !emp.aadharNumberEnc) toMirror.aadharNumber = emp.aadharNumber
        if (emp.bankAccountNumber && !emp.bankAccountNumberEnc) toMirror.bankAccountNumber = emp.bankAccountNumber
        if (emp.ifscCode && !emp.ifscCodeEnc) toMirror.ifscCode = emp.ifscCode

        const mirror = buildPiiEncMirror(toMirror)

        // dependents[].aadhaarNumber — unlike the flat fields above, only the elements that
        // actually need it are re-encrypted (buildDependentsPiiEncMirror would recompute EVERY
        // element, rotating IVs for ones already done — fine for a live full-array replacement,
        // wrong for a backfill that must leave already-encrypted elements untouched).
        if (Array.isArray(emp.dependents) && emp.dependents.some(d => d?.aadhaarNumber && !d?.aadhaarNumberEnc)) {
            mirror.dependents = emp.dependents.map(d => {
                if (d?.aadhaarNumber && !d?.aadhaarNumberEnc) {
                    const enc = encryptPii(d.aadhaarNumber)
                    return enc ? { ...d, aadhaarNumberEnc: enc } : d
                }
                return d
            })
        }

        if (Object.keys(mirror).length) {
            ops.push({ updateOne: { filter: { _id: emp._id }, update: { $set: mirror } } })
        }
        if (ops.length >= BATCH_SIZE) await flush()
    }
    await flush()

    console.log(`  ${label}: processed ${processed}, updated ${updated}.`)
}

const main = async () => {
    if (!isPiiCryptoConfigured()) {
        throw new Error(
            'PII_ENCRYPTION_KEY is not set (or not a valid 32-byte base64/hex value). ' +
            'Configure it before running this backfill — otherwise there is nothing to encrypt into.'
        )
    }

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
