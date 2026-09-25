import { Leave } from '../models/Leave.model.js';
import { Reimbursement } from '../models/Reimbursement.model.js';
import { RegularizationRequest } from '../models/RegularizationRequest.model.js';
import { VisitSchedule } from '../models/VisitSchedule.model.js';
import { GenerateRequest, DEVICE_REQUEST_TITLES } from '../models/GenerateRequest.model.js';
import { ProfileUpdateRequest } from '../models/ProfileUpdateRequest.model.js';
import { Loan } from '../models/Loan.model.js';
import { Resignation } from '../models/Resignation.model.js';
import { CompOffRequest } from '../models/CompOffRequest.model.js';
import { WFHODRequest } from '../models/WFHODRequest.model.js';
import { Appraisal } from '../models/Appraisal.model.js';
import { WorkflowInstance } from '../models/WorkflowInstance.model.js';
import { SalaryRevision } from '../models/SalaryRevision.model.js';
import { Attendance } from '../models/Attendance.model.js';
import { WorkingHours } from '../models/WorkingHours.model.js';
import { PermissionAssignment } from '../models/PermissionAssignment.model.js';
import { Employee } from '../models/Employee.model.js';
import { ApprovalDelegation } from '../models/ApprovalDelegation.model.js';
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

// ApprovalDelegation.delegationTypes → which MODULE_DEFS key(s) below it grants the
// delegatee access to. WFH also grants 'WFHOD' — WFH/OD requests actually live in their OWN
// WFHODRequest collection (a dedicated model added after this comment was first written; the
// RegularizationRequest collection they were originally believed to share was never actually
// used for them). Only the types the Approval Delegations UI actually offers are listed;
// Loan/Resignation/ProfileUpdate/VisitReport/GeneralRequest/SalaryRevision/CompOff are
// deliberately never affected by a delegation, matching what the feature promises.
const DELEGATION_TYPE_MODULES = {
    LEAVE: ['Leave'],
    ATTENDANCE: ['Regularization'],
    WFH: ['Regularization', 'WFHOD'],
    EXPENSE: ['Reimbursement'],
};
// Same mapping, onto WorkflowInstance.targetModel — for requests routed through the
// dynamic multi-stage ApprovalWorkflow engine instead of (or alongside) the legacy
// per-module flow above. No attendance/regularization targetModel exists on
// WorkflowInstance today, so ATTENDANCE/WFH delegations have nothing to match here —
// expected, not a gap.
const DELEGATION_TYPE_TARGET_MODELS = {
    LEAVE: ['Leave'],
    EXPENSE: ['Reimbursement'],
};

// Attendance stores punches in `logs[]`, not as flat firstCheckIn/lastCheckOut/totalHours
// fields — those are derived by HandleGetAttendance for its own page. The inbox reads the
// raw doc, so it derives the same three here rather than depending on a shape it never gets.
const attendanceWindow = (doc) => {
    const logs = doc.logs || [];
    const firstIn = logs.find(l => l.checkIn)?.checkIn || null;
    const lastOut = [...logs].reverse().find(l => l.checkOut)?.checkOut || null;
    const hours = logs.reduce((sum, l) => (
        l.checkIn && l.checkOut ? sum + (new Date(l.checkOut) - new Date(l.checkIn)) / 3600000 : sum
    ), 0);
    return { firstIn, lastOut, hours };
};

const fmtClock = (d) => new Date(d).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });

// House date format is zero-padded DD/MM/YYYY. `toLocaleDateString('en-IN')` renders
// "3/9/2026" (unpadded), which is the same order but reads inconsistently next to a padded
// one, so every date this controller emits goes through these two instead.
const pad = (n) => String(n).padStart(2, '0');
const fmtDate = (d) => {
    const x = new Date(d);
    return Number.isNaN(x.getTime()) ? '—' : `${pad(x.getDate())}/${pad(x.getMonth() + 1)}/${x.getFullYear()}`;
};
const fmtDateTime = (d) => {
    const x = new Date(d);
    return Number.isNaN(x.getTime()) ? '—' : `${fmtDate(x)} ${fmtClock(x)}`;
};

// "Who signed this off, and when" for a row that has already cleared an earlier tier.
// Name always comes first (it is the thing a reviewer scans for); the timestamp is
// appended only when one is actually recorded, so an older row with no date still
// renders the name rather than a dangling separator.
const approverLine = (name, at) => (at ? `${name || 'Approver'} · ${fmtDateTime(at)}` : (name || 'Approver'));

// Last sign-off recorded at a given stage in Leave.approvalHistory — used for the
// timestamp on the "Manager Approved By" line. Falls back to the doc's updatedAt for
// rows written before approvalHistory existed.
const lastHistoryAt = (doc, stage) => {
    const hist = Array.isArray(doc.approvalHistory) ? doc.approvalHistory : [];
    for (let i = hist.length - 1; i >= 0; i--) {
        if (hist[i]?.stage === stage && hist[i]?.status === 'Approved') return hist[i].at || null;
    }
    return doc.updatedAt || null;
};

// camelCase/lowercase field key → a readable label, for modules (ProfileUpdate) whose
// changed fields are arbitrary Employee schema keys rather than a fixed, named set.
const humanizeFieldName = (key) => key
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/^./, (c) => c.toUpperCase());

// ProfileUpdate diffs stringify oldValue/newValue directly into a "before → after" label;
// address fields are stored as {street, city, state, pincode, country} objects, which
// JS template literals render as "[object Object]" — flatten those into a readable line.
const formatChangeValue = (value) => {
    if (value === null || value === undefined || value === '') return '—';
    if (typeof value === 'object') {
        const parts = ['street', 'city', 'state', 'pincode', 'country']
            .map((k) => value[k])
            .filter(Boolean);
        return parts.length ? parts.join(', ') : '—';
    }
    return value;
};

// Builds the caller's access context ONCE per request — permission set, manager team
// scope, and org scope are each a single query, reused across all 9 module fetchers
// below instead of re-querying per module.
const buildAccessContext = async (req) => {
    const isAdmin = req.Role === 'Admin';
    // Only the Attendance-record queue needs this: POST /attendance/approve authorises a
    // manager through authorizeOrRole's ROLE branch ("Manager"), not through team membership,
    // so a reporting manager whose Employee.role is "Employee" is refused there. Listing that
    // queue on team membership alone would show them rows they cannot action.
    const isRoleManager = req.Role === 'Manager';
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

    // allIDs = everything this manager can SEE (primary + matrix + Team entity).
    // primarySet = the subset they may ACT on. Most modules authorise on allIDs, but the
    // Attendance-record queue below mirrors HandleApproveAttendance, which is primary-only —
    // listing on allIDs there would show rows that endpoint answers with a 403.
    let managerAllIDs = [];
    let managerPrimaryIDs = [];
    if (req.EMid) {
        const { allIDs, primarySet } = await resolveManagedEmployeeIDs(req.EMid);
        managerAllIDs = allIDs;
        managerPrimaryIDs = [...primarySet];
    }

    // Approval Delegations: active delegation(s) where the caller is the DELEGATEE union
    // the delegator's own team into the modules/targetModels that delegation's
    // `delegationTypes` covers (DELEGATION_TYPE_MODULES/DELEGATION_TYPE_TARGET_MODELS
    // above) — additive, the delegator keeps seeing their own team's items too, this
    // only ever adds a second reviewer, never removes the first.
    const delegatedIDsByModule = { Leave: [], Regularization: [], Reimbursement: [], WFHOD: [] };
    const delegatorIdsByTargetModel = { Leave: [], Reimbursement: [] };
    if (req.EMid) {
        const now = new Date();
        const activeDelegations = await ApprovalDelegation.find({
            delegateeID: req.EMid, isActive: true, startDate: { $lte: now }, endDate: { $gte: now },
        }).select('delegatorID delegationTypes').lean();
        if (activeDelegations.length) {
            const teams = await Promise.all(activeDelegations.map(d => resolveManagedEmployeeIDs(d.delegatorID)));
            activeDelegations.forEach((d, i) => {
                const teamIds = teams[i].allIDs;
                const delegatorId = d.delegatorID.toString();
                const types = d.delegationTypes.includes('ALL') ? Object.keys(DELEGATION_TYPE_MODULES) : d.delegationTypes;
                for (const t of types) {
                    if (teamIds.length) {
                        for (const m of (DELEGATION_TYPE_MODULES[t] || [])) delegatedIDsByModule[m].push(...teamIds);
                    }
                    for (const tm of (DELEGATION_TYPE_TARGET_MODELS[t] || [])) delegatorIdsByTargetModel[tm].push(delegatorId);
                }
            });
        }
    }

    const hasPermission = (keys) => isAdmin || keys.some(k => permissions.includes(k));
    const canManage = managerAllIDs.length > 0 || Object.values(delegatedIDsByModule).some(ids => ids.length > 0);

    // Orgs whose WorkingHours sets attendanceApprovalType: 'Manager-Only'. There, a plain
    // ATTENDANCE_REGULARIZE holder (HR) may NOT action a regularization — only the requester's
    // own reporting manager can, enforced server-side in RegularizationRequest.controller.js's
    // UpdateRegularizationStatus. Resolved here so the inbox never lists a row this caller
    // would just be 403'd on. getActiveConfig is memory-cached and already cascades to
    // ancestor orgs, so this is a cheap lookup per scoped org rather than a query each.
    // Gated on the permission because that is the only clause it narrows — for a caller
    // without ATTENDANCE_REGULARIZE the result is unused, and getActiveConfig does NOT cache
    // a null (an org with no config anywhere re-walks its ancestors every call), so running
    // it unconditionally would put that walk on every inbox load for every user.
    let managerOnlyRegOrgIds = [];
    if (!isAdmin && scopedOrgIds?.length && hasPermission(['ATTENDANCE_REGULARIZE'])) {
        const configs = await Promise.all(scopedOrgIds.map(id => WorkingHours.getActiveConfig(id)));
        managerOnlyRegOrgIds = scopedOrgIds.filter((_, i) => configs[i]?.attendanceApprovalType === 'Manager-Only');
    }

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

    return { isAdmin, isRoleManager, userId, userModel, scopedOrgIds, managerAllIDs, managerPrimaryIDs, delegatedIDsByModule, delegatorIdsByTargetModel, hasPermission, canManage, managerOnlyRegOrgIds, filterOrgIds, filterEmployeeIds };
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
        // Status lives on each scope clause, NOT at the top level, because the two clauses are
        // two different approval TIERS. A reporting manager is tier 1, so their clause matches
        // only 'Pending' — without that, a leave they just moved to 'Manager Approved' came
        // straight back into their own inbox with Approve/Reject still live, and re-approving
        // was a silent no-op (Leave.controller.js recomputes the same 'Manager Approved' for a
        // manager), so the row could never be cleared. 'Manager Approved' is the org-permission
        // tier's to action, so only the LEAVE_APPROVE clause carries it.
        buildQuery: (ctx) => {
            const scopes = [];
            if (ctx.isAdmin) return { status: { $in: ['Pending', 'Manager Approved'] } };
            if (ctx.hasPermission(['LEAVE_APPROVE']) && ctx.scopedOrgIds?.length) scopes.push({ organizationID: { $in: ctx.scopedOrgIds }, status: { $in: ['Pending', 'Manager Approved'] } });
            if (ctx.canManage) scopes.push({ employee: { $in: ctx.managerAllIDs }, status: 'Pending' });
            if (ctx.delegatedIDsByModule.Leave.length) scopes.push({ employee: { $in: ctx.delegatedIDsByModule.Leave }, status: 'Pending' });
            if (!scopes.length) return null;
            return { $or: scopes };
        },
        employeeField: 'employee', orgField: 'organizationID',
        summarize: (d) => `${d.leaveType?.name || 'Leave'} · ${fmtDate(d.startdate)} – ${fmtDate(d.enddate)}`,
        stageLabel: (d) => (d.status === 'Manager Approved' ? 'Manager Approved' : null),
        details: (d) => [
            { label: 'Leave Type', value: d.leaveType?.name || '—' },
            { label: 'Dates', value: `${fmtDate(d.startdate)} – ${fmtDate(d.enddate)}` },
            { label: 'Duration', value: d.isHalfDay ? `Half Day${d.halfDaySession ? ` (${d.halfDaySession})` : ''}` : (d.durationType || 'Full Day') },
            d.lopDays > 0 && { label: 'Loss of Pay', value: `${d.lopDays} day(s)` },
            { label: 'Reason', value: d.reason || d.title || '—' },
            // Second-tier context: without this an HR/Owner could not tell a fresh request
            // apart from one a manager had already signed off on. Reimbursement below has
            // always shown its equivalent line; Leave was the one that did not.
            d.status === 'Manager Approved' && { label: 'Manager Approved By', value: approverLine(d.approvedByName, lastHistoryAt(d, 'Manager')) },
        ].filter(Boolean),
        populate: [{ path: 'employee', select: REQUESTER_FIELDS }, { path: 'leaveType', select: 'name' }],
        deeplinkPath: (ctx) => (ctx.canManage && !ctx.hasPermission(['LEAVE_APPROVE'])) ? '/dashboard/team-leaves' : '/dashboard/leaves',
        reviewMode: 'inline',
    },
    {
        key: 'Reimbursement', label: 'Reimbursement', permissionKeys: ['REIMBURSEMENT_APPROVE'],
        authorized: (ctx) => ctx.hasPermission(['REIMBURSEMENT_APPROVE']) || ctx.canManage,
        // Per-clause status for the same tier reason as Leave above — 'Manager Approved' is
        // past the manager's own tier, so it belongs only to the REIMBURSEMENT_APPROVE clause.
        buildQuery: (ctx) => {
            const scopes = [];
            if (ctx.isAdmin) return { status: { $in: ['Submitted', 'Manager Approved'] } };
            if (ctx.hasPermission(['REIMBURSEMENT_APPROVE']) && ctx.scopedOrgIds?.length) scopes.push({ organizationID: { $in: ctx.scopedOrgIds }, status: { $in: ['Submitted', 'Manager Approved'] } });
            if (ctx.canManage) scopes.push({ employee: { $in: ctx.managerAllIDs }, status: 'Submitted' });
            if (ctx.delegatedIDsByModule.Reimbursement.length) scopes.push({ employee: { $in: ctx.delegatedIDsByModule.Reimbursement }, status: 'Submitted' });
            if (!scopes.length) return null;
            return { $or: scopes };
        },
        employeeField: 'employee', orgField: 'organizationID',
        summarize: (d) => `${d.category} · ₹${d.amount}`,
        stageLabel: (d) => (d.status === 'Manager Approved' ? 'Manager Approved' : null),
        details: (d) => [
            { label: 'Category', value: d.category || '—' },
            { label: 'Amount', value: `₹${d.amount}` },
            { label: 'Expense Date', value: d.expenseDate ? fmtDate(d.expenseDate) : '—' },
            { label: 'Description', value: d.description || '—' },
            d.managerApprovedByName && { label: 'Manager Approved By', value: `${approverLine(d.managerApprovedByName, d.managerApprovedAt)}${d.managerRemarks ? ` — "${d.managerRemarks}"` : ''}` },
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
            // Manager-Only orgs are dropped from the PERMISSION clause only (see
            // ctx.managerOnlyRegOrgIds) — the manager/delegate clauses below still cover them,
            // so a reporting manager keeps seeing their own team's requests there while an HR
            // holding ATTENDANCE_REGULARIZE no longer sees rows the endpoint would refuse.
            const permOrgIds = (ctx.scopedOrgIds || []).filter(id => !ctx.managerOnlyRegOrgIds.includes(id));
            if (ctx.hasPermission(['ATTENDANCE_REGULARIZE']) && permOrgIds.length) scopes.push({ organizationID: { $in: permOrgIds } });
            if (ctx.canManage) scopes.push({ employeeID: { $in: ctx.managerAllIDs } });
            if (ctx.delegatedIDsByModule.Regularization.length) scopes.push({ employeeID: { $in: ctx.delegatedIDsByModule.Regularization } });
            if (!scopes.length) return null;
            return { status: 'Pending', $or: scopes };
        },
        employeeField: 'employeeID', orgField: 'organizationID',
        summarize: (d) => `${d.requestType} · ${fmtDate(d.date)}`,
        details: (d) => [
            { label: 'Date', value: fmtDate(d.date) },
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
        // Raw Attendance records held for sign-off because the org's WorkingHours has
        // attendanceApprovalEnabled — a genuinely separate queue from Regularization above
        // (that one is employee-raised RegularizationRequest docs). It previously existed
        // ONLY on /dashboard/attendance-approvals and never surfaced here, so an org using
        // that toggle had a pending queue the Approval Inbox silently omitted.
        //
        // No WorkingHours lookup is needed: approvalDetails.status is only ever 'Pending'
        // when the toggle was on at check-in time (Attendance.controller.js's
        // applyApprovalGate) — the model otherwise defaults the field to 'Approved'.
        //
        // ATTENDANCE_APPROVAL (not ATTENDANCE_REGULARIZE) because that is exactly what
        // POST /attendance/approve enforces; a looser gate here would only produce 403s.
        key: 'AttendanceApproval', label: 'Attendance Approval', permissionKeys: ['ATTENDANCE_APPROVAL'],
        // Kept OUT of the merged "All" view, unlike every other module. This is a per-day
        // bulk queue, not a discrete request: live data has 413 pending attendance rows
        // against 87 of everything else, so including it made page 1 of "All" 100% attendance
        // and buried every leave/reimbursement request behind 20 pages of punch records. It
        // keeps its own chip (with its own count), which is where reviewing a day-by-day
        // queue belongs. Delete this flag to merge it back in.
        excludeFromAll: true,
        authorized: (ctx) => ctx.hasPermission(['ATTENDANCE_APPROVAL']) || (ctx.isRoleManager && ctx.managerPrimaryIDs.length > 0),
        buildQuery: (ctx) => {
            const scopes = [];
            if (ctx.isAdmin) return { 'approvalDetails.status': 'Pending' };
            if (ctx.hasPermission(['ATTENDANCE_APPROVAL']) && ctx.scopedOrgIds?.length) scopes.push({ organizationID: { $in: ctx.scopedOrgIds } });
            // primaryIDs, not allIDs — HandleApproveAttendance authorises a manager on primary
            // reports only, so listing matrix/secondary reports here would 403 on action.
            if (ctx.isRoleManager && ctx.managerPrimaryIDs.length) scopes.push({ employee: { $in: ctx.managerPrimaryIDs } });
            if (!scopes.length) return null;
            return { 'approvalDetails.status': 'Pending', $or: scopes };
        },
        employeeField: 'employee', orgField: 'organizationID',
        summarize: (d) => {
            const { firstIn, lastOut } = attendanceWindow(d);
            return `Attendance · ${fmtDate(d.date)}${firstIn ? ` · ${fmtClock(firstIn)} – ${lastOut ? fmtClock(lastOut) : '—'}` : ''}`;
        },
        details: (d) => {
            const { firstIn, lastOut, hours } = attendanceWindow(d);
            return [
                { label: 'Date', value: fmtDate(d.date) },
                { label: 'First Check-in', value: firstIn ? fmtClock(firstIn) : '—' },
                { label: 'Last Check-out', value: lastOut ? fmtClock(lastOut) : '—' },
                { label: 'Total Hours', value: `${hours.toFixed(2)}h` },
                d.overrideStatus && { label: 'Marked As', value: d.overrideStatus },
                d.remarks && { label: 'Remarks', value: d.remarks },
            ].filter(Boolean);
        },
        populate: [{ path: 'employee', select: REQUESTER_FIELDS }],
        deeplinkPath: () => '/dashboard/attendance-approvals',
        reviewMode: 'inline',
    },
    {
        // WFH/OD requests live in their own WFHODRequest collection — NOT in
        // RegularizationRequest (the DELEGATION_TYPE_MODULES comment above used to claim
        // otherwise; that was wrong/outdated). This module was never wired into the inbox at
        // all, so a manager approving via Team WFH/OD had no matching inbox entry, and the
        // "Attendance Regularization" chip never actually contained any WFH/OD rows despite
        // looking like it should.
        key: 'WFHOD', label: 'WFH / On-Duty', permissionKeys: ['ATTENDANCE_REGULARIZE'],
        authorized: (ctx) => ctx.hasPermission(['ATTENDANCE_REGULARIZE']) || ctx.canManage,
        buildQuery: (ctx) => {
            const scopes = [];
            if (ctx.isAdmin) return { status: 'Pending' };
            // Same Manager-Only carve-out as Regularization above — WFHODRequest.controller.js's
            // HandleUpdateWFHODStatus enforces the identical WorkingHours.attendanceApprovalType
            // guard, so this must stay in sync with that endpoint's actual authorization.
            const permOrgIds = (ctx.scopedOrgIds || []).filter(id => !ctx.managerOnlyRegOrgIds.includes(id));
            if (ctx.hasPermission(['ATTENDANCE_REGULARIZE']) && permOrgIds.length) scopes.push({ organizationID: { $in: permOrgIds } });
            if (ctx.canManage) scopes.push({ employee: { $in: ctx.managerAllIDs } });
            if (ctx.delegatedIDsByModule.WFHOD.length) scopes.push({ employee: { $in: ctx.delegatedIDsByModule.WFHOD } });
            if (!scopes.length) return null;
            return { status: 'Pending', $or: scopes };
        },
        employeeField: 'employee', orgField: 'organizationID',
        summarize: (d) => `${d.requestType} · ${fmtDate(d.date)}`,
        details: (d) => [
            { label: 'Date', value: fmtDate(d.date) },
            { label: 'Type', value: d.requestType || '—' },
            d.clientLocation && { label: 'Client Location', value: d.clientLocation },
            { label: 'Reason', value: d.reason || '—' },
        ].filter(Boolean),
        populate: [{ path: 'employee', select: REQUESTER_FIELDS }],
        deeplinkPath: (ctx) => (ctx.canManage && !ctx.hasPermission(['ATTENDANCE_REGULARIZE'])) ? '/dashboard/team-wfh-od' : '/dashboard/wfh-od-requests',
        reviewMode: 'inline',
    },
    {
        // Imported since this file's creation but never actually used as an inbox source —
        // only for the sidebar/dashboard 'team-comp-off'/'my-comp-off' count widgets, which is
        // why Comp-Off requests never appeared here despite the model already being in scope.
        key: 'CompOff', label: 'Comp-Off', permissionKeys: ['ATTENDANCE_REGULARIZE'],
        authorized: (ctx) => ctx.hasPermission(['ATTENDANCE_REGULARIZE']) || ctx.canManage,
        buildQuery: (ctx) => {
            const scopes = [];
            if (ctx.isAdmin) return { status: 'Pending' };
            // Same Manager-Only carve-out as Regularization/WFHOD — CompOffRequest.controller.js's
            // HandleUpdateCompOffStatus enforces the identical WorkingHours.attendanceApprovalType guard.
            const permOrgIds = (ctx.scopedOrgIds || []).filter(id => !ctx.managerOnlyRegOrgIds.includes(id));
            if (ctx.hasPermission(['ATTENDANCE_REGULARIZE']) && permOrgIds.length) scopes.push({ organizationID: { $in: permOrgIds } });
            if (ctx.canManage) scopes.push({ employee: { $in: ctx.managerAllIDs } });
            if (!scopes.length) return null;
            return { status: 'Pending', $or: scopes };
        },
        employeeField: 'employee', orgField: 'organizationID',
        summarize: (d) => `${d.dayType} · ${fmtDate(d.workedDate)} · ${d.compOffDays ?? 1}d`,
        details: (d) => [
            { label: 'Worked Date', value: fmtDate(d.workedDate) },
            { label: 'Day Type', value: d.dayType || '—' },
            { label: 'Comp-Off Days', value: `${d.compOffDays ?? 1}` },
        ],
        populate: [{ path: 'employee', select: REQUESTER_FIELDS }],
        // No separate "team" comp-off page exists (unlike WFH/OD) — /dashboard/comp-off-requests
        // is the only real route, so there is nothing to branch on here.
        deeplinkPath: () => '/dashboard/comp-off-requests',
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
        summarize: (d) => `Visit · ${fmtDate(d.scheduledDate || d.createdAt)}`,
        details: (d) => [
            { label: 'Client', value: d.clientLocationID?.name || (d.clients || []).map(c => c.name).filter(Boolean).join(', ') || '—' },
            { label: 'Scheduled Date', value: d.scheduledDate ? fmtDate(d.scheduledDate) : '—' },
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
                value: `${formatChangeValue(change?.oldValue)} → ${formatChangeValue(change?.newValue)}`,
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
        // Loan has its own two-tier flow, same shape as Leave/Reimbursement above but simpler:
        // Loan.controller.js's HandleApproveLoan ALWAYS sets 'Under Review' for an
        // Employee/Manager-token approval (no org-config toggle to finalize directly) and only
        // an HR/Admin token can set 'Approved'. Status lives per-clause for the same reason as
        // Leave: 'Under Review' is the org-permission (LOAN_APPROVE) tier's to action, not the
        // team-scope tier's — without that split, a Manager who forwarded a loan to HR would
        // never see it reappear here for THEM to also finalize if they separately hold
        // LOAN_APPROVE, and worse, nobody else would either, since the query only ever matched
        // 'Pending' — the loan effectively vanished from the inbox the moment a Manager acted.
        buildQuery: (ctx) => {
            const scopes = [];
            if (ctx.isAdmin) return { status: { $in: ['Pending', 'Under Review'] } };
            if (ctx.hasPermission(['LOAN_APPROVE']) && ctx.scopedOrgIds?.length) scopes.push({ organizationID: { $in: ctx.scopedOrgIds }, status: { $in: ['Pending', 'Under Review'] } });
            if (ctx.canManage) scopes.push({ employee: { $in: ctx.managerAllIDs }, status: 'Pending' });
            if (!scopes.length) return null;
            return { $or: scopes };
        },
        employeeField: 'employee', orgField: 'organizationID',
        summarize: (d) => `${d.loanType || 'Loan'} · ₹${d.requestedAmount || d.amount || ''}`,
        stageLabel: (d) => (d.status === 'Under Review' ? 'Manager Approved — Under Review' : null),
        details: (d) => [
            { label: 'Type', value: d.loanType || 'Loan' },
            { label: 'Requested Amount', value: `₹${d.requestedAmount || d.loanAmount || 0}` },
            { label: 'Tenure', value: `${d.tenureMonths || 0} month(s)` },
            { label: 'Applied On', value: d.applicationDate ? fmtDate(d.applicationDate) : '—' },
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
            { label: 'Effective From', value: d.effectiveFrom ? fmtDate(d.effectiveFrom) : '—' },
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
        summarize: (d) => `${d.status} · ${fmtDate(d.createdAt)}`,
        stageLabel: (d) => (d.status === 'Acknowledged' ? 'Acknowledged' : null),
        details: (d) => [
            { label: 'Status', value: d.status || '—' },
            d.status === 'Acknowledged' && { label: 'Acknowledged By', value: approverLine(d.acknowledgedByName, d.acknowledgedAt) },
            { label: 'Submitted On', value: d.submittedDate ? fmtDate(d.submittedDate) : '—' },
            { label: 'Proposed Last Day', value: d.proposedLastDay ? fmtDate(d.proposedLastDay) : '—' },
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
    SalaryRevision, AttendanceApproval: Attendance, WFHOD: WFHODRequest, CompOff: CompOffRequest,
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
        // Non-null only when this request has already cleared an earlier approval tier
        // (e.g. a Leave a reporting manager already signed off). Rendered as a badge in the
        // inbox so a second-tier reviewer can tell it apart from a brand-new request —
        // previously nothing on the row or in its dialog said so.
        stageLabel: def.stageLabel ? def.stageLabel(doc) : null,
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
    // Own tasks, plus — for an active Approval Delegation — the delegator's tasks on
    // whichever targetModel that delegation's type covers (DELEGATION_TYPE_TARGET_MODELS).
    const reviewerClauses = [{ authorizedReviewerIDs: ctx.userId }];
    for (const [targetModel, delegatorIds] of Object.entries(ctx.delegatorIdsByTargetModel || {})) {
        if (delegatorIds.length) reviewerClauses.push({ authorizedReviewerIDs: { $in: delegatorIds }, targetModel });
    }
    const query = {
        status: { $in: ['Pending', 'In Progress'] },
        $or: reviewerClauses,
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
        const fetches = MODULE_DEFS.filter(def => def.authorized(ctx) && !def.excludeFromAll).map(async (def) => {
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

        // total drives the "All" chip, so it must match what the All view actually lists —
        // excludeFromAll modules carry their own chip count and are left out of the sum.
        const excludedKeys = new Set(MODULE_DEFS.filter(d => d.excludeFromAll).map(d => d.key));
        counts.total = Object.entries(counts)
            .filter(([k]) => !excludedKeys.has(k))
            .reduce((sum, [, n]) => sum + n, 0);

        return res.status(200).json({ success: true, data: counts });
    } catch (error) {
        console.error('[UnifiedApprovals] counts error:', error);
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// Sidebar pending-count badges — a SEPARATE, sidebar-key-shaped surface from the
// module-keyed /counts above (kept separate rather than reshaping that one, since its
// module keys are also consumed by the Approval Inbox UI's per-module chips and must
// not change shape). Two families of key, returned flat so neither web nor the mobile
// app needs any key-translation to render a badge — just match `data[node.key]`:
//   - TEAM keys (Manager tree): items from the caller's own team (ctx.managerAllIDs)
//     still awaiting the caller's decision — same status/field semantics as
//     MODULE_DEFS' own manager-tier clause for that model, so the badge number never
//     disagrees with what the Team page / Approval Inbox itself lists.
//   - SELF keys (Employee tree): the caller's OWN submitted records (req.EMid) still
//     awaiting a final decision.
// team-wfh-od / wfh-od-requests vs regularization-requests / regularization split the
// same RegularizationRequest collection by `requestedStatus` — MODULE_DEFS' own
// Regularization module deliberately does NOT split these (its Approval Inbox tab stays
// unsplit), so this split is new, kept local to this endpoint.
// Comp-Off, Appraisal, and Device Requests have no existing pending-count logic
// anywhere else in the backend — first time these are counted at all.
export const HandleGetSidebarCounts = async (req, res) => {
    try {
        const ctx = await buildAccessContext(req);
        const teamIds = ctx.managerAllIDs;
        const hasTeam = teamIds.length > 0;
        const selfId = req.EMid || null;

        const jobs = [
            // ── Team (Manager tree) ──────────────────────────────────────────
            ['team-leaves', hasTeam && Leave.countDocuments({ employee: { $in: teamIds }, status: 'Pending' })],
            ['team-comp-off', hasTeam && CompOffRequest.countDocuments({ employee: { $in: teamIds }, status: 'Pending' })],
            ['team-wfh-od', hasTeam && RegularizationRequest.countDocuments({ employeeID: { $in: teamIds }, status: 'Pending', requestedStatus: { $in: ['WFH', 'OD'] } })],
            ['regularization-requests', hasTeam && RegularizationRequest.countDocuments({ employeeID: { $in: teamIds }, status: 'Pending', requestedStatus: { $nin: ['WFH', 'OD'] } })],
            ['attd-approvals', (ctx.isRoleManager && ctx.managerPrimaryIDs.length) && Attendance.countDocuments({ 'approvalDetails.status': 'Pending', employee: { $in: ctx.managerPrimaryIDs } })],
            ['team-loans', hasTeam && Loan.countDocuments({ employee: { $in: teamIds }, status: 'Pending' })],
            ['team-reimbursements', hasTeam && Reimbursement.countDocuments({ employee: { $in: teamIds }, status: 'Submitted' })],
            ['team-resignations', hasTeam && Resignation.countDocuments({ employee: { $in: teamIds }, status: { $in: ['Submitted', 'Acknowledged'] } })],
            ['profile-update-requests', hasTeam && ctx.userId && ProfileUpdateRequest.countDocuments({ assignedApproverID: ctx.userId, approvalTarget: 'Manager', status: 'Pending' })],
            ['team-appraisals', hasTeam && Appraisal.countDocuments({ employeeID: { $in: teamIds }, status: 'Manager-Pending' })],
            ['team-device-requests', hasTeam && GenerateRequest.countDocuments({ employee: { $in: teamIds }, status: 'Pending', $or: [{ category: 'Device' }, { requesttitle: { $in: DEVICE_REQUEST_TITLES } }] })],

            // ── Self (Employee tree) ─────────────────────────────────────────
            ['my-leaves', selfId && Leave.countDocuments({ employee: selfId, status: { $in: ['Pending', 'Manager Approved'] } })],
            ['wfh-od-requests', selfId && RegularizationRequest.countDocuments({ employeeID: selfId, status: 'Pending', requestedStatus: { $in: ['WFH', 'OD'] } })],
            ['regularization', selfId && RegularizationRequest.countDocuments({ employeeID: selfId, status: 'Pending', requestedStatus: { $nin: ['WFH', 'OD'] } })],
            ['my-comp-off', selfId && CompOffRequest.countDocuments({ employee: selfId, status: 'Pending' })],
            ['reimbursements', selfId && Reimbursement.countDocuments({ employee: selfId, status: { $in: ['Submitted', 'Manager Approved'] } })],
            ['my-loans', selfId && Loan.countDocuments({ employee: selfId, status: 'Pending' })],
            ['resignation', selfId && Resignation.countDocuments({ employee: selfId, status: { $in: ['Submitted', 'Acknowledged'] } })],
            ['my-requests', selfId && GenerateRequest.countDocuments({ employee: selfId, status: 'Pending' })],
            ['my-appraisal', selfId && Appraisal.countDocuments({ employeeID: selfId, status: 'Self-Pending' })],
        ];

        const resolved = await Promise.all(jobs.map(([, query]) => query || Promise.resolve(0)));
        const data = Object.fromEntries(jobs.map(([key], i) => [key, resolved[i]]));

        return res.status(200).json({ success: true, data });
    } catch (error) {
        console.error('[UnifiedApprovals] sidebar-counts error:', error);
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};
