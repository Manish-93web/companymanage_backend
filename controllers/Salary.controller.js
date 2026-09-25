import mongoose from "mongoose"
import { Employee } from "../models/Employee.model.js"
import { HumanResources } from "../models/HR.model.js"
import { Salary } from "../models/Salary.model.js"
import { Organization } from "../models/Organization.model.js"
import { SalarySet } from "../models/SalarySet.model.js"
import { fetchDescendantOrganizationIds } from "../utils/hierarchy.js"
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js"
import { computeSalaryListMeta, SALARY_LINE_DISPLAY_FIELDS } from "../utils/salaryListMeta.js"
import { calculateSalaryStructure } from "../utils/salaryEngine.js"
import { payrollApplicableFilter } from "../utils/attendanceExemption.js"
import { logAction, logSalaryAction } from "../utils/logger.js"
import { fillDeputedHostFields } from "../utils/deputationVisibility.js"
import { breakupFromComponents } from "../services/CtcBreakup.service.js"
import { guardOrgScope, isOrgInScope } from "../utils/orgScopeGuard.js"
import { distributeCTCAcrossEarnings, fetchScopedEarningSets } from "./SalaryBulkOnboard.controller.js"
import { buildDetailedSalaryWorkbook } from "../utils/salaryExportExcel.js"

// Reuses the SAME statutory pricing the offer/appointment-letter annexure uses
// (services/CtcBreakup.service.js), fed with the amounts the salary engine already
// computed per component — so the Salaries page and a letter annexure can never disagree
// about what an employee's CTC is. Best-effort: returns null rather than blocking a
// create/update when the org's statutory config can't be resolved (e.g. no priced
// components, or a component outside the org's usable scope).
//
// Returns the FULL gross→CTC bridge: `statutoryDeductions` are ONLY the employee-side
// statutory lines (PF/ESI/PT/LWF/TDS) — the record's own structural Deduction components
// are filtered out by name so callers can list both without ever showing one twice.

// The employee-level statutory flags the CTC pricing needs (PF opt-out, PF basis override,
// ESI exemption, tax regime). Without these the Salaries page priced every record on org
// defaults alone — an opted-out employee still showed a PF deduction on their salary record.
export const employeeStatutoryFlags = async (employeeOrId) => {
    if (!employeeOrId) return null;
    if (typeof employeeOrId === 'object' && employeeOrId.pfOptOut !== undefined) return employeeOrId;
    const id = employeeOrId?._id || employeeOrId;
    return Employee.findById(id).select('pfOptOut pfContributionBasis pfEmployerContributionBasis esiManualExempt tdsManualExempt taxRegimePreference').lean();
};

export const computeSalaryCtc = async (organizationID, usedSets, employeeFlags = null) => {
    if (!organizationID || !Array.isArray(usedSets) || !usedSets.length) return null
    const components = usedSets
        .filter(u => u.set && Number(u.amount) > 0)
        .map(u => ({ salarySetId: u.set._id || u.set, monthly: Number(u.amount) }))
    if (!components.length) return null
    try {
        const result = await breakupFromComponents({ organizationID, components, employeeFlags })
        if (!result.ok) return null
        const structuralDeductionNames = new Set(
            (await SalarySet.find({ _id: { $in: components.map(c => c.salarySetId) }, type: 'Deduction' })
                .select('name').lean()).map(s => s.name)
        )
        return {
            ctcMonthly: result.ctcMonthly,
            ctcAnnual: result.ctcAnnual,
            grossMonthly: result.grossMonthly,
            employerContributions: result.employerContributions,
            statutoryDeductions: (result.deductions || [])
                .filter(d => !structuralDeductionNames.has(d.label))
                .map(d => ({ label: d.label, monthly: d.monthly })),
            netMonthly: result.netMonthly,
            taxRegime: result.taxRegime,
        }
    } catch {
        return null
    }
}

export const HandleCreateSalary = async (req, res) => {
    try {
        const { employeeID, currency, salarySets, salaryCalculationID } = req.body

        if (!employeeID || !currency || !Array.isArray(salarySets)) {
            return res.status(400).json({ success: false, message: "employeeID, currency and salarySets are required" })
        }

        const employee = await Employee.findById(employeeID)

        if (!employee || employee.status !== 'Active') {
            return res.status(403).json({ success: false, message: "Salary creation denied: Employee is not active" })
        }
        if (!(await guardOrgScope(req, res, employee.organizationID))) return

        // Determine Organization ID: Use req.ORGID (for HR) or fallback to employee's organization (for Admin)
        const orgID = req.ORGID || employee.organizationID

        if (!orgID) {
            return res.status(400).json({ success: false, message: "Organization ID could not be determined" })
        }

        const totalSalary = req.body.totalSalary ? Number(req.body.totalSalary) : 0

        let calculatedResult = { basicpay: 0, bonuses: 0, deductions: 0, netpay: 0, usedSets: [] };

        if (Array.isArray(salarySets) && salarySets.length > 0) {
            const ids = salarySets.map(s => s.id);
            const sets = await SalarySet.find({ _id: { $in: ids }, isActive: true });

            const hasFlat = sets.some(s => s.calcType === 'Flat');
            // `totalSalary`, NOT `totalSalaryLegacy`. The dialog used to multiply percentages
            // by the total in the browser and post rupees; it now posts the percentage and the
            // server resolves it against this total for any component whose master is
            // `baseType: 'TotalSalary'`. Passing the legacy flag here would read those raw
            // percentages as rupee amounts — an HRA of "40" would be saved as ₹40.
            calculatedResult = calculateSalaryStructure(salarySets, sets, {
                totalSalary,
                treatAllAsAbsolute: !hasFlat && !totalSalary
            });
        }
        
        const { basicpay: computedBasicPay, bonuses, deductions, usedSets } = calculatedResult;

        if (computedBasicPay === 0) {
            // Log warning but allow proceeding dynamically if they don't use 'Basic Pay'
            // console.warn("Legacy strict Basic Pay check bypassed by dynamic formula engine.");
        }

        // --- INTEGRATION WITH SALARY CALCULATION ---
        let overtimePay = 0;
        let absentDeduction = 0;
        let calculationRef = null;

        if (salaryCalculationID) {
            const { SalaryCalculation } = await import("../models/SalaryCalculation.model.js"); // Dynamic import to avoid circular dependency if any
            const calculation = await SalaryCalculation.findOne({ _id: salaryCalculationID, employee: employeeID });
            
            if (calculation) {
                calculationRef = calculation._id;
                overtimePay = calculation.overtimePay || 0;
                absentDeduction = calculation.deduction || 0;
                
                // Add to total
                bonuses += overtimePay;
                deductions += absentDeduction;
            }
        }
        // -------------------------------------------

        const netpay = (computedBasicPay + bonuses) - deductions
        const ctc = await computeSalaryCtc(orgID, usedSets, await employeeStatutoryFlags(employeeID))

        const salarycheck = await Salary.findOne({
            employee: employeeID,
            basicpay: computedBasicPay,
            bonuses: bonuses,
            deductions: deductions,
            netpay: netpay,
            currency: currency,
            organizationID: orgID
        })

        if (salarycheck) {
            return res.status(400).json({ success: false, message: "Particular salary record already exists for this employee" })
        }

        const salary = await Salary.create({
            employee: employeeID,
            basicpay: computedBasicPay,
            bonuses: bonuses,
            deductions: deductions,
            netpay: netpay,
            totalSalary: totalSalary,
            ctcMonthly: ctc?.ctcMonthly,
            ctcAnnual: ctc?.ctcAnnual,
            statutoryDeductions: ctc?.statutoryDeductions || [],
            currency: currency,
            salarySets: usedSets,
            salaryCalculation: calculationRef,
            organizationID: employee.organizationID
        })

        employee.salary.push(salary._id)
        await employee.save()

        logAction(req, "CREATE", "Salary", salary._id, "Salary", {}, {
            employee: employeeID, netpay, basicpay: computedBasicPay
        }, `Salary record created for employee ${employeeID}`)
        logSalaryAction(
            req, "CREATE", "Salary", salary._id, "Salary",
            {}, { employee: employeeID, netpay, basicpay: computedBasicPay },
            `Salary record created for employee ${employeeID}`,
            {},
            {
                employeeID,
                salaryID:    salary._id,
                eventType:   "SALARY_CREATED",
                source:      "Manual",
                newBasicPay: computedBasicPay,
                newNetPay:   netpay,
            }
        )

        return res.status(200).json({ success: true, message: "Salary created successfully", data: salary })

    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}


/**
 * POST /api/v1/salary/quick-assign
 *
 * Give a salary structure to employees who have NO Salary record yet — the write half of the
 * Salaries page's "Salary Not Set" filter. Handles ONE employee (inline cell edit) and MANY
 * (select rows then apply) through the same endpoint, because they are the same operation at
 * different N; a separate bulk route would be a second place for this rule to drift.
 *
 * Body: { employeeIDs: [id, ...], currency?, and exactly one of:
 *           monthlyCTC   — priced across the org's active Earning components via the SAME
 *                          distributeCTCAcrossEarnings the Bulk Salary Onboard sheet uses.
 *           salarySets   — [{ id, value }], an explicit per-component structure (the
 *                          per-component inline columns), passed through unchanged. }
 *
 * Per-employee outcomes are reported individually rather than all-or-none: this is an
 * assignment action on a list the user is working through, not the import of one document —
 * failing 19 valid rows because the 20th has no components configured would be worse than
 * naming the one to fix. Nothing is half-written per employee: each is a single Salary.create.
 */
export const HandleQuickAssignSalary = async (req, res) => {
    try {
        const { employeeIDs, monthlyCTC, salarySets: explicitSets, currency = "INR" } = req.body

        if (!Array.isArray(employeeIDs) || employeeIDs.length === 0) {
            return res.status(400).json({ success: false, message: "employeeIDs must be a non-empty array" })
        }
        if (employeeIDs.length > 200) {
            return res.status(400).json({ success: false, message: "Assign at most 200 employees at a time" })
        }
        const hasCTC = monthlyCTC !== undefined && monthlyCTC !== null && String(monthlyCTC).trim() !== ""
        const hasSets = Array.isArray(explicitSets) && explicitSets.length > 0
        if (hasCTC === hasSets) {
            return res.status(400).json({ success: false, message: "Provide either monthlyCTC or salarySets, not both" })
        }

        let ctc = 0
        if (hasCTC) {
            ctc = Number(monthlyCTC)
            if (!Number.isFinite(ctc) || ctc <= 0) {
                return res.status(400).json({ success: false, message: "monthlyCTC must be a number greater than 0" })
            }
        }

        const employees = await Employee.find({ _id: { $in: employeeIDs } })
            .select("firstname lastname empCode status organizationID payrollApplicable")

        const created = []
        const failed = []
        const fail = (idOrEmp, reason) => failed.push({
            employeeID: String(idOrEmp?._id || idOrEmp),
            name: idOrEmp?.firstname ? `${idOrEmp.firstname}${idOrEmp.lastname ? " " + idOrEmp.lastname : ""}` : undefined,
            empCode: idOrEmp?.empCode,
            reason,
        })

        const found = new Map(employees.map(e => [String(e._id), e]))
        for (const id of employeeIDs) if (!found.has(String(id))) fail(id, "Employee not found")

        // Earning components are org-scoped, so a multi-org selection must price each employee
        // against THEIR OWN org, never the first one seen. Cached per org so a 200-row
        // selection inside one company still costs a single lookup.
        const earningSetCache = new Map()
        const earningSetsFor = async (orgID) => {
            const key = String(orgID)
            if (!earningSetCache.has(key)) earningSetCache.set(key, await fetchScopedEarningSets(key))
            return earningSetCache.get(key)
        }

        for (const emp of employees) {
            try {
                if (emp.status !== "Active") { fail(emp, `Employee is ${emp.status}, not Active`); continue }
                // Same reason the "missing" list excludes these: someone deliberately out of
                // payroll is not missing a structure, and creating one would put them back into
                // the very run payrollApplicable took them out of.
                if (emp.payrollApplicable === false) { fail(emp, "Excluded from payroll — turn Payroll Applicable on first"); continue }
                if (!(await isOrgInScope(req, emp.organizationID))) { fail(emp, "Outside your organization scope"); continue }

                const already = await Salary.findOne({ employee: emp._id }).select("_id").lean()
                if (already) { fail(emp, "Already has a salary record"); continue }

                let requestedSets
                let totalSalary
                if (hasCTC) {
                    const earningSets = await earningSetsFor(emp.organizationID)
                    if (!earningSets.length) {
                        fail(emp, "No active Earning salary components are visible to this organization — configure them on the Salary Sets page first")
                        continue
                    }
                    const distributed = distributeCTCAcrossEarnings(ctc, earningSets)
                    // Tested against `earningSets`, NOT against `distributed.length`: since
                    // distributeCTCAcrossEarnings also drops components that declare no share,
                    // an empty result no longer means "all Formula-type" on its own, and the two
                    // causes need different messages because they need different fixes.
                    if (!earningSets.some(s => s.calcType === 'Flat' || s.calcType === 'Percentage')) {
                        fail(emp, "This organization's Earning components are all Formula-type, which a flat CTC cannot be split across — set the components explicitly instead")
                        continue
                    }
                    const componentTotal = Math.round(distributed.reduce((sum, d) => sum + d.amount, 0) * 100) / 100
                    // A CTC can only be SPLIT by components that say what share they take —
                    // a Percentage default, or a Flat rupee default. An org whose components
                    // all lack a defaultValue (a real and common state) declares no shares at
                    // all, so distributeCTCAcrossEarnings returns nothing to price the CTC
                    // against. Refused with a reason rather than written: a silent zero-rupee
                    // structure looks successful, passes every later check, and only surfaces as
                    // a blank payslip at the end of the month. The per-component mode below is
                    // the correct route for these orgs, and the message says so.
                    if (componentTotal <= 0) {
                        fail(emp, "This organization's Earning components have no default values, so a single CTC figure cannot be split across them — set defaults on the Salary Sets page, or enter the per-component amounts instead")
                        continue
                    }
                    if (componentTotal > ctc + 0.5) {
                        fail(emp, `Components sum to ${componentTotal} which exceeds the CTC ${ctc} — lower the component defaults or raise the CTC`)
                        continue
                    }
                    requestedSets = distributed.map(d => ({ id: String(d.set), value: d.value }))
                    totalSalary = ctc
                } else {
                    requestedSets = explicitSets.map(l => ({ id: String(l.id), value: Number(l.value) || 0 }))
                    totalSalary = Number(req.body.totalSalary) || 0
                }

                // From here the maths is HandleCreateSalary's, verbatim — same
                // calculateSalaryStructure call, same treatAllAsAbsolute rule, same
                // computeSalaryCtc — so a record made here is indistinguishable from one made
                // through the Add Salary dialog.
                const sets = await SalarySet.find({ _id: { $in: requestedSets.map(l => l.id) }, isActive: true })
                if (!sets.length) { fail(emp, "None of the selected salary components are active"); continue }
                const hasFlat = sets.some(s => s.calcType === "Flat")
                const { basicpay, bonuses, deductions, usedSets } = calculateSalaryStructure(requestedSets, sets, {
                    totalSalary,
                    treatAllAsAbsolute: !hasFlat && !totalSalary,
                })
                const netpay = (basicpay + bonuses) - deductions
                const ctcBreakup = await computeSalaryCtc(emp.organizationID, usedSets, await employeeStatutoryFlags(emp._id))

                const salary = await Salary.create({
                    employee: emp._id,
                    basicpay, bonuses, deductions, netpay,
                    totalSalary,
                    ctcMonthly: ctcBreakup?.ctcMonthly,
                    ctcAnnual: ctcBreakup?.ctcAnnual,
                    statutoryDeductions: ctcBreakup?.statutoryDeductions || [],
                    currency,
                    salarySets: usedSets,
                    organizationID: emp.organizationID,
                    status: "Pending",
                })

                // $push, not emp.salary.push() + save(): save() revalidates the WHOLE employee
                // document, so an employee carrying any pre-existing invalid field would throw
                // here and orphan a salary that was already written.
                await Employee.updateOne({ _id: emp._id }, { $push: { salary: salary._id } })

                logSalaryAction(
                    req, "CREATE", "Salary", salary._id, "Salary",
                    {}, { employee: String(emp._id), netpay, basicpay },
                    `Salary structure quick-assigned to ${emp.empCode || emp._id}`,
                    {},
                    {
                        employeeID: String(emp._id),
                        salaryID: salary._id,
                        eventType: "SALARY_CREATED",
                        source: hasCTC ? "QuickAssignCTC" : "QuickAssignComponents",
                        newBasicPay: basicpay,
                        newNetPay: netpay,
                    }
                )

                created.push({
                    employeeID: String(emp._id),
                    name: `${emp.firstname}${emp.lastname ? " " + emp.lastname : ""}`,
                    empCode: emp.empCode,
                    salaryID: String(salary._id),
                    netpay,
                })
            } catch (e) {
                fail(emp, e.message)
            }
        }

        logAction(req, "CREATE", "Salary", null, "Salary", {},
            { created: created.length, failed: failed.length, mode: hasCTC ? "monthlyCTC" : "salarySets" },
            `Quick-assign salary: ${created.length} created, ${failed.length} failed`)

        return res.status(200).json({
            success: created.length > 0,
            message: failed.length === 0
                ? `Salary set for ${created.length} employee(s)`
                : `Salary set for ${created.length} of ${employeeIDs.length} employee(s) — ${failed.length} could not be set`,
            created,
            failed,
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

export const HandleAllSalary = async (req, res) => {
    try {
        const { organizationID, hrID, employeeID, status, search = "" } = req.query;
        const { page, limit } = req.query;

        // Resolve org scope.
        //   Org-scoped caller (HR / permitted employee): own tree ∪ explicit multi-org grant.
        //     An `organizationID` query param NARROWS within that set — it can never widen it,
        //     so the picker is safe to expose to non-Admins. Needed now that a scoped user can
        //     legitimately span several companies and wants to view one at a time.
        //   Admin (no req.ORGID): organizationID selects the org + its descendants.
        //   `hrID` narrows to that HR's own org EXACTLY (no descendant expansion) — mirrors
        //   HandleGetAllSalariesForAdmin's own hrID param and its own organizationID-before-
        //   hrID precedence, added so the Admin-only duplicate can retire onto this endpoint.
        let orgScope = null;
        if (req.ORGID && req.ORGID !== "all") {
            const scoped = await resolveScopedOrgIds(req);
            if (organizationID && organizationID !== "all") {
                // Intersect the request with what they may see; an out-of-scope id yields an
                // empty set (matches nothing) rather than silently falling back to everything.
                const requested = new Set([
                    organizationID.toString(),
                    ...(await fetchDescendantOrganizationIds(organizationID)).map(String),
                ]);
                orgScope = { $in: [...scoped].filter(id => requested.has(id)) };
            } else if (hrID && hrID !== "all") {
                // Fail closed: an out-of-scope HR pick yields an empty set, same treatment
                // as an out-of-scope organizationID pick above.
                const hr = await HumanResources.findById(hrID).select("organizationID");
                const hrOrgID = hr?.organizationID?.toString();
                orgScope = hrOrgID && scoped.has(hrOrgID) ? hrOrgID : { $in: [] };
            } else {
                orgScope = { $in: [...scoped] };
            }
        } else if (organizationID && organizationID !== "all") {
            const descendants = await fetchDescendantOrganizationIds(organizationID);
            orgScope = { $in: [organizationID, ...descendants] };
        } else if (hrID && hrID !== "all") {
            const hr = await HumanResources.findById(hrID).select("organizationID");
            if (hr?.organizationID) orgScope = hr.organizationID;
        }

        const displayPopulate = (q) => q
            .populate({
                path: "employee",
                select: "firstname lastname department designation organizationID empCode status",
                populate: [
                    { path: "department", select: "name" },
                    { path: "designation", select: "name" },
                    { path: "organizationID", select: "name" }
                ]
            })
            .populate({ path: 'salarySets.set', select: SALARY_LINE_DISPLAY_FIELDS })
            .populate("organizationID", "name")
            .sort({ createdAt: -1 });

        // ── Single-employee mode (Salary Revision dialog) — no pagination / meta ──
        if (employeeID) {
            const query = { employee: employeeID };
            if (orgScope) query.organizationID = orgScope;
            const salary = await displayPopulate(Salary.find(query));
            await fillDeputedHostFields(salary.map(s => s.employee).filter(Boolean));
            return res.status(200).json({ success: true, message: "All salary records retrieved successfully", data: salary });
        }

        // ── List mode: restrict to Active employees (+ optional name/code search) ──
        const empFilter = { status: 'Active' };
        if (orgScope) empFilter.organizationID = orgScope;
        if (search) {
            const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const rx = new RegExp(escaped, "i");
            empFilter.$or = [
                { firstname: rx }, { lastname: rx }, { empCode: rx },
                { $expr: { $regexMatch: { input: { $concat: [{ $ifNull: ["$firstname", ""] }, " ", { $ifNull: ["$lastname", ""] }] }, regex: escaped, options: "i" } } },
            ];
        }

        // `includeExcluded=true` reveals people whose payroll is switched off; by default they
        // are hidden, because a salary list showing a director who draws no salary invites
        // exactly the zero-rupee-payslip mistake payrollApplicable exists to prevent. Hidden,
        // NOT silently dropped: `counts.excludedFromPayroll` reports how many rows that costs.
        const includeExcluded = String(req.query.includeExcluded ?? "") === "true";

        // Two disjoint sets over the SAME org/search filter, so the visible list and the
        // excluded count can never describe different populations. payrollApplicableFilter()
        // is the same `$ne: false` predicate the salary RUN uses (utils/attendanceExemption.js)
        // rather than a second, drifting definition of "gets paid".
        const [payrolledEmployees, excludedEmployees] = await Promise.all([
            Employee.find({ ...empFilter, ...payrollApplicableFilter() }).select('_id'),
            Employee.find({ ...empFilter, payrollApplicable: false }).select('_id'),
        ]);
        const payrolledEmployeeIds = payrolledEmployees.map(e => e._id);
        const excludedEmployeeIds = excludedEmployees.map(e => e._id);
        const activeEmployeeIds = includeExcluded
            ? [...payrolledEmployeeIds, ...excludedEmployeeIds]
            : payrolledEmployeeIds;

        // How many salary rows the exclusion is hiding right now. Counted over Salary docs
        // (not employees) because that is the unit this list shows — the number has to mean
        // "rows you are not seeing", or the Show toggle would reveal a different count than it
        // promised. Zero when includeExcluded is on: nothing is hidden then.
        const excludedRowCount = (!includeExcluded && excludedEmployeeIds.length)
            ? await Salary.countDocuments({
                employee: { $in: excludedEmployeeIds },
                ...(orgScope ? { organizationID: orgScope } : {}),
            })
            : 0;


        const baseQuery = { employee: { $in: activeEmployeeIds } };
        if (orgScope) baseQuery.organizationID = orgScope;

        // Aggregates over the whole org/search-filtered set — lean, no employee populate.
        const leanSalaries = await Salary.find(baseQuery)
            .select('employee status basicpay bonuses netpay totalSalary ctcMonthly ctcAnnual currency salarySets')
            .populate({ path: 'salarySets.set', select: SALARY_LINE_DISPLAY_FIELDS })
            .lean();
        const leanSalariesEmployeeIds = leanSalaries.map(sal => String(sal.employee));
        // The currency a newly-created structure should default to. Taken from what this scope
        // already uses rather than hardcoded, so a non-INR tenant's "Salary Not Set" rows don't
        // offer to create records in the wrong currency.
        const defaultCurrency = leanSalaries.find(sal => sal.currency)?.currency || 'INR';
        const meta = computeSalaryListMeta(leanSalaries, status);

        // ── "Salary Not Set" ── payroll-applicable Active employees with NO salary record.
        // The gap between "payroll will try to pay this person" and "there is a structure to
        // pay them from" — the population that silently produces nothing on a payroll run.
        // Derived from `payrolledEmployeeIds` (never the includeExcluded superset): someone
        // deliberately excluded from payroll is not MISSING a salary, they are correctly
        // without one, and listing them here would send HR to fix a non-problem.
        const salariedEmployeeIds = new Set(leanSalariesEmployeeIds);
        const missingEmployeeIds = payrolledEmployeeIds.filter(id => !salariedEmployeeIds.has(String(id)));
        meta.counts.missing = missingEmployeeIds.length;
        meta.counts.excludedFromPayroll = excludedRowCount;

        if (status === "missing") {
            // Employee-shaped rows, deliberately nested under `employee` so the list's existing
            // name/department/designation/organization columns render them with no special
            // casing. `_id: null` + `isMissing` is what tells the client this row has no Salary
            // document behind it yet, so it must POST a create rather than PATCH an update.
            const missingTotal = missingEmployeeIds.length;
            const pageNum = Math.max(1, parseInt(page, 10) || 1);
            const limitNum = Math.min(500, Math.max(1, parseInt(limit, 10) || 50));
            const paged = (page && limit)
                ? missingEmployeeIds.slice((pageNum - 1) * limitNum, pageNum * limitNum)
                : missingEmployeeIds;
            const missingEmployees = await Employee.find({ _id: { $in: paged } })
                .select('firstname lastname department designation organizationID empCode status employmentType joiningDate')
                .populate('department', 'name')
                .populate('designation', 'name')
                .populate('organizationID', 'name')
                .sort({ firstname: 1 })
                .lean();
            await fillDeputedHostFields(missingEmployees);
            return res.status(200).json({
                success: true,
                message: "Employees without a salary record retrieved successfully",
                data: missingEmployees.map(emp => ({
                    _id: null,
                    isMissing: true,
                    employee: emp,
                    organizationID: emp.organizationID,
                    currency: defaultCurrency,
                    salarySets: [],
                    basicpay: null, bonuses: null, deductions: null, netpay: null,
                    totalSalary: null, ctcMonthly: null, ctcAnnual: null,
                    statutoryDeductions: [],
                    status: null,
                })),
                pagination: (page && limit)
                    ? { total: missingTotal, page: pageNum, limit: limitNum, pages: Math.ceil(missingTotal / limitNum) || 1 }
                    : { total: missingTotal, page: 1, limit: missingTotal || 1, pages: 1 },
                counts: meta.counts,
                totals: meta.totals,
                components: meta.components,
            });
        }

        const displayQuery = { ...baseQuery };
        if (status && status !== "all") displayQuery.status = status;
        const total = status && status !== "all" ? (meta.counts[status] || 0) : meta.counts.all;

        let salaryQuery = displayPopulate(Salary.find(displayQuery));
        let pagination = { total, page: 1, limit: total || 1, pages: 1 };
        if (page && limit) {
            const pageNum = Math.max(1, parseInt(page, 10) || 1);
            const limitNum = Math.min(500, Math.max(1, parseInt(limit, 10) || 50));
            salaryQuery = salaryQuery.skip((pageNum - 1) * limitNum).limit(limitNum);
            pagination = { total, page: pageNum, limit: limitNum, pages: Math.ceil(total / limitNum) || 1 };
        }
        const salary = await salaryQuery;
        await fillDeputedHostFields(salary.map(s => s.employee).filter(Boolean));

        return res.status(200).json({
            success: true,
            message: "All salary records retrieved successfully",
            data: salary,
            pagination,
            counts: meta.counts,
            totals: meta.totals,
            components: meta.components,
        });

    } catch (error) {
        return res.status(500).json({ success: false, error: error.message, message: "Internal Server Error" });
    }
}

// Server-side Salaries export (Docs/EXCEL_EXPORT_HOW_IT_WORKS.md) — ONE shared endpoint AND ONE
// report shape (the detailed statutory-breakdown format, formerly HR-only) for every caller —
// Admin, HR, Owner, or any other role granted PAYROLL_EXPORT. Only the underlying data/org-scope
// varies by caller, never the file's structure — same principle as HandleAllSalary above
// (branches by role internally, not a separate Admin/HR endpoint). Deliberately does NOT share a
// helper with HandleAllSalary above — its own self-contained copy of the org/employee scope
// logic, so this new, additive endpoint can never risk regressing that live, heavily-used list
// handler. Gated by the PAYROLL_EXPORT permission (same key the frontend's export button
// PermissionGate checks) rather than by req.AdminId/role.
export const HandleExportSalaries = async (req, res) => {
    try {
        const { organizationID, hrID, status, search = "" } = req.query;

        let orgScope = null;
        if (req.ORGID && req.ORGID !== "all") {
            const scoped = await resolveScopedOrgIds(req);
            if (organizationID && organizationID !== "all") {
                const requested = new Set([
                    organizationID.toString(),
                    ...(await fetchDescendantOrganizationIds(organizationID)).map(String),
                ]);
                orgScope = { $in: [...scoped].filter(id => requested.has(id)) };
            } else if (hrID && hrID !== "all") {
                const hr = await HumanResources.findById(hrID).select("organizationID");
                const hrOrgID = hr?.organizationID?.toString();
                orgScope = hrOrgID && scoped.has(hrOrgID) ? hrOrgID : { $in: [] };
            } else {
                orgScope = { $in: [...scoped] };
            }
        } else if (organizationID && organizationID !== "all") {
            const descendants = await fetchDescendantOrganizationIds(organizationID);
            orgScope = { $in: [organizationID, ...descendants] };
        } else if (hrID && hrID !== "all") {
            const hr = await HumanResources.findById(hrID).select("organizationID");
            if (hr?.organizationID) orgScope = hr.organizationID;
        }

        const empFilter = { status: 'Active' };
        if (orgScope) empFilter.organizationID = orgScope;
        if (search) {
            const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const rx = new RegExp(escaped, "i");
            empFilter.$or = [
                { firstname: rx }, { lastname: rx }, { empCode: rx },
                { $expr: { $regexMatch: { input: { $concat: [{ $ifNull: ["$firstname", ""] }, " ", { $ifNull: ["$lastname", ""] }] }, regex: escaped, options: "i" } } },
            ];
        }
        const payrolledEmployees = await Employee.find({ ...empFilter, ...payrollApplicableFilter() }).select('_id');
        const activeEmployeeIds = payrolledEmployees.map(e => e._id);

        const displayQuery = { employee: { $in: activeEmployeeIds } };
        if (orgScope) displayQuery.organizationID = orgScope;
        if (status && status !== "all") displayQuery.status = status;

        const salaries = await Salary.find(displayQuery)
            .populate({
                path: "employee",
                select: "firstname lastname department designation organizationID empCode status",
                populate: [
                    { path: "department", select: "name" },
                    { path: "designation", select: "name" },
                    { path: "organizationID", select: "name" },
                ],
            })
            .populate({ path: 'salarySets.set', select: SALARY_LINE_DISPLAY_FIELDS })
            .populate("organizationID", "name")
            .sort({ createdAt: -1 });

        if (!salaries.length) {
            return res.status(404).json({ success: false, message: "There are no salaries to export" });
        }
        await fillDeputedHostFields(salaries.map(s => s.employee).filter(Boolean));

        // The requested org's name wins (specific org picked, e.g. Admin's filter or a group
        // HR/Owner's own filter) — looked up directly rather than found inside the returned rows,
        // since the requested org itself can have zero DIRECT salary rows when every one of them
        // belongs to a descendant, which would otherwise fall through to whichever org's row
        // happens to sort first. Otherwise the first row's own org (a single-org HR/Owner's own
        // company); otherwise a generic fallback (Admin viewing "All Organizations").
        const requestedOrgName = (organizationID && organizationID !== 'all')
            ? (await Organization.findById(organizationID).select('name').lean())?.name
            : null;
        const orgName = requestedOrgName || salaries[0]?.employee?.organizationID?.name || salaries[0]?.organizationID?.name || "DigitalBrandAI HRMS";

        // PII_SECURITY_HARDENING_PLAN.md — same "who viewed a salary structure" gap
        // HandleSalary's own READ log closes for a single record; a bulk export is a
        // downloadable extraction across many employees at once, so it needs this at least as
        // much. targetId null + a count in newData, same shape HandleQuickAssignSalary's bulk
        // CREATE log above uses for a non-single-record action. organizationID null (not
        // req.ORGID) when the request itself had none — an Admin exporting "All Organizations"
        // has no one org to attach here, same accepted gap every other org-less Admin action in
        // this file already has (feedback_admin_no_orgid).
        logAction(req, "READ", "Salary", null, "Salary",
            { organizationID: (organizationID && organizationID !== 'all') ? organizationID : null },
            { organizationID: (organizationID && organizationID !== 'all') ? organizationID : null, exportedCount: salaries.length },
            `Exported Detailed Salary Report — ${orgName} (${salaries.length} records)`)

        const workbook = buildDetailedSalaryWorkbook({ salaries, orgName });
        const fileName = `Detailed_Salary_Report_${orgName.replace(/\s+/g, '_')}_${new Date().toLocaleDateString('en-GB').replace(/\//g, '-')}.xlsx`;

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
        await workbook.xlsx.write(res);
        return res.end();
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

export const HandleSalary = async (req, res) => {
    try {
        const { salaryID } = req.params
        const query = { _id: salaryID }
        
        if (req.ORGID && req.ORGID !== "all") {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            const allowedOrgIDs = [...(await resolveScopedOrgIds(req))];
            query.organizationID = { $in: allowedOrgIDs }
        }

        const salary = await Salary.findOne(query)
            .populate({
                path: "employee",
                select: "firstname lastname department designation organizationID empCode",
                populate: [
                    { path: "department", select: "name" },
                    { path: "designation", select: "name" },
                    { path: "organizationID", select: "name" }
                ]
            })
            .populate({ path: 'salarySets.set', select: SALARY_LINE_DISPLAY_FIELDS })

        if (!salary) {
            return res.status(404).json({ success: false, message: "Salary record not found" })
        }
        if (salary.employee) await fillDeputedHostFields([salary.employee]);

        // PII_SECURITY_HARDENING_PLAN.md — DigitalBrandAI gap accounting: "who viewed a salary
        // structure" was never logged, only report-level reads. { organizationID } via
        // oldData/newData because Admin callers carry no req.ORGID (feedback_admin_no_orgid).
        logAction(req, "READ", "Salary", salary._id, "Salary",
            { organizationID: salary.organizationID }, { organizationID: salary.organizationID },
            `Viewed salary structure for ${salary.employee?.firstname || ""} ${salary.employee?.lastname || ""}`.trim())

        return res.status(200).json({ success: true, message: "salary found", data: salary })
    } catch (error) {
        return res.status(500).json({ success: false, error: error, message: "Internal Server Error" })
    }
}

// ─── GET /api/v1/salary/:salaryID/ctc ──────────────────────────────────────────
/**
 * The FULL gross→CTC bridge for one saved Salary record: employer contributions (PF/EDLI/
 * admin/ESI/LWF) and the statutory deductions payroll will take from the employee (PF/ESI/
 * PT/LWF/TDS). The Breakdown modal shows this so "CTC 31,143 but Net Pay 29,193" is
 * self-explanatory rather than a mystery gap — the record's netpay is gross minus only
 * STRUCTURAL deduction sets; the statutory employee share is applied live at payroll.
 *
 * Priced from the record's own saved `salarySets[].amount` (already fully resolved), by the
 * same services/CtcBreakup.service.js the letter annexure uses. Also backfills ctcMonthly/
 * ctcAnnual onto records that predate CTC pricing (Bulk Onboard / bulk-import / legacy).
 */
export const HandleSalaryCtcForRecord = async (req, res) => {
    try {
        const { salaryID } = req.params
        const query = { _id: salaryID }
        if (req.ORGID && req.ORGID !== "all") {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            const allowedOrgIDs = [...(await resolveScopedOrgIds(req))];
            query.organizationID = { $in: allowedOrgIDs }
        }

        const salary = await Salary.findOne(query)
        if (!salary) {
            return res.status(404).json({ success: false, message: "Salary record not found" })
        }

        // PII_SECURITY_HARDENING_PLAN.md — DigitalBrandAI gap accounting: viewing the CTC/statutory
        // breakdown for one salary record was never logged.
        logAction(req, "READ", "Salary", salary._id, "Salary",
            { organizationID: salary.organizationID }, { organizationID: salary.organizationID },
            `Viewed CTC breakdown for salary record ${salary._id}`)

        const ctc = await computeSalaryCtc(salary.organizationID, salary.salarySets, await employeeStatutoryFlags(salary.employee))

        if (!ctc) {
            // Not priceable — serve whatever is stored (may be null) rather than erroring.
            const stored = salary.ctcMonthly != null && salary.ctcAnnual != null
                ? { ctcMonthly: salary.ctcMonthly, ctcAnnual: salary.ctcAnnual, statutoryDeductions: salary.statutoryDeductions || [] }
                : null
            return res.status(200).json({ success: true, data: stored })
        }

        // Backfill records saved before CTC pricing existed, AND re-sync a stored snapshot
        // that no longer matches what the same inputs price today — e.g. the employee was
        // marked PF opt-out after their salary was saved, so the stored statutory lines still
        // carry a PF deduction. The snapshot is derived data, so the fresh value always wins.
        const storedStatSig = JSON.stringify((salary.statutoryDeductions || []).map(d => [d.label, Math.round(d.monthly || 0)]))
        const freshStatSig  = JSON.stringify((ctc.statutoryDeductions || []).map(d => [d.label, Math.round(d.monthly || 0)]))
        if (salary.ctcMonthly == null || salary.ctcAnnual == null
            || Math.round(salary.ctcMonthly) !== Math.round(ctc.ctcMonthly)
            || storedStatSig !== freshStatSig) {
            salary.ctcMonthly = ctc.ctcMonthly
            salary.ctcAnnual = ctc.ctcAnnual
            salary.statutoryDeductions = ctc.statutoryDeductions
            await salary.save()
        }

        return res.status(200).json({ success: true, data: ctc })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

export const HandleUpdateSalary = async (req, res) => {
    const { salaryID, currency, status, salarySets } = req.body
    try {
        const fetchQuery = { _id: salaryID }
        if (req.ORGID && req.ORGID !== "all") {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            const allowedOrgIDs = [...(await resolveScopedOrgIds(req))];
            fetchQuery.organizationID = { $in: allowedOrgIDs }
        }
        const existingSalary = await Salary.findOne(fetchQuery)

        if (!existingSalary) {
            return res.status(404).send({ success: false, message: "Salary record not found" })
        }

        const orgID = existingSalary.organizationID // Use existing record's org context

        // The Total Salary the structure is priced against. Absent from the body (an older
        // client, or an edit that only touches status/currency) means "leave it alone" — NOT
        // zero. This handler used to overwrite the field with the computed gross on every
        // save, so the figure HR actually typed survived exactly until the first edit.
        const totalSalary = req.body.totalSalary !== undefined && req.body.totalSalary !== null && req.body.totalSalary !== ""
            ? Number(req.body.totalSalary) || 0
            : (Number(existingSalary.totalSalary) || 0)

        let calculatedResult = { basicpay: 0, bonuses: 0, deductions: 0, netpay: 0, usedSets: [] };

        if (Array.isArray(salarySets) && salarySets.length > 0) {
            const ids = salarySets.map(s => s.id);
            const sets = await SalarySet.find({ _id: { $in: ids }, isActive: true });

            // Carry each line's `valueIsAmount` forward from the record being updated rather
            // than trusting the client to send it back. The flag says "this line's stored
            // value is rupees, not a percentage" — a legacy record whose dialog round-trips
            // without it would have those rupees re-read as a percentage on save, which is
            // precisely the 25x mispricing this flag exists to stop.
            const legacyAmountSets = new Set(
                (existingSalary.salarySets || [])
                    .filter(l => l.valueIsAmount)
                    .map(l => String(l.set))
            );
            const enginePayload = salarySets.map(s => (
                legacyAmountSets.has(String(s.id ?? s.set)) ? { ...s, valueIsAmount: true } : s
            ));

            // If no Flat-type sets exist, all inputs are absolute amounts (not percentages of a
            // base). Left exactly as it was — a '% of Total Salary' component is immune to this
            // flag by construction (see the branch order in calculateSalaryStructure), so
            // narrowing it would only change how pre-baseType records recompute.
            const hasFlat = sets.some(s => s.calcType === 'Flat');
            calculatedResult = calculateSalaryStructure(enginePayload, sets, {
                totalSalary,
                treatAllAsAbsolute: !hasFlat
            });
        }

        const { basicpay: computedBasicPay, bonuses, deductions, usedSets } = calculatedResult;

        if (computedBasicPay === 0 && bonuses === 0) {
            return res.status(400).json({ success: false, message: "No salary earnings could be computed from the provided salarySets" });
        }
        const netpay = (computedBasicPay + bonuses) - deductions
        const ctc = await computeSalaryCtc(orgID, usedSets, await employeeStatutoryFlags(existingSalary?.employee))

        const salary = await Salary.findByIdAndUpdate(salaryID, {
            basicpay: computedBasicPay,
            bonuses: bonuses,
            deductions: deductions,
            netpay: netpay,
            totalSalary: totalSalary,
            ctcMonthly: ctc?.ctcMonthly,
            ctcAnnual: ctc?.ctcAnnual,
            statutoryDeductions: ctc?.statutoryDeductions || [],
            currency: currency,
            status: status,
            salarySets: usedSets
        }, { new: true })

        if (!salary) {
            return res.status(404).send({ success: false, message: "Salary record does not found" })
        }

        logAction(req, "UPDATE", "Salary", salaryID, "Salary", existingSalary.toObject(), {
            basicpay: computedBasicPay, bonuses, deductions, netpay, currency, status
        }, `Salary record updated`)
        logSalaryAction(
            req, "UPDATE", "Salary", salaryID, "Salary",
            existingSalary.toObject(), { basicpay: computedBasicPay, bonuses, deductions, netpay, currency, status },
            `Salary record updated`,
            {},
            {
                employeeID:  existingSalary.employee,
                salaryID,
                eventType:   "SALARY_UPDATED",
                source:      "Manual",
                oldBasicPay: existingSalary.basicpay,
                newBasicPay: computedBasicPay,
                oldNetPay:   existingSalary.netpay,
                newNetPay:   netpay,
            }
        )

        return res.status(200).json({ success: true, message: "Salary updated successfully", data: salary })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Something went wrong", error: error })
    }
}

// ─── POST /api/v1/salary/ctc-preview ──────────────────────────────────────────
/**
 * Live CTC preview for the Create/Update Salary dialogs: as HR types amounts into salary-set
 * components, this returns Total CTC Monthly / Annually. Takes the SAME `salarySets: [{id,
 * value}]` shape the create/update endpoints take (not raw monthly amounts) and runs it
 * through the identical `calculateSalaryStructure` pass those endpoints use — Formula- and
 * Percentage-type components resolve their real amount here exactly as they would on save,
 * rather than the frontend trying to reimplement that resolution. The resulting per-component
 * amounts are then priced the same way `services/CtcBreakup.service.js` prices an offer/
 * appointment letter annexure, so the two can never disagree. Read-only — nothing is saved.
 */
export const HandleSalaryCtcPreview = async (req, res) => {
    try {
        const { salarySets = [], employeeID = null, organizationID = null, totalSalary = 0 } = req.body

        let orgID = organizationID || req.ORGID
        if (employeeID && mongoose.Types.ObjectId.isValid(employeeID)) {
            const emp = await Employee.findById(employeeID).select('organizationID').lean()
            if (!emp) return res.status(404).json({ success: false, message: 'Employee not found' })
            orgID = emp.organizationID
        }
        if (!orgID || !mongoose.Types.ObjectId.isValid(orgID)) {
            return res.status(400).json({ success: false, message: 'Choose an employee first — statutory deductions differ per company.' })
        }
        if (!(await guardOrgScope(req, res, orgID))) return

        let usedSets = []
        if (Array.isArray(salarySets) && salarySets.length > 0) {
            const ids = salarySets.map(s => s.id)
            const sets = await SalarySet.find({ _id: { $in: ids }, isActive: true })
            const hasFlat = sets.some(s => s.calcType === 'Flat')
            const totalSalaryNum = Number(totalSalary) || 0
            // Same options as HandleCreateSalary, deliberately. This endpoint's whole purpose
            // is that the CTC shown while typing equals the CTC of the record that gets saved,
            // so any divergence in how the two price the structure defeats it.
            usedSets = calculateSalaryStructure(salarySets, sets, {
                totalSalary: totalSalaryNum,
                treatAllAsAbsolute: !hasFlat && !totalSalaryNum
            }).usedSets
        }

        // Live preview prices the SAME employee payroll will, flags and all — so the dialog's
        // CTC panel matches the saved record instead of quietly using org defaults.
        const ctc = await computeSalaryCtc(orgID, usedSets, await employeeStatutoryFlags(employeeID))

        // Nothing priceable yet (form is mid-typing) is a 200 with ok:false, not an error.
        return res.status(200).json({
            success: true,
            message: ctc ? 'CTC computed' : 'Enter at least one component amount to price the CTC.',
            data: ctc ? { ok: true, ...ctc } : { ok: false, reason: 'Enter at least one component amount to price the CTC.' }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message })
    }
}

// ─── POST /api/v1/salary/preview-breakup ──────────────────────────────────────
/**
 * Resolve a salary structure to rupees WITHOUT saving it, and reconcile it against the Total
 * Salary that was entered.
 *
 * This is the server-side replacement for the arithmetic the Create Salary dialog used to do
 * in the browser. That hack could only ever multiply — it knew nothing about Formula
 * components, conditions, min/max limits or base components — so what the dialog showed and
 * what the engine later computed were two different calculations that happened to agree on
 * simple structures. Here the preview IS the engine: same function, same options, same
 * per-line flags as `HandleCreateSalary` and `HandleUpdateSalary` will use on save.
 *
 * Body: { organizationID?, employeeID?, totalSalary, salarySets: [{ id, value, formulaOverride? }] }
 * Returns per-component resolved amounts plus the reconciliation the UI warns on.
 */
export const HandleSalaryBreakupPreview = async (req, res) => {
    try {
        const { salarySets = [], employeeID = null, organizationID = null } = req.body
        const totalSalary = Number(req.body.totalSalary) || 0

        let orgID = organizationID || req.ORGID
        if (employeeID && mongoose.Types.ObjectId.isValid(employeeID)) {
            const emp = await Employee.findById(employeeID).select('organizationID').lean()
            if (!emp) return res.status(404).json({ success: false, message: 'Employee not found' })
            orgID = emp.organizationID
        }
        if (!orgID || !mongoose.Types.ObjectId.isValid(orgID)) {
            return res.status(400).json({ success: false, message: 'Choose an organization or employee first.' })
        }
        if (!(await guardOrgScope(req, res, orgID))) return

        if (!Array.isArray(salarySets) || salarySets.length === 0) {
            return res.status(200).json({
                success: true,
                message: 'Nothing to price yet.',
                data: { ok: false, components: [], reconciliation: null }
            })
        }

        const ids = salarySets.map(s => s.id ?? s.set).filter(Boolean)
        const sets = await SalarySet.find({ _id: { $in: ids }, isActive: true })
        if (!sets.length) {
            return res.status(200).json({
                success: true,
                message: 'None of the selected components are active.',
                data: { ok: false, components: [], reconciliation: null }
            })
        }
        const configByID = new Map(sets.map(s => [String(s._id), s]))

        const hasFlat = sets.some(s => s.calcType === 'Flat')
        const { usedSets, basicpay, bonuses, deductions, netpay } = calculateSalaryStructure(
            salarySets, sets, { totalSalary, treatAllAsAbsolute: !hasFlat }
        )

        const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100
        const components = usedSets.map(u => {
            const cfg = configByID.get(String(u.set))
            return {
                id: String(u.set),
                name: cfg?.name || '',
                type: cfg?.type || 'Earning',
                calcType: cfg?.calcType || 'Flat',
                baseType: cfg?.baseType || 'Components',
                category: cfg?.category || 'Other',
                value: round2(u.value),
                amount: round2(u.amount),
                formulaOverride: !!u.formulaOverride,
                // What the value MEANS in the UI, so the dialog can label the input and pick a
                // suffix without re-deriving the engine's branch order.
                unit: (cfg?.calcType === 'Percentage' && !u.formulaOverride && !u.valueIsAmount) ? 'percent' : 'amount',
            }
        })

        // ── Reconciliation ──
        // `Salary.totalSalary` IS the CTC, not the gross (SALARY_AND_STATUTORY_HOW_IT_WORKS.md
        // §3/§13) — so what should reconcile against it is the whole priced structure (gross +
        // employer statutory), not only the components whose baseType happens to be
        // 'TotalSalary'. Comparing against just that subset flagged every ordinary mixed
        // structure — Basic '% of Total Salary' + HRA '% of Basic' + a Flat allowance, the exact
        // pattern §13 documents as correct — as "50% unallocated" even when it priced exactly
        // onto the CTC, because HRA and the Flat line were never counted as allocating anything.
        const totalBased = components.filter(c => c.baseType === 'TotalSalary' && c.type === 'Earning')
        const grossEarnings = round2(basicpay + bonuses)
        const ctc = await computeSalaryCtc(orgID, usedSets, await employeeStatutoryFlags(employeeID))
        // Falls back to gross when statutory config can't be resolved (e.g. no StatutoryConfig
        // for the org) — still a real fix over the old totalBased-only sum, just without the
        // employer-contribution bridge folded in.
        const allocatedAmount = round2(ctc?.ctcMonthly ?? grossEarnings)
        const allocatedPercent = totalSalary > 0 ? round2((allocatedAmount / totalSalary) * 100) : 0

        const reconciliation = totalSalary > 0 ? {
            totalSalary: round2(totalSalary),
            totalBasedComponents: totalBased.length,
            overriddenComponents: totalBased.filter(c => c.formulaOverride).length,
            allocatedPercent,
            allocatedAmount,
            unallocatedAmount: round2(totalSalary - allocatedAmount),
            grossEarnings,
            // Free-form allocation is allowed by design (agreed with the client: no balancing
            // component). This only flags it — the dialog turns the flag into a warning and a
            // confirm step, and the save goes through either way. Tolerance is one rupee, not
            // one paisa: percentages that genuinely sum to 100 still leave rounding dust on a
            // total that does not divide evenly, and warning about ₹0.01 trains people to
            // click through the warning that matters.
            balanced: totalBased.length === 0 || Math.abs(totalSalary - allocatedAmount) < 1,
        } : null

        return res.status(200).json({
            success: true,
            message: 'Breakup computed',
            data: {
                ok: true,
                components,
                reconciliation,
                totals: {
                    basicpay: round2(basicpay),
                    bonuses: round2(bonuses),
                    grossEarnings,
                    deductions: round2(deductions),
                    netpay: round2(netpay),
                },
            }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message })
    }
}

export const HandleDeleteSalary = async (req, res) => {
    try {
        const { salaryID } = req.params

        const query = { _id: salaryID }
        if (req.ORGID && req.ORGID !== "all") {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            const allowedOrgIDs = [...(await resolveScopedOrgIds(req))];
            query.organizationID = { $in: allowedOrgIDs };
        }

        const salary = await Salary.findOne(query)

        if (!salary) {
            return res.status(404).json({ success: false, message: "Salary record not found" })
        }

        const employee = await Employee.findById(salary.employee)
        if (employee) {
            employee.salary.splice(employee.salary.indexOf(salaryID), 1)
            await employee.save()
        }

        logAction(req, "DELETE", "Salary", salaryID, "Salary", salary.toObject(), {}, `Salary record deleted`)
        logSalaryAction(
            req, "DELETE", "Salary", salaryID, "Salary",
            salary.toObject(), {},
            `Salary record deleted`,
            {},
            {
                employeeID:  salary.employee,
                salaryID,
                eventType:   "SALARY_DELETED",
                source:      "Manual",
                oldBasicPay: salary.basicpay,
                oldNetPay:   salary.netpay,
            }
        )

        await salary.deleteOne()

        return res.status(200).json({ success: true, message: "Salary deleted successfully" })

    } catch (error) {
        // console.log(error)
        return res.status(500).json({ success: false, error: error, message: "Error deleting" })
    }
}