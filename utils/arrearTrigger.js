import { Arrear } from "../models/Arrear.model.js";
import { SalaryCalculation } from "../models/SalaryCalculation.model.js";
import { Attendance } from "../models/Attendance.model.js";
import { Leave } from "../models/Leave.model.js";
import { Holiday } from "../models/Holiday.model.js";
import { WorkingHours } from "../models/WorkingHours.model.js";
import { SalarySet } from "../models/SalarySet.model.js";
import { Salary } from "../models/Salary.model.js";
import { StatutoryConfig } from "../models/StatutoryConfig.model.js";
import { TaxDeclaration } from "../models/TaxDeclaration.model.js";
import { Employee } from "../models/Employee.model.js";
import { calculateSalaryStructure } from "../utils/salaryEngine.js";
import { effectiveApprovedDeductions } from "../utils/taxDeclarationEffective.js";
import { computeStatutory, computePFBase } from "../utils/statutoryEngine.js";
import { isValidPAN } from "../utils/pan.js";
import { fetchAncestorOrganizationIds } from "../utils/hierarchy.js";

// ──────────────────────────────────────────────────────────────────────────────
// Helper: normalize date to UTC midnight
// ──────────────────────────────────────────────────────────────────────────────
const normalizeDate = (date) => {
    const d = new Date(date);
    return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
};

// ──────────────────────────────────────────────────────────────────────────────
// computeArrearDelta
//
// Given a locked SalaryCalculation, re-fetch current attendance/leave data
// and compute what the salary WOULD be now. Return the delta.
//
// Strategy:
//   - Use locked calc's stored salary config (perDaySalary, salarySets, etc.)
//   - Re-count present/absent/leave days from CURRENT attendance + leave records
//   - Recompute gross earnings via salary engine with new proration factor
//   - Recompute statutory deductions on new gross
//   - Delta = newFinalPayable − lockedFinalPayable
// ──────────────────────────────────────────────────────────────────────────────
const computeArrearDelta = async (lockedCalc) => {
    try {
        const { employee: employeeID, month, year, organizationID } = lockedCalc;
        const totalDaysInMonth = new Date(year, month, 0).getDate();
        const startDate = new Date(Date.UTC(year, month - 1, 1));
        const endDate = new Date(Date.UTC(year, month - 1, totalDaysInMonth, 23, 59, 59));

        // ── 1. Fetch employee + salary record (for salary sets config) ──────
        const employee = await Employee.findById(employeeID)
            .populate('department')
            .populate('designation')
            .lean();
        if (!employee) return 0;

        const latestSalary = await Salary.findOne({ employee: employeeID })
            .sort({ createdAt: -1 })
            .lean();
        if (!latestSalary) return 0;

        // ── 2. Fetch salary set configs ─────────────────────────────────────
        const allReferencedSetIds = new Set();
        if (latestSalary.salarySets) {
            for (const s of latestSalary.salarySets) {
                if (s.set) allReferencedSetIds.add(String(s.set));
            }
        }
        const salarySetConfigList = await SalarySet.find({
            $or: [
                { organizationID },
                { isSystemDefault: true },
                { _id: { $in: Array.from(allReferencedSetIds) } }
            ],
            isActive: true
        }).lean();
        const configMap = new Map(salarySetConfigList.map(s => [String(s._id), s]));

        // ── 3. Fetch working hours config ───────────────────────────────────
        const ancestorOrgIDs = await fetchAncestorOrganizationIds(organizationID);
        const allowedOrgIDs = [organizationID, ...ancestorOrgIDs];
        const workingHoursConfig = await WorkingHours.findOne({
            organizationID: { $in: allowedOrgIDs }
        }).lean();

        const requiresApproval = workingHoursConfig?.attendanceApprovalEnabled || false;

        // ── 4. Re-count working days (use locked calc's stored value) ───────
        // The working days structure doesn't change — only attendance/leave does.
        const totalWorkingDays = lockedCalc.totalWorkingDays || totalDaysInMonth;
        const weeklyOffs = lockedCalc.weeklyOffs || 0;

        // Build working dates set from locked calc data
        // Working dates = all dates in month minus weeklyOffDates minus holidayDates
        const weeklyOffTimeSet = new Set((lockedCalc.weeklyOffDates || []).map(d => normalizeDate(d).getTime()));
        const holidayTimeSet = new Set([
            ...(lockedCalc.holidayDates || []).map(d => normalizeDate(d).getTime()),
        ]);
        const optionalHolidayTimeSet = new Set(
            (lockedCalc.optionalHolidayDates || []).map(d => normalizeDate(d).getTime())
        );

        const workingDates = [];
        for (let day = 1; day <= totalDaysInMonth; day++) {
            const d = new Date(Date.UTC(year, month - 1, day));
            const t = d.getTime();
            if (!weeklyOffTimeSet.has(t) && !holidayTimeSet.has(t)) {
                workingDates.push(d);
            }
        }

        // ── 5. Re-fetch CURRENT attendance records ──────────────────────────
        const allMonthAttendance = await Attendance.find({
            employee: employeeID,
            date: { $gte: startDate, $lte: endDate }
        }).lean();

        const attendanceRecords = requiresApproval
            ? allMonthAttendance.filter(r => r.approvalDetails?.status === 'Approved')
            : allMonthAttendance;

        // Count present days (same logic as controller)
        const attendanceMap = new Map();
        let newPresentDays = 0;
        let newHalfDayCount = 0;

        for (const record of attendanceRecords) {
            let weight = 0;

            // Check override status first
            if (record.overrideStatus) {
                const os = record.overrideStatus;
                if (os === 'Present' || os === 'WFH' || os === 'OD' || os === 'CW' || os === 'CO') weight = 1;
                else if (os === 'Half Day' || os === 'Leave-Adjust') weight = 0.5;
                else if (os === 'Absent') weight = 0;
                else weight = (record.logs && record.logs.length > 0) ? 1 : 0;
            } else if (record.logs && record.logs.length > 0) {
                // Has check-in logs → present (full or half based on working hours)
                weight = 1;

                // Check if half-day based on total hours worked
                if (workingHoursConfig?.halfDayEnabled) {
                    const halfDayThreshold = workingHoursConfig.halfDayThresholdHours || 4;
                    let totalHours = 0;
                    for (const log of record.logs) {
                        if (log.checkIn && log.checkOut) {
                            totalHours += (new Date(log.checkOut) - new Date(log.checkIn)) / 3600000;
                        }
                    }
                    if (totalHours > 0 && totalHours < halfDayThreshold) weight = 0.5;
                }
            }

            if (weight > 0) {
                const t = normalizeDate(record.date).getTime();
                attendanceMap.set(t, weight);
                newPresentDays += weight;
                if (weight === 0.5) newHalfDayCount++;
            }
        }

        // ── 6. Re-fetch CURRENT approved leaves ─────────────────────────────
        const leaves = await Leave.find({
            employee: employeeID,
            status: "Approved",
            $or: [
                { startdate: { $gte: startDate, $lte: endDate } },
                { enddate: { $gte: startDate, $lte: endDate } },
                { startdate: { $lte: startDate }, enddate: { $gte: endDate } }
            ]
        }).populate("leaveType").lean();

        // Count leave days within this month
        const leaveMap = new Map();
        for (const leave of leaves) {
            const leaveStart = normalizeDate(Math.max(new Date(leave.startdate), startDate));
            const leaveEnd = normalizeDate(Math.min(new Date(leave.enddate), endDate));

            for (let d = new Date(leaveStart); d <= leaveEnd; d.setUTCDate(d.getUTCDate() + 1)) {
                const t = d.getTime();
                // Skip weekly offs and holidays
                if (weeklyOffTimeSet.has(t) || holidayTimeSet.has(t)) continue;

                const dayWeight = leave.isHalfDay ? 0.5 : 1.0;
                leaveMap.set(t, (leaveMap.get(t) || 0) + dayWeight);
            }
        }

        // ── 7. Recount absent days ──────────────────────────────────────────
        let newAbsentDays = 0;
        for (const workingDate of workingDates) {
            const t = normalizeDate(workingDate).getTime();
            const attWeight = attendanceMap.get(t) || 0;
            const lWeight = Math.min(1.0, leaveMap.get(t) || 0);

            // Optional holidays → no deduction
            if (optionalHolidayTimeSet.has(t) && attWeight === 0 && lWeight === 0) continue;

            const totalPaidWeight = Math.min(1.0, attWeight + lWeight);
            const unpaidWeight = 1.0 - totalPaidWeight;

            if (unpaidWeight > 0) {
                newAbsentDays += unpaidWeight;
            }
        }

        // ── 8. Recompute salary with new absent days ────────────────────────
        const newTotalPaidDays = Math.max(0, totalDaysInMonth - newAbsentDays);
        const lwpBaseType = workingHoursConfig?.lwpDeductionBaseType || 'Full Pay';

        // Determine proration factor (same logic as controller)
        const newEngineProrationFactor = (lwpBaseType === 'Full Pay' || !lwpBaseType)
            ? (totalDaysInMonth > 0 ? newTotalPaidDays / totalDaysInMonth : 0)
            : 1;

        // Re-run salary engine with new proration
        const calcResult = calculateSalaryStructure(
            latestSalary.salarySets || [],
            salarySetConfigList,
            {
                attendanceFactor: newEngineProrationFactor,
                incentiveAmount: lockedCalc.incentiveAmount || 0,
                totalSalary: latestSalary.totalSalary,
            }
        );

        let { basicpay: newBasicPay, bonuses: newBonuses, deductions: newDeductions } = calcResult;

        // Fallback for legacy salary
        if (newBasicPay === 0 && newBonuses === 0 && (latestSalary.basicpay > 0 || latestSalary.bonuses > 0)) {
            newBasicPay = (latestSalary.basicpay || 0) * newEngineProrationFactor;
            newBonuses = (latestSalary.bonuses || 0) * newEngineProrationFactor;
            newDeductions = (latestSalary.deductions || 0) * newEngineProrationFactor;
        }

        const newGrossEarning = newBasicPay + newBonuses + (lockedCalc.incentiveAmount || 0);

        // Manual absent deduction (for Basic Pay / Custom LWP modes)
        let newManualAbsentDeduction = 0;
        if (lwpBaseType === 'Basic Pay' || lwpBaseType === 'Custom') {
            // Use the locked calc's perDaySalary as the deduction rate
            const lwpPerDayRate = lockedCalc.perDaySalary || 0;
            newManualAbsentDeduction = lwpPerDayRate * newAbsentDays;
        }

        // ── 9. Recompute statutory on new gross ─────────────────────────────
        let newStatutoryTotal = 0;
        try {
            const statutoryConfig = await StatutoryConfig.findOne({ organizationID }).lean();
            if (statutoryConfig && (statutoryConfig.pfEnabled || statutoryConfig.esiEnabled || statutoryConfig.ptEnabled || statutoryConfig.tdsEnabled)) {
                // Build breakdown for PF base calculation
                const newBreakdown = calcResult.usedSets.map(item => {
                    const cfg = configMap.get(String(item.set));
                    return { name: cfg?.name || '', amount: item.amount, type: cfg?.type || 'Earning' };
                });
                const pfBase = computePFBase(newBreakdown, statutoryConfig.pfApplyOnComponents);

                // Fetch approved tax declarations for TDS reduction
                const fy = month <= 3 ? `${year-1}-${String(year).slice(2)}` : `${year}-${String(year+1).slice(2)}`;
                const taxDecl = await TaxDeclaration.findOne({
                    employee: employeeID,
                    financialYear: fy,
                    // Include 'Proof Pending' — approved amounts apply provisionally (matches payroll TDS calc).
                    status: { $in: ['Approved', 'Partially Approved', 'Proof Pending', 'Proof Verified'] }
                }).lean();
                // Approved amounts lapse after the proof window closes (shared helper).
                const approvedDeductions = effectiveApprovedDeductions(taxDecl, statutoryConfig);

                // Per-employee PF basis override, same resolution as the main salary engine
                // (salaryEngine.js _pfRestrict/_pfFlat) — this recompute was previously
                // ignoring it entirely and always falling back to the org default.
                const _pfRestrict = employee.pfContributionBasis === 'Actual' ? false
                    : (employee.pfContributionBasis === 'Ceiling' || employee.pfContributionBasis === 'Flat') ? true
                    : null;
                const _pfFlat = employee.pfContributionBasis === 'Flat' ? true
                    : (employee.pfContributionBasis === 'Ceiling' || employee.pfContributionBasis === 'Actual') ? false
                    : null;
                const _pfEmployerRestrict = employee.pfEmployerContributionBasis === 'Actual' ? false
                    : (employee.pfEmployerContributionBasis === 'Ceiling' || employee.pfEmployerContributionBasis === 'Flat') ? true
                    : null;
                const _pfEmployerFlat = employee.pfEmployerContributionBasis === 'Flat' ? true
                    : (employee.pfEmployerContributionBasis === 'Ceiling' || employee.pfEmployerContributionBasis === 'Actual') ? false
                    : null;

                const statResult = computeStatutory({
                    grossSalary: newGrossEarning,
                    pfBase,
                    config: statutoryConfig,
                    pfOptOut: employee.pfOptOut || false,
                    pfRestrictToCeiling: _pfRestrict,
                    pfFlatAtCeiling: _pfFlat,
                    pfEmployerRestrictToCeiling: _pfEmployerRestrict,
                    pfEmployerFlatAtCeiling: _pfEmployerFlat,
                    esiManualExempt: employee.esiManualExempt || false,
                    tdsManualExempt: employee.tdsManualExempt || false,
                    approvedDeductions,
                    taxRegimeOverride: employee.taxRegimePreference || null,
                    panValid: isValidPAN(employee.panNumber),  // §206AA consistency with main payroll
                });

                // Remove salary-set-based statutory deductions (same as controller logic)
                const PF_KEYWORDS = ['provident fund', 'pf', 'epf'];
                const ESI_KEYWORDS = ['esi', 'esic', 'employee state insurance'];
                const PT_KEYWORDS = ['professional tax', 'pt', 'prof tax'];
                const TDS_KEYWORDS = ['tds', 'income tax', 'tax deducted'];
                const nameMatches = (name, kws) => kws.some(kw => name.toLowerCase().includes(kw));

                let removedStatutory = 0;
                for (const item of newBreakdown) {
                    if (item.type !== 'Deduction') continue;
                    if (statutoryConfig.pfEnabled && nameMatches(item.name, PF_KEYWORDS)) removedStatutory += item.amount;
                    if (statutoryConfig.esiEnabled && nameMatches(item.name, ESI_KEYWORDS)) removedStatutory += item.amount;
                    if (statutoryConfig.ptEnabled && nameMatches(item.name, PT_KEYWORDS)) removedStatutory += item.amount;
                    if (statutoryConfig.tdsEnabled && nameMatches(item.name, TDS_KEYWORDS)) removedStatutory += item.amount;
                }

                newDeductions -= removedStatutory;
                newStatutoryTotal = statResult.totalEmployeeStatutory || 0;
            }
        } catch (_) {}

        // ── 10. Compute new final payable salary ────────────────────────────
        const newTotalDeduction = newDeductions + newManualAbsentDeduction
            + (lockedCalc.latePenaltyDeduction || 0)
            + (lockedCalc.loanDeduction || 0)
            + newStatutoryTotal;

        const newFinalPayable = Math.max(0,
            newGrossEarning - newTotalDeduction
            + (lockedCalc.overtimePay || 0)
            + (lockedCalc.weeklyOffWorkingPay || 0)
            + (lockedCalc.holidayWorkingPay || 0)
        );

        // ── 11. Delta ───────────────────────────────────────────────────────
        const originalFinal = lockedCalc.finalPayableSalary || 0;
        const delta = Math.round((newFinalPayable - originalFinal) * 100) / 100;

        return { delta, revisedNetPay: Math.round(newFinalPayable * 100) / 100 };
    } catch (error) {
        console.error("[ArrearDelta] Computation error:", error.message);
        return { delta: 0, revisedNetPay: 0 };
    }
};

// ──────────────────────────────────────────────────────────────────────────────
// checkAndCreateArrear
//
// Called from Leave / Attendance controllers when a change affects a locked month.
// Finds the locked calc, computes the real delta, and creates a PENDING arrear.
// ──────────────────────────────────────────────────────────────────────────────
export const checkAndCreateArrear = async ({
    employeeID,
    organizationID,
    month,
    year,
    reasonType,
    reason,
    createdBy = null,
    createdByModel = 'Admin'
}) => {
    try {
        // 1. Find the locked salary calculation for this employee + month
        const lockedCalc = await SalaryCalculation.findOne({
            employee: employeeID,
            month,
            year,
            isLocked: true
        }).lean();

        // Not locked — no arrear needed (normal recalculation will handle it)
        if (!lockedCalc) return null;

        const originalNetPay = lockedCalc.finalPayableSalary || 0;

        // 2. Compute the real delta by re-running salary logic with current data
        const { delta, revisedNetPay } = await computeArrearDelta(lockedCalc);

        // No meaningful difference — skip creating arrear
        if (Math.abs(delta) < 1) return null;

        // 3. Check if an identical pending arrear already exists
        const existingArrear = await Arrear.findOne({
            employee: employeeID,
            forMonth: month,
            forYear: year,
            reasonType,
            status: 'PENDING'
        });

        if (existingArrear) {
            // Update the existing arrear with the fresh delta
            existingArrear.arrearAmount = delta;
            existingArrear.revisedNetPay = revisedNetPay;
            existingArrear.originalNetPay = originalNetPay;
            existingArrear.reason = reason || existingArrear.reason;
            await Arrear.findByIdAndUpdate(existingArrear._id, {
                arrearAmount: delta,
                revisedNetPay,
                originalNetPay,
                reason: reason || existingArrear.reason
            });
            return existingArrear;
        }

        // 4. Create new arrear with computed amount
        const arrear = await Arrear.create({
            employee: employeeID,
            organizationID,
            forMonth: month,
            forYear: year,
            referenceCalcID: lockedCalc._id,
            originalNetPay,
            revisedNetPay,
            arrearAmount: delta,
            reasonType,
            reason: reason || `Auto-generated: ${reasonType.replace(/_/g, ' ').toLowerCase()}`,
            status: 'PENDING',
            createdBy,
            createdByModel
        });

        return arrear;
    } catch (error) {
        console.error("[ArrearTrigger] Error creating arrear:", error.message);
        return null;
    }
};

/**
 * Determine which months a leave spans (for multi-month leaves).
 * Returns array of { month, year } objects.
 */
export const getLeaveMonths = (startDate, endDate) => {
    const start = new Date(startDate);
    const end = new Date(endDate);
    const months = [];

    let current = new Date(Date.UTC(start.getFullYear(), start.getMonth(), 1));
    const endMonth = new Date(Date.UTC(end.getFullYear(), end.getMonth(), 1));

    while (current <= endMonth) {
        months.push({
            month: current.getMonth() + 1,
            year: current.getFullYear()
        });
        current.setMonth(current.getMonth() + 1);
    }

    return months;
};
