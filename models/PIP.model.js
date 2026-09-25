import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose'

/**
 * PIP — Performance Improvement Plan.
 *
 * Closes roadmap gap #6. Before this, a Rejected appraisal just sat there: `rejectionReason`
 * is free text with no structured follow-up, so what happened next lived in a manager's
 * private document, ran differently for every employee, and left nothing to audit.
 *
 * The research (§2, SHRM/industry sources) is specific about what makes a PIP defensible:
 * jointly authored, SMART objectives, a fixed 30/60/90-day window, regular check-ins, and
 * consistent application org-wide. Each of those is a field here rather than a convention.
 *
 * NOT tied to an appraisal: `appraisalID` is optional. A PIP most often follows a review,
 * but a manager must be able to start one mid-year without waiting for a cycle — which is
 * exactly when it is most useful.
 *
 * Docs/APPRAISAL_MODULE_ROADMAP.md §5e.
 */
const PIPSchema = new Schema({

    // ─── Who ────────────────────────────────────────────────────────────────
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
    /** The manager running the plan. Defaults to the employee's reporting manager. */
    managerID:   { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', default: null },
    managerName: { type: String, default: "" },

    // ─── Optional links back to the review that prompted it ─────────────────
    appraisalID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Appraisal',
        default: null
    },
    appraisalCycleID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AppraisalCycle',
        default: null
    },

    // ─── The plan ───────────────────────────────────────────────────────────
    title:  { type: String, default: "", trim: true },
    reason: { type: String, default: "" },          // why the plan was opened

    startDate: { type: Date, required: true },
    endDate:   { type: Date, required: true },

    /**
     * SMART objectives. `successCriteria` is separate from `description` deliberately: a
     * plan whose objectives cannot be objectively judged met-or-not is the single most
     * common way a PIP becomes indefensible.
     */
    objectives: [{
        title:           { type: String, required: true },
        description:     { type: String, default: "" },
        successCriteria: { type: String, default: "" },
        targetDate:      { type: Date, default: null },
        status: {
            type: String,
            enum: ["Not-Started", "In-Progress", "Achieved", "Not-Achieved"],
            default: "Not-Started"
        },
        progress: { type: Number, default: 0, min: 0, max: 100 },
        remark:   { type: String, default: "" }
    }],

    /** Review conversations held during the plan — the evidence trail. */
    checkIns: [{
        date:       { type: Date, default: Date.now },
        notes:      { type: String, default: "" },
        byID:       { type: mongoose.Schema.Types.ObjectId, default: null },
        byName:     { type: String, default: "" },
        /** Manager's read at this point: is the plan on track? */
        onTrack:    { type: Boolean, default: null }
    }],

    // ─── Workflow ───────────────────────────────────────────────────────────
    /**
     * Draft     — being written, not yet visible to the employee as active
     * Active    — running; the employee sees it and check-ins are expected
     * Completed — the window closed and an outcome was recorded
     * Cancelled — withdrawn (wrong call, employee resigned, role changed)
     */
    status: {
        type: String,
        enum: ["Draft", "Active", "Completed", "Cancelled"],
        default: "Draft"
    },
    /** Recorded when the plan is closed. Empty until then. */
    outcome: {
        type: String,
        enum: ["Successful", "Extended", "Unsuccessful", ""],
        default: ""
    },
    outcomeRemark: { type: String, default: "" },
    closedAt:      { type: Date, default: null },
    closedBy:      { type: mongoose.Schema.Types.ObjectId, default: null },
    closedByName:  { type: String, default: "" },

    /**
     * The employee's acknowledgement that the plan was discussed with them.
     * Not an approval — they cannot refuse a PIP — but a jointly-authored plan the employee
     * never saw is the version that falls apart, so it is recorded explicitly.
     */
    employeeAcknowledged: { type: Boolean, default: false },
    acknowledgedAt:       { type: Date, default: null },
    employeeComment:      { type: String, default: "" },

    hrRemark: { type: String, default: "" },

    // ─── Audit ──────────────────────────────────────────────────────────────
    initiatedBy:     { type: mongoose.Schema.Types.ObjectId, default: null },
    initiatedByName: { type: String, default: "" },
    initiatedByRole: { type: String, default: "" },
    initiatedByModel: {
        type: String,
        enum: ['Employee', 'HumanResources'],
        default: 'Employee'
    }

}, { timestamps: true })

// ─── Indexes ──────────────────────────────────────────────────────────────────
PIPSchema.index({ organizationID: 1, status: 1, endDate: 1 })
PIPSchema.index({ employeeID: 1, status: 1 })
PIPSchema.index({ managerID: 1, status: 1 })
PIPSchema.index({ appraisalID: 1 })

export const PIP = tenantModel('PIP', PIPSchema)
