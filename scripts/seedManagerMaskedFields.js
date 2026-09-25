/**
 * seedManagerMaskedFields.js
 *
 * Docs/PII_SECURITY_HARDENING_PLAN.md, Workstream A Phase 2 — makes the "Manager role should not
 * see direct reports' PAN/Aadhaar/bank account by default" decision (confirmed with the user,
 * Session 2) actually take effect for real users.
 *
 * `resolveMaskedFields()` (utils/authUtils.js) only falls back to its hardcoded
 * LEGACY_ROLE_DEFAULT_MASKED_FIELDS map for a caller with NO PermissionAssignment document. Most
 * real users — confirmed by inspecting the local dev DB, where 29 of 34 Active employees with
 * the legacy Employee.role="Manager" already have one — are on the newer granular RBAC system
 * instead, where masking is driven entirely by whichever real Role document(s) their
 * PermissionAssignment points at. Employee.role="Manager" does NOT correspond 1:1 with any single
 * RBAC role (project_employee_role_field_vs_rbac_gate memory: don't gate on Employee.role) — the
 * same dev-DB check found Manager-tier employees holding "Team Manager", "HR Executive",
 * "Payroll Admin", "Department Head", "Accounts Executive", "Owner", and "Read-Only Auditor"
 * roles. Only "Team Manager" is the RBAC role that actually means "a people-manager viewing
 * their team" — the others (HR Executive, Payroll Admin, Owner, ...) are exactly the tiers that
 * legitimately need real PAN/Aadhaar/bank account for compliance work and must NOT be masked.
 *
 * So this script targets Role documents named exactly "Team Manager" — both the system-wide
 * template (organizationID: null) and any org-specific clone of it — and adds
 * panNumber/aadharNumber/bankAccountNumber/ifscCode to their `maskedFields` (via $addToSet, so
 * any existing org customization of that array is preserved, never overwritten).
 *
 * Idempotent — a Role that already has all these fields is skipped. Dry-run by default.
 *
 * Usage:
 *   node scripts/seedManagerMaskedFields.js                  # DRY RUN, control-plane (shared) DB
 *   node scripts/seedManagerMaskedFields.js --apply           # writes, control-plane DB
 *   node scripts/seedManagerMaskedFields.js --tenant=ACME     # DRY RUN, one dedicated-DB tenant
 *   node scripts/seedManagerMaskedFields.js --apply --all-tenants   # control plane + every tenant
 *
 * Per project convention (project_local_db_fallback_copy memory), test against the local Mongo
 * copy before ever pointing this at a live/prod MONGODB_URI.
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { Role } from '../models/Role.model.js'
import { TenantRegistry } from '../models/TenantRegistry.model.js'
import { getTenantConnByDbName } from '../utils/tenantConnections.js'
import { runWithTenant } from '../utils/tenantContext.js'

const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
const allTenants = args.includes('--all-tenants')
const onlyTenant = (args.find(a => a.startsWith('--tenant=')) || '').split('=')[1] || null

const TARGET_ROLE_NAME = 'Team Manager'
const FIELDS_TO_ADD = ['panNumber', 'aadharNumber', 'bankAccountNumber', 'ifscCode']

const runCurrentDb = async (label) => {
    const roles = await Role.find({ name: TARGET_ROLE_NAME }).lean()
    if (!roles.length) {
        console.log(`  ${label}: no Role named "${TARGET_ROLE_NAME}" found.`)
        return
    }

    for (const role of roles) {
        // Role.model.js's `maskedFields` schema forces `lowercase: true` on every stored entry,
        // so `existing` here is always lowercase ("pannumber") while FIELDS_TO_ADD is camelCase
        // — an exact Set.has() would always report every field "missing" even when already
        // present. Same case-mismatch shape as maskResponseData's own fix
        // (PII_SECURITY_HARDENING_PLAN.md Session 2) and the frontend's isFieldMasked.
        const existing = new Set((role.maskedFields || []).map(f => String(f).toLowerCase()))
        const missing = FIELDS_TO_ADD.filter(f => !existing.has(f.toLowerCase()))
        const scope = role.organizationID ? `org ${role.organizationID}` : 'system-wide template'
        if (!missing.length) {
            console.log(`  ${label}: "${role.name}" (${scope}, ${role._id}) already has all target fields — skipped.`)
            continue
        }
        console.log(`  ${label}: "${role.name}" (${scope}, ${role._id}) missing [${missing.join(', ')}]${APPLY ? ' — adding.' : ' — [DRY RUN] would add.'}`)
        if (APPLY) {
            await Role.updateOne(
                { _id: role._id },
                { $addToSet: { maskedFields: { $each: missing } } }
            )
        }
    }
}

const main = async () => {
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
    .catch(e => { console.error('Seed aborted:', e.message); process.exitCode = 1 })
    .finally(() => mongoose.connection.close())
