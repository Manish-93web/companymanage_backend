/**
 * verifySalaryTotalBasis.js — guards the "% of Total Salary" salary structure feature and,
 * more importantly, guards the things it could quietly break on the way past.
 *
 * Runs with NO database and NO server. Two halves:
 *   1. The engine's branch order, exercised directly with hand-built components. This is
 *      arithmetic, so it can be asserted exactly.
 *   2. A static read of the files that have to agree with each other — every engine call site,
 *      every projection, every snapshot. A field that reaches the schema and the writer but
 *      not the reader produces an empty box, never an exception, which is why these are checks
 *      and not something anyone would notice in testing.
 *
 * Usage: npm run verify:salary-basis
 */
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { calculateSalaryStructure } from '../utils/salaryEngine.js'
import { SALARY_SET_BASE_TYPES, ALL_ENUMS } from '../config/enums.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

let failures = 0
let checks = 0
const ok = (label) => { checks++; console.log(`  OK   ${label}`) }
const fail = (label, detail) => {
    checks++; failures++
    console.error(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`)
}
const assert = (cond, label, detail) => (cond ? ok(label) : fail(label, detail))
const near = (a, b, tol = 0.01) => Math.abs(a - b) <= tol
const assertNear = (actual, expected, label) =>
    assert(near(actual, expected), label, `expected ${expected}, got ${actual}`)

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
/**
 * Source with comments stripped.
 *
 * These files DOCUMENT the bugs they fix at length — salaryEngine.js explains in prose why a
 * '% of Total Salary' component must sit ahead of the legacy flags, and Salary.model.js spells
 * out the 25x mispricing. A naive substring search hits the explanation and passes on the
 * strength of a comment. Phase 1 audit #9 and Phase 2 audit #8 were both exactly this.
 */
const readCode = (rel) => read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')

// The engine narrates every calculation to stdout; 20 test structures make the report
// unreadable. Restored before the static half so a real error still surfaces.
const _log = console.log
const silence = () => { console.log = () => {} }
const unsilence = () => { console.log = _log }

// ── Component builders ───────────────────────────────────────────────────────
let seq = 0
const id = () => `00000000000000000000000${(++seq).toString(16)}`.slice(-24)
const comp = (over = {}) => ({
    _id: id(), name: `C${seq}`, type: 'Earning', calcType: 'Flat',
    baseType: 'Components', baseComponents: [], formulaConfig: {}, ...over,
})
const run = (lines, configs, options = {}) => {
    silence()
    try { return calculateSalaryStructure(lines, configs, options) } finally { unsilence() }
}
const amountOf = (out, config) =>
    (out.usedSets.find(u => String(u.set) === String(config._id)) || {}).amount

console.log('\n── 1. "% of Total Salary" resolves against the entered total ──')
{
    const basic = comp({ name: 'Basic', calcType: 'Percentage', baseType: 'TotalSalary' })
    const out = run([{ set: basic._id, value: 40 }], [basic], { totalSalary: 50000 })
    assertNear(amountOf(out, basic), 20000, '40% of a 50,000 total is 20,000')
    assertNear(out.bonuses, 20000, 'it lands in bonuses (non-Flat earnings), not basicpay')
}
{
    // The exact case the client described: total entered, several components as percentages.
    const b = comp({ calcType: 'Percentage', baseType: 'TotalSalary' })
    const h = comp({ calcType: 'Percentage', baseType: 'TotalSalary' })
    const c = comp({ calcType: 'Percentage', baseType: 'TotalSalary' })
    const out = run(
        [{ set: b._id, value: 50 }, { set: h._id, value: 30 }, { set: c._id, value: 20 }],
        [b, h, c], { totalSalary: 60000 },
    )
    assertNear(out.bonuses, 60000, 'percentages summing to 100% allocate the total exactly')
    assertNear(amountOf(out, h), 18000, 'each component gets its own share')
}
{
    const p = comp({ calcType: 'Percentage', baseType: 'TotalSalary' })
    const out = run([{ set: p._id, value: 40 }], [p], { totalSalary: 50000, attendanceFactor: 0.5 })
    assertNear(amountOf(out, p), 10000,
        'a % of Total component is PRORATED by attendance like every other component')
}
{
    // Why every call site has to pass totalSalary. Asserted so the behaviour is deliberate
    // and documented rather than discovered on a payslip.
    const p = comp({ calcType: 'Percentage', baseType: 'TotalSalary' })
    const out = run([{ set: p._id, value: 40 }], [p], {})
    assertNear(amountOf(out, p), 0, 'with no totalSalary supplied it resolves to 0 (silent by nature)')
}

console.log('\n── 2. Default components are untouched (the regression surface) ──')
{
    const basic = comp({ name: 'Basic', calcType: 'Flat' })
    const hra = comp({ name: 'HRA', calcType: 'Percentage' })   // baseType defaults to Components
    const out = run(
        [{ set: basic._id, value: 30000 }, { set: hra._id, value: 40 }],
        [basic, hra], { totalSalary: 99999 },
    )
    assertNear(amountOf(out, hra), 12000,
        'a %-of-Components component ignores totalSalary entirely (40% of the 30,000 base)')
    assertNear(out.basicpay, 30000, 'Flat components are unaffected')
}
{
    const basic = comp({ calcType: 'Flat' })
    const hra = comp({ calcType: 'Percentage', baseType: undefined })
    const out = run([{ set: basic._id, value: 10000 }, { set: hra._id, value: 50 }], [basic, hra], {})
    assertNear(amountOf(out, hra), 5000,
        'a master with NO baseType at all (every pre-existing row) behaves as Components')
}

console.log('\n── 3. valueIsAmount — the legacy pre-multiplied rows ──')
{
    const basic = comp({ calcType: 'Flat' })
    const hra = comp({ calcType: 'Percentage' })
    const lines = [{ set: basic._id, value: 5000 }, { set: hra._id, value: 2500, valueIsAmount: true }]
    const out = run(lines, [basic, hra], {})
    assertNear(amountOf(out, hra), 2500,
        'a stamped line is read as rupees, not as 2500% of the base')
    // Without the flag this is the live 25x bug the migration exists to end.
    const unstamped = run([{ set: basic._id, value: 5000 }, { set: hra._id, value: 2500 }], [basic, hra], {})
    assert(amountOf(unstamped, hra) === 125000,
        'and an UNSTAMPED legacy line still mis-prices — proving the flag is what fixes it',
        `got ${amountOf(unstamped, hra)}`)
}
{
    const hra = comp({ calcType: 'Percentage', baseType: 'TotalSalary' })
    const out = run([{ set: hra._id, value: 2500, valueIsAmount: true }], [hra], { totalSalary: 50000 })
    assertNear(amountOf(out, hra), 2500,
        'per-line evidence beats master config: valueIsAmount wins over baseType TotalSalary')
}
{
    // 2026-08-19: this assertion was checking the OPPOSITE of current, correct, documented
    // behavior — flagged by a full backend audit and confirmed against the engine's own inline
    // comment (utils/salaryEngine.js, the valueIsAmountSetIds branch) and
    // Docs/SALARY_CALCULATION_HOW_IT_WORKS.md §14. "entered as rupees" and "exempt from
    // attendance" are different questions; conflating them was the real bug — an unprorated
    // valueIsAmount line paid the FULL contracted amount through a fully-absent month whenever
    // the org's LWP basis is 'Full Pay' (the default, which has no separate LOP line and
    // relies entirely on component-level proration). The engine comment cites the live-data
    // confirmation: attendanceFactor 1.0 and 0.13 (27 LOP days of 31) produced the IDENTICAL
    // amount before that fix. This test asserted the pre-fix number and was never updated —
    // silently guarding the bug's presence, not its absence, since whenever the fix landed.
    const hra = comp({ calcType: 'Percentage' })
    const out = run([{ set: hra._id, value: 2000, valueIsAmount: true }], [hra], { attendanceFactor: 0.5 })
    assertNear(amountOf(out, hra), 1000,
        'a stamped line IS prorated by attendance — "entered as rupees" is not "exempt from LOP"',
        'an unprorated valueIsAmount line paid full salary through total absence under Full-Pay LWP basis; see the branch comment in salaryEngine.js')
}

console.log('\n── 4. formulaOverride now covers Percentage, and outranks everything ──')
{
    const basic = comp({ calcType: 'Flat' })
    const hra = comp({ calcType: 'Percentage', baseType: 'TotalSalary' })
    const out = run(
        [{ set: basic._id, value: 10000 }, { set: hra._id, value: 18000, formulaOverride: true }],
        [basic, hra], { totalSalary: 50000 },
    )
    assertNear(amountOf(out, hra), 18000,
        'an override on a % of Total component forces the entered rupee figure')
}
{
    const hra = comp({ calcType: 'Percentage', baseType: 'TotalSalary' })
    const out = run([{ set: hra._id, value: 18000, formulaOverride: true }], [hra],
        { totalSalary: 50000, attendanceFactor: 0.5 })
    assertNear(amountOf(out, hra), 9000, 'an overridden amount is still prorated by attendance')
}
{
    const f = comp({ calcType: 'Formula', formulaConfig: { percentage: 50 } })
    const basic = comp({ calcType: 'Flat' })
    const out = run(
        [{ set: basic._id, value: 20000 }, { set: f._id, value: 0, formulaOverride: true }],
        [basic, f], {},
    )
    assertNear(amountOf(out, f), 0,
        'the original Formula override still works — forcing a component to exactly 0')
}
{
    const d = comp({ type: 'Deduction', calcType: 'Formula', formulaConfig: { percentage: 12 } })
    const basic = comp({ calcType: 'Flat' })
    const out = run(
        [{ set: basic._id, value: 20000 }, { set: d._id, value: 500, formulaOverride: true }],
        [basic, d], {},
    )
    assertNear(amountOf(out, d), 500,
        'overrides apply to DEDUCTIONS too — an override that silently only worked on earnings ' +
        'is the asymmetry this codebase keeps getting bitten by')
}

console.log('\n── 5. The flags survive more than one calculation ──')
{
    // Salary.salarySets is written FROM usedSets, and the next load reads the flags back out of
    // THAT array. A flag the engine forgets to re-emit survives exactly one calculation and
    // then silently reverts — an override that reverts to its formula, or a legacy rupee value
    // that turns back into a percentage.
    const basic = comp({ calcType: 'Flat' })
    const pct = comp({ calcType: 'Percentage', baseType: 'TotalSalary' })
    const legacy = comp({ calcType: 'Percentage' })
    const ded = comp({ type: 'Deduction', calcType: 'Percentage' })

    const lines = [
        { set: basic._id, value: 10000 },
        { set: pct._id, value: 12000, formulaOverride: true },
        { set: legacy._id, value: 3000, valueIsAmount: true },
        { set: ded._id, value: 1000, valueIsAmount: true },
    ]
    const configs = [basic, pct, legacy, ded]
    const first = run(lines, configs, { totalSalary: 50000 })

    const emitted = (cfg) => first.usedSets.find(u => String(u.set) === String(cfg._id))
    assert(emitted(pct)?.formulaOverride === true, 'formulaOverride is re-emitted onto usedSets')
    assert(emitted(legacy)?.valueIsAmount === true, 'valueIsAmount is re-emitted onto an EARNING line')
    assert(emitted(ded)?.valueIsAmount === true, 'valueIsAmount is re-emitted onto a DEDUCTION line')

    // Feed the output straight back in, exactly as a save-then-recalculate does.
    const second = run(first.usedSets, configs, { totalSalary: 50000 })
    assertNear(second.basicpay + second.bonuses, first.basicpay + first.bonuses,
        'recalculating from the saved output reproduces the same gross (no silent revert)')
    assertNear(second.deductions, first.deductions, 'and the same deductions')
}

console.log('\n── 5b. Evaluation order cannot change the answer ──')
{
    // The engine walks configDocs in the order the CALLER hands them over, and the controllers
    // get that from `SalarySet.find({_id:{$in:ids}})` — Mongo's order, not the record's. So a
    // Formula reading a '% of Total' component's amount was a coin flip: one way it saw 50,000,
    // the other it saw an unevaluated 0 and priced itself at zero.
    const basic = comp({ name: 'Basic', calcType: 'Percentage', baseType: 'TotalSalary' })
    const hra = comp({ name: 'HRA', calcType: 'Formula', formulaConfig: { percentage: 50 }, baseComponents: [basic._id] })
    const lines = [{ set: basic._id, value: 50 }, { set: hra._id, value: 0 }]

    const fwd = run(lines, [basic, hra], { totalSalary: 100000 })
    const rev = run(lines, [hra, basic], { totalSalary: 100000 })
    assertNear(amountOf(fwd, hra), 25000, 'a Formula on a % of Total component resolves it (configs in order)')
    assert(amountOf(fwd, hra) === amountOf(rev, hra),
        'and resolves it identically with the configs REVERSED',
        `forward ${amountOf(fwd, hra)} vs reversed ${amountOf(rev, hra)} — evaluation order is leaking into the amount`)
}
{
    // The flags answer different questions and a line can truthfully carry both. Emitting only
    // the override dropped valueIsAmount, so turning the override back off left a bare rupee
    // figure on a Percentage component.
    const basic = comp({ calcType: 'Flat' })
    const legacy = comp({ calcType: 'Percentage' })
    const out = run(
        [{ set: basic._id, value: 5000 }, { set: legacy._id, value: 2500, valueIsAmount: true, formulaOverride: true }],
        [basic, legacy], {})
    const line = out.usedSets.find(u => String(u.set) === String(legacy._id))
    assert(line?.formulaOverride === true && line?.valueIsAmount === true,
        'formulaOverride and valueIsAmount are emitted INDEPENDENTLY, not as an either/or',
        'dropping valueIsAmount here brings the 25x mispricing back the moment an override is removed')
}

console.log('\n── 6. A master saying "% of Total" outranks the call-wide legacy flags ──')
{
    // These flags mean "the caller already resolved this to rupees". No caller that predates
    // baseType could have produced a TotalSalary component, so the master always wins — which
    // is what lets HandleUpdateSalary keep passing treatAllAsAbsolute unchanged.
    const pct = comp({ calcType: 'Percentage', baseType: 'TotalSalary' })
    const a = run([{ set: pct._id, value: 40 }], [pct], { totalSalary: 50000, treatAllAsAbsolute: true })
    assertNear(amountOf(a, pct), 20000, 'treatAllAsAbsolute does not hijack a % of Total component')
    const b = run([{ set: pct._id, value: 40 }], [pct], { totalSalary: 50000, totalSalaryLegacy: 50000 })
    assertNear(amountOf(b, pct), 20000, 'totalSalaryLegacy does not hijack it either')
}
{
    const pct = comp({ calcType: 'Percentage' })
    const out = run([{ set: pct._id, value: 7000 }], [pct], { treatAllAsAbsolute: true })
    assertNear(amountOf(out, pct), 7000, 'treatAllAsAbsolute still works for ordinary components (bulk import)')
}

console.log('\n── 7. Percentage DEDUCTIONS ──')
{
    const pt = comp({ type: 'Deduction', calcType: 'Percentage', baseType: 'TotalSalary' })
    const out = run([{ set: pt._id, value: 1 }], [pt], { totalSalary: 50000 })
    assertNear(amountOf(out, pt), 500, 'a deduction can be a % of Total Salary too')
    assertNear(out.deductions, 500, 'and it lands in the deduction total')
}
{
    // Deliberate asymmetry with the earnings pass. The browser hack only pre-multiplied
    // EARNINGS, so live records hold genuine percentages on their Percentage deductions (an
    // ESI line at 0.75%). Honouring treatAllAsAbsolute here would read 0.75 as ₹0.75 and zero
    // out the deduction on every one of them.
    const basic = comp({ calcType: 'Flat' })
    const esi = comp({ type: 'Deduction', calcType: 'Percentage' })
    const out = run(
        [{ set: basic._id, value: 20000 }, { set: esi._id, value: 0.75 }],
        [basic, esi], { treatAllAsAbsolute: true },
    )
    assertNear(amountOf(out, esi), 150,
        'treatAllAsAbsolute is deliberately NOT honoured for Percentage deductions')
}

console.log('\n── 8. Every engine call site passes totalSalary ──')
{
    // A '% of Total Salary' component priced without the total resolves to 0 and drops off the
    // payslip with no error. There is no way to notice this from the code at the call site,
    // so it is counted here instead.
    const engine = readCode('utils/salaryEngine.js')
    const internal = engine.match(/calculateSalaryStructure\(\s*\n?\s*latestSalary\.salarySets[\s\S]{0,220}?\)\s*;/g) || []
    assert(internal.length === 3,
        'salaryEngine.js still has its 3 internal calls (contracted / main / waiver-restored)',
        `found ${internal.length} — a new one must pass totalSalary too`)
    const missing = internal.filter(c => !/totalSalary:\s*latestSalary\.totalSalary/.test(c))
    assert(missing.length === 0, 'all 3 pass totalSalary: latestSalary.totalSalary',
        `${missing.length} do not`)

    const arrear = readCode('utils/arrearTrigger.js')
    assert(/calculateSalaryStructure\([\s\S]{0,400}?totalSalary:\s*latestSalary\.totalSalary/.test(arrear),
        'utils/arrearTrigger.js passes totalSalary')

    const ctrl = readCode('controllers/Salary.controller.js')
    const ctrlCalls = ctrl.match(/calculateSalaryStructure\([\s\S]{0,320}?\)\s*;?/g) || []
    assert(ctrlCalls.length === 5,
        'Salary.controller.js has 5 engine calls (create / update / ctc-preview / preview-breakup / bulk-onboard quick-assign)',
        `found ${ctrlCalls.length} — ctc-preview is easy to forget: it is the one that made this check fail`)
    assert(ctrlCalls.every(c => /totalSalary/.test(c)),
        'every Salary.controller.js engine call passes a total')
    assert(!/totalSalaryLegacy/.test(ctrl),
        'the controller no longer sends totalSalaryLegacy',
        'the dialog now posts raw percentages — reading them as rupees saves an HRA of "40" as ₹40')
}

console.log('\n── 9. totalSalary is persisted, not overwritten ──')
{
    const ctrl = readCode('controllers/Salary.controller.js')
    assert(!/totalSalary:\s*computedBasicPay\s*\+\s*bonuses/.test(ctrl),
        'HandleUpdateSalary no longer overwrites totalSalary with the computed gross',
        'the figure HR typed used to survive only until the first edit')
    assert(/req\.body\.totalSalary[\s\S]{0,200}existingSalary\.totalSalary/.test(ctrl),
        'an update with no totalSalary in the body keeps the stored one rather than zeroing it')
}

console.log('\n── 10. Salary revisions carry the basis with the structure ──')
{
    const model = read('models/SalaryRevision.model.js')
    for (const f of ['oldTotalSalary', 'newTotalSalary']) {
        assert(new RegExp(`${f}:\\s*\\{\\s*type:\\s*Number`).test(model), `SalaryRevision stores ${f}`)
    }
    // A snapshot missing the per-line flags reverts to a structure that looks identical
    // field-for-field and prices differently.
    const snapshotBlocks = model.match(/(old|new)SalarySets:\s*\[\{[\s\S]*?\}\]/g) || []
    assert(snapshotBlocks.length === 2, 'both snapshot arrays are present')
    assert(snapshotBlocks.every(b => /formulaOverride/.test(b) && /valueIsAmount/.test(b)),
        'both snapshot arrays carry formulaOverride AND valueIsAmount')

    // 2026-08-19: copySalaryLine / normalizeRevisionLines / the per-write totalSalary literal
    // all used to live INLINE in this one controller — this section originally asserted that
    // exact shape. A same-day refactor (Bulk Salary Revision + the appraisal-increment fix)
    // extracted them into services/SalaryRevisionCore.service.js so the single dialog, Bulk
    // Revision, and appraisal-approval price a raise identically instead of three ways. The
    // checks below assert the CURRENT shape — same intent, updated location — and the fuller
    // behavioral suite (arithmetic, not regex) lives in scripts/verifySalaryRevision.js.
    const rev = readCode('controllers/SalaryRevision.controller.js')
    const core = readCode('services/SalaryRevisionCore.service.js')

    assert(/export const copySalaryLine\s*=/.test(core), 'a single copySalaryLine helper exists (services/SalaryRevisionCore.service.js)')
    assert(/^\s*copySalaryLine,/m.test(rev), 'and the controller imports it rather than redefining it')
    // Assert the INTENT — no hand-rolled line copy survives in the CONTROLLER — rather than
    // counting call sites. copySalaryLine's own literal now lives in the service; a literal
    // reappearing in the controller is how a flag gets dropped in one write path of several.
    const lineLiterals = (rev.match(/set:\s*s\.set,\s*\n?\s*value:/g) || []).length
    assert(lineLiterals === 0,
        'no hand-rolled salary-line literal in the controller — copySalaryLine is the only builder',
        `found ${lineLiterals}; expected 0 (the builder itself now lives in the service)`)
    assert(/oldSalarySets\s*=\s*\(currentSalary\.salarySets\s*\|\|\s*\[\]\)\.map\(copySalaryLine\)/.test(rev),
        'the pre-revision snapshot copies through the helper')
    assert(!/totalSalary:\s*0\s*,/.test(rev),
        'approve / edit / revert no longer hard-write totalSalary: 0',
        'zeroing it resolves every % of Total component to ₹0 on the next payroll run')
    // Consolidated into ONE writer (writeSalaryFromRevision) computing `total` via a ternary
    // and writing it once — called from every mutation site instead of each repeating the
    // write. Assert the call sites, not a repeated literal: approve, bulk-approve (new),
    // edit-resync, and revert.
    assert(/const total\s*=\s*revert\s*\?\s*rev\.oldTotalSalary\s*:\s*rev\.newTotalSalary/.test(rev),
        'the shared Salary-writer resolves the revision\'s own total (old on revert, new otherwise)')
    const writerCallSites = (rev.match(/(?<!const\s)writeSalaryFromRevision\(/g) || []).length
    assert(writerCallSites === 4,
        'all four mutation sites (approve, bulk-approve, edit-resync, revert) go through the ONE shared writer',
        `found ${writerCallSites} call sites, expected 4`)

    const calc = readCode('controllers/SalaryCalculation.controller.js')
    assert((calc.match(/latestSalary\.totalSalary\s*=\s*_(bulk)?[Pp]reHikeRevision\.oldTotalSalary/g) || []).length === 2,
        'both pre-hike guards (single + bulk) restore the OLD total alongside the old structure',
        'otherwise last month\'s structure is priced at this month\'s total')

    // The revision dialog is a rupee grid — it posts amounts as `value` for Percentage
    // components too. Unmarked, approving that revision writes a Percentage line holding
    // rupees onto the live Salary record: a fresh instance of the exact defect the migration
    // repairs on historic data, produced by every single salary revision.
    assert(/export const resolveRevisionLines\s*=/.test(core), 'submitted revision lines are normalized before they are stored (resolveRevisionLines)')
    assert(/^\s*resolveRevisionLines,/m.test(rev), 'and the controller imports it rather than redefining it')
    assert((rev.match(/resolveRevisionLines\(newSalarySets,/g) || []).length === 2,
        'both the request and the edit path normalize (each starts from newSalarySets)',
        'normalizing one of two leaves the other producing mis-priced structures')
    assert(/valueIsAmount\s*=\s*cfg\?\.calcType === 'Percentage'/.test(core),
        'and a Percentage line coming out of that grid is stamped valueIsAmount')
}

console.log('\n── 11. baseType survives the read projections ──')
{
    // Every display read uses an explicit select allow-list, so a field added to the schema is
    // returned by nothing until it is named there too. baseType decides whether the Update
    // dialog labels an input "%" or "₹".
    const meta = read('utils/salaryListMeta.js')
    assert(/export const SALARY_LINE_DISPLAY_FIELDS\s*=/.test(meta),
        'one shared SALARY_LINE_DISPLAY_FIELDS constant exists')
    assert(/SALARY_LINE_DISPLAY_FIELDS\s*=\s*'[^']*\bbaseType\b/.test(meta),
        'it includes baseType')

    const salaryCtrl = readCode('controllers/Salary.controller.js')
    const adminCtrl = readCode('controllers/Admin.controller.js')
    assert((salaryCtrl.match(/select:\s*SALARY_LINE_DISPLAY_FIELDS/g) || []).length === 4,
        'all 4 Salary.controller.js display reads use it (list + meta aggregate + export + single record)',
        'the meta-aggregate leanSalaries scan used to select only \'name type\', so isBasicLine\'s ' +
        'category match (a renamed Basic Pay component) silently fell back to the name regex in the ' +
        'list footer/column totals even though the per-row query populated it correctly')
    assert((adminCtrl.match(/select:\s*SALARY_LINE_DISPLAY_FIELDS/g) || []).length === 2,
        'the Admin twin uses it too (list + meta aggregate)',
        'twin drift is how the Admin list ends up mislabelling rupees as a percentage')
    for (const [name, src] of [['Salary', salaryCtrl], ['Admin', adminCtrl]]) {
        assert(!/select:\s*'name type calcType'/.test(src),
            `no hand-written 'name type calcType' populate is left in ${name}.controller.js`)
    }

    const setCtrl = readCode('controllers/SalarySet.controller.js')
    assert(/SALARY_SET_BASE_TYPES/.test(setCtrl), 'the SalarySet controller validates baseType against the enum')
    assert((setCtrl.match(/baseType/g) || []).length >= 4, 'and both create and update handle it')
}

console.log('\n── 12. Enums are the single source of truth ──')
{
    assert(SALARY_SET_BASE_TYPES.length === 2 && SALARY_SET_BASE_TYPES.includes('Components')
        && SALARY_SET_BASE_TYPES.includes('TotalSalary'), 'SALARY_SET_BASE_TYPES holds both values')
    assert(ALL_ENUMS.salarySet?.baseTypes === SALARY_SET_BASE_TYPES,
        'ALL_ENUMS exposes it to the frontend (no hardcoded enum in the dialog)')
    assert(!!ALL_ENUMS.salarySet?.baseTypeLabels?.TotalSalary, 'and a display label for it')
}

console.log('\n── 13. The preview endpoint ──')
{
    // readCode, not read: the comment above the route explains the ordering rule and QUOTES
    // "/:salaryID" while doing it, so a raw read finds the warning before the route it warns
    // about and reports the bug it is describing. Third time in three phases.
    const route = readCode('routes/Salary.route.js')
    const preview = route.indexOf('/preview-breakup')
    const byId = route.indexOf('"/:salaryID"')
    assert(preview > -1, 'POST /preview-breakup is routed')
    assert(preview < byId, 'and declared before the "/:salaryID" GET so it is not read as an id')
    assert(/preview-breakup",\s*VerifyHRorAdminToken,\s*authorize\("PAYROLL_EDIT"\)/.test(route),
        'it is auth- and permission-gated like the other salary writes')

    const ctrl = readCode('controllers/Salary.controller.js')
    assert(/guardOrgScope\(req,\s*res,\s*orgID\)/.test(ctrl.slice(ctrl.indexOf('HandleSalaryBreakupPreview'))),
        'and org-scope guarded — it prices another company\'s components otherwise')
    const body = ctrl.slice(ctrl.indexOf('HandleSalaryBreakupPreview'))
    // `baseType === 'TotalSalary'` still identifies the components counted into
    // totalBasedComponents (what gates the warning panel at all), but allocatedAmount itself
    // must NOT be limited to that subset — see the next assert. Comparing only the % of Total
    // Salary lines against the whole totalSalary flagged every ordinary mixed structure (Basic
    // % of Total + HRA % of Basic + a Flat allowance — §13 of the how-it-works doc's own worked
    // example) as "50% unallocated" even when it priced exactly onto the CTC.
    assert(/baseType === 'TotalSalary'/.test(body),
        'totalBasedComponents still identifies the % of Total Salary lines, for the gate/count')
    assert(/computeSalaryCtc\(orgID,\s*usedSets/.test(body),
        'but allocatedAmount reconciles against the FULL priced structure (gross + employer statutory), not just those lines',
        'a totalBased-only sum false-flags every structure that also uses Flat / % of components earnings')
    // Reconciled in rupees, not by summing percentages. An overridden component is pinned to an
    // amount and has no meaningful percentage, so a percent-sum both under-counts what it
    // consumes and reports "90% allocated" on a structure that allocates the total exactly.
    assert(/allocatedPercent\s*=\s*totalSalary > 0 \? round2\(\(allocatedAmount \/ totalSalary\)/.test(body),
        'the displayed percentage is DERIVED from the amounts, so the two figures cannot disagree')
    assert(/balanced:[\s\S]{0,120}Math\.abs\(totalSalary - allocatedAmount\)/.test(body),
        'balance is judged on rupees allocated vs the total, so an override still counts')
}

console.log('\n── 14. The dialog stops doing payroll arithmetic in the browser ──')
{
    const FE = path.resolve(ROOT, '..', 'companymanage_frontend', 'src')
    const dialog = fs.readFileSync(path.join(FE, 'components/common/Dashboard/dialogs/salary.jsx'), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
    assert(!/percentageToAmount\(formdata\.totalSalary/.test(dialog),
        'buildSalarySetsPayload no longer multiplies percentages into rupees before posting',
        'the server owns this now — a second implementation is what let preview and saved value diverge')
    assert(/totalSalary/.test(dialog.slice(dialog.indexOf('UpdateSalaryDialogBoxImpl'))),
        'the Update dialog has a Total Salary field (it had none — revisions could not use the feature)')
    assert(/PREVIEW_BREAKUP/.test(dialog), 'both dialogs price through the server preview endpoint')

    // The Update dialog must render the components the RECORD holds, never the intersection of
    // the record with the shared `active` lookup. That list is one org's, name-deduplicated,
    // and often loaded for a different company — so the intersection silently dropped
    // components from the form, and a save then dropped them from the employee's salary.
    const upd = dialog.slice(dialog.indexOf('UpdateSalaryDialogBoxImpl'))
    assert(!/activeSalarySets\.filter\(\s*s\s*=>\s*existingIds/.test(upd),
        'the Update dialog does not intersect the record against the active-sets list')
    assert(/const lines = salary\?\.salarySets \|\| \[\]/.test(upd),
        'it builds its fields from the record\'s own lines')
    assert(!/activeSalarySetsRaw\?\.length > 0/.test(upd),
        'and does not skip its fetch just because the shared slice is non-empty',
        'non-empty often means "loaded for another company"')
}

unsilence()
console.log(`\n${failures ? 'FAILED' : 'PASSED'} — ${checks - failures}/${checks} checks`)
process.exit(failures ? 1 : 0)
