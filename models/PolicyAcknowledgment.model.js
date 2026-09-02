import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose'

const PolicyAcknowledgmentSchema = new Schema({
    policy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Policy',
        required: true
    },
    employee: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Employee',
        required: true
    },
    // Which version of the policy this record is for
    version: {
        type: String,
        required: true
    },
    // Re-acknowledgment cycle number — 1 = first time, 2 = annual re-ack, etc.
    // Unique index includes cycle so full history is preserved across cycles.
    cycle: {
        type: Number,
        required: true,
        default: 1,
        min: 1
    },
    status: {
        type: String,
        enum: ['pending', 'acknowledged', 'overdue'],
        default: 'pending'
    },
    // Employee must open/read the policy before acknowledge button is enabled
    hasBeenRead: {
        type: Boolean,
        default: false
    },
    readAt: {
        type: Date,
        default: null
    },
    acknowledgedAt: {
        type: Date,
        default: null
    },
    ipAddress: {
        type: String,
        default: null
    },
    deviceInfo: {
        type: String,
        default: null
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true
    }
}, { timestamps: true })

// ── Indexes ──────────────────────────────────────────────────────────────────
// Compliance report: all acknowledgments for a policy
PolicyAcknowledgmentSchema.index({ policy: 1, status: 1 })
// Employee's acknowledgment history
PolicyAcknowledgmentSchema.index({ employee: 1, policy: 1 })
// Org-wide pending acknowledgments report
PolicyAcknowledgmentSchema.index({ organizationID: 1, status: 1 })
// Unique: one record per employee per policy version per cycle — full audit trail preserved
PolicyAcknowledgmentSchema.index({ policy: 1, employee: 1, version: 1, cycle: 1 }, { unique: true })

export const PolicyAcknowledgment = tenantModel('PolicyAcknowledgment', PolicyAcknowledgmentSchema)
