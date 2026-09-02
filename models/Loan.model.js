import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";
const { Schema } = mongoose;

const LoanSchema = new Schema({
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
    applicationDate: {
        type: Date,
        default: Date.now
    },
    requestedAmount: {
        type: Number,
        min: 0
    },
    approvedAmount: {
        type: Number,
        min: 0
    },
    approvalDate: {
        type: Date
    },
    disbursedAmount: {
        type: Number,
        min: 0
    },
    disbursementDate: {
        type: Date
    },
    disbursementMode: {
        type: String,
        enum: ['Cash', 'Bank Transfer', 'Cheque', 'UPI', 'Other'],
        default: null
    },
    loanAmount: {
        type: Number,
        required: true,
        min: 0
    },
    loanType: {
        type: String,
        enum: ['Loan', 'Salary Advance', 'Short-term Advance'],
        default: 'Loan'
    },
    interestRate: {
        type: Number,
        default: 0,
        min: 0
    },
    isPaused: {
        type: Boolean,
        default: false
    },
    tenureMonths: {
        type: Number,
        required: true,
        min: 1
    },
    emiAmount: {
        type: Number,
        required: true,
        min: 0
    },
    paidAmount: {
        type: Number,
        default: 0
    },
    paidInstallments: {
        type: Number,
        default: 0
    },
    remainingBalance: {
        type: Number,
        required: true
    },
    startDate: {
        month: { type: Number, required: true },
        year: { type: Number, required: true }
    },
    recoveryStart: {
        month: { type: Number },
        year: { type: Number }
    },
    status: {
        type: String,
        enum: ['Pending', 'Under Review', 'Approved', 'Disbursed', 'Rejected', 'Completed'],
        default: 'Pending'
    },
    applicationSource: {
        type: String,
        enum: ['HR', 'Admin', 'Employee', 'Manager'],
        default: 'HR'
    },
    rejectionReason: String,
    modificationLog: [{
        action: String,
        changedBy: {
            id: mongoose.Schema.Types.ObjectId,
            name: String,
            role: String
        },
        timestamp: { type: Date, default: Date.now },
        changes: [{
            field: String,
            oldValue: mongoose.Schema.Types.Mixed,
            newValue: mongoose.Schema.Types.Mixed
        }],
        remarks: String
    }],
    createdBy: {
        id: { type: mongoose.Schema.Types.ObjectId },
        name: { type: String },
        role: { type: String }
    },
    approvedBy: {
        id: { type: mongoose.Schema.Types.ObjectId },
        name: { type: String },
        role: { type: String }
    },
    rejectedBy: {
        id: { type: mongoose.Schema.Types.ObjectId },
        name: { type: String },
        role: { type: String }
    },
    rejectionDate: {
        type: Date
    },
    repaymentSchedule: [{
        month: { type: Number, required: true },
        year: { type: Number, required: true },
        openingBalance: { type: Number, required: true },
        emiAmount: { type: Number, required: true },
        interestAmount: { type: Number, default: 0 },
        closingBalance: { type: Number, required: true },
        status: { type: String, enum: ['Scheduled', 'Paid', 'Skipped'], default: 'Scheduled' },
        extraRecovery: { type: Number, default: 0 },
        extraRecoveryMode: { type: String, enum: ['reduce_tenure', 'reduce_emi', 'credit_next_month'], default: null },
        totalDeducted: { type: Number, default: 0 },
        deferredAmount: { type: Number, default: 0 },
        deferralMode: { type: String, enum: ['next_month', 'selected_month', 'spread_equally'], default: null },
        remarks: String
    }],
    repaymentHistory: [{
        month: Number,
        year: Number,
        amount: Number,
        calculationRef: { type: mongoose.Schema.Types.ObjectId, ref: "SalaryCalculation" },
        date: { type: Date, default: Date.now }
    }],
    description: {
        type: String,
        trim: true
    },
    foreclosureDate: {
        type: Date
    },
    foreclosureAmount: {
        type: Number,
        min: 0
    },
    foreclosureMode: {
        type: String,
        enum: ['Cash', 'Bank Transfer', 'Cheque', 'UPI', 'Other', null],
        default: null
    },
    workflowInstanceID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "WorkflowInstance",
        default: null
    }
}, { timestamps: true });

// Index for quick lookups during salary calculation
LoanSchema.index({ employee: 1, status: 1 });
LoanSchema.index({ organizationID: 1 });

export const Loan = tenantModel("Loan", LoanSchema);
