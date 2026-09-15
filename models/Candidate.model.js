import mongoose from 'mongoose';
import { tenantModel } from '../utils/modelRegistry.js';

// ─────────────────────────────────────────────────────────────────────────────
//  Candidate (talent pool) — an EXTERNAL person, NOT a Digital BrandAI user/employee.
//  Ported from RecruitHub's JobSeeker. Carries its own email-OTP fields for the
//  public career-portal apply flow (replaces RecruitHub's separate OtpToken).
//  Org-scoped via organizationID.
// ─────────────────────────────────────────────────────────────────────────────

const CandidateSchema = new mongoose.Schema(
    {
        organizationID: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Organization',
            required: true,
        },

        fullName: { type: String, required: true, trim: true },
        email:    { type: String, required: true, lowercase: true, trim: true },
        mobile:   { type: String, required: true, trim: true },

        preferredLocation:  { type: String, trim: true },
        qualification:      { type: String, trim: true },
        currentDesignation: { type: String, trim: true },
        experience:         { type: String, trim: true },

        currentSalary:  { type: Number, min: 0 },
        expectedSalary: { type: Number, min: 0 },
        currentCtc:     { type: Number, min: 0 },
        expectedCtc:    { type: Number, min: 0 },

        resumeUrl:      { type: String },
        resumeFilename: { type: String },

        notes:  { type: String, trim: true },

        // HR organisation aids
        rating: { type: Number, min: 0, max: 5, default: 0 },
        tags:   [{ type: String, trim: true }],
        skills: [{ type: String, trim: true }],

        noticePeriod: {
            type: String,
            enum: ['Immediate', '15 days', '30 days', '60 days', '90 days', null],
            default: null,
        },
        noticePeriodNegotiable: {
            type: String,
            enum: ['Negotiable', 'Buyout Option Available', 'Not Negotiable'],
            default: 'Not Negotiable',
        },

        // Raw parsed resume data (AI/regex extractor output)
        parsedData: { type: mongoose.Schema.Types.Mixed },

        // ── Email verification / OTP (public portal) ──────────────────────────────
        emailVerified: { type: Boolean, default: false },
        otpCode:       { type: String, default: null },
        otpExpires:    { type: Date, default: null },
    },
    { timestamps: true }
);

CandidateSchema.index({ fullName: 'text', preferredLocation: 'text', currentDesignation: 'text', qualification: 'text' });
CandidateSchema.index({ organizationID: 1, email: 1 });
CandidateSchema.index({ organizationID: 1, mobile: 1 });

export const Candidate = tenantModel('Candidate', CandidateSchema);
