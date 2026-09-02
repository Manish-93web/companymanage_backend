import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";

// A pending leave/Comp-Off balance override, created instead of mutating Employee
// directly whenever the editor's edit is gated behind an ApprovalWorkflow (event
// LEAVE_BALANCE_ADJUSTMENT). Applied to Employee only on workflow approval — see
// utils/workflowHandlers.js's LeaveBalanceAdjustmentRequest branch.
const LeaveBalanceAdjustmentRequestSchema = new mongoose.Schema({
    employeeID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Employee',
        required: true
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true
    },
    requestedByID: {
        type: mongoose.Schema.Types.ObjectId,
        required: true
    },
    requestedByModel: {
        type: String,
        enum: ['HumanResources', 'Employee'],
        required: true
    },
    leaveAdjustments: [{
        leaveTypeID: { type: mongoose.Schema.Types.ObjectId, ref: 'LeaveType', required: true },
        openingBalance: { type: Number, default: 0, min: 0 },
        taken: { type: Number, default: 0, min: 0 }
    }],
    // Snapshot of what each field was AT REQUEST TIME — lets the approver (and the
    // requester's own pending-state view) see old vs proposed without a second lookup.
    previousLeaveAdjustments: [{
        leaveTypeID: { type: mongoose.Schema.Types.ObjectId, ref: 'LeaveType' },
        openingBalance: Number,
        taken: Number
    }],
    compOffBalance: { type: Number, min: 0, default: null },
    previousCompOffBalance: { type: Number, default: null },
    compOffReason: { type: String, default: '' },
    status: {
        type: String,
        enum: ['Pending', 'Approved', 'Rejected'],
        default: 'Pending'
    },
    workflowInstanceID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'WorkflowInstance'
    },
    appliedAt: { type: Date, default: null }
}, { timestamps: true });

LeaveBalanceAdjustmentRequestSchema.index({ employeeID: 1, status: 1 });

export const LeaveBalanceAdjustmentRequest = tenantModel('LeaveBalanceAdjustmentRequest', LeaveBalanceAdjustmentRequestSchema);
