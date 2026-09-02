import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";

const PermissionSchema = new mongoose.Schema({
    key: {
        type: String,
        required: true,
        unique: true,
        uppercase: true,
        trim: true
    },
    label: {
        type: String,
        required: true
    },
    module: {
        type: String,
        required: true, // e.g., 'Payroll', 'Attendance', 'Leaves', 'Employees'
    },
    description: {
        type: String,
        default: ''
    },
    // Dynamic Sidebar Configuration: Helps frontend build sidebar without hardcoding
    uiConfig: {
        path: { type: String, default: null }, // e.g. '/payroll/calculate'
        icon: { type: String, default: null }, // e.g. 'DollarSign'
        parentMenu: { type: String, default: null }, // e.g. 'Payroll'
        sortOrder: { type: Number, default: 0 },
        isVisibleInSidebar: { type: Boolean, default: true }
    },
    // Dependency Management: Keys of permissions required by this one
    // e.g., 'PAYROLL_LOCK' might require ['PAYROLL_VIEW', 'PAYROLL_REVISE']
    dependencies: [{
        type: String,
        uppercase: true
    }]
}, { timestamps: true });

export const Permission = tenantModel('Permission', PermissionSchema);
