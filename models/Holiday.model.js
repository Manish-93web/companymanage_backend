import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from "mongoose";
import { HOLIDAY_HALF_DAY_SESSIONS } from "../config/enums.js";

const HolidaySchema = new Schema({
    name: {
        type: String,
        required: true
    },
    date: {
        type: Date,
        required: true
    },
    endDate: {
        type: Date,
        default: null,
        comment: "For multi-day holidays (e.g. Diwali break). Null means single-day (same as date)."
    },
    isOptional: {
        type: Boolean,
        default: false
    },
    description: {
        type: String,
        default: ""
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization'
    },
    isSystemDefault: {
        type: Boolean,
        default: false
    },
    // Which named calendar this holiday belongs to. NULL is meaningful and permanent:
    // it means "this org's default calendar", which is how every pre-calendar holiday
    // reads without being migrated. The migration stamps the org default calendar's id
    // onto existing rows for uniformity, but the resolver treats null and
    // default-calendar-id identically — so the migration is a tidy-up, not load-bearing,
    // and a holiday created through the old API still lands somewhere correct.
    calendarID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'HolidayCalendar',
        default: null
    },
    // Restricted / floating holiday (RH): published as an option, not a company-wide
    // closure. Employees claim up to HolidayCalendar.restrictedHolidayQuota of them.
    // A holiday is only non-working for the employees who actually claimed it, so
    // isRestricted days are NOT excluded from anyone's working days by default —
    // see RestrictedHolidayOptIn.
    isRestricted: {
        type: Boolean,
        default: false
    },
    // Half-day holiday: the office closes for one session. `isOptional` is unrelated
    // (an optional holiday is a full working day unless taken).
    isHalfDay: {
        type: Boolean,
        default: false
    },
    halfDaySession: {
        type: String,
        enum: [...HOLIDAY_HALF_DAY_SESSIONS, null],
        default: null
    },
    // Guarantees this org holiday reaches EVERY calendar in the org's tree — named
    // (department/designation/location/employee) calendars included — instead of
    // being excluded by a narrower named calendar's "exact, no union" resolution.
    // Distinct from isSystemDefault, which is PLATFORM-wide (organizationID: null,
    // shared across every tenant); this is one org's own holiday (e.g. their own copy
    // of Independence Day) opting itself out of the named-calendar exclusion rule.
    // See utils/holidayResolver.js's byOrgMandatory handling.
    // ⚠️ Unrelated to "mandatory" elsewhere in the resolver (mandatoryFor/
    // mandatoryStampsFor mean isOptional!==true) — same English word, two different
    // axes. This field can be true alongside isOptional:true without contradiction.
    isMandatory: {
        type: Boolean,
        default: false
    }
}, { timestamps: true });

// Index for efficient querying by organization and date
HolidaySchema.index({ organizationID: 1, date: 1 });
// Calendar-scoped reads are now the primary access path (see utils/holidayResolver.js).
HolidaySchema.index({ calendarID: 1, date: 1 });

export const Holiday = tenantModel("Holiday", HolidaySchema);
