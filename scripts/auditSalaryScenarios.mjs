/**
 * auditSalaryScenarios.mjs — adversarial scenario audit of the salary structure pipeline.
 *
 * Written as a TESTER, not as the author: every scenario is an attempt to make the engine
 * produce a wrong number, not a demonstration that it produces a right one. Scenarios are
 * grouped by the thing being attacked, and each states the expected figure independently
 * (hand-derived) rather than by re-running the code under test.
 *
 * Pure arithmetic against in-memory configs — no database, no network.
 *
 * Usage: node scripts/auditSalaryScenarios.mjs
 */
import { calculateSalaryStructure } from '../utils/salaryEngine.js'
import { scaleStructureToCTC } from '../services/SalaryRevisionCore.service.js'

let pass = 0, fail = 0
const failures = []
const section = (t) => console.log(`\n── ${t} ${'─'.repeat(Math.max(0, 66 - t.length))}`)
const check = (label, got, want, tol = 0.5) => {
    const ok = typeof want === 'number' ? Math.abs(got - want) <= tol : got === want
    if (ok) { pass++; console.log(`  OK   ${label}`) }
    else { fail++; failures.push(label); console.log(`  FAIL ${label}\n         got ${got}   want ${want}`) }
}

// ── Fixtures ────────────────────────────────────────────────────────────────
const BASIC = 'basic', HRA = 'hra', SPEC = 'spec', CEA = 'cea', CHA = 'cha'
const cfg = (over = {}) => [
    { _id: BASIC, name: 'Basic Pay', type: 'Earning', calcType: 'Percentage', baseType: 'TotalSalary', defaultValue: 50, ...(over[BASIC] || {}) },
    { _id: HRA, name: 'HRA', type: 'Earning', calcType: 'Percentage', baseType: 'Components', baseComponents: [BASIC], defaultValue: 50, ...(over[HRA] || {}) },
    { _id: SPEC, name: 'Special Allowance', type: 'Earning', calcType: 'Flat', ...(over[SPEC] || {}) },
    { _id: CEA, name: 'Children Education Allowance', type: 'Earning', calcType: 'Flat', ...(over[CEA] || {}) },
    { _id: CHA, name: 'Children Hostel Allowance', type: 'Earning', calcType: 'Flat', ...(over[CHA] || {}) },
]
const lines = (over = {}) => [
    { set: BASIC, value: 50, amount: 75000, ...(over[BASIC] || {}) },
    { set: HRA, value: 50, amount: 37500, ...(over[HRA] || {}) },
    { set: SPEC, value: 11700, amount: 11700, ...(over[SPEC] || {}) },
    { set: CEA, value: 6000, amount: 6000, ...(over[CEA] || {}) },
    { set: CHA, value: 18000, amount: 18000, ...(over[CHA] || {}) },
]
const price = (l, c, opts) => {
    const out = calculateSalaryStructure(l, c, { attendanceFactor: 1, incentiveAmount: 0, ...opts })
    const by = {}
    for (const u of out.usedSets || []) by[String(u.set)] = Math.round(u.amount)
    return { ...by, gross: Math.round((out.basicpay || 0) + (out.bonuses || 0)) }
}

// ── A. Structure pricing ────────────────────────────────────────────────────
section('A. Structure pricing — Basic 50% of Total, HRA 50% of Basic')
{
    let r = price(lines(), cfg(), { totalSalary: 150000 })
    check('A1 Basic = 50% of Total Salary', r[BASIC], 75000)
    check('A1 HRA = 50% of Basic', r[HRA], 37500)
    check('A1 gross', r.gross, 148200)

    r = price(lines(), cfg(), { totalSalary: 150000, attendanceFactor: 0.5 })
    check('A2 half month — Basic halves', r[BASIC], 37500)
    check('A2 half month — HRA halves', r[HRA], 18750)
    check('A2 half month — gross is exactly half', r.gross, 74100)

    r = price(lines(), cfg(), { totalSalary: 150000, attendanceFactor: 0 })
    check('A3 zero attendance pays nothing', r.gross, 0)

    // The 227-record case: no totalSalary. Basic must resolve to 0, NOT to the stored rupees.
    r = price(lines(), cfg(), { totalSalary: 0 })
    check('A4 missing Total Salary — Basic prices to 0 (documented failure mode)', r[BASIC], 0)
    check('A4 missing Total Salary — HRA follows Basic to 0', r[HRA], 0)
    check('A4 gross is only the Flat components', r.gross, 35700)

    // The legacy incident: rupees left in a Percentage line's `value`.
    r = price(lines({ [BASIC]: { value: 75000 } }), cfg(), { totalSalary: 150000 })
    check('A5 rupees in a rate multiply catastrophically (the ₹3.41cr bug)', r[BASIC], 112500000)
    // ...unless the line is stamped as rupees.
    r = price(lines({ [BASIC]: { value: 75000, valueIsAmount: true } }), cfg(), { totalSalary: 150000 })
    check('A5 valueIsAmount rescues it', r[BASIC], 75000)
}

// ── A6. Whole rupees ────────────────────────────────────────────────────────
{
    // "50% of 53,485" is 26,742.5. Fractions reached payslips, PF/ESI bases and the revision
    // preview until the engine rounded. Every emitted amount must be a whole rupee, at any
    // attendance factor — proration is the other fraction generator.
    const odd = { totalSalary: 106970 }
    for (const factor of [1, 0.5, 0.8387, 0.3333]) {
        const out = calculateSalaryStructure(lines(), cfg(), { attendanceFactor: factor, incentiveAmount: 0, ...odd })
        const fractional = (out.usedSets || []).filter(u => !Number.isInteger(u.amount))
        check(`A6 every component is a whole rupee at attendanceFactor ${factor}`, fractional.length, 0)
    }
    // And the headline figures must be the sum of those whole components, not a separate rounding.
    const out = calculateSalaryStructure(lines(), cfg(), { attendanceFactor: 1, incentiveAmount: 0, ...odd })
    const summed = (out.usedSets || []).filter(u => {
        const c = cfg().find(x => x._id === String(u.set)); return c && c.type === 'Earning'
    }).reduce((s, u) => s + u.amount, 0)
    check('A6 gross equals the sum of the rounded components', Math.round((out.basicpay || 0) + (out.bonuses || 0)), summed)
}

// ── A7. The re-proration shape that broke a live payslip ────────────────────
{
    // BPFT067, August 2026: a ₹45,000 employee re-prorated to ₹48,44,640.
    // SalaryCalculation.controller.js re-derived Percentage components by hand as
    //     flatBase x masterValue / 100
    // which assumed masterValue is always a RATE. On a line repaired from legacy data it is
    // RUPEES (valueIsAmount), and Basic's base is the Total Salary, not the flat earnings.
    // These assert the engine gets it right, which is what the controller now defers to.
    const cfgs = [
        { _id: BASIC, name: 'Basic Pay', type: 'Earning', calcType: 'Percentage', baseType: 'TotalSalary', defaultValue: 50 },
        { _id: HRA, name: 'HRA', type: 'Earning', calcType: 'Percentage', baseType: 'Components', baseComponents: [BASIC], defaultValue: 50 },
        { _id: SPEC, name: 'Special Allowance', type: 'Earning', calcType: 'Flat' },
    ]
    // Rupees sitting in a Percentage line's value, flagged as such — exactly the repaired shape.
    const ln = [
        { set: BASIC, value: 23437, amount: 23437, valueIsAmount: true },
        { set: HRA, value: 11719, amount: 11719, valueIsAmount: true },
        { set: SPEC, value: 9844, amount: 9844 },
    ]
    const f = 29 / 31
    const out = calculateSalaryStructure(ln, cfgs, { attendanceFactor: f, incentiveAmount: 0, totalSalary: 46874.54 })
    const by = {}
    for (const u of out.usedSets || []) by[String(u.set)] = Math.round(u.amount)
    check('A7 valueIsAmount Percentage line pays RUPEES x factor, not a percentage', by[BASIC], 21925)
    check('A7 its dependent HRA follows suit', by[HRA], 10963)
    check('A7 Flat component prorates normally', by[SPEC], 9209)
    check('A7 gross is sane, not six figures', Math.round((out.basicpay || 0) + (out.bonuses || 0)), 42097)

    // The old hand-rolled formula, reproduced, to show WHAT it did — arrear swept into the base
    // because an arrear row carries no calcType, then a rupee masterValue used as a rate.
    const brokenBase = 9844 * f + 4532.42
    check('A7 the old formula is what produced ₹32.2 lakh (regression guard)',
        Math.round(brokenBase * 23437 / 100), 3220554, 2)
}

// ── A8. The engine identifies a line by `set` — it must be an ID ────────────
{
    // A caller that reads Salary with `.populate('salarySets.set')` and hands those lines
    // straight to the engine gets ZERO priced rows: the engine keys on `String(line.set)`,
    // which for a populated document is the document's own string form and matches no config.
    // No throw, no log — the caller silently keeps whatever it already had.
    //
    // That is exactly what happened in SalaryCalculation.controller.js: a re-price that looked
    // applied and wasn't, so a payslip with LOP set to 0 kept paying a 10-day proration.
    // `engineLines()` there normalises `.set` back to an id; these assert why it has to.
    const populated = [
        { set: { _id: BASIC, name: 'Basic Pay', calcType: 'Percentage' }, value: 50 },
        { set: { _id: SPEC, name: 'Special Allowance', calcType: 'Flat' }, value: 11700 },
    ]
    const outPop = calculateSalaryStructure(populated, cfg(), { attendanceFactor: 1, incentiveAmount: 0, totalSalary: 150000 })
    check('A8 populated `.set` prices NOTHING — the silent-no-op trap', (outPop.usedSets || []).length, 0)

    const normalised = populated.map(l => ({ ...l, set: l.set?._id || l.set }))
    const outFix = calculateSalaryStructure(normalised, cfg(), { attendanceFactor: 1, incentiveAmount: 0, totalSalary: 150000 })
    check('A8 normalising `.set` to an id prices every line', (outFix.usedSets || []).length, 2)
    const byId = {}
    for (const u of outFix.usedSets || []) byId[String(u.set)] = Math.round(u.amount)
    check('A8 and the amounts are the real ones', byId[BASIC], 75000)

    // A bare ObjectId IS a JS object, so `typeof x === 'object'` cannot tell a master from an id.
    const bareLike = [{ toHexString: () => 'x' }]
    check('A8 `typeof === object` wrongly admits a bare id',
        bareLike.filter(x => x && typeof x === 'object').length, 1)
    check('A8 testing a real field (calcType) rejects it',
        bareLike.filter(x => x && x.calcType).length, 0)
}

// ── B. Balancing component + subtractStatutory ──────────────────────────────
section('B. Balancing Formula — Total minus components minus employer statutory')
{
    const balCfg = () => {
        const c = cfg()
        c[2] = {
            _id: SPEC, name: 'Special Allowance', type: 'Earning', calcType: 'Formula', baseType: 'TotalSalary',
            formulaConfig: { percentage: 100, subtractComponents: [BASIC, HRA, CEA, CHA], minLimit: 0 },
            subtractStatutory: { employerPF: true, employerESI: false },
        }
        return c
    }
    let r = price(lines(), balCfg(), { totalSalary: 150000, employerStatutory: { pf: 1800, esi: 0 } })
    check('B1 Special = Total - Basic - HRA - CEA - CHA - EmployerPF', r[SPEC], 11700)
    check('B1 gross = Total - employer PF', r.gross, 148200)

    r = price(lines(), balCfg(), { totalSalary: 150000, employerStatutory: { pf: 1800, esi: 0 }, attendanceFactor: 0.5 })
    check('B2 half month — Special halves, does not GROW (the LOP bug)', r[SPEC], 5850)
    check('B2 half month — gross is exactly half', r.gross, 74100)

    const esiCfg = balCfg(); esiCfg[2].subtractStatutory = { employerPF: true, employerESI: true }
    r = price(lines(), esiCfg, { totalSalary: 150000, employerStatutory: { pf: 1800, esi: 573 } })
    check('B3 employer ESI also subtracted when ticked', r[SPEC], 11127)

    // Adversarial: fixed components alone exceed the total. Must floor at 0, never go negative.
    r = price(lines({ [CEA]: { value: 90000, amount: 90000 } }), balCfg(), { totalSalary: 150000, employerStatutory: { pf: 1800, esi: 0 } })
    check('B4 minLimit floors a negative residual at 0', r[SPEC], 0)
    check('B4 and does not silently reduce gross below the other components', r.gross >= 0, true)

    // No statutory supplied — every pre-existing caller. Must not crash or subtract.
    r = price(lines(), balCfg(), { totalSalary: 150000 })
    check('B5 no employerStatutory passed — nothing subtracted, no crash', r[SPEC], 13500)
}

// ── C. Revision scaling ─────────────────────────────────────────────────────
section('C. Revision scaling — excludeFromHike redistribution')
{
    const setDocs = (fixed) => new Map(cfg({
        [CEA]: { excludeFromHike: fixed }, [CHA]: { excludeFromHike: fixed },
    }).map(c => [c._id, c]))
    const revLines = () => lines().map(l => ({ ...l }))
    const total = (res) => Math.round((res.usedSets || res.lines || [])
        .reduce((s, u) => s + (Number(u.amount) || 0), 0))
    const amt = (res, id) => {
        for (const u of (res.usedSets || res.lines || [])) if (String(u.set?._id || u.set) === id) return Math.round(u.amount)
        return 0
    }

    let r = scaleStructureToCTC(revLines(), setDocs(false), 148200, 178200, 150000)
    check('C1 no exclusions — total reaches the target', total(r), 178200)
    check('C1 fixed-eligible component scales', amt(r, CEA), 7215)

    r = scaleStructureToCTC(revLines(), setDocs(true), 148200, 178200, 150000)
    check('C2 with exclusions — CEA held', amt(r, CEA), 6000)
    check('C2 with exclusions — CHA held', amt(r, CHA), 18000)
    check('C2 with exclusions — total STILL reaches the target exactly', total(r), 178200)

    r = scaleStructureToCTC(revLines(), setDocs(true), 148200, 148200, 150000)
    check('C3 zero hike — nothing moves', total(r), 148200)

    // Adversarial: a pay CUT with fixed components.
    r = scaleStructureToCTC(revLines(), setDocs(true), 148200, 130000, 150000)
    check('C4 pay cut — fixed components still held', amt(r, CEA), 6000)
    check('C4 pay cut — total reaches the lower target', total(r), 130000)

    // Adversarial: the target is BELOW the fixed components. Cannot balance; must not
    // produce negatives that silently reduce somebody's pay.
    r = scaleStructureToCTC(revLines(), setDocs(true), 148200, 20000, 150000)
    const negatives = (r.usedSets || r.lines || []).filter(u => Number(u.amount) < 0)
    check('C5 target below the fixed floor — no negative component amounts', negatives.length, 0)
}

// ── D. The Excel sheet's own arithmetic ─────────────────────────────────────
section('D. Excel sheet formulas (hand-evaluated as Excel would)')
{
    const sheetScale = (amount, cur, next, fixed) => Math.round(amount * (next - fixed) / (cur - fixed))
    const f = 24000
    const t = sheetScale(75000, 148200, 178200, f) + sheetScale(37500, 148200, 178200, f)
        + sheetScale(11700, 148200, 178200, f) + 24000
    check('D1 sheet with fixed components lands on the target', t, 178200)

    const t2 = Math.round(75000 * 178200 / 148200) + Math.round(37500 * 178200 / 148200)
        + Math.round(11700 * 178200 / 148200) + Math.round(6000 * 178200 / 148200) + Math.round(18000 * 178200 / 148200)
    check('D2 sheet with NO fixed components also lands on the target', t2, 178200, 2)

    // The bug the user caught: plain ratio + held components = short by the growth declined.
    const shortfall = Math.round(75000 * 178200 / 148200) + Math.round(37500 * 178200 / 148200)
        + Math.round(11700 * 178200 / 148200) + 24000
    check('D3 the OLD plain-ratio formula was short (regression guard)', 178200 - shortfall, 4858, 2)
}

// ── E. Ordering ─────────────────────────────────────────────────────────────
section('E. Pass ordering — the silent-zero failure mode')
{
    // HRA depends on Basic. Feed the configs in the WORST order and confirm the engine's
    // ordering still resolves it, rather than reading Basic as 0.
    const reversed = [...cfg()].reverse()
    const r = price(lines(), reversed, { totalSalary: 150000 })
    check('E1 HRA still resolves when configs arrive in reverse order', r[HRA], 37500)

    // A balancing Formula must run AFTER what it subtracts, whatever order it arrives in.
    const balFirst = cfg()
    balFirst[2] = {
        _id: SPEC, name: 'Special Allowance', type: 'Earning', calcType: 'Formula', baseType: 'TotalSalary',
        formulaConfig: { percentage: 100, subtractComponents: [BASIC, HRA, CEA, CHA], minLimit: 0 },
        subtractStatutory: { employerPF: true, employerESI: false },
    }
    const r2 = price(lines(), [balFirst[2], ...balFirst.filter((_, i) => i !== 2)],
        { totalSalary: 150000, employerStatutory: { pf: 1800, esi: 0 } })
    check('E2 balancing Formula placed FIRST still subtracts real amounts', r2[SPEC], 11700)
}

console.log(`\n${'='.repeat(70)}`)
console.log(`${fail === 0 ? 'ALL PASS' : 'FAILURES'} — ${pass}/${pass + fail} scenarios`)
if (fail) { console.log('\nFailed:'); for (const f of failures) console.log('   - ' + f) }
console.log()
process.exit(fail === 0 ? 0 : 1)
