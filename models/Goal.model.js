import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose'

/**
 * Goal — one per-employee goal / OKR.
 *
 * Deliberately a SEPARATE collection from Appraisal, not an extension of
 * `Appraisal.kpiScores`. `kpiScores` is a frozen snapshot of the TEMPLATE's criteria —
 * identical for every employee under that template — and it only exists once a cycle is
 * activated. A goal has to outlive that: it is created per-employee, tracked with
 * progress check-ins across the whole period, can cascade from a parent goal, and is the
 * thing continuous feedback / 1:1s reference ("progress against what").
 *
 * A goal is scored into the appraisal by SNAPSHOTTING it into `Appraisal.goalScores[]`
 * at self-assessment time (not at cycle activation — goals are commonly written after
 * the cycle opens). The snapshot uses the same field shape as `kpiScores` so the
 * existing `computeWeightedScore()` works on it unchanged.
 */
const GoalSchema = new Schema({

    // ─── Core References ────────────────────────────────────────────────────
    employeeID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Employee',
        required: true
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true
    },
    /**
     * Which appraisal cycle this goal is scored under. Optional: a goal may be
     * standalone / continuous and never roll into a formal review.
     */
    appraisalCycleID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AppraisalCycle',
        default: null
    },
    /**
     * Cascading — the parent (company/team/manager) goal this one rolls up into.
     * Self-referential; a null parent is a top-level goal.
     */
    parentGoalID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Goal',
        default: null
    },

    // ─── Definition ─────────────────────────────────────────────────────────
    title:       { type: String, required: true, trim: true },
    description: { type: String, default: "" },
    category: {
        type: String,
        enum: ["Individual", "Team", "Organizational", "Development"],
        default: "Individual"
    },
    /**
     * Relative weight of this goal within the employee's goal set for the cycle.
     * Deliberately NOT validated to sum to 100 across goals: goals get added and
     * dropped mid-cycle, and a hard sum rule would block that. Scoring normalizes by
     * the total weight actually present (same as `computeWeightedScore` already does
     * for KPI criteria).
     */
    weightage: { type: Number, default: 10, min: 0, max: 100 },

    // ─── Measurement ────────────────────────────────────────────────────────
    measurementType: {
        type: String,
        enum: ["Percentage", "Number", "Currency", "Milestone"],
        default: "Percentage"
    },
    targetValue:  { type: Number, default: 0 },
    currentValue: { type: Number, default: 0 },
    unit:         { type: String, default: "" },        // e.g. "leads", "%", "₹"
    progress:     { type: Number, default: 0, min: 0, max: 100 },   // 0–100, always the scoring input

    startDate: { type: Date, default: null },
    dueDate:   { type: Date, default: null },

    status: {
        type: String,
        enum: ["Not-Started", "In-Progress", "Completed", "Cancelled"],
        default: "Not-Started"
    },

    // ─── Review Scoring ─────────────────────────────────────────────────────
    /**
     * Manager's rating of the goal, on the same 0..maxScore scale the template's KPI
     * criteria use, so the two can be combined into one weighted final score.
     */
    maxScore:      { type: Number, default: 5 },
    selfScore:     { type: Number, default: null },
    selfRemark:    { type: String, default: "" },
    managerScore:  { type: Number, default: null },
    managerRemark: { type: String, default: "" },

    // ─── Progress Check-ins ─────────────────────────────────────────────────
    /**
     * The numeric progress log. Narrative conversation about a goal lives in
     * ContinuousFeedback (which carries an optional goalID) — kept separate because
     * one is a number trail for charting, the other is a discussion thread.
     */
    checkIns: [{
        date:         { type: Date, default: Date.now },
        progress:     { type: Number, default: 0 },
        currentValue: { type: Number, default: 0 },
        note:         { type: String, default: "" },
        byID:         { type: mongoose.Schema.Types.ObjectId, default: null },
        byName:       { type: String, default: "" },
        byRole:       { type: String, default: "" }
    }],

    // ─── Audit ──────────────────────────────────────────────────────────────
    createdBy: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: 'createdByModel'
    },
    createdByModel: {
        type: String,
        enum: ['Employee', 'HumanResources'],
        default: 'Employee'
    },
    createdByName: { type: String, default: "" },
    createdByRole: { type: String, default: "" }

}, { timestamps: true })

// ─── Indexes ──────────────────────────────────────────────────────────────────
GoalSchema.index({ organizationID: 1, employeeID: 1, status: 1 })
GoalSchema.index({ organizationID: 1, appraisalCycleID: 1 })
GoalSchema.index({ employeeID: 1, appraisalCycleID: 1 })
GoalSchema.index({ parentGoalID: 1 })
GoalSchema.index({ organizationID: 1, dueDate: 1 })

export const Goal = tenantModel('Goal', GoalSchema)
