import { Incentive } from "../models/Incentive.model.js"
import { IncentiveType } from "../models/IncentiveType.model.js"
import { Employee } from "../models/Employee.model.js"
import { SalaryCalculation } from "../models/SalaryCalculation.model.js"
import { resolveScopedOrgIds, resolveListOrgIds } from "../utils/orgScopeGuard.js"
import { logAction } from "../utils/logger.js"
import { buildOrgScope } from "./IncentiveType.controller.js"

// Hard block: once a period's SalaryCalculation is Locked (paid), any incentive create/edit/
// delete for that (employee, month, year) is rejected outright rather than silently going stale
// — the payslip already reflects a specific number, and Locked calcs are skipped by both
// Calculate and Revise, so a later incentive change would never reach it unnoticed. Unlock the
// period first (Salary Calculation page) to make incentive changes.
const isPeriodLocked = async (employeeID, month, year) => {
    const calc = await SalaryCalculation.findOne({ employee: employeeID, month, year }).select('isLocked').lean()
    return calc?.isLocked === true
}
const lockedMessage = (m, y) => `Salary for ${m}/${y} is already locked — unlock it on the Salary Calculation page before changing incentives for this period.`

// Parses a client-supplied "Already Paid" date. An invalid string (bad manual input, a stray
// non-date query param) must fail loudly — assigning an Invalid Date to a Mongoose Date path
// silently persists as null, which would look identical to "never set" and hide the corruption.
// Returns { error } when unparseable so callers can 400 instead of saving garbage.
const parsePaidDate = (value) => {
    if (!value) return { date: new Date() }
    const d = new Date(value)
    if (isNaN(d.getTime())) return { error: "alreadyPaidAt must be a valid date" }
    return { date: d }
}

// Shared: resolves IncentiveType by name for the given org scope (own + ancestor/descendant
// orgs + system defaults) — reuses the SAME buildOrgScope the /incentive-type/active picker
// uses, so a type visible in the dropdown/template can never be rejected here as "unknown"
// (that mismatch is exactly what broke imports for a child org's employees against a type
// created on the parent org).
// Returns { type, error } — error is a user-facing string when the name is unknown.
const resolveType = async (typeName, organizationID) => {
    const nameTrimmed = (typeName || "").trim()
    if (!nameTrimmed) return { type: null, error: "Incentive type is required" }
    const orgIds = await buildOrgScope(organizationID)
    const type = await IncentiveType.findOne({
        name: { $regex: new RegExp(`^${nameTrimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        isActive: true,
        $or: [{ organizationID: { $in: orgIds } }, { isSystemDefault: true }]
    }).lean()
    if (!type) {
        return { type: null, error: `Unknown incentive type "${nameTrimmed}". Configure it via Incentive Types page first.` }
    }
    return { type, error: null }
}

// POST /api/v1/incentive
// Create one (or N when vesting is enabled) incentive records for a single employee.
// Same endpoint doubles as the edit — pass incentiveID to update that one existing row instead.
//
// Body (create):
//   employeeID       (required) — whose incentive
//   incentiveTypeName (required) — matches an active IncentiveType
//   amount           (required for Monthly types, non-zero) — total amount; when spreading, divided across months
//   rate             (required for Daily types instead of amount) — per-day rate
//   dayCount         (required for Daily+Manual types) — days this rate applies to; amount = rate*dayCount.
//                    Omitted for Daily+AutoAttendance — the engine resolves it from Present Days at Calculate time.
//   month, year      (required) — starting period
//   remarks          (optional)
//   spreadMonths     (optional, default 1) — 2+ = vesting; creates consecutive monthly records. Monthly types only.
//
// Body (edit — incentiveID present): only amount/remarks/date are mutable; employee, type,
// month and year stay fixed (delete + re-add if those are wrong).
//   incentiveID      (required) — the existing Incentive doc's _id
//   amount           (required, non-zero)
//   remarks, date    (optional)
export const HandleCreateIncentive = async (req, res) => {
    try {
        const { incentiveID, employeeID, incentiveTypeName, amount, rate, dayCount, month, year, remarks, spreadMonths, date, includeInSalaryCalc, alreadyPaidAt } = req.body

        // ─── Edit path: an existing row's _id was sent — update that ONE document in place,
        // not upsert-by-(employee,month,year,type). That composite key isn't unique for
        // allowMultipleEntriesPerMonth types (Daily Log, bulk grid can hold several rows under
        // it), so upserting by it here could silently overwrite a sibling entry instead of the
        // one the user actually opened. Employee/type stay fixed — delete + re-add for those.
        if (incentiveID) {
            const existing = await Incentive.findById(incentiveID)
            if (!existing) return res.status(404).json({ success: false, message: "Incentive entry not found" })
            if (!req.AdminId && req.ORGID) {
                const allowed = [...(await resolveScopedOrgIds(req))]
                if (!allowed.includes(String(existing.organizationID))) {
                    return res.status(403).json({ success: false, message: "Not authorized for this entry's organization" })
                }
            }
            if (await isPeriodLocked(existing.employee, existing.month, existing.year)) {
                return res.status(400).json({ success: false, message: lockedMessage(existing.month, existing.year) })
            }
            const amt = Number(amount)
            if (!Number.isFinite(amt) || amt <= 0) {
                return res.status(400).json({ success: false, message: "amount must be a positive number" })
            }
            existing.amount = amt
            if (remarks !== undefined) existing.remarks = remarks || ""
            if (date !== undefined) existing.date = date || null
            if (includeInSalaryCalc !== undefined) {
                const wasIncluded = existing.includeInSalaryCalc !== false
                existing.includeInSalaryCalc = includeInSalaryCalc !== false
                if (existing.includeInSalaryCalc) {
                    existing.alreadyPaidAt = null
                } else if (alreadyPaidAt !== undefined) {
                    // Explicit date given (inline Paid-At picker) — always honor it.
                    const { date: paidDate, error: paidDateError } = parsePaidDate(alreadyPaidAt)
                    if (paidDateError) return res.status(400).json({ success: false, message: paidDateError })
                    existing.alreadyPaidAt = paidDate
                } else if (wasIncluded) {
                    // Genuine In-Payroll → Already-Paid transition, no explicit date — stamp now.
                    existing.alreadyPaidAt = new Date()
                }
                // else: was already "Already Paid" and stays so with no explicit date (e.g. an
                // amount/remarks-only resave from EditIncentiveEntryDialog, which always resends
                // the current includeInSalaryCalc value) — leave the existing paid date untouched.
            } else if (alreadyPaidAt !== undefined && existing.includeInSalaryCalc === false) {
                // Correcting just the paid date, independent of the payroll toggle.
                const { date: paidDate, error: paidDateError } = parsePaidDate(alreadyPaidAt)
                if (paidDateError) return res.status(400).json({ success: false, message: paidDateError })
                existing.alreadyPaidAt = paidDate
            }
            await existing.save()

            logAction(req, "UPDATE", "Incentive", existing._id, "Incentive", null,
                { amount: amt, remarks: existing.remarks, date: existing.date, includeInSalaryCalc: existing.includeInSalaryCalc, alreadyPaidAt: existing.alreadyPaidAt },
                `Incentive "${existing.incentiveTypeName || 'Other'}" entry updated to ₹${amt}`)

            return res.status(200).json({ success: true, message: "Incentive entry updated.", created: 0, updated: 1, recordCount: 1 })
        }

        // ─── Validate inputs ─────────────────────────────────────────────
        if (!employeeID) return res.status(400).json({ success: false, message: "employeeID is required" })
        const m = parseInt(month), y = parseInt(year)
        if (!m || m < 1 || m > 12) return res.status(400).json({ success: false, message: "month must be 1–12" })
        if (!y || y < 2000 || y > 2100) return res.status(400).json({ success: false, message: "year is out of range" })

        // ─── Resolve employee + org access check ─────────────────────────
        const employee = await Employee.findById(employeeID).select("organizationID firstname lastname").lean()
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" })

        if (!req.AdminId && req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowed = [...(await resolveScopedOrgIds(req))]
            if (!allowed.includes(String(employee.organizationID))) {
                return res.status(403).json({ success: false, message: "Not authorized for this employee's organization" })
            }
        }

        if (await isPeriodLocked(employeeID, m, y)) {
            return res.status(400).json({ success: false, message: lockedMessage(m, y) })
        }

        // ─── Validate type against dynamic catalog ───────────────────────
        const { type, error: typeErr } = await resolveType(incentiveTypeName, employee.organizationID)
        if (typeErr) return res.status(400).json({ success: false, message: typeErr })

        // ─── Resolve amount/rate/dayCount per the type's frequency ───────
        // Daily/Weekly types don't vest — a per-day/week rate spread across months has no
        // natural meaning, so spreadMonths is forced to 1 for them. Weekly reuses the same
        // rate/dayCount fields as Daily (dayCount holds the week count) rather than adding
        // parallel ones; there is no AutoAttendance mode for Weekly — the engine only tracks
        // present DAYS, not weeks.
        const isRateBased = type.frequency === 'Daily' || type.frequency === 'Weekly'
        const isAutoAttendance = type.frequency === 'Daily' && type.dailyCalcMode === 'AutoAttendance'
        let amt, ratePerDay = null, resolvedDayCount = null
        if (isAutoAttendance) {
            ratePerDay = Number(rate)
            if (!Number.isFinite(ratePerDay) || ratePerDay <= 0) {
                return res.status(400).json({ success: false, message: "rate must be a positive number" })
            }
            amt = 0 // resolved by the salary engine at Calculate time from Present Days
        } else if (isRateBased) {
            ratePerDay = Number(rate)
            resolvedDayCount = Number(dayCount)
            if (!Number.isFinite(ratePerDay) || ratePerDay <= 0) {
                return res.status(400).json({ success: false, message: "rate must be a positive number" })
            }
            if (!Number.isFinite(resolvedDayCount) || resolvedDayCount <= 0) {
                return res.status(400).json({ success: false, message: "dayCount must be a positive number" })
            }
            amt = Math.round(ratePerDay * resolvedDayCount * 100) / 100
        } else {
            amt = Number(amount)
            if (!Number.isFinite(amt) || amt <= 0) {
                return res.status(400).json({ success: false, message: "amount must be a positive number. For clawbacks/recoveries, use the Arrears module." })
            }
        }
        const spread = isRateBased ? 1 : Math.max(1, parseInt(spreadMonths) || 1)
        if (spread > 24) return res.status(400).json({ success: false, message: "spreadMonths cannot exceed 24" })

        // ─── Build per-month records (vesting splits equally; last slice absorbs rounding) ─
        const perSliceRaw = amt / spread
        const perSlice = Math.round(perSliceRaw * 100) / 100
        const lastSlice = Math.round((amt - perSlice * (spread - 1)) * 100) / 100

        const records = []
        for (let i = 0; i < spread; i++) {
            let rm = m + i
            let ry = y
            while (rm > 12) { rm -= 12; ry += 1 }
            records.push({
                employee: employeeID,
                organizationID: employee.organizationID,
                month: rm,
                year: ry,
                amount: (i === spread - 1 && spread > 1) ? lastSlice : perSlice,
                rate: ratePerDay,
                dayCount: resolvedDayCount,
                isAutoAttendance,
                incentiveTypeName: type.name,
                isTaxable: type.isTaxable !== false,
                direction: type.direction === 'debit' ? 'debit' : 'credit',
                payslipDisplayMode: type.payslipDisplayMode === 'Itemized' ? 'Itemized' : 'Summed',
                includeInSalaryCalc: includeInSalaryCalc !== false,
                alreadyPaidAt: includeInSalaryCalc === false ? new Date() : null,
                remarks: remarks || "",
                createdByType: req.AdminId ? "Admin" : "HR",
                createdById: req.AdminId || req.HRid
            })
        }

        // ─── Write: types that allow multiple entries per month always insert; others upsert
        // by (employee, month, year, type) so a retry doesn't duplicate ───
        let created = 0, updated = 0
        if (type.allowMultipleEntriesPerMonth) {
            const inserted = await Incentive.insertMany(records)
            created = inserted.length
        } else {
            const ops = records.map(r => ({
                updateOne: {
                    filter: {
                        employee: r.employee, month: r.month, year: r.year,
                        incentiveTypeName: r.incentiveTypeName
                    },
                    update: { $set: r },
                    upsert: true
                }
            }))
            const result = await Incentive.bulkWrite(ops)
            created = result.upsertedCount || 0
            updated = result.modifiedCount || 0
        }

        logAction(req, "CREATE", "Incentive", null, "Incentive", null,
            {
                employee: employeeID, type: type.name, direction: type.direction, amount: amt,
                rate: ratePerDay, dayCount: resolvedDayCount, isAutoAttendance,
                spreadMonths: spread, created, updated
            },
            `Incentive "${type.name}" ${spread > 1 ? `spread across ${spread} months` : `for ${m}/${y}`}: ${amt} for ${employee.firstname} ${employee.lastname || ''}`)

        return res.status(201).json({
            success: true,
            message: spread > 1
                ? `${spread}-month vesting created (${created} new, ${updated} updated). Total ₹${amt}.`
                : `Incentive created${updated ? " (existing record updated)" : ""}.`,
            created, updated,
            recordCount: records.length
        })
    } catch (error) {
        console.error("HandleCreateIncentive error:", error)
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Shared core for every bulk-write path (grid entry AND file import): validates, resolves the
// employees + the ONE catalog type all rows share, and upserts Incentive records with the same
// field shape every time — this is the single place that decides amount>0, `direction`, and
// `isTaxable`, so no caller can drift from another (see [[project_four_module_parity_build]]-style
// audit note: HandleBulkImportIncentives used to hand-roll this separately and silently dropped
// `direction`, which flipped debit-type incentives into credits for anyone importing via CSV).
// Args: { incentiveTypeName, month, year, rows: [{employeeID, amount|rate|dayCount, remarks?,
//        includeInSalaryCalc?, alreadyPaidAt?}], skipExisting, req } — alreadyPaidAt is optional
// and only used when includeInSalaryCalc is false on that row; omit it to keep an already-paid
// row's existing timestamp untouched on a resubmit, or to auto-stamp now on a fresh transition.
// Returns: { error } on validation failure, else { type, results } where results matches the
// existing per-row response shape ({created, updated, skipped, failed, perRow}).
export const createIncentivesForType = async ({ incentiveTypeName, month, year, rows, skipExisting, req }) => {
    if (!incentiveTypeName) return { error: "incentiveTypeName is required" }
    if (!Array.isArray(rows) || rows.length === 0) {
        return { error: "rows must be a non-empty array of { employeeID, amount }" }
    }
    const m = parseInt(month), y = parseInt(year)
    if (!m || m < 1 || m > 12) return { error: "month must be 1–12" }
    if (!y || y < 2000 || y > 2100) return { error: "year out of range" }

    // Resolve all employees named on ANY row (not just "clean" ones — cleanliness depends on
    // the type's frequency, which we don't know yet) and verify org access.
    const rawEmpIds = [...new Set(rows.filter(r => r.employeeID).map(r => String(r.employeeID)))]
    const employees = await Employee.find({ _id: { $in: rawEmpIds } })
        .select('organizationID firstname lastname').lean()
    const empMap = new Map(employees.map(e => [String(e._id), e]))

    let allowedOrgIds = null
    if (!req.AdminId && req.ORGID) {
        // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
        allowedOrgIds = await resolveScopedOrgIds(req)
    }

    // Resolve type once — all rows share the same type, so a single catalog lookup is enough.
    // Pick any one of the employees' orgs for type scoping (system defaults match across orgs).
    const sampleOrgID = employees[0]?.organizationID
    const { type, error: typeErr } = await resolveType(incentiveTypeName, sampleOrgID)
    if (typeErr) return { error: typeErr }

    const isRateBased = type.frequency === 'Daily' || type.frequency === 'Weekly'
    const isAutoAttendance = type.frequency === 'Daily' && type.dailyCalcMode === 'AutoAttendance'

    // Filter out blank rows up front so HR can pre-fill the grid loosely. What counts as
    // "blank" depends on the type: Monthly needs amount>0, Daily/Weekly+Manual needs rate &
    // dayCount, Daily+AutoAttendance needs only rate (dayCount is resolved later from Present Days).
    const cleanRows = rows.filter(r => {
        if (!r.employeeID) return false
        if (isAutoAttendance) return Number.isFinite(Number(r.rate)) && Number(r.rate) > 0
        if (isRateBased) return Number.isFinite(Number(r.rate)) && Number(r.rate) > 0
            && Number.isFinite(Number(r.dayCount)) && Number(r.dayCount) > 0
        return Number.isFinite(Number(r.amount)) && Number(r.amount) > 0
    })
    if (cleanRows.length === 0) {
        return { error: isRateBased ? "No rows with a positive rate and employee — nothing to create" : "No rows with a positive amount and employee — nothing to create" }
    }
    const empIds = [...new Set(cleanRows.map(r => String(r.employeeID)))]

    // Hard block: skip (not abort the whole batch) any employee whose SalaryCalculation for
    // this period is already Locked — see isPeriodLocked's doc comment. One query for the
    // whole batch rather than per-row.
    const lockedEmpIds = new Set(
        (await SalaryCalculation.find({ employee: { $in: empIds }, month: m, year: y, isLocked: true })
            .select('employee').lean())
            .map(c => String(c.employee))
    )

    // Pre-load existing records for this period+type so we can decide create vs update without
    // hitting the unique-index race per row. Only relevant for single-entry-per-month types —
    // multi-entry types always insert, so existing rows are irrelevant to the write decision.
    const existingByEmp = new Map()
    if (!type.allowMultipleEntriesPerMonth) {
        const existing = await Incentive.find({
            employee: { $in: empIds }, month: m, year: y,
            incentiveTypeName: type.name
        }).lean()
        for (const e of existing) existingByEmp.set(String(e.employee), e)
    }

    const results = { created: 0, updated: 0, skipped: 0, failed: 0, perRow: [] }
    const ops = []

    for (const r of cleanRows) {
        const empID = String(r.employeeID)
        const emp = empMap.get(empID)
        if (!emp) {
            results.failed++
            results.perRow.push({ employeeID: empID, status: 'failed', reason: 'Employee not found' })
            continue
        }
        if (allowedOrgIds && !allowedOrgIds.has(String(emp.organizationID))) {
            results.failed++
            results.perRow.push({ employeeID: empID, status: 'failed', reason: 'Not authorized for this employee\'s organization' })
            continue
        }
        if (lockedEmpIds.has(empID)) {
            results.failed++
            results.perRow.push({ employeeID: empID, status: 'failed', reason: lockedMessage(m, y) })
            continue
        }
        const had = existingByEmp.get(empID)
        if (had && skipExisting && !type.allowMultipleEntriesPerMonth) {
            results.skipped++
            results.perRow.push({ employeeID: empID, status: 'skipped', reason: `Already has ₹${had.amount} for this period` })
            continue
        }

        // Same three-way precedence as HandleCreateIncentive's edit branch: an explicit date on
        // THIS row always wins (the inline Paid-At picker); otherwise keep an already-paid row's
        // existing timestamp untouched (this same $set runs on every resubmit of the whole sheet,
        // including rows the user didn't touch); otherwise a genuine In-Payroll → Already-Paid
        // transition with no explicit date stamps now.
        let paidDate = null
        if (r.includeInSalaryCalc === false) {
            if (r.alreadyPaidAt !== undefined) {
                const { date: parsed, error: paidDateError } = parsePaidDate(r.alreadyPaidAt)
                if (paidDateError) {
                    results.failed++
                    results.perRow.push({ employeeID: empID, status: 'failed', reason: paidDateError })
                    continue
                }
                paidDate = parsed
            } else {
                paidDate = (had && had.includeInSalaryCalc === false) ? had.alreadyPaidAt : new Date()
            }
        }

        let amt, ratePerDay = null, resolvedDayCount = null
        if (isAutoAttendance) {
            ratePerDay = Number(r.rate)
            amt = 0 // resolved by the salary engine at Calculate time from Present Days
        } else if (isRateBased) {
            ratePerDay = Number(r.rate)
            resolvedDayCount = Number(r.dayCount)
            amt = Math.round(ratePerDay * resolvedDayCount * 100) / 100
        } else {
            amt = Number(r.amount)
        }

        const record = {
            employee: empID,
            organizationID: emp.organizationID,
            month: m, year: y,
            amount: amt,
            rate: ratePerDay,
            dayCount: resolvedDayCount,
            isAutoAttendance,
            incentiveTypeName: type.name,
            isTaxable: type.isTaxable !== false,
            direction: type.direction === 'debit' ? 'debit' : 'credit',
            payslipDisplayMode: type.payslipDisplayMode === 'Itemized' ? 'Itemized' : 'Summed',
            includeInSalaryCalc: r.includeInSalaryCalc !== false,
            alreadyPaidAt: paidDate,
            remarks: r.remarks || '',
            createdByType: req.AdminId ? "Admin" : "HR",
            createdById: req.AdminId || req.HRid
        }

        if (type.allowMultipleEntriesPerMonth) {
            ops.push({ insertOne: { document: record } })
        } else {
            ops.push({
                updateOne: {
                    filter: { employee: empID, month: m, year: y, incentiveTypeName: type.name },
                    update: { $set: record },
                    upsert: true
                }
            })
        }
        results.perRow.push({
            employeeID: empID,
            status: type.allowMultipleEntriesPerMonth ? 'created' : (had ? 'updated' : 'created'),
            amount: amt,
            previous: had?.amount
        })
    }

    if (ops.length > 0) {
        const writeRes = await Incentive.bulkWrite(ops)
        results.created = (writeRes.upsertedCount || 0) + (writeRes.insertedCount || 0)
        results.updated = writeRes.modifiedCount || 0
    }

    logAction(req, "CREATE", "Incentive", null, "Incentive", null,
        {
            type: type.name, direction: type.direction, frequency: type.frequency,
            dailyCalcMode: type.frequency === 'Daily' ? type.dailyCalcMode : undefined,
            month: m, year: y, summary: results
        },
        `Bulk ${type.direction === 'debit' ? 'deduction' : 'incentive'} "${type.name}" for ${m}/${y}: ${results.created} created, ${results.updated} updated, ${results.skipped} skipped, ${results.failed} failed`)

    return { type, results }
}

// POST /api/v1/incentive/bulk
// Create same incentive type for many employees in one shot.
// Body:
//   incentiveTypeName (required) — must resolve in catalog (own org or system)
//   month, year       (required)
//   rows              (required) — [{ employeeID, amount, remarks?, includeInSalaryCalc?,
//                                  alreadyPaidAt? }, …] amounts must be > 0
//   skipExisting      (optional) — when true, employees who already have this type for this period are skipped
//                                  instead of overwritten (default: overwrite)
//
// Returns per-row outcomes so the dialog can show which were created vs updated vs skipped vs failed.
export const HandleBulkCreateIncentives = async (req, res) => {
    try {
        const { incentiveTypeName, month, year, rows, skipExisting } = req.body
        const { error, results } = await createIncentivesForType({ incentiveTypeName, month, year, rows, skipExisting, req })
        if (error) return res.status(400).json({ success: false, message: error })

        return res.status(201).json({
            success: true,
            message: `${results.created} created · ${results.updated} updated · ${results.skipped} skipped · ${results.failed} failed`,
            data: results
        })
    } catch (error) {
        console.error("HandleBulkCreateIncentives error:", error)
        return res.status(500).json({ success: false, message: error.message })
    }
}

// DELETE /api/v1/incentive/:id — remove one incentive record
export const HandleDeleteIncentive = async (req, res) => {
    try {
        const { id } = req.params
        const incentive = await Incentive.findById(id)
        if (!incentive) return res.status(404).json({ success: false, message: "Incentive not found" })

        if (!req.AdminId && req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowed = [...(await resolveScopedOrgIds(req))]
            if (!allowed.includes(String(incentive.organizationID))) {
                return res.status(403).json({ success: false, message: "Not authorized" })
            }
        }

        if (await isPeriodLocked(incentive.employee, incentive.month, incentive.year)) {
            return res.status(400).json({ success: false, message: lockedMessage(incentive.month, incentive.year) })
        }

        const snap = incentive.toObject()
        await incentive.deleteOne()
        logAction(req, "DELETE", "Incentive", id, "Incentive", snap, null,
            `Incentive "${incentive.incentiveTypeName}" ${incentive.month}/${incentive.year} deleted`)
        return res.status(200).json({ success: true, message: "Incentive deleted" })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// GET /api/v1/incentive?employeeID=&month=&year=&dateOnly=&organizationID=
// List incentives for a period (used to show what's already added). dateOnly=true restricts to
// day-wise "Daily Log" entries (date != null) — used by the Daily Incentive Log page, which
// otherwise would also show ordinary Monthly/Daily-rate incentives mixed in. organizationID is
// an explicit UI-picked filter (own subtree for Admin, narrowed within scope for HR) — see
// resolveListOrgIds for the exact semantics.
export const HandleListIncentives = async (req, res) => {
    try {
        const { employeeID, month, year, dateOnly, organizationID } = req.query
        const query = {}
        if (employeeID) query.employee = employeeID
        if (month) query.month = parseInt(month)
        if (year) query.year = parseInt(year)
        if (dateOnly === 'true') query.date = { $ne: null }

        // Org scope — own tree ∪ explicit multi-org grant, narrowed by an explicit organizationID
        // filter when one is picked; null means "no filter" (Admin, nothing picked).
        const orgIds = await resolveListOrgIds(req, organizationID)
        if (orgIds) query.organizationID = { $in: orgIds }

        const list = await Incentive.find(query)
            .populate("employee", "firstname lastname empCode")
            .sort(dateOnly === 'true' ? { date: -1 } : { year: -1, month: -1, incentiveTypeName: 1 })
            .lean()
        return res.status(200).json({ success: true, data: list })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// POST /api/v1/incentive/daily-log
// A genuinely DIFFERENT amount per calendar day (e.g. day-wise sales commission) — distinct
// from a Daily-frequency IncentiveType's rate*dayCount, which assumes one constant rate for the
// whole month. One Incentive doc per non-blank day, each carrying that day's own `date`.
// Requires the type to already have allowMultipleEntriesPerMonth on — the whole point is many
// entries landing in one month, so a single-entry type would just overwrite itself day after day.
//
// Body:
//   employeeID       (required)
//   incentiveTypeName (required)
//   month, year      (required) — every entries[].day must fall inside this month
//   entries          (required) — [{ day: 1-31, amount }, …] — days with amount<=0 are skipped
//   remarks          (optional) — applied to every created entry
//   alreadyPaidAt    (optional) — only used when includeInSalaryCalc is false; defaults to now
//   (same "explicit date given — always honor it" contract as HandleCreateIncentive's edit branch)
export const HandleCreateDailyLog = async (req, res) => {
    try {
        const { employeeID, incentiveTypeName, month, year, entries, remarks, includeInSalaryCalc, alreadyPaidAt } = req.body
        if (!employeeID) return res.status(400).json({ success: false, message: "employeeID is required" })
        const m = parseInt(month), y = parseInt(year)
        if (!m || m < 1 || m > 12) return res.status(400).json({ success: false, message: "month must be 1–12" })
        if (!y || y < 2000 || y > 2100) return res.status(400).json({ success: false, message: "year is out of range" })
        if (!Array.isArray(entries) || entries.length === 0) {
            return res.status(400).json({ success: false, message: "entries must be a non-empty array of { day, amount }" })
        }

        const employee = await Employee.findById(employeeID).select("organizationID firstname lastname").lean()
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" })

        if (req.HRid && req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowed = [...(await resolveScopedOrgIds(req))]
            if (!allowed.includes(String(employee.organizationID))) {
                return res.status(403).json({ success: false, message: "Not authorized for this employee's organization" })
            }
        }

        if (await isPeriodLocked(employeeID, m, y)) {
            return res.status(400).json({ success: false, message: lockedMessage(m, y) })
        }

        const { type, error: typeErr } = await resolveType(incentiveTypeName, employee.organizationID)
        if (typeErr) return res.status(400).json({ success: false, message: typeErr })
        if (!type.allowMultipleEntriesPerMonth) {
            return res.status(400).json({
                success: false,
                message: `"${type.name}" doesn't allow multiple entries per month yet — turn that on for this type first (Incentive Types page), or day-wise entries would just overwrite each other.`
            })
        }

        const daysInMonth = new Date(y, m, 0).getDate()
        const cleanEntries = entries.filter(e => {
            const day = parseInt(e.day)
            const amt = Number(e.amount)
            return Number.isInteger(day) && day >= 1 && day <= daysInMonth && Number.isFinite(amt) && amt > 0
        })
        if (cleanEntries.length === 0) {
            return res.status(400).json({ success: false, message: "No entries with a valid day and positive amount — nothing to create" })
        }

        let paidDate = null
        if (includeInSalaryCalc === false) {
            const { date: parsed, error: paidDateError } = parsePaidDate(alreadyPaidAt)
            if (paidDateError) return res.status(400).json({ success: false, message: paidDateError })
            paidDate = parsed
        }

        const records = cleanEntries.map(e => ({
            employee: employeeID,
            organizationID: employee.organizationID,
            month: m, year: y,
            date: new Date(y, m - 1, parseInt(e.day)),
            amount: Math.round(Number(e.amount) * 100) / 100,
            incentiveTypeName: type.name,
            isTaxable: type.isTaxable !== false,
            direction: type.direction === 'debit' ? 'debit' : 'credit',
            payslipDisplayMode: type.payslipDisplayMode === 'Itemized' ? 'Itemized' : 'Summed',
            includeInSalaryCalc: includeInSalaryCalc !== false,
            alreadyPaidAt: paidDate,
            remarks: remarks || '',
            createdByType: req.AdminId ? "Admin" : "HR",
            createdById: req.AdminId || req.HRid
        }))

        const inserted = await Incentive.insertMany(records)

        logAction(req, "CREATE", "Incentive", null, "Incentive", null,
            { employee: employeeID, type: type.name, month: m, year: y, daysLogged: inserted.length, total: records.reduce((s, r) => s + r.amount, 0) },
            `Daily log "${type.name}" for ${m}/${y}: ${inserted.length} day(s) for ${employee.firstname} ${employee.lastname || ''}`)

        return res.status(201).json({
            success: true,
            message: `${inserted.length} day(s) logged.`,
            created: inserted.length
        })
    } catch (error) {
        console.error("HandleCreateDailyLog error:", error)
        return res.status(500).json({ success: false, message: error.message })
    }
}
