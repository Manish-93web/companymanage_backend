import mongoose from 'mongoose';
import { saveFile } from '../utils/fileStore.js';
import { Job } from '../models/Job.model.js';
import { Candidate } from '../models/Candidate.model.js';
import { JobApplication } from '../models/JobApplication.model.js';
import { Organization } from '../models/Organization.model.js';
import { IssuedLetter } from '../models/IssuedLetter.model.js';
import { recalculateJobCounts, notifyRecruitersOnNewApplication } from './JobApplication.controller.js';
import { parseResumeBuffer } from '../utils/resumeParser.js';
import { GenerateVerificationToken } from '../utils/generateverificationtoken.js';
import { SendCareerOtpEmail } from '../mailtrap/emails.js';
import NotificationService from '../utils/NotificationService.js';
import { getModuleToggle } from '../utils/orgFeatureToggles.js';

// ─────────────────────────────────────────────────────────────────────────────
//  PUBLIC career portal — no auth. Tenant DB resolved from X-Tenant-Code header
//  (see resolveTenantDb). EVERY query is scoped by an explicit :orgId so that on
//  shared/pooled tenant DBs jobs never leak across orgs (Risk #1 in the plan).
//  Public exposure is limited to status:'published' + visibility:'public' jobs.
// ─────────────────────────────────────────────────────────────────────────────

const PUBLIC_JOB_FIELDS = 'title companyName location employmentType workMode experienceMin experienceMax salaryCurrency salaryMin salaryMax skills description responsibilities requirements benefits numberOfOpenings applicationDeadline publishedAt createdAt organizationID';

const validOrg = async (orgId) => {
    if (!orgId || !mongoose.Types.ObjectId.isValid(orgId)) return null;
    return Organization.findById(orgId).select('name featuresConfig').lean();
};

// Is recruitment enabled for this org? (org-level toggle seeded from the plan flag)
const recruitmentOn = (org) => getModuleToggle(org, 'recruitmentEnabled', { legacyPath: 'featuresConfig.recruitmentEnabled' });

// ─── Company header ───────────────────────────────────────────────────────────

/** GET /api/v1/careers/:orgId/company */
export const HandleGetCompany = async (req, res) => {
    try {
        const org = await validOrg(req.params.orgId);
        if (!org || !recruitmentOn(org)) return res.status(404).json({ success: false, message: 'Careers page not found.' });
        return res.status(200).json({ success: true, data: { _id: org._id, name: org.name } });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Public job list ────────────────────────────────────────────────────────

/** GET /api/v1/careers/:orgId/jobs  — filters: search, location, employmentType, workMode, page, limit */
export const HandleGetPublicJobs = async (req, res) => {
    try {
        const org = await validOrg(req.params.orgId);
        if (!org || !recruitmentOn(org)) return res.status(404).json({ success: false, message: 'Careers page not found.' });

        const query = {
            organizationID: org._id,
            status: 'published',
            visibility: 'public',
        };
        // Hide jobs past their deadline
        query.$or = [{ applicationDeadline: null }, { applicationDeadline: { $gte: new Date() } }];

        if (req.query.location) query.location = new RegExp(String(req.query.location).trim(), 'i');
        if (req.query.employmentType) query.employmentType = req.query.employmentType;
        if (req.query.workMode) query.workMode = req.query.workMode;
        if (req.query.search) {
            const rx = new RegExp(String(req.query.search).trim(), 'i');
            query.$and = [{ $or: [{ title: rx }, { skills: rx }, { location: rx }] }];
        }

        const page  = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 12));

        const [jobs, total] = await Promise.all([
            Job.find(query).select(PUBLIC_JOB_FIELDS).sort({ publishedAt: -1, createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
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

// ─── Public job detail ────────────────────────────────────────────────────────

/** GET /api/v1/careers/:orgId/jobs/:jobId */
export const HandleGetPublicJob = async (req, res) => {
    try {
        const org = await validOrg(req.params.orgId);
        if (!org || !recruitmentOn(org)) return res.status(404).json({ success: false, message: 'Careers page not found.' });
        if (!mongoose.Types.ObjectId.isValid(req.params.jobId)) return res.status(400).json({ success: false, message: 'Invalid job id.' });

        const job = await Job.findOne({
            _id: req.params.jobId,
            organizationID: org._id,
            status: 'published',
            visibility: 'public',
        }).select(PUBLIC_JOB_FIELDS).lean();

        if (!job) return res.status(404).json({ success: false, message: 'Job not found.' });
        return res.status(200).json({ success: true, data: job });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Email OTP ────────────────────────────────────────────────────────────────

/** POST /api/v1/careers/:orgId/otp/request  — body { email, fullName?, mobile? } */
export const HandleRequestOtp = async (req, res) => {
    try {
        const org = await validOrg(req.params.orgId);
        if (!org || !recruitmentOn(org)) return res.status(404).json({ success: false, message: 'Careers page not found.' });

        const email = String(req.body.email || '').toLowerCase().trim();
        if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
            return res.status(400).json({ success: false, message: 'A valid email is required.' });
        }

        // Resend throttle (public endpoint — anti email-bomb / row-spam): if an OTP
        // was issued < 60s ago for this email, reject. otpExpires is now+10min on issue,
        // so "issued <60s ago" == otpExpires more than (10min-60s) in the future.
        const existing = await Candidate.findOne({ organizationID: org._id, email }).select('otpExpires');
        if (existing?.otpExpires && (existing.otpExpires.getTime() - Date.now()) > (10 * 60 - 60) * 1000) {
            return res.status(429).json({ success: false, message: 'Please wait a minute before requesting another OTP.' });
        }

        const otp = GenerateVerificationToken(6);
        const otpExpires = new Date(Date.now() + 10 * 60 * 1000); // 10 min

        await Candidate.findOneAndUpdate(
            { organizationID: org._id, email },
            {
                $set: { otpCode: otp, otpExpires, emailVerified: false },
                $setOnInsert: {
                    organizationID: org._id, email,
                    fullName: req.body.fullName || email.split('@')[0],
                    mobile: req.body.mobile || '',
                },
            },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );

        await SendCareerOtpEmail(email, otp, org.name, org._id);
        return res.status(200).json({ success: true, message: 'OTP sent to your email.' });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

/** POST /api/v1/careers/:orgId/otp/verify  — body { email, otp } */
export const HandleVerifyOtp = async (req, res) => {
    try {
        const org = await validOrg(req.params.orgId);
        if (!org || !recruitmentOn(org)) return res.status(404).json({ success: false, message: 'Careers page not found.' });

        const email = String(req.body.email || '').toLowerCase().trim();
        const otp = String(req.body.otp || '').trim();

        const candidate = await Candidate.findOne({ organizationID: org._id, email });
        if (!candidate || !candidate.otpCode) return res.status(400).json({ success: false, message: 'Please request an OTP first.' });
        if (candidate.otpExpires < new Date()) return res.status(400).json({ success: false, message: 'OTP expired. Please request a new one.' });
        if (candidate.otpCode !== otp) return res.status(400).json({ success: false, message: 'Incorrect OTP.' });

        candidate.emailVerified = true;
        candidate.otpCode = null;
        candidate.otpExpires = null;
        await candidate.save();

        return res.status(200).json({ success: true, message: 'Email verified.', data: { candidateId: candidate._id } });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Apply ──────────────────────────────────────────────────────────────────

/**
 * POST /api/v1/careers/:orgId/apply  — multipart/form-data
 * file: resume   fields: jobId, fullName, email, mobile, coverLetter, expectedCtc, currentCtc, experience
 * Requires the candidate's email to be verified (recent OTP).
 */
export const HandleApply = async (req, res) => {
    try {
        const org = await validOrg(req.params.orgId);
        if (!org || !recruitmentOn(org)) return res.status(404).json({ success: false, message: 'Careers page not found.' });

        const { jobId, fullName, email: rawEmail, mobile, coverLetter, expectedCtc, currentCtc, experience } = req.body;
        const email = String(rawEmail || '').toLowerCase().trim();

        if (!jobId || !mongoose.Types.ObjectId.isValid(jobId)) return res.status(400).json({ success: false, message: 'Invalid job.' });
        if (!fullName || !email || !mobile) return res.status(400).json({ success: false, message: 'Name, email and mobile are required.' });
        if (!req.file) return res.status(400).json({ success: false, message: 'A resume file is required.' });

        // Job must belong to this org and be open
        const job = await Job.findOne({ _id: jobId, organizationID: org._id, status: 'published', visibility: 'public' });
        if (!job) return res.status(404).json({ success: false, message: 'This job is no longer accepting applications.' });

        // Candidate must have verified email via OTP
        const candidate = await Candidate.findOne({ organizationID: org._id, email });
        if (!candidate || !candidate.emailVerified) {
            return res.status(403).json({ success: false, message: 'Please verify your email with the OTP before applying.' });
        }

        // No duplicate application for this job
        const existing = await JobApplication.findOne({ job: job._id, candidateEmail: email });
        if (existing) return res.status(409).json({ success: false, message: 'You have already applied to this job.' });

        // Persist the resume (Azure Blob in prod, disk fallback) and keep the ref.
        const buffer = req.file.buffer;
        const { ref: resumeUrl } = await saveFile({
            buffer, category: 'resumes', originalname: req.file.originalname, contentType: req.file.mimetype,
        });

        // Parse the resume (best-effort) and enrich the candidate profile
        try {
            const parsed = await parseResumeBuffer(buffer, req.file.mimetype);
            const update = { resumeUrl, resumeFilename: req.file.originalname, fullName, mobile };
            if (parsed.success) {
                update.parsedData = parsed.parsedData;
                if (parsed.parsedData.qualification && !candidate.qualification) update.qualification = parsed.parsedData.qualification;
                if (parsed.parsedData.experience && !candidate.experience) update.experience = parsed.parsedData.experience;
            }
            Object.assign(candidate, update);
            await candidate.save();
        } catch { /* non-fatal: still create the application */ }

        const application = await JobApplication.create({
            job: job._id,
            organizationID: org._id,
            candidate: candidate._id,
            candidateName: fullName,
            candidateEmail: email,
            candidatePhone: mobile,
            resumeUrl,
            resumeFilename: req.file.originalname,
            coverLetter: coverLetter || '',
            expectedCtc: expectedCtc ? Number(expectedCtc) : undefined,
            currentCtc: currentCtc ? Number(currentCtc) : undefined,
            experience: experience || candidate.experience || '',
            source: 'career_portal',
        });

        await recalculateJobCounts(job._id);
        notifyRecruitersOnNewApplication({ job, application });

        return res.status(201).json({ success: true, message: 'Application submitted successfully!', data: { applicationId: application._id } });
    } catch (error) {
        if (error?.code === 11000) return res.status(409).json({ success: false, message: 'You have already applied to this job.' });
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Offer: view + respond (e-sign) ───────────────────────────────────────────

/** GET /api/v1/careers/:orgId/offer/:applicationId?email=  — candidate views their offer */
export const HandleGetOffer = async (req, res) => {
    try {
        const org = await validOrg(req.params.orgId);
        if (!org || !recruitmentOn(org)) return res.status(404).json({ success: false, message: 'Careers page not found.' });

        const email = String(req.query.email || '').toLowerCase().trim();
        const application = await JobApplication.findOne({ _id: req.params.applicationId, organizationID: org._id })
            .populate('job', 'title location');
        if (!application) return res.status(404).json({ success: false, message: 'Offer not found.' });
        if (email && application.candidateEmail !== email) return res.status(403).json({ success: false, message: 'This offer is not for you.' });
        if (!application.offer || !application.offer.offerStatus) return res.status(404).json({ success: false, message: 'No offer has been extended yet.' });

        // ── The offer LETTER, if one was issued ──
        // Served as HTML, not as a link: this route is PUBLIC (the candidate has no
        // account), so they can neither call /api/v1/letter nor authenticate to the
        // secure-file proxy for the PDF. The canonical HTML is the letter of record
        // anyway (plan §6), and it exists from the moment the letter is issued — whereas
        // `offerLetterUrl` stays null until someone opens it and the PDF materializes.
        //
        // Only an ISSUED letter is exposed. A letter still awaiting internal approval must
        // never be visible to the candidate it is about.
        let offerLetter = null;
        if (application.offer.offerLetterIssuedLetterID) {
            const letter = await IssuedLetter.findOne({
                _id: application.offer.offerLetterIssuedLetterID,
                organizationID: org._id,   // defence in depth — the id came off this application
                status: { $in: ['issued', 'materialized', 'acknowledged'] },
            }).select('referenceNumber renderedHtml issuedAt letterTypeLabel status').lean();
            if (letter) {
                offerLetter = {
                    referenceNumber: letter.referenceNumber,
                    label: letter.letterTypeLabel,
                    issuedAt: letter.issuedAt,
                    html: letter.renderedHtml,
                };
            }
        }

        return res.status(200).json({
            success: true,
            data: {
                applicationId: application._id,
                candidateName: application.candidateName,
                candidateEmail: application.candidateEmail,
                jobTitle: application.job?.title,
                location: application.job?.location,
                company: org.name,
                offer: application.offer,
                offerLetter,
            },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

/** POST /api/v1/careers/:orgId/offer/:applicationId/respond  — body { email, accept, signedName } */
export const HandleRespondOffer = async (req, res) => {
    try {
        const org = await validOrg(req.params.orgId);
        if (!org || !recruitmentOn(org)) return res.status(404).json({ success: false, message: 'Careers page not found.' });

        const email = String(req.body.email || '').toLowerCase().trim();
        const { accept, signedName } = req.body;

        // Candidate must have a verified email (OTP) to e-sign
        const candidate = await Candidate.findOne({ organizationID: org._id, email });
        if (!candidate || !candidate.emailVerified) {
            return res.status(403).json({ success: false, message: 'Verify your email with an OTP before responding.' });
        }

        const application = await JobApplication.findOne({ _id: req.params.applicationId, organizationID: org._id });
        if (!application) return res.status(404).json({ success: false, message: 'Offer not found.' });
        if (application.candidateEmail !== email) return res.status(403).json({ success: false, message: 'This offer is not for you.' });
        if (application.offer?.offerStatus !== 'sent') return res.status(400).json({ success: false, message: 'This offer can no longer be responded to.' });
        if (accept && !signedName?.trim()) return res.status(400).json({ success: false, message: 'Please type your full name to sign.' });

        application.offer.offerStatus = accept ? 'accepted' : 'declined';
        application.offer.signedName = accept ? signedName.trim() : null;
        application.offer.signedAt = accept ? new Date() : null;
        application.timeline.push({
            status: 'offer',
            note: accept ? `Offer accepted (e-signed by ${signedName.trim()})` : 'Offer declined by candidate',
            changedAt: new Date(),
        });
        await application.save();

        // ── The acceptance IS the letter's e-signature ──
        // The candidate has already proved this email with an OTP above and typed their
        // full name, which is exactly the acknowledgement the letter engine records
        // (IssuedLetter.acknowledgement, method 'otp'). Recording it here rather than
        // asking for a second signature on a second screen is the point: one consent,
        // captured once, on the document it applies to.
        //
        // A document write, not updateOne — IssuedLetter's subject rule is a PATH
        // VALIDATOR and path validators do not run on query-level writes.
        // Non-fatal: the candidate's acceptance is already recorded and must not be
        // rolled back because the letter record could not be stamped.
        if (accept && application.offer.offerLetterIssuedLetterID) {
            try {
                const letter = await IssuedLetter.findById(application.offer.offerLetterIssuedLetterID);
                // 'materialized' is not walked backwards to 'acknowledged' by accident —
                // acknowledged outranks it, so the transition is the right direction.
                if (letter && ['issued', 'materialized'].includes(letter.status)) {
                    letter.acknowledgement = {
                        ...(letter.acknowledgement?.toObject?.() || letter.acknowledgement || {}),
                        acknowledgedAt: new Date(),
                        signedName: signedName.trim(),
                        signedFromIp: String(req.ip || req.headers['x-forwarded-for'] || ''),
                        method: 'otp',
                    };
                    letter.status = 'acknowledged';
                    await letter.save();
                }
            } catch (e) {
                console.error(`[Careers] Could not record offer-letter acknowledgement:`, e.message);
            }
        }

        // ── Auto-issue any letter bound to offer.accepted (non-fatal) ──
        // The one lifecycle moment between "offer sent" and "employee created" that nobody
        // could hang a letter on. `employee.hire` is too late for anything a candidate
        // needs BEFORE their first day — joining instructions, a document checklist, a
        // pre-onboarding pack — because it waits for a human to convert the candidate.
        //
        // CANDIDATE-SUBJECT, not employee: there is no Employee row yet, which is exactly
        // why LetterType.subjectType exists. runTrigger refuses an employee-subject letter
        // here rather than rendering one with every merge field blank.
        //
        // The acceptance is already recorded and the candidate has already been told
        // "welcome aboard" — a letter failure must not undo either.
        if (accept) {
            try {
                const { runTrigger } = await import('../services/LetterTrigger.service.js');
                await runTrigger({
                    event: 'offer.accepted',
                    jobApplicationID: application._id,
                    organizationID: application.organizationID || org._id,
                    // The application, so re-submitting an acceptance cannot mint a second
                    // numbered letter for the same offer.
                    sourceID: application._id,
                    promptValues: {
                        acceptance_date: application.offer?.signedAt || new Date(),
                        effective_date: application.offer?.joiningDate || new Date(),
                        ...(application.offer?.joiningDate ? { proposed_joining: application.offer.joiningDate } : {}),
                    },
                    subjectName: application.candidateName || '',
                });
            } catch (_) { /* non-fatal — the offer is accepted either way */ }
        }

        // Signal the job owner so HR can confirm the hire (which fires the hire-bridge).
        // We intentionally do NOT auto-mark 'hired' from a public action — employee
        // creation stays a deliberate HR step.
        try {
            const job = await Job.findById(application.job).select('title createdBy createdByType organizationID').lean();
            if (job?.createdBy) {
                await NotificationService.emit({
                    type: 'info',
                    orgID: org._id,
                    title: accept ? 'Offer accepted 🎉' : 'Offer declined',
                    body: accept
                        ? `${application.candidateName} accepted the offer for ${job.title}. Mark as hired to onboard.`
                        : `${application.candidateName} declined the offer for ${job.title}.`,
                    recipients: [{ user: job.createdBy, userType: job.createdByType || 'HumanResources' }],
                    link: `/hr/dashboard/recruitment/pipeline?jobId=${application.job}`,
                    relatedModel: 'JobApplication',
                    relatedId: application._id,
                });
            }
        } catch { /* non-fatal */ }

        return res.status(200).json({ success: true, message: accept ? 'Offer accepted. Welcome aboard!' : 'Offer declined.' });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Track applications ───────────────────────────────────────────────────────

/** GET /api/v1/careers/:orgId/track?email=  — requires a verified candidate */
export const HandleTrack = async (req, res) => {
    try {
        const org = await validOrg(req.params.orgId);
        if (!org || !recruitmentOn(org)) return res.status(404).json({ success: false, message: 'Careers page not found.' });

        const email = String(req.query.email || '').toLowerCase().trim();
        const candidate = await Candidate.findOne({ organizationID: org._id, email });
        if (!candidate || !candidate.emailVerified) {
            return res.status(403).json({ success: false, message: 'Verify your email to track applications.' });
        }

        const applications = await JobApplication.find({ organizationID: org._id, candidateEmail: email })
            .populate('job', 'title location')
            .sort({ createdAt: -1 })
            .select('candidateName status job createdAt timeline');

        return res.status(200).json({ success: true, data: applications });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};
