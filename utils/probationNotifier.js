// ─────────────────────────────────────────────────────────────────────────────
//  PROBATION CONFIRMATION NOTIFICATION
//
//  Fires the moment an employee is confirmed. Two channels, one audience:
//    • in-app + push  — always (the org's inbox is free)
//    • WhatsApp       — only when the org has the paid channel on AND the
//                       `whatsapp.probationConfirmed` event toggle on
//
//  The audience is chosen per-org in Sidebar Config → Notification Settings and
//  can include the confirmed EMPLOYEE, HR, Admin, Owner and the employee's
//  reporting manager. "Employee" here means the person the event is about — it is
//  never a broadcast, and the org-wide resolver is never asked to find them.
//
//  Every message carries WHO confirmed and WHEN, because that is precisely the
//  accountability the stored record exists to prove.
//
//  Never throws. A confirmation is already committed by the time this runs; a
//  missing phone number or an unapproved template must not turn it into a 500.
// ─────────────────────────────────────────────────────────────────────────────
import NotificationService from './NotificationService.js';
import { NotificationConfig } from '../models/NotificationConfig.model.js';
import { Employee } from '../models/Employee.model.js';
import { resolveOrgWideRecipients } from './digestRecipients.js';
import { resolveEmployeeManagers } from './managerTeamScope.js';
import {
    EMPLOYEE_AUDIENCE,
    MANAGER_AUDIENCE,
    sanitizeEventAudienceRoles,
} from '../config/digestAudiences.js';

const fullName = (d) => [d?.firstname, d?.lastname].filter(Boolean).join(' ').trim();

/** DD Mon YYYY — matches how dates read everywhere else in the product. */
const fmtDate = (d) =>
    d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '-';

/**
 * @param {Object} params
 * @param {Object} params.record    the saved Probation document (confirmedAt/By already set)
 * @param {Object} params.actor     { name, email, role } snapshot of who confirmed
 */
export const notifyProbationConfirmed = async ({ record, actor }) => {
    try {
        if (!record?.employee || !record?.organizationID) return;
        const orgID = record.organizationID?._id || record.organizationID;

        const config = await NotificationConfig.findOne({ organizationID: orgID }).lean();
        const cfg = config?.probationConfirmed;
        // Unset means "not yet configured" — the schema default (Employee + HR + Owner) applies,
        // so a brand-new org still tells the employee. An explicit `enabled: false` silences it.
        if (cfg?.enabled === false) return;

        const roles = sanitizeEventAudienceRoles(
            cfg?.roles?.length ? cfg.roles : ['Employee', 'HR', 'Owner']
        );
        if (!roles.length) return;   // audience explicitly emptied = deliberately silent

        const employee = await Employee.findById(record.employee?._id || record.employee)
            .select('firstname lastname empCode contactnumber whatsappOptIn organizationID reportingManagerIDs matrixManagerIDs')
            .lean();
        if (!employee) return;

        // Company name fills the WhatsApp templates' TEXT header. Read from the org rather
        // than a constant so a group company's branches each announce themselves correctly.
        const { Organization } = await import('../models/Organization.model.js');
        const org = await Organization.findById(orgID).select('name').lean();
        const companyName = org?.name || 'Your Company';

        const empName = fullName(employee) || 'Employee';
        // "Nilesh Ramjiyani (HR-Admin)" — parenthesised, not dash-joined. A dash inside a
        // parameter value reads as a separator wherever the value sits next to other fields
        // (template previews, logs, the WhatsApp message itself), and this is the same
        // "Name (Role)" shape the attendance digest already uses for its greeting.
        const confirmedBy = actor?.name
            ? (actor.role ? `${actor.name} (${actor.role})` : actor.name)
            : (actor?.role || 'HR');
        const confirmedOn = fmtDate(record.confirmedAt || new Date());

        // ── Resolve the audience ──────────────────────────────────────────────
        // requirePhone:false — a recipient with no number still gets the in-app copy.
        const orgRoles = roles.filter(r => r !== EMPLOYEE_AUDIENCE && r !== MANAGER_AUDIENCE);
        const orgRecipients = orgRoles.length
            ? await resolveOrgWideRecipients(orgID, orgRoles, cfg?.recipientsByRole || {}, { requirePhone: false })
            : [];

        // The reporting manager is resolved OUTWARD from the employee, not by querying
        // "managers of org X" — a manager may legitimately sit in another group company.
        let managerRecipients = [];
        if (roles.includes(MANAGER_AUDIENCE)) {
            try {
                const { primaryIds, matrixIds } = await resolveEmployeeManagers(employee);
                const ids = [...new Set([...(primaryIds || []), ...(matrixIds || [])].map(String))];
                if (ids.length) {
                    const mgrs = await Employee.find({ _id: { $in: ids } })
                        .select('firstname lastname contactnumber whatsappOptIn').lean();
                    managerRecipients = mgrs.map(m => ({
                        to: m.contactnumber,
                        name: fullName(m) || 'Manager',
                        recipientType: MANAGER_AUDIENCE,
                        employeeID: m._id,
                        userId: m._id,
                        userModel: 'Employee',
                        whatsappOptIn: m.whatsappOptIn,
                    }));
                }
            } catch { /* the manager graph is optional context, not a blocker */ }
        }

        const wantsEmployee = roles.includes(EMPLOYEE_AUDIENCE);

        // ── In-app + push ─────────────────────────────────────────────────────
        // One emit for management, one for the employee: the wording differs, and merging
        // them would tell the employee about themselves in the third person.
        const managementUserIds = [...orgRecipients, ...managerRecipients]
            .map(r => r.userId)
            .filter(Boolean)
            .filter(id => String(id) !== String(employee._id));   // never double-notify the subject

        if (managementUserIds.length) {
            await NotificationService.emit({
                type: 'probationConfirmed',
                orgID,
                title: `Probation confirmed — ${empName}`,
                body: `${empName}${employee.empCode ? ` (${employee.empCode})` : ''} confirmed as a permanent employee by ${confirmedBy} on ${confirmedOn}.`,
                recipients: [...new Set(managementUserIds.map(String))].map(id => ({ user: id })),
                link: '/dashboard/probation',
                relatedModel: 'Probation',
                relatedId: record._id,
                priority: 'normal',
            });
        }

        if (wantsEmployee) {
            await NotificationService.emit({
                type: 'probationConfirmed',
                orgID,
                title: 'Probation Confirmed',
                body: `Congratulations! You have been confirmed as a permanent employee with effect from ${confirmedOn}. Confirmed by ${confirmedBy}.`,
                recipients: [{ user: employee._id, userType: 'Employee' }],
                link: '/dashboard/profile',
                relatedModel: 'Probation',
                relatedId: record._id,
                priority: 'high',
            });
        }

        // ── WhatsApp ──────────────────────────────────────────────────────────
        // Both variants gate on the SAME org toggle (`whatsapp.probationConfirmed`) via
        // gateEvent, so one switch turns the whole feature off rather than leaving the
        // employee-facing template sending on the "unset = enabled" default.
        const mgmtItems = [...orgRecipients, ...managerRecipients]
            .filter(r => r.to && r.whatsappOptIn !== false)
            .filter(r => String(r.userId || '') !== String(employee._id))
            .map(r => ({
                to: r.to,
                employeeID: r.employeeID || null,
                recipientType: r.recipientType,
                ctx: { companyName, recipientName: r.name, empName, empCode: employee.empCode, confirmedBy, confirmedOn },
            }));

        if (mgmtItems.length) {
            await NotificationService.sendWhatsAppBulk({
                orgID, event: 'probationConfirmed', gateEvent: 'probationConfirmed', items: mgmtItems,
            });
        }

        if (wantsEmployee && employee.contactnumber && employee.whatsappOptIn !== false) {
            await NotificationService.sendWhatsAppBulk({
                orgID,
                event: 'probationConfirmedEmployee',
                gateEvent: 'probationConfirmed',
                items: [{
                    to: employee.contactnumber,
                    employeeID: employee._id,
                    recipientType: 'Employee',
                    ctx: { companyName, name: empName, effectiveDate: confirmedOn, confirmedBy },
                }],
            });
        }
    } catch (e) {
        console.error('[probationNotifier] notifyProbationConfirmed error:', e.message);
    }
};

export default notifyProbationConfirmed;
