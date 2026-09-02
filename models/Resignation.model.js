import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";

const ResignationSchema = new mongoose.Schema({
    employee: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Employee',
        required: true
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true
    },

    // ── Dates ─────────────────────────────────────────────────────────────────
    submittedDate: {
        type: Date,
        default: Date.now
    },
    proposedLastDay: {
        type: Date,
        required: true
    },
    confirmedLastDay: {
        type: Date,
        default: null
    },

    // ── Notice Period ─────────────────────────────────────────────────────────
    noticePeriodDays: {
        type: Number,
        default: 30
    },
    noticePeriodWaived: {
        type: Boolean,
        default: false
    },
    waiverApprovedBy: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: 'waiverApprovedByType',
        default: null
    },
    waiverApprovedByType: {
        type: String,
        enum: ['HumanResources', 'Admin', 'Manager'],
        default: null
    },

    // ── Reason ────────────────────────────────────────────────────────────────
    reason: {
        type: String,
        enum: [
            // Employee-initiated reasons (shown in employee dropdown)
            'Better Opportunity',
            'Personal',
            'Health Issues',
            'Relocation',
            'Higher Studies',
            'Family Reasons',
            'Career Change',
            'Salary Dissatisfaction',
            'Work-Life Balance',
            'Retirement',
            'Other',
            // HR-initiated / system reasons (set by HR, not shown in employee form)
            'Termination',
            'Absconding',
            'Contract End',
        ],
        required: true
    },
    reasonDetails: {
        type: String,
        default: ''
    },

    // ── Document ──────────────────────────────────────────────────────────────
    resignationLetter: {
        type: String, // free-text letter content or file URL
        default: ''
    },

    // ── Workflow Status ───────────────────────────────────────────────────────
    status: {
        type: String,
        enum: ['Submitted', 'Acknowledged', 'Accepted', 'Rejected', 'Withdrawn', 'Relieved'],
        default: 'Submitted'
    },

    acknowledgedBy: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: 'acknowledgedByType',
        default: null
    },
    acknowledgedByType: {
        type: String,
        enum: ['HumanResources', 'Admin', 'Manager'],
        default: null
    },
    acknowledgedAt: {
        type: Date,
        default: null
    },
    acknowledgedByName: {
        type: String,
        default: null
    },

    acceptedBy: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: 'acceptedByType',
        default: null
    },
    acceptedByType: {
        type: String,
        enum: ['HumanResources', 'Admin', 'Manager'],
        default: null
    },
    acceptedAt: {
        type: Date,
        default: null
    },
    acceptedByName: {
        type: String,
        default: null
    },

    rejectedBy: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: 'rejectedByType',
        default: null
    },
    rejectedByType: {
        type: String,
        enum: ['HumanResources', 'Admin', 'Manager'],
        default: null
    },
    rejectedAt: {
        type: Date,
        default: null
    },
    rejectedByName: {
        type: String,
        default: null
    },

    // ── Exit Interview ────────────────────────────────────────────────────────
    exitInterviewDone: {
        type: Boolean,
        default: false
    },
    exitInterviewNotes: {
        type: String,
        default: ''
    },

    // ── HR Remarks ────────────────────────────────────────────────────────────
    hrRemarks: {
        type: String,
        default: ''
    },

    // ── Initiation Audit (HR/Admin/Manager-initiated separations) ─────────────
    // Populated when the record is created by HR/Admin/Manager on behalf of employee
    initiatedBy: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: 'initiatedByType',
        default: null
    },
    initiatedByType: {
        type: String,
        enum: ['HumanResources', 'Admin', 'Manager'],
        default: null
    },
    initiatedByName: {
        type: String,
        default: null
    },
    initiatedAt: {
        type: Date,
        default: null
    },

    // ── Cross-Org Audit ───────────────────────────────────────────────────────
    // Set when the acting HR/Admin belongs to a parent org different from the employee's org
    initiatedByOrgID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        default: null
    },
    isCrossOrgAction: {
        type: Boolean,
        default: false
    }
}, { timestamps: true });

ResignationSchema.index({ employee: 1, status: 1 });
ResignationSchema.index({ organizationID: 1, status: 1, submittedDate: -1 });

export const Resignation = tenantModel('Resignation', ResignationSchema);
