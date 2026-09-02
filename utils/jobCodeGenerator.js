import { Job } from '../models/Job.model.js';
import { Organization } from '../models/Organization.model.js';
import { Department } from '../models/Department.model.js';
import { Designation } from '../models/Designation.model.js';
import { resolveSegment } from './empCodeGenerator.js';

// ─────────────────────────────────────────────────────────────────────────────
//  generateJobCode — a human-readable, per-org CONFIGURABLE requisition id
//  ("JOB0001" by default, but every company can define its own segments the
//  same way they configure Employee Codes — see Organization.jobCodeConfig).
//  Mirrors utils/empCodeGenerator.js's segment/collision model; simplified
//  (no group-wide-uniqueness / bulk-renumber layer since job codes don't show
//  up on external legal documents the way payslip empCodes do).
// ─────────────────────────────────────────────────────────────────────────────

const DEFAULT_CONFIG = {
    segments: [
        { segmentType: 'static', value: 'JOB' },
        { segmentType: 'sequence', value: '' },
    ],
    separator: '',
    sequencePadLength: 4,
    sequenceStartFrom: 1,
    sequenceScope: 'organization',
};

export const buildSampleJobCode = (cfg, { orgName = '' } = {}) => {
    const config = (cfg && Array.isArray(cfg.segments) && cfg.segments.length) ? cfg : DEFAULT_CONFIG;
    const { segments, separator = '', sequencePadLength = 4, sequenceStartFrom = 1 } = config;
    const ctx = { org: { name: orgName }, dept: { code: 'DEV' }, design: { code: 'ENG' }, now: new Date() };
    const seqStr = String(sequenceStartFrom || 1).padStart(sequencePadLength || 4, '0');
    const parts = segments.map(s => s.segmentType === 'sequence' ? seqStr : resolveSegment(s, ctx)).filter(Boolean);
    return parts.join(separator);
};

export const generateJobCode = async (organizationId, options = {}) => {
    const { departmentId, designationId } = options;

    try {
        const org = await Organization.findById(organizationId).select('name jobCodeConfig').lean();
        const cfg = org?.jobCodeConfig?.segments?.length ? org.jobCodeConfig : DEFAULT_CONFIG;
        const {
            segments,
            separator = '',
            sequencePadLength = 4,
            sequenceStartFrom = 1,
            sequenceScope = 'organization',
        } = cfg;

        const needsDept = segments.some(s => s.segmentType === 'deptCode');
        const needsDesign = segments.some(s => s.segmentType === 'designCode');

        const [deptRaw, designRaw] = await Promise.all([
            needsDept && departmentId ? Department.findById(departmentId).select('name code parentDepartment').lean() : null,
            needsDesign && designationId ? Designation.findById(designationId).select('name code parentDesignation').lean() : null,
        ]);

        let dept = deptRaw;
        let design = designRaw;
        if (deptRaw && !deptRaw.code && deptRaw.parentDepartment) {
            const parent = await Department.findById(deptRaw.parentDepartment).select('code').lean();
            dept = { ...deptRaw, parentCode: parent?.code || '' };
        }
        if (designRaw && !designRaw.code && designRaw.parentDesignation) {
            const parent = await Designation.findById(designRaw.parentDesignation).select('code').lean();
            design = { ...designRaw, parentCode: parent?.code || '' };
        }

        const context = { org, dept, design, now: new Date() };
        const resolved = segments.map(seg => ({
            segmentType: seg.segmentType,
            text: seg.segmentType !== 'sequence' ? resolveSegment(seg, context) : null,
        }));

        const seqIdx = resolved.findIndex(s => s.segmentType === 'sequence');
        const beforeParts = resolved.slice(0, seqIdx).map(s => s.text).filter(Boolean);
        const afterParts = resolved.slice(seqIdx + 1).map(s => s.text).filter(Boolean);
        const joinedBefore = beforeParts.join(separator);
        const joinedAfter = afterParts.join(separator);

        const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const sepLead = joinedBefore ? escapeRegex(separator) : '';
        const sepTrail = joinedAfter ? escapeRegex(separator) : '';
        const codeRegex = new RegExp(`^${escapeRegex(joinedBefore)}${sepLead}(\\d+)${sepTrail}${escapeRegex(joinedAfter)}$`);

        const scopeFilter = { organizationID: organizationId };
        if (sequenceScope === 'department' && departmentId) {
            if (deptRaw && !deptRaw.code && deptRaw.parentDepartment) {
                const siblings = await Department.find({ parentDepartment: deptRaw.parentDepartment }).select('_id').lean();
                scopeFilter.departmentID = { $in: [deptRaw.parentDepartment, ...siblings.map(s => s._id)] };
            } else {
                const subs = await Department.find({ parentDepartment: departmentId }).select('_id').lean();
                scopeFilter.departmentID = subs.length ? { $in: [departmentId, ...subs.map(s => s._id)] } : departmentId;
            }
        } else if (sequenceScope === 'designation' && designationId) {
            if (designRaw && !designRaw.code && designRaw.parentDesignation) {
                const siblings = await Designation.find({ parentDesignation: designRaw.parentDesignation }).select('_id').lean();
                scopeFilter.designationID = { $in: [designRaw.parentDesignation, ...siblings.map(s => s._id)] };
            } else {
                const subs = await Designation.find({ parentDesignation: designationId }).select('_id').lean();
                scopeFilter.designationID = subs.length ? { $in: [designationId, ...subs.map(s => s._id)] } : designationId;
            }
        }

        const existing = await Job.find({ ...scopeFilter, jobCode: { $exists: true, $nin: [null, ''] } })
            .select('jobCode')
            .lean();

        let maxIndex = (sequenceStartFrom || 1) - 1;
        for (const job of existing) {
            const match = codeRegex.exec(job.jobCode);
            if (!match) continue;
            const numeric = parseInt(match[1], 10);
            if (Number.isFinite(numeric) && numeric > maxIndex) maxIndex = numeric;
        }

        let nextIndex = maxIndex + 1;
        for (let attempt = 0; attempt < 200; attempt++) {
            const seqStr = String(nextIndex).padStart(sequencePadLength, '0');
            const parts = resolved.map(s => s.segmentType === 'sequence' ? seqStr : s.text).filter(Boolean);
            const code = parts.join(separator);

            const collision = await Job.findOne({ organizationID: organizationId, jobCode: code }).select('_id').lean();
            if (!collision) return code;
            nextIndex++;
        }

        return `JOB${Date.now().toString().slice(-6)}`;
    } catch {
        return `JOB${Date.now().toString().slice(-6)}`;
    }
};
