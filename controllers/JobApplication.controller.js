import mongoose from 'mongoose';
import { Job } from '../models/Job.model.js';
import { JobApplication, APPLICATION_STATUSES } from '../models/JobApplication.model.js';
import { Candidate } from '../models/Candidate.model.js';
import { guardOrgScope, resolveScopedOrgIds } from '../utils/orgScopeGuard.js';
import { logAction } from '../utils/logger.js';
import NotificationService from '../utils/NotificationService.js';
import { Organization } from '../models/Organization.model.js';
import { SendOfferEmail } from '../mailtrap/emails.js';
import { convertHiredApplicationToEmployee } from '../utils/hireBridge.js';

const STATUSES = APPLICATION_STATUSES; // single source: JobApplication model

// ─── helpers ──────────────────────────────────────────────────────────────────

const getAllowedOrgIDs = async (req) => {
    if (req.Role === 'Admin') return null;
    return [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md
};

const getActorRef = (req) => ({
    id:   req.HRid || req.AdminId || req.EMid || req.userId,
    type: req.userType === 'Admin' ? 'Admin' : req.userType === 'Employee' ? 'Employee' : 'HumanResources',
});

// Recompute denormalized Job counters from its applications (ported from RecruitHub).
export const recalculateJobCounts = async (jobId) => {
    const agg = await JobApplication.aggregate([
        { $match: { job: new mongoose.Types.ObjectId(jobId) } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
    ]);
    const totalApplications = agg.reduce((acc, r) => acc + r.count, 0);
    const shortlistedCount = agg.find(r => r._id === 'shortlisted')?.count || 0;
    const hiredCount = agg.find(r => r._id === 'hired')?.count || 0;
    await Job.findByIdAndUpdate(jobId, { totalApplications, shortlistedCount, hiredCount });
};

// Notify the job owner (recruiter) when a teammate moves a candidate. Fire-and-forget.
const notifyJobOwner = async ({ job, application, actor, status }) => {
    try {
        if (!job?.createdBy) return;
        if (String(job.createdBy) === String(actor.id)) return; // don't notify self
        await NotificationService.emit({
            type: 'info',
            orgID: job.organizationID,
            title: `Application moved to ${status}`,
            body: `${application.candidateName} is now "${status}" for ${job.title}.`,
            recipients: [{ user: job.createdBy, userType: job.createdByType || 'HumanResources' }],
            link: `/hr/dashboard/recruitment/pipeline?jobId=${job._id}`,
            relatedModel: 'JobApplication',
            relatedId: application._id,
        });
    } catch (e) {
        console.error('[JobApplication] notifyJobOwner error:', e.message);
    }
};

// Notify an org's configured default recruiters (Organization.featuresConfig.recruitmentConfig)
// when a new application lands — regardless of source (portal / manual / referral / campus).
// Gated on the org's own notifyOnNewApplication opt-in. Fire-and-forget, never throws.
export const notifyRecruitersOnNewApplication = async ({ job, application }) => {
    try {
        const org = await Organization.findById(job.organizationID)
            .select('featuresConfig.recruitmentConfig.notifyOnNewApplication featuresConfig.recruitmentConfig.defaultRecruiterIDs')
            .lean();
        const cfg = org?.featuresConfig?.recruitmentConfig;
        if (!cfg?.notifyOnNewApplication || !cfg.defaultRecruiterIDs?.length) return;

        const recipients = cfg.defaultRecruiterIDs.map(id => ({ user: id, userType: 'Employee' }));
        await NotificationService.emit({
            type: 'info',
            orgID: job.organizationID,
            title: 'New application received',
            body: `${application.candidateName} applied for ${job.title} (${application.source || 'portal'}).`,
            recipients,
            link: `/hr/dashboard/recruitment/pipeline?jobId=${job._id}`,
            relatedModel: 'JobApplication',
            relatedId: application._id,
        });
    } catch (e) {
        console.error('[JobApplication] notifyRecruitersOnNewApplication error:', e.message);
    }
};

// Notify the referring employee when their referral's status changes. Fire-and-forget.
const notifyReferrer = async ({ job, application, status }) => {
    try {
        if (!application.referredByEmployeeID) return;
        await NotificationService.emit({
            type: 'info',
            orgID: job.organizationID,
            title: `Your referral is now "${status}"`,
            body: `${application.candidateName} — referred by you for ${job.title} — is now "${status}".`,
            recipients: [{ user: application.referredByEmployeeID, userType: 'Employee' }],
            link: `/dashboard/refer-candidate`,
            relatedModel: 'JobApplication',
            relatedId: application._id,
        });
    } catch (e) {
        console.error('[JobApplication] notifyReferrer error:', e.message);
    }
};

// Notify every employee @mentioned in an internal note. Fire-and-forget.
const notifyMentions = async ({ job, application, note, mentionIDs }) => {
    try {
        if (!mentionIDs?.length) return;
        await NotificationService.emit({
            type: 'info',
            orgID: job.organizationID,
            title: `You were mentioned — ${application.candidateName}`,
            body: note.length > 140 ? `${note.slice(0, 140)}…` : note,
            recipients: mentionIDs.map(id => ({ user: id, userType: 'Employee' })),
            link: `/hr/dashboard/recruitment/pipeline?jobId=${job._id}`,
            relatedModel: 'JobApplication',
            relatedId: application._id,
        });
    } catch (e) {
        console.error('[JobApplication] notifyMentions error:', e.message);
    }
};

// ─── List applications (org-scoped, optional job/status filter) ───────────────

/** GET /api/v1/job-application  — RECRUIT_VIEW.  Query: jobId, status, page, limit */
export const HandleListApplications = async (req, res) => {
    try {
        const allowedOrgIDs = await getAllowedOrgIDs(req);
        const query = allowedOrgIDs ? { organizationID: { $in: allowedOrgIDs } } : {};
        if (req.query.jobId && mongoose.Types.ObjectId.isValid(req.query.jobId)) query.job = req.query.jobId;
        if (req.query.status && STATUSES.includes(req.query.status)) query.status = req.query.status;

        const page  = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));

        const [applications, total] = await Promise.all([
            JobApplication.find(query)
                .populate('job', 'title status')
                .populate('candidate', 'fullName rating tags')
                .sort({ createdAt: -1 })
                .skip((page - 1) * limit)
                .limit(limit),
            JobApplication.countDocuments(query),
        ]);

        return res.status(200).json({
            success: true,
            data: applications,
            pagination: { total, page, totalPages: Math.ceil(total / limit), limit },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Applications for one job (with per-status summary) ───────────────────────

/** GET /api/v1/job-application/job/:jobId  — RECRUIT_VIEW */
export const HandleGetApplicationsForJob = async (req, res) => {
    try {
        const job = await Job.findById(req.params.jobId);
        if (!job) return res.status(404).json({ success: false, message: 'Job not found' });
        if (!(await guardOrgScope(req, res, job.organizationID))) return;

        const applications = await JobApplication.find({ job: job._id })
            .populate('candidate', 'fullName rating tags skills')
            .sort({ matchScore: -1, createdAt: -1 });

        const summary = STATUSES.reduce((acc, s) => ({ ...acc, [s]: 0 }), {});
        for (const a of applications) summary[a.status] = (summary[a.status] || 0) + 1;

        return res.status(200).json({ success: true, data: applications, summary });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Get one application ──────────────────────────────────────────────────────

/** GET /api/v1/job-application/:id  — RECRUIT_VIEW */
export const HandleGetApplication = async (req, res) => {
    try {
        const application = await JobApplication.findById(req.params.id)
            .populate('job', 'title status organizationID departmentID designationID jobGradeID')
            .populate('candidate');
        if (!application) return res.status(404).json({ success: false, message: 'Application not found' });
        if (!(await guardOrgScope(req, res, application.organizationID))) return;

        return res.status(200).json({ success: true, data: application });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Move an application through the pipeline ─────────────────────────────────

/** PATCH /api/v1/job-application/:id/status  — RECRUIT_PIPELINE_MANAGE.  Body: { status, note } */
export const HandleUpdateApplicationStatus = async (req, res) => {
    try {
        const { status, note } = req.body;
        if (!STATUSES.includes(status)) {
            return res.status(400).json({ success: false, message: 'Invalid status' });
        }

        const application = await JobApplication.findById(req.params.id);
        if (!application) return res.status(404).json({ success: false, message: 'Application not found' });
        if (!(await guardOrgScope(req, res, application.organizationID))) return;

        const job = await Job.findById(application.job);
        const actor = getActorRef(req);
        const before = application.toObject();

        application.status = status;
        application.timeline.push({
            status,
            note: note || '',
            changedBy: actor.id,
            changedByType: actor.type,
            changedAt: new Date(),
        });
        await application.save();

        await recalculateJobCounts(application.job);

        notifyJobOwner({ job, application, actor, status });
        notifyReferrer({ job, application, status });

        // Hire-bridge: on 'hired', optionally auto-create an Employee + onboarding.
        // Gated inside on org toggle + (recruitmentEnabled AND hrmsEnabled) entitlement.
        let hireBridge = null;
        if (status === 'hired') {
            hireBridge = await convertHiredApplicationToEmployee({ job, application, actor });
            if (hireBridge?.converted) {
                application.timeline.push({ status: 'hired', note: `Converted to employee (${hireBridge.empCode})`, changedBy: actor.id, changedByType: actor.type, changedAt: new Date() });
                await application.save();
                logAction(req, 'CREATE', 'Employee', hireBridge.employeeId, 'Employee', {}, { source: 'hire-bridge', application: String(application._id) }, `Hire-bridge: ${application.candidateName} onboarded as employee ${hireBridge.empCode}`);
            } else if (hireBridge?.linked) {
                // Internal hire — linked to an existing employee, no duplicate created.
                application.timeline.push({ status: 'hired', note: `Internal hire — linked to existing employee (${hireBridge.empCode})`, changedBy: actor.id, changedByType: actor.type, changedAt: new Date() });
                await application.save();
            }
        }

        logAction(req, 'UPDATE', 'JobApplication', application._id, 'JobApplication',
            before, application.toObject(), `Application for ${application.candidateName} → ${status}`);

        return res.status(200).json({ success: true, message: `Application ${status}`, data: application, hireBridge });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Send / extend an offer ───────────────────────────────────────────────────

/**
 * POST /api/v1/job-application/:id/offer  — RECRUIT_PIPELINE_MANAGE
 * Body: { offerCtc, joiningDate }
 * Sets the application to the 'offer' stage and emails the candidate an
 * accept link to the public career portal (e-sign there).
 */
export const HandleSendOffer = async (req, res) => {
    try {
        const { offerCtc, joiningDate } = req.body;
        const application = await JobApplication.findById(req.params.id).populate('job', 'title');
        if (!application) return res.status(404).json({ success: false, message: 'Application not found' });
        if (!(await guardOrgScope(req, res, application.organizationID))) return;

        const actor = getActorRef(req);
        // This REPLACES the whole sub-document, so every field that is not about "this
        // round of the offer" has to be carried forward explicitly. The letter link is one
        // of them: an offer letter issued before the offer was extended would otherwise be
        // silently detached here, and the candidate's offer page would show no letter for
        // a letter that exists, is numbered, and is filed.
        application.offer = {
            offerCtc: offerCtc ? Number(offerCtc) : null,
            joiningDate: joiningDate ? new Date(joiningDate) : null,
            offerLetterUrl: application.offer?.offerLetterUrl || null,
            offerLetterIssuedLetterID: application.offer?.offerLetterIssuedLetterID || null,
            offerStatus: 'sent',
            signedName: null,
            signedAt: null,
        };
        application.status = 'offer';
        application.timeline.push({ status: 'offer', note: 'Offer extended', changedBy: actor.id, changedByType: actor.type, changedAt: new Date() });
        await application.save();
        await recalculateJobCounts(application.job?._id || application.job);

        // Email the candidate (external) with an accept link to the public portal.
        const tenantCode = (req.headers['x-tenant-code'] || 'main').toString();
        const base = process.env.FRONTEND_URL || process.env.CLIENT_URL || '';
        const acceptUrl = base
            ? `${base.replace(/\/$/, '')}/#/careers/${tenantCode}/${application.organizationID}/offer/${application._id}`
            : '';
        const org = await Organization.findById(application.organizationID).select('name').lean();
        SendOfferEmail(application.candidateEmail, {
            candidateName: application.candidateName,
            jobTitle: application.job?.title || 'the role',
            companyName: org?.name || '',
            offerCtc: application.offer.offerCtc,
            joiningDate: application.offer.joiningDate,
            acceptUrl,
        }, application.organizationID).catch(() => {});

        logAction(req, 'UPDATE', 'JobApplication', application._id, 'JobApplication', {}, application.toObject(), `Offer sent to ${application.candidateName}`);
        return res.status(200).json({ success: true, message: 'Offer sent', data: application });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Manually add a candidate + application to a job ──────────────────────────

/** POST /api/v1/job-application  — RECRUIT_PIPELINE_MANAGE.  Recruiter adds a candidate directly. */
export const HandleAddCandidate = async (req, res) => {
    try {
        const { jobId, candidateName, candidateEmail, candidatePhone, currentCtc, expectedCtc, experience, coverLetter, resumeUrl, status } = req.body;
        if (!jobId || !mongoose.Types.ObjectId.isValid(jobId)) return res.status(400).json({ success: false, message: 'A valid jobId is required.' });
        if (!candidateName || !candidateEmail || !candidatePhone) return res.status(400).json({ success: false, message: 'Candidate name, email and phone are required.' });
        const email = String(candidateEmail).toLowerCase().trim();
        const phoneDigits = String(candidatePhone).replace(/[\s-]/g, '');
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ success: false, message: 'Please enter a valid email address.' });
        if (!/^\+?\d{10,15}$/.test(phoneDigits)) return res.status(400).json({ success: false, message: 'Please enter a valid phone number (10–15 digits).' });

        const job = await Job.findById(jobId);
        if (!job) return res.status(404).json({ success: false, message: 'Job not found.' });
        if (!(await guardOrgScope(req, res, job.organizationID))) return;

        const dupApp = await JobApplication.findOne({ job: job._id, candidateEmail: email });
        if (dupApp) return res.status(409).json({ success: false, message: 'This candidate has already applied to this job.' });

        const initialStatus = APPLICATION_STATUSES.includes(status) ? status : 'applied';
        const actor = getActorRef(req);

        // Upsert into the talent pool (one Candidate per org+email).
        const candidate = await Candidate.findOneAndUpdate(
            { organizationID: job.organizationID, email },
            {
                $setOnInsert: { organizationID: job.organizationID, email, fullName: candidateName, mobile: phoneDigits },
                $set: {
                    ...(experience ? { experience } : {}),
                    ...(expectedCtc ? { expectedCtc: Number(expectedCtc) } : {}),
                    ...(currentCtc ? { currentCtc: Number(currentCtc) } : {}),
                    ...(resumeUrl ? { resumeUrl } : {}),
                },
            },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );

        const application = await JobApplication.create({
            job: job._id,
            organizationID: job.organizationID,
            candidate: candidate._id,
            candidateName, candidateEmail: email, candidatePhone: phoneDigits,
            resumeUrl: resumeUrl || undefined,
            coverLetter: coverLetter || '',
            expectedCtc: expectedCtc ? Number(expectedCtc) : undefined,
            currentCtc: currentCtc ? Number(currentCtc) : undefined,
            experience: experience || '',
            status: initialStatus,
            source: 'manual',
            timeline: [{ status: initialStatus, note: 'Added manually by recruiter', changedBy: actor.id, changedByType: actor.type, changedAt: new Date() }],
        });
        await recalculateJobCounts(job._id);
        notifyRecruitersOnNewApplication({ job, application });

        logAction(req, 'CREATE', 'JobApplication', application._id, 'JobApplication', {}, application.toObject(), `Candidate ${candidateName} added to ${job.title}`);
        return res.status(201).json({ success: true, message: 'Candidate added.', data: application });
    } catch (error) {
        if (error?.code === 11000) return res.status(409).json({ success: false, message: 'This candidate has already applied to this job.' });
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Campus / bulk hiring drive — add many candidates to one job in one go ────
// Per-row tolerant (a bad row shouldn't block the other 200 in a walk-in drive).

/** POST /api/v1/job-application/bulk-add  — RECRUIT_PIPELINE_MANAGE.  Body: { jobId, driveName?, candidates: [{name,email,phone,experience?}] } */
export const HandleBulkAddCandidates = async (req, res) => {
    try {
        const { jobId, driveName = '', candidates = [] } = req.body;
        if (!jobId || !mongoose.Types.ObjectId.isValid(jobId)) return res.status(400).json({ success: false, message: 'A valid jobId is required.' });
        if (!Array.isArray(candidates) || candidates.length === 0) return res.status(400).json({ success: false, message: 'No candidates to add.' });
        if (candidates.length > 500) return res.status(400).json({ success: false, message: `Too many rows (${candidates.length}). Max 500 per batch.` });

        const job = await Job.findById(jobId);
        if (!job) return res.status(404).json({ success: false, message: 'Job not found.' });
        if (!(await guardOrgScope(req, res, job.organizationID))) return;

        const actor = getActorRef(req);
        const results = { successful: [], failed: [] };

        for (const [i, raw] of candidates.entries()) {
            const rowNumber = i + 1;
            try {
                const name = String(raw.name || raw.candidateName || '').trim();
                const email = String(raw.email || raw.candidateEmail || '').toLowerCase().trim();
                const phoneDigits = String(raw.phone || raw.candidatePhone || '').replace(/[\s-]/g, '');
                if (!name) { results.failed.push({ rowNumber, reason: 'Name is required' }); continue; }
                if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { results.failed.push({ rowNumber, name, reason: 'Invalid email' }); continue; }
                if (!/^\+?\d{10,15}$/.test(phoneDigits)) { results.failed.push({ rowNumber, name, reason: 'Invalid phone (10–15 digits)' }); continue; }

                const dup = await JobApplication.findOne({ job: job._id, candidateEmail: email });
                if (dup) { results.failed.push({ rowNumber, name, reason: 'Already applied to this job' }); continue; }

                const candidate = await Candidate.findOneAndUpdate(
                    { organizationID: job.organizationID, email },
                    { $setOnInsert: { organizationID: job.organizationID, email, fullName: name, mobile: phoneDigits }, $set: { ...(raw.experience ? { experience: raw.experience } : {}) } },
                    { upsert: true, new: true, setDefaultsOnInsert: true }
                );

                const application = await JobApplication.create({
                    job: job._id,
                    organizationID: job.organizationID,
                    candidate: candidate._id,
                    candidateName: name, candidateEmail: email, candidatePhone: phoneDigits,
                    experience: raw.experience || '',
                    status: 'applied',
                    source: 'campus',
                    driveName: driveName || job.driveName || '',
                    timeline: [{ status: 'applied', note: `Added via bulk drive${driveName ? ` (${driveName})` : ''}`, changedBy: actor.id, changedByType: actor.type, changedAt: new Date() }],
                });
                results.successful.push({ rowNumber, name, applicationId: application._id });
            } catch (err) {
                results.failed.push({ rowNumber, reason: err?.code === 11000 ? 'Already applied to this job' : err.message });
            }
        }

        if (results.successful.length) await recalculateJobCounts(job._id);

        logAction(req, 'CREATE', 'JobApplication', null, 'JobApplication', {}, results, `Bulk drive add: ${results.successful.length} ok, ${results.failed.length} failed`);
        return res.status(200).json({ success: true, message: `${results.successful.length} added, ${results.failed.length} failed.`, data: results });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Bulk status change (per-row tolerant) ───────────────────────────────────

/** PATCH /api/v1/job-application/bulk/status  — RECRUIT_PIPELINE_MANAGE.  Body: { applicationIDs[], status, note } */
export const HandleBulkApplicationStatus = async (req, res) => {
    try {
        const { applicationIDs = [], status, note } = req.body;
        if (!Array.isArray(applicationIDs) || applicationIDs.length === 0) return res.status(400).json({ success: false, message: 'No applications selected.' });
        if (!STATUSES.includes(status)) return res.status(400).json({ success: false, message: `Invalid status. One of: ${STATUSES.join(', ')}` });

        const allowedOrgIDs = await getAllowedOrgIDs(req);
        const actor = getActorRef(req);
        const results = { successful: [], failed: [] };
        const touchedJobs = new Set();

        for (const id of applicationIDs) {
            try {
                if (!mongoose.Types.ObjectId.isValid(id)) { results.failed.push({ id, reason: 'Invalid id' }); continue; }
                const app = await JobApplication.findById(id);
                if (!app) { results.failed.push({ id, reason: 'Application not found' }); continue; }
                if (allowedOrgIDs && !allowedOrgIDs.includes(String(app.organizationID))) { results.failed.push({ id, reason: 'Outside your organization scope' }); continue; }
                app.status = status;
                app.timeline.push({ status, note: note || 'Bulk update', changedBy: actor.id, changedByType: actor.type, changedAt: new Date() });
                await app.save();
                touchedJobs.add(String(app.job));
                results.successful.push({ id, candidate: app.candidateName });
            } catch (err) { results.failed.push({ id, reason: err.message }); }
        }

        // Recompute counters for every affected job once.
        for (const jobId of touchedJobs) { try { await recalculateJobCounts(jobId); } catch { /* non-fatal */ } }
        // NOTE: bulk 'hired' intentionally does NOT fire the hire-bridge (that stays a
        // deliberate single-candidate action) — bulk is for pipeline housekeeping.

        logAction(req, 'UPDATE', 'JobApplication', null, 'JobApplication', {}, results, `Bulk → ${status}: ${results.successful.length} ok, ${results.failed.length} failed`);
        return res.status(200).json({ success: true, message: `${results.successful.length} moved to ${status}, ${results.failed.length} failed.`, data: results });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Add an internal note ─────────────────────────────────────────────────────

/** POST /api/v1/job-application/:id/notes  — RECRUIT_PIPELINE_MANAGE.  Body: { note, mentions? } */
export const HandleAddInternalNote = async (req, res) => {
    try {
        const { note, mentions = [] } = req.body;
        if (!note || !note.trim()) return res.status(400).json({ success: false, message: 'note is required' });

        const application = await JobApplication.findById(req.params.id);
        if (!application) return res.status(404).json({ success: false, message: 'Application not found' });
        if (!(await guardOrgScope(req, res, application.organizationID))) return;

        const mentionIDs = Array.isArray(mentions) ? mentions.filter(id => mongoose.Types.ObjectId.isValid(id)) : [];
        const actor = getActorRef(req);
        application.internalNotes.push({
            note: note.trim(),
            addedBy: actor.id,
            addedByType: actor.type,
            addedAt: new Date(),
            mentions: mentionIDs,
        });
        await application.save();

        if (mentionIDs.length) {
            const job = await Job.findById(application.job).select('title organizationID');
            if (job) notifyMentions({ job, application, note: note.trim(), mentionIDs });
        }

        return res.status(200).json({ success: true, message: 'Note added', data: application.internalNotes });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};
