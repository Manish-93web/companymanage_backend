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
        recommendation: {
            type: String,
            enum: ["Approve", "Reject", "Hold", ""],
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
AppraisalSchema.index({ employeeID: 1, appraisalCycleID: 1 }, { unique: true })  // one per employee per cycle

export const Appraisal = tenantModel('Appraisal', AppraisalSchema)
