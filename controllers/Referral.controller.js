import mongoose from 'mongoose';
import { saveFile } from '../utils/fileStore.js';
import { Job } from '../models/Job.model.js';
import { Candidate } from '../models/Candidate.model.js';
import { JobApplication } from '../models/JobApplication.model.js';
import { logAction } from '../utils/logger.js';
import { parseResumeBuffer } from '../utils/resumeParser.js';
import { recalculateJobCounts, notifyRecruitersOnNewApplication } from './JobApplication.controller.js';

// ─────────────────────────────────────────────────────────────────────────────
//  Employee self-service referral program. A logged-in Employee (any role —
//  no RECRUIT_* permission required, this is not a recruiter action) can browse
//  their org's open roles and refer someone; the application is tagged
//  source:'referral' + referredByEmployeeID so the pipeline, hire-bridge and
//  analytics all see it like any other candidate, and the referrer gets
//  notified as the application moves (see notifyReferrer in JobApplication.controller.js).
// ─────────────────────────────────────────────────────────────────────────────

/** GET /api/v1/referral/jobs — published jobs in the employee's own organization */
export const HandleListReferralJobs = async (req, res) => {
    try {
        const jobs = await Job.find({ organizationID: req.ORGID, status: 'published' })
            .select('title location employmentType workMode jobCode departmentID')
            .populate('departmentID', 'name')
            .sort({ createdAt: -1 });
        return res.status(200).json({ success: true, data: jobs });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

/** POST /api/v1/referral — Body/form-data: jobId, candidateName, candidateEmail, candidatePhone, experience?, notes?, resume? (file) */
export const HandleReferCandidate = async (req, res) => {
    try {
        const { jobId, candidateName, candidateEmail, candidatePhone, experience, notes } = req.body;
        if (!jobId || !mongoose.Types.ObjectId.isValid(jobId)) return res.status(400).json({ success: false, message: 'A valid jobId is required.' });
        if (!candidateName || !candidateEmail || !candidatePhone) return res.status(400).json({ success: false, message: 'Candidate name, email and phone are required.' });

        const email = String(candidateEmail).toLowerCase().trim();
        const phoneDigits = String(candidatePhone).replace(/[\s-]/g, '');
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ success: false, message: 'Please enter a valid email address.' });
        if (!/^\+?\d{10,15}$/.test(phoneDigits)) return res.status(400).json({ success: false, message: 'Please enter a valid phone number (10–15 digits).' });

        const job = await Job.findOne({ _id: jobId, organizationID: req.ORGID, status: 'published' });
        if (!job) return res.status(404).json({ success: false, message: 'This job is not open for referrals.' });

        const existing = await JobApplication.findOne({ job: job._id, candidateEmail: email });
        if (existing) return res.status(409).json({ success: false, message: 'This candidate has already applied/been referred for this job.' });

        let resumeUrl, resumeFilename, parsedData;
        if (req.file) {
            const saved = await saveFile({
                buffer: req.file.buffer, category: 'resumes',
                originalname: req.file.originalname, contentType: req.file.mimetype,
            });
            resumeUrl = saved.ref;
            resumeFilename = req.file.originalname;
            try {
                const parsed = await parseResumeBuffer(req.file.buffer, req.file.mimetype);
                if (parsed.success) parsedData = parsed.parsedData;
            } catch { /* best-effort parse only */ }
        }

        const candidate = await Candidate.findOneAndUpdate(
            { organizationID: job.organizationID, email },
            {
                $setOnInsert: { organizationID: job.organizationID, email, fullName: candidateName, mobile: phoneDigits },
                $set: { ...(experience ? { experience } : {}), ...(resumeUrl ? { resumeUrl, resumeFilename } : {}), ...(parsedData ? { parsedData } : {}) },
            },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );

        const application = await JobApplication.create({
            job: job._id,
            organizationID: job.organizationID,
            candidate: candidate._id,
            candidateName, candidateEmail: email, candidatePhone: phoneDigits,
            resumeUrl, resumeFilename,
            coverLetter: notes || '',
            experience: experience || '',
            status: 'applied',
            source: 'referral',
            referredByEmployeeID: req.EMid,
            timeline: [{ status: 'applied', note: 'Referred by an employee', changedBy: req.EMid, changedByType: 'Employee', changedAt: new Date() }],
        });
        await recalculateJobCounts(job._id);
        notifyRecruitersOnNewApplication({ job, application });

        logAction(req, 'CREATE', 'JobApplication', application._id, 'JobApplication', {}, application.toObject(), `${candidateName} referred for ${job.title}`);
        return res.status(201).json({ success: true, message: 'Referral submitted — thank you!', data: application });
    } catch (error) {
        if (error?.code === 11000) return res.status(409).json({ success: false, message: 'This candidate has already applied/been referred for this job.' });
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

/** GET /api/v1/referral/my — every referral this employee has made, with current pipeline status */
export const HandleGetMyReferrals = async (req, res) => {
    try {
        const referrals = await JobApplication.find({ referredByEmployeeID: req.EMid, organizationID: req.ORGID })
            .populate('job', 'title jobCode status')
            .sort({ createdAt: -1 })
            .select('candidateName candidateEmail status createdAt job');
        return res.status(200).json({ success: true, data: referrals });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};
