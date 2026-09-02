import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from "mongoose";

// RestrictedHolidayOptIn — one row per (employee, restricted holiday) the employee
// has claimed. Lazily created: no row means "not claimed", so publishing a calendar
// with 12 RH options costs nothing until people pick.
//
// A restricted holiday is a holiday ONLY for the employees who claimed it. That is
// why the opt-in is a row and not a flag on Holiday: the same date is a working day
// for a colleague who did not claim it.
//
// The quota (how many of the calendar's RH options one employee may claim) lives on
// HolidayCalendar.restrictedHolidayQuota and is enforced in the controller against a
// count of these rows for the same calendar + year.
const RestrictedHolidayOptInSchema = new Schema({
    employeeID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
        required: true,
        index: true
    },
    holidayID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Holiday",
        required: true,
        index: true
    },
    calendarID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "HolidayCalendar",
        default: null
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true,
        index: true
    },
    // Calendar year of the holiday's date. Denormalised so the quota count is one
    // indexed query instead of a join back to Holiday for every candidate row.
    year: {
        type: Number,
        required: true,
        index: true
    },
    holidayDate: {
        type: Date,
        required: true
    },
    claimedAt: {
        type: Date,
        default: Date.now
    }
}, { timestamps: true });

// One claim per (employee, holiday). Makes a double-clicked "Claim" button a
// duplicate-key error rather than two rows silently eating two of the quota.
RestrictedHolidayOptInSchema.index({ employeeID: 1, holidayID: 1 }, { unique: true });
// Quota counting: claims by this employee against this calendar in this year.
RestrictedHolidayOptInSchema.index({ employeeID: 1, calendarID: 1, year: 1 });

export const RestrictedHolidayOptIn = tenantModel(
    "RestrictedHolidayOptIn",
    RestrictedHolidayOptInSchema
);
