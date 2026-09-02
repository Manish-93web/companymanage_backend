import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from "mongoose";

// HolidayCalendar — a NAMED list of holidays that can be assigned to a cohort
// (department / designation / location / individual employees) via
// HolidayCalendarAssignment. Resolution lives in utils/holidayResolver.js.
//
// TWO KINDS OF CALENDAR, and the difference is the whole design:
//
//   • DEFAULT calendar (`isDefault: true`, one per org) — reproduces the pre-calendar
//     behaviour EXACTLY. Every holiday query in this codebase used to read
//     `organizationID: { $in: [ownOrg, ...ancestors] }`, i.e. a UNION down the org
//     tree, so a child company inherits its parent group's holidays. The default
//     path therefore still unions: own org's default calendar + every ANCESTOR org's
//     default calendar + any holiday in that chain that has no calendarID at all.
//     This is load-bearing: 176 active employees across 8 orgs own zero holidays of
//     their own and see only inherited ones. First-match-wins here would zero their
//     holiday list and change their payroll.
//
//   • NAMED calendar (`isDefault: false`) — an EXACT list. No ancestor union, no
//     system defaults, no null-calendar pickup. This is what makes the client's
//     "Sales has no holiday, only HR does" expressible: assign Sales a named calendar
//     holding fewer (or zero) holidays and nothing leaks back in.
//
// An employee resolves to exactly ONE calendar. First match wins, no merging.
const HolidayCalendarSchema = new Schema({
    name: {
        type: String,
        required: true,
        trim: true
    },
    code: {
        type: String,
        default: "",
        trim: true
    },
    description: {
        type: String,
        default: ""
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true,
        index: true
    },
    isDefault: {
        type: Boolean,
        default: false,
        comment: "The org's fallback calendar. Employees matching no assignment land here."
    },
    isActive: {
        type: Boolean,
        default: true
    },
    // Restricted (a.k.a. floating / optional-by-choice) holidays: the calendar lists M
    // of them, the employee may claim N. 0 disables the feature for this calendar.
    // Deliberately per-CALENDAR rather than per-org: the M lives on the calendar, so the
    // N belongs beside it. Reduces to the org-level rule when an org has one calendar.
    restrictedHolidayQuota: {
        type: Number,
        default: 0,
        min: 0
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "HumanResources", default: null },
    createdByType: { type: String, enum: ["Admin", "HumanResources"], default: "HumanResources" },
    createdByName: { type: String, default: "" },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "HumanResources", default: null },
    updatedByType: { type: String, enum: ["Admin", "HumanResources"], default: "HumanResources" },
    updatedByName: { type: String, default: "" }
}, { timestamps: true });

HolidayCalendarSchema.index({ organizationID: 1, isActive: 1 });
// Names must be unique per org so the assignment UI can never show two identical rows.
HolidayCalendarSchema.index({ organizationID: 1, name: 1 }, { unique: true });
// At most ONE default per org. Partial index so the many `isDefault: false` rows
// don't collide with each other.
HolidayCalendarSchema.index(
    { organizationID: 1, isDefault: 1 },
    { unique: true, partialFilterExpression: { isDefault: true } }
);

export const HolidayCalendar = tenantModel("HolidayCalendar", HolidayCalendarSchema);
