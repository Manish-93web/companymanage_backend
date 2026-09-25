import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose'

/**
 * PeerReview — one nominated reviewer's 360° input on one appraisal.
 *
 * WHY a separate collection rather than an array on Appraisal (roadmap gap #3):
 *   - a reviewer has their own lifecycle (Invited → Submitted | Declined) that is
 *     independent of the appraisal's Self → Manager → HR chain and must never block it;
 *   - anonymity is enforced by stripping fields on read, which is far safer to reason
 *     about on a document the caller queries directly than on a subdocument that rides
 *     along with every appraisal fetch in the module;
 *   - reviewers are added and removed while the cycle runs, and Appraisal is already a
 *     large document snapshotting three other arrays.
 *
 * The AGGREGATE of these rows is snapshotted back onto `Appraisal.peerScores[]` (same
 * field shape as kpiScores, so computeWeightedScore works on it unchanged) every time a
 * review is submitted, declined or deleted — see recomputePeerAggregate() in
 * PeerReview.controller.js. That keeps the appraisal screens on one read.
 *
 * Docs/APPRAISAL_MODULE_ROADMAP.md §5c.
 */
const PeerReviewSchema = new Schema({

    // ─── Links ──────────────────────────────────────────────────────────────
    appraisalID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Appraisal',
        required: true
    },
    employeeID: {                                   // the subject being reviewed
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Employee',
        required: true
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true
    },
    appraisalCycleID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AppraisalCycle',
        required: true
    },

    // ─── The reviewer ───────────────────────────────────────────────────────
    /**
     * Always an Employee — HR does not write 360° input, they run the process.
     * May belong to a DIFFERENT organization than the subject: cross-company peer
     * review is legitimate in a group, exactly as cross-org reporting is
     * (Docs/CROSS_ORG_MANAGERS.md). Never filter reviewers by the subject's org.
     */
    reviewerID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Employee',
        required: true
    },
    reviewerName: { type: String, default: "" },
    reviewerType: {
        type: String,
        enum: ["Peer", "Subordinate", "Skip-Level", "Other"],
        default: "Peer"
    },

    // ─── Nomination audit ───────────────────────────────────────────────────
    nominatedBy:      { type: mongoose.Schema.Types.ObjectId, default: null },
    nominatedByName:  { type: String, default: "" },
    nominatedByRole:  { type: String, default: "" },
    nominatedByModel: {
        type: String,
        enum: ['Employee', 'HumanResources'],
        default: 'Employee'
    },
    nominatedAt: { type: Date, default: Date.now },

    status: {
        type: String,
        enum: ["Invited", "Submitted", "Declined"],
        default: "Invited"
    },

    // ─── The review itself ──────────────────────────────────────────────────
    /**
     * Snapshotted at NOMINATION time from AppraisalTemplate.peerCriteria (falling back to
     * `criteria` when the template defines no separate peer question set). Frozen per
     * reviewer so a template edited mid-cycle cannot change the questions under someone
     * who has already started answering them.
     */
    scores: [{
        criteriaName: { type: String, required: true },
        description:  { type: String, default: "" },
        weightage:    { type: Number, required: true },
        maxScore:     { type: Number, required: true },
        score:        { type: Number, default: null },
        remark:       { type: String, default: "" }
    }],
    ratingScore:   { type: Number, default: null },   // weighted 0–100 across `scores`
    strengths:     { type: String, default: "" },
    improvements:  { type: String, default: "" },
    overallRemark: { type: String, default: "" },

    declineReason: { type: String, default: "" },
    submittedAt:   { type: Date, default: null },
    declinedAt:    { type: Date, default: null }

}, { timestamps: true })

// ─── Indexes ──────────────────────────────────────────────────────────────────
// One review per reviewer per appraisal — the nomination endpoint relies on this to make
// a double-nomination a clean 409 rather than a silent duplicate.
PeerReviewSchema.index({ appraisalID: 1, reviewerID: 1 }, { unique: true })
PeerReviewSchema.index({ reviewerID: 1, status: 1 })
PeerReviewSchema.index({ organizationID: 1, appraisalCycleID: 1, status: 1 })
PeerReviewSchema.index({ employeeID: 1, appraisalCycleID: 1 })

export const PeerReview = tenantModel('PeerReview', PeerReviewSchema)
