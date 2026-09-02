import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from "mongoose";

const SalaryCalculationSchema = new Schema({
    employee: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
        required: true
    },
    // Employee's home org (where they belong) — always set; equals organizationID for non-deputed employees
    homeOrganizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        default: null
    },
    // Billing org (who pays) — set when employee is deputed or has permanent salary org override
    billingOrganizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        default: null
    },
    isDeputed: {
        type: Boolean,
        default: false
    },
    month: {
        type: Number,
        required: true,
        min: 1,
        max: 12
    },
    year: {
        type: Number,
        required: true
    },
    totalDaysInMonth: {
        type: Number,
        required: true
    },
    weeklyOffs: {
        type: Number,
        required: true,
        default: 0
    },
    publicHolidays: {
        type: Number,
        required: true,
        default: 0
    },
    totalWorkingDays: {
        type: Number,
        required: true
    },
    presentDays: {
        type: Number,
        required: true,
        default: 0
    },
    approvedLeaveDays: {
        type: Number,
        required: true,
        default: 0
    },
    absentDays: {
        type: Number,
        required: true,
        default: 0
    },
    halfDayCount: {
        type: Number,
        default: 0
    },
    // Snapshot of the employee's attendance applicability at calculation time.
    // Lets payslips/reports explain a full-pay month with zero punches without
    // re-resolving the employee's current flag (which may since have changed).
    attendanceExempt: {
        type: Boolean,
        default: false
    },
    netPay: {
        type: Number,
        required: true
    },
    perDaySalary: {
        type: Number,
        required: true
    },
    // New field for OT display
    hourlyRate: {
        type: Number,
        default: 0
    },
    deduction: {
        type: Number,
        required: true,
        default: 0
    },

    overtimeHours: {
        type: Number,
        required: true,
        default: 0
    },
    overtimePay: {
        type: Number,
        required: true,
        default: 0
    },
    // New fields for work on weekly offs and holidays
    weeklyOffWorkingDays: {
        type: Number,
        default: 0
    },
    weeklyOffWorkingPay: {
        type: Number,
        default: 0
    },
    holidayWorkingDays: {
        type: Number,
        default: 0
    },
    holidayWorkingPay: {
        type: Number,
        default: 0
    },
    // Late coming deduction
    lateDaysCount: {
        type: Number,
        default: 0
    },
    latePenaltyOccurrences: {
        type: Number,
        default: 0
    },
    latePenaltySets: {
        type: [{
            dates: [{ type: Date }],
            amount: { type: Number }
        }],
        default: []
    },
    latePenaltyDeduction: {
        type: Number,
        default: 0
    },
    waivedLatePenalty: {
        type: Boolean,
        default: false
    },
    waivedLatePenaltySets: {
        type: Number,
        default: 0
    },
    // WHICH sets were waived, as 0-based indices into latePenaltySets. The count above
    // cannot answer that, and in Grace-Bands mode each set carries its OWN amount
    // (half-day band vs full-day band), so waiving "2 sets" at the average rate refunds
    // the wrong money. Indices let the revise math refund the exact set amounts.
    // Empty array = fall back to first-N-by-count (legacy records, Bulk waive-all).
    waivedLatePenaltySetIndices: {
        type: [Number],
        default: []
    },
    // Loan EMI deduction for the month
    loanDeduction: {
        type: Number,
        default: 0
    },
    loanBreakdown: [{
        loanId: { type: mongoose.Schema.Types.ObjectId, ref: "Loan" },
        loanType: String,
        amount: Number
    }],
    overtimeBreakdown: [{
        date: Date,
        hours: Number,
        amount: Number
    }],
    incentiveAmount: {
        type: Number,
        default: 0
    },
    // Per-type breakdown of incentive amounts for this payroll period.
    // Allows the payslip to show "Performance Bonus ₹5000 + Festival Bonus ₹2000"
    // instead of a single lumped "Incentive ₹7000" line.
    incentiveBreakdown: [{
        typeName: String,
        amount: Number,
        // NOTE: was missing from this subdocument schema until 2026-08-20 — Mongoose silently
        // stripped it on save (subdocuments are strict by default), so every persisted record's
        // debit-direction incentives read back as undefined (≠ 'debit') and rendered on the
        // credit side of the payslip despite the controller/engine setting it correctly in memory.
        direction: { type: String, enum: ['credit', 'debit'], default: 'credit' },
        isTaxable: { type: Boolean, default: true },
        // How multiple same-type entries in one month should print — snapshotted per entry.
        payslipDisplayMode: { type: String, enum: ['Summed', 'Itemized'], default: 'Summed' },
        remarks: String,
        _id: false
    }],
    finalPayableSalary: {
        type: Number,
        required: true
    },
    shiftInfo: {
        shiftName: String,
        shiftCode: String,
        startTime: String,
        endTime: String,
        color: String,
        daysOfWeek: [Number],
        shiftId: mongoose.Schema.Types.ObjectId
    },
    // The attendanceFactor actually baked into salarySetsBreakdown[].amount this run.
    // Lets the payslip un-prorate an earning back to its contracted "Actual" value using
    // the SAME factor the engine used, instead of guessing from presentDays/totalDaysInMonth
    // — those only agree when the org's LWP deduction basis is 'Full Pay' (the default);
    // 'Basic Pay'/'Custom' bases leave components at factor 1 while deducting LWP as a
    // separate line, so the day-count guess would divide an already-full amount.
    // Absent on records calculated before this field existed — payslipLines.js falls back
    // to the day-count approximation for those.
    componentProrationFactor: {
        type: Number,
        default: undefined
    },
    // Store dynamically calculated salary components breakdown (ESI, EPF, LWF, etc.)
    salarySetsBreakdown: [{
        set: { type: mongoose.Schema.Types.ObjectId, ref: "SalarySet" },
        name: String,
        type: { type: String }, // 'Earning' or 'Deduction'
        amount: Number,
        masterValue: Number // Store the full-month reference value (Actual)
    }],
    // Store detailed breakdown for reference
    attendanceDates: [{
        type: Date
    }],
    leaveDates: [{
        date: Date,
        isHalfDay: Boolean
    }],
    absentDates: [{
        type: Date
    }],
    halfDayAbsentDates: [{
        type: Date
    }],
    waivedDeductionDates: [{
        date: Date,
        reason: String,
        amount: Number,
        waiveDays: { type: Number, default: 1 },
        // Provenance — the waiver list is REPLACED wholesale on every revise, so
        // without stamping the actor onto each entry there is no way to answer
        // "who waived this day". Acting principal can be Admin, HR or an elevated
        // Employee, so no single ref model fits; the reports resolve the display
        // name in one batched lookup rather than denormalizing a stale copy here.
        waivedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
        waivedAt: { type: Date, default: null }
    }],
    holidayDates: [{
        type: Date
    }],
    optionalHolidayDates: [{
        type: Date
    }],
    weeklyOffDates: [{
        type: Date
    }],
    // Half week-off dates (Keka/greytHR "half day off"): counted as working dates with an
    // expected weight of 0.5 — absence on such a day costs at most 0.5 LOP.
    halfWeeklyOffDates: [{
        type: Date
    }],
    // Subset of weeklyOffDates: Full-WO dates that were still pre-eligibility (new-joiner
    // waiting period) AND the org's weeklyOffEligibilityTreatment is 'ShownButPayable', so an
    // unworked one was charged like an ordinary absence instead of being fully protected.
    // See Docs/WEEKLY_OFF_ELIGIBILITY_WAITING_PERIOD_PLAN.md.
    preEligibilityWeeklyOffDates: [{
        type: Date
    }],
    // Attendance that has logs but is NOT yet approved (shown for transparency, not counted in salary)
    pendingAttendanceDates: [{
        type: Date
    }],
    attendanceDetails: [{
        date: Date,
        status: String,
        weight: Number,
        logs: [{
            checkIn: Date,
            checkOut: Date,
            location: String,
            device: String
        }]
    }],
    // Computed salary totals for reporting and salary slip
    grossSalary: {
        type: Number,
        default: 0
    },
    totalEarnings: {
        type: Number,
        default: 0
    },
    totalDeductions: {
        type: Number,
        default: 0
    },
    // Auto leave-priority deduction tracking (read-only — does not modify leave balances)
    autoLeaveDays: {
        type: Number,
        default: 0,
        comment: "Absent days covered by auto leave-priority deduction (CL → SL → EL). These are NOT deducted from salary."
    },
    lopDays: {
        type: Number,
        default: 0,
        comment: "Absent days with no leave balance available after priority deduction — become Loss of Pay."
    },
    lopDates: [{
        type: Date
    }],
    // Working days in this month that were still ahead of today (IST) when this run
    // happened — treated as paid, not absent (see notYetElapsedSet in lopEngine.js).
    // Non-zero means this was a provisional run made before the month fully elapsed;
    // recalculate closer to payday once these dates have real attendance.
    notYetElapsedDays: {
        type: Number,
        default: 0,
        comment: "Working days not yet occurred when this calc ran — assumed paid, not LOP."
    },
    notYetElapsedDates: [{
        type: Date
    }],
    // Set once utils/payrollTrueUp.js has reconciled this calc's assumed-paid days
    // against real (now-elapsed) attendance — whether or not a discrepancy was found.
    // Prevents the nightly sweep from rescanning an already-resolved calc forever.
    trueUpProcessedAt: {
        type: Date,
        default: null
    },
    // The purely attendance-derived LOP for this month, snapshotted by the salary
    // engine BEFORE any waiver or manual override is applied. `lopDays` above is
    // overwritten in place by both mechanisms, so without this baseline the
    // question "how many days were actually waived" has no answer after the fact.
    autoLopDays: {
        type: Number,
        default: null,
        comment: "Attendance-derived LOP before any waiver/override. null = pre-dates this field."
    },
    autoLeaveBreakdown: [{
        leaveTypeName: String,
        days: Number
    }],
    // HR-set LOP override, applied via Revise Salary. When set, `lopDays` above is
    // overwritten with this same value (single source of truth for pay math) — these
    // fields exist purely so the UI can show provenance ("manually set by X on Y").
    manualLopDays: {
        type: Number,
        default: null,
        comment: "HR override for this month's LOP day count. null = auto-computed (attendance-derived)."
    },
    manualLopReason: {
        type: String,
        default: ''
    },
    manualLopSetBy: {
        // Acting principal can be HR, Admin, or an elevated Employee — no single ref model fits.
        type: mongoose.Schema.Types.ObjectId,
        default: null
    },
    manualLopSetAt: {
        type: Date,
        default: null
    },
    // Manual salary adjustment (applied during Revise for comp-off or custom corrections)
    manualAdjustmentAmount: {
        type: Number,
        default: 0
    },
    manualAdjustmentReason: {
        type: String,
        default: ''
    },
    // Total arrears included in this calculation (from previous locked months)
    arrearAmount: {
        type: Number,
        default: 0
    },
    reimbursementAmount: {
        type: Number,
        default: 0
    },
    // Portion of reimbursementAmount that is taxable (isTaxable=true categories).
    // This was added to TDS gross during computation; frontend should show it under taxable income.
    taxableReimbursementAmount: {
        type: Number,
        default: 0
    },
    reimbursementBreakdown: [{
        reimbursementId: { type: mongoose.Schema.Types.ObjectId, ref: "Reimbursement" },
        category: String,
        title: String,
        amount: Number,
        isTaxable: { type: Boolean, default: false }
    }],
    // Payroll Lock — prevents further revisions; changes go to arrears after lock
    isLocked: {
        type: Boolean,
        default: false
    },
    lockedAt: {
        type: Date,
        default: null
    },
    lockedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Admin",
        default: null
    },
    isRevised: {
        type: Boolean,
        default: false
    },
    // NEW: Salary Hold — current state flags
    isHold: {
        type: Boolean,
        default: false
    },
    holdReason: {
        type: String,
        default: ''
    },
    // Latest hold/release audit — who did it, when, and why. History of all prior actions is in holdHistory.
    heldBy: { type: mongoose.Schema.Types.ObjectId, default: null },
    heldByModel: { type: String, enum: ['Admin', 'HumanResources', ''], default: '' },
    heldAt: { type: Date, default: null },
    holdReleasedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
    holdReleasedByModel: { type: String, enum: ['Admin', 'HumanResources', ''], default: '' },
    holdReleasedAt: { type: Date, default: null },
    // Append-only audit trail. Each hold/release action pushes an entry here so the payslip
    // can render a chronological panel ("Held by X on DD/MM · Released by Y on DD/MM …").
    holdHistory: [{
        action: { type: String, enum: ['hold', 'release'], required: true },
        by: { type: mongoose.Schema.Types.ObjectId },
        byModel: { type: String, enum: ['Admin', 'HumanResources', ''] },
        byName: { type: String, default: '' },   // denormalized for quick UI display
        at: { type: Date, default: Date.now },
        reason: { type: String, default: '' }
    }],
    // NEW: Structured Adjustments (Arrears, Bonuses, etc.)
    adjustments: [{
        category: {
            type: String,
            enum: ['Arrears', 'Joining Bonus', 'Referral Bonus', 'Notice Recovery', 'Asset Recovery', 'Other'],
            required: true
        },
        amount: {
            type: Number,
            required: true
        },
        type: {
            type: String,
            enum: ['Earning', 'Deduction'],
            required: true
        },
        reason: String
    }],
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true
    },

    // ── Statutory deductions (PF / ESI / PT / TDS) ────────────────────────────
    statutory: {
        pfEmployee:              { type: Number, default: 0 },  // Employee PF deduction
        pfEmployer:              { type: Number, default: 0 },  // Employer PF contribution (for reporting)
        pfEmployerEPS:           { type: Number, default: 0 },  // A/c 10 EPS (pension) share of employer 12%, capped ₹1,250
        pfEmployerEPF:           { type: Number, default: 0 },  // A/c 1 EPF employer share = employer − EPS
        pfAdminCharges:          { type: Number, default: 0 },  // Employer admin charges
        pfEDLI:                  { type: Number, default: 0 },  // EDLI insurance (employer)
        pfWageBase:              { type: Number, default: 0 },  // Uncapped PF wage (Basic+DA) used this month — for ECR "EPF/EPS wages" (report applies ₹15k cap)
        esiWageBase:             { type: Number, default: 0 },  // ESI gross wage used this month — for ESI MC "total monthly wages"
        esiEmployee:             { type: Number, default: 0 },  // Employee ESI deduction
        esiEmployer:             { type: Number, default: 0 },  // Employer ESI contribution (for reporting)
        esiExempt:               { type: Boolean, default: true }, // true = gross > ESI ceiling
        pt:                      { type: Number, default: 0 },  // Professional Tax
        lwfEmployee:             { type: Number, default: 0 },  // Labour Welfare Fund — employee (only in deduction month/s)
        lwfEmployer:             { type: Number, default: 0 },  // Labour Welfare Fund — employer
        tds:                     { type: Number, default: 0 },  // TDS / Income Tax (monthly instalment, incl. surcharge + cess)
        surcharge:               { type: Number, default: 0 },  // Monthly surcharge portion (already included in tds; kept for reporting)
        pan206aaApplied:         { type: Boolean, default: false }, // true = §206AA 20% higher-rate floor was binding (no valid PAN)
        tdsExempt:               { type: Boolean, default: false }, // true = tdsEnabled off or employee.tdsManualExempt
        totalEmployeeStatutory:  { type: Number, default: 0 },  // PF + ESI + PT + TDS (included in deductions)
        totalEmployerStatutory:  { type: Number, default: 0 },  // Employer cost on top of CTC
        effectiveTaxRegime:      { type: String, default: '' }, // 'Old' | 'New' — which regime TDS was computed under
        tdsWasReconciled:        { type: Boolean, default: false }, // true = monthly TDS came from mid-year reconciliation override (not naive ÷12)
        tdsReconciledAt:         { type: Date, default: null },     // timestamp of the reconcileTDS() run that produced the override
        perquisiteAmount:        { type: Number, default: 0 },      // Monthly value of Perquisite-category salary components (§17(2)); already included in grossSalary and taxed via TDS
        tdsBreakdown:            { type: mongoose.Schema.Types.Mixed, default: null }, // Step-by-step TDS computation for salary slip display
    },

    // ── Comp-Off applied against this month's absent/LOP days (Revise Salary) ────
    // A real balance transaction against employee.compOffBalance — see
    // applyRevisionToCalculation's doc comment for why this differs from a waiver.
    compOffApplied: {
        days: { type: Number, default: 0 },
        amount: { type: Number, default: 0 },       // rupee value it bought back — informational
        reason: { type: String, default: '' },
        appliedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
        appliedAt: { type: Date, default: null },
    },

    // ── Salary Revision metadata (set when this month contains a mid-month hike) ─
    revisionInfo: {
        revisionID: { type: mongoose.Schema.Types.ObjectId, ref: "SalaryRevision", default: null },
        effectiveFrom: { type: Date, default: null },
        oldCTC: { type: Number, default: 0 },
        newCTC: { type: Number, default: 0 },
        daysAtOld: { type: Number, default: 0 },
        daysAtNew: { type: Number, default: 0 }
    },

    // ── Pro-rata info (set when the employee joined or exited mid-month) ─
    // Renders a payslip banner: "Pro-rated — X paid days of Y (joined/left on DD/MM)".
    prorateInfo: {
        reason: { type: String, enum: ['join', 'exit', 'both', ''], default: '' },
        paidDays: { type: Number, default: 0 },
        daysInMonth: { type: Number, default: 0 },
        joinedOn: { type: Date, default: null },
        exitedOn: { type: Date, default: null }
    }
}, { timestamps: true });

// Compound index to prevent duplicate calculations for same employee/month/year
SalaryCalculationSchema.index({ employee: 1, month: 1, year: 1, organizationID: 1 }, { unique: true });
// Index for Bulk Reports
SalaryCalculationSchema.index({ month: 1, year: 1, organizationID: 1 });
// services/payrollTrueUpScheduler.js's nightly findDueTrueUps() query — without this it's a
// full collection scan of every tenant DB, every night, forever.
SalaryCalculationSchema.index({ isLocked: 1, notYetElapsedDays: 1, trueUpProcessedAt: 1 });

export const SalaryCalculation = tenantModel("SalaryCalculation", SalaryCalculationSchema);
