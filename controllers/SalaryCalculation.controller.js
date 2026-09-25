import { SalaryCalculation } from "../models/SalaryCalculation.model.js";
import { SalaryJob } from "../models/SalaryJob.model.js";
import { FullFinalSettlement } from "../models/FullFinalSettlement.model.js";
import { Employee } from "../models/Employee.model.js";
import { Attendance } from "../models/Attendance.model.js";
import { Leave } from "../models/Leave.model.js";
import { buildHolidayIndex } from "../utils/holidayResolver.js";
import { Salary } from "../models/Salary.model.js";
import { EmployeeShift } from "../models/EmployeeShift.model.js";
import { ShiftSchedule } from "../models/ShiftSchedule.model.js";
import { WorkingHours } from "../models/WorkingHours.model.js";
import { Organization } from "../models/Organization.model.js";
import { getModuleToggle } from "../utils/orgFeatureToggles.js";
import { Incentive } from "../models/Incentive.model.js";
import { SalarySet } from "../models/SalarySet.model.js";
import { Loan } from "../models/Loan.model.js";
import { CompOffRequest } from "../models/CompOffRequest.model.js";
import { LeaveType } from "../models/LeaveType.model.js";
import { fetchAncestorOrganizationIds, fetchDescendantOrganizationIds, resolveInheritedOrgFlag } from "../utils/hierarchy.js";
import { resolveScopedOrgIds, resolveListOrgIds } from "../utils/orgScopeGuard.js";
import { logAction, logSalaryAction } from "../utils/logger.js";
import { resolveMaskingContext, resolveMaskedFieldsForEmployee, maskResponseData } from "../utils/authUtils.js";
import { snapshotForAudit, recordWaiverAudit } from "../utils/salaryWaiverAudit.js";
import { calculateSalaryStructure, computeEmployeeSalaryCore } from "../utils/salaryEngine.js";
import { ON_LEAVE_STATUSES, getOnLeaveStatuses } from "../utils/leaveStatus.js";
import { getWeeklyOffType, resolveWeeklyOffsForDate, isWithinWeeklyOffWaitingPeriod } from "../utils/weeklyOffs.js";
import { buildPayrollEmployeeQuery } from "../utils/attendanceExemption.js";
import { computeStatutory, computePFBase, computeESIBase, computeTaxableEarnings, buildStatutoryRows, isStatutoryRow } from "../utils/statutoryEngine.js";
import { computeTDSBreakdown } from "../utils/taxSlabs.js";
import { StatutoryConfig } from "../models/StatutoryConfig.model.js";
import { isValidPAN } from "../utils/pan.js";
import { payrollScopedEmployeeIDs, resolveAssignmentsBulkForMonth, resolveAssignmentForMonth, deputedInEmployeeIDs } from "../utils/assignmentResolver.js";
import { canSeeDeputedSalary, fillDeputedHostFields } from "../utils/deputationVisibility.js";
import { Arrear } from "../models/Arrear.model.js";
import { TaxDeclaration } from "../models/TaxDeclaration.model.js";
import { Reimbursement } from "../models/Reimbursement.model.js";
import { getTaxConfig } from "../utils/taxConfigCache.js";
import { ReimbursementCategory } from "../models/ReimbursementCategory.model.js";
import { TransferHistory } from "../models/TransferHistory.model.js";
import { SalaryRevision } from "../models/SalaryRevision.model.js";
import { buildRegisterOfPaymentWorkbook } from "../utils/registerOfPaymentExcel.js";
import { isFuturePeriod } from "../utils/istDate.js";
import { isPeriodFullyElapsed, runTrueUpForCalc } from "../utils/payrollTrueUp.js";
import { Department } from "../models/Department.model.js";
import { Team } from "../models/Team.model.js";
import { resolveNoticeRecipients } from "../utils/noticeAudienceResolver.js";
import { buildAllowedOrgSet, allBelongToOrgTree } from "./Notice.controller.js";

/**
 * Pro-rated deputation allowance (docs/DEPUTATION.md §8) for one employee's calendar month.
 *
 * `resolveAssignmentForMonth`/`resolveAssignmentsBulkForMonth` pick ONE deputation to
 * represent the whole month for ORG resolution (§5.2 — whichever started last), but that
 * deputation's own window can still only PARTIALLY cover the month (starts or ends
 * mid-month). This prorates the flat `deputationAllowance` by the fraction of the month the
 * deputation's window actually covers — the same day-count rule
 * `SalaryReports.controller.js`'s Recharge Report uses, kept as an independent copy
 * deliberately: a report and a live payroll calculation must never share a code path where a
 * bug in one silently changes the other's output.
 *
 * Requires `allowanceComponentID` (which earning head it posts to — validated at write time
 * in `extractCostFields`, Deputation.controller.js) or it does not apply; an allowance with
 * nowhere to post has no tax/PF/ESI treatment to use.
 */
const resolveDeputationAllowance = (deputation, month, year) => {
    if (!deputation || !deputation.allowanceComponentID) return { amount: 0, componentID: null };
    const flat = Number(deputation.deputationAllowance) || 0;
    if (flat <= 0) return { amount: 0, componentID: null };

    const monthStart = Date.UTC(year, month - 1, 1);
    const monthEnd = Date.UTC(year, month, 0, 23, 59, 59, 999);
    const totalDaysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const depStart = new Date(deputation.startDate).getTime();
    const depEnd = deputation.endDate ? new Date(deputation.endDate).getTime() : monthEnd;
    const windowStart = Math.max(depStart, monthStart);
    const windowEnd = Math.min(depEnd, monthEnd);
    const daysCovered = Math.floor((windowEnd - windowStart) / 86400000) + 1;
    if (daysCovered <= 0) return { amount: 0, componentID: null };

    const amount = Math.round(flat * (daysCovered / totalDaysInMonth) * 100) / 100;
    return { amount, componentID: deputation.allowanceComponentID };
};

// Pro-rate helper for mid-month salary hikes.
//   If an Approved SalaryRevision has effectiveFrom on day D of the calc month:
//     old CTC paid for days [1 .. D-1], new CTC paid for days [D .. totalDays].
//   Returns { factor, revision, daysOld, daysNew } so the calc can blend the gross.
//
//   factor = (daysOld * oldCTC + daysNew * newCTC) / (totalDays * newCTC)
//   Applying this multiplier on the NEW-salary base yields the correct blended amount,
//   because the Salary doc was already overwritten with the new structure on approval.
const getMidMonthRevisionProrata = async (employeeID, month, year, totalDaysInMonth) => {
    const monthStart = new Date(year, month - 1, 1)
    const monthEnd   = new Date(year, month, 0, 23, 59, 59, 999)

    const rev = await SalaryRevision.findOne({
        employee: employeeID,
        status: { $in: ["Approved", "Applied"] },
        effectiveFrom: { $gte: monthStart, $lte: monthEnd }
    }).sort({ effectiveFrom: -1 }).lean()

    if (!rev) return null

    const effDay   = new Date(rev.effectiveFrom).getDate()
    const daysNew  = Math.max(0, totalDaysInMonth - effDay + 1)
    const daysOld  = Math.max(0, totalDaysInMonth - daysNew)
    const oldCTC   = Number(rev.oldCTC) || 0
    const newCTC   = Number(rev.newCTC) || 0
    if (newCTC <= 0 || daysOld === 0) return { factor: 1, revision: rev, daysOld, daysNew }

    const blended  = (daysOld * oldCTC + daysNew * newCTC) / totalDaysInMonth
    const factor   = blended / newCTC   // <1 if hike; multiplied onto new-structure earnings
    return { factor, revision: rev, daysOld, daysNew }
}

/**
 * Flip every Approved revision this run has now settled to Applied.
 *
 * Deliberately keyed on `effectiveFrom <= monthEnd`, NOT on the revision this run pro-rated.
 * The narrower version only ever caught a revision whose effective month was the month being
 * calculated, so skipping that month — a mid-year go-live, a company that started running
 * payroll here in March for a January hike — left the row Approved forever. That is not a
 * cosmetic status: Approved-not-Applied is the one state where Delete restores the
 * pre-approval salary, so a hike that had in fact been paid for months stayed one click away
 * from being silently rolled back.
 *
 * Idempotent by the status filter — Applied/Rejected/Pending rows are untouched, so a
 * recalculate cannot re-stamp appliedAt.
 */
const markRevisionsApplied = async (employeeID, month, year) => {
    const monthEnd = new Date(year, month, 0, 23, 59, 59, 999)
    await SalaryRevision.updateMany(
        { employee: employeeID, status: "Approved", effectiveFrom: { $lte: monthEnd } },
        { $set: { status: "Applied", appliedAt: new Date(), appliedToMonth: month, appliedToYear: year } }
    )
}

// Helper: StatutoryConfig lookup with parent-org fallback.
// When a child org has no config, walk up the parentOrganization chain and return the first one found.
// This matches the existing org-hierarchy inheritance pattern used by Departments/Designations/etc.
// Returns { config, sourceOrgID } — sourceOrgID tells caller which org the config came from (for logging).
export const findStatutoryConfigWithFallback = async (orgID) => {
    let config = await StatutoryConfig.findOne({ organizationID: orgID }).lean();
    if (config) return { config, sourceOrgID: orgID };

    // Walk up the parent chain
    const { Organization } = await import("../models/Organization.model.js");
    let currentId = orgID;
    const visited = new Set([String(currentId)]);
    while (true) {
        const org = await Organization.findById(currentId).select("parentOrganization").lean();
        if (!org?.parentOrganization) break;
        const parentId = String(org.parentOrganization);
        if (visited.has(parentId)) break; // circular guard
        visited.add(parentId);
        config = await StatutoryConfig.findOne({ organizationID: parentId }).lean();
        if (config) return { config, sourceOrgID: parentId };
        currentId = parentId;
    }
    return { config: null, sourceOrgID: null };
};

// Helper: Get the pro-rata date bounds for an employee in a specific org for a given month.
// Handles multiple transfers in the same month (A→B→C).
// Returns { proRataStart, proRataEnd } or null if no transfer affected this month.
const getTransferProRataBounds = async (employeeId, organizationId, month, year) => {
    const monthStart = new Date(year, month - 1, 1);
    const monthEnd = new Date(year, month, 0, 23, 59, 59, 999);
    const orgIdStr = organizationId.toString();

    // Find ALL transfers for this employee in this month
    const transfers = await TransferHistory.find({
        employee: employeeId,
        effectiveDate: { $gte: monthStart, $lte: monthEnd }
    }).sort({ effectiveDate: 1 }).lean();

    if (!transfers.length) return null; // No mid-month transfer

    // Find the date the employee JOINED this org (toOrg matches)
    // and the date the employee LEFT this org (fromOrg matches)
    let joinedDate = null;
    let leftDate = null;

    for (const t of transfers) {
        const effDate = new Date(t.effectiveDate);
        if (t.toOrganizationID.toString() === orgIdStr) {
            joinedDate = effDate; // employee arrived at this org
        }
        if (t.fromOrganizationID.toString() === orgIdStr) {
            leftDate = effDate; // employee departed from this org
        }
    }

    // Determine bounds:
    // - If joined but never left this month → joinedDate to monthEnd
    // - If left but never joined this month → monthStart to leftDate-1 (was here from before)
    // - If both joined AND left → joinedDate to leftDate-1
    // - If neither → this org wasn't involved in any transfer this month
    if (!joinedDate && !leftDate) return null;

    const proRataStart = joinedDate || monthStart;
    let proRataEnd = monthEnd;
    if (leftDate) {
        const dayBefore = new Date(leftDate);
        dayBefore.setDate(dayBefore.getDate() - 1);
        proRataEnd = dayBefore;
    }

    return { proRataStart, proRataEnd };
};

// Helper function to resolve master salary rates from salarySets if top-level fields are 0
const getSalaryMasterReferenceAmounts = (salaryRec, configMap) => {
    let masterBasic = 0;
    let masterEarning = 0;

    if (salaryRec.salarySets && salaryRec.salarySets.length > 0) {
        for (const s of salaryRec.salarySets) {
            const config = configMap.get(String(s.set));
            if (!config || config.type !== 'Earning') continue;

            const val = Number(s.value || s.amount || 0);
            if (config.calcType === 'Flat') {
                masterEarning += val;
                masterBasic += val; // All Flat Earnings represent the core basic rate
            }
        }
    }

    // Fallback to top-level fields if salarySets sums to 0
    if (masterEarning === 0) {
        masterBasic = salaryRec.basicpay || 0;
        masterEarning = (salaryRec.basicpay || 0) + (salaryRec.bonuses || 0);
    }
    
    // If still 0, try netpay as a last resort
    if (masterEarning === 0) masterEarning = salaryRec.netpay || 0;

    return { masterBasic, masterGross: masterEarning };
};

// Helper function to calculate custom base amount from specific salary sets
const calculateCustomBaseAmount = (salaryRec, customSetIds, configMap) => {
    let customAmount = 0;
    if (!customSetIds || customSetIds.length === 0) return customAmount;
    
    if (salaryRec.salarySets && salaryRec.salarySets.length > 0) {
        for (const s of salaryRec.salarySets) {
            // Check if this set is in the custom selected array
            if (customSetIds.some(id => String(id) === String(s.set))) {
                customAmount += Number(s.value || s.amount || 0);
            }
        }
    }
    return customAmount;
};


// Helper to calculate attendance weight (Present=1.0, Half-Day=0.5, Absent=0.0) based on override or FILO thresholds
const getAttendanceWeight = (attendanceRecord, workingHoursConfig, shiftStdHours = null) => {
    let weight = 0;
    let status = 'Absent';
    let logs = [];

    // Sort logs for FILO and return them
    if (attendanceRecord.logs && attendanceRecord.logs.length > 0) {
        logs = [...attendanceRecord.logs].sort((a, b) => new Date(a.checkIn) - new Date(b.checkIn));
    }

    // 1. Manual Override takes precedence
    if (attendanceRecord.overrideStatus) {
        status = attendanceRecord.overrideStatus;
        if (attendanceRecord.overrideStatus === 'Present') weight = 1.0;
        else if (attendanceRecord.overrideStatus === 'Half Day') weight = 0.5;
        else if (attendanceRecord.overrideStatus === 'Absent') weight = 0.0;
        // WFH, OD and Leave-Adjust are full-day paid (no salary deduction)
        else if (attendanceRecord.overrideStatus === 'WFH') weight = 1.0;
        else if (attendanceRecord.overrideStatus === 'OD') weight = 1.0;
        else if (attendanceRecord.overrideStatus === 'Leave-Adjust') weight = 1.0;
        // CO (Comp-Off worked day) is full-day paid
        else if (attendanceRecord.overrideStatus === 'CO') weight = 1.0;
        return { weight, status, logs };
    }

    // 2. Automated status based on logs (FILO + Percentage Thresholds)
    if (logs.length > 0) {
        const firstIn = logs[0]?.checkIn;
        let lastOut = null;
        logs.forEach(log => {
            if (log.checkOut && (!lastOut || new Date(log.checkOut) > new Date(lastOut))) {
                lastOut = log.checkOut;
            }
        });

        if (firstIn && lastOut) {
            // When no working hours config is found anywhere in the hierarchy,
            // treat check-in+out presence as fully Present (industry default: no penalty without explicit config)
            if (!workingHoursConfig) {
                weight = 1.0;
                status = 'Present';
            } else {
                const stdHours = shiftStdHours ?? workingHoursConfig?.standardWorkingHours ?? 9;
                const presentPct = workingHoursConfig.thresholdPresentPct ?? 85;
                const halfDayPct = workingHoursConfig.thresholdHalfDayPct ?? 50;

                const thresholdPresent = stdHours * (presentPct / 100);
                const thresholdHalfDay = stdHours * (halfDayPct / 100);

                let rawHoursWorked = (new Date(lastOut) - new Date(firstIn)) / (1000 * 60 * 60);
                // Handle cross-midnight logs where checkout time is recorded as technically earlier than checkin
                if (rawHoursWorked < 0) {
                    rawHoursWorked += 24;
                }
                // Apply check-out grace: add tolerance buffer, cap at shift standard hours
                const checkOutGrace = (workingHoursConfig?.checkOutGraceMinutes ?? 0) / 60;
                const hoursWorked = Math.min(rawHoursWorked + checkOutGrace, stdHours);

                if (hoursWorked >= thresholdPresent) {
                    weight = 1.0;
                    status = 'Present';
                } else if (hoursWorked >= thresholdHalfDay) {
                    weight = 0.5;
                    status = 'Half Day';
                } else {
                    weight = 0.0;
                    status = 'Absent';
                }
            }
        } else if (firstIn && !lastOut) {
            // Missed punch-out (Incomplete): treat as Absent for payroll until regularized.
            // Employee submits a regularization request; on HR/Manager approval the checkout
            // is patched into the log and overrideStatus is set, which the next salary run picks up.
            weight = 0.0;
            status = 'Incomplete';
        }
    }

    return { weight, status, logs };
};

// NEW: Helper function to get employee's shift for a specific date
const getEmployeeShiftForDate = async (employeeID, date) => {
    try {
        // First check if there's a schedule override for this specific date
        const schedule = await ShiftSchedule.findOne({
            employeeID: employeeID,
            date: normalizeDate(date)
        }).populate('shiftID');

        if (schedule && schedule.shiftID) {
            return schedule.shiftID;
        }

        // Otherwise, get from employee shift assignment
        const assignment = await EmployeeShift.findOne({
            employeeID: employeeID,
            isActive: true,
            effectiveFrom: { $lte: date },
            $or: [
                { effectiveTo: null },
                { effectiveTo: { $gte: date } }
            ]
        }).populate('shiftID');

        if (assignment && assignment.shiftID) {
            // For rotating shifts, get the specific shift for this date
            if (assignment.assignmentType === 'Rotating') {
                return await assignment.getShiftForDate(date);
            }
            return assignment.shiftID;
        }

        return null;
    } catch (error) {
        // console.error("Error getting employee shift:", error);
        return null;
    }
};

// Helper: calculate shift duration in hours from startTime/endTime strings ("HH:MM")
const getShiftDurationHours = (shift) => {
    if (!shift?.startTime || !shift?.endTime) return null;
    const [sH, sM] = shift.startTime.split(':').map(Number);
    const [eH, eM] = shift.endTime.split(':').map(Number);
    let duration = (eH * 60 + eM) - (sH * 60 + sM);
    if (duration <= 0) duration += 24 * 60; // Handle overnight shifts
    return duration / 60;
};

// NEW: Weekly-off payroll TREATMENT for a date — canonical type logic in utils/weeklyOffs.js.
// Employee-specific rules are EXCLUSIVE when present; org config is version-aware
// (effective-dated weekly-off rule sets). Also resolves the new-joiner eligibility
// waiting-period dimension (Docs/WEEKLY_OFF_ELIGIBILITY_WAITING_PERIOD_PLAN.md) —
// eligibility config lives on the org's WorkingHours doc regardless of which rule set
// decided woType, so this always fetches WorkingHours (memory-cached 15 min), even on
// the employee-specific-rule path.
// @returns {{ woType: "Full"|"Half"|null, payable: boolean }} payable = true iff a Full
//   WO day that is pre-eligibility AND the org's treatment is ShownButPayable.
const weeklyOffTypeByConfig = async (date, orgID, employee = null) => {
    try {
        const workingHours = await WorkingHours.getActiveConfig(orgID);
        // 1. Employee Specific Weekly Offs (Highest Priority, EXCLUSIVE — no org fallback,
        // effective-dated via weeklyOffVersions when present).
        const empRules = employee ? resolveWeeklyOffsForDate(employee, date) : null;
        // 2. Org Config (version-aware via isWeeklyOffType). 3. NO legacy fallback.
        const woType = empRules?.length
            ? getWeeklyOffType(date, empRules)
            : (workingHours ? workingHours.isWeeklyOffType(date) : null);
        if (woType !== "Full") return { woType, payable: false };
        const gated = isWithinWeeklyOffWaitingPeriod(date, employee, workingHours);
        const payable = gated && workingHours?.weeklyOffEligibilityTreatment === 'ShownButPayable';
        return { woType, payable };
    } catch (error) {
        return { woType: null, payable: false };
    }
};

// NEW: Calculate working days with shift support
// `holidayIndex` — optional pre-built index (see utils/holidayResolver.js). Pass one
// when the caller already built it (so the same calendar reading is reused for the
// publicHolidaysCount / optionalHolidayDatesForMonth readout right after); otherwise
// this resolves one internally, scoped to just this employee.
const calculateWorkingDaysWithShifts = async (employee, month, year, orgID, holidayIndex = null) => {
    const daysInMonth = new Date(year, month, 0).getDate();
    let workingDays = 0;
    const workingDates = [];
    const weeklyOffDates = [];
    const halfWeeklyOffDates = []; // half-working days: in workingDates too, expected weight 0.5
    // Pre-eligibility Full-WO dates charged like an ordinary working day (ShownButPayable) —
    // parallel to nonEmploymentDays below. Also pushed into workingDates so lopEngine's §3
    // "ordinary day" loop charges them if unworked, but deliberately excluded from the
    // weeklyOffDates subset passed to computeLopForMonth (salaryEngine.js), so the sandwich
    // rule can never sweep the same date in a second time. See
    // Docs/WEEKLY_OFF_ELIGIBILITY_WAITING_PERIOD_PLAN.md §6.2.
    const preEligibilityWeeklyOffDates = [];
    let weeklyOffs = 0;
    // Calendar days this month that fall outside the employment window (before joining /
    // after exit / outside a pro-rata org-transfer window) — never payable. Tracked
    // separately from absentDays so the salary engine can dock pay for them without
    // treating them as attendance-driven LOP (they must never be absorbed against leave
    // balance or shown as "Loss of Pay" on the payslip).
    let nonEmploymentDays = 0;

    const joiningDate = employee.joiningDate ? normalizeDate(new Date(employee.joiningDate)) : null;
    // Stop-pay bound: prefer employee.exitDate; fall back to lastWorkingDay (resignation flow
    // sets LWD but not exitDate until separation is finalized). Either one halts pay after that date.
    const effectiveExit = employee.exitDate || employee.lastWorkingDay || null;
    const exitDate = effectiveExit ? normalizeDate(new Date(effectiveExit)) : null;

    // Pro-rata transfer bounds: restrict days to only the period employee was in THIS org
    const transferBounds = await getTransferProRataBounds(employee._id, orgID, month, year);
    const proRataStart = transferBounds ? normalizeDate(transferBounds.proRataStart) : null;
    const proRataEnd = transferBounds ? normalizeDate(transferBounds.proRataEnd) : null;

    // Get holidays — resolved on the employee's OWN calendar (department/designation/
    // location, falling back to the org default, which still unions ancestors).
    const startDate = new Date(year, month - 1, 1);
    const endDate = new Date(year, month, 0, 23, 59, 59, 999);
    const holidays = holidayIndex
        ? holidayIndex.listFor(employee._id)
        : (await buildHolidayIndex(
            [{ _id: employee._id, organizationID: orgID, department: employee.department, designation: employee.designation, workLocation: employee.workLocation }],
            startDate, endDate
        )).listFor(employee._id);

    // Check if organization uses shifts
    const organization = await Organization.findById(orgID);
    const useShifts = getModuleToggle(organization, 'shiftsEnabled', { legacyPath: 'shiftsEnabled' });

    for (let day = 1; day <= daysInMonth; day++) {
        // Create date in a way that avoids timezone ambiguity
        const date = new Date(Date.UTC(year, month - 1, day));
        const normDate = date.getTime(); 

        // TENURE BOUND: Skip days before joining or after exit
        if (joiningDate && normDate < joiningDate.getTime()) { nonEmploymentDays++; continue; }
        if (exitDate && normDate > exitDate.getTime()) { nonEmploymentDays++; continue; }

        // PRO-RATA TRANSFER BOUND: Skip days outside this org's period
        if (proRataStart && normDate < proRataStart.getTime()) { nonEmploymentDays++; continue; }
        if (proRataEnd && normDate > proRataEnd.getTime()) { nonEmploymentDays++; continue; }

        // Check if it's a fixed public holiday (NOT optional — OH days are working days)
        const isHoliday = holidays.some(h =>
            normalizeDate(h.date).getTime() === normDate &&
            h.isOptional !== true && h.isOptional !== "true"
        );
        if (isHoliday) continue;

        // Priority: Employee Specific WO > Org Config
        const { woType, payable } = await weeklyOffTypeByConfig(date, orgID, employee);

        if (woType === "Full") {
            weeklyOffs++;
            weeklyOffDates.push(new Date(date)); // UNCHANGED — display/count/leave-skip still see this as a Weekly-Off
            if (payable) {
                // Pushed into workingDates (so lopEngine's §3 ordinary-day loop can charge it if
                // unworked) but `workingDays` itself is NOT incremented — the payslip's "Total
                // Working Days" figure is a displayed formula (totalDays − weeklyOffs − holidays)
                // and must keep reconciling with `weeklyOffs` above, which still counts this date.
                preEligibilityWeeklyOffDates.push(new Date(date));
                workingDates.push(new Date(date));
                continue;
            }
            continue; // Move to next day, don't count as working day even if shift says so
        }
        if (woType === "Half") {
            // Half week-off: a working day with only 0.5 expected — lopEngine caps
            // an unworked one at 0.5 LOP via halfWeeklyOffDates.
            halfWeeklyOffDates.push(new Date(date));
        }

        let shift = null;
        if (useShifts) {
            shift = await getEmployeeShiftForDate(employee._id, date);
        }

        if (shift) {
            // Shift defines WHEN the employee normally works, but WO status is already
            // determined by weeklyOffTypeByConfig above. A day NOT in shift.daysOfWeek
            // is still a working day for salary purposes — the org config drives WO,
            // not shift.daysOfWeek. This prevents absent days on non-primary-shift
            // days from being silently excluded from workingDates.
            workingDays++;
            workingDates.push(new Date(date));
        } else {
            // No shift and not a configured Weekly Off (already checked above)
            workingDays++;
            workingDates.push(new Date(date));
        }
    }

    return { workingDays, workingDates, weeklyOffs, weeklyOffDates, halfWeeklyOffDates, nonEmploymentDays, preEligibilityWeeklyOffDates };
};

// Helper function to calculate leave days within a date range
const calculateLeaveDays = (leaves, startDate, endDate, weeklyOffDates = [], holidayDates = [], onLeaveStatuses = ["Approved"]) => {
    let totalLeaveDays = 0;
    const leaveDatesDetails = [];

    // Create sets for fast lookup (normalized to UTC time)
    const nonWorkingSet = new Set([
        ...weeklyOffDates.map(d => normalizeDate(d).getTime()),
        ...holidayDates.map(d => normalizeDate(d).getTime())
    ]);

    for (const leave of leaves) {
        // Which statuses count as "on leave" is org-configurable (WorkingHours.leaveApprovalMode).
        if (!onLeaveStatuses.includes(leave.status)) continue;

        // NEW: Check if leave type is paid. If not paid, don't count as "Leave Day" (so it becomes Absent/Deduction)
        const isPaidLeave = leave.leaveType?.isPaid !== false; 
        if (!isPaidLeave) continue;

        const leaveStart = new Date(leave.startdate);
        const leaveEnd = new Date(leave.enddate);

        // Calculate overlap between leave period and target month
        const overlapStart = leaveStart > startDate ? leaveStart : startDate;
        const overlapEnd = leaveEnd < endDate ? leaveEnd : endDate;

        if (overlapStart <= overlapEnd) {
            // Calculate number of days
            const days = Math.ceil((overlapEnd - overlapStart) / (1000 * 60 * 60 * 24)) + 1;

            // Check if it's a half-day leave
            if (leave.isHalfDay) {
                const lDateNorm = normalizeDate(leaveStart).getTime();
                // ONLY count if not a weekly off or holiday
                if (!nonWorkingSet.has(lDateNorm)) {
                    totalLeaveDays += 0.5;
                    leaveDatesDetails.push({
                        date: new Date(leaveStart),
                        isHalfDay: true
                    });
                }
            } else {
                // Add each day of the leave period
                for (let i = 0; i < days; i++) {
                    const lDate = new Date(overlapStart);
                    lDate.setDate(overlapStart.getDate() + i);
                    const lDateNorm = normalizeDate(lDate).getTime();
                    
                    // ONLY count if not a weekly off or holiday
                    if (!nonWorkingSet.has(lDateNorm)) {
                        totalLeaveDays += 1.0;
                        leaveDatesDetails.push({
                            date: new Date(lDate),
                            isHalfDay: false
                        });
                    }
                }
            }
        }
    }

    return { totalLeaveDays, leaveDatesDetails };
};

// Helper function to normalize date to start of day
const normalizeDate = (date) => {
    const d = new Date(date);
    // Standardize to UTC Midnight for logical date comparison across all components
    return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
};

// Employees whose pay for [monthStartDate, monthEndDate] is already covered by an
// Approved/Paid Full & Final Settlement — payroll must not also create a payslip for them,
// or they get paid twice for the same days. Only Approved/Paid F&F counts (a still-editable
// Draft shouldn't silently remove someone from a payroll run); only F&F records that actually
// carry a non-zero "Last Month Salary" line count (see utils/ffsEngine.js's own mirror-image
// check, which nets against an EXISTING payroll run the other way round).
// See Docs/FFS_KEKA_PARITY_BUILD.md.
const getFFSCoveredEmployeeIds = async (monthStartDate, monthEndDate) => {
    const covered = await FullFinalSettlement.find({
        status: { $in: ['Approved', 'Paid'] },
        lastWorkingDay: { $gte: monthStartDate, $lte: monthEndDate },
        earnings: { $elemMatch: { type: 'Last Month Salary', amount: { $gt: 0 } } },
    }).distinct('employee');
    return new Set(covered.map(id => id.toString()));
};

// Calculate salary for a single employee
export const HandleCalculateMonthlySalary = async (req, res) => {
    try {
        const { employeeID, month, year } = req.body;

        if (!employeeID || !month || !year) {
            return res.status(400).json({
                success: false,
                message: "employeeID, month, and year are required"
            });
        }

        // Validate month
        if (month < 1 || month > 12) {
            return res.status(400).json({
                success: false,
                message: "Month must be between 1 and 12"
            });
        }

        // A month that has not started yet has no attendance rows, so the engine below reads
        // every working day as absent and persists a 100%-LOP payslip that is indistinguishable
        // from a real one downstream (payslips, Income Tax Report, TDS run-rate). See isFuturePeriod.
        if (isFuturePeriod(Number(month), Number(year))) {
            return res.status(400).json({
                success: false,
                message: "Salary cannot be calculated for a future month. Pick the current month or an earlier one."
            });
        }

        // Find employee first (to get their organizationID and nested entities for OT check)
        //
        // `deputations.*` is no longer populated here (Phase 1) — `employee.deputations` is
        // the deprecated embedded array, and nothing below reads it; org resolution goes
        // through `getEffectiveOrgs` → `resolveAssignmentForMonth` against the `Deputation`
        // collection. Populating it was a wasted subdocument-ref query on every call.
        const employee = await Employee.findById(employeeID)
            .populate('department', 'name ot_enabled')
            .populate('designation', 'name ot_enabled');
        if (employee) await fillDeputedHostFields([employee]);

        // Calculate date range for the month
        const startDate = new Date(year, month - 1, 1);
        const endDate = new Date(year, month, 0, 23, 59, 59, 999);

        // Allow calculation if Active, or if Inactive but was relieved during or after this month
        // Prevent calculation if employee's exitDate or lastWorkingDay is before the calculation month
        const effectiveExitDate = employee?.exitDate || employee?.lastWorkingDay;
        const hasExitedBeforeMonth = effectiveExitDate && new Date(effectiveExitDate) < startDate;

        const isActiveInMonth = employee && !hasExitedBeforeMonth && (
            employee.status === 'Active' || 
            (employee.status === 'Inactive' && employee.relievingDate && new Date(employee.relievingDate) >= startDate)
        );

        if (!employee || !isActiveInMonth) {
            return res.status(403).json({
                success: false,
                message: "Salary calculation denied: Employee was not active during this month"
            });
        }

        // This employee's pay for this month is already settled via an Approved/Paid F&F —
        // a separate payroll run would double-pay them for the same days.
        const ffsCoveredIds = await getFFSCoveredEmployeeIds(startDate, endDate);
        if (ffsCoveredIds.has(employeeID.toString())) {
            return res.status(400).json({
                success: false,
                message: `${employee.firstname}'s pay for this month is already settled via an approved Full & Final Settlement — no separate payroll run is needed.`
            });
        }

        // Owners/directors marked as not drawing a salary must never get a record —
        // a ₹0 payslip would flow into the PF/ESI/PT registers, the EPFO ECR and
        // Form 16/24Q and misstate every one of them.
        if (employee.payrollApplicable === false) {
            return res.status(400).json({
                success: false,
                message: `${employee.firstname} is marked as not applicable for payroll, so no salary record can be created. Enable "Include in Payroll" on their profile first.`
            });
        }

        // Check if calculation already exists and is locked
        const existingCalc = await SalaryCalculation.findOne({ employee: employeeID, month, year });
        if (existingCalc && existingCalc.isLocked) {
            // A locked calc with days it had assumed paid (see salaryEngine.js's
            // notYetElapsedSet) — now that the month is fully over, this "Recalculate"
            // click is the manual counterpart to services/payrollTrueUpScheduler.js's
            // AUTO sweep: re-derive real absence from current attendance and post any
            // discrepancy as a PENDING Arrear, instead of editing the locked record itself.
            if ((existingCalc.notYetElapsedDays || 0) > 0 && !existingCalc.trueUpProcessedAt
                && isPeriodFullyElapsed(existingCalc.month, existingCalc.year)) {
                const { arrear } = await runTrueUpForCalc(existingCalc, {
                    createdBy: req.AdminId || req.HRid || req.EMid || req.userId,
                    createdByModel: req.AdminId ? 'Admin' : req.HRid ? 'HumanResources' : 'Employee',
                });
                return res.status(200).json({
                    success: true,
                    message: arrear
                        ? `True-up complete — a ₹${Math.abs(arrear.arrearAmount)} ${arrear.arrearAmount < 0 ? 'recovery' : 'correction'} was posted as a pending Arrear for next payroll.`
                        : "True-up complete — no discrepancy found, this month's pay was already correct.",
                    trueUp: true,
                    arrear,
                });
            }
            return res.status(400).json({
                success: false,
                message: "This salary calculation is locked and cannot be recalculated."
            });
        }

        // Determine effective orgs (deputation-aware). Phase 2: reads the resolver directly
        // rather than through the deprecated `getEffectiveOrgs` wrapper — its own comment
        // says "do not add call sites", and this file is being touched anyway. `statutoryOrgID`
        // is read explicitly at the StatutoryConfig lookup below (§7) instead of being
        // conflated with `homeOrgID`: today they are always equal (§7's hard alias), but
        // reading the dedicated field makes that structural rather than incidental.
        const { legalOrgID: homeOrgID, workingOrgID, payrollOrgID: billingOrgID, statutoryOrgID, leavePolicyOrgID, isDeputed, deputation } =
            await resolveAssignmentForMonth(employee, month, year);
        const orgID = homeOrgID; // keep for salary structure + existing lookups
        const { amount: deputationAllowanceAmount, componentID: deputationAllowanceComponentID } =
            resolveDeputationAllowance(deputation, month, year);

        // Validate if user has access: home org, working org, or billing org
        if (req.HRid && req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            const allowedIds = [...(await resolveScopedOrgIds(req))];
            const orgCheckIds = [orgID.toString(), workingOrgID.toString(), billingOrgID.toString()];
            if (!orgCheckIds.some(id => allowedIds.includes(id))) {
                return res.status(403).json({
                    success: false,
                    message: "You are not authorized to calculate salary for this employee"
                });
            }
        }

        // Fetch Organization Working Hours — use workingOrgID (deputation-aware)
        const workingHoursConfig = await WorkingHours.getActiveConfig(workingOrgID);
        const otEnabled = workingHoursConfig?.overtimeEnabled || false;
        const otMultiplier = workingHoursConfig?.overtimeMultiplier || 1.0;
        const otGraceMinutes = workingHoursConfig?.overtimeGraceMinutes || 0;
        const standWorkingHours = workingHoursConfig?.standardWorkingHours || 9;

        // Get employee's latest salary record (from home org — salary stays with employee)
        const latestSalary = await Salary.findOne({
            employee: employeeID,
            organizationID: orgID
        }).sort({ createdAt: -1 });

        if (!latestSalary) {
            return res.status(404).json({
                success: false,
                message: "No salary record found for this employee. Please create a salary record first."
            });
        }

        // If there's a revision whose effectiveFrom is AFTER this calculation month,
        // the Salary doc was already overwritten with new structure on approval but the
        // hike hasn't started yet. Revert to the pre-hike structure for this month.
        const _singleCalcMonthEnd = new Date(year, month, 0, 23, 59, 59, 999);
        const _preHikeRevision = await SalaryRevision.findOne({
            employee: employeeID,
            status: { $in: ["Approved", "Applied"] },
            effectiveFrom: { $gt: _singleCalcMonthEnd }
        }).sort({ effectiveFrom: 1 }).lean();
        if (_preHikeRevision) {
            latestSalary.salarySets = _preHikeRevision.oldSalarySets;
            latestSalary.basicpay   = _preHikeRevision.oldCTC;
            latestSalary.netpay     = _preHikeRevision.oldCTC;
            latestSalary.bonuses    = 0;
            latestSalary.deductions = 0;
            // The old structure has to be priced against the OLD total, not the one the hike
            // introduced — a '% of Total Salary' component would otherwise pay the post-hike
            // rate for a pre-hike month. Falls back to oldCTC for revisions recorded before
            // oldTotalSalary existed, which is the same figure for a total-based structure.
            latestSalary.totalSalary = _preHikeRevision.oldTotalSalary || _preHikeRevision.oldCTC || 0;
        }

        const netPay = latestSalary.netpay;

        // totalDaysInMonth
        const totalDaysInMonth = new Date(year, month, 0).getDate();

        // Built ONCE and reused for both the working-days calc and the public/optional
        // holiday counts below, so the two readings can never disagree on which
        // calendar applies — the exact order-dependent-divergence shape Phase 3
        // audit #9 found elsewhere. Resolved from the WORKING org (deputation-aware).
        const singleCalcHolidayIndex = await buildHolidayIndex(
            [{ _id: employee._id, organizationID: workingOrgID, department: employee.department, designation: employee.designation, workLocation: employee.workLocation }],
            startDate, endDate
        );

        // NEW: Use shift-based calculation with fallback to legacy
        const { workingDays: totalWorkingDays, workingDates, weeklyOffs, weeklyOffDates, halfWeeklyOffDates, nonEmploymentDays, preEligibilityWeeklyOffDates } =
            await calculateWorkingDaysWithShifts(employee, month, year, workingOrgID, singleCalcHolidayIndex);

        const holidays = singleCalcHolidayIndex.listFor(employee._id);
        const publicHolidaysCount = holidays.filter(h => h.isOptional !== true && h.isOptional !== "true").length;
        const optionalHolidayDatesForMonth = holidays.filter(h => h.isOptional === true || h.isOptional === "true");

        if (totalWorkingDays <= 0) {
            return res.status(400).json({
                success: false,
                message: "No working days in this month"
            });
        }

        // Fetch salary configuration for this organization (hierarchical + referenced)
        const allReferencedSetIds = new Set();
        if (latestSalary.salarySets) {
            for (const s of latestSalary.salarySets) {
                if (s.set) allReferencedSetIds.add(String(s.set));
            }
        }
        // The deputation allowance's earning head may not be part of the employee's own
        // salary structure at all (it's the HOST or a shared org's component) — without
        // this, configMap would not resolve it and the allowance would silently post with
        // no name/tax treatment.
        if (deputationAllowanceComponentID) allReferencedSetIds.add(String(deputationAllowanceComponentID));

        // SalarySet lookup includes the org's ANCESTORS so parent-org components (e.g. "HRA" defined
        // at group level) are resolvable by child-org employees. Matches the visibility pattern
        // used by Department/Designation queries.
        const ancestorOrgIDsForSets = await fetchAncestorOrganizationIds(orgID);
        const salarySetConfigList = await SalarySet.find({
            $or: [
                { organizationID: { $in: [orgID, ...ancestorOrgIDsForSets] } },
                { isSystemDefault: true },
                { _id: { $in: Array.from(allReferencedSetIds) } }
            ],
            isActive: true
        });
        const configMap = new Map(salarySetConfigList.map(s => [String(s._id), s]));

        const requiresApproval = workingHoursConfig?.attendanceApprovalEnabled || false;

        // Fetch ALL attendance for the month — split into approved (counts for salary) and pending (display only)
        const allMonthAttendance = await Attendance.find({
            employee: employeeID,
            date: { $gte: startDate, $lte: endDate }
        });

        // Only approved records (or all if approval not required) count toward salary
        const attendanceRecords = requiresApproval
            ? allMonthAttendance.filter(r => r.approvalDetails?.status === 'Approved')
            : allMonthAttendance;
        // Pre-fetch shift data for per-day resolution (2 queries, then all in-memory)
        const [monthShiftSchedules, empShiftAssignment] = await Promise.all([
            ShiftSchedule.find({
                employeeID: employeeID,
                date: { $gte: startDate, $lte: endDate }
            }).populate('shiftID'),
            EmployeeShift.findOne({
                employeeID: employeeID,
                isActive: true,
                effectiveFrom: { $lte: endDate },
                $or: [{ effectiveTo: null }, { effectiveTo: { $gte: startDate } }]
            }).populate('shiftID').populate('rotationPattern.shiftID').sort({ effectiveFrom: -1 })
        ]);
        const singleEmpDayMap = new Map();
        for (const s of monthShiftSchedules) singleEmpDayMap.set(normalizeDate(s.date).getTime(), s.shiftID);
        const singleScheduleMap = new Map([[employeeID.toString(), singleEmpDayMap]]);
        const singleAssignmentMap = new Map();
        if (empShiftAssignment) singleAssignmentMap.set(employeeID.toString(), empShiftAssignment);
        const resolveEmployeeShift = buildShiftResolver(singleScheduleMap, singleAssignmentMap);

        const pendingAttendanceDates = requiresApproval
            ? allMonthAttendance.filter(r => r.logs?.length > 0 && r.approvalDetails?.status !== 'Approved').map(r => r.date)
            : [];

        // Which approval levels count as on-leave follows the LEAVE-POLICY org (§3
        // `leavePolicyOwner`) — NOT `workingOrgID`, which drives `workingHoursConfig` above and
        // is a different axis of the deputation matrix.
        const onLeaveStatuses = getOnLeaveStatuses(await WorkingHours.getActiveConfig(leavePolicyOrgID));

        // Get approved leaves
        const leaves = await Leave.find({
            employee: employeeID,
            status: { $in: onLeaveStatuses },
            $or: [
                { startdate: { $gte: startDate, $lte: endDate } },
                { enddate: { $gte: startDate, $lte: endDate } },
                { startdate: { $lte: startDate }, enddate: { $gte: endDate } }
            ]
        }).populate("leaveType");

        // Leave types for auto-leave priority
        const priorityLeaveTypes = await LeaveType.find({
            $or: [{ organizationID: orgID }, { isSystemDefault: true }],
            isActive: true
        }).lean();
        const leaveTypesByName = new Map();
        for (const lt of priorityLeaveTypes) leaveTypesByName.set((lt.name || "").toUpperCase(), lt);

        // Eligible loans
        const activeLoans = await Loan.find({
            employee: employeeID,
            status: { $in: ['Approved', 'Disbursed'] },
            remainingBalance: { $gt: 0 }
        });
        const eligibleLoans = activeLoans.filter(l => {
            if (l.isPaused) return false;
            const recStart = (l.recoveryStart?.month && l.recoveryStart?.year) ? l.recoveryStart : l.startDate;
            if (!recStart) return true;
            const recYear = recStart.year;
            const recMonth = recStart.month;
            if (recYear < year) return true;
            if (recYear === year) return recMonth <= month;
            return false;
        });

        // Variable incentives — raw docs only. Resolved to incentiveAmount/incentiveBreakdown
        // INSIDE computeEmployeeSalaryCore (Daily/AutoAttendance-type docs need presentDays,
        // which isn't known until the engine has run its attendance section).
        const incentiveDocs = await Incentive.find({ employee: employeeID, organizationID: orgID, month, year }).lean();

        // Mid-month revision proration
        const revProrata = await getMidMonthRevisionProrata(employeeID, month, year, totalDaysInMonth);

        // Existing calculation (for waiver preservation + reimbursement settlement lookup)
        // NOTE: deliberately NOT filtered by organizationID. For a deputized employee the
        // doc may have been created under the home org BEFORE the deputation existed, while
        // billingOrgID now resolves to the salary org — filtering on it would miss that doc
        // and create a second one (the unique index is on employee+month+year+organizationID,
        // so it permits the duplicate). Prefer the doc already under the target org, else
        // take the existing one and migrate its organizationID on save.
        const targetOrgID = (billingOrgID || orgID).toString();
        const existingCandidates = await SalaryCalculation.find({ employee: employeeID, month, year });
        const existingCalculation =
            existingCandidates.find(c => c.organizationID?.toString() === targetOrgID) ||
            existingCandidates[0] ||
            null;

        // Pre-fetch reimbursements + category flags (for TDS gross adjustment)
        let _prefetchedReimbursements = [];
        let _reimbursCategoryFlagMap = new Map();
        let _taxableReimbursementPrefetch = 0;
        try {
            _prefetchedReimbursements = await Reimbursement.find({
                employee: employeeID,
                $or: [
                    { status: 'HR Approved' },
                    { status: 'Settled', settledInCalcID: existingCalculation?._id }
                ]
            }).lean();
            if (_prefetchedReimbursements.length > 0) {
                const uniqueCatNames = [...new Set(_prefetchedReimbursements.map(r => r.category))];
                const catDocs = await ReimbursementCategory.find({
                    name: { $in: uniqueCatNames },
                    $or: [{ organizationID: orgID }, { isSystemDefault: true }]
                }).select('name isTaxable includeInSalaryCalc').lean();
                for (const c of catDocs) _reimbursCategoryFlagMap.set(c.name, { isTaxable: c.isTaxable === true, includeInSalaryCalc: c.includeInSalaryCalc !== false });
                for (const r of _prefetchedReimbursements) {
                    const flags = _reimbursCategoryFlagMap.get(r.category);
                    if (flags && !flags.includeInSalaryCalc) continue;
                    if (flags?.isTaxable) _taxableReimbursementPrefetch += r.approvedAmount || r.amount;
                }
            }
        } catch (_reimbursPrefetchErr) { /* non-fatal */ }

        // Statutory config + TDS declaration
        let statutoryConfig = null;
        let taxDecl = null;
        let taxCfg = null;
        try {
            // §7: statutory config is looked up by the LEGAL employer, never the payroll
            // org. `statutoryOrgID === orgID` always today (the hard alias), but reading the
            // dedicated field is what keeps that true by construction, not by coincidence.
            ({ config: statutoryConfig } = await findStatutoryConfigWithFallback(statutoryOrgID));
            const fy = month <= 3 ? `${year-1}-${String(year).slice(2)}` : `${year}-${String(year+1).slice(2)}`;
            taxCfg = await getTaxConfig(fy);
            taxDecl = await TaxDeclaration.findOne({
                employee: employeeID,
                financialYear: fy,
                // 'Proof Pending' MUST be included: the approval flow auto-transitions an
                // approved declaration to 'Proof Pending' when approved items still await
                // proof docs (see TaxDeclaration.controller reviewDeclaration). The amounts
                // are already approved (totalApproved set), so they reduce TDS provisionally
                // — proof is verified by the Jan window (greytHR-style).
                status: { $in: ['Approved', 'Partially Approved', 'Proof Pending', 'Proof Verified'] }
            }).lean();
        } catch (_statutoryPrefetchErr) { /* non-fatal */ }

        // Shift info for payslip display
        let shiftInfo = null;
        try {
            const assignment = await EmployeeShift.findOne({
                employeeID: employeeID,
                isActive: true,
                effectiveFrom: { $lte: endDate },
                $or: [{ effectiveTo: null }, { effectiveTo: { $gte: startDate } }]
            }).populate('shiftID').sort({ effectiveFrom: -1 });
            if (assignment && assignment.shiftID) {
                const concreteShift = assignment.assignmentType === 'Rotating'
                    ? await assignment.getShiftForDate(startDate)
                    : assignment.shiftID;
                if (concreteShift) {
                    shiftInfo = {
                        shiftName: concreteShift.shiftName, shiftCode: concreteShift.shiftCode,
                        startTime: concreteShift.startTime, endTime: concreteShift.endTime,
                        color: concreteShift.color, daysOfWeek: concreteShift.daysOfWeek,
                        shiftId: concreteShift._id
                    };
                }
            } else {
                try {
                    const workingHours = await WorkingHours.findOne({ organizationID: orgID, isActive: true });
                    if (workingHours) {
                        const hasFrequencyBasedOffs = workingHours.weeklyOffs.some(wo => wo.frequency !== 'All');
                        let workingDaysIndices = [];
                        if (!hasFrequencyBasedOffs) {
                            const sampleDate = new Date(year, month - 1, 1);
                            for (let dayIndex = 0; dayIndex < 7; dayIndex++) {
                                const testDate = new Date(sampleDate);
                                testDate.setDate(testDate.getDate() + (dayIndex - testDate.getDay() + 7) % 7);
                                if (!workingHours.isWeeklyOff(testDate)) workingDaysIndices.push(dayIndex);
                            }
                        }
                        shiftInfo = {
                            shiftName: "Standard", shiftCode: "STD",
                            startTime: "09:00", endTime: "18:00",
                            color: "#808080",
                            daysOfWeek: workingDaysIndices.length > 0 ? workingDaysIndices : null,
                            shiftId: null
                        };
                    }
                } catch (whErr) { /* non-fatal */ }
            }
        } catch (err) { /* non-fatal */ }

        // Core computation
        const { calcData, compOffChanged } = await computeEmployeeSalaryCore(employee, month, year, {
            workingHoursConfig, holidays,
            latestSalary,
            workingDaysResult: { totalWorkingDays, workingDates, weeklyOffs, weeklyOffDates, halfWeeklyOffDates, nonEmploymentDays, preEligibilityWeeklyOffDates },
            attendanceRecords, pendingAttendanceDates,
            resolveShift: resolveEmployeeShift,
            leaveRecords: leaves, leaveTypesByName, onLeaveStatuses,
            loans: eligibleLoans,
            incentiveDocs,
            deputationAllowanceAmount, deputationAllowanceComponentID,
            configMap, existingCalculation,
            orgID, workingOrgID: workingOrgID?.toString(), billingOrgID: billingOrgID?.toString(), isDeputed,
            statutoryConfig, taxDeclaration: taxDecl,
            revProrata,
            reimbursements: _prefetchedReimbursements,
            reimbursementCategoryFlagMap: _reimbursCategoryFlagMap,
            taxableReimbursementPrefetch: _taxableReimbursementPrefetch,
            shiftInfo,
            taxCfg,
        });

        if (compOffChanged) await employee.save();

        // Persist Daily/AutoAttendance incentives' resolved amount/dayCount back onto their
        // source Incentive docs (display/audit only — the engine always re-resolves from
        // presentDays fresh on every run, this just keeps the catalog record in sync).
        // Matched by _incentiveDocId, NOT array position — incentiveBreakdown can now be
        // SHORTER than incentiveDocs (includeInSalaryCalc:false entries are skipped inside the
        // engine's resolution loop), so a positional zip would silently pair the wrong doc with
        // the wrong resolved amount for every entry after an excluded one.
        const resolvedByDocId = new Map(
            (calcData.incentiveBreakdown || [])
                .filter(r => r._incentiveDocId)
                .map(r => [String(r._incentiveDocId), r])
        );
        const autoAttendanceOps = incentiveDocs
            .filter(doc => doc.isAutoAttendance && resolvedByDocId.has(String(doc._id)))
            .map(doc => {
                const resolved = resolvedByDocId.get(String(doc._id));
                return {
                    updateOne: {
                        filter: { _id: doc._id },
                        update: { $set: { amount: resolved.amount, dayCount: resolved._resolvedDayCount } }
                    }
                };
            });
        if (autoAttendanceOps.length > 0) await Incentive.bulkWrite(autoAttendanceOps);

        let calculation;
        if (existingCalculation) {
            // organizationID is carried explicitly: calcData from the engine never contains it
            // (only homeOrganizationID / billingOrganizationID / isDeputed), so without this a
            // pre-deputation doc would stay stranded under the home org forever.
            calculation = await SalaryCalculation.findByIdAndUpdate(
                existingCalculation._id,
                { ...calcData, organizationID: billingOrgID || orgID },
                { new: true }
            ).populate('employee', 'firstname lastname empCode email department designation');

            // A prior manual LOP override AND/OR applied Comp-Off (Revise Salary / Bulk LOP) must
            // survive this recalculate. calcData above always carries a FRESH attendance-computed
            // lopDays, and the $set update just overwrote it — but manualLopDays/manualLopReason/
            // manualLopSetBy/manualLopSetAt/compOffApplied were NOT in calcData, so they stayed at
            // their old values untouched. Left alone, that's a silent regression: the override's
            // effect on pay would vanish (and, for Comp-Off, the balance already spent on it would
            // be stranded with nothing to show for it) while the UI kept showing the old badges
            // against the now-wrong, auto-computed day count.
            // Re-apply both on top of the fresh calculation via the same tested revise path.
            const priorCompOffDays = existingCalculation.compOffApplied?.days || 0;
            if (existingCalculation.manualLopDays != null || priorCompOffDays > 0) {
                await applyRevisionToCalculation(
                    calculation,
                    {
                        manualLopDays: existingCalculation.manualLopDays,
                        manualLopReason: existingCalculation.manualLopReason,
                        compOffDays: priorCompOffDays,
                        compOffReason: existingCalculation.compOffApplied?.reason,
                        forceFreshTDS: true
                    },
                    existingCalculation.manualLopSetBy
                );
                await calculation.save();
            }
        } else {
            calculation = await SalaryCalculation.create({
                employee: employeeID, month, year, organizationID: billingOrgID || orgID,
                ...calcData
            });
            calculation = await SalaryCalculation.findById(calculation._id)
                .populate({
                    path: 'employee',
                    select: 'firstname lastname empCode email department designation',
                    populate: [
                        { path: 'department', select: 'name' },
                        { path: 'designation', select: 'name' }
                    ]
                });
        }

        // ── Flip settled revisions to Applied now that this month has been processed ──
        // Covers the month's own hike AND any earlier Approved revision no calc had reached yet.
        await markRevisionsApplied(employeeID, month, year);

        /*
        // Removed: Arrears, Reimbursements, and Loans are no longer mutated during calculation. They are mutated in HandleLockSalary (Draft vs Commit pattern).
        
        // ── Mark PENDING arrears as INCLUDED now that salary calc has absorbed them ──
        if (pendingArrears.length > 0) {
            try {
                await Arrear.updateMany(
                    { _id: { $in: pendingArrears.map(a => a._id) } },
                    {
                        status: 'INCLUDED',
                        includedInCalcID: calculation._id,
                        includedInMonth: month,
                        includedInYear: year
                    }
                );
            } catch (arrErr) {
                console.error("[SalaryCalc] Arrear mark-included error (non-fatal):", arrErr.message);
            }
        }

        // ── Mark HR-approved reimbursements as Settled ──
        if (reimbursementBreakdown.length > 0) {
            try {
                await Reimbursement.updateMany(
                    { _id: { $in: reimbursementBreakdown.map(r => r.reimbursementId) }, status: 'HR Approved' },
                    { status: 'Settled', settledInMonth: month, settledInYear: year, settledInCalcID: calculation._id }
                );
            } catch (reimbErr) {
                console.error("[SalaryCalc] Reimbursement mark-settled error (non-fatal):", reimbErr.message);
            }
        }

        // Mark loan schedule entries as Paid now that salary deduction is confirmed
        if (loanBreakdown.length > 0) {
            await Promise.all(loanBreakdown.map(async ({ loanId, amount }) => {
                const loan = await Loan.findById(loanId);
                if (!loan) return;
                const entry = loan.repaymentSchedule?.find(s => s.month === month && s.year === year && s.status === 'Scheduled');
                if (!entry) return;
                entry.status = 'Paid';
                entry.remarks = entry.remarks || `Deducted via salary calculation ${month}/${year}`;
                loan.paidAmount = Math.round((loan.paidAmount + amount) * 100) / 100;
                loan.remainingBalance = Math.max(0, Math.round((loan.remainingBalance - amount) * 100) / 100);
                loan.paidInstallments += 1;
                if (loan.remainingBalance === 0) loan.status = 'Completed';
                await loan.save();
            }));
        }
        */

        // LOGGING
        logAction(req, "UPDATE", "Salary", calculation._id, "SalaryCalculation", null, calculation.toObject(), `Salary Calculated for Employee ${employee.firstname} ${employee.lastname}, Month: ${month}/${year}`);
        logSalaryAction(
            req, "UPDATE", "Salary", calculation._id, "SalaryCalculation",
            null, calculation.toObject(),
            `Salary Calculated for Employee ${employee.firstname} ${employee.lastname}, Month: ${month}/${year}`,
            {},
            {
                employeeID:     employeeID,
                eventType:      "SALARY_CALCULATED",
                source:         "Calculation",
                sourceRef:      calculation._id,
                sourceModel:    "SalaryCalculation",
                newNetPay:      calculation.netPay ?? null,
                effectiveMonth: month,
                effectiveYear:  year,
            }
        );

        return res.status(200).json({
            success: true,
            message: "Salary calculated successfully",
            data: calculation
        });

    } catch (error) {
        // console.error("Error calculating salary:", error);
        return res.status(500).json({
            success: false,
            message: error.message
        });
    }
};

/**
 * Re-price PF / ESI / PT / LWF against the earnings a revise just produced.
 *
 * The revise layer re-pro-rates salarySetsBreakdown to a new attendance factor but the
 * `statutory` block used to stay frozen at whatever factor the original Calculate ran on.
 * That is how a ₹68k employee ended up with ESI: the first Calculate ran with 0 present
 * days (factor 5/31 → gross ≈ ₹11k, under the ₹21k ceiling → covered), and the revise then
 * restored full pay without ever re-testing coverage.
 *
 * TDS is deliberately carried forward, not recomputed: it is an annual projection owned by
 * the payroll engine (YTD actuals + declarations + reconciliation override), and a one-month
 * LOP adjustment is trued up by the next Calculate. Recomputing it here from partial inputs
 * would be less accurate than leaving it alone.
 *
 * Mutates `calculation.statutory` and the statutory rows inside `calculation.salarySetsBreakdown`.
 *
 * @param {number} [attendanceFactor] – Fresh attendance factor the caller just recomputed
 *   (needed for LWF's 'Actual' proration mode — `calculation.absentDays` may still hold the
 *   PRE-revise value at call time). Falls back to deriving one from the persisted
 *   calculation fields when the caller doesn't have a fresher value (e.g. maintenance scripts).
 * @returns {number} delta to apply to the caller's totalDeduction (new − old employee statutory)
 */
export const recomputeStatutoryForRevision = async (calculation, revisedGross, attendanceFactor = null, options = {}) => {
    // forceFreshTDS: skip the carry-forward-old-TDS behaviour below and recompute the TDS
    // annual projection fresh against the gross this call just restored. Carry-forward is the
    // right default for a genuine interactive Revise (small attendance tweak after an already-
    // correct Calculate — don't let TDS jump around on every waiver click). But when this
    // function runs to REAPPLY A PERSISTED MANUAL LOP OVERRIDE right after a fresh Calculate
    // (HandleCalculateMonthlySalary / processBulkSalaryJob), "old.tds" is a throwaway figure
    // computed moments earlier against raw (often near-total-absence) attendance BEFORE the
    // override restored real pay — carrying that forward silently froze TDS at a phantom
    // near-zero-attendance projection forever, since every subsequent Calculate re-enters the
    // same carry-forward loop. See project memory / chat 2026-08-10 for the full trace.
    const { forceFreshTDS = false } = options;
    try {
        // ⚠ FOUND, NOT FIXED (Phase 2 out-of-scope — see docs/DEPUTATION.md §12): this
        // prefers `organizationID` (the payroll/billing org) over `homeOrganizationID` (the
        // legal org) for a statutory lookup, backwards from §7 ("statutory follows the legal
        // employer, never the payroll org"). For a deputed employee whose payroll org differs
        // from home, a salary REVISION would reprice PF/ESI/PT against the wrong org's rates.
        // Not changed here: this recompute path affects live financial output and was outside
        // the approved Phase 2 plan, which only covered the fresh-calculation paths (~636,
        // ~2415). Logged for a deliberate, reviewed fix rather than an incidental one.
        const orgID = calculation.organizationID || calculation.homeOrganizationID;
        if (!orgID) return 0;
        const { config } = await findStatutoryConfigWithFallback(orgID);
        if (!config || !(config.pfEnabled || config.esiEnabled || config.ptEnabled || config.lwfEnabled)) return 0;

        const rows = calculation.salarySetsBreakdown || [];
        const empDoc = calculation.employee?.pfOptOut !== undefined
            ? calculation.employee
            : await Employee.findById(calculation.employee?._id || calculation.employee)
                .select('pfOptOut pfContributionBasis pfEmployerContributionBasis esiManualExempt tdsManualExempt panNumber taxRegimePreference tdsReconciliation').lean();

        // SalaryCalculation.salarySetsBreakdown stores only {set, name, type, amount,
        // masterValue} — the includeInPFBase / includeInESIBase flags that decide the wage
        // bases live on the SalarySet docs. Without re-attaching them computePFBase silently
        // drops to legacy keyword matching on ['Basic','DA'], so an org whose PF base is
        // Basic + Special Allowance would get a PF wage base of Basic ALONE here while the
        // payroll engine used both — a figure that then flows into the PF ECR return.
        const setIds = rows.map(i => i.set).filter(Boolean);
        const flagById = new Map();
        if (setIds.length) {
            const setDocs = await SalarySet.find({ _id: { $in: setIds } })
                .select('includeInPFBase includeInESIBase calcType taxability taxExemptionLimit').lean();
            for (const d of setDocs) flagById.set(String(d._id), d);
        }
        const withFlags = (i) => ({
            ...(typeof i.toObject === 'function' ? i.toObject() : i),
            includeInPFBase:  flagById.get(String(i.set))?.includeInPFBase,
            includeInESIBase: flagById.get(String(i.set))?.includeInESIBase,
            calcType: i.calcType ?? flagById.get(String(i.set))?.calcType,
            taxability: flagById.get(String(i.set))?.taxability,
            taxExemptionLimit: flagById.get(String(i.set))?.taxExemptionLimit ?? null,
        });
        const flaggedRows = rows.map(withFlags);

        // Contracted (full-month) mirror of the same rows, at factor 1.0. Drives the ESI
        // COVERAGE test, which must run on the wage RATE rather than on what this month
        // happened to pay out — and the TDS annual projection, which is why getting it wrong
        // is expensive.
        //
        // Priced by THE ENGINE, for the same reason as the re-proration block above. This used
        // to carry its own copy of `flatBase x masterValue / 100`, and produced a contracted
        // Basic of ₹34.4 LAKH for a ₹45,000 employee whose Percentage line held rupees
        // (`valueIsAmount`) — which then projected an annual salary of ₹3.63 crore and a TDS of
        // ₹17 lakh, taking net pay to zero. Fixing the re-proration alone left this second copy
        // still wrong, so the payslip's components were right while its TDS was not.
        const _cSalary = await Salary.findOne({ employee: calculation.employee?._id || calculation.employee })
            .populate({ path: 'salarySets.set', model: 'SalarySet' });
        const _cMasters = (_cSalary?.salarySets || []).map(l => l.set).filter(s => s && s.calcType);   // a populated master, not a bare ObjectId
        const _cPriced = _cMasters.length
            ? calculateSalaryStructure(engineLines(_cSalary), _cMasters, {
                attendanceFactor: 1, incentiveAmount: 0, totalSalary: _cSalary.totalSalary,
            })
            : null;
        const _cBySet = new Map((_cPriced?.usedSets || []).map(u => [String(u.set?._id || u.set), Number(u.amount) || 0]));
        const contractedRows = flaggedRows.map(i => {
            const priced = i.set ? _cBySet.get(String(i.set)) : undefined;
            return {
                name: i.name, type: i.type, set: i.set,
                includeInPFBase: i.includeInPFBase, includeInESIBase: i.includeInESIBase,
                // A row the engine has no opinion on — an arrear, a statutory line — keeps its
                // own amount, exactly as before.
                amount: priced !== undefined ? priced : (Number(i.amount) || 0),
            };
        });

        const pfBase  = computePFBase(flaggedRows, config.pfApplyOnComponents);
        const esiBase = computeESIBase(flaggedRows) || revisedGross || 0;
        const esiWageRate = computeESIBase(contractedRows) || esiBase;

        // Prior FY months — ONE query, two consumers: the PT annual cap and the ESI
        // contribution-period continuation rule (mirrors the salary engine's own logic).
        const fyIndex = calculation.month >= 4 ? calculation.month - 3 : calculation.month + 9;
        const fyStartYear = calculation.month >= 4 ? calculation.year : calculation.year - 1;
        const priorPeriods = [];
        for (let fi = 1; fi < fyIndex; fi++) {
            const m = fi <= 9 ? fi + 3 : fi - 9;
            priorPeriods.push({ month: m, year: m >= 4 ? fyStartYear : fyStartYear + 1 });
        }
        let ptYtd = 0, esiPeriodContributing = false, ytdGross = 0, ytdTDS = 0;
        if (priorPeriods.length > 0) {
            const priors = await SalaryCalculation.find({
                employee: calculation.employee?._id || calculation.employee, $or: priorPeriods,
            }).select('month year updatedAt grossSalary statutory.pt statutory.esiExempt statutory.tds').lean();
            // One doc per month — a deputed employee can have a home-org and a billing-org doc
            // for the same month, and summing both would inflate the PT cap.
            const byPeriod = new Map();
            for (const d of priors) {
                const k = `${d.year}-${d.month}`;
                const prev = byPeriod.get(k);
                if (!prev || new Date(d.updatedAt) > new Date(prev.updatedAt)) byPeriod.set(k, d);
            }
            const deduped = [...byPeriod.values()];
            ptYtd = deduped.reduce((s, d) => s + (d.statutory?.pt || 0), 0);
            ytdGross = deduped.reduce((s, d) => s + (d.grossSalary || 0), 0);
            ytdTDS = deduped.reduce((s, d) => s + (d.statutory?.tds || 0), 0);
            const periodStartIdx = fyIndex <= 6 ? 1 : 7;
            const periodPriors = deduped
                .map(d => ({ exempt: d.statutory?.esiExempt, fi: (d.month >= 4 ? d.month - 3 : d.month + 9) }))
                .filter(d => d.fi >= periodStartIdx && d.fi < fyIndex)
                .sort((a, b) => a.fi - b.fi);
            if (periodPriors.length > 0) esiPeriodContributing = periodPriors[0].exempt === false;
        }

        const _totalDaysInMonth = calculation.totalDaysInMonth || 30;
        const _fallbackFactor = _totalDaysInMonth > 0
            ? Math.max(0, (_totalDaysInMonth - (calculation.absentDays || 0)) / _totalDaysInMonth)
            : 1;
        const _effAttendanceFactor = Number.isFinite(attendanceFactor) ? attendanceFactor : _fallbackFactor;

        const old = calculation.statutory?.toObject?.() ?? calculation.statutory ?? {};

        // Same reconciliation-override precedence the main engine uses: an active mid-year
        // TDS reconciliation always wins over any projection, fresh or carried-forward.
        const _currentFY = `${calculation.month <= 3 ? calculation.year - 1 : calculation.year}-${String(calculation.month <= 3 ? calculation.year : calculation.year + 1).slice(2)}`;
        const _reconciledOverride = (empDoc?.tdsReconciliation?.financialYear === _currentFY)
            ? Number(empDoc.tdsReconciliation.monthlyTDS)
            : null;

        // Fresh TDS projection — only built when the caller explicitly asks for it (see the
        // forceFreshTDS comment above) and nothing else should win instead.
        let _freshProjection = null, _freshTaxableMonthly = null;
        const _wantFreshTDS = forceFreshTDS && config.tdsEnabled && !(empDoc?.tdsManualExempt) && _reconciledOverride == null;
        if (_wantFreshTDS) {
            _freshTaxableMonthly = computeTaxableEarnings(flaggedRows) || esiBase;
            // 'Annualized' orgs deliberately skip YTD projection (this mirrors salaryEngine.js's
            // _needTdsProj gate) — TDS there is just monthlyGross×12, no future-months weighting.
            // Leaving _freshProjection null lets computeTDS/computeTDSBreakdown fall back to that
            // naive annualization on their own, same as a normal fresh Calculate would.
            if (config.tdsProjectionMethod !== 'Annualized') {
                const _fullMonthlyGrossHere = contractedRows
                    .filter(r => r.type === 'Earning')
                    .reduce((s, r) => s + (Number(r.amount) || 0), 0) || esiWageRate;
                // Denominator must be TOTAL gross, not the PF/ESI-restricted esiBase — same fix as
                // salaryEngine.js's _taxableRatio (2026-08-10): esiBase can be narrower than gross
                // for orgs that restrict PF/ESI to a subset of components, which silently inflated
                // this ratio above 1 and blew up the projection for exactly those orgs.
                const _grossHere = revisedGross || esiBase;
                const _ratioHere = _grossHere > 0 ? _freshTaxableMonthly / _grossHere : 1;
                const _remainingAfterCurr = Math.max(0, 12 - fyIndex);
                const _remainingInclCurr = 13 - fyIndex;
                _freshProjection = {
                    projectedAnnualGross: Math.round(ytdGross * _ratioHere + _freshTaxableMonthly + _fullMonthlyGrossHere * _ratioHere * _remainingAfterCurr),
                    ytdTDS,
                    remainingMonths: _remainingInclCurr,
                };
            }
        }

        const stat = computeStatutory({
            grossSalary: esiBase, pfBase, config,
            pfOptOut: empDoc?.pfOptOut || false,
            pfRestrictToCeiling: empDoc?.pfContributionBasis === 'Actual' ? false
                : (empDoc?.pfContributionBasis === 'Ceiling' || empDoc?.pfContributionBasis === 'Flat') ? true : null,
            pfFlatAtCeiling: empDoc?.pfContributionBasis === 'Flat' ? true
                : (empDoc?.pfContributionBasis === 'Ceiling' || empDoc?.pfContributionBasis === 'Actual') ? false : null,
            pfEmployerRestrictToCeiling: empDoc?.pfEmployerContributionBasis === 'Actual' ? false
                : (empDoc?.pfEmployerContributionBasis === 'Ceiling' || empDoc?.pfEmployerContributionBasis === 'Flat') ? true : null,
            pfEmployerFlatAtCeiling: empDoc?.pfEmployerContributionBasis === 'Flat' ? true
                : (empDoc?.pfEmployerContributionBasis === 'Ceiling' || empDoc?.pfEmployerContributionBasis === 'Actual') ? false : null,
            esiManualExempt: empDoc?.esiManualExempt || false,
            tdsManualExempt: empDoc?.tdsManualExempt || false,
            taxRegimeOverride: empDoc?.taxRegimePreference || null,
            panValid: isValidPAN(empDoc?.panNumber),
            // Fresh path: no override, let computeTDS run the projection below via tdsProjection.
            // Carry-forward path (default): pin tds to whatever was already on the record.
            tdsMonthlyOverride: _wantFreshTDS ? null : (Number(old.tds) || 0),
            tdsProjection: _wantFreshTDS ? _freshProjection : null,
            tdsMonthlyGross: _wantFreshTDS ? _freshTaxableMonthly : null,
            esiPeriodContributing,
            esiWageRate,
            month: calculation.month,
            ptYtd,
            attendanceFactor: _effAttendanceFactor,
        });

        // Rebuild the display breakdown (tdsBreakdown) to match — computeStatutory itself only
        // returns the numeric tds/surcharge, not the annualGross/taxableIncome walk shown on
        // the payslip. Reuses the SAME inputs just fed into computeStatutory above.
        let _freshTdsBreakdown = null;
        if (_wantFreshTDS) {
            const _fy = `${calculation.month <= 3 ? calculation.year - 1 : calculation.year}-${String(calculation.month <= 3 ? calculation.year : calculation.year + 1).slice(2)}`;
            const _taxCfg = await getTaxConfig(_fy).catch(() => null);
            _freshTdsBreakdown = computeTDSBreakdown({
                monthlyGross: _freshTaxableMonthly,
                regime: stat.effectiveTaxRegime || 'New',
                approvedDeductions: 0, // declaration-approved deductions aren't fetched on this path
                panValid: isValidPAN(empDoc?.panNumber),
                taxCfg: _taxCfg,
                projectedAnnualGross: _freshProjection?.projectedAnnualGross ?? null,
                ytdTDS: _freshProjection?.ytdTDS ?? 0,
                remainingMonths: _freshProjection?.remainingMonths ?? 12,
            });
        }

        calculation.statutory = {
            ...old,                                     // keeps perquisiteAmount, tdsBreakdown, reconciliation flags
            ...stat,
            tds:             _wantFreshTDS ? (stat.tds || 0) : (Number(old.tds) || 0),
            surcharge:       _wantFreshTDS ? (stat.surcharge || 0) : (Number(old.surcharge) || 0),
            pan206aaApplied: _wantFreshTDS ? (stat.pan206aaApplied || false) : (old.pan206aaApplied || false),
            tdsBreakdown:    _wantFreshTDS ? _freshTdsBreakdown : old.tdsBreakdown,
            pfWageBase:      Math.round((pfBase  || 0) * 100) / 100,
            esiWageBase:     Math.round((esiBase || 0) * 100) / 100,
        };

        // Swap the synthetic statutory rows so the payslip matches the block above.
        const kept = rows.filter(i => !isStatutoryRow(i));
        calculation.salarySetsBreakdown = [...kept, ...buildStatutoryRows(calculation.statutory)];

        return (stat.totalEmployeeStatutory || 0) - (Number(old.totalEmployeeStatutory) || 0);
    } catch (e) {
        console.error('[applyRevision] Statutory re-run (non-fatal):', e.message);
        return 0;
    }
};

// Revise Salary Calculation (Waive Deductions + Manual Adjustment + Structured Adjustments)
/**
 * Shared revise-recompute core, used by both the single-employee Revise Salary
 * flow and the Bulk LOP tool. Mutates `calculation` in place (caller saves it) and
 * returns the figures the caller needs for logging.
 *
 * @param {object} calculation - Mongoose SalaryCalculation document (already fetched, unlocked)
 * @param {object} params - { waivedDates, manualAdjustmentAmount, manualAdjustmentReason,
 *   adjustments, isHold, holdReason, waiveLatePenalty, waivedLatePenaltySets, manualLopDays, manualLopReason,
 *   compOffDays, compOffReason - days of the employee's earned Comp-Off balance to apply against
 *   this month's absent/LOP days. Complete desired state (like waivedDates), not a delta —
 *   omit entirely to leave a previously-applied value untouched (e.g. Recalculate re-applying
 *   an existing override), send 0 to explicitly clear it. Actually consumes
 *   employee.compOffBalance (unlike auto-absorption in lopEngine.js, which never decrements it) —
 *   see SalaryRevisionCore / SALARY_CALCULATION_HOW_IT_WORKS.md for the "why" of that asymmetry.
 *   forceFreshTDS - see recomputeStatutoryForRevision's own doc comment; true only when this
 *   call is reapplying a persisted override right after a fresh Calculate, not for a genuine
 *   interactive Revise/Bulk-LOP action }
 * @param {*} actorId - id of the HR/Admin/Employee performing the action (for manualLopSetBy)
 */
/**
 * Lines in the shape `calculateSalaryStructure` expects: `.set` a bare id, never a populated doc.
 *
 * Every other caller reads `Salary.salarySets` UNPOPULATED, so the engine identifies a line by
 * `String(line.set)`. Hand it a populated document and that becomes the document's own string
 * form, matching no config — the engine returns ZERO priced rows and the caller silently keeps
 * whatever it already had. No error, no log, just a re-price that quietly did not happen.
 */
const engineLines = (salaryDoc) => (salaryDoc?.salarySets || []).map(l => ({
    ...(typeof l.toObject === 'function' ? l.toObject() : l),
    set: l.set?._id || l.set,
}));

export const applyRevisionToCalculation = async (calculation, params, actorId) => {
    const { waivedDates, manualAdjustmentAmount, manualAdjustmentReason, adjustments, isHold, holdReason, waiveLatePenalty, waivedLatePenaltySets, waivedLatePenaltySetIndices, manualLopDays, manualLopReason, compOffDays, compOffReason, forceFreshTDS, dryRun } = params;
    const hasManualLopOverride = manualLopDays !== undefined && manualLopDays !== null && Number.isFinite(Number(manualLopDays));

    // Prevent permanent mutation drift: reconstruct Original Unpaid Days (LOP + absents)
        // and Original Deduction. Using the broader lopDays count when present so the waiver
        // UI's day count and the payable recompute stay in sync — otherwise waiving a LOP
        // day that's not in the strict `absentDays` count produces a 0/N rate.
        let originalAbsentDays = calculation.lopDays || calculation.absentDays;
        
        // Isolate exact absent deduction by subtracting ALL other combined deductions.
        // Count ONLY real salary-set deductions (`set` truthy). Statutory rows (PF/PT/TDS)
        // are pushed into the breakdown with set:null and are added separately below via
        // statutory.totalEmployeeStatutory — including them here double-counts them. Arrear
        // deductions (no `set`) are likewise handled elsewhere.
        let structuredDeductions = 0;
        if (calculation.salarySetsBreakdown && calculation.salarySetsBreakdown.length > 0) {
            structuredDeductions = calculation.salarySetsBreakdown
                .filter(set => String(set.type).toLowerCase() === 'deduction' && set.set)
                .reduce((sum, set) => sum + (set.amount || 0), 0);
        }
        
        let originalAbsentDeduction = (calculation.deduction || 0) - (calculation.latePenaltyDeduction || 0) - structuredDeductions;

        if (calculation.waivedDeductionDates && calculation.waivedDeductionDates.length > 0) {
            const previousWaivedCount = calculation.waivedDeductionDates.reduce((sum, w) => sum + (w.waiveDays || 1), 0);
            originalAbsentDays += previousWaivedCount;
            // Guard: ignore negative historical amounts (from old bug where lwpRate went negative
            // and contaminated the store). If w.amount is negative, fall back to per-day × days.
            const previousWaivedAmount = calculation.waivedDeductionDates.reduce((sum, w) => {
                const a = Number(w.amount);
                if (!Number.isFinite(a) || a < 0) {
                    return sum + ((calculation.perDaySalary || 0) * (w.waiveDays || 1));
                }
                return sum + a;
            }, 0);
            originalAbsentDeduction += previousWaivedAmount;
        }

        // Same reconstruction, for a previously-applied Comp-Off amount — calculation.lopDays/
        // absentDays are POST-Comp-Off ONLY after a genuine interactive revise (this function
        // itself sets both lopDays and compOffApplied together, consistently, so the addback
        // correctly un-does what was subtracted). They are NOT post-Comp-Off right after a
        // fresh Calculate/Recalculate: unlike waived dates (which the engine's own §15
        // preserves INTO calcData), Comp-Off is a controller-level overlay re-applied via a
        // separate call — calcData's lopDays is raw attendance-only and has never had this
        // compOffApplied subtracted from it. forceFreshTDS (see this fn's doc comment) is
        // true ONLY on that reapplication call, so it's the correct signal to skip the
        // addback there — applying it anyway would add back an amount that was never
        // subtracted, and the very next line's re-subtraction would then cancel it right back
        // out, silently voiding Comp-Off's effect on pay while leaving the balance debited.
        if (!forceFreshTDS && (calculation.compOffApplied?.days || 0) > 0) {
            originalAbsentDays += calculation.compOffApplied.days;
            originalAbsentDeduction += (calculation.compOffApplied.amount || 0);
        }

        // Clamp to non-negative: reconstruction can dip negative in earnings-pro-rated models
        // where `deduction` is 0 and there was past corruption. Fall back to perDaySalary then.
        if (originalAbsentDeduction < 0) originalAbsentDeduction = 0;
        // When earnings are pro-rated, the absent cost lives in the REDUCED gross and the
        // double-count guard below deliberately keeps it OUT of `deduction`. So after the first
        // revise, `deduction` can no longer answer "what was one LOP day worth" — reconstructing
        // a rate from it returns a figure that shrinks on every successive revise (₹1000 → ₹143
        // → …), and with it every waiver amount recorded for the audit report. The engine's own
        // per-day figure is stable across revises, so prefer it whenever it's available.
        const _breakdownProrated = Array.isArray(calculation.salarySetsBreakdown) && calculation.salarySetsBreakdown.length > 0;
        const _reconstructedRate = (originalAbsentDays > 0 && originalAbsentDeduction > 0)
            ? (originalAbsentDeduction / originalAbsentDays)
            : 0;
        const lwpPerDayRate = (_breakdownProrated && (calculation.perDaySalary || 0) > 0)
            ? calculation.perDaySalary
            : (_reconstructedRate || calculation.perDaySalary || 0);

        // Filter out valid NEW waived dates (must be in lopDates ∪ absentDates and not already waived).
        // Self-heal: drop any historical existingWaived entries that no longer correspond
        // to a current pay-reducing date — those are stale residue from prior calc cycles
        // and would otherwise keep skewing the reconstruction. Includes LOP days because
        // those reduce pay too — older code only recognised strict "absent" days, leaving
        // LOP days unwaivable from the UI even though they cost the employee money.
        const allUnpaidStrings = [
            ...(calculation.lopDates || []).map(d => new Date(d).toISOString().split('T')[0]),
            ...(calculation.absentDates || []).map(d => new Date(d).toISOString().split('T')[0])
        ];
        const absentDatesStrings = [...new Set(allUnpaidStrings)];
        const _absentSet = new Set(absentDatesStrings);
        // Self-healed previous waivers — needed only to derive previouslyWaivedCount for presentDays delta.
        const existingWaived = (calculation.waivedDeductionDates || [])
            .filter(w => _absentSet.has(new Date(w.date).toISOString().split('T')[0]));
        const previouslyWaivedCount = existingWaived.reduce((sum, w) => sum + (w.waiveDays || 1), 0);

        // waivedDates is the COMPLETE desired waiver state (not a delta) — validate and replace entirely.
        // Sending waivedDates:[] means "no waivers", not "no change".
        const seenWaivedDates = new Set();
        const allWaivedDates = [];
        // A waiver returns pay the employee lost — it can never return MORE than that day cost.
        // A half-day absence is worth 0.5, so an incoming waiveDays:1 on one of those must be
        // capped, or the employee is credited half a day they never lost.
        const halfDayIsoSet = new Set(
            (calculation.halfDayAbsentDates || []).map(d => new Date(d).toISOString().split('T')[0])
        );
        if (!hasManualLopOverride) {
            for (const item of (waivedDates || [])) {
                const waivedDateStr = new Date(item.date).toISOString().split('T')[0];
                if (absentDatesStrings.includes(waivedDateStr) && !seenWaivedDates.has(waivedDateStr)) {
                    seenWaivedDates.add(waivedDateStr);
                    const maxWaive = halfDayIsoSet.has(waivedDateStr) ? 0.5 : 1;
                    const wDays = Math.min(Math.max(0, Number(item.waiveDays) || 1), maxWaive);
                    // Carry forward the ORIGINAL waiver's actor/timestamp when this
                    // date was already waived — the list is replaced wholesale on
                    // every revise, so re-stamping would silently reassign an older
                    // colleague's decision to whoever touched the record last.
                    const prior = existingWaived.find(w => new Date(w.date).toISOString().split('T')[0] === waivedDateStr);
                    allWaivedDates.push({
                        date: item.date,
                        reason: item.reason || "Waived by Admin",
                        amount: Math.round(Math.max(0, lwpPerDayRate * wDays) * 100) / 100,
                        waiveDays: wDays,
                        waivedBy: prior?.waivedBy || actorId || null,
                        waivedAt: prior?.waivedAt || new Date()
                    });
                }
            }
        }
        const waivedDaysCount = allWaivedDates.reduce((sum, w) => sum + (w.waiveDays || 1), 0);
        // Manual LOP override (HR-set exact day count) replaces the waiver-based reconstruction
        // entirely — it IS the final day count, not an adjustment on top of it. Clamped to the
        // month length so a fat-fingered value can't drive attendance factor negative.
        // Named "preCompOff" because Comp-Off (below) reduces it further to the real final count —
        // this intermediate value is also what gets stored back into manualLopDays, so a second
        // revise doesn't re-subtract an already-applied Comp-Off amount a second time.
        const preCompOffAbsentDays = hasManualLopOverride
            ? Math.min(Math.max(0, Number(manualLopDays)), calculation.totalDaysInMonth || 30)
            : Math.max(0, originalAbsentDays - waivedDaysCount);

        // ── Comp-Off applied against absent/LOP days ────────────────────────────
        // Complete desired state, like waivedDates — omit to preserve whatever was applied last
        // time (e.g. the Recalculate re-application path below, which doesn't know about this
        // lever), send 0 to explicitly clear it. Unlike a waiver, this is a real transaction:
        // it consumes employee.compOffBalance, validated+applied atomically so two concurrent
        // revisions can't both spend the same day.
        const compOffDaysRequested = (compOffDays !== undefined && compOffDays !== null)
            ? Math.max(0, Number(compOffDays) || 0)
            : (calculation.compOffApplied?.days || 0);
        const compOffDaysApplied = Math.min(compOffDaysRequested, preCompOffAbsentDays);
        const previousCompOffDays = calculation.compOffApplied?.days || 0;
        const compOffDelta = Math.round((compOffDaysApplied - previousCompOffDays) * 100) / 100;
        // Comp-Off is the ONE side effect in this function — it spends a real balance. A preview
        // must not, or opening the Revise modal and moving the Comp-Off field would consume days
        // the employee never actually had deducted. Everything else here mutates `calculation`
        // in memory and is harmless as long as the caller does not save.
        if (compOffDelta !== 0 && !dryRun) {
            const employeeId = calculation.employee?._id || calculation.employee;
            if (compOffDelta > 0) {
                // Atomic guard: the $gte condition and the $inc happen in one write, so two
                // concurrent revisions on different employees' overlapping balance can't both
                // pass a separately-read sufficiency check and drive the balance negative.
                const res = await Employee.updateOne(
                    { _id: employeeId, compOffBalance: { $gte: compOffDelta } },
                    { $inc: { compOffBalance: -compOffDelta } }
                );
                if (res.matchedCount === 0) {
                    const emp = await Employee.findById(employeeId).select('compOffBalance');
                    throw new Error(`Insufficient Comp-Off balance: employee has ${emp?.compOffBalance || 0} day(s), this revision needs ${compOffDelta} more.`);
                }
            } else {
                // Reducing/clearing a previously-applied amount — refund the difference.
                await Employee.updateOne({ _id: employeeId }, { $inc: { compOffBalance: -compOffDelta } });
            }
        }
        const newAbsentDays = Math.max(0, preCompOffAbsentDays - compOffDaysApplied);

        // Per-day calculation for absent days
        const currentWaivedAmount = allWaivedDates.reduce((sum, w) => sum + w.amount, 0);
        const compOffDeductionAmount = Math.round(Math.max(0, lwpPerDayRate * compOffDaysApplied) * 100) / 100;
        const newAbsentDeduction = hasManualLopOverride
            ? Math.round(Math.max(0, lwpPerDayRate * newAbsentDays) * 100) / 100
            : Math.max(0, originalAbsentDeduction - currentWaivedAmount - compOffDeductionAmount);
        
        // Total deduction = new absent deduction + late penalty (partial set waivable) + loan deduction
        // Self-heal: if latePenaltyOccurrences was corrupted by the old engine bug (decremented on re-calc),
        // use latePenaltySets.length as the true count — it's always the original full count.
        const totalOccurrences = Math.max(
            calculation.latePenaltyOccurrences || 0,
            (calculation.latePenaltySets || []).length
        );
        // Use latePenaltySets (immutable, set by the calc engine) to get the original per-set amount.
        // calculation.latePenaltyDeduction is mutable (overwritten to 0 after a full waive) so
        // dividing by totalOccurrences would give 0, making un-waive a no-op.
        const originalPenaltyTotal = (calculation.latePenaltySets || []).reduce((sum, s) => sum + Math.abs(Number(s.amount) || 0), 0)
            || (calculation.latePenaltyDeduction || 0);
        const perOccurrenceAmount = totalOccurrences > 0 ? (originalPenaltyTotal / totalOccurrences) : 0;

        // WHICH sets are waived, not just how many. A bare count can only mean "the first N",
        // and in Grace-Bands mode every set carries its own amount (salaryEngine builds one set
        // per late day, priced by that day's band) — so waiving the 3rd set at the AVERAGE rate
        // refunded the wrong money. Indices are authoritative when the caller sends them;
        // otherwise the historical count semantics are preserved verbatim for legacy callers.
        const clampIdx = (arr) => new Set(
            (arr || []).map(Number).filter(i => Number.isInteger(i) && i >= 0 && i < totalOccurrences)
        );
        const rawPriorIdx = Array.isArray(calculation.waivedLatePenaltySetIndices) ? calculation.waivedLatePenaltySetIndices : [];
        const priorIdx = clampIdx(rawPriorIdx);
        // Does this record remember WHICH sets were waived at all? Records written before indices
        // existed carry only a count, and for those "the first N" is the only available reading.
        const hasPriorIdentity = rawPriorIdx.length > 0;
        // First-N fallback, but reuse the stored identity when it already explains that count —
        // a count-only re-send (e.g. Bulk LOP, recalculate) must not silently re-point an
        // existing waiver at sets 1..N.
        const firstN = (n) => (priorIdx.size === n ? priorIdx : clampIdx(Array.from({ length: n }, (_, i) => i)));
        let waivedIdxSet;
        if (Array.isArray(waivedLatePenaltySetIndices)) {
            waivedIdxSet = clampIdx(waivedLatePenaltySetIndices);
        } else if (waivedLatePenaltySets != null) {
            waivedIdxSet = firstN(Math.min(Math.max(0, waivedLatePenaltySets), totalOccurrences));
        } else if (waiveLatePenalty) {
            waivedIdxSet = clampIdx(Array.from({ length: totalOccurrences }, (_, i) => i));
        } else if (hasPriorIdentity) {
            // Nothing asked for here — preserve exactly what survives clamping. When a
            // recalculate emits FEWER sets than the waiver referenced (fewer late days this
            // run), the stale count must not resurrect the waiver onto sets 1..N: those are
            // sets nobody chose, and forgiving them hands out money HR never approved.
            waivedIdxSet = priorIdx;
        } else {
            waivedIdxSet = firstN(Math.min(Math.max(0, calculation.waivedLatePenaltySets || 0), totalOccurrences));
        }
        const setsToWaive = waivedIdxSet.size;

        // Charge the sets that REMAIN, at their own stored amounts. Legacy rows whose sets
        // carry no amount fall back to the flat average — which is exact for them anyway,
        // since Simple-mode sets are all worth the same.
        const setAmounts = (calculation.latePenaltySets || []).map(s => Math.abs(Number(s.amount) || 0));
        const hasPerSetAmounts = setAmounts.length === totalOccurrences && setAmounts.some(a => a > 0);
        const effectiveLatePenalty = hasPerSetAmounts
            ? setAmounts.reduce((sum, amt, i) => sum + (waivedIdxSet.has(i) ? 0 : amt), 0)
            : Math.max(0, totalOccurrences - setsToWaive) * perOccurrenceAmount;
        // lwpDeduction = LWP only (preserves semantic of calculation.deduction field — no statutory, no loan)
        const lwpDeduction = newAbsentDeduction + effectiveLatePenalty;
        // DOUBLE-COUNT GUARD: when a salarySetsBreakdown exists the gross is re-pro-rated below
        // (recomputedGross) by the new attendance factor, so the unpaid LOP/absent days are ALREADY
        // baked into the reduced earnings. Subtracting newAbsentDeduction from net again would charge
        // the same days twice (the exact issue the finalPayableSalary clamp note flags). So the absent
        // LWP amount is excluded from the net-pay deduction whenever earnings are pro-rated; it lives on
        // as a DISPLAY-only value. Late penalty is a separate charge (not in proration) and always applies.
        const _grossIsProrated = Array.isArray(calculation.salarySetsBreakdown) && calculation.salarySetsBreakdown.length > 0;
        const absentDeductionForNet = _grossIsProrated ? 0 : newAbsentDeduction;
        // totalDeduction = full deduction for net pay and totalDeductions display
        // structuredDeductions (PF, PT from salary sets) must be included — they are separate from LWP.
        // `let` — the statutory re-run below re-prices PF/ESI/PT against the revised earnings
        // and folds the delta back in before finalPayableSalary is derived.
        let totalDeduction = absentDeductionForNet + effectiveLatePenalty + structuredDeductions + (calculation.loanDeduction || 0) + (calculation.statutory?.totalEmployeeStatutory || 0);

        // Recalculate Final Pay
        // Gross components: Base Earning Calculation uses original Gross components
        const totalGross = calculation.grossSalary || (calculation.netPay + (calculation.incentiveAmount || 0));
        const adjustedManualAmount = typeof manualAdjustmentAmount === 'number' ? manualAdjustmentAmount : (calculation.manualAdjustmentAmount || 0);
        
        // Calculate Structured Adjustments total
        const effectiveAdjustments = Array.isArray(adjustments) ? adjustments : (calculation.adjustments || []);
        let structuredAdjustmentTotal = 0;
        for (const adj of effectiveAdjustments) {
            if (adj.type === 'Earning') structuredAdjustmentTotal += Number(adj.amount || 0);
            else if (adj.type === 'Deduction') structuredAdjustmentTotal -= Number(adj.amount || 0);
        }

        const newFinalPayable = totalGross + (calculation.overtimePay || 0) + (calculation.weeklyOffWorkingPay || 0) + (calculation.holidayWorkingPay || 0) - totalDeduction + adjustedManualAmount + structuredAdjustmentTotal;

        // Update breakdown based on new attendance factor
        const totalDaysInMonth = calculation.totalDaysInMonth || 30;
        const newAttendanceFactor = (totalDaysInMonth - newAbsentDays) / totalDaysInMonth;

        // Fetch employee salary for healing missing metadata if needed
        // employee may be a populated document here (recalculate-preservation call sites pass one) —
        // resolve to a plain id explicitly rather than relying on Mongoose's implicit query cast.
        const employeeSalary = await Salary.findOne({ employee: calculation.employee?._id || calculation.employee })
            .populate({
                path: 'salarySets.set',
                model: 'SalarySet'
            });

        let recomputedGross = null;
        // Priced at attendance factor 1 on the preview path only — see the engine block below.
        let fullMonthGross = null;
        if (calculation.salarySetsBreakdown && calculation.salarySetsBreakdown.length > 0) {
            // Heal metadata and compute new flat base first (Flat items drive Percentage items)
            const healedBreakdown = calculation.salarySetsBreakdown.map(item => {
                const masterItem = employeeSalary?.salarySets?.find(s => String(s.set?._id || s.set) === String(item.set));
                if (!item.type && masterItem?.set?.type) item.type = masterItem.set.type;
                if (!item.calcType && masterItem?.set?.calcType) item.calcType = masterItem.set.calcType;
                if (!item.masterValue && masterItem) item.masterValue = (masterItem.value || masterItem.amount);
                return item;
            });

            // ── Re-price through THE ENGINE, never by hand ───────────────────────────
            //
            // This used to re-derive each component here:
            //
            //     flatBase = sum of non-Percentage Earning rows x factor
            //     Percentage row .amount = flatBase x masterValue / 100
            //
            // on the stated assumption that "masterValue is the percentage number (e.g. 40 for
            // HRA at 40%)". That assumption fails in three separate ways, and a live August
            // payslip hit all three at once — a ₹45,000 employee was re-prorated to ₹48,44,640:
            //
            //   1. `valueIsAmount` — a Percentage line REPAIRED from legacy data carries RUPEES
            //      in masterValue, not a rate. ₹23,437 was read as 23,437%.
            //   2. `baseType: 'TotalSalary'` — Basic is a percentage of the entered Total Salary,
            //      not of the flat earnings. The base was wrong even for a genuine rate.
            //   3. Arrear rows have no `calcType`, so `!== 'Percentage'` swept them INTO the
            //      flat base a percentage was then taken of.
            //
            // Every one of those is already handled correctly by `calculateSalaryStructure`,
            // which is the only thing that should ever turn a structure into rupees. Same rule
            // the statutory layer follows (Docs/STATUTORY_COMPLIANCE_PLAN.md §0): extend the
            // engine, never re-implement it beside it.
            //
            // Rows with no `set` — arrears, and the statutory rows rebuilt further down — are
            // left exactly as they are; the engine has nothing to say about them.
            const _masters = (employeeSalary?.salarySets || [])
                .map(l => l.set)
                .filter(s => s && s.calcType);   // a populated master, not a bare ObjectId
            const _repriced = _masters.length
                ? calculateSalaryStructure(
                    engineLines(employeeSalary),
                    _masters,
                    {
                        attendanceFactor: newAttendanceFactor,
                        incentiveAmount: 0,
                        totalSalary: employeeSalary.totalSalary,
                    },
                )
                : null;
            const _repricedBySet = new Map(
                (_repriced?.usedSets || []).map(u => [String(u.set?._id || u.set), Number(u.amount) || 0]),
            );

            calculation.salarySetsBreakdown = healedBreakdown.map(item => {
                if (!item.set) return item;                       // arrear / statutory row
                const fresh = _repricedBySet.get(String(item.set));
                if (fresh === undefined) return item;             // component no longer on the structure
                item.amount = fresh;
                return item;
            });
            // Sum all Earning items AFTER pro-ration to get the true new gross. This is the
            // fix for the "revise does nothing" bug — previously we computed newFinalPayable
            // off the stale calculation.grossSalary which was never updated even as the
            // underlying earnings breakdown shifted with the new attendance factor.
            recomputedGross = calculation.salarySetsBreakdown
                .filter(s => String(s.type).toLowerCase() === 'earning')
                .reduce((sum, s) => sum + (Number(s.amount) || 0), 0);

            // ── Full-month gross, for the preview's "Earnings (before LOP)" line ──────
            // The Revise modal shows un-prorated earnings with the LOP cost broken out below
            // it. That figure is component PRICING, so it is priced HERE by the same engine
            // at factor 1 — never re-derived in the browser, which is the copy this whole
            // consolidation retires. Only on the preview path: the write path never displays
            // it and should not pay for a second engine run.
            // Rows with no `set` (arrears, statutory) are carried at face value exactly as the
            // pro-rated mapping above carries them — an arrear is a fixed catch-up amount, not
            // a wage that scales with attendance.
            if (dryRun && _masters.length) {
                const _fullBySet = new Map(
                    (calculateSalaryStructure(
                        engineLines(employeeSalary),
                        _masters,
                        { attendanceFactor: 1, incentiveAmount: 0, totalSalary: employeeSalary.totalSalary },
                    )?.usedSets || []).map(u => [String(u.set?._id || u.set), Number(u.amount) || 0]),
                );
                fullMonthGross = calculation.salarySetsBreakdown
                    .filter(s => String(s.type).toLowerCase() === 'earning')
                    .reduce((sum, s) => {
                        const full = s.set ? _fullBySet.get(String(s.set)) : undefined;
                        return sum + (full === undefined ? (Number(s.amount) || 0) : full);
                    }, 0);
            }

            // ── Statutory re-run against the revised earnings ──────────────────
            // The earnings above just moved to a new attendance factor, so PF/ESI/PT must
            // move with them. Without this the statutory block stays frozen at whatever
            // factor the original Calculate ran on: a month first calculated with 0 present
            // days (factor 5/31 → gross ~₹11k) kept deducting ESI on that ₹11k base even
            // after the revise restored full pay — and ₹11k is under the ₹21k ceiling while
            // the employee's actual wage of ₹68k is well past it.
            totalDeduction += await recomputeStatutoryForRevision(calculation, recomputedGross, newAttendanceFactor, { forceFreshTDS: !!forceFreshTDS });
        }

        // Use the recomputed gross when available; fall back to stale value for calcs
        // that don't have a salarySetsBreakdown (legacy records / deduction-based model).
        const effectiveGross = recomputedGross != null ? recomputedGross : totalGross;
        // incentiveAmount is a flat taxable add-on tracked separately from salarySetsBreakdown
        // (see Incentive.model.js) — recomputedGross above never contains it, so it must be
        // added back explicitly here, the same way the original Calculate engine folds it into
        // calculatedGrossEarning (salaryEngine.js). Without this, a Revise after a fresh
        // incentive import silently drops the incentive from Net Pay even though it still shows
        // up in calculation.incentiveBreakdown.
        const recomputedFinalPayable = effectiveGross
            + (calculation.incentiveAmount || 0)
            + (calculation.overtimePay || 0)
            + (calculation.weeklyOffWorkingPay || 0)
            + (calculation.holidayWorkingPay || 0)
            - totalDeduction
            + adjustedManualAmount
            + structuredAdjustmentTotal;

        if (waivedDates) calculation.waivedDeductionDates = allWaivedDates;
        // Store structuredDeductions + LWP + latePenalty in deduction to match calcEngine format.
        // This ensures subsequent revise reconstructions subtract structuredDeductions correctly.
        // Mirror the net-pay treatment: when the gross is pro-rated the absent LWP lives in the reduced
        // earnings, so it must NOT also surface in the deduction field (which feeds the Total Deductions
        // display and the next revise's originalAbsentDeduction reconstruction).
        calculation.deduction = Math.round((structuredDeductions + absentDeductionForNet + effectiveLatePenalty) * 100) / 100;
        calculation.grossSalary = Math.round(effectiveGross * 100) / 100;
        // Clamp to non-negative — matches the salary engine's own guard (salaryEngine.js's
        // finalPayableSalary is Math.max(0, ...)). A near/full-month LOP (far easier to reach
        // now via a single manual-override number than by checking dates one by one) can drive
        // this negative: gross is already pro-rated to ~0 at that factor, and totalDeduction adds
        // the LWP amount for those same non-worked days on top, double-subtracting them.
        calculation.finalPayableSalary = Math.max(0, Math.round(recomputedFinalPayable * 100) / 100);

        calculation.totalEarnings = Math.round((effectiveGross + (calculation.incentiveAmount || 0) + (calculation.overtimePay || 0) + (calculation.weeklyOffWorkingPay || 0) + (calculation.holidayWorkingPay || 0) + adjustedManualAmount + structuredAdjustmentTotal) * 100) / 100;
        calculation.totalDeductions = Math.round(totalDeduction * 100) / 100;

        // presentDays MUST reflect ACTUAL attendance only — never fold waived days in. The old
        // formula added waivedDaysCount, so waiving 25 absents made "Present" show 30 for a
        // 5-present-day month (and it fluctuated 5→25→30 across Calculate/Revise). Derive the
        // true present count from the stored attendanceDetails weights (Present=1, Half Day=0.5);
        // waived days remain tracked separately in waivedDeductionDates.
        const _actualPresent = Array.isArray(calculation.attendanceDetails)
            ? calculation.attendanceDetails.reduce((s, r) => s + (Number(r.weight) || 0), 0)
            : null;
        calculation.presentDays = _actualPresent != null
            ? Math.round(_actualPresent * 100) / 100
            : Math.max(0, (calculation.presentDays || 0) - previouslyWaivedCount);
        calculation.absentDays = newAbsentDays;
        calculation.manualAdjustmentAmount = Math.round(adjustedManualAmount * 100) / 100;
        calculation.manualAdjustmentReason = manualAdjustmentReason || '';

        if (hasManualLopOverride) {
            // Manual override IS the final LOP day count — lopDates (specific calendar days)
            // no longer map 1:1 to it, so it's left untouched as historical reference only.
            calculation.lopDays = newAbsentDays;
            // Stores preCompOffAbsentDays (what HR actually typed as the override), NOT
            // newAbsentDays (post-Comp-Off) — re-opening Revise must read back the override
            // HR set, not that figure already netted of Comp-Off, or the next save would
            // subtract the same Comp-Off days a second time.
            calculation.manualLopDays = preCompOffAbsentDays;
            calculation.manualLopReason = manualLopReason || '';
            calculation.manualLopSetBy = actorId || null;
            calculation.manualLopSetAt = new Date();
        } else if (calculation.lopDates) {
            // Update lopDays/lopDates based on the current (replace-based) waiver set.
            // Always re-sync — even allWaivedDates:[] must clear previous lopDate removals from this call.
            const allWaivedIsoSet = new Set(allWaivedDates.map(w => new Date(w.date).toISOString().split('T')[0]));
            calculation.lopDates = (calculation.lopDates || []).filter(d => !allWaivedIsoSet.has(new Date(d).toISOString().split('T')[0]));
            // lopDays MUST be the weighted figure the pay math actually ran on, not the number of
            // remaining lopDates. A half-day absence counts 0.5, and a half-waived full day leaves
            // 0.5 — a plain date count silently rounds both to whole days. Worse, the next revise
            // reads this field as its baseline, so the error compounded: waive one date, save,
            // waive another, and the second save re-prorated the gross off a corrupted day count.
            calculation.lopDays = newAbsentDays;
        }

        // Update new revision fields
        calculation.isRevised = true;
        calculation.adjustments = effectiveAdjustments;
        if (isHold !== undefined) calculation.isHold = isHold;
        if (holdReason !== undefined) calculation.holdReason = holdReason;
        calculation.waivedLatePenaltySets = setsToWaive;
        calculation.waivedLatePenaltySetIndices = [...waivedIdxSet].sort((a, b) => a - b);
        calculation.waivedLatePenalty = setsToWaive >= totalOccurrences && totalOccurrences > 0;
        // FIX: Update latePenaltyDeduction to reflect waiver — otherwise payslip shows un-waived amount
        calculation.latePenaltyDeduction = Math.round(effectiveLatePenalty * 100) / 100;

        calculation.compOffApplied = {
            days: compOffDaysApplied,
            amount: compOffDeductionAmount,
            reason: compOffReason !== undefined ? (compOffReason || '') : (calculation.compOffApplied?.reason || ''),
            appliedBy: compOffDelta !== 0 ? (actorId || null) : (calculation.compOffApplied?.appliedBy || null),
            appliedAt: compOffDelta !== 0 ? new Date() : (calculation.compOffApplied?.appliedAt || null),
        };

    return {
        adjustedManualAmount, structuredAdjustmentTotal, recomputedFinalPayable, hasManualLopOverride,
        newAbsentDays, compOffDaysApplied,
        // Display-only figures the Revise preview renders as its own lines. Returned rather
        // than recomputed by the caller for the reason this whole endpoint exists: every one
        // of them is a number the engine already knows, and a second opinion about it drifts.
        fullMonthGross, structuredDeductions, newAbsentDeduction, grossIsProrated: _grossIsProrated,
    };
};

// POST /api/v1/salary-calculation/revise
/**
 * POST /api/v1/salary-calculation/revise/preview — what a revision WOULD produce, saved nowhere.
 *
 * The Revise modal used to compute its own preview in the browser: it re-implemented proration,
 * the flat/percentage split and the rounding rule, and had to be corrected every time the engine
 * changed. Within one afternoon it disagreed with the payslip behind it twice — once by ₹379.87
 * (it pro-rated an arrear, which the engine adds AFTER proration) and once by ₹1.22 (the engine
 * began rounding each component to whole rupees and the copy still carried paise).
 *
 * So the preview is computed HERE, by the same `applyRevisionToCalculation` that the real save
 * runs, with `dryRun: true` so its only side effect — spending Comp-Off balance — is skipped and
 * `calculation.save()` is never called. The figures the modal shows are, by construction, the
 * figures Confirm will write. Same rule the Salary Revision roster already follows.
 */
export const HandlePreviewRevisedSalary = async (req, res) => {
    try {
        const { calculationID } = req.body;
        if (!calculationID) {
            return res.status(400).json({ success: false, message: "calculationID is required" });
        }
        const calculation = await SalaryCalculation.findById(calculationID);
        if (!calculation) {
            return res.status(404).json({ success: false, message: "Salary Calculation not found" });
        }

        // Same org gate as /revise. The preview returns this employee's full pay breakdown, so
        // it has to be scoped exactly as tightly as the write it is previewing.
        const accessErr = await assertCalcOrgAccess(calculation, req);
        if (accessErr) {
            return res.status(403).json({
                success: false,
                message: "You are not authorized to revise this salary calculation"
            });
        }

        const {
            fullMonthGross, structuredDeductions, newAbsentDeduction, structuredAdjustmentTotal, adjustedManualAmount,
            grossIsProrated,
        } = await applyRevisionToCalculation(calculation, { ...req.body, dryRun: true }, req.EMid || req.HRid || req.AdminId);

        // Deliberately NOT saved. Mongoose gives us the mutated in-memory document; returning the
        // figures off it and letting it go out of scope is the whole mechanism.
        return res.status(200).json({
            success: true,
            message: "Preview computed",
            data: {
                grossSalary: calculation.grossSalary,
                totalEarnings: calculation.totalEarnings,
                totalDeductions: calculation.totalDeductions,
                finalPayableSalary: calculation.finalPayableSalary,
                deduction: calculation.deduction,
                lopDays: calculation.lopDays,
                absentDays: calculation.absentDays,
                componentProrationFactor: calculation.componentProrationFactor,
                salarySetsBreakdown: calculation.salarySetsBreakdown,
                statutory: calculation.statutory,
                compOffApplied: calculation.compOffApplied,
                latePenaltyDeduction: calculation.latePenaltyDeduction,
                incentiveAmount: calculation.incentiveAmount,
                overtimePay: calculation.overtimePay,
                weeklyOffWorkingPay: calculation.weeklyOffWorkingPay,
                holidayWorkingPay: calculation.holidayWorkingPay,
                loanDeduction: calculation.loanDeduction || 0,
                // ── Display lines the modal used to price for itself ──────────────────
                // `grossSalary` above is already pro-rated; the modal shows the full month
                // with the LOP cost broken out beneath it, so both figures ship from here.
                // fullMonthGross is null for legacy records with no salarySetsBreakdown —
                // nothing was pro-rated there, so the gross IS the full month.
                fullGross: fullMonthGross != null
                    ? Math.round(fullMonthGross * 100) / 100
                    : calculation.grossSalary,
                // What these LOP days actually cost: taken out of the earnings when they are
                // pro-rated, charged as a deduction when they are not. `grossIsProrated` is the
                // engine's own flag (a breakdown exists), the same one its double-count guard
                // reads — not "did we manage to price a full month", which is a narrower thing.
                lopPayLost: fullMonthGross != null
                    ? Math.max(0, Math.round((fullMonthGross - calculation.grossSalary) * 100) / 100)
                    : (grossIsProrated ? 0 : Math.round((newAbsentDeduction || 0) * 100) / 100),
                grossIsProrated,
                salarySetDeductions: Math.round((structuredDeductions || 0) * 100) / 100,
                manualAdjustmentAmount: adjustedManualAmount || 0,
                structuredAdjustmentTotal: structuredAdjustmentTotal || 0,
            },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message || "Preview failed" });
    }
};

export const HandleReviseSalary = async (req, res) => {
    try {
        const { calculationID, waivedDates } = req.body;

        if (!calculationID || (waivedDates && !Array.isArray(waivedDates))) {
            return res.status(400).json({
                success: false,
                message: "calculationID and waivedDates array are required"
            });
        }

        const calculation = await SalaryCalculation.findById(calculationID);

        if (!calculation) {
            return res.status(404).json({
                success: false,
                message: "Salary Calculation not found"
            });
        }

        if (calculation.isLocked) {
            return res.status(403).json({
                success: false,
                message: "This salary is locked and cannot be revised. Raise an arrear instead."
            });
        }

        const accessErr = await assertCalcOrgAccess(calculation, req);
        if (accessErr) {
            return res.status(403).json({
                success: false,
                message: "You are not authorized to revise this salary calculation"
            });
        }

        const actor = resolveActor(req);
        // Pre-mutation snapshot — applyRevisionToCalculation overwrites lopDays and
        // replaces waivedDeductionDates in place, so the "before" figures the audit
        // event diffs against only exist until the next line runs.
        const auditBefore = snapshotForAudit(calculation);
        // resolveActor() only resolves Admin/HR — VerifyHRorAdminToken also grants access to
        // elevated Employees (e.g. Accounts Executive, see PORTAL RBAC), whose id lands in
        // req.EMid. Fall back to it so manualLopSetBy still records the true actor.
        const { adjustedManualAmount, structuredAdjustmentTotal, recomputedFinalPayable, hasManualLopOverride, newAbsentDays } =
            await applyRevisionToCalculation(calculation, req.body, actor.id || req.EMid);

        await calculation.save();

        // QuickLopPopover/QuickAdjustmentPopover hit this same endpoint with only their one
        // field set — distinguish them so the report can separate a one-off inline correction
        // from a full Revise-modal decision. Fire-and-forget; never blocks the response.
        const onlyManualLop = req.body.manualLopDays !== undefined && req.body.waivedDates === undefined
            && req.body.adjustments === undefined && req.body.manualAdjustmentAmount === undefined;
        const onlyManualAdjustment = req.body.manualAdjustmentAmount !== undefined && req.body.waivedDates === undefined
            && req.body.adjustments === undefined && req.body.manualLopDays === undefined;
        const auditSource = onlyManualLop ? "QUICK_LOP" : onlyManualAdjustment ? "QUICK_ADJUSTMENT" : "REVISE";
        recordWaiverAudit(req, calculation, auditBefore, { source: auditSource, params: req.body });

        // Populating for immediate UI update
        await calculation.populate('employee', 'firstname lastname empCode email department designation compOffBalance');

        // LOGGING
        logAction(req, "UPDATE", "Salary", calculation._id, "SalaryCalculation", null, calculation.toObject(), `Salary Revised for ${calculation.employee.firstname} (Adjustment: ${adjustedManualAmount + structuredAdjustmentTotal}, Hold: ${calculation.isHold}${hasManualLopOverride ? `, Manual LOP: ${newAbsentDays}d` : ''})`);
        logSalaryAction(
            req, "UPDATE", "Salary", calculation._id, "SalaryCalculation",
            null, calculation.toObject(),
            `Salary Revised for ${calculation.employee.firstname} (Adjustment: ${adjustedManualAmount + structuredAdjustmentTotal}, Hold: ${calculation.isHold}${hasManualLopOverride ? `, Manual LOP: ${newAbsentDays}d` : ''})`,
            {},
            {
                employeeID:      calculation.employee._id ?? calculation.employee,
                eventType:       "SALARY_REVISED",
                source:          "Calculation",
                sourceRef:       calculation._id,
                sourceModel:     "SalaryCalculation",
                newNetPay:       recomputedFinalPayable ?? null,
                incrementAmount: adjustedManualAmount + structuredAdjustmentTotal,
                effectiveMonth:  calculation.month,
                effectiveYear:   calculation.year,
            }
        );

        return res.status(200).json({
            success: true,
            message: "Salary revised successfully",
            data: calculation
        });

    } catch (error) {
        // console.error("Error revising salary:", error);
        return res.status(500).json({
            success: false,
            message: error.message
        });
    }
};

// POST /api/v1/salary-calculation/bulk-lop
// Body: { rows: [{ calculationID, lopDays, reason? }] }
// Sets an HR-override LOP day count (replacing the attendance-computed value) across many
// already-calculated employees in one shot. Each row is fully independent — one bad/locked
// row doesn't block the rest. Locked calculations are skipped (raise an arrear instead).
export const HandleBulkSetManualLop = async (req, res) => {
    try {
        const { rows } = req.body;
        if (!Array.isArray(rows) || rows.length === 0) {
            return res.status(400).json({ success: false, message: "rows array is required" });
        }

        const actor = resolveActor(req);
        let updated = 0, skipped = 0, failed = 0;
        const perRow = [];

        for (const row of rows) {
            const { calculationID, lopDays, reason } = row || {};
            try {
                if (!calculationID || !Number.isFinite(Number(lopDays)) || Number(lopDays) < 0) {
                    failed++;
                    perRow.push({ calculationID, status: 'failed', reason: 'Invalid calculationID or lopDays' });
                    continue;
                }

                const calculation = await SalaryCalculation.findById(calculationID);
                if (!calculation) {
                    failed++;
                    perRow.push({ calculationID, status: 'failed', reason: 'Calculation not found' });
                    continue;
                }
                if (calculation.isLocked) {
                    skipped++;
                    perRow.push({ calculationID, status: 'skipped', reason: 'Locked — raise an arrear instead' });
                    continue;
                }
                const accessErr = await assertCalcOrgAccess(calculation, req);
                if (accessErr) {
                    failed++;
                    perRow.push({ calculationID, status: 'failed', reason: accessErr });
                    continue;
                }

                const auditBefore = snapshotForAudit(calculation);
                const revisionParams = { manualLopDays: Number(lopDays), manualLopReason: reason || 'Bulk LOP entry' };
                await applyRevisionToCalculation(calculation, revisionParams, actor.id || req.EMid);
                await calculation.save();

                recordWaiverAudit(req, calculation, auditBefore, { source: "BULK_LOP", params: revisionParams });
                logAction(req, "UPDATE", "Salary", calculation._id, "SalaryCalculation", null, calculation.toObject(), `Bulk LOP set to ${lopDays}d for calculation ${calculation._id}`);
                updated++;
                perRow.push({ calculationID, status: 'updated' });
            } catch (rowErr) {
                failed++;
                perRow.push({ calculationID, status: 'failed', reason: rowErr.message });
            }
        }

        return res.status(200).json({
            success: true,
            message: `Bulk LOP applied: ${updated} updated, ${skipped} skipped, ${failed} failed`,
            data: { updated, skipped, failed, perRow }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// POST /bulk-adjustment — apply the same categorized adjustment (Arrears/Bonus/Recovery/etc.)
// across many employees at once, e.g. a company-wide festival bonus. Structural twin of
// HandleBulkSetManualLop above: same guards, same audit calls, same per-row all-or-nothing-per-row
// reporting — only the revision payload differs. APPENDS one adjustment row per calculation
// (does not replace existing adjustments), matching how the single-employee Revise modal's
// adjustments list already behaves.
export const HandleBulkApplyAdjustment = async (req, res) => {
    try {
        const { rows } = req.body;
        if (!Array.isArray(rows) || rows.length === 0) {
            return res.status(400).json({ success: false, message: "rows array is required" });
        }

        const actor = resolveActor(req);
        let updated = 0, skipped = 0, failed = 0;
        const perRow = [];

        for (const row of rows) {
            const { calculationID, amount, category, type, reason } = row || {};
            try {
                const n = Number(amount);
                if (!calculationID || !Number.isFinite(n) || n <= 0 || !['Earning', 'Deduction'].includes(type)) {
                    failed++;
                    perRow.push({ calculationID, status: 'failed', reason: 'Invalid calculationID, amount, or type' });
                    continue;
                }

                const calculation = await SalaryCalculation.findById(calculationID);
                if (!calculation) {
                    failed++;
                    perRow.push({ calculationID, status: 'failed', reason: 'Calculation not found' });
                    continue;
                }
                if (calculation.isLocked) {
                    skipped++;
                    perRow.push({ calculationID, status: 'skipped', reason: 'Locked — raise an arrear instead' });
                    continue;
                }
                const accessErr = await assertCalcOrgAccess(calculation, req);
                if (accessErr) {
                    failed++;
                    perRow.push({ calculationID, status: 'failed', reason: accessErr });
                    continue;
                }

                const auditBefore = snapshotForAudit(calculation);
                const nextAdjustments = [
                    ...(calculation.adjustments || []),
                    { category: category || 'Other', amount: n, type, reason: reason || 'Bulk adjustment entry' },
                ];
                const revisionParams = { adjustments: nextAdjustments };
                await applyRevisionToCalculation(calculation, revisionParams, actor.id || req.EMid);
                await calculation.save();

                recordWaiverAudit(req, calculation, auditBefore, { source: "BULK_ADJUSTMENT", params: revisionParams });
                logAction(req, "UPDATE", "Salary", calculation._id, "SalaryCalculation", null, calculation.toObject(), `Bulk ${type} of ${n} (${category}) applied for calculation ${calculation._id}`);
                updated++;
                perRow.push({ calculationID, status: 'updated' });
            } catch (rowErr) {
                failed++;
                perRow.push({ calculationID, status: 'failed', reason: rowErr.message });
            }
        }

        return res.status(200).json({
            success: true,
            message: `Bulk adjustment applied: ${updated} updated, ${skipped} skipped, ${failed} failed`,
            data: { updated, skipped, failed, perRow }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// Background worker for POST /bulk-revise. Each row is fully independent — a locked or
// out-of-scope row is recorded and the batch carries on. Runs AFTER the HTTP response,
// so nothing here may throw into a request.
const processBulkReviseJob = async (jobId, rows, triggeredByReq) => {
    const actor = resolveActor(triggeredByReq);
    const actorId = actor.id || triggeredByReq.EMid;
    let updated = 0, skipped = 0, failed = 0;
    const errors = [];

    // errors[] doubles as the per-row outcome list the progress panel shows, so skipped
    // rows land here too — "locked, raise an arrear" is an answer HR needs, not noise.
    const note = (calc, employeeName, reason) => errors.push({
        employeeID: calc?.employee?._id || calc?.employee || undefined,
        employeeName: employeeName || 'Unknown',
        reason,
    });

    for (let i = 0; i < rows.length; i++) {
        const { calculationID, lopDays, lopReason, waivePenalty, penaltySetIndices } = rows[i] || {};
        let name = '';
        try {
            const calculation = await SalaryCalculation.findById(calculationID)
                .populate('employee', 'firstname lastname empCode');
            if (!calculation) {
                failed++; note(null, `Calculation ${calculationID}`, 'Calculation not found');
                continue;
            }
            name = `${calculation.employee?.firstname || ''} ${calculation.employee?.lastname || ''}`.trim()
                || String(calculation.employee?.empCode || calculationID);

            if (calculation.isLocked) {
                skipped++; note(calculation, name, 'Locked — raise an arrear instead');
                continue;
            }
            const accessErr = await assertCalcOrgAccess(calculation, triggeredByReq);
            if (accessErr) {
                failed++; note(calculation, name, 'Not authorized for this employee’s organization');
                continue;
            }

            // Build only the params this row actually asked for. An omitted key means
            // "leave it alone" — applyRevisionToCalculation preserves the stored value.
            const revisionParams = {};
            const hasLop = lopDays !== undefined && lopDays !== null && Number.isFinite(Number(lopDays)) && Number(lopDays) >= 0;
            if (hasLop) {
                revisionParams.manualLopDays = Number(lopDays);
                revisionParams.manualLopReason = lopReason || 'Bulk Revise Salary';
            }
            // Penalty waiver, always expressed as set INDICES — Grace-Bands sets are priced
            // individually, so "waive 2 of 6" is ambiguous about money until it says which 2.
            // applyRevisionToCalculation clamps out-of-range indices against the live set count.
            if (Array.isArray(penaltySetIndices)) {
                revisionParams.waivedLatePenaltySetIndices = penaltySetIndices;
            } else if (waivePenalty !== undefined && waivePenalty !== null) {
                // Convenience all-or-nothing form (kept for API callers that don't enumerate).
                const totalOcc = Math.max(
                    calculation.latePenaltyOccurrences || 0,
                    (calculation.latePenaltySets || []).length
                );
                revisionParams.waivedLatePenaltySetIndices = waivePenalty
                    ? Array.from({ length: totalOcc }, (_, idx) => idx)
                    : [];
            }
            if (Object.keys(revisionParams).length === 0) {
                skipped++; note(calculation, name, 'Nothing to apply — no LOP or penalty change on this row');
                continue;
            }

            const auditBefore = snapshotForAudit(calculation);
            await applyRevisionToCalculation(calculation, revisionParams, actorId);
            await calculation.save();

            recordWaiverAudit(triggeredByReq, calculation, auditBefore, { source: "BULK_REVISE", params: revisionParams });
            logAction(
                triggeredByReq, "UPDATE", "Salary", calculation._id, "SalaryCalculation", null, calculation.toObject(),
                `Bulk Revise for ${name} (${hasLop ? `LOP: ${Number(lopDays)}d` : 'LOP unchanged'}${
                    revisionParams.waivedLatePenaltySetIndices
                        ? `, Late penalty sets waived: ${revisionParams.waivedLatePenaltySetIndices.length}`
                        : ''})`
            );
            updated++;
        } catch (rowErr) {
            failed++;
            console.error(`[BULK-REVISE][${jobId}] Row ${calculationID} failed:`, rowErr.message);
            errors.push({ employeeName: name || `Calculation ${calculationID}`, reason: rowErr.message });
        }

        // Periodic flush so the progress bar moves during long batches.
        if ((i + 1) % 5 === 0) {
            await SalaryJob.findByIdAndUpdate(jobId, {
                processed: updated, skipped, failed, errors: errors.slice(0, 200)
            }).catch(() => { });
        }
    }

    const status = failed === 0 ? 'Completed' : (updated > 0 ? 'PartialSuccess' : 'Failed');
    await SalaryJob.findByIdAndUpdate(jobId, {
        status, processed: updated, skipped, failed, errors: errors.slice(0, 200), completedAt: new Date()
    }).catch(() => { });
    console.log(`[BULK-REVISE][${jobId}] Done. Updated: ${updated}, Skipped: ${skipped}, Failed: ${failed}`);
};

// POST /api/v1/salary-calculation/bulk-revise
// Body: { month, year, rows: [{ calculationID, lopDays?, lopReason?, penaltySetIndices?, waivePenalty? }] }
//   penaltySetIndices — the COMPLETE desired set of waived late-penalty sets (0-based indices
//   into latePenaltySets); [] un-waives everything. waivePenalty is the all-or-nothing shorthand.
//
// The batch form of the single Revise Salary modal, limited to the two decisions that are
// meaningful across a whole company at once: the LOP (absent) day count and the late-coming
// penalty. Per-date waivers stay single-employee — the dates differ per person, and a manual
// LOP override supersedes them by design inside applyRevisionToCalculation.
//
// Responds 202 with a jobId and finishes in the background: every row re-prices statutory,
// so a few hundred employees would outrun the HTTP timeout. Poll /bulk-job-status/:jobId.
export const HandleBulkReviseSalary = async (req, res) => {
    try {
        const { rows, month, year } = req.body;

        if (!Array.isArray(rows) || rows.length === 0) {
            return res.status(400).json({ success: false, message: "rows array is required" });
        }
        if (!month || !year) {
            return res.status(400).json({ success: false, message: "month and year are required" });
        }
        const invalid = rows.find(r => !r || !r.calculationID);
        if (invalid) {
            return res.status(400).json({ success: false, message: "Every row needs a calculationID" });
        }

        const job = await SalaryJob.create({
            triggeredBy: (req.HRid || req.AdminId || req.EMid || 'unknown').toString(),
            triggerRole: req.AdminId ? 'Admin' : 'HR',
            jobType: 'Revise',
            month,
            year,
            organizationIDs: req.ORGID ? [req.ORGID] : [],
            status: 'Processing',
            totalEmployees: rows.length,
            startedAt: new Date()
        });

        // HTTP request is DONE here — the rest runs detached.
        res.status(202).json({
            success: true,
            message: `Bulk revision started for ${rows.length} employee(s). Track progress with the jobId.`,
            jobId: job._id,
            totalEmployees: rows.length
        });

        setImmediate(() => {
            processBulkReviseJob(job._id, rows, req)
                .catch(err => {
                    console.error(`[BULK-REVISE][${job._id}] Unhandled error:`, err.message);
                    SalaryJob.findByIdAndUpdate(job._id, { status: 'Failed', completedAt: new Date() }).catch(() => { });
                });
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// Internal: org-access guard + actor resolver
const assertCalcOrgAccess = async (calc, req) => {
    if (!req.ORGID) return null
    // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
    const allowed = await resolveScopedOrgIds(req)
    return allowed.has(String(calc.organizationID)) ? null : "Unauthorized"
}
const resolveActor = (req) => ({
    id: req.AdminId || req.HRid,
    model: req.AdminId ? 'Admin' : 'HumanResources',
    name: req.actorName || req.ActorName || ''
})

// POST /api/v1/salary-calculation/hold
// Body: { calculationID, reason }
// Marks salary as held. Appends an entry to holdHistory. Reason is REQUIRED for audit.
export const HandleHoldSalary = async (req, res) => {
    try {
        const { calculationID, reason } = req.body
        if (!calculationID) return res.status(400).json({ success: false, message: "calculationID is required" })
        if (!reason || !String(reason).trim()) return res.status(400).json({ success: false, message: "Reason is required to hold salary" })

        const calc = await SalaryCalculation.findById(calculationID).populate('employee', 'firstname lastname')
        if (!calc) return res.status(404).json({ success: false, message: "Salary Calculation not found" })
        const accessErr = await assertCalcOrgAccess(calc, req)
        if (accessErr) return res.status(403).json({ success: false, message: accessErr })
        if (calc.isHold) return res.status(400).json({ success: false, message: "Salary is already on hold" })

        const actor = resolveActor(req)
        const now = new Date()
        const before = calc.toObject()
        calc.isHold = true
        calc.holdReason = String(reason).trim()
        calc.heldBy = actor.id
        calc.heldByModel = actor.model
        calc.heldAt = now
        calc.holdHistory.push({ action: 'hold', by: actor.id, byModel: actor.model, byName: actor.name, at: now, reason: calc.holdReason })
        await calc.save()

        logAction(req, "UPDATE", "SalaryCalculation", calc._id, "SalaryCalculation", before, calc.toObject(),
            `Salary HELD for ${calc.employee?.firstname || ''} ${calc.employee?.lastname || ''} — reason: ${calc.holdReason}`)
        return res.status(200).json({ success: true, message: "Salary held", data: calc })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// POST /api/v1/salary-calculation/release
// Body: { calculationID, reason }  — reason required (why releasing)
export const HandleReleaseSalary = async (req, res) => {
    try {
        const { calculationID, reason } = req.body
        if (!calculationID) return res.status(400).json({ success: false, message: "calculationID is required" })
        if (!reason || !String(reason).trim()) return res.status(400).json({ success: false, message: "Reason is required to release salary" })

        const calc = await SalaryCalculation.findById(calculationID).populate('employee', 'firstname lastname')
        if (!calc) return res.status(404).json({ success: false, message: "Salary Calculation not found" })
        const accessErr = await assertCalcOrgAccess(calc, req)
        if (accessErr) return res.status(403).json({ success: false, message: accessErr })
        if (!calc.isHold) return res.status(400).json({ success: false, message: "Salary is not on hold" })

        const actor = resolveActor(req)
        const now = new Date()
        const before = calc.toObject()
        calc.isHold = false
        calc.holdReleasedBy = actor.id
        calc.holdReleasedByModel = actor.model
        calc.holdReleasedAt = now
        calc.holdHistory.push({ action: 'release', by: actor.id, byModel: actor.model, byName: actor.name, at: now, reason: String(reason).trim() })
        // holdReason intentionally preserved for audit — last reason visible even after release
        await calc.save()

        logAction(req, "UPDATE", "SalaryCalculation", calc._id, "SalaryCalculation", before, calc.toObject(),
            `Salary RELEASED for ${calc.employee?.firstname || ''} ${calc.employee?.lastname || ''} — reason: ${String(reason).trim()}`)
        return res.status(200).json({ success: true, message: "Salary released", data: calc })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// POST /api/v1/salary-calculation/bulk-hold
// Body: { calculationIDs: [...], reason }  — hold N salaries in one shot (e.g. KYC pending cohort)
export const HandleBulkHoldSalary = async (req, res) => {
    try {
        const { calculationIDs, reason } = req.body
        if (!Array.isArray(calculationIDs) || calculationIDs.length === 0) {
            return res.status(400).json({ success: false, message: "calculationIDs (non-empty array) is required" })
        }
        if (!reason || !String(reason).trim()) return res.status(400).json({ success: false, message: "Reason is required" })

        const calcs = await SalaryCalculation.find({ _id: { $in: calculationIDs } })
        if (req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            const allowed = await resolveScopedOrgIds(req)
            for (const c of calcs) {
                if (!allowed.has(String(c.organizationID))) {
                    return res.status(403).json({ success: false, message: "One or more calculations are outside your org scope" })
                }
            }
        }

        const actor = resolveActor(req)
        const now = new Date()
        const results = { held: 0, alreadyHeld: 0 }
        const entry = { action: 'hold', by: actor.id, byModel: actor.model, byName: actor.name, at: now, reason: String(reason).trim() }

        for (const calc of calcs) {
            if (calc.isHold) { results.alreadyHeld++; continue }
            calc.isHold = true
            calc.holdReason = entry.reason
            calc.heldBy = actor.id
            calc.heldByModel = actor.model
            calc.heldAt = now
            calc.holdHistory.push(entry)
            await calc.save()
            results.held++
        }

        logAction(req, "UPDATE", "SalaryCalculation", null, "SalaryCalculation", null, { ids: calculationIDs, summary: results },
            `Bulk salary HOLD applied to ${results.held} records — reason: ${entry.reason}`)
        return res.status(200).json({ success: true, message: `${results.held} held · ${results.alreadyHeld} already on hold`, data: results })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Legacy toggle endpoint — kept for backward compatibility; new code should use /hold and /release.
// DEPRECATED: prefer Hold + Release for audit-trailed actions.
export const HandleToggleSalaryHold = async (req, res) => {
    const { calculationID, isHold, holdReason } = req.body || {}
    req.body = { calculationID, reason: holdReason || (isHold ? "No reason given" : "No reason given") }
    return isHold ? HandleHoldSalary(req, res) : HandleReleaseSalary(req, res)
};

// Lock / Unlock Payroll (Admin only — locks prevent revise; unlocking re-opens for correction)
// PATCH /api/v1/salary-calculation/lock
export const HandleLockSalary = async (req, res) => {
    try {
        const { calculationIDs, month, year, organizationID, lock = true } = req.body;

        // Must provide either specific IDs or a month+year+org combination
        if (!calculationIDs?.length && !(month && year && organizationID)) {
            return res.status(400).json({
                success: false,
                message: "Provide calculationIDs or month + year + organizationID"
            });
        }

        // Build query
        let query = {};
        if (calculationIDs?.length) {
            query._id = { $in: calculationIDs };
        } else {
            // Either axis: a deputized employee's calc is stored under the billing org but
            // belongs to the home org's payroll run, so locking by month+org must catch both.
            query = {
                month, year,
                $or: [{ organizationID }, { homeOrganizationID: organizationID }]
            };
        }

        // Org access check — as $and so it never clobbers the month/year branch's own $or
        if (req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            const allowedIds = [...(await resolveScopedOrgIds(req))];
            query.$and = [...(query.$and || []), {
                $or: [
                    { organizationID: { $in: allowedIds } },
                    { homeOrganizationID: { $in: allowedIds } }
                ]
            }];
        }

        const updatePayload = lock
            ? { isLocked: true, lockedAt: new Date(), lockedBy: req.ID }
            : { isLocked: false, lockedAt: null, lockedBy: null };

        // Fetch target calculations before bulk update for accurate ledgers execution
        const targetCalcs = await SalaryCalculation.find(query).lean();

        const result = await SalaryCalculation.updateMany(query, { $set: updatePayload });

        if (result.modifiedCount > 0) {
            // -- LEDGER COMMITS (Draft vs Commit Pattern) --
            if (lock) {
                for (const calc of targetCalcs) {
                    try {
                        const pendingArrears = await Arrear.find({ employee: calc.employee, status: 'PENDING' }, '_id').lean();
                        if (pendingArrears.length > 0) {
                            await Arrear.updateMany(
                                { _id: { $in: pendingArrears.map(a => a._id) } },
                                { status: 'INCLUDED', includedInCalcID: calc._id, includedInMonth: calc.month, includedInYear: calc.year }
                            );
                        }
                    } catch (e) { console.error("[HandleLockSalary] Arrear Lock error:", e.message); }

                    if (calc.reimbursementBreakdown?.length > 0) {
                        try {
                            await Reimbursement.updateMany(
                                { _id: { $in: calc.reimbursementBreakdown.map(r => r.reimbursementId) }, status: 'HR Approved' },
                                { status: 'Settled', settledInMonth: calc.month, settledInYear: calc.year, settledInCalcID: calc._id }
                            );
                        } catch (e) { console.error("[HandleLockSalary] Reimbursement Lock error:", e.message); }
                    }

                    if (calc.loanBreakdown?.length > 0) {
                        for (const lb of calc.loanBreakdown) {
                            try {
                                const loan = await Loan.findById(lb.loanId);
                                if (!loan) continue;
                                const entry = loan.repaymentSchedule?.find(s => s.month === calc.month && s.year === calc.year && s.status === 'Scheduled');
                                if (!entry) continue;
                                entry.status = 'Paid';
                                entry.remarks = entry.remarks || `Deducted via salary calculation ${calc.month}/${calc.year}`;
                                loan.paidAmount = Math.round((loan.paidAmount + lb.amount) * 100) / 100;
                                loan.remainingBalance = Math.max(0, Math.round((loan.remainingBalance - lb.amount) * 100) / 100);
                                loan.paidInstallments += 1;
                                if (loan.remainingBalance === 0) loan.status = 'Completed';
                                await loan.save();
                            } catch (e) { console.error("[HandleLockSalary] Loan Lock error:", e.message); }
                        }
                    }
                }
            } else {
                // -- SMART ROLLBACK: Revert locks back to pending/scheduled --
                for (const calc of targetCalcs) {
                    try {
                        await Arrear.updateMany(
                            { includedInCalcID: calc._id, status: 'INCLUDED' },
                            { $set: { status: 'PENDING' }, $unset: { includedInCalcID: "", includedInMonth: "", includedInYear: "" } }
                        );
                    } catch (e) { console.error("[HandleLockSalary] Arrear Unlock error:", e.message); }

                    try {
                        await Reimbursement.updateMany(
                            { settledInCalcID: calc._id, status: 'Settled' },
                            { $set: { status: 'HR Approved' }, $unset: { settledInMonth: "", settledInYear: "", settledInCalcID: "" } }
                        );
                    } catch (e) { console.error("[HandleLockSalary] Reimbursement Unlock error:", e.message); }

                    if (calc.loanBreakdown?.length > 0) {
                        for (const lb of calc.loanBreakdown) {
                            try {
                                const loan = await Loan.findById(lb.loanId);
                                if (!loan) continue;
                                const entry = loan.repaymentSchedule?.find(s => s.month === calc.month && s.year === calc.year && s.status === 'Paid');
                                if (!entry) continue;
                                entry.status = 'Scheduled';
                                entry.remarks = `Previously paid in calculation ${calc._id}, reversed during unlock.`;
                                loan.paidAmount = Math.max(0, Math.round((loan.paidAmount - lb.amount) * 100) / 100);
                                loan.remainingBalance = Math.round((loan.remainingBalance + lb.amount) * 100) / 100;
                                loan.paidInstallments = Math.max(0, loan.paidInstallments - 1);
                                if (loan.remainingBalance > 0 && loan.status === 'Completed') {
                                    loan.status = 'Disbursed'; // Re-open loan
                                }
                                await loan.save();
                            } catch (e) { console.error("[HandleLockSalary] Loan Unlock error:", e.message); }
                        }
                    }
                }
            }
        }

        // ── Notify employees: salary processed (non-blocking, only on lock) ──
        if (lock && result.modifiedCount > 0) {
            try {
                const { default: NotificationService } = await import("../utils/NotificationService.js");
                const monthNames = ["", "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
                // The calculationIDs lock path (row-level "Lock Employee") never sends month/year
                // in the body — only the month+year+org bulk-lock path does. Fall back to the
                // locked calculation's own month/year so the notification text isn't "undefined".
                const effectiveMonth = month || targetCalcs[0]?.month;
                const effectiveYear = year || targetCalcs[0]?.year;
                const monthName = monthNames[effectiveMonth] || `Month ${effectiveMonth}`;
                const orgId = organizationID || req.ORGID;

                // Make sure we only pull employees that have valid ObjectId string references
                const empIds = [...new Set(targetCalcs.map(c => c.employee?.toString()).filter(Boolean))];

                if (empIds.length > 0) {
                    await NotificationService.emit({
                        type: "salaryProcessed", orgID: orgId,
                        title: "Salary Processed",
                        body: `${monthName} ${effectiveYear} salary has been processed for ${empIds.length} employee(s).`,
                        recipients: empIds.map(id => ({ user: id })),
                        link: "/salary-slips", priority: "high",
                    });

                    // Per-employee WhatsApp (personalized net pay) — gated by org config
                    // inside the service. Fire-and-forget; never blocks the response.
                    try {
                        const netByEmp = new Map();
                        for (const c of targetCalcs) {
                            const eid = c.employee?.toString();
                            if (eid) netByEmp.set(eid, c.netPay);
                        }
                        const emps = await Employee.find({ _id: { $in: empIds }, whatsappOptIn: { $ne: false } })
                            .select("firstname contactnumber").lean();
                        const waItems = emps
                            .filter(e => e.contactnumber)
                            .map(e => ({
                                to: e.contactnumber,
                                employeeID: e._id,
                                ctx: {
                                    name: e.firstname,
                                    monthYear: `${monthName} ${effectiveYear}`,
                                    netAmount: String(Math.round(netByEmp.get(e._id.toString()) || 0)),
                                },
                            }));
                        NotificationService.sendWhatsAppBulk({ orgID: orgId, event: "salarySlipPublished", items: waItems })
                            .catch(err => console.error("[HandleLockSalary] WhatsApp dispatch error:", err.message));
                    } catch (waErr) { console.error("[HandleLockSalary] WhatsApp prep error:", waErr.message); }
                }
            } catch (_) { /* non-fatal */ }
        }

        return res.status(200).json({
            success: true,
            message: `${result.modifiedCount} salary record(s) ${lock ? 'locked' : 'unlocked'} successfully`,
            modifiedCount: result.modifiedCount
        });

    } catch (error) {
        return res.status(500).json({
            success: false,
            message: error.message
        });
    }
};

// Bulk Send Salary Slips (Email / Notification) — a deliberate, manually-triggered broadcast
// to a chosen scope (Organization / Department / Employee / Team), separate from the implicit
// notify-on-lock in HandleLockSalary above. Only reaches employees whose salary for the given
// month/year is already isLocked; everyone else in the resolved scope is silently skipped and
// counted, not treated as an error — the caller is expected to lock first, this doesn't lock.
//
// `periods` (optional): [{month, year}, ...] — lets HR send for a date range in one action
// instead of once per month (Docs/PAYSLIP_TEMPLATE_SCOPE_AND_RANGE_SEND_PLAN.md §2 G2). When
// omitted, falls back to the single `month`/`year` scalar — every existing caller (incl. the
// mobile app, if it hits this route directly) keeps working unchanged. Each employee is only
// ever told about the periods THEY actually have locked, never the full requested range.
const MAX_BULK_SEND_PERIODS = 24;
export const HandleBulkSendPayslip = async (req, res) => {
    try {
        const { month, year, periods, audience, departments = [], employees = [], teams = [], channels = {} } = req.body;
        const organizationID = req.body.organizationID || req.ORGID;

        // Sanitize + dedupe the requested periods. Falls back to the single month/year scalar
        // when `periods` isn't sent at all — the pre-existing single-month contract.
        const rawPeriods = Array.isArray(periods) && periods.length ? periods : (month && year ? [{ month, year }] : []);
        const seen = new Set();
        const effectivePeriods = [];
        for (const p of rawPeriods) {
            const m = parseInt(p?.month), y = parseInt(p?.year);
            if (!m || m < 1 || m > 12 || !y || y < 2000 || y > 2100) continue;
            const key = `${m}-${y}`;
            if (seen.has(key)) continue;
            seen.add(key);
            effectivePeriods.push({ month: m, year: y });
        }
        // Chronological order is NOT guaranteed by the caller (the frontend range-picker
        // happens to send them in order, but nothing enforces that server-side) — sort so
        // the rangeLabel's "first – last" below is a real min/max, not array position.
        effectivePeriods.sort((a, b) => a.year - b.year || a.month - b.month);

        const VALID_AUDIENCES = ["Organization", "Department-Specific", "Employee-Specific", "Team-Specific"];
        if (!effectivePeriods.length || !VALID_AUDIENCES.includes(audience)) {
            return res.status(400).json({ success: false, message: "At least one valid month/year and a valid audience are required" });
        }
        if (effectivePeriods.length > MAX_BULK_SEND_PERIODS) {
            return res.status(400).json({ success: false, message: `Cannot send more than ${MAX_BULK_SEND_PERIODS} months in one request` });
        }
        if (!channels.email && !channels.notification) {
            return res.status(400).json({ success: false, message: "Select at least one channel (Email or Notification)" });
        }
        if (!organizationID) {
            return res.status(400).json({ success: false, message: "Organization is required" });
        }

        // Org-tree boundary — only meaningful for HR-scoped callers. Admin (no req.ORGID) is
        // trusted globally, same as every other endpoint in this file (HandleLockSalary above
        // included).
        if (req.ORGID) {
            const allowedIds = new Set([...(await resolveScopedOrgIds(req))].map(String));
            if (!allowedIds.has(organizationID.toString())) {
                return res.status(403).json({ success: false, message: "Organization outside your scope" });
            }
        }

        // Validate the picked targets actually belong to organizationID's tree — same check
        // Notice.controller.js applies at notice-create time, reused here (see its import).
        const allowedOrgSet = await buildAllowedOrgSet(organizationID);
        const deptIds = departments.filter(Boolean);
        const empIdsInput = employees.filter(Boolean);
        const teamIds = teams.filter(Boolean);

        if (audience === "Department-Specific") {
            if (!deptIds.length) return res.status(400).json({ success: false, message: "Select at least one department" });
            const found = await Department.find({ _id: { $in: deptIds } }).select("_id organizationID").lean();
            if (found.length !== deptIds.length || !allBelongToOrgTree(found, allowedOrgSet)) {
                return res.status(403).json({ success: false, message: "One or more departments do not belong to the target organization tree" });
            }
        } else if (audience === "Employee-Specific") {
            if (!empIdsInput.length) return res.status(400).json({ success: false, message: "Select at least one employee" });
            const found = await Employee.find({ _id: { $in: empIdsInput } }).select("_id organizationID").lean();
            const deputedIDs = new Set((await deputedInEmployeeIDs([...allowedOrgSet])).map(id => id.toString()));
            if (found.length !== empIdsInput.length || !allBelongToOrgTree(found, allowedOrgSet, deputedIDs)) {
                return res.status(403).json({ success: false, message: "One or more employees do not belong to the target organization tree" });
            }
        } else if (audience === "Team-Specific") {
            if (!teamIds.length) return res.status(400).json({ success: false, message: "Select at least one team" });
            const found = await Team.find({ _id: { $in: teamIds } }).select("_id organizationID").lean();
            if (found.length !== teamIds.length || !allBelongToOrgTree(found, allowedOrgSet)) {
                return res.status(403).json({ success: false, message: "One or more teams do not belong to the target organization tree" });
            }
        }
        // "Organization" audience needs no extra target validation — organizationID itself is the target.

        const employeeIds = await resolveNoticeRecipients({
            audience, organizationID, departments: deptIds, employees: empIdsInput, teams: teamIds,
        });
        if (!employeeIds.length) {
            return res.status(200).json({ success: true, sentCount: 0, periodsSentCount: 0, skippedCount: 0, message: "No employees matched this scope" });
        }

        const lockedCalcs = await SalaryCalculation.find({
            employee: { $in: employeeIds }, isLocked: true,
            $or: effectivePeriods.map(p => ({ month: p.month, year: p.year })),
        }).select("employee month year").lean();
        // Query result order isn't guaranteed chronological — sort so each employee's own
        // period list (below) reads in order in their email, not DB-insertion order.
        lockedCalcs.sort((a, b) => a.year - b.year || a.month - b.month);

        // Group by employee — each employee is only ever told about the periods THEY actually
        // have locked, never the full requested range (someone might have 2 of 6 months locked).
        const periodsByEmployee = new Map();
        for (const c of lockedCalcs) {
            const key = c.employee.toString();
            if (!periodsByEmployee.has(key)) periodsByEmployee.set(key, []);
            periodsByEmployee.get(key).push({ month: c.month, year: c.year });
        }
        const sentEmpIds = [...periodsByEmployee.keys()];
        const skippedCount = employeeIds.length - sentEmpIds.length;
        const periodsSentCount = lockedCalcs.length;

        if (!sentEmpIds.length) {
            return res.status(200).json({
                success: true, sentCount: 0, periodsSentCount: 0, skippedCount,
                message: "No locked salary slips found for this scope/period(s) — lock payroll before sending",
            });
        }

        const monthNames = ["", "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
        const isMultiPeriod = effectivePeriods.length > 1;
        // Notification body announces the REQUESTED range in general terms (one shared batch
        // call to NotificationService.emit — it doesn't support a per-recipient body), not each
        // employee's own matched subset; the email below is precise per employee since it's
        // already sent one-by-one.
        const rangeLabel = isMultiPeriod
            ? `${effectivePeriods.length} months (${monthNames[effectivePeriods[0].month]} ${effectivePeriods[0].year} – ${monthNames[effectivePeriods[effectivePeriods.length - 1].month]} ${effectivePeriods[effectivePeriods.length - 1].year})`
            : `${monthNames[effectivePeriods[0].month]} ${effectivePeriods[0].year}`;

        if (channels.notification) {
            const { default: NotificationService } = await import("../utils/NotificationService.js");
            await NotificationService.emit({
                type: "salaryProcessed", orgID: organizationID,
                title: isMultiPeriod ? "Salary Slips Available" : "Salary Slip Available",
                body: `Your salary slip${isMultiPeriod ? "s" : ""} for ${rangeLabel} ${isMultiPeriod ? "are" : "is"} available.`,
                recipients: sentEmpIds.map(id => ({ user: id })),
                link: "/salary-slips", priority: "normal",
            });
        }

        let emailSkipped = 0;
        if (channels.email) {
            const { default: emailService, buildEmployeeAppUrl } = await import("../utils/emailService.js");
            const emps = await Employee.find({ _id: { $in: sentEmpIds } }).select("firstname lastname email").lean();
            const loginUrl = buildEmployeeAppUrl("/dashboard/salary-slips");
            emailSkipped = emps.filter(e => !e.email).length;
            // Deliberately NOT awaited — emailService.js's own header contract says a failed/slow
            // email must never block a business operation, and HandleLockSalary's WhatsApp
            // dispatch above follows the same rule for the same reason: an SMTP round trip per
            // recipient held the HTTP response open for a FULL MINUTE for a single employee in
            // practice (observed live). The response returns as soon as sends are kicked off.
            // ONE email per employee even across a multi-month range — listing every period THEY
            // have locked — not one email per (employee, period) pair, which would be spam.
            Promise.allSettled(
                emps.filter(e => e.email).map(e => {
                    const name = [e.firstname, e.lastname].filter(Boolean).join(" ").trim() || "there";
                    const empPeriods = periodsByEmployee.get(e._id.toString());
                    return emailService.sendSalarySlipReady({ to: e.email, name, periods: empPeriods, loginUrl });
                })
            ).catch(() => {});
        }

        // organizationID passed via overrides — an Admin/Group-context caller has no req.ORGID,
        // and logAction silently drops the entry when it can't resolve an org from anywhere
        // (req.ORGID, oldData, or newData), so leaving this out would mean Admin-triggered
        // sends never get audited at all.
        logAction(req, "UPDATE", "SalaryCalculation", null, "SalaryCalculation", null,
            { employeeIds: sentEmpIds, audience, channels, periods: effectivePeriods },
            `Bulk payslip send: ${rangeLabel}, ${sentEmpIds.length} sent (${periodsSentCount} slip-periods), ${skippedCount} skipped (not locked for any requested period)${channels.email ? `, ${emailSkipped} without email on file` : ""}`,
            { organizationID });

        return res.status(200).json({
            success: true,
            sentCount: sentEmpIds.length,
            periodsSentCount,
            skippedCount,
            emailSkipped: channels.email ? emailSkipped : undefined,
            message: `Sent to ${sentEmpIds.length} employee(s)${skippedCount ? `, ${skippedCount} skipped (not locked for any requested period)` : ""}`,
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

const MAX_BULK_DOWNLOAD_EMPLOYEES = 50;
const MAX_BULK_DOWNLOAD_COMBOS = 60; // employees × periods — bounds client-side render time

// Resolve which (employee, period) combinations HR's Bulk Download picker actually has a
// LOCKED payslip for — needed because HandleGetSalarySlipData (the per-slip data/render
// endpoint the frontend calls once per combination) never checks `isLocked` at all, so
// without this the download could silently include draft numbers that can still change.
// Also lets the frontend show an accurate "found N of M" count BEFORE spending real time
// rendering PDFs client-side (no server-side payslip PDF generator exists — deliberate, see
// Docs/PAYSLIP_TEMPLATE_ENGINE_PLAN.md — this endpoint only resolves WHICH combos exist,
// the browser still renders each one).
// POST /api/v1/salary-calculation/locked-slip-periods
export const HandleGetLockedSlipPeriods = async (req, res) => {
    try {
        const { employeeIds, periods, organizationID: bodyOrgID } = req.body;
        const organizationID = bodyOrgID || req.ORGID;
        if (!organizationID) {
            return res.status(400).json({ success: false, message: "Organization is required" });
        }

        const empIds = (Array.isArray(employeeIds) ? employeeIds : []).filter(Boolean);
        if (!empIds.length) {
            return res.status(400).json({ success: false, message: "Select at least one employee" });
        }
        if (empIds.length > MAX_BULK_DOWNLOAD_EMPLOYEES) {
            return res.status(400).json({ success: false, message: `Cannot request more than ${MAX_BULK_DOWNLOAD_EMPLOYEES} employees at once` });
        }

        const seen = new Set();
        const effectivePeriods = [];
        for (const p of (Array.isArray(periods) ? periods : [])) {
            const m = parseInt(p?.month), y = parseInt(p?.year);
            if (!m || m < 1 || m > 12 || !y || y < 2000 || y > 2100) continue;
            const key = `${m}-${y}`;
            if (seen.has(key)) continue;
            seen.add(key);
            effectivePeriods.push({ month: m, year: y });
        }
        if (!effectivePeriods.length) {
            return res.status(400).json({ success: false, message: "At least one valid month/year is required" });
        }
        if (empIds.length * effectivePeriods.length > MAX_BULK_DOWNLOAD_COMBOS) {
            return res.status(400).json({
                success: false,
                message: `Too many employee×month combinations requested (${empIds.length} employees × ${effectivePeriods.length} months). Narrow your selection to ${MAX_BULK_DOWNLOAD_COMBOS} or fewer combinations.`,
            });
        }

        // Same org-tree boundary + membership validation HandleBulkSendPayslip's
        // Employee-Specific branch already uses — reused, not re-derived.
        if (req.ORGID) {
            const allowedIds = new Set([...(await resolveScopedOrgIds(req))].map(String));
            if (!allowedIds.has(organizationID.toString())) {
                return res.status(403).json({ success: false, message: "Organization outside your scope" });
            }
        }
        const allowedOrgSet = await buildAllowedOrgSet(organizationID);
        const found = await Employee.find({ _id: { $in: empIds } }).select("_id organizationID").lean();
        const deputedIDs = new Set((await deputedInEmployeeIDs([...allowedOrgSet])).map(id => id.toString()));
        if (found.length !== empIds.length || !allBelongToOrgTree(found, allowedOrgSet, deputedIDs)) {
            return res.status(403).json({ success: false, message: "One or more employees do not belong to the target organization tree" });
        }

        const lockedCalcs = await SalaryCalculation.find({
            employee: { $in: empIds }, isLocked: true,
            $or: effectivePeriods.map(p => ({ month: p.month, year: p.year })),
        }).select("employee month year").lean();
        lockedCalcs.sort((a, b) => a.year - b.year || a.month - b.month);

        // PII_SECURITY_HARDENING_PLAN.md / EXCEL_EXPORT_HOW_IT_WORKS.md §8-§9's standing rule:
        // a bulk export/download of salary data is logged the same as any other salary read,
        // even though it "feels" read-only — this is the one point in the flow where the
        // full requested scope is known server-side.
        logAction(req, "READ", "SalaryCalculation", null, "SalaryCalculation", null,
            { employeeIds: empIds, periods: effectivePeriods },
            `Bulk payslip download: ${empIds.length} employee(s) × ${effectivePeriods.length} period(s) requested, ${lockedCalcs.length} locked slip(s) found`,
            { organizationID });

        return res.status(200).json({
            success: true,
            data: lockedCalcs.map(c => ({ employeeId: c.employee.toString(), month: c.month, year: c.year })),
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// Helper: in-memory shift resolver (replaces N+1 getEmployeeShiftForDate calls)
const buildShiftResolver = (scheduleMap, assignmentMap) => (employeeID, date) => {
    const eKey = employeeID.toString();
    const dTime = normalizeDate(date).getTime();
    const override = scheduleMap.get(eKey)?.get(dTime);
    if (override) return override;
    const assignment = assignmentMap.get(eKey);
    if (!assignment || !assignment.shiftID) return null;
    if (assignment.assignmentType === 'Rotating') {
        // Resolve which shift applies for this date based on the rotation pattern
        if (!assignment.rotationPattern || assignment.rotationPattern.length === 0) return assignment.shiftID;
        const effectiveFrom = normalizeDate(assignment.effectiveFrom);
        const diffDays = Math.floor((normalizeDate(date) - effectiveFrom) / 86400000);
        const cycleWeeks = assignment.rotationCycleWeeks || assignment.rotationPattern.length;
        const weekInCycle = (Math.floor(Math.max(0, diffDays) / 7) % cycleWeeks) + 1;
        const dayOfWeek = date.getDay();
        const pattern = assignment.rotationPattern.find(p =>
            p.weekNumber === weekInCycle &&
            (!p.daysOfWeek || p.daysOfWeek.length === 0 || p.daysOfWeek.includes(dayOfWeek))
        );
        // Return populated shift doc if available, otherwise fall back to primary shift
        if (pattern?.shiftID && typeof pattern.shiftID === 'object' && pattern.shiftID.shiftName) {
            return pattern.shiftID;
        }
        return assignment.shiftID;
    }
    return assignment.shiftID;
};

// Helper: calculate working days using pre-fetched shift data (no DB calls)
const calculateWorkingDaysFromMaps = async (employee, month, year, orgID, holidays, resolveShift, workingHoursConfig, useShifts = false) => {
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    let workingDays = 0;
    const workingDates = [];
    const weeklyOffDates = [];
    const halfWeeklyOffDates = []; // half-working days: in workingDates too, expected weight 0.5
    // Pre-eligibility Full-WO dates charged like an ordinary working day (ShownButPayable) —
    // see calculateWorkingDaysWithShifts's identical comment / Docs/WEEKLY_OFF_ELIGIBILITY_WAITING_PERIOD_PLAN.md §6.2.
    const preEligibilityWeeklyOffDates = [];
    let weeklyOffs = 0;
    // Calendar days this month that fall outside the employment window (before joining /
    // after exit / outside a pro-rata org-transfer window) — never payable. Tracked
    // separately from absentDays so the salary engine can dock pay for them without
    // treating them as attendance-driven LOP (they must never be absorbed against leave
    // balance or shown as "Loss of Pay" on the payslip).
    let nonEmploymentDays = 0;

    const joiningDate = employee.joiningDate ? normalizeDate(new Date(employee.joiningDate)) : null;
    // Stop-pay bound: prefer employee.exitDate; fall back to lastWorkingDay (resignation flow
    // sets LWD but not exitDate until separation is finalized). Either one halts pay after that date.
    const effectiveExit = employee.exitDate || employee.lastWorkingDay || null;
    const exitDate = effectiveExit ? normalizeDate(new Date(effectiveExit)) : null;

    // Pro-rata transfer bounds: restrict days to only the period employee was in THIS org
    const transferBounds = await getTransferProRataBounds(employee._id, orgID, month, year);
    const proRataStart = transferBounds ? normalizeDate(transferBounds.proRataStart) : null;
    const proRataEnd = transferBounds ? normalizeDate(transferBounds.proRataEnd) : null;

    // Only fixed holidays exclude a day from working days; Optional Holidays are working days
    const holidayTimeSet = new Set(
        holidays.filter(h => h.isOptional !== true && h.isOptional !== "true").map(h => normalizeDate(h.date).getTime())
    );

    for (let day = 1; day <= daysInMonth; day++) {
        // UTC-safe construction — a local-timezone Date here (e.g. IST) desyncs from the
        // UTC-midnight dates stored on Attendance/normalizeDate, silently turning present
        // days into "absent" whenever this runs on a non-UTC server. Matches the fix already
        // applied to calculateWorkingDaysWithShifts (the single-employee calc path).
        const date = new Date(Date.UTC(year, month - 1, day));
        const normDate = normalizeDate(date);

        // TENURE BOUND: Skip days before joining or after exit
        if (joiningDate && normDate < joiningDate) { nonEmploymentDays++; continue; }
        if (exitDate && normDate > exitDate) { nonEmploymentDays++; continue; }

        // PRO-RATA TRANSFER BOUND: Skip days outside this org's period
        if (proRataStart && normDate < proRataStart) { nonEmploymentDays++; continue; }
        if (proRataEnd && normDate > proRataEnd) { nonEmploymentDays++; continue; }

        if (holidayTimeSet.has(normDate.getTime())) continue;

        // Priority 1: Employee Specific Weekly Off / Org Config (MATCHING SINGLE CALC LOGIC)
        // Canonical logic in utils/weeklyOffs.js — employee rules are EXCLUSIVE when present
        // (same as the single-calc path), effective-dated via weeklyOffVersions; org config
        // is version-aware too (effective-dated sets).
        const empWoRules = resolveWeeklyOffsForDate(employee, date);
        const woType = empWoRules?.length
            ? getWeeklyOffType(date, empWoRules)
            : (workingHoursConfig ? workingHoursConfig.isWeeklyOffType(date) : null);

        if (woType === "Full") {
            weeklyOffs++;
            weeklyOffDates.push(new Date(date)); // UNCHANGED — display/count/leave-skip still see this as a Weekly-Off
            const gated = isWithinWeeklyOffWaitingPeriod(date, employee, workingHoursConfig);
            if (gated && workingHoursConfig?.weeklyOffEligibilityTreatment === 'ShownButPayable') {
                // Pushed into workingDates (LOP-chargeable) but NOT counted in `workingDays` —
                // see calculateWorkingDaysWithShifts's identical comment (payslip "Total Working
                // Days" must keep reconciling with `weeklyOffs`, which still counts this date).
                preEligibilityWeeklyOffDates.push(new Date(date));
                workingDates.push(new Date(date));
                continue;
            }
            continue; // Skip shift check if explicitly marked as Weekly Off
        }
        if (woType === "Half") {
            // Half week-off: a working day with only 0.5 expected — lopEngine caps
            // an unworked one at 0.5 LOP via halfWeeklyOffDates.
            halfWeeklyOffDates.push(new Date(date));
        }

        // Shift defines working HOURS, not WO determination.
        // If the day wasn't excluded by isOff (WO config) above, it is a working day.
        // shift.daysOfWeek tells us when the employee normally works but must NOT
        // create additional WO days beyond what the org config already establishes.
        const shift = useShifts ? resolveShift(employee._id, date) : null;

        workingDays++;
        workingDates.push(new Date(date));
    }
    return { workingDays, workingDates, weeklyOffs, weeklyOffDates, halfWeeklyOffDates, nonEmploymentDays, preEligibilityWeeklyOffDates };
};

// Background processor called AFTER HTTP response is sent
const processBulkSalaryJob = async (jobId, employees, orgIDs, month, year, triggeredByReq) => {
    const startDate = new Date(year, month - 1, 1);
    const endDate = new Date(year, month, 0, 23, 59, 59, 999);
    const totalDaysInMonth = new Date(year, month, 0).getDate();

    // group employees by org
    const employeesByOrg = employees.reduce((acc, emp) => {
        const key = emp.organizationID.toString();
        if (!acc[key]) acc[key] = [];
        acc[key].push(emp);
        return acc;
    }, {});

    let totalProcessed = 0;
    let totalFailed = 0;
    let totalSkipped = 0;
    const allErrors = [];

    // Cache for working hours configs of deputed employees' working orgs
    const whcCache = new Map();

    for (const currentOrgID of Object.keys(employeesByOrg)) {
        const currentEmployees = employeesByOrg[currentOrgID];
        const empIds = currentEmployees.map(e => e._id);

        try {

            // 0. Deputation-aware org resolution for the WHOLE org's employees, in ONE query.
            //    §5.3 makes bulk resolution mandatory in a loop over employees: payroll
            //    iterates hundreds of them, and resolution now reads a collection rather
            //    than an array already loaded on the employee document, so a per-employee
            //    call would be a per-employee round trip.
            const bulkAssignments = await resolveAssignmentsBulkForMonth(currentEmployees, month, year);

            // 1. WorkingHours (once per org, with hierarchical fallback to parent org)
            const workingHoursConfig = await WorkingHours.getActiveConfig(currentOrgID);
            const otEnabled = workingHoursConfig?.overtimeEnabled || false;
            const otMultiplier = workingHoursConfig?.overtimeMultiplier || 1.5;
            const otGraceMinutes = workingHoursConfig?.overtimeGraceMinutes || 0;
            const standWorkingHours = workingHoursConfig?.standardWorkingHours || 9;
            const lateDaysAllowed = workingHoursConfig?.lateDaysAllowed || 0;
            const latePenaltyType = workingHoursConfig?.latePenaltyType || 'None';
            const latePenaltyFreq = workingHoursConfig?.latePenaltyFrequency ?? 3;

            // 2. Organization (once per org)
            const organization = await Organization.findById(currentOrgID);
            const useShifts = getModuleToggle(organization, 'shiftsEnabled', { legacyPath: 'shiftsEnabled' });

            // 2a. StatutoryConfig (once per org — reused for every employee in this org)
            // Falls back to parent-org config if current org has none (inheritance pattern).
            //
            // §7: this is already correct, and provably so rather than incidentally —
            // `currentOrgID` is the grouping key from `employeesByOrg` above (line ~2388:
            // `emp.organizationID`), i.e. every employee's LEGAL/home org, and `statutoryOrgID`
            // is an unconditional alias of the legal org (never branches, no enum). So this one
            // lookup is exactly right for every employee in the group. Deliberately NOT switched
            // to a per-employee `bulkAssignments.get(id).statutoryOrgID` lookup: that would cost
            // N config fetches instead of 1 per org for zero correctness benefit. If the grouping
            // key above ever changes to something other than the legal org, this guarantee breaks
            // silently — re-check this comment against that grouping key before changing it.
            const { config: orgStatutoryConfig } = await findStatutoryConfigWithFallback(currentOrgID);

            // 2b. Tax config + batch-fetch approved tax declarations for all employees in this org+FY
            const bulkFY = month <= 3 ? `${year-1}-${String(year).slice(2)}` : `${year}-${String(year+1).slice(2)}`;
            const bulkTaxCfg = await getTaxConfig(bulkFY);
            const allTaxDeclarations = await TaxDeclaration.find({
                organizationID: currentOrgID,
                financialYear: bulkFY,
                // Include 'Proof Pending' — approved amounts apply provisionally (see single-calc note).
                status: { $in: ['Approved', 'Partially Approved', 'Proof Pending', 'Proof Verified'] }
            }).lean();
            const taxDeclMap = new Map(allTaxDeclarations.map(d => [d.employee.toString(), d]));

            // Build default shift info from WorkingHours
            let defaultShiftInfo = null;
            if (workingHoursConfig) {
                const workingDaysIndices = [];
                const sampleDate = new Date(year, month - 1, 1);
                for (let dayIndex = 0; dayIndex < 7; dayIndex++) {
                    const testDate = new Date(sampleDate);
                    testDate.setDate(testDate.getDate() + (dayIndex - testDate.getDay() + 7) % 7);
                    if (!workingHoursConfig.isWeeklyOff(testDate)) workingDaysIndices.push(dayIndex);
                }
                defaultShiftInfo = { shiftName: 'Standard', shiftCode: 'STD', startTime: '09:00', endTime: '18:00', color: '#808080', daysOfWeek: workingDaysIndices, shiftId: null };
            }

            // 3. Holidays for this org's employees (once per org, per-EMPLOYEE calendar).
            // Deputation-aware: a deputed employee's holidays must come from their WORKING
            // org, not their home org — mirrored here by shimming organizationID to
            // bulkAssignments' resolved workingOrgID before building the index, which
            // replaces the old lazy `holidaysCache` (one refetch per distinct working org
            // the first time it was hit) with a single batched call up front.
            const holidayShimEmployees = currentEmployees.map(e => {
                const eff = bulkAssignments.get(String(e._id));
                const workingOrgID = eff?.workingOrgID || e.organizationID?._id || e.organizationID;
                return workingOrgID && String(workingOrgID) !== String(e.organizationID?._id || e.organizationID)
                    ? { _id: e._id, organizationID: workingOrgID, department: e.department, designation: e.designation, workLocation: e.workLocation }
                    : e;
            });
            const holidayIndex = await buildHolidayIndex(holidayShimEmployees, startDate, endDate);

            // 4. All Salaries for this org â€” bulk fetch, keep latest per employee
            const allSalaries = await Salary.find({ organizationID: currentOrgID, employee: { $in: empIds } });
            const salaryMap = new Map();
            for (const sal of allSalaries) {
                const key = sal.employee.toString();
                if (!salaryMap.has(key) || sal.createdAt > salaryMap.get(key).createdAt) salaryMap.set(key, sal);
            }

            // 5. All Incentives for this month+year+org (org-scoped to prevent cross-org leakage after transfer)
            // A single employee can have MULTIPLE rows (one per type) — raw docs only, grouped
            // per employee; resolved to amount/breakdown INSIDE computeEmployeeSalaryCore
            // (Daily/AutoAttendance-type docs need presentDays, known only after the engine runs).
            const allIncentives = await Incentive.find({ employee: { $in: empIds }, organizationID: currentOrgID, month, year }).lean();
            const incentiveDocsMap = new Map();
            for (const i of allIncentives) {
                const key = i.employee.toString();
                const arr = incentiveDocsMap.get(key) || [];
                arr.push(i);
                incentiveDocsMap.set(key, arr);
            }

            // 6. All EmployeeShifts (once per org)
            const allShiftAssignments = await EmployeeShift.find({
                employeeID: { $in: empIds },
                isActive: true,
                effectiveFrom: { $lte: endDate },
                $or: [{ effectiveTo: null }, { effectiveTo: { $gte: startDate } }]
            }).populate('shiftID').populate('rotationPattern.shiftID');
            const assignmentMap = new Map();
            for (const a of allShiftAssignments) assignmentMap.set(a.employeeID.toString(), a);

            // 7. All ShiftSchedule overrides for the month (once per org)
            const allShiftSchedules = await ShiftSchedule.find({
                employeeID: { $in: empIds },
                date: { $gte: startDate, $lte: endDate }
            }).populate('shiftID');
            const scheduleMap = new Map();
            for (const s of allShiftSchedules) {
                const eKey = s.employeeID.toString();
                if (!scheduleMap.has(eKey)) scheduleMap.set(eKey, new Map());
                scheduleMap.get(eKey).set(normalizeDate(s.date).getTime(), s.shiftID);
            }

            // 8. All Attendance for employees in this org+month
            // Query by employee IDs (not org) so transferred employees' attendance is always found
            const allAttendance = await Attendance.find({
                employee: { $in: empIds },
                date: { $gte: startDate, $lte: endDate }
            });
            const attendanceApprovalEnabled = workingHoursConfig?.attendanceApprovalEnabled || false;
            const attendanceMap = new Map();    // salary-eligible attendance (approval-filtered)
            const pendingAttendanceMap = new Map(); // has logs but not approved (display only)
            for (const rec of allAttendance) {
                const key = rec.employee.toString();
                const countsForSalary = !attendanceApprovalEnabled || rec.approvalDetails?.status === 'Approved';
                if (countsForSalary) {
                    if (!attendanceMap.has(key)) attendanceMap.set(key, []);
                    attendanceMap.get(key).push(rec);
                } else if (rec.logs?.length > 0) {
                    if (!pendingAttendanceMap.has(key)) pendingAttendanceMap.set(key, []);
                    pendingAttendanceMap.get(key).push(rec);
                }
            }

            // 9. All Leaves for this org+month (once per org)
            // Superset at the DB — the set that counts is per EMPLOYEE (their leave-policy
            // org's mode), so it is narrowed when `empLeaves` is picked out below.
            const allLeaves = await Leave.find({
                employee: { $in: empIds },
                status: { $in: ON_LEAVE_STATUSES },
                $or: [
                    { startdate: { $gte: startDate, $lte: endDate } },
                    { enddate: { $gte: startDate, $lte: endDate } },
                    { startdate: { $lte: startDate }, enddate: { $gte: endDate } }
                ]
            }).populate('leaveType');
            const leaveMap = new Map();
            for (const lv of allLeaves) {
                const key = lv.employee.toString();
                if (!leaveMap.has(key)) leaveMap.set(key, []);
                leaveMap.get(key).push(lv);
            }

            // 10. All Loans (once per org)
            const allLoans = await Loan.find({
                employee: { $in: empIds },
                status: 'Disbursed',
                remainingBalance: { $gt: 0 },
                'startDate.year': { $lte: year }
            });
            const eligibleLoans = allLoans.filter(l => {
                if (l.isPaused) return false;
                if (!l.startDate) return true;
                if (l.startDate.year < year) return true;
                return l.startDate.year === year && l.startDate.month <= month;
            });

            // 11. All SalarySet configs (hierarchical + referenced)
            const allReferencedSetIds = new Set();
            for (const sal of allSalaries) {
                if (sal.salarySets) {
                    for (const s of sal.salarySets) {
                        if (s.set) allReferencedSetIds.add(String(s.set));
                    }
                }
            }
            // Deputation allowance earning heads (§8) — may not be part of any employee's
            // own salary structure (the HOST or a shared org's component), so without this
            // configMap would not resolve them for anyone deputed in this org group.
            for (const assignment of bulkAssignments.values()) {
                const compID = assignment?.deputation?.allowanceComponentID;
                if (compID) allReferencedSetIds.add(String(compID));
            }

            // Include ancestor-org SalarySets (hierarchy inheritance)
            const bulkAncestorOrgIDs = await fetchAncestorOrganizationIds(currentOrgID);
            const allSalarySetConfigs = await SalarySet.find({
                $or: [
                    { organizationID: { $in: [currentOrgID, ...bulkAncestorOrgIDs] } },
                    { isSystemDefault: true },
                    { _id: { $in: Array.from(allReferencedSetIds) } }
                ],
                isActive: true
            });
            const allConfigMap = new Map(allSalarySetConfigs.map(s => [String(s._id), s]));

            // 12. Leave types for auto-leave-priority deduction (once per org, hierarchy-aware)
            const bulkOrgLeaveTypes = await LeaveType.find({
                $or: [{ organizationID: { $in: [currentOrgID, ...bulkAncestorOrgIDs] } }, { isSystemDefault: true }],
                isActive: true
            }).lean();
            const bulkNameToLeaveType = new Map();
            for (const lt of bulkOrgLeaveTypes) {
                bulkNameToLeaveType.set((lt.name || "").toUpperCase(), lt);
            }

            // Build in-memory shift resolver
            const resolveShift = buildShiftResolver(scheduleMap, assignmentMap);

            //  PROCESS EMPLOYEES IN BATCHES OF 50 
            const BATCH_SIZE = 50;
            for (let i = 0; i < currentEmployees.length; i += BATCH_SIZE) {
                const batch = currentEmployees.slice(i, i + BATCH_SIZE);
                const batchEmpIds = batch.map(e => e._id);

                // Fetch existing calculations for preservation.
                // No organizationID filter — for deputized employees the calc may be stored
                // under billingOrgID (different from homeOrgID / currentOrgID).
                const existingBatchCalcs = await SalaryCalculation.find({
                    employee: { $in: batchEmpIds },
                    month,
                    year
                });
                // Keyed to an ARRAY, not a single doc: a pre-deputation duplicate can exist
                // under the home org alongside one under the billing org. The correct doc is
                // picked per-employee below, once that employee's billing org is known.
                const existingBatchMap = new Map();
                for (const c of existingBatchCalcs) {
                    const k = c.employee.toString();
                    if (!existingBatchMap.has(k)) existingBatchMap.set(k, []);
                    existingBatchMap.get(k).push(c);
                }

                for (const employee of batch) {
                    try {
                        const existingCandidatesBulk = existingBatchMap.get(employee._id.toString()) || [];
                        const lockedBulkCandidate = existingCandidatesBulk.find(c => c.isLocked);
                        if (lockedBulkCandidate) {
                            // Same manual-trigger true-up as the single-employee path (see that
                            // handler's isLocked branch) — a bulk Calculate on a month with
                            // locked, elapsed, unreconciled rows shouldn't just report them as
                            // failures when this is exactly what they need. A locked row with
                            // nothing to true-up keeps the original failure reporting unchanged.
                            const trueUpEligible = (lockedBulkCandidate.notYetElapsedDays || 0) > 0 && !lockedBulkCandidate.trueUpProcessedAt
                                && isPeriodFullyElapsed(lockedBulkCandidate.month, lockedBulkCandidate.year);
                            if (trueUpEligible) {
                                try {
                                    await runTrueUpForCalc(lockedBulkCandidate, { createdBy: req.AdminId || req.HRid || req.EMid || req.userId, createdByModel: req.AdminId ? 'Admin' : req.HRid ? 'HumanResources' : 'Employee' });
                                    totalSkipped++;
                                } catch (trueUpErr) {
                                    console.error(`[BULK-JOB] true-up failed for employee ${employee._id}:`, trueUpErr.message);
                                    totalFailed++;
                                    allErrors.push({ employeeID: employee._id, employeeName: `${employee.firstname}${employee.lastname ? ' ' + employee.lastname : ''}`, reason: `True-up failed: ${trueUpErr.message}` });
                                }
                                continue;
                            }
                            totalFailed++;
                            allErrors.push({ employeeID: employee._id, employeeName: `${employee.firstname}${employee.lastname ? ' ' + employee.lastname : ''}`, reason: 'Calculation is locked and cannot be recalculated' });
                            continue;
                        }
                        const latestSalary = salaryMap.get(employee._id.toString());
                        if (!latestSalary) { totalFailed++; allErrors.push({ employeeID: employee._id, employeeName: `${employee.firstname}${employee.lastname ? ' ' + employee.lastname : ''}`, reason: 'No salary record found' }); continue; }

                        // Same pre-hike guard as single-calc path: if a revision's effectiveFrom
                        // is after this calculation month, revert to old salary structure.
                        const _bulkCalcMonthEnd = new Date(year, month, 0, 23, 59, 59, 999);
                        const _bulkPreHikeRevision = await SalaryRevision.findOne({
                            employee: employee._id,
                            status: { $in: ["Approved", "Applied"] },
                            effectiveFrom: { $gt: _bulkCalcMonthEnd }
                        }).sort({ effectiveFrom: 1 }).lean();
                        if (_bulkPreHikeRevision) {
                            latestSalary.salarySets = _bulkPreHikeRevision.oldSalarySets;
                            latestSalary.basicpay   = _bulkPreHikeRevision.oldCTC;
                            latestSalary.netpay     = _bulkPreHikeRevision.oldCTC;
                            latestSalary.bonuses    = 0;
                            latestSalary.deductions = 0;
                            // Same reason as the single-calc path above: the old components are
                            // percentages OF the old total.
                            latestSalary.totalSalary = _bulkPreHikeRevision.oldTotalSalary || _bulkPreHikeRevision.oldCTC || 0;
                        }

                        // --- Per-Employee Effective Org (Deputation Support) ---
                        // Read from the map resolved once per org above, not resolved here.
                        const empEffective = bulkAssignments.get(String(employee._id));
                        const empWorkingOrgIDStr = String(empEffective?.workingOrgID || employee.organizationID?._id || employee.organizationID);
                        const empBillingOrgID = empEffective?.payrollOrgID || null;
                        const empIsDeputed = empEffective?.isDeputed || false;
                        const { amount: empDeputationAllowanceAmount, componentID: empDeputationAllowanceComponentID } =
                            resolveDeputationAllowance(empEffective?.deputation, month, year);
                        const homeOrgID = employee.organizationID?._id || employee.organizationID;

                        // Now that the billing org is known, pick the right existing doc:
                        // prefer one already under the target org, else the pre-deputation doc
                        // (whose organizationID gets migrated on save below).
                        const bulkTargetOrgID = (empBillingOrgID || homeOrgID).toString();
                        const existingCalc =
                            existingCandidatesBulk.find(c => c.organizationID?.toString() === bulkTargetOrgID) ||
                            existingCandidatesBulk[0] ||
                            null;

                        // Which approval levels count as on-leave follows the LEAVE-POLICY org
                        // (§3 `leavePolicyOwner`) — a different axis from the working org below.
                        const empLeavePolicyOrgIDStr = String(empEffective?.leavePolicyOrgID || homeOrgID);
                        if (!whcCache.has(empLeavePolicyOrgIDStr)) {
                            whcCache.set(empLeavePolicyOrgIDStr, await WorkingHours.getActiveConfig(empLeavePolicyOrgIDStr));
                        }
                        const empOnLeaveStatuses = getOnLeaveStatuses(whcCache.get(empLeavePolicyOrgIDStr));

                        let empWHC = workingHoursConfig;
                        if (empIsDeputed && empWorkingOrgIDStr !== currentOrgID.toString()) {
                            if (!whcCache.has(empWorkingOrgIDStr)) {
                                whcCache.set(empWorkingOrgIDStr, await WorkingHours.getActiveConfig(empWorkingOrgIDStr));
                            }
                            empWHC = whcCache.get(empWorkingOrgIDStr);
                        }
                        // Already resolved on the employee's (deputation-aware) working org
                        // by holidayIndex above — mandatory + optional, same shape the old
                        // per-org `holidays` array had.
                        const empHolidays = holidayIndex.listFor(employee._id);

                        const allAttendanceRecords = attendanceMap.get(employee._id.toString()) || [];
                        const pendingAttendanceDates = (pendingAttendanceMap.get(employee._id.toString()) || []).map(r => r.date);
                        const empLeaves = (leaveMap.get(employee._id.toString()) || [])
                            .filter(lv => empOnLeaveStatuses.includes(lv.status));

                        // Working days (no DB calls — uses pre-fetched data)
                        let { workingDays: totalWorkingDays, workingDates, weeklyOffs, weeklyOffDates, halfWeeklyOffDates, nonEmploymentDays, preEligibilityWeeklyOffDates } =
                            await calculateWorkingDaysFromMaps(employee, month, year, empWorkingOrgIDStr, empHolidays, resolveShift, empWHC, useShifts);

                        if (totalWorkingDays <= 0) { totalFailed++; allErrors.push({ employeeID: employee._id, employeeName: `${employee.firstname}${employee.lastname ? ' ' + employee.lastname : ''}`, reason: 'No working days in month' }); continue; }

                        let _bulkPrefetchedReimbursements = [];
                        let _bulkCategoryFlagMap = new Map();
                        let _bulkTaxableReimbursementPrefetch = 0;
                        try {
                            const _bulkExistingCalcId = existingCalc?._id || null;
                            _bulkPrefetchedReimbursements = await Reimbursement.find({
                                employee: employee._id,
                                $or: [
                                    { status: 'HR Approved' },
                                    { status: 'Settled', settledInCalcID: _bulkExistingCalcId }
                                ]
                            }).lean();
                            if (_bulkPrefetchedReimbursements.length > 0) {
                                const _bulkUniqueCats = [...new Set(_bulkPrefetchedReimbursements.map(r => r.category))];
                                const _bulkCatDocs = await ReimbursementCategory.find({
                                    name: { $in: _bulkUniqueCats },
                                    $or: [{ organizationID: employee.organizationID }, { isSystemDefault: true }]
                                }).select('name isTaxable includeInSalaryCalc').lean();
                                for (const c of _bulkCatDocs) {
                                    _bulkCategoryFlagMap.set(c.name, {
                                        isTaxable: c.isTaxable === true,
                                        includeInSalaryCalc: c.includeInSalaryCalc !== false
                                    });
                                }
                                for (const r of _bulkPrefetchedReimbursements) {
                                    const flags = _bulkCategoryFlagMap.get(r.category);
                                    if (flags && !flags.includeInSalaryCalc) continue;
                                    if (flags?.isTaxable) _bulkTaxableReimbursementPrefetch += r.approvedAmount || r.amount;
                                }
                            }
                        } catch (_bulkReimbursPrefetchErr) {
                            // Non-fatal — fall back to 0 taxable adjustment; reimbursements will still be included but without taxable TDS impact
                            console.error("[BulkSalaryCalc] Reimbursement category prefetch error (non-fatal):", _bulkReimbursPrefetchErr.message);
                        }

                        const bulkRevProrata = await getMidMonthRevisionProrata(employee._id, month, year, totalDaysInMonth);
                        const empShiftInfo = assignmentMap.get(employee._id.toString())?.shiftID || defaultShiftInfo;
                        const { calcData, compOffChanged } = await computeEmployeeSalaryCore(employee, month, year, {
                            workingHoursConfig: empWHC,
                            holidays: empHolidays,
                            latestSalary,
                            workingDaysResult: { totalWorkingDays, workingDates, weeklyOffs, weeklyOffDates, halfWeeklyOffDates, nonEmploymentDays, preEligibilityWeeklyOffDates },
                            attendanceRecords: allAttendanceRecords,
                            pendingAttendanceDates,
                            resolveShift,
                            leaveRecords: empLeaves,
                            onLeaveStatuses: empOnLeaveStatuses,
                            leaveTypesByName: bulkNameToLeaveType,
                            loans: eligibleLoans.filter(l => l.employee.toString() === employee._id.toString()),
                            incentiveDocs: incentiveDocsMap.get(employee._id.toString()) || [],
                            deputationAllowanceAmount: empDeputationAllowanceAmount,
                            deputationAllowanceComponentID: empDeputationAllowanceComponentID,
                            configMap: allConfigMap,
                            existingCalculation: existingCalc || null,
                            orgID: homeOrgID,
                            billingOrgID: empBillingOrgID?.toString(),
                            isDeputed: empIsDeputed,
                            statutoryConfig: orgStatutoryConfig,
                            taxDeclaration: taxDeclMap.get(employee._id.toString()) || null,
                            revProrata: bulkRevProrata,
                            reimbursements: _bulkPrefetchedReimbursements,
                            reimbursementCategoryFlagMap: _bulkCategoryFlagMap,
                            taxableReimbursementPrefetch: _bulkTaxableReimbursementPrefetch,
                            shiftInfo: empShiftInfo,
                            taxCfg: bulkTaxCfg,
                        });

                        // Persist Daily/AutoAttendance incentives' resolved amount/dayCount back
                        // onto their source Incentive docs — same reasoning as the single-Calculate
                        // path (display/audit only; the engine re-resolves from presentDays fresh
                        // on every run).
                        // Matched by _incentiveDocId, NOT array position — see the identical note
                        // on the single-Calculate path above.
                        const empIncentiveDocs = incentiveDocsMap.get(employee._id.toString()) || [];
                        const empResolvedByDocId = new Map(
                            (calcData.incentiveBreakdown || [])
                                .filter(r => r._incentiveDocId)
                                .map(r => [String(r._incentiveDocId), r])
                        );
                        const empAutoAttendanceOps = empIncentiveDocs
                            .filter(doc => doc.isAutoAttendance && empResolvedByDocId.has(String(doc._id)))
                            .map(doc => {
                                const resolved = empResolvedByDocId.get(String(doc._id));
                                return {
                                    updateOne: {
                                        filter: { _id: doc._id },
                                        update: { $set: { amount: resolved.amount, dayCount: resolved._resolvedDayCount } }
                                    }
                                };
                            });
                        if (empAutoAttendanceOps.length > 0) await Incentive.bulkWrite(empAutoAttendanceOps);

                        // Update by _id (not by an org-scoped filter) so a pre-deputation doc is
                        // reused and migrated instead of a second doc being upserted alongside it.
                        const savedBulkCalc = existingCalc
                            ? await SalaryCalculation.findByIdAndUpdate(
                                existingCalc._id,
                                { $set: { ...calcData, organizationID: empBillingOrgID || employee.organizationID } },
                                { new: true }
                            )
                            : await SalaryCalculation.create({
                                employee: employee._id, month, year,
                                organizationID: empBillingOrgID || employee.organizationID,
                                ...calcData
                            });

                        // Preserve a prior manual LOP override AND/OR applied Comp-Off across this
                        // bulk recalculate — see the matching comment in HandleCalculateMonthlySalary
                        // for why this is required (calcData's fresh lopDays silently overwrites the
                        // override otherwise, and a stranded Comp-Off spend would show no effect).
                        const priorBulkCompOffDays = existingCalc?.compOffApplied?.days || 0;
                        if (existingCalc?.manualLopDays != null || priorBulkCompOffDays > 0) {
                            await applyRevisionToCalculation(
                                savedBulkCalc,
                                {
                                    manualLopDays: existingCalc.manualLopDays,
                                    manualLopReason: existingCalc.manualLopReason,
                                    compOffDays: priorBulkCompOffDays,
                                    compOffReason: existingCalc.compOffApplied?.reason,
                                    forceFreshTDS: true
                                },
                                existingCalc.manualLopSetBy
                            );
                            await savedBulkCalc.save();
                        }

                        // Flip settled revisions to Applied — same rule as the single-calc path.
                        await markRevisionsApplied(employee._id, month, year);

                        /*
                        // Removed: Arrears, Reimbursements, and Loans are no longer mutated during calculation. They are mutated in HandleLockSalary (Draft vs Commit pattern).
                        // Mark PENDING arrears as INCLUDED
                        if (bulkPendingArrears.length > 0) {
                            try {
                                await Arrear.updateMany(
                                    { _id: { $in: bulkPendingArrears.map(a => a._id) } },
                                    {
                                        status: 'INCLUDED',
                                        includedInCalcID: savedBulkCalc._id,
                                        includedInMonth: month,
                                        includedInYear: year
                                    }
                                );
                            } catch (_) {}
                        }

                        // Mark HR-approved reimbursements as Settled (bulk)
                        if (bulkReimbursementBreakdown.length > 0) {
                            try {
                                await Reimbursement.updateMany(
                                    { _id: { $in: bulkReimbursementBreakdown.map(r => r.reimbursementId) }, status: 'HR Approved' },
                                    { status: 'Settled', settledInMonth: month, settledInYear: year, settledInCalcID: savedBulkCalc._id }
                                );
                            } catch (_) {}
                        }
                        */

                        if (compOffChanged) await employee.save();

                        totalProcessed++;

                    } catch (empError) {
                        console.error(`[BULK-JOB][${jobId}] Error for ${employee._id}:`, empError.message);
                        totalFailed++;
                        allErrors.push({ employeeID: employee._id, employeeName: `${employee.firstname}${employee.lastname ? ' ' + employee.lastname : ''}`, reason: empError.message });
                    }
                } // end batch employee loop

                // Update progress after each batch
                await SalaryJob.findByIdAndUpdate(jobId, {
                    processed: totalProcessed,
                    failed: totalFailed,
                    skipped: totalSkipped,
                    errors: allErrors.slice(-50) // keep last 50 errors max
                });

                // Small yield between batches to not starve the event loop
                await new Promise(resolve => setImmediate(resolve));

            } // end batch loop

        } catch (orgError) {
            console.error(`[BULK-JOB][${jobId}] Org ${currentOrgID} error:`, orgError.message);
            // Mark all employees of this org as failed
            const orgEmpCount = employeesByOrg[currentOrgID].length;
            totalFailed += orgEmpCount;
        }

    } // end org loop

    // Mark job complete
    const finalStatus = totalFailed === 0 ? 'Completed' : totalProcessed > 0 ? 'PartialSuccess' : 'Failed';
    await SalaryJob.findByIdAndUpdate(jobId, {
        status: finalStatus,
        processed: totalProcessed,
        failed: totalFailed,
        skipped: totalSkipped,
        errors: allErrors.slice(-50),
        completedAt: new Date()
    });

    console.log(`[BULK-JOB][${jobId}] Done. Processed: ${totalProcessed}, Failed: ${totalFailed}, Skipped (true-up): ${totalSkipped}`);
};

// POST /api/v1/salary-calculation/bulk-calculate
// Responds immediately with jobId, kicks off background processing
export const HandleBulkCalculateSalary = async (req, res) => {
    try {
        const { month, year, organizationID, employeeIDs } = req.body;

        if (!month || !year) {
            return res.status(400).json({ success: false, message: 'month and year are required' });
        }
        if (month < 1 || month > 12) {
            return res.status(400).json({ success: false, message: 'Month must be between 1 and 12' });
        }
        // Same future-period rule as the single-employee path — a bulk run over an
        // unstarted month would write a 100%-LOP record for every employee at once.
        if (isFuturePeriod(Number(month), Number(year))) {
            return res.status(400).json({ success: false, message: 'Salary cannot be calculated for a future month. Pick the current month or an earlier one.' });
        }

        // Determine Organization IDs (support hierarchy)
        let orgIDs = [];
        if (req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            const userHierarchyIds = [...(await resolveScopedOrgIds(req))];
            if (organizationID) {
                if (!userHierarchyIds.includes(organizationID.toString())) {
                    return res.status(403).json({ success: false, message: 'Not authorized for this organization' });
                }
                // Include target organization and all its descendants
                const subDescendants = await fetchDescendantOrganizationIds(organizationID);
                orgIDs = [organizationID.toString(), ...subDescendants];
            } else {
                orgIDs = userHierarchyIds;
            }
        } else {
            if (!organizationID) return res.status(400).json({ success: false, message: 'organizationID is required' });
            // Admin role: Include target organization and all its descendants
            const subDescendants = await fetchDescendantOrganizationIds(organizationID);
            orgIDs = [organizationID.toString(), ...subDescendants];
        }

        const monthStartDate = new Date(year, month - 1, 1);
        // Multi-select "Employee" filter: narrow the batch to an explicit set instead of the
        // whole org. Applied via `_id: {$in}` ANDed with the org-scope conditions below (never
        // standalone), so it can only narrow — an id outside the caller's authorized org(s)
        // simply matches nothing rather than granting access.
        const hasEmployeeIdFilter = Array.isArray(employeeIDs) && employeeIDs.length > 0;

        // payrollApplicable:false (owners/directors who draw no salary) are excluded
        // here rather than in the list queries below — generation must not create a
        // ₹0 record for them, but any record they legitimately have from a period
        // when they WERE payrolled must stay visible in history.
        const empQuery = buildPayrollEmployeeQuery({
            monthStartDate,
            extra: {
                organizationID: { $in: orgIDs },
                ...(hasEmployeeIdFilter ? { _id: { $in: employeeIDs } } : {}),
            }
        });

        // `deputations.*` is no longer populated (Phase 1) — org resolution for this batch
        // happens once per org via `resolveAssignmentsBulkForMonth` further down, which reads
        // `organizationID`/`salaryOrganizationID` off the employee doc, not the deprecated array.
        let employees = await Employee.find(empQuery)
            .populate('department', 'name ot_enabled')
            .populate('designation', 'name ot_enabled');

        // Also include employees from OTHER orgs whose payroll resolves to these orgs via a
        // deputation. `payrollScopedEmployeeIDs` replaced the old `$elemMatch` fragment in
        // Phase 1: it RESOLVES first (§5.2) and only then matches the org, so an employee
        // whose month is billed elsewhere by a superseding deputation is no longer pulled
        // into this run and computed under a different org. It also builds its month window
        // with Date.UTC, in the same code path the resolver uses (§12.7).
        const deputedEmployeeIDs = await payrollScopedEmployeeIDs(orgIDs, month, year);
        const scopedDeputedEmployeeIDs = hasEmployeeIdFilter
            ? deputedEmployeeIDs.filter(id => employeeIDs.map(String).includes(String(id)))
            : deputedEmployeeIDs;
        const deputedFromOtherOrgs = await Employee.find(buildPayrollEmployeeQuery({
            monthStartDate,
            extra: {
                organizationID: { $nin: orgIDs },
                _id: { $in: scopedDeputedEmployeeIDs }
            }
        }))
            .populate('department', 'name ot_enabled')
            .populate('designation', 'name ot_enabled');

        const existingEmpIds = new Set(employees.map(e => e._id.toString()));
        for (const depEmp of deputedFromOtherOrgs) {
            if (!existingEmpIds.has(depEmp._id.toString())) employees.push(depEmp);
        }
        await fillDeputedHostFields(employees);

        // Prevent calculation if employee's exitDate or lastWorkingDay is before the calculation month
        employees = employees.filter(emp => {
            const effectiveExitDate = emp.exitDate || emp.lastWorkingDay;
            if (effectiveExitDate && new Date(effectiveExitDate) < monthStartDate) return false;
            return true;
        });

        // Employees whose pay this month is already settled via an Approved/Paid Full & Final
        // Settlement — skip them here rather than let a bulk run silently double-pay them.
        // Surfaced (not hidden) in the response below so HR sees why someone was excluded.
        const monthEndDate = new Date(year, month, 0, 23, 59, 59, 999);
        const ffsCoveredIds = await getFFSCoveredEmployeeIds(monthStartDate, monthEndDate);
        const skippedForFFS = [];
        if (ffsCoveredIds.size > 0) {
            employees = employees.filter(emp => {
                if (ffsCoveredIds.has(emp._id.toString())) {
                    skippedForFFS.push({ employeeID: emp._id, name: `${emp.firstname || ''} ${emp.lastname || ''}`.trim() });
                    return false;
                }
                return true;
            });
        }

        if (employees.length === 0) {
            return res.status(404).json({ success: false, message: 'No active employees found', skippedForFFS });
        }

        // Create job record
        const job = await SalaryJob.create({
            triggeredBy: (req.HRid || req.AdminId || 'unknown').toString(),
            triggerRole: req.AdminId ? 'Admin' : 'HR',
            month,
            year,
            organizationIDs: orgIDs,
            status: 'Processing',
            totalEmployees: employees.length,
            startedAt: new Date()
        });

        // Respond immediately HTTP request is DONE here
        res.status(202).json({
            success: true,
            message: `Salary calculation started for ${employees.length} employees. Track progress with the jobId.`,
            jobId: job._id,
            totalEmployees: employees.length,
            skippedForFFS
        });

        // Background processing runs AFTER response is sent
        setImmediate(() => {
            processBulkSalaryJob(job._id, employees, orgIDs, month, year, req)
                .catch(err => {
                    console.error(`[BULK-JOB][${job._id}] Unhandled error:`, err.message);
                    SalaryJob.findByIdAndUpdate(job._id, { status: 'Failed', completedAt: new Date() }).catch(() => {});
                });
        });

    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// GET /api/v1/salary-calculation/bulk-job-status/:jobId
// Frontend polls this to get live progress
export const HandleGetBulkJobStatus = async (req, res) => {
    try {
        const { jobId } = req.params;
        const job = await SalaryJob.findById(jobId).lean();

        if (!job) {
            return res.status(404).json({ success: false, message: 'Job not found or expired' });
        }

        // Skipped rows are settled too (locked payroll, nothing to apply) — leaving them out
        // stalls a Revise job's bar short of 100% even after it has finished.
        const progressPercent = job.totalEmployees > 0
            ? Math.round(((job.processed + job.failed + (job.skipped || 0)) / job.totalEmployees) * 100)
            : 0;

        return res.status(200).json({
            success: true,
            data: {
                jobId: job._id,
                jobType: job.jobType || 'Calculate',
                status: job.status,           // Queued | Processing | Completed | Failed | PartialSuccess
                totalEmployees: job.totalEmployees,
                processed: job.processed,
                failed: job.failed,
                skipped: job.skipped || 0,
                progressPercent,
                errors: job.errors || [],
                startedAt: job.startedAt,
                completedAt: job.completedAt
            }
        });

    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// Get salary calculation report

export const HandleGetSalaryCalculationReport = async (req, res) => {
    try {
        const { employeeID } = req.params;
        const { month, year } = req.query;

        if (!month || !year) {
            return res.status(400).json({
                success: false,
                message: "month and year are required"
            });
        }

        const orgID = req.ORGID || req.query.organizationID;

        const query = {
            employee: employeeID,
            month: parseInt(month),
            year: parseInt(year)
        };

        if (orgID && orgID !== "all") {
            // Scoped caller: own tree ∪ grant. Admin naming an org: that org + descendants.
            const orgTree = req.ORGID
                ? [...(await resolveScopedOrgIds(req))]
                : [orgID.toString(), ...(await fetchDescendantOrganizationIds(orgID))];

            // §7.1: this endpoint only ever matched `SalaryCalculation.organizationID` (the
            // PAYROLL org) against the caller's tree — a deputed-in employee paid elsewhere
            // was already invisible here by default, which happens to match the flag's
            // default (hidden) but never respects it when an org turns it ON. Resolve this
            // one employee's assignment for the requested month and widen only when the
            // caller is the legal employer, the payroll owner, or an authorized host.
            const employee = await Employee.findById(employeeID).select('organizationID salaryOrganizationID').lean();
            const assignment = employee ? await resolveAssignmentForMonth(employee, parseInt(month), parseInt(year)) : null;
            const inTree = (id) => id && orgTree.includes(id.toString());
            const hostAuthorized = assignment?.isDeputed
                && inTree(assignment.workingOrgID)
                && !inTree(assignment.payrollOrgID)
                && await resolveInheritedOrgFlag(assignment.workingOrgID.toString(), 'showDeputedSalaryToHost', false);

            if (!hostAuthorized) {
                query.organizationID = { $in: orgTree };
            }
            // else: leave organizationID unrestricted — the employee/month/year match alone
            // is sufficient, since the host's authorization was just proven above.
        }

        const calculation = await SalaryCalculation.findOne(query)
            .populate({
                path: 'employee',
                select: 'firstname lastname empCode email contactnumber department designation',
                populate: [
                    { path: 'department', select: 'name' },
                    { path: 'designation', select: 'name' }
                ]
            });

        if (!calculation) {
            return res.status(404).json({
                success: false,
                message: "Salary calculation not found for this employee and month"
            });
        }

        return res.status(200).json({
            success: true,
            message: "Salary calculation report retrieved successfully",
            data: calculation
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: error.message
        });
    }
};


export const HandleGetSalaryCalculations = async (req, res) => {
    try {
        const { month, year, employeeID, organizationID } = req.query;
        const query = {};
        // Hierarchy Support: If HR is logged in, use their hierarchy
        if (req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            const userHierarchyIds = [...(await resolveScopedOrgIds(req))];

            if (organizationID) {
                // If a specific org is requested, verify it's in user's hierarchy
                if (userHierarchyIds.includes(organizationID.toString())) {
                    // Fetch descendants of the requested organization to include them in results
                    const subDescendants = await fetchDescendantOrganizationIds(organizationID);
                    query.organizationID = { $in: [organizationID.toString(), ...subDescendants] };
                } else {
                    return res.status(403).json({
                        success: false,
                        message: "You are not authorized to access calculations for this organization"
                    });
                }
            } else {
                // Default to entire hierarchy
                query.organizationID = { $in: userHierarchyIds };
            }
        } else if (organizationID && organizationID !== "all") {
            // Admin or other role providing organizationID
            const subDescendants = await fetchDescendantOrganizationIds(organizationID);
            query.organizationID = { $in: [organizationID.toString(), ...subDescendants] };
        }

        if (month) {
            query.month = parseInt(month);
        }

        if (year) {
            query.year = parseInt(year);
        }

        if (employeeID) {
            query.employee = employeeID;
        } else {
            // Default to Active only if no specific employee is requested
            // This ensures dashboard and list views stay clean
            const empFilter = { status: 'Active' };
            if (query.organizationID) empFilter.organizationID = query.organizationID;
            const activeEmployees = await Employee.find(empFilter).select('_id');
            query.employee = { $in: activeEmployees.map(e => e._id) };
        }

        const calculations = await SalaryCalculation.find(query)
            .populate({
                path: 'employee',
                select: 'firstname lastname empCode email department designation joiningDate gender maritalStatus bankAccountNumber bankName panNumber uanNumber epfNumber esiNumber aadharNumber contactnumber costCenter jobGrade',
                populate: [
                    { path: 'department', select: 'name' },
                    { path: 'designation', select: 'name' },
                    { path: 'jobGrade', select: 'level' },
                ]
            })
            .sort({ year: -1, month: -1, createdAt: -1 });

        // PII_SECURITY_HARDENING_PLAN.md Workstream A Phase 2 — Session 2 re-audit resolved this
        // as a real Category C gap (populated employee carries full PII into an HR/Admin-facing
        // salary-calculations list). Verified maskResponseData against a real hydrated
        // SalaryCalculation with a populated employee sub-document before trusting this — the
        // nested-populate case wasn't covered by the earlier .lean() tests.
        // ABAC (department/cost-center/salary-band) masked PER ROW using each row's OWN
        // employee — maskResponseData matches by field name anywhere in the tree, so passing the
        // whole `calc` (not just calc.employee) into it correctly reaches BOTH the nested
        // employee's PAN/Aadhaar/bank fields AND the top-level salary figures (grossSalary,
        // netPay, ...) in one pass when band-visibility applies.
        const maskingContext = await resolveMaskingContext(req);
        const data = calculations.map(calc =>
            maskResponseData(calc, resolveMaskedFieldsForEmployee(maskingContext, calc.employee))
        );

        return res.status(200).json({
            success: true,
            message: "Salary calculations retrieved successfully",
            data
        });

    } catch (error) {
        return res.status(500).json({
            success: false,
            message: error.message
        });
    }
};

// Delete salary calculation
// export const HandleDeleteCalculation = async (req, res) => {
//     try {
//         const { calculationID } = req.params;

//         const query = { _id: calculationID };
//         if (req.ORGID) {
//             query.organizationID = req.ORGID;
//         }

//         const calculation = await SalaryCalculation.findOneAndDelete(query);

//         if (!calculation) {
//             return res.status(404).json({
//                 success: false,
//                 message: "Salary calculation not found"
//             });
//         }

//         logAction(req, "DELETE", "Salary", calculationID, "SalaryCalculation", calculation.toObject(), null, `Salary Calculation Deleted for ${calculation.month}/${calculation.year}`);

//         return res.status(200).json({
//             success: true,
//             message: "Salary calculation deleted successfully"
//         });

//     } catch (error) {
//         return res.status(500).json({
//             success: false,
//             message: error.message
//         });
//     }
// };

// Get all salary calculations with filters
// Shared by HandleGetAllCalculations (JSON list) and HandleExportRegisterOfPayment (server-side
// Excel) — both need the exact same org-scoped, deputation-aware calculation set. Duplicating this
// query-building would risk the two silently drifting (e.g. the export showing employees the list
// view correctly excludes) — see the org-scope/deputation comments inline for why each piece exists.
const fetchAllCalculationsForRequest = async (req) => {
    const { month, year, employeeID, employeeIDs, organizationID } = req.query;

    // The REQUESTED org wins over the caller's own org, so picking a child entity in the
    // filter actually narrows the list. `req.ORGID || organizationID` had it backwards:
    // an HR pinned to the group org expanded to group + every child on every selection,
    // so choosing a child still listed its siblings' employees.
    //
    // Narrowing only — the requested org must sit inside the caller's own hierarchy, or
    // this becomes a way to read another tenant's payroll by guessing an id.
    const requestedOrg = organizationID && organizationID !== "all" ? String(organizationID) : null;
    if (requestedOrg && req.ORGID) {
        // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
        const allowed = [...(await resolveScopedOrgIds(req))];
        if (!allowed.includes(requestedOrg)) {
            return { error: { status: 403, message: "You are not authorized to view this organization's payroll" } };
        }
    }

    const query = {};

        // Org scope matches on EITHER axis. A deputized employee's calc is stored under the
        // billing org, so scoping on organizationID alone makes it invisible from the home org
        // — which is where the employee actually belongs and where HR looks for them.
        //
        // resolveListOrgIds narrows correctly for BOTH callers: a scoped caller (req.ORGID)
        // gets their own tree ∪ grant INTERSECTED with the requested org's subtree, so picking
        // a child organization actually narrows the list instead of silently falling back to
        // the caller's whole tree (that fallback was the bug this replaced — picking a child
        // org had no effect for any HR/Parent-HR caller). Admin gets the requested org + its
        // descendants, or no filter at all when none is picked.
        const orgIDsArr = await resolveListOrgIds(req, requestedOrg);
        if (orgIDsArr) {
            query.$or = [
                { organizationID: { $in: orgIDsArr } },
                { homeOrganizationID: { $in: orgIDsArr } }
            ];
        }

        if (month) {
            query.month = parseInt(month);
        }

        if (year) {
            query.year = parseInt(year);
        }

        if (employeeID) {
            query.employee = employeeID;
        } else {
            if (!orgIDsArr) {
                const activeEmployees = await Employee.find({ status: 'Active' }).select('_id');
                query.employee = { $in: activeEmployees.map(e => e._id) };
            } else {
                // Home-org active employees
                const homeEmps = await Employee.find({ status: 'Active', organizationID: { $in: orgIDsArr } }).select('_id');
                const homeEmpIds = homeEmps.map(e => e._id);

                // Also include deputed employees from OTHER orgs whose payroll resolves to
                // this org for the given month (§5.4 — the resolver owns the month window,
                // so this site no longer builds server-local bounds of its own).
                const m = parseInt(month), y = parseInt(year);
                let deputedEmpIds = [];
                if (m && y) {
                    const billedHere = await payrollScopedEmployeeIDs(orgIDsArr, m, y);
                    const depEmps = await Employee.find({
                        status: 'Active',
                        organizationID: { $nin: orgIDsArr },
                        _id: { $in: billedHere }
                    }).select('_id');
                    deputedEmpIds = depEmps.map(e => e._id);
                }

                // §7.1: a HOST org that owns neither home nor payroll for a deputed-in
                // employee only sees their payroll run when `showDeputedSalaryToHost`
                // resolves true. Gated on inclusion, not redaction after the fact — a
                // SalaryCalculation row with the numbers stripped is not a meaningful thing
                // to show in a payroll table, unlike an employee-list row.
                let hostVisibleDeputedIds = [];
                if (m && y) {
                    const alreadyCounted = new Set([...homeEmpIds, ...deputedEmpIds].map(String));
                    const workingHereIds = await deputedInEmployeeIDs(orgIDsArr);
                    const candidates = workingHereIds.filter(id => !alreadyCounted.has(String(id)));
                    if (candidates.length > 0) {
                        const resolved = await resolveAssignmentsBulkForMonth(candidates, m, y);
                        const allowedCache = new Map();
                        for (const id of candidates) {
                            const r = resolved.get(String(id));
                            if (!r?.isDeputed) continue;
                            const workingKey = String(r.workingOrgID);
                            if (!allowedCache.has(workingKey)) {
                                allowedCache.set(workingKey, await resolveInheritedOrgFlag(workingKey, 'showDeputedSalaryToHost', false));
                            }
                            if (allowedCache.get(workingKey)) hostVisibleDeputedIds.push(id);
                        }
                    }
                }

                query.employee = { $in: [...homeEmpIds, ...deputedEmpIds, ...hostVisibleDeputedIds] };
            }
        }

        // Explicit multi-employee narrowing (the Employee filter's multi-select) — INTERSECTS
        // with whatever query.employee already resolved to above, never widens it, so this can't
        // be used to reach outside the org scope already enforced.
        if (employeeIDs) {
            const requested = String(employeeIDs).split(',').map(s => s.trim()).filter(Boolean);
            if (requested.length) {
                const requestedSet = new Set(requested);
                if (Array.isArray(query.employee?.$in)) {
                    query.employee = { $in: query.employee.$in.filter(id => requestedSet.has(String(id))) };
                } else if (query.employee) {
                    if (!requestedSet.has(String(query.employee))) query.employee = { $in: [] };
                } else {
                    query.employee = { $in: requested };
                }
            }
        }

        const calculations = await SalaryCalculation.find(query)
            .populate({
                path: 'employee',
                select: 'firstname lastname empCode email department designation organizationID compOffBalance joiningDate uanNumber esiNumber',
                populate: [
                    { path: 'department', select: 'name' },
                    { path: 'designation', select: 'name' },
                    { path: 'organizationID', select: 'name' }
                ]
            })
            .populate('homeOrganizationID', 'name')
            .sort({ year: -1, month: -1, createdAt: -1 })
            .lean();

        // Heal corrupt grossSalary records: if the stored grossSalary is wildly larger
        // than the sum of pro-rated Earnings in salarySetsBreakdown, it's stale from
        // pre-fix revise iterations. Recompute on the fly so the UI shows the right
        // number even before the user re-runs Calculate.
        const healed = calculations.map(c => {
            if (!Array.isArray(c.salarySetsBreakdown) || c.salarySetsBreakdown.length === 0) return c;
            const earningSum = c.salarySetsBreakdown
                .filter(s => String(s.type).toLowerCase() === 'earning')
                .reduce((sum, s) => sum + (Number(s.amount) || 0), 0);
            const monthlyMaster = c.salarySetsBreakdown
                .filter(s => String(s.type).toLowerCase() === 'earning')
                .reduce((sum, s) => sum + (Number(s.masterValue) || 0), 0);

            // Case 1: stored grossSalary exceeds master (stale pre-fix value) — recompute totals from breakdown
            if (monthlyMaster > 0 && (Number(c.grossSalary) || 0) > monthlyMaster && earningSum >= 0) {
                return {
                    ...c,
                    grossSalary: Math.round(earningSum * 100) / 100,
                    totalEarnings: Math.round((earningSum + (c.overtimePay || 0) + (c.weeklyOffWorkingPay || 0) + (c.holidayWorkingPay || 0) + (c.manualAdjustmentAmount || 0)) * 100) / 100,
                    finalPayableSalary: Math.round(Math.max(0,
                        earningSum + (c.overtimePay || 0) + (c.weeklyOffWorkingPay || 0) + (c.holidayWorkingPay || 0)
                        - (c.deduction || 0) - (c.loanDeduction || 0) - (c.statutory?.totalEmployeeStatutory || 0)
                        + (c.manualAdjustmentAmount || 0)
                    ) * 100) / 100,
                    _healed: true
                };
            }

            // Case 2: all breakdown amounts are 0 but totals are stored correctly — individual
            // amounts were not saved (engine bug). Derive them from totalEarnings / masterValue ratio.
            const storedEarnings = Number(c.totalEarnings) || 0;
            if (earningSum === 0 && monthlyMaster > 0 && storedEarnings > 0) {
                const factor = storedEarnings / monthlyMaster;
                return {
                    ...c,
                    salarySetsBreakdown: c.salarySetsBreakdown.map(s => ({
                        ...s,
                        amount: String(s.type).toLowerCase() === 'earning'
                            ? Math.round((Number(s.masterValue) || 0) * factor * 100) / 100
                            : s.amount
                    })),
                    _healed: true
                };
            }

            return c;
        });

        return { calculations: healed, requestedOrg };
};

export const HandleGetAllCalculations = async (req, res) => {
    try {
        const { calculations, error } = await fetchAllCalculationsForRequest(req);
        if (error) return res.status(error.status).json({ success: false, message: error.message });

        return res.status(200).json({
            success: true,
            message: "Salary calculations retrieved successfully",
            data: calculations
        });

    } catch (error) {
        return res.status(500).json({
            success: false,
            message: error.message
        });
    }
};

// Server-side "Register of Payment" export — same shape/branding as the frontend's client-side
// exportRegisterOfPayment (DigitalBrandAI.Hrms.Frontend/src/utils/excelExport.js), which stays in place as
// a fallback for when this endpoint is unreachable (see that file's header comment). Reuses
// fetchAllCalculationsForRequest so the exported rows are exactly what the on-screen grid shows —
// same org scope, same deputation handling, same grossSalary healing.
export const HandleExportRegisterOfPayment = async (req, res) => {
    try {
        const { month, year, organizationID } = req.query;
        const { calculations, error, requestedOrg } = await fetchAllCalculationsForRequest(req);
        if (error) return res.status(error.status).json({ success: false, message: error.message });
        if (!calculations.length) {
            return res.status(404).json({ success: false, message: "No calculation data found for this period." });
        }

        // Resolve org details for "Name of the Establishment" — the requested org wins (already
        // authorized above); otherwise the caller's own org (HR), else "All Organizations" (Admin
        // with no filter picked). Mirrors SalaryCalculationPage.jsx's handleExport precedence.
        const resolveOrgId = requestedOrg || req.ORGID || null;
        const orgDoc = resolveOrgId
            ? await Organization.findById(resolveOrgId).select('name Address location').lean()
            : null;
        const orgName = orgDoc?.name || "All Organizations";
        const orgAddress = orgDoc?.Address || orgDoc?.location?.address || "";

        const otEnabled = orgDoc?._id
            ? !!(await WorkingHours.findOne({ organizationID: orgDoc._id }).select('overtimeEnabled').lean())?.overtimeEnabled
            : false;

        // Dynamic earning/deduction columns — union of salarySetsBreakdown entries actually present
        // across these rows, same source the frontend's dynamicComponents memo reads from.
        const earningNames = new Set();
        const deductionNames = new Set();
        calculations.forEach(c => {
            (c.salarySetsBreakdown || []).forEach(s => {
                if (!s?.name) return;
                if (String(s.type).toLowerCase() === 'earning') earningNames.add(s.name);
                else if (String(s.type).toLowerCase() === 'deduction') deductionNames.add(s.name);
            });
        });
        const earningList = [...earningNames];
        const deductionList = [...deductionNames];
        const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

        const data = calculations.map((calc, idx) => {
            const emp = calc.employee || {};
            const rowData = {
                sno: idx + 1,
                code: emp.empCode || "N/A",
                name: `${emp.firstname || ""}${emp.lastname ? ' ' + emp.lastname : ''}`.trim(),
                desig: emp.designation?.name || "N/A",
                esi: emp.esiNumber || "N/A",
                uan: emp.uanNumber || "N/A",
                doj: emp.joiningDate ? new Date(emp.joiningDate).toLocaleDateString('en-IN') : "N/A",
                w_days: calc.totalWorkingDays,
                w_off: calc.weeklyOffs,
                hld: calc.publicHolidays || 0,
                leaves: calc.approvedLeaveDays,
                paid_days: Math.max(0, calc.totalDaysInMonth - calc.absentDays),
                ...(otEnabled ? {
                    ot_hrs: round2(calc.overtimeHours),
                    ot_pay: round2(calc.overtimePay),
                } : {}),
                extra_pay: round2((calc.weeklyOffWorkingPay || 0) + (calc.holidayWorkingPay || 0)),
                incentive: round2(calc.incentiveAmount),
                loan_ded: round2(calc.loanDeduction),
                other_ded: round2(calc.latePenaltyDeduction),
                total_ded: round2(calc.totalDeductions),
                net_pay: round2(calc.finalPayableSalary),
                org_name: emp.organizationID?.name || "N/A",
                signature: "",
            };

            earningList.forEach(name => {
                const found = calc.salarySetsBreakdown?.find(s => s.name === name);
                rowData[`earn_${name}`] = found ? round2(found.amount) : 0;
            });
            rowData.total_earn = round2(
                (calc.netPay || 0) + (calc.weeklyOffWorkingPay || 0) + (calc.holidayWorkingPay || 0) +
                (calc.incentiveAmount || 0) + (calc.overtimePay || 0)
            );

            deductionList.forEach(name => {
                const found = calc.salarySetsBreakdown?.find(s => s.name === name);
                rowData[`ded_${name}`] = found ? round2(found.amount) : 0;
            });

            return rowData;
        });

        const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
        const monthLabel = MONTHS[(parseInt(month, 10) || 1) - 1] || "";
        const wagePeriod = `${monthLabel}-${year || ""}`;

        const workbook = buildRegisterOfPaymentWorkbook({
            data,
            earnings: earningList,
            deductions: deductionList,
            orgDetails: { name: orgName, address: orgAddress },
            wagePeriod,
            otEnabled,
        });

        const fileName = `Register_of_Payment_${orgName.replace(/\s+/g, '_')}_${wagePeriod}.xlsx`;
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
        await workbook.xlsx.write(res);
        return res.end();

    } catch (error) {
        return res.status(500).json({
            success: false,
            message: error.message
        });
    }
};

// Delete salary calculation
export const HandleDeleteCalculation = async (req, res) => {
    try {
        const { calculationID } = req.params;

        const query = { _id: calculationID };
        if (req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            const allowedIds = [...(await resolveScopedOrgIds(req))];
            // Either axis — the home org must be able to delete a deputized employee's calc
            // even though it is stored under the billing org.
            query.$or = [
                { organizationID: { $in: allowedIds } },
                { homeOrganizationID: { $in: allowedIds } }
            ];
        }

        const calculation = await SalaryCalculation.findOneAndDelete(query);

        if (!calculation) {
            return res.status(404).json({
                success: false,
                message: "Salary calculation not found"
            });
        }

        return res.status(200).json({
            success: true,
            message: "Salary calculation deleted successfully"
        });

    } catch (error) {
        return res.status(500).json({
            success: false,
            message: error.message
        });
    }
};


// ============================================
// SALARY SLIP DOWNLOAD CONTROLLERS
// ============================================

/**
 * Download single month salary slip
 * GET /api/salary-calculation/download-slip/:employeeId/:month/:year
 */
export const HandleDownloadSalarySlip = async (req, res) => {
    try {
        const { employeeId, month, year } = req.params;
        const requestingUser = req.user;

        // Validate parameters
        if (!employeeId || !month || !year) {
            return res.status(400).json({
                success: false,
                message: "Employee ID, month, and year are required"
            });
        }

        const monthNum = parseInt(month);
        const yearNum = parseInt(year);

        if (monthNum < 1 || monthNum > 12) {
            return res.status(400).json({
                success: false,
                message: "Month must be between 1 and 12"
            });
        }

        // Role-based access control
        // Employee can only download their own slip
        // HR and Admin can download any employee's slip
        if (requestingUser.role === 'Employee' && requestingUser._id.toString() !== employeeId) {
            return res.status(403).json({
                success: false,
                message: "You can only download your own salary slip"
            });
        }

        // Verify employee belongs to same organization
        const employee = await Employee.findById(employeeId);
        if (!employee) {
            return res.status(404).json({
                success: false,
                message: "Employee not found"
            });
        }

        if (req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            const allowedOrgIds = [...(await resolveScopedOrgIds(req))];

            if (!allowedOrgIds.includes(employee.organizationID.toString())) {
                return res.status(403).json({
                    success: false,
                    message: "Access denied: You do not have permission to download this employee's salary slip."
                });
            }
        }

        // NOT IMPLEMENTED, AND BY DESIGN — `generateSalarySlipPDF` does not exist anywhere in
        // this codebase (eslint no-undef sweep + repo-wide grep, 2026-08-11), so every call to
        // this route threw a ReferenceError and returned an opaque 500.
        //
        // There is NO server-side payslip PDF generator, deliberately: payslips are composed
        // from Payslip Settings + the Template engine and rendered to PDF ON THE CLIENT
        // (`src/lib/htmlToPdf.js`). Its sibling `download-financial-year` reflects this — it
        // returns a JSON LIST of available slips for the UI to preview, not a PDF. This route is
        // a vestige of an abandoned server-render approach; implementing one here would fork
        // payslip output away from the template/branding the org actually configured.
        //
        // Route kept (not deleted) per Docs/API_DEDUPLICATION_PLAN.md's "retire, never delete"
        // rule — the mobile app is a separate codebase that may still call this URL. It now
        // answers honestly instead of masquerading as a server fault.
        return res.status(501).json({
            success: false,
            message: "Server-side salary-slip PDF generation is not supported. Payslips are rendered "
                + "from Payslip Settings + the payslip Template; fetch the slip data "
                + "(/salary-calculation/salary-slip-data/...) and render/export it in the app.",
        });
        // (The former PDF-send block lived here. Removed rather than left unreachable: it
        // called a function that never existed, so it could only ever be a no-undef landmine
        // for the next sweep. Git history has it if the server-render approach is ever revived.)

    } catch (error) {
        // console.error("Error downloading salary slip:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to generate salary slip"
        });
    }
};

/**
 * Download financial year salary slips (April to March)
 * GET /api/salary-calculation/download-financial-year/:employeeId/:financialYear
 */
export const HandleDownloadFinancialYearSlips = async (req, res) => {
    try {
        const { employeeId, financialYear } = req.params;
        const requestingUser = req.user;

        // Validate parameters
        if (!employeeId || !financialYear) {
            return res.status(400).json({
                success: false,
                message: "Employee ID and financial year are required"
            });
        }

        const fyYear = parseInt(financialYear);

        // Role-based access control
        if (requestingUser.role === 'Employee' && requestingUser._id.toString() !== employeeId) {
            return res.status(403).json({
                success: false,
                message: "You can only download your own salary slips"
            });
        }

        // Verify employee
        const employee = await Employee.findById(employeeId);
        if (!employee) {
            return res.status(404).json({
                success: false,
                message: "Employee not found"
            });
        }

        if (req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            const allowedOrgIds = [...(await resolveScopedOrgIds(req))];

            if (!allowedOrgIds.includes(employee.organizationID.toString())) {
                return res.status(403).json({
                    success: false,
                    message: "Access denied: You do not have permission to download this employee's salary slips."
                });
            }
        }

        // Get financial year months (April to March)
        const months = [];
        // April to December of starting year
        for (let month = 4; month <= 12; month++) {
            months.push({ month, year: fyYear });
        }
        // January to March of next year
        for (let month = 1; month <= 3; month++) {
            months.push({ month, year: fyYear + 1 });
        }

        // Fetch salary data for all months
        const slipsData = [];
        for (const { month, year } of months) {
            try {
                const calculation = await SalaryCalculation.findOne({
                    employee: employeeId,
                    month: month,
                    year: year
                });

                if (calculation) {
                    slipsData.push({
                        month,
                        year,
                        employeeId,
                        calculationId: calculation._id
                    });
                }
            } catch (error) {
                // console.error(`Error fetching data for ${month}/${year}:`, error.message);
            }
        }

        if (slipsData.length === 0) {
            return res.status(404).json({
                success: false,
                message: "No salary records found for this financial year"
            });
        }

        // Return data for frontend to generate PDFs
        return res.status(200).json({
            success: true,
            message: `Found ${slipsData.length} salary slips`,
            data: slipsData,
            employeeId,
            financialYear: fyYear
        });

    } catch (error) {
        // console.error("Error downloading financial year slips:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to generate salary slips"
        });
    }
};

/**
 * Download custom date range salary slips
 * GET /api/salary-calculation/download-range/:employeeId/:startMonth/:startYear/:endMonth/:endYear
 */
export const HandleDownloadCustomRangeSlips = async (req, res) => {
    try {
        const { employeeId, startMonth, startYear, endMonth, endYear } = req.params;
        const requestingUser = req.user;

        // Validate parameters
        if (!employeeId || !startMonth || !startYear || !endMonth || !endYear) {
            return res.status(400).json({
                success: false,
                message: "All parameters are required"
            });
        }

        const startMonthNum = parseInt(startMonth);
        const startYearNum = parseInt(startYear);
        const endMonthNum = parseInt(endMonth);
        const endYearNum = parseInt(endYear);

        if (startMonthNum < 1 || startMonthNum > 12 || endMonthNum < 1 || endMonthNum > 12) {
            return res.status(400).json({
                success: false,
                message: "Months must be between 1 and 12"
            });
        }

        // Role-based access control
        if (requestingUser.role === 'Employee' && requestingUser._id.toString() !== employeeId) {
            return res.status(403).json({
                success: false,
                message: "You can only download your own salary slips"
            });
        }

        // Verify employee
        const employee = await Employee.findById(employeeId);
        if (!employee) {
            return res.status(404).json({
                success: false,
                message: "Employee not found"
            });
        }


        if (req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            const allowedOrgIds = [...(await resolveScopedOrgIds(req))];

            if (!allowedOrgIds.includes(employee.organizationID.toString())) {
                return res.status(403).json({
                    success: false,
                    message: "Access denied: You do not have permission to download this employee's salary slips."
                });
            }
        }

        // Get custom range months
        const months = [];
        let currentDate = new Date(startYearNum, startMonthNum - 1, 1);
        const endDate = new Date(endYearNum, endMonthNum - 1, 1);

        while (currentDate <= endDate) {
            months.push({
                month: currentDate.getMonth() + 1,
                year: currentDate.getFullYear()
            });
            currentDate.setMonth(currentDate.getMonth() + 1);
        }

        if (months.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Invalid date range"
            });
        }

        // Fetch salary data for all months
        const slipsData = [];
        for (const { month, year } of months) {
            try {
                const calculation = await SalaryCalculation.findOne({
                    employee: employeeId,
                    month: month,
                    year: year
                });

                if (calculation) {
                    slipsData.push({
                        month,
                        year,
                        employeeId,
                        calculationId: calculation._id
                    });
                }
            } catch (error) {
                // console.error(`Error fetching data for ${month}/${year}:`, error.message);
            }
        }

        if (slipsData.length === 0) {
            return res.status(404).json({
                success: false,
                message: "No salary records found for this date range"
            });
        }

        // Return data for frontend to generate PDFs
        return res.status(200).json({
            success: true,
            message: `Found ${slipsData.length} salary slips`,
            data: slipsData,
            employeeId,
            startMonth: startMonthNum,
            startYear: startYearNum,
            endMonth: endMonthNum,
            endYear: endYearNum
        });

    } catch (error) {
        // console.error("Error downloading custom range slips:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to generate salary slips"
        });
    }
};


