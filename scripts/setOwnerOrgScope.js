/**
 * setOwnerOrgScope.js
 *
 * Points an existing Owner at a DIFFERENT organization in the same tree — typically moving a
 * group owner UP from a child company to the parent, so one login covers every company under it.
 *
 * WHY A SCRIPT
 * ------------
 * The Owners screen can currently only ADD ownership (via "Make Existing User Owner"), never
 * move it. Ownership scope lives in PermissionAssignment.scopeOrganizationIDs, and the guards
 * expand it downwards (middlewares/authorizePermission.js → fetchDescendantOrganizationIds),
 * so an owner scoped to a parent already sees every child. Scoping them to a child instead is
 * the thing that has to be corrected, and there is no UI for it yet.
 *
 * WHAT IT DOES NOT TOUCH
 * ----------------------
 * The Employee record. Ownership and employment are independent: the owner stays on whichever
 * company's payroll they were already on. This is deliberately NOT a deputation — nothing is
 * tagged "Deputed from …", because they are not on loan from anywhere.
 *
 * It also reports (and can fix) the password-sync issue: UnifiedAuth derives `availableRoles`
 * by trying ONE password against every collection, so an HR record and an Employee record with
 * different hashes silently collapse to a single role at login.
 *
 * THE SESSION-CONTEXT HALF (--move-hr-home)
 * -----------------------------------------
 * Moving the RBAC scope alone is NOT enough to make a group owner actually SEE the group.
 * The HR login's JWT carries their HR record's organizationID as `req.ORGID`, and controllers
 * use that as the base org, expanding DOWNWARDS to descendants
 * (e.g. controllers/HR.controller.js → fetchDescendantOrganizationIds(baseOrg)).
 * So an owner whose HR home org is still a child company keeps seeing only that child, however
 * wide their Owner scope is. --move-hr-home repoints the HR record (and the Organization.HRs
 * rosters) at the target org. Their EMPLOYEE record is never moved — payroll stays put.
 *
 * Usage:
 *   node scripts/setOwnerOrgScope.js --email=sid.gupta@biggpocket.com --org="BiggPockets Group of Companies"
 *   node scripts/setOwnerOrgScope.js --email=... --org="..." --apply
 *   node scripts/setOwnerOrgScope.js --email=... --org="..." --apply --move-hr-home
 *   node scripts/setOwnerOrgScope.js --email=... --org="..." --apply --mode=add    # keep existing orgs
 *   node scripts/setOwnerOrgScope.js --email=... --org="..." --apply --sync-passwords
 *
 * Defaults to a DRY RUN. --mode=replace (default) makes the given org the only scope, which is
 * what you want when moving up to a parent (the parent already implies its children).
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { Organization } from '../models/Organization.model.js'
import { HumanResources } from '../models/HR.model.js'
import { Employee } from '../models/Employee.model.js'
import { Role } from '../models/Role.model.js'
import { PermissionAssignment } from '../models/PermissionAssignment.model.js'
import { fetchDescendantOrganizationIds } from '../utils/hierarchy.js'

const args = process.argv.slice(2)
const arg = (name) => args.find(a => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=') || null
const APPLY = args.includes('--apply')
const SYNC_PASSWORDS = args.includes('--sync-passwords')
const MOVE_HR_HOME = args.includes('--move-hr-home')
const EMAIL = (arg('email') || '').toLowerCase().trim()
const ORG = (arg('org') || '').trim()
const MODE = (arg('mode') || 'replace').toLowerCase()

if (!EMAIL || !ORG) {
    console.error('✖ Both --email= and --org= are required.\n  e.g. node scripts/setOwnerOrgScope.js --email=someone@acme.com --org="Acme Group"')
    process.exit(1)
}
if (!['replace', 'add'].includes(MODE)) {
    console.error(`✖ --mode must be "replace" or "add" (got "${MODE}")`)
    process.exit(1)
}

const label = (o) => `${o.name}${o.isRootOrg ? ' [root]' : ''}`

const main = async () => {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI
    if (!uri) {
        console.error('✖ MONGO_URI is not set in the environment.')
        process.exit(1)
    }
    await mongoose.connect(uri)
    console.log(`✔ Connected${APPLY ? '  [APPLY — changes WILL be written]' : '  [DRY RUN — nothing will be written]'}\n`)

    // ── Resolve the target organization (by exact name, else by _id) ─────────────
    let targetOrg = await Organization.findOne({ name: ORG }).select('name isRootOrg parentOrganization').lean()
    if (!targetOrg && mongoose.isValidObjectId(ORG)) {
        targetOrg = await Organization.findById(ORG).select('name isRootOrg parentOrganization').lean()
    }
    if (!targetOrg) {
        const near = await Organization.find({ name: new RegExp(ORG.slice(0, 12), 'i') }).select('name').lean()
        console.error(`✖ No organization named "${ORG}".`)
        if (near.length) console.error(`  Did you mean: ${near.map(o => `"${o.name}"`).join(', ')}`)
        await mongoose.disconnect()
        process.exit(1)
    }

    // ── Resolve the person ──────────────────────────────────────────────────────
    const hr = await HumanResources.findOne({ email: EMAIL }).select('firstname lastname email password organizationID').lean()
    const emp = await Employee.findOne({ email: EMAIL }).select('firstname lastname email password organizationID role status empCode').lean()
    if (!hr && !emp) {
        console.error(`✖ No HR or Employee record found for ${EMAIL}.`)
        await mongoose.disconnect()
        process.exit(1)
    }

    const ownerRole = await Role.findOne({ name: 'Owner', organizationID: null }).lean()
    if (!ownerRole) {
        console.error('✖ The "Owner" role is not seeded in this database.')
        await mongoose.disconnect()
        process.exit(1)
    }

    // Ownership lives on the HR record when there is one (that is the credential owners are
    // onboarded with); fall back to the Employee record for employee-based owners.
    const subject = hr ? { id: hr._id, model: 'HumanResources', doc: hr } : { id: emp._id, model: 'Employee', doc: emp }
    const assignment = await PermissionAssignment.findOne({ user: subject.id, userModel: subject.model })

    const orgById = new Map(
        (await Organization.find({}).select('name isRootOrg').lean()).map(o => [o._id.toString(), o])
    )
    const nameOf = (id) => orgById.get(id.toString())?.name || `(unknown ${id})`

    // ── Report current state ────────────────────────────────────────────────────
    console.log(`Person   : ${subject.doc.firstname} ${subject.doc.lastname || ''}`.trim())
    console.log(`Email    : ${EMAIL}`)
    console.log(`HR record: ${hr ? `yes — home org ${nameOf(hr.organizationID)}` : 'none'}`)
    console.log(`Employee : ${emp ? `yes — ${emp.empCode || 'no code'}, org ${nameOf(emp.organizationID)}, role ${emp.role}, ${emp.status}` : 'none'}`)

    const currentScope = (assignment?.scopeOrganizationIDs || []).map(String)
    const isOwner = !!assignment && (assignment.roles || []).some(r => r.toString() === ownerRole._id.toString())
    console.log(`\nOwner    : ${isOwner ? 'yes' : 'NO — the Owner role is not assigned'}`)
    console.log(`Scope now: ${currentScope.length === 0
        ? (isOwner ? 'EMPTY → group-wide (owns EVERY organization)' : '—')
        : currentScope.map(nameOf).join(', ')}`)

    // ── Work out the new scope ──────────────────────────────────────────────────
    const targetId = targetOrg._id.toString()
    const nextScope = MODE === 'add'
        ? [...new Set([...currentScope, targetId])]
        : [targetId]

    const descendants = await fetchDescendantOrganizationIds(targetOrg._id)
    console.log(`\nTarget   : ${label(targetOrg)}`)
    console.log(`Covers   : ${descendants.length
        ? `${targetOrg.name} + ${descendants.length} child company(ies) — ${descendants.map(nameOf).join(', ')}`
        : `${targetOrg.name} only (no child companies)`}`)

    if (emp) {
        const empOrgId = emp.organizationID?.toString()
        const covered = empOrgId === targetId || descendants.map(String).includes(empOrgId)
        console.log(`Payroll  : stays with ${nameOf(emp.organizationID)} ${covered ? '(inside the owned tree ✔)' : '⚠ OUTSIDE the owned tree'}`)
    }

    // ── HR session-context state ────────────────────────────────────────────────
    // Widening scopeOrganizationIDs alone does not change what a logged-in HR user SEES —
    // controllers key off req.ORGID (their HR record's home org) and expand DOWNWARDS from
    // there. If their home org is still a child, they stay stuck seeing only that child no
    // matter how wide the Owner scope is.
    let hrHomeNeedsMove = false
    if (hr) {
        const hrOrgId = hr.organizationID?.toString()
        hrHomeNeedsMove = hrOrgId !== targetId
        console.log(`\nHR home  : ${nameOf(hr.organizationID)}${hrHomeNeedsMove
            ? `  ⚠ NOT the target — after login they will still only see ${nameOf(hr.organizationID)} and its own children`
            : '  ✔ already the target — full group visible after login'}`)
    }

    const scopeChanged = JSON.stringify([...currentScope].sort()) !== JSON.stringify([...nextScope].sort())
    console.log(`\nScope new: ${nextScope.map(nameOf).join(', ')}${scopeChanged ? '' : '   (unchanged)'}`)

    // ── Password sync state ─────────────────────────────────────────────────────
    let pwNeedsSync = false
    if (hr && emp) {
        pwNeedsSync = hr.password !== emp.password
        console.log(`Passwords: ${pwNeedsSync
            ? '⚠ DIFFERENT — login returns only one role; availableRoles will not include both'
            : 'in sync ✔ — one password returns every role'}`)
    }

    // ── Apply ───────────────────────────────────────────────────────────────────
    if (!APPLY) {
        console.log('\n— DRY RUN — nothing written. Re-run with --apply to make these changes.')
        if (pwNeedsSync) console.log('  Add --sync-passwords to also copy the HR password onto the Employee record.')
        if (hrHomeNeedsMove) console.log('  Add --move-hr-home so their login actually SEES the group, not just the scope grant.')
        await mongoose.disconnect()
        return
    }

    if (!isOwner) {
        console.error('\n✖ This person does not hold the Owner role, so there is no scope to move.')
        console.error('  Grant it first from Owners → "Make Existing User Owner", then re-run.')
        await mongoose.disconnect()
        process.exit(1)
    }

    if (scopeChanged) {
        assignment.scopeOrganizationIDs = nextScope
        await assignment.save()
        console.log(`\n✔ Owner scope updated → ${nextScope.map(nameOf).join(', ')}`)
    } else {
        console.log('\n= Owner scope already correct — nothing to change.')
    }

    if (SYNC_PASSWORDS && pwNeedsSync) {
        await Employee.updateOne({ _id: emp._id }, { $set: { password: hr.password } })
        console.log('✔ Employee password re-synced to the HR/Owner password — all roles now appear at login.')
    } else if (pwNeedsSync) {
        console.log('! Passwords still differ — re-run with --sync-passwords, or use the "sync" link on the Owners screen.')
    }

    if (MOVE_HR_HOME && hrHomeNeedsMove) {
        const oldOrgId = hr.organizationID
        await HumanResources.updateOne({ _id: hr._id }, { $set: { organizationID: targetOrg._id } })
        // Keep both organizations' roster arrays honest — several list/report screens read
        // Organization.HRs directly rather than querying HumanResources by organizationID.
        if (oldOrgId) await Organization.updateOne({ _id: oldOrgId }, { $pull: { HRs: hr._id } })
        await Organization.updateOne({ _id: targetOrg._id }, { $addToSet: { HRs: hr._id } })
        console.log(`✔ HR home org moved → ${targetOrg.name}. Their NEXT login token carries the new org, so they see the full group.`)
    } else if (hrHomeNeedsMove) {
        console.log('! HR home org still points at a child company — re-run with --move-hr-home to fix what they actually see after login.')
    }

    console.log('\nNote: the browser caches activeRole/tokens in sessionStorage, and org context is')
    console.log('baked into the JWT at login — have them sign out and log back in (not just refresh)')
    console.log('before checking the role switcher or org visibility.')

    await mongoose.disconnect()
}

main().catch(async (err) => {
    console.error('✖ Failed:', err.message)
    try { await mongoose.disconnect() } catch { /* already down */ }
    process.exit(1)
})
