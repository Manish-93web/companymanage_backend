// ─────────────────────────────────────────────────────────────────────────────
//  assignmentResolver  —  the ONE place that turns a deputation into an org
// ─────────────────────────────────────────────────────────────────────────────
//  Spec: docs/DEPUTATION.md §5. Replaces `getEffectiveOrgs()` and
//  `buildBillingOrgDeputationMatch()`.
//
//  A deputation is not "which org owns this employee" — it is "which org owns each
//  AXIS of this employee" (§3). Payroll can sit with one org while leave approval,
//  attendance and appraisal sit with another, and statutory sits with a third that
//  nobody chose, because statutory always follows the legal employer.
//
//  That matrix is only real if there is exactly one function that reads it. The moment
//  a controller does its own `Deputation.findOne(...)` to decide an org, it is deciding
//  with whatever axis it happened to think of, and the matrix becomes documentation.
//  So (§15.3):
//
//      NO CONTROLLER MAY QUERY `Deputation` TO MAKE A SCOPING DECISION.
//
//  ── The two window kinds (§5.2a) ─────────────────────────────────────────────
//  `resolveAssignment(employee, date)`            — is this deputation in force ON a day?
//  `resolveAssignmentForMonth(employee, m, y)`    — did it cover ANY PART of a month?
//
//  These are different questions with different answers: a deputation starting on the
//  15th is in force for the month but not on the 1st. Attendance and leave ask the
//  first; payroll asks the second. Picking the wrong one is a bug, not a rounding
//  difference — `getEffectiveOrgs` asked the month question, so its callers keep it.
//
//  ── Why every bound is built with Date.UTC (§12.7) ───────────────────────────
//  Deputation dates are stored at UTC midnight: the UI posts `YYYY-MM-DD` and
//  `new Date('2026-03-01')` is 2026-03-01T00:00:00Z. The old resolver built its month
//  window with `new Date(year, month - 1, 1)` — SERVER-LOCAL midnight. On any
//  UTC-negative host that pulls the window back across UTC midnight of the 1st, so the
//  PREVIOUS month overlaps a deputation that had not started, and February gets billed
//  to the host org. Silent, and the same failure class as §12.1.
//
//  It was left alone in Phase 0 for a reason worth keeping in view: payroll EMPLOYEE
//  SELECTION built the identical local bounds, so selection and resolution were
//  consistently wrong together. Fixing only the resolver would have split them — an
//  employee pulled into org X's payroll run and then computed under org Y, which is
//  worse than the bug. Both live here now, so the bound is introduced once.
//
//  (Measured on this deployment: server TZ is Asia/Kolkata, UTC+5:30, where local and
//  UTC bounds select identically — so this change is a no-op on current hosting and a
//  fix for anyone hosted west of Greenwich.)
// ─────────────────────────────────────────────────────────────────────────────
import mongoose from 'mongoose';
import { Deputation } from '../models/Deputation.model.js';
import { Employee } from '../models/Employee.model.js';
import { DEPUTATION_RESOLVING_STATUSES } from '../config/enums.js';

const idOf = (v) => (v?._id || v)?.toString() || null;
const oid = (v) => (v instanceof mongoose.Types.ObjectId ? v : new mongoose.Types.ObjectId(String(v)));

/** Month window at UTC midnight boundaries. `Date.UTC(y, m, 0)` is the last day of month m. */
export const utcMonthBounds = (month, year) => ({
    start: new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0)),
    end: new Date(Date.UTC(year, month, 0, 23, 59, 59, 999)),
});

/**
 * A single calendar day, as a window.
 *
 * The day is taken from the date's UTC calendar fields, because that is the convention
 * deputation dates are stored in — `YYYY-MM-DD` parsed to UTC midnight. Reading local
 * fields here would reintroduce §12.7 one function further down.
 */
export const utcDayBounds = (date) => {
    const d = new Date(date);
    const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0));
    return { start, end: new Date(start.getTime() + 86399999) };
};

/**
 * Mongo fragment for "this deputation resolves an org and its window intersects
 * [start, end]". A null `endDate` is open-ended, i.e. +Infinity.
 */
const windowMatch = (start, end) => ({
    status: { $in: DEPUTATION_RESOLVING_STATUSES },
    startDate: { $lte: end },
    $or: [{ endDate: null }, { endDate: { $gte: start } }],
});

/**
 * THE selection rule (§5.2). Among the deputations whose window intersects the one
 * asked about, the one that STARTED LAST is in force.
 *
 * Status is only a tie-break between two that started on the same day, and deliberately
 * the WEAKER signal: expiry is swept lazily (§12.4), so `Active` can be stale while
 * `Completed` is the correct answer for a back-dated payroll run. Sorting by status
 * first is exactly the §12.1 bug in a different costume.
 */
const selectInForce = (deputations) =>
    [...deputations].sort((a, b) => {
        const byStart = new Date(b.startDate) - new Date(a.startDate);
        if (byStart !== 0) return byStart;
        return (a.status === 'Active' ? 0 : 1) - (b.status === 'Active' ? 0 : 1);
    })[0] || null;

/**
 * Resolve `payrollOrgID` from the ownership enum — the three-way switch of §3.1.
 *
 * `payrollOrganizationID` is read ONLY in the 'other' branch. That ordering is the
 * whole point: the enum is the discriminator, so there is no nullable foreign key to
 * fall through, and the `salaryOrganizationID: null` trap — where a null silently
 * matched no `$in` and made deputed employees vanish from payroll — cannot come back.
 */
export const payrollOrgOf = (dep, legalOrgID) => {
    if (dep.payrollOwner === 'home') return legalOrgID;
    if (dep.payrollOwner === 'other') return idOf(dep.payrollOrganizationID);
    return idOf(dep.hostOrganizationID);
};

const axisOrg = (owner, legalOrgID, hostOrgID) => (owner === 'home' ? legalOrgID : hostOrgID);

/** Shape returned when no deputation is in force. */
const undeputed = (employee) => {
    const legalOrgID = idOf(employee.organizationID);
    // The permanent salary-org override on the Employee record. Independent of
    // deputation, and still live until Phase 5 drops it.
    const payrollOrgID = idOf(employee.salaryOrganizationID) || legalOrgID;
    return {
        legalOrgID,
        workingOrgID: legalOrgID,
        payrollOrgID,
        leaveApprovalOrgID: legalOrgID,
        leavePolicyOrgID: legalOrgID,
        attendanceOrgID: legalOrgID,
        appraisalOrgID: legalOrgID,
        statutoryOrgID: legalOrgID,
        hostManagerIDs: [],
        isDeputed: false,
        deputation: null,
    };
};

/** Shape returned when `dep` is in force for `employee`. */
const deputed = (employee, dep) => {
    const legalOrgID = idOf(employee.organizationID);
    const hostOrgID = idOf(dep.hostOrganizationID) || legalOrgID;
    return {
        legalOrgID,
        workingOrgID: hostOrgID,
        payrollOrgID: payrollOrgOf(dep, legalOrgID) || hostOrgID,
        // 'both' means either queue may act, so the caller gets both orgs and decides.
        leaveApprovalOrgID: dep.leaveApprovalOwner === 'both'
            ? [legalOrgID, hostOrgID]
            : axisOrg(dep.leaveApprovalOwner, legalOrgID, hostOrgID),
        leavePolicyOrgID: axisOrg(dep.leavePolicyOwner, legalOrgID, hostOrgID),
        attendanceOrgID: axisOrg(dep.attendanceOwner, legalOrgID, hostOrgID),
        appraisalOrgID: axisOrg(dep.appraisalOwner, legalOrgID, hostOrgID),
        // §7 — a hard alias of the legal employer, never settable. If the host really is
        // the employer, that is a transfer, not a deputation.
        statutoryOrgID: legalOrgID,
        hostManagerIDs: (dep.hostManagerIDs || []).map(idOf).filter(Boolean),
        isDeputed: true,
        deputation: dep,
    };
};

/**
 * Is this an employee document we can resolve from, or just an id?
 *
 * Both are objects — `ObjectId` included — so the test is whether the org fields the
 * resolver actually reads are present. A document projected without `organizationID`
 * is treated as an id and refetched: resolving from it would silently return
 * `legalOrgID: null` and put the employee in nobody's payroll run.
 */
const isEmployeeDoc = (v) =>
    !!v
    && typeof v === 'object'
    && !(v instanceof mongoose.Types.ObjectId)
    && v.organizationID !== undefined;

/** Load the employee fields the resolver needs, if given an id rather than a document. */
const asEmployee = async (employeeOrID) => {
    if (isEmployeeDoc(employeeOrID)) return employeeOrID;
    if (!employeeOrID) return null;
    return Employee.findById(idOf(employeeOrID)).select('organizationID salaryOrganizationID').lean();
};

// ── Single-employee resolution ───────────────────────────────────────────────

const resolveWindow = async (employeeOrID, start, end) => {
    const employee = await asEmployee(employeeOrID);
    if (!employee) return null;

    const deps = await Deputation.find({
        employee: oid(employee._id || employeeOrID),
        ...windowMatch(start, end),
    }).lean();

    const inForce = selectInForce(deps);
    return inForce ? deputed(employee, inForce) : undeputed(employee);
};

/**
 * Point-in-time resolution — "which org owns each axis of this employee ON this day".
 * The right question for a check-in, a leave request, or an org-chart render.
 *
 * @param {Object|ObjectId} employeeOrID  employee document (preferred) or its id
 * @param {Date}            date
 */
export const resolveAssignment = async (employeeOrID, date = new Date()) => {
    const { start, end } = utcDayBounds(date);
    return resolveWindow(employeeOrID, start, end);
};

/**
 * Month-window resolution — "did a deputation cover ANY PART of this month".
 * The right question for payroll, and the one `getEffectiveOrgs` asked.
 */
export const resolveAssignmentForMonth = async (employeeOrID, month, year) => {
    const { start, end } = utcMonthBounds(month, year);
    return resolveWindow(employeeOrID, start, end);
};

// ── Bulk resolution (§5.3 — mandatory in any loop over employees) ─────────────

const resolveBulkWindow = async (employees, start, end) => {
    const list = Array.isArray(employees) ? employees.filter(Boolean) : [];
    const out = new Map();
    if (list.length === 0) return out;

    // Accept documents or ids. Documents are preferred and are what the payroll loop
    // already holds — refetching them per employee is exactly the round trip §5.3 bans.
    const docs = new Map();
    const missingIDs = [];
    for (const e of list) {
        if (isEmployeeDoc(e)) docs.set(idOf(e._id), e);
        else missingIDs.push(idOf(e));
    }
    if (missingIDs.length > 0) {
        const fetched = await Employee.find({ _id: { $in: missingIDs.map(oid) } })
            .select('organizationID salaryOrganizationID').lean();
        for (const e of fetched) docs.set(idOf(e._id), e);
    }

    const ids = [...docs.keys()];
    // One query for every employee in the loop, not one per employee.
    const deps = await Deputation.find({
        employee: { $in: ids.map(oid) },
        ...windowMatch(start, end),
    }).lean();

    const byEmployee = new Map();
    for (const d of deps) {
        const key = idOf(d.employee);
        if (!byEmployee.has(key)) byEmployee.set(key, []);
        byEmployee.get(key).push(d);
    }

    for (const [id, employee] of docs) {
        const inForce = selectInForce(byEmployee.get(id) || []);
        out.set(id, inForce ? deputed(employee, inForce) : undeputed(employee));
    }
    return out;
};

/** @returns {Promise<Map<string, Object>>} employeeID → resolved assignment, on `date`. */
export const resolveAssignmentsBulk = async (employees, date = new Date()) => {
    const { start, end } = utcDayBounds(date);
    return resolveBulkWindow(employees, start, end);
};

/** @returns {Promise<Map<string, Object>>} employeeID → resolved assignment, for the month. */
export const resolveAssignmentsBulkForMonth = async (employees, month, year) => {
    const { start, end } = utcMonthBounds(month, year);
    return resolveBulkWindow(employees, start, end);
};

// ── Org-scoped list helpers (§5.4) ───────────────────────────────────────────
//
//  Both orgs READ; the owner WRITES (§3). Any list, report or dashboard that filters on
//  `organizationID` has to union `deputedInEmployeeIDs` or say here why it does not
//  (§15.5) — otherwise the host org cannot see the people working in its own building.

const rangeOf = (dateRange) => {
    if (!dateRange) {
        const now = new Date();
        return utcDayBounds(now);
    }
    if (dateRange.start || dateRange.end) {
        return {
            start: dateRange.start ? new Date(dateRange.start) : new Date(0),
            end: dateRange.end ? new Date(dateRange.end) : new Date(8640000000000000),
        };
    }
    return utcDayBounds(dateRange);
};

const distinctEmployeeIDs = async (match) => {
    const ids = await Deputation.distinct('employee', match);
    return ids.map(oid);
};

/** Employees deputed INTO `orgIDs` during `dateRange` (host org's view). */
export const deputedInEmployeeIDs = async (orgIDs, dateRange = null) => {
    const orgs = (orgIDs || []).map(idOf).filter(Boolean).map(oid);
    if (orgs.length === 0) return [];
    const { start, end } = rangeOf(dateRange);
    return distinctEmployeeIDs({
        hostOrganizationID: { $in: orgs },
        // A within-organization deputation (§9.8) has host === home. It is not "deputed
        // in" from anywhere — the org can already see the employee — so excluding it
        // keeps the union from double-counting its own staff.
        $expr: { $ne: ['$hostOrganizationID', '$homeOrganizationID'] },
        ...windowMatch(start, end),
    });
};

/** Employees deputed OUT of `orgIDs` during `dateRange` (home org's view). */
export const deputedOutEmployeeIDs = async (orgIDs, dateRange = null) => {
    const orgs = (orgIDs || []).map(idOf).filter(Boolean).map(oid);
    if (orgs.length === 0) return [];
    const { start, end } = rangeOf(dateRange);
    return distinctEmployeeIDs({
        homeOrganizationID: { $in: orgs },
        $expr: { $ne: ['$hostOrganizationID', '$homeOrganizationID'] },
        ...windowMatch(start, end),
    });
};

/**
 * Employees `managerID` supervises AT A HOST ORG during `dateRange` — the reverse of
 * reading `hostManagerIDs` off a single deputation.
 *
 * `utils/managerTeamScope.js` needs this to answer "who is on my team", and §15.3 is why it
 * lives here rather than inline there: a `Deputation` query made anywhere else is a scoping
 * decision taken outside the choke point, and the ownership matrix stops being true the
 * moment two files disagree about which deputation is in force.
 *
 * Membership in `hostManagerIDs` on an in-force deputation is treated as sufficient on its
 * own — it is what §3 means by "drives approval routing". The per-axis gating (does this
 * manager's org actually own leave approval / attendance for this person) belongs at the
 * point the routing decision is made, not here, because the same host manager legitimately
 * has authority over one axis and not another.
 */
export const hostManagedEmployeeIDs = async (managerID, dateRange = null) => {
    if (!managerID) return [];
    const { start, end } = rangeOf(dateRange);
    return distinctEmployeeIDs({
        hostManagerIDs: oid(managerID),
        ...windowMatch(start, end),
    });
};

/**
 * Employees whose payroll for `month`/`year` resolves to one of `orgIDs` **because of a
 * deputation**. Replaces `buildBillingOrgDeputationMatch`.
 *
 * SCOPE — read this before using it. This is the DEPUTATION HALF of a payroll roster,
 * not the whole roster: it deliberately says nothing about employees whose home org is
 * already in `orgIDs`. Callers union it with their own home-org query, exactly as they
 * did with the old `$elemMatch` fragment.
 *
 * TWO THINGS IT DOES THAT THE OLD FRAGMENT DID NOT:
 *
 *  1. It resolves, then filters. The old fragment was an `$elemMatch`, so ANY element
 *     billed to `orgIDs` pulled the employee in — even when a later, superseding
 *     deputation billed the month to somebody else. Selection and resolution could
 *     therefore disagree: pulled into org X's run, computed under org Y. Here the
 *     winner is picked first (§5.2) and only then matched against `orgIDs`, so the
 *     employee appears in exactly the run that will pay them.
 *  2. Its window is UTC (§12.7), and so is the resolver's — one bound, one code path.
 *
 * (On the current data these are no-ops: the one overlapping pair in production bills
 * both windows to the same org. That is the point of the byte-identical gate.)
 */
export const payrollScopedEmployeeIDs = async (orgIDs, month, year) => {
    const orgs = (orgIDs || []).map(idOf).filter(Boolean);
    if (orgs.length === 0) return [];
    const orgObjectIDs = orgs.map(oid);
    const { start, end } = utcMonthBounds(month, year);

    // Candidates: any overlapping deputation whose payroll axis points at these orgs.
    // The enum is the discriminator on every branch (§3.1) — `payrollOrganizationID` is
    // only ever read under `payrollOwner: 'other'`.
    const candidates = await Deputation.find({
        ...windowMatch(start, end),
        $or: [
            { payrollOwner: 'host', hostOrganizationID: { $in: orgObjectIDs } },
            { payrollOwner: 'home', homeOrganizationID: { $in: orgObjectIDs } },
            { payrollOwner: 'other', payrollOrganizationID: { $in: orgObjectIDs } },
        ],
    }).select('employee').lean();

    if (candidates.length === 0) return [];

    // Confirm against the deputation actually in force — a candidate that lost the
    // selection must not be billed here.
    const employeeIDs = [...new Set(candidates.map((c) => idOf(c.employee)))];
    const resolved = await resolveBulkWindow(employeeIDs, start, end);

    const orgSet = new Set(orgs);
    return employeeIDs
        .filter((id) => {
            const r = resolved.get(id);
            return r?.isDeputed && orgSet.has(idOf(r.payrollOrgID));
        })
        .map(oid);
};

export default {
    resolveAssignment,
    resolveAssignmentForMonth,
    resolveAssignmentsBulk,
    resolveAssignmentsBulkForMonth,
    deputedInEmployeeIDs,
    deputedOutEmployeeIDs,
    hostManagedEmployeeIDs,
    payrollScopedEmployeeIDs,
    utcMonthBounds,
    utcDayBounds,
};
