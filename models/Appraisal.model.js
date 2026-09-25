import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose'

/**
 * Appraisal — one record per employee per appraisal cycle.
 * Created in bulk when AppraisalCycle is activated.
 *
 * Key design principle: snapshot everything at creation time
 * (employee details, salary, KPI criteria) so historical reports
 * remain accurate even if master data changes later.
 */
const AppraisalSchema = new Schema({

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
    appraisalCycleID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AppraisalCycle',
        required: true
    },
    templateID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AppraisalTemplate',
        required: true
    },

    // ─── Employee Snapshot (for reports — stable even after employee data changes) ──
    employeeSnapshot: {
        empCode:              { type: String, default: "" },
        firstname:            { type: String, default: "" },
        lastname:             { type: String, default: "" },
        departmentID:         { type: mongoose.Schema.Types.ObjectId, ref: 'Department', default: null },
        departmentName:       { type: String, default: "" },
        departmentPath:       { type: String, default: "" },
        designationID:        { type: mongoose.Schema.Types.ObjectId, ref: 'Designation', default: null },
        designationName:      { type: String, default: "" },
        designationPath:      { type: String, default: "" },
        jobGradeID:           { type: mongoose.Schema.Types.ObjectId, ref: 'JobGrade', default: null },
        jobGradeName:         { type: String, default: "" },
        joiningDate:          { type: Date, default: null },
        reportingManagerID:   { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', default: null },
        reportingManagerName: { type: String, default: "" },
        gender:               { type: String, default: "" }
    },

    // ─── Salary Snapshot (before increment — for increment impact reports) ──
    salarySnapshot: {
        basicpay:     { type: Number, default: 0 },
        netpay:       { type: Number, default: 0 },
        grossSalary:  { type: Number, default: 0 }
    },

    // ─── KPI Scores ─────────────────────────────────────────────────────────
    /**
     * Snapshotted from AppraisalTemplate.criteria at cycle activation.
     * Employee fills selfScore + selfRemark.
     * Manager fills managerScore + managerRemark.
     * Final weighted score is computed on approval.
     */
    kpiScores: [{
        criteriaName:   { type: String, required: true },
        description:    { type: String, default: "" },
        weightage:      { type: Number, required: true },   // % weight
        maxScore:       { type: Number, required: true },
        selfScore:      { type: Number, default: null },    // filled by employee
        selfRemark:     { type: String, default: "" },
        managerScore:   { type: Number, default: null },    // filled by manager
        managerRemark:  { type: String, default: "" },
        hrAdjustedScore:{ type: Number, default: null }     // optional HR override per KPI
    }],

    // ─── Goal Scores ────────────────────────────────────────────────────────
    /**
     * Snapshot of the employee's own goals (Goal model) at self-assessment time.
     *
     * NOT snapshotted at cycle activation like kpiScores: goals are commonly written
     * after the cycle opens, so freezing them at activation would capture an empty list.
     * Field shape deliberately mirrors kpiScores so computeWeightedScore() works on it
     * unchanged.
     *
     * Empty on every appraisal whose template has goalWeightage 0 — i.e. all pre-Phase-B
     * data and every template that hasn't opted in.
     */
    goalScores: [{
        goalID:         { type: mongoose.Schema.Types.ObjectId, ref: 'Goal', default: null },
        criteriaName:   { type: String, required: true },   // goal title at snapshot time
        description:    { type: String, default: "" },
        weightage:      { type: Number, required: true },
        maxScore:       { type: Number, required: true },
        progress:       { type: Number, default: 0 },       // goal progress % at snapshot time
        selfScore:      { type: Number, default: null },
        selfRemark:     { type: String, default: "" },
        managerScore:   { type: Number, default: null },
        managerRemark:  { type: String, default: "" },
        hrAdjustedScore:{ type: Number, default: null }
    }],
    /**
     * Snapshot of AppraisalTemplate.goalWeightage at cycle activation, so a template
     * edited mid-cycle can never retroactively change how an in-flight appraisal scores.
     */
    goalWeightage: { type: Number, default: 0, min: 0, max: 100 },

    // ─── Peer / 360° Scores ─────────────────────────────────────────────────
    /**
     * AGGREGATE of every Submitted PeerReview row for this appraisal, recomputed by
     * recomputePeerAggregate() whenever one is submitted, declined or deleted.
     *
     * Field shape mirrors kpiScores so computeWeightedScore() works on it unchanged —
     * `peerScore` is the mean of the submitted reviewers' scores for that criterion, NOT
     * any one reviewer's. Individual reviewer rows live in the PeerReview collection;
     * this array exists so the appraisal screens need one read, and so the score survives
     * as a frozen record of what the blend was computed from.
     *
     * Empty on every appraisal whose template has peerReview.enabled false — i.e. all
     * pre-§5c data and every template that hasn't opted in.
     */
    peerScores: [{
        criteriaName:    { type: String, required: true },
        description:     { type: String, default: "" },
        weightage:       { type: Number, required: true },
        maxScore:        { type: Number, required: true },
        peerScore:       { type: Number, default: null },   // mean across submitted reviewers
        reviewCount:     { type: Number, default: 0 },      // how many reviewers scored this row
        hrAdjustedScore: { type: Number, default: null }
    }],
    /** Weighted 0–100 across peerScores — the "peer half" of the final blend. */
    peerRatingScore: { type: Number, default: null },
    /**
     * Snapshot of AppraisalTemplate.peerReview at cycle activation, so a template edited
     * mid-cycle can never retroactively change how an in-flight appraisal scores or who
     * can see reviewer names on it. Named *Config to keep it clearly distinct from the
     * managerReview / hrReview blocks below, which hold review CONTENT.
     */
    peerReviewConfig: {
        enabled:   { type: Boolean, default: false },
        anonymous: { type: Boolean, default: true },
        weightage: { type: Number, default: 0, min: 0, max: 100 }
    },

    // ─── Self Assessment ─────────────────────────────────────────────────────
    selfAssessment: {
        overallRemark:  { type: String, default: "" },
        achievements:   { type: String, default: "" },      // what did employee achieve
        challenges:     { type: String, default: "" },      // what were the challenges
        goals:          { type: String, default: "" },      // goals for next period
        submittedAt:    { type: Date, default: null }
    },

    // ─── Manager Review ──────────────────────────────────────────────────────
    managerReview: {
        reviewerID:     { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', default: null },
        reviewerName:   { type: String, default: "" },
        overallRemark:  { type: String, default: "" },
        strengths:      { type: String, default: "" },
        improvements:   { type: String, default: "" },
        /**
         * The manager's recommendation.
         *
         * The first four are what the review dialog has always actually sent; the enum
         * listed only the last three, so every real submission has been storing an
         * out-of-enum value since the screen was built. It never surfaced because
         * HandleSubmitManagerReview uses a plain findByIdAndUpdate, and Mongoose skips
         * validators on update unless asked — the first `runValidators: true` or `.save()`
         * anywhere near this path would have started rejecting every manager review.
         *
         * Widened rather than swapped: the old values are kept so any legacy row that does
         * hold one stays valid. "PIP" is the trigger the Performance Improvement Plan
         * module keys off (§5e).
         */
        recommendation: {
            type: String,
            enum: ["Increment", "No Increment", "Promotion", "PIP", "Approve", "Reject", "Hold", ""],
            default: ""
        },
        reviewedAt:     { type: Date, default: null }
    },

    // ─── HR / Admin Final Review ─────────────────────────────────────────────
    hrReview: {
        reviewedBy:     { type: mongoose.Schema.Types.ObjectId, default: null },
        reviewedByName: { type: String, default: "" },
        reviewedByRole: { type: String, default: "" },
        remark:         { type: String, default: "" },
        reviewedAt:     { type: Date, default: null }
    },

    // ─── Computed Scores (0–100 weighted) ────────────────────────────────────
    selfRatingScore:    { type: Number, default: null },     // weighted avg of selfScores
    managerRatingScore: { type: Number, default: null },     // weighted avg of managerScores
    finalRatingScore:   { type: Number, default: null },     // HR-confirmed final score (0–100)
    finalGrade:         { type: String, default: "" },       // "A+", "A", "B", "C", "D"

    // ─── Potential Rating — the 9-box grid's second axis ─────────────────────
    /**
     * Deliberately a FIXED 1–5 scale, unlike the template-configurable KPI ratingScale.
     * The 9-box grid needs exactly three potential bands (1–2 Low, 3 Medium, 4–5 High);
     * a per-template scale would make the grid mean something different in every org and
     * make cross-org portfolio views meaningless.
     *
     * Potential never touches finalRatingScore — performance and potential are orthogonal
     * axes by definition, and blending them collapses the grid back into one dimension.
     *
     * `hrPotentialRating` is HR's calibration override, mirroring how originalGrade /
     * finalGrade already work for the performance axis. Effective potential is
     * `hrPotentialRating ?? potentialRating`.
     */
    potentialRating:        { type: Number, default: null, min: 1, max: 5 },   // set by the manager
    potentialRemark:        { type: String, default: "" },
    hrPotentialRating:      { type: Number, default: null, min: 1, max: 5 },   // HR calibration override
    /** Snapshot of AppraisalTemplate.potentialRatingEnabled at cycle activation. */
    potentialRatingEnabled: { type: Boolean, default: false },

    // ─── Increment Details ────────────────────────────────────────────────────
    incrementType:   {
        type: String,
        enum: ["Percentage", "Flat", "None", ""],
        default: ""
    },
    incrementValue:  { type: Number, default: 0 },           // % or flat rupee value from rule
    incrementAmount: { type: Number, default: 0 },           // actual rupee increase
    newBasicPay:     { type: Number, default: 0 },           // basicpay after increment
    newNetPay:       { type: Number, default: 0 },           // netpay after increment

    // ─── Salary Revision Status ───────────────────────────────────────────────
    salaryRevised:   { type: Boolean, default: false },      // has Salary model been updated?
    salaryRevisedAt: { type: Date, default: null },
    effectiveFrom:   { type: Date, default: null },          // copied from AppraisalCycle

    // ─── Workflow Status ──────────────────────────────────────────────────────
    /**
     * Status flow:
     * Draft → Self-Pending → Manager-Pending → HR-Pending → Approved | Rejected
     *
     * Draft:          created, employee hasn't started
     * Self-Pending:   cycle is Active, employee needs to submit self-assessment
     * Manager-Pending: self-assessment submitted, manager needs to review
     * HR-Pending:     manager reviewed, HR/Admin needs to approve
     * Approved:       HR approved, increment applied to salary
     * Rejected:       HR rejected (can be sent back to any stage)
     */
    status: {
        type: String,
        enum: ["Draft", "Self-Pending", "Manager-Pending", "HR-Pending", "Approved", "Rejected"],
        default: "Draft"
    },
    rejectionReason:  { type: String, default: "" },
    rejectedBy:       { type: mongoose.Schema.Types.ObjectId, default: null },
    rejectedByName:   { type: String, default: "" },
    rejectedAt:       { type: Date, default: null },

    // ─── Approval Audit ───────────────────────────────────────────────────────
    approvedAt:       { type: Date, default: null },
    approvedBy:       { type: mongoose.Schema.Types.ObjectId, default: null },
    approvedByName:   { type: String, default: "" },
    approvedByRole:   { type: String, default: "" },

    // ─── Timeline (for overdue reports) ──────────────────────────────────────
    selfSubmittedAt:      { type: Date, default: null },
    managerReviewedAt:    { type: Date, default: null },
    hrReviewedAt:         { type: Date, default: null },

    // ─── Bonus Payout ────────────────────────────────────────────────────────
    /**
     * One-time performance bonus — separate from recurring salary increment.
     * Paid via Incentive model in a chosen month/year.
     * bonusType: "Percentage" (of basicpay) | "Flat" | "None"
     */
    bonusType:        { type: String, enum: ["Percentage", "Flat", "None", ""], default: "" },
    bonusValue:       { type: Number, default: 0 },       // % or flat from template rule
    bonusAmount:      { type: Number, default: 0 },       // computed rupee amount
    bonusPaid:        { type: Boolean, default: false },
    bonusPaidAt:      { type: Date, default: null },
    bonusPaidMonth:   { type: Number, default: null, min: 1, max: 12 },
    bonusPaidYear:    { type: Number, default: null },
    incentiveID:      { type: mongoose.Schema.Types.ObjectId, ref: 'Incentive', default: null },

    // ─── Salary Revision History ──────────────────────────────────────────────
    /**
     * Immutable log of every salary change triggered by this appraisal.
     * Captures before/after on every approval or HR adjustment.
     * Gives auditors a full trail with timestamps.
     */
    revisionHistory: [{
        revisedAt:        { type: Date, required: true },
        revisedBy:        { type: mongoose.Schema.Types.ObjectId, default: null },
        revisedByName:    { type: String, default: "" },
        revisedByRole:    { type: String, default: "" },
        oldBasicPay:      { type: Number, required: true },
        newBasicPay:      { type: Number, required: true },
        oldNetPay:        { type: Number, required: true },
        newNetPay:        { type: Number, required: true },
        incrementAmount:  { type: Number, default: 0 },
        incrementType:    { type: String, default: "" },
        incrementValue:   { type: Number, default: 0 },
        finalGrade:       { type: String, default: "" },
        finalRatingScore: { type: Number, default: null },
        remark:           { type: String, default: "" }
    }],

    // ─── Bell Curve Normalization ─────────────────────────────────────────────
    bellCurveNormalized: { type: Boolean, default: false },   // was grade changed by normalization?
    originalGrade:       { type: String, default: "" },       // grade before normalization
    normalizedAt:        { type: Date, default: null },
    normalizedBy:        { type: mongoose.Schema.Types.ObjectId, default: null },
    normalizedByName:    { type: String, default: "" },

    // ─── Increment Letter ─────────────────────────────────────────────────────
    letterGeneratedAt: { type: Date, default: null },
    letterGeneratedBy: { type: mongoose.Schema.Types.ObjectId, default: null }

}, { timestamps: true })

// ─── Indexes (critical for report query performance) ──────────────────────────
AppraisalSchema.index({ organizationID: 1, appraisalCycleID: 1 })
AppraisalSchema.index({ organizationID: 1, employeeID: 1 })
AppraisalSchema.index({ organizationID: 1, status: 1 })
AppraisalSchema.index({ organizationID: 1, finalGrade: 1 })
AppraisalSchema.index({ organizationID: 1, finalRatingScore: -1 })
AppraisalSchema.index({ 'employeeSnapshot.departmentID': 1, appraisalCycleID: 1 })
AppraisalSchema.index({ 'employeeSnapshot.reportingManagerID': 1, appraisalCycleID: 1 })
AppraisalSchema.index({ appraisalCycleID: 1, status: 1 })
AppraisalSchema.index({ appraisalCycleID: 1, potentialRating: 1 })  // 9-box grid report
AppraisalSchema.index({ employeeID: 1, appraisalCycleID: 1 }, { unique: true })  // one per employee per cycle

export const Appraisal = tenantModel('Appraisal', AppraisalSchema)
