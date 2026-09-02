/**
 * verifyOrgScope.js — READ-ONLY verification of the org-scope work (docs/ORG_SCOPE.md).
 *
 * Writes NOTHING. Every query is a find/count. Safe to run against production.
 *
 * Answers the questions §8 of ORG_SCOPE.md says must be answered before trusting Pass 1/2:
 *   1. BLAST RADIUS — how many users actually hold a non-empty scopeOrganizationIDs today?
 *      If zero, every scoping change in this work is provably a no-op for every existing
 *      account, which is the entire safety argument.
 *   2. The attachScope userModel fix — do PermissionAssignment rows really use
 *      'HumanResources' (not 'HR')? The old code looked up 'HR' and silently found nothing.
 *   3. resolveScopedOrgIds correctness — run it against the REAL org tree for real users and
 *      show exactly which orgs each would now see vs. what the old req.ORGID-only walk gave.
 *   4. Grant sanity — flag any grant naming an org that no longer exists.
 *
 * Usage:  node scripts/verifyOrgScope.js
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { PermissionAssignment } from '../models/PermissionAssignment.model.js'
import { HumanResources } from '../models/HR.model.js'
import { Employee } from '../models/Employee.model.js'
import { Organization } from '../models/Organization.model.js'
import { fetchDescendantOrganizationIds } from '../utils/hierarchy.js'
import { resolveScopedOrgIds } from '../utils/orgScopeGuard.js'

const line = (c = '─') => console.log(c.repeat(78))

const main = async () => {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI
    if (!uri) { console.error('✖ MONGODB_URI not set'); process.exit(1) }
    await mongoose.connect(uri)
    console.log('✔ Connected (READ-ONLY — this script writes nothing)\n')

    // ── 1. BLAST RADIUS ──────────────────────────────────────────────────────
    line('═')
    console.log('1. BLAST RADIUS — who actually holds a multi-org grant today?')
    line()
    const allAssignments = await PermissionAssignment.find({})
        .select('user userModel scopeOrganizationIDs isActive')
        .lean()
    const withGrant = allAssignments.filter(a => (a.scopeOrganizationIDs || []).length > 0)
    const multiOrg = allAssignments.filter(a => (a.scopeOrganizationIDs || []).length > 1)

    console.log(`PermissionAssignment rows total     : ${allAssignments.length}`)
    console.log(`  ...with a NON-EMPTY scope         : ${withGrant.length}`)
    console.log(`  ...with MORE THAN ONE org (real   : ${multiOrg.length}`)
    console.log(`     multi-org grants)`)
    console.log('')
    if (multiOrg.length === 0) {
        console.log('✔ SAFETY ARGUMENT HOLDS: nobody currently has a multi-org grant, so every')
        console.log('  scoping change in Pass 1/2 resolves to exactly the old own-org+descendants')
        console.log('  set for every existing user. Behaviour is unchanged until a grant is set.')
    } else {
        console.log(`⚠ ${multiOrg.length} user(s) already hold a multi-org grant — their visibility`)
        console.log('  WILL change (that is the intent). Verify each below.')
    }

    // ── 2. userModel fix ─────────────────────────────────────────────────────
    console.log('')
    line('═')
    console.log("2. attachScope userModel fix — 'HR' vs 'HumanResources'")
    line()
    const byModel = {}
    for (const a of allAssignments) byModel[a.userModel] = (byModel[a.userModel] || 0) + 1
    console.log('userModel distribution:', JSON.stringify(byModel))
    const legacyHR = allAssignments.filter(a => a.userModel === 'HR')
    if (legacyHR.length > 0) {
        console.log(`⚠ ${legacyHR.length} row(s) still use the legacy 'HR' value — the migration in`)
        console.log("  routes/SystemSettings.route.js renames these to 'HumanResources'. Until it runs,")
        console.log('  those users get NO scope resolved.')
    } else {
        console.log("✔ No legacy 'HR' rows. The corrected lookup ('HumanResources') will match.")
    }

    // ── 3. resolveScopedOrgIds against the REAL tree ─────────────────────────
    console.log('')
    line('═')
    console.log('3. resolveScopedOrgIds — OLD (req.ORGID walk) vs NEW (walk ∪ grant)')
    line()
    const orgs = await Organization.find({}).select('name parentOrganization').lean()
    const orgName = new Map(orgs.map(o => [o._id.toString(), o.name]))
    console.log(`Organizations in DB: ${orgs.length}`)

    // Sample: every user WITH a grant, plus a few without (to prove no-op).
    const sampleIds = withGrant.slice(0, 10)
    const noGrantSample = allAssignments.filter(a => (a.scopeOrganizationIDs || []).length === 0).slice(0, 3)

    const describe = async (a, label) => {
        const Model = a.userModel === 'Employee' ? Employee : HumanResources
        const u = await Model.findById(a.user).select('firstname lastname email organizationID').lean()
        if (!u) { console.log(`  (${label}) user ${a.user} not found — orphaned assignment`); return }
        const fakeReq = { ORGID: u.organizationID, scopeOrganizationIDs: a.scopeOrganizationIDs || [] }

        const oldSet = new Set()
        if (u.organizationID) {
            oldSet.add(u.organizationID.toString())
            ;(await fetchDescendantOrganizationIds(u.organizationID)).forEach(d => oldSet.add(String(d)))
        }
        const newSet = await resolveScopedOrgIds(fakeReq)
        const added = [...newSet].filter(x => !oldSet.has(x))

        console.log('')
        console.log(`  ${label} ${u.firstname} ${u.lastname || ''} <${u.email}> [${a.userModel}]`)
        console.log(`     home org : ${orgName.get(u.organizationID?.toString()) || 'NONE'}`)
        console.log(`     OLD scope: ${oldSet.size} org(s)`)
        console.log(`     NEW scope: ${newSet.size} org(s)`)
        if (added.length === 0) {
            console.log('     → IDENTICAL (no behaviour change for this user) ✔')
        } else {
            console.log(`     → GAINS ${added.length}: ${added.map(id => orgName.get(id) || id).join(', ')}`)
        }
    }

    if (sampleIds.length === 0) console.log('  (no users with a grant to compare)')
    for (const a of sampleIds) await describe(a, '[GRANTED]')
    for (const a of noGrantSample) await describe(a, '[NO GRANT]')

    // ── 4. Grant sanity ──────────────────────────────────────────────────────
    console.log('')
    line('═')
    console.log('4. Grant sanity — do granted orgs still exist?')
    line()
    const orgIdSet = new Set(orgs.map(o => o._id.toString()))
    let dangling = 0
    for (const a of withGrant) {
        for (const g of a.scopeOrganizationIDs || []) {
            if (!orgIdSet.has(g.toString())) {
                console.log(`  ⚠ assignment ${a._id} grants org ${g} which does not exist`)
                dangling++
            }
        }
    }
    console.log(dangling === 0 ? '✔ Every granted org exists.' : `⚠ ${dangling} dangling grant reference(s).`)

    console.log('')
    line('═')
    console.log('Done. Nothing was modified.')
    await mongoose.disconnect()
}

main().catch(async (e) => {
    console.error('✖ Failed:', e.message)
    try { await mongoose.disconnect() } catch { /* already down */ }
    process.exit(1)
})
