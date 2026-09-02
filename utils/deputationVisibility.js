// ─────────────────────────────────────────────────────────────────────────────
//  deputationVisibility  —  what a caller may SEE about a deputed employee
// ─────────────────────────────────────────────────────────────────────────────
//  docs/DEPUTATION.md §3 (visibility is dual, ownership decides writes) and §7.1
//  (salary/PII read access is a per-org setting, not an assumption).
//
//  Two jobs, both applied AFTER an org-scoped fetch, never before it:
//
//    1. annotateDeputationBadges — tag each row `deputationBadge: 'in' | 'out' | null`
//       plus the end date, so a list can show WHY someone from another org is in it.
//    2. redactSensitiveForDeputedIn — strip SENSITIVE_EMPLOYEE_FIELDS from rows the
//       caller can only see BECAUSE of a deputation, unless §7.1 says otherwise.
//
//  ── WHY THIS FILE EXISTS SEPARATELY FROM employeeListFilters.js ──────────────
//  That file's own header says org scoping is deliberately not handled there, because
//  each controller has its own correct tenancy rules and a shared helper must never
//  widen them. That is still right. So the org-scope UNION stays in each controller
//  (Admin and Employee scope differently, and always have), and only the parts that are
//  genuinely portal-agnostic — "what does this row mean" and "what may they see of it" —
//  live here. Keeping them here is also what stops the two employee-list controllers
//  from drifting into showing different things on the same screen.
//
//  ── WHY REDACTION IS NOT OPTIONAL ───────────────────────────────────────────
//  The employee-list projection returns bank account, IFSC, PAN, UAN, EPF/ESI, Aadhaar,
//  passport, driving-licence and voter-ID numbers by default. Dual visibility means a
//  host org starts seeing rows for people it does not employ; without this pass every
//  one of those fields goes with them. That is a bigger exposure than the pay figure
//  §7.1 is nominally about, which is why both are gated by the same setting and read
//  the same single field list.
// ─────────────────────────────────────────────────────────────────────────────
import { resolveAssignmentsBulk } from './assignmentResolver.js';
import { resolveInheritedOrgFlag } from './hierarchy.js';
import { SENSITIVE_EMPLOYEE_FIELDS } from '../config/enums.js';
import { Employee } from '../models/Employee.model.js';

const idOf = (v) => (v?._id || v)?.toString() || null;

/** Normalise an org list (ids, docs, ObjectIds) to a Set of strings. */
const orgSetOf = (orgIDs) => new Set((orgIDs || []).map(idOf).filter(Boolean));

/** Resolve every employee once and describe their position relative to `callerOrgSet`. */
const resolveDeputationContext = async (employees, callerOrgIDs) => {
    const out = new Map();
    const list = (employees || []).filter(Boolean);
    if (list.length === 0) return out;

    const callerOrgs = orgSetOf(callerOrgIDs);
    // One query for the whole page, never one per row (§5.3).
    const resolved = await resolveAssignmentsBulk(list, new Date());

    for (const emp of list) {
        const id = idOf(emp._id);
        const r = resolved.get(id);
        if (!r) { out.set(id, { badge: null, endDate: null, assignment: null, visibleOnlyViaDeputation: false }); continue; }

        const legalIn = callerOrgs.has(idOf(r.legalOrgID));
        const workingIn = callerOrgs.has(idOf(r.workingOrgID));

        // 'in'  → they work here but belong to someone else
        // 'out' → they belong here but are working elsewhere
        // A within-organization deputation (host === home, §9.8) is neither: the org
        // already owns them on both axes, so badging it would just be noise.
        let badge = null;
        if (r.isDeputed && workingIn && !legalIn) badge = 'in';
        else if (r.isDeputed && legalIn && !workingIn) badge = 'out';

        out.set(id, {
            badge,
            endDate: r.deputation?.endDate || null,
            assignment: r,
            // The row is only in this response because of the deputation union — the
            // caller has no ordinary claim on this employee's record.
            visibleOnlyViaDeputation: !legalIn,
        });
    }
    return out;
};

/** Attach `deputationBadge` / `deputationEndDate` to each row, in place, given a resolved context. */
const applyBadges = (employees, ctx) => {
    const list = (employees || []).filter(Boolean);
    for (const emp of list) {
        const c = ctx.get(idOf(emp._id));
        emp.deputationBadge = c?.badge || null;
        emp.deputationEndDate = c?.badge ? c.endDate : null;
    }
    return list;
};

/**
 * Badge only, no redaction — for lists whose populated employee sub-document never carries
 * SENSITIVE_EMPLOYEE_FIELDS in the first place (Leave, Attendance: both project a handful of
 * display fields, never bank/PAN/salary), so running the redaction pass would be pure
 * overhead. Employee-list endpoints use `applyDeputationVisibility` instead, which does.
 * Rows must be plain objects (`.lean()` or `.toObject()`).
 */
export const annotateDeputationBadges = async (employees, callerOrgIDs) => {
    const list = (employees || []).filter(Boolean);
    if (list.length === 0) return list;
    const ctx = await resolveDeputationContext(list, callerOrgIDs);
    return applyBadges(list, ctx);
};

/**
 * May `callerOrgIDs` see pay/PII for this employee? §7.1.
 *
 * Always yes for the payroll owner and the legal employer — it is their own data. For a
 * host org that owns neither, it is the `showDeputedSalaryToHost` setting on the org the
 * person is working in, resolved up the tree (null = inherit, hidden at the root).
 *
 * Deliberately NOT a role check: an Owner in a host org with the flag off gets nothing,
 * a Payroll Admin in a host org with it on gets everything.
 */
export const canSeeDeputedSalary = async (assignment, callerOrgIDs) => {
    if (!assignment) return true;
    const callerOrgs = orgSetOf(callerOrgIDs);

    if (callerOrgs.has(idOf(assignment.legalOrgID))) return true;   // employer of record
    if (callerOrgs.has(idOf(assignment.payrollOrgID))) return true; // whoever actually pays

    return resolveInheritedOrgFlag(idOf(assignment.workingOrgID), 'showDeputedSalaryToHost', false);
};

/**
 * Strip SENSITIVE_EMPLOYEE_FIELDS from rows the caller sees only via a deputation and is
 * not permitted to see pay/PII for. Mutates in place.
 *
 * Rows the caller has an ordinary claim on (their own employees) are untouched — this
 * narrows what deputation opened up, and never what the caller could already see.
 */
const redactSensitiveForDeputedIn = async (employees, callerOrgIDs, ctx) => {
    const list = (employees || []).filter(Boolean);

    // One flag resolution per working org, not per employee — the whole page is usually
    // one or two orgs and `resolveInheritedOrgFlag` walks the tree on a miss.
    const allowCache = new Map();
    for (const emp of list) {
        const c = ctx.get(idOf(emp._id));
        if (!c?.visibleOnlyViaDeputation || !c.assignment) continue;

        const key = idOf(c.assignment.workingOrgID) + '|' + idOf(c.assignment.payrollOrgID);
        if (!allowCache.has(key)) allowCache.set(key, await canSeeDeputedSalary(c.assignment, callerOrgIDs));
        if (allowCache.get(key)) continue;

        for (const field of SENSITIVE_EMPLOYEE_FIELDS) delete emp[field];
    }
    return list;
};

/**
 * Fill department / designation / reportingManagerIDs from the active Deputation's
 * host-side fields when the employee's own (home-side) field is empty — the other half of
 * the schema's own documented semantic on Deputation.hostDepartmentID/hostDesignationID
 * ("null = keep the home value"; a set value means the opposite: use it). Nothing
 * previously implemented that second half, so a deputed employee whose home-side field was
 * deliberately left blank (their real job lives at the host, not the home org — e.g. a
 * staffing arrangement with no matching master on the home side) showed up blank on every
 * list that shows these fields instead of their actual host-side role.
 *
 * `depOf(employee)` returns the in-force Deputation (or null/undefined) for a row — kept as
 * a lookup function rather than a fixed Map shape so this same pass can run off either
 * `applyDeputationVisibility`'s badge context or a bare `resolveAssignmentsBulk` result
 * (see `fillDeputedHostFields` below), without resolving assignments twice.
 *
 * Never overwrites a home-side value that IS set — only fills a genuine blank. Mutates
 * rows in place. Batches the Employee.populate() calls for the whole page (§5.3), never
 * one query per row.
 */
const applyHostStructuralFallback = async (employees, depOf) => {
    const list = (employees || []).filter(Boolean);
    const needsDeptPopulate = [];
    const needsDesigPopulate = [];
    const needsMgrPopulate = [];

    // Assign the RAW ObjectId (never a populated {_id, name} shape) here, then re-populate
    // via Employee.populate() below. Rows are typically real Mongoose documents, and
    // assigning a plain object onto a ref-typed path on a live document goes through
    // SchemaType casting — which silently reduces {_id, name} down to just
    // `new ObjectId(_id)`, discarding `name`, unlike Mongoose's own populate() internals.
    // Verified directly (2026-08-12): `doc.department = {_id, name}` then `doc.department`
    // reads back as a bare ObjectId.
    for (const emp of list) {
        const dep = depOf(emp);
        if (!dep) continue;
        // Let an edit form that wants to offer the HOST org's own department/designation
        // list (not just fill the display blank) know which deputation and which org to
        // fetch/write against — e.g. Edit Employee merging both orgs' pickers into one and
        // routing a host-side pick to PATCH /deputation/update instead of the employee record.
        emp.activeDeputationID = dep._id;
        emp.deputationHostOrganizationID = dep.hostOrganizationID;
        // Mark which fields are a host-side DISPLAY overlay, not the employee's real
        // home-side value — this is the only place that distinction exists once the
        // field is filled, and an edit form seeding itself from this same row (e.g. the
        // employee-list table's row object handed straight to Edit Employee) has no
        // other way to know the id it just received belongs to a different org than
        // the employee's own `organizationID`. Without this flag, saving the form
        // unchanged silently writes the host org's department/designation into the
        // employee's home-side record — re-creating exactly the cross-org mismatch
        // this fallback exists to paper over for display. Read-only consumers (lists,
        // attendance) are unaffected; they simply don't look at the flag.
        if (!emp.department && dep.hostDepartmentID) {
            emp.department = dep.hostDepartmentID;
            emp.departmentIsDeputationOverlay = true;
            needsDeptPopulate.push(emp);
        }
        if (!emp.designation && dep.hostDesignationID) {
            emp.designation = dep.hostDesignationID;
            emp.designationIsDeputationOverlay = true;
            needsDesigPopulate.push(emp);
        }
        if (!(emp.reportingManagerIDs || []).length && (dep.hostManagerIDs || []).length) {
            emp.reportingManagerIDs = dep.hostManagerIDs;
            emp.reportingManagerIDsIsDeputationOverlay = true;
            needsMgrPopulate.push(emp);
        }
    }

    await Promise.all([
        needsDeptPopulate.length ? Employee.populate(needsDeptPopulate, { path: 'department', select: 'name' }) : null,
        needsDesigPopulate.length ? Employee.populate(needsDesigPopulate, { path: 'designation', select: 'name' }) : null,
        needsMgrPopulate.length ? Employee.populate(needsMgrPopulate, {
            path: 'reportingManagerIDs',
            select: 'firstname lastname empCode organizationID',
            populate: { path: 'organizationID', select: 'name' },
        }) : null,
    ]);

    return list;
};

/**
 * Badge + redact + host-structural-fallback in one pass, resolving assignments once. This
 * is what the employee-list controllers call — the steps are not exported separately
 * because nothing needs one without the others, and splitting them invites a caller that
 * badges but forgets to redact (or forgets the fallback, and shows blanks again).
 */
export const applyDeputationVisibility = async (employees, callerOrgIDs) => {
    const list = (employees || []).filter(Boolean);
    if (list.length === 0) return list;
    const ctx = await resolveDeputationContext(list, callerOrgIDs);
    applyBadges(list, ctx);
    await redactSensitiveForDeputedIn(list, callerOrgIDs, ctx);
    await applyHostStructuralFallback(list, (emp) => ctx.get(idOf(emp._id))?.assignment?.deputation);
    return list;
};

/**
 * Standalone version of the department/designation/reportingManagerIDs host-side fallback
 * for callers that are NOT one of the two employee-list controllers — e.g. an attendance
 * list that nest-populates `record.employee.department` independently, where the fix above
 * (applied to the top-level employees array elsewhere) never reaches these sub-documents.
 * No caller-org needed: this doesn't badge or redact, just fills real blanks. Resolves
 * assignments itself (one query for the whole page, §5.3) since there's no existing ctx to
 * reuse here.
 */
export const fillDeputedHostFields = async (employeeLikeDocs) => {
    const list = (employeeLikeDocs || []).filter(Boolean);
    if (list.length === 0) return list;
    const resolved = await resolveAssignmentsBulk(list, new Date());
    return applyHostStructuralFallback(list, (emp) => {
        const r = resolved.get(idOf(emp._id));
        return r?.isDeputed ? r.deputation : null;
    });
};

export default { applyDeputationVisibility, annotateDeputationBadges, canSeeDeputedSalary, fillDeputedHostFields };
