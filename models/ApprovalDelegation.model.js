import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";

const ApprovalDelegationSchema = new mongoose.Schema({
    delegatorID: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
    delegateeID: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
    delegationTypes: [{
        type: String,
        enum: ['LEAVE', 'ATTENDANCE', 'WFH', 'EXPENSE', 'ALL']
    }],
    startDate: { type: Date, required: true },
    endDate: { type: Date, required: true },
    reason: { type: String, default: '' },
    isActive: { type: Boolean, default: true },
    organizationID: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization' }
}, { timestamps: true });

ApprovalDelegationSchema.index({ delegatorID: 1, isActive: 1 });
ApprovalDelegationSchema.index({ delegateeID: 1, isActive: 1 });

export const ApprovalDelegation = tenantModel('ApprovalDelegation', ApprovalDelegationSchema);
