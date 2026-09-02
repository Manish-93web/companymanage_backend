import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose'

// Leave Plan — admin-defined bundle of leave types that gets assigned to employees.
// Plans replace the old "all active leave types apply to everyone" implicit rule.
// Per-plan overrides allow admins to tweak a leave type's behavior for one cohort
// (e.g. trainees get only 6 CL/year while standard plan has 12) without forking
// the underlying LeaveType document.
//
// An empty `leaveTypes` array means "this cohort gets no leaves" — used for the
// "Not Allowed" pattern from the source Excel data.

const PerPlanOverrideSchema = new Schema({
    leaveTypeID: { type: mongoose.Schema.Types.ObjectId, ref: "LeaveType", required: true },
    maxDaysOverride: { type: Number, default: null },
    eligibilityRuleOverride: { type: mongoose.Schema.Types.Mixed, default: null },
    carryForwardOverride: { type: Boolean, default: null },
    maxCarryForwardOverride: { type: Number, default: null },
    isActiveOverride: { type: Boolean, default: null }
}, { _id: false })

const LeavePlanSchema = new Schema({
    name: { type: String, required: true, trim: true },
    description: { type: String, default: "" },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true,
        index: true
    },
    leaveTypes: { type: [PerPlanOverrideSchema], default: [] },
    isDefault: { type: Boolean, default: false },
    isActive: { type: Boolean, default: true },
    // Cross-role audit — refs only resolve for HR; Admin tracked via *ByName/Type fallback
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "HumanResources", default: null },
    createdByType: { type: String, enum: ["Admin", "HumanResources"], default: "HumanResources" },
    createdByName: { type: String, default: "" },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "HumanResources", default: null },
    updatedByType: { type: String, enum: ["Admin", "HumanResources"], default: "HumanResources" },
    updatedByName: { type: String, default: "" }
}, { timestamps: true })

LeavePlanSchema.index({ organizationID: 1, name: 1 }, { unique: true })
LeavePlanSchema.index({ organizationID: 1, isDefault: 1 })

export const LeavePlan = tenantModel("LeavePlan", LeavePlanSchema)
