import mongoose from "mongoose";
import { tenantModel } from "../utils/modelRegistry.js";
import { memoryCache } from "../utils/cache.js";
import { fetchAncestorOrganizationIds } from "../utils/hierarchy.js";
import { getWeeklyOffType, resolveWeeklyOffsForDate } from "../utils/weeklyOffs.js";

const WorkingHoursSchema = new mongoose.Schema({
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true,
        index: true
    },
    standardWorkingHours: {
        type: Number,
        required: true,
        default: 9,
        min: [1, "Working hours must be at least 1 hour"],
        max: [24, "Working hours cannot exceed 24 hours"]
    },
    workingDaysPerWeek: {
        type: Number,
        default: 5,
        min: [1, "Must have at least 1 working day per week"],
        max: [7, "Cannot exceed 7 working days per week"]
    },
    // Org default daily clock times ("HH:mm", 24h IST). Empty = not set.
    // Used as the fallback check-in/check-out reminder time for employees who have
    // NO shift assigned (shift-assigned employees always use their Shift start/end time).
    dayStartTime: {
        type: String,
        default: "",
        comment: "Org default work start time 'HH:mm' (IST). Fallback check-in reminder time for shift-less employees."
    },
    dayEndTime: {
        type: String,
        default: "",
        comment: "Org default work end time 'HH:mm' (IST). Fallback check-out reminder time for shift-less employees."
    },
    weeklyOffs: [{
        day: {
            type: String,
            enum: {
                values: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
                message: "{VALUE} is not a valid day of the week"
            },
            required: true
        },
        frequency: {
            type: String,
            default: "All"
        },
        offType: {
            type: String,
            enum: ["Full", "Half"],
            default: "Full",
            comment: "Full: whole day off. Half: half-working day (Keka/greytHR style) — employee is expected for half the standard hours; missing it costs 0.5 day."
        }
    }],
    // ── Effective-dated weekly-off rule sets ─────────────────────────────────
    // Each save of weekly offs with an "effective from" date appends a version here.
    // `weeklyOffs` above ALWAYS mirrors the currently-effective set (legacy consumers
    // keep reading it for "today"); date-iterating engines resolve the set for any
    // historical/future date via utils/weeklyOffs.js resolveWeeklyOffsForDate().
    // Empty array = legacy behaviour (flat weeklyOffs applies to all dates).
    weeklyOffVersions: [{
        effectiveFrom: { type: Date, required: true, comment: "UTC-midnight calendar date this rule set takes effect" },
        weeklyOffs: [{
            day: { type: String, enum: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"], required: true },
            frequency: { type: String, default: "All" },
            offType: { type: String, enum: ["Full", "Half"], default: "Full" }
        }]
    }],
    overtimeEnabled: {
        type: Boolean,
        default: false
    },
    overtimeMultiplier: {
        type: Number,
        default: 1.5,
        min: [1, "Overtime multiplier must be at least 1x"]
    },
    overtimeGraceMinutes: {
        type: Number,
        default: 0,
        min: [0, "Overtime grace minutes cannot be negative"],
        comment: "Minimum threshold of overtime minutes required to qualify for overtime pay"
    },
    graceMinutes: {
        type: Number,
        default: 15,
        min: [0, "Grace minutes cannot be negative"],
        comment: "Check-in grace: tolerance window after shift start before marking as late"
    },
    // Org default buffer before the WhatsApp attendance digest goes out, added on top of the
    // absent cutoff the late policy already implies. Overridable per Shift
    // (Shift.digestDelayMinutes), same precedence as graceMinutes.
    digestDelayMinutes: {
        type: Number,
        default: 0,
        min: [0, "Digest delay cannot be negative"],
        comment: "Extra minutes after the absent cutoff before the WhatsApp attendance digest is sent"
    },
    checkOutGraceMinutes: {
        type: Number,
        default: 0,
        min: [0, "Check-out grace minutes cannot be negative"],
        comment: "Check-out grace: minutes before shift end that count as a full day (added to hours-worked before threshold comparison)"
    },
    // What to do when a day has a check-in but no matching check-out (forgotten punch-out —
    // common with biometric devices). Default mirrors legacy behavior (0 hours credited, day
    // reads Absent/Incomplete) since changing it changes pay; orgs can opt into the
    // greytHR/Keka-style leniency of crediting the day pending regularization.
    missingCheckoutPolicy: {
        type: String,
        enum: ['MarkAbsent', 'CreditPresent', 'CreditHalfDay'],
        default: 'MarkAbsent',
        comment: "MarkAbsent: 0 hours (legacy). CreditPresent: full standard hours. CreditHalfDay: half standard hours."
    },
    isActive: {
        type: Boolean,
        default: true
    },
    // Advanced Salary & Attendance Policies
    sandwichRuleEnabled: {
        type: Boolean,
        default: false,
        comment: "If true, week-offs/holidays between two absent days are also marked as absent."
    },
    // ── New-Joiner Weekly-Off Eligibility Waiting Period ─────────────────────
    // Some orgs require a new employee to complete a minimum tenure after their
    // joining date before their weekly-off earns the normal payroll protection —
    // see Docs/WEEKLY_OFF_ELIGIBILITY_WAITING_PERIOD_PLAN.md. DERIVED per day from
    // employee.joiningDate + weeklyOffEligibilityWaitingDays — never a stored/synced
    // flag on Employee, mirroring utils/probationResolver.js's derivation pattern.
    weeklyOffEligibilityEnabled: {
        type: Boolean,
        default: false,
        comment: "If true, a new employee's weekly-off is gated for weeklyOffEligibilityWaitingDays after joiningDate, per weeklyOffEligibilityTreatment."
    },
    weeklyOffEligibilityWaitingDays: {
        type: Number,
        default: 30,
        min: [0, "Waiting days cannot be negative"],
        comment: "Calendar days after joiningDate before an employee's weekly-off is treated as fully eligible. Ignored unless weeklyOffEligibilityEnabled."
    },
    weeklyOffEligibilityTreatment: {
        type: String,
        enum: ['FullyProtected', 'ShownButPayable'],
        default: 'FullyProtected',
        comment: "What happens to a Full weekly-off day BEFORE eligibility. FullyProtected: no change from normal WO (safest default). ShownButPayable: day still shows Weekly-Off but is treated like an ordinary working day for LOP if unworked."
    },
    lwpDeductionBaseType: {
        type: String,
        enum: ['Basic Pay', 'Full Pay', 'Custom'],
        default: 'Full Pay',
        comment: "Determines the base amount used to calculate LWP (Leave Without Pay) deductions."
    },
    lwpDeductionCustomSets: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: "SalarySet"
    }],
    overtimeCalculationBaseType: {
        type: String,
        enum: ['Basic Pay', 'Full Pay', 'Custom'],
        default: 'Basic Pay',
        comment: "Determines the base amount used to calculate Overtime hourly rates."
    },
    overtimeCalculationCustomSets: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: "SalarySet"
    }],
    // Weekly Off / Holiday Work Policy
    weeklyOffWorkPolicy: {
        type: String,
        enum: ["Pay", "Comp-Off", "None"],
        default: "None"
    },
    holidayWorkPolicy: {
        type: String,
        enum: ["Pay", "Comp-Off", "None"],
        default: "None"
    },
    weeklyOffWorkMultiplier: {
        type: Number,
        default: 1.0
    },
    holidayWorkMultiplier: {
        type: Number,
        default: 1.0
    },
    // Late Coming Policy
    lateDaysAllowed: {
        type: Number,
        default: 3
    },
    latePenaltyType: {
        type: String,
        enum: ["Half-Day", "Full-Day", "None"],
        default: "None"
    },
    latePenaltyDeductionDays: {
        type: Number,
        default: 0.5
    },
    latePenaltyFrequency: {
        type: Number,
        default: 3,
        comment: "Penalty applied every X late days after allowed limit"
    },
    // Org-wide fallback for Employee.attendanceTracking === 'Default'. Almost every
    // org wants 'Tracked'; the knob exists so an org whose entire roster is
    // exempt (e.g. a holding company of directors) can flip it once instead of
    // per employee.
    attendanceTrackingDefault: {
        type: String,
        enum: ['Tracked', 'Exempt'],
        default: 'Tracked',
        comment: "Resolved for employees whose attendanceTracking is 'Default'"
    },
    // ── Tiered Grace Bands (greytHR/Keka style) ───────────────────────────────
    // 'Simple' = legacy flat graceMinutes + count-based penalty above (unchanged,
    // backward compatible). 'Bands' = use graceBands[] below; graceMinutes is then
    // superseded by the mildest ('Allowed') band's monthlyFreeCount.
    lateComingMode: {
        type: String,
        enum: ['Simple', 'Bands'],
        default: 'Simple',
        comment: "Simple: flat grace + count penalty. Bands: tiered minute-band consequences."
    },
    graceBands: [{
        label: { type: String, default: "" },
        fromMin: { type: Number, default: 0, comment: "Inclusive lower bound of late-minutes (0 = shift start)" },
        toMin: { type: Number, default: null, comment: "Exclusive upper bound; null = infinity" },
        consequence: {
            type: String,
            enum: ['Allowed', 'HalfDay', 'FullDay', 'LOP'],
            required: true
        },
        deductionDays: { type: Number, default: 0, comment: "Extra LOP fraction (days) for salary, on top of any status mark" },
        monthlyFreeCount: { type: Number, default: null, comment: "Tolerated lates per cycle for the 'Allowed' band; null = unlimited" },
        escalateTo: { type: String, enum: ['HalfDay', 'FullDay', 'LOP', null], default: null, comment: "Consequence once monthlyFreeCount is exhausted" },
        markStatus: { type: String, enum: ['Present', 'Half-Day', 'Absent', null], default: null, comment: "Explicit status override; falls back to consequence mapping" },
        countsAsLate: { type: Boolean, default: true },
        color: { type: String, default: "", trim: true, match: [/^$|^#[0-9a-fA-F]{6}$/, "color must be a 6-digit hex code"], comment: "Optional per-band ring/fill colour for the attendance grids; blank = default amber" }
    }],
    lateCycle: {
        type: String,
        enum: ['Monthly', 'Weekly'],
        default: 'Monthly',
        comment: "Reset window for a band's monthlyFreeCount allowance."
    },
    ignoreIfEffectiveHoursMet: {
        type: Boolean,
        default: false,
        comment: "Keka-style: if the employee still works a full effective day, waive the late penalty."
    },
    // Comp-Off Leave Approval Mode
    compOffApprovalMode: {
        type: String,
        enum: ['Auto', 'Approval'],
        default: 'Auto',
        comment: "Auto: balance credited immediately on salary calc. Approval: manager must approve comp-off request first."
    },
    compOffValidityDays: {
        type: Number,
        default: 90,
        min: 1,
        comment: "Days after the worked date before an approved comp-off entry expires and is lapsed."
    },
    // Comp-Off Auto Creation from Attendance Scan
    compOffAutoCreationMode: {
        type: String,
        enum: ['Auto', 'Manual'],
        default: 'Manual',
        comment: "Auto: CompOffRequest auto-created when attendance scan detects a worked holiday/weekly-off. Manual: employee must self-submit."
    },
    // Comp-Off Year-End Lapsing
    compOffYearEndLapse: {
        type: Boolean,
        default: false,
        comment: "If true, all remaining comp-off balance is lapsed to zero when year-end carry-forward is processed."
    },
    // Overtime → Comp-Off Conversion
    overtimeCompOffEnabled: {
        type: Boolean,
        default: false,
        comment: "Convert overtime hours worked on regular days into Comp-Off credits."
    },
    overtimeCompOffThresholdHours: {
        type: Number,
        default: 2,
        min: 0.5,
        comment: "Minimum overtime hours required on a regular workday to earn comp-off credit."
    },
    overtimeCompOffCreditDays: {
        type: Number,
        default: 0.5,
        min: 0.5,
        comment: "Comp-off days credited per overtime threshold block (e.g., 0.5 day per 2 hours OT)."
    },
    // Auto Leave-Priority Deduction Order
    leavePriorityOrder: {
        type: [String],
        default: ['CL', 'SL', 'EL'],
        comment: "Leave type names (case-insensitive) tried in order when auto-deducting for absent days. Remainder becomes LOP. 'CompOff' is a reserved entry (not a LeaveType name) that draws from employee.compOffBalance instead — opt-in only, never included by default."
    },
    // Leave Approval Finality — decides which Leave.status counts as "on leave"
    // EVERYWHERE (attendance calendar/heatmap/monthly engine + salary deduction + leave-balance "taken").
    //   FinalApproval  → only fully "Approved" leaves count. "Manager Approved" is an
    //                    intermediate state (day shows A, no salary deduction) until HR/Admin
    //                    give the final approval. (Default — two-step workflow.)
    //   ManagerApproval → "Manager Approved" (and any later stage) already counts as on-leave
    //                    (day shows L + salary deducted). HR/Admin "Approved" is optional oversight.
    leaveApprovalMode: {
        type: String,
        enum: ['FinalApproval', 'ManagerApproval'],
        default: 'FinalApproval',
        comment: "FinalApproval: only 'Approved' leaves count (calendar L + salary). ManagerApproval: 'Manager Approved' onward already counts."
    },
    attendanceApprovalEnabled: {
        type: Boolean,
        default: false
    },
    attendanceApprovalType: {
        type: String,
        enum: ['Anyone', 'Manager-Only'],
        default: 'Anyone',
        comment: "Anyone: Admin, HR, or Manager can approve. Manager-Only: Only reporting manager can approve."
    },
    // Regularization Policy
    maxRegularizationsPerMonth: {
        type: Number,
        default: 2,
        min: 0,
        comment: "Maximum number of attendance regularization requests an employee can submit per month."
    },
    // Attendance Status Thresholds (Percentages)
    thresholdPresentPct: {
        type: Number,
        default: 85,
        min: 0,
        max: 100
    },
    thresholdHalfDayPct: {
        type: Number,
        default: 50,
        min: 0,
        max: 100
    }
}, {
    timestamps: true,
    toJSON: { virtuals: true },
    toObject: { virtuals: true }
});

// Query index (org + active lookups).
WorkingHoursSchema.index({ organizationID: 1, isActive: 1 });

// HARD guarantee: at most ONE *active* WorkingHours per organization. An org has a single working-
// hours config — timing variations belong to Shifts, not to multiple WH docs. The app-level create
// check can be defeated by a cross-org write, a race, or historical data (Tweak NCR briefly had two),
// so this partial UNIQUE index enforces it at the DB level. Partial (isActive:true only) so
// deactivated/superseded configs may still coexist.
WorkingHoursSchema.index(
    { organizationID: 1 },
    { unique: true, partialFilterExpression: { isActive: true } }
);

// Virtual to get total weekly off days
WorkingHoursSchema.virtual('totalWeeklyOffDays').get(function () {
    return this.weeklyOffs.length;
});

// Method to check if a specific date is a FULL weekly off (version-aware).
// Half week-offs are WORKING days for every boolean consumer — use isWeeklyOffType()
// when the Full/Half distinction matters (attendance/payroll engines).
WorkingHoursSchema.methods.isWeeklyOff = function (date) {
    return getWeeklyOffType(date, resolveWeeklyOffsForDate(this, date)) === "Full";
};

// Returns "Full" | "Half" | null for the rule set effective on `date`.
WorkingHoursSchema.methods.isWeeklyOffType = function (date) {
    return getWeeklyOffType(date, resolveWeeklyOffsForDate(this, date));
};

// Static method to get active working hours for an organization with memory caching and hierarchical fallback
WorkingHoursSchema.statics.getActiveConfig = async function (organizationID) {
    if (!organizationID) return null;

    const cacheKey = `WorkingHours:${organizationID}`;
    const cachedConfig = memoryCache.get(cacheKey);
    if (cachedConfig) return cachedConfig;

    // 1. Try to find config for the specific organization (newest first, guards against
    //    duplicate-active-config data anomalies where findOne would return the stale one)
    let config = await this.findOne({
        organizationID,
        isActive: true
    }).sort({ createdAt: -1 });

    // 2. If not found, search in ancestor organizations (hierarchy)
    if (!config) {
        const ancestorOrgIDs = await fetchAncestorOrganizationIds(organizationID);

        if (ancestorOrgIDs.length > 0) {
            // Find the closest ancestor that has an active config
            // fetchAncestorOrganizationIds returns [immediateParent, grandparent, ...]
            for (const ancestorID of ancestorOrgIDs) {
                config = await this.findOne({
                    organizationID: ancestorID,
                    isActive: true
                }).sort({ createdAt: -1 });
                if (config) break;
            }
        }
    }

    if (config) {
        // Sync-on-read: if an effective-dated weekly-off version has become due since the
        // last save, mirror it into the flat `weeklyOffs` field so every legacy "today"
        // consumer (dashboards, check-in block, reminders) picks it up automatically.
        if (config.weeklyOffVersions?.length) {
            const dueSet = resolveWeeklyOffsForDate(config, new Date());
            const strip = (arr) => JSON.stringify((arr || []).map(r => ({ d: r.day, f: r.frequency || "All", t: r.offType || "Full" })));
            if (strip(dueSet) !== strip(config.weeklyOffs)) {
                config.weeklyOffs = dueSet.map(r => ({ day: r.day, frequency: r.frequency || "All", offType: r.offType || "Full" }));
                // Persist quietly; cache below already holds the synced version.
                this.updateOne({ _id: config._id }, { $set: { weeklyOffs: config.weeklyOffs } })
                    .catch(err => console.error("WorkingHours weeklyOffs version sync failed:", err.message));
            }
        }
        memoryCache.set(cacheKey, config, 15); // Cache for 15 minutes
    }
    return config;
};

export const WorkingHours = tenantModel("WorkingHours", WorkingHoursSchema);
