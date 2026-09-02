import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";
const { Schema } = mongoose;

const CompOffRequestSchema = new Schema({
    employee: {
        type: mongoose.Schema.Types.ObjectId,
        required: true,
        ref: "Employee"
    },
    workedDate: {
        type: Date,
        required: true
    },
    dayType: {
        type: String,
        enum: ['Weekly-Off', 'Holiday', 'Overtime'],
        required: true
    },
    compOffDays: {
        type: Number,
        default: 1.0,
        required: true
    },
    status: {
        type: String,
        required: true,
        enum: ['Pending', 'Approved', 'Rejected'],
        default: 'Pending'
    },
    approvedBy: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: "approvedByType"
    },
    approvedByType: {
        type: String,
        enum: ["Admin", "HumanResources", "Employee"],
        required: false
    },
    approvedByName: {
        type: String,
        default: ""
    },
    remark: {
        type: String,
        default: ""
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        required: true,
        ref: "Organization"
    },
    salaryJobId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "SalaryJob",
        comment: "The salary calculation job that triggered this request"
    },
    expiryDate: {
        type: Date,
        default: null,
        comment: "Date after which this comp-off balance lapses. Set when request is approved."
    },
    isExpired: {
        type: Boolean,
        default: false,
        comment: "True after expiry processing has lapsed this entry and deducted the balance."
    },
    policyApplied: {
        type: String,
        enum: ['Comp-Off', 'Pay', 'None'],
        default: null,
        comment: "The org policy that was applied when this request was approved."
    },
    autoApproved: {
        type: Boolean,
        default: false,
        comment: "True if balance was credited automatically (compOffApprovalMode = Auto)."
    }
}, { timestamps: true });

// Ensure an employee doesn't have duplicate requests for the same date
CompOffRequestSchema.index({ employee: 1, workedDate: 1 }, { unique: true });
CompOffRequestSchema.index({ organizationID: 1, status: 1 });
CompOffRequestSchema.index({ organizationID: 1, workedDate: 1 });

export const CompOffRequest = tenantModel("CompOffRequest", CompOffRequestSchema);
