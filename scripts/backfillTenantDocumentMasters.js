/**
 * backfillTenantDocumentMasters.js
 *
 * Seeds the system DOCUMENT masters — letter types, the system letterhead, and the
 * payslip/tax-slip templates — into EXISTING dedicated-database tenants.
 *
 * WHY THIS IS NEEDED
 * ------------------
 * `seedLetterBrandProfile()` and `seedSystemTemplates()` run at boot in index.js, outside any
 * request. There is therefore no AsyncLocalStorage tenant context, so `tenantModel`'s
 * proxy resolves to the CONTROL-PLANE connection: the seeds only ever reach the shared
 * database. Dedicated-DB tenants (X-Tenant-Code routing, see utils/tenantConnections.js)
 * never received them, and there is no UI path to populate them — the module simply
 * appears empty forever, with no error to explain why.
 *
 * New tenants are now covered by `seedTenantMastersAndOwner` in utils/tenantProvisioning.js.
 * This script exists for tenants provisioned BEFORE that fix.
 *
 * Both seeders are idempotent, so re-running is safe.
 *
 * Usage:
 *   node scripts/backfillTenantDocumentMasters.js            # all active dedicated tenants
 *   node scripts/backfillTenantDocumentMasters.js --dry-run  # report only, write nothing
 *   node scripts/backfillTenantDocumentMasters.js --tenant=ACME
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { TenantRegistry } from '../models/TenantRegistry.model.js'
import { getTenantConnByDbName } from '../utils/tenantConnections.js'
import { runWithTenant } from '../utils/tenantContext.js'

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const onlyTenant = (args.find(a => a.startsWith('--tenant=')) || '').split('=')[1] || null

const main = async () => {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI
    if (!uri) throw new Error('MONGODB_URI is not set')
    await mongoose.connect(uri)
    console.log(`Connected to the control plane.${dryRun ? '  [DRY RUN — nothing will be written]' : ''}`)

    const query = { dbName: { $exists: true, $ne: '' } }
    if (onlyTenant) query.tenantCode = onlyTenant.toUpperCase()
    const tenants = await TenantRegistry.find(query).lean()

    if (!tenants.length) {
        console.log('No dedicated-DB tenants found.')
        return
    }
    console.log(`Found ${tenants.length} dedicated tenant(s).\n`)

    let ok = 0, failed = 0
    for (const t of tenants) {
        const label = `${t.tenantCode || '(no code)'} → ${t.dbName}`
        try {
            if (dryRun) { console.log(`  [dry-run] would seed ${label}`); ok++; continue }

            const conn = getTenantConnByDbName(t.dbName, t.clusterUri || '')
            await runWithTenant(conn, async () => {
                // The system LETTERHEAD only. Letter TYPES are no longer seeded — the
                // shipped 41-type catalog was removed on 2026-08-18 (see
                // scripts/deleteSystemLetterTypes.js), so a tenant authors the letter
                // types it actually issues.
                const { seedLetterBrandProfile } = await import('../seed/seedLetterBrandProfile.js')
                await seedLetterBrandProfile()
                const { seedSystemTemplates } = await import('../seed/seedSystemTemplates.js')
                await seedSystemTemplates()
            })
            console.log(`  OK   ${label}`)
            ok++
        } catch (e) {
            console.error(`  FAIL ${label} — ${e.message}`)
            failed++
        }
    }

    console.log(`\nDone. ${ok} succeeded, ${failed} failed.`)
    if (failed) process.exitCode = 1
}

main()
    .catch(e => { console.error('Backfill aborted:', e.message); process.exitCode = 1 })
    .finally(async () => { await mongoose.disconnect().catch(() => {}) })
