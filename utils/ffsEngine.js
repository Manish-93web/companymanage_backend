// ─────────────────────────────────────────────────────────────────────────────
//  ffsEngine  —  the single source for Full & Final Settlement calculation
// ─────────────────────────────────────────────────────────────────────────────
//  Extracted out of controllers/FullFinalSettlement.controller.js so it can be called
//  from TWO places without duplicating the math:
//
//    1. HandleCalculateFFS      — HR presses "Calculate"/"Recalculate"
//    2. applyRelieveSideEffects — the instant an employee is relieved (manual button
//                                  OR the nightly separation sweep), so a Draft F&F
//                                  exists automatically with zero clicks.
//
//  Same "shared engine" shape as utils/gratuityEngine.js and utils/separationEffects.js.
//  See Docs/FFS_KEKA_PARITY_BUILD.md for the build this file is part of.
// ─────────────────────────────────────────────────────────────────────────────
import { FullFinalSettlement } from '../models/FullFinalSettlement.model.js';
import { Resignation } from '../models/Resignation.model.js';
import { Salary } from '../models/Salary.model.js';
import { Loan } from '../models/Loan.model.js';
import { AssetAssignment } from '../models/AssetAssignment.model.js';
import { LeaveType } from '../models/LeaveType.model.js';
import { SalaryCalculation } from '../models/SalaryCalculation.model.js';
import { StatutoryConfig } from '../models/StatutoryConfig.model.js';
import { computeGratuityAmount } from './gratuityEngine.js';
import { computeModel2Available } from './leaveBalanceCore.js';
import { getEffectiveJoiningDateForTenure } from './employmentSpellResolver.js';
import { computeAnnualTaxBreakdown } from './taxSlabs.js';
import { computeForm16Figures } from '../controllers/IncomeTaxReport.controller.js';

// ─── helpers ──────────────────────────────────────────────────────────────────

/**
 * Compute daily rate from monthly salary — Full Pay (basicpay + bonuses) divided by the
 * ACTUAL number of days in the given month, matching the divisor utils/salaryEngine.js
 * already uses everywhere else in payroll (`totalDaysInMonth = new Date(year, month, 0).getDate()`).
 * A flat /30 was the previous behaviour here and disagreed with the rest of the payroll engine.
 */
const getDailyRate = (salary, daysInMonth) => {
    if (!salary || !daysInMonth) return 0;
    return ((salary.basicpay || 0) + (salary.bonuses || 0)) / daysInMonth;
};

/**
 * Financial year for an arbitrary date — same formula as IncomeTaxReport.controller.js's
 * currentFY() (hardcoded to "today"), parametrized here since F&F is often calculated well
 * after the actual last working day. Local copy, not an import: mirrors the precedent
 * utils/taxSlipEngine.js already set with its own local fyForMonth() rather than reaching
 * into the controller for one.
 */
const fyForDate = (d) => {
    const dt = new Date(d);
    const y = dt.getMonth() >= 3 ? dt.getFullYear() : dt.getFullYear() - 1;
    return `${y}-${String(y + 1).slice(2)}`;
};

/**
 * Pending asset recoveries (§A4.3) for one employee, as F&F deduction lines — a PROPOSAL
 * until approved, never an auto-deduction. Scoped by employeeID only, same as the Loan query
 * in computeFFSLines below: the asset was issued to this PERSON, regardless of which org
 * billed it at the time.
 *
 * Exported (not inlined in computeFFSLines) so Asset.controller.js's recovery waive/reinstate
 * endpoint can RE-RUN this exact logic to resync a Draft/On-Hold F&F's "Asset Recovery" lines
 * after the set of pending recoveries changes — the alternative (leaving the F&F's own
 * deduction lines as a stale snapshot from whenever it was last calculated) would let a waived
 * recovery keep silently reducing the employee's net payable.
 */
export const buildAssetRecoveryDeductionLines = async (employeeID) => {
    const pendingAssetRecoveries = await AssetAssignment.find({
        employeeID,
        recoveryStatus: 'pending',
    }).populate({ path: 'assetID', select: 'assetCode name' });

    // One line per pending recovery (not aggregated like Loan Recovery) — each names the
    // specific asset, since "which laptop" is exactly the traceability §A4.1 exists to provide.
    const lines = pendingAssetRecoveries.map((recovery) => ({
        type: 'Asset Recovery',
        description: `${recovery.assetID?.assetCode || 'Asset'}${recovery.assetID?.name ? ` (${recovery.assetID.name})` : ''}${recovery.recoveryReason ? ` — ${recovery.recoveryReason}` : ''}`,
        days: null,
        amount: Math.round(recovery.recoveryAmount || 0),
    }));
    return { lines, assignmentIDs: pendingAssetRecoveries.map((r) => r._id) };
};

/**
 * Resync every MUTABLE (Draft/On-Hold) F&F for one employee's "Asset Recovery" deduction
 * lines against the CURRENT set of pending recoveries. Call this after ANY change to that
 * employee's recovery state — a new pending recovery created (return/exchange), or an
 * existing one waived/reinstated — so an F&F drafted before OR after that change never
 * carries a stale line. A `Pending-Approval`/`Approved`/`Paid` F&F is left untouched here;
 * those are locked (recalculation is refused past Draft/On-Hold) — the caller creating a NEW
 * recovery has nothing to reconcile there (that settlement simply predates the recovery, the
 * same as any other deduction source), while the caller REMOVING one (a waive) is responsible
 * for its own lock check before calling this, since removing something already promised in a
 * locked settlement is a different decision than a routine resync.
 */
export const resyncEmployeeMutableFFS = async (employeeID) => {
    const mutableFFS = await FullFinalSettlement.find({ employee: employeeID, status: { $in: ['Draft', 'On-Hold'] } });
    if (!mutableFFS.length) return [];
    const { lines, assignmentIDs } = await buildAssetRecoveryDeductionLines(employeeID);
    for (const f of mutableFFS) {
        f.deductions = [...f.deductions.filter((d) => d.type !== 'Asset Recovery'), ...lines];
        f.assetRecoveryAssignmentIDs = assignmentIDs;
        await f.save(); // pre-save hook recomputes totalDeductions/netPayable
    }
    return mutableFFS;
};

/**
 * Build the earnings/deductions lines for an F&F settlement from a resignation + employee.
 * Shared by the HTTP calculate endpoint and the auto-draft-on-relieve trigger.
 */
export const computeFFSLines = async ({ resignation, employee }) => {
    const lastWorkingDay = resignation.confirmedLastDay || new Date();
    const lwdDate = new Date(lastWorkingDay);

    // Days worked in the last month (1 → LWD day-of-month)
    const daysWorkedLastMonth = lwdDate.getDate();
    // Actual days in the LWD's month — the divisor for every "monthly pay → per-day rate"
    // conversion below (Last Month Salary, leave encashment, notice pay, comp-off), matching
    // the divisor convention already used throughout utils/salaryEngine.js.
    const daysInLwdMonth = new Date(lwdDate.getFullYear(), lwdDate.getMonth() + 1, 0).getDate();

    const latestSalary = await Salary.findOne({ employee: employee._id }).sort({ createdAt: -1 });
    const dailyRate = getDailyRate(latestSalary, daysInLwdMonth);

    // Pending loan amount (field is remainingBalance per Loan model)
    const pendingLoans = await Loan.find({
        employee: employee._id,
        status: { $in: ['Active', 'Disbursed'] }
    });
    const totalLoanPending = pendingLoans.reduce((s, l) => s + (l.remainingBalance || 0), 0);

    const { lines: assetRecoveryLines, assignmentIDs: assetRecoveryAssignmentIDs } =
        await buildAssetRecoveryDeductionLines(employee._id);

    const noticeDays = resignation.noticePeriodDays || 30;

    // Days served in notice: from submission to LWD
    const msPerDay = 1000 * 60 * 60 * 24;
    const daysServed = Math.floor((new Date(lastWorkingDay) - new Date(resignation.submittedDate)) / msPerDay);
    const daysShort = Math.max(0, noticeDays - daysServed);

    // Gratuity + Sec 10(10AA) leave-encashment exemption limit — utils/gratuityEngine.js is
    // the single source shared with the Gratuity Register report so the two can never disagree.
    const statutoryConfig = await StatutoryConfig.findOne({ organizationID: employee.organizationID }).lean();
    // Rejoin continuity: if this employee's rejoin was recorded with rejoinPolicy.restoreTenure,
    // the effective joining date is shifted back by the prior spell's tenure so gratuity
    // eligibility/amount reflects continuous service — see utils/employmentSpellResolver.js.
    // No-op (returns employee.joiningDate unchanged) for every employee who was never a rejoin.
    const gratuityJoiningDate = await getEffectiveJoiningDateForTenure(employee);
    const gratuityAmt = computeGratuityAmount(latestSalary?.basicpay || 0, gratuityJoiningDate, lastWorkingDay, statutoryConfig);

    // Comp-off balance (approved, non-expired comp-offs not yet redeemed as leave)
    const compOffBalance = employee.compOffBalance || 0;

    const earnings = [];
    const deductions = [];

    // ── Last Month Salary — netted against an existing payroll run for the same month ──
    // If HR already ran the regular monthly payroll for the LWD's month, F&F must not add a
    // second "Last Month Salary" line — that would double-pay the employee for those days.
    // The mirror-image guard (payroll skipping an employee already covered by an Approved/Paid
    // F&F) lives in controllers/SalaryCalculation.controller.js — see Docs/FFS_KEKA_PARITY_BUILD.md.
    const existingPayroll = await SalaryCalculation.findOne({
        employee: employee._id,
        month: lwdDate.getMonth() + 1,
        year: lwdDate.getFullYear(),
        organizationID: employee.organizationID,
    }).select('_id').lean();

    if (existingPayroll) {
        earnings.push({
            type: 'Last Month Salary',
            description: 'Already paid via monthly payroll — excluded from F&F total',
            days: daysWorkedLastMonth,
            amount: 0
        });
    } else if (daysWorkedLastMonth > 0) {
        const monthlyBase = (latestSalary?.basicpay || 0) + (latestSalary?.bonuses || 0);
        const lastMonthAmount = Math.round(monthlyBase * daysWorkedLastMonth / daysInLwdMonth);
        earnings.push({
            type: 'Last Month Salary',
            description: `${daysWorkedLastMonth} days worked`,
            days: daysWorkedLastMonth,
            amount: lastMonthAmount
        });
    }

    // Leave encashment — driven entirely by each LeaveType's own `encashmentEnabled` /
    // `maxEncashableDays` config (Leave Types admin screen), not a hardcoded list of "known
    // good" leave-type names. Uses computeModel2Available (utils/leaveBalanceCore.js) — the
    // same balance computation the Leave module itself uses for approvals — so F&F can never
    // show a different number than what the employee sees as their own balance. One earnings
    // line per encashable leave type actually carrying a balance, since an org can mark more
    // than one type encashable (e.g. Earned Leave AND Sick Leave) with different caps.
    // isCompOff types excluded — comp-off balance lives on employee.compOffBalance, not
    // leaveBalance[], and is already handled below as its own dedicated line.
    const encashableLeaveTypes = await LeaveType.find({
        organizationID: employee.organizationID,
        encashmentEnabled: true,
        isCompOff: { $ne: true },
    }).lean();

    let elAmount = 0;
    for (const lt of encashableLeaveTypes) {
        const { available } = await computeModel2Available(employee, lt, lt._id, null);
        const cappedDays = lt.maxEncashableDays > 0 ? Math.min(available, lt.maxEncashableDays) : available;
        if (cappedDays > 0) {
            const amount = Math.round(dailyRate * cappedDays);
            elAmount += amount;
            earnings.push({
                type: 'Leave Encashment',
                description: `${cappedDays} day(s) of ${lt.name} encashed`,
                days: cappedDays,
                amount
            });
        }
    }

    if (gratuityAmt > 0) {
        earnings.push({
            type: 'Gratuity',
            description: `Based on ${latestSalary?.basicpay || 0} basic pay`,
            days: null,
            amount: gratuityAmt
        });
    }

    // Notice period payout — if company waived notice AND employee has served < notice
    let noticePayoutAmount = 0;
    if (resignation.noticePeriodWaived && daysShort > 0) {
        noticePayoutAmount = Math.round(dailyRate * daysShort);
        earnings.push({
            type: 'Notice Period Payout',
            description: `${daysShort} days waived by company`,
            days: daysShort,
            amount: noticePayoutAmount
        });
    }

    // Comp-off encashment — remaining balance paid out at daily rate
    let compOffAmount = 0;
    if (compOffBalance > 0) {
        compOffAmount = Math.round(dailyRate * compOffBalance);
        earnings.push({
            type: 'Comp-Off Encashment',
            description: `${compOffBalance} comp-off day(s) remaining`,
            days: compOffBalance,
            amount: compOffAmount
        });
    }

    // Notice recovery — if employee left short and company did NOT waive
    if (!resignation.noticePeriodWaived && daysShort > 0) {
        deductions.push({
            type: 'Notice Period Recovery',
            description: `${daysShort} day(s) short of ${noticeDays}-day notice`,
            days: daysShort,
            amount: Math.round(dailyRate * daysShort)
        });
    }

    if (totalLoanPending > 0) {
        deductions.push({
            type: 'Loan Recovery',
            description: `Outstanding loan balance`,
            days: null,
            amount: Math.round(totalLoanPending)
        });
    }

    deductions.push(...assetRecoveryLines);

    // ── Estimated TDS ────────────────────────────────────────────────────────
    // Never fatal to the draft — a tax-config problem must not block F&F generation.
    // Composes from the existing Form-16/tax-slab engine rather than new tax law:
    //   incrementalTDS = tax(YTD taxable income + F&F taxable lump sum) − TDS already deducted
    // Gratuity is excluded from the lump sum — computeGratuityAmount already caps it at the
    // Act formula, so it never exceeds the Sec 10(10) exemption.
    try {
        const leaveExemptLimit = statutoryConfig?.leaveEncashmentExemptionLimit ?? 2500000;
        const leaveEncashmentTaxable = Math.max(0, elAmount - leaveExemptLimit);
        const fnfTaxableLumpSum = noticePayoutAmount + compOffAmount + leaveEncashmentTaxable;

        if (fnfTaxableLumpSum > 0) {
            const fy = fyForDate(lastWorkingDay);
            const d = await computeForm16Figures(employee, fy, null); // req omitted — resolveRegime reads req?.query?.regime, safe with null
            const newBreakdown = computeAnnualTaxBreakdown((d.taxableIncome || 0) + fnfTaxableLumpSum, d.regime, d.taxCfg);
            const incrementalTDS = Math.max(0, newBreakdown.totalTax - (d.agg?.tds || 0));
            if (incrementalTDS > 0) {
                deductions.push({
                    type: 'Estimated TDS — Editable',
                    description: 'Estimated tax on notice pay, comp-off encashment & leave encashment above Sec 10(10AA) limit — verify before approval',
                    days: null,
                    amount: incrementalTDS
                });
            }
        }
    } catch (err) {
        console.warn(`[F&F] Estimated TDS computation skipped for employee ${employee._id}:`, err.message);
    }

    return { earnings, deductions, lastWorkingDay, assetRecoveryAssignmentIDs };
};

/**
 * Calculate (or recalculate) and persist the Draft F&F for a resignation.
 * Shared by the HTTP calculate endpoint (controllers/FullFinalSettlement.controller.js)
 * and the auto-draft-on-relieve trigger (utils/separationEffects.js).
 *
 * Throws an Error with a `.code` so the HTTP wrapper can map it to a status:
 *   NOT_FOUND | INVALID_STATUS | ALREADY_LOCKED | CONCURRENT_CHANGE
 *
 * @param {string} resignationId
 * @param {Object} [opts]
 * @param {string} [opts.actorId]
 * @param {string} [opts.actorType]
 * @returns {Promise<{ffs: Object, created: boolean}>}
 */
export const calculateAndSaveFFS = async (resignationId, { actorId = null, actorType = null } = {}) => {
    const resignation = await Resignation.findById(resignationId).populate('employee');
    if (!resignation) {
        throw Object.assign(new Error('Resignation not found'), { code: 'NOT_FOUND' });
    }
    if (!['Accepted', 'Relieved'].includes(resignation.status)) {
        throw Object.assign(
            new Error('F&F can only be calculated for Accepted or Relieved resignations'),
            { code: 'INVALID_STATUS' }
        );
    }

    const employee = resignation.employee;

    // Prevent re-calculate if already Pending-Approval, Approved or Paid
    const existing = await FullFinalSettlement.findOne({ resignation: resignation._id });
    if (existing && ['Pending-Approval', 'Approved', 'Paid'].includes(existing.status)) {
        throw Object.assign(
            new Error(`F&F is already ${existing.status} and cannot be recalculated`),
            { code: 'ALREADY_LOCKED' }
        );
    }

    const { earnings, deductions, lastWorkingDay, assetRecoveryAssignmentIDs } = await computeFFSLines({ resignation, employee });

    const ffsData = {
        employee: employee._id,
        resignation: resignation._id,
        organizationID: resignation.organizationID,
        lastWorkingDay,
        status: 'Draft',
        earnings,
        deductions,
        assetRecoveryAssignmentIDs,
        generatedBy: actorId,
        generatedByType: actorType
    };

    let ffs;
    let created = false;

    // Double-check status right before write to guard against concurrent requests
    if (existing) {
        const fresh = await FullFinalSettlement.findById(existing._id).select('status').lean();
        if (fresh && ['Pending-Approval', 'Approved', 'Paid'].includes(fresh.status)) {
            throw Object.assign(
                new Error(`F&F status changed to ${fresh.status} concurrently — cannot recalculate`),
                { code: 'CONCURRENT_CHANGE' }
            );
        }
        Object.assign(existing, ffsData);
        ffs = await existing.save();
    } else {
        ffs = await FullFinalSettlement.create(ffsData);
        created = true;
    }

    return { ffs, created };
};

export default { computeFFSLines, calculateAndSaveFFS };
