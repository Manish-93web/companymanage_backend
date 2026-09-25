import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose'

/**
 * AppraisalTemplate — defines the KPI criteria, rating scale, and increment rules.
 * Reusable across multiple appraisal cycles.
 * Criteria are snapshotted into each Appraisal at cycle activation time
 * (same pattern as SalaryCalculation.salarySetsBreakdown).
 */
const AppraisalTemplateSchema = new Schema({
    name: {
        type: String,
        required: true,
        trim: true
    },
    description: {
        type: String,
        default: ""
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true
    },
    // Rating scale configuration (e.g. 1–5 or 1–10)
    ratingScale: {
        min: { type: Number, default: 1 },
        max: { type: Number, default: 5 },
        // Optional label per score value e.g. [{value:5, label:"Outstanding"}]
        labels: [{
            value: { type: Number },
            label: { type: String }
        }]
    },
    /**
     * KPI criteria — weightage must sum to 100.
     * These are copied (snapshotted) into each Appraisal.kpiScores when cycle is activated.
     */
    criteria: [{
        name: { type: String, required: true, trim: true },
        description: { type: String, default: "" },
        weightage: { type: Number, required: true, min: 1, max: 100 },   // % weight for final score
        maxScore: { type: Number, required: true }                         // max score for this KPI
    }],
    /**
     * How much of the final rating score comes from the employee's own GOALS
     * (Goal model) rather than the template criteria above.
     *
     * 0 (the default) means goals never touch the score — every existing template and
     * every in-flight cycle behaves exactly as it did before Phase B, with no migration.
     * Above 0:  final = criteria × (100 − goalWeightage)%  +  goals × goalWeightage%.
     * See Docs/APPRAISAL_MODULE_ROADMAP.md §5b.
     */
    goalWeightage: {
        type: Number,
        default: 0,
        min: 0,
        max: 100
    },
    /**
     * 360° / peer review configuration (roadmap gap #3, §5c).
     *
     * `enabled` and `weightage` are deliberately SEPARATE switches: collecting peer input
     * purely qualitatively — visible on the review, not folded into the number — is a
     * common and legitimate way to run 360°, and the most common way to start. Turning
     * `enabled` on with `weightage` 0 does exactly that.
     *
     * `anonymous` hides the reviewer's identity from the SUBJECT and their MANAGER.
     * HR/Admin always see it: they need identity to spot collusion or abuse, and they are
     * the process owner. Contrast ContinuousFeedback's `Private`, which hides from HR too —
     * that protects the author's own notes, this protects the reviewer from the reviewee.
     */
    peerReview: {
        enabled:   { type: Boolean, default: false },
        anonymous: { type: Boolean, default: true },
        weightage: { type: Number, default: 0, min: 0, max: 100 }
    },
    /**
     * Optional separate question set for peer reviewers. Empty (the default) means peers
     * rate the same `criteria` above.
     *
     * Worth setting in practice: a peer usually cannot judge "Revenue target achieved" but
     * can judge "Collaboration" — asking them the manager's questions produces noise.
     * Same shape as `criteria`, and snapshotted per reviewer at nomination time.
     */
    peerCriteria: [{
        name: { type: String, required: true, trim: true },
        description: { type: String, default: "" },
        weightage: { type: Number, required: true, min: 1, max: 100 },
        maxScore: { type: Number, required: true }
    }],
    /**
     * Enables the manager's "potential" rating (1–5) on their review, which is the second
     * axis of the 9-box grid (roadmap gap #5, §5d). Off by default so orgs that don't run
     * 9-box never see an unexplained extra field in the review dialog.
     *
     * Potential does NOT affect the rating score — it is a separate axis by definition;
     * folding it into performance would collapse the grid back to one dimension.
     */
    potentialRatingEnabled: {
        type: Boolean,
        default: false
    },
    /**
     * Increment rules — maps final weighted score (0–100) to grade + increment.
     * Evaluated after HR approves.
     */
    incrementRules: [{
        minScore: { type: Number, required: true },
        maxScore: { type: Number, required: true },
        grade: { type: String, required: true, trim: true },               // e.g. "A+", "A", "B", "C"
        incrementType: {
            type: String,
            enum: ["Percentage", "Flat", "None"],
            default: "Percentage"
        },
        incrementValue: { type: Number, default: 0 },                      // % or flat monthly amount
        // ── One-time performance bonus (optional, separate from recurring increment) ──
        bonusType: {
            type: String,
            enum: ["Percentage", "Flat", "None"],
            default: "None"
        },
        bonusValue: { type: Number, default: 0 }                           // % of basicpay or flat lump sum
    }],
    isActive: {
        type: Boolean,
        default: true
    },
    // Who created / last modified — for audit / reports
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

// Indexes for reporting
AppraisalTemplateSchema.index({ organizationID: 1, isActive: 1 })
AppraisalTemplateSchema.index({ organizationID: 1, name: 1 }, { unique: true })

export const AppraisalTemplate = tenantModel('AppraisalTemplate', AppraisalTemplateSchema)
