/**
 * salaryEngineRegression.js — READ-ONLY before/after fingerprint of the salary structure
 * engine, run against real saved Salary records.
 *
 * WHY THIS EXISTS. Phase 3 of the four-module parity build edits
 * `utils/salaryEngine.js:calculateSalaryStructure` — the function every payslip, every
 * monthly payroll run, every arrear trigger and every CTC preview goes through. A silent
 * change there does not throw; it just pays somebody the wrong amount next month. So the
 * rule for that phase is: fingerprint every existing record BEFORE touching the engine,
 * fingerprint again after, and require the diff to be exactly zero except where the change
 * is intended.
 *
 * WHAT IT FINGERPRINTS. For every Salary record it re-runs the engine on the record's OWN
 * stored inputs (`salarySets[].value` + the SalarySet master configs) under all three
 * option-sets the codebase actually uses, because they are not equivalent:
 *
 *   payroll  { attendanceFactor: 1, incentiveAmount: 0 }
 *              — utils/salaryEngine.js computeEmployeeSalaryCore (x3 call sites) and
 *                utils/arrearTrigger.js. THE ONE THAT MATTERS: this is what monthly pay is
 *                built from. Note it passes NEITHER totalSalaryLegacy NOR treatAllAsAbsolute.
 *   create   { totalSalaryLegacy: <record's stored totalSalary>, treatAllAsAbsolute: !hasFlat && !total }
 *              — Salary.controller.js HandleCreateSalary / HandleSalaryCtcPreview
 *   update   { treatAllAsAbsolute: !hasFlat }
 *              — Salary.controller.js HandleUpdateSalary
 *
 * It also reports, per record, whether the payroll re-run reproduces the amounts STORED on
 * the record. A record where it does not is one whose saved figure and whose monthly payroll
 * figure already disagree — see the "drift" section of the report.
 *
 * Nothing is written. No documents are modified. Safe to run against production.
 *
 * Usage:
 *   node scripts/salaryEngineRegression.js --save before.json     # snapshot BEFORE the edit
 *   node scripts/salaryEngineRegression.js --diff before.json     # after the edit — must be 0
 *   node scripts/salaryEngineRegression.js --save before.json --all-tenants
 *
 * Snapshots default to scripts/.snapshots/ and are keyed by database name, so a
 * --all-tenants run produces one comparable fingerprint per tenant DB in a single file.
 */
import 'dotenv/config'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import mongoose from 'mongoose'
import { Salary } from '../models/Salary.model.js'
import { SalarySet } from '../models/SalarySet.model.js'
import { TenantRegistry } from '../models/TenantRegistry.model.js'
import { getTenantConnByDbName } from '../utils/tenantConnections.js'
import { runWithTenant } from '../utils/tenantContext.js'
import { calculateSalaryStructure } from '../utils/salaryEngine.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SNAP_DIR = path.join(ROOT, 'scripts', '.snapshots')

const args = process.argv.slice(2)
const argVal = (flag) => {
    const hit = args.find(a => a === flag || a.startsWith(`${flag}=`))
    if (!hit) return null
    if (hit.includes('=')) return hit.split('=').slice(1).join('=')
    const i = args.indexOf(hit)
    return args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null
}
const SAVE = args.includes('--save') ? (argVal('--save') || 'before.json') : null
const DIFF = args.includes('--diff') ? (argVal('--diff') || 'before.json') : null
const ALL_TENANTS = args.includes('--all-tenants')
const VERBOSE = args.includes('--verbose')

// Rupees, 2dp — the same rounding the controllers persist with, so a fingerprint never
// churns on floating-point noise that no user could ever see.
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100

/**
 * Re-run the engine for one saved record under one option-set.
 * Returns a compact, order-independent fingerprint: the four headline figures plus every
 * component's resolved amount keyed by set id (a reordered usedSets array must not read
 * as a change).
 */
const fingerprintOne = (salary, configs, options) => {
    const out = calculateSalaryStructure(salary.salarySets || [], configs, options)
    const sets = {}
    for (const u of out.usedSets || []) {
        const key = String(u.set?._id || u.set)
        // Two lines for the same set would be a bug in itself — surface it rather than
        // letting the later one quietly win.
        sets[key] = sets[key] === undefined ? r2(u.amount) : `DUPLICATE:${r2(sets[key])}+${r2(u.amount)}`
    }
    return {
        b: r2(out.basicpay),
        o: r2(out.bonuses),
        d: r2(out.deductions),
        n: r2(out.netpay),
        s: sets,
    }
}

const fingerprintDatabase = async (dbLabel) => {
    const salaries = await Salary.find({})
        .select('_id employee organizationID basicpay bonuses deductions netpay totalSalary salarySets')
        .lean()

    // One read for every master referenced anywhere, rather than per record. The engine only
    // reads _id/type/calcType/baseComponents/formulaConfig/name, so lean objects are enough —
    // but `isActive` is deliberately NOT filtered on: a record can legitimately reference a
    // component that was deactivated after it was saved, and payroll still resolves it.
    const setIds = new Set()
    for (const s of salaries) for (const line of s.salarySets || []) if (line.set) setIds.add(String(line.set))
    const masters = await SalarySet.find({ _id: { $in: [...setIds] } })
        .select('_id name type calcType baseComponents formulaConfig defaultValue organizationID isActive')
        .lean()
    const masterById = new Map(masters.map(m => [String(m._id), m]))

    const records = {}
    const stats = {
        salaries: salaries.length,
        withSets: 0,
        missingMasters: 0,
        drift: [],          // payroll re-run ≠ what is stored on the record
        createVsPayroll: [], // the create-time result ≠ the payroll result
        orderSensitive: [], // priced differently with the component configs reversed
    }

    for (const salary of salaries) {
        const lines = salary.salarySets || []
        if (!lines.length) continue
        stats.withSets++

        const configs = []
        let missing = false
        for (const line of lines) {
            const m = masterById.get(String(line.set))
            if (m) configs.push(m)
            else missing = true
        }
        if (missing) stats.missingMasters++
        if (!configs.length) continue

        const hasFlat = configs.some(c => c.calcType === 'Flat')
        const storedTotal = Number(salary.totalSalary) || 0

        // ── Order sensitivity ──
        // The engine walks `configDocs` in the order it is handed them, and the controllers get
        // that order from `SalarySet.find({_id: {$in: ids}})` — i.e. from Mongo, not from
        // anything the record controls. Any component that reads another component's resolved
        // amount is therefore a coin flip unless the engine sequences them itself. Pricing each
        // record twice with the configs reversed turns that whole class of bug into a number.
        //
        // Compared on SORTED entries. A plain JSON.stringify of the two `s` maps compares key
        // insertion order as well as values, so reversing the configs "differed" on all 354
        // records that have more than one component — a check that reports everything reports
        // nothing.
        const byKey = (o) => JSON.stringify(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
        const reversedConfigs = [...configs].reverse();
        const fwd = fingerprintOne(salary, configs, { attendanceFactor: 1.0, incentiveAmount: 0, totalSalary: salary.totalSalary });
        const rev = fingerprintOne(salary, reversedConfigs, { attendanceFactor: 1.0, incentiveAmount: 0, totalSalary: salary.totalSalary });
        if (byKey(fwd.s) !== byKey(rev.s)) {
            stats.orderSensitive.push({
                id: String(salary._id),
                forwardGross: r2(fwd.b + fwd.o),
                reversedGross: r2(rev.b + rev.o),
            });
        }

        const payroll = fingerprintOne(salary, configs, { attendanceFactor: 1.0, incentiveAmount: 0 })
        const create = fingerprintOne(salary, configs, {
            totalSalaryLegacy: storedTotal,
            treatAllAsAbsolute: !hasFlat && !storedTotal,
        })
        const update = fingerprintOne(salary, configs, { treatAllAsAbsolute: !hasFlat })

        records[String(salary._id)] = { payroll, create, update }

        // ── Drift: does the payroll re-run reproduce what is stored? ──
        // Compared on gross, not netpay: netpay on the record can legitimately carry
        // overtime/absence from a linked SalaryCalculation that the structure engine knows
        // nothing about, so a netpay difference is not by itself evidence of anything.
        const storedGross = r2(Number(salary.basicpay) + Number(salary.bonuses))
        const freshGross = r2(payroll.b + payroll.o)
        if (Math.abs(storedGross - freshGross) > 1) {
            stats.drift.push({
                id: String(salary._id),
                employee: String(salary.employee),
                storedGross, freshGross,
                totalSalary: storedTotal,
                ratio: storedGross ? r2(freshGross / storedGross) : null,
            })
        }

        const createGross = r2(create.b + create.o)
        if (Math.abs(createGross - freshGross) > 1) {
            stats.createVsPayroll.push({
                id: String(salary._id), createGross, freshGross, totalSalary: storedTotal,
            })
        }
    }

    return { db: dbLabel, records, stats }
}

// ── Snapshot compare ─────────────────────────────────────────────────────────
const diffFingerprints = (before, after) => {
    const changes = []
    const beforeIds = new Set(Object.keys(before))
    const afterIds = new Set(Object.keys(after))

    for (const id of beforeIds) {
        if (!afterIds.has(id)) { changes.push({ id, kind: 'vanished' }); continue }
        const b = before[id], a = after[id]
        for (const variant of ['payroll', 'create', 'update']) {
            const bv = b[variant], av = a[variant]
            if (!bv || !av) continue
            const fieldDiffs = []
            for (const k of ['b', 'o', 'd', 'n']) {
                if (bv[k] !== av[k]) fieldDiffs.push(`${k}: ${bv[k]} → ${av[k]}`)
            }
            const keys = new Set([...Object.keys(bv.s || {}), ...Object.keys(av.s || {})])
            for (const k of keys) {
                const x = bv.s?.[k], y = av.s?.[k]
                if (x !== y) fieldDiffs.push(`set ${k}: ${x ?? '—'} → ${y ?? '—'}`)
            }
            if (fieldDiffs.length) changes.push({ id, kind: variant, fieldDiffs })
        }
    }
    for (const id of afterIds) if (!beforeIds.has(id)) changes.push({ id, kind: 'appeared' })
    return changes
}

const run = async () => {
    if (!SAVE && !DIFF) {
        console.error('Pass --save <file> to record a fingerprint, or --diff <file> to compare against one.')
        process.exit(2)
    }

    await mongoose.connect(process.env.MONGODB_URI)
    const results = []
    results.push(await fingerprintDatabase(mongoose.connection.name))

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
                const res = await runWithTenant({ tenantCode: t.tenantCode, conn }, () =>
                    fingerprintDatabase(t.dbName))
                results.push(res)
            } catch (e) {
                console.error(`  ! tenant ${t.tenantCode || t.dbName} skipped: ${e.message}`)
            }
        }
    }

    // ── Report ──
    console.log('')
    for (const { db, stats } of results) {
        console.log(`── ${db} ──`)
        console.log(`   ${stats.salaries} salary record(s), ${stats.withSets} with a component breakdown`)
        if (stats.missingMasters) {
            console.log(`   ⚠ ${stats.missingMasters} record(s) reference a SalarySet master that no longer exists`)
        }
        console.log(`   drift (payroll re-run ≠ stored gross): ${stats.drift.length}`)
        if (stats.drift.length) {
            const show = VERBOSE ? stats.drift : stats.drift.slice(0, 15)
            for (const d of show) {
                console.log(`     ${d.id}  stored ₹${d.storedGross}  →  engine ₹${d.freshGross}` +
                    `  (×${d.ratio})  totalSalary=${d.totalSalary}`)
            }
            if (!VERBOSE && stats.drift.length > show.length) {
                console.log(`     … and ${stats.drift.length - show.length} more (--verbose for all)`)
            }
        }
        if (stats.orderSensitive.length) {
            console.log(`   ⚠ ORDER-SENSITIVE (same inputs, different answer by config order): ${stats.orderSensitive.length}`)
            for (const d of (VERBOSE ? stats.orderSensitive : stats.orderSensitive.slice(0, 10))) {
                console.log(`     ${d.id}  forward ₹${d.forwardGross}  vs  reversed ₹${d.reversedGross}`)
            }
            if (!VERBOSE && stats.orderSensitive.length > 10) {
                console.log(`     … and ${stats.orderSensitive.length - 10} more (--verbose for all)`)
            }
        } else {
            console.log(`   order-sensitive records: 0`)
        }
        console.log(`   create-path result ≠ payroll-path result: ${stats.createVsPayroll.length}`)
        if (stats.createVsPayroll.length) {
            const show = VERBOSE ? stats.createVsPayroll : stats.createVsPayroll.slice(0, 15)
            for (const d of show) {
                console.log(`     ${d.id}  create ₹${d.createGross}  vs  payroll ₹${d.freshGross}` +
                    `  totalSalary=${d.totalSalary}`)
            }
            if (!VERBOSE && stats.createVsPayroll.length > show.length) {
                console.log(`     … and ${stats.createVsPayroll.length - show.length} more (--verbose for all)`)
            }
        }
        console.log('')
    }

    const payload = Object.fromEntries(results.map(r => [r.db, r.records]))

    if (SAVE) {
        fs.mkdirSync(SNAP_DIR, { recursive: true })
        const file = path.isAbsolute(SAVE) ? SAVE : path.join(SNAP_DIR, SAVE)
        fs.writeFileSync(file, JSON.stringify(payload, null, 0))
        const n = Object.values(payload).reduce((s, v) => s + Object.keys(v).length, 0)
        console.log(`Snapshot written: ${file}  (${n} record fingerprints across ${results.length} database(s))`)
    }

    if (DIFF) {
        const file = path.isAbsolute(DIFF) ? DIFF : path.join(SNAP_DIR, DIFF)
        if (!fs.existsSync(file)) {
            console.error(`No snapshot at ${file} — run with --save first, BEFORE editing the engine.`)
            await mongoose.disconnect()
            process.exit(2)
        }
        const before = JSON.parse(fs.readFileSync(file, 'utf8'))
        let total = 0
        for (const db of new Set([...Object.keys(before), ...Object.keys(payload)])) {
            const changes = diffFingerprints(before[db] || {}, payload[db] || {})
            total += changes.length
            if (!changes.length) { console.log(`── ${db}: no change (0 diffs)`); continue }
            console.log(`── ${db}: ${changes.length} CHANGED`)
            for (const c of (VERBOSE ? changes : changes.slice(0, 40))) {
                console.log(`   ${c.id} [${c.kind}] ${(c.fieldDiffs || []).join('; ')}`)
            }
            if (!VERBOSE && changes.length > 40) console.log(`   … and ${changes.length - 40} more (--verbose)`)
        }
        console.log('')
        console.log(total === 0
            ? 'REGRESSION CLEAN — every existing record computes identically.'
            : `REGRESSION: ${total} fingerprint change(s). Each one must be an INTENDED effect of the change.`)
        await mongoose.disconnect()
        process.exit(total === 0 ? 0 : 1)
    }

    await mongoose.disconnect()
}

run().catch(async (e) => {
    console.error(e)
    try { await mongoose.disconnect() } catch { /* already down */ }
    process.exit(1)
})
