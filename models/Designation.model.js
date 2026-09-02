import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { PUNCH_MODE_INHERIT_VALUES, PUNCH_MODE_INHERIT } from "../config/enums.js";
import { Schema } from 'mongoose'

const DesignationSchema = new Schema({
    name: { type: String, required: true, unique: false },
    description: { type: String, required: true },
    organizationID: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: false },
    employees: [{ type: mongoose.Schema.Types.ObjectId, ref: "Employee" }],
    // Short abbreviation used in employee code generation (e.g. "MGR", "ENG", "DIR")
    // If empty, the generator falls back to the first 3 chars of the designation name.
    code: { type: String, default: '' },
    // 2-level hierarchy: null = root/parent designation, set = sub-designation
    parentDesignation: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Designation",
        default: null,
        index: true
    },
    isSystemDefault: { type: Boolean, default: false },
    ot_enabled: { type: Boolean, default: false },
    // Photo requirement override — 'Inherit' defers to department/org config
    photoRequired: {
        type: String,
        enum: ['Inherit', 'Required', 'NotRequired'],
        default: 'Inherit'
    },
    // Punch-channel override — 'Inherit' defers to Department → org config.
    // Highest-priority level below the per-employee override, matching the
    // photoRequired and leavePlanID cascades above/below.
    punchMode: {
        type: String,
        enum: PUNCH_MODE_INHERIT_VALUES,
        default: PUNCH_MODE_INHERIT
    },
    // Default LeavePlan for employees in this designation. When set, overrides
    // assignment-rule resolution (admin shortcut for the common case of
    // "all employees in designation X get plan Y"). Falls through to Department
    // shortcut → assignment rules → org default plan if null.
    leavePlanID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "LeavePlan",
        default: null
    }
}, { timestamps: true })

export const Designation = tenantModel('Designation', DesignationSchema)


