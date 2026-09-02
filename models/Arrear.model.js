import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from "mongoose";

const ArrearSchema = new Schema({
    employee: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
        required: true
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true
    },
    forMonth: {
        type: Number,
        required: true,
        min: 1,
        max: 12
    },
    forYear: {
        type: Number,
        required: true
    },
    // The locked month's salary calculation that triggered this arrear
    referenceCalcID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "SalaryCalculation",
        default: null
    },
    originalNetPay: {
        type: Number,
        default: 0
    },
    revisedNetPay: {
        type: Number,
        default: 0
    },
    // Delta: positive = owe employee, negative = recover from employee
    arrearAmount: {
        type: Number,
        required: true
    },
    reasonType: {
        type: String,
        enum: ['LEAVE_APPROVED_LATE', 'ATTENDANCE_CORRECTED', 'MANUAL'],
        required: true
    },
    reason: {
        type: String,
        default: ''
    },
    status: {
        type: String,
        enum: ['PENDING', 'INCLUDED', 'DISMISSED'],
        default: 'PENDING'
    },
    // Set when this arrear is settled in a future payroll run
    includedInCalcID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "SalaryCalculation",
        default: null
    },
    includedInMonth: {
        type: Number,
        default: null
    },
    includedInYear: {
        type: Number,
        default: null
    },
    createdBy: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: 'createdByModel',
        default: null
    },
    createdByModel: {
        type: String,
        enum: ['Admin', 'HumanResources', 'Employee'],
        default: 'Admin'
    }
}, { timestamps: true });

// Index for fast lookup: pending arrears per employee
ArrearSchema.index({ employee: 1, status: 1 });
// Index for listing arrears by org + month
ArrearSchema.index({ organizationID: 1, forMonth: 1, forYear: 1 });

export const Arrear = tenantModel("Arrear", ArrearSchema);
