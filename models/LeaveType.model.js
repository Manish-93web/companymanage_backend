import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from "mongoose";

const LeaveTypeSchema = new Schema({
    name: {
        type: String,
        required: true
    },
    description: {
        type: String,
        required: false,
        default: ""
    },
    maxDays: {
        type: Number,
        required: true,
        default: 0,
        min: 0
    },
    carryForward: {
        type: Boolean,
        default: false
    },
    maxCarryForward: {
        type: Number,
        default: 0,
        min: 0,
        comment: "Maximum days that can be carried forward to the next year. 0 = no limit (use maxDays as cap)."
    },
    carryForwardPeriod: {
        type: String,
        enum: ["January-December", "April-March", "July-June", "October-September"],
        default: "April-March",
        comment: "Leave year period — unused leaves carry forward as opening balance at the end of this period."
    },
    isCompOff: {
        type: Boolean,
        default: false,
        comment: "If true, deducts from employee.compOffBalance instead of leaveBalance."
    },
    isPaid: {
        type: Boolean,
        default: true
    },
    color: {
        type: String,
        default: "#000000"
    },
    isHalfDay: {
        type: Boolean,
        default: false,
        description: "If true, this leave type counts as 0.5 day instead of 1 day"
    },
    leaveFor: {
        type: String,
        enum: ["Male", "Female", "Other", "All"],
        default: "All",
        description: "Gender for which this leave type is applicable"
    },
    isActive: {
        type: Boolean,
        default: true
    },
    isSystemDefault: {
        type: Boolean,
        default: false
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: false
    },
    setoffLeaveTypeID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "LeaveType",
        default: null,
        comment: "Fallback leave type to deduct from when this type's balance is exhausted on application"
    },
    createdBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "HumanResources",
        required: false,
        default: null
    },
    updatedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "HumanResources",
        required: false,
        default: null
    },
    allocationMode: {
        type: String,
        enum: ["lump-sum", "pro-rata", "accrual"],
        default: "lump-sum"
    },
    accrualFrequency: {
        type: String,
        enum: ["monthly", "quarterly"],
        default: "monthly"
        // only relevant when allocationMode === "accrual"
    },
    encashmentEnabled: {
        type: Boolean,
        default: false
    },
    maxEncashableDays: {
        type: Number,
        default: 0,
        min: 0
        // 0 = unlimited (encash all unused balance)
    },
    // Eligibility rule (F1) — when accrual should start for an employee.
    // anchorField is a dotted path on the Employee document; offsetUnit is a
    // Lookup code (domain "leave.eligibility.unit"). Defaults keep behavior unchanged.
    eligibilityRule: {
        enabled: { type: Boolean, default: false },
        anchorField: { type: String, default: "joiningDate" },
        offsetValue: { type: Number, default: 0, min: 0 },
        offsetUnit: { type: String, default: "months" }
    },
    // Negative-balance / auto-LOP policy — when an application exceeds the employee's
    // available balance for THIS leave type, allow it and mark the excess days Loss-of-Pay
    // instead of hard-rejecting. Opt-in: default is today's hard-reject behavior unchanged.
    negativeBalancePolicy: {
        allowNegative: { type: Boolean, default: false },
        maxNegativeDays: { type: Number, default: 0, min: 0 }
        // 0 = unlimited (any shortfall may be auto-converted to LOP)
    }
}, { timestamps: true });

// Compound unique index: name should be unique per organization
// For system defaults, the organizationID will be null
LeaveTypeSchema.index({ organizationID: 1, name: 1 }, { unique: true });

export const LeaveType = tenantModel("LeaveType", LeaveTypeSchema)

