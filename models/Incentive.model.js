import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";
const { Schema } = mongoose;

const IncentiveSchema = new Schema({
    employee: {
        type: Schema.Types.ObjectId,
        ref: "Employee",
        required: true
    },
    organizationID: {
        type: Schema.Types.ObjectId,
        ref: "Organization",
        required: true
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
    amount: {
        type: Number,
        required: true,
        default: 0
    },
    // Per-day rate — set only for Daily-frequency types. amount = rate * dayCount.
    rate: { type: Number, default: null },
    // Resolved day count — typed manually (Manual mode) or filled in by the salary engine
    // from that month's Present Days (AutoAttendance mode, resolved at Calculate time).
    dayCount: { type: Number, default: null },
    // True only for Daily/AutoAttendance-mode entries. The engine re-resolves amount = rate *
    // presentDays on EVERY calculation run (not just once) so a Recalculate after an attendance
    // correction picks up the new day count — dayCount/amount below are the last-resolved values,
    // kept for display/audit, never the source of truth while this flag is true.
    isAutoAttendance: { type: Boolean, default: false },
    // Set only by the day-wise "Daily Log" entry path (HandleCreateDailyLog) — the ONE calendar
    // day this specific entry's amount is for. Lets a genuinely different amount be logged per
    // day (as opposed to rate/dayCount above, which assumes one constant rate for N days).
    // Null for every other entry kind (Monthly, Daily/rate-based, bulk grid, import).
    date: { type: Date, default: null },
    // Opt-out: when false, this ONE entry is a record only — the salary engine skips it entirely
    // (no contribution to incentiveAmount/incentiveBreakdown, so it never reaches Net Pay or the
    // payslip). Per-entry (not per-type) so the same type can have some entries paid through
    // payroll and others already settled another way (cash, a prior off-cycle payment, etc.).
    includeInSalaryCalc: { type: Boolean, default: true },
    // When includeInSalaryCalc was last flipped to false — i.e. the date HR actually marked this
    // entry "Already Paid" (which can differ from the payroll/salary date). Null while in payroll.
    alreadyPaidAt: { type: Date, default: null },
    // Type name (matched against IncentiveType collection by name).
    // Free String for backward compat with old records that have no type.
    incentiveTypeName: {
        type: String,
        default: '',
        trim: true
    },
    // Snapshot of the type's payslip grouping at creation time (audit-stable, same reasoning
    // as isTaxable/direction below — a later catalog edit shouldn't reshape old payslips).
    payslipDisplayMode: {
        type: String,
        enum: ['Summed', 'Itemized'],
        default: 'Summed'
    },
    // Snapshot of the type's tax flag at time of creation (audit-stable; type config can change later).
    isTaxable: { type: Boolean, default: true },
    // Snapshot of the type's direction. amount is ALWAYS stored positive; calc subtracts when direction='debit'.
    direction: {
        type: String,
        enum: ['credit', 'debit'],
        default: 'credit'
    },
    remarks: {
        type: String,
        default: ""
    },
    createdByType: {
        type: String,
        enum: ["Admin", "HR", "System"],
        default: "System"
    },
    createdById: {
        type: Schema.Types.ObjectId,
        required: true
    }
}, { timestamps: true });

// Allow multiple incentives per employee per month (one per type).
// NOT unique anymore — a type with allowMultipleEntriesPerMonth can hold several rows in one
// month (e.g. weekly commission entries). For types WITHOUT that flag, "one per type per month"
// is enforced in the controller (findOne-before-write) instead of a DB constraint — see
// migrations/incentive-multi-entry-migration.md for the index change on existing deployments.
IncentiveSchema.index({ employee: 1, month: 1, year: 1, incentiveTypeName: 1 });
IncentiveSchema.index({ organizationID: 1, month: 1, year: 1 });

export const Incentive = tenantModel("Incentive", IncentiveSchema);
