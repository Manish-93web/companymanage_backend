/**
 * migrateLegacyPercentageValues.js
 *
 * Stamps `valueIsAmount: true` on the salary lines whose stored `value` is a rupee amount
 * rather than a percentage, so the engine stops guessing.
 *
 * ── THE PROBLEM ──────────────────────────────────────────────────────────────
 * The Create Salary dialog used to do the Total Salary arithmetic in the browser: HR typed a
 * total and a percentage, and the dialog posted the MULTIPLIED rupee figure as `value` on a
 * `calcType: 'Percentage'` component. The create controller passed `totalSalaryLegacy`, which
 * told the engine "these are already rupees", so the record saved correctly — and nothing on
 * the record recorded that fact. Every later recompute (monthly payroll, arrears, a plain
 * re-save from the Update dialog) called the engine WITHOUT that flag and read the rupees as a
 * percentage.
 *
 * Usually that produced a harmless zero: such records have no Flat EARNING component, so the
 * percentage base was 0, and computeEmployeeSalaryCore's "recomputed to nothing, fall back to
 * the stored figure" guard covered it. Where the record DID have a Flat earning, there is no
 * guard — the component priced at value% of it. On the production database when this was
 * written, two records computed 25.5x and 13x their true gross.
 *
 * ── THE ORACLE ───────────────────────────────────────────────────────────────
 * Detection does not pattern-match on the numbers (is this value "too big" to be a percentage?
 * does it happen to equal the amount?). Those heuristics have false positives, and a false
 * positive here silently changes someone's pay. Instead the engine itself decides:
 *
 *   1. Re-run the record exactly as monthly payroll runs it. Reproduces the stored gross? →
 *      the record is already consistent. Skip it, whatever its values look like.
 *   2. Otherwise re-run with the EARNING Percentage lines forced to "value is rupees".
 *      Reproduces the stored gross? → that is what the record means. Stamp those lines.
 *   3. Otherwise → report it and touch nothing. An unresolved record is a question for a
 *      human, not something to guess at.
 *
 * Step 2 is then re-verified after stamping, and the write is skipped if it does not hold.
 *
 * Deduction lines are never stamped. The browser hack only ever pre-multiplied earnings, and
 * live records hold genuine percentages on their Percentage deductions (an ESI line at 0.75%);
 * stamping those would read 0.75 as ₹0.75 and zero the deduction.
 *
 * Idempotent — a stamped record passes step 1 on the next run and is skipped.
 *
 * Usage:
 *   node scripts/migrateLegacyPercentageValues.js                    # DRY RUN, shared DB
 *   node scripts/migrateLegacyPercentageValues.js --apply
 *   node scripts/migrateLegacyPercentageValues.js --apply --all-tenants
 *   node scripts/migrateLegacyPercentageValues.js --adopt-masters    # also report/flip masters
 *
 * ALWAYS dry-run first and read the list. This changes how real salaries are computed.
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { Salary } from '../models/Salary.model.js'
import { SalarySet } from '../models/SalarySet.model.js'
import { TenantRegistry } from '../models/TenantRegistry.model.js'
import { getTenantConnByDbName } from '../utils/tenantConnections.js'
import { runWithTenant } from '../utils/tenantContext.js'
import { calculateSalaryStructure } from '../utils/salaryEngine.js'

const args = process.argv.slice(2)
const APPLY = args.includes('--apply')
const ALL_TENANTS = args.includes('--all-tenants')
const ADOPT_MASTERS = args.includes('--adopt-masters')
const VERBOSE = args.includes('--verbose')

// Rupee tolerance for "the engine reproduced the stored figure". Stored totals are rounded to
// 2dp at several points, so an exact float compare would reject correct records.
const TOLERANCE = 1

const grossOf = (r) => Math.round(((r.basicpay || 0) + (r.bonuses || 0)) * 100) / 100

const runOne = async (dbLabel) => {
    const salaries = await Salary.find({})
        .select('_id employee organizationID basicpay bonuses totalSalary salarySets')
        .lean()

    const setIds = new Set()
    for (const s of salaries) for (const l of s.salarySets || []) if (l.set) setIds.add(String(l.set))
    const masters = await SalarySet.find({ _id: { $in: [...setIds] } })
        .select('_id name type calcType baseType baseComponents formulaConfig organizationID')
        .lean()
    const masterById = new Map(masters.map(m => [String(m._id), m]))

    const report = { db: dbLabel, clean: 0, stamped: [], unresolved: [], missingMaster: 0, skipped: 0 }
    const masterUsage = new Map() // master id → { legacy: n, normal: n, name, org }

    /**
     * Record how a Percentage master is being used, from EVERY exit path of the loop below.
     *
     * `--adopt-masters` only flips a master with `legacy > 0 && normal === 0` — "every record
     * that uses this treats it as rupees". An UNRESOLVED record is by definition one we did not
     * understand and deliberately left alone; counting it as `normal` means we also leave its
     * master alone. Skipping it here instead would let the flag flip under a record we had just
     * decided was too unclear to touch.
     */
    const noteUsage = (recordLines, kind) => {
        for (const l of recordLines) {
            const m = masterById.get(String(l.set))
            if (m?.calcType !== 'Percentage') continue
            const key = String(m._id)
            const u = masterUsage.get(key)
                || { legacy: 0, normal: 0, name: m.name, org: String(m.organizationID || ''), baseType: m.baseType || 'Components' }
            u[kind]++
            masterUsage.set(key, u)
        }
    }

    for (const salary of salaries) {
        const lines = salary.salarySets || []
        if (!lines.length) { report.skipped++; continue }

        const configs = []
        let missing = false
        for (const l of lines) {
            const m = masterById.get(String(l.set))
            if (m) configs.push(m); else missing = true
        }
        if (missing) report.missingMaster++
        if (!configs.length) { report.skipped++; continue }

        const storedGross = grossOf(salary)
        // A record with no stored gross gives the oracle nothing to match against — both
        // hypotheses "reproduce" zero. Never guess on those.
        if (storedGross <= 0) { report.skipped++; continue }

        const opts = { attendanceFactor: 1.0, incentiveAmount: 0, totalSalary: salary.totalSalary }

        // ── Step 1: is the record already self-consistent? ──
        const asIs = calculateSalaryStructure(lines, configs, opts)
        if (Math.abs(grossOf(asIs) - storedGross) <= TOLERANCE) {
            report.clean++
            noteUsage(lines, 'normal')
            continue
        }

        // ── Step 2: does "the earning percentages are rupees" reproduce it? ──
        const earningPctIds = new Set(
            configs.filter(c => c.calcType === 'Percentage' && c.type === 'Earning').map(c => String(c._id))
        )
        if (!earningPctIds.size) {
            report.unresolved.push({ id: String(salary._id), storedGross, asIs: grossOf(asIs), reason: 'no Percentage earning lines to explain the difference' })
            noteUsage(lines, 'normal')
            continue
        }
        const forced = lines.map(l => (
            earningPctIds.has(String(l.set)) ? { ...l, valueIsAmount: true } : l
        ))
        const asAbsolute = calculateSalaryStructure(forced, configs, opts)
        if (Math.abs(grossOf(asAbsolute) - storedGross) > TOLERANCE) {
            report.unresolved.push({
                id: String(salary._id), storedGross,
                asIs: grossOf(asIs), asAbsolute: grossOf(asAbsolute),
                reason: 'neither reading reproduces the stored gross',
            })
            noteUsage(lines, 'normal')
            continue
        }

        // ── Step 3: which lines actually need the stamp, and does it verify? ──
        const toStamp = lines
            .filter(l => earningPctIds.has(String(l.set)) && Number(l.value) > 0 && !l.valueIsAmount)
            .map(l => String(l.set))
        if (!toStamp.length) {
            report.unresolved.push({ id: String(salary._id), storedGross, reason: 'absolute reading matches but every line is already stamped or zero' })
            noteUsage(lines, 'normal')
            continue
        }

        const stampSet = new Set(toStamp)
        const verifyLines = lines.map(l => (stampSet.has(String(l.set)) ? { ...l, valueIsAmount: true } : l))
        const verified = calculateSalaryStructure(verifyLines, configs, opts)
        if (Math.abs(grossOf(verified) - storedGross) > TOLERANCE) {
            report.unresolved.push({
                id: String(salary._id), storedGross, asVerified: grossOf(verified),
                reason: 'stamping the candidate lines did not reproduce the stored gross',
            })
            noteUsage(lines, 'normal')
            continue
        }

        report.stamped.push({
            id: String(salary._id),
            employee: String(salary.employee),
            storedGross,
            wouldHaveComputed: grossOf(asIs),
            lines: toStamp.map(id => masterById.get(id)?.name || id),
        })
        noteUsage(lines.filter(l => stampSet.has(String(l.set))), 'legacy')

        if (APPLY) {
            await Salary.updateOne(
                { _id: salary._id },
                { $set: { 'salarySets.$[line].valueIsAmount': true } },
                { arrayFilters: [{ 'line.set': { $in: toStamp.map(id => new mongoose.Types.ObjectId(id)) } }] },
            )
        }
    }

    // ── Masters used only the legacy way are '% of Total Salary' in all but name ──
    report.masterCandidates = [...masterUsage.entries()]
        .filter(([, u]) => u.legacy > 0 && u.normal === 0 && u.baseType !== 'TotalSalary')
        .map(([id, u]) => ({ id, name: u.name, org: u.org, legacy: u.legacy }))

    if (ADOPT_MASTERS && APPLY && report.masterCandidates.length) {
        await SalarySet.updateMany(
            { _id: { $in: report.masterCandidates.map(c => new mongoose.Types.ObjectId(c.id)) } },
            { $set: { baseType: 'TotalSalary' } },
        )
    }

    return report
}

const print = (r) => {
    console.log(`\n── ${r.db} ──`)
    console.log(`   already consistent: ${r.clean}   |   no breakdown / no gross: ${r.skipped}`)
    if (r.missingMaster) console.log(`   ⚠ ${r.missingMaster} record(s) reference a deleted SalarySet master`)
    console.log(`   TO STAMP: ${r.stamped.length}`)
    const show = VERBOSE ? r.stamped : r.stamped.slice(0, 20)
    for (const s of show) {
        console.log(`     ${s.id}  stored ₹${s.storedGross}  (engine would compute ₹${s.wouldHaveComputed})`)
        console.log(`        lines: ${s.lines.join(', ')}`)
    }
    if (!VERBOSE && r.stamped.length > show.length) console.log(`     … and ${r.stamped.length - show.length} more (--verbose)`)

    if (r.unresolved.length) {
        console.log(`   UNRESOLVED (left untouched): ${r.unresolved.length}`)
        for (const u of (VERBOSE ? r.unresolved : r.unresolved.slice(0, 20))) {
            console.log(`     ${u.id}  stored ₹${u.storedGross} — ${u.reason}`)
        }
        if (!VERBOSE && r.unresolved.length > 20) console.log(`     … and ${r.unresolved.length - 20} more (--verbose)`)
    }

    if (r.masterCandidates?.length) {
        console.log(`   SalarySet masters used ONLY the legacy way (${r.masterCandidates.length}) —`)
        console.log(`   these are '% of Total Salary' components in everything but the setting:`)
        for (const c of r.masterCandidates) console.log(`     ${c.name}  (${c.legacy} record(s))  ${c.id}`)
        console.log(ADOPT_MASTERS
            ? `   → ${APPLY ? 'FLIPPED' : 'would flip'} to baseType: 'TotalSalary' (--adopt-masters)`
            : `   → not changed. Re-run with --adopt-masters to flip them, or set it per component in the Salary Sets page.`)
    }
}

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI)
    console.log(APPLY ? '*** APPLY MODE — this writes ***' : 'DRY RUN — nothing will be written. Re-run with --apply.')

    const reports = [await runOne(mongoose.connection.name)]

    if (ALL_TENANTS) {
        const tenants = await TenantRegistry.find(
            { isolation: 'dedicated', status: { $nin: ['suspended', 'provisioning', 'failed'] } },
            { tenantCode: 1, dbName: 1, clusterUri: 1 },
        ).lean()
        for (const t of tenants) {
            if (!t.dbName) continue
            try {
                const conn = getTenantConnByDbName(t.dbName, t.clusterUri)
                await conn.asPromise?.()
                reports.push(await runWithTenant({ tenantCode: t.tenantCode, conn }, () => runOne(t.dbName)))
            } catch (e) {
                console.error(`  ! tenant ${t.tenantCode || t.dbName} skipped: ${e.message}`)
            }
        }
    }

    reports.forEach(print)

    const totalStamped = reports.reduce((s, r) => s + r.stamped.length, 0)
    const totalUnresolved = reports.reduce((s, r) => s + r.unresolved.length, 0)
    console.log(`\n${APPLY ? 'Stamped' : 'Would stamp'} ${totalStamped} record(s); ${totalUnresolved} unresolved.`)
    if (!APPLY && totalStamped) console.log('Re-run with --apply once the list above looks right.')

    await mongoose.disconnect()
}

run().catch(async (e) => {
    console.error(e)
    try { await mongoose.disconnect() } catch { /* already down */ }
    process.exit(1)
})
