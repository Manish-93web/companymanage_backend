import mongoose from 'mongoose';
import { Interview, INTERVIEW_RECOMMENDATIONS } from '../models/Interview.model.js';
import { JobApplication } from '../models/JobApplication.model.js';
import { Job } from '../models/Job.model.js';
import { Organization } from '../models/Organization.model.js';
import { guardOrgScope, resolveScopedOrgIds } from '../utils/orgScopeGuard.js';
import { logAction } from '../utils/logger.js';
import NotificationService from '../utils/NotificationService.js';
import { SendInterviewInviteEmail } from '../mailtrap/emails.js';

const getAllowedOrgIDs = async (req) => {
    if (req.Role === 'Admin') return null;
    return [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md
};

const getActorRef = (req) => ({
    id:   req.HRid || req.AdminId || req.EMid || req.userId,
    type: req.userType === 'Admin' ? 'Admin' : req.userType === 'Employee' ? 'Employee' : 'HumanResources',
});

const fmtWhen = (d) => new Date(d).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });

// ─── Schedule an interview ────────────────────────────────────────────────────

/** POST /api/v1/interview  — RECRUIT_PIPELINE_MANAGE */
export const HandleScheduleInterview = async (req, res) => {
    try {
        const { applicationId, scheduledAt, durationMins, mode, location, meetingLink, round, roundName, interviewers = [] } = req.body;
        if (!applicationId || !mongoose.Types.ObjectId.isValid(applicationId)) {
            return res.status(400).json({ success: false, message: 'Valid applicationId is required' });
        }
        if (!scheduledAt) return res.status(400).json({ success: false, message: 'scheduledAt is required' });

        const application = await JobApplication.findById(applicationId).populate('job', 'title organizationID');
        if (!application) return res.status(404).json({ success: false, message: 'Application not found' });
        if (!(await guardOrgScope(req, res, application.organizationID))) return;

        const actor = getActorRef(req);
        const interview = await Interview.create({
            jobApplication: application._id,
            job: application.job?._id || application.job,
            organizationID: application.organizationID,
            candidateName: application.candidateName,
            candidateEmail: application.candidateEmail,
            round: round || 1,
            roundName: roundName || '',
            scheduledAt: new Date(scheduledAt),
            durationMins: durationMins || 60,
            mode: mode || 'video',
            location: location || '',
            meetingLink: meetingLink || '',
            interviewers: Array.isArray(interviewers) ? interviewers : [],
            createdBy: actor.id,
            createdByType: actor.type,
        });

        // Move the application into the interview stage (+ timeline)
        if (application.status !== 'interview') {
            application.status = 'interview';
            application.timeline.push({ status: 'interview', note: `Interview scheduled for ${fmtWhen(scheduledAt)}`, changedBy: actor.id, changedByType: actor.type, changedAt: new Date() });
            await application.save();
        }

        // Notify interviewers (internal users) in-app/push
        const employeeRecipients = (interview.interviewers || [])
            .filter(i => i.interviewer && i.interviewerType === 'Employee')
            .map(i => ({ user: i.interviewer, userType: 'Employee' }));
        if (employeeRecipients.length) {
            NotificationService.emit({
                type: 'info',
                orgID: application.organizationID,
                title: 'Interview assigned',
                body: `${application.candidateName} — ${application.job?.title || 'role'} on ${fmtWhen(scheduledAt)}`,
                recipients: employeeRecipients,
                link: `/hr/dashboard/recruitment/pipeline?jobId=${application.job?._id || application.job}`,
                relatedModel: 'Interview',
                relatedId: interview._id,
            });
        }

        // Email the candidate (external) — branded with the org name
        const org = await Organization.findById(application.organizationID).select('name').lean();
        SendInterviewInviteEmail(application.candidateEmail, {
            candidateName: application.candidateName,
            jobTitle: application.job?.title || 'the role',
            companyName: org?.name || '',
            when: fmtWhen(scheduledAt),
            mode: interview.mode, location: interview.location, meetingLink: interview.meetingLink,
        }, application.organizationID).catch(() => {});

        logAction(req, 'CREATE', 'Interview', interview._id, 'Interview', {}, interview.toObject(), `Interview scheduled for ${application.candidateName}`);
        return res.status(201).json({ success: true, message: 'Interview scheduled', data: interview });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Interviews for an application ─────────────────────────────────────────────

/** GET /api/v1/interview/application/:applicationId  — RECRUIT_VIEW */
export const HandleGetInterviewsForApplication = async (req, res) => {
    try {
        const application = await JobApplication.findById(req.params.applicationId).select('organizationID');
        if (!application) return res.status(404).json({ success: false, message: 'Application not found' });
        if (!(await guardOrgScope(req, res, application.organizationID))) return;

        const interviews = await Interview.find({ jobApplication: application._id }).sort({ scheduledAt: 1 });
        return res.status(200).json({ success: true, data: interviews });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── List interviews (org-scoped, optional upcoming) ──────────────────────────

/** GET /api/v1/interview  — RECRUIT_VIEW.  Query: upcoming=true, status */
export const HandleListInterviews = async (req, res) => {
    try {
        const allowedOrgIDs = await getAllowedOrgIDs(req);
        const query = allowedOrgIDs ? { organizationID: { $in: allowedOrgIDs } } : {};
        if (req.query.status) query.status = req.query.status;
        if (req.query.upcoming === 'true') query.scheduledAt = { $gte: new Date() };

        const interviews = await Interview.find(query).populate('job', 'title').sort({ scheduledAt: 1 }).limit(200);
        return res.status(200).json({ success: true, data: interviews });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Update / reschedule / cancel ─────────────────────────────────────────────

/** PATCH /api/v1/interview/:id  — RECRUIT_PIPELINE_MANAGE */
export const HandleUpdateInterview = async (req, res) => {
    try {
        const interview = await Interview.findById(req.params.id);
        if (!interview) return res.status(404).json({ success: false, message: 'Interview not found' });
        if (!(await guardOrgScope(req, res, interview.organizationID))) return;

        const INTERVIEW_STATUSES = ['scheduled', 'completed', 'cancelled', 'no_show'];
        if (req.body.status !== undefined && !INTERVIEW_STATUSES.includes(req.body.status)) {
            return res.status(400).json({ success: false, message: 'Invalid interview status' });
        }
        if (req.body.interviewers !== undefined && !Array.isArray(req.body.interviewers)) {
            return res.status(400).json({ success: false, message: 'interviewers must be an array' });
        }
        const editable = ['scheduledAt', 'durationMins', 'mode', 'location', 'meetingLink', 'round', 'roundName', 'status', 'interviewers'];
        for (const f of editable) if (req.body[f] !== undefined) interview[f] = req.body[f];
        await interview.save();

        return res.status(200).json({ success: true, message: 'Interview updated', data: interview });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Submit scorecard / feedback ──────────────────────────────────────────────

/** POST /api/v1/interview/:id/feedback  — RECRUIT_PIPELINE_MANAGE.  Body: { recommendation, scores, notes, interviewerName } */
export const HandleSubmitFeedback = async (req, res) => {
    try {
        const { recommendation, scores, notes, interviewerName } = req.body;
        if (!INTERVIEW_RECOMMENDATIONS.includes(recommendation)) return res.status(400).json({ success: false, message: 'A valid recommendation is required' });

        const interview = await Interview.findById(req.params.id);
        if (!interview) return res.status(404).json({ success: false, message: 'Interview not found' });
        if (!(await guardOrgScope(req, res, interview.organizationID))) return;

        const actor = getActorRef(req);
        interview.feedback.push({
            interviewer: actor.id,
            interviewerType: actor.type,
            interviewerName: interviewerName || '',
            recommendation,
            scores: scores || {},
            notes: notes || '',
            submittedAt: new Date(),
        });
        if (interview.status === 'scheduled') interview.status = 'completed';
        await interview.save();

        return res.status(200).json({ success: true, message: 'Feedback submitted', data: interview });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};
