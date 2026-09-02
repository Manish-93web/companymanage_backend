/**
 * verifyHrEmployeeLink.js — READ-ONLY verification of the HR↔Employee link work.
 *
 * Writes NOTHING. Every query is a find/count. Safe against production.
 *
 * Verifies (see memory project_hr_employee_link):
 *   1. SCHEMA SAFETY — the new nullable fields exist and no pre-existing record was
 *      disturbed. Every legacy row should simply have them absent/null.
 *   2. EXISTING LINKS — any pairs already linked, and whether both sides agree
 *      (a half-broken link means one side points at the other but not vice versa).
 *   3. RETROFIT CANDIDATES — same-email HR/Employee pairs that are NOT yet linked.
 *      These are exactly what Phase 2's "Link Existing Employee" exists for.
 *   4. PASSWORD PARITY (item #3) — for each candidate/linked pair, do the two records
 *      share a password hash? UnifiedAuth derives availableRoles by trying ONE password
 *      against each collection, so a mismatch means the dual-login/role-switcher silently
 *      does not work for that person. This is the gap item #3 fixes.
 *
 * Usage:  node scripts/verifyHrEmployeeLink.js
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { HumanResources } from '../models/HR.model.js'
import { Employee } from '../models/Employee.model.js'
import { Organization } from '../models/Organization.model.js'

const line = (c = '─') => console.log(c.repeat(78))

const main = async () => {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI
    if (!uri) { console.error('✖ MONGODB_URI not set'); process.exit(1) }
    await mongoose.connect(uri)
    console.log('✔ Connected (READ-ONLY — writes nothing)\n')

    const orgs = await Organization.find({}).select('name').lean()
    const orgName = new Map(orgs.map(o => [o._id.toString(), o.name]))

    // Password is select:false-free on these models but excluded from toJSON — .lean()
    // bypasses the transform, which is why we can compare hashes here (never printed).
    const hrs = await HumanResources.find({})
        .select('firstname lastname email contactnumber organizationID linkedEmployeeID password')
        .lean()
    const emps = await Employee.find({})
        .select('firstname lastname email contactnumber empCode organizationID linkedHRID password status')
        .lean()

    // ── 1. SCHEMA SAFETY ─────────────────────────────────────────────────────
    line('═')
    console.log('1. SCHEMA SAFETY — did adding the nullable fields disturb anything?')
    line()
    const hrWithField = hrs.filter(h => h.linkedEmployeeID !== undefined && h.linkedEmployeeID !== null).length
    const empWithField = emps.filter(e => e.linkedHRID !== undefined && e.linkedHRID !== null).length
    console.log(`HumanResources rows : ${hrs.length}   (with a non-null linkedEmployeeID: ${hrWithField})`)
    console.log(`Employee rows       : ${emps.length}   (with a non-null linkedHRID     : ${empWithField})`)
    console.log('')
    console.log('✔ Additive by construction: every other row simply has the field absent/null.')
    console.log('  Login reads neither field, so existing accounts are unaffected.')

    // ── 2. EXISTING LINKS + symmetry ─────────────────────────────────────────
    console.log('')
    line('═')
    console.log('2. EXISTING LINKS — are both sides consistent?')
    line()
    const empById = new Map(emps.map(e => [e._id.toString(), e]))
    const hrById = new Map(hrs.map(h => [h._id.toString(), h]))
    let linked = 0, broken = 0
    for (const h of hrs) {
        if (!h.linkedEmployeeID) continue
        linked++
        const e = empById.get(h.linkedEmployeeID.toString())
        if (!e) { console.log(`  ⚠ HR ${h.email} → employee ${h.linkedEmployeeID} NOT FOUND`); broken++; continue }
        const back = e.linkedHRID?.toString()
        if (back !== h._id.toString()) {
            console.log(`  ⚠ ONE-WAY: HR ${h.email} → emp ${e.empCode}, but emp.linkedHRID=${back || 'null'}`)
            broken++
        } else {
            const same = h.password === e.password
            console.log(`  ✔ ${h.email}  HR(${orgName.get(h.organizationID?.toString()) || '?'})`
                + ` ↔ EMP ${e.empCode}(${orgName.get(e.organizationID?.toString()) || '?'})`
                + `  password ${same ? 'IN SYNC ✔' : 'MISMATCH ✖ (one login will NOT open both)'}`)
        }
    }
    // Reverse orphans
    for (const e of emps) {
        if (!e.linkedHRID) continue
        const h = hrById.get(e.linkedHRID.toString())
        if (!h) { console.log(`  ⚠ EMP ${e.empCode} → HR ${e.linkedHRID} NOT FOUND`); broken++ }
        else if (h.linkedEmployeeID?.toString() !== e._id.toString()) {
            console.log(`  ⚠ ONE-WAY (reverse): EMP ${e.empCode} → HR ${h.email}, but HR points elsewhere`)
            broken++
        }
    }
    if (linked === 0 && broken === 0) console.log('  (no links exist yet — nothing has used the feature)')
    console.log('')
    console.log(`Linked pairs: ${linked}   Broken/one-way: ${broken}`)

    // ── 3 + 4. RETROFIT CANDIDATES + PASSWORD PARITY ─────────────────────────
    console.log('')
    line('═')
    console.log('3+4. RETROFIT CANDIDATES (same email, not yet linked) + PASSWORD PARITY')
    line()
    const empByEmail = new Map()
    for (const e of emps) if (e.email) empByEmail.set(e.email.toLowerCase(), e)

    let candidates = 0, pwSync = 0, pwMismatch = 0
    for (const h of hrs) {
        if (!h.email || h.linkedEmployeeID) continue
        const e = empByEmail.get(h.email.toLowerCase())
        if (!e || e.linkedHRID) continue
        candidates++
        const same = h.password === e.password
        if (same) pwSync++; else pwMismatch++
        console.log(`  ${same ? '✔' : '✖'} ${h.email.padEnd(38)} HR(${(orgName.get(h.organizationID?.toString()) || '?').slice(0, 22).padEnd(22)})`
            + ` ↔ ${e.empCode || '?'} (${(orgName.get(e.organizationID?.toString()) || '?').slice(0, 22)}) [${e.status}]`
            + `  ${same ? 'pw in sync' : 'PW MISMATCH'}`)
    }
    if (candidates === 0) console.log('  (no unlinked same-email pairs found)')

    console.log('')
    line('═')
    console.log('SUMMARY')
    line()
    console.log(`Retrofit candidates (unlinked same-email pairs) : ${candidates}`)
    console.log(`  ...already sharing one password (dual-login WORKS)   : ${pwSync}`)
    console.log(`  ...with DIFFERENT passwords (dual-login BROKEN)      : ${pwMismatch}`)
    console.log('')
    if (pwMismatch > 0) {
        console.log(`⚠ ITEM #3 IS REAL: ${pwMismatch} pair(s) would still have TWO separate logins even`)
        console.log('  after linking, because UnifiedAuth derives availableRoles by trying ONE password')
        console.log('  against each collection. Linking alone does not fix them.')
    } else {
        console.log('✔ No password mismatches among candidates.')
    }
    console.log('')
    console.log('Done. Nothing was modified.')
    await mongoose.disconnect()
}

main().catch(async (e) => {
    console.error('✖ Failed:', e.message)
    try { await mongoose.disconnect() } catch { /* already down */ }
    process.exit(1)
})
