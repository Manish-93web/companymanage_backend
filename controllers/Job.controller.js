import mongoose from 'mongoose';
import { Job, JOB_STATUSES, EMPLOYMENT_TYPES, WORK_MODES } from '../models/Job.model.js';
import { JobApplication, APPLICATION_STATUSES } from '../models/JobApplication.model.js';
import { Department } from '../models/Department.model.js';
import { Designation } from '../models/Designation.model.js';
import { Organization } from '../models/Organization.model.js';
import { fetchAncestorOrganizationIds } from '../utils/hierarchy.js';
import { resolveRefByName } from '../utils/employeeFactory.js';
import { guardOrgScope, resolveScopedOrgIds } from '../utils/orgScopeGuard.js';
import { logAction } from '../utils/logger.js';
import { generateJobCode, buildSampleJobCode } from '../utils/jobCodeGenerator.js';

const MAX_IMPORT_ROWS = 1000;

// ─── helpers ──────────────────────────────────────────────────────────────────

// Admin → all orgs (null). HR → own org + descendants (org tree rollup).
const getAllowedOrgIDs = async (req) => {
    if (req.Role === 'Admin') return null;
    return [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md
};

const getActorRef = (req) => ({
    id:   req.HRid || req.AdminId || req.EMid || req.userId,
    // Attribute to the real actor model (VerifyHRorAdminToken also admits Employee tokens).
    type: req.userType === 'Admin' ? 'Admin' : req.userType === 'Employee' ? 'Employee' : 'HumanResources',
});

// Resolve & validate the org a job belongs to for the acting user.
const resolveCreateOrgID = async (req) => {
    const requested = req.body.organizationID || req.ORGID;
    if (!requested) return { error: 'organizationID is required' };
    const allowed = await getAllowedOrgIDs(req);
    if (allowed && !allowed.includes(String(requested))) {
        return { error: 'Not authorized to post jobs for this organization' };
    }
    return { orgID: requested };
};

const JOB_FIELDS = [
    'title', 'companyName', 'companyWebsite', 'location', 'employmentType', 'workMode',
    'experienceMin', 'experienceMax', 'salaryCurrency', 'salaryMin', 'salaryMax',
    'skills', 'description', 'responsibilities', 'requirements', 'benefits',
    'numberOfOpenings', 'applicationDeadline', 'visibility',
    'departmentID', 'designationID', 'jobGradeID',
    'hiringManagerID', 'assignedRecruiterIDs',
    'driveName', 'costToFill',
];

const pickJobFields = (body) => {
    const out = {};
    for (const f of JOB_FIELDS) if (body[f] !== undefined) out[f] = body[f];
    return out;
};

// ─── Create a job posting ───────────────────────────────────────────────────

/** POST /api/v1/job  — RECRUIT_CREATE */
export const HandleCreateJob = async (req, res) => {
    try {
        const { title, location, description } = req.body;
        if (!title || !location || !description) {
            return res.status(400).json({ success: false, message: 'title, location and description are required' });
        }

        const { orgID, error } = await resolveCreateOrgID(req);
        if (error) return res.status(400).json({ success: false, message: error });

        const actor = getActorRef(req);
        const data = pickJobFields(req.body);
        data.organizationID = orgID;
        data.createdBy = actor.id;
        data.createdByType = actor.type;
        data.jobCode = await generateJobCode(orgID, { departmentId: data.departmentID, designationId: data.designationID });

        // Default recruiters configured for this org auto-join every new posting
        // (recruiter can still add/remove per-job afterwards).
        const org = await Organization.findById(orgID).select('featuresConfig.recruitmentConfig.defaultRecruiterIDs').lean();
        const defaultRecruiterIDs = org?.featuresConfig?.recruitmentConfig?.defaultRecruiterIDs || [];
        if (defaultRecruiterIDs.length) {
            const merged = new Set([...(data.assignedRecruiterIDs || []).map(String), ...defaultRecruiterIDs.map(String)]);
            data.assignedRecruiterIDs = [...merged];
        }

        // Honour an explicit draft/published request (publishing later goes through
        // the approval workflow in Phase 4; for now allow direct publish).
        if (req.body.status === 'published') {
            data.status = 'published';
            data.publishedAt = new Date();
        } else {
            data.status = 'draft';
        }

        const job = await Job.create(data);

        logAction(req, 'CREATE', 'Job', job._id, 'Job', {}, job.toObject(), `Job "${job.title}" created`);
        return res.status(201).json({ success: true, message: 'Job created', data: job });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── List jobs (HR) ───────────────────────────────────────────────────────────

/** GET /api/v1/job  — RECRUIT_VIEW.  Query: status, search, departmentID, page, limit */
export const HandleGetJobs = async (req, res) => {
    try {
        const allowedOrgIDs = await getAllowedOrgIDs(req);
        const query = allowedOrgIDs ? { organizationID: { $in: allowedOrgIDs } } : {};

        if (req.query.status) query.status = req.query.status;
        if (req.query.departmentID && mongoose.Types.ObjectId.isValid(req.query.departmentID)) {
            query.departmentID = req.query.departmentID;
        }
        if (req.query.search) {
            const rx = new RegExp(String(req.query.search).trim(), 'i');
            query.$or = [{ title: rx }, { location: rx }, { companyName: rx }, { skills: rx }];
        }

        const page  = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));

        const [jobs, total] = await Promise.all([
            Job.find(query)
                .populate('organizationID', 'name')
                .populate('departmentID', 'name')
                .populate('designationID', 'name')
                .sort({ createdAt: -1 })
                .skip((page - 1) * limit)
                .limit(limit),
            Job.countDocuments(query),
        ]);

        return res.status(200).json({
            success: true,
            data: jobs,
            pagination: { total, page, totalPages: Math.ceil(total / limit), limit },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Get one job ────────────────────────────────────────────────────────────

/** GET /api/v1/job/:id  — RECRUIT_VIEW */
export const HandleGetJob = async (req, res) => {
    try {
        const job = await Job.findById(req.params.id)
            .populate('organizationID', 'name')
            .populate('departmentID', 'name')
            .populate('designationID', 'name')
            .populate('jobGradeID', 'name')
            .populate('hiringManagerID', 'firstname lastname empCode')
            .populate('assignedRecruiterIDs', 'firstname lastname empCode');
        if (!job) return res.status(404).json({ success: false, message: 'Job not found' });
        if (!(await guardOrgScope(req, res, job.organizationID?._id || job.organizationID))) return;

        return res.status(200).json({ success: true, data: job });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Update a job ─────────────────────────────────────────────────────────────

/** PUT /api/v1/job/:id  — RECRUIT_EDIT */
export const HandleUpdateJob = async (req, res) => {
    try {
        const job = await Job.findById(req.params.id);
        if (!job) return res.status(404).json({ success: false, message: 'Job not found' });
        if (!(await guardOrgScope(req, res, job.organizationID))) return;

        const before = job.toObject();
        const updates = pickJobFields(req.body);
        Object.assign(job, updates);
        await job.save();

        logAction(req, 'UPDATE', 'Job', job._id, 'Job', before, job.toObject(), `Job "${job.title}" updated`);
        return res.status(200).json({ success: true, message: 'Job updated', data: job });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Change job status ──────────────────────────────────────────────────────

/** PATCH /api/v1/job/:id/status  — RECRUIT_EDIT.  Body: { status } */
export const HandleChangeJobStatus = async (req, res) => {
    try {
        const { status } = req.body;
        if (!JOB_STATUSES.includes(status)) {
            return res.status(400).json({ success: false, message: 'Invalid status' });
        }

        const job = await Job.findById(req.params.id);
        if (!job) return res.status(404).json({ success: false, message: 'Job not found' });
        if (!(await guardOrgScope(req, res, job.organizationID))) return;

        const before = job.toObject();
        job.status = status;
        if (status === 'published' && !job.publishedAt) job.publishedAt = new Date();
        if (status === 'closed')   job.closedAt = new Date();
        if (status === 'archived') job.archivedAt = new Date();
        await job.save();

        logAction(req, 'UPDATE', 'Job', job._id, 'Job', before, job.toObject(), `Job "${job.title}" → ${status}`);
        return res.status(200).json({ success: true, message: `Job ${status}`, data: job });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Delete a job ─────────────────────────────────────────────────────────────

/** DELETE /api/v1/job/:id  — RECRUIT_DELETE */
export const HandleDeleteJob = async (req, res) => {
    try {
        const job = await Job.findById(req.params.id);
        if (!job) return res.status(404).json({ success: false, message: 'Job not found' });
        if (!(await guardOrgScope(req, res, job.organizationID))) return;

        const applicationCount = await JobApplication.countDocuments({ job: job._id });
        if (applicationCount > 0) {
            return res.status(400).json({
                success: false,
                message: `Cannot delete a job with ${applicationCount} application(s). Archive it instead.`,
            });
        }

        const before = job.toObject();
        await job.deleteOne();

        logAction(req, 'DELETE', 'Job', job._id, 'Job', before, {}, `Job "${before.title}" deleted`);
        return res.status(200).json({ success: true, message: 'Job deleted' });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Requisition approval workflow ───────────────────────────────────────────
// Lightweight status-based approval: draft → pending_approval → published,
// gated by RECRUIT_APPROVE. (Can later plug into the generic ApprovalWorkflow.)

/** PATCH /api/v1/job/:id/submit  — RECRUIT_EDIT. draft → pending_approval */
export const HandleSubmitForApproval = async (req, res) => {
    try {
        const job = await Job.findById(req.params.id);
        if (!job) return res.status(404).json({ success: false, message: 'Job not found' });
        if (!(await guardOrgScope(req, res, job.organizationID))) return;
        if (!['draft', 'pending_approval'].includes(job.status)) {
            return res.status(400).json({ success: false, message: `Cannot submit a ${job.status} job for approval` });
        }

        const before = job.toObject();
        job.status = 'pending_approval';
        await job.save();

        logAction(req, 'UPDATE', 'Job', job._id, 'Job', before, job.toObject(), `Job "${job.title}" submitted for approval`);
        return res.status(200).json({ success: true, message: 'Submitted for approval', data: job });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

/** PATCH /api/v1/job/:id/approve  — RECRUIT_APPROVE. pending_approval → published */
export const HandleApproveJob = async (req, res) => {
    try {
        const job = await Job.findById(req.params.id);
        if (!job) return res.status(404).json({ success: false, message: 'Job not found' });
        if (!(await guardOrgScope(req, res, job.organizationID))) return;
        if (job.status !== 'pending_approval') {
            return res.status(400).json({ success: false, message: 'Only jobs pending approval can be approved' });
        }

        const actor = getActorRef(req);
        const before = job.toObject();
        job.status = 'published';
        job.approvedBy = actor.id;
        job.approvedAt = new Date();
        if (!job.publishedAt) job.publishedAt = new Date();
        await job.save();

        logAction(req, 'UPDATE', 'Job', job._id, 'Job', before, job.toObject(), `Job "${job.title}" approved & published`);
        return res.status(200).json({ success: true, message: 'Job approved & published', data: job });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

/** PATCH /api/v1/job/:id/reject  — RECRUIT_APPROVE. pending_approval → draft.  Body: { note } */
export const HandleRejectJob = async (req, res) => {
    try {
        const job = await Job.findById(req.params.id);
        if (!job) return res.status(404).json({ success: false, message: 'Job not found' });
        if (!(await guardOrgScope(req, res, job.organizationID))) return;
        if (job.status !== 'pending_approval') {
            return res.status(400).json({ success: false, message: 'Only jobs pending approval can be rejected' });
        }

        const before = job.toObject();
        job.status = 'draft';
        await job.save();

        logAction(req, 'UPDATE', 'Job', job._id, 'Job', before, job.toObject(), `Job "${job.title}" requisition rejected${req.body.note ? `: ${req.body.note}` : ''}`);
        return res.status(200).json({ success: true, message: 'Requisition rejected (returned to draft)', data: job });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── HR dashboard summary ─────────────────────────────────────────────────────

/** GET /api/v1/job/dashboard/summary  — RECRUIT_VIEW */
export const HandleGetDashboardSummary = async (req, res) => {
    try {
        const allowedOrgIDs = await getAllowedOrgIDs(req);
        const orgMatch = allowedOrgIDs ? { organizationID: { $in: allowedOrgIDs.map(id => new mongoose.Types.ObjectId(id)) } } : {};

        const [byStatus, recentApplications] = await Promise.all([
            Job.aggregate([{ $match: orgMatch }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
            JobApplication.find(allowedOrgIDs ? { organizationID: { $in: allowedOrgIDs } } : {})
                .populate('job', 'title')
                .sort({ createdAt: -1 })
                .limit(10)
                .select('candidateName status job createdAt'),
        ]);

        const summary = { totalJobs: 0, draftJobs: 0, publishedJobs: 0, closedJobs: 0, archivedJobs: 0, pendingApprovalJobs: 0 };
        for (const row of byStatus) {
            summary.totalJobs += row.count;
            if (row._id === 'draft')            summary.draftJobs = row.count;
            if (row._id === 'published')        summary.publishedJobs = row.count;
            if (row._id === 'closed')           summary.closedJobs = row.count;
            if (row._id === 'archived')         summary.archivedJobs = row.count;
            if (row._id === 'pending_approval') summary.pendingApprovalJobs = row.count;
        }

        return res.status(200).json({ success: true, data: { summary, recentApplications } });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Recruitment analytics (time-to-hire, source-of-hire, cost-per-hire, funnel) ─

/** GET /api/v1/job/dashboard/analytics  — RECRUIT_VIEW */
export const HandleGetRecruitmentAnalytics = async (req, res) => {
    try {
        const allowedOrgIDs = await getAllowedOrgIDs(req);
        const appMatch = allowedOrgIDs ? { organizationID: { $in: allowedOrgIDs } } : {};
        const jobOrgMatch = allowedOrgIDs ? { organizationID: { $in: allowedOrgIDs.map(id => new mongoose.Types.ObjectId(id)) } } : {};

        const [funnelRows, sourceRows, hiredApps, costRows] = await Promise.all([
            // Funnel — application counts per pipeline stage, org-wide.
            JobApplication.aggregate([{ $match: appMatch }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
            // Source-of-hire — every application's source, split into total vs. hired.
            JobApplication.aggregate([
                { $match: appMatch },
                { $group: { _id: '$source', total: { $sum: 1 }, hired: { $sum: { $cond: [{ $eq: ['$status', 'hired'] }, 1, 0] } } } },
            ]),
            // Time-to-hire — needs the raw timeline to diff 'applied' vs 'hired' timestamps.
            JobApplication.find({ ...appMatch, status: 'hired' }).select('timeline').lean(),
            // Cost-per-hire — recruiter-entered spend per job vs. that job's hire count.
            Job.find({ ...jobOrgMatch, costToFill: { $gt: 0 } }).select('costToFill hiredCount').lean(),
        ]);

        const funnel = APPLICATION_STATUSES.reduce((acc, s) => ({ ...acc, [s]: 0 }), {});
        for (const row of funnelRows) if (row._id in funnel) funnel[row._id] = row.count;

        const sourceOfHire = sourceRows
            .map(r => ({ source: r._id || 'unknown', total: r.total, hired: r.hired }))
            .sort((a, b) => b.total - a.total);

        let daySum = 0, dayCount = 0;
        for (const app of hiredApps) {
            const applied = app.timeline?.find(t => t.status === 'applied')?.changedAt;
            const hired = [...(app.timeline || [])].reverse().find(t => t.status === 'hired')?.changedAt;
            if (applied && hired) {
                const days = (new Date(hired) - new Date(applied)) / (1000 * 60 * 60 * 24);
                if (days >= 0) { daySum += days; dayCount += 1; }
            }
        }
        const avgTimeToHireDays = dayCount ? Math.round((daySum / dayCount) * 10) / 10 : null;

        const totalCost = costRows.reduce((sum, j) => sum + (j.costToFill || 0), 0);
        const totalHiresWithCost = costRows.reduce((sum, j) => sum + (j.hiredCount || 0), 0);
        const costPerHire = totalHiresWithCost > 0 ? Math.round(totalCost / totalHiresWithCost) : null;

        return res.status(200).json({
            success: true,
            data: { funnel, sourceOfHire, avgTimeToHireDays, costPerHire, hiredSampleSize: dayCount },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Recruitment settings (RECRUIT_MANAGE_TEAM) ───────────────────────────────
// Job-code format + default recruiters + new-application notifications, all
// org-scoped. First real consumer of the previously-unused RECRUIT_MANAGE_TEAM
// permission.

/** GET /api/v1/job/recruitment-settings  — RECRUIT_MANAGE_TEAM.  Query: organizationID (Admin only) */
export const HandleGetRecruitmentSettings = async (req, res) => {
    try {
        const orgID = req.Role === 'Admin' ? (req.query.organizationID || req.ORGID) : req.ORGID;
        if (!orgID) return res.status(400).json({ success: false, message: 'organizationID is required' });
        if (!(await guardOrgScope(req, res, orgID))) return;

        const org = await Organization.findById(orgID)
            .select('name jobCodeConfig featuresConfig.recruitmentConfig')
            .populate('featuresConfig.recruitmentConfig.defaultRecruiterIDs', 'firstname lastname empCode')
            .lean();
        if (!org) return res.status(404).json({ success: false, message: 'Organization not found' });

        return res.status(200).json({
            success: true,
            data: {
                organizationID: orgID,
                jobCodeConfig: org.jobCodeConfig || null,
                defaultRecruiterIDs: org.featuresConfig?.recruitmentConfig?.defaultRecruiterIDs || [],
                notifyOnNewApplication: !!org.featuresConfig?.recruitmentConfig?.notifyOnNewApplication,
                sampleJobCode: buildSampleJobCode(org.jobCodeConfig, { orgName: org.name }),
            },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

/** PUT /api/v1/job/recruitment-settings  — RECRUIT_MANAGE_TEAM.  Body: { organizationID?, jobCodeConfig, defaultRecruiterIDs, notifyOnNewApplication } */
export const HandleUpdateRecruitmentSettings = async (req, res) => {
    try {
        const orgID = req.Role === 'Admin' ? (req.body.organizationID || req.ORGID) : req.ORGID;
        if (!orgID) return res.status(400).json({ success: false, message: 'organizationID is required' });
        if (!(await guardOrgScope(req, res, orgID))) return;

        const { jobCodeConfig, defaultRecruiterIDs, notifyOnNewApplication } = req.body;
        if (jobCodeConfig) {
            const segCount = (jobCodeConfig.segments || []).filter(s => s.segmentType === 'sequence').length;
            if (segCount !== 1) {
                return res.status(400).json({ success: false, message: "Job code format must contain exactly one 'sequence' segment." });
            }
        }

        const update = {};
        if (jobCodeConfig) update.jobCodeConfig = jobCodeConfig;
        if (Array.isArray(defaultRecruiterIDs)) update['featuresConfig.recruitmentConfig.defaultRecruiterIDs'] = defaultRecruiterIDs;
        if (typeof notifyOnNewApplication === 'boolean') update['featuresConfig.recruitmentConfig.notifyOnNewApplication'] = notifyOnNewApplication;

        const org = await Organization.findByIdAndUpdate(orgID, { $set: update }, { new: true })
            .select('name jobCodeConfig featuresConfig.recruitmentConfig');
        if (!org) return res.status(404).json({ success: false, message: 'Organization not found' });

        logAction(req, 'UPDATE', 'Organization', org._id, 'Organization', {}, update, 'Recruitment settings updated');
        return res.status(200).json({ success: true, message: 'Recruitment settings saved', data: org });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Bulk Excel import (ALL-OR-NONE) ──────────────────────────────────────────
// Mirrors the Team import idiom: frontend parses the sheet and POSTs JSON rows.
// Validate EVERY row first (collecting {rowNumber, reason}); if ANY row is invalid
// OR dryRun → write NOTHING (422 / 200). On commit, track created ids and roll back
// on mid-commit failure (no transaction — replica set not guaranteed).

/** POST /api/v1/job/import  — RECRUIT_CREATE.  Body: { organizationID, rows[], dryRun } */
export const HandleImportJobs = async (req, res) => {
    try {
        const { rows = [], dryRun = false } = req.body;
        if (!Array.isArray(rows) || rows.length === 0) {
            return res.status(400).json({ success: false, message: 'No rows to import.' });
        }
        if (rows.length > MAX_IMPORT_ROWS) {
            return res.status(400).json({ success: false, message: `Too many rows (${rows.length}). Max ${MAX_IMPORT_ROWS} per import.` });
        }

        // Org: from body, validated against the caller's allowed scope (admin=any, HR=own+desc).
        const { orgID, error } = await resolveCreateOrgID(req);
        if (error) return res.status(400).json({ success: false, message: error });

        // Prefetch dept/designation across the org hierarchy (self + ancestors) for name→id.
        const ancestors = await fetchAncestorOrganizationIds(orgID);
        const orgScope = [String(orgID), ...ancestors.map(String)];
        const [orgDepartments, orgDesignations] = await Promise.all([
            Department.find({ organizationID: { $in: orgScope } }).select('name organizationID').lean(),
            Designation.find({ organizationID: { $in: orgScope } }).select('name organizationID').lean(),
        ]);

        const actor = getActorRef(req);
        const errors = [];
        const resolved = [];

        rows.forEach((raw, i) => {
            const rowNumber = raw.rowNumber || i + 2; // header is row 1
            const r = {
                title: String(raw.title || '').trim(),
                location: String(raw.location || '').trim(),
                description: String(raw.description || '').trim(),
                employmentType: String(raw.employmentType || '').trim().toLowerCase(),
                workMode: String(raw.workMode || '').trim().toLowerCase(),
                visibility: String(raw.visibility || '').trim().toLowerCase(),
                department: String(raw.department || '').trim(),
                designation: String(raw.designation || '').trim(),
                skills: String(raw.skills || '').trim(),
            };
            const errs = [];
            if (!r.title) errs.push('Job Title is required');
            if (!r.location) errs.push('Location is required');
            if (!r.description) errs.push('Description is required');
            if (r.employmentType && !EMPLOYMENT_TYPES.includes(r.employmentType)) errs.push(`Employment Type must be one of: ${EMPLOYMENT_TYPES.join(', ')}`);
            if (r.workMode && !WORK_MODES.includes(r.workMode)) errs.push(`Work Mode must be one of: ${WORK_MODES.join(', ')}`);
            if (r.visibility && !['public', 'private'].includes(r.visibility)) errs.push('Visibility must be "public" or "private"');

            let departmentID = null, designationID = null;
            if (r.department) {
                const d = resolveRefByName(r.department, orgDepartments, orgScope);
                if (!d) errs.push(`Department "${r.department}" not found in this organization`);
                else departmentID = d._id;
            }
            if (r.designation) {
                const d = resolveRefByName(r.designation, orgDesignations, orgScope);
                if (!d) errs.push(`Designation "${r.designation}" not found in this organization`);
                else designationID = d._id;
            }

            const numOrUndef = (v) => (v === undefined || v === null || String(v).trim() === '' ? undefined : (Number.isNaN(Number(v)) ? NaN : Number(v)));
            const salaryMin = numOrUndef(raw.salaryMin), salaryMax = numOrUndef(raw.salaryMax);
            const expMin = numOrUndef(raw.experienceMin), expMax = numOrUndef(raw.experienceMax);
            const openings = numOrUndef(raw.numberOfOpenings);
            for (const [label, val] of [['Salary Min', salaryMin], ['Salary Max', salaryMax], ['Experience Min', expMin], ['Experience Max', expMax], ['Openings', openings]]) {
                if (Number.isNaN(val)) errs.push(`${label} must be a number`);
            }

            if (errs.length) { errors.push({ rowNumber, reason: errs.join('; ') }); return; }

            resolved.push({
                organizationID: orgID,
                title: r.title, location: r.location, description: r.description,
                employmentType: r.employmentType || 'full_time',
                workMode: r.workMode || 'onsite',
                visibility: r.visibility || 'public',
                departmentID, designationID,
                skills: r.skills ? r.skills.split(',').map(s => s.trim()).filter(Boolean) : [],
                salaryMin, salaryMax, experienceMin: expMin, experienceMax: expMax,
                numberOfOpenings: openings || 1,
                status: 'draft',
                createdBy: actor.id, createdByType: actor.type,
            });
        });

        // ALL-OR-NONE gate: any error (or dry-run) → write nothing.
        if (errors.length || dryRun) {
            return res.status(errors.length ? 422 : 200).json({
                success: errors.length === 0,
                message: errors.length
                    ? `Validation failed: ${errors.length} row(s) have issues. Fix all and re-upload.`
                    : `Looks good: ${resolved.length} job(s) ready to import.`,
                data: { errors, validCount: resolved.length, totalCount: rows.length },
            });
        }

        // Commit with manual rollback.
        const created = [];
        try {
            for (const doc of resolved) {
                doc.jobCode = await generateJobCode(doc.organizationID, { departmentId: doc.departmentID, designationId: doc.designationID });
                const job = await Job.create(doc);
                created.push(job._id);
            }
        } catch (commitErr) {
            if (created.length) { try { await Job.deleteMany({ _id: { $in: created } }); } catch { /* surfaced below */ } }
            return res.status(409).json({ success: false, message: `Import failed mid-commit and was rolled back: ${commitErr.message}` });
        }

        logAction(req, 'CREATE', 'Job', null, 'Job', {}, { imported: created.length }, `Imported ${created.length} jobs via Excel`);
        return res.status(200).json({ success: true, message: `Imported ${created.length} job(s) as drafts.`, data: { created: created.length, totalProcessed: rows.length } });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Bulk status actions (per-row tolerant) ───────────────────────────────────

/** PATCH /api/v1/job/bulk/status  — RECRUIT_EDIT.  Body: { jobIds[], action } */
export const HandleBulkJobAction = async (req, res) => {
    try {
        const { jobIds = [], action } = req.body;
        const ACTIONS = { publish: 'published', close: 'closed', archive: 'archived', submit: 'pending_approval', draft: 'draft' };
        if (!Array.isArray(jobIds) || jobIds.length === 0) return res.status(400).json({ success: false, message: 'No jobs selected.' });
        if (!ACTIONS[action]) return res.status(400).json({ success: false, message: `Invalid action. One of: ${Object.keys(ACTIONS).join(', ')}` });

        const newStatus = ACTIONS[action];
        const allowedOrgIDs = await getAllowedOrgIDs(req);
        const results = { successful: [], failed: [] };

        for (const id of jobIds) {
            try {
                if (!mongoose.Types.ObjectId.isValid(id)) { results.failed.push({ id, reason: 'Invalid id' }); continue; }
                const job = await Job.findById(id);
                if (!job) { results.failed.push({ id, reason: 'Job not found' }); continue; }
                if (allowedOrgIDs && !allowedOrgIDs.includes(String(job.organizationID))) { results.failed.push({ id, reason: 'Outside your organization scope' }); continue; }
                job.status = newStatus;
                if (newStatus === 'published' && !job.publishedAt) job.publishedAt = new Date();
                if (newStatus === 'closed') job.closedAt = new Date();
                if (newStatus === 'archived') job.archivedAt = new Date();
                await job.save();
                results.successful.push({ id, title: job.title });
            } catch (err) { results.failed.push({ id, reason: err.message }); }
        }

        logAction(req, 'UPDATE', 'Job', null, 'Job', {}, results, `Bulk ${action}: ${results.successful.length} ok, ${results.failed.length} failed`);
        return res.status(200).json({ success: true, message: `${results.successful.length} updated, ${results.failed.length} failed.`, data: results });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

/** DELETE /api/v1/job/bulk  — RECRUIT_DELETE.  Body: { jobIds[] } (skips jobs with applications) */
export const HandleBulkDeleteJobs = async (req, res) => {
    try {
        const { jobIds = [] } = req.body;
        if (!Array.isArray(jobIds) || jobIds.length === 0) return res.status(400).json({ success: false, message: 'No jobs selected.' });

        const allowedOrgIDs = await getAllowedOrgIDs(req);
        const results = { successful: [], failed: [] };

        for (const id of jobIds) {
            try {
                if (!mongoose.Types.ObjectId.isValid(id)) { results.failed.push({ id, reason: 'Invalid id' }); continue; }
                const job = await Job.findById(id);
                if (!job) { results.failed.push({ id, reason: 'Job not found' }); continue; }
                if (allowedOrgIDs && !allowedOrgIDs.includes(String(job.organizationID))) { results.failed.push({ id, reason: 'Outside your organization scope' }); continue; }
                const appCount = await JobApplication.countDocuments({ job: job._id });
                if (appCount > 0) { results.failed.push({ id, title: job.title, reason: `Has ${appCount} application(s) — archive instead` }); continue; }
                await job.deleteOne();
                results.successful.push({ id, title: job.title });
            } catch (err) { results.failed.push({ id, reason: err.message }); }
        }

        logAction(req, 'DELETE', 'Job', null, 'Job', {}, results, `Bulk delete: ${results.successful.length} ok, ${results.failed.length} failed`);
        return res.status(200).json({ success: true, message: `${results.successful.length} deleted, ${results.failed.length} skipped.`, data: results });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};
