import { Attendance } from "../models/Attendance.model.js"
import { Employee } from "../models/Employee.model.js"
import { Organization } from "../models/Organization.model.js"
import { fetchEntireTreeIds } from "../utils/hierarchy.js"
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js"
import { normalizeDate, zonedMinutesOfDay, computeMonthlyAttendanceForEmployees } from "../utils/monthlyAttendanceEngine.js"
import { parseBiometricMonthlyReport, timeStringToMinutes, buildNaivePunchString } from "../utils/biometricReportParser.js"
import { parsePunchTime } from "../utils/deviceTime.js"
import { applyAttendanceOverride } from "./Attendance.controller.js"
import { logAction } from "../utils/logger.js"

// Only these three targets are auto-offered as a one-click "apply the report's status"
// resolution — they're the only VALID_OVERRIDE_STATUSES values a plain P/A/HL report code
// maps onto unambiguously. Weekly-Off, Holiday and Leave are OWNED by other config
// (Working Hours weekly-offs, the Holiday Calendar, Leave records) — there is no
// "Weekly-Off"/"Holiday" override in the data model, so a report/system disagreement on
// those is surfaced as a blocker pointing at the right screen instead of guessed at here.
const OVERRIDE_TARGET_FOR_BUCKET = { Present: "Present", Absent: "Absent", "Half-Day": "Half Day" }

// Bucket the device report's own status text into the same vocabulary the engine uses,
// so the two sides can be compared. Any unrecognised text (a named holiday like "Raksha
// Bandhan") is treated as a Holiday claim — that's what these reports use free text for.
const normalizeExcelStatus = (raw) => {
    const s = String(raw || "").trim()
    if (!s) return null
    if (/^p$/i.test(s) || /^present$/i.test(s)) return "Present"
    if (/^a$/i.test(s) || /^absent$/i.test(s)) return "Absent"
    if (/^wo$/i.test(s)) return "Weekly-Off"
    if (/^hl$/i.test(s)) return "Half-Day"
    if (/^holiday/i.test(s)) return "Holiday"
    if (/^leave/i.test(s)) return "Leave"
    return "Holiday"
}

// Collapse the engine's finer-grained status labels onto the same buckets excel uses,
// so "does the report agree with the system" is a simple equality check.
const normalizeSystemStatus = (raw) => {
    if (!raw) return null
    if (raw === "Half-Leave") return "Leave"
    if (raw === "Half Weekly-Off") return "Weekly-Off"
    if (raw === "Optional Holiday") return "Holiday"
    if (["WFH", "OD", "CO", "CW"].includes(raw)) return "Present"
    return raw // Present, Absent, Half-Day, Weekly-Off, Holiday, Leave, Exempt, Incomplete, ...
}

const BLOCKER_GUIDANCE = {
    "Weekly-Off": "the employee's Weekly-Off configuration (Working Hours)",
    "Holiday": "the Holiday Calendar for this org",
    "Leave": "a Leave record for this employee",
}
const blockerReasonFor = (excelBucket, sysBucket) =>
    `Report says ${excelBucket}, system currently shows ${sysBucket} — this can't be set from an attendance import. `
    + `Fix ${BLOCKER_GUIDANCE[excelBucket] || BLOCKER_GUIDANCE[sysBucket] || "the underlying config"} instead, then re-import.`

// A "Present"/"Half-Day" claim with NO punch time behind it at all (blank arrived AND
// departure) is a bare status-text assertion — the report's device software apparently
// defaults/carries a status forward even on days with zero recorded punches. Auto-applying
// "Present" at scale from that alone (found on a real run: dozens of employees, entire
// unpunched weeks each, all flipping Absent → Present with no corroborating time) is not
// something this import should ever bulk-apply — it needs a human to confirm what actually
// happened that day (approved leave? attendance-exempt? a genuinely missed punch?), so it's
// treated as a blocker like Weekly-Off/Holiday, not silently offered as a one-click fix.
const PRESENCE_BUCKETS = new Set(["Present", "Half-Day"])
const hasPunchEvidence = (xd) => !!(xd.arrived || xd.departure)

// An employee already marked Attendance-Exempt for the day (no LOP, no late penalty) has
// that status BY DESIGN, independent of punches — the report disagreeing is not a defect to
// fix, and overriding it here would silently undo an administrative decision made elsewhere
// (Employee settings / attendanceExemption). Always a blocker, regardless of which status
// the report claims.
const EXEMPT_BLOCKER_REASON = (excelBucket) =>
    `Report says ${excelBucket}, but this employee is marked Attendance-Exempt for this day (no LOP/late penalty by design) — `
    + `this import will not override an exemption. If that's wrong, fix it on the employee's attendance settings, not here.`

const minutesToHHMM = (mins) => {
    if (mins === null || mins === undefined) return null
    const h = Math.floor(mins / 60), m = mins % 60
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

// biometricId is stored zero-padded (e.g. "00000017"); the device report's EmpCode is the
// bare number ("17"). Compare numerically so leading zeros never cause a false miss.
const asNumber = (v) => {
    const n = parseInt(String(v ?? '').trim(), 10)
    return Number.isFinite(n) ? n : null
}

const authorizeOrgAccess = async (req, organizationID) => {
    if (req.HRid && req.ORGID) {
        const allowed = await resolveScopedOrgIds(req) // Set, not Array — see orgScopeGuard.js
        return allowed.has(String(organizationID))
    }
    return true // Admin
}

// POST /attendance/import-realtime/preview  (multipart: file, organizationID, month, year, sheetName?)
// Read-only — parses the uploaded biometric monthly report and diffs it against the
// employee's CURRENT first-check-in/last-check-out for that day. Returns every day that has
// a time value on either side (Excel or system) so HR can review before anything is written;
// days where neither side has a punch (weekly-offs, holidays, plain absences) are left out —
// there is no time to import for them, and the calendar's own engine already renders those
// correctly from Leave/Holiday/WorkingHours config.
export const HandlePreviewRealtimeAttendance = async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ success: false, message: "No file uploaded" })

        const { organizationID, month, year, sheetName } = req.body
        const m = parseInt(month, 10), y = parseInt(year, 10)
        if (!organizationID || !m || !y) {
            return res.status(400).json({ success: false, message: "organizationID, month and year are required" })
        }
        if (!(await authorizeOrgAccess(req, organizationID))) {
            return res.status(403).json({ success: false, message: "Unauthorized: You can only import for your organization or its descendants." })
        }

        const org = await Organization.findById(organizationID).select("timezone").lean()
        if (!org) return res.status(404).json({ success: false, message: "Organization not found" })
        const tz = org.timezone || "Asia/Kolkata"

        const { employees: excelEmployees, sheetUsed, availableSheets, sheets } =
            parseBiometricMonthlyReport(req.file.buffer, { sheetName: sheetName || null, month: m, year: y })

        if (!sheetUsed) {
            // No tab matched the requested period — tell the caller exactly what IS in the
            // file (with each tab's own detected month/year, where recognisable) instead of
            // silently guessing a sheet whose layout may not even match this report format.
            const monthName = new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' })
            return res.status(400).json({
                success: false,
                message: `No sheet in this file is dated ${monthName} ${y}. Pick a sheet explicitly, or upload the right month's file.`,
                data: { availableSheets, sheets },
            })
        }
        if (excelEmployees.length === 0) {
            return res.status(400).json({ success: false, message: `Sheet "${sheetUsed}" matched ${m}/${y} but has no employee blocks — check it's a device 'Monthly Performance Report' export.`, data: { availableSheets, sheets } })
        }

        // Whole company-group tree (root + every descendant), not just this org's own
        // subtree — a device report can include employees who are deputed in from, or
        // whose home-org record sits elsewhere in, the same group (see resolvePunchEmployee
        // in Biometric.controller.js, which resolves live punches the same way).
        const orgTreeIds = await fetchEntireTreeIds(organizationID)
        // Full docs (no narrow .select()) — computeMonthlyAttendanceForEmployees reads far
        // more than empCode/biometricId (weeklyOffs, department/designation/location for the
        // holiday resolver, joiningDate, deputation-relevant fields, etc).
        const sysEmployees = await Employee.find({ organizationID: { $in: orgTreeIds } }).lean()

        // Group by numeric biometricId / empCode so a code that collides across sibling
        // orgs is reported as ambiguous instead of silently resolving to the wrong person.
        const byBiometricNum = new Map()
        for (const e of sysEmployees) {
            if (!e.biometricId) continue
            const key = asNumber(e.biometricId)
            if (key === null) continue
            if (!byBiometricNum.has(key)) byBiometricNum.set(key, [])
            byBiometricNum.get(key).push(e)
        }
        const byEmpCode = new Map()
        for (const e of sysEmployees) {
            if (!e.empCode) continue
            const key = String(e.empCode).trim()
            if (!byEmpCode.has(key)) byEmpCode.set(key, [])
            byEmpCode.get(key).push(e)
        }

        const matched = []
        const unmatched = []
        for (const xe of excelEmployees) {
            const byBio = byBiometricNum.get(asNumber(xe.empCode)) || []
            const byCode = byEmpCode.get(xe.empCode) || []
            const candidates = byBio.length ? byBio : byCode
            if (candidates.length === 1) matched.push({ xe, emp: candidates[0] })
            else if (candidates.length > 1) unmatched.push({ empCode: xe.empCode, name: xe.name, reason: "Matches more than one employee in this group — give them a unique Biometric ID" })
            else unmatched.push({ empCode: xe.empCode, name: xe.name, reason: "No employee with this code found anywhere in the organization group" })
        }

        const startDate = new Date(Date.UTC(y, m - 1, 1))
        const endDate = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999))
        const empIds = matched.map(({ emp }) => emp._id)
        const attendanceDocs = empIds.length
            ? await Attendance.find({ employee: { $in: empIds }, date: { $gte: startDate, $lte: endDate } })
                .select("employee date logs").lean()
            : []
        const attMap = new Map() // empIdStr -> Map<dayOfMonth, {firstIn, lastOut}>
        for (const doc of attendanceDocs) {
            const eid = doc.employee.toString()
            const day = normalizeDate(doc.date).getUTCDate()
            let firstIn = null, lastOut = null
            for (const log of (doc.logs || [])) {
                if (log.checkIn) {
                    const t = new Date(log.checkIn)
                    if (!firstIn || t < firstIn) firstIn = t
                }
                if (log.checkOut) {
                    const t = new Date(log.checkOut)
                    if (!lastOut || t > lastOut) lastOut = t
                }
            }
            if (!attMap.has(eid)) attMap.set(eid, new Map())
            attMap.get(eid).set(day, { firstIn, lastOut })
        }

        // The engine gives the SAME computed status (Present/Absent/Weekly-Off/Holiday/Leave/…)
        // the Attendance Calendar itself renders — running it here is what lets a Weekly-Off or
        // Holiday config gap be surfaced as a genuine conflict instead of silently ignored.
        const matchedEmpDocs = matched.map(({ emp }) => emp)
        const { results: engineResults } = matchedEmpDocs.length
            ? await computeMonthlyAttendanceForEmployees(matchedEmpDocs, m, y)
            : { results: [] }
        const engineByEmpId = new Map(engineResults.map(r => [String(r.employee._id), r]))

        const closeEnough = (a, b) => {
            const am = timeStringToMinutes(a), bm = timeStringToMinutes(b)
            if (am === null && bm === null) return true
            if (am === null || bm === null) return false
            return Math.abs(am - bm) <= 1
        }

        const rows = []
        for (const { xe, emp } of matched) {
            const empSysDays = attMap.get(emp._id.toString()) || new Map()
            const empDaily = new Map(
                (engineByEmpId.get(emp._id.toString())?.dailyAttendance || [])
                    .map(d => [new Date(d.date).getUTCDate(), d.status])
            )
            for (const [dayStr, xd] of Object.entries(xe.days)) {
                const day = parseInt(dayStr, 10)
                const sys = empSysDays.get(day) || { firstIn: null, lastOut: null }
                const sysArrived = sys.firstIn ? minutesToHHMM(zonedMinutesOfDay(sys.firstIn, tz)) : null
                const sysDeparture = sys.lastOut ? minutesToHHMM(zonedMinutesOfDay(sys.lastOut, tz)) : null
                const sysStatus = empDaily.get(day) || null

                const excelArrived = xd.arrived || null
                const excelDeparture = xd.departure || null
                const isDifferent = !closeEnough(excelArrived, sysArrived) || !closeEnough(excelDeparture, sysDeparture)

                // Status conflict is only surfaced when the TIME sync (above) won't already fix
                // it on its own — once corrected logs are saved, the engine recomputes status
                // from them, so a time-driven Present/Absent/Half-Day mismatch resolves itself.
                // What's left worth a decision: no-punch config gaps (Weekly-Off/Holiday) and
                // same-time policy disagreements (report says P on hours the engine calls Half-Day).
                const excelBucket = normalizeExcelStatus(xd.status)
                const sysBucket = normalizeSystemStatus(sysStatus)
                const statusConflict = !isDifferent && !!excelBucket && !!sysBucket && excelBucket !== sysBucket

                const isExemptTarget = sysBucket === "Exempt"
                const needsEvidence = PRESENCE_BUCKETS.has(excelBucket) && !hasPunchEvidence(xd)
                const resolvable = statusConflict && !!OVERRIDE_TARGET_FOR_BUCKET[excelBucket] && !isExemptTarget && !needsEvidence
                const blockerReason = resolvable ? null
                    : !statusConflict ? null
                    : isExemptTarget ? EXEMPT_BLOCKER_REASON(excelBucket)
                    : needsEvidence ? `Report says ${excelBucket} with no arrived/departure time at all — nothing backs up the claim, so it isn't auto-applied. Confirm what actually happened (approved leave, attendance-exempt, or a genuinely missed punch) and set it manually if needed.`
                    : blockerReasonFor(excelBucket, sysBucket)

                if (!excelArrived && !excelDeparture && !sysArrived && !sysDeparture && !statusConflict) continue // nothing to review

                rows.push({
                    employeeID: emp._id.toString(),
                    empCode: emp.empCode,
                    biometricCode: xe.empCode,
                    name: `${emp.firstname}${emp.lastname ? " " + emp.lastname : ""}`.trim() || xe.name,
                    day,
                    date: new Date(Date.UTC(y, m - 1, day)).toISOString().slice(0, 10),
                    excelStatus: xd.status || "",
                    excelArrived, excelDeparture,
                    sysArrived, sysDeparture, sysStatus,
                    isDifferent,
                    statusConflict,
                    resolvable,
                    suggestedOverride: resolvable ? OVERRIDE_TARGET_FOR_BUCKET[excelBucket] : null,
                    blockerReason,
                })
            }
        }
        rows.sort((a, b) => a.name.localeCompare(b.name) || a.day - b.day)

        return res.status(200).json({
            success: true,
            data: {
                organizationID, month: m, year: y,
                sheetUsed, availableSheets,
                rows,
                unmatched,
                counts: {
                    totalRows: rows.length,
                    different: rows.filter(r => r.isDifferent).length,
                    same: rows.filter(r => !r.isDifferent && !r.statusConflict).length,
                    statusConflicts: rows.filter(r => r.statusConflict).length,
                    blockers: rows.filter(r => r.statusConflict && !r.resolvable).length,
                    matchedEmployees: matched.length,
                    unmatchedEmployees: unmatched.length,
                },
            },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// POST /attendance/import-realtime/commit
// Body: { organizationID, rows: [{employeeID, date, arrived, departure}], statusOverrides: [{employeeID, date, overrideStatus}] }
// Applies exactly what's given — the frontend has already shown the reviewer same-vs-
// different (and every status conflict, resolvable or not) and let them edit/decide, so this
// endpoint trusts the list. `rows` become each day's single punch pair (tagged as a
// Biometric-sourced log — same provenance as a live device sync, just delivered as a monthly
// file). `statusOverrides` go through the SAME applyAttendanceOverride() core the manual
// single/bulk override screens use, so leave-balance/arrear side effects stay consistent.
export const HandleCommitRealtimeAttendance = async (req, res) => {
    try {
        const { organizationID, rows = [], statusOverrides = [] } = req.body
        if (!organizationID) return res.status(400).json({ success: false, message: "Organization ID is required" })
        if (rows.length === 0 && statusOverrides.length === 0) {
            return res.status(400).json({ success: false, message: "Nothing to import" })
        }
        if (!(await authorizeOrgAccess(req, organizationID))) {
            return res.status(403).json({ success: false, message: "Unauthorized: You can only import for your organization or its descendants." })
        }

        const org = await Organization.findById(organizationID).select("timezone").lean()
        if (!org) return res.status(404).json({ success: false, message: "Organization not found" })
        const tz = org.timezone || "Asia/Kolkata"

        // Scope every employeeID to the SAME group tree the preview matched against — a
        // row referencing an employee outside it (tampered payload, stale client state)
        // simply won't resolve below and is reported as "not found", never applied.
        const orgTreeIds = await fetchEntireTreeIds(organizationID)
        const empIds = [...new Set([...rows, ...statusOverrides].map(r => r.employeeID))]
        const employees = await Employee.find({ _id: { $in: empIds }, organizationID: { $in: orgTreeIds } })
            .select("_id organizationID firstname lastname empCode").lean()
        const empOrgMap = new Map(employees.map(e => [e._id.toString(), e.organizationID]))
        const empInfoMap = new Map(employees.map(e => [e._id.toString(), { name: `${e.firstname}${e.lastname ? " " + e.lastname : ""}`.trim(), empCode: e.empCode }]))

        // Pre-fetch existing logs for every (employee, date) this import touches — needed
        // BOTH for a real audit before/after AND to decide, per FIELD, whether a value
        // actually needs to change (see resolveField below): "the row is different" only
        // means at least one of arrived/departure differs, never both automatically.
        const existingDocs = rows.length
            ? await Attendance.find({
                employee: { $in: rows.map(r => r.employeeID) },
                date: { $in: rows.map(r => normalizeDate(r.date)) },
            }).select("employee date logs").lean()
            : []
        const existingByKey = new Map(existingDocs.map(d => [`${d.employee}_${normalizeDate(d.date).toISOString()}`, d]))
        const fmtLog = (logs) => (logs || []).map(l => `${l.checkIn ? new Date(l.checkIn).toISOString() : "—"}→${l.checkOut ? new Date(l.checkOut).toISOString() : "—"}`).join(", ") || "no logs"

        // First-checkIn / last-checkOut across a day's existing logs — same reduction the
        // preview endpoint uses, so "does this match the report" is judged identically here.
        const extractExisting = (logs) => {
            let firstIn = null, lastOut = null
            for (const log of (logs || [])) {
                if (log.checkIn) { const t = new Date(log.checkIn); if (!firstIn || t < firstIn) firstIn = t }
                if (log.checkOut) { const t = new Date(log.checkOut); if (!lastOut || t > lastOut) lastOut = t }
            }
            return { firstIn, lastOut }
        }
        const closeEnough = (a, b) => {
            const am = timeStringToMinutes(a), bm = timeStringToMinutes(b)
            if (am === null && bm === null) return true
            if (am === null || bm === null) return false
            return Math.abs(am - bm) <= 1
        }

        const actorLabel = req.AdminId ? "Admin" : (req.HRid ? "HR" : "System")
        const operations = []
        const auditRows = [] // parallel to `operations` — old/new for the per-row logAction below
        const skipped = []

        for (const row of rows) {
            const { employeeID, date, arrived, departure } = row
            if (!employeeID || !date || (!arrived && !departure)) { skipped.push({ employeeID, date, reason: "No time value" }); continue }
            const empOrgId = empOrgMap.get(employeeID)
            if (!empOrgId) { skipped.push({ employeeID, date, reason: "Employee not found" }); continue }

            const existing = existingByKey.get(`${employeeID}_${normalizeDate(date).toISOString()}`)
            const { firstIn: existingIn, lastOut: existingOut } = extractExisting(existing?.logs)
            const existingInStr = existingIn ? minutesToHHMM(zonedMinutesOfDay(existingIn, tz)) : null
            const existingOutStr = existingOut ? minutesToHHMM(zonedMinutesOfDay(existingOut, tz)) : null

            // Per FIELD, not per row: a blank report value means "the report has nothing to
            // say here" — keep whatever the system already has, never erase a real checkout
            // just because this day's report cell happened to be empty. A report value that
            // matches (±1 min) keeps the system's EXACT original instant (zero rounding
            // drift); only a genuinely different value is actually replaced.
            const resolveField = (reportVal, existingDate, existingStr) => {
                if (!reportVal) return existingDate || null
                if (existingDate && closeEnough(reportVal, existingStr)) return existingDate
                const naive = buildNaivePunchString(date, reportVal)
                return naive ? parsePunchTime(naive, tz) : (existingDate || null)
            }

            const checkIn = resolveField(arrived, existingIn, existingInStr)
            const checkOut = resolveField(departure, existingOut, existingOutStr)
            if (!checkIn) { skipped.push({ employeeID, date, reason: "Invalid arrived time" }); continue }

            const newLog = {
                checkIn, checkOut,
                checkInSource: "Biometric", checkOutSource: checkOut ? "Biometric" : "Manual",
                isManual: false, markedBy: `Import (${actorLabel})`,
            }
            operations.push({
                updateOne: {
                    filter: { employee: employeeID, date: normalizeDate(date) },
                    update: { $set: { logs: [newLog], organizationID: empOrgId } },
                    upsert: true,
                },
            })
            auditRows.push({ employeeID, date, empOrgId, oldLogs: existing?.logs || [], newLog, attendanceId: existing?._id || null })
        }

        const result = operations.length
            ? await Attendance.bulkWrite(operations)
            : { modifiedCount: 0, upsertedCount: 0 }

        // One audit entry PER DAY actually written — the aggregate summary logAction below
        // still exists for a quick "what happened in this run" glance, but a payroll-facing
        // correction needs a real per-employee/per-date trail, not just a total row count.
        for (const a of auditRows) {
            const info = empInfoMap.get(a.employeeID) || { name: "Unknown", empCode: null }
            logAction(req, "BULK_IMPORT", "Attendance", a.attendanceId, "Attendance",
                { logs: fmtLog(a.oldLogs) },
                { logs: fmtLog([a.newLog]) },
                `Realtime import: ${info.name}${info.empCode ? ` (${info.empCode})` : ""} — ${a.date} logs ${a.attendanceId ? "corrected" : "created"} from device report`,
                { organizationID: a.empOrgId })
        }

        // Status overrides — re-fetch the employee doc per iteration (applyAttendanceOverride
        // mutates + saves employee.leaveBalance/leaverequest for a Half-Day auto-leave; a
        // hoisted/shared doc would lose an earlier iteration's balance deduction on save).
        const actor = {
            markedBy: req.Role || (req.AdminId ? "Admin" : "HR"),
            markedByID: req.AdminId || req.HRid || req.EMid,
            createdByModel: req.AdminId ? "Admin" : req.HRid ? "HumanResources" : "Employee",
        }
        const ALLOWED_OVERRIDE_STATUSES = new Set(Object.values(OVERRIDE_TARGET_FOR_BUCKET))
        let overridesApplied = 0
        for (const ov of statusOverrides) {
            const { employeeID, date, overrideStatus } = ov
            if (!employeeID || !date || !ALLOWED_OVERRIDE_STATUSES.has(overrideStatus)) {
                skipped.push({ employeeID, date, reason: `Unsupported override status "${overrideStatus}"` }); continue
            }
            if (!empOrgMap.has(employeeID)) { skipped.push({ employeeID, date, reason: "Employee not found" }); continue }
            try {
                const employee = await Employee.findById(employeeID)
                await applyAttendanceOverride(employee, date, { overrideStatus, reason: "Import Realtime Attendance — report/system status conflict" }, actor, req)
                overridesApplied++
            } catch (err) {
                skipped.push({ employeeID, date, reason: err.message })
            }
        }

        logAction(req, "BULK_IMPORT", "Attendance", null, "Attendance", {},
            { updated: result.modifiedCount, created: result.upsertedCount, statusOverrides: overridesApplied, skipped: skipped.length },
            `Imported realtime attendance report: ${result.upsertedCount} created, ${result.modifiedCount} updated, ${overridesApplied} status override(s)`,
            { organizationID })

        return res.status(200).json({
            success: true,
            message: `Updated ${result.modifiedCount}, created ${result.upsertedCount}, applied ${overridesApplied} status override(s).`,
            data: { updated: result.modifiedCount, created: result.upsertedCount, overridesApplied, skipped },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}
