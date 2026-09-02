// ─────────────────────────────────────────────────────────────────────────────
//  DEPUTATION LIFECYCLE NOTIFICATIONS
// ─────────────────────────────────────────────────────────────────────────────
//  Spec: docs/DEPUTATION.md §7's notification row — "On submit / release / accept /
//  reject / activate / expiry-reminder / repatriate — to home HR, host HR, host
//  manager and the employee." Mirrors utils/probationNotifier.js's shape, scoped down:
//  no WhatsApp (deputation has no approved WA template yet — see
//  project_whatsapp_pinnacle_pending), no per-org audience customization — a
//  deputation's HR/manager audience is read directly off the record (§9.8: within-org
//  vs inter-org changes who "host HR" even is), not chosen from a settings screen the
//  way announcement audiences are.
//
//  In-app + push only, via NotificationService.emit — the single shared
//  `deputationUpdate` config key gates every event below except the expiry reminder,
//  which is deliberately NOT gated (see NotificationService.js's TYPE_CONFIG_MAP
//  comment): losing track of who is due back is the exact failure §12.4 exists to
//  close, so it does not become an opt-in digest the way probationAlert's is.
//
//  Never throws. A workflow transition is already committed by the time any of these
//  run; a missing HR row or a deleted org must not turn a successful transition into
//  a 500.
// ─────────────────────────────────────────────────────────────────────────────
import NotificationService from './NotificationService.js';
import { HumanResources } from '../models/HR.model.js';
import { Organization } from '../models/Organization.model.js';

const fullName = (d) => [d?.firstname, d?.lastname].filter(Boolean).join(' ').trim();

/** DD Mon YYYY — matches how dates read everywhere else in the product. */
const fmtDate = (d) =>
    d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : 'open-ended';

const idOf = (v) => (v?._id || v)?.toString() || null;

const hrIdsFor = async (orgID) => {
    if (!orgID) return [];
    const hrs = await HumanResources.find({ organizationID: orgID }).select('_id').lean();
    return hrs.map((h) => h._id);
};

const orgNameOf = async (orgID) => {
    if (!orgID) return '';
    const org = await Organization.findById(orgID).select('name').lean();
    return org?.name || '';
}

/**
 * The shape every event below builds: resolve home HR, host HR (only when the
 * deputation is inter-org — §9.8's within-org shape has no second HR to tell), and
 * the host manager(s) on the record, into ONE management notification; the employee
 * gets their own separately-worded one when `employeeBody` is supplied.
 */
const notifyDeputationEvent = async ({
    type, dep, employee, title, managementBody, employeeBody,
    employeeLink = '/dashboard/deputations', priority = 'normal',
}) => {
    try {
        if (!dep || !employee) return;
        const homeOrgID = idOf(dep.homeOrganizationID);
        const hostOrgID = idOf(dep.hostOrganizationID);
        const isInterOrg = homeOrgID && hostOrgID && homeOrgID !== hostOrgID;

        const [homeHRIds, hostHRIds] = await Promise.all([
            hrIdsFor(homeOrgID),
            isInterOrg ? hrIdsFor(hostOrgID) : Promise.resolve([]),
        ]);
        const hostManagerIds = (dep.hostManagerIDs || []).map(idOf).filter(Boolean);

        const managementIds = [...new Set([...homeHRIds, ...hostHRIds, ...hostManagerIds].map(String))]
            .filter((id) => id !== String(employee._id));

        if (managementIds.length && managementBody) {
            await NotificationService.emit({
                type,
                orgID: homeOrgID,
                title,
                body: managementBody,
                recipients: managementIds.map((id) => ({ user: id })),
                link: '/dashboard/deputations',
                relatedModel: 'Deputation',
                relatedId: dep._id,
                priority,
            });
        }

        if (employeeBody) {
            await NotificationService.emit({
                type,
                orgID: homeOrgID,
                title,
                body: employeeBody,
                recipients: [{ user: employee._id, userType: 'Employee' }],
                link: employeeLink,
                relatedModel: 'Deputation',
                relatedId: dep._id,
                priority,
            });
        }
    } catch (e) {
        console.error(`[deputationNotifier] ${type} error:`, e.message);
    }
};

/** Draft → PendingRelease. Tells home HR/approvers there is something to release. */
export const notifyDeputationSubmitted = async ({ dep, employee }) => {
    const empName = fullName(employee) || 'An employee';
    const hostName = await orgNameOf(dep?.hostOrganizationID);
    await notifyDeputationEvent({
        type: 'deputationSubmitted',
        dep, employee,
        title: 'Deputation awaiting release',
        managementBody: `${empName}${employee?.empCode ? ` (${employee.empCode})` : ''}'s deputation to ${hostName || 'the host organization'} is ready for release approval.`,
    });
};

/** PendingRelease → PendingAcceptance (mode 'both' only). Host HR needs to accept. */
export const notifyDeputationReleased = async ({ dep, employee }) => {
    const empName = fullName(employee) || 'An employee';
    await notifyDeputationEvent({
        type: 'deputationReleased',
        dep, employee,
        title: 'Deputation released — awaiting your acceptance',
        managementBody: `${empName}${employee?.empCode ? ` (${employee.empCode})` : ''} has been released for deputation and is awaiting acceptance.`,
    });
};

/**
 * → Active, whichever door it came through (direct create, release-mode release, or
 * accept). The one moment the employee themselves is told.
 */
export const notifyDeputationActivated = async ({ dep, employee }) => {
    const empName = fullName(employee) || 'An employee';
    const hostName = await orgNameOf(dep?.hostOrganizationID);
    const from = fmtDate(dep?.startDate);
    const to = fmtDate(dep?.endDate);
    await notifyDeputationEvent({
        type: 'deputationActivated',
        dep, employee,
        title: 'Deputation active',
        managementBody: `${empName}${employee?.empCode ? ` (${employee.empCode})` : ''} is now deputed to ${hostName || 'the host organization'} (${from} → ${to}).`,
        employeeBody: `You have been deputed to ${hostName || 'another organization'} from ${from} to ${to}. Your deputation letter is available in your documents.`,
        employeeLink: '/dashboard/profile',
        priority: 'high',
    });
};

/** PendingRelease or PendingAcceptance → Rejected. */
export const notifyDeputationRejected = async ({ dep, employee, reason = '' }) => {
    const hostName = await orgNameOf(dep?.hostOrganizationID);
    const reasonText = reason ? ` Reason: ${reason}.` : '';
    await notifyDeputationEvent({
        type: 'deputationRejected',
        dep, employee,
        title: 'Deputation rejected',
        managementBody: `The deputation to ${hostName || 'the host organization'} for ${fullName(employee) || 'the employee'} was rejected.${reasonText}`,
        employeeBody: `Your deputation to ${hostName || 'the host organization'} was not approved.${reasonText}`,
        employeeLink: '/dashboard/profile',
    });
};

/** Active → Completed, whether by early repatriation or the daily sweep hitting endDate. */
export const notifyDeputationRepatriated = async ({ dep, employee }) => {
    const empName = fullName(employee) || 'An employee';
    const hostName = await orgNameOf(dep?.hostOrganizationID);
    const on = fmtDate(dep?.actualEndDate || dep?.endDate);
    await notifyDeputationEvent({
        type: 'deputationRepatriated',
        dep, employee,
        title: 'Employee repatriated',
        managementBody: `${empName}${employee?.empCode ? ` (${employee.empCode})` : ''} has returned from deputation at ${hostName || 'the host organization'}, effective ${on}.`,
        employeeBody: `You have been repatriated from ${hostName || 'your deputation'}, effective ${on}. Your repatriation letter is available in your documents.`,
        employeeLink: '/dashboard/profile',
        priority: 'high',
    });
};

/**
 * PendingAcceptance whose `startDate` has arrived and nobody has accepted yet (§6 — "a
 * deputation never activates itself without the host having accepted"). Fired daily by
 * the sweep for as long as it stays stuck, same escalation shape as
 * `runPendingApprovalEscalationJob`'s leave nudge.
 */
export const notifyDeputationAcceptancePending = async ({ dep, employee }) => {
    const empName = fullName(employee) || 'An employee';
    const hostName = await orgNameOf(dep?.hostOrganizationID);
    await notifyDeputationEvent({
        type: 'deputationAcceptancePending',
        dep, employee,
        title: 'Deputation awaiting acceptance',
        managementBody: `${empName}${employee?.empCode ? ` (${employee.empCode})` : ''}'s deputation to ${hostName || 'the host organization'} started on ${fmtDate(dep?.startDate)} and is still awaiting host acceptance.`,
        priority: 'high',
    });
};

/** 30/15/7 days before endDate (§6). Reminder only — no employee-facing copy. */
export const notifyDeputationExpiringSoon = async ({ dep, employee, daysLeft }) => {
    const empName = fullName(employee) || 'An employee';
    const hostName = await orgNameOf(dep?.hostOrganizationID);
    await notifyDeputationEvent({
        type: 'deputationExpiringSoon',
        dep, employee,
        title: `Deputation ending in ${daysLeft} day(s)`,
        managementBody: `${empName}${employee?.empCode ? ` (${employee.empCode})` : ''}'s deputation to ${hostName || 'the host organization'} ends on ${fmtDate(dep?.endDate)} — ${daysLeft} day(s) away. Extend or plan repatriation.`,
    });
};

export default {
    notifyDeputationSubmitted,
    notifyDeputationReleased,
    notifyDeputationActivated,
    notifyDeputationRejected,
    notifyDeputationRepatriated,
    notifyDeputationAcceptancePending,
    notifyDeputationExpiringSoon,
};
