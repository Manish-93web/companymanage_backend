/**
 * Salary Calculation Engine
 * Harmonizes calculation logic for Manual Create, Bulk Import, and Monthly Payroll.
 */

import { CompOffRequest } from "../models/CompOffRequest.model.js";
import { Arrear } from "../models/Arrear.model.js";
import { SalaryCalculation } from "../models/SalaryCalculation.model.js";
import { computeStatutory, computePFBase, computeESIBase, computeTaxableEarnings, buildStatutoryRows, isStatutoryRow } from "./statutoryEngine.js";
import { computeTDSBreakdown } from "./taxSlabs.js";
import { isValidPAN } from "./pan.js";
import { effectiveApprovedDeductions } from "./taxDeclarationEffective.js";
import { getOnLeaveStatuses } from "./leaveStatus.js";
import { resolveGraceBandConfig, classifyLateBand, resolveBandOutcome } from "./graceBands.js"
import { computeLopForMonth } from "./lopEngine.js"
import { computeLegacyLatePenaltyDays } from "./latePenaltyEngine.js";
import { isAttendanceExempt, buildExemptionPredicate } from "./attendanceExemption.js";
import { getLeaveDayList } from "./leaveCalculations.js";
import { notYetElapsedTimeSet } from "./istDate.js";

// ── Shared pure helpers ───────────────────────────────────────────────────────

export const normalizeDate = (date) => {
    const d = new Date(date);
    return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
};

export const getWeekOfMonth = (date) => {
    const firstDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
    return Math.ceil((date.getUTCDate() + firstDay.getUTCDay()) / 7);
};

export const getShiftDurationHours = (shift) => {
    if (!shift?.startTime || !shift?.endTime) return null;
    const [sH, sM] = shift.startTime.split(':').map(Number);
    const [eH, eM] = shift.endTime.split(':').map(Number);
    let d = (eH * 60 + eM) - (sH * 60 + sM);
    if (d <= 0) d += 1440;
    return d / 60;
};

export const getAttendanceWeight = (rec, whc, shiftStdHours = null) => {
    let weight = 0, status = 'Absent';
    let logs = rec.logs?.length > 0
        ? [...rec.logs].sort((a, b) => new Date(a.checkIn) - new Date(b.checkIn))
        : [];

    if (rec.overrideStatus) {
        status = rec.overrideStatus;
        weight = ['Present', 'WFH', 'OD', 'Leave-Adjust', 'CO'].includes(status) ? 1.0
            : status === 'Half Day' ? 0.5 : 0.0;
        return { weight, status, logs };
    }

    if (logs.length > 0) {
        const firstIn = logs[0]?.checkIn;
        let lastOut = null;
        logs.forEach(l => { if (l.checkOut && (!lastOut || new Date(l.checkOut) > new Date(lastOut))) lastOut = l.checkOut; });

        if (firstIn && lastOut) {
            if (!whc) { weight = 1.0; status = 'Present'; }
            else {
                const std = shiftStdHours ?? whc.standardWorkingHours ?? 9;
                const tPresent = std * ((whc.thresholdPresentPct ?? 85) / 100);
                const tHalfDay = std * ((whc.thresholdHalfDayPct ?? 50) / 100);
                let raw = (new Date(lastOut) - new Date(firstIn)) / 3600000;
                if (raw < 0) raw += 24;
                const worked = Math.min(raw + (whc.checkOutGraceMinutes ?? 0) / 60, std);
                if (worked >= tPresent) { weight = 1.0; status = 'Present'; }
                else if (worked >= tHalfDay) { weight = 0.5; status = 'Half Day'; }
                else { weight = 0.0; status = 'Absent'; }
            }
        } else if (firstIn && !lastOut) {
            // Check-in with no matching check-out (forgotten punch-out). Default stays the
            // legacy 0-hours/Incomplete treatment; org can opt into crediting the day via
            // WorkingHours.missingCheckoutPolicy (greytHR/Keka-style leniency).
            const policy = whc?.missingCheckoutPolicy || 'MarkAbsent';
            if (policy === 'CreditPresent') { weight = 1.0; status = 'Present'; }
            else if (policy === 'CreditHalfDay') { weight = 0.5; status = 'Half Day'; }
            else { weight = 0.0; status = 'Incomplete'; }
        }
    }
    return { weight, status, logs };
};

export const calculateLeaveDays = (leaves, startDate, endDate, weeklyOffDates = [], holidayDates = [], onLeaveStatuses = ['Approved']) => {
    let totalLeaveDays = 0;
    const leaveDatesDetails = [];
    // Unpaid (LWP) leave is deliberately excluded from leaveDatesDetails so it falls
    // through lopEngine §3 as an unpaid day. It is ALSO collected separately, because
    // an attendance-exempt employee skips §3 entirely and would otherwise take unpaid
    // leave for free — an explicit election to go unpaid must still deduct.
    const unpaidLeaveDatesDetails = [];
    const nonWorkingSet = new Set([
        ...weeklyOffDates.map(d => normalizeDate(d).getTime()),
        ...holidayDates.map(d => normalizeDate(d).getTime()),
    ]);

    for (const leave of leaves) {
        // Which statuses count as "on leave" is org-configurable (WorkingHours.leaveApprovalMode).
        if (!onLeaveStatuses.includes(leave.status)) continue;
        const isUnpaid = leave.leaveType?.isPaid === false;

        const lStart = new Date(leave.startdate);
        const lEnd = new Date(leave.enddate);
        const oStart = lStart > startDate ? lStart : startDate;
        const oEnd = lEnd < endDate ? lEnd : endDate;
        if (oStart > oEnd) continue;

        // Auto-LOP (negativeBalancePolicy) shortfall on an otherwise-paid leave — the
        // trailing N countable days of the LEAVE'S FULL date range (not this month's
        // CLIPPED window) are unpaid. Computed once over the whole leave — this function
        // is called once per payroll MONTH per employee (computeEmployeeSalaryCore), and a
        // leave spanning a month boundary must not re-apply its full lopDays independently
        // in each month's call (that double/triple-counts the LOP days). A half-day leave
        // is a single atomic entry: any lopDays>0 on it means that one entry is unpaid —
        // Array.slice truncates a fractional start index, so `length - lopCount` with a
        // 0<lopCount<1 (the only possible half-day case) naturally slices the whole
        // 1-element array, handling this without a separate branch.
        let lopDateSet = null;
        if (!isUnpaid && (leave.lopDays || 0) > 0) {
            const fullDayList = leave.isHalfDay
                ? [normalizeDate(lStart)]
                : getLeaveDayList(lStart, lEnd, false, holidayDates, weeklyOffDates, false).map(normalizeDate);
            const lopCount = Math.min(leave.lopDays, fullDayList.length);
            lopDateSet = new Set(fullDayList.slice(fullDayList.length - lopCount).map(d => d.getTime()));
        }

        const theseDays = [];
        const days = Math.ceil((oEnd - oStart) / 86400000) + 1;
        if (leave.isHalfDay) {
            const t = normalizeDate(lStart).getTime();
            if (!nonWorkingSet.has(t)) theseDays.push({ date: new Date(lStart), isHalfDay: true, weight: 0.5 });
        } else {
            for (let i = 0; i < days; i++) {
                const d = new Date(oStart); d.setDate(oStart.getDate() + i);
                const t = normalizeDate(d).getTime();
                if (!nonWorkingSet.has(t)) theseDays.push({ date: new Date(d), isHalfDay: false, weight: 1.0 });
            }
        }

        theseDays.forEach((entry) => {
            const { date, isHalfDay, weight } = entry;
            const isLopDay = !isUnpaid && lopDateSet && lopDateSet.has(normalizeDate(date).getTime());
            if (!isUnpaid && !isLopDay) {
                totalLeaveDays += weight;
                leaveDatesDetails.push({ date, isHalfDay });
            } else {
                // Unpaid days are accumulated into their own bucket and never into
                // totalLeaveDays/leaveDatesDetails — those two must keep meaning "paid leave".
                unpaidLeaveDatesDetails.push({ date, isHalfDay });
            }
        });
    }
    return { totalLeaveDays, leaveDatesDetails, unpaidLeaveDatesDetails };
};

export const getSalaryMasterReferenceAmounts = (salaryRec, configMap) => {
    let masterBasic = 0, masterEarning = 0;
    if (salaryRec.salarySets?.length > 0) {
        for (const s of salaryRec.salarySets) {
            const cfg = configMap.get(String(s.set));
            if (!cfg || cfg.type !== 'Earning') continue;
            const val = Number(s.value || s.amount || 0);
            if (cfg.calcType === 'Flat') { masterEarning += val; masterBasic += val; }
        }
    }
    if (masterEarning === 0) { masterBasic = salaryRec.basicpay || 0; masterEarning = (salaryRec.basicpay || 0) + (salaryRec.bonuses || 0); }
    if (masterEarning === 0) masterEarning = salaryRec.netpay || 0;
    return { masterBasic, masterGross: masterEarning };
};

export const calculateCustomBaseAmount = (salaryRec, customSetIds, configMap) => {
    if (!customSetIds?.length) return 0;
    return (salaryRec.salarySets || []).reduce((sum, s) =>
        customSetIds.some(id => String(id) === String(s.set)) ? sum + Number(s.value || s.amount || 0) : sum, 0);
};

// ── computeEmployeeSalaryCore ─────────────────────────────────────────────────
//
// prefetchedData shape:
//   workingHoursConfig, holidays, latestSalary (pre-hike guard applied by caller),
//   workingDaysResult: { totalWorkingDays, workingDates, weeklyOffs, weeklyOffDates },
//   attendanceRecords (approval-filtered), pendingAttendanceDates, resolveShift,
//   leaveRecords (leaveType populated), leaveTypesByName (Map<UPPER_NAME, {_id,name}>),
//   onLeaveStatuses (which Leave.status values count as on-leave for THIS employee — resolved
//     by the caller from the employee's `leavePolicyOrgID`, §3; falls back to the working-hours
//     config's own mode when a caller doesn't supply it),
//   loans (eligible), incentiveDocs (raw Incentive docs for this employee/month — resolved to
//   incentiveAmount/incentiveBreakdown INSIDE this function once presentDays is known, since
//   Daily/AutoAttendance-type docs need it; see the resolution block after presentDays finalizes),
//   deputationAllowanceAmount (§8, month-boundary-prorated by the caller, NOT
//   attendance-prorated — same treatment as incentiveAmount), deputationAllowanceComponentID
//   (the SalarySet it must price off; amount counts as 0 if this doesn't resolve to a real
//   Earning config in configMap), configMap (Map<id,SalarySet>),
//   existingCalculation, orgID, workingOrgID, billingOrgID, isDeputed,
//   statutoryConfig, taxDeclaration, revProrata,
//   reimbursements, reimbursementCategoryFlagMap, taxableReimbursementPrefetch,
//   shiftInfo (pre-built by caller for this employee)
//
// Returns: { calcData, compOffChanged }
//
export const computeEmployeeSalaryCore = async (employee, month, year, prefetchedData) => {
    const {
        workingHoursConfig,
        holidays,
        latestSalary,
        workingDaysResult,
        attendanceRecords,
        pendingAttendanceDates = [],
        resolveShift,
        leaveRecords,
        leaveTypesByName,
        onLeaveStatuses,
        loans,
        incentiveDocs = [],
        deputationAllowanceAmount: _deputationAllowanceAmount = 0,
        deputationAllowanceComponentID: _deputationAllowanceComponentID = null,
        configMap,
        existingCalculation,
        orgID,
        billingOrgID,
        isDeputed,
        statutoryConfig,
        taxDeclaration,
        revProrata,
        reimbursements: _reimbursements = [],
        reimbursementCategoryFlagMap: _reimbCatMap = new Map(),
        taxableReimbursementPrefetch: _taxableReimb = 0,
        shiftInfo: _shiftInfo = null,
        taxCfg: _taxCfg = null,
    } = prefetchedData;

    const { totalWorkingDays, workingDates, weeklyOffs, weeklyOffDates, halfWeeklyOffDates = [], nonEmploymentDays = 0, preEligibilityWeeklyOffDates = [] } = workingDaysResult;
    const employeeID = employee._id;
    const startDate = new Date(year, month - 1, 1);
    const endDate = new Date(year, month, 0, 23, 59, 59, 999);
    const totalDaysInMonth = new Date(year, month, 0).getDate();
    const netPay = latestSalary.netpay;

    const publicHolidaysCount = holidays.filter(h => h.isOptional !== true && h.isOptional !== 'true').length;
    const optionalHolidayTimeSet = new Set(
        holidays.filter(h => h.isOptional === true || h.isOptional === 'true').map(h => normalizeDate(h.date).getTime())
    );

    // Owners/directors/management draw a fixed salary and do not punch. When exempt,
    // attendance is still READ (any punches they do make stay visible in
    // attendanceDetails) but it must never reduce pay: LOP is suppressed per exempt
    // day and §9 late penalties are skipped.
    //
    // Two forms, because exemption is effective-dated: `isExemptOnDate` decides each
    // individual day (so a mid-month change splits the month), while
    // `attendanceExempt` answers "was the WHOLE month exempt" and drives the
    // month-level display decisions — the payslip badge and the presentDays rewrite.
    const isExemptOnDate = buildExemptionPredicate(employee, workingHoursConfig);
    const attendanceExempt = workingDates.length > 0 && workingDates.every(isExemptOnDate);

    // ── 1. Attendance processing ──────────────────────────────────────────────
    const attendanceMap = new Map();
    const workedAttendanceRecords = [];
    const attendanceDetails = [];
    let presentDays = 0, halfDayCount = 0;

    // Tiered grace-bands late policy (shared resolver — keeps parity with the
    // attendance engine). Free-count is tracked across the cycle, so we MUST walk
    // records in date order. `bandLatePenaltyDays` feeds the §9 pay penalty.
    const bandFreeUsed = new Map();
    const bandLateDetails = [];
    let bandLatePenaltyDays = 0, bandModeApplied = false;
    const sortedAttendanceRecords = [...attendanceRecords].sort(
        (a, b) => normalizeDate(a.date) - normalizeDate(b.date)
    );

    for (const record of sortedAttendanceRecords) {
        const shiftForRecord = resolveShift(employeeID, record.date);
        let { weight, status, logs } = getAttendanceWeight(record, workingHoursConfig, getShiftDurationHours(shiftForRecord));

        // Bands may downgrade the day status (more-severe wins) &/or add a pay penalty.
        const bandCfg = resolveGraceBandConfig(workingHoursConfig, shiftForRecord);
        if (bandCfg.mode === 'Bands' && !isExemptOnDate(record.date) && !record.overrideStatus && logs.length > 0) {
            bandModeApplied = true;
            const firstIn = logs[0]?.checkIn;
            const startStr = shiftForRecord?.startTime || workingHoursConfig?.shiftStartTime || null;
            if (firstIn && startStr) {
                const [sH, sM] = startStr.split(':').map(Number);
                const startMinutes = sH * 60 + sM;
                // Minute-granularity (seconds discarded) — matches monthlyAttendanceEngine.js's
                // zonedMinutesOfDay so a day's late-band tier agrees with what the attendance
                // dashboard already showed, instead of drifting a tier on a few stray seconds.
                const ci = new Date(firstIn);
                const lateBy = (ci.getHours() * 60 + ci.getMinutes()) - startMinutes;
                const band = classifyLateBand(lateBy, bandCfg.bands);
                const outcome = resolveBandOutcome({
                    lateByMin: lateBy, band, date: record.date, cfg: bandCfg,
                    freeUsed: bandFreeUsed, effectiveHoursMet: weight === 1.0,
                });
                // Only a stricter status downgrades the day (more-severe wins).
                // 'Present'/null never raise the weight.
                if (outcome.statusMark === 'Half-Day' || outcome.statusMark === 'Absent') {
                    const bandWeight = outcome.statusMark === 'Half-Day' ? 0.5 : 0.0;
                    if (bandWeight < weight) { weight = bandWeight; status = outcome.statusMark; }
                }
                if (outcome.payPenaltyDays > 0) {
                    bandLatePenaltyDays += outcome.payPenaltyDays;
                    bandLateDetails.push({ date: normalizeDate(record.date), label: outcome.label, penaltyDays: outcome.payPenaltyDays });
                }
            }
        }

        if (weight > 0) {
            const t = normalizeDate(record.date).getTime();
            attendanceMap.set(t, weight);
            presentDays += weight;
            workedAttendanceRecords.push(record);
            if (weight === 0.5) halfDayCount++;
        }
        if (logs.length > 0 || weight > 0) attendanceDetails.push({ date: record.date, status, weight, logs });
    }
    const attendanceDates = workedAttendanceRecords.map(r => r.date);

    // ── 2. Leave map ──────────────────────────────────────────────────────────
    const { totalLeaveDays, leaveDatesDetails, unpaidLeaveDatesDetails } = calculateLeaveDays(
        leaveRecords, startDate, endDate, weeklyOffDates, holidays.map(h => h.date),
        // Per-employee when the caller resolved it (deputation: the leave-policy org's mode,
        // which is not always the working org's); otherwise this config's own mode.
        onLeaveStatuses || getOnLeaveStatuses(workingHoursConfig)
    );
    const leaveMap = new Map();
    for (const l of leaveDatesDetails) {
        const t = normalizeDate(l.date).getTime();
        leaveMap.set(t, (leaveMap.get(t) || 0) + (l.isHalfDay ? 0.5 : 1.0));
    }
    // Approved LWP — only consumed by lopEngine's exempt path (see §3 note there).
    const unpaidLeaveMap = new Map();
    for (const l of (unpaidLeaveDatesDetails || [])) {
        const t = normalizeDate(l.date).getTime();
        unpaidLeaveMap.set(t, (unpaidLeaveMap.get(t) || 0) + (l.isHalfDay ? 0.5 : 1.0));
    }

    // ── 3-5. Absent days → sandwich rule → auto leave-priority absorption ─────
    // Shared with the monthly attendance report via utils/lopEngine.js so that
    // "LOP after adjustment" on a report can never drift from what payroll pays.
    //
    // A pre-eligibility ShownButPayable date is already in `workingDates` (charged
    // directly if unworked) — it must NOT also be sandwich-eligible here, or a
    // genuinely-absent day next to it could sweep this one in a SECOND time via
    // lopEngine's §4 sandwich rule. `weeklyOffDates` itself stays untouched (display/
    // leave-skip). See Docs/WEEKLY_OFF_ELIGIBILITY_WAITING_PERIOD_PLAN.md §6.2.
    const sandwichEligibleWeeklyOffDates = preEligibilityWeeklyOffDates.length
        ? (() => {
            const gatedTimeSet = new Set(preEligibilityWeeklyOffDates.map(d => normalizeDate(d).getTime()));
            return weeklyOffDates.filter(d => !gatedTimeSet.has(normalizeDate(d).getTime()));
        })()
        : weeklyOffDates;
    // Days still ahead of today (IST) within this month's workingDates — see the
    // notYetElapsedSet doc comment on computeLopForMonth (lopEngine.js) for why these
    // must never be charged as absence just because they have no attendance yet.
    const notYetElapsedSet = notYetElapsedTimeSet(workingDates);
    const lopResult = computeLopForMonth({
        workingDates,
        attendanceMap,
        leaveMap,
        optionalHolidayTimeSet,
        weeklyOffDates: sandwichEligibleWeeklyOffDates,
        halfWeeklyOffDates,
        holidayDates: holidays.map(h => h.date),
        workingHoursConfig,
        leaveBalance: employee.leaveBalance,
        leaveTypesByName,
        attendanceExempt,
        isExemptOn: isExemptOnDate,
        unpaidLeaveMap,
        compOffBalance: employee.compOffBalance,
        notYetElapsedSet,
    });
    let { absentDays, lopDays, lopDates } = lopResult;
    const { autoLeaveDays, autoLeaveBreakdown, halfDayAbsentDates, absentDates, finalAbsentDates } = lopResult;
    // Informational only — surfaced on the payslip/grid so HR knows this run assumed
    // these dates present and should recalculate closer to payday once they've occurred.
    const notYetElapsedDates = workingDates.filter(wd => notYetElapsedSet.has(normalizeDate(wd).getTime()));
    // Baseline snapshot taken BEFORE the waiver-preservation block below trims
    // lopDays/lopDates, and before any manual override overwrites lopDays on the
    // revise path. This is the only surviving record of what attendance actually
    // produced — the LOP & Waiver reports derive "days waived" from it.
    const autoLopDays = Math.round(lopDays * 100) / 100;

    // An exempt employee typically has zero punches, which would leave presentDays
    // at 0 and render a payslip reading "Present Days: 0" beside a full month's
    // salary. They are deemed present on every working day they did not take leave,
    // so presentDays + approvedLeaveDays reconciles to totalWorkingDays exactly.
    // Exempt days have no punches, which would leave them counted as neither present
    // nor absent and render a payslip reading "Present Days: 0" beside a full month's
    // salary. They are deemed present except where leave or LWP already covers them,
    // so presentDays + paid leave + LOP reconciles to totalWorkingDays exactly. The
    // same formula serves a partially exempt month (effective-dated change mid-month).
    if ((lopResult.attendanceExemptDays || 0) > 0) {
        presentDays = Math.max(0, totalWorkingDays - totalLeaveDays - absentDays);
        // Only a fully exempt month can have no real half-days; a partial one may
        // carry genuine half-days from the tracked portion.
        if (attendanceExempt) halfDayCount = 0;
    }

    // ── Incentives — resolved here (AFTER presentDays is final, BEFORE section 11 consumes
    // incentiveAmount). Monthly and Daily/Manual docs already carry their final `amount`.
    // Daily/AutoAttendance docs carry only `rate` and are re-resolved to rate * presentDays on
    // EVERY run (not cached), so a Recalculate after an attendance correction picks up the new
    // day count — see isAutoAttendance on the Incentive model.
    let incentiveAmount = 0;
    const incentiveBreakdown = [];
    for (const doc of incentiveDocs) {
        // Per-entry opt-out (Incentive.includeInSalaryCalc) — a record-only entry the engine
        // must never see: no contribution to incentiveAmount/incentiveBreakdown, so it can't
        // reach Net Pay, TDS, or the payslip. Default true (unset = included, legacy records).
        if (doc.includeInSalaryCalc === false) continue;
        const resolvedAmount = doc.isAutoAttendance
            ? Math.round((doc.rate || 0) * presentDays * 100) / 100
            : (doc.amount || 0);
        const signed = doc.direction === 'debit' ? -resolvedAmount : resolvedAmount;
        incentiveAmount += signed;
        incentiveBreakdown.push({
            typeName: doc.incentiveTypeName || 'Other',
            amount: resolvedAmount,
            direction: doc.direction || 'credit',
            isTaxable: doc.isTaxable !== false,
            payslipDisplayMode: doc.payslipDisplayMode === 'Itemized' ? 'Itemized' : 'Summed',
            remarks: doc.remarks || '',
            _incentiveDocId: doc._id,
            _resolvedDayCount: doc.isAutoAttendance ? presentDays : (doc.dayCount ?? null),
        });
    }

    // ── 6. LWP rates + proration ──────────────────────────────────────────────
    const { masterBasic, masterGross } = getSalaryMasterReferenceAmounts(latestSalary, configMap);

    // A day's pay must be the FULL contracted monthly gross ÷ days in month.
    // getSalaryMasterReferenceAmounts can only sum FLAT components — a Percentage/Formula
    // component (HRA at 50% of Basic) stores its percentage, not rupees, so it cannot be
    // added there. Recomputing the whole structure at attendanceFactor 1.0 resolves those
    // components into rupees and yields the true contracted gross.
    // Without this an employee on 35,500 + 15,950 + HRA 17,750 got a per-day of ₹1,659.68
    // (51,450 ÷ 31) instead of ₹2,232.26 (69,200 ÷ 31), so every LOP preview, waiver credit
    // and late-penalty day was understated by the whole formula-driven part of the salary.
    // Computed ONCE here and reused for the ESI wage rate and the TDS projection below.
    const _contractedCalc = calculateSalaryStructure(
        latestSalary.salarySets || [], Array.from(configMap.values()),
        { attendanceFactor: 1.0, incentiveAmount: 0, totalSalary: latestSalary.totalSalary }
    );
    const contractedMonthlyGross = Math.round((_contractedCalc.basicpay + _contractedCalc.bonuses) * 100) / 100
        || masterGross || 0;

    const refNetPay = contractedMonthlyGross || netPay || 0;
    const perDaySalary = contractedMonthlyGross / totalDaysInMonth;
    const perDayBasic = (masterBasic || contractedMonthlyGross) / totalDaysInMonth;

    // absentDays (from lopEngine) only ever covers dates INSIDE workingDates, which is
    // already clipped to the employment window — so a mid-month joiner/leaver's pre-join
    // or post-exit calendar days never reach it. Fold nonEmploymentDays in here, AFTER
    // lopEngine's own leave-priority absorption, so the gap is never absorbed against paid
    // leave balance and never reported as attendance LOP (absentDays/lopDays stay untouched
    // for the payslip) — it only reduces how many days actually get paid.
    const payableAbsentDays = absentDays + nonEmploymentDays;

    let lwpPerDayRate = perDaySalary, manualAbsentDeduction = 0;
    const isFullPayLWP = !workingHoursConfig?.lwpDeductionBaseType || workingHoursConfig.lwpDeductionBaseType === 'Full Pay';
    if (workingHoursConfig?.lwpDeductionBaseType === 'Basic Pay') {
        lwpPerDayRate = perDayBasic;
        manualAbsentDeduction = lwpPerDayRate * payableAbsentDays;
    } else if (workingHoursConfig?.lwpDeductionBaseType === 'Custom') {
        const ca = calculateCustomBaseAmount(latestSalary, workingHoursConfig.lwpDeductionCustomSets, configMap);
        lwpPerDayRate = ca / totalDaysInMonth || perDaySalary;
        manualAbsentDeduction = lwpPerDayRate * payableAbsentDays;
    }

    const totalPaidDays = Math.max(0, totalDaysInMonth - payableAbsentDays);
    const engineProrationFactor = isFullPayLWP ? (totalDaysInMonth > 0 ? totalPaidDays / totalDaysInMonth : 0) : 1;

    // ── 7. Prorate info ───────────────────────────────────────────────────────
    const joinDate = employee.joiningDate ? new Date(employee.joiningDate) : null;
    const exitDate = employee.exitDate || employee.lastWorkingDay ? new Date(employee.exitDate || employee.lastWorkingDay) : null;
    const msStart = new Date(year, month - 1, 1).getTime(), msEnd = new Date(year, month, 0).getTime();
    const joinedThis = joinDate && joinDate.getTime() >= msStart && joinDate.getTime() <= msEnd;
    const exitedThis = exitDate && exitDate.getTime() >= msStart && exitDate.getTime() <= msEnd;
    const prorateInfo = (joinedThis || exitedThis) ? {
        reason: joinedThis && exitedThis ? 'both' : joinedThis ? 'join' : 'exit',
        paidDays: presentDays + totalLeaveDays, daysInMonth: totalDaysInMonth,
        joinedOn: joinedThis ? joinDate : null, exitedOn: exitedThis ? exitDate : null,
    } : null;

    // ── 8. WO + Holiday work pay ──────────────────────────────────────────────
    const woPolicy = employee.weeklyOffWorkPolicy === 'Default' ? (workingHoursConfig?.weeklyOffWorkPolicy || 'None') : employee.weeklyOffWorkPolicy;
    const hoPolicy = employee.holidayWorkPolicy === 'Default' ? (workingHoursConfig?.holidayWorkPolicy || 'None') : employee.holidayWorkPolicy;
    const woMultiplier = workingHoursConfig?.weeklyOffWorkMultiplier || 1.0;
    const hoMultiplier = workingHoursConfig?.holidayWorkMultiplier || 1.0;
    const woDaySet = new Set(weeklyOffDates.map(d => normalizeDate(d).getTime()));
    const hoDaySet = new Set(holidays.map(h => normalizeDate(h.date).getTime()));

    let weeklyOffWorkingDays = 0, holidayWorkingDays = 0, weeklyOffWorkingPay = 0, holidayWorkingPay = 0;
    let compOffChanged = false;

    // Auto-credit mode (compOffApprovalMode !== 'Approval') used to skip CompOffRequest
    // entirely and just increment the raw balance — so an auto-credited day left no
    // ledger trail at all (unlike the Approval-mode branch right next to it, and unlike
    // the employee-self-declare flow in CompOffRequest.controller.js's create handler,
    // which already does this correctly). Brought to parity with that existing pattern:
    // every credit, auto or approved, is now a real CompOffRequest row.
    //
    // Upserts by the SAME {employee, workedDate} unique key the Approval branch uses, and
    // applies only the DELTA vs. whatever was already recorded for that date — required
    // because this whole function must stay safe to re-run (Recalculate). A naive
    // `balance += attW` on every run would double-credit an already-credited day; a plain
    // insert would throw on the unique index. Delta-against-the-ledger fixes both.
    const creditAutoCompOff = async (dayType, workedDate, days) => {
        const existing = await CompOffRequest.findOne({ employee: employeeID, workedDate }).select('compOffDays').lean();
        const prevDays = existing?.compOffDays || 0;
        const validityDays = workingHoursConfig?.compOffValidityDays ?? 90;
        const expiryDate = new Date(workedDate);
        expiryDate.setDate(expiryDate.getDate() + validityDays);
        await CompOffRequest.findOneAndUpdate(
            { employee: employeeID, workedDate },
            {
                employee: employeeID, workedDate, dayType, compOffDays: days,
                organizationID: orgID, status: 'Approved', policyApplied: 'Comp-Off',
                autoApproved: true, expiryDate, isExpired: false,
                approvedByType: 'Employee', approvedByName: 'Auto-Approved (Payroll)',
            },
            { upsert: true }
        );
        return days - prevDays;
    };

    for (const record of workedAttendanceRecords) {
        const rT = normalizeDate(record.date).getTime();
        const attW = attendanceMap.get(rT) || 1.0;

        if (woDaySet.has(rT)) {
            weeklyOffWorkingDays += attW;
            if (woPolicy === 'Pay') weeklyOffWorkingPay += (refNetPay / totalDaysInMonth) * woMultiplier * attW;
            else if (woPolicy === 'Comp-Off') {
                if (workingHoursConfig?.compOffApprovalMode === 'Approval')
                    await CompOffRequest.findOneAndUpdate(
                        { employee: employeeID, workedDate: record.date },
                        { employee: employeeID, workedDate: record.date, dayType: 'Weekly-Off', compOffDays: attW, organizationID: orgID, status: 'Pending' },
                        { upsert: true, new: true }
                    );
                else {
                    const delta = await creditAutoCompOff('Weekly-Off', record.date, attW);
                    if (delta !== 0) { employee.compOffBalance = Math.max(0, (employee.compOffBalance || 0) + delta); compOffChanged = true; }
                }
            }
            continue;
        }
        if (hoDaySet.has(rT)) {
            holidayWorkingDays += attW;
            if (hoPolicy === 'Pay') holidayWorkingPay += (refNetPay / totalDaysInMonth) * hoMultiplier * attW;
            else if (hoPolicy === 'Comp-Off') {
                if (workingHoursConfig?.compOffApprovalMode === 'Approval')
                    await CompOffRequest.findOneAndUpdate(
                        { employee: employeeID, workedDate: record.date },
                        { employee: employeeID, workedDate: record.date, dayType: 'Holiday', compOffDays: attW, organizationID: orgID, status: 'Pending' },
                        { upsert: true, new: true }
                    );
                else {
                    const delta = await creditAutoCompOff('Holiday', record.date, attW);
                    if (delta !== 0) { employee.compOffBalance = Math.max(0, (employee.compOffBalance || 0) + delta); compOffChanged = true; }
                }
            }
        }
    }

    // ── 9. Late penalty ───────────────────────────────────────────────────────
    const latePenaltyType = workingHoursConfig?.latePenaltyType || 'None';
    const lateDaysAllowed = workingHoursConfig?.lateDaysAllowed || 0;
    const latePenaltyFreq = workingHoursConfig?.latePenaltyFrequency ?? 3;
    let lateDaysCount = 0, latePenaltyDeduction = 0, latePenaltyOccurrences = 0;
    let latePenaltySets = [];
    const lateDates = [];

    if (attendanceExempt) {
        // Fully exempt month: paid a fixed salary irrespective of hours, so a late
        // punch carries no pay consequence. Left as the zero-initialised values above.
        // A PARTIALLY exempt month deliberately falls through — lates on the tracked
        // days still count, and the per-day guards below skip the exempt ones.
    } else if (bandModeApplied) {
        // Bands mode: penalty already resolved per-day during attendance processing.
        // (Days the band forced to Half-Day/Absent ALSO reduce payable days via
        //  attendanceMap — this is the client-confirmed "Both" escalation.)
        lateDaysCount = bandLateDetails.length;
        if (bandLatePenaltyDays > 0) {
            latePenaltyOccurrences = bandLateDetails.length;
            latePenaltyDeduction = bandLatePenaltyDays * (refNetPay / totalDaysInMonth);
            latePenaltySets = bandLateDetails.map(d => ({
                dates: [d.date],
                amount: Math.round((refNetPay / totalDaysInMonth) * d.penaltyDays * 100) / 100,
                label: d.label,
            }));
            for (const d of bandLateDetails) lateDates.push(d.date);
        }
    } else if (latePenaltyType !== 'None') {
        for (const record of attendanceRecords) {
            if (attendanceMap.get(normalizeDate(record.date).getTime()) !== 1) continue;
            if (isExemptOnDate(record.date)) continue; // no pay consequence on an exempt day
            const firstLog = record.logs?.length > 0
                ? [...record.logs].sort((a, b) => new Date(a.checkIn) - new Date(b.checkIn))[0] : null;
            if (!firstLog?.checkIn) continue;
            const shift = resolveShift(employeeID, record.date);
            const [sH, sM] = (shift?.startTime || workingHoursConfig?.shiftStartTime || '09:00').split(':').map(Number);
            const shiftStartMinutes = sH * 60 + sM;
            const grace = shift?.graceMinutes !== undefined ? shift.graceMinutes : (workingHoursConfig?.graceMinutes || 15);
            // Minute-granularity comparison (seconds discarded) — matches
            // Attendance.controller.js's late formulas; a punch within the grace-cutoff
            // minute itself still counts as on time, late only starts the following minute.
            const checkIn = new Date(firstLog.checkIn);
            const checkInMinutes = checkIn.getHours() * 60 + checkIn.getMinutes();
            if (checkInMinutes > shiftStartMinutes + grace) {
                lateDaysCount++;
                lateDates.push(normalizeDate(record.date));
            }
        }
        const legacyPenalty = computeLegacyLatePenaltyDays({ lateDaysCount, lateDates, workingHoursConfig });
        if (legacyPenalty.penaltyDays > 0) {
            latePenaltyOccurrences = legacyPenalty.occurrences;
            latePenaltyDeduction = legacyPenalty.penaltyDays * (refNetPay / totalDaysInMonth);
            const perSet = Math.round((refNetPay / totalDaysInMonth) * legacyPenalty.frac * 100) / 100;
            latePenaltySets = legacyPenalty.penaltySets.map(s => ({ ...s, amount: perSet }));
        }
    }

    // ── 10. Loan EMI ──────────────────────────────────────────────────────────
    let loanPenaltyDeduction = 0;
    const loanBreakdown = [];
    for (const loan of loans) {
        let ded = 0;
        const sch = loan.repaymentSchedule?.find(s => s.month === month && s.year === year);
        if (sch?.status === 'Scheduled') ded = Math.min(sch.totalDeducted || sch.emiAmount || loan.emiAmount, loan.remainingBalance);
        else if (!loan.repaymentSchedule?.length) ded = Math.min(loan.emiAmount, loan.remainingBalance);
        if (ded > 0) { loanPenaltyDeduction += ded; loanBreakdown.push({ loanId: loan._id, loanType: loan.loanType, amount: ded }); }
    }

    // §8 — deputation allowance, priced off a REAL earning-head config (unlike
    // incentiveAmount, which is a flat taxable add-on with no PF/ESI treatment of its own).
    // `_deputationAllowanceComponentID` is validated at write time (extractCostFields,
    // Deputation.controller.js) but re-checked here rather than trusted blindly: a component
    // could have been deactivated or retyped to 'Deduction' since the deputation was set, and
    // an allowance with no real Earning config to price off counts as zero, never a guess.
    const _depAllowanceCfg = _deputationAllowanceAmount > 0 && _deputationAllowanceComponentID
        ? configMap.get(String(_deputationAllowanceComponentID))
        : null;
    const deputationAllowanceAmount = (_depAllowanceCfg && _depAllowanceCfg.type === 'Earning')
        ? _deputationAllowanceAmount : 0;

    // ── 11. Salary structure ──────────────────────────────────────────────────
    const combinedFactor = engineProrationFactor * (revProrata?.factor ?? 1);
    // The attendanceFactor actually baked into salarySetsBreakdown[].amount this run —
    // persisted below as componentProrationFactor so the payslip can un-prorate each
    // earning back to its contracted "Actual" value with the SAME factor the engine used,
    // instead of guessing from presentDays/totalDaysInMonth (see payslipLines.js). Those two
    // only agree when lwpDeductionBaseType is 'Full Pay' (the default); 'Basic Pay'/'Custom'
    // leave components at attendanceFactor 1 while still deducting per absent day, so the
    // days-based guess would divide an already-full amount and wildly inflate "Actual".
    let componentProrationFactor = combinedFactor;

    // Per-employee PF basis override: 'Actual' contributes on full PF wages, 'Ceiling' caps at
    // the statutory ₹15,000, 'Flat' always contributes exactly ₹1,800 (cap AND floor),
    // 'Default' (or unset) follows the org's StatutoryConfig. Resolved HERE rather than in §13
    // because the fixed point just below needs the identical resolution — see §13's note.
    const _pfRestrict = employee.pfContributionBasis === 'Actual' ? false
        : (employee.pfContributionBasis === 'Ceiling' || employee.pfContributionBasis === 'Flat') ? true
        : null;
    const _pfFlat = employee.pfContributionBasis === 'Flat' ? true
        : (employee.pfContributionBasis === 'Ceiling' || employee.pfContributionBasis === 'Actual') ? false
        : null;
    // Employer-side mirror — independent override so employee/employer bases can diverge
    // (e.g. employee actual + employer capped). 'Default' follows the org's employer-side
    // StatutoryConfig, which itself falls back to the employee-side resolution above.
    const _pfEmployerRestrict = employee.pfEmployerContributionBasis === 'Actual' ? false
        : (employee.pfEmployerContributionBasis === 'Ceiling' || employee.pfEmployerContributionBasis === 'Flat') ? true
        : null;
    const _pfEmployerFlat = employee.pfEmployerContributionBasis === 'Flat' ? true
        : (employee.pfEmployerContributionBasis === 'Ceiling' || employee.pfEmployerContributionBasis === 'Actual') ? false
        : null;

    // Breakdown summarizer (used by §12 and by the fixed point immediately below). Declared
    // here rather than at §12 because §4a needs it while pricing, and it only closes over
    // `configMap`, which is already resolved.
    const summarizeUsedSets = (usedSets) => {
        const breakdownMap = new Map();
        for (const item of usedSets || []) {
            const cfg = configMap.get(String(item.set));
            const name = cfg?.name || 'Unknown';
            const key = name.trim().toUpperCase();
            const ex = breakdownMap.get(key);
            if (ex) { ex.value += item.value; ex.amount += item.amount; }
            else breakdownMap.set(key, {
                set: item.set, name, value: item.value, amount: item.amount, masterValue: item.value,
                type: cfg?.type || 'Earning', calcType: cfg?.calcType || 'Flat', category: cfg?.category || 'Other',
                taxability: cfg?.taxability || 'Taxable', taxSection: cfg?.taxSection || '',
                taxExemptionLimit: cfg?.taxExemptionLimit ?? null,
                includeInPFBase: cfg?.includeInPFBase ?? undefined,
                includeInESIBase: cfg?.includeInESIBase ?? undefined,
                includeInGratuityBase: cfg?.includeInGratuityBase ?? undefined,
                includeInBonusBase: cfg?.includeInBonusBase ?? undefined,
            });
        }
        return Array.from(breakdownMap.values());
    };

    const _priceStructure = (employerStatutory) => calculateSalaryStructure(
        latestSalary.salarySets || [], Array.from(configMap.values()),
        { attendanceFactor: combinedFactor, incentiveAmount, totalSalary: latestSalary.totalSalary, employerStatutory }
    );
    let calcResult = _priceStructure(null);

    // ── 4a. Subtract-statutory fixed point ────────────────────────────────────
    // A component configured with `subtractStatutory` (SalarySet.model.js) needs the EMPLOYER's
    // PF/ESI for this month — but those are computed FROM the priced structure, and employer
    // ESI is a percentage of a gross that includes the very component doing the subtracting.
    // Neither can be computed first, so: price, compute statutory, price again, until it stops
    // moving. Converges in two or three passes because each round's correction is a small
    // fraction of the previous one; the loop cap is a backstop, not the expected exit.
    //
    // Runs ONLY when a component actually opts in. For every org that has not, this is a single
    // call producing byte-identical output to before — which is what makes the change provably
    // inert on existing payroll rather than merely believed to be.
    const _needsEmpStat = Array.from(configMap.values()).some(
        c => c?.subtractStatutory?.employerPF === true || c?.subtractStatutory?.employerESI === true
    );
    if (_needsEmpStat && statutoryConfig) {
        let _empStat = { pf: 0, esi: 0 };
        for (let i = 0; i < 12; i++) {
            const _rows = summarizeUsedSets(calcResult.usedSets);
            const _gross = (calcResult.basicpay || 0) + (calcResult.bonuses || 0);
            const _s = computeStatutory({
                grossSalary: _gross,
                pfBase: computePFBase(_rows, statutoryConfig.pfApplyOnComponents),
                config: statutoryConfig,
                pfOptOut: employee.pfOptOut || false,
                pfRestrictToCeiling: _pfRestrict,
                pfFlatAtCeiling: _pfFlat,
                pfEmployerRestrictToCeiling: _pfEmployerRestrict,
                pfEmployerFlatAtCeiling: _pfEmployerFlat,
                esiManualExempt: employee.esiManualExempt || false,
                esiWageRate: _gross,
            });
            const _next = { pf: Number(_s.pfEmployer) || 0, esi: Number(_s.esiEmployer) || 0 };
            if (Math.abs(_next.pf - _empStat.pf) < 0.005 && Math.abs(_next.esi - _empStat.esi) < 0.005) break;
            _empStat = _next;
            calcResult = _priceStructure(_empStat);
        }
    }

    let { basicpay: computedBasicPay, bonuses, deductions, netpay } = calcResult;
    if (computedBasicPay === 0 && bonuses === 0 && (latestSalary.basicpay > 0 || latestSalary.bonuses > 0)) {
        computedBasicPay = (latestSalary.basicpay || 0) * engineProrationFactor;
        bonuses = (latestSalary.bonuses || 0) * engineProrationFactor;
        deductions = (latestSalary.deductions || 0) * engineProrationFactor;
    }
    const calculatedGrossEarning = computedBasicPay + bonuses + incentiveAmount + deputationAllowanceAmount;

    // Negative salary guard: cap loan EMI so net ≥ 0
    const grossAfterOther = Math.max(0, calculatedGrossEarning - deductions - latePenaltyDeduction - manualAbsentDeduction);
    if (loanPenaltyDeduction > grossAfterOther) {
        const scale = grossAfterOther / loanPenaltyDeduction;
        let capped = 0;
        for (const e of loanBreakdown) { e.amount = Math.floor(e.amount * scale * 100) / 100; capped += e.amount; }
        loanPenaltyDeduction = capped;
    }

    let calculatedTotalDeduction = deductions + latePenaltyDeduction + loanPenaltyDeduction + manualAbsentDeduction;

    // ── 12. Breakdown summarizer ──────────────────────────────────────────────
    // `summarizeUsedSets` itself is declared ABOVE, before the structure is priced: §4a's
    // fixed point has to summarise each trial to derive a PF base from it, and a `const`
    // arrow function referenced before its declaration throws (temporal dead zone) rather
    // than hoisting the way a `function` would.
    const salarySetsBreakdownArray = summarizeUsedSets(calcResult.usedSets);

    // §8 — pushed into the real breakdown (not just added to gross above) so PF/ESI/TDS
    // bases (computed FROM this array, section 13 below) apply the CHOSEN component's own
    // includeInPFBase/includeInESIBase/taxability — real tax treatment, not a flat guess.
    // Added symmetrically to both `calculatedGrossEarning` above and this array — unlike
    // incentiveAmount's deliberate asymmetry (gross-only), so this introduces no NEW
    // divergence for section 17's consistency guard to react to.
    if (deputationAllowanceAmount > 0 && _depAllowanceCfg) {
        salarySetsBreakdownArray.push({
            set: _depAllowanceCfg._id, name: _depAllowanceCfg.name,
            value: deputationAllowanceAmount, amount: deputationAllowanceAmount, masterValue: deputationAllowanceAmount,
            type: 'Earning', calcType: _depAllowanceCfg.calcType || 'Flat', category: _depAllowanceCfg.category || 'Other',
            taxability: _depAllowanceCfg.taxability || 'Taxable', taxSection: _depAllowanceCfg.taxSection || '',
            taxExemptionLimit: _depAllowanceCfg.taxExemptionLimit ?? null,
            includeInPFBase: _depAllowanceCfg.includeInPFBase ?? undefined,
            includeInESIBase: _depAllowanceCfg.includeInESIBase ?? undefined,
            includeInGratuityBase: _depAllowanceCfg.includeInGratuityBase ?? undefined,
            includeInBonusBase: _depAllowanceCfg.includeInBonusBase ?? undefined,
        });
    }

    // TDS fix — incentiveAmount is deliberately gross-only (never in this array, see the
    // consistency-guard comment above), so historically NO incentive ever reached
    // computeTaxableEarnings()/TDS regardless of its isTaxable flag.
    //
    // Deliberately NOT pushed into salarySetsBreakdownArray as a synthetic row (unlike the
    // deputation allowance just above) — that was tried first and reverted. Incentives already
    // have their OWN dedicated display path (incentiveBreakdown/incentiveAmount, rendered
    // separately by payslipLines.js, SalaryPayslipSheet.jsx, and the advanced salary grid), so a
    // synthetic row in THIS array would print/sum as a SECOND, duplicate line everywhere those
    // consumers do a generic "every Earning-type row" sweep — deputation allowance has no such
    // parallel source, which is why that pattern is safe there but not here. Instead, the
    // taxable net slice is added directly to the TDS base at each of its two computation sites
    // below (this pass and the §17b waiver re-run) — same tax effect, zero collateral surface.
    const taxableIncentiveNet = incentiveBreakdown.reduce((sum, i) => {
        if (i.isTaxable === false) return sum;
        return sum + (i.direction === 'debit' ? -i.amount : i.amount);
    }, 0);

    // ── 13. Statutory deductions ──────────────────────────────────────────────
    let statutoryResult = { pfEmployee: 0, pfEmployer: 0, pfAdminCharges: 0, pfEDLI: 0, esiEmployee: 0, esiEmployer: 0, esiExempt: true, pt: 0, tds: 0, totalEmployeeStatutory: 0, totalEmployerStatutory: 0 };
    let _tdsOverrideApplied = null; // null = naive computation; non-null = reconciliation flat override was used
    // Hoisted (not just `const` inside the try below) so section 15b — the waiver-correction
    // re-run — can reuse them without re-querying the DB or re-deriving declaration state.
    let _approvedDed = 0, _currentFY = '', _tdsMonthlyOverride = null;
    let _priorDocs = [], _ytdGross = 0, _ytdTDS = 0, _ytdPT = 0, _esiPeriodContributing = false;
    let _esiWageRate = 0, _fullMonthlyGross = 0;
    // (The per-employee PF basis flags — _pfRestrict / _pfFlat / _pfEmployerRestrict /
    // _pfEmployerFlat — are derived ABOVE, before the structure is priced, because the
    // subtract-statutory fixed point at §4a needs the same resolution this section does.
    // Deriving them twice would let the two drift apart.)
    try {
        if (statutoryConfig && (statutoryConfig.pfEnabled || statutoryConfig.esiEnabled || statutoryConfig.ptEnabled || statutoryConfig.tdsEnabled)) {
            const pfBase = computePFBase(salarySetsBreakdownArray, statutoryConfig.pfApplyOnComponents);
            const esiBase = computeESIBase(salarySetsBreakdownArray) || calculatedGrossEarning;
            // TDS base = TAXABLE earnings (NonTaxable excluded, PartiallyTaxable reduced),
            // NOT raw gross. Ratio must be measured against TOTAL gross, not esiBase — esiBase
            // is the PF/ESI wage base, which for orgs that restrict PF/ESI to Basic+DA-style
            // components is narrower than total gross. Dividing taxable-of-everything by
            // taxable-of-a-subset silently inflated the ratio above 1 and blew up the annual
            // TDS projection for exactly those orgs. When no exemptions exist this is still 1,
            // so it's inert for the common case. The ratio carries the same structural
            // exemption into the YTD projection's prior/future months.
            const _taxableMonthly = (computeTaxableEarnings(salarySetsBreakdownArray) || esiBase) + taxableIncentiveNet;
            const _taxableRatio   = calculatedGrossEarning > 0 ? _taxableMonthly / calculatedGrossEarning : 1;

            // Reuses the contracted (attendanceFactor 1.0) structure computed in section 6.
            // Two consumers here: (a) the ESI coverage test, which must run on the WAGE RATE
            // and not on this month's pro-rated earnings — otherwise a low-attendance month
            // drags a ₹68k employee under the ₹21k ceiling and wrongly deducts ESI;
            // (b) the TDS projection's future months.
            _fullMonthlyGross = contractedMonthlyGross || esiBase;
            // Coverage wage = the ESI-eligible slice of the contracted gross (same
            // include/exclude flags as the contribution base, just un-prorated).
            _esiWageRate = computeESIBase(summarizeUsedSets(_contractedCalc.usedSets)) || _fullMonthlyGross;
            // Approved declaration deductions — lapse after the proof window closes (see helper).
            _approvedDed = effectiveApprovedDeductions(taxDeclaration, statutoryConfig);
            _currentFY = `${month <= 3 ? year - 1 : year}-${String((month <= 3 ? year : year + 1)).slice(2)}`;
            _tdsMonthlyOverride = (employee.tdsReconciliation?.financialYear === _currentFY)
                ? employee.tdsReconciliation.monthlyTDS
                : null;
            if (_tdsMonthlyOverride !== null) _tdsOverrideApplied = employee.tdsReconciliation.reconciledAt || new Date();

            // ── Prior FY months — ONE fetch shared by TDS projection, PT annual cap ────
            //    and ESI contribution-period continuation (DRY; avoids 3 separate queries).
            // FY month index: Apr=1 … Mar=12.
            const _fyIndex            = month >= 4 ? month - 3 : month + 9;
            const _remainingInclCurr  = 13 - _fyIndex;   // current + future → TDS divisor
            const _remainingAfterCurr = 12 - _fyIndex;   // future → projection multiplier
            const _fyStartYear        = month >= 4 ? year : year - 1;
            const _priorPeriods = [];
            for (let fi = 1; fi < _fyIndex; fi++) {
                const _m = fi <= 9 ? fi + 3 : fi - 9;
                const _y = _m >= 4 ? _fyStartYear : _fyStartYear + 1;
                _priorPeriods.push({ month: _m, year: _y });
            }
            const _needTdsProj = statutoryConfig.tdsEnabled
                && statutoryConfig.tdsProjectionMethod !== 'Annualized'
                && _tdsMonthlyOverride === null;
            if (_priorPeriods.length > 0 && (_needTdsProj || statutoryConfig.ptEnabled || statutoryConfig.esiEnabled)) {
                // Per-person aggregate (covers mid-year transfers).
                const _rawPriorDocs = await SalaryCalculation.find({
                    employee: employeeID, $or: _priorPeriods,
                }).select('grossSalary month year updatedAt statutory.tds statutory.pt statutory.esiExempt').lean();

                // Collapse to ONE doc per month. A deputized employee can have two docs for the
                // same month — one under the home org, one under the billing org (the unique
                // index is employee+month+year+organizationID, so it permits both). Summing
                // them would inflate _ytdGross and _ytdPT, which silently corrupts the TDS
                // projection and the PT annual cap. Keep the most recently updated doc.
                const _byPeriod = new Map();
                for (const _d of _rawPriorDocs) {
                    const _k = `${_d.year}-${_d.month}`;
                    const _prev = _byPeriod.get(_k);
                    if (!_prev || new Date(_d.updatedAt) > new Date(_prev.updatedAt)) _byPeriod.set(_k, _d);
                }
                _priorDocs = [..._byPeriod.values()];
            }
            for (const _d of _priorDocs) {
                _ytdGross += _d.grossSalary || 0;
                _ytdTDS   += _d.statutory?.tds || 0;
                _ytdPT    += _d.statutory?.pt || 0;
            }

            // ESI contribution-period continuation (A6): if the employee was contributing at
            // the START of the current period (Apr–Sep idx 1–6 / Oct–Mar idx 7–12), ESI
            // continues on actual wages till the period ends even after crossing the ceiling.
            // Determined by the EARLIEST prior doc in-period (handles mid-period joiners).
            if (statutoryConfig.esiEnabled) {
                const _periodStartIdx = _fyIndex <= 6 ? 1 : 7;
                const _periodPriors = _priorDocs
                    .map(_d => ({ exempt: _d.statutory?.esiExempt, fi: (_d.month >= 4 ? _d.month - 3 : _d.month + 9) }))
                    .filter(_d => _d.fi >= _periodStartIdx && _d.fi < _fyIndex)
                    .sort((a, b) => a.fi - b.fi);
                if (_periodPriors.length > 0) _esiPeriodContributing = _periodPriors[0].exempt === false;
            }

            // ── TDS YTD projection (Zoho/greytHR-style annual true-up) ────────────
            // Projects the ANNUAL taxable salary from actual YTD earnings + this month's
            // actual + contracted full-month salary for the remaining months, then spreads
            // (annualTax − ytdTDS) over the months left. Skipped for 'Annualized' orgs or
            // when a mid-year reconciliation override is in force (override wins downstream).
            let _tdsProjection = null;
            if (_needTdsProj) {
                // Uses _fullMonthlyGross (contracted full-attendance gross) computed above.
                // Project in TAXABLE terms: prior + future contracted months scaled by the
                // structural taxable ratio, current month uses its own taxable earnings.
                const _projectedAnnualGross = Math.round(
                    _ytdGross * _taxableRatio + _taxableMonthly + _fullMonthlyGross * _taxableRatio * Math.max(0, _remainingAfterCurr)
                );
                _tdsProjection = {
                    projectedAnnualGross: _projectedAnnualGross,
                    ytdTDS:               _ytdTDS,
                    remainingMonths:      _remainingInclCurr,
                };
            }

            statutoryResult = computeStatutory({
                grossSalary: esiBase, pfBase, config: statutoryConfig,
                pfOptOut: employee.pfOptOut || false,
                pfRestrictToCeiling: _pfRestrict,
                pfFlatAtCeiling: _pfFlat,
                pfEmployerRestrictToCeiling: _pfEmployerRestrict,
                pfEmployerFlatAtCeiling: _pfEmployerFlat,
                esiManualExempt: employee.esiManualExempt || false,
                tdsManualExempt: employee.tdsManualExempt || false,
                approvedDeductions: _approvedDed,
                taxRegimeOverride: employee.taxRegimePreference || null,
                tdsGrossAdjustment: _taxableReimb,
                panValid: isValidPAN(employee.panNumber),
                tdsMonthlyOverride: _tdsMonthlyOverride,
                taxCfg: _taxCfg,
                tdsProjection: _tdsProjection,
                tdsMonthlyGross: _taxableMonthly,
                esiPeriodContributing: _esiPeriodContributing,
                esiWageRate: _esiWageRate,
                month,
                ptYtd: _ytdPT,
                attendanceFactor: combinedFactor,
            });

            // Persist the exact statutory wage bases used this month so the compliance report
            // layer (PF ECR "EPF/EPS wages", ESI MC "wages") reads them verbatim instead of
            // reverse-deriving from rounded contributions. pfBase = uncapped Basic+DA (the report
            // applies the ₹15k ceiling); esiBase = the gross ESI wage.
            statutoryResult.pfWageBase  = Math.round((pfBase  || 0) * 100) / 100;
            statutoryResult.esiWageBase = Math.round((esiBase || 0) * 100) / 100;

            // Perquisite monthly total — sum of Earning components with category='Perquisite' (§17(2)).
            // Already included in grossSalary and thus in TDS base; stored separately for Form 16 Part B reporting.
            statutoryResult.perquisiteAmount = Math.round(
                salarySetsBreakdownArray
                    .filter(i => i.type === 'Earning' && i.category === 'Perquisite')
                    .reduce((s, i) => s + (i.amount || 0), 0)
            );

            // TDS breakdown — step-by-step computation surfaced on salary slips.
            // When the reconciliation override was used, show the projected numbers
            // (from tdsReconciliation) rather than naive slab ÷12 which no longer applies.
            if (statutoryConfig.tdsEnabled) {
                if (_tdsOverrideApplied !== null && employee.tdsReconciliation?.financialYear === _currentFY) {
                    const r = employee.tdsReconciliation;
                    statutoryResult.tdsBreakdown = {
                        regime:             statutoryResult.effectiveTaxRegime || 'New',
                        annualGross:        r.projectedAnnualTax != null ? null : null, // not available from reconciliation alone
                        standardDeduction:  null,
                        approvedDeductions: _approvedDed,
                        taxableIncome:      null,
                        annualTax:          r.projectedAnnualTax || 0,
                        monthlyTDS:         r.monthlyTDS || 0,
                        isReconciled:       true,
                        reconciledAt:       r.reconciledAt,
                        declarationBreakdown: (taxDeclaration?.declarations || [])
                            .filter(i => (i.approvedAmount || 0) > 0)
                            .map(i => ({ section: i.section, subCategory: i.subCategory, approvedAmount: i.approvedAmount || 0 })),
                    };
                } else {
                    statutoryResult.tdsBreakdown = computeTDSBreakdown({
                        monthlyGross:          _taxableMonthly,
                        regime:                statutoryResult.effectiveTaxRegime || 'New',
                        approvedDeductions:    _approvedDed,
                        additionalTaxableIncome: _taxableReimb,
                        panValid:              isValidPAN(employee.panNumber),
                        taxCfg:                _taxCfg,
                        declarationItems:      taxDeclaration?.declarations || [],
                        projectedAnnualGross:  _tdsProjection?.projectedAnnualGross ?? null,
                        ytdTDS:                _tdsProjection?.ytdTDS ?? 0,
                        remainingMonths:       _tdsProjection?.remainingMonths ?? 12,
                    });
                }
            }

            const PF_KW = ['provident fund', 'pf', 'epf'], ESI_KW = ['esi', 'esic', 'employee state insurance'];
            const PT_KW = ['professional tax', 'pt', 'prof tax'], TDS_KW = ['tds', 'income tax', 'tax deducted'];
            const LWF_KW = ['labour welfare', 'labor welfare', 'lwf'];
            const nm = (n, kws) => kws.some(k => n.toLowerCase().includes(k));

            let removedAmt = 0;
            const filtered = salarySetsBreakdownArray.filter(item => {
                if (item.type !== 'Deduction') return true;
                if (statutoryConfig.pfEnabled  && nm(item.name, PF_KW))  { removedAmt += item.amount || 0; return false; }
                if (statutoryConfig.esiEnabled && nm(item.name, ESI_KW)) { removedAmt += item.amount || 0; return false; }
                if (statutoryConfig.ptEnabled  && nm(item.name, PT_KW))  { removedAmt += item.amount || 0; return false; }
                if (statutoryConfig.lwfEnabled && nm(item.name, LWF_KW)) { removedAmt += item.amount || 0; return false; }
                if (statutoryConfig.tdsEnabled && nm(item.name, TDS_KW)) { removedAmt += item.amount || 0; return false; }
                return true;
            });
            calculatedTotalDeduction -= removedAmt;
            deductions -= removedAmt;
            salarySetsBreakdownArray.length = 0;
            salarySetsBreakdownArray.push(...filtered);
            calculatedTotalDeduction += statutoryResult.totalEmployeeStatutory;
            salarySetsBreakdownArray.push(...buildStatutoryRows(statutoryResult));
        }
    } catch (e) { console.error('[computeSalaryCore] Statutory (non-fatal):', e.message); }

    // ── 14. Overtime ──────────────────────────────────────────────────────────
    const otEnabled    = workingHoursConfig?.overtimeEnabled      || false;
    const otMultiplier = workingHoursConfig?.overtimeMultiplier   || 1.0;
    const otGrace      = workingHoursConfig?.overtimeGraceMinutes || 0;
    const stdHours     = workingHoursConfig?.standardWorkingHours || 9;

    let otPerDayRate = perDayBasic;
    if (workingHoursConfig?.overtimeCalculationBaseType === 'Full Pay') otPerDayRate = perDaySalary;
    else if (workingHoursConfig?.overtimeCalculationBaseType === 'Custom') {
        const ca = calculateCustomBaseAmount(latestSalary, workingHoursConfig.overtimeCalculationCustomSets, configMap);
        otPerDayRate = ca / totalDaysInMonth || perDayBasic;
    }

    let effectiveOtEnabled = false;
    if (otEnabled) {
        if      (typeof employee.ot_enabled          === 'boolean') effectiveOtEnabled = employee.ot_enabled;
        else if (typeof employee.designation?.ot_enabled === 'boolean') effectiveOtEnabled = employee.designation.ot_enabled;
        else if (typeof employee.department?.ot_enabled  === 'boolean') effectiveOtEnabled = employee.department.ot_enabled;
    }

    let totalOvertimeHours = 0, totalOvertimePay = 0;
    const overtimeBreakdown = [];
    if (effectiveOtEnabled) {
        for (const record of attendanceRecords) {
            let lastCO = null;
            record.logs?.forEach(l => { if (l.checkOut) { const d = new Date(l.checkOut); if (!lastCO || d > lastCO) lastCO = d; } });
            const shift = resolveShift(employeeID, record.date);
            const shiftStd = shift?.workingHours || stdHours;
            const shiftEndStr = shift?.endTime || '18:00';
            const shiftEnd = new Date(record.date);
            const [eH, eM] = shiftEndStr.split(':').map(Number); shiftEnd.setHours(eH, eM, 0, 0);
            let potOT = (lastCO && lastCO > shiftEnd) ? (lastCO - shiftEnd) / 3600000 : 0;
            potOT = Math.max(0, potOT);
            if (potOT * 60 > otGrace) {
                totalOvertimeHours += potOT;
                const hourlyRate = shiftStd > 0 ? otPerDayRate / shiftStd : 0;
                const pay = potOT * hourlyRate * otMultiplier;
                totalOvertimePay += pay;
                overtimeBreakdown.push({ date: record.date, hours: parseFloat(potOT.toFixed(2)), amount: Math.round(pay * 100) / 100 });
            }
        }
    }

    // deduction = display field: post-statutory structure deductions + LWP display amount
    const deduction = deductions + (isFullPayLWP ? (perDaySalary * absentDays) : manualAbsentDeduction);

    let finalPayableSalary = Math.max(0,
        calculatedGrossEarning - calculatedTotalDeduction + totalOvertimePay + weeklyOffWorkingPay + holidayWorkingPay
    );

    // ── 15. Waiver preservation ───────────────────────────────────────────────
    let adjustedAbsentDays = absentDays;
    let adjustedDeduction = deduction;
    let adjustedFinalPayableSalary = Math.round(finalPayableSalary * 100) / 100;
    let adjustedSalarySetsBreakdown = salarySetsBreakdownArray;
    let preservedWaivedDates = [];

    const preservedWaivedLatePenaltySets = existingCalculation?.waivedLatePenaltySets || 0;
    // WHICH sets HR waived, carried across the recalculation. Recalculating rebuilds
    // latePenaltySets from scratch, so without this the waiver would silently re-point at
    // sets 1..N — and in Bands mode those can be worth a different amount than the ones
    // actually forgiven. Indices are clamped to the newly-computed occurrence count.
    const rawPreservedIdx = existingCalculation?.waivedLatePenaltySetIndices || [];
    const preservedWaivedLatePenaltyIndices = rawPreservedIdx
        .map(Number)
        .filter(i => Number.isInteger(i) && i >= 0 && i < latePenaltyOccurrences);
    // A record that remembers WHICH sets were waived is authoritative, even when some of those
    // indices no longer exist. This run can legitimately produce fewer sets than the waiver
    // referenced (fewer late days), and healing the leftover COUNT into sets 1..N would forgive
    // penalties nobody approved. Only pre-indices records fall back to the first N.
    const hasPreservedIdentity = rawPreservedIdx.length > 0;
    const effectiveWaivedSets = hasPreservedIdentity
        ? preservedWaivedLatePenaltyIndices.length
        : Math.min(preservedWaivedLatePenaltySets, latePenaltyOccurrences);
    const resolvedWaivedIndices = hasPreservedIdentity
        ? preservedWaivedLatePenaltyIndices
        : Array.from({ length: Math.max(0, effectiveWaivedSets) }, (_, i) => i);

    if (effectiveWaivedSets > 0 && latePenaltyOccurrences > 0) {
        // Refund the waived sets at their OWN amounts when the rebuilt sets are priced
        // individually (Bands mode); fall back to the flat average otherwise.
        const idxSet = new Set(resolvedWaivedIndices);
        const setAmts = latePenaltySets.map(s => Math.abs(Number(s.amount) || 0));
        const pricedPerSet = setAmts.length === latePenaltyOccurrences && setAmts.some(a => a > 0);
        const originalLatePenaltyDeduction = latePenaltyDeduction;
        if (pricedPerSet) {
            latePenaltyDeduction = Math.max(0, setAmts.reduce((sum, amt, i) => sum + (idxSet.has(i) ? 0 : amt), 0));
        } else {
            const perOcc = latePenaltyDeduction / latePenaltyOccurrences;
            latePenaltyDeduction = Math.max(0, latePenaltyDeduction - effectiveWaivedSets * perOcc);
        }
        // NOTE: do NOT decrement latePenaltyOccurrences here — it must always reflect the
        // TOTAL count of penalty sets so HandleReviseSalary and the frontend can correctly
        // compute perSet amounts. waivedLatePenaltySets tracks what was waived separately.

        // finalPayableSalary/adjustedFinalPayableSalary (§14 above) were built from
        // calculatedTotalDeduction, which still had the FULL pre-waiver penalty baked in —
        // refund the waived difference here, or the waiver zeroes the DISPLAYED
        // latePenaltyDeduction while the money stays silently deducted from actual pay.
        const waivedAmount = Math.round((originalLatePenaltyDeduction - latePenaltyDeduction) * 100) / 100;
        finalPayableSalary = Math.round(Math.max(0, finalPayableSalary + waivedAmount) * 100) / 100;
        adjustedFinalPayableSalary = Math.round(Math.max(0, adjustedFinalPayableSalary + waivedAmount) * 100) / 100;
    }

    if (existingCalculation?.waivedDeductionDates?.length > 0) {
        // Include lopDates in the match set — a waived date may be LOP (not strictly in absentDates).
        const absSet = new Set([
            ...absentDates.map(d => new Date(d).toISOString().split('T')[0]),
            ...lopDates.map(d => new Date(d).toISOString().split('T')[0]),
        ]);
        preservedWaivedDates = existingCalculation.waivedDeductionDates.filter(
            w => absSet.has(new Date(w.date).toISOString().split('T')[0])
        );
        if (preservedWaivedDates.length > 0) {
            const wCount = preservedWaivedDates.reduce((s, w) => s + (w.waiveDays || 1), 0);
            const wAmt   = preservedWaivedDates.reduce((s, w) => {
                const a = Number(w.amount);
                if (!Number.isFinite(a) || a < 0) return s + perDaySalary * (w.waiveDays || 1);
                // If stored amount is within ₹1 of the exact per-day amount, use the exact value.
                // Prevents a floating-point residue (e.g. 2566.666… - 2566.66 = 0.006…) from
                // leaving a phantom ₹0.01 deduction after waiver preservation.
                const exactAmt = perDaySalary * (w.waiveDays || 1);
                return s + (Math.abs(exactAmt - a) < 1 ? exactAmt : a);
            }, 0);
            // wCount only ever names real attendance-absence dates (waivedDeductionDates is
            // matched against absentDates/lopDates above) — nonEmploymentDays can never be
            // waived, so it's added back unconditionally after wCount is subtracted from the
            // genuine-absence pool.
            adjustedAbsentDays = Math.max(0, absentDays - wCount) + nonEmploymentDays;
            adjustedDeduction  = Math.max(0, deduction - wAmt);
            adjustedFinalPayableSalary = Math.round(Math.max(0, finalPayableSalary + wAmt) * 100) / 100;
            const newFactor = totalDaysInMonth > 0 ? (totalDaysInMonth - adjustedAbsentDays) / totalDaysInMonth : 0;
            componentProrationFactor = newFactor; // adjustedSalarySetsBreakdown below is re-run at newFactor, not combinedFactor
            // Re-RUN the structure at the restored factor rather than re-scaling each row.
            // Rescaling could not re-evaluate Formula components: their masterValue is 0, so
            // `(masterValue || amount)` fell back to the PRE-waiver amount, which was computed
            // against the pro-rated gross. A ceiling-conditioned component (e.g. an ESI salary
            // set with `GrossSalary < 21001`) therefore passed its condition on a ₹6,451
            // one-day gross and charged a bogus ₹49 to an employee earning ₹2,00,000/month.
            // A full re-run re-evaluates conditions, Percentage bases and Flat proration
            // together, so earnings AND structural deductions (PT, PF-as-salary-set, …) all
            // land on the restored pay. Statutory rows (set === null) are computed on their
            // own base downstream and stay untouched.
            // NOTE: newFactor folds the employment-window gap back in via adjustedAbsentDays
            // (nonEmploymentDays), so a mid-month joiner/leaver stays correctly prorated even
            // after a waiver re-run. Mid-month-revision proration (revProrata) is still NOT
            // re-applied here — this path only restores waived attendance days.
            const _restoredCalc = calculateSalaryStructure(
                latestSalary.salarySets || [], Array.from(configMap.values()),
                { attendanceFactor: newFactor, incentiveAmount, totalSalary: latestSalary.totalSalary }
            );
            const _restoredBySet = new Map(
                (_restoredCalc.usedSets || []).map(u => [String(u.set), u.amount])
            );
            adjustedSalarySetsBreakdown = salarySetsBreakdownArray.map(item => {
                if (!item.set) return { ...item };
                const restored = _restoredBySet.get(String(item.set));
                if (restored === undefined) return { ...item };
                return { ...item, amount: Math.round(restored * 100) / 100 };
            });
            // Recompute deduction totals from the restored breakdown so netPay stays consistent
            // (statutory rows carry set === null and are added separately downstream).
            const _restoredStructuralDed = adjustedSalarySetsBreakdown
                .filter(i => String(i.type).toLowerCase() === 'deduction' && i.set)
                .reduce((s, i) => s + (Number(i.amount) || 0), 0);
            deductions = _restoredStructuralDed;
            adjustedDeduction = _restoredStructuralDed;
            // Remove waived dates from lopDates/lopDays so the stored fields stay consistent
            // with absentDays (which already has wCount subtracted via adjustedAbsentDays).
            const waivedIsoSet = new Set(preservedWaivedDates.map(w => new Date(w.date).toISOString().split('T')[0]));
            lopDates = lopDates.filter(d => !waivedIsoSet.has(new Date(d).toISOString().split('T')[0]));
            lopDays  = lopDates.length;
        }
    }

    const preservedManualAdj  = existingCalculation?.manualAdjustmentAmount || 0;
    const preservedAdjustments = existingCalculation?.adjustments || [];
    const preservedIsHold      = existingCalculation?.isHold || false;
    const preservedHoldReason  = existingCalculation?.holdReason || '';
    const structuredAdjTotal   = preservedAdjustments.reduce(
        (acc, c) => acc + (c.type === 'Earning' ? Number(c.amount || 0) : -Number(c.amount || 0)), 0
    );
    adjustedFinalPayableSalary = Math.round(
        Math.max(0, adjustedFinalPayableSalary + preservedManualAdj + structuredAdjTotal) * 100
    ) / 100;

    // ── 16. Arrears ───────────────────────────────────────────────────────────
    let arrearTotal = 0;
    try {
        const pendingArrears = await Arrear.find({ employee: employeeID, status: 'PENDING' }).lean();
        if (pendingArrears.length > 0) {
            arrearTotal = pendingArrears.reduce((s, a) => s + (a.arrearAmount || 0), 0);
            adjustedFinalPayableSalary = Math.round((adjustedFinalPayableSalary + arrearTotal) * 100) / 100;
            finalPayableSalary = Math.round((finalPayableSalary + arrearTotal) * 100) / 100;
            const MN = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
            for (const a of pendingArrears) {
                const entry = { name: `Arrear (${MN[a.forMonth]} ${a.forYear})`, amount: a.arrearAmount || 0, type: (a.arrearAmount || 0) >= 0 ? 'Earning' : 'Deduction', category: 'Arrears' };
                salarySetsBreakdownArray.push(entry);
                if (adjustedSalarySetsBreakdown !== salarySetsBreakdownArray) adjustedSalarySetsBreakdown.push({ ...entry });
            }
        }
    } catch (e) { console.error('[computeSalaryCore] Arrear (non-fatal):', e.message); }

    // ── 17. Consistency guard ─────────────────────────────────────────────────
    const earningSum = (adjustedSalarySetsBreakdown || []).reduce(
        (s, i) => String(i.type).toLowerCase() === 'earning' ? s + (Number(i.amount) || 0) : s, 0
    );
    const consistentGross = earningSum > 0 ? earningSum : calculatedGrossEarning;
    if (Math.abs(consistentGross - calculatedGrossEarning) > 1) {
        // For Full Pay LWP, absent deduction is already baked into consistentGross via proration —
        // only subtract structural (salary-set) deductions to avoid double-counting.
        const totalDedForFinal = preservedWaivedDates.length > 0
            ? (isFullPayLWP ? deductions : adjustedDeduction)
            : (deductions + manualAbsentDeduction);
        adjustedFinalPayableSalary = Math.round(Math.max(0,
            consistentGross + totalOvertimePay + weeklyOffWorkingPay + holidayWorkingPay
            - totalDedForFinal - latePenaltyDeduction - loanPenaltyDeduction
            - (statutoryResult?.totalEmployeeStatutory || 0)
            + preservedManualAdj + structuredAdjTotal + arrearTotal
        ) * 100) / 100;
        finalPayableSalary = adjustedFinalPayableSalary;
    }

    // ── 17b. Statutory re-run after waiver restoration ────────────────────────
    // Section 13 computed PF/ESI/PT/TDS against the RAW attendance-prorated gross —
    // if the whole (or most of the) month was marked absent, that base is ~₹0. The
    // waiver in section 15 then restores the employee's actual pay, but statutory
    // was never told about it. Re-run it here against the restored gross so a fully
    // waived employee doesn't silently end up with ₹0 PF/ESI/TDS despite full pay.
    if (preservedWaivedDates.length > 0 && Math.abs(consistentGross - calculatedGrossEarning) > 1 && statutoryConfig &&
        (statutoryConfig.pfEnabled || statutoryConfig.esiEnabled || statutoryConfig.ptEnabled || statutoryConfig.tdsEnabled)) {
        try {
            const _pfBase2        = computePFBase(adjustedSalarySetsBreakdown, statutoryConfig.pfApplyOnComponents);
            const _esiBase2       = computeESIBase(adjustedSalarySetsBreakdown) || consistentGross;
            const _taxableMonthly2 = (computeTaxableEarnings(adjustedSalarySetsBreakdown) || _esiBase2) + taxableIncentiveNet;
            // Same fix as section 13's _taxableRatio: measure against total gross
            // (consistentGross), not the PF/ESI-restricted _esiBase2 — see comment there.
            const _taxableRatio2  = consistentGross > 0 ? _taxableMonthly2 / consistentGross : 1;

            const _fyIndex2            = month >= 4 ? month - 3 : month + 9;
            const _remainingInclCurr2  = 13 - _fyIndex2;
            const _remainingAfterCurr2 = 12 - _fyIndex2;
            const _needTdsProj2 = statutoryConfig.tdsEnabled
                && statutoryConfig.tdsProjectionMethod !== 'Annualized'
                && _tdsMonthlyOverride === null;

            let _tdsProjection2 = null;
            if (_needTdsProj2) {
                // Reuse the contracted structure computed in section 13 (same inputs) —
                // recomputing it here would be identical work.
                const _fullMonthlyGross2 = _fullMonthlyGross || masterGross || _esiBase2;
                const _projectedAnnualGross2 = Math.round(
                    _ytdGross * _taxableRatio2 + _taxableMonthly2 + _fullMonthlyGross2 * _taxableRatio2 * Math.max(0, _remainingAfterCurr2)
                );
                _tdsProjection2 = {
                    projectedAnnualGross: _projectedAnnualGross2,
                    ytdTDS:               _ytdTDS,
                    remainingMonths:      _remainingInclCurr2,
                };
            }

            // Waiver restores pay for specific absent dates, so LWF (if prorated) must use the
            // RESTORED attendance factor here, not the original combinedFactor — otherwise a
            // fully-waived month would still show a near-zero LWF despite full pay. Mirrors the
            // `newFactor` restoration math above (totalDaysInMonth - adjustedAbsentDays).
            const _restoredFactor2 = totalDaysInMonth > 0
                ? (totalDaysInMonth - adjustedAbsentDays) / totalDaysInMonth
                : combinedFactor;

            const statutoryResult2 = computeStatutory({
                grossSalary: _esiBase2, pfBase: _pfBase2, config: statutoryConfig,
                pfOptOut: employee.pfOptOut || false,
                pfRestrictToCeiling: _pfRestrict,
                pfFlatAtCeiling: _pfFlat,
                pfEmployerRestrictToCeiling: _pfEmployerRestrict,
                pfEmployerFlatAtCeiling: _pfEmployerFlat,
                esiManualExempt: employee.esiManualExempt || false,
                tdsManualExempt: employee.tdsManualExempt || false,
                approvedDeductions: _approvedDed,
                taxRegimeOverride: employee.taxRegimePreference || null,
                tdsGrossAdjustment: _taxableReimb,
                panValid: isValidPAN(employee.panNumber),
                tdsMonthlyOverride: _tdsMonthlyOverride,
                taxCfg: _taxCfg,
                tdsProjection: _tdsProjection2,
                tdsMonthlyGross: _taxableMonthly2,
                esiPeriodContributing: _esiPeriodContributing,
                esiWageRate: _esiWageRate,
                month,
                ptYtd: _ytdPT,
                attendanceFactor: _restoredFactor2,
            });
            statutoryResult2.pfWageBase  = Math.round((_pfBase2  || 0) * 100) / 100;
            statutoryResult2.esiWageBase = Math.round((_esiBase2 || 0) * 100) / 100;
            statutoryResult2.perquisiteAmount = Math.round(
                adjustedSalarySetsBreakdown
                    .filter(i => i.type === 'Earning' && i.category === 'Perquisite')
                    .reduce((s, i) => s + (i.amount || 0), 0)
            );
            if (statutoryConfig.tdsEnabled) {
                if (_tdsOverrideApplied !== null && employee.tdsReconciliation?.financialYear === _currentFY) {
                    const r = employee.tdsReconciliation;
                    statutoryResult2.tdsBreakdown = {
                        regime: statutoryResult2.effectiveTaxRegime || 'New',
                        annualGross: null, standardDeduction: null,
                        approvedDeductions: _approvedDed, taxableIncome: null,
                        annualTax: r.projectedAnnualTax || 0, monthlyTDS: r.monthlyTDS || 0,
                        isReconciled: true, reconciledAt: r.reconciledAt,
                        declarationBreakdown: (taxDeclaration?.declarations || [])
                            .filter(i => (i.approvedAmount || 0) > 0)
                            .map(i => ({ section: i.section, subCategory: i.subCategory, approvedAmount: i.approvedAmount || 0 })),
                    };
                } else {
                    statutoryResult2.tdsBreakdown = computeTDSBreakdown({
                        monthlyGross: _taxableMonthly2,
                        regime: statutoryResult2.effectiveTaxRegime || 'New',
                        approvedDeductions: _approvedDed,
                        additionalTaxableIncome: _taxableReimb,
                        panValid: isValidPAN(employee.panNumber),
                        taxCfg: _taxCfg,
                        declarationItems: taxDeclaration?.declarations || [],
                        projectedAnnualGross: _tdsProjection2?.projectedAnnualGross ?? null,
                        ytdTDS: _tdsProjection2?.ytdTDS ?? 0,
                        remainingMonths: _tdsProjection2?.remainingMonths ?? 12,
                    });
                }
            }

            // Swap in corrected statutory rows — drop any (zero-valued) synthetic rows the
            // first pass may have added, then push the corrected non-zero ones.
            adjustedSalarySetsBreakdown = adjustedSalarySetsBreakdown.filter(i => !isStatutoryRow(i));
            adjustedSalarySetsBreakdown.push(...buildStatutoryRows(statutoryResult2));

            // The payable above already had the STALE (near-zero) statutory total subtracted
            // once — subtract only the incremental difference so OT/WO/holiday/arrears/manual
            // adjustments already folded in don't get double-counted.
            const _statutoryDelta = statutoryResult2.totalEmployeeStatutory - statutoryResult.totalEmployeeStatutory;
            adjustedFinalPayableSalary = Math.round(Math.max(0, adjustedFinalPayableSalary - _statutoryDelta) * 100) / 100;
            finalPayableSalary = adjustedFinalPayableSalary;

            statutoryResult = statutoryResult2;
        } catch (e) { console.error('[computeSalaryCore] Statutory re-run (non-fatal):', e.message); }
    }

    // ── 18. Reimbursements ────────────────────────────────────────────────────
    let reimbursementTotal = 0, taxableReimbursementTotal = 0;
    const reimbursementBreakdown = [];
    for (const r of _reimbursements) {
        const flags = _reimbCatMap.get(r.category);
        if (flags && !flags.includeInSalaryCalc) continue;
        const amt = r.approvedAmount || r.amount;
        const taxable = flags?.isTaxable === true;
        reimbursementTotal += amt;
        if (taxable) taxableReimbursementTotal += amt;
        reimbursementBreakdown.push({ reimbursementId: r._id, category: r.category, title: r.title, amount: amt, isTaxable: taxable });
    }

    // ── 19. Build calcData ────────────────────────────────────────────────────
    const calcData = {
        totalDaysInMonth, weeklyOffs, publicHolidays: publicHolidaysCount, totalWorkingDays,
        // Persisted so payslips/reports can badge the row "Attendance Exempt" and
        // explain why a zero-punch month still paid in full.
        attendanceExempt,
        presentDays, halfDayCount, approvedLeaveDays: totalLeaveDays,
        absentDays: adjustedAbsentDays, netPay, perDaySalary,
        masterGrossSalary: Math.round((masterGross || netPay) * 100) / 100,
        hourlyRate: otPerDayRate / (stdHours || 9),
        deductions,
        deduction: adjustedDeduction + latePenaltyDeduction,
        loanDeduction: loanPenaltyDeduction, loanBreakdown,
        overtimeHours: parseFloat(totalOvertimeHours.toFixed(2)),
        overtimePay: Math.round(totalOvertimePay * 100) / 100, overtimeBreakdown,
        finalPayableSalary: adjustedFinalPayableSalary,
        attendanceDates, leaveDates: leaveDatesDetails,
        absentDates: finalAbsentDates,
        halfDayAbsentDates,
        // Days in this month still ahead of today (IST) when this run happened — treated as
        // paid, not absent (see notYetElapsedSet in lopEngine.js). A non-zero count means this
        // is a provisional run; recalculate closer to payday once these days have occurred.
        notYetElapsedDays: notYetElapsedSet.size,
        notYetElapsedDates,
        holidayDates: holidays.filter(h => h.isOptional !== true && h.isOptional !== 'true').map(h => h.date),
        optionalHolidayDates: holidays.filter(h => h.isOptional === true || h.isOptional === 'true').map(h => h.date),
        weeklyOffDates,
        halfWeeklyOffDates,
        // Full-WO dates that were pre-eligibility AND charged like an ordinary working day
        // (weeklyOffEligibilityTreatment: 'ShownButPayable') — subset of weeklyOffDates, kept
        // separate so the payslip/report can explain why one of the displayed "Weekly-Off"
        // dates still shows up as Absent/LOP. See Docs/WEEKLY_OFF_ELIGIBILITY_WAITING_PERIOD_PLAN.md §7.3.
        preEligibilityWeeklyOffDates,
        waivedDeductionDates: preservedWaivedDates, manualAdjustmentAmount: preservedManualAdj,
        adjustments: preservedAdjustments, isHold: preservedIsHold, holdReason: preservedHoldReason,
        isRevised: !!(preservedWaivedDates.length > 0 || preservedManualAdj !== 0 || preservedAdjustments.length > 0 || preservedWaivedLatePenaltySets > 0),
        weeklyOffWorkingDays, weeklyOffWorkingPay: Math.round(weeklyOffWorkingPay * 100) / 100,
        holidayWorkingDays,  holidayWorkingPay:  Math.round(holidayWorkingPay * 100) / 100,
        lateDaysCount, latePenaltyOccurrences, latePenaltySets,
        latePenaltyDeduction: Math.round(latePenaltyDeduction * 100) / 100,
        // Count and identity are written from the SAME resolution, so they can never disagree
        // (a disagreement is what let a stale count resurrect a dropped waiver).
        waivedLatePenaltySets: effectiveWaivedSets,
        waivedLatePenaltySetIndices: resolvedWaivedIndices,
        waivedLatePenalty: effectiveWaivedSets > 0 && effectiveWaivedSets >= latePenaltyOccurrences,
        incentiveAmount, incentiveBreakdown,
        salarySetsBreakdown: adjustedSalarySetsBreakdown,
        // Attendance factor actually applied to salarySetsBreakdown[].amount this run — see
        // the definition comment near combinedFactor (§11) for why this can't be re-derived
        // from presentDays/totalDaysInMonth alone. Rounded to 8dp only to drop float noise,
        // NOT to currency precision — the payslip uses this as a DIVISOR against rupee amounts
        // (EARNED ÷ factor = ACTUAL), so a 4dp rounding here (0.1290 vs the true 0.12903226)
        // was visibly off by several rupees on every row once multiplied back out.
        componentProrationFactor: Math.round(componentProrationFactor * 1e8) / 1e8,
        shiftInfo: _shiftInfo,
        attendanceDetails, pendingAttendanceDates,
        grossSalary: Math.round(consistentGross * 100) / 100,
        totalEarnings: Math.round((consistentGross + structuredAdjTotal + totalOvertimePay + weeklyOffWorkingPay + holidayWorkingPay + preservedManualAdj) * 100) / 100,
        // totalDeductions is the REPORTING total (Simple List, HR Reports, Excel exports) —
        // every consumer pairs it against `grossSalary` above, which is already PRORATED for
        // LOP/absent days. Under "Full Pay" LWP (isFullPayLWP), `adjustedDeduction` also bakes
        // in that same LOP value as a display amount (see `deduction` §14 above) — including it
        // here too would double-count the same days. Mirrors the exact rule the consistency
        // guard (§17 `totalDedForFinal`) and finalPayableSalary already use for the real payable
        // amount. `calcData.deduction` below is left untouched: the Advanced ledger and the
        // Revise-modal LOP-rate reconstruction both deliberately pair it with the UNPRORATED
        // master gross and need the notional amount present.
        totalDeductions: Math.round(((isFullPayLWP ? deductions : adjustedDeduction) + latePenaltyDeduction + loanPenaltyDeduction + statutoryResult.totalEmployeeStatutory) * 100) / 100,
        autoLeaveDays: Math.round(autoLeaveDays * 100) / 100,
        lopDays: Math.round(lopDays * 100) / 100, lopDates, autoLopDays, autoLeaveBreakdown,
        homeOrganizationID: orgID || null,
        billingOrganizationID: billingOrgID?.toString() !== orgID?.toString() ? billingOrgID : null,
        isDeputed, statutory: _tdsOverrideApplied !== null
            ? { ...statutoryResult, tdsWasReconciled: true, tdsReconciledAt: _tdsOverrideApplied }
            : statutoryResult,
        arrearAmount: arrearTotal,
        reimbursementAmount: reimbursementTotal,
        taxableReimbursementAmount: taxableReimbursementTotal, reimbursementBreakdown,
        revisionInfo: revProrata ? {
            revisionID: revProrata.revision._id, effectiveFrom: revProrata.revision.effectiveFrom,
            oldCTC: revProrata.revision.oldCTC,  newCTC: revProrata.revision.newCTC,
            daysAtOld: revProrata.daysOld,        daysAtNew: revProrata.daysNew,
        } : undefined,
        prorateInfo: prorateInfo || undefined,
    };

    return { calcData, compOffChanged };
};

/**
 * Calculates salary structure based on configuration and inputs.
 *
 * @param {Array} inputSets - Array of { set: ID, value: Number, formulaOverride?, valueIsAmount? }
 * @param {Array} configDocs - Mongoose docs for SalarySet
 * @param {Object} options - { attendanceFactor, incentiveAmount, totalSalary,
 *                             totalSalaryLegacy, treatAllAsAbsolute }
 * @returns {Object} { basicpay, bonuses, deductions, netpay, usedSets }
 *
 * ── `totalSalary` vs `totalSalaryLegacy` ────────────────────────────────────────────────
 * They are opposites and must not be confused.
 *
 *   totalSalary        the Total Salary entered on the Salary record. Components whose master
 *                      carries `baseType: 'TotalSalary'` are priced as a percentage OF it,
 *                      here, on the server. `value` stays the percentage.
 *   totalSalaryLegacy  "the caller already did that arithmetic in the browser" — Percentage
 *                      values arrive pre-multiplied into rupees and must be taken as-is.
 *                      Retained only for reading records written that way; nothing sends it
 *                      any more. Its per-line successor is `valueIsAmount`.
 *
 * EVERY CALL SITE MUST PASS `totalSalary` when it has one. A 'TotalSalary' component priced
 * without it resolves to 0 and silently drops out of the payslip — no error, just a missing
 * line and a smaller net.
 */
/**
 * Per-calculation tracing, OFF unless `SALARY_ENGINE_DEBUG=true`.
 *
 * These lines used to print unconditionally. This function runs several times per employee per
 * payroll run (contracted gross, the main pass, the waiver re-run) and again for every arrear
 * trigger and every CTC preview keystroke — so one bulk calculation for a few hundred people
 * wrote thousands of lines, each carrying that person's Basic and Net to stdout. Payroll
 * figures do not belong in application logs by default, and the volume buried anything else
 * that happened during the run.
 */
const engineDebug = process.env.SALARY_ENGINE_DEBUG === 'true';

export const calculateSalaryStructure = (inputSets, configDocs, options = {}) => {
    const {
        attendanceFactor = 1.0,
        incentiveAmount = 0,
        totalSalary = 0,
        totalSalaryLegacy = 0,
        treatAllAsAbsolute = false,
        // Employer-side statutory already computed for THIS month, for components configured
        // with `subtractStatutory` (SalarySet.model.js) — "Special Allowance = the total, minus
        // Basic and HRA, minus what the employer pays in PF and ESI".
        //
        // Passed IN rather than computed here on purpose. statutoryEngine owns those figures
        // (Docs/STATUTORY_COMPLIANCE_PLAN.md §0 names it as the file to extend, never to copy)
        // and it needs a priced structure to work from — so the caller prices, computes
        // statutory, and prices again. computeEmployeeSalaryCore does exactly that below.
        //
        // Defaults to zero, which is what every existing caller passes implicitly: a component
        // with no `subtractStatutory` flags never reads this, so orgs that have not opted in
        // are bit-for-bit unaffected.
        employerStatutory = null,
        // Revision preview only (SalaryRevisionCore.service.js's priceStructure). A deactivated
        // component must stop being paid on every LIVE payroll path (create/update/calc) — that
        // is what the `isActive !== false` filter below is for — but a revision preview needs
        // the opposite: it must still price a deactivated component that is on the employee's
        // record (paired with the INACTIVE warning priceStructure raises), so HR sees what they
        // are about to change instead of the row silently vanishing from the preview.
        includeInactive = false
    } = options;
    const totalSalaryBase = Number(totalSalary) || 0;
    const empStatPF = Number(employerStatutory?.pf) || 0;
    const empStatESI = Number(employerStatutory?.esi) || 0;

    // Identify the IDs that are actually assigned to the employee
    const inputSetIds = new Set();
    // Formula components (e.g. HRA = 50% of Basic) normally always recompute from their
    // formula, ignoring whatever value was submitted. This set carries the per-employee
    // manual-override flag (Salary.salarySets[].formulaOverride) through so Pass 2 below can
    // treat a flagged Formula component as a plain entered amount instead of recalculating it —
    // e.g. an employee whose role doesn't get HRA can have it forced to exactly 0.
    const formulaOverrideSetIds = new Set();
    // Per-line "this value is already rupees" — the successor to the call-wide
    // `totalSalaryLegacy`/`treatAllAsAbsolute` flags, which could only be right for a whole
    // record at once. See Salary.model.js salarySets[].valueIsAmount for why live data needs it.
    const valueIsAmountSetIds = new Set();
    if (Array.isArray(inputSets)) {
        inputSets.forEach(s => {
            const id = s.set || s.id || s._id;
            if (id) inputSetIds.add(id.toString());
            if (id && s.formulaOverride) formulaOverrideSetIds.add(id.toString());
            if (id && s.valueIsAmount) valueIsAmountSetIds.add(id.toString());
        });
    }

    // Filter configDocs to ONLY include what is actually assigned to the employee
    // This prevents "shadowed" or "deleted" global defaults from interfering.
    //
    // `isActive !== false` because a DEACTIVATED component must stop being paid — otherwise
    // "Inactive" in Salary Sets means nothing except "hidden from the picker", and the
    // component keeps appearing on payslips and revision screens indefinitely.
    // `!== false` rather than `=== true`: the field defaults to true and older documents may
    // not carry it at all, so only an explicit deactivation excludes a component.
    // (utils/salarySetScope.js already filters the same way when resolving what an org may use.)
    const activeConfigs = configDocs.filter(c => inputSetIds.has(String(c._id)) && (includeInactive || c.isActive !== false));

    const idToInputVal = new Map();
    if (Array.isArray(inputSets)) {
        inputSets.forEach(s => {
            const id = s.set || s.id || s._id;
            if (id) {
                // If value is 0 or undefined, try using amount (often the flat master value)
                // Use a string key for consistent Map lookups
                const val = (s.value !== undefined && s.value !== 0) ? s.value : (s.amount || 0);
                idToInputVal.set(id.toString(), Number(val) || 0);
            }
        });
    }
    
    // Maintain deterministic order: Flat first, then Earnings, then Deductions
    const evaluatedAmounts = new Map();
    const usedSets = [];

    /**
     * Build one output line.
     *
     * `usedSets` IS what gets persisted as Salary.salarySets, and the next load reads the
     * per-line flags back out of THAT array rather than from this call's input — so a flag
     * this function forgets to copy survives exactly one calculation and then silently
     * reverts. Every pass goes through here so there is one place that can forget, not three.
     *
     * `consumedAsRupees` is how a caller-level "these values are already amounts" claim becomes
     * a durable property of the record. `treatAllAsAbsolute` and `totalSalaryLegacy` describe
     * ONE call; the saved row outlives it, and every later recompute (payroll, arrears, a
     * re-save) arrives without them and reads the rupees as a percentage. That is the exact
     * defect scripts/migrateLegacyPercentageValues.js exists to repair on historic data —
     * stamping it at write time stops new rows joining them.
     */
    const emit = (config, value, amount, consumedAsRupees = false) => {
        const id = String(config._id);
        const line = { set: config._id, value, amount };
        // INDEPENDENTLY, not as an either/or. They answer different questions — "was this
        // amount typed for this employee" and "is this line's value rupees rather than a
        // percentage" — and a line can truthfully be both. Emitting only the override dropped
        // valueIsAmount from any legacy row somebody overrode, so turning the override back
        // OFF left a bare rupee figure on a Percentage component and the 25x mispricing
        // returned on a record the migration had already repaired.
        if (formulaOverrideSetIds.has(id)) line.formulaOverride = true;
        if (valueIsAmountSetIds.has(id) || consumedAsRupees) line.valueIsAmount = true;
        usedSets.push(line);
    };

    let basicPay = 0; // Accumulates Flat Earnings
    let otherEarnings = 0; // Accumulates Percentage/Formula Earnings
    let totalDeductions = 0;

    // Helper: Calculate Base Value for Percentages/Formulas
    const getBaseValue = (config) => {
        let base = 0;
        // '% of Total Salary' short-circuits the component walk entirely: the base is the
        // figure HR typed, not anything derived from the other components. Deliberately
        // ignores baseComponents — a component cannot be a percentage of the total AND of
        // a component list, and the master's baseType is the explicit answer to which.
        if (config.baseType === 'TotalSalary') {
            base = totalSalaryBase;
            if (config.formulaConfig && config.formulaConfig.includeIncentive) {
                base += incentiveAmount;
            }
            return base;
        }
        if (config.baseComponents && config.baseComponents.length > 0) {
            for (const bid of config.baseComponents) {
                base += (evaluatedAmounts.get(String(bid)) || 0);
            }
        } else {
            // Robust dynamic fallback: sum all Flat Earnings assigned to the employee
            for (const [sId, amount] of evaluatedAmounts.entries()) {
                const sCfg = activeConfigs.find(c => String(c._id) === sId);
                if (sCfg && sCfg.type === 'Earning' && sCfg.calcType === 'Flat') {
                    base += amount;
                }
            }
        }
        
        // Include Incentive if configured (usually for ESI/PF base)
        if (config.formulaConfig && config.formulaConfig.includeIncentive) {
            base += incentiveAmount;
        }
        return base;
    };

    // Helper: Check Formula Condition
    const checkCondition = (config, currentGross) => {
        const formula = config.formulaConfig || {};
        if (!formula.condition || formula.condition.field === 'None') return true;
        
        if (formula.condition.field === 'GrossSalary') {
            const target = formula.condition.value;
            const op = formula.condition.operator;
            switch (op) {
                case '<': return currentGross < target;
                case '<=': return currentGross <= target;
                case '>': return currentGross > target;
                case '>=': return currentGross >= target;
                case '==': return currentGross == target;
                case '!=': return currentGross != target;
                default: return true;
            }
        }
        return true;
    };

    let currentGross = incentiveAmount; // Cumulative earnings for formula conditions - include monthly incentive from start


    // PASS 1: Flat components (Prorated)
    for (const config of activeConfigs) {
        if (config.calcType === 'Flat') {
            const masterValue = idToInputVal.get(String(config._id)) || 0;
            let amount = masterValue * attendanceFactor;
            
            // WHOLE RUPEES. Nobody is paid half a rupee, and a percentage structure produces
            // fractions constantly — "50% of 53,485" is 26,742.5, which then reached payslips,
            // PF/ESI bases and the revision preview. Rounded HERE, before the amount is stored
            // and before any later component uses it as a base, so an HRA priced off Basic is a
            // percentage of the rounded Basic and the components still sum to the gross exactly.
            amount = Math.round(amount);
            evaluatedAmounts.set(String(config._id), amount);
            emit(config, masterValue, amount);

            if (config.type === 'Earning') {
                currentGross += amount;
                if (config.calcType === 'Flat') basicPay += amount;
                else otherEarnings += amount;
            } else {
                totalDeductions += amount;
            }
        }
    }

    // PASS 2 runs in two halves, and the split is load-bearing.
    //
    // A '% of Total Salary' component depends on NOTHING but the entered total, while a
    // Formula or %-of-Components component can depend on IT ("Basic = 50% of Total", then
    // "HRA = 50% of Basic"). Evaluated in one loop, the answer depended on the order Mongo
    // happened to return the SalarySet documents in: with the configs the other way round,
    // HRA read Basic out of `evaluatedAmounts` before it was there, got 0, and priced itself
    // at zero — silently, on a structure that looks completely ordinary.
    //
    // So: total-based components first, then everything that might reference them.
    // (Chains WITHIN the second half — a Formula referencing another Formula — remain
    // order-dependent. That is pre-existing behaviour, unchanged here, and documented in
    // Docs/FOUR_MODULE_PARITY_BUILD.md rather than silently altered under live payroll.)
    const isTotalBasedEarning = (c) =>
        c.type === 'Earning' && c.calcType === 'Percentage' && c.baseType === 'TotalSalary';
    // A BALANCING formula is the mirror image and has to run LAST, not first: "Special
    // Allowance = the total, minus Basic, minus HRA, minus employer PF/ESI" reads the very
    // components it subtracts, so priced early it sees them as 0 and absorbs the entire total.
    //
    // Deliberately keyed on `subtractStatutory` — a field no component carried before this
    // release — and NOT on `subtractComponents`. Widening it to the latter would reorder
    // Formula components that already exist in live orgs, changing pay for a structure nobody
    // asked us to touch; the ordering of those stays exactly as it was.
    const isBalancingFormula = (c) =>
        c.type === 'Earning' && c.calcType === 'Formula'
        && (c.subtractStatutory?.employerPF === true || c.subtractStatutory?.employerESI === true);
    const pass2Order = [
        ...activeConfigs.filter(isTotalBasedEarning),
        ...activeConfigs.filter(c => !isTotalBasedEarning(c) && !isBalancingFormula(c)),
        ...activeConfigs.filter(c => !isTotalBasedEarning(c) && isBalancingFormula(c)),
    ];

    // PASS 2: Percentage and Formula Earnings
    for (const config of pass2Order) {
        if (config.type === 'Earning' && config.calcType !== 'Flat') {
            const masterValue = idToInputVal.get(String(config._id)) || 0;
            let amount = 0;
            let consumedAsRupees = false;
            const baseValue = getBaseValue(config);

            if (formulaOverrideSetIds.has(String(config._id))) {
                // Per-employee manual override — treat exactly like a Flat entered amount
                // (still prorated by attendance) instead of recomputing from the formula.
                // Applies to Percentage as well as Formula: the client's ask was that an
                // override work "on the total-based ones too", and a % of Total component is
                // exactly where HR needs to force a specific rupee figure for one person.
                amount = masterValue * attendanceFactor;
            } else if (config.calcType === 'Percentage') {
                if (valueIsAmountSetIds.has(String(config._id))) {
                    // Per-line evidence beats master configuration: this line was WRITTEN as
                    // rupees, whatever the master says today. STILL prorated by attendance,
                    // exactly like formulaOverrideSetIds just above and like Pass 1's Flat
                    // components — "entered as rupees" answers a different question than
                    // "exempt from attendance", and conflating them let a fully-absent month
                    // pay the whole contracted salary for any component entered this way,
                    // silently, whenever the org's LWP deduction basis is 'Full Pay' (the
                    // default): that mode has NO separate LOP line — it relies entirely on
                    // component-level proration to reflect absence, so an unprorated line here
                    // was never reduced by anything. Live records confirmed this: attendanceFactor
                    // 1.0 and 0.13 (27 LOP days of 31) produced the IDENTICAL amount before this
                    // fix. A no-op everywhere attendanceFactor is 1.0 (every CTC create/update/
                    // preview call site), so this only changes output for a payroll run with
                    // actual LOP/absence on a line entered this way.
                    amount = masterValue * attendanceFactor;
                } else if (config.baseType === 'TotalSalary') {
                    // Deliberately ahead of the two legacy flags below. Those flags mean "the
                    // caller already resolved this to rupees", and no caller that predates
                    // baseType could have produced a TotalSalary component — so a master that
                    // says '% of Total Salary' is always honoured as one. getBaseValue has
                    // already resolved the base to the entered Total Salary.
                    //
                    // Prorated explicitly: unlike a %-of-Components component there is no
                    // already-prorated Flat amount underneath to inherit proration from, so
                    // without this a LOP month would shrink every component EXCEPT these.
                    amount = ((baseValue * masterValue) / 100) * attendanceFactor;
                } else if (totalSalaryLegacy > 0 || treatAllAsAbsolute) {
                    // Trust pre-calculated input. Recorded on the output line so the NEXT
                    // recompute — which arrives without these call-level flags — reads it the
                    // same way. Bulk import (Excel supplies rupee amounts) is the main caller.
                    amount = masterValue;
                    consumedAsRupees = true;
                } else {
                    amount = (baseValue * masterValue) / 100;
                }
            } else if (config.calcType === 'Formula') {
                const formula = config.formulaConfig || {};
                const p = formula.percentage || 0;
                // A Formula priced off the entered Total Salary needs the SAME explicit
                // proration the Percentage branch applies, and for the same reason: its base is
                // a contracted figure, not an already-prorated component amount. Without this a
                // balancing component ("the total, minus Basic, minus HRA") subtracts PRORATED
                // components from an UNPRORATED total, so it GROWS as attendance falls — on a
                // half-month it more than doubled instead of halving.
                // Components-based Formulas are untouched: their base is built from amounts
                // Pass 1 already prorated, and prorating again would apply the factor twice.
                let formulaBase = config.baseType === 'TotalSalary'
                    ? baseValue * attendanceFactor
                    : baseValue;

                if (formula.subtractComponents && formula.subtractComponents.length > 0) {
                    for (const sid of formula.subtractComponents) {
                        formulaBase -= (evaluatedAmounts.get(String(sid)) || 0);
                    }
                }

                // Employer-side statutory this component is configured to absorb. Supplied by
                // the caller (see the `employerStatutory` option) because statutoryEngine owns
                // those figures and needs a priced structure to produce them. Prorated to match
                // the base it is subtracted from.
                if (config.subtractStatutory?.employerPF) formulaBase -= empStatPF * attendanceFactor;
                if (config.subtractStatutory?.employerESI) formulaBase -= empStatESI * attendanceFactor;

                if (checkCondition(config, currentGross)) {
                    amount = (formulaBase * p) / 100;
                    // `!= null`, NOT truthiness. A limit of ZERO is the one that matters most:
                    // `minLimit: 0` is how a balancing component is stopped from going negative
                    // when the fixed components and statutory exceed the total, and under a
                    // truthy test it was silently ignored — the component went to -72,300 in
                    // the scenario audit. CtcBreakup.applyLimits already tested it this way; the
                    // two engines disagreed.
                    if (formula.maxLimit != null) amount = Math.min(amount, formula.maxLimit);
                    if (formula.minLimit != null) amount = Math.max(amount, formula.minLimit);
                    if (formula.roundUp) amount = Math.ceil(amount);
                }
            }

            // WHOLE RUPEES. Nobody is paid half a rupee, and a percentage structure produces
            // fractions constantly — "50% of 53,485" is 26,742.5, which then reached payslips,
            // PF/ESI bases and the revision preview. Rounded HERE, before the amount is stored
            // and before any later component uses it as a base, so an HRA priced off Basic is a
            // percentage of the rounded Basic and the components still sum to the gross exactly.
            amount = Math.round(amount);
            evaluatedAmounts.set(String(config._id), amount);
            emit(config, masterValue, amount, consumedAsRupees);

            if (config.type === 'Earning') {
                currentGross += amount;
                if (config.calcType === 'Flat') basicPay += amount;
                else otherEarnings += amount;
            }
        }
    }

    // PASS 3: Percentage and Formula Deductions
    for (const config of activeConfigs) {
        if (config.type === 'Deduction' && config.calcType !== 'Flat') {
            const masterValue = idToInputVal.get(String(config._id)) || 0;
            let amount = 0;
            const baseValue = getBaseValue(config);

            if (formulaOverrideSetIds.has(String(config._id))) {
                amount = masterValue * attendanceFactor;
            } else if (config.calcType === 'Percentage') {
                // Note the asymmetry with Pass 2, and that it is deliberate: the call-wide
                // `treatAllAsAbsolute` / `totalSalaryLegacy` flags are NOT honoured here.
                // The browser-side hack only ever pre-multiplied EARNINGS, so live records
                // hold genuine percentages on their Percentage deductions (an ESI line at
                // 0.75%). Reading those as rupees would zero every statutory-style deduction
                // on ~116 records. The per-line `valueIsAmount` is honoured, because that one
                // is stamped from evidence rather than assumed for the whole call.
                if (valueIsAmountSetIds.has(String(config._id))) {
                    // Same fix as the Pass 2 Earning branch (see its comment): "entered as
                    // rupees" must still prorate by attendance, or a valueIsAmount deduction
                    // stays full-price through a mostly-absent month under 'Full Pay' LWP basis.
                    amount = masterValue * attendanceFactor;
                } else if (config.baseType === 'TotalSalary') {
                    amount = ((baseValue * masterValue) / 100) * attendanceFactor;
                } else {
                    amount = (baseValue * masterValue) / 100;
                }
            } else if (config.calcType === 'Formula') {
                const formula = config.formulaConfig || {};
                const p = formula.percentage || 0;
                // A Formula priced off the entered Total Salary needs the SAME explicit
                // proration the Percentage branch applies, and for the same reason: its base is
                // a contracted figure, not an already-prorated component amount. Without this a
                // balancing component ("the total, minus Basic, minus HRA") subtracts PRORATED
                // components from an UNPRORATED total, so it GROWS as attendance falls — on a
                // half-month it more than doubled instead of halving.
                // Components-based Formulas are untouched: their base is built from amounts
                // Pass 1 already prorated, and prorating again would apply the factor twice.
                let formulaBase = config.baseType === 'TotalSalary'
                    ? baseValue * attendanceFactor
                    : baseValue;

                if (formula.subtractComponents && formula.subtractComponents.length > 0) {
                    for (const sid of formula.subtractComponents) {
                        formulaBase -= (evaluatedAmounts.get(String(sid)) || 0);
                    }
                }

                // Employer-side statutory this component is configured to absorb. Supplied by
                // the caller (see the `employerStatutory` option) because statutoryEngine owns
                // those figures and needs a priced structure to produce them. Prorated to match
                // the base it is subtracted from.
                if (config.subtractStatutory?.employerPF) formulaBase -= empStatPF * attendanceFactor;
                if (config.subtractStatutory?.employerESI) formulaBase -= empStatESI * attendanceFactor;

                if (checkCondition(config, currentGross)) {
                    amount = (formulaBase * p) / 100;
                    // `!= null`, NOT truthiness. A limit of ZERO is the one that matters most:
                    // `minLimit: 0` is how a balancing component is stopped from going negative
                    // when the fixed components and statutory exceed the total, and under a
                    // truthy test it was silently ignored — the component went to -72,300 in
                    // the scenario audit. CtcBreakup.applyLimits already tested it this way; the
                    // two engines disagreed.
                    if (formula.maxLimit != null) amount = Math.min(amount, formula.maxLimit);
                    if (formula.minLimit != null) amount = Math.max(amount, formula.minLimit);
                    if (formula.roundUp) amount = Math.ceil(amount);
                }
            }

            // WHOLE RUPEES. Nobody is paid half a rupee, and a percentage structure produces
            // fractions constantly — "50% of 53,485" is 26,742.5, which then reached payslips,
            // PF/ESI bases and the revision preview. Rounded HERE, before the amount is stored
            // and before any later component uses it as a base, so an HRA priced off Basic is a
            // percentage of the rounded Basic and the components still sum to the gross exactly.
            amount = Math.round(amount);
            evaluatedAmounts.set(String(config._id), amount);
            emit(config, masterValue, amount);

            if (engineDebug && config.type === 'Deduction' && amount > 0) {
                console.log(`[SALARY-ENGINE] Deduction Calculated: ${config.name}, Amount: ${amount}, Gross: ${currentGross}`);
            }
            totalDeductions += amount;
        }
    }

    if (engineDebug) {
        console.log(`[SALARY-ENGINE] Final Calculation: Basic: ${basicPay}, Bonuses: ${otherEarnings}, Deductions: ${totalDeductions}, Net: ${(basicPay + otherEarnings) - totalDeductions}`);
    }

    return {
        basicpay: basicPay,
        bonuses: otherEarnings,
        deductions: totalDeductions,
        netpay: (basicPay + otherEarnings) - totalDeductions,
        usedSets
    };
};
