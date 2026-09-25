import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose'

/**
 * ContinuousFeedback — out-of-cycle feedback notes and 1:1 meeting records.
 *
 * Deliberately NOT cycle-bound: it can be written any day of the year, including when no
 * appraisal cycle is Active. It IS cycle-*linked* though — `appraisalCycleID` is
 * auto-stamped at write time with whichever of the employee's cycles has a performance
 * period containing `meetingDate`. That is what makes the formal review stop being
 * recency-biased: the year's notes are already attached to the right cycle without HR
 * doing anything, and `GET /continuous-feedback/for-appraisal` rolls them up on the
 * appraisal screen.
 *
 * One collection covers both shapes via `type`, because they share every field that
 * matters (subject, author, visibility, cycle stamp, goal link) and differ only in which
 * optional blocks are filled — two collections would duplicate the scoping/visibility
 * logic for no gain.
 */
const ContinuousFeedbackSchema = new Schema({

    type: {
        type: String,
        enum: ["Feedback", "OneOnOne"],
        default: "Feedback",
        required: true
    },

    // ─── Who it is about / who wrote it ─────────────────────────────────────
    employeeID: {                                   // the subject of the note
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Employee',
        required: true
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true
    },
    authorID:   { type: mongoose.Schema.Types.ObjectId, default: null },   // Employee or HR _id
    authorName: { type: String, default: "" },
    authorRole: { type: String, default: "" },
    authorModel: {
        type: String,
        enum: ['Employee', 'HumanResources'],
        default: 'Employee'
    },

    // ─── Links ──────────────────────────────────────────────────────────────
    /**
     * Auto-stamped by date at write time — see ContinuousFeedback.controller.js's
     * resolveCycleForDate(). Null when no cycle's period covers the date.
     */
    appraisalCycleID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AppraisalCycle',
        default: null
    },
    /** Optional: this note is about a specific goal. */
    goalID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Goal',
        default: null
    },

    // ─── Content ────────────────────────────────────────────────────────────
    title:   { type: String, default: "", trim: true },
    content: { type: String, default: "" },
    /**
     * Only meaningful for type "Feedback" — lets the appraisal rollup show
     * "4 praise / 1 constructive" rather than an undifferentiated pile of notes.
     */
    sentiment: {
        type: String,
        enum: ["Praise", "Constructive", "Neutral"],
        default: "Neutral"
    },

    /**
     * Private = visible to the author (and HR) only — a manager's own running notes.
     * Shared  = the subject employee sees it too.
     */
    visibility: {
        type: String,
        enum: ["Private", "Shared"],
        default: "Shared"
    },

    // ─── 1:1 specific ───────────────────────────────────────────────────────
    meetingDate: { type: Date, default: Date.now },     // also the cycle-stamping date for Feedback
    agenda:      { type: String, default: "" },
    actionItems: [{
        text:        { type: String, default: "" },
        dueDate:     { type: Date, default: null },
        completed:   { type: Boolean, default: false },
        completedAt: { type: Date, default: null }
    }]

}, { timestamps: true })

// ─── Indexes ──────────────────────────────────────────────────────────────────
ContinuousFeedbackSchema.index({ organizationID: 1, employeeID: 1, meetingDate: -1 })
ContinuousFeedbackSchema.index({ employeeID: 1, appraisalCycleID: 1 })
ContinuousFeedbackSchema.index({ organizationID: 1, type: 1, meetingDate: -1 })
ContinuousFeedbackSchema.index({ authorID: 1, meetingDate: -1 })
ContinuousFeedbackSchema.index({ goalID: 1 })

export const ContinuousFeedback = tenantModel('ContinuousFeedback', ContinuousFeedbackSchema)
