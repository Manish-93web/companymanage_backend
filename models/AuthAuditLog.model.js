import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";

const AuthAuditLogSchema = new mongoose.Schema({
    performedBy: {
        type: mongoose.Schema.Types.ObjectId,
        required: true,
        refPath: 'performedByModel'
    },
    performedByModel: {
        type: String,
        required: true,
        enum: ['Admin', 'HumanResources']
    },
    targetUser: {
        type: mongoose.Schema.Types.ObjectId,
        required: true,
        refPath: 'targetUserModel'
    },
    targetUserModel: {
        type: String,
        required: true,
        enum: ['Admin', 'HumanResources', 'Employee', 'Role']
    },
    action: {
        type: String,
        enum: ['ROLE_ASSIGNED', 'PERMISSION_OVERRIDE', 'ROLE_REMOVED', 'SYNC_TRIGGERED', 'INITIAL_ASSIGNMENT', 'ROLE_PERMISSIONS_UPDATED', 'ROLE_ORG_CLONED'],
        required: true
    },
    changes: {
        oldRoles: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Role' }],
        newRoles: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Role' }],
        customPermissions: [String],
        permissionsAdded: [String],
        permissionsRemoved: [String],
        roleName: String
    },
    ipAddress: String,
    userAgent: String
}, { timestamps: true });

AuthAuditLogSchema.index({ targetUser: 1, createdAt: -1 });

export const AuthAuditLog = tenantModel('AuthAuditLog', AuthAuditLogSchema);
