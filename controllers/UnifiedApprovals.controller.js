import { Leave } from '../models/Leave.model.js';
import { Reimbursement } from '../models/Reimbursement.model.js';
import { RegularizationRequest } from '../models/RegularizationRequest.model.js';
import { VisitSchedule } from '../models/VisitSchedule.model.js';
import { GenerateRequest } from '../models/GenerateRequest.model.js';
import { ProfileUpdateRequest } from '../models/ProfileUpdateRequest.model.js';
import { Loan } from '../models/Loan.model.js';
import { Resignation } from '../models/Resignation.model.js';
import { WorkflowInstance } from '../models/WorkflowInstance.model.js';
import { SalaryRevision } from '../models/SalaryRevision.model.js';
import { PermissionAssignment } from '../models/PermissionAssignment.model.js';
import { Employee } from '../models/Employee.model.js';
import mongoose from 'mongoose';
import { resolveScopedOrgIds } from '../utils/orgScopeGuard.js';
import { resolveManagedEmployeeIDs } from '../utils/managerTeamScope.js';
import { fetchDescendantOrganizationIds } from '../utils/hierarchy.js';
import { getDepartmentDescendantIds } from '../utils/hierarchyHelpers.js';

// Cap applied per-module ONLY in the merged "All modules" view — bounds worst-case work
// across 8 collections without needing a denormalized cross-collection index. A single
// module (module=Leave etc.) always gets a real DB-level skip/limit instead (see below),
// so filtering down to one module is never lossy.
const MERGE_CAP = 300;

const REQUESTER_FIELDS = 'firstname lastname empCode photo profilePhoto';

// camelCase/lowercase field key → a readable label, for modules (ProfileUpdate) whose
// changed fields are arbitrary Employee schema keys rather than a fixed, named set.
const humanizeFieldName = (key) => key
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/^./, (c) => c.toUpperCase());

// Builds the caller's access context ONCE per request — permission set, manager team
// scope, and org scope are each a single query, reused across all 9 module fetchers
// below instead of re-querying per module.
const buildAccessContext = async (req) => {
    const isAdmin = req.Role === 'Admin';
    const userId = req.AdminId || req.HRid || req.EMid || req.userId;
    const userModel = req.AdminId ? 'Admin' : req.HRid ? 'HumanResources' : 'Employee';

    let permissions = [];
    if (!isAdmin && userId) {
        const assignment = await PermissionAssignment.findOne({ user: userId, userModel, isActive: true }).lean();
        permissions = assignment?.flattenedPermissions || [];
    }

    let scopedOrgIds = null;
    if (!isAdmin) {
        scopedOrgIds = [...(await resolveScopedOrgIds(req))];
    }

    let managerAllIDs = [];
    if (req.EMid) {
        const { allIDs } = await resolveManagedEmployeeIDs(req.EMid);
        managerAllIDs = allIDs;
    }

    const hasPermission = (keys) => isAdmin || keys.some(k => permissions.includes(k));
    const canManage = managerAllIDs.length > 0;

    // User-facing "narrow the inbox to this org / this department" filters — distinct from
    // scopedOrgIds/managerAllIDs above (which answer "what is this caller ALLOWED to see").
    // These only ever NARROW that, never widen it.
    let filterOrgIds = null;
    const orgParam = req.query.organizationID;
    if (orgParam && orgParam !== 'all' && mongoose.Types.ObjectId.isValid(orgParam)) {
        const descendantIds = (await fetchDescendantOrganizationIds(orgParam)).map(String);
        filterOrgIds = [orgParam, ...descendantIds];
        if (scopedOrgIds) filterOrgIds = filterOrgIds.filter(id => scopedOrgIds.includes(id));
    }

    let filterEmployeeIds = null;
    const deptParam = req.query.department;
    if (deptParam && deptParam !== 'all' && mongoose.Types.ObjectId.isValid(deptParam)) {
        const rolledDeptIds = await getDepartmentDescendantIds(deptParam);
        const emps = await Employee.find({ department: { $in: rolledDeptIds } }).select('_id').lean();
        filterEmployeeIds = emps.map(e => e._id.toString());
    }

    return { isAdmin, userId, userModel, scopedOrgIds, managerAllIDs, hasPermission, canManage, filterOrgIds, filterEmployeeIds };
};

// Applies the caller's org/department FILTER (not their access scope, already baked into
// def.buildQuery) on top of an already-authorized query — generic across every module via
// each def's own orgField/employeeField metadata, so it never needs touching per-module.
const applyExtraFilters = (def, query, ctx) => {
    if (!query) return query;
    const extra = [];
    if (ctx.filterOrgIds && def.orgField) extra.push({ [def.orgField]: { $in: ctx.filterOrgIds } });
    if (ctx.filterEmployeeIds && def.employeeField) extra.push({ [def.employeeField]: { $in: ctx.filterEmployeeIds } });
    if (!extra.length) return query;
    return { $and: [query, ...extra] };
};

// One entry per approval source. `authorized(ctx)` decides whether this module is even
// queried for this caller. `buildQuery(ctx)` returns a Mongo filter scoped to what the
// caller may act on — permission-holders get org scope, Managers get team scope, and
// when both apply the filter unions them so nothing is missed.
const MODULE_DEFS = [
    {
        key: 'Leave', label: 'Leave', permissionKeys: ['LEAVE_APPROVE'],
        authorized: (ctx) => ctx.hasPermission(['LEAVE_APPROVE']) || ctx.canManage,
        buildQuery: (ctx) => {
            const scopes = [];
            if (ctx.isAdmin) return { status: { $in: ['Pending', 'Manager Approved'] } };
            if (ctx.hasPermission(['LEAVE_APPROVE']) && ctx.scopedOrgIds?.length) scopes.push({ organizationID: { $in: ctx.scopedOrgIds } });
            if (ctx.canManage) scopes.push({ employee: { $in: ctx.managerAllIDs } });
            if (!scopes.length) return null;
            return { status: { $in: ['Pending', 'Manager Approved'] }, $or: scopes };
        },
        employeeField: 'employee', orgField: 'organizationID',
        summarize: (d) => `${d.leaveType?.name || 'Leave'} · ${new Date(d.startdate).toLocaleDateString('en-IN')} – ${new Date(d.enddate).toLocaleDateString('en-IN')}`,
        details: (d) => [
            { label: 'Leave Type', value: d.leaveType?.name || '—' },
            { label: 'Dates', value: `${new Date(d.startdate).toLocaleDateString('en-IN')} – ${new Date(d.enddate).toLocaleDateString('en-IN')}` },
            { label: 'Duration', value: d.isHalfDay ? `Half Day${d.halfDaySession ? ` (${d.halfDaySession})` : ''}` : (d.durationType || 'Full Day') },
            d.lopDays > 0 && { label: 'Loss of Pay', value: `${d.lopDays} day(s)` },
            { label: 'Reason', value: d.reason || d.title || '—' },
        ].filter(Boolean),
        populate: [{ path: 'employee', select: REQUESTER_FIELDS }, { path: 'leaveType', select: 'name' }],
        deeplinkPath: (ctx) => (ctx.canManage && !ctx.hasPermission(['LEAVE_APPROVE'])) ? '/dashboard/team-leaves' : '/dashboard/leaves',
        reviewMode: 'inline',
    },
    {
        key: 'Reimbursement', label: 'Reimbursement', permissionKeys: ['REIMBURSEMENT_APPROVE'],
        authorized: (ctx) => ctx.hasPermission(['REIMBURSEMENT_APPROVE']) || ctx.canManage,
        buildQuery: (ctx) => {
            const scopes = [];
            if (ctx.isAdmin) return { status: { $in: ['Submitted', 'Manager Approved'] } };
            if (ctx.hasPermission(['REIMBURSEMENT_APPROVE']) && ctx.scopedOrgIds?.length) scopes.push({ organizationID: { $in: ctx.scopedOrgIds } });
            if (ctx.canManage) scopes.push({ employee: { $in: ctx.managerAllIDs } });
            if (!scopes.length) return null;
            return { status: { $in: ['Submitted', 'Manager Approved'] }, $or: scopes };
        },
        employeeField: 'employee', orgField: 'organizationID',
        summarize: (d) => `${d.category} · ₹${d.amount}`,
        details: (d) => [
            { label: 'Category', value: d.category || '—' },
            { label: 'Amount', value: `₹${d.amount}` },
            { label: 'Expense Date', value: d.expenseDate ? new Date(d.expenseDate).toLocaleDateString('en-IN') : '—' },
            { label: 'Description', value: d.description || '—' },
            d.managerApprovedByName && { label: 'Manager Approved By', value: `${d.managerApprovedByName}${d.managerRemarks ? ` — "${d.managerRemarks}"` : ''}` },
        ].filter(Boolean),
        populate: [{ path: 'employee', select: REQUESTER_FIELDS }],
        deeplinkPath: () => '/dashboard/reimbursements',
        reviewMode: 'inline',
    },
    {
        key: 'Regularization', label: 'Attendance Regularization', permissionKeys: ['ATTENDANCE_REGULARIZE'],
        authorized: (ctx) => ctx.hasPermission(['ATTENDANCE_REGULARIZE']) || ctx.canManage,
        buildQuery: (ctx) => {
            const scopes = [];
            if (ctx.isAdmin) return { status: 'Pending' };
            if (ctx.hasPermission(['ATTENDANCE_REGULARIZE']) && ctx.scopedOrgIds?.length) scopes.push({ organizationID: { $in: ctx.scopedOrgIds } });
            if (ctx.canManage) scopes.push({ employeeID: { $in: ctx.managerAllIDs } });
            if (!scopes.length) return null;
            return { status: 'Pending', $or: scopes };
        },
        employeeField: 'employeeID', orgField: 'organizationID',
        summarize: (d) => `${d.requestType} · ${new Date(d.date).toLocaleDateString('en-IN')}`,
        details: (d) => [
            { label: 'Date', value: new Date(d.date).toLocaleDateString('en-IN') },
            { label: 'Issue Type', value: d.requestType || '—' },
            d.requestedCheckIn && { label: 'Requested Check-in', value: d.requestedCheckIn },
            d.requestedCheckOut && { label: 'Requested Check-out', value: d.requestedCheckOut },
            { label: 'Requested Status', value: d.requestedStatus || '—' },
            { label: 'Reason', value: d.reason || '—' },
        ].filter(Boolean),
        populate: [{ path: 'employeeID', select: REQUESTER_FIELDS }],
        deeplinkPath: (ctx) => (ctx.canManage && !ctx.hasPermission(['ATTENDANCE_REGULARIZE'])) ? '/dashboard/attendance-approvals' : '/dashboard/regularization-requests',
        reviewMode: 'inline',
    },
    {
        key: 'VisitReport', label: 'Visit Report', permissionKeys: ['VISIT_SCHEDULE_MANAGE'],
        authorized: (ctx) => ctx.hasPermission(['VISIT_SCHEDULE_MANAGE']) || ctx.canManage,
        buildQuery: (ctx) => {
            const scopes = [];
            if (ctx.isAdmin) return { status: 'Completed', verificationStatus: 'Pending-Manual' };
            if (ctx.hasPermission(['VISIT_SCHEDULE_MANAGE'])) scopes.push({ assignedApproverID: ctx.userId });
            if (ctx.canManage) scopes.push({ employeeID: { $in: ctx.managerAllIDs } });
            if (!scopes.length) return null;
            return { status: 'Completed', verificationStatus: 'Pending-Manual', $or: scopes };
        },
        employeeField: 'employeeID', orgField: null,
        summarize: (d) => `Visit · ${new Date(d.scheduledDate || d.createdAt).toLocaleDateString('en-IN')}`,
        details: (d) => [
            { label: 'Client', value: d.clientLocationID?.name || (d.clients || []).map(c => c.name).filter(Boolean).join(', ') || '—' },
            { label: 'Scheduled Date', value: d.scheduledDate ? new Date(d.scheduledDate).toLocaleDateString('en-IN') : '—' },
            { label: 'Priority', value: d.priority || '—' },
            { label: 'Status', value: d.status || '—' },
            d.visitNotes && { label: 'Notes', value: d.visitNotes },
        ].filter(Boolean),
        populate: [{ path: 'employeeID', select: REQUESTER_FIELDS }, { path: 'clientLocationID', select: 'name' }],
        deeplinkPath: () => '/dashboard/visit-reports',
        reviewMode: 'inline',
    },
    {
        key: 'GeneralRequest', label: 'General Request', permissionKeys: ['LEAVE_APPROVE'],
        authorized: (ctx) => ctx.hasPermission(['LEAVE_APPROVE']) || ctx.canManage,
        buildQuery: (ctx) => {
            const scopes = [];
            if (ctx.isAdmin) return { status: 'Pending' };
            if (ctx.hasPermission(['LEAVE_APPROVE']) && ctx.scopedOrgIds?.length) scopes.push({ organizationID: { $in: ctx.scopedOrgIds } });
            if (ctx.canManage) scopes.push({ employee: { $in: ctx.managerAllIDs } });
            if (!scopes.length) return null;
            return { status: 'Pending', $or: scopes };
        },
        employeeField: 'employee', orgField: 'organizationID',
        summarize: (d) => d.requesttitle || 'Request',
        details: (d) => [
            { label: 'Request', value: d.requesttitle || '—' },
            { label: 'Category', value: d.category || 'General' },
            { label: 'Details', value: d.requestconent || '—' },
        ],
        populate: [{ path: 'employee', select: REQUESTER_FIELDS }],
        deeplinkPath: (ctx) => (ctx.canManage && !ctx.hasPermission(['LEAVE_APPROVE'])) ? '/dashboard/team-requests' : '/dashboard/requests',
        reviewMode: 'inline',
    },
    {
        key: 'ProfileUpdate', label: 'Profile Update', permissionKeys: ['PROFILE_UPDATE_APPROVE'],
        authorized: (ctx) => ctx.hasPermission(['PROFILE_UPDATE_APPROVE']) || ctx.canManage,
        buildQuery: (ctx) => {
            const scopes = [];
            if (ctx.isAdmin) return { status: 'Pending' };
            if (ctx.hasPermission(['PROFILE_UPDATE_APPROVE']) && ctx.scopedOrgIds?.length) scopes.push({ organizationID: { $in: ctx.scopedOrgIds } });
            if (ctx.canManage) scopes.push({ assignedApproverID: ctx.userId, approvalTarget: 'Manager' });
            if (!scopes.length) return null;
            return { status: 'Pending', $or: scopes };
        },
        employeeField: 'employeeID', orgField: 'organizationID',
        summarize: (d) => `${Object.keys(d.changes || {}).length} field(s) changed`,
        details: (d) => [
            ...Object.entries(d.changes || {}).map(([key, change]) => ({
                label: humanizeFieldName(key),
                value: `${change?.oldValue ?? '—'} → ${change?.newValue ?? '—'}`,
            })),
            d.reason && { label: 'Reason', value: d.reason },
        ].filter(Boolean),
        populate: [{ path: 'employeeID', select: REQUESTER_FIELDS }],
        deeplinkPath: () => '/dashboard/profile-update-requests',
        reviewMode: 'inline',
    },
    {
        key: 'Loan', label: 'Loan', permissionKeys: ['LOAN_APPROVE'],
        authorized: (ctx) => ctx.hasPermission(['LOAN_APPROVE']) || ctx.canManage,
        buildQuery: (ctx) => {
            const scopes = [];
            if (ctx.isAdmin) return { status: 'Pending' };
            if (ctx.hasPermission(['LOAN_APPROVE']) && ctx.scopedOrgIds?.length) scopes.push({ organizationID: { $in: ctx.scopedOrgIds } });
            if (ctx.canManage) scopes.push({ employee: { $in: ctx.managerAllIDs } });
            if (!scopes.length) return null;
            return { status: 'Pending', $or: scopes };
        },
        employeeField: 'employee', orgField: 'organizationID',
        summarize: (d) => `${d.loanType || 'Loan'} · ₹${d.requestedAmount || d.amount || ''}`,
        details: (d) => [
            { label: 'Type', value: d.loanType || 'Loan' },
            { label: 'Requested Amount', value: `₹${d.requestedAmount || d.loanAmount || 0}` },
            { label: 'Tenure', value: `${d.tenureMonths || 0} month(s)` },
            { label: 'Applied On', value: d.applicationDate ? new Date(d.applicationDate).toLocaleDateString('en-IN') : '—' },
        ],
        populate: [{ path: 'employee', select: REQUESTER_FIELDS }],
        deeplinkPath: () => '/dashboard/loans',
        // Loan's final approval sets amount/tenure/disbursement terms — not a binary
        // approve/reject — so it always deep-links to the dedicated page rather than
        // risking a mis-wired inline action.
        reviewMode: 'deeplink',
    },
    {
        key: 'SalaryRevision', label: 'Salary Revision', permissionKeys: ['PAYROLL_REVISE'],
        // Always HR/Admin-initiated and HR/Admin-approved (requestedByModel is Admin or
        // HumanResources only, never Employee) — unlike Leave/Loan/Resignation there is no
        // manager-team branch here, so authorized/buildQuery skip ctx.canManage entirely.
        authorized: (ctx) => ctx.hasPermission(['PAYROLL_REVISE']),
        buildQuery: (ctx) => {
            if (ctx.isAdmin) return { status: 'Pending' };
            if (ctx.hasPermission(['PAYROLL_REVISE']) && ctx.scopedOrgIds?.length) {
                return { status: 'Pending', organizationID: { $in: ctx.scopedOrgIds } };
            }
            return null;
        },
        employeeField: 'employee', orgField: 'organizationID',
        summarize: (d) => `New CTC ₹${(d.newCTC || 0).toLocaleString('en-IN')} (was ₹${(d.oldCTC || 0).toLocaleString('en-IN')})`,
        details: (d) => [
            { label: 'Effective From', value: d.effectiveFrom ? new Date(d.effectiveFrom).toLocaleDateString('en-IN') : '—' },
            { label: 'Old CTC', value: `₹${(d.oldCTC || 0).toLocaleString('en-IN')}` },
            { label: 'New CTC', value: `₹${(d.newCTC || 0).toLocaleString('en-IN')}` },
            { label: 'Reason', value: d.reason || '—' },
        ],
        populate: [{ path: 'employee', select: REQUESTER_FIELDS }],
        deeplinkPath: () => '/dashboard/salary-revisions',
        // Approval here means reviewing/adjusting an actual salary structure, the same class
        // of "not a binary approve/reject" as Loan — always deep-links to the real page
        // rather than wiring a second, riskier path to the same money-moving action.
        reviewMode: 'deeplink',
    },
    {
        key: 'Resignation', label: 'Resignation', permissionKeys: ['RESIGNATION_APPROVE'],
        authorized: (ctx) => ctx.hasPermission(['RESIGNATION_APPROVE']) || ctx.canManage,
        buildQuery: (ctx) => {
            const scopes = [];
            if (ctx.isAdmin) return { status: { $in: ['Submitted', 'Acknowledged'] } };
            if (ctx.hasPermission(['RESIGNATION_APPROVE']) && ctx.scopedOrgIds?.length) scopes.push({ organizationID: { $in: ctx.scopedOrgIds } });
            if (ctx.canManage) scopes.push({ employee: { $in: ctx.managerAllIDs } });
            if (!scopes.length) return null;
            return { status: { $in: ['Submitted', 'Acknowledged'] }, $or: scopes };
        },
        employeeField: 'employee', orgField: 'organizationID',
        summarize: (d) => `${d.status} · ${new Date(d.createdAt).toLocaleDateString('en-IN')}`,
        details: (d) => [
            { label: 'Status', value: d.status || '—' },
            { label: 'Submitted On', value: d.submittedDate ? new Date(d.submittedDate).toLocaleDateString('en-IN') : '—' },
            { label: 'Proposed Last Day', value: d.proposedLastDay ? new Date(d.proposedLastDay).toLocaleDateString('en-IN') : '—' },
            { label: 'Notice Period', value: `${d.noticePeriodDays ?? 30} day(s)${d.noticePeriodWaived ? ' (waived)' : ''}` },
            { label: 'Reason', value: d.reason || '—' },
        ],
        populate: [{ path: 'employee', select: REQUESTER_FIELDS }],
        // Multi-stage lifecycle (acknowledge → accept/reject → relieve → exit interview) —
        // always deep-links, same reasoning as Loan above.
        deeplinkPath: (ctx) => ctx.canManage && !ctx.hasPermission(['RESIGNATION_APPROVE']) ? '/dashboard/team-resignations' : '/dashboard/resignations',
        reviewMode: 'deeplink',
    },
];

const modelFor = (key) => ({
    Leave, Reimbursement, Regularization: RegularizationRequest, VisitReport: VisitSchedule,
    GeneralRequest: GenerateRequest, ProfileUpdate: ProfileUpdateRequest, Loan, Resignation,
    SalaryRevision,
}[key]);

const normalize = (def, doc, ctx) => {
    const requester = doc[def.employeeField] || {};
    return {
        _id: doc._id,
        module: def.key,
        moduleLabel: def.label,
        requester: {
            _id: requester._id,
            firstname: requester.firstname || '',
            lastname: requester.lastname || '',
            empCode: requester.empCode || '',
            photo: requester.photo || requester.profilePhoto || '',
        },
        requestedOn: doc.createdAt,
        summary: def.summarize(doc),
        details: def.details ? def.details(doc) : [],
        reviewMode: def.reviewMode,
        deeplinkPath: def.deeplinkPath(ctx),
        // Present only for the modules that call initiateWorkflow() (Leave/Loan/Resignation/
        // Reimbursement) AND only when this specific request actually went through a configured
        // ApprovalWorkflow (most orgs have none — legacy approval was used instead, no instance
        // exists). Lets the frontend offer "Undo" right after acting — see HandleUndoWorkflowAction.
        workflowInstanceID: doc.workflowInstanceID || null,
    };
};

// Custom-workflow tasks (WorkflowInstance) — same shape, kept alongside the 8 legacy
// modules above so the "All" view is genuinely complete. Reuses the exact query
// HandleGetMyPendingTasks already uses (ApprovalWorkflow.controller.js).
const buildWorkflowTaskQuery = (ctx) => {
    const query = {
        status: { $in: ['Pending', 'In Progress'] },
        authorizedReviewerIDs: ctx.userId,
    };
    if (ctx.filterOrgIds) query.organizationID = { $in: ctx.filterOrgIds };
    // requesterID isn't always an Employee (an HR-submitted LEAVE_BALANCE_ADJUSTMENT has an
    // HR requester) — a department filter naturally excludes those rather than erroring.
    if (ctx.filterEmployeeIds) query.requesterID = { $in: ctx.filterEmployeeIds };
    return query;
};

const fetchWorkflowTasks = async (ctx) => {
    if (!ctx.userId) return [];
    const docs = await WorkflowInstance.find(buildWorkflowTaskQuery(ctx))
        .populate('requesterID', REQUESTER_FIELDS)
        .sort({ createdAt: -1 })
        .limit(MERGE_CAP)
        .lean();

    return docs.map((d) => ({
        _id: d._id,
        module: 'Workflow',
        moduleLabel: 'Custom Workflow',
        requester: {
            _id: d.requesterID?._id,
            firstname: d.requesterID?.firstname || '',
            lastname: d.requesterID?.lastname || '',
            empCode: d.requesterID?.empCode || '',
            photo: d.requesterID?.photo || d.requesterID?.profilePhoto || '',
        },
        requestedOn: d.createdAt,
        summary: `${d.targetModel} · Level ${d.currentLevel}`,
        details: [
            { label: 'Request Type', value: d.targetModel },
            { label: 'Current Level', value: `Level ${d.currentLevel}` },
        ],
        reviewMode: 'inline',
        deeplinkPath: '/dashboard/approval-flows',
        workflowInstanceID: d._id,
        currentLevel: d.currentLevel,
        // How many OTHER reviewers can also act on this same stage right now (e.g. an
        // employee with 2 reporting managers) — a warning, not a gate; the 409 concurrency
        // check in HandleProcessAction/HandleUndoWorkflowAction is what actually enforces
        // "first action wins," server-side, regardless of what this number shows.
        coReviewerCount: Math.max(0, (d.authorizedReviewerIDs?.length || 0) - 1),
    }));
};

// Batch-resolves coReviewerCount for the 8 MODULE_DEFS-sourced items in one page of results
// (the 'Workflow' bucket already computes its own above — cheaper, no extra query, since it
// reads authorizedReviewerIDs straight off the WorkflowInstance docs it already fetched).
// Purely informational — see the comment on fetchWorkflowTasks above for why this never
// replaces the server-side concurrency check.
const attachCoReviewerCounts = async (data) => {
    const needLookup = data.filter(i => i.module !== 'Workflow' && i.workflowInstanceID);
    if (!needLookup.length) return data;

    const instanceIds = [...new Set(needLookup.map(i => i.workflowInstanceID.toString()))];
    const instances = await WorkflowInstance.find({ _id: { $in: instanceIds } }).select('authorizedReviewerIDs').lean();
    const countByInstance = new Map(instances.map(inst => [inst._id.toString(), inst.authorizedReviewerIDs?.length || 0]));

    return data.map(item => {
        if (item.module === 'Workflow') return item;
        const total = item.workflowInstanceID ? (countByInstance.get(item.workflowInstanceID.toString()) || 0) : 0;
        return { ...item, coReviewerCount: Math.max(0, total - 1) };
    });
};

const matchesSearch = (item, search) => {
    if (!search) return true;
    const needle = search.trim().toLowerCase();
    if (!needle) return true;
    const haystack = `${item.requester.firstname} ${item.requester.lastname} ${item.requester.empCode} ${item.summary}`.toLowerCase();
    return haystack.includes(needle);
};

export const HandleGetApprovalInbox = async (req, res) => {
    try {
        const { module, search = '' } = req.query;
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));

        const ctx = await buildAccessContext(req);

        // ── Single module selected: real DB-level skip/limit + accurate total ──
        if (module && module !== 'All') {
            if (module === 'Workflow') {
                const all = (await fetchWorkflowTasks(ctx)).filter(i => matchesSearch(i, search));
                const total = all.length;
                const data = all.slice((page - 1) * limit, page * limit);
                return res.status(200).json({ success: true, data, pagination: { page, limit, total, pages: Math.ceil(total / limit) || 1 } });
            }

            const def = MODULE_DEFS.find(m => m.key === module);
            if (!def) return res.status(400).json({ success: false, message: 'Unknown module' });
            if (!def.authorized(ctx)) return res.status(200).json({ success: true, data: [], pagination: { page, limit, total: 0, pages: 1 } });

            const query = applyExtraFilters(def, def.buildQuery(ctx), ctx);
            if (!query) return res.status(200).json({ success: true, data: [], pagination: { page, limit, total: 0, pages: 1 } });

            const Model = modelFor(def.key);
            // Search on requester fields needs the join done in Mongo — cheap path: filter after
            // populate for this module's realistic volume (a single module's pending queue),
            // matching the same "populate then filter" pattern this codebase already uses
            // elsewhere (e.g. GenerateRequest's primarySubIds tagging) rather than a $lookup.
            let docs = await Model.find(query).populate(def.populate).sort({ createdAt: -1 }).lean();
            let items = docs.map(d => normalize(def, d, ctx)).filter(i => matchesSearch(i, search));
            const total = items.length;
            const data = await attachCoReviewerCounts(items.slice((page - 1) * limit, page * limit));
            return res.status(200).json({ success: true, data, pagination: { page, limit, total, pages: Math.ceil(total / limit) || 1 } });
        }

        // ── "All modules": capped parallel fetch + in-memory merge ─────────────
        const fetches = MODULE_DEFS.filter(def => def.authorized(ctx)).map(async (def) => {
            const query = applyExtraFilters(def, def.buildQuery(ctx), ctx);
            if (!query) return [];
            const Model = modelFor(def.key);
            const docs = await Model.find(query).populate(def.populate).sort({ createdAt: -1 }).limit(MERGE_CAP).lean();
            return docs.map(d => normalize(def, d, ctx));
        });
        fetches.push(fetchWorkflowTasks(ctx));

        const results = await Promise.all(fetches);
        let merged = results.flat().filter(i => matchesSearch(i, search));
        merged.sort((a, b) => new Date(b.requestedOn) - new Date(a.requestedOn));

        const total = merged.length;
        const data = await attachCoReviewerCounts(merged.slice((page - 1) * limit, page * limit));
        return res.status(200).json({ success: true, data, pagination: { page, limit, total, pages: Math.ceil(total / limit) || 1 } });
    } catch (error) {
        console.error('[UnifiedApprovals] inbox error:', error);
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

export const HandleGetApprovalCounts = async (req, res) => {
    try {
        const ctx = await buildAccessContext(req);

        const counts = {};
        await Promise.all(MODULE_DEFS.map(async (def) => {
            if (!def.authorized(ctx)) { counts[def.key] = 0; return; }
            const query = applyExtraFilters(def, def.buildQuery(ctx), ctx);
            counts[def.key] = query ? await modelFor(def.key).countDocuments(query) : 0;
        }));

        counts.Workflow = ctx.userId
            ? await WorkflowInstance.countDocuments(buildWorkflowTaskQuery(ctx))
            : 0;

        counts.total = Object.values(counts).reduce((sum, n) => sum + n, 0);

        return res.status(200).json({ success: true, data: counts });
    } catch (error) {
        console.error('[UnifiedApprovals] counts error:', error);
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};
