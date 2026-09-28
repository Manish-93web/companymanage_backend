/**
 * verifySalaryRevision.js — guards the Salary Revision core and the things it can quietly break.
 *
 * Runs with NO database and NO server. Two halves, matching verifySalaryTotalBasis.js:
 *   1. SalaryRevisionCore's arithmetic, exercised directly with hand-built components. This
 *      is arithmetic, so it can be asserted exactly — including the two defects this module
 *      shipped with (a stripped `formulaOverride`, and a CTC summed from the form instead of
 *      priced by the engine), which are asserted as fixed rather than described in a comment.
 *   2. A static read of the files that have to agree with each other. A revision path that
 *      writes a flag no reader carries forward produces wrong money, never an exception,
 *      which is why these are checks and not something anyone would notice in testing.
 *
 * Usage: npm run verify:salary-revision
 */
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import {
    resolveRevisionLines,
    priceStructure,
    scaleStructureToCTC,
    sumEarningAmounts,
    targetCTCFromHike,
} from '../services/SalaryRevisionCore.service.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

let failures = 0
let checks = 0
const ok = (label) => { checks++; console.log(`  OK   ${label}`) }
const fail = (label, detail) => {
    checks++; failures++
    console.error(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`)
}
const assert = (cond, label, detail) => (cond ? ok(label) : fail(label, detail))
const near = (a, b, eps = 0.02) => Math.abs(Number(a) - Number(b)) <= eps

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')

// ── Fixtures ────────────────────────────────────────────────────────────────
// A structure with one of each shape the engine treats differently, because the bugs all
// live in the seams between them: Flat (entered), Percentage-of-components (derived),
// Formula with a cap (derived, non-linear), and a Deduction.
const ID = (n) => `00000000000000000000000${n}`
const SETS = {
    basic:  { _id: ID(1), name: 'Basic',   type: 'Earning',   calcType: 'Flat' },
    hra:    { _id: ID(2), name: 'HRA',     type: 'Earning',   calcType: 'Percentage', baseType: 'Components', baseComponents: [ID(1)] },
    conv:   { _id: ID(3), name: 'Conv',    type: 'Earning',   calcType: 'Flat' },
    special:{ _id: ID(4), name: 'Special', type: 'Earning',   calcType: 'Formula', baseComponents: [ID(1)], formulaConfig: { percentage: 20, maxLimit: 3000 } },
    pt:     { _id: ID(5), name: 'PT',      type: 'Deduction', calcType: 'Flat' },
}
const setDocs = new Map(Object.values(SETS).map(s => [String(s._id), s]))

const line = (set, value, extra = {}) => ({ set: set._id, value, amount: value, ...extra })

console.log('\n── 1. Pricing: engine, not the form ───────────────────────────────')
{
    // Basic 20000 → HRA 50% = 10000, Special 20% capped at 3000, Conv 2000, PT 200.
    const structure = [
        line(SETS.basic, 20000),
        { set: SETS.hra._id, value: 50, amount: 10000 },
        line(SETS.conv, 2000),
        { set: SETS.special._id, value: 0, amount: 0 },
        line(SETS.pt, 200),
    ]
    const priced = priceStructure(structure, setDocs, 0)
    assert(near(priced.ctc, 20000 + 10000 + 2000 + 3000), 'CTC = Flat + derived HRA + capped Formula',
        `got ${priced.ctc}, expected 35000`)
    assert(near(priced.deductions, 200), 'Deductions excluded from CTC', `got ${priced.deductions}`)

    // THE BUG THIS REPLACED: newCTC used to be a sum of the rupee figures the form posted.
    // Type a fantasy amount into the Formula row and the old sum believed it.
    const lying = structure.map(l =>
        String(l.set) === String(SETS.special._id) ? { ...l, value: 99999, amount: 99999 } : l)
    const formSum = lying.filter(l => setDocs.get(String(l.set)).type === 'Earning')
        .reduce((s, l) => s + l.amount, 0)
    const pricedLying = priceStructure(lying, setDocs, 0)
    assert(formSum > 100000, 'form-sum is inflated by an un-overridden Formula row (the old bug)', `form sum ${formSum}`)
    assert(near(pricedLying.ctc, 35000),
        'engine ignores it — priced CTC is unchanged', `got ${pricedLying.ctc}, expected 35000`)
}

console.log('\n── 2. Flags carry forward (the formulaOverride strip) ─────────────')
{
    // The strip bites on a FORMULA component specifically. A Percentage line is rescued by
    // the valueIsAmount inference — override and valueIsAmount both make the engine read the
    // line as entered rupees, so for Percentage the two are indistinguishable. A Formula line
    // has no such fallback: drop the override and it re-derives from formulaConfig. That is
    // the case worth a regression test, so this is the case the test uses.
    //
    // Here HR had pinned Special Allowance to ₹500, against a formula that would otherwise
    // pay 20% of Basic capped at ₹3,000.
    const current = [
        line(SETS.basic, 20000),
        { set: SETS.hra._id, value: 50, amount: 10000 },
        { set: SETS.special._id, value: 500, amount: 500, formulaOverride: true },
    ]
    // The revision grid posts RUPEES on every row and NO flags — exactly what the dialog
    // used to send. Note HRA goes out as 12000, not 50: that is the grid's contract, and why
    // valueIsAmount is inferred from the master rather than inherited from the prior line.
    const submitted = [
        { set: SETS.basic._id, value: 24000, amount: 24000 },
        { set: SETS.hra._id, value: 12000, amount: 12000 },
        { set: SETS.special._id, value: 500, amount: 500 },
    ]
    const resolved = resolveRevisionLines(submitted, current, setDocs)
    const special = resolved.find(l => String(l.set) === String(SETS.special._id))
    assert(special.formulaOverride === true, 'formulaOverride survives a flagless revision post',
        `got ${special.formulaOverride}`)

    const priced = priceStructure(resolved, setDocs, 0)
    assert(near(priced.ctc, 24000 + 12000 + 500), 'overridden Special stays ₹500 after the revision',
        `got ${priced.ctc}, expected 36500`)

    // Without the carry-forward it re-derives to min(20% of 24000, 3000) = 3000 — a silent
    // ₹2,500/month raise nobody asked for, on a component HR had deliberately pinned.
    const strippedPriced = priceStructure(resolveRevisionLines(submitted, [], setDocs), setDocs, 0)
    assert(near(strippedPriced.ctc, 24000 + 12000 + 3000),
        'and the un-carried case really would have re-derived it (proves the guard matters)',
        `got ${strippedPriced.ctc}, expected 39000`)

    // Turning the override OFF must still be possible — an explicit false is honoured.
    const unset = resolveRevisionLines(
        submitted.map(s => String(s.set) === String(SETS.special._id) ? { ...s, formulaOverride: false } : s),
        current, setDocs)
    assert(unset.find(l => String(l.set) === String(SETS.special._id)).formulaOverride === false,
        'an explicit formulaOverride:false still clears the override')
}

console.log('\n── 3. valueIsAmount inference + carry-forward ─────────────────────')
{
    // A Percentage line with no prior: the grid means rupees, so it must be stamped or the
    // next run reads ₹9,600 as 9,600%.
    const fresh = resolveRevisionLines([{ set: SETS.hra._id, value: 9600, amount: 9600 }], [], setDocs)
    assert(fresh[0].valueIsAmount === true, 'unstated Percentage line is stamped valueIsAmount')

    const priced = priceStructure(
        [line(SETS.basic, 20000), ...fresh], setDocs, 0)
    assert(near(priced.ctc, 29600), 'and prices as ₹9,600, not 9,600% of Basic', `got ${priced.ctc}`)

    // A caller that really is sending a percentage is honoured.
    const asPct = resolveRevisionLines([{ set: SETS.hra._id, value: 40, amount: 8000, valueIsAmount: false }], [], setDocs)
    assert(asPct[0].valueIsAmount === false, 'an explicit valueIsAmount:false is honoured')
}

console.log('\n── 4. Hike scaling ───────────────────────────────────────────────')
{
    const current = [
        line(SETS.basic, 20000),
        { set: SETS.hra._id, value: 50, amount: 10000 },
        line(SETS.conv, 2000),
        line(SETS.pt, 200),
    ]
    const oldCTC = sumEarningAmounts(current, setDocs)
    assert(near(oldCTC, 32000), 'old CTC sums Earning amounts only', `got ${oldCTC}`)

    assert(near(targetCTCFromHike(32000, { mode: 'percent', value: 10 }), 35200), '10% hike → 35200')
    assert(near(targetCTCFromHike(32000, { mode: 'amount', value: 3000 }), 35000), '+₹3000 hike → 35000')

    // A 10% hike must land at 10% — the derived HRA follows Basic instead of being raised twice.
    const scaled = scaleStructureToCTC(current, setDocs, oldCTC, 35200, 0)
    assert(near(scaled.ctc, 35200, 1), '10% hike lands on target across mixed entered/derived components',
        `got ${scaled.ctc}, expected 35200`)
    const scaledBasic = scaled.usedSets.find(l => String(l.set) === String(SETS.basic._id))
    assert(near(scaledBasic.amount, 22000), 'Basic scaled by the ratio', `got ${scaledBasic.amount}`)
    const scaledPt = scaled.usedSets.find(l => String(l.set) === String(SETS.pt._id))
    assert(near(scaledPt.amount, 200), 'Deduction NOT scaled by an earnings hike', `got ${scaledPt.amount}`)

    // With a capped Formula in the mix the target is NOT reachable — the engine's answer must
    // be reported, not the target, or the grid promises money nobody will be paid.
    const withCap = [...current, { set: SETS.special._id, value: 0, amount: 0 }]
    const cappedOld = priceStructure(withCap, setDocs, 0).ctc
    const cappedScaled = scaleStructureToCTC(withCap, setDocs, cappedOld, cappedOld * 2, 0)
    assert(cappedScaled.ctc < cappedOld * 2,
        'a capped Formula component makes the target unreachable, and the ACTUAL price is returned',
        `got ${cappedScaled.ctc}, target was ${cappedOld * 2}`)
}

console.log('\n── 5. Total Salary moves with the hike ────────────────────────────')
{
    const totalBased = { _id: ID(6), name: 'BasicOfTotal', type: 'Earning', calcType: 'Percentage', baseType: 'TotalSalary' }
    const docs = new Map([...setDocs, [String(totalBased._id), totalBased]])
    const current = [{ set: totalBased._id, value: 60, amount: 30000 }, { set: SETS.conv._id, value: 2000, amount: 2000 }]

    const priced = priceStructure(current, docs, 50000)
    assert(near(priced.ctc, 30000 + 2000), '% of Total Salary prices off the entered total', `got ${priced.ctc}`)

    const scaled = scaleStructureToCTC(current, docs, priced.ctc, priced.ctc * 1.1, 50000)
    assert(near(scaled.newTotalSalary, 55000), 'a 10% hike raises Total Salary by 10% too',
        `got ${scaled.newTotalSalary}`)
    assert(scaled.ctc > priced.ctc,
        'and the total-based component actually rises (it would be frozen if the total stayed put)',
        `got ${scaled.ctc} vs ${priced.ctc}`)
}

console.log('\n── 5b. Components the engine cannot price are REPORTED, not swallowed ──')
{
    // The July-2026 live incident: two SalarySet masters lost `calcType` outright, every
    // employee holding them priced to ₹0 gross, and nothing said so.
    const broken = { _id: ID(7), name: 'Broken Allowance', type: 'Earning' }   // no calcType at all
    const docs = new Map([...setDocs, [String(broken._id), broken]])
    const structure = [line(SETS.basic, 20000), line(broken, 5000)]
    const priced = priceStructure(structure, docs, 0)

    assert(near(priced.ctc, 20000),
        'a component with no calcType really does price to ₹0 (the silent failure)', `got ${priced.ctc}`)
    const w = priced.warnings.find(x => x.code === 'BAD_CALCTYPE')
    assert(!!w, 'and it is reported as BAD_CALCTYPE rather than passing silently')
    assert(!!w && w.name === 'Broken Allowance', 'the warning names the offending component', w?.name)

    // A deactivated master is still priced (it is on the employee's record) but flagged.
    const stale = { _id: ID(8), name: 'Old Allowance', type: 'Earning', calcType: 'Flat', isActive: false }
    const docs2 = new Map([...setDocs, [String(stale._id), stale]])
    const priced2 = priceStructure([line(SETS.basic, 20000), line(stale, 1000)], docs2, 0)
    assert(near(priced2.ctc, 21000), 'a deactivated component is still PAID, not dropped', `got ${priced2.ctc}`)
    assert(priced2.warnings.some(x => x.code === 'INACTIVE'), 'and is flagged INACTIVE')

    // A clean structure raises nothing — or the banner becomes noise everyone clicks past.
    assert(priceStructure([line(SETS.basic, 20000)], setDocs, 0).warnings.length === 0,
        'a clean structure produces no warnings')

    // The populated-`set` shape must not collapse every line onto "[object Object]".
    const populated = [
        { set: { _id: SETS.basic._id, name: 'Basic' }, value: 20000, amount: 20000 },
        { set: { _id: SETS.conv._id, name: 'Conv' }, value: 2000, amount: 2000 },
    ]
    assert(near(priceStructure(populated, setDocs, 0).ctc, 22000),
        'lines whose `set` is populated still price correctly', `got ${priceStructure(populated, setDocs, 0).ctc}`)
}

console.log('\n── 5c. priceStructure reports the record fields Salary docs need ──')
{
    const structure = [
        line(SETS.basic, 20000),
        { set: SETS.hra._id, value: 50, amount: 10000 },
        line(SETS.pt, 200),
    ]
    const p = priceStructure(structure, setDocs, 0)
    assert(near(p.basicpay, 20000), 'basicpay = Flat earnings only (same meaning as HandleCreateSalary)', `got ${p.basicpay}`)
    assert(near(p.bonuses, 10000), 'bonuses = non-Flat earnings', `got ${p.bonuses}`)
    assert(near(p.deductions, 200), 'deductions = deduction total', `got ${p.deductions}`)
    assert(near(p.netpay, 29800), 'netpay = gross − deductions, NOT the gross', `got ${p.netpay}`)
    assert(!near(p.netpay, p.ctc), 'netpay and CTC are genuinely different numbers here', `${p.netpay} vs ${p.ctc}`)
}

console.log('\n── 6. Static: the files that must agree ───────────────────────────')
{
    const core = read('services/SalaryRevisionCore.service.js')
    const ctrl = read('controllers/SalaryRevision.controller.js')
    const route = read('routes/SalaryRevision.route.js')
    const calc = read('controllers/SalaryCalculation.controller.js')
    const appraisal = read('controllers/Appraisal.controller.js')

    assert(core.includes('calculateSalaryStructure'),
        'the core prices through the real payroll engine, not its own arithmetic')
    assert(!/const\s+sumEarnings\s*=/.test(ctrl),
        'controller no longer has its own form-summing CTC helper')
    assert(ctrl.includes('resolveRevisionLines') && ctrl.includes('priceStructure'),
        'controller routes every write through the shared core')

    // Every write path must go through the one Salary-doc writer, or a flag fix lands in
    // approve and not in bulk-approve.
    const salaryWrites = (ctrl.match(/Salary\.findOneAndUpdate/g) || []).length
    assert(salaryWrites === 1,
        'exactly one Salary.findOneAndUpdate in the controller (writeSalaryFromRevision)',
        `found ${salaryWrites}`)
    for (const fn of ['HandleApproveSalaryRevision', 'HandleBulkApproveSalaryRevisions', 'HandleUpdateSalaryRevision', 'HandleDeleteSalaryRevision']) {
        const start = ctrl.indexOf(`export const ${fn}`)
        const next = ctrl.indexOf('\nexport const ', start + 1)
        const body = ctrl.slice(start, next === -1 ? ctrl.length : next)
        assert(body.includes('writeSalaryFromRevision'), `${fn} writes the live Salary via the shared writer`)
    }

    // Bulk endpoints exist, are permission-gated, and sit before the /:id catch-alls.
    for (const [path_, perm] of [['/bulk-request', 'PAYROLL_REVISE'], ['/bulk-approve', 'PAYROLL_REVISE_APPROVE'], ['/eligible', 'PAYROLL_REVISE']]) {
        const row = route.split('\n').find(l => l.includes(`"${path_}"`))
        assert(!!row && row.includes(`authorize("${perm}")`), `${path_} is gated on ${perm}`)
    }
    assert(route.indexOf('"/eligible"') < route.indexOf('"/:id"'),
        '/eligible is declared before /:id so it is not swallowed as an id')
    assert(route.indexOf('"/bulk-approve"') < route.indexOf('"/approve/:id"'),
        '/bulk-approve is declared before /approve/:id')

    // All-or-none: the real run must not write when any row is blocked.
    const bulk = ctrl.slice(ctrl.indexOf('HandleBulkRequestSalaryRevision'))
    assert(bulk.indexOf('if (failed.length)') < bulk.indexOf('insertMany'),
        'bulk-request refuses the batch BEFORE any insert (all-or-none)')
    assert(bulk.includes('seenInBatch'),
        'bulk-request rejects a duplicate employee inside one payload')

    // The Applied flip must be the wide rule in BOTH calc paths.
    assert(calc.includes('const markRevisionsApplied'), 'calc has the shared Applied-flip helper')
    assert((calc.match(/await markRevisionsApplied\(/g) || []).length === 2,
        'markRevisionsApplied is called from both the single and bulk calc paths',
        `found ${(calc.match(/await markRevisionsApplied\(/g) || []).length} call sites, expected 2`)
    assert(!/status:\s*'Applied',\s*appliedAt:\s*new Date\(\),\s*appliedToMonth/.test(calc),
        'the old narrow per-revision flip is gone from the calc paths')

    // Pre-hike guard still present in both paths — a revision effective later must not leak
    // its new structure into an earlier month.
    assert((calc.match(/effectiveFrom:\s*\{\s*\$gt:/g) || []).length === 2,
        'pre-hike guard present in both the single and bulk calc paths')

    // The Salary doc written by a revision must carry the SAME field set the Salary dialog
    // writes. A field only one of them sets is a field that silently goes stale.
    const writer = ctrl.slice(ctrl.indexOf('const writeSalaryFromRevision'), ctrl.indexOf('* Build (but do not save)'))
    for (const field of ['basicpay', 'bonuses', 'deductions', 'netpay', 'totalSalary', 'ctcMonthly', 'ctcAnnual', 'statutoryDeductions', 'currency', 'status', 'salarySets']) {
        assert(writer.includes(`${field}:`), `writeSalaryFromRevision writes ${field}`)
    }
    assert(writer.includes('computeSalaryCtc'),
        'and prices ctcMonthly/ctcAnnual via the SAME helper create/update use (was never recomputed)')
    assert(!/currency:\s*"INR"\s*,/.test(writer) && writer.includes('existing?.currency'),
        'currency is read from the record, not hardcoded to INR')
    assert(!/status:\s*"Pending"\s*,/.test(writer) && writer.includes('existing?.status'),
        'status is preserved, not reset to Pending')
    // Line-anchored: the explanatory comment above the fix quotes the OLD code verbatim, so an
    // unanchored search matches the description of the bug rather than the bug.
    assert(!/^\s*basicpay:\s*ctc\b/m.test(writer),
        'basicpay is no longer the gross crammed into the flat-earnings field')

    // Every field the Salary schema stores that create/update price must be priced here too.
    const salaryCtrl = read('controllers/Salary.controller.js')
    assert(/export const employeeStatutoryFlags/.test(salaryCtrl),
        'employeeStatutoryFlags is exported so the revision path reuses it rather than re-deriving')

    // Appraisal increments reach payroll — BOTH approval paths.
    assert(appraisal.includes('applyAppraisalIncrementAsRevision'),
        'appraisal approval routes its increment through a SalaryRevision')
    assert((appraisal.match(/applyAppraisalIncrementAsRevision\(\{/g) || []).length === 2,
        'BOTH HandleApproveAppraisal and HandleBulkApproveAppraisals use it (bulk had its own broken copy)',
        `found ${(appraisal.match(/applyAppraisalIncrementAsRevision\(\{/g) || []).length} call sites, expected 2`)
    assert(appraisal.includes("await import('../services/SalaryRevisionCore.service.js')"),
        'and scales the structure with the SAME core the manual path uses')
    const histIdx = appraisal.indexOf('const manualRevisions = await SalaryRevision.find(')
    assert(histIdx > 0 && appraisal.slice(histIdx, histIdx + 300).includes('...orgFilter'),
        'revision-history org-filters the SalaryRevision query (was the IDOR)')
    assert(appraisal.includes('Not authorized for this employee\'s organization'),
        'revision-history scope-checks the subject employee')

    // Pagination.
    assert(ctrl.includes('resolveListOrgIds') && ctrl.includes('countDocuments'),
        'the list endpoint is server-paginated and org-filtered via resolveListOrgIds')
    assert(ctrl.includes('const paginate = Number.isFinite(pageNum) && Number.isFinite(limitNum)'),
        'pagination is opt-in (page+limit both present), so full-set callers still work')

    // No silent caps. A `.limit()` that nobody is told about turns "revise everyone" into
    // "revise the first N" with no way to notice.
    const eligible = ctrl.slice(ctrl.indexOf('export const HandleListRevisableEmployees'))
    assert(eligible.includes('totalMatching') && eligible.includes('truncated'),
        'the roster endpoint reports when it capped the list instead of silently truncating')
    assert(eligible.includes('ambiguousEmpCodes'),
        'and flags employee codes shared by more than one person (codes are unique per ORG, not per group)')
    assert(!/Employee\.find\(empQuery\)\.select\("_id"\)\.limit\(/.test(ctrl),
        'the list search is not silently limited — a cap there drops matching revisions')
}

console.log('\n── 7. Static: frontend agrees with the API ───────────────────────')
{
    const FE = path.resolve(ROOT, '..', 'companymanage_frontend')
    const readFE = (rel) => {
        try { return fs.readFileSync(path.join(FE, rel), 'utf8') } catch { return null }
    }
    const endpoints = readFE('src/redux/apis/APIsEndpoints.js')
    if (!endpoints) {
        console.log('  SKIP frontend not present next to backend')
    } else {
        for (const key of ['BULK_REQUEST', 'BULK_APPROVE', 'ELIGIBLE']) {
            assert(endpoints.includes(key), `SalaryRevisionEndPoints.${key} is declared`)
        }
        const dialog = readFE('src/components/common/Dashboard/SalaryRevisionDialog.jsx')
        assert(dialog && !dialog.includes('type="date"'),
            'SalaryRevisionDialog uses DatePickerInput, not a native date input')
        assert(dialog && dialog.includes('formulaOverride'),
            'SalaryRevisionDialog round-trips formulaOverride')
        const bulk = readFE('src/components/common/Dashboard/BulkSalaryRevisionDialog.jsx')
        assert(!!bulk, 'BulkSalaryRevisionDialog exists')
        assert(bulk && bulk.includes('dryRun'), 'bulk dialog previews via dryRun before submitting')
        const page = readFE('src/pages/HumanResources/Dashboard Childs/SalaryRevisionsPage.jsx')
        assert(page && page.includes('manualPagination'), 'Revisions page uses server-side pagination')
        assert(page && page.includes('showSelection'), 'Revisions page uses SmartTable showSelection for bulk approve')

        // Excel round-trip, mirroring Bulk Salary Onboard's template conventions.
        // The SHEET itself is verified by executing it — `cd DigitalBrandAI.Hrms.Frontend && npm run
        // verify:sheet` builds the workbook, reads it back, and inspects the raw XML. These
        // checks only guard the wiring around it.
        const sheet = readFE('src/components/common/Dashboard/salaryRevisionSheet.js')
        assert(!!sheet, 'the workbook builder is its own module, so it can be executed by a test')
        assert(sheet && !/from ["']@\//.test(sheet) && !sheet.includes('react'),
            'and is free of @/ aliases and React, so plain Node can import it')
        assert(sheet && sheet.includes('export const SHEET_HEADERS'),
            'column names are exported from ONE place — the writer and the reader must agree')
        assert(bulk && bulk.includes('SHEET_HEADERS') && !bulk.includes('const H_ORG ='),
            'the dialog takes its header names from that export rather than re-typing them')
        assert(bulk && bulk.includes('buildSalaryRevisionWorkbook'),
            'and delegates sheet construction to it')
        assert(sheet && sheet.includes('writeBrandingHeader') && sheet.includes('writeDigitalBrandAIFooter'),
            'the sheet carries the shared branding header and footer')
        assert(bulk && bulk.includes('saveWorkbook'), 'and saves via the shared saveWorkbook')
        assert(bulk && bulk.includes('findHeaderRow') && bulk.includes('readNumericCell'),
            'the upload parses via the shared helpers, not a private copy')
        const helpers = readFE('src/components/common/Dashboard/excelTemplateHelpers.js')
        assert(helpers && helpers.includes('export const findHeaderRow'),
            'findHeaderRow lives in the shared helpers so other branded templates can reuse it')
        assert(bulk && bulk.includes('warnedRows'),
            'bulk dialog surfaces priced-but-suspect rows instead of hiding them')
        assert(bulk && bulk.includes('ambiguousEmpCodes'),
            'and refuses to guess when an uploaded row has an employee code shared by two people')
        assert(bulk && bulk.includes('rosterMeta.truncated'),
            'and says so when the roster was capped, rather than silently showing a partial list')
    }
}

console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'} — ${checks - failures}/${checks} checks passed\n`)
process.exit(failures === 0 ? 0 : 1)
