import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";

const RegularizationRequestSchema = new mongoose.Schema({
    employeeID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Employee',
        required: true,
        index: true
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true,
        index: true
    },
    // The attendance date to regularize
    date: {
        type: Date,
        required: true
    },
    // Month-year string for quick monthly count queries e.g. "2026-03"
    monthYear: {
        type: String,
        required: true,
        index: true
    },
    // Why did the anomaly occur
    reason: {
        type: String,
        required: true,
        trim: true
    },
    // What type of fix is needed
    requestType: {
        type: String,
        enum: ['Missing Check-in', 'Missing Check-out', 'Wrong Time', 'Full Day Correction'],
        required: true
    },
    // Times the employee claims (HH:MM 24hr)
    requestedCheckIn: {
        type: String,
        default: null
    },
    requestedCheckOut: {
        type: String,
        default: null
    },
    // What status the employee wants the day to be
    requestedStatus: {
        type: String,
        enum: ['Present', 'Half Day', 'WFH', 'OD'],
        default: 'Present'
    },
    // Workflow status
    status: {
        type: String,
        enum: ['Pending', 'Approved', 'Rejected'],
        default: 'Pending',
        index: true
    },
    // Approver info (polymorphic)
    approvedBy: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: 'approvedByType',
        default: null
    },
    approvedByType: {
        type: String,
        enum: ['Admin', 'HumanResources', 'Employee'],
        default: null
    },
    approvedByName: {
        type: String,
        default: null
    },
    // Approver remark
    remark: {
        type: String,
        default: '',
        trim: true
    }
}, { timestamps: true });

// Compound index: one pending request per employee per date
RegularizationRequestSchema.index({ employeeID: 1, date: 1, status: 1 });

export const RegularizationRequest = tenantModel('RegularizationRequest', RegularizationRequestSchema);
