import mongoose from 'mongoose';
import { tenantModel } from '../utils/modelRegistry.js';

// Single source of truth for the job lifecycle states (reused by the controller).
export const JOB_STATUSES = ['draft', 'pending_approval', 'published', 'closed', 'archived'];
export const EMPLOYMENT_TYPES = ['full_time', 'part_time', 'contract', 'internship', 'freelance'];
export const WORK_MODES = ['onsite', 'remote', 'hybrid'];

// ─────────────────────────────────────────────────────────────────────────────
//  Job posting (Recruitment / ATS module)
//  Org-scoped via organizationID. Optional department/designation/jobGrade refs
//  let the hire-bridge pre-fill an Employee when a candidate is hired.
//  Ported & rewired from RecruitHub's Job model — RecruitHub's own Organization
//  ref is dropped in favour of Digital BrandAI's org tree.
// ─────────────────────────────────────────────────────────────────────────────

const JobSchema = new mongoose.Schema(
    {
        // Human-readable requisition id ("JOB0001"), org-scoped, system-generated on create.
        jobCode:     { type: String, trim: true },
        title:       { type: String, required: true, trim: true },
        // Optional denormalized display values; default to the org when absent.
        companyName:    { type: String, trim: true },
        companyWebsite: { type: String, trim: true },
        location:    { type: String, required: true, trim: true },

        employmentType: {
            type: String,
            enum: EMPLOYMENT_TYPES,
            default: 'full_time',
        },
        workMode: {
            type: String,
            enum: WORK_MODES,
            default: 'onsite',
        },

        experienceMin: { type: Number, min: 0, default: 0 },
        experienceMax: { type: Number, min: 0 },

        salaryCurrency: { type: String, default: 'INR', uppercase: true },
        salaryMin:      { type: Number, min: 0 },
        salaryMax:      { type: Number, min: 0 },

        skills:           { type: [String], default: [] },
        description:      { type: String, required: true, trim: true },
        responsibilities: { type: [String], default: [] },
        requirements:     { type: [String], default: [] },
        benefits:         { type: [String], default: [] },

        numberOfOpenings:    { type: Number, min: 1, default: 1 },
        applicationDeadline: { type: Date },

        // Groups multiple openings under one campus/walk-in/bulk hiring drive (e.g. "Campus 2026 - BITS Pilani").
        driveName: { type: String, trim: true, default: '' },
        // Recruiter-entered spend (job-board/agency fee) for this requisition — feeds cost-per-hire analytics.
        costToFill: { type: Number, min: 0, default: 0 },

        // draft → (pending_approval) → published → closed → archived
        status: {
            type: String,
            enum: JOB_STATUSES,
            default: 'draft',
        },
        visibility: {
            type: String,
            enum: ['public', 'private'],
            default: 'public',
        },

        // ── Digital BrandAI org structure links ───────────────────────────────────────────
        organizationID: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Organization',
            required: true,
        },
        departmentID:  { type: mongoose.Schema.Types.ObjectId, ref: 'Department',  default: null },
        designationID: { type: mongoose.Schema.Types.ObjectId, ref: 'Designation', default: null },
        jobGradeID:    { type: mongoose.Schema.Types.ObjectId, ref: 'JobGrade',     default: null },

        // ── People mapping (recruitment ↔ HRMS) ──────────────────────────────────
        // Link the requisition to real HRMS employees: the manager the hire reports to
        // (flows into the hire-bridge as the new employee's reporting manager) and the
        // recruiters working this job.
        hiringManagerID:     { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', default: null },
        assignedRecruiterIDs: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Employee' }],

        // ── Created by (HR or Admin) ──────────────────────────────────────────────
        createdBy:     { type: mongoose.Schema.Types.ObjectId, refPath: 'createdByType', default: null },
        createdByType: { type: String, enum: ['HumanResources', 'Admin', 'Employee'], default: 'HumanResources' },

        publishedAt: { type: Date },
        closedAt:    { type: Date },
        archivedAt:  { type: Date },

        // ── Requisition / approval (wired in Phase 4) ─────────────────────────────
        approvedBy:        { type: mongoose.Schema.Types.ObjectId, refPath: 'createdByType', default: null },
        approvedAt:        { type: Date, default: null },
        approvalRequestId: { type: mongoose.Schema.Types.ObjectId, default: null },

        // ── Denormalized pipeline counters ────────────────────────────────────────
        totalApplications: { type: Number, default: 0 },
        shortlistedCount:  { type: Number, default: 0 },
        hiredCount:        { type: Number, default: 0 },
    },
    { timestamps: true }
);

// Full-text search across the headline fields
JobSchema.index({ title: 'text', companyName: 'text', location: 'text', skills: 'text' });
// Org-scoped listing + status filters
JobSchema.index({ organizationID: 1, status: 1 });
JobSchema.index({ organizationID: 1, createdBy: 1 });
JobSchema.index({ organizationID: 1, jobCode: 1 });
JobSchema.index({ organizationID: 1, driveName: 1 });

export const Job = tenantModel('Job', JobSchema);
