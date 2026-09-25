// ─────────────────────────────────────────────────────────────────────────────
//  PROBATION CONTROLLER
//
//  Probation is DERIVED, not enrolled. Nobody clicks "Initiate Probation" for a
//  normal new joiner — the employee's joining date plus the resolved policy
//  (utils/probationResolver.js) already says everything. A `Probation` document
//  is written only when an exception occurs, and the first such action
//  MATERIALISES the derived row into a real document (see materialiseRecord).
//
//  Consequences worth knowing before editing this file:
//    • `/all` and `/due-soon` return a MERGE of stored documents and derived
//      rows. Derived rows carry `isDerived: true` and `_id = "emp:<employeeId>"`.
//    • Every mutating route accepts either a real ObjectId or that `emp:` handle.
//    • Nothing here hardcodes a duration. Days come from the employee, then the
//      org, then its ancestors — never from a literal in this file.
// ─────────────────────────────────────────────────────────────────────────────
import mongoose from 'mongoose';
import { Probation } from '../models/Probation.model.js';
import { Employee } from '../models/Employee.model.js';
import { Resignation } from '../models/Resignation.model.js';
import { IssuedLetter } from '../models/IssuedLetter.model.js';
import { HumanResources } from '../models/HR.model.js';
import { Admin } from '../models/Admin.model.js';
import { fetchDescendantOrganizationIds } from '../utils/hierarchy.js';
import { guardOrgScope, isOrgInScope, resolveScopedOrgIds } from '../utils/orgScopeGuard.js';
import { fillDeputedHostFields } from '../utils/deputationVisibility.js';
import { logAction } from '../utils/logger.js';
import { notifyProbationConfirmed } from '../utils/probationNotifier.js';
import { applyRelieveSideEffects } from '../utils/separationEffects.js';
import {
    addDays, daysUntil, todayUTC, effectiveEndDate,
    buildOrgProbationPolicyMap, resolveProbationDays, resolveNoticePeriodDays,
    deriveProbationRow, ACTIVE_PROBATION_STATUSES, pickCurrentCycle,
    managerReviewState, sortCyclesOldestFirst,
} from '../utils/probationResolver.js';

// ─── helpers ──────────────────────────────────────────────────────────────────

const ACTIVE_STATUSES = ACTIVE_PROBATION_STATUSES;

const getAllowedOrgIDs = async (req) => {
    if (req.Role === 'Admin') return null;
    // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
    return [...(await resolveScopedOrgIds(req))];
};

/**
 * Resolves the acting user to a durable identity snapshot.
 *
 * Snapshotting name/email/role at write time is deliberate: an HR user can be
 * renamed or deleted, and "who extended this probation" must still be answerable
 * years later. The lookup is a real branch on actor type — an earlier version of
 * this function read HumanResources for BOTH branches, so every Admin action was
 * recorded with a blank or wrong name.
 */
const resolveActor = async (req) => {
    const isAdmin = req.Role === 'Admin';
    const id   = isAdmin ? (req.AdminId || req.userId) : (req.HRid || req.userId);
    const type = isAdmin ? 'Admin' : 'HumanResources';

    let name = '', email = '';
    try {
        if (id) {
            const Model = isAdmin ? Admin : HumanResources;
            const doc = await Model.findById(id).select('firstname lastname email').lean();
            if (doc) {
                name  = `${doc.firstname || ''} ${doc.lastname || ''}`.trim();
                email = doc.email || '';
            }
        }
    } catch { /* a missing actor must never fail the action it is describing */ }

    return { id: id || null, type, name, email, role: req.Role || '' };
};

/** Employee fields every probation row needs, stored or derived — kept in one place. */
const EMPLOYEE_ROW_FIELDS =
    'firstname lastname empCode email department designation organizationID ' +
    'joiningDate noticePeriodDays probationPeriodDays probationStatus probationManagerReview ' +
    'reportingManagerIDs status';

/**
 * Sub-populates every probation row needs on its employee.
 *
 * `reportingManagerIDs` is here for the manager-review report: a row with no
 * review has to be able to say WHO owes it, and the first primary manager is
 * that person. The reviewer populate is a fallback for reviews written before
 * the name snapshot existed — new ones carry `reviewerName` on the review itself.
 */
const EMPLOYEE_SUB_POPULATE = [
    { path: 'department',  select: 'name' },
    { path: 'designation', select: 'name' },
    { path: 'reportingManagerIDs', select: 'firstname lastname empCode' },
    { path: 'probationManagerReview.reviewerID', select: 'firstname lastname empCode' },
];

const POPULATE_ROW = [
    { path: 'employee', select: EMPLOYEE_ROW_FIELDS, populate: EMPLOYEE_SUB_POPULATE },
    { path: 'organizationID', select: 'name' },
];

/** Escapes user input before it is used inside a RegExp. */
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Turns a free-text search into a set of employee _ids, using one indexed query.
 *
 * Search runs against the Employee collection rather than over the merged rows
 * in memory, so it stays a database concern as the headcount grows. Multi-word
 * input is AND-ed across tokens and OR-ed across fields, which lets
 * "priya 1042" match a first name and an emp code at once.
 */
const resolveSearchEmployeeIds = async (search, orgScope) => {
    const tokens = String(search).trim().split(/\s+/).filter(Boolean).slice(0, 5);
    if (!tokens.length) return null;

    const FIELDS = ['empCode', 'firstname', 'lastname', 'email', 'contactnumber'];
    const query = {
        ...orgScope,
        $and: tokens.map(t => {
            const rx = new RegExp(escapeRegex(t), 'i');
            return { $or: FIELDS.map(f => ({ [f]: rx })) };
        }),
    };

    const matches = await Employee.find(query).select('_id').lean();
    return new Set(matches.map(m => String(m._id)));
};

/**
 * The heart of the module: stored documents + policy-derived rows, as one list.
 *
 * A stored document always wins for its employee — once HR has acted, the record
 * is the truth and the derived row must not shadow or duplicate it.
 *
 * Org scope and free-text search are pushed into MongoDB. What cannot be pushed
 * down is the bucket (Due Soon / Overdue), because a derived row's end date does
 * not exist as a stored field — it is joining date + resolved policy. So the
 * bucket, the sort and the page slice happen in memory, over a set already
 * narrowed to "employees in scope, matching the search, who have a probation
 * policy at all". That set is bounded by active headcount, not by the Employee
 * collection.
 */
const collectRows = async (req) => {
    const allowedOrgIDs = await getAllowedOrgIDs(req);

    // An explicit ?organizationID must stay inside the caller's own scope.
    const requestedOrg = req.query.organizationID && req.query.organizationID !== 'all'
        ? String(req.query.organizationID)
        : null;
    // allowedOrgIDs is threaded through every return path — callers use it to
    // build the org dropdown, and dropping it on an early return would hand an
    // HR user the full tenant-wide org list.
    if (requestedOrg && allowedOrgIDs && !allowedOrgIDs.includes(requestedOrg)) {
        return { rows: [], storedAll: [], policy: await buildOrgProbationPolicyMap(), allowedOrgIDs, outOfScope: true };
    }

    // ── Picking an org: that org alone, or that org's whole subtree? ─────────
    // The list means "the org I picked". A REPORT means "that part of the
    // organization", which on a group structure is the parent PLUS its children —
    // masters sit on the group org while employees sit on the child orgs, so an
    // exact match against a parent returns almost nothing and reads as a bug.
    // Opt-in via ?includeDescendants=true so the list's behaviour is unchanged.
    //
    // No privilege escalation: the expansion is intersected with the caller's own
    // allowed set, which is already own-org + descendants.
    const includeDescendants = req.query.includeDescendants === 'true' || req.query.includeDescendants === true;

    let orgScope;
    if (requestedOrg && includeDescendants) {
        const subtree = [requestedOrg, ...(await fetchDescendantOrganizationIds(requestedOrg)).map(String)];
        const scoped = allowedOrgIDs ? subtree.filter(id => allowedOrgIDs.includes(String(id))) : subtree;
        orgScope = { organizationID: { $in: scoped } };
    } else if (requestedOrg) {
        orgScope = { organizationID: requestedOrg };
    } else {
        orgScope = allowedOrgIDs ? { organizationID: { $in: allowedOrgIDs } } : {};
    }

    const searchIds = req.query.search?.trim()
        ? await resolveSearchEmployeeIds(req.query.search, orgScope)
        : null;

    // No employee matched the search — nothing further to load.
    if (searchIds && searchIds.size === 0) {
        return { rows: [], storedAll: [], policy: await buildOrgProbationPolicyMap(), allowedOrgIDs };
    }
    const searchIdArray = searchIds ? [...searchIds] : null;

    const [storedAll, claimedDocs, policy] = await Promise.all([
        Probation.find({
            ...orgScope,
            ...(searchIdArray ? { employee: { $in: searchIdArray } } : {}),
        }).populate(POPULATE_ROW).lean().then(async (docs) => {
            await fillDeputedHostFields(docs.map(d => d.employee).filter(Boolean));
            return docs;
        }),
        // Every employee that already owns a document — including Confirmed and
        // Terminated ones, so a completed employee can never reappear as a derived
        // "on probation" row just because Employee.probationStatus went stale.
        Probation.find(orgScope).select('employee').lean(),
        buildOrgProbationPolicyMap(),
    ]);

    const claimed = new Set(claimedDocs.map(p => String(p.employee)));

    // ── One row per EMPLOYEE, not per document ───────────────────────────────
    // A second probation cycle is allowed once the first is Confirmed or
    // Terminated, so an employee can own several documents. Listing them all
    // would show the same person twice with contradictory statuses; the list is
    // "where does this employee stand today", which is the CURRENT cycle.
    // `cycleCount` tells the UI a history exists — the per-employee history
    // report is where all N cycles are read.
    const byEmployee = new Map();
    for (const doc of storedAll) {
        const key = String(doc.employee?._id || doc.employee);
        if (!byEmployee.has(key)) byEmployee.set(key, []);
        byEmployee.get(key).push(doc);
    }
    const stored = [...byEmployee.values()].map(cycles => {
        const current = pickCurrentCycle(cycles);
        const ordered = sortCyclesOldestFirst(cycles);
        return {
            ...current,
            cycleCount: cycles.length,
            cycleIndex: ordered.findIndex(d => String(d._id) === String(current._id)) + 1,
        };
    });

    const candidates = await Employee.find({
        ...orgScope,
        status: 'Active',
        joiningDate: { $ne: null },
        probationStatus: { $in: [null, ...ACTIVE_STATUSES] },
        ...(searchIdArray ? { _id: { $in: searchIdArray } } : {}),
    })
        .select(EMPLOYEE_ROW_FIELDS)
        .populate(EMPLOYEE_SUB_POPULATE)
        .lean();
    await fillDeputedHostFields(candidates);

    const derived = [];
    for (const emp of candidates) {
        if (claimed.has(String(emp._id))) continue;
        const row = deriveProbationRow(emp, policy, policy.byId);
        if (row) derived.push({ ...row, cycleCount: 1, cycleIndex: 1 });
    }

    // The manager's recommendation is normalised ONCE, here, so the list column,
    // the manager-review report and the Excel export all read the same block and
    // cannot disagree about whether a review is missing, stale or overridden.
    const rows = [...stored, ...derived].map(r => ({ ...r, managerReview: managerReviewState(r) }));

    // `storedAll` is every cycle, not just the current one — the analytics report
    // measures outcomes across an employee's whole probation history.
    return { rows, storedAll, policy, allowedOrgIDs };
};

/** Bucket rule — the single definition the counts, the filter and the UI share. */
const bucketOf = (row, dueSoonWindow) => {
    if (row.status === 'Confirmed' || row.status === 'Terminated') return 'completed';
    const left = daysUntil(effectiveEndDate(row));
    if (left === null) return 'active';
    if (left < 0) return 'overdue';
    return left <= dueSoonWindow ? 'dueSoon' : 'active';
};

const SORTERS = {
    employee: (r) => `${r.employee?.firstname || ''} ${r.employee?.lastname || ''}`.trim().toLowerCase(),
    empCode:  (r) => String(r.employee?.empCode || '').toLowerCase(),
    status:   (r) => r.status,
    startDate:(r) => new Date(r.probationStartDate || 0).getTime(),
    endDate:  (r) => new Date(effectiveEndDate(r) || 0).getTime(),
    daysLeft: (r) => daysUntil(effectiveEndDate(r)) ?? Number.MAX_SAFE_INTEGER,
};

/** Sorts in place against a sorter map, falling back to `fallback` for unknown keys. */
const sortRows = (list, sorters, sortBy, sortOrder, fallback) => {
    const sorter = sorters[sortBy] || sorters[fallback];
    const dir = sortOrder === 'desc' ? -1 : 1;
    return list.sort((a, b) => {
        const va = sorter(a), vb = sorter(b);
        if (va < vb) return -1 * dir;
        if (va > vb) return 1 * dir;
        return 0;
    });
};

/**
 * The organization dropdown, built from the caller's SCOPE — never from the rows
 * on screen, which would collapse the list to one entry the moment an org was
 * picked.
 *
 * Ordered as a TREE rather than a flat alphabetical list, each entry carrying its
 * `depth`, so the client can indent a child under its parent. On a group
 * structure that relationship is the whole point: the parent org holds the
 * masters and the children hold the employees, and a flat list makes them look
 * like unrelated companies.
 */
const buildOrgOptions = (policy, allowedOrgIDs) => {
    const inScope = [...policy.byId.values()]
        .filter(o => !allowedOrgIDs || allowedOrgIDs.includes(String(o._id)));
    const ids = new Set(inScope.map(o => String(o._id)));

    // An org whose parent is outside the caller's scope is a root as far as this
    // dropdown is concerned — otherwise a child-org HR would see nothing at all.
    const ROOT = '__root__';
    const childrenOf = new Map();
    for (const o of inScope) {
        const parent = o.parentOrganization && ids.has(String(o.parentOrganization))
            ? String(o.parentOrganization)
            : ROOT;
        if (!childrenOf.has(parent)) childrenOf.set(parent, []);
        childrenOf.get(parent).push(o);
    }

    const out = [];
    const emitted = new Set();
    const walk = (parentKey, depth) => {
        const kids = (childrenOf.get(parentKey) || [])
            .sort((a, b) => String(a.name).localeCompare(String(b.name)));
        for (const o of kids) {
            if (emitted.has(String(o._id))) continue;   // defensive: a cyclic parent link
            emitted.add(String(o._id));
            out.push({ _id: o._id, name: o.name, parentOrganization: o.parentOrganization || null, depth });
            if (depth < 12) walk(String(o._id), depth + 1);
        }
    };
    walk(ROOT, 0);

    // Anything a cycle left unreachable still belongs in the dropdown.
    for (const o of inScope) {
        if (emitted.has(String(o._id))) continue;
        out.push({ _id: o._id, name: o.name, parentOrganization: o.parentOrganization || null, depth: 0 });
    }
    return out;
};

/**
 * Page slice shared by the list and every report. `all=true` returns the whole
 * set — that is what the Excel exports and the roll-ups use, so they never have
 * to reassemble pages client-side.
 */
const paginate = (req, list) => {
    const total = list.length;
    const returnAll = req.query.all === 'true' || req.query.all === true;
    if (returnAll) return { data: list, page: 1, limit: total, total, totalPages: 1 };

    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 500);
    const totalPages = Math.max(Math.ceil(total / limit), 1);
    const page = Math.min(Math.max(parseInt(req.query.page, 10) || 1, 1), totalPages);
    return { data: list.slice((page - 1) * limit, page * limit), page, limit, total, totalPages };
};

/**
 * Turns a derived row into a real Probation document so it can be acted upon.
 * Idempotent — if a document already exists for the employee it is returned as-is.
 *
 * The org-scope check happens HERE, before the write. Guarding only at the
 * caller would still have persisted a document for an out-of-scope employee and
 * then returned 403 — a cross-tenant write disguised as a rejection.
 */
const materialiseRecord = async (employeeId, req, actor) => {
    // An employee can own SEVERAL probation documents — a second cycle is allowed
    // once the first is Confirmed or Terminated. A bare findOne() returned an
    // arbitrary one, so a stale `emp:` handle could have been resolved to a cycle
    // that closed years ago. pickCurrentCycle is the single rule: running cycle
    // first, newest start otherwise.
    const existing = pickCurrentCycle(await Probation.find({ employee: employeeId }));
    if (existing) return existing;

    const employee = await Employee.findById(employeeId)
        .select(EMPLOYEE_ROW_FIELDS).lean();
    if (!employee) return null;
    if (!(await isOrgInScope(req, employee.organizationID))) return null;

    const policy = await buildOrgProbationPolicyMap();
    const days = resolveProbationDays(employee, policy);
    if (!days || !employee.joiningDate) return null;

    const start = new Date(employee.joiningDate);
    start.setUTCHours(0, 0, 0, 0);

    return Probation.create({
        employee:           employee._id,
        organizationID:     employee.organizationID,
        probationStartDate: start,
        durationDays:       days,
        durationMonths:     Math.max(1, Math.round(days / 30)),
        probationEndDate:   addDays(start, days),
        status:             'On-Probation',
        derivedFromPolicy:  true,
        createdBy:          actor.id,
        createdByType:      actor.type,
        createdByName:      actor.name,
        createdByEmail:     actor.email,
        createdByRole:      actor.role,
        notes:              'Auto-created from org probation policy on first action',
    });
};

/**
 * Accepts either a real Probation `_id` or the derived handle `emp:<employeeId>`
 * and returns a live mongoose document, materialising on the way if needed.
 * Returns null when the id resolves to nothing actionable.
 */
const resolveActionable = async (idParam, req, actor) => {
    if (typeof idParam === 'string' && idParam.startsWith('emp:')) {
        const employeeId = idParam.slice(4);
        if (!mongoose.Types.ObjectId.isValid(employeeId)) return null;
        return materialiseRecord(employeeId, req, actor);
    }
    if (!mongoose.Types.ObjectId.isValid(idParam)) return null;
    return Probation.findById(idParam);
};

/** Re-reads a saved record with the row populates so the client can drop it straight into the table. */
const repopulate = (id) => Probation.findById(id).populate(POPULATE_ROW).lean();

// ─── Resolved policy for one employee (so the UI never hardcodes a duration) ──

/**
 * GET /api/v1/probation/policy/:employeeId
 * Returns the probation + notice-period days that actually apply to this
 * employee, and where each number came from.
 */
export const HandleGetEmployeePolicy = async (req, res) => {
    try {
        const employee = await Employee.findById(req.params.employeeId)
            .select(EMPLOYEE_ROW_FIELDS).lean();
        if (!employee) return res.status(404).json({ success: false, message: 'Employee not found' });
        if (!(await guardOrgScope(req, res, employee.organizationID))) return;

        const policy = await buildOrgProbationPolicyMap();
        const probationDays = resolveProbationDays(employee, policy);
        const noticeDays    = resolveNoticePeriodDays(employee, policy);
        const start = employee.joiningDate ? new Date(employee.joiningDate) : null;
        if (start) start.setUTCHours(0, 0, 0, 0);

        return res.status(200).json({
            success: true,
            data: {
                employeeId:      employee._id,
                joiningDate:     employee.joiningDate,
                probationDays,
                probationSource: Number(employee.probationPeriodDays) > 0 ? 'employee' : (probationDays ? 'organization' : 'none'),
                noticeDays,
                noticeSource:    Number(employee.noticePeriodDays) > 0 ? 'employee' : (noticeDays ? 'organization' : 'none'),
                suggestedStart:  start,
                suggestedEnd:    start && probationDays ? addDays(start, probationDays) : null,
            },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Initiate probation (manual / out-of-band only) ──────────────────────────

/**
 * POST /api/v1/probation/initiate
 * Body: { employeeId, probationStartDate?, durationDays?, notes }
 *
 * Only needed for out-of-band cases — a mid-tenure probation, or an employee the
 * policy cascade does not cover. Normal joiners appear on the list on their own.
 * Every field except employeeId falls back to the resolved policy.
 */
export const HandleInitiateProbation = async (req, res) => {
    try {
        const { employeeId, probationStartDate, durationDays, durationMonths, notes } = req.body;
        if (!employeeId) {
            return res.status(400).json({ success: false, message: 'employeeId is required' });
        }

        const employee = await Employee.findById(employeeId).select(EMPLOYEE_ROW_FIELDS).lean();
        if (!employee) return res.status(404).json({ success: false, message: 'Employee not found' });
        if (!(await guardOrgScope(req, res, employee.organizationID))) return;

        const existing = await Probation.findOne({
            employee: employeeId,
            status: { $in: ACTIVE_STATUSES },
        });
        if (existing) {
            return res.status(400).json({ success: false, message: 'Employee already has an active probation record' });
        }

        const policy = await buildOrgProbationPolicyMap();
        // Explicit days > legacy months > resolved policy. No literal fallback:
        // if none of the three yields a duration, the request is genuinely ambiguous.
        const days = Number(durationDays) > 0 ? Number(durationDays)
            : Number(durationMonths) > 0 ? Math.round(Number(durationMonths) * 30)
            : resolveProbationDays(employee, policy);

        if (!days) {
            return res.status(400).json({
                success: false,
                message: 'No probation duration could be resolved. Set the employee\'s probation period, or configure Default Probation Days on the organization.',
            });
        }

        const start = new Date(probationStartDate || employee.joiningDate || Date.now());
        start.setUTCHours(0, 0, 0, 0);

        const actor = await resolveActor(req);
        const probation = await Probation.create({
            employee:           employeeId,
            organizationID:     employee.organizationID,
            probationStartDate: start,
            durationDays:       days,
            durationMonths:     Math.max(1, Math.round(days / 30)),
            probationEndDate:   addDays(start, days),
            status:             'On-Probation',
            createdBy:          actor.id,
            createdByType:      actor.type,
            createdByName:      actor.name,
            createdByEmail:     actor.email,
            createdByRole:      actor.role,
            notes:              notes || '',
        });

        await Employee.findByIdAndUpdate(employeeId, { probationStatus: 'On-Probation' });

        logAction(req, 'CREATE', 'Probation', probation._id, 'Probation',
            {}, probation.toObject(),
            `Probation initiated for ${employee.firstname} ${employee.lastname || ''} (${days} days)`);

        return res.status(201).json({ success: true, message: 'Probation initiated', data: await repopulate(probation._id) });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Get all probation rows (stored + derived) ───────────────────────────────

/**
 * GET /api/v1/probation/all
 *
 * Query:
 *   page            1-based page number                          (default 1)
 *   limit           rows per page                                (default 50, max 500)
 *   all=true        return every row, unpaginated — for exports
 *   search          matches empCode, first/last name, email, contact number
 *   organizationID  restrict to one org (must be inside your scope)
 *   bucket          active | dueSoon | overdue | completed | all  (default all)
 *   status          exact Probation status, when you need it instead of a bucket
 *   sortBy          employee | empCode | status | startDate | endDate | daysLeft
 *   sortOrder       asc | desc                                   (default asc)
 *
 * `meta.counts` is always computed over the WHOLE filtered set, not the current
 * page — otherwise the KPI tiles would change every time you turned a page.
 */
export const HandleGetAllProbations = async (req, res) => {
    try {
        const { rows, policy, allowedOrgIDs } = await collectRows(req);

        const dueSoonWindow = policy.resolveDueSoonDays(req.ORGID);

        const organizations = buildOrgOptions(policy, allowedOrgIDs);

        // Counts before any bucket/status narrowing.
        const counts = { active: 0, dueSoon: 0, overdue: 0, completed: 0, total: rows.length };
        rows.forEach(r => { counts[bucketOf(r, dueSoonWindow)] += 1; });

        let filtered = rows;
        if (req.query.status) {
            filtered = filtered.filter(r => r.status === req.query.status);
        }
        const bucket = req.query.bucket;
        if (bucket && bucket !== 'all') {
            filtered = filtered.filter(r => bucketOf(r, dueSoonWindow) === bucket);
        }

        sortRows(filtered, SORTERS, req.query.sortBy, req.query.sortOrder, 'endDate');

        const { data, page, limit, total, totalPages } = paginate(req, filtered);

        return res.status(200).json({
            success: true,
            data,
            meta: {
                page, limit, total, totalPages,
                counts,
                dueSoonWindow,
                organizations,
                stored:  data.filter(r => !r.isDerived).length,
                derived: data.filter(r => r.isDerived).length,
            },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Get single probation record ──────────────────────────────────────────────

/**
 * GET /api/v1/probation/:id   (id may be a Probation _id or "emp:<employeeId>")
 */
export const HandleGetProbation = async (req, res) => {
    try {
        const { id } = req.params;

        if (typeof id === 'string' && id.startsWith('emp:')) {
            const employeeId = id.slice(4);
            if (!mongoose.Types.ObjectId.isValid(employeeId)) {
                return res.status(400).json({ success: false, message: 'Invalid employee id' });
            }
            const employee = await Employee.findById(employeeId)
                .select(EMPLOYEE_ROW_FIELDS)
                .populate('department', 'name').populate('designation', 'name').lean();
            if (!employee) return res.status(404).json({ success: false, message: 'Employee not found' });
            if (!(await guardOrgScope(req, res, employee.organizationID))) return;
            await fillDeputedHostFields([employee]);

            const policy = await buildOrgProbationPolicyMap();
            const row = deriveProbationRow(employee, policy, policy.byId);
            if (!row) return res.status(404).json({ success: false, message: 'No probation applies to this employee' });
            return res.status(200).json({ success: true, data: row });
        }

        const record = await Probation.findById(id).populate(POPULATE_ROW).lean();
        if (!record) return res.status(404).json({ success: false, message: 'Probation record not found' });
        if (!(await guardOrgScope(req, res, record.organizationID?._id || record.organizationID))) return;

        return res.status(200).json({ success: true, data: record });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Confirm employee (end probation) ────────────────────────────────────────

/**
 * PATCH /api/v1/probation/confirm/:id
 * Body: { confirmationNotes }
 */
export const HandleConfirmEmployee = async (req, res) => {
    try {
        const actor  = await resolveActor(req);
        const record = await resolveActionable(req.params.id, req, actor);
        if (!record) return res.status(404).json({ success: false, message: 'Probation record not found' });
        if (!(await guardOrgScope(req, res, record.organizationID))) return;
        if (!ACTIVE_STATUSES.includes(record.status)) {
            return res.status(400).json({ success: false, message: `Cannot confirm a probation that is ${record.status}` });
        }

        record.status            = 'Confirmed';
        record.confirmedAt       = new Date();
        record.confirmedBy       = actor.id;
        record.confirmedByType   = actor.type;
        record.confirmedByName   = actor.name;
        record.confirmedByEmail  = actor.email;
        record.confirmedByRole   = actor.role;
        record.confirmationNotes = req.body?.confirmationNotes || '';
        await record.save();

        await Employee.findByIdAndUpdate(record.employee, {
            probationStatus:  'Confirmed',
            confirmationDate: record.confirmedAt,
        });

        logAction(req, 'UPDATE', 'Probation', record._id, 'Probation',
            { status: 'On-Probation' }, { status: 'Confirmed' },
            `Employee confirmed after probation by ${actor.name || actor.role}`);

        // ── Auto-issue the confirmation letter, if this org has one bound to the event ──
        // Non-fatal by construction: the confirmation is already written, and a missing
        // letterhead or an unpublished design must not turn it into a 500.
        try {
            const { runTrigger } = await import('../services/LetterTrigger.service.js');
            await runTrigger({
                event: 'probation.confirmed',
                employeeID: record.employee,
                organizationID: record.organizationID,
                sourceID: record._id,
                promptValues: { effective_date: record.confirmedAt },
                actorId: actor.id, actorType: actor.type, role: req.Role,
            });
        } catch (_) { /* non-fatal — a letter must never fail the confirmation */ }

        // ── Tell the audience the org configured (employee / HR / Owner / manager) ──
        // In-app + push always; WhatsApp only when the org has the paid channel and the
        // event toggle on. Awaited so a synchronous failure is logged, never thrown.
        await notifyProbationConfirmed({ record, actor });

        return res.status(200).json({ success: true, message: 'Employee confirmed successfully', data: await repopulate(record._id) });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Extend probation ─────────────────────────────────────────────────────────

/**
 * PATCH /api/v1/probation/extend/:id
 * Body: { extensionDays | extensionMonths, extensionReason }
 *
 * Days is the real unit. Months is accepted for backward compatibility only.
 * Each extension appends an immutable `extensions[]` entry recording who moved
 * the date, from what, to what, when, and why.
 */
export const HandleExtendProbation = async (req, res) => {
    try {
        const { extensionDays, extensionMonths, extensionReason } = req.body;
        const days = Number(extensionDays) > 0 ? Number(extensionDays)
            : Number(extensionMonths) > 0 ? Math.round(Number(extensionMonths) * 30)
            : 0;

        if (!days) {
            return res.status(400).json({ success: false, message: 'extensionDays must be >= 1' });
        }
        if (!extensionReason?.trim()) {
            return res.status(400).json({ success: false, message: 'extensionReason is required' });
        }

        const actor  = await resolveActor(req);
        const record = await resolveActionable(req.params.id, req, actor);
        if (!record) return res.status(404).json({ success: false, message: 'Probation record not found' });
        if (!(await guardOrgScope(req, res, record.organizationID))) return;
        if (!ACTIVE_STATUSES.includes(record.status)) {
            return res.status(400).json({ success: false, message: `Cannot extend a probation that is ${record.status}` });
        }

        // Extend from the CURRENT end date, so repeated extensions accumulate
        // instead of each one re-measuring from the original end.
        const currentEnd = record.extendedUntil || record.probationEndDate;
        const newEnd = addDays(currentEnd, days);

        record.status          = 'Extended';
        record.extendedUntil   = newEnd;
        record.extensionDays   = days;
        record.extensionMonths = Math.max(1, Math.round(days / 30));
        record.extensionReason = extensionReason.trim();
        record.extensions.push({
            fromDate:   currentEnd,
            toDate:     newEnd,
            days,
            reason:     extensionReason.trim(),
            actorId:    actor.id,
            actorType:  actor.type,
            actorName:  actor.name,
            actorEmail: actor.email,
            actorRole:  actor.role,
            at:         new Date(),
        });
        await record.save();

        await Employee.findByIdAndUpdate(record.employee, { probationStatus: 'Extended' });

        logAction(req, 'UPDATE', 'Probation', record._id, 'Probation',
            { extendedUntil: currentEnd }, { extendedUntil: newEnd },
            `Probation extended by ${days} day(s) by ${actor.name || actor.role}: ${extensionReason.trim()}`);

        return res.status(200).json({
            success: true,
            message: `Probation extended by ${days} day(s)`,
            data: await repopulate(record._id),
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Terminate during probation ───────────────────────────────────────────────

/**
 * PATCH /api/v1/probation/terminate/:id
 * Body: { terminationReason }
 */
export const HandleTerminateDuringProbation = async (req, res) => {
    try {
        const { terminationReason } = req.body;
        if (!terminationReason?.trim()) {
            return res.status(400).json({ success: false, message: 'terminationReason is required' });
        }

        const actor  = await resolveActor(req);
        const record = await resolveActionable(req.params.id, req, actor);
        if (!record) return res.status(404).json({ success: false, message: 'Probation record not found' });
        if (!(await guardOrgScope(req, res, record.organizationID))) return;
        if (!ACTIVE_STATUSES.includes(record.status)) {
            return res.status(400).json({ success: false, message: `Cannot terminate a probation that is ${record.status}` });
        }

        record.status            = 'Terminated';
        record.terminatedAt      = new Date();
        record.terminatedBy      = actor.id;
        record.terminatedByType  = actor.type;
        record.terminatedByName  = actor.name;
        record.terminatedByEmail = actor.email;
        record.terminatedByRole  = actor.role;
        record.terminationReason = terminationReason.trim();
        await record.save();

        // Termination during probation is a real exit, so it runs the SAME cascade as any
        // other relieve (utils/separationEffects.js): pending approvals closed, active
        // deputations completed, shift assignments ended, live tracking switched off.
        // Setting only `status: 'Inactive'` here — as this did — left a terminated
        // probationer's leave requests sitting in a manager's queue and their phone still
        // being tracked, with no exit date recorded anywhere.
        const relievingDate = new Date();
        await applyRelieveSideEffects({
            employeeID: record.employee,
            relievingDate,
            separationStatus: 'Terminated',
        });
        await Employee.findByIdAndUpdate(record.employee, {
            probationStatus: 'Terminated',
            lastWorkingDay: relievingDate,
        });

        logAction(req, 'UPDATE', 'Probation', record._id, 'Probation',
            { status: 'On-Probation' }, { status: 'Terminated', terminationReason },
            `Employee terminated during probation by ${actor.name || actor.role}`);

        return res.status(200).json({ success: true, message: 'Employee terminated during probation', data: await repopulate(record._id) });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Bulk confirm / extend ────────────────────────────────────────────────────

/**
 * POST /api/v1/probation/bulk
 * Body: { ids: [...], action: 'confirm' | 'extend', extensionDays, reason, notes }
 *
 * Ids may mix stored `_id`s and derived `emp:` handles. Each row is processed
 * independently — one failure does not abort the rest, and the response reports
 * per-row outcomes rather than a single boolean.
 */
export const HandleBulkProbationAction = async (req, res) => {
    try {
        const { ids = [], action, extensionDays, reason, notes } = req.body;
        if (!Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json({ success: false, message: 'ids is required' });
        }
        if (!['confirm', 'extend'].includes(action)) {
            return res.status(400).json({ success: false, message: "action must be 'confirm' or 'extend'" });
        }
        if (action === 'extend') {
            if (!(Number(extensionDays) > 0)) {
                return res.status(400).json({ success: false, message: 'extensionDays must be >= 1' });
            }
            if (!reason?.trim()) {
                return res.status(400).json({ success: false, message: 'reason is required for a bulk extension' });
            }
        }

        const actor = await resolveActor(req);
        const allowedOrgIDs = await getAllowedOrgIDs(req);
        const inScope = (orgId) => !allowedOrgIDs || allowedOrgIDs.includes(String(orgId));

        const succeeded = [], failed = [];

        for (const id of ids) {
            try {
                const record = await resolveActionable(id, req, actor);
                if (!record)                              { failed.push({ id, reason: 'Not found' }); continue; }
                if (!inScope(record.organizationID))      { failed.push({ id, reason: 'Outside your organization scope' }); continue; }
                if (!ACTIVE_STATUSES.includes(record.status)) { failed.push({ id, reason: `Already ${record.status}` }); continue; }

                if (action === 'confirm') {
                    record.status            = 'Confirmed';
                    record.confirmedAt       = new Date();
                    record.confirmedBy       = actor.id;
                    record.confirmedByType   = actor.type;
                    record.confirmedByName   = actor.name;
                    record.confirmedByEmail  = actor.email;
                    record.confirmedByRole   = actor.role;
                    record.confirmationNotes = notes || '';
                    await record.save();
                    await Employee.findByIdAndUpdate(record.employee, {
                        probationStatus: 'Confirmed', confirmationDate: record.confirmedAt,
                    });
                    // Same notification as the single-row path — a bulk confirmation is still
                    // N individual confirmations to the people it concerns.
                    //
                    // NOT awaited here, unlike the single-row path. Each call fans out to several
                    // recipients and WhatsApp sends are sequential, so awaiting inside the loop
                    // would make a 50-row bulk confirm hold the HTTP request open for minutes and
                    // risk a gateway timeout on work that is already committed. The function
                    // swallows its own errors; the catch is belt-and-braces against an
                    // unhandled rejection.
                    notifyProbationConfirmed({ record, actor }).catch(() => {});
                } else {
                    const currentEnd = record.extendedUntil || record.probationEndDate;
                    const newEnd = addDays(currentEnd, Number(extensionDays));
                    record.status          = 'Extended';
                    record.extendedUntil   = newEnd;
                    record.extensionDays   = Number(extensionDays);
                    record.extensionMonths = Math.max(1, Math.round(Number(extensionDays) / 30));
                    record.extensionReason = reason.trim();
                    record.extensions.push({
                        fromDate: currentEnd, toDate: newEnd, days: Number(extensionDays),
                        reason: reason.trim(),
                        actorId: actor.id, actorType: actor.type, actorName: actor.name,
                        actorEmail: actor.email, actorRole: actor.role, at: new Date(),
                    });
                    await record.save();
                    await Employee.findByIdAndUpdate(record.employee, { probationStatus: 'Extended' });
                }
                succeeded.push(String(record._id));
            } catch (e) {
                failed.push({ id, reason: e.message });
            }
        }

        logAction(req, 'BULK_UPDATE', 'Probation', null, 'Probation',
            {}, { action, count: succeeded.length, extensionDays },
            `Bulk ${action}: ${succeeded.length} succeeded, ${failed.length} failed — by ${actor.name || actor.role}`);

        return res.status(200).json({
            success: true,
            message: `${succeeded.length} of ${ids.length} record(s) ${action === 'confirm' ? 'confirmed' : 'extended'}`,
            data: { succeeded, failed },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Notice period ────────────────────────────────────────────────────────────

/**
 * PATCH /api/v1/probation/notice-period/:employeeId
 * Body: { noticePeriodDays, reason }
 *
 * Updates the employee master's notice period. If the employee has an in-flight
 * resignation, the resignation's own notice period and last working day are
 * moved with it — otherwise the two would silently disagree and the exit
 * checklist would run against a stale date.
 */
export const HandleUpdateNoticePeriod = async (req, res) => {
    try {
        const { noticePeriodDays, reason } = req.body;
        const days = Number(noticePeriodDays);
        if (!Number.isFinite(days) || days < 0) {
            return res.status(400).json({ success: false, message: 'noticePeriodDays must be 0 or more' });
        }
        if (!reason?.trim()) {
            return res.status(400).json({ success: false, message: 'reason is required' });
        }

        const employee = await Employee.findById(req.params.employeeId)
            .select('firstname lastname empCode organizationID noticePeriodDays');
        if (!employee) return res.status(404).json({ success: false, message: 'Employee not found' });
        if (!(await guardOrgScope(req, res, employee.organizationID))) return;

        const actor = await resolveActor(req);
        const previous = employee.noticePeriodDays || 0;
        employee.noticePeriodDays = days;
        await employee.save();

        logAction(req, 'UPDATE', 'Employee', employee._id, 'Employee',
            { noticePeriodDays: previous }, { noticePeriodDays: days },
            `Notice period changed ${previous} → ${days} day(s) by ${actor.name || actor.role}: ${reason.trim()}`);

        // Keep an in-flight resignation in step with the new notice period.
        let resignationUpdated = null;
        const active = await Resignation.findOne({
            employee: employee._id,
            status: { $in: ['Submitted', 'Acknowledged', 'Accepted'] },
        });
        if (active && !active.noticePeriodWaived) {
            const prevLastDay = active.confirmedLastDay || active.proposedLastDay;
            const base = active.submittedDate || active.createdAt || new Date();
            const newLastDay = addDays(base, days);
            active.noticePeriodDays = days;
            active.confirmedLastDay = newLastDay;
            await active.save();

            logAction(req, 'UPDATE', 'Employee', active._id, 'Resignation',
                { confirmedLastDay: prevLastDay, noticePeriodDays: previous },
                { confirmedLastDay: newLastDay, noticePeriodDays: days },
                `Resignation last working day realigned to the new notice period by ${actor.name || actor.role}`);

            resignationUpdated = { id: active._id, previousLastDay: prevLastDay, newLastDay };
        }

        return res.status(200).json({
            success: true,
            message: `Notice period updated to ${days} day(s)`,
            data: {
                employeeId: employee._id,
                previous,
                noticePeriodDays: days,
                resignationUpdated,
                resignationWaived: !!(active && active.noticePeriodWaived),
            },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Employees with probation ending soon ─────────────────────────────────────

/**
 * GET /api/v1/probation/due-soon
 * Query: ?days=N — defaults to the org's configured probationDueDays.
 */
export const HandleGetDueSoon = async (req, res) => {
    try {
        const { rows, policy } = await collectRows(req);

        // No literal window here: the default comes from the org's own
        // featuresConfig.automation.probationDueDays (which itself defaults in
        // the Organization schema), so the number is configured in one place.
        const requested = parseInt(req.query.days, 10);
        const window = Number.isFinite(requested) && requested > 0
            ? requested
            : policy.resolveDueSoonDays(req.ORGID);

        const dueSoon = rows.filter(r => {
            if (!ACTIVE_STATUSES.includes(r.status)) return false;
            const left = daysUntil(effectiveEndDate(r));
            return left !== null && left >= 0 && left <= window;
        }).sort((a, b) => new Date(effectiveEndDate(a)) - new Date(effectiveEndDate(b)));

        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 500);
        return res.status(200).json({
            success: true,
            data: dueSoon.slice(0, limit),
            meta: { window, total: dueSoon.length },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ═══ REPORTS ═════════════════════════════════════════════════════════════════
//
//  Three reports, one substrate. All of them read `collectRows` — the same merge
//  of stored documents and policy-derived rows the list uses — so a number in a
//  report and the same number on the list can never disagree.
//
//    /reports/manager-review   who reviewed whom, and did HR follow it
//    /reports/summary          outcome analytics across every cycle
//    /reports/history/:empId   one employee, all N probation cycles
// ═════════════════════════════════════════════════════════════════════════════

const REVIEW_SORTERS = {
    ...SORTERS,
    recommendation: (r) => r.managerReview?.recommendation || '~',   // '~' sorts unreviewed last
    reviewDate:     (r) => new Date(r.managerReview?.submittedAt || 0).getTime(),
    reviewer:       (r) => String(r.managerReview?.reviewerName || '').toLowerCase(),
};

/** The register carries columns the list does not, so it sorts on them too. */
const REGISTER_SORTERS = {
    ...SORTERS,
    joiningDate:    (r) => new Date(r.employee?.joiningDate || 0).getTime(),
    department:     (r) => String(r.employee?.department?.name || '').toLowerCase(),
    designation:    (r) => String(r.employee?.designation?.name || '').toLowerCase(),
    manager:        (r) => String(r.reportingManagerName || '').toLowerCase(),
    recommendation: (r) => r.managerReview?.recommendation || '~',
    extensions:     (r) => r.extensionCount || 0,
    closedOn:       (r) => new Date(r.confirmedAt || r.terminatedAt || 0).getTime(),
};

/** Extension-log rows are events, not employees — they need their own keys. */
const EXTENSION_SORTERS = {
    date:     (e) => new Date(e.at || 0).getTime(),
    days:     (e) => e.days,
    employee: (e) => `${e.employee?.firstname || ''} ${e.employee?.lastname || ''}`.trim().toLowerCase(),
    empCode:  (e) => String(e.employee?.empCode || '').toLowerCase(),
    reason:   (e) => String(e.reason || '').toLowerCase(),
    actor:    (e) => String(e.actorName || '').toLowerCase(),
    toDate:   (e) => new Date(e.toDate || 0).getTime(),
};

const RECOMMENDATIONS = ['CONFIRM', 'EXTEND', 'TERMINATE'];

/** Percentage with one decimal, guarded against a zero denominator. */
const pct = (n, d) => (d > 0 ? Math.round((n / d) * 1000) / 10 : 0);

/** Whole days between two dates, or null when either is missing. */
const daysBetween = (from, to) => {
    if (!from || !to) return null;
    const a = new Date(from); a.setUTCHours(0, 0, 0, 0);
    const b = new Date(to);   b.setUTCHours(0, 0, 0, 0);
    return Math.round((b - a) / 86400000);
};

/** "YYYY-MM" in UTC — the key every month-grouped report in this file uses. */
const monthKeyOf = (d) => {
    const x = new Date(d);
    return `${x.getUTCFullYear()}-${String(x.getUTCMonth() + 1).padStart(2, '0')}`;
};

const average = (values) => {
    const nums = values.filter(v => Number.isFinite(v));
    return nums.length ? Math.round(nums.reduce((s, v) => s + v, 0) / nums.length) : null;
};

/**
 * The two things a probation record cannot answer about itself.
 *
 *  1. Was the confirmation letter actually issued? A confirmation with no letter
 *     is the single most common probation audit finding — the status says
 *     "Confirmed" while the employee has nothing in writing. The letter engine
 *     auto-issues on `probation.confirmed`, but the trigger is non-fatal by
 *     design (a missing letterhead must never fail a confirmation), so it can
 *     silently not have happened. Manually issued letters count too, hence the
 *     match on `letterTypeKey` as well as the trigger event.
 *
 *  2. Did the employee RESIGN during probation? Termination is recorded on the
 *     probation; a resignation is not, so counting only terminations understates
 *     probation attrition by exactly the people who left of their own accord —
 *     usually the larger half.
 *
 * Two queries for the whole report, keyed by employee, so no row does its own lookup.
 */
const buildProbationComplianceMaps = async (rows) => {
    const employeeIds = rows.map(r => r.employee?._id || r.employee).filter(Boolean);
    if (!employeeIds.length) return { letterByEmployee: new Map(), exitByEmployee: new Map() };

    const [letters, resignations] = await Promise.all([
        IssuedLetter.find({
            'subject.employeeID': { $in: employeeIds },
            $or: [{ triggerEvent: 'probation.confirmed' }, { letterTypeKey: 'confirmation' }],
            // A draft/cancelled/failed letter is not a letter the employee has.
            status: { $in: ['issued', 'materialized', 'acknowledged'] },
        }).select('subject.employeeID referenceNumber issuedAt status triggerSourceID').lean(),
        Resignation.find({ employee: { $in: employeeIds } })
            .select('employee submittedDate confirmedLastDay proposedLastDay status').lean(),
    ]);

    const letterByEmployee = new Map();
    for (const l of letters) {
        const key = String(l.subject?.employeeID);
        const prev = letterByEmployee.get(key);
        // Newest issued letter wins — a re-issue supersedes the original.
        if (!prev || new Date(l.issuedAt || 0) > new Date(prev.issuedAt || 0)) {
            letterByEmployee.set(key, {
                referenceNumber: l.referenceNumber || '',
                issuedAt: l.issuedAt || null,
                status: l.status,
                probationID: l.triggerSourceID || null,
            });
        }
    }

    const exitByEmployee = new Map();
    for (const r of resignations) {
        const key = String(r.employee);
        const prev = exitByEmployee.get(key);
        if (!prev || new Date(r.submittedDate || 0) > new Date(prev.submittedDate || 0)) {
            exitByEmployee.set(key, {
                submittedDate: r.submittedDate || null,
                lastDay: r.confirmedLastDay || r.proposedLastDay || null,
                status: r.status,
            });
        }
    }

    return { letterByEmployee, exitByEmployee };
};

/**
 * Was this resignation submitted while the employee was still on probation?
 * Withdrawn resignations do not count — the person did not leave.
 */
const isResignationDuringProbation = (row, exit) => {
    if (!exit?.submittedDate || exit.status === 'Withdrawn') return false;
    const at = new Date(exit.submittedDate);
    const start = row.probationStartDate ? new Date(row.probationStartDate) : null;
    const end = effectiveEndDate(row) ? new Date(effectiveEndDate(row)) : null;
    if (!start || !end) return false;
    return at >= start && at <= end;
};

// ─── Manager review report ────────────────────────────────────────────────────

/**
 * GET /api/v1/probation/reports/manager-review
 *
 * The report this module was missing. `Employee.probationManagerReview` is
 * written by the reporting manager from My Team, and until now nothing in HR or
 * Admin read it — the recommendation that is supposed to drive the confirm /
 * extend / terminate decision was invisible to the people making that decision.
 *
 * Query (on top of the shared organizationID / search / page / limit / all):
 *   reviewState     awaiting | recommended | actioned | closedNoReview | all
 *   recommendation  CONFIRM | EXTEND | TERMINATE
 *   alignment       Aligned | Overridden | Pending
 *   stale=true      only reviews that predate the latest extension
 *   bucket          active | dueSoon | overdue | completed
 *   sortBy          the list keys, plus recommendation | reviewDate | reviewer
 *
 * `meta.counts` covers the whole filtered set so the tiles hold still while paging.
 */
export const HandleGetManagerReviewReport = async (req, res) => {
    try {
        const { rows, policy, allowedOrgIDs } = await collectRows(req);
        const dueSoonWindow = policy.resolveDueSoonDays(req.ORGID);

        const isOpen = (r) => ACTIVE_STATUSES.includes(r.status);

        // Review state is a function of BOTH the review and the probation:
        // "awaiting" only means something while the probation is still running,
        // and a cycle closed with no manager input at all is its own finding —
        // that is the governance gap an HR head actually wants counted.
        const stateOf = (r) => {
            const has = r.managerReview?.hasReview;
            if (isOpen(r)) return has ? 'recommended' : 'awaiting';
            return has ? 'actioned' : 'closedNoReview';
        };

        const counts = {
            total: rows.length,
            awaiting: 0, recommended: 0, actioned: 0, closedNoReview: 0,
            aligned: 0, overridden: 0, stale: 0,
            reviewed: 0,
            // Unreviewed probations that are already due or past their end date —
            // the chase list, and the only count here that is time-sensitive.
            awaitingUrgent: 0,
            byRecommendation: { CONFIRM: 0, EXTEND: 0, TERMINATE: 0 },
        };

        rows.forEach(r => {
            const state = stateOf(r);
            counts[state] += 1;
            const mr = r.managerReview || {};
            if (mr.hasReview) {
                counts.reviewed += 1;
                if (RECOMMENDATIONS.includes(mr.recommendation)) counts.byRecommendation[mr.recommendation] += 1;
                if (mr.alignment === 'Aligned')    counts.aligned += 1;
                if (mr.alignment === 'Overridden') counts.overridden += 1;
                if (mr.isStale) counts.stale += 1;
            } else if (state === 'awaiting') {
                const b = bucketOf(r, dueSoonWindow);
                if (b === 'dueSoon' || b === 'overdue') counts.awaitingUrgent += 1;
            }
        });
        counts.coveragePct = pct(counts.reviewed, counts.total);
        counts.alignmentPct = pct(counts.aligned, counts.aligned + counts.overridden);

        let filtered = rows;
        const { reviewState, recommendation, alignment, stale, bucket } = req.query;
        if (reviewState && reviewState !== 'all') filtered = filtered.filter(r => stateOf(r) === reviewState);
        if (recommendation) filtered = filtered.filter(r => r.managerReview?.recommendation === recommendation);
        if (alignment)      filtered = filtered.filter(r => r.managerReview?.alignment === alignment);
        if (stale === 'true' || stale === true) filtered = filtered.filter(r => r.managerReview?.isStale);
        if (bucket && bucket !== 'all') filtered = filtered.filter(r => bucketOf(r, dueSoonWindow) === bucket);

        sortRows(filtered, REVIEW_SORTERS, req.query.sortBy, req.query.sortOrder, 'endDate');

        const { data, page, limit, total, totalPages } = paginate(req, filtered);

        const organizations = buildOrgOptions(policy, allowedOrgIDs);

        return res.status(200).json({
            success: true,
            data: data.map(r => ({ ...r, reviewState: stateOf(r), bucket: bucketOf(r, dueSoonWindow) })),
            meta: { page, limit, total, totalPages, counts, dueSoonWindow, organizations },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Analytics summary ────────────────────────────────────────────────────────

/**
 * GET /api/v1/probation/reports/summary
 * Query: organizationID, search, months (trend window, default 12)
 *
 * Outcomes are measured across EVERY stored cycle, not just the current one —
 * an employee confirmed, re-probated and confirmed again is two confirmations,
 * and averaging over "the latest row per employee" would quietly lose the first.
 * The bucket totals, in contrast, describe where people stand TODAY, so those
 * come from the current-cycle rows.
 */
export const HandleGetProbationSummary = async (req, res) => {
    try {
        const { rows, storedAll, policy, allowedOrgIDs } = await collectRows(req);
        const dueSoonWindow = policy.resolveDueSoonDays(req.ORGID);

        // ── Where everyone stands today ──────────────────────────────────────
        const totals = { employees: rows.length, cycles: storedAll.length + rows.filter(r => r.isDerived).length,
            active: 0, dueSoon: 0, overdue: 0, completed: 0 };
        rows.forEach(r => { totals[bucketOf(r, dueSoonWindow)] += 1; });

        // ── Outcomes across the full history ─────────────────────────────────
        const confirmed  = storedAll.filter(c => c.status === 'Confirmed');
        const terminated = storedAll.filter(c => c.status === 'Terminated');
        const closed     = confirmed.length + terminated.length;
        const withExtensions = storedAll.filter(c => (c.extensions?.length || 0) > 0);

        const outcomes = {
            cycles: storedAll.length,
            confirmed: confirmed.length,
            terminated: terminated.length,
            stillRunning: storedAll.filter(c => ACTIVE_STATUSES.includes(c.status)).length,
            confirmationRate: pct(confirmed.length, closed),
            terminationRate:  pct(terminated.length, closed),
            extensionRate:    pct(withExtensions.length, storedAll.length),
            extensionsTotal:  storedAll.reduce((s, c) => s + (c.extensions?.length || 0), 0),
            extensionDaysAvg: average(storedAll.flatMap(c => (c.extensions || []).map(x => Number(x.days)))),
            // Planned length vs how long it actually took to get to a decision.
            plannedDaysAvg:   average(storedAll.map(c => Number(c.durationDays))),
            daysToConfirmAvg: average(confirmed.map(c => daysBetween(c.probationStartDate, c.confirmedAt))),
            // Confirmations signed off after the probation had already ended.
            confirmedLate:    confirmed.filter(c => {
                const d = daysBetween(effectiveEndDate(c), c.confirmedAt);
                return d !== null && d > 0;
            }).length,
        };

        // ── Manager review coverage ──────────────────────────────────────────
        const reviewed = rows.filter(r => r.managerReview?.hasReview);
        const review = {
            reviewed: reviewed.length,
            awaiting: rows.filter(r => !r.managerReview?.hasReview && ACTIVE_STATUSES.includes(r.status)).length,
            coveragePct: pct(reviewed.length, rows.length),
            stale: rows.filter(r => r.managerReview?.isStale).length,
            byRecommendation: RECOMMENDATIONS.reduce((acc, k) => {
                acc[k] = reviewed.filter(r => r.managerReview.recommendation === k).length;
                return acc;
            }, {}),
            aligned:    rows.filter(r => r.managerReview?.alignment === 'Aligned').length,
            overridden: rows.filter(r => r.managerReview?.alignment === 'Overridden').length,
        };
        review.alignmentPct = pct(review.aligned, review.aligned + review.overridden);

        // ── Attrition during probation, and confirmation-letter compliance ───
        const { letterByEmployee, exitByEmployee } = await buildProbationComplianceMaps(rows);

        const empKey = (r) => String(r.employee?._id || r.employee || '');
        const resignedDuring = rows.filter(r => isResignationDuringProbation(r, exitByEmployee.get(empKey(r))));

        const confirmedRows = rows.filter(r => r.status === 'Confirmed');
        const terminatedRows = rows.filter(r => r.status === 'Terminated');

        // Everyone who left during probation, however they left, against everyone
        // whose probation reached an outcome. Counting terminations alone — which
        // is all the Probation document knows about — understates this by the
        // people who resigned, usually the larger half.
        const attrition = {
            terminated: terminatedRows.length,
            resigned: resignedDuring.length,
            exits: terminatedRows.length + resignedDuring.length,
        };
        attrition.rate = pct(attrition.exits, attrition.exits + confirmedRows.length);

        const withLetter = confirmedRows.filter(r => letterByEmployee.has(empKey(r)));
        const letterCompliance = {
            confirmed: confirmedRows.length,
            issued: withLetter.length,
            missing: confirmedRows.length - withLetter.length,
            pct: pct(withLetter.length, confirmedRows.length),
        };

        // ── Confirmations coming up ──────────────────────────────────────────
        // Forward-looking, unlike everything above: who HR has to act on next.
        const activeRows = rows.filter(r => ACTIVE_STATUSES.includes(r.status));
        const upcoming = { next30: 0, next60: 0, next90: 0, overdue: 0, byMonth: [] };
        const upcomingMonths = new Map();
        activeRows.forEach(r => {
            const left = daysUntil(effectiveEndDate(r));
            if (left === null) return;
            if (left < 0) { upcoming.overdue += 1; return; }
            if (left <= 30) upcoming.next30 += 1;
            if (left <= 60) upcoming.next60 += 1;
            if (left <= 90) upcoming.next90 += 1;
            const key = monthKeyOf(effectiveEndDate(r));
            const bucketRow = upcomingMonths.get(key) || { month: key, count: 0, unreviewed: 0 };
            bucketRow.count += 1;
            if (!r.managerReview?.hasReview) bucketRow.unreviewed += 1;
            upcomingMonths.set(key, bucketRow);
        });
        upcoming.byMonth = [...upcomingMonths.values()].sort((a, b) => a.month.localeCompare(b.month)).slice(0, 12);

        // ── Extensions ───────────────────────────────────────────────────────
        // `extensions[]` is the only durable record of who moved a date and why;
        // rolled up here it answers "why do our probations keep slipping".
        const extensionEvents = storedAll.flatMap(c => (c.extensions || []).map(x => ({
            ...x, employee: c.employee, cycleId: c._id,
        })));
        const extendedEmployeeCounts = new Map();
        storedAll.forEach(c => {
            const n = c.extensions?.length || 0;
            if (!n) return;
            const k = String(c.employee?._id || c.employee);
            extendedEmployeeCounts.set(k, (extendedEmployeeCounts.get(k) || 0) + n);
        });
        const reasonMap = new Map();
        extensionEvents.forEach(x => {
            const key = (x.reason || '').trim() || 'Not stated';
            const e = reasonMap.get(key) || { reason: key, count: 0, days: 0 };
            e.count += 1;
            e.days += Number(x.days || 0);
            reasonMap.set(key, e);
        });
        const extensionsReport = {
            events: extensionEvents.length,
            employeesExtended: extendedEmployeeCounts.size,
            // Extended more than once — the population where a probation is being
            // used to defer a decision rather than to make one.
            repeatExtended: [...extendedEmployeeCounts.values()].filter(n => n > 1).length,
            daysTotal: extensionEvents.reduce((s, x) => s + Number(x.days || 0), 0),
            daysAvg: average(extensionEvents.map(x => Number(x.days))),
            byReason: [...reasonMap.values()].sort((a, b) => b.count - a.count),
        };

        // ── Roll-ups ─────────────────────────────────────────────────────────
        const rollup = (keyFn) => {
            const map = new Map();
            rows.forEach(r => {
                const key = keyFn(r) || '—';
                if (!map.has(key)) map.set(key, {
                    key, active: 0, dueSoon: 0, overdue: 0, completed: 0, total: 0,
                    reviewed: 0, awaiting: 0, confirmed: 0, terminated: 0,
                });
                const e = map.get(key);
                e[bucketOf(r, dueSoonWindow)] += 1;
                e.total += 1;
                if (r.managerReview?.hasReview) e.reviewed += 1;
                else if (ACTIVE_STATUSES.includes(r.status)) e.awaiting += 1;
                if (r.status === 'Confirmed')  e.confirmed += 1;
                if (r.status === 'Terminated') e.terminated += 1;
            });
            return [...map.values()]
                .map(e => ({ ...e, coveragePct: pct(e.reviewed, e.total) }))
                .sort((a, b) => b.total - a.total);
        };
        const refName = (v) => (v && typeof v === 'object' ? v.name || '' : '');

        // ── By reporting manager ─────────────────────────────────────────────
        // The rollup that org/department cannot give you: probation is a manager's
        // judgement, so outcomes and review discipline belong to the manager, not
        // to the department they happen to sit in. `leadDays` is how far BEFORE the
        // probation ended the review arrived — negative means it came in late.
        const managerMap = new Map();
        rows.forEach(r => {
            const mgr = (r.employee?.reportingManagerIDs || [])[0];
            const key = mgr && typeof mgr === 'object'
                ? `${mgr.firstname || ''} ${mgr.lastname || ''}`.trim() || String(mgr._id)
                : 'Unassigned';
            if (!managerMap.has(key)) managerMap.set(key, {
                key, empCode: (mgr && typeof mgr === 'object' ? mgr.empCode : '') || '',
                total: 0, active: 0, dueSoon: 0, overdue: 0, completed: 0,
                reviewed: 0, awaiting: 0, confirmed: 0, terminated: 0, _lead: [],
            });
            const e = managerMap.get(key);
            e[bucketOf(r, dueSoonWindow)] += 1;
            e.total += 1;
            if (r.status === 'Confirmed')  e.confirmed += 1;
            if (r.status === 'Terminated') e.terminated += 1;
            if (r.managerReview?.hasReview) {
                e.reviewed += 1;
                const lead = daysBetween(r.managerReview.submittedAt, effectiveEndDate(r));
                if (lead !== null) e._lead.push(lead);
            } else if (ACTIVE_STATUSES.includes(r.status)) {
                e.awaiting += 1;
            }
        });
        const byManager = [...managerMap.values()]
            .map(({ _lead, ...e }) => ({
                ...e,
                coveragePct: pct(e.reviewed, e.total),
                reviewLeadDaysAvg: average(_lead),
            }))
            .sort((a, b) => b.total - a.total);

        // ── 12-month trend, from the cycles themselves ───────────────────────
        const months = Math.min(Math.max(parseInt(req.query.months, 10) || 12, 1), 36);
        const trend = [];
        const cursor = todayUTC();
        cursor.setUTCDate(1);
        for (let i = months - 1; i >= 0; i -= 1) {
            const d = new Date(cursor);
            d.setUTCMonth(d.getUTCMonth() - i);
            trend.push({ month: monthKeyOf(d), started: 0, confirmed: 0, terminated: 0, extended: 0 });
        }
        const trendIndex = new Map(trend.map((t, i) => [t.month, i]));
        const bump = (date, field) => {
            if (!date) return;
            const i = trendIndex.get(monthKeyOf(date));
            if (i !== undefined) trend[i][field] += 1;
        };
        storedAll.forEach(c => {
            bump(c.probationStartDate, 'started');
            bump(c.confirmedAt, 'confirmed');
            bump(c.terminatedAt, 'terminated');
            (c.extensions || []).forEach(x => bump(x.at, 'extended'));
        });
        // Derived rows have no stored document but their probation genuinely started.
        rows.filter(r => r.isDerived).forEach(r => bump(r.probationStartDate, 'started'));

        // ── Ageing of everyone still on probation ────────────────────────────
        const AGE_BANDS = [
            { key: 'overdue', label: 'Overdue',    test: (d) => d < 0 },
            { key: '0-7',     label: '0–7 days',   test: (d) => d <= 7 },
            { key: '8-15',    label: '8–15 days',  test: (d) => d <= 15 },
            { key: '16-30',   label: '16–30 days', test: (d) => d <= 30 },
            { key: '31-60',   label: '31–60 days', test: (d) => d <= 60 },
            { key: '60+',     label: '60+ days',   test: () => true },
        ];
        const organizations = buildOrgOptions(policy, allowedOrgIDs);

        const ageing = AGE_BANDS.map(b => ({ key: b.key, label: b.label, count: 0, unreviewed: 0 }));
        rows.filter(r => ACTIVE_STATUSES.includes(r.status)).forEach(r => {
            const left = daysUntil(effectiveEndDate(r));
            if (left === null) return;
            const idx = AGE_BANDS.findIndex(b => b.test(left));
            ageing[idx].count += 1;
            if (!r.managerReview?.hasReview) ageing[idx].unreviewed += 1;
        });

        return res.status(200).json({
            success: true,
            data: {
                totals, outcomes, review, ageing, trend,
                upcoming,
                attrition,
                letterCompliance,
                extensions: extensionsReport,
                byOrganization: rollup(r => r.organizationID?.name),
                byDepartment:   rollup(r => refName(r.employee?.department)),
                byDesignation:  rollup(r => refName(r.employee?.designation)),
                byManager,
            },
            // Org list comes from the caller's SCOPE, not from the rows in the
            // result — the standalone reports page builds its org filter from
            // this, and deriving it from rows would collapse the dropdown to a
            // single entry as soon as an org was picked.
            meta: { dueSoonWindow, months, organizations },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Probation register ───────────────────────────────────────────────────────

/**
 * GET /api/v1/probation/reports/register
 *
 * The canonical row-level report — one line per employee, every date, every
 * actor, the manager's recommendation, the confirmation letter and whether they
 * left during probation. This is the sheet an HR team files and an auditor asks
 * for; the Probation Management list is a worklist and deliberately shows less.
 *
 * It is a separate endpoint from `/all` rather than more columns on it, because
 * the letter and resignation joins are real work that the worklist should not
 * pay for on every page turn.
 *
 * Query: organizationID, includeDescendants, search, bucket, status, reviewState,
 *        dueWithin=<days> (active probations ending within N days — this is what
 *        the Upcoming Confirmations view is), missingLetter=true,
 *        exitedDuringProbation=true, sortBy, sortOrder, page/limit/all.
 */
export const HandleGetProbationRegister = async (req, res) => {
    try {
        const { rows, policy, allowedOrgIDs } = await collectRows(req);
        const dueSoonWindow = policy.resolveDueSoonDays(req.ORGID);
        const { letterByEmployee, exitByEmployee } = await buildProbationComplianceMaps(rows);

        const enriched = rows.map(r => {
            const key = String(r.employee?._id || r.employee || '');
            const exit = exitByEmployee.get(key) || null;
            const duringProbation = isResignationDuringProbation(r, exit);
            const manager = (r.employee?.reportingManagerIDs || [])[0];
            return {
                ...r,
                bucket: bucketOf(r, dueSoonWindow),
                daysLeft: daysUntil(effectiveEndDate(r)),
                effectiveEndDate: effectiveEndDate(r),
                extensionCount: r.extensions?.length || 0,
                extensionDaysTotal: (r.extensions || []).reduce((s, x) => s + Number(x.days || 0), 0),
                reportingManagerName: manager && typeof manager === 'object'
                    ? `${manager.firstname || ''} ${manager.lastname || ''}`.trim() : '',
                confirmationLetter: letterByEmployee.get(key) || null,
                // Only surfaced when it happened DURING the probation — a
                // resignation two years after confirmation is not probation attrition.
                exitDuringProbation: duringProbation ? exit : null,
            };
        });

        let filtered = enriched;
        const { bucket, status, reviewState, dueWithin, missingLetter, exitedDuringProbation } = req.query;
        if (status) filtered = filtered.filter(r => r.status === status);
        if (bucket && bucket !== 'all') filtered = filtered.filter(r => r.bucket === bucket);
        if (reviewState === 'reviewed')  filtered = filtered.filter(r => r.managerReview?.hasReview);
        if (reviewState === 'unreviewed') filtered = filtered.filter(r => !r.managerReview?.hasReview);

        const within = parseInt(dueWithin, 10);
        if (Number.isFinite(within) && within > 0) {
            filtered = filtered.filter(r =>
                ACTIVE_STATUSES.includes(r.status) && r.daysLeft !== null && r.daysLeft >= 0 && r.daysLeft <= within);
        }
        if (missingLetter === 'true' || missingLetter === true) {
            filtered = filtered.filter(r => r.status === 'Confirmed' && !r.confirmationLetter);
        }
        if (exitedDuringProbation === 'true' || exitedDuringProbation === true) {
            filtered = filtered.filter(r => r.exitDuringProbation || r.status === 'Terminated');
        }

        sortRows(filtered, REGISTER_SORTERS, req.query.sortBy, req.query.sortOrder, 'endDate');
        const { data, page, limit, total, totalPages } = paginate(req, filtered);

        return res.status(200).json({
            success: true,
            data,
            meta: {
                page, limit, total, totalPages, dueSoonWindow,
                organizations: buildOrgOptions(policy, allowedOrgIDs),
                counts: {
                    total: enriched.length,
                    confirmed: enriched.filter(r => r.status === 'Confirmed').length,
                    terminated: enriched.filter(r => r.status === 'Terminated').length,
                    missingLetter: enriched.filter(r => r.status === 'Confirmed' && !r.confirmationLetter).length,
                    exitedDuringProbation: enriched.filter(r => r.exitDuringProbation).length,
                },
            },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Extension log ────────────────────────────────────────────────────────────

/**
 * GET /api/v1/probation/reports/extensions
 *
 * One row per EXTENSION EVENT, not per employee — `Probation.extensions[]`
 * flattened. `extendedUntil` is overwritten by each extension, so this array is
 * the only place a second extension does not erase the first, and this report is
 * the only view that reads them all.
 *
 * Answers the question a status list cannot: why do probations here keep
 * slipping, who is extending them, and who has been extended more than once.
 *
 * Query: organizationID, includeDescendants, search, reason, from, to,
 *        sortBy (date|days|employee|reason|actor), sortOrder, page/limit/all.
 */
export const HandleGetProbationExtensionLog = async (req, res) => {
    try {
        const { storedAll, policy, allowedOrgIDs } = await collectRows(req);

        // How many times each employee has been extended, across every cycle —
        // so a single row can say "3rd extension" without the client re-deriving it.
        const perEmployee = new Map();
        storedAll.forEach(c => {
            const key = String(c.employee?._id || c.employee);
            perEmployee.set(key, (perEmployee.get(key) || 0) + (c.extensions?.length || 0));
        });

        let events = storedAll.flatMap(c =>
            (c.extensions || []).map((x, i) => ({
                _id: `${c._id}:${i}`,
                probationID: c._id,
                employee: c.employee,
                organizationID: c.organizationID,
                probationStatus: c.status,
                sequence: i + 1,
                employeeExtensionCount: perEmployee.get(String(c.employee?._id || c.employee)) || 1,
                fromDate: x.fromDate || null,
                toDate: x.toDate || null,
                days: Number(x.days || 0),
                reason: (x.reason || '').trim() || 'Not stated',
                actorName: x.actorName || '',
                actorEmail: x.actorEmail || '',
                actorRole: x.actorRole || '',
                at: x.at || null,
            })));

        const { reason, from, to } = req.query;
        if (reason) events = events.filter(e => e.reason === reason);
        if (from) {
            const f = new Date(from); f.setUTCHours(0, 0, 0, 0);
            events = events.filter(e => e.at && new Date(e.at) >= f);
        }
        if (to) {
            const t = new Date(to); t.setUTCHours(23, 59, 59, 999);
            events = events.filter(e => e.at && new Date(e.at) <= t);
        }

        sortRows(events, EXTENSION_SORTERS, req.query.sortBy, req.query.sortOrder, 'date');
        const { data, page, limit, total, totalPages } = paginate(req, events);

        const reasonMap = new Map();
        events.forEach(e => {
            const r = reasonMap.get(e.reason) || { reason: e.reason, count: 0, days: 0 };
            r.count += 1; r.days += e.days;
            reasonMap.set(e.reason, r);
        });

        return res.status(200).json({
            success: true,
            data,
            meta: {
                page, limit, total, totalPages,
                organizations: buildOrgOptions(policy, allowedOrgIDs),
                counts: {
                    events: events.length,
                    employees: new Set(events.map(e => String(e.employee?._id || e.employee))).size,
                    repeatExtended: [...perEmployee.values()].filter(n => n > 1).length,
                    daysTotal: events.reduce((s, e) => s + e.days, 0),
                    daysAvg: average(events.map(e => e.days)),
                },
                byReason: [...reasonMap.values()].sort((a, b) => b.count - a.count),
            },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Per-employee probation history ───────────────────────────────────────────

/**
 * GET /api/v1/probation/reports/history/:employeeId
 *
 * Every probation cycle one employee has ever had, oldest first, with the
 * manager reviews written against each. An employee CAN accumulate cycles — a
 * second probation is allowed once the first closed — so this endpoint is built
 * around N documents from the start rather than assuming one.
 *
 * Reviews are matched to a cycle by `probationCycleID` where it was recorded.
 * Older reviews (and any written while the probation was still policy-derived)
 * carry no cycle id, so they fall back to the cycle whose date range contains
 * the submission — and to the last cycle that had already started, if none does.
 */
export const HandleGetEmployeeProbationHistory = async (req, res) => {
    try {
        const { employeeId } = req.params;
        if (!mongoose.Types.ObjectId.isValid(employeeId)) {
            return res.status(400).json({ success: false, message: 'Invalid employee id' });
        }

        const employee = await Employee.findById(employeeId)
            .select(`${EMPLOYEE_ROW_FIELDS} probationManagerReviews confirmationDate separationStatus`)
            .populate(EMPLOYEE_SUB_POPULATE)
            .populate('organizationID', 'name')
            .populate('probationManagerReviews.reviewerID', 'firstname lastname empCode')
            .lean();
        if (!employee) return res.status(404).json({ success: false, message: 'Employee not found' });
        if (!(await guardOrgScope(req, res, employee.organizationID?._id || employee.organizationID))) return;
        await fillDeputedHostFields([employee]);

        const policy = await buildOrgProbationPolicyMap();
        const docs = await Probation.find({ employee: employeeId }).populate(POPULATE_ROW).lean();
        await fillDeputedHostFields(docs.map(d => d.employee).filter(Boolean));

        // No stored document — the employee is still on the policy-derived cycle.
        let cycles = sortCyclesOldestFirst(docs);
        if (!cycles.length) {
            const derived = deriveProbationRow(employee, policy, policy.byId);
            cycles = derived ? [derived] : [];
        }

        const reviews = (employee.probationManagerReviews || [])
            .map(rv => ({
                ...rv,
                reviewerName: rv.reviewerName
                    || `${rv.reviewerID?.firstname || ''} ${rv.reviewerID?.lastname || ''}`.trim(),
                reviewerEmpCode: rv.reviewerEmpCode || rv.reviewerID?.empCode || '',
            }))
            .sort((a, b) => new Date(a.submittedAt || 0) - new Date(b.submittedAt || 0));

        // Reviews written before this history existed have only the latest-value
        // mirror to go on; surface it so an employee reviewed once still shows it.
        if (!reviews.length && employee.probationManagerReview?.recommendation) {
            const legacy = employee.probationManagerReview;
            reviews.push({
                ...legacy,
                reviewerName: legacy.reviewerName
                    || `${legacy.reviewerID?.firstname || ''} ${legacy.reviewerID?.lastname || ''}`.trim(),
                reviewerEmpCode: legacy.reviewerEmpCode || legacy.reviewerID?.empCode || '',
                probationCycleID: null,
                isLegacyMirror: true,
            });
        }

        const cycleFor = (review) => {
            if (review.probationCycleID) {
                const byId = cycles.find(c => String(c._id) === String(review.probationCycleID));
                if (byId) return byId;
            }
            const at = new Date(review.submittedAt || review.reviewDate || 0);
            const containing = cycles.find(c =>
                new Date(c.probationStartDate) <= at && at <= addDays(effectiveEndDate(c), 1));
            if (containing) return containing;
            const started = cycles.filter(c => new Date(c.probationStartDate) <= at);
            return started.length ? started[started.length - 1] : cycles[0] || null;
        };

        const reviewsByCycle = new Map();
        const orphanReviews = [];
        reviews.forEach(rv => {
            const cycle = cycleFor(rv);
            if (!cycle) { orphanReviews.push(rv); return; }
            const key = String(cycle._id);
            if (!reviewsByCycle.has(key)) reviewsByCycle.set(key, []);
            reviewsByCycle.get(key).push(rv);
        });

        const enriched = cycles.map((c, i) => {
            const row = { ...c, employee: c.employee || employee };
            return {
                ...row,
                cycleIndex: i + 1,
                cycleCount: cycles.length,
                bucket: bucketOf(row, policy.resolveDueSoonDays(employee.organizationID?._id || employee.organizationID)),
                effectiveEndDate: effectiveEndDate(row),
                daysLeft: daysUntil(effectiveEndDate(row)),
                // How long this cycle actually ran, end to end. Null while it runs.
                actualDays: daysBetween(row.probationStartDate, row.confirmedAt || row.terminatedAt),
                extensionDaysTotal: (row.extensions || []).reduce((s, x) => s + Number(x.days || 0), 0),
                managerReview: managerReviewState(row),
                reviews: reviewsByCycle.get(String(c._id)) || [],
            };
        });

        const totalExtensionDays = enriched.reduce((s, c) => s + c.extensionDaysTotal, 0);
        const current = pickCurrentCycle(enriched);

        return res.status(200).json({
            success: true,
            data: {
                employee: {
                    _id: employee._id,
                    firstname: employee.firstname,
                    lastname: employee.lastname,
                    empCode: employee.empCode,
                    email: employee.email,
                    department: employee.department,
                    designation: employee.designation,
                    organizationID: employee.organizationID,
                    joiningDate: employee.joiningDate,
                    noticePeriodDays: employee.noticePeriodDays || 0,
                    probationStatus: employee.probationStatus || null,
                    confirmationDate: employee.confirmationDate || null,
                    reportingManagerIDs: employee.reportingManagerIDs || [],
                },
                cycles: enriched,
                reviews,
                orphanReviews,
                summary: {
                    cycleCount: enriched.length,
                    currentCycleIndex: current ? current.cycleIndex : null,
                    currentStatus: current?.status || null,
                    firstStart: enriched.length ? enriched[0].probationStartDate : null,
                    latestEnd: current ? current.effectiveEndDate : null,
                    extensionsTotal: enriched.reduce((s, c) => s + (c.extensions?.length || 0), 0),
                    extensionDaysTotal: totalExtensionDays,
                    reviewCount: reviews.length,
                    confirmedCycles: enriched.filter(c => c.status === 'Confirmed').length,
                    terminatedCycles: enriched.filter(c => c.status === 'Terminated').length,
                },
            },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Employee: own probation status ───────────────────────────────────────────

/**
 * GET /api/v1/probation/my
 * Falls back to the derived row so an employee sees their probation even when
 * HR has never touched the record.
 */
export const HandleEmployeeGetMyProbation = async (req, res) => {
    try {
        const employeeId = req.EMid || req.userId;

        // Same cycle rule the rest of the module uses: a running probation wins
        // over a closed one, newest start breaks the tie.
        const stored = pickCurrentCycle(await Probation.find({ employee: employeeId }).lean());
        if (stored) return res.status(200).json({ success: true, data: stored });

        const employee = await Employee.findById(employeeId)
            .select(EMPLOYEE_ROW_FIELDS)
            .populate('department', 'name').populate('designation', 'name').lean();
        if (!employee) return res.status(404).json({ success: false, message: 'No probation record found' });
        await fillDeputedHostFields([employee]);

        const policy = await buildOrgProbationPolicyMap();
        const row = deriveProbationRow(employee, policy, policy.byId);
        if (!row) return res.status(404).json({ success: false, message: 'No probation record found' });

        return res.status(200).json({ success: true, data: row });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};
