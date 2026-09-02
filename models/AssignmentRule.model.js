import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";

const AssignmentRuleSchema = new mongoose.Schema({
    name: {
        type: String,
        required: true,
        trim: true
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true
    },
    // The "Target" role to assign
    targetRoleID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Role',
        required: true
    },
    // The scope organization hierarchy to apply to the target
    scopeOrganizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true
    },
    // The criteria (AND logic)
    criteria: {
        departmentIDs: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Department' }],
        designationIDs: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Designation' }],
        jobGrades: [String],
        employeeStatus: { type: String, enum: ['Active', 'Probation', 'Notice Period'], default: 'Active' },
        employmentType: { type: String, enum: ['Permanent', 'Contract', 'Intern'] }
    },
    priority: {
        type: Number,
        default: 0,
        comment: "Higher priority rules are applied first"
    },
    isActive: {
        type: Boolean,
        default: true
    }
}, { timestamps: true });

AssignmentRuleSchema.index({ organizationID: 1, isActive: 1 });

export const AssignmentRule = tenantModel('AssignmentRule', AssignmentRuleSchema);
