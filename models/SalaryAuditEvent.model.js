import mongoose from "mongoose";
import { Schema } from "mongoose";
import { tenantModel } from "../utils/modelRegistry.js";

/**
 * SalaryAuditEvent — immutable event trail for every discretionary payroll
 * intervention (LOP overrides, per-date waivers, late-penalty waivers).
 *
 * Why a separate collection and not the generic Log:
 *  - Log has a 2-year TTL and stores `before: null` on the revise path, so the
 *    "how much was this reduced by" delta is unrecoverable from it.
 *  - SalaryCalculation itself is overwritten in place — a second override on the
 *    same month erases the first one's provenance. Only an append-only event
 *    stream can answer "how many times was this month touched, and by whom".
 *
 * Hold / Release deliberately do NOT write here: SalaryCalculation.holdHistory[]
 * already carries by / byModel / byName / at / reason, append-only, so the Hold
 * Register report derives from that rather than duplicating the write.
 */
const SalaryAuditEventSchema = new Schema({
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true,
        index: true,
    },
    calculationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "SalaryCalculation",
        required: true,
        index: true,
    },
    employee: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
        required: true,
        index: true,
    },
    // Payroll period the intervention applies to — NOT when it was performed
    // (that is `at`). A March salary can be revised in June; both matter.
    month: { type: Number, required: true, min: 1, max: 12 },
    year:  { type: Number, required: true },

    eventType: {
        type: String,
        enum: ["MANUAL_LOP", "DATE_WAIVER", "LATE_PENALTY_WAIVER", "MANUAL_ADJUSTMENT", "STRUCTURED_ADJUSTMENT"],
        required: true,
        index: true,
    },
    // Which surface the actor used. Distinguishes a considered single-employee
    // decision from a 200-row bulk sweep — the first question an owner asks.
    source: {
        type: String,
        enum: ["REVISE", "BULK_LOP", "QUICK_LOP", "BULK_REVISE", "QUICK_ADJUSTMENT", "BULK_ADJUSTMENT"],
        required: true,
    },

    // ── LOP day movement ──────────────────────────────────────────────────────
    // beforeLopDays is the LOP the employee actually carried at the moment of the
    // action (which may itself be a previous override), NOT the attendance-derived
    // figure — `autoLopDays` holds that separately so both baselines are answerable.
    beforeLopDays: { type: Number, default: null },
    afterLopDays:  { type: Number, default: null },
    autoLopDays:   { type: Number, default: null },
    // Positive = days of pay restored to the employee. Negative = LOP increased.
    lopDaysWaived: { type: Number, default: 0 },

    // ── Per-date waiver detail (eventType DATE_WAIVER) ────────────────────────
    waivedDates: [{
        date:      Date,
        waiveDays: Number,
        reason:    String,
        amount:    Number,
    }],

    // ── Late-penalty waiver detail (eventType LATE_PENALTY_WAIVER) ────────────
    latePenaltyBefore: { type: Number, default: 0 },
    latePenaltyAfter:  { type: Number, default: 0 },
    latePenaltySetsWaived: { type: Number, default: 0 },

    // ── Manual (free-form) adjustment detail (eventType MANUAL_ADJUSTMENT) ────
    beforeManualAdjustment: { type: Number, default: null },
    afterManualAdjustment:  { type: Number, default: null },

    // ── Structured (categorized) adjustment detail (eventType STRUCTURED_ADJUSTMENT) ──
    // Full resulting adjustments[] array at the moment of this event, not a diff —
    // same design choice as waivedDates[] above, so a report row can total the money
    // straight off the event without re-deriving it from the (mutable) calculation doc.
    adjustmentEntries: [{
        category: String,
        amount:   Number,
        type:     String,
        reason:   String,
    }],

    // ── Money impact ──────────────────────────────────────────────────────────
    // Net payable before/after this exact action. salaryImpact = after − before;
    // positive means the company paid out more than it otherwise would have.
    beforeNetPay:  { type: Number, default: 0 },
    afterNetPay:   { type: Number, default: 0 },
    salaryImpact:  { type: Number, default: 0 },

    reason: { type: String, default: "" },

    // ── Actor ─────────────────────────────────────────────────────────────────
    // No single ref model fits — an override can be performed by an Admin, an HR
    // user, or an elevated Employee (Accounts Executive). Name/email are snapshotted
    // so the trail survives the actor being renamed or deleted.
    actorId:    { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
    actorModel: { type: String, enum: ["Admin", "HumanResources", "Employee", ""], default: "" },
    actorName:  { type: String, default: "" },
    actorEmail: { type: String, default: "" },
    actorRole:  { type: String, default: "" },

    at: { type: Date, default: Date.now, index: true },
}, { timestamps: true });

// Report access patterns: org + period window, and org + actor for the
// "who is waiving the most" concentration view.
SalaryAuditEventSchema.index({ organizationID: 1, year: 1, month: 1 });
SalaryAuditEventSchema.index({ organizationID: 1, at: -1 });
SalaryAuditEventSchema.index({ organizationID: 1, actorId: 1, at: -1 });
SalaryAuditEventSchema.index({ employee: 1, year: 1, month: 1 });
// Lets the report skip a derived-fallback row when a real event already covers it.
SalaryAuditEventSchema.index({ calculationID: 1, eventType: 1 });

export const SalaryAuditEvent = tenantModel("SalaryAuditEvent", SalaryAuditEventSchema);
