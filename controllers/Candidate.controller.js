import { Candidate } from '../models/Candidate.model.js';
import { JobApplication } from '../models/JobApplication.model.js';
import { guardOrgScope, resolveScopedOrgIds } from '../utils/orgScopeGuard.js';
import { logAction } from '../utils/logger.js';

// ─────────────────────────────────────────────────────────────────────────────
//  Candidate (talent pool) — a standalone, searchable database of everyone who
//  has ever applied (portal/manual/referral/campus), independent of any single
//  job's pipeline. Lets a recruiter re-target a past applicant for a new role.
// ─────────────────────────────────────────────────────────────────────────────

const getAllowedOrgIDs = async (req) => {
    if (req.Role === 'Admin') return null;
    return [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md
};

/** GET /api/v1/candidate  — RECRUIT_VIEW.  Query: search, tag, skill, minRating, page, limit */
export const HandleListCandidates = async (req, res) => {
    try {
        const allowedOrgIDs = await getAllowedOrgIDs(req);
        const query = allowedOrgIDs ? { organizationID: { $in: allowedOrgIDs } } : {};

        if (req.query.search) {
            const rx = new RegExp(String(req.query.search).trim(), 'i');
            query.$or = [{ fullName: rx }, { email: rx }, { mobile: rx }, { currentDesignation: rx }, { skills: rx }, { tags: rx }];
        }
        if (req.query.tag) query.tags = req.query.tag;
        if (req.query.skill) query.skills = req.query.skill;
        if (req.query.minRating) query.rating = { $gte: Number(req.query.minRating) || 0 };

        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));

        const [candidates, total] = await Promise.all([
            Candidate.find(query).sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit),
            Candidate.countDocuments(query),
        ]);

        // Denormalized application-count per candidate (for the list view).
        const ids = candidates.map(c => c._id);
        const counts = ids.length
            ? await JobApplication.aggregate([
                { $match: { candidate: { $in: ids } } },
                { $group: { _id: '$candidate', count: { $sum: 1 }, lastAppliedAt: { $max: '$createdAt' } } },
            ])
            : [];
        const countMap = Object.fromEntries(counts.map(c => [String(c._id), c]));
        const data = candidates.map(c => ({
            ...c.toObject(),
            applicationCount: countMap[String(c._id)]?.count || 0,
            lastAppliedAt: countMap[String(c._id)]?.lastAppliedAt || null,
        }));

        return res.status(200).json({
            success: true,
            data,
            pagination: { total, page, totalPages: Math.ceil(total / limit), limit },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

/** GET /api/v1/candidate/:id  — RECRUIT_VIEW.  Includes this candidate's full application history. */
export const HandleGetCandidate = async (req, res) => {
    try {
        const candidate = await Candidate.findById(req.params.id);
        if (!candidate) return res.status(404).json({ success: false, message: 'Candidate not found' });
        if (!(await guardOrgScope(req, res, candidate.organizationID))) return;

        const applications = await JobApplication.find({ candidate: candidate._id })
            .populate('job', 'title status jobCode')
            .sort({ createdAt: -1 });

        return res.status(200).json({ success: true, data: { candidate, applications } });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

const CANDIDATE_EDITABLE_FIELDS = ['tags', 'skills', 'rating', 'notes', 'preferredLocation', 'noticePeriod', 'noticePeriodNegotiable'];

/** PATCH /api/v1/candidate/:id  — RECRUIT_PIPELINE_MANAGE.  Body: tags/skills/rating/notes/... */
export const HandleUpdateCandidate = async (req, res) => {
    try {
        const candidate = await Candidate.findById(req.params.id);
        if (!candidate) return res.status(404).json({ success: false, message: 'Candidate not found' });
        if (!(await guardOrgScope(req, res, candidate.organizationID))) return;

        const before = candidate.toObject();
        for (const f of CANDIDATE_EDITABLE_FIELDS) {
            if (req.body[f] !== undefined) candidate[f] = req.body[f];
        }
        await candidate.save();

        logAction(req, 'UPDATE', 'Candidate', candidate._id, 'Candidate', before, candidate.toObject(), `Candidate "${candidate.fullName}" updated`);
        return res.status(200).json({ success: true, message: 'Candidate updated', data: candidate });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};
