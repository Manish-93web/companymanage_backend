import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";

const RoleSchema = new mongoose.Schema({
    name: {
        type: String,
        required: true,
        trim: true
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        default: null // null means global role available across all branches
    },
    description: {
        type: String,
        default: ''
    },
    // We store the Permission KEYS here (e.g. ['SALARY_VIEW', 'SALARY_LOCK'])
    // This makes it easy to check without deep population every time.
    permissions: [{
        type: String,
        uppercase: true
    }],
    parentRole: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Role',
        default: null,
        comment: "Inherit permissions from this role (Inheritance)"
    },
    // Data Privacy: Fields that should be hidden from users with this role
    // e.g., ['panNumber', 'bankDetails', 'currentAddress']
    maskedFields: [{
        type: String,
        lowercase: true,
        trim: true
    }],
    isSystemRole: {
        type: Boolean,
        default: false,
        comment: "If true, this role cannot be deleted (e.g. Super Admin)"
    },
    isActive: {
        type: Boolean,
        default: true
    }
}, { timestamps: true });

// Ensure unique role names per organization
RoleSchema.index({ name: 1, organizationID: 1 }, { unique: true });

export const Role = tenantModel('Role', RoleSchema);
