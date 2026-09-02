import mongoose from "mongoose";
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from "mongoose";

const LeaveEncashmentSchema = new Schema({
    employee: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
        required: true
    },
    leaveType: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "LeaveType",
        required: true
    },
    daysEncashed: {
        type: Number,
        required: true,
        min: 0.5
    },
    perDaySalary: {
        type: Number,
        required: true,
        min: 0
    },
    totalAmount: {
        type: Number,
        required: true,
        min: 0
    },
    encashedBy: {
        type: mongoose.Schema.Types.ObjectId,
        required: true
    },
    encashedByType: {
        type: String,
        enum: ["Admin", "HumanResources"],
        required: true
    },
    reason: {
        type: String,
        enum: ["Year-End", "Exit", "Manual"],
        default: "Manual"
    },
    notes: {
        type: String,
        default: ""
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true
    }
}, { timestamps: true });

LeaveEncashmentSchema.index({ employee: 1, createdAt: -1 });
LeaveEncashmentSchema.index({ organizationID: 1, createdAt: -1 });

export const LeaveEncashment = tenantModel("LeaveEncashment", LeaveEncashmentSchema);
