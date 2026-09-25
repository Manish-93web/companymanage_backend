/**
 * repairPercentageComponentRates.js
 *
 * Restores the RATE on Percentage salary lines whose stored `value` no longer describes the
 * amount they are actually paid.
 *
 * ── THE PROBLEM ──────────────────────────────────────────────────────────────
 * A component that used to be `calcType: 'Flat'` and was later retyped to 'Percentage' leaves
 * every existing Salary record holding the OLD meaning in `salarySets[].value`:
 *
 *     HRA   calcType=Percentage   value=0       amount=37500     <- rate lost entirely
 *     HRA   calcType=Percentage   value=37500   amount=37500     <- rupees sitting in a rate
 *
 * The engine reads `value` as a percentage either way, so the first pays ₹0 and the second
 * pays 37500% of its base. On the live database this produced a ₹3.41 crore HRA on the Salary
 * Revision preview for a ₹1.48 lakh employee.
 *
 * `migrateLegacyPercentageValues.js` handles the SECOND shape only, and only when forcing the
 * whole record to rupees reproduces its stored gross. It deliberately refuses records where
 * that does not hold — which is every record that ALSO has a zero-valued line, because zeroing
 * that line cannot reproduce the gross. Those two defects occur together, so the existing
 * migration skipped all of them. This script is the other half.
 *
 * ── THE ORACLE ───────────────────────────────────────────────────────────────
 * No name matching ("is this HRA?"), no assumption about which component is the base, and no
 * blanket rate. The ENGINE decides, per line:
 *
 *   1. Price the record exactly as monthly payroll does. Reproduces the stored gross? → the
 *      record is already consistent. Skip it, whatever its values look like.
 *   2. For each Earning Percentage line, price the structure with THAT line's value set to
 *      100. Whatever the engine then reports for it IS its base. rate = amount / base * 100.
 *      A base of 0 means the line has nothing to be a percentage of — report, do not guess.
 *   3. Re-price the whole record with every derived rate applied. Reproduces the stored gross
 *      to within ₹1? → write. Otherwise → report and touch nothing.
 *
 * Because each rate is derived FROM the amount the record already stores, a repaired record
 * pays exactly what it pays today. Nobody's salary moves; the rate simply becomes expressible
 * again, so future revisions and previews compute from it instead of exploding.
 *
 * Derived rates are reported per record. A rate that is not the org's usual one (a 100.5% or a
 * 6.5% HRA among a company of 50%s) is a real anomaly in that record, not something this
 * script invented — it is surfaced in the summary so somebody can look.
 *
 * Idempotent — a repaired record passes step 1 on the next run and is skipped.
 *
 * Usage:
 *   node scripts/repairPercentageComponentRates.js                 # DRY RUN, shared DB
 *   node scripts/repairPercentageComponentRates.js --apply
 *   node scripts/repairPercentageComponentRates.js --apply --all-tenants
 *   node scripts/repairPercentageComponentRates.js --verbose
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
const VERBOSE = args.includes('--verbose')

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100
const grossOf = (out) => r2((out.basicpay || 0) + (out.bonuses || 0))
const inr = (n) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`

/** Price a record the way monthly payroll does, optionally with some line values replaced. */
const price = (salary, configs, valueOverrides = null) => {
    const lines = (salary.salarySets || []).map(l => {
        const key = String(l.set?._id || l.set)
        const plain = { ...l, set: l.set?._id || l.set }
        if (valueOverrides && Object.prototype.hasOwnProperty.call(valueOverrides, key)) {
            plain.value = valueOverrides[key]
        }
        return plain
    })
    return calculateSalaryStructure(lines, configs, {
        attendanceFactor: 1,
        incentiveAmount: 0,
        totalSalary: salary.totalSalary,
    })
}

const amountOfLine = (out, setId) => {
    for (const u of out.usedSets || []) {
        if (String(u.set?._id || u.set) === String(setId)) return Number(u.amount) || 0
    }
    return 0
}

const repairOneDb = async (label) => {
    const salaries = await Salary.find({}).lean()
    const sets = await SalarySet.find({}).lean()
    const byId = new Map(sets.map(s => [String(s._id), s]))

    let consistent = 0, repaired = 0, unresolved = 0, noPercentage = 0
    const rateHistogram = new Map()
    const unresolvedRows = []
    const repairedRows = []

    for (const salary of salaries) {
        const lines = salary.salarySets || []
        if (!lines.length) continue
        const configs = lines.map(l => byId.get(String(l.set?._id || l.set))).filter(Boolean)
        if (!configs.length) continue

        const storedGross = r2(salary.netpay)

        // 1. Already consistent?
        if (Math.abs(grossOf(price(salary, configs)) - storedGross) < 1) { consistent++; continue }

        // 2. Derive a rate for every Earning Percentage line, using the engine as the oracle.
        const pctLines = lines.filter(l => {
            const c = byId.get(String(l.set?._id || l.set))
            return c && c.type === 'Earning' && c.calcType === 'Percentage' && !l.valueIsAmount && !l.formulaOverride
        })
        if (!pctLines.length) { noPercentage++; continue }

        const overrides = {}
        let underivable = null
        for (const l of pctLines) {
            const key = String(l.set?._id || l.set)
            // Price with this line at 100% — whatever comes back IS its base.
            const probe = price(salary, configs, { ...overrides, [key]: 100 })
            const base = amountOfLine(probe, key)
            const storedAmount = Number(l.amount) || 0
            if (!base) { underivable = byId.get(key)?.name || key; break }
            overrides[key] = r2((storedAmount / base) * 100)
        }
        if (underivable) {
            unresolved++
            unresolvedRows.push({ id: String(salary._id), why: `"${underivable}" has no base to be a percentage of` })
            continue
        }

        // 3. Does the whole record reproduce its stored gross with those rates applied?
        const after = price(salary, configs, overrides)
        if (Math.abs(grossOf(after) - storedGross) >= 1) {
            unresolved++
            unresolvedRows.push({
                id: String(salary._id),
                why: `derived rates give ${inr(grossOf(after))}, record stores ${inr(storedGross)}`,
            })
            continue
        }

        repaired++
        for (const [key, rate] of Object.entries(overrides)) {
            const nm = byId.get(key)?.name || key
            const bucket = `${nm} @ ${rate}%`
            rateHistogram.set(bucket, (rateHistogram.get(bucket) || 0) + 1)
        }
        repairedRows.push({
            id: String(salary._id),
            gross: storedGross,
            changes: Object.entries(overrides).map(([k, v]) => `${byId.get(k)?.name || k}: ${lines.find(l => String(l.set?._id || l.set) === k)?.value} → ${v}`),
        })

        if (APPLY) {
            const next = lines.map(l => {
                const key = String(l.set?._id || l.set)
                return Object.prototype.hasOwnProperty.call(overrides, key)
                    ? { ...l, set: l.set?._id || l.set, value: overrides[key] }
                    : { ...l, set: l.set?._id || l.set }
            })
            // `$set` on the array only — a full save() would revalidate the whole document.
            await Salary.updateOne({ _id: salary._id }, { $set: { salarySets: next } })
        }
    }

    console.log(`\n── ${label} ─────────────────────────────────────────────`)
    console.log(`   records scanned                  : ${salaries.length}`)
    console.log(`   already consistent               : ${consistent}`)
    console.log(`   ${APPLY ? 'REPAIRED' : 'would repair'}${APPLY ? '                         ' : '                      '}: ${repaired}`)
    console.log(`   unresolved (untouched, listed)   : ${unresolved}`)
    console.log(`   no Percentage earning to repair  : ${noPercentage}`)

    if (rateHistogram.size) {
        console.log(`\n   Derived rates — an outlier here is an anomaly in that RECORD, not an invention:`)
        for (const [bucket, n] of [...rateHistogram.entries()].sort((a, b) => b[1] - a[1])) {
            console.log(`      ${String(n).padStart(4)} x  ${bucket}`)
        }
    }
    if (unresolvedRows.length) {
        console.log(`\n   Unresolved — a question for a human, nothing was written:`)
        for (const u of unresolvedRows.slice(0, VERBOSE ? 9999 : 15)) console.log(`      ${u.id}  ${u.why}`)
        if (!VERBOSE && unresolvedRows.length > 15) console.log(`      … and ${unresolvedRows.length - 15} more (--verbose)`)
    }
    if (VERBOSE && repairedRows.length) {
        console.log(`\n   Per-record changes:`)
        for (const r of repairedRows) console.log(`      ${r.id}  gross ${inr(r.gross)}  |  ${r.changes.join('  |  ')}`)
    }
    return { repaired, unresolved }
}

const main = async () => {
    await mongoose.connect(process.env.MONGODB_URI)
    console.log(APPLY ? '\n*** APPLY MODE — records WILL be written ***' : '\n(dry run — nothing is written)')

    let total = { repaired: 0, unresolved: 0 }
    const add = (r) => { total.repaired += r.repaired; total.unresolved += r.unresolved }

    add(await repairOneDb(mongoose.connection.name))

    if (ALL_TENANTS) {
        const tenants = await TenantRegistry.find({}).lean()
        for (const t of tenants) {
            if (!t.dbName || t.dbName === mongoose.connection.name) continue
            const conn = await getTenantConnByDbName(t.dbName)
            await runWithTenant({ conn, dbName: t.dbName }, async () => { add(await repairOneDb(t.dbName)) })
        }
    }

    console.log(`\n${APPLY ? 'APPLIED' : 'DRY RUN'} — ${total.repaired} record(s) ${APPLY ? 'repaired' : 'would be repaired'}, ${total.unresolved} unresolved.`)
    if (!APPLY && total.repaired) console.log('Re-run with --apply once the list above looks right.\n')
    await mongoose.disconnect()
    process.exit(0)
}

main().catch(e => { console.error(e); process.exit(1) })
