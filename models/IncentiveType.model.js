import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose'

// Dynamic catalog of incentive types (Performance Bonus, Festival Bonus, etc.).
// Replaces the previous untyped Incentive flow where every payout was a single lump.
// System defaults (organizationID=null, isSystemDefault=true) visible to ALL orgs.
const IncentiveTypeSchema = new Schema({
    name: { type: String, required: true, trim: true },
    description: { type: String, default: '' },
    color: { type: String, default: '' },
    icon: { type: String, default: '' },
    isActive: { type: Boolean, default: true },
    isSystemDefault: { type: Boolean, default: false },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        default: null
    },
    // Tax flag — drives whether amounts of this type contribute to TDS-able salary.
    // Snapshotted into each Incentive record at creation time (audit stability).
    isTaxable: { type: Boolean, default: true },
    taxSection: { type: String, default: '' },   // e.g. "17(1)" for salary bonuses
    // 'credit' = adds to gross (commission, performance bonus, festival bonus)
    // 'debit'  = subtracts from gross (mess fee, uniform recovery, fine, advance recovery)
    // Snapshotted onto each Incentive at creation time so historical records keep their sign
    // even if the catalog entry is later flipped or renamed.
    direction: {
        type: String,
        enum: ['credit', 'debit'],
        default: 'credit'
    },
    // 'Monthly' = today's behavior, one flat amount typed per period.
    // 'Daily' = amount is rate × dayCount; see dailyCalcMode for how dayCount is resolved.
    // 'Weekly' = amount is rate × weekCount, both typed by hand at entry time — there is no
    // AutoAttendance equivalent for weeks (the engine only tracks present DAYS), so Weekly
    // always behaves like Daily+Manual. Reuses the same `rate`/`dayCount` fields on Incentive
    // (dayCount holds the week count when frequency is Weekly) rather than adding parallel ones.
    frequency: {
        type: String,
        enum: ['Monthly', 'Daily', 'Weekly'],
        default: 'Monthly'
    },
    // Only meaningful when frequency === 'Daily' (Weekly has no AutoAttendance mode — forced Manual).
    // 'Manual' = HR/Accounts types the day count by hand at entry time.
    // 'AutoAttendance' = day count is that month's Present Days, resolved by the salary
    // engine at Calculate time (attendance isn't final yet when the incentive is logged).
    dailyCalcMode: {
        type: String,
        enum: ['Manual', 'AutoAttendance'],
        default: 'Manual'
    },
    // Opt-in: lets the same type be logged more than once in a month (e.g. weekly commission
    // entries that all settle in one monthly payslip). Off by default so existing types keep
    // today's upsert/overwrite-per-month behavior unchanged.
    allowMultipleEntriesPerMonth: { type: Boolean, default: false },
    // How multiple same-type entries in one month print on the payslip.
    payslipDisplayMode: {
        type: String,
        enum: ['Summed', 'Itemized'],
        default: 'Summed'
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, default: null },
    createdByModel: {
        type: String,
        enum: ['Admin', 'HumanResources', ''],
        default: ''
    }
}, { timestamps: true })

IncentiveTypeSchema.index({ organizationID: 1, name: 1 }, { unique: true })

export const IncentiveType = tenantModel('IncentiveType', IncentiveTypeSchema)
