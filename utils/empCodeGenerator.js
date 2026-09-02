import { Employee } from '../models/Employee.model.js';
import { Organization } from '../models/Organization.model.js';
import { Department } from '../models/Department.model.js';
import { Designation } from '../models/Designation.model.js';
import { resolveInheritedOrgFlag, fetchEntireTreeIds } from './hierarchy.js';

// Fallback config — mirrors the legacy hardcoded EMP0001 behaviour
const DEFAULT_CONFIG = {
    segments: [
        { segmentType: 'static', value: 'EMP' },
        { segmentType: 'sequence', value: '' }
    ],
    separator: '',
    sequencePadLength: 4,
    sequenceStartFrom: 1,
    sequenceScope: 'organization'
};

/**
 * Resolve a single non-sequence segment to a string.
 * Falls back gracefully when the referenced entity is not available.
 */
export const resolveSegment = (seg, { org, dept, design, now }) => {
    switch (seg.segmentType) {
        case 'static':
            return (seg.value || '').toUpperCase();
        case 'orgCode':
            return (org?.name || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 4);
        case 'deptCode':
            if (dept?.code) return dept.code.toUpperCase();
            // Hierarchy fallback: sub-dept inherits parent's code if its own code is empty
            if (dept?.parentCode) return dept.parentCode.toUpperCase();
            return (dept?.name || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 3);
        case 'designCode':
            if (design?.code) return design.code.toUpperCase();
            if (design?.parentCode) return design.parentCode.toUpperCase();
            return (design?.name || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 3);
        case 'year':
            return String((now || new Date()).getFullYear()).slice(-2);
        case 'month':
            return String((now || new Date()).getMonth() + 1).padStart(2, '0');
        default:
            return '';
    }
};

/**
 * Build a representative sample code for a config — used to detect whether two companies'
 * formats would collide (they clash iff their sample codes are equal). Mirrors the client-side
 * preview: fixed DEV/ENG dept/design placeholders + the start sequence. The only per-company
 * varying input is `orgName` (feeds the orgCode segment).
 */
export const buildSampleCode = (cfg, { orgName = '' } = {}) => {
    const config = (cfg && Array.isArray(cfg.segments) && cfg.segments.length) ? cfg : DEFAULT_CONFIG;
    const { segments, separator = '', sequencePadLength = 4, sequenceStartFrom = 1 } = config;
    const ctx = { org: { name: orgName }, dept: { code: 'DEV' }, design: { code: 'ENG' }, now: new Date() };
    const seqStr = String(sequenceStartFrom || 1).padStart(sequencePadLength || 4, '0');
    const parts = segments.map(s => s.segmentType === 'sequence' ? seqStr : resolveSegment(s, ctx)).filter(Boolean);
    return parts.join(separator);
};

/**
 * Generate the next unique employee code for the given organization.
 *
 * @param {string|ObjectId} organizationId
 * @param {object} [options]
 * @param {string|ObjectId} [options.departmentId]   - needed when config uses deptCode or dept scope
 * @param {string|ObjectId} [options.designationId]  - needed when config uses designCode or design scope
 * @param {ClientSession}   [options.session]        - all-or-none bulk imports: makes the
 *   max-sequence scan and collision check see employees created earlier in the SAME
 *   uncommitted transaction, so two blank-empCode rows in one batch don't collide.
 * @returns {Promise<string>}
 */
export const generateEmployeeCode = async (organizationId, options = {}) => {
    const { departmentId, designationId, session = null } = options;

    try {
        // Load org with its config
        const org = await Organization.findById(organizationId).select('name empCodeConfig').lean();
        const cfg = org?.empCodeConfig?.segments?.length ? org.empCodeConfig : DEFAULT_CONFIG;

        // Group-wide uniqueness (opt-in per group, inherited from the root). When ON, the
        // final collision check spans the whole org tree so no two employees anywhere in the
        // group can share a code. The max-sequence scan below stays per-org, so each company
        // keeps its own independent numbering — the widened scope is only a safety net on top
        // of the config rule that grouped formats must carry a distinguishing (orgCode) segment.
        const groupUnique = await resolveInheritedOrgFlag(organizationId, 'enforceGroupUniqueEmpCodes', false);
        const collisionOrgIds = groupUnique ? await fetchEntireTreeIds(organizationId) : [organizationId];

        const {
            segments,
            separator = '',
            sequencePadLength = 4,
            sequenceStartFrom = 1,
            sequenceScope = 'organization'
        } = cfg;

        // Load dept / design only if segments require them
        const needsDept = segments.some(s => s.segmentType === 'deptCode');
        const needsDesign = segments.some(s => s.segmentType === 'designCode');

        const [deptRaw, designRaw] = await Promise.all([
            needsDept && departmentId ? Department.findById(departmentId).select('name code parentDepartment').lean() : null,
            needsDesign && designationId ? Designation.findById(designationId).select('name code parentDesignation').lean() : null
        ]);

        // Hierarchy fallback — fetch parent code if child's code is empty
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

        // Pre-resolve all non-sequence segments
        const resolved = segments.map(seg => ({
            segmentType: seg.segmentType,
            text: seg.segmentType !== 'sequence' ? resolveSegment(seg, context) : null
        }));

        // Split resolved segments around the sequence so we know what surrounds the number.
        // We need this to (a) build a regex that anchors the sequence on both sides,
        // and (b) extract the actual sequence digits from existing codes — without it,
        // numeric segments like year/month adjacent to the sequence would corrupt the count.
        const seqIdx = resolved.findIndex(s => s.segmentType === 'sequence');
        const beforeParts = resolved.slice(0, seqIdx).map(s => s.text).filter(Boolean);
        const afterParts  = resolved.slice(seqIdx + 1).map(s => s.text).filter(Boolean);
        const joinedBefore = beforeParts.join(separator);
        const joinedAfter  = afterParts.join(separator);

        const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const sepLead  = joinedBefore ? escapeRegex(separator) : '';
        const sepTrail = joinedAfter  ? escapeRegex(separator) : '';
        const codeRegex = new RegExp(
            `^${escapeRegex(joinedBefore)}${sepLead}(\\d+)${sepTrail}${escapeRegex(joinedAfter)}$`
        );

        // Narrow the search scope for max-sequence calculation.
        // Hierarchy rollup: when a sub-dept/desig has no own code and inherits its parent's,
        // roll the scope up to include parent + all sibling subs so the counter is shared
        // (otherwise two sub-depts both inheriting "ENG" would each restart at 0001).
        const scopeFilter = { organizationID: organizationId };
        if (sequenceScope === 'department' && departmentId) {
            if (deptRaw && !deptRaw.code && deptRaw.parentDepartment) {
                const siblings = await Department.find({ parentDepartment: deptRaw.parentDepartment }).select('_id').lean();
                scopeFilter.department = { $in: [deptRaw.parentDepartment, ...siblings.map(s => s._id)] };
            } else {
                // If dept IS a parent, roll down to include its own sub-depts (same unified counter)
                const subs = await Department.find({ parentDepartment: departmentId }).select('_id').lean();
                scopeFilter.department = subs.length ? { $in: [departmentId, ...subs.map(s => s._id)] } : departmentId;
            }
        } else if (sequenceScope === 'designation' && designationId) {
            if (designRaw && !designRaw.code && designRaw.parentDesignation) {
                const siblings = await Designation.find({ parentDesignation: designRaw.parentDesignation }).select('_id').lean();
                scopeFilter.designation = { $in: [designRaw.parentDesignation, ...siblings.map(s => s._id)] };
            } else {
                const subs = await Designation.find({ parentDesignation: designationId }).select('_id').lean();
                scopeFilter.designation = subs.length ? { $in: [designationId, ...subs.map(s => s._id)] } : designationId;
            }
        }

        // Find the highest sequence already used under this prefix+scope
        const existing = await Employee.find({
            ...scopeFilter,
            empCode: { $exists: true, $nin: [null, ''] }
        }).session(session).select('empCode').lean();

        let maxIndex = (sequenceStartFrom || 1) - 1;
        for (const emp of existing) {
            if (!emp.empCode) continue;
            // Anchor on the full template so codes from a different format are skipped
            // and the sequence digits are isolated from surrounding numeric segments.
            const match = codeRegex.exec(emp.empCode);
            if (!match) continue;
            const numeric = parseInt(match[1], 10);
            if (Number.isFinite(numeric) && numeric > maxIndex) maxIndex = numeric;
        }

        // Find the next available code (collision-safe)
        let nextIndex = maxIndex + 1;
        for (let attempt = 0; attempt < 200; attempt++) {
            const seqStr = String(nextIndex).padStart(sequencePadLength, '0');
            const parts = resolved
                .map(s => s.segmentType === 'sequence' ? seqStr : s.text)
                .filter(Boolean);
            const code = parts.join(separator);

            const collision = await Employee.findOne({
                organizationID: { $in: collisionOrgIds },
                empCode: code
            }).session(session).select('_id').lean();

            if (!collision) return code;
            nextIndex++;
        }

        // Last-resort fallback — should never be reached in practice
        return `EMP${Date.now().toString().slice(-6)}`;
    } catch (_err) {
        return `EMP${Date.now().toString().slice(-6)}`;
    }
};

/**
 * Re-generate employee codes for EVERY existing employee in an organization under a
 * (possibly not-yet-saved) config. Used by the "also update existing employees"
 * option on the Employee Code Format dialog.
 *
 * Only ACTIVE employees are renumbered; Inactive/Suspend/Block employees keep their codes
 * (which are reserved so active codes never collide with them).
 *
 * Numbering is deterministic: within each scope group (org / dept / designation), active
 * employees are ordered by joiningDate → createdAt → _id and assigned a contiguous sequence
 * starting at `sequenceStartFrom`. The earliest joiner gets the lowest number.
 *
 * @param {string|ObjectId} organizationId
 * @param {object}  [opts]
 * @param {object}  [opts.config]   - a full empCodeConfig to apply (defaults to the org's saved config)
 * @param {boolean} [opts.dryRun]   - true → compute old→new only, do NOT write (default true)
 * @returns {Promise<{organizationId, orgName, total, changed, changes}>}
 */
export const renumberOrganizationEmployees = async (organizationId, { config = null, dryRun = true } = {}) => {
    const org = await Organization.findById(organizationId).select('name empCodeConfig').lean();
    if (!org) throw new Error('Organization not found');

    const cfg = (config && Array.isArray(config.segments) && config.segments.length)
        ? config
        : (org.empCodeConfig?.segments?.length ? org.empCodeConfig : DEFAULT_CONFIG);

    const {
        segments,
        separator = '',
        sequencePadLength = 4,
        sequenceStartFrom = 1,
        sequenceScope = 'organization'
    } = cfg;

    if (segments.filter(s => s.segmentType === 'sequence').length !== 1) {
        throw new Error("Config must contain exactly one 'sequence' segment");
    }

    const needsDept = segments.some(s => s.segmentType === 'deptCode') || sequenceScope === 'department';
    const needsDesign = segments.some(s => s.segmentType === 'designCode') || sequenceScope === 'designation';

    const employees = await Employee.find({ organizationID: organizationId })
        .select('firstname lastname empCode department designation joiningDate status createdAt')
        .lean();

    const emptyResult = { organizationId: String(organizationId), orgName: org.name, total: 0, changed: 0, changes: [] };
    if (!employees.length) return emptyResult;

    // Renumber ONLY Active employees. Inactive / Suspend / Block employees keep their existing
    // codes untouched — those codes may live on exit paperwork, F&F, or historical documents.
    const activeEmployees = employees.filter(e => e.status === 'Active');
    if (!activeEmployees.length) return emptyResult;

    // Preload referenced dept/design docs (+ parent code for hierarchy fallback)
    const buildEntityMap = async (Model, parentField, ids) => {
        const map = new Map();
        if (!ids.length) return map;
        const docs = await Model.find({ _id: { $in: ids } }).select(`name code ${parentField}`).lean();
        const needParents = docs.filter(d => !d.code && d[parentField]).map(d => d[parentField]);
        const parentMap = new Map();
        if (needParents.length) {
            const parents = await Model.find({ _id: { $in: needParents } }).select('code').lean();
            parents.forEach(p => parentMap.set(String(p._id), p.code || ''));
        }
        docs.forEach(d => map.set(String(d._id), {
            ...d,
            parentCode: (!d.code && d[parentField]) ? (parentMap.get(String(d[parentField])) || '') : ''
        }));
        return map;
    };

    const deptMap = needsDept
        ? await buildEntityMap(Department, 'parentDepartment', [...new Set(activeEmployees.filter(e => e.department).map(e => String(e.department)))])
        : new Map();
    const designMap = needsDesign
        ? await buildEntityMap(Designation, 'parentDesignation', [...new Set(activeEmployees.filter(e => e.designation).map(e => String(e.designation)))])
        : new Map();

    const now = new Date();

    // Scope group key — hierarchy rollup: a child inheriting its parent's code shares the parent's counter
    const scopeKeyFor = (emp) => {
        if (sequenceScope === 'department') {
            const d = emp.department ? deptMap.get(String(emp.department)) : null;
            if (d && !d.code && d.parentDepartment) return `dept:${String(d.parentDepartment)}`;
            return `dept:${emp.department ? String(emp.department) : 'none'}`;
        }
        if (sequenceScope === 'designation') {
            const d = emp.designation ? designMap.get(String(emp.designation)) : null;
            if (d && !d.code && d.parentDesignation) return `design:${String(d.parentDesignation)}`;
            return `design:${emp.designation ? String(emp.designation) : 'none'}`;
        }
        return 'org';
    };

    const timeOf = (e) => {
        if (e.joiningDate) return new Date(e.joiningDate).getTime();
        if (e.createdAt) return new Date(e.createdAt).getTime();
        return 0;
    };
    const sorted = [...activeEmployees].sort((a, b) => {
        const ta = timeOf(a), tb = timeOf(b);
        if (ta !== tb) return ta - tb;
        return String(a._id).localeCompare(String(b._id));
    });

    const codeFor = (emp, seqNumber) => {
        const dept = emp.department ? deptMap.get(String(emp.department)) : null;
        const design = emp.designation ? designMap.get(String(emp.designation)) : null;
        const ctx = { org, dept, design, now };
        const seqStr = String(seqNumber).padStart(sequencePadLength, '0');
        const parts = segments
            .map(seg => seg.segmentType === 'sequence' ? seqStr : resolveSegment(seg, ctx))
            .filter(Boolean);
        return parts.join(separator);
    };

    const counters = new Map();
    // Guarantees org-level uniqueness even when the template can't distinguish two scope
    // groups — e.g. "Per Department" scope with no Dept Code segment would otherwise give
    // both Dept A #1 and Dept B #1 the code EMP0001 and blow the {organizationID, empCode}
    // unique index. Mirrors the live generator's collision loop.
    const usedCodes = new Set();

    // Inactive / Suspend / Block employees keep their current codes → reserve them so a
    // renumbered Active employee is never assigned a code an inactive colleague still holds.
    employees.forEach(e => { if (e.status !== 'Active' && e.empCode) usedCodes.add(e.empCode); });

    // When the group enforces cross-company uniqueness, seed the used-set with every SIBLING
    // company's existing codes so this renumber can't collide across the group either.
    const groupUnique = await resolveInheritedOrgFlag(organizationId, 'enforceGroupUniqueEmpCodes', false);
    if (groupUnique) {
        const treeIds = await fetchEntireTreeIds(organizationId);
        const siblingIds = treeIds.filter(id => String(id) !== String(organizationId));
        if (siblingIds.length) {
            const siblingEmps = await Employee.find({
                organizationID: { $in: siblingIds },
                empCode: { $exists: true, $nin: [null, ''] }
            }).select('empCode').lean();
            siblingEmps.forEach(e => { if (e.empCode) usedCodes.add(e.empCode); });
        }
    }
    const changes = sorted.map(emp => {
        const key = scopeKeyFor(emp);
        let seq = counters.has(key) ? counters.get(key) : (sequenceStartFrom || 1);
        let newCode = codeFor(emp, seq);
        let guard = 0;
        while (usedCodes.has(newCode) && guard++ < 100000) {
            seq++;
            newCode = codeFor(emp, seq);
        }
        counters.set(key, seq + 1);
        usedCodes.add(newCode);
        return {
            employeeId: String(emp._id),
            name: `${emp.firstname || ''} ${emp.lastname || ''}`.trim(),
            oldCode: emp.empCode || '',
            newCode,
            changed: (emp.empCode || '') !== newCode,
            status: emp.status
        };
    });

    const result = {
        organizationId: String(organizationId),
        orgName: org.name,
        total: changes.length,
        changed: changes.filter(c => c.changed).length,
        changes
    };
    if (dryRun) return result;

    // Persist in two phases to dodge transient collisions on the { organizationID, empCode }
    // unique index — e.g. two employees swapping codes. Park everyone on a guaranteed-unique
    // temp code first, then set the final codes.
    const toApply = changes.filter(c => c.changed);
    if (toApply.length) {
        await Employee.bulkWrite(toApply.map(c => ({
            updateOne: { filter: { _id: c.employeeId }, update: { $set: { empCode: `__RENUM__${c.employeeId}` } } }
        })), { ordered: false });
        await Employee.bulkWrite(toApply.map(c => ({
            updateOne: { filter: { _id: c.employeeId }, update: { $set: { empCode: c.newCode } } }
        })), { ordered: false });
    }

    return result;
};
