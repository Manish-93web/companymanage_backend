import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose'

/**
 * AppraisalCycle — defines a single appraisal run (e.g. "Annual 2024-25").
 * When status moves to "Active", individual Appraisal records are created
 * for every active employee in the organization.
 */
const AppraisalCycleSchema = new Schema({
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
    templateID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AppraisalTemplate',
        required: true
    },
    periodType: {
        type: String,
        enum: ["Annual", "Semi-Annual", "Quarterly", "Custom"],
        required: true,
        default: "Annual"
    },
    periodStart: { type: Date, required: true },   // performance period start
    periodEnd: { type: Date, required: true },     // performance period end
    selfAssessmentDeadline: { type: Date, required: true },   // employee must submit by
    managerReviewDeadline: { type: Date, required: true },    // manager must review by
    hrApprovalDeadline: { type: Date, default: null },        // optional HR deadline
    effectiveFrom: { type: Date, required: true },            // salary revisions effective from

    status: {
        type: String,
        enum: ["Draft", "Active", "Closed", "Completed"],
        default: "Draft"
    },

    // Snapshot counts — updated as appraisals progress (for fast dashboard/reports)
    totalEmployees: { type: Number, default: 0 },
    selfPendingCount: { type: Number, default: 0 },
    managerPendingCount: { type: Number, default: 0 },
    hrPendingCount: { type: Number, default: 0 },
    approvedCount: { type: Number, default: 0 },
    rejectedCount: { type: Number, default: 0 },

    // Departments included (empty = all departments)
    includedDepartments: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Department'
    }],
    // Designations included (empty = all designations)
    includedDesignations: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Designation'
    }],

    activatedAt: { type: Date, default: null },
    closedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },

    // ── Bell Curve / Normalization Configuration ──────────────────────────────
    bellCurve: {
        enabled: { type: Boolean, default: false },
        // Deadline for HR to complete calibration
        calibrationDeadline: { type: Date, default: null },
        // Target % of employees per grade band (must sum to 100)
        bands: [{
            grade: { type: String, required: true },
            targetPercentage: { type: Number, required: true, min: 0, max: 100 }
        }],
        // Normalization run status
        normalizationStatus: {
            type: String,
            enum: ["Not-Started", "In-Progress", "Completed"],
            default: "Not-Started"
        },
        normalizedAt: { type: Date, default: null },
        normalizedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
        normalizedByName: { type: String, default: "" }
    },

    // Audit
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
    createdByRole: { type: String, default: "" },

    notes: { type: String, default: "" }
}, { timestamps: true })

// Indexes for reports
AppraisalCycleSchema.index({ organizationID: 1, status: 1 })
AppraisalCycleSchema.index({ organizationID: 1, periodStart: -1 })
AppraisalCycleSchema.index({ organizationID: 1, templateID: 1 })

export const AppraisalCycle = tenantModel('AppraisalCycle', AppraisalCycleSchema)
