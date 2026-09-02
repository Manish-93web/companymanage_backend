/**
 * digestAudiences.js — the audience keys an org can pick for the WhatsApp attendance digest.
 *
 * Deliberately DERIVED, never hand-listed: the HR-collection role values come straight from
 * the `role` enum on the HumanResources schema, so if that enum ever changes this list follows
 * instead of silently drifting. "Owner" is appended separately because it is NOT a role enum
 * value — it is an RBAC grant (a PermissionAssignment pointing at the seeded global Owner Role),
 * minted either by the Owner form at org-create or the "Make this User Owner" checkbox on HR
 * create. See utils/ownerAssignment.js.
 *
 * "Manager" resolves through the reporting graph rather than the HR collection — a Reporting
 * Manager is an Employee, and may sit in a DIFFERENT company to the people they manage
 * (cross-org / group-company). See utils/digestRecipients.js.
 */

import { HumanResources } from "../models/HR.model.js";

// Audience keys that resolve to HumanResources docs of that `role`, scoped to the org.
// Employee is excluded — the digest is a management report, not a broadcast to everyone.
const HR_ROLE_EXCLUDE = new Set(["Employee"]);

/** The RBAC-derived audience — has no `role` enum value anywhere. */
export const OWNER_AUDIENCE = "Owner";

/**
 * @returns {string[]} e.g. ["HR", "Admin", "Manager", "Owner"] — order follows the schema enum.
 */
export const getDigestAudienceKeys = () => {
    const roleEnum = HumanResources.schema.path("role")?.enumValues || [];
    const keys = roleEnum.filter((r) => !HR_ROLE_EXCLUDE.has(r));
    return [...keys, OWNER_AUDIENCE];
};

/**
 * Audience keys that are resolved by querying HumanResources({organizationID, role}).
 * "Manager" is excluded even though it IS an HR role value: for this feature a Reporting
 * Manager must be resolved from the reporting graph (so cross-org managers and their scoped
 * team lists are correct), not from HR docs that merely carry the "Manager" label.
 */
export const MANAGER_AUDIENCE = "Manager";

export const getHrCollectionAudienceKeys = () =>
    getDigestAudienceKeys().filter((k) => k !== OWNER_AUDIENCE && k !== MANAGER_AUDIENCE);

/** Validate/normalise a roles array coming from the config API. Unknown keys are dropped. */
export const sanitizeAudienceRoles = (roles = []) => {
    const valid = new Set(getDigestAudienceKeys());
    return [...new Set((roles || []).filter((r) => valid.has(r)))];
};

// ─────────────────────────────────────────────────────────────────────────────
//  PER-EVENT AUDIENCES (probation confirmation, regularization reminders, …)
//
//  The digest is a management REPORT, so "Employee" is deliberately excluded from
//  its audience list above. Event notifications are different: the subject of the
//  event is usually the person who most needs to hear about it — a probation
//  confirmation is news for the confirmed employee first and the Owner second.
//
//  "Employee" here never means "broadcast to everyone". It means THE employee the
//  event is about, and the caller supplies that person; the org-wide resolver in
//  digestRecipients.js has no way to know who it is and does not try.
// ─────────────────────────────────────────────────────────────────────────────

export const EMPLOYEE_AUDIENCE = "Employee";

/** Audience keys selectable for an event notification. Employee first — it is the common case. */
export const getEventAudienceKeys = ({ includeEmployee = true } = {}) =>
    includeEmployee ? [EMPLOYEE_AUDIENCE, ...getDigestAudienceKeys()] : getDigestAudienceKeys();

/** Same contract as sanitizeAudienceRoles, but for the wider event audience list. */
export const sanitizeEventAudienceRoles = (roles = [], { includeEmployee = true } = {}) => {
    const valid = new Set(getEventAudienceKeys({ includeEmployee }));
    return [...new Set((roles || []).filter((r) => valid.has(r)))];
};
