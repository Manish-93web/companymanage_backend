/**
 * verifyOrgScopePass3.js — READ-ONLY verification of the guard primitives behind the 36
 * fixes in docs/ORG_SCOPE_AUDIT_2026_08_22.md §4–§4g ("Pass 3").
 *
 * Writes NOTHING (the one `CrossOrgApproval`-style write path any fix uses is never
 * exercised here — this only calls the guard functions themselves, never a handler).
 * Safe to run against production.
 *
 * `verifyOrgScope.js` already exercises `resolveScopedOrgIds` against real blast-radius
 * data. Almost every one of the 36 §4–§4g fixes instead calls `isOrgInScope`/
 * `guardOrgScope` directly on a single document's org — those are what this script tests,
 * using real HR/Employee/Organization data already in the DB:
 *
 *   1. Admin bypass — isOrgInScope must return true unconditionally for req.AdminId.
 *   2. Own-org / descendant reach — a real HR must be in-scope for their own org and its
 *      descendants.
 *   3. Cross-tenant exclusion — that same HR must NOT be in-scope for a genuinely
 *      unrelated org (different root tree, no grant) — the exact class of bug §3b/§4
 *      through §4g fixed 36 times.
 *   4. Explicit grant reach — when a real PermissionAssignment holds a
 *      scopeOrganizationIDs entry outside the HR's own tree, isOrgInScope must return
 *      true for that granted org.
 *   5. guardOrgScope end-to-end — same scenarios, through the actual res.status(403).json
 *      wrapper every one of the 36 fixes calls, using a stub `res` (never a real Express
 *      response, never a real request).
 *
 * This proves the shared primitives are correct against real data. It does NOT prove each
 * primitive is wired into its handler at exactly the right point (before the mutation, not
 * after) — that was verified by direct code reading during the original audit, not here.
 * See docs/ORG_SCOPE_AUDIT_2026_08_22.md §7/§8 for what full click-testing still requires.
 *
 * Usage:  node scripts/verifyOrgScopePass3.js
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { HumanResources } from '../models/HR.model.js'
import { Organization } from '../models/Organization.model.js'
import { PermissionAssignment } from '../models/PermissionAssignment.model.js'
import { fetchDescendantOrganizationIds } from '../utils/hierarchy.js'
import { isOrgInScope, guardOrgScope } from '../utils/orgScopeGuard.js'

const line = (c = '─') => console.log(c.repeat(78))

// Stub res — records what guardOrgScope would have sent, never touches a real socket.
const makeStubRes = () => {
    const stub = { statusCode: null, body: null }
    stub.status = (code) => { stub.statusCode = code; return { json: (body) => { stub.body = body } } }
    return stub
}

let pass = 0, fail = 0, skip = 0
const report = (ok, label, detail) => {
    if (ok === 'skip') { skip++; console.log(`  ⊘ SKIP  ${label} — ${detail}`); return }
    ok ? pass++ : fail++
    console.log(`  ${ok ? '✔ PASS' : '✖ FAIL'}  ${label}${detail ? ' — ' + detail : ''}`)
}

const main = async () => {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI
    if (!uri) { console.error('✖ MONGODB_URI not set'); process.exit(1) }
    await mongoose.connect(uri)
    console.log('✔ Connected (READ-ONLY — this script writes nothing)\n')

    const orgs = await Organization.find({}).select('name parentOrganization').lean()
    const orgName = new Map(orgs.map(o => [o._id.toString(), o.name]))
    console.log(`Organizations in DB: ${orgs.length}`)

    if (orgs.length < 2) {
        console.log('\n⚠ Fewer than 2 organizations in this DB — cross-tenant exclusion (test 3)')
        console.log('  cannot be meaningfully exercised here. Nothing else to do.')
        await mongoose.disconnect()
        return
    }

    // ── 1. Admin bypass ──────────────────────────────────────────────────────
    line('═')
    console.log('1. Admin bypass — isOrgInScope must always be true for req.AdminId')
    line()
    const anyOrgId = orgs[0]._id
    report(await isOrgInScope({ AdminId: 'fake-admin-id' }, anyOrgId) === true, 'Admin bypass', orgName.get(anyOrgId.toString()))

    // ── Sample real HR users to drive tests 2–5 ──────────────────────────────
    const hrs = await HumanResources.find({ organizationID: { $ne: null } })
        .select('firstname lastname email organizationID')
        .limit(8)
        .lean()

    if (hrs.length === 0) {
        console.log('\n⚠ No HR users with an organizationID found — cannot run tests 2–5.')
        console.log(`\nDone. pass=${pass} fail=${fail} skip=${skip}. Nothing was modified.`)
        await mongoose.disconnect()
        return
    }

    const assignmentByUser = new Map(
        (await PermissionAssignment.find({ userModel: 'HumanResources', user: { $in: hrs.map(h => h._id) } })
            .select('user scopeOrganizationIDs')
            .lean())
            .map(a => [a.user.toString(), a.scopeOrganizationIDs || []])
    )

    for (const hr of hrs) {
        const label = `${hr.firstname} ${hr.lastname || ''} <${hr.email}>`.trim()
        console.log('')
        line('═')
        console.log(`HR: ${label}  (home org: ${orgName.get(hr.organizationID?.toString()) || 'NONE'})`)
        line()

        if (!hr.organizationID) { report('skip', label, 'no organizationID'); continue }

        const scopeGrant = assignmentByUser.get(hr._id.toString()) || []
        const req = { ORGID: hr.organizationID, scopeOrganizationIDs: scopeGrant }
        const ownTree = new Set([hr.organizationID.toString(), ...(await fetchDescendantOrganizationIds(hr.organizationID)).map(String)])
        const grantTrees = new Set()
        for (const g of scopeGrant) {
            grantTrees.add(g.toString())
            for (const d of await fetchDescendantOrganizationIds(g)) grantTrees.add(String(d))
        }
        const inScopeSet = new Set([...ownTree, ...grantTrees])

        // 2. Own-org reach
        report(await isOrgInScope(req, hr.organizationID) === true, '2. Own-org reach', orgName.get(hr.organizationID.toString()))

        // 3. Cross-tenant exclusion — first org in the DB that is NOT in this HR's own
        // tree and NOT covered by an explicit grant. If every org in the DB happens to be
        // reachable (small single-tree DB), skip rather than report a false failure —
        // that is an environment limit, not a guard-logic bug.
        const outsider = orgs.find(o => !inScopeSet.has(o._id.toString()))
        if (!outsider) {
            report('skip', '3. Cross-tenant exclusion', 'every org in this DB is inside this HR\'s own tree/grant — no genuinely outside org to test against')
        } else if (inScopeSet.size === 0) {
            // isOrgInScope's own documented bypass: zero scoping signal = allow. Not our
            // scenario (req.ORGID is always set here), included only as a safety check.
            report('skip', '3. Cross-tenant exclusion', 'no scoping signal on this request')
        } else {
            const result = await isOrgInScope(req, outsider._id)
            report(result === false, '3. Cross-tenant exclusion', `${orgName.get(outsider._id.toString())} correctly ${result ? 'NOT excluded (BUG)' : 'excluded'}`)
        }

        // 4. Explicit grant reach — only meaningful if this HR actually has a grant
        // pointing outside their own tree.
        const grantedOutsider = [...grantTrees].find(id => !ownTree.has(id))
        if (!grantedOutsider) {
            report('skip', '4. Explicit grant reach', 'this HR has no scopeOrganizationIDs grant outside their own tree')
        } else {
            report(await isOrgInScope(req, grantedOutsider) === true, '4. Explicit grant reach', orgName.get(grantedOutsider) || grantedOutsider)
        }

        // 5. guardOrgScope end-to-end — same own-org (expect pass, no res write) and
        // cross-tenant (expect 403) scenarios, through the actual wrapper every fix calls.
        const stubOk = makeStubRes()
        const okResult = await guardOrgScope(req, stubOk, hr.organizationID)
        report(okResult === true && stubOk.statusCode === null, '5a. guardOrgScope (own org, expect pass)', `res.status called: ${stubOk.statusCode ?? 'never'}`)

        if (outsider && inScopeSet.size > 0) {
            const stub403 = makeStubRes()
            const blocked = await guardOrgScope(req, stub403, outsider._id)
            report(blocked === false && stub403.statusCode === 403, '5b. guardOrgScope (cross-tenant, expect 403)', `res.status called: ${stub403.statusCode ?? 'never'}`)
        } else {
            report('skip', '5b. guardOrgScope (cross-tenant, expect 403)', 'no outsider org available for this HR')
        }
    }

    console.log('')
    line('═')
    console.log(`Done. pass=${pass} fail=${fail} skip=${skip}. Nothing was modified.`)
    if (fail > 0) {
        console.log('⚠ At least one guard-logic assertion failed — investigate before trusting')
        console.log('  the §4–§4g fixes against real traffic.')
    }
    await mongoose.disconnect()
    process.exit(fail > 0 ? 1 : 0)
}

main().catch(async (e) => {
    console.error('✖ Failed:', e.message)
    try { await mongoose.disconnect() } catch { /* already down */ }
    process.exit(1)
})
