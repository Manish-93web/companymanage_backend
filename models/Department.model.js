import mongoose from 'mongoose'
import {
    PUNCH_MODE_INHERIT_VALUES,
    PUNCH_MODE_INHERIT,
    WORK_LOCATION_MODES,
    DEFAULT_WORK_LOCATION_MODE
} from "../config/enums.js";
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from "mongoose";

const DepartmentSchema = new Schema({
    name: {
        type: String,
        required: true
    },
    description: {
        type: String,
        required: true
    },
    employees: [
        {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Employee"
        }
    ],
    HumanResources: [
        {
            type: mongoose.Schema.Types.ObjectId,
            ref: "HumanResources"
        }
    ],
    notice: [
        {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Notice"
        }
    ],
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization"
    },
    // Short abbreviation used in employee code generation (e.g. "DEV", "HR", "FIN")
    // If empty, the generator falls back to the first 3 chars of the dept name.
    code: { type: String, default: '' },
    // 2-level hierarchy: null = root/parent dept, set = sub-department
    // Parent must belong to same organizationID OR be a system default
    parentDepartment: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Department",
        default: null,
        index: true
    },
    isSystemDefault: {
        type: Boolean,
        default: false
    },
        ot_enabled: {
            type: Boolean,
            default: false
        },
    attendanceMode: {
        type: String,
        enum: WORK_LOCATION_MODES,
        default: DEFAULT_WORK_LOCATION_MODE,
        comment: "WHERE work happens — Office/Field/Flexible. Orthogonal to punchMode below."
    },
    // HOW employees in this department punch. 'Inherit' defers to the org default.
    // "Biometric" hides the app/web Check-In button AND 403s the check-in endpoint —
    // e.g. a Sales department that must punch at the physical device.
    // Designation.punchMode overrides this; Employee.punchModeOverride overrides both.
    punchMode: {
        type: String,
        enum: PUNCH_MODE_INHERIT_VALUES,
        default: PUNCH_MODE_INHERIT
    },
    // Photo requirement override — 'Inherit' defers to org config
    photoRequired: {
        type: String,
        enum: ['Inherit', 'Required', 'NotRequired'],
        default: 'Inherit'
    },
    // Default LeavePlan for employees in this department. Falls through to
    // assignment rules → org default plan if null. Designation.leavePlanID
    // takes precedence over this when both are set.
    leavePlanID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "LeavePlan",
        default: null
    },
    // Budgeted/sanctioned strength for this department. null = not set (the common case
    // today) — distinct from 0, which means "budgeted for zero". Feeds the Executive
    // Insights Workforce tab's Vacancy Count (sanctionedHeadcount - actual headcount).
    sanctionedHeadcount: {
        type: Number,
        default: null,
        min: 0
    }
}, { timestamps: true });

export const Department = tenantModel("Department", DepartmentSchema)