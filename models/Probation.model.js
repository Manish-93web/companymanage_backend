import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";

const ProbationSchema = new mongoose.Schema({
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

    // ── Probation Period ──────────────────────────────────────────────────────
    // DAYS is the authoritative unit — org policy (`defaultProbationDays`) and
    // employee policy (`probationPeriodDays`) are both in days, and "90 days" is
    // not "3 months". `durationMonths` is kept for backward compatibility with
    // records written before durationDays existed; new writes always set both.
    probationStartDate: { type: Date, required: true },
    durationDays:       { type: Number, default: null, min: 1 },   // authoritative
    durationMonths:     { type: Number, default: 3, min: 1 },      // legacy mirror
    probationEndDate:   { type: Date, required: true },            // start + duration

    // Set when the record was auto-materialised from the derived (policy-computed)
    // row rather than typed in by HR — see utils/probationResolver.js.
    derivedFromPolicy:  { type: Boolean, default: false },

    // ── Status ────────────────────────────────────────────────────────────────
    status: {
        type: String,
        enum: ['On-Probation', 'Extended', 'Confirmed', 'Terminated'],
        default: 'On-Probation'
    },

    // ── Extension ─────────────────────────────────────────────────────────────
    // `extendedUntil` is the CURRENT end date. It is overwritten on every
    // extension, so it cannot answer "who moved this date and why" once a second
    // extension happens — `extensions[]` below is the durable audit trail.
    extendedUntil:   { type: Date, default: null },
    extensionReason: { type: String, default: '' },   // latest reason (convenience mirror)
    extensionDays:   { type: Number, default: null }, // latest extension, in days
    extensionMonths: { type: Number, default: null }, // legacy mirror

    // Append-only history: one entry per extension, never mutated.
    extensions: [{
        fromDate:   { type: Date },                 // end date BEFORE this extension
        toDate:     { type: Date },                 // end date AFTER  this extension
        days:       { type: Number },
        reason:     { type: String, default: '' },
        actorId:    { type: mongoose.Schema.Types.ObjectId, default: null },
        actorType:  { type: String, enum: ['HumanResources', 'Admin', 'Manager', 'System'], default: null },
        actorName:  { type: String, default: '' },
        actorEmail: { type: String, default: '' },
        actorRole:  { type: String, default: '' },
        at:         { type: Date, default: Date.now },
    }],

    // ── Confirmation ──────────────────────────────────────────────────────────
    confirmedAt:       { type: Date, default: null },
    confirmedBy:       { type: mongoose.Schema.Types.ObjectId, refPath: 'confirmedByType', default: null },
    confirmedByType:   { type: String, enum: ['HumanResources', 'Admin'], default: null },
    confirmedByName:   { type: String, default: '' },
    confirmedByEmail:  { type: String, default: '' },
    confirmedByRole:   { type: String, default: '' },
    confirmationNotes: { type: String, default: '' },

    // ── Termination during probation ──────────────────────────────────────────
    terminatedAt:      { type: Date, default: null },
    terminatedBy:      { type: mongoose.Schema.Types.ObjectId, refPath: 'terminatedByType', default: null },
    terminatedByType:  { type: String, enum: ['HumanResources', 'Admin'], default: null },
    terminatedByName:  { type: String, default: '' },
    terminatedByEmail: { type: String, default: '' },
    terminatedByRole:  { type: String, default: '' },
    terminationReason: { type: String, default: '' },

    // ── Initiated by ──────────────────────────────────────────────────────────
    createdBy:      { type: mongoose.Schema.Types.ObjectId, refPath: 'createdByType', default: null },
    createdByType:  { type: String, enum: ['HumanResources', 'Admin'], default: null },
    createdByName:  { type: String, default: '' },
    createdByEmail: { type: String, default: '' },
    createdByRole:  { type: String, default: '' },

    notes: { type: String, default: '' },
}, { timestamps: true });

// Unique: one active probation record per employee (allow multiple for Terminated/Confirmed history)
ProbationSchema.index({ employee: 1, status: 1 });
ProbationSchema.index({ organizationID: 1, status: 1 });
ProbationSchema.index({ probationEndDate: 1 }); // for due-soon queries

export const Probation = tenantModel('Probation', ProbationSchema);
