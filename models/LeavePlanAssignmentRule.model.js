import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose'

// LeavePlanAssignmentRule — declarative rules that map an employee to a LeavePlan.
//
// Each rule has an array of conditions; ALL conditions must match for the rule
// to assign its plan (AND semantics). Multiple rules can target the same plan;
// the first matching rule (lowest priority value) wins per employee.
//
// `field` is a dotted path on the Employee document (e.g. "designation",
// "jobGrade", "department", "employmentType"). The resolver reads this path
// dynamically — no hardcoded field list. Frontend populates the field dropdown
// by introspecting the Employee schema.
//
// `operator` is a Lookup code from the `leave.assignment.operator` domain.
// Default operators ship as system seeds: equals, notEquals, in, notIn, exists.
// Admins or future devs can add new operators without code change.

const ConditionSchema = new Schema({
    field: { type: String, required: true, trim: true },
    operator: { type: String, required: true, trim: true },
    value: { type: mongoose.Schema.Types.Mixed }
}, { _id: false })

const LeavePlanAssignmentRuleSchema = new Schema({
    planID: { type: mongoose.Schema.Types.ObjectId, ref: "LeavePlan", required: true, index: true },
    organizationID: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true, index: true },
    name: { type: String, default: "" },
    priority: { type: Number, default: 100 },
    isActive: { type: Boolean, default: true },
    conditions: { type: [ConditionSchema], default: [] },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "HumanResources", default: null },
    createdByType: { type: String, enum: ["Admin", "HumanResources"], default: "HumanResources" },
    createdByName: { type: String, default: "" },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "HumanResources", default: null },
    updatedByType: { type: String, enum: ["Admin", "HumanResources"], default: "HumanResources" },
    updatedByName: { type: String, default: "" }
}, { timestamps: true })

LeavePlanAssignmentRuleSchema.index({ organizationID: 1, priority: 1 })
LeavePlanAssignmentRuleSchema.index({ organizationID: 1, isActive: 1 })

export const LeavePlanAssignmentRule = tenantModel("LeavePlanAssignmentRule", LeavePlanAssignmentRuleSchema)
