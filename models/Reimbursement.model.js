import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from "mongoose";

const ReimbursementSchema = new Schema({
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
    // Category is a free String matched by NAME against ReimbursementCategory collection
    // (keeps existing records valid without a migration; backend validates against the dynamic list on create/update).
    category: {
        type: String,
        required: true,
        trim: true
    },
    title: {
        type: String,
        required: true
    },
    amount: { type: Number, required: true, min: 0 },
    approvedAmount: { type: Number, default: 0, min: 0 },
    description: { type: String, required: true },
    expenseDate: { type: Date, required: true },
    proofUrls: [{ type: String }],
    status: {
        type: String,
        enum: ['Draft', 'Submitted', 'Manager Approved', 'HR Approved', 'Admin Approved', 'Settled', 'Rejected'],
        default: 'Draft'
    },
    rejectionReason: { type: String, default: '' },
    rejectedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
    rejectedByName: { type: String, default: '' },
    managerApprovedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", default: null },
    managerApprovedByName: { type: String, default: '' },
    managerApprovedAt: { type: Date, default: null },
    managerRemarks: { type: String, default: '' },
    hrApprovedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
    hrApprovedByName: { type: String, default: '' },
    hrApprovedByRole: { type: String, enum: ['Admin', 'HR', ''], default: '' },
    hrApprovedAt: { type: Date, default: null },
    hrRemarks: { type: String, default: '' },
    settledInMonth: { type: Number, default: null },
    settledInYear: { type: Number, default: null },
    settledInCalcID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "SalaryCalculation",
        default: null
    },
    submittedAt: { type: Date, default: null },
    // Audit: who created on behalf of the employee (Manager/HR/Admin "Add Reimbursement" flow).
    // Null for normal employee-self-created records.
    createdOnBehalfBy: { type: mongoose.Schema.Types.ObjectId, default: null },
    createdOnBehalfByName: { type: String, default: '' },
    // 'System' = auto-generated (e.g. the monthly GPS-mileage travel-claim job) rather than a
    // person acting on the employee's behalf.
    createdOnBehalfByRole: { type: String, enum: ['Manager', 'HR', 'Admin', 'System', ''], default: '' }
}, { timestamps: true });

ReimbursementSchema.index({ employee: 1, status: 1 });
ReimbursementSchema.index({ organizationID: 1, status: 1 });
ReimbursementSchema.index({ status: 1, settledInCalcID: 1 });

export const Reimbursement = tenantModel("Reimbursement", ReimbursementSchema);
