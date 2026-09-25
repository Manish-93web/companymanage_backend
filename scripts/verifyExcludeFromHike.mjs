/**
 * verifyExcludeFromHike.mjs — components an org has fixed must not move when a salary is
 * revised, and the raise must still land exactly on the requested CTC.
 *
 * WHY THIS EXISTS. Children Education / Hostel Allowance are benefit CEILINGS set by policy,
 * not merit pay. Before `SalarySet.excludeFromHike`, a 20% raise carried them from ₹6,000 to
 * ₹7,215 along with everything else. Holding them still is only half the job: the increase
 * they no longer absorb has to be redistributed across the components that DO move, or the
 * revision quietly under-delivers the CTC that was approved.
 *
 * Fixture is a real BiggPockets structure (Siddharth Gupta, ₹1,48,200 → ₹1,78,200).
 *
 * Pure arithmetic against in-memory configs — no database, no network.
 *
 * Usage: node scripts/verifyExcludeFromHike.mjs
 */
import { scaleStructureToCTC } from '../services/SalaryRevisionCore.service.js'

const BASIC = 'basic', HRA = 'hra', SPEC = 'spec', CEA = 'cea', CHA = 'cha'
const mk = (_id, name, calcType, extra = {}) => [_id, { _id, name, type: 'Earning', calcType, ...extra }]

const build = (fixed) => new Map([
    mk(BASIC, 'Basic Pay', 'Flat'),
    mk(HRA, 'HRA', 'Percentage', { baseType: 'Components', baseComponents: [BASIC], defaultValue: 50 }),
    mk(SPEC, 'Special Allowance', 'Flat'),
    mk(CEA, 'Children Education Allowance', 'Flat', { excludeFromHike: fixed }),
    mk(CHA, 'Children Hostel Allowance', 'Flat', { excludeFromHike: fixed }),
])

const lines = () => ([
    { set: BASIC, value: 75000, amount: 75000 },
    { set: HRA, value: 50, amount: 37500 },
    { set: SPEC, value: 11700, amount: 11700 },
    { set: CEA, value: 6000, amount: 6000 },
    { set: CHA, value: 18000, amount: 18000 },
])

const OLD = 148200, TARGET = 178200
let pass = 0, fail = 0
const check = (label, got, want) => {
    const ok = Math.abs(got - want) < 1
    ok ? pass++ : fail++
    console.log(`  ${ok ? 'OK  ' : 'FAIL'} ${label.padEnd(50)} got ${String(Math.round(got)).padStart(8)}   want ${want}`)
}
const amountOf = (res, id) => {
    for (const u of res.usedSets || res.lines || []) if (String(u.set?._id || u.set) === id) return Number(u.amount) || 0
    return 0
}

console.log(`\nBaseline — nothing fixed (must be identical to the old behaviour)`)
let r = scaleStructureToCTC(lines(), build(false), OLD, TARGET, 0)
check('every component scales by 178200/148200', amountOf(r, CEA), 7215)
check('gross reaches the target', r.ctc ?? amountOf(r, BASIC) + amountOf(r, HRA) + amountOf(r, SPEC) + amountOf(r, CEA) + amountOf(r, CHA), TARGET)

console.log(`\nChildren allowances fixed`)
r = scaleStructureToCTC(lines(), build(true), OLD, TARGET, 0)
check('Children Education Allowance held', amountOf(r, CEA), 6000)
check('Children Hostel Allowance held', amountOf(r, CHA), 18000)
check('Basic absorbs its share', amountOf(r, BASIC), 93116)
check('Special absorbs its share', amountOf(r, SPEC), 14526)
check('HRA follows Basic at 50%', amountOf(r, HRA), 46558)
const gross = [BASIC, HRA, SPEC, CEA, CHA].reduce((s, id) => s + amountOf(r, id), 0)
check('gross STILL reaches the target exactly', gross, TARGET)

console.log(`\nNo hike at all (target === current)`)
r = scaleStructureToCTC(lines(), build(true), OLD, OLD, 0)
check('nothing moves', [BASIC, HRA, SPEC, CEA, CHA].reduce((s, id) => s + amountOf(r, id), 0), OLD)

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${pass}/${pass + fail} checks\n`)
process.exit(fail === 0 ? 0 : 1)
