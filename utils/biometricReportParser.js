import XLSX from 'xlsx'

// Every valid monthly-report tab carries a "Report Date From : DD-MM-YYYY To : ..." line
// in its own first ~5 rows (position and leading whitespace vary tab to tab — sometimes
// row 0, sometimes row 1). The tab NAME ("August 26", "Mar 25", "Nov24" — inconsistent
// spacing/format) is not reliable enough to match on; this embedded date is. Only the
// month/year of the "From" date is used — the printed range itself can be a partial-month
// snapshot (e.g. "01-08-2026 To : 06-08-2026" on a sheet that actually holds all 31 days).
const REPORT_DATE_RE = /Report Date From\s*:\s*(\d{1,2})-(\d{1,2})-(\d{4})/i

const detectSheetPeriod = (ws) => {
    const data = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: "" })
    for (let i = 0; i < Math.min(5, data.length); i++) {
        const rowText = (data[i] || []).join(' ')
        const m = rowText.match(REPORT_DATE_RE)
        if (m) return { month: parseInt(m[2], 10), year: parseInt(m[3], 10) }
    }
    return null
}

// Every sheet in the workbook, with its detected reporting month/year where recognisable —
// used both to auto-pick the right tab and to build a helpful error when none matches.
export const describeSheets = (buffer) => {
    const wb = XLSX.read(buffer, { type: 'buffer', cellDates: false })
    return wb.SheetNames.map(name => {
        const period = detectSheetPeriod(wb.Sheets[name])
        return { name, month: period?.month || null, year: period?.year || null }
    })
}

// Parses a biometric-device "Monthly Performance Report" export (the format produced by
// BiggPocket's device software — one block per employee: a header row, a summary row
// (EmpCode/Name/Present/HL/WO/Absent/Leave/PaidDays/LateHrs/WorkHrs), a day-number row,
// then Arrived/Dept./Working-Hrs/O.Times-Hrs/Status rows). Column position is NOT a
// reliable day index — an employee who joined mid-month has their columns left-packed
// (e.g. day 17 sits in the column day 1 would normally use), so every row is read
// through the block's own day-number row rather than assumed to start at day 1.
//
// `month`/`year` (1-12, 4-digit) pick the tab automatically via its own embedded "Report
// Date From" line — pass `sheetName` only to override that (e.g. a UI sheet-picker for a
// file whose tabs don't resolve to a period, like "Sheet2" or a plain absent-list).
//
// Returns { employees, sheetUsed, availableSheets } on a match, or
// { employees: [], sheetUsed: null, availableSheets, sheets } (sheets = describeSheets'
// output) when no tab could be resolved — callers should surface `sheets` so the caller
// can see what's actually in the file instead of guessing.
export const parseBiometricMonthlyReport = (buffer, { sheetName = null, month = null, year = null } = {}) => {
    const wb = XLSX.read(buffer, { type: 'buffer', cellDates: false })

    let targetSheet = sheetName && wb.Sheets[sheetName] ? sheetName : null
    if (!targetSheet && month && year) {
        targetSheet = wb.SheetNames.find(name => {
            const period = detectSheetPeriod(wb.Sheets[name])
            return period && period.month === month && period.year === year
        }) || null
    }
    if (!targetSheet) {
        return { employees: [], sheetUsed: null, availableSheets: wb.SheetNames, sheets: describeSheets(buffer) }
    }

    const ws = wb.Sheets[targetSheet]
    const data = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: "" })

    const employees = []
    for (let i = 0; i < data.length; i++) {
        // "EmpCode"'s own column shifts between exports (seen at col 0 on an older tab, col 1
        // on this one — a printer-margin/version difference in the device software), so it's
        // located per block rather than assumed fixed. Name and the day-1 column both sit 2
        // columns after it, consistently across every export seen so far.
        const codeCol = data[i].findIndex(c => String(c).trim() === "EmpCode")
        if (codeCol === -1) continue
        const nameCol = codeCol + 2
        const summary = data[i + 1] || []
        const daysRow = data[i + 2] || []
        const arrivedRow = data[i + 3] || []
        const deptRow = data[i + 4] || []
        const statusRow = data[i + 7] || []

        const empCode = String(summary[codeCol] || "").trim()
        const name = String(summary[nameCol] || "").trim()
        if (!empCode) continue

        const days = {}
        for (let col = nameCol; col < daysRow.length; col++) {
            const dayNum = parseInt(daysRow[col], 10)
            if (!dayNum || dayNum < 1 || dayNum > 31) continue
            days[dayNum] = {
                status: String(statusRow[col] || "").trim(),
                arrived: String(arrivedRow[col] || "").trim(),
                departure: String(deptRow[col] || "").trim(),
            }
        }
        employees.push({ empCode, name, days })
    }

    return { employees, sheetUsed: targetSheet, availableSheets: wb.SheetNames }
}

// "9:56" / "09:56" / "9:56:00" → minutes since midnight, else null.
export const timeStringToMinutes = (t) => {
    if (!t) return null
    const m = String(t).trim().match(/^(\d{1,2}):(\d{2})/)
    if (!m) return null
    return parseInt(m[1], 10) * 60 + parseInt(m[2], 10)
}

// "2026-08-05" + "9:56" → naive wall-clock string for parsePunchTime (utils/deviceTime.js)
// to interpret in the org's timezone — same helper the live biometric ingest path uses,
// so an imported punch and a live-synced one land on an identical instant.
export const buildNaivePunchString = (isoDateOnly, timeStr) => {
    const mins = timeStringToMinutes(timeStr)
    if (mins === null) return null
    const hh = String(Math.floor(mins / 60)).padStart(2, '0')
    const mm = String(mins % 60).padStart(2, '0')
    return `${isoDateOnly} ${hh}:${mm}:00`
}
