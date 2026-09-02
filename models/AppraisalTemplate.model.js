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
