import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from "mongoose";
import { HOLIDAY_SCOPE_TYPES } from "../config/enums.js";

// HolidayCalendarAssignment — maps a cohort of employees to one HolidayCalendar.
//
// Shape follows LeavePlanAssignmentRule (declarative cohort → config), but is
// deliberately SIMPLER: leave plans need arbitrary field/operator/value conditions,
// holidays needed exactly the four axes the client asked for. A fixed set of id
// arrays keeps the assignment UI a set of pickers instead of a rule builder, and
// keeps the resolver's matching total (every scope type has a defined match).
//
// PRECEDENCE — Employee > Department > Designation > Location, first match wins,
// no merging (locked with the client). The order lives in HOLIDAY_SCOPE_TYPES;
// `priority` only breaks ties BETWEEN assignments of the SAME scope type.
//
// Resolution walks the employee's own org first, then ancestors, so a group parent
// can assign a calendar once for every child company.
const HolidayCalendarAssignmentSchema = new Schema({
    calendarID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "HolidayCalendar",
        required: true,
        index: true
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true,
        index: true
    },
    name: { type: String, default: "", trim: true },
    scopeType: {
        type: String,
        enum: HOLIDAY_SCOPE_TYPES,
        required: true
    },
    // Only the array matching `scopeType` is read. The others are ignored rather
    // than cleared, so switching a scope type back and forth doesn't lose the picks.
    departmentIDs: [{ type: mongoose.Schema.Types.ObjectId, ref: "Department" }],
    designationIDs: [{ type: mongoose.Schema.Types.ObjectId, ref: "Designation" }],
    employeeIDs: [{ type: mongoose.Schema.Types.ObjectId, ref: "Employee" }],
    // Employee.workLocation is a free-text String (branch / office / site), not a ref.
    locations: [{ type: String, trim: true }],
    // Tie-break within one scopeType only. Lower wins, matching LeavePlanAssignmentRule.
    priority: { type: Number, default: 100 },
    isActive: { type: Boolean, default: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "HumanResources", default: null },
    createdByType: { type: String, enum: ["Admin", "HumanResources"], default: "HumanResources" },
    createdByName: { type: String, default: "" },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "HumanResources", default: null },
    updatedByType: { type: String, enum: ["Admin", "HumanResources"], default: "HumanResources" },
    updatedByName: { type: String, default: "" }
}, { timestamps: true });

HolidayCalendarAssignmentSchema.index({ organizationID: 1, isActive: 1 });
HolidayCalendarAssignmentSchema.index({ organizationID: 1, scopeType: 1, priority: 1 });

export const HolidayCalendarAssignment = tenantModel(
    "HolidayCalendarAssignment",
    HolidayCalendarAssignmentSchema
);
