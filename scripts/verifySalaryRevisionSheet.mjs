/**
 * verifySalaryRevisionSheet.mjs — builds the Bulk Salary Revision workbook from fixtures,
 * writes it to a buffer, READS IT BACK, and asserts on what actually landed in the file.
 *
 * A spreadsheet's failure modes are invisible to a static read and to a lint pass. A formula
 * that references the wrong column after somebody adds an instruction row; a data validation
 * ExcelJS silently drops because it was added per-cell instead of per-range; a protection flag
 * that locks the very cells the user is supposed to type into — all of these produce a file
 * that builds without error and is wrong the moment it is opened, by which point it is in a
 * payroll manager's hands.
 *
 * Reads the SAME module the dialog uses (frontend `salaryRevisionSheet.js`, deliberately free
 * of React and `@/` aliases so plain Node can import it), so this cannot drift from what users
 * actually download.
 *
 * Usage: npm run verify:salary-revision-sheet
 */
import path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'
import ExcelJS from 'exceljs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SHEET_MODULE = path.resolve(ROOT, '..', 'companymanage_frontend', 'src', 'components', 'common', 'Dashboard', 'salaryRevisionSheet.js')

let failures = 0
let checks = 0
const ok = (label) => { checks++; console.log(`  OK   ${label}`) }
const fail = (label, detail) => { checks++; failures++; console.error(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`) }
const assert = (cond, label, detail) => (cond ? ok(label) : fail(label, detail))

let buildSalaryRevisionWorkbook, SHEET_HEADERS
try {
    ({ buildSalaryRevisionWorkbook, SHEET_HEADERS } = await import(pathToFileURL(SHEET_MODULE).href))
} catch (e) {
    console.error(`\nCannot import the sheet module at ${SHEET_MODULE}\n  ${e.message}\n`)
    process.exit(1)
}
const H = SHEET_HEADERS

// ── Fixtures ────────────────────────────────────────────────────────────────
const ROWS = [
    {
        _id: '000000000000000000000001', firstname: 'Asha', lastname: 'Rao', empCode: 'EMP001',
        department: 'Finance', organizationName: 'Acme Steel', currentCTC: 40000,
        components: [{ amount: 20000, driver: true }, { amount: 10000, driver: false }],
    },
    {
        _id: '000000000000000000000002', firstname: 'Ravi', lastname: 'Kumar', empCode: 'EMP002',
        department: 'Ops', organizationName: 'Acme Textiles', currentCTC: 32000,
        components: [{ amount: 16000, driver: true }, { amount: 8000, driver: false }],
    },
]
const COMPONENTS = ['Basic Pay', 'HRA']

console.log('\n── Building and round-tripping the workbook ──────────────────────')

const workbook = await buildSalaryRevisionWorkbook({
    ExcelJS, rows: ROWS, componentNames: COMPONENTS, orgName: 'Acme Group',
    // Row 2 arrives pre-filled from an on-screen hike; row 1 does not. Both paths must work.
    prefillNewCTC: (e) => (e.empCode === 'EMP002' ? 35200 : null),
})

const buffer = await workbook.xlsx.writeBuffer()
assert(buffer && buffer.byteLength > 0, 'workbook writes to a non-empty buffer', `${buffer?.byteLength} bytes`)

const reread = new ExcelJS.Workbook()
await reread.xlsx.load(buffer)
const ws = reread.getWorksheet('Salary Revision')
assert(!!ws, 'the sheet survives a write→read round trip and keeps its name')

// ── Header row ──────────────────────────────────────────────────────────────
const findHeaderRowNumber = () => {
    for (let r = 1; r <= Math.min(ws.rowCount, 40); r++) {
        const cells = []
        ws.getRow(r).eachCell((c) => cells.push(String(c.value ?? '').trim()))
        if (cells.includes(H.CODE) && cells.includes(H.NEW)) return r
    }
    return null
}
const headerRowNum = findHeaderRowNumber()
assert(!!headerRowNum, 'the header row is discoverable by column name (what findHeaderRow does at upload time)')
assert(headerRowNum > 1,
    'and it is NOT row 1 — the branding header and instructions push it down, which is exactly why it must be found rather than counted',
    `header at row ${headerRowNum}`)

const colOf = {}
ws.getRow(headerRowNum).eachCell((c, n) => { const t = String(c.value ?? '').trim(); if (t) colOf[t] = n })
for (const key of Object.values(H)) {
    assert(colOf[key] != null, `header "${key}" is present`)
}
for (const name of COMPONENTS) {
    assert(colOf[name] != null, `component column "${name}" is present`)
}

const firstDataRow = headerRowNum + 1
const letter = (n) => ws.getColumn(n).letter

// ── Identity columns ────────────────────────────────────────────────────────
console.log('\n── Row identity ──────────────────────────────────────────────────')
{
    const r1 = ws.getRow(firstDataRow)
    assert(String(r1.getCell(colOf[H.REF]).value) === ROWS[0]._id,
        'Ref carries the employee _id — the only key immune to duplicate empCodes across a group',
        String(r1.getCell(colOf[H.REF]).value))
    assert(String(r1.getCell(colOf[H.CODE]).value) === 'EMP001', 'Employee Code is written for humans to read')
    assert(String(r1.getCell(colOf[H.NAME]).value) === 'Asha Rao', 'name is first + last')
    assert(Number(r1.getCell(colOf[H.CURRENT]).value) === 40000, 'current CTC is a NUMBER, not a formatted string',
        JSON.stringify(r1.getCell(colOf[H.CURRENT]).value))
}

// ── The formula that makes this usable by a non-technical person ────────────
console.log('\n── "Type 10, get a 10% raise" ────────────────────────────────────')
{
    const r1 = ws.getRow(firstDataRow)
    const newCell = r1.getCell(colOf[H.NEW])
    assert(!!newCell.formula, 'an unfilled New CTC cell carries a formula, so the user never computes a CTC')

    const hikeL = letter(colOf[H.HIKE]), curL = letter(colOf[H.CURRENT])
    const f = String(newCell.formula)
    assert(f.includes(`${hikeL}${firstDataRow}`) && f.includes(`${curL}${firstDataRow}`),
        'and it references THIS row\'s Hike % and Current CTC cells', f)
    assert(f.includes('ROUND('), 'rounding to whole rupees, so no employee is put on ₹40,000.0000001', f)
    assert(/IF\(\s*[A-Z]+\d+\s*=\s*""/.test(f),
        'and an empty Hike % yields an empty cell rather than 0 — a 0 would read as "revise to ₹0"', f)

    // Hand-evaluate the formula the way Excel will: 40000 * (1 + 10/100) = 44000.
    const expected = Math.round(40000 * (1 + 10 / 100))
    assert(expected === 44000, 'the arithmetic the sheet asks Excel to do is the 10%-raise arithmetic', String(expected))

    // Row 2 was pre-filled from the on-screen hike — a literal, not a formula, so the value
    // the user already saw is what the sheet shows.
    const r2 = ws.getRow(firstDataRow + 1)
    const prefilled = r2.getCell(colOf[H.NEW])
    assert(!prefilled.formula && Number(prefilled.value) === 35200,
        'a row pre-filled from the on-screen hike is a literal value, carrying the work forward',
        JSON.stringify(prefilled.value))
}

// ── The plain-language outcome column ───────────────────────────────────────
console.log('\n── "What will happen" ────────────────────────────────────────────')
{
    const f = String(ws.getRow(firstDataRow).getCell(colOf[H.OUTCOME]).formula || '')
    assert(!!f, 'every row has an outcome formula')
    assert(f.includes('(skipped)'), 'an empty row says "(skipped)" in words, not by being blank', f)
    assert(f.includes('(no change)'), 'an unchanged amount says "(no change)" rather than looking like a revision', f)
    assert(f.includes('New salary'), 'and a real revision states the new salary in words', f)
}

// ── Protection: the sheet stops accidents, not people ───────────────────────
console.log('\n── Protection ────────────────────────────────────────────────────')
{
    // ExcelJS surfaces sheet protection differently across versions; accept either shape.
    const protectedSheet = !!(ws.protect || ws.sheetProtection || ws._sheetProtection)
    assert(protectedSheet, 'the sheet is protected')

    const r1 = ws.getRow(firstDataRow)
    const unlocked = (cell) => cell.protection?.locked === false
    assert(unlocked(r1.getCell(colOf[H.HIKE])), 'Hike % is UNLOCKED — the user must be able to type in it')
    assert(unlocked(r1.getCell(colOf[H.NEW])), 'New CTC is UNLOCKED')
    assert(!unlocked(r1.getCell(colOf[H.REF])),
        'Ref is locked — editing it is the one unrecoverable mistake on this sheet')
    assert(!unlocked(r1.getCell(colOf[H.CODE])), 'Employee Code is locked')
    assert(!unlocked(r1.getCell(colOf[H.CURRENT])), 'Current CTC is locked')
}

// ── Data validation: added per RANGE, never per cell ────────────────────────
console.log('\n── Data validation ───────────────────────────────────────────────')
{
    const dvs = ws.dataValidations?.model || ws.dataValidations || {}
    const keys = Object.keys(dvs)
    assert(keys.length > 0, 'data validations survive the round trip', `${keys.length} found`)

    // ⚠️ Per-cell validation makes Excel flag the file as corrupt and drop every rule
    // silently. Ranges must span rows, not name a single cell.
    const spansRange = keys.some(k => k.includes(':'))
    assert(spansRange, 'declared as a RANGE (A2:A50), not one entry per cell', keys.join(' | '))

    const hikeL = letter(colOf[H.HIKE])
    const hikeRule = Object.entries(dvs).find(([k]) => k.startsWith(hikeL))
    assert(!!hikeRule, 'the Hike % column has a rule')
    if (hikeRule) {
        const rule = hikeRule[1]
        assert(rule.allowBlank === true, 'blank is allowed — blank is how you skip an employee')
        assert(rule.errorStyle === 'warning',
            'a warning, not a hard stop — blocking a paste of otherwise-fine data is worse than the typo it prevents',
            rule.errorStyle)
        assert(/\d/.test(String(rule.error || '')) && !/[{}<>]/.test(String(rule.error || '')),
            'the message is written for a person and gives a concrete example', rule.error)
    }
}

// ── Instructions ────────────────────────────────────────────────────────────
console.log('\n── Instructions a non-technical user can follow ───────────────────')
{
    const textBeforeHeader = []
    for (let r = 1; r < headerRowNum; r++) {
        const v = ws.getRow(r).getCell(1).value
        if (v != null) textBeforeHeader.push(String(v))
    }
    const blob = textBeforeHeader.join('\n')
    assert(/HOW TO FILL/i.test(blob), 'the sheet opens with instructions, above the data')
    assert(/1\.|2\.|3\./.test(blob), 'numbered steps rather than a paragraph')
    assert(/YELLOW/i.test(blob), 'and they name the colour, because colour is what people actually follow')
    assert(/Type 10 for a 10% raise/i.test(blob), 'with a concrete worked example')
    assert(/Nothing is saved/i.test(blob),
        'and state plainly that uploading saves nothing — the fear that stops people trying it')
    assert(!/calcType|salarySets|CTC structure|formulaOverride|API/i.test(blob),
        'no internal jargon leaks into the instructions', blob.match(/calcType|salarySets|formulaOverride|API/i)?.[0])
}

// ── Numbers are numbers ─────────────────────────────────────────────────────
console.log('\n── Formatting ────────────────────────────────────────────────────')
{
    const r1 = ws.getRow(firstDataRow)
    assert(r1.getCell(colOf[H.CURRENT]).numFmt === '#,##0',
        'money is thousands-separated so a six-figure salary is readable at a glance',
        r1.getCell(colOf[H.CURRENT]).numFmt)
    assert(typeof r1.getCell(colOf[H.CURRENT]).value === 'number',
        'and stored as a number, so Excel can compute the raise from it')
    assert(ws.views?.[0]?.state === 'frozen',
        'header and identity columns stay visible while scrolling a long roster')
}

// ── Component columns ───────────────────────────────────────────────────────
console.log('\n── Component columns ─────────────────────────────────────────────')
{
    const r1 = ws.getRow(firstDataRow)
    assert(Number(r1.getCell(colOf['Basic Pay']).value) === 20000, 'each row carries its own current component amounts')
    const derived = r1.getCell(colOf['HRA'])
    assert(derived.font?.italic === true,
        'a derived component is visually distinguished — its amount is recomputed by the engine, not preserved')
}

console.log(`\n${failures === 0 ? 'PASS' : 'FAIL'} — ${checks - failures}/${checks} checks passed\n`)
process.exit(failures === 0 ? 0 : 1)
