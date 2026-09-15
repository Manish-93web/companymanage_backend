import mongoose from 'mongoose';
import { tenantModel } from '../utils/modelRegistry.js';

// ─────────────────────────────────────────────────────────────────────────────
//  Interview — scheduling + structured scorecards for a JobApplication.
//  Part of the Recruitment/ATS module (Phase 4). Interviewers are Digital BrandAI users
//  (Employee/HR); the candidate is external (notified by email).
// ─────────────────────────────────────────────────────────────────────────────

export const INTERVIEW_RECOMMENDATIONS = ['strong_yes', 'yes', 'neutral', 'no', 'strong_no'];
const RECOMMENDATIONS = INTERVIEW_RECOMMENDATIONS;

const feedbackSchema = new mongoose.Schema(
    {
        interviewer:     { type: mongoose.Schema.Types.ObjectId, refPath: 'feedback.interviewerType' },
        interviewerType: { type: String, enum: ['Employee', 'HumanResources', 'Admin'], default: 'Employee' },
        interviewerName: { type: String, default: '' },
        recommendation:  { type: String, enum: RECOMMENDATIONS, required: true },
        // Free-form skill→rating map, e.g. { "Communication": 4, "Technical": 5 }
        scores:          { type: mongoose.Schema.Types.Mixed, default: {} },
        notes:           { type: String, trim: true, default: '' },
        submittedAt:     { type: Date, default: Date.now },
    },
    { _id: false }
);

const interviewSchema = new mongoose.Schema(
    {
        jobApplication: { type: mongoose.Schema.Types.ObjectId, ref: 'JobApplication', required: true },
        job:            { type: mongoose.Schema.Types.ObjectId, ref: 'Job', required: true },
        organizationID: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },

        candidateName:  { type: String, default: '' },
        candidateEmail: { type: String, default: '' },

        round:     { type: Number, default: 1, min: 1 },
        roundName: { type: String, default: '' },

        scheduledAt:  { type: Date, required: true },
        durationMins: { type: Number, default: 60, min: 5 },

        mode:        { type: String, enum: ['in_person', 'video', 'phone'], default: 'video' },
        location:    { type: String, default: '' },   // for in-person
        meetingLink: { type: String, default: '' },   // for video

        interviewers: [{
            interviewer:     { type: mongoose.Schema.Types.ObjectId, refPath: 'interviewers.interviewerType' },
            interviewerType: { type: String, enum: ['Employee', 'HumanResources', 'Admin'], default: 'Employee' },
            name:            { type: String, default: '' },
        }],

        status: { type: String, enum: ['scheduled', 'completed', 'cancelled', 'no_show'], default: 'scheduled' },

        feedback: { type: [feedbackSchema], default: [] },

        createdBy:     { type: mongoose.Schema.Types.ObjectId, refPath: 'createdByType', default: null },
        createdByType: { type: String, enum: ['HumanResources', 'Admin', 'Employee'], default: 'HumanResources' },
    },
    { timestamps: true }
);

interviewSchema.index({ organizationID: 1, scheduledAt: 1 });
interviewSchema.index({ jobApplication: 1 });

export const Interview = tenantModel('Interview', interviewSchema);
