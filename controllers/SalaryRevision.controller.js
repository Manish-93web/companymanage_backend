import mongoose from "mongoose"
import { SalaryRevision } from "../models/SalaryRevision.model.js"
import { Salary } from "../models/Salary.model.js"
import { Employee } from "../models/Employee.model.js"
import { resolveScopedOrgIds, resolveListOrgIds } from "../utils/orgScopeGuard.js"
import { fetchDescendantOrganizationIds } from "../utils/hierarchy.js"
import { deputedInEmployeeIDs } from "../utils/assignmentResolver.js"
import { fillDeputedHostFields } from "../utils/deputationVisibility.js"
import { logAction } from "../utils/logger.js"
// Reused, not reimplemented: these are the exact calls HandleCreateSalary/HandleUpdateSalary
// make to price ctcMonthly/ctcAnnual/statutoryDeductions, so a record written by a revision
// carries the same figures a record written by the Salary dialog would.
import { computeSalaryCtc, employeeStatutoryFlags } from "./Salary.controller.js"
import {
    copySalaryLine,
    loadSetDocs,
    resolveRevisionLines,
    priceStructure,
    scaleStructureToCTC,
    sumEarningAmounts,
    targetCTCFromHike,
    round2,
} from "../services/SalaryRevisionCore.service.js"

// Elevated permission check: caller can edit/delete Approved or Rejected revisions
// only if they hold PAYROLL_REVISE_OVERRIDE (or are Admin via legacy bypass).
// `req.userPermissions` is attached by the `authorize` middleware.
const hasReviseOverride = (req) =>
    !!req.AdminId || (req.userPermissions || []).includes("PAYROLL_REVISE_OVERRIDE")

// Access: HR can only touch revisions for employees in their own org or descendants.
const ensureOrgAccess = async (req, employeeOrgID) => {
    if (!req.HRid || !req.ORGID) return true   // Admin bypass
    // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
    const allowed = await resolveScopedOrgIds(req)
    return allowed.has(String(employeeOrgID))
}

/**
 * Overwrite the employee's live Salary doc from a revision's structure.
 *
 * Shared by approve, bulk-approve, and the Approved-revision edit path so those three can
 * never drift — they all mean "make this structure the one payroll reads next".
 *
 * `salarySets` is written from the revision's own lines, which are ENGINE OUTPUT
 * (SalaryRevisionCore prices every draft before storing it), so the per-line flags that
 * decide how each `value` is read travel with them. Writing the raw submitted lines here is
 * what used to strip an employee's manual `formulaOverride` on the way through.
 */
const writeSalaryFromRevision = async (rev, { revert = false } = {}) => {
    const sets = revert ? rev.oldSalarySets : rev.newSalarySets
    const total = revert ? rev.oldTotalSalary : rev.newTotalSalary

    // Re-price the structure so every derived field on the record is written from the SAME
    // engine pass. This handler used to write `basicpay: ctc, bonuses: 0, deductions: 0,
    // netpay: ctc` — four fields whose stored meaning is set by HandleCreateSalary /
    // HandleUpdateSalary as (flat earnings, other earnings, deduction total, gross − deductions).
    // Cramming the gross into `basicpay` and calling the gross the `netpay` left every record
    // that had ever been revised describing itself differently from every record that hadn't,
    // with a `deductions: 0` on structures that plainly had deduction components.
    const setDocs = await loadSetDocs([sets])
    const priced = priceStructure(sets, setDocs, total || 0)

    // The recorded CTC and what the structure prices at TODAY should be the same number. They
    // drift when a SalarySet master changed between the request and the approval — deactivated,
    // retyped, or stripped of its calcType. Approval is not blocked (the structure on the
    // revision is still the intended one, and refusing here would strand it), but a payroll
    // figure quietly moving between request and approval is worth a line in the log.
    const recordedCTC = revert ? rev.oldCTC : rev.newCTC
    if (Math.abs(round2(priced.ctc) - round2(recordedCTC || 0)) > 1) {
        console.warn(`[SalaryRevision] ${rev._id}: recorded CTC ₹${recordedCTC} but the structure now prices at ₹${priced.ctc}. A salary component's master has changed since this revision was raised.`)
    }
    if (priced.warnings?.length) {
        console.warn(`[SalaryRevision] ${rev._id}: ${priced.warnings.map(w => w.message).join(' | ')}`)
    }

    // ctcMonthly / ctcAnnual / statutoryDeductions are the employer-cost figures the Salaries
    // list and its Breakdown modal read (utils/salaryListMeta.js). Nothing recomputed them
    // here, so after an approved revision the page kept showing the PRE-revision employer
    // cost — indefinitely, and with no indication it was stale. Both create and update have
    // always priced them on save; this is that same call.
    const ctcFigures = await computeSalaryCtc(
        rev.organizationID,
        priced.usedSets.length ? priced.usedSets : sets,
        await employeeStatutoryFlags(rev.employee)
    )

    // `currency` and `status` are read from the record, not hardcoded. Forcing "INR" silently
    // re-denominated a non-INR record, and forcing "Pending" walked back a Paid/Delayed
    // marker that somebody had set deliberately.
    const existing = await Salary.findOne({ employee: rev.employee, organizationID: rev.organizationID })
        .sort({ createdAt: -1 }).select("currency status").lean()

    return Salary.findOneAndUpdate(
        { employee: rev.employee, organizationID: rev.organizationID },
        {
            $set: {
                salarySets: priced.usedSets.length ? priced.usedSets : sets,
                basicpay: priced.basicpay,
                bonuses: priced.bonuses,
                deductions: priced.deductions,
                netpay: priced.netpay,
                // Carries the revision's own total instead of zeroing it. A structure
                // containing any '% of Total Salary' component is priced AS a percentage
                // of this number, so writing 0 here would resolve every such component to
                // ₹0 on the next payroll run — a full-salary loss with nothing logged.
                totalSalary: total || 0,
                ctcMonthly: ctcFigures?.ctcMonthly,
                ctcAnnual: ctcFigures?.ctcAnnual,
                statutoryDeductions: ctcFigures?.statutoryDeductions || [],
                currency: existing?.currency || "INR",
                status: existing?.status || "Pending",
            }
        },
        { upsert: !revert, new: true, sort: { createdAt: -1 } }
    )
}

/**
 * Build (but do not save) one revision from whatever the caller specified.
 *
 * Accepts three ways of saying what the new salary should be, in priority order:
 *   newSalarySets — explicit per-component rupees (the single Revise dialog, and any bulk
 *                   row HR edited by hand)
 *   targetCTC     — "put this person on ₹X", structure scaled proportionally
 *   hike          — "+10%" / "+₹3,000", resolved against the employee's current CTC
 *
 * Returns `{ error }` for anything the caller should see as a rejected row, never throws for
 * ordinary data problems — the bulk path needs every row's verdict in one pass to honour
 * all-or-none, so a row failing must not abort the loop.
 */
const buildRevisionDraft = async (req, {
    employeeID, newSalarySets, totalSalary, targetCTC, hike, effectiveFrom, reason,
}, { allowedOrgIds = null } = {}) => {
    const employee = await Employee.findById(employeeID)
        .select("firstname lastname empCode organizationID").lean()
    if (!employee) return { error: "Employee not found" }

    const inScope = allowedOrgIds
        ? allowedOrgIds.has(String(employee.organizationID))
        : await ensureOrgAccess(req, employee.organizationID)
    if (!inScope) return { error: "Not authorized for this employee's organization" }

    const currentSalary = await Salary.findOne({ employee: employeeID, organizationID: employee.organizationID })
        .sort({ createdAt: -1 }).lean()
    if (!currentSalary || !Array.isArray(currentSalary.salarySets) || currentSalary.salarySets.length === 0) {
        return { error: "No salary structure on record — create one before revising" }
    }

    const setDocs = await loadSetDocs([currentSalary.salarySets, newSalarySets])
    // Copied VERBATIM, never re-inferred. This is the rollback snapshot: the stored lines are
    // already engine output, so running the rupee-grid inference over them would rewrite a
    // genuine "50 meaning 50%" into "50 meaning ₹50" and a later revert would pay ₹50.
    const oldSalarySets = (currentSalary.salarySets || []).map(copySalaryLine)
    const oldTotalSalary = Number(currentSalary.totalSalary) || 0
    const oldCTC = sumEarningAmounts(oldSalarySets, setDocs)

    let priced, newTotal
    if (Array.isArray(newSalarySets) && newSalarySets.length > 0) {
        newTotal = totalSalary !== undefined && totalSalary !== null && totalSalary !== ""
            ? Number(totalSalary) || 0
            : oldTotalSalary
        const lines = resolveRevisionLines(newSalarySets, currentSalary.salarySets, setDocs)
        priced = priceStructure(lines, setDocs, newTotal)
    } else {
        const target = targetCTC !== undefined && targetCTC !== null && targetCTC !== ""
            ? Number(targetCTC) || 0
            : targetCTCFromHike(oldCTC, hike)
        if (!(target > 0)) return { error: "Enter a hike, or a target CTC greater than zero" }
        if (!(oldCTC > 0)) return { error: "Current CTC is zero — cannot scale it; set component amounts explicitly" }
        const scaled = scaleStructureToCTC(currentSalary.salarySets, setDocs, oldCTC, target, oldTotalSalary)
        newTotal = scaled.newTotalSalary
        priced = scaled
    }

    if (!(priced.ctc > 0)) {
        return { error: "The revised structure prices to ₹0 — check the component amounts" }
    }

    // Employer cost + the statutory lines this structure implies. Computed for the PREVIEW, not
    // only on approval, so the grid can show gross → deductions → statutory → net → CTC before
    // anybody commits. Never fatal: a missing StatutoryConfig returns null and the grid simply
    // shows "—" for those columns rather than blocking a revision over a display figure.
    let ctcFigures = null
    try {
        ctcFigures = await computeSalaryCtc(
            employee.organizationID,
            priced.usedSets,
            await employeeStatutoryFlags(employee),
        )
    } catch { ctcFigures = null }

    return {
        employee,
        oldCTC,
        newCTC: priced.ctc,
        ctcFigures,
        // Earnings only — `priced.ctc` is the same figure the grid already shows as New CTC,
        // but the grid needs gross separately to show what the deductions come OUT of.
        grossEarnings: round2((priced.basicpay || 0) + (priced.bonuses || 0)),
        oldTotalSalary,
        newTotalSalary: newTotal,
        oldSalarySets,
        newSalarySets: priced.usedSets,
        components: priced.components,
        // Surfaced, not swallowed. These are conditions that make the priced figure
        // untrustworthy (a component with no usable calcType prices to ₹0) or surprising
        // (a deactivated component still being paid). They do NOT block the revision — HR
        // may well be revising precisely to deal with one — but they must reach the screen.
        warnings: priced.warnings || [],
        draft: {
            employee: employeeID,
            organizationID: employee.organizationID,
            oldSalarySets,
            newSalarySets: priced.usedSets,
            oldCTC,
            newCTC: priced.ctc,
            oldTotalSalary,
            newTotalSalary: newTotal,
            effectiveFrom,
            reason: reason || "",
            status: "Pending",
            requestedBy: req.AdminId || req.HRid,
            requestedByModel: req.AdminId ? "Admin" : "HumanResources",
            requestedAt: new Date(),
        },
    }
}

/**
 * The two rules that stop a meaningless revision row being created. Shared by the single and
 * bulk paths so a batch can never write something the single form would have refused.
 */
const blockingRevisionConflict = ({ existing, oldCTC, newCTC, effDate }) => {
    if (existing) {
        const on = effDate.toDateString()
        // One message per status. "Approve/reject it first" used to be shown for Approved rows
        // too, which sends HR hunting for buttons that aren't there: both handlers refuse
        // anything that isn't Pending, and an Approved revision has already been written to the
        // employee's live Salary doc — the only ways out are editing/deleting it (needs
        // PAYROLL_REVISE_OVERRIDE) or picking a different date.
        if (existing.status === "Applied") {
            return `An Applied revision already exists for ${on}. Past payroll for that date has been issued — use a different effective date.`
        }
        if (existing.status === "Approved") {
            return `An Approved revision already exists for ${on} — it is already live on this employee's salary. Edit or delete that revision, or use a different effective date.`
        }
        return `A Pending revision already exists for ${on}. Approve or reject it first.`
    }
    if (oldCTC > 0 && round2(oldCTC) === round2(newCTC)) {
        return `No change — old and new CTC are both ₹${round2(newCTC)}.`
    }
    return null
}

// ─── POST /api/v1/salary-revision/request ──────────────────────────────────
// Body: { employeeID, newSalarySets: [{ set, value, amount, formulaOverride?, valueIsAmount? }],
//         totalSalary?, effectiveFrom, reason }
// Creates a Pending revision. Does NOT mutate the Salary doc yet.
export const HandleRequestSalaryRevision = async (req, res) => {
    try {
        const { employeeID, newSalarySets, effectiveFrom, reason, totalSalary, targetCTC, hike } = req.body
        if (!employeeID) return res.status(400).json({ success: false, message: "employeeID is required" })
        const effDate = new Date(effectiveFrom)
        if (!effectiveFrom || Number.isNaN(effDate.getTime())) {
            return res.status(400).json({ success: false, message: "Valid effectiveFrom date is required" })
        }

        const built = await buildRevisionDraft(req, {
            employeeID, newSalarySets, totalSalary, targetCTC, hike, effectiveFrom: effDate, reason,
        })
        if (built.error) {
            const code = built.error === "Employee not found" ? 404
                : built.error.startsWith("Not authorized") ? 403 : 400
            return res.status(code).json({ success: false, message: built.error })
        }

        // Guard 1: no duplicate revision for the same employee + effectiveFrom in ANY
        // non-rejected status. Applied is included — once a revision flipped to Applied the
        // same effective date could otherwise be re-requested, producing no-op 14000→14000
        // duplicates.
        // Guard 2: no-op revision, priced through the engine rather than by summing the form,
        // so "I edited a Formula component the engine will recompute anyway" is correctly
        // recognised as no change.
        const existing = await SalaryRevision.findOne({
            employee: employeeID,
            status: { $in: ["Pending", "Approved", "Applied"] },
            effectiveFrom: effDate
        })
        const conflict = blockingRevisionConflict({ existing, oldCTC: built.oldCTC, newCTC: built.newCTC, effDate })
        if (conflict) return res.status(400).json({ success: false, message: conflict })

        const revision = await SalaryRevision.create(built.draft)

        logAction(req, "CREATE", "SalaryRevision", revision._id, "SalaryRevision", null, revision.toObject(),
            `Salary revision requested for ${built.employee.firstname} ${built.employee.lastname || ''}: ₹${built.oldCTC} → ₹${built.newCTC} effective ${effDate.toDateString()}`)

        return res.status(201).json({ success: true, data: revision, message: "Revision requested. Awaiting approval." })
    } catch (error) {
        console.error("RequestSalaryRevision error:", error)
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ─── POST /api/v1/salary-revision/bulk-request ─────────────────────────────
// Body: { effectiveFrom, reason, hike: { mode: 'percent'|'amount', value }, dryRun,
//         rows: [{ employeeID, targetCTC?, newSalarySets?, totalSalary?, effectiveFrom? }] }
// A row's own `effectiveFrom` overrides the batch-level date for that one employee — lets one
// hike apply a shared date to most of the batch while a handful of people start on a different
// date, without needing a second, separate submission.
//
// `dryRun: true` prices every row and returns the grid WITHOUT writing — that is what the
// dialog renders, so the preview HR approves is produced by the same code path as the write.
//
// All-or-none on the real run: every row is priced and conflict-checked first, and a single
// blocking row means NOTHING is written. A partial batch is the worst outcome here — half a
// company on new CTC with no record of where the run stopped ([[bulk import all-or-none]]).
export const HandleBulkRequestSalaryRevision = async (req, res) => {
    try {
        const { effectiveFrom, reason, hike, rows, dryRun } = req.body
        const effDate = new Date(effectiveFrom)
        if (!effectiveFrom || Number.isNaN(effDate.getTime())) {
            return res.status(400).json({ success: false, message: "Valid effectiveFrom date is required" })
        }
        if (!Array.isArray(rows) || rows.length === 0) {
            return res.status(400).json({ success: false, message: "Select at least one employee" })
        }
        if (rows.length > 500) {
            return res.status(400).json({ success: false, message: "Bulk revision is capped at 500 employees per batch" })
        }

        // Resolved ONCE for the batch instead of per row — resolveScopedOrgIds walks the org
        // tree, and doing that 500 times is the difference between a snappy preview and a
        // request that times out.
        const allowedOrgIds = (req.HRid && req.ORGID) ? await resolveScopedOrgIds(req) : null

        // Existing revisions for these employees, fetched in one query for the same reason —
        // NOT filtered to one date any more, since rows can each carry their own effectiveFrom;
        // the per-row date is matched against this list in-memory below.
        const employeeIDs = rows.map(r => r.employeeID).filter(Boolean)
        const existingRows = await SalaryRevision.find({
            employee: { $in: employeeIDs },
            status: { $in: ["Pending", "Approved", "Applied"] },
        }).select("employee status effectiveFrom").lean()
        const existingByEmployee = new Map()
        for (const r of existingRows) {
            const key = String(r.employee)
            if (!existingByEmployee.has(key)) existingByEmployee.set(key, [])
            existingByEmployee.get(key).push(r)
        }

        const seenInBatch = new Set()
        const results = []
        for (const row of rows) {
            const key = String(row?.employeeID || "")
            if (!key) { results.push({ employeeID: row?.employeeID, error: "employeeID missing" }); continue }
            // A duplicate inside the payload would pass the DB check (nothing written yet)
            // and then create two revisions for one person on one date.
            if (seenInBatch.has(key)) {
                results.push({ employeeID: row.employeeID, error: "Duplicate row for this employee in the batch" })
                continue
            }
            seenInBatch.add(key)

            // Per-row override, defaulting to the batch date — same validation as the batch's own.
            const rowEffDate = row.effectiveFrom ? new Date(row.effectiveFrom) : effDate
            if (row.effectiveFrom && Number.isNaN(rowEffDate.getTime())) {
                results.push({ employeeID: row.employeeID, error: "Invalid effective date for this row" })
                continue
            }

            const built = await buildRevisionDraft(req, {
                employeeID: row.employeeID,
                newSalarySets: row.newSalarySets,
                totalSalary: row.totalSalary,
                targetCTC: row.targetCTC,
                hike,
                effectiveFrom: rowEffDate,
                reason: row.reason || reason,
            }, { allowedOrgIds })

            if (built.error) {
                results.push({ employeeID: row.employeeID, error: built.error })
                continue
            }
            const existingForRow = (existingByEmployee.get(key) || [])
                .find(r => r.effectiveFrom.getTime() === rowEffDate.getTime())
            const conflict = blockingRevisionConflict({
                existing: existingForRow,
                oldCTC: built.oldCTC, newCTC: built.newCTC, effDate: rowEffDate,
            })
            results.push({
                employeeID: row.employeeID,
                employeeName: `${built.employee.firstname} ${built.employee.lastname || ""}`.trim(),
                empCode: built.employee.empCode || "",
                organizationID: built.employee.organizationID,
                effectiveFrom: rowEffDate,
                oldCTC: built.oldCTC,
                newCTC: built.newCTC,
                delta: round2(built.newCTC - built.oldCTC),
                deltaPercent: built.oldCTC > 0 ? round2(((built.newCTC - built.oldCTC) / built.oldCTC) * 100) : 0,
                oldTotalSalary: built.oldTotalSalary,
                newTotalSalary: built.newTotalSalary,
                components: built.components,
                // The full money picture for the preview grid, not just the CTC headline.
                // `components` already carries the org's own structural deductions (they come
                // back with `type: 'Deduction'`); these are the STATUTORY lines on top, which
                // live in statutoryEngine and were previously computed only when a revision was
                // APPROVED — so HR approved a CTC without ever seeing the PF/ESI/PT/TDS it
                // implies. Same helper the Salaries screen uses, so the two cannot disagree.
                ctcMonthly: built.ctcFigures?.ctcMonthly ?? null,
                statutoryDeductions: built.ctcFigures?.statutoryDeductions || [],
                grossEarnings: built.grossEarnings ?? null,
                warnings: built.warnings,
                error: conflict || null,
                // Only set for the "an existing revision is in the way" conflict, never the
                // "no change" one (which has no revision to point at). Lets the roster grid
                // link straight to the blocking row instead of making HR go find it by hand.
                conflictRevisionID: (conflict && existingForRow) ? String(existingForRow._id) : null,
                conflictRevisionStatus: (conflict && existingForRow) ? existingForRow.status : null,
                _draft: conflict ? null : built.draft,
            })
        }

        const failed = results.filter(r => r.error)
        const ok = results.filter(r => !r.error)
        const summary = {
            total: results.length,
            valid: ok.length,
            blocked: failed.length,
            // Rows that price, but price off something broken. Counted separately from
            // `blocked` because they are not refused — they are the ones somebody has to
            // look at before pressing submit.
            warned: ok.filter(r => (r.warnings || []).length > 0).length,
            totalOldCTC: round2(ok.reduce((s, r) => s + (r.oldCTC || 0), 0)),
            totalNewCTC: round2(ok.reduce((s, r) => s + (r.newCTC || 0), 0)),
        }
        summary.monthlyImpact = round2(summary.totalNewCTC - summary.totalOldCTC)

        const publicRows = results.map(r => { const { _draft, ...rest } = r; void _draft; return rest })

        if (dryRun) {
            return res.status(200).json({
                success: true,
                data: { rows: publicRows, summary, effectiveFrom: effDate },
                message: failed.length
                    ? `${ok.length} ready, ${failed.length} blocked. Fix or deselect the blocked rows to submit.`
                    : `${ok.length} employee(s) ready to revise.`
            })
        }

        if (failed.length) {
            return res.status(400).json({
                success: false,
                data: { rows: publicRows, summary },
                message: `${failed.length} of ${results.length} row(s) cannot be revised — nothing was written. Fix or deselect them and submit again.`
            })
        }

        const created = await SalaryRevision.insertMany(results.map(r => r._draft))

        logAction(req, "CREATE", "SalaryRevision", null, "SalaryRevision", null,
            { count: created.length, effectiveFrom: effDate, monthlyImpact: summary.monthlyImpact },
            `Bulk salary revision requested for ${created.length} employee(s) effective ${effDate.toDateString()} — monthly impact ₹${summary.monthlyImpact}`)

        return res.status(201).json({
            success: true,
            data: {
                created: created.length,
                // The ids of exactly what this call wrote, in row order. Additive: every
                // existing caller ignores it. It exists so a caller that means "revise AND
                // make it live" (the Letters screens' "Update Salary") can approve precisely
                // the rows it just created, instead of re-querying the list and guessing at
                // them by employee + date — which would silently sweep in an unrelated
                // Pending revision somebody else had raised for the same person.
                createdIds: created.map(c => String(c._id)),
                rows: publicRows,
                summary,
            },
            message: `${created.length} revision(s) created and awaiting approval.`
        })
    } catch (error) {
        console.error("BulkRequestSalaryRevision error:", error)
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ─── PATCH /api/v1/salary-revision/approve/:id ─────────────────────────────
// Approving activates the new structure. When the salary calc runs for a month
// containing `effectiveFrom`, it will pro-rate and then flip status to Applied.
export const HandleApproveSalaryRevision = async (req, res) => {
    try {
        const { id } = req.params
        const rev = await SalaryRevision.findById(id)
        if (!rev) return res.status(404).json({ success: false, message: "Revision not found" })
        if (rev.status !== "Pending") {
            return res.status(400).json({ success: false, message: `Cannot approve — current status is ${rev.status}` })
        }
        if (!(await ensureOrgAccess(req, rev.organizationID))) {
            return res.status(403).json({ success: false, message: "Not authorized" })
        }

        const before = rev.toObject()
        rev.status = "Approved"
        rev.approvedBy = req.AdminId || req.HRid
        rev.approvedByModel = req.AdminId ? "Admin" : "HumanResources"
        rev.approvedAt = new Date()
        await rev.save()

        // Overwrite the employee's live Salary doc so future calcs pick up the new structure.
        // Calc flow still handles pro-rata for the hike month via the revision record itself.
        await writeSalaryFromRevision(rev)

        logAction(req, "UPDATE", "SalaryRevision", rev._id, "SalaryRevision", before, rev.toObject(),
            `Salary revision approved (₹${rev.oldCTC} → ₹${rev.newCTC} effective ${rev.effectiveFrom.toDateString()})`)

        // ── Auto-issue any letter bound to salary.revised (non-fatal) ──
        // Placed BEFORE the populate() below: after it, `rev.employee` is a document
        // rather than an ObjectId, and the trigger wants the id.
        await fireSalaryRevisedLetter(req, rev)

        // Populate employee so the frontend doesn't lose firstname/lastname/empCode
        // when the slice replaces the row with the response.
        await rev.populate("employee", "firstname lastname empCode")
        return res.status(200).json({ success: true, data: rev, message: "Revision approved and live." })
    } catch (error) {
        console.error("ApproveSalaryRevision error:", error)
        return res.status(500).json({ success: false, message: error.message })
    }
}

// [{ set, amount }] (SalaryRevision's own shape) → [{ salarySetId, monthly }], the shape
// `validatePromptValues`'s 'salaryComponents' case actually requires (utils/letterPrompts.js).
// Without this an increment letter bound to `salary.revised` — required `revised_structure`
// — would 400 on every auto-issue: the field key would be present but its rows unreadable.
const toSalaryComponentsPromptValue = (salarySets) =>
    (Array.isArray(salarySets) ? salarySets : [])
        .filter(r => r?.set)
        .map(r => ({ salarySetId: String(r.set), monthly: Number(r.amount) || 0 }))

// A letter must never fail the revision — every failure mode here is swallowed deliberately.
const fireSalaryRevisedLetter = async (req, rev) => {
    try {
        const { runTrigger } = await import("../services/LetterTrigger.service.js")
        await runTrigger({
            event: "salary.revised",
            employeeID: rev.employee,
            organizationID: rev.organizationID,
            sourceID: rev._id,
            promptValues: {
                effective_date: rev.effectiveFrom,
                offered_ctc: rev.newCTC,
                // So an increment letter bound to this event can actually satisfy its
                // required 'revised_structure' field — see Docs/LETTERS_HOW_IT_WORKS.md §3c
                // gap 3. `previous_structure` is optional on that letter type and is sent
                // here too so the printed "existing" column matches this exact revision
                // rather than whatever the resolver's own fallback finds later.
                revised_structure: toSalaryComponentsPromptValue(rev.newSalarySets),
                previous_structure: toSalaryComponentsPromptValue(rev.oldSalarySets),
            },
            actorId: req.AdminId || req.HRid,
            actorType: req.AdminId ? "Admin" : "HR",
            role: req.Role,
        })
    } catch (_) { /* non-fatal */ }
}

// ─── PATCH /api/v1/salary-revision/bulk-approve ────────────────────────────
// Body: { ids: [revisionID] }
// Clears a batch of Pending revisions in one action — the counterpart to bulk-request, so a
// 60-person hike is two clicks rather than 120.
//
// All-or-none on VALIDATION (a non-Pending or out-of-scope id blocks the whole batch), then
// applied one at a time: each approval writes the employee's live Salary doc, and those are
// independent per employee. A row that fails mid-apply is reported rather than rolled back —
// Mongo has no cross-document transaction here — so the response always says exactly which
// employees went live.
export const HandleBulkApproveSalaryRevisions = async (req, res) => {
    try {
        const { ids } = req.body
        if (!Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json({ success: false, message: "Select at least one revision to approve" })
        }
        if (ids.length > 500) {
            return res.status(400).json({ success: false, message: "Bulk approve is capped at 500 revisions per batch" })
        }

        const revisions = await SalaryRevision.find({ _id: { $in: ids } })
            .populate("employee", "firstname lastname empCode")
        const foundIds = new Set(revisions.map(r => String(r._id)))
        const allowedOrgIds = (req.HRid && req.ORGID) ? await resolveScopedOrgIds(req) : null

        const blocked = []
        for (const id of ids) {
            if (!foundIds.has(String(id))) blocked.push({ id, reason: "Revision not found" })
        }
        for (const rev of revisions) {
            const name = `${rev.employee?.firstname || ""} ${rev.employee?.lastname || ""}`.trim() || String(rev._id)
            if (rev.status !== "Pending") {
                blocked.push({ id: String(rev._id), employeeName: name, reason: `Status is ${rev.status} — only Pending can be approved` })
            } else if (allowedOrgIds && !allowedOrgIds.has(String(rev.organizationID))) {
                blocked.push({ id: String(rev._id), employeeName: name, reason: "Outside your organization scope" })
            }
        }
        if (blocked.length) {
            return res.status(400).json({
                success: false,
                data: { blocked },
                message: `${blocked.length} of ${ids.length} revision(s) cannot be approved — nothing was approved.`
            })
        }

        const now = new Date()
        const approvedBy = req.AdminId || req.HRid
        const approvedByModel = req.AdminId ? "Admin" : "HumanResources"
        const approved = []
        const failed = []

        for (const rev of revisions) {
            try {
                const before = rev.toObject()
                rev.status = "Approved"
                rev.approvedBy = approvedBy
                rev.approvedByModel = approvedByModel
                rev.approvedAt = now
                await rev.save()
                await writeSalaryFromRevision(rev)
                await fireSalaryRevisedLetter(req, rev)
                logAction(req, "UPDATE", "SalaryRevision", rev._id, "SalaryRevision", before, rev.toObject(),
                    `Salary revision approved in bulk (₹${rev.oldCTC} → ₹${rev.newCTC} effective ${rev.effectiveFrom.toDateString()})`)
                approved.push(rev)
            } catch (e) {
                failed.push({
                    id: String(rev._id),
                    employeeName: `${rev.employee?.firstname || ""} ${rev.employee?.lastname || ""}`.trim(),
                    reason: e.message,
                })
            }
        }

        return res.status(200).json({
            success: failed.length === 0,
            data: { approved: approved.length, failed, rows: approved },
            message: failed.length
                ? `${approved.length} approved, ${failed.length} failed — see details.`
                : `${approved.length} revision(s) approved and live.`
        })
    } catch (error) {
        console.error("BulkApproveSalaryRevisions error:", error)
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ─── PATCH /api/v1/salary-revision/reject/:id ──────────────────────────────
export const HandleRejectSalaryRevision = async (req, res) => {
    try {
        const { id } = req.params
        const { rejectionReason } = req.body
        const rev = await SalaryRevision.findById(id)
        if (!rev) return res.status(404).json({ success: false, message: "Revision not found" })
        if (rev.status !== "Pending") {
            return res.status(400).json({ success: false, message: `Cannot reject — current status is ${rev.status}` })
        }
        if (!(await ensureOrgAccess(req, rev.organizationID))) {
            return res.status(403).json({ success: false, message: "Not authorized" })
        }
        const before = rev.toObject()
        rev.status = "Rejected"
        rev.rejectedBy = req.AdminId || req.HRid
        rev.rejectedAt = new Date()
        rev.rejectionReason = (rejectionReason || "").trim()
        await rev.save()

        logAction(req, "UPDATE", "SalaryRevision", rev._id, "SalaryRevision", before, rev.toObject(),
            `Salary revision rejected: ${rev.rejectionReason || 'no reason given'}`)

        await rev.populate("employee", "firstname lastname empCode")
        return res.status(200).json({ success: true, data: rev, message: "Revision rejected." })
    } catch (error) {
        console.error("RejectSalaryRevision error:", error)
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ─── GET /api/v1/salary-revision?page=&limit=&search=&status=&organizationID= ──
// Lists revisions within the caller's org scope.
//
// Server-paginated, and OPT-IN the same way the Salary list is: pagination applies only when
// BOTH page and limit are present. Callers that need the whole set — the employee-pinned
// history lookup, an export — pass neither and are unaffected.
//
// `counts` is returned alongside because a status tab bar cannot be derived from one page.
export const HandleListSalaryRevisions = async (req, res) => {
    try {
        const { employeeID, status, month, year, search, organizationID } = req.query
        const query = {}

        // resolveListOrgIds handles both callers: an org-scoped HR gets own-tree ∪ grant
        // INTERSECTED with the picked org, and Admin (no req.ORGID) gets the picked org's
        // subtree or no filter at all. A picker must only ever narrow.
        const orgIds = await resolveListOrgIds(req, organizationID)
        // Cast to real ObjectIds here, once, for both readers below. `.find(query)` casts a
        // string automatically via the schema, but `countAgg`'s `.aggregate([{$match:
        // countQuery}])` does NOT — an aggregation pipeline compares raw BSON, so a plain
        // string organizationID never equals the ObjectId actually stored on the document.
        // Left uncast, every status tab's count silently comes back 0 the moment an org
        // filter is applied, while the list right next to it (still on `.find()`) shows the
        // real rows — exactly the "Pending 0" badge over a visible Pending row this fixes.
        if (orgIds) query.organizationID = { $in: orgIds.map(id => new mongoose.Types.ObjectId(id)) }

        if (employeeID) query.employee = employeeID
        if (status && status !== "All") query.status = status
        if (month && year) {
            const m = parseInt(month), y = parseInt(year)
            const monthStart = new Date(y, m - 1, 1)
            const monthEnd = new Date(y, m, 0, 23, 59, 59, 999)
            query.effectiveFrom = { $gte: monthStart, $lte: monthEnd }
        }

        // Search spans the employee, which lives in another collection — resolve to ids first
        // rather than pulling every revision back to filter in memory.
        const term = (search || "").trim()
        if (term) {
            const rx = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")
            const empQuery = { $or: [{ firstname: rx }, { lastname: rx }, { empCode: rx }] }
            if (orgIds) empQuery.organizationID = { $in: orgIds }
            // Unbounded on purpose. A `.limit()` here silently drops matching REVISIONS — the
            // 2001st matching employee's rows just vanish from a search with no "showing N of M"
            // anywhere to notice it by. `_id`-only projection over an indexed org filter is
            // cheap enough that bounding it buys nothing worth that failure mode.
            const matches = await Employee.find(empQuery).select("_id").lean()
            const ids = matches.map(e => e._id)
            query.$or = [{ employee: { $in: ids } }, { reason: rx }]
        }

        // Counts for the status tabs — over the whole filtered set, not the page.
        const countQuery = { ...query }
        delete countQuery.status
        const countAgg = await SalaryRevision.aggregate([
            { $match: countQuery },
            { $group: { _id: "$status", n: { $sum: 1 } } }
        ])
        const counts = { All: 0, Pending: 0, Approved: 0, Applied: 0, Rejected: 0 }
        for (const c of countAgg) {
            counts[c._id] = c.n
            counts.All += c.n
        }

        const pageNum = parseInt(req.query.page)
        const limitNum = parseInt(req.query.limit)
        const paginate = Number.isFinite(pageNum) && Number.isFinite(limitNum) && limitNum > 0

        let cursor = SalaryRevision.find(query)
            .populate("employee", "firstname lastname empCode")
            .populate("organizationID", "name")
            .sort({ effectiveFrom: -1, createdAt: -1 })

        let totalRows = counts.All
        if (paginate) {
            const limit = Math.min(limitNum, 500)
            const page = Math.max(1, pageNum)
            totalRows = await SalaryRevision.countDocuments(query)
            cursor = cursor.skip((page - 1) * limit).limit(limit)
            const list = await cursor.lean()
            return res.status(200).json({
                success: true,
                data: list,
                counts,
                pagination: { page, limit, totalRows, totalPages: Math.max(1, Math.ceil(totalRows / limit)) }
            })
        }

        const list = await cursor.lean()
        return res.status(200).json({ success: true, data: list, counts })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ─── PATCH /api/v1/salary-revision/:id ─────────────────────────────────────
// Edit a revision's components / effective-from / reason.
//   - Pending  → any PAYROLL_REVISE holder (route-level auth)
//   - Approved (not yet Applied) → PAYROLL_REVISE_OVERRIDE (controller-level check)
//   - Applied / Rejected → blocked (Applied is terminal; Rejected = file a new one instead)
// When editing an Approved revision we ALSO re-sync the live Salary doc so the
// employee's payroll picks up the corrected structure on next calc.
export const HandleUpdateSalaryRevision = async (req, res) => {
    try {
        const { id } = req.params
        const { newSalarySets, effectiveFrom, reason, totalSalary, targetCTC } = req.body

        const rev = await SalaryRevision.findById(id)
        if (!rev) return res.status(404).json({ success: false, message: "Revision not found" })

        if (rev.status === "Applied") {
            return res.status(400).json({ success: false, message: "Applied revisions cannot be edited — past payroll has already been issued. File a new revision instead." })
        }
        if (rev.status === "Rejected") {
            return res.status(400).json({ success: false, message: "Rejected revisions cannot be edited — file a new revision instead." })
        }
        if (rev.status === "Approved" && !hasReviseOverride(req)) {
            return res.status(403).json({ success: false, message: "Editing an Approved revision requires the PAYROLL_REVISE_OVERRIDE permission." })
        }
        if (rev.status === "Approved" && rev.appliedAt) {
            return res.status(400).json({ success: false, message: "Revision already picked up by payroll calc — cannot edit." })
        }
        if (!(await ensureOrgAccess(req, rev.organizationID))) {
            return res.status(403).json({ success: false, message: "Not authorized" })
        }

        const before = rev.toObject()

        // Re-price rather than trusting the submitted rupees, for the same reason the create
        // path does: a Formula component the engine will recompute must not be able to inflate
        // the recorded newCTC. Priced against the revision's OWN pre-hike snapshot so the
        // per-line flags carry forward even here.
        const hasNewSets = Array.isArray(newSalarySets) && newSalarySets.length > 0
        if (hasNewSets || (targetCTC !== undefined && targetCTC !== null && targetCTC !== "")) {
            const setDocs = await loadSetDocs([rev.oldSalarySets, rev.newSalarySets, newSalarySets])
            const nextTotal = totalSalary !== undefined && totalSalary !== null && totalSalary !== ""
                ? Number(totalSalary) || 0
                : (rev.newTotalSalary || rev.oldTotalSalary || 0)
            let priced, resolvedTotal = nextTotal
            if (hasNewSets) {
                const lines = resolveRevisionLines(newSalarySets, rev.newSalarySets, setDocs)
                priced = priceStructure(lines, setDocs, nextTotal)
            } else {
                const scaled = scaleStructureToCTC(rev.oldSalarySets, setDocs, rev.oldCTC, Number(targetCTC) || 0, rev.oldTotalSalary || 0)
                resolvedTotal = scaled.newTotalSalary
                priced = scaled
            }
            if (!(priced.ctc > 0)) {
                return res.status(400).json({ success: false, message: "The revised structure prices to ₹0 — check the component amounts" })
            }
            rev.newSalarySets = priced.usedSets
            rev.newCTC = priced.ctc
            rev.newTotalSalary = resolvedTotal
        } else if (totalSalary !== undefined && totalSalary !== null && totalSalary !== "") {
            rev.newTotalSalary = Number(totalSalary) || 0
        }

        if (effectiveFrom) {
            const d = new Date(effectiveFrom)
            if (Number.isNaN(d.getTime())) {
                return res.status(400).json({ success: false, message: "Invalid effectiveFrom date" })
            }
            rev.effectiveFrom = d
        }
        if (typeof reason === "string") rev.reason = reason

        await rev.save()

        // If Approved, the live Salary doc was overwritten on approve — re-sync it with edited values.
        if (rev.status === "Approved") await writeSalaryFromRevision(rev)

        logAction(req, "UPDATE", "SalaryRevision", rev._id, "SalaryRevision", before, rev.toObject(),
            `Salary revision edited (status=${rev.status}, new CTC ₹${rev.newCTC}, effective ${rev.effectiveFrom.toDateString()})`)

        await rev.populate("employee", "firstname lastname empCode")
        return res.status(200).json({ success: true, data: rev, message: "Revision updated" })
    } catch (error) {
        console.error("UpdateSalaryRevision error:", error)
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ─── DELETE /api/v1/salary-revision/:id ────────────────────────────────────
// Risk-tiered delete:
//   - Pending  → any PAYROLL_REVISE holder
//   - Approved (not yet Applied) → PAYROLL_REVISE_OVERRIDE; ALSO restores the live Salary doc
//     to the pre-approval structure (since approve had overwritten it).
//   - Rejected → PAYROLL_REVISE_OVERRIDE; simple cleanup of terminal row
//   - Applied  → blocked (past payroll already issued — file a new revision instead)
export const HandleDeleteSalaryRevision = async (req, res) => {
    try {
        const { id } = req.params
        const rev = await SalaryRevision.findById(id)
        if (!rev) return res.status(404).json({ success: false, message: "Revision not found" })

        if (rev.status === "Applied") {
            return res.status(400).json({ success: false, message: "Applied revisions cannot be deleted — past payroll has already been issued. File a new revision instead." })
        }
        if ((rev.status === "Approved" || rev.status === "Rejected") && !hasReviseOverride(req)) {
            return res.status(403).json({ success: false, message: `Deleting a ${rev.status} revision requires the PAYROLL_REVISE_OVERRIDE permission.` })
        }
        if (rev.status === "Approved" && rev.appliedAt) {
            return res.status(400).json({ success: false, message: "Revision already picked up by payroll calc — cannot delete." })
        }
        if (!(await ensureOrgAccess(req, rev.organizationID))) {
            return res.status(403).json({ success: false, message: "Not authorized" })
        }

        const before = rev.toObject()

        // For Approved: restore the employee's live Salary to the pre-approval snapshot
        // (oldSalarySets / oldCTC). If oldSalarySets is empty we can't safely revert — block.
        if (rev.status === "Approved") {
            if (!Array.isArray(rev.oldSalarySets) || rev.oldSalarySets.length === 0) {
                return res.status(400).json({ success: false, message: "Cannot safely revert — no pre-approval salary snapshot on this revision." })
            }
            await writeSalaryFromRevision(rev, { revert: true })
        }

        await rev.deleteOne()
        logAction(req, "DELETE", "SalaryRevision", id, "SalaryRevision", before, null, `${before.status} revision deleted`)
        return res.status(200).json({ success: true, message: "Revision deleted" })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ─── GET /api/v1/salary-revision/eligible?organizationID=&search= ──────────
// The employee roster the Bulk Salary Revision dialog picks from: everyone in scope who has
// a salary structure to revise. Returns current CTC so the grid can render old→new the
// moment a hike is typed, with no per-employee round trip.
export const HandleListRevisableEmployees = async (req, res) => {
    try {
        const { organizationID, search } = req.query

        let orgIds
        if (organizationID && organizationID !== "all") {
            const descendants = await fetchDescendantOrganizationIds(organizationID)
            const requested = new Set([String(organizationID), ...descendants.map(String)])
            if (req.HRid && req.ORGID) {
                // Intersect with what this caller may see — a picker must only narrow.
                const allowed = await resolveScopedOrgIds(req)
                orgIds = [...requested].filter(id => allowed.has(id))
                if (!orgIds.length) return res.status(403).json({ success: false, message: "Organization is outside your scope" })
            } else {
                orgIds = [...requested]
            }
        } else if (req.HRid && req.ORGID) {
            orgIds = [...(await resolveScopedOrgIds(req))]
        } else {
            return res.status(400).json({ success: false, message: "Choose an organization first" })
        }

        // `status: "Active"`, matching every other picker (HandleAllEmployeesIDS et al). The
        // enum is Active/Inactive/Suspend/Block — there is no "Terminated" value, so an
        // exclusion written against that name would silently match everyone and offer up
        // blocked and inactive staff for a hike.
        const empQuery = { status: "Active" }

        // Union in employees deputed INTO this org scope (utils/assignmentResolver.js §5.4) —
        // same pattern as HandleAllEmployeesIDS/HandleGetAllEmployees. Without it, a host org
        // whose headcount is made up of staff deputed in from a sibling company (organizationID
        // still points at their home org) sees an empty roster despite genuinely employing them.
        const deputedInIDs = await deputedInEmployeeIDs(orgIds)
        if (deputedInIDs.length) {
            empQuery.$or = [{ organizationID: { $in: orgIds } }, { _id: { $in: deputedInIDs } }]
        } else {
            empQuery.organizationID = { $in: orgIds }
        }

        const term = (search || "").trim()
        if (term) {
            const rx = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i")
            const searchOr = [{ firstname: rx }, { lastname: rx }, { empCode: rx }]
            if (empQuery.$or) {
                // Org-scope $or already in use (deputation union) — AND the two conditions
                // together instead of letting the search $or silently replace the scope one.
                empQuery.$and = [{ $or: empQuery.$or }, { $or: searchOr }]
                delete empQuery.$or
            } else {
                empQuery.$or = searchOr
            }
        }

        // Capped, and the cap is REPORTED. A silent `.limit()` on a roster is the worst kind of
        // truncation: a 1,200-employee group would download a sheet of 1,000, revise them, and
        // never learn the other 200 were simply not on it. Counted first so the caller can be
        // told exactly how many are missing.
        const ROSTER_CAP = 1000
        const totalMatching = await Employee.countDocuments(empQuery)
        const employees = await Employee.find(empQuery)
            .select("firstname lastname empCode contactnumber email organizationID department designation")
            .populate("department", "name")
            .populate("designation", "name")
            .populate("organizationID", "name")
            .sort({ empCode: 1, firstname: 1 })
            .limit(ROSTER_CAP)
            .lean()
        await fillDeputedHostFields(employees)

        // One query for every salary doc, then reduce to the latest per employee — the
        // alternative is N findOne calls, which is what made other roster screens crawl.
        const salaries = await Salary.find({ employee: { $in: employees.map(e => e._id) } })
            .select("employee salarySets totalSalary createdAt")
            .sort({ createdAt: -1 })
            .lean()
        const latestByEmployee = new Map()
        for (const s of salaries) {
            const key = String(s.employee)
            if (!latestByEmployee.has(key)) latestByEmployee.set(key, s)
        }

        const setDocs = await loadSetDocs([...latestByEmployee.values()].map(s => s.salarySets))

        // ONE SHARED COLUMN PER COMPONENT NAME across the whole roster, ordered by how many
        // employees carry it — the same principle SalaryBulkOnboard's template uses, so a
        // Group-org sheet spanning children with differently-configured components still
        // renders one "Basic Pay" column with each row priced by its own org's version.
        const nameFrequency = new Map()
        // `paying` tracks whether ANY employee in scope actually holds a non-zero amount for a
        // component. A component nobody is paid contributes a column of ₹0 to both the grid and
        // the sheet — noise that pushes the columns that matter off-screen. A deactivated
        // component is the usual source: it stays on every existing salary record, so it keeps
        // appearing long after the org stopped using it.
        //
        // Deliberately NOT filtered on `SalarySet.isActive`. Deactivating a master does not stop
        // payroll paying it — `calculateSalaryStructure`'s `activeConfigs` filters on "assigned
        // to this employee", never on isActive — so hiding an inactive component would hide
        // money that is still being paid. Being paid ₹0 is the honest test.
        const paying = new Set()
        for (const sal of latestByEmployee.values()) {
            for (const line of sal.salarySets || []) {
                const cfg = setDocs.get(String(line.set?._id || line.set))
                if (cfg?.type !== 'Earning') continue
                const name = (cfg.name || '').trim()
                if (!name) continue
                nameFrequency.set(name, (nameFrequency.get(name) || 0) + 1)
                if (Number(line.amount ?? line.value ?? 0) !== 0) paying.add(name)
            }
        }
        const componentNamesOrdered = [...nameFrequency.entries()]
            .filter(([name]) => paying.has(name))
            .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
            .map(([name]) => name)

        const rows = employees.map(e => {
            const sal = latestByEmployee.get(String(e._id))
            const currentCTC = sal ? sumEarningAmounts(sal.salarySets, setDocs) : 0

            // Per-component current amounts, aligned to componentNamesOrdered so the sheet
            // can lay them out positionally without re-deriving the mapping client-side.
            const byName = new Map()
            for (const line of sal?.salarySets || []) {
                const cfg = setDocs.get(String(line.set?._id || line.set))
                if (cfg?.type !== 'Earning') continue
                const name = (cfg.name || '').trim()
                if (!name) continue
                byName.set(name, {
                    amount: Number(line.amount ?? line.value ?? 0),
                    calcType: cfg.calcType || null,
                    // Held at its current amount by a revision (SalarySet.excludeFromHike). The
                    // sheet needs this or its component formulas scale a fixed benefit ceiling
                    // along with everything else and disagree with what the server will do on
                    // upload — a ₹6,000 Children Education Allowance showing as ₹90,06,000.
                    excludeFromHike: !!cfg.excludeFromHike,
                    // "Will this row follow a CTC hike, or is it derived?" — the sheet marks
                    // derived components read-only for the same reason the on-screen grid
                    // locks them: a number typed there is discarded by the engine.
                    driver: !!(line.formulaOverride || line.valueIsAmount || cfg.calcType === 'Flat'),
                })
            }

            return {
                _id: e._id,
                firstname: e.firstname,
                lastname: e.lastname || "",
                empCode: e.empCode || "",
                // What the uploaded sheet is matched back on. Emp code is the stable, visible
                // identifier HR actually recognises; the row also carries _id so a re-upload
                // of an unedited sheet never has to be re-resolved by string at all.
                identifier: e.empCode || e.contactnumber || e.email || String(e._id),
                department: e.department?.name || "",
                designation: e.designation?.name || "",
                organizationID: e.organizationID?._id || e.organizationID,
                organizationName: e.organizationID?.name || "",
                currentCTC,
                totalSalary: Number(sal?.totalSalary) || 0,
                hasSalary: !!sal && Array.isArray(sal.salarySets) && sal.salarySets.length > 0,
                components: componentNamesOrdered.map(n => byName.get(n) || null),
            }
        })

        // Employee codes are unique PER ORG only — `EmployeeSchema.index({organizationID, empCode})`
        // — and group-wide uniqueness is scoped but unbuilt (Docs/GROUP_UNIQUE_EMPCODE_PLAN.md).
        // A roster spanning a parent and its children can therefore legitimately contain two
        // people holding EMP0001. Anything matching an uploaded sheet back by code alone would
        // pick one of them, silently, and revise the wrong person's salary. Flagged here so the
        // client can refuse to guess.
        const codeCounts = new Map()
        for (const r of rows) {
            const code = (r.empCode || "").trim().toLowerCase()
            if (code) codeCounts.set(code, (codeCounts.get(code) || 0) + 1)
        }
        const ambiguousEmpCodes = [...codeCounts.entries()].filter(([, n]) => n > 1).map(([c]) => c)

        return res.status(200).json({
            success: true,
            data: rows,
            // The org NAME for the sheet header is deliberately not returned — the caller
            // picked the org and already holds its name. Resolving it again here would only
            // create a second source for the same string, and for a group-parent selection
            // `rows[0]`'s org is a child, not the one that was picked.
            meta: {
                componentNamesOrdered,
                ambiguousEmpCodes,
                returned: rows.length,
                totalMatching,
                truncated: totalMatching > rows.length,
            },
        })
    } catch (error) {
        console.error("ListRevisableEmployees error:", error)
        return res.status(500).json({ success: false, message: error.message })
    }
}

export { writeSalaryFromRevision }
