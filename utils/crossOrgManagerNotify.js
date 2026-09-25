import NotificationService from "./NotificationService.js";

/**
 * Cross-org reporting-manager notifications (Docs/CROSS_ORG_MANAGERS_PENDING.md #9).
 *
 * Every call site used to inline `NotificationService.emit({ type, isCrossOrg,
 * crossOrgSourceOrgID, recipients, data })` — with no `title`, no `body` and no `orgID`.
 * Both are `required: true` on AppNotification, so `create()` threw on every single one and
 * emit()'s own try/catch swallowed it: the feature logged an audit entry and delivered
 * nothing. Centralised here so the payload can only be built one way.
 *
 * Two separate emits, not one with both recipients: the manager and the employee are being
 * told different things and need different links, and a shared body would have to be vague
 * enough to be useless to both.
 */
export const notifyCrossOrgManagerAssigned = async ({
    orgID,
    orgName = "",
    employeeID,
    employeeName = "",
    managerID,
    managerName = "",
    mode = "primary",
    pendingApproval = false,
    relatedId = null,
}) => {
    const where = orgName ? ` (${orgName})` : "";
    const label = mode === "matrix" ? "matrix (dotted-line) manager" : "reporting manager";
    const common = {
        type: "crossOrgManagerAssigned",
        orgID,
        isCrossOrg: true,
        crossOrgSourceOrgID: orgID,
        relatedModel: relatedId ? "CrossOrgApproval" : "Employee",
        relatedId: relatedId || employeeID,
    };

    const emits = [];
    if (managerID) {
        emits.push(NotificationService.emit({
            ...common,
            title: pendingApproval ? "Cross-Company Report — Pending Approval" : "New Cross-Company Report",
            body: pendingApproval
                ? `${employeeName}${where} is proposed to report to you as their ${label}, pending parent-HR approval.`
                : `${employeeName}${where} now reports to you as their ${label}.`,
            recipients: [{ user: managerID, userModel: "Employee" }],
            link: "/dashboard/my-team",
        }));
    }
    if (employeeID) {
        emits.push(NotificationService.emit({
            ...common,
            title: pendingApproval ? "Manager Change — Pending Approval" : "Reporting Manager Updated",
            body: pendingApproval
                ? `${managerName} has been proposed as your ${label}, pending parent-HR approval.`
                : `${managerName} is now your ${label}.`,
            recipients: [{ user: employeeID, userModel: "Employee" }],
            link: "/dashboard/my-organization",
        }));
    }

    // Never let a notification failure break the write that triggered it.
    await Promise.all(emits).catch(() => { });
};

/**
 * Outcome of a parent-HR review on a queued cross-org assignment. Without this the queue was
 * write-only from the requester's point of view: they submitted the assignment, it vanished
 * into an inbox they cannot see, and nothing ever told them it landed or was refused.
 */
export const notifyCrossOrgApprovalReviewed = async ({
    orgID,
    approved,
    employeeID,
    employeeName = "",
    managerID,
    managerName = "",
    mode = "primary",
    requestedBy = null,
    remarks = "",
    approvalID = null,
}) => {
    const label = mode === "matrix" ? "matrix (dotted-line) manager" : "reporting manager";
    const verdict = approved ? "approved" : "rejected";
    const tail = !approved && remarks ? ` Reason: ${remarks}` : "";
    const common = {
        type: "crossOrgManagerAssigned",
        orgID,
        isCrossOrg: true,
        crossOrgSourceOrgID: orgID,
        relatedModel: "CrossOrgApproval",
        relatedId: approvalID,
    };

    const recipients = [];
    if (requestedBy) recipients.push({ user: requestedBy, userModel: "Employee", link: "/dashboard/cross-org-approvals" });
    if (approved) {
        // Only tell the two people the link actually now binds — on a rejection nothing
        // changed for them, so telling them would be noise about a change that never happened.
        if (managerID) recipients.push({ user: managerID, userModel: "Employee", link: "/dashboard/my-team" });
        if (employeeID) recipients.push({ user: employeeID, userModel: "Employee", link: "/dashboard/my-organization" });
    }

    await Promise.all(recipients.map(r => NotificationService.emit({
        ...common,
        title: `Cross-Company Manager ${approved ? "Approved" : "Rejected"}`,
        body: `${managerName} as ${label} for ${employeeName} was ${verdict}.${tail}`,
        recipients: [{ user: r.user, userModel: r.userModel }],
        link: r.link,
    }))).catch(() => { });
};
