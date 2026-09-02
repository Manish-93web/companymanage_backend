// ─────────────────────────────────────────────────────────────────────────────
//  PROBATION RESOLVER
//
//  Probation is a DERIVED state, not a manually-created record — the same model
//  greytHR / Keka / Darwinbox use. An employee is on probation because they
//  joined on a date and a policy says "N days", not because somebody clicked a
//  button. A `Probation` document is only written when an EXCEPTION happens:
//  an extension, a confirmation, or a termination.
//
//  So this module answers two questions:
//    1. How many probation days apply to THIS employee?  (resolveProbationDays)
//    2. What would their probation row look like if nobody has touched it yet?
//       (deriveProbationRow)
//
//  Duration cascade — most specific wins, exactly like leave-type resolution:
//      employee.probationPeriodDays
//        → own org.defaultProbationDays
//        → nearest ancestor org.defaultProbationDays
//        → 0  (= this employee has no probation; never invent a duration)
// ─────────────────────────────────────────────────────────────────────────────
import { Organization } from '../models/Organization.model.js';
import { Employee } from '../models/Employee.model.js';
import { Probation } from '../models/Probation.model.js';

/**
 * The two statuses that mean "probation is still running".
 *
 * Exported so the controller, the reports and the manager dashboard all test the
 * same pair — an inline literal in one of them is how the list and the report
 * start disagreeing about who is on probation.
 */
export const ACTIVE_PROBATION_STATUSES = ['On-Probation', 'Extended'];

/** Adds N calendar days to a date, normalised to UTC midnight (project convention). */
export const addDays = (date, days) => {
    const d = new Date(date);
    d.setUTCHours(0, 0, 0, 0);
    d.setUTCDate(d.getUTCDate() + Number(days || 0));
    return d;
};

/** Today at UTC midnight — the boundary every day-count in this module is measured from. */
export const todayUTC = () => {
    const d = new Date();
    d.setUTCHours(0, 0, 0, 0);
    return d;
};

/** Whole days from today until `end`. Negative = overdue. */
export const daysUntil = (end) => {
    if (!end) return null;
    const e = new Date(end);
    e.setUTCHours(0, 0, 0, 0);
    return Math.round((e - todayUTC()) / 86400000);
};

/**
 * Loads every organization once and returns a lookup that walks the
 * parentOrganization chain to find the nearest configured defaultProbationDays.
 *
 * One query for the whole request — callers resolve hundreds of employees
 * against this map without touching the DB again.
 */
export const buildOrgProbationPolicyMap = async () => {
    const orgs = await Organization.find({})
        .select('_id name parentOrganization defaultProbationDays defaultNoticePeriodDays featuresConfig.automation.probationDueDays')
        .lean();

    const byId = new Map(orgs.map(o => [String(o._id), o]));

    /** Nearest ancestor (inclusive) with a configured value for `field`; `fallback` if none. */
    const walkUp = (orgId, read, fallback) => {
        let cur = byId.get(String(orgId || ''));
        let hops = 0;
        while (cur && hops < 12) {
            const v = Number(read(cur));
            if (Number.isFinite(v) && v > 0) return v;
            cur = cur.parentOrganization ? byId.get(String(cur.parentOrganization)) : null;
            hops += 1;
        }
        return fallback;
    };

    return {
        byId,
        /** Probation length in days for an org; 0 = org has no probation policy. */
        resolve:            (orgId) => walkUp(orgId, o => o.defaultProbationDays, 0),
        /** Notice period in days for an org; 0 = not configured. */
        resolveNoticeDays:  (orgId) => walkUp(orgId, o => o.defaultNoticePeriodDays, 0),
        /**
         * How many days before the end date an org wants to be warned.
         * Falls back to the schema's own default rather than a literal, so the
         * number lives in exactly one place (Organization.model.js).
         */
        resolveDueSoonDays: (orgId) => walkUp(
            orgId,
            o => o.featuresConfig?.automation?.probationDueDays,
            Number(Organization.schema.path('featuresConfig.automation.probationDueDays')?.defaultValue) || 0,
        ),
    };
};

/** Notice period in DAYS for one employee — own value wins, else the org cascade. */
export const resolveNoticePeriodDays = (employee, policy) => {
    const own = Number(employee?.noticePeriodDays);
    if (Number.isFinite(own) && own > 0) return own;
    const orgId = employee?.organizationID?._id || employee?.organizationID;
    return policy ? policy.resolveNoticeDays(orgId) : 0;
};

/**
 * Probation length in DAYS for one employee.
 * `policy` is the object returned by buildOrgProbationPolicyMap().
 */
export const resolveProbationDays = (employee, policy) => {
    const own = Number(employee?.probationPeriodDays);
    if (Number.isFinite(own) && own > 0) return own;
    const orgId = employee?.organizationID?._id || employee?.organizationID;
    return policy ? policy.resolve(orgId) : 0;
};

/**
 * Builds a virtual probation row for an employee who has no `Probation` document.
 *
 * Shape-compatible with a real populated Probation doc so the UI and the Excel
 * export treat both identically. Two fields mark it apart:
 *   isDerived : true          — nothing is persisted yet
 *   _id       : "emp:<empId>" — an actionable handle; the controller materialises
 *                               a real document the first time HR acts on it.
 *
 * Returns null when the employee has no probation policy or no joining date.
 */
export const deriveProbationRow = (employee, policy, orgById) => {
    const days = resolveProbationDays(employee, policy);
    if (!days || !employee?.joiningDate) return null;

    const start = new Date(employee.joiningDate);
    start.setUTCHours(0, 0, 0, 0);
    const end = addDays(start, days);

    const orgId = employee.organizationID?._id || employee.organizationID;
    const orgDoc = employee.organizationID?.name
        ? employee.organizationID
        : (orgById?.get(String(orgId)) || null);

    return {
        _id:                `emp:${employee._id}`,
        isDerived:          true,
        employee: {
            _id:         employee._id,
            firstname:   employee.firstname,
            lastname:    employee.lastname,
            empCode:     employee.empCode,
            email:       employee.email,
            department:  employee.department,
            designation: employee.designation,
            joiningDate: employee.joiningDate,
            noticePeriodDays: employee.noticePeriodDays || 0,
            probationManagerReview: employee.probationManagerReview || null,
            // Carried so a derived row can name who owes the manager review —
            // the same question the stored rows answer.
            reportingManagerIDs: employee.reportingManagerIDs || [],
        },
        organizationID:     orgDoc ? { _id: orgId, name: orgDoc.name } : orgId,
        probationStartDate: start,
        durationDays:       days,
        durationMonths:     Math.max(1, Math.round(days / 30)),
        probationEndDate:   end,
        status:             'On-Probation',
        extendedUntil:      null,
        extensionReason:    '',
        extensionMonths:    null,
        confirmedAt:        null,
        terminatedAt:       null,
        notes:              '',
        createdAt:          employee.joiningDate,
    };
};

/** The single source of truth for a row's effective end date. */
export const effectiveEndDate = (record) =>
    record?.extendedUntil || record?.probationEndDate || null;

/**
 * Active probation rows for an explicit set of employees — stored documents
 * first, policy-derived rows for everyone else.
 *
 * Exists so callers outside the probation module (the manager dashboard, digests,
 * schedulers) get the SAME merged view the Probation page shows, instead of
 * querying a field that does not exist on Employee.
 */
export const activeProbationRowsForEmployees = async (employeeIds = []) => {
    if (!employeeIds.length) return [];

    // probationManagerReview travels with the row so a manager surface can show
    // "you already recommended CONFIRM" instead of an empty review button.
    const EMP_FIELDS = 'firstname lastname empCode joiningDate probationPeriodDays organizationID probationManagerReview';

    const [stored, policy] = await Promise.all([
        Probation.find({ employee: { $in: employeeIds }, status: { $in: ACTIVE_PROBATION_STATUSES } })
            .populate('employee', EMP_FIELDS)
            .lean(),
        buildOrgProbationPolicyMap(),
    ]);

    const claimedIds = await Probation.find({ employee: { $in: employeeIds } })
        .select('employee').lean();
    const claimed = new Set(claimedIds.map(p => String(p.employee)));

    const candidates = await Employee.find({
        _id: { $in: employeeIds.filter(id => !claimed.has(String(id))) },
        status: 'Active',
        joiningDate: { $ne: null },
        probationStatus: { $in: [null, ...ACTIVE_PROBATION_STATUSES] },
    }).select(`${EMP_FIELDS} probationStatus`).lean();

    const derived = candidates
        .map(emp => deriveProbationRow(emp, policy, policy.byId))
        .filter(Boolean);

    return [...stored, ...derived];
};

/**
 * Buckets a row for the UI and the report. One rule, used by the page, the
 * report tab and the Excel export so the three can never disagree.
 */
export const probationBucket = (record) => {
    if (record.status === 'Confirmed')  return 'Confirmed';
    if (record.status === 'Terminated') return 'Terminated';
    const left = daysUntil(effectiveEndDate(record));
    if (left === null)  return 'Active';
    if (left < 0)       return 'Overdue';
    if (left <= 30)     return 'Due Soon';
    return 'Active';
};

// ─── Multi-cycle probation ────────────────────────────────────────────────────

/**
 * Newest cycle first. Start date is the real ordering key — `createdAt` only
 * breaks ties, because a back-dated cycle can be written after a later one.
 */
const byCycleRecency = (a, b) =>
    new Date(b?.probationStartDate || b?.createdAt || 0) -
    new Date(a?.probationStartDate || a?.createdAt || 0);

/** Every probation cycle an employee has ever had, oldest first. */
export const sortCyclesOldestFirst = (docs = []) => [...docs].sort((a, b) => -byCycleRecency(a, b));

/**
 * THE rule for "which of an employee's N probation documents is the current one".
 *
 * An employee can accumulate several: `HandleInitiateProbation` blocks a second
 * ACTIVE probation but deliberately allows a fresh one after a confirmation or a
 * termination (re-hire, role change, a confirmation that was reversed). A bare
 * `findOne({ employee })` therefore returns an ARBITRARY cycle — whichever the
 * storage engine hands back first — which is how a closed cycle from two years
 * ago ends up being the one HR acts on.
 *
 * A running cycle always wins; among equals, the one that started most recently.
 * Never invent a cycle here — returning the newest CLOSED document is correct,
 * and lets the caller reject the action with an accurate "already Confirmed"
 * instead of silently opening a new probation.
 */
export const pickCurrentCycle = (docs = []) => {
    if (!docs?.length) return null;
    const running = docs.filter(d => ACTIVE_PROBATION_STATUSES.includes(d?.status));
    return (running.length ? running : [...docs]).sort(byCycleRecency)[0];
};

// ─── Manager review ───────────────────────────────────────────────────────────

/** What HR's outcome would have to be for a manager recommendation to count as followed. */
const RECOMMENDATION_OUTCOME = {
    CONFIRM:   'Confirmed',
    EXTEND:    'Extended',
    TERMINATE: 'Terminated',
};

const personName = (ref) =>
    (ref && typeof ref === 'object')
        ? `${ref.firstname || ''} ${ref.lastname || ''}`.trim()
        : '';

/**
 * Normalises `Employee.probationManagerReview` into the block every probation
 * surface renders — the list column, the manager-review report and the Excel
 * export. Computed once, server-side, so the three can never drift.
 *
 * Three things it answers that the raw field cannot:
 *   • state     — has the manager reviewed at all, and is HR still to act on it?
 *   • alignment — did HR follow the recommendation, or override it? Only decided
 *                 once the probation is actually closed; "Pending" until then.
 *   • isStale   — the review predates the latest extension, so it describes a
 *                 period that has since been extended and needs a fresh look.
 *                 This is the row an HR team chases, and no stored field says it.
 *
 * `row` is a probation row (stored or derived) with a populated `employee`.
 */
export const managerReviewState = (row) => {
    const review = row?.employee?.probationManagerReview || null;
    const recommendation = review?.recommendation || null;
    const submittedAt = review?.submittedAt || review?.reviewDate || null;

    const closed = row?.status === 'Confirmed' || row?.status === 'Terminated';
    const extendedSinceReview = submittedAt
        ? (row?.extensions || []).some(x => x?.at && new Date(x.at) > new Date(submittedAt))
        : false;

    let state;
    if (!recommendation) state = 'Awaiting';
    else if (closed)     state = 'Actioned';
    else                 state = 'Recommended';

    let alignment = 'Pending';
    if (recommendation) {
        if (closed) {
            alignment = RECOMMENDATION_OUTCOME[recommendation] === row.status ? 'Aligned' : 'Overridden';
        } else if (recommendation === 'EXTEND' && extendedSinceReview) {
            alignment = 'Aligned';
        }
    }

    return {
        hasReview:       !!recommendation,
        recommendation,
        reviewNotes:     review?.reviewNotes || '',
        reviewDate:      review?.reviewDate || null,
        submittedAt,
        reviewerId:      review?.reviewerID?._id || review?.reviewerID || null,
        reviewerName:    review?.reviewerName || personName(review?.reviewerID) || '',
        reviewerEmpCode: review?.reviewerEmpCode || review?.reviewerID?.empCode || '',
        state,
        alignment,
        // Only meaningful while the probation is still running — a closed cycle
        // cannot be re-reviewed, so flagging it as stale would be noise.
        isStale: !!recommendation && !closed && extendedSinceReview,
        // Who owes the review when nobody has submitted one. Reported from the
        // employee master so the report can name a person, not just "pending".
        pendingWith: recommendation ? '' : personName((row?.employee?.reportingManagerIDs || [])[0]),
    };
};
