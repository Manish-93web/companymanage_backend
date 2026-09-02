/**
 * checkUserScope.js — READ-ONLY. Shows the EFFECTIVE org scope for one person.
 *
 * Answers "which organizations can this user actually see?" by running the real
 * resolveScopedOrgIds() against live data, and contrasts it with what the OLD
 * req.ORGID-only walk would have given. Writes nothing.
 *
 * Usage:
 *   node scripts/checkUserScope.js --empId=<id>
 *   node scripts/checkUserScope.js --hrId=<id>
 *   node scripts/checkUserScope.js --search="Shubham"
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { Employee } from '../models/Employee.model.js'
import { HumanResources } from '../models/HR.model.js'
import { Organization } from '../models/Organization.model.js'
import { PermissionAssignment } from '../models/PermissionAssignment.model.js'
import { fetchDescendantOrganizationIds } from '../utils/hierarchy.js'
import { resolveScopedOrgIds } from '../utils/orgScopeGuard.js'
import '../models/Role.model.js'   // register for populate

const arg = (n) => process.argv.slice(2).find(a => a.startsWith(`--${n}=`))?.split('=')[1] || null

const main = async () => {
    await mongoose.connect(process.env.MONGO_URI || process.env.MONGODB_URI)
    console.log('✔ Connected (READ-ONLY)\n')

    const orgs = await Organization.find({}).select('name').lean()
    const orgName = new Map(orgs.map(o => [o._id.toString(), o.name]))

    const empId = arg('empId'), hrId = arg('hrId'), search = arg('search')
    let subjects = []
    if (empId) subjects = [{ model: 'Employee', doc: await Employee.findById(empId).lean() }]
    else if (hrId) subjects = [{ model: 'HumanResources', doc: await HumanResources.findById(hrId).lean() }]
    else if (search) {
        const rx = new RegExp(search, 'i')
        const es = await Employee.find({ $or: [{ firstname: rx }, { lastname: rx }] }).lean()
        const hs = await HumanResources.find({ $or: [{ firstname: rx }, { lastname: rx }] }).lean()
        subjects = [...es.map(d => ({ model: 'Employee', doc: d })), ...hs.map(d => ({ model: 'HumanResources', doc: d }))]
    } else { console.error('Pass --empId=, --hrId= or --search='); process.exit(1) }

    for (const { model, doc } of subjects) {
        if (!doc) { console.log('(not found)'); continue }
        console.log('═'.repeat(74))
        console.log(`${doc.firstname} ${doc.lastname || ''}  [${model}]  ${doc.empCode || doc.email || ''}`)
        console.log(`home org : ${orgName.get(doc.organizationID?.toString()) || 'NONE'}`)
        console.log(`status   : ${doc.status || 'n/a'}`)

        const a = await PermissionAssignment.findOne({ user: doc._id, userModel: model })
            .populate('roles', 'name').lean()
        if (!a) { console.log('grant    : (no PermissionAssignment)') }
        else {
            const scoped = (a.scopeOrganizationIDs || []).map(id => orgName.get(id.toString()) || id.toString())
            console.log(`roles    : [${(a.roles || []).map(r => r.name).join(', ')}]  isActive=${a.isActive}`)
            console.log(`grant    : ${scoped.length ? scoped.join(', ') : 'EMPTY (contributes nothing)'}`)
            if (a.isActive === false) {
                console.log('  ⚠ isActive=false — BOTH runtime lookups (authorizePermission and')
                console.log('    Auth.middleware attachScope) filter on isActive:true, so at runtime this')
                console.log('    user has NO permissions AND NO org grant, whatever the fields say below.')
            }
        }

        // Mirror the runtime exactly: attachScope only loads a grant when isActive !== false,
        // so an inactive assignment contributes nothing no matter what it stores. Reporting the
        // stored value here would OVER-REPORT the user's real reach.
        const grantIsLive = !!a && a.isActive !== false
        const fakeReq = {
            ORGID: doc.organizationID,
            scopeOrganizationIDs: grantIsLive ? (a.scopeOrganizationIDs || []) : [],
        }
        const oldSet = new Set()
        if (doc.organizationID) {
            oldSet.add(doc.organizationID.toString())
            ;(await fetchDescendantOrganizationIds(doc.organizationID)).forEach(d => oldSet.add(String(d)))
        }
        const newSet = await resolveScopedOrgIds(fakeReq)
        console.log('')
        console.log(`OLD reach (req.ORGID walk only) : ${oldSet.size} org(s)`)
        console.log(`NEW reach (walk ∪ grant)        : ${newSet.size} org(s)`)
        console.log('CAN SEE:')
        for (const id of newSet) console.log(`   • ${orgName.get(id) || id}`)
        const cannot = orgs.filter(o => !newSet.has(o._id.toString()))
        console.log(`CANNOT SEE: ${cannot.length} org(s)${cannot.length <= 8 ? ' → ' + cannot.map(o => o.name).join(', ') : ''}`)
        console.log('')
    }
    await mongoose.disconnect()
}
main().catch(async e => { console.error('✖', e.message); try { await mongoose.disconnect() } catch {} process.exit(1) })
