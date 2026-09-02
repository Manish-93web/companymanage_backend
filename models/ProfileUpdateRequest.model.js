import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";

const ChangeEntrySchema = new mongoose.Schema({
    oldValue: { type: mongoose.Schema.Types.Mixed },
    newValue: { type: mongoose.Schema.Types.Mixed },
}, { _id: false });

const ProfileUpdateRequestSchema = new mongoose.Schema({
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
    changes: {
        type: Map,
        of: ChangeEntrySchema,
        required: true
    },
    reason: {
        type: String,
        default: '',
        trim: true
    },
    status: {
        type: String,
        enum: ['Pending', 'Approved', 'Rejected'],
        default: 'Pending',
        index: true
    },
    approvalTarget: {
        type: String,
        enum: ['Manager', 'HR'],
        required: true
    },
    assignedApproverID: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: 'assignedApproverType',
        default: null
    },
    assignedApproverType: {
        type: String,
        enum: ['Employee', 'HumanResources', 'Admin'],
        default: null
    },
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
    approvedAt: {
        type: Date,
        default: null
    },
    remark: {
        type: String,
        default: '',
        trim: true
    }
}, { timestamps: true });

ProfileUpdateRequestSchema.index({ employeeID: 1, status: 1 });
ProfileUpdateRequestSchema.index({ assignedApproverID: 1, status: 1 });

export const ProfileUpdateRequest = tenantModel('ProfileUpdateRequest', ProfileUpdateRequestSchema);
