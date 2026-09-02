import { LeaveAdjustment } from "../models/LeaveAdjustment.model.js"

// Sums all adjustment days for a given (employee, leaveType) pair as-of `asOfDate`
// (inclusive). Used by all balance computations across the leave module.
//
// Returns 0 when no adjustments exist — keeps callers branch-free.
export const sumAdjustments = async (employeeID, leaveTypeID, asOfDate = new Date()) => {
    if (!employeeID || !leaveTypeID) return 0
    const result = await LeaveAdjustment.aggregate([
        {
            $match: {
                employeeID: typeof employeeID === "string" ? new (await import("mongoose")).default.Types.ObjectId(employeeID) : employeeID,
                leaveTypeID: typeof leaveTypeID === "string" ? new (await import("mongoose")).default.Types.ObjectId(leaveTypeID) : leaveTypeID,
                effectiveMonth: { $lte: asOfDate }
            }
        },
        { $group: { _id: null, total: { $sum: "$days" } } }
    ])
    return result.length ? (result[0].total || 0) : 0
}

// Bulk variant — pre-aggregates adjustments for all (employee, leaveType) combos
// in one query. Used by Admin GET_ALL_LEAVE_BALANCES + Phase 3 ledger reports
// where N×M individual sums would be too slow.
//
// Returns: Map<"employeeID|leaveTypeID", totalDays>
export const sumAdjustmentsBulk = async (employeeIDs, leaveTypeIDs, asOfDate = new Date()) => {
    if (!employeeIDs?.length || !leaveTypeIDs?.length) return new Map()
    const mongoose = (await import("mongoose")).default
    const empOIDs = employeeIDs.map(id => typeof id === "string" ? new mongoose.Types.ObjectId(id) : id)
    const ltOIDs = leaveTypeIDs.map(id => typeof id === "string" ? new mongoose.Types.ObjectId(id) : id)

    const result = await LeaveAdjustment.aggregate([
        {
            $match: {
                employeeID: { $in: empOIDs },
                leaveTypeID: { $in: ltOIDs },
                effectiveMonth: { $lte: asOfDate }
            }
        },
        {
            $group: {
                _id: { employeeID: "$employeeID", leaveTypeID: "$leaveTypeID" },
                total: { $sum: "$days" }
            }
        }
    ])

    const map = new Map()
    for (const r of result) {
        const key = `${r._id.employeeID.toString()}|${r._id.leaveTypeID.toString()}`
        map.set(key, r.total || 0)
    }
    return map
}

// Helper for callers that already have a bulk map
export const getAdjustmentsForPair = (bulkMap, employeeID, leaveTypeID) => {
    const key = `${employeeID?.toString?.() || employeeID}|${leaveTypeID?.toString?.() || leaveTypeID}`
    return bulkMap.get(key) || 0
}

// Normalize an effectiveMonth input to the first-day-of-month at 00:00 UTC.
// Lenient parser — accepts ANY of these formats:
//   - Date object (already parsed by XLSX with cellDates:true)
//   - Excel serial number (numeric date)
//   - ISO:           "2026-04-01" / "2026-04" / "2026-04-15T10:30:00Z"
//   - Indian:        "01-04-2026" / "01/04/2026" / "01.04.2026" (DD-MM-YYYY)
//   - US:            "04/01/2026" (MM/DD/YYYY) — only when DD-MM parse fails
//   - Month-Year:    "Apr 2026" / "April 2026" / "Apr-2026" / "2026-Apr"
//
// Ambiguous numeric dates like "01/02/2026" → DD/MM (Indian convention) wins.
export const normalizeEffectiveMonth = (input) => {
    if (input == null || input === "") return null

    // 1. Already a Date
    if (input instanceof Date) {
        if (isNaN(input.getTime())) return null
        return new Date(Date.UTC(input.getUTCFullYear(), input.getUTCMonth(), 1, 0, 0, 0, 0))
    }

    // 2. Excel serial number — days since 1900-01-01 (with the famous leap-year bug)
    if (typeof input === "number" && isFinite(input)) {
        // Excel epoch: 1899-12-30 (accounts for the 1900 non-leap-year bug)
        const epoch = Date.UTC(1899, 11, 30)
        const ms = epoch + Math.floor(input) * 86400000
        const d = new Date(ms)
        if (isNaN(d.getTime())) return null
        return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1, 0, 0, 0, 0))
    }

    const raw = String(input).trim()
    if (!raw) return null

    // 3. Pure year-month: "2026-04" or "2026/04"
    let m = raw.match(/^(\d{4})[-/.](\d{1,2})$/)
    if (m) {
        const y = +m[1], mo = +m[2] - 1
        if (mo >= 0 && mo < 12) return new Date(Date.UTC(y, mo, 1))
    }

    // 4. Month-Year: "Apr 2026", "April-2026", "2026 Apr"
    const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
    const monthFromName = (s) => MONTHS.findIndex(mn => s.toLowerCase().startsWith(mn))
    m = raw.match(/^([A-Za-z]+)[\s-/.]+(\d{4})$/)
    if (m) {
        const moIdx = monthFromName(m[1])
        if (moIdx >= 0) return new Date(Date.UTC(+m[2], moIdx, 1))
    }
    m = raw.match(/^(\d{4})[\s-/.]+([A-Za-z]+)$/)
    if (m) {
        const moIdx = monthFromName(m[2])
        if (moIdx >= 0) return new Date(Date.UTC(+m[1], moIdx, 1))
    }

    // 5. Numeric DD-MM-YYYY / DD/MM/YYYY / DD.MM.YYYY (Indian convention preferred)
    m = raw.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/)
    if (m) {
        const d = +m[1], mo = +m[2] - 1, y = +m[3]
        // Try DD-MM-YYYY first
        if (d >= 1 && d <= 31 && mo >= 0 && mo < 12) {
            return new Date(Date.UTC(y, mo, 1))
        }
        // Fall back to MM-DD-YYYY (US): swap roles
        const usMo = +m[1] - 1, usD = +m[2]
        if (usMo >= 0 && usMo < 12 && usD >= 1 && usD <= 31) {
            return new Date(Date.UTC(y, usMo, 1))
        }
    }

    // 6. ISO YYYY-MM-DD (or with time)
    m = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/)
    if (m) {
        const y = +m[1], mo = +m[2] - 1, d = +m[3]
        if (mo >= 0 && mo < 12 && d >= 1 && d <= 31) {
            return new Date(Date.UTC(y, mo, 1))
        }
    }

    // 7. Last-resort: native Date parser (handles "April 1, 2026", ISO with T, etc.)
    const fallback = new Date(raw)
    if (!isNaN(fallback.getTime())) {
        return new Date(Date.UTC(fallback.getUTCFullYear(), fallback.getUTCMonth(), 1, 0, 0, 0, 0))
    }

    return null
}
