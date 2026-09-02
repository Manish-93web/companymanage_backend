import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose'

const PreviousVersionSchema = new Schema({
    version: { type: String, required: true },
    fileUrl: { type: String, default: null },
    content: { type: String, default: null },
    changeNote: { type: String, default: "" },
    updatedAt: { type: Date, default: Date.now },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, refPath: 'updatedByModel' },
    updatedByModel: { type: String, enum: ['Admin', 'HumanResources'] }
}, { _id: false })

const PolicySchema = new Schema({
    title: {
        type: String,
        required: true,
        trim: true
    },
    description: {
        type: String,
        default: ""
    },
    category: {
        type: String,
        required: true,
        enum: ['HR', 'Compliance', 'Finance', 'IT', 'Operational', 'Code of Conduct', 'Benefits']
    },
    policyType: {
        type: String,
        required: true,
        enum: ['document', 'inline'],
        default: 'inline'
    },
    fileUrl: {
        type: String,
        default: null
    },
    content: {
        type: String,
        default: null
    },
    version: {
        type: String,
        default: "1.0"
    },
    previousVersions: {
        type: [PreviousVersionSchema],
        default: []
    },
    // draft → under_review → active → archived
    status: {
        type: String,
        enum: ['draft', 'under_review', 'active', 'archived'],
        default: 'draft'
    },
    effectiveDate: {
        type: Date,
        default: null
    },
    // When this date passes, policy is flagged as review due in all reads
    reviewDate: {
        type: Date,
        default: null
    },
    isAcknowledgmentRequired: {
        type: Boolean,
        default: false
    },
    acknowledgmentDeadline: {
        type: Date,
        default: null
    },
    // POSH, Maternity, Whistleblower etc. — flagged for auditors
    isLegallyMandated: {
        type: Boolean,
        default: false
    },
    // Annual re-acknowledgment: 365 = every year, null = no cycle
    reAcknowledgmentCycleDays: {
        type: Number,
        default: null,
        min: 1
    },
    lastReAcknowledgmentTriggeredAt: {
        type: Date,
        default: null
    },
    // Scope: who this policy applies to
    applicableTo: {
        scope: {
            type: String,
            enum: ['all', 'department', 'designation', 'employment_type'],
            default: 'all'
        },
        // For scope: department → department ObjectIds
        // For scope: designation → designation ObjectIds
        ids: [{
            type: mongoose.Schema.Types.ObjectId
        }],
        // For scope: employment_type — list of employment type strings
        employmentTypes: [{
            type: String,
            enum: ['Full-time', 'Part-time', 'Contract', 'Intern', 'Probation']
        }]
    },
    // ── Review workflow fields ────────────────────────────────────────────────
    reviewRejectionNote: {
        type: String,
        default: null
    },
    reviewedBy: {
        type: mongoose.Schema.Types.ObjectId,
        default: null,
        refPath: 'reviewedByModel'
    },
    reviewedByModel: {
        type: String,
        enum: ['Admin', 'HumanResources'],
        default: null
    },
    reviewedAt: {
        type: Date,
        default: null
    },
    // ─────────────────────────────────────────────────────────────────────────
    createdBy: {
        type: mongoose.Schema.Types.ObjectId,
        required: true,
        refPath: 'creatorModel'
    },
    creatorModel: {
        type: String,
        required: true,
        enum: ['Admin', 'HumanResources']
    },
    publishedAt: {
        type: Date,
        default: null
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true
    }
}, { timestamps: true })

// ── Indexes ──────────────────────────────────────────────────────────────────
PolicySchema.index({ organizationID: 1, status: 1 })
PolicySchema.index({ organizationID: 1, category: 1, status: 1 })
PolicySchema.index({ organizationID: 1, isLegallyMandated: 1, status: 1 })
// For review date dashboard queries
PolicySchema.index({ organizationID: 1, reviewDate: 1, status: 1 })

export const Policy = tenantModel('Policy', PolicySchema)
