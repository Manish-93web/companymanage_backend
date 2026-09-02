import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";
const { Schema } = mongoose;

const ShiftSwapRequestSchema = new Schema({
    requestedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Employee',
        required: true,
    },
    swapWithEmployee: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Employee',
        required: true,
    },
    swapDate: {
        type: Date,
        required: true,
    },
    // The shift requestedBy is scheduled for on swapDate (stored for display — may be null if no explicit schedule)
    requestedByShiftID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Shift',
        default: null,
    },
    // The shift swapWithEmployee is scheduled for on swapDate
    swapWithShiftID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Shift',
        default: null,
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true,
    },
    requesterReason: {
        type: String,
        default: '',
    },
    // Stage 1: peer (swapWithEmployee) approves or rejects
    peerStatus: {
        type: String,
        enum: ['Pending', 'Approved', 'Rejected'],
        default: 'Pending',
    },
    peerRemark: { type: String, default: '' },
    peerRespondedAt: { type: Date, default: null },

    // Stage 2: HR / Admin final approval
    status: {
        type: String,
        enum: ['Pending', 'PeerApproved', 'Approved', 'Rejected'],
        default: 'Pending',
    },
    approvedBy: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: 'approvedByType',
        default: null,
    },
    approvedByType: {
        type: String,
        enum: ['Admin', 'HumanResources', 'Employee'],
        default: null,
    },
    approverRemark: { type: String, default: '' },
    approvedAt: { type: Date, default: null },
}, { timestamps: true });

// Compound index: one active swap request per pair per date
ShiftSwapRequestSchema.index({ requestedBy: 1, swapDate: 1, status: 1 });
ShiftSwapRequestSchema.index({ organizationID: 1, status: 1 });
ShiftSwapRequestSchema.index({ swapWithEmployee: 1, peerStatus: 1 });

export const ShiftSwapRequest = tenantModel('ShiftSwapRequest', ShiftSwapRequestSchema);
