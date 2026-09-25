// Simplified Bulk Salary Onboarding (CTC-driven, dynamic SalarySets)
// ──────────────────────────────────────────────────────────────────
// Single sheet, pre-filled with all active employees of the org. The .xlsx itself is parsed
// CLIENT-SIDE (BulkSalaryOnboardDialog.jsx + salaryBulkOnboardImport.js, ExcelJS) into an
// editable preview grid — this endpoint only ever receives the resulting structured rows,
// never a file. Per row:
//   • ctc              (required to onboard that row — null/blank = skip)
//   • bonus            (optional — becomes a one-shot Incentive for the period)
//   • manualComponents { [SalarySet name]: amount } — per-employee rupee figures for Flat
//     Earning components that have no org-wide defaultValue (see distributeCTCAcrossEarnings)
//
// Identity: an "identifier" field (Contact No. / Emp Code / Email — same fallback order
// and matching rule as the Incentive bulk import), NOT a raw Mongo ObjectId — a human
// looking at the sheet has to be able to tell whose row it is.
//
// Breakup:
//   Server walks every ACTIVE Earning SalarySet for the org and computes per-component
//   amounts using each set's own calcType + defaultValue (or the row's manual figure):
//     • calcType=Flat       → amount = manualComponents[name] ?? defaultValue (fixed ₹)
//     • calcType=Percentage → amount = CTC × defaultValue / 100
//     • calcType=Formula    → amount = 0 (skipped here; engine handles it at calc time)
//   Deductions are NOT touched here — the statutory engine layers them on at calc time.
//
// Two-phase: dryRun=true validates and reports errors per row WITHOUT writing.
//            dryRun=false applies all changes (per-row failures don't block other rows).

import { SalarySet } from "../models/SalarySet.model.js"
import { Salary } from "../models/Salary.model.js"
import { Employee } from "../models/Employee.model.js"
import { Incentive } from "../models/Incentive.model.js"
import { IncentiveType } from "../models/IncentiveType.model.js"
import { Organization } from "../models/Organization.model.js"
import { fetchAncestorOrganizationIds, fetchDescendantOrganizationIds } from "../utils/hierarchy.js"
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js"
import { fillDeputedHostFields } from "../utils/deputationVisibility.js"
import { logAction } from "../utils/logger.js"
import { breakupFromComponents } from "../services/CtcBreakup.service.js"

const DEFAULT_BONUS_TYPE = "Performance Bonus"

// Per-employee overrides CtcBreakup.service.js's finaliseBreakup reads as `employeeFlags` —
// without these a PF opt-out employee would still show a PF line in the preview (see that
// service's own comment on why). Selected alongside the base employee projection so the
// preview breakdown matches what the live Salaries page would show for the same person.
const STATUTORY_FLAG_FIELDS = 'pfOptOut pfContributionBasis pfEmployerContributionBasis esiManualExempt tdsManualExempt taxRegimePreference'

const parseNumber = (s) => {
    if (s === '' || s === null || s === undefined) return null
    const cleaned = String(s).replace(/[₹$,\s]/g, '')
    const n = Number(cleaned)
    return Number.isFinite(n) ? n : NaN
}
const round2 = (n) => Math.round(n * 100) / 100

// A component can only take a share of the CTC if it says what that share IS — a rupee figure
// for Flat, a percentage for Percentage. Returns that figure, or null for "never configured".
//
// `Number.isFinite(Number(x))` is NOT that test: `Number(null)` and `Number('')` are both 0,
// not NaN, so `defaultValue: null` — the ordinary state of a component nobody has set a default
// on — read as a perfectly valid zero and priced the component at ₹0. An explicit 0 lands in
// the same place, and is treated the same: either way the component takes no share.
const usableDefault = (raw) => {
    if (raw === null || raw === undefined || String(raw).trim() === '') return null
    const n = Number(raw)
    return Number.isFinite(n) && n !== 0 ? n : null
}

// Compute per-Earning-SalarySet amount given a CTC.
// Returns array of { set, value, amount } shaped for Salary.salarySets.
// Exported because the Salaries page's "Salary Not Set" quick-assign prices a CTC exactly
// the same way — a second implementation there would be free to drift from what the bulk
// onboard sheet produces for the same employee and the same number.
//
// A component with no usable default is left OUT of the structure rather than written at ₹0
// — UNLESS `manualAmounts` supplies one. A Flat component often has no ORG-WIDE default
// because its rupee figure is inherently per-employee (a Children Education Allowance can't
// default to one number for everyone) — the bulk onboard sheet gives HR a real column for
// exactly this case, keyed by SalarySet id. Percentage/Formula are unaffected: a missing
// Percentage default stays excluded, since a per-employee RATE (not a rupee amount) is not
// what this sheet's manual column is for.
//
// A ₹0 line is not harmless dead weight: it shows as a "0 INR" column against every onboarded
// employee on the Salaries page, and it makes the component permanently un-inactivatable,
// because checkSalarySetUsage (SalarySet.controller.js) counts a line's PRESENCE in the
// structure, never its amount. HR adds such a component per employee from the Update Salary
// dialog, when there is actually a figure to put in it.
//
// Callers must handle an empty/zero result — see the `<= 0` refusals at both call sites.
export const distributeCTCAcrossEarnings = (ctc, earningSets, manualAmounts = {}) => {
    const entries = []
    for (const s of earningSets) {
        if (s.calcType === 'Flat') {
            const manual = manualAmounts[String(s._id)]
            const hasManual = manual !== undefined && manual !== null && manual !== '' && Number.isFinite(Number(manual)) && Number(manual) > 0
            const dv = usableDefault(s.defaultValue)
            if (hasManual) {
                const amount = round2(Number(manual))
                entries.push({ set: s._id, value: amount, amount, name: s.name, calcType: s.calcType })
            } else if (dv !== null) {
                const amount = round2(dv)
                entries.push({ set: s._id, value: amount, amount, name: s.name, calcType: s.calcType })
            }
        } else if (s.calcType === 'Percentage') {
            const dv = usableDefault(s.defaultValue)
            if (dv === null) continue
            const amount = round2(ctc * dv / 100)
            entries.push({ set: s._id, value: dv, amount, name: s.name, calcType: s.calcType })
        }
        // Formula sets are skipped here — they'll be evaluated by the engine at salary-calc time.
    }
    return entries
}

// Pull all SalarySets visible to this org: own + every ancestor up the parent-org chain + system defaults.
// Dedupes by lowercase name with this priority: own org > nearer ancestor > system default.
export const fetchScopedEarningSets = async (organizationID) => {
    const ancestors = await fetchAncestorOrganizationIds(organizationID)
    const orgScope = [organizationID, ...ancestors.map(id => id.toString())]
    const all = await SalarySet.find({
        $or: [{ organizationID: { $in: orgScope } }, { isSystemDefault: true }],
        isActive: true,
        type: 'Earning'
    }).lean()
    // Closeness rank: own=0, ancestors in order=1..N, system=Infinity
    const rank = new Map(orgScope.map((id, i) => [String(id), i]))
    const rankOf = (s) => {
        if (s.isSystemDefault && !s.organizationID) return Infinity
        const r = rank.get(String(s.organizationID))
        return r === undefined ? Infinity : r
    }
    const byName = new Map()
    for (const s of all) {
        const key = s.name.trim().toLowerCase()
        const winner = byName.get(key)
        if (!winner || rankOf(s) < rankOf(winner)) byName.set(key, s)
    }
    return Array.from(byName.values())
}

// Org + every descendant — lets a Group login select the parent once and have the sheet
// (and the apply step) cover every child org's employees in one pass, same rollup
// `HandleAllEmployees` / Incentive's bulk import already use.
const resolveOrgScopeIds = async (organizationID) => {
    const descendants = await fetchDescendantOrganizationIds(organizationID)
    return [String(organizationID), ...descendants.map(String)]
}

// Memoized per-org Earning-set lookup. A Group-org submission processes employees from
// several child orgs in one request; each employee must be priced against THEIR OWN org's
// structure (fetchScopedEarningSets already walks that org's own ancestors), not the
// top-level org picked in the dialog — a child with its own distinct components (see
// project_kanpeki_dedup_2026_08_11) would otherwise get priced with the wrong numbers.
// Memoized so orgs shared by many employees (the common case) aren't re-resolved per row.
const makeEarningSetsResolver = () => {
    const cache = new Map()
    return (orgId) => {
        const key = String(orgId)
        if (!cache.has(key)) {
            cache.set(key, fetchScopedEarningSets(key).then(sets =>
                [...sets].sort((a, b) => (a.calcType === 'Flat' ? -1 : 1) - (b.calcType === 'Flat' ? -1 : 1))
            ))
        }
        return cache.get(key)
    }
}

const ensureBonusType = async (organizationID) => {
    const existing = await IncentiveType.findOne({
        $or: [{ organizationID, name: DEFAULT_BONUS_TYPE }, { isSystemDefault: true, name: DEFAULT_BONUS_TYPE }],
        isActive: true
    }).lean()
    if (existing) return existing
    const created = await IncentiveType.create({
        name: DEFAULT_BONUS_TYPE,
        description: "One-time bonus payout",
        isActive: true,
        organizationID,
        isTaxable: true,
        taxSection: "17(1)"
    })
    return created.toObject()
}

// ─── POST /api/v1/salary-bulk-onboard ───────────────────────────────────────
export const HandleBulkOnboardSalaries = async (req, res) => {
    try {
        const { organizationID, defaultMonth, defaultYear, dryRun, rows: submittedRows } = req.body
        const isDryRun = String(dryRun) === 'true' || dryRun === true

        if (!organizationID) {
            return res.status(400).json({ success: false, message: "organizationID is required" })
        }
        if (!Array.isArray(submittedRows) || submittedRows.length === 0) {
            return res.status(400).json({ success: false, message: "No rows to onboard" })
        }
        const month = parseInt(defaultMonth)
        const year = parseInt(defaultYear)
        if (!month || month < 1 || month > 12 || !year || year < 2000 || year > 2100) {
            return res.status(400).json({ success: false, message: "Valid defaultMonth (1–12) and defaultYear required" })
        }

        if (req.HRid && req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowed = [...(await resolveScopedOrgIds(req))]
            if (!allowed.includes(String(organizationID))) {
                return res.status(403).json({ success: false, message: "Not authorized for this organization" })
            }
        }

        // Org + every descendant — a Group login's sheet covers every child org's employees.
        const orgScopeIds = await resolveOrgScopeIds(organizationID)
        const activeEmployees = await Employee.find({ organizationID: { $in: orgScopeIds }, status: 'Active' })
            .select(`_id firstname lastname organizationID contactnumber empCode email ${STATUTORY_FLAG_FIELDS}`).lean()
        // Name-only lookup for the plan display (a Group-org submission spans several org
        // names) — kept separate from `emp.organizationID` itself, which every other use
        // below (Salary/Incentive writes, earning-set resolution) needs as a raw ObjectId.
        const orgNameById = new Map(
            (await Organization.find({ _id: { $in: orgScopeIds } }).select('name').lean())
                .map(o => [String(o._id), o.name])
        )
        const getEarningSets = makeEarningSetsResolver()
        // Same three-way fallback the Incentive bulk import and BulkUpdateEmployeeFieldsDialog
        // already use — contact number (digits only, so "+91 98765-43210" still matches),
        // then Emp Code, then email. A raw Mongo ObjectId means nothing to a human filling
        // this in, so the template never prints one (see HandleDownloadOnboardTemplate).
        const byContact = new Map(), byEmpCode = new Map(), byEmail = new Map()
        for (const e of activeEmployees) {
            if (e.contactnumber) byContact.set(String(e.contactnumber).replace(/\D/g, ''), e)
            if (e.empCode) byEmpCode.set(String(e.empCode).trim().toLowerCase(), e)
            if (e.email) byEmail.set(String(e.email).trim().toLowerCase(), e)
        }
        const findEmployeeByIdentifier = (identifier) => {
            const raw = String(identifier ?? '').trim()
            if (!raw) return null
            const digitsOnly = raw.replace(/\D/g, '')
            return (digitsOnly && byContact.get(digitsOnly)) || byEmpCode.get(raw.toLowerCase()) || byEmail.get(raw.toLowerCase()) || null
        }

        const summary = {
            salaries: { created: 0, updated: 0, skipped: 0, failed: 0 },
            incentives: { created: 0, updated: 0, skipped: 0, failed: 0 }
        }
        const errors = []
        const skipped = []
        const plan = []
        const pushErr = (row, column, message) => errors.push({ row, column, message })
        const pushSkip = (row, employee, reason) => skipped.push({ row, employee, reason })

        const ops = []
        for (let i = 0; i < submittedRows.length; i++) {
            const row = submittedRows[i] || {}
            const rowNum = i + 1

            const idCell = String(row.identifier || '').trim()
            if (!idCell) continue
            const emp = findEmployeeByIdentifier(idCell)
            if (!emp) {
                pushErr(rowNum, 'Identifier', `No active employee found matching "${idCell}" (checked contact number, employee code, and email) in this organization. Don't edit the Identifier column — re-download the template if unsure.`)
                continue
            }
            const empName = `${emp.firstname} ${emp.lastname || ''}`.trim()

            const ctcRaw = String(row.ctc ?? '').trim()
            if (ctcRaw === '') {
                // Explicitly reported, not a bare `continue` — the template's own instructions
                // say blank = skip, but that must be VISIBLE in the result, not silent.
                pushSkip(rowNum, empName, 'Monthly CTC left blank')
                continue
            }
            const ctc = parseNumber(ctcRaw)
            if (!Number.isFinite(ctc) || ctc <= 0) {
                pushErr(rowNum, 'Monthly CTC', `Must be a positive number, got "${ctcRaw}"`)
                continue
            }

            const bonusRaw = String(row.bonus ?? '').trim()
            let bonus = 0
            if (bonusRaw !== '') {
                const b = parseNumber(bonusRaw)
                if (!Number.isFinite(b) || b < 0) {
                    pushErr(rowNum, 'One-time Bonus', `Must be 0 or a positive number, got "${bonusRaw}"`)
                    continue
                }
                bonus = b
            }

            // Priced against THIS employee's own org — see makeEarningSetsResolver.
            const earningSets = await getEarningSets(emp.organizationID)
            if (earningSets.length === 0) {
                pushErr(rowNum, 'Identifier', `No active Earning salary components are visible to ${empName}'s organization (checked own + parent orgs + system defaults). Configure them on the Salary Sets page first.`)
                continue
            }

            // `manualComponents` is name-keyed — the only handle a spreadsheet round-trip (or
            // the preview grid's column headers) can carry. Resolved to id-keyed HERE, against
            // THIS employee's own org's earning sets, so a name shared across orgs with
            // different ids (or different calcTypes) can never cross-apply — same principle
            // componentNamesOrdered already relies on in HandleDownloadOnboardTemplate.
            const manualByName = row.manualComponents && typeof row.manualComponents === 'object' ? row.manualComponents : {}
            const manualById = {}
            let manualError = null
            for (const s of earningSets) {
                const raw = manualByName[s.name]
                if (raw === undefined || raw === null || String(raw).trim() === '') continue
                const n = parseNumber(String(raw).trim())
                if (!Number.isFinite(n) || n < 0) {
                    manualError = `${s.name}: must be 0 or a positive number, got "${raw}"`
                    break
                }
                if (n > 0) manualById[String(s._id)] = n
            }
            if (manualError) {
                pushErr(rowNum, 'Manual component', manualError)
                continue
            }

            const distributed = distributeCTCAcrossEarnings(ctc, earningSets, manualById)
            const totalEarnings = round2(distributed.reduce((sum, e) => sum + e.amount, 0))
            // The under-shoot half of the guard below, and the one that matters: an org whose
            // Earning components carry no defaults can't split a CTC at all, so this row would
            // otherwise write a structure summing to nothing while silently ignoring the CTC —
            // a zero-rupee salary that looks successful and only surfaces as a blank payslip at
            // month end. Refused with a reason instead, the same way /salary/quick-assign
            // already refuses it. (A partial under-shoot, where some components DO have
            // defaults, stays accepted — that is this sheet's existing semantics.)
            if (totalEarnings <= 0) {
                pushErr(rowNum, 'Monthly CTC',
                    `${empName}'s organization has no Earning components with default values, ` +
                    `so a single CTC figure cannot be split across them. Set defaults on the ` +
                    `Salary Sets page, or give this employee a structure from the Salaries page instead.`)
                continue
            }
            if (totalEarnings > ctc + 0.5) {
                pushErr(rowNum, 'Monthly CTC',
                    `Components sum to ₹${totalEarnings} which exceeds CTC ₹${ctc}. ` +
                    `Lower the defaults on your Salary Components, or raise CTC.`)
                continue
            }

            ops.push({ employee: emp, ctc, bonus, distributed, totalEarnings, rowNum, empName })
            plan.push({
                row: rowNum,
                employee: empName,
                organization: orgNameById.get(String(emp.organizationID)) || '',
                ctc, bonus, totalEarnings,
                breakup: distributed.map(d => ({ name: d.name, amount: d.amount }))
            })
        }

        if (isDryRun) {
            // Layers employer contributions + employee-side statutory deductions (PF/ESI/PT/
            // LWF/TDS) on top of the ALREADY-COMPUTED `distributed` component amounts, via the
            // same engine + StatutoryConfig the live Salaries page uses — preview-only, never
            // written to `Salary`. Deliberately breakupFromComponents (typed-amounts path),
            // not deriveCtcBreakup (CTC->bisection path): the latter requires components
            // declared via formulaConfig.percentage-of-Basic, which many orgs here don't have
            // configured (they use plain calcType=Percentage-of-CTC `defaultValue`, exactly
            // what `distributed` already correctly reflects) — trying to re-derive from a raw
            // CTC number for those orgs. Parallelized: a Group-org sheet can carry 100+ rows.
            const richBreakups = await Promise.all(ops.map(op =>
                breakupFromComponents({
                    organizationID: op.employee.organizationID,
                    components: op.distributed.map(d => ({ salarySetId: d.set, monthly: d.amount })),
                    employeeFlags: op.employee,
                }).catch(() => ({ ok: false }))
            ))
            plan.forEach((p, i) => {
                if (richBreakups[i]?.ok) p.richBreakup = richBreakups[i]
                else if (richBreakups[i]?.reason) p.richBreakupUnavailable = richBreakups[i].reason
            })

            return res.status(200).json({
                success: true,
                dryRun: true,
                message: `Validation complete. ${ops.length} employee(s) ready to onboard, ${errors.length} error(s), ${skipped.length} skipped.`,
                summary: {
                    salaries: { created: 0, updated: ops.length, skipped: skipped.length, failed: 0 },
                    incentives: { created: 0, updated: ops.filter(o => o.bonus > 0).length, skipped: 0, failed: 0 }
                },
                errors,
                skipped,
                plan: { salaries: plan, incentives: plan.filter(p => p.bonus > 0) }
            })
        }

        // Bonus type is org-scoped — resolve per distinct employee org actually present.
        const bonusOrgIds = [...new Set(ops.filter(o => o.bonus > 0).map(o => String(o.employee.organizationID)))]
        const bonusTypeByOrg = new Map(await Promise.all(bonusOrgIds.map(async id => [id, await ensureBonusType(id)])))

        for (const op of ops) {
            try {
                const empOrgID = op.employee.organizationID
                const salarySetEntries = op.distributed.map(d => ({
                    set: d.set, value: d.value, amount: d.amount
                }))
                const basicpay = op.totalEarnings   // gross earnings; statutory deductions added at calc time
                // Tagged with the EMPLOYEE'S OWN org (not the possibly-Group org selected in
                // the dialog) — downstream org-scoped queries/reports key off this field.
                const existing = await Salary.findOne({
                    employee: op.employee._id, organizationID: empOrgID, month, year
                })
                if (existing) {
                    await Salary.findByIdAndUpdate(existing._id, {
                        basicpay, bonuses: 0, deductions: 0, netpay: basicpay,
                        currency: existing.currency || 'INR',
                        status: existing.status || 'Pending',
                        salarySets: salarySetEntries,
                        // The CTC the whole distribution was derived from. Writing 0 here threw
                        // it away, leaving a record whose Percentage components state a
                        // percentage with nothing recording what it was a percentage OF — so
                        // any '% of Total Salary' component would re-price to zero at payroll.
                        totalSalary: op.ctc || 0
                    })
                    summary.salaries.updated++
                } else {
                    await Salary.create({
                        employee: op.employee._id, organizationID: empOrgID,
                        basicpay, bonuses: 0, deductions: 0, netpay: basicpay,
                        currency: 'INR', status: 'Pending',
                        salarySets: salarySetEntries,
                        totalSalary: op.ctc || 0,
                        month, year
                    })
                    summary.salaries.created++
                }

                if (op.bonus > 0) {
                    const bonusType = bonusTypeByOrg.get(String(empOrgID))
                    const existingInc = await Incentive.findOne({
                        employee: op.employee._id, organizationID: empOrgID, month, year,
                        incentiveTypeName: bonusType.name
                    })
                    if (existingInc) {
                        await Incentive.findByIdAndUpdate(existingInc._id, {
                            amount: op.bonus,
                            isTaxable: bonusType.isTaxable !== false
                        })
                        summary.incentives.updated++
                    } else {
                        await Incentive.create({
                            employee: op.employee._id, organizationID: empOrgID,
                            month, year,
                            amount: op.bonus,
                            incentiveTypeName: bonusType.name,
                            isTaxable: bonusType.isTaxable !== false,
                            remarks: `Bulk onboarded for ${month}/${year}`,
                            createdByType: req.AdminId ? 'Admin' : 'HR',
                            createdById: req.AdminId || req.HRid
                        })
                        summary.incentives.created++
                    }
                }
            } catch (e) {
                pushErr(op.rowNum, '', `Save failed: ${e.message}`)
                summary.salaries.failed++
            }
        }

        summary.salaries.skipped = skipped.length

        logAction(req, "CREATE", "BulkSalaryOnboard", null, "BulkSalaryOnboard", null,
            { summary, totalErrors: errors.length, skipped },
            `Bulk salary onboard for ${month}/${year}: ${JSON.stringify(summary)}`)

        return res.status(200).json({
            success: true,
            dryRun: false,
            message: `Onboarding complete. ${summary.salaries.created + summary.salaries.updated} salary record(s), ${summary.incentives.created + summary.incentives.updated} bonus(es) saved, ${skipped.length} skipped.`,
            summary,
            errors,
            skipped
        })
    } catch (error) {
        console.error("BulkOnboardSalaries error:", error)
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ─── GET /api/v1/salary-bulk-onboard/template ──────────────────────────────
// Returns JSON (org info + active employees + reference breakdowns) — the .xlsx itself is
// built client-side by BulkSalaryOnboardDialog.jsx (ExcelJS + utils/excelExport.js).
export const HandleDownloadOnboardTemplate = async (req, res) => {
    try {
        const { organizationID, month: qMonth, year: qYear } = req.query
        if (!organizationID) {
            return res.status(400).json({ success: false, message: "organizationID required" })
        }

        if (req.HRid && req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            const allowed = [...(await resolveScopedOrgIds(req))]
            if (!allowed.includes(String(organizationID))) {
                return res.status(403).json({ success: false, message: "Not authorized for this organization" })
            }
        }

        const month = parseInt(qMonth) || (new Date().getMonth() + 1)
        const year = parseInt(qYear) || new Date().getFullYear()

        // Org + every descendant — one template covers a Group login's whole child-org roster.
        const orgScopeIds = await resolveOrgScopeIds(organizationID)
        const [org, employees] = await Promise.all([
            Organization.findById(organizationID).select('name').lean(),
            Employee.find({ organizationID: { $in: orgScopeIds }, status: 'Active' })
                .select(`_id firstname lastname department organizationID contactnumber empCode email ${STATUTORY_FLAG_FIELDS}`)
                .populate('department', 'name')
                .populate('organizationID', 'name')
                .sort({ firstname: 1 })
                .lean(),
        ])
        await fillDeputedHostFields(employees)
        const getEarningSets = makeEarningSetsResolver()
        const topLevelEarningSets = await getEarningSets(organizationID)

        // Reverse-engineer each employee's existing CTC from their existing Salary doc,
        // priced against THEIR OWN org's Earning sets (a Group-org sheet can span children
        // with different structures — see makeEarningSetsResolver).
        //
        // Salary is a live "current structure" doc, not a per-month snapshot: HandleCreateSalary
        // and HandleQuickAssign (the Add Salary dialog / inline "Salary Not Set" assign — the two
        // paths that create almost every real record) never stamp month/year at all, and
        // HandleUpdateSalary edits the SAME doc in place rather than versioning it. Only a Salary
        // created by THIS controller's own bulk-onboard submit stamps month/year (to the run's own
        // period). Filtering this lookup by the current month/year therefore missed every
        // employee onboarded any other way — which is nearly everyone — so the sheet showed ₹0
        // and blank CTC for people who already have a real salary configured. Match on
        // employee (+ org) alone, sorted oldest-first so the Map below keeps the newest doc if an
        // employee somehow has more than one.
        const existingSalaries = await Salary.find({
            organizationID: { $in: orgScopeIds },
            employee: { $in: employees.map(e => e._id) },
        }).sort({ createdAt: 1 }).lean()
        const existingCTCByEmp = new Map()
        // setId → amount, per employee — feeds the manual (no-default Flat) columns below so
        // re-running onboard for someone who already carries e.g. Children Education Allowance
        // pre-fills what they have instead of showing blank.
        const existingComponentAmountsByEmp = new Map()
        for (const sal of existingSalaries) {
            const emp = employees.find(e => String(e._id) === String(sal.employee))
            if (!emp) continue
            const earningSetIds = new Set((await getEarningSets(emp.organizationID?._id || emp.organizationID)).map(s => s._id.toString()))
            let ctc = 0
            const bySetId = new Map()
            for (const s of sal.salarySets || []) {
                if (earningSetIds.has(s.set?.toString())) {
                    const amount = Number(s.amount ?? s.value ?? 0)
                    ctc += amount
                    bySetId.set(String(s.set), amount)
                }
            }
            if (ctc > 0) existingCTCByEmp.set(String(sal.employee), round2(ctc))
            existingComponentAmountsByEmp.set(String(sal.employee), bySetId)
        }

        // Note: the FULL statutory-inclusive breakdown (employer PF/ESI/LWF, employee
        // deductions, net take-home) is deliberately NOT computed here — it stays a
        // web-preview-only feature (see the dry-run branch of HandleBulkOnboardSalaries),
        // because replicating PF/ESI/TDS ceilings and slabs as live Excel formulas would risk
        // drifting from the real statutoryEngine. What DOES belong in the downloaded sheet —
        // per the user's explicit ask — is the Salary Set component breakdown itself (Basic
        // Pay, HRA, ...), which distributeCTCAcrossEarnings's Flat/Percentage rules ARE simple
        // enough to express as live formulas without drift risk. See below.

        // Per-employee resolved Earning components — ALL of them, including Formula-type
        // (e.g. HRA as %-of-Basic). Flat/Percentage get a live Excel formula on the frontend
        // (see BulkSalaryOnboardDialog.jsx) because that math is simple enough to replicate
        // without drift risk — same rule `distributeCTCAcrossEarnings` uses. Formula-type
        // can't be safely replicated that way (it may depend on other components, conditions,
        // limits — real engine territory), but it still gets its own column with a "computed
        // at payroll" placeholder: leaving it out entirely just because it can't be
        // live-previewed made a real, active, configured component invisible, which read as
        // "this org doesn't have HRA" when it very much does.
        // ONE SHARED COLUMN PER NAME across the whole roster: each employee's cell is priced
        // with THEIR OWN org's version of that name (Kanpeki's Percentage "Basic Pay" vs
        // Impavido's Flat "Basic Pay" both render under the same "Basic Pay" column, each
        // row using its own employee's rule) — same principle as pricing already applied
        // throughout this file (see makeEarningSetsResolver).
        // A Percentage component with no usable default gets NO column — a per-employee RATE
        // (not a rupee amount) has nothing sensible to type into a bulk sheet cell for it.
        // A Flat component with no default DOES get a column: it's editable, actually read on
        // upload, and actually saved (see distributeCTCAcrossEarnings's `manualAmounts` and the
        // "manual"/`hasDefault: false` column BulkSalaryOnboardDialog.jsx renders for it) — a
        // Flat rupee figure with no org-wide default is exactly the case a per-employee
        // allowance needs (Children Education/Hostel Allowance can't default to one number for
        // everyone). Formula components keep their "Auto (see payslip)" column: they legitimately
        // have no defaultValue and are priced by the engine at payroll time, not by this sheet.
        const sheetPriceable = (s) => s.calcType !== 'Percentage' || usableDefault(s.defaultValue) !== null
        const componentNamesOrdered = []
        const componentsByEmp = new Map()
        const firstSeenSet = new Map()   // name -> the SalarySet that first introduced it, for the sort below
        for (const e of employees) {
            const sets = (await getEarningSets(e.organizationID?._id || e.organizationID)).filter(sheetPriceable)
            componentsByEmp.set(String(e._id), sets)
            for (const s of sets) {
                if (componentNamesOrdered.includes(s.name)) continue
                componentNamesOrdered.push(s.name)
                firstSeenSet.set(s.name, s)
            }
        }
        // Basic Pay, then HRA, then everything else — the order a payslip/breakdown reads in,
        // not the Flat-before-Percentage order makeEarningSetsResolver's cache sorts by for its
        // OWN purpose (distributeCTCAcrossEarnings). `category` distinguishes Basic (no 'HRA'
        // category exists — see config/enums.js SALARY_SET_CATEGORIES — so HRA is name-matched,
        // same fallback isBasicLine in utils/salaryListMeta.js uses for Basic).
        const isBasicSet = (s) => s?.category === 'Basic' || /^basic\s*pay$/i.test(s?.name || '')
        const isHRASet = (s) => /^hra$/i.test(s?.name || '') || /house\s*rent/i.test(s?.name || '')
        const displayPriority = (name) => {
            const s = firstSeenSet.get(name)
            if (isBasicSet(s)) return 0
            if (isHRASet(s)) return 1
            return 2
        }
        componentNamesOrdered.sort((a, b) => displayPriority(a) - displayPriority(b))

        const orgName = org?.name || 'Organization'
        const monthLabel = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][month]

        // Build a one-line preview of how each component is computed, from the SELECTED
        // org's own structure — a caveat is added below when child orgs may differ.
        // Same `sheetPriceable` filter as the columns: a component the sheet cannot set must
        // not be advertised here as "Incentive=₹0" either, which reads as a real rule.
        const hintSets = topLevelEarningSets.filter(sheetPriceable)
        const breakupHint = hintSets.length > 0
            ? hintSets.map(s => {
                const dv = Number(s.defaultValue) || 0
                if (s.calcType === 'Flat') return usableDefault(s.defaultValue) !== null ? `${s.name}=₹${dv}` : `${s.name}=manual per employee`
                if (s.calcType === 'Percentage') return `${s.name}=${dv}% of CTC`
                return `${s.name}=Formula`
            }).join('  ·  ')
            : '(no salary components configured)'
        const spansMultipleOrgs = orgScopeIds.length > 1

        // Data only — BulkSalaryOnboardDialog.jsx builds the .xlsx client-side (ExcelJS +
        // utils/excelExport.js's shared branding/footer), matching AdminImportDialog and
        // BulkUpdateEmployeeFieldsDialog. Every employee gets a human identifier
        // (contactnumber → empCode → email, same fallback order as the Incentive import) —
        // never a raw Mongo ObjectId, which means nothing to whoever's filling this in.
        const responseEmployees = employees.map(e => {
            const compsByName = new Map((componentsByEmp.get(String(e._id)) || []).map(s => [s.name, s]))
            return {
                employeeID: String(e._id),
                identifier: e.contactnumber || e.empCode || e.email || String(e._id),
                organization: e.organizationID?.name || '',
                name: `${e.firstname} ${e.lastname || ''}`.trim(),
                department: e.department?.name || '',
                existingCTC: existingCTCByEmp.get(String(e._id)) || null,
                // Per column in componentNamesOrdered: null if this employee's org doesn't have
                // that name at all, else { calcType, defaultValue, hasDefault, existingAmount }.
                // `hasDefault: false` on a Flat component is what tells the frontend to render a
                // blank/editable "manual" cell instead of a live formula — `existingAmount`
                // pre-fills it from what this employee already has saved, if anything.
                components: componentNamesOrdered.map(name => {
                    const c = compsByName.get(name)
                    if (!c) return null
                    const hasDefault = usableDefault(c.defaultValue) !== null
                    const existingAmount = (!hasDefault && c.calcType === 'Flat')
                        ? (existingComponentAmountsByEmp.get(String(e._id))?.get(String(c._id)) ?? null)
                        : null
                    return { calcType: c.calcType, defaultValue: Number(c.defaultValue) || 0, hasDefault, existingAmount }
                }),
            }
        })

        return res.status(200).json({
            success: true,
            data: {
                orgName, month, year, monthLabel,
                breakupHint, spansMultipleOrgs,
                componentNamesOrdered,
                employees: responseEmployees,
            }
        })
    } catch (error) {
        console.error("Template download error:", error)
        return res.status(500).json({ success: false, message: error.message })
    }
}
