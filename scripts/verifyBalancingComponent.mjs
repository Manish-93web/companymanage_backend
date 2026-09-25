/**
 * verifyBalancingComponent.mjs — the arithmetic behind a balancing salary component.
 *
 * Covers 'Special Allowance = the Total Salary, minus Basic, minus HRA, minus what the
 * employer pays in PF and ESI' — SalarySet.baseType 'TotalSalary' on a Formula, plus
 * SalarySet.subtractStatutory.
 *
 * WHY THIS EXISTS. Two defects here are invisible to a read of the code and to the
 * salaryEngineRegression fingerprint (which only covers records that already exist, and no
 * live record uses these fields yet):
 *
 *   1. PRORATION. A Formula's base is normally built from amounts Pass 1 already prorated,
 *      so the Formula branch never applied attendanceFactor. A Total Salary base is NOT
 *      prorated — so a half-attendance month subtracted HALVED components from a FULL total
 *      and the allowance GREW: 31,250 instead of 5,350 on the fixture below.
 *   2. The employer PF/ESI subtraction itself, which has to stay off unless the component
 *      opts in, or every existing org's pay would move.
 *
 * Pure arithmetic against in-memory configs — no database, no network.
 *
 * Usage: node scripts/verifyBalancingComponent.mjs
 */
import { calculateSalaryStructure } from '../utils/salaryEngine.js'

const id = (n) => ({ toString: () => n, _bsontype: 'ObjectId' })
const BASIC = 'b1', HRA = 'h1', SPEC = 's1'
const configs = [
    { _id: BASIC, name: 'Basic Pay', type: 'Earning', calcType: 'Percentage', baseType: 'TotalSalary', defaultValue: 50 },
    { _id: HRA, name: 'HRA', type: 'Earning', calcType: 'Percentage', baseType: 'Components', baseComponents: [BASIC], defaultValue: 50 },
    {
        _id: SPEC, name: 'Special Allowance', type: 'Earning', calcType: 'Formula', baseType: 'TotalSalary',
        formulaConfig: { percentage: 100, subtractComponents: [BASIC, HRA], minLimit: 0 },
        subtractStatutory: { employerPF: true, employerESI: false },
    },
]
const lines = [{ set: BASIC, value: 50 }, { set: HRA, value: 50 }, { set: SPEC, value: 0 }]

const run = (factor, empStat) => {
    const out = calculateSalaryStructure(lines, configs, {
        attendanceFactor: factor, incentiveAmount: 0, totalSalary: 50000, employerStatutory: empStat,
    })
    const by = {}
    for (const u of out.usedSets || []) by[String(u.set)] = Math.round(u.amount)
    return { ...by, gross: Math.round((out.basicpay || 0) + (out.bonuses || 0)) }
}

let pass = 0, fail = 0
const check = (label, got, want) => {
    const ok = got === want
    ok ? pass++ : fail++
    console.log(`  ${ok ? 'OK  ' : 'FAIL'} ${label.padEnd(52)} got ${String(got).padStart(7)}   want ${want}`)
}

console.log('\nFull month (attendanceFactor 1.0), employer PF 1800')
let r = run(1.0, { pf: 1800, esi: 0 })
check('Basic = 50% of Total Salary', r[BASIC], 25000)
check('HRA = 50% of Basic', r[HRA], 12500)
check('Special = Total - Basic - HRA - EmployerPF', r[SPEC], 10700)
check('Gross', r.gross, 48200)

console.log('\nHalf month (attendanceFactor 0.5) — the LOP bug')
r = run(0.5, { pf: 1800, esi: 0 })
check('Basic halves', r[BASIC], 12500)
check('HRA halves', r[HRA], 6250)
check('Special halves (was 31,250 before the fix)', r[SPEC], 5350)
check('Gross = exactly half of 48,200', r.gross, 24100)

console.log('\nESI applicable (employer ESI 573 on top of PF)')
r = run(1.0, { pf: 1800, esi: 573 })
check('ESI NOT subtracted — employerESI flag is false', r[SPEC], 10700)
configs[2].subtractStatutory = { employerPF: true, employerESI: true }
r = run(1.0, { pf: 1800, esi: 573 })
check('ESI subtracted once the flag is on', r[SPEC], 10127)

console.log('\nNo statutory supplied (every existing caller)')
r = run(1.0, null)
check('nothing subtracted, no crash', r[SPEC], 12500)

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${pass}/${pass + fail} checks\n`)
process.exit(fail === 0 ? 0 : 1)
