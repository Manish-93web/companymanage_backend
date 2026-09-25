import mongoose from 'mongoose';
import { tenantModel } from '../utils/modelRegistry.js';

// ─────────────────────────────────────────────────────────────────────────────
//  Job application — links a Candidate to a Job and drives the ATS pipeline:
//    applied → shortlisted → interview → offer → hired / rejected
//  Ported from RecruitHub's JobApplication, rewired to DigitalBrandAI org-scoping + actors.
// ─────────────────────────────────────────────────────────────────────────────

export const APPLICATION_STATUSES = ['applied', 'shortlisted', 'interview', 'offer', 'hired', 'rejected'];
const STATUSES = APPLICATION_STATUSES;

const timelineEntrySchema = new mongoose.Schema(
    {
        status:        { type: String, required: true, enum: STATUSES },
        note:          { type: String, trim: true },
        changedBy:     { type: mongoose.Schema.Types.ObjectId, refPath: 'timeline.changedByType', default: null },
        changedByType: { type: String, enum: ['HumanResources', 'Admin', 'Employee', null], default: null },
        changedAt:     { type: Date, default: Date.now },
    },
    { _id: false }
);

const internalNoteSchema = new mongoose.Schema(
    {
        note:        { type: String, trim: true },
        addedBy:     { type: mongoose.Schema.Types.ObjectId, refPath: 'internalNotes.addedByType', default: null },
        addedByType: { type: String, enum: ['HumanResources', 'Admin', 'Employee'], default: 'HumanResources' },
        addedAt:     { type: Date, default: Date.now },
        // Colleagues @mentioned in this note (Employee ids) — each gets notified.
        mentions:    { type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Employee' }], default: [] },
    },
    { _id: false }
);

const JobApplicationSchema = new mongoose.Schema(
    {
        job: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Job',
            required: true,
        },
        // Denormalized for org-scope guarding + indexes (copied from Job on create).
        organizationID: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Organization',
            required: true,
        },
        candidate: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Candidate',
            default: null,
        },

        candidateName:  { type: String, required: true, trim: true },
        candidateEmail: { type: String, required: true, lowercase: true, trim: true },
        candidatePhone: { type: String, required: true, trim: true },

        resumeUrl:      { type: String },
        resumeFilename: { type: String },
        coverLetter:    { type: String, trim: true },

        expectedCtc: { type: Number, min: 0 },
        currentCtc:  { type: Number, min: 0 },
        experience:  { type: String, trim: true },

        status: { type: String, enum: STATUSES, default: 'applied' },

        timeline: {
            type: [timelineEntrySchema],
            default: () => [{ status: 'applied', note: 'Application submitted', changedAt: new Date() }],
        },
        internalNotes: { type: [internalNoteSchema], default: [] },

        source: { type: String, default: 'portal' },
        // Set when source === 'referral' — the employee who referred this candidate.
        referredByEmployeeID: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', default: null },
        // Campus/bulk-drive candidates are tagged so they can be filtered/reported by drive.
        driveName: { type: String, trim: true, default: '' },

        // ── AI screening (wired in Phase 4) ───────────────────────────────────────
        matchScore:     { type: Number, min: 0, max: 100, default: null },
        matchRationale: { type: String, default: '' },

        // ── Offer (wired in Phase 4) ──────────────────────────────────────────────
        offer: {
            offerCtc:      { type: Number, min: 0, default: null },
            joiningDate:   { type: Date, default: null },
            // A stored-file REFERENCE ("azure:<key>"), not a public URL — it is served
            // through the secure-file proxy. Stays null until the letter's PDF is
            // materialized (plan §6: HTML is canonical, the PDF is a materialization), so
            // a null here NEVER means "no offer letter" — check offerLetterIssuedLetterID.
            offerLetterUrl:{ type: String, default: null },
            // The IssuedLetter this offer was issued from: the reference number, the
            // canonical HTML and the approval trail all live there. This is the field that
            // says an offer letter exists.
            offerLetterIssuedLetterID: { type: mongoose.Schema.Types.ObjectId, ref: 'IssuedLetter', default: null },
            offerStatus:   { type: String, enum: ['sent', 'accepted', 'declined', null], default: null },
            signedName:    { type: String, default: null },
            signedAt:      { type: Date, default: null },
        },

        // ── Hire-bridge result ────────────────────────────────────────────────────
        convertedEmployeeID: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', default: null },
    },
    { timestamps: true }
);

// One application per candidate-email per job
JobApplicationSchema.index({ job: 1, candidateEmail: 1 }, { unique: true });
JobApplicationSchema.index({ organizationID: 1, status: 1 });

export const JobApplication = tenantModel('JobApplication', JobApplicationSchema);
