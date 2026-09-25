/**
 * switchBasicToPercentOfTotal.js
 *
 * Prepares an org's existing Salary records so a Flat anchor component (typically Basic Pay)
 * can be retyped to `Percentage` / `% of Total Salary` WITHOUT changing anybody's pay.
 *
 * ── WHY THIS IS NEEDED ───────────────────────────────────────────────────────
 * Retyping the master alone breaks every existing record: the old rupee amount stays in
 * `salarySets[].value` and the engine reads it as a rate. That is what produced a ₹3.41 crore
 * HRA on the live Salary Revision preview. Two things have to be true FIRST:
 *
 *   1. the line's `value` must hold the RATE (50), not the rupees (75,000)
 *   2. the record must carry a `totalSalary` for the rate to be a percentage OF
 *
 * ── WHAT "TOTAL SALARY" HAS TO HOLD ──────────────────────────────────────────
 * The CTC, not the gross — and that is a measured fact about the data, not a preference.
 * On the live BiggPockets records, `2 x Basic` exceeds gross by exactly ₹1,800 on 62 of 76
 * employees: the employer PF. Basic is already exactly 50% of gross + employer statutory.
 * Employees who also carry employer ESI show the correspondingly larger gap.
 *
 * So `totalSalary` is set to the CTC computed by `computeSalaryCtc` — the SAME function the
 * Salary dialog uses, driven by the org's own StatutoryConfig, so this script cannot invent a
 * figure that disagrees with what the rest of the app would compute.
 *
 * Setting it to the GROSS instead would make Basic 50% of gross — which it currently is NOT
 * (it ranges 50%–54% across the org) — and would cut everybody's Basic, HRA and gross.
 *
 * ── THE GUARANTEE ────────────────────────────────────────────────────────────
 * Every record is simulated BEFORE it is written: the anchor is priced as if the master were
 * already `Percentage / % of Total Salary` at the given rate, and the record is written only
 * if the anchor's amount AND the record's gross both come back unchanged to within ₹1.
 * Anything that does not reconcile is reported and left alone. Nobody's pay moves.
 *
 * ── ORDER OF OPERATIONS ──────────────────────────────────────────────────────
 *   1. node scripts/switchBasicToPercentOfTotal.js --org "<org name or id>"      # dry run
 *   2. node scripts/switchBasicToPercentOfTotal.js --org "<...>" --apply
 *   3. ONLY THEN, in Salary Sets, set the component to Percentage / % of Total Salary / 50.
 *
 * Doing step 3 first is what breaks the previews. The dry run tells you how many records
 * would be left behind — if that number is not 0, fix those before step 3 or they will price
 * at ₹0.
 *
 * Options:
 *   --org <name|id>     REQUIRED. The org and its direct children.
 *   --component <name>  Anchor component name (default "Basic Pay").
 *   --rate <n>          The percentage it should become (default 50).
 *   --apply             Write. Omit for a dry run.
 *   --verbose           List every record, not just the first 15 problems.
 *   --preserve-pay      For records whose anchor is not the target % of their CTC, set Total
 *                       Salary to whatever reproduces today's amount instead of the CTC.
 */
import 'dotenv/config'
import mongoose from 'mongoose'
import { Salary } from '../models/Salary.model.js'
import { SalarySet } from '../models/SalarySet.model.js'
import { Organization } from '../models/Organization.model.js'
import { Employee } from '../models/Employee.model.js'
import { calculateSalaryStructure } from '../utils/salaryEngine.js'
import { computeSalaryCtc, employeeStatutoryFlags } from '../controllers/Salary.controller.js'

const args = process.argv.slice(2)
const argVal = (flag, dflt = null) => {
    const i = args.indexOf(flag)
    return i !== -1 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : dflt
}
const APPLY = args.includes('--apply')
const VERBOSE = args.includes('--verbose')
const PRESERVE_PAY = args.includes('--preserve-pay')
const ORG_ARG = argVal('--org')
const COMPONENT = argVal('--component', 'Basic Pay')
const RATE = Number(argVal('--rate', '50'))

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100
const inr = (n) => `₹${Math.round(Number(n) || 0).toLocaleString('en-IN')}`
const grossOf = (out) => r2((out.basicpay || 0) + (out.bonuses || 0))
const amountOfLine = (out, setId) => {
    for (const u of out.usedSets || []) if (String(u.set?._id || u.set) === String(setId)) return r2(u.amount)
    return 0
}

const main = async () => {
    if (!ORG_ARG) { console.error('\n--org is required (organisation name or id).\n'); process.exit(1) }
    if (!Number.isFinite(RATE) || RATE <= 0) { console.error('\n--rate must be a positive number.\n'); process.exit(1) }
    await mongoose.connect(process.env.MONGODB_URI)

    const orgs = await Organization.find({}).select('name parentOrganization').lean()
    const root = orgs.find(o => String(o._id) === ORG_ARG || o.name === ORG_ARG)
    if (!root) { console.error(`\nNo organisation matched "${ORG_ARG}".\n`); process.exit(1) }
    const orgIds = orgs
        .filter(o => String(o._id) === String(root._id) || String(o.parentOrganization) === String(root._id))
        .map(o => o._id)

    console.log(APPLY ? '\n*** APPLY MODE — records WILL be written ***' : '\n(dry run — nothing is written)')
    console.log(`Scope   : ${root.name} + direct children (${orgIds.length} org(s))`)
    console.log(`Anchor  : "${COMPONENT}" → Percentage / % of Total Salary @ ${RATE}%\n`)

    const sets = await SalarySet.find({}).lean()
    const byId = new Map(sets.map(s => [String(s._id), s]))
    const salaries = await Salary.find({ organizationID: { $in: orgIds } }).lean()

    // Resolved up front, in one query, so a reported problem names a PERSON. An id alone means
    // whoever reads the report has to go look each one up before they can act on it.
    const empDocs = await Employee.find({ _id: { $in: salaries.map(s => s.employee).filter(Boolean) } })
        .select('firstname lastname empCode').lean()
    const whoIs = new Map(empDocs.map(e => [String(e._id), `${e.firstname || ''} ${e.lastname || ''}`.trim() + (e.empCode ? ` (${e.empCode})` : '')]))
    const nameOf = (salary) => whoIs.get(String(salary.employee)) || String(salary._id)

    let ready = 0, alreadyOk = 0, skipped = 0
    const problems = []

    for (const salary of salaries) {
        const lines = salary.salarySets || []
        const anchorLine = lines.find(l => byId.get(String(l.set?._id || l.set))?.name === COMPONENT)
        if (!anchorLine) { skipped++; continue }
        const anchorId = String(anchorLine.set?._id || anchorLine.set)
        const anchorCfg = byId.get(anchorId)

        const configs = lines.map(l => byId.get(String(l.set?._id || l.set))).filter(Boolean)
        const plainLines = lines.map(l => ({ ...l, set: l.set?._id || l.set }))

        // BASELINE = the STORED amounts, deliberately not a re-price.
        //
        // Re-pricing assumes the master is currently configured correctly, and the whole reason
        // this script exists is that it may not be: if the component has ALREADY been retyped to
        // Percentage while the lines still hold rupees, the engine returns 13,320x the real
        // figure, and comparing against that "baseline" compares two kinds of wrong. The stored
        // amount is what the employee is actually paid, whatever the master says today.
        const beforeAnchor = r2(anchorLine.amount ?? anchorLine.value);
        const beforeGross = r2(lines.reduce((sum, l) => {
            const cfg = byId.get(String(l.set?._id || l.set))
            return cfg?.type === 'Earning' ? sum + Number(l.amount ?? l.value ?? 0) : sum
        }, 0))

        if (!beforeAnchor) {
            problems.push({ id: nameOf(salary), why: `"${COMPONENT}" has no stored amount` })
            continue
        }

        // Total Salary must hold the CTC — computed by the SAME helper the Salary dialog uses,
        // so this cannot disagree with what the app would show for the same components.
        const employee = await Employee.findById(salary.employee)
            .select('pfOptOut pfContributionBasis pfEmployerContributionBasis esiManualExempt tdsManualExempt taxRegimePreference').lean()
        // Fed the STORED lines for the same reason as the baseline above — computeSalaryCtc
        // reads `{set, amount}`, so the record's own figures drive the CTC, not a re-price.
        const flags = employee ? await employeeStatutoryFlags(employee) : null
        const ctc = await computeSalaryCtc(salary.organizationID, plainLines, flags)
        if (!ctc || !Number(ctc.ctcMonthly)) {
            problems.push({ id: nameOf(salary), why: 'CTC could not be computed (no statutory config?)' })
            continue
        }
        // Normally the CTC. But an employee whose Basic is not actually the target percentage of
        // their CTC (₹15,000 on a ₹22,000 package is 68%, not 50%) cannot satisfy both "keep the
        // pay" and "use the CTC" — one has to give. `--preserve-pay` gives up the second: Total
        // Salary becomes whatever makes the rule reproduce today's Basic exactly.
        //
        // The trade-off is real and worth stating: for those records Total Salary then sits
        // ABOVE the true CTC, so CTC reporting overstates them until somebody restructures the
        // package properly. That is still better than the alternative once the master has been
        // switched — left alone, the record does not merely disagree, it prices catastrophically
        // (one of these went to ₹2.4 crore on live data).
        const candidateTotals = [r2(ctc.ctcMonthly)]
        if (PRESERVE_PAY) candidateTotals.push(r2(beforeAnchor / (RATE / 100)))
        let newTotal = candidateTotals[0]

        // EVERY Percentage line gets a correct rate in the SAME pass, not just the anchor.
        //
        // Doing the anchor alone cannot work: repairing a dependent line (HRA) needs a correct
        // Basic to be a percentage OF, and making Basic correct needs the Total Salary this
        // script is only now computing. Attempted separately, each repair is verified against
        // the other's broken output and both are rejected. Derived here from the STORED amounts,
        // which are true regardless of what any master currently says.
        const storedAmount = new Map(lines.map(l => [String(l.set?._id || l.set), Number(l.amount ?? l.value ?? 0)]))
        const baseFor = (cfg) => {
            if (cfg.baseType === 'TotalSalary') return newTotal
            const bases = cfg.baseComponents || []
            if (bases.length) return bases.reduce((s, b) => s + (storedAmount.get(String(b)) || 0), 0)
            // The engine's fallback: every Flat earning the employee holds.
            return lines.reduce((s, l) => {
                const c = byId.get(String(l.set?._id || l.set))
                return (c?.type === 'Earning' && c?.calcType === 'Flat') ? s + (storedAmount.get(String(l.set?._id || l.set)) || 0) : s
            }, 0)
        }
        const newValues = new Map([[anchorId, RATE]])
        let underivable = null
        for (const l of lines) {
            const key = String(l.set?._id || l.set)
            if (key === anchorId) continue
            const cfg = byId.get(key)
            if (!cfg || cfg.calcType !== 'Percentage' || l.valueIsAmount || l.formulaOverride) continue
            const base = baseFor(cfg)
            if (!base) { underivable = cfg.name; break }
            newValues.set(key, r2(((storedAmount.get(key) || 0) / base) * 100))
        }
        if (underivable) {
            problems.push({ id: nameOf(salary), why: `"${underivable}" has no base to be a percentage of` })
            continue
        }

        const simConfigs = configs.map(c => String(c._id) === anchorId
            ? { ...c, calcType: 'Percentage', baseType: 'TotalSalary', defaultValue: RATE }
            : c)
        // Each candidate Total Salary is fully simulated; the first that reproduces both the
        // anchor and the gross wins. Verification is never relaxed to make a candidate fit.
        let simLines = null, afterAnchor = 0, afterGross = 0
        for (const cand of candidateTotals) {
            const trialLines = plainLines.map(l => newValues.has(String(l.set))
                ? { ...l, value: newValues.get(String(l.set)), valueIsAmount: false }
                : l)
            const trial = calculateSalaryStructure(trialLines, simConfigs, {
                attendanceFactor: 1, incentiveAmount: 0, totalSalary: cand,
            })
            const a = amountOfLine(trial, anchorId), g = grossOf(trial)
            simLines = trialLines; afterAnchor = a; afterGross = g; newTotal = cand
            if (Math.abs(a - beforeAnchor) < 1 && Math.abs(g - beforeGross) < 1) break
        }

        if (Math.abs(afterAnchor - beforeAnchor) >= 1 || Math.abs(afterGross - beforeGross) >= 1) {
            problems.push({
                id: nameOf(salary),
                why: `${COMPONENT} ${inr(beforeAnchor)}→${inr(afterAnchor)}, gross ${inr(beforeGross)}→${inr(afterGross)}  (Basic is ${((beforeAnchor / newTotal) * 100).toFixed(1)}% of the ₹${Math.round(newTotal).toLocaleString('en-IN')} CTC, not ${RATE}%)`,
            })
            continue
        }

        if (anchorCfg.calcType === 'Percentage' && Number(anchorLine.value) === RATE && r2(salary.totalSalary) === newTotal) {
            alreadyOk++
            continue
        }
        ready++
        if (VERBOSE) console.log(`   ${nameOf(salary).padEnd(30)} totalSalary → ${inr(newTotal)}   ${COMPONENT} value → ${RATE}   (pay unchanged at ${inr(beforeGross)})`)

        if (APPLY) {
            await Salary.updateOne({ _id: salary._id }, { $set: { salarySets: simLines, totalSalary: newTotal } })
        }
    }

    console.log(`\n── Result ─────────────────────────────────────────────`)
    console.log(`   records in scope                 : ${salaries.length}`)
    console.log(`   ${APPLY ? 'PREPARED' : 'would prepare'}${APPLY ? '                        ' : '                   '} : ${ready}`)
    console.log(`   already prepared                 : ${alreadyOk}`)
    console.log(`   no "${COMPONENT}" line            : ${skipped}`)
    console.log(`   PROBLEMS (left untouched)        : ${problems.length}`)
    if (problems.length) {
        console.log(`\n   These would change pay or could not be verified — nothing was written:`)
        for (const p of problems.slice(0, VERBOSE ? 9999 : 20)) console.log(`      ${String(p.id).padEnd(30)} ${p.why}`)
        if (!VERBOSE && problems.length > 20) console.log(`      … and ${problems.length - 20} more (--verbose)`)
        console.log(`\n   ⚠ If you retype the master while these exist, they will price at ₹0 or wrongly.`)
    }
    console.log(`\n${APPLY
        ? `APPLIED — ${ready} record(s) prepared. NOW set "${COMPONENT}" to Percentage / % of Total Salary / ${RATE}% in Salary Sets.`
        : `DRY RUN — ${ready} record(s) would be prepared. Re-run with --apply once the list looks right.`}\n`)
    await mongoose.disconnect()
    process.exit(0)
}

main().catch(e => { console.error(e); process.exit(1) })
