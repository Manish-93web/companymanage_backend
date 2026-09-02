/**
 * digestRecipients.js — resolve WHO receives an org's WhatsApp attendance digest, and WHAT
 * slice of it each of them sees.
 *
 * Two shapes of recipient, deliberately kept apart:
 *
 *   ORG-WIDE  (HR / Admin / Owner) — one identical message carrying the org's full lists.
 *   SCOPED    (Reporting Manager)  — one message per manager, carrying ONLY their own team.
 *
 * Cross-company rule: a Reporting Manager may sit in a DIFFERENT organization to the people
 * they manage (group companies, Organization.allowCrossOrgManagers). Managers are therefore
 * resolved OUTWARD from the listed employees via managerTeamScope.resolveEmployeeManagers —
 * never by querying "managers of org X", which would silently drop cross-org managers and
 * leak teammates from other companies into the wrong list.
 */

import { Employee } from "../models/Employee.model.js";
import { HumanResources } from "../models/HR.model.js";
import { resolveEmployeeManagers } from "./managerTeamScope.js";
import { findOwnersForOrg } from "./ownerAssignment.js";
import {
    OWNER_AUDIENCE,
    MANAGER_AUDIENCE,
    getHrCollectionAudienceKeys,
} from "../config/digestAudiences.js";

const fullName = (d) => [d?.firstname, d?.lastname].filter(Boolean).join(" ").trim();

/**
 * Recipients who get the org's FULL lists (HR / Admin / Owner), per the org's chosen roles.
 * Recipients without a usable contactnumber are dropped — WhatsApp has nothing to send to.
 *
 * @param {String|ObjectId} orgID
 * @param {String[]} roles  audience keys chosen by the org
 * @param {Object} recipientsByRole  optional { role: [id,...] } narrowing; empty/absent = everyone
 * @returns {Promise<Array<{to, name, recipientType, employeeID}>>} deduped by phone number
 */
export const resolveOrgWideRecipients = async (orgID, roles = [], recipientsByRole = {}, { requirePhone = true } = {}) => {
    const wanted = new Set(roles || []);
    const out = [];

    // Narrow a role's candidate list to the specifically-chosen ids. Empty/absent selection for a
    // role means everyone in it — so choosing nobody keeps the "all" default rather than silencing.
    const narrow = (role, list, idOf) => {
        const chosen = recipientsByRole?.[role];
        if (Array.isArray(chosen) && chosen.length) {
            const set = new Set(chosen.map(String));
            return list.filter((x) => set.has(String(idOf(x))));
        }
        return list;
    };

    // HR-collection audiences (HR, Admin, ...) — derived from the schema's role enum, so this
    // follows the model instead of a hand-kept list.
    const hrRoles = getHrCollectionAudienceKeys().filter((r) => wanted.has(r));
    if (hrRoles.length) {
        const docs = await HumanResources.find({
            organizationID: orgID,
            role: { $in: hrRoles },
        }).select("firstname lastname contactnumber role").lean();
        for (const role of hrRoles) {
            const ofRole = docs.filter((d) => d.role === role);
            for (const d of narrow(role, ofRole, (d) => d._id)) {
                out.push({
                    to: d.contactnumber,
                    name: fullName(d) || d.role,
                    recipientType: d.role,       // "HR" / "Admin" — real value from the doc
                    employeeID: null,            // HR docs are not Employees; keep the log link null
                    // In-app / push delivery targets a user id, not a phone number. The digest
                    // only reads `to`, but event notifications reuse this resolver for BOTH
                    // channels and would otherwise have to re-query the same documents.
                    userId: d._id,
                    userModel: "HumanResources",
                });
            }
        }
    }

    // Owner — an RBAC grant, not a role enum value. findOwnersForOrg covers both mint paths
    // (Owner form at org-create, "Make this User Owner" on HR create).
    if (wanted.has(OWNER_AUDIENCE)) {
        const owners = await findOwnersForOrg(orgID);
        for (const o of narrow(OWNER_AUDIENCE, owners, (o) => o._id)) {
            out.push({
                to: o.contactnumber,
                name: o.name,
                recipientType: OWNER_AUDIENCE,
                employeeID: o.userModel === "Employee" ? o._id : null,
                userId: o._id,
                userModel: o.userModel || "HumanResources",
            });
        }
    }

    // Dedup: one person may hold several audiences (e.g. an HR who is also Owner) and must not
    // be messaged — or billed — twice.
    //
    // `requirePhone` is the digest's behaviour (WhatsApp-only: no number, nothing to send) and
    // stays the default. Callers that ALSO deliver in-app pass false, because a recipient with
    // no phone still has an inbox — dropping them here would silently deny them the in-app copy.
    // Dedup then keys on the phone when there is one and on the user id when there is not, so a
    // phoneless HR is kept exactly once and never collapses into another phoneless HR.
    const seen = new Set();
    return out.filter((r) => {
        const phoneKey = r.to ? String(r.to).replace(/\D/g, "") : "";
        if (requirePhone && !phoneKey) return false;
        const key = phoneKey || (r.userId ? `id:${r.userId}` : "");
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
    });
};

/**
 * Managers of the given employees, each mapped to the subset of those employees they manage.
 * Managers with nothing to report are omitted (no empty digests).
 *
 * BOTH primary (reportingManagerIDs / Team.manager|teamLead) and matrix (matrixManagerIDs)
 * managers are included, and each is tagged with a `relationLabel` so the message can say which
 * hat they wear. A manager who is primary for even one of their listed employees is labelled the
 * "Reporting Manager" (approval authority wins); a manager who is only ever matrix here is the
 * "Matrix Manager".
 *
 * @param {Array<{_id, firstname, lastname}>} employees  every employee in this shift batch
 * @param {Boolean} enabled  false → skip the manager graph entirely
 * @returns {Promise<Array<{to, name, recipientType, relationLabel, employeeID, employeeIDs:Set<string>}>>}
 */
export const resolveManagerRecipients = async (employees = [], enabled = true) => {
    if (!enabled || !employees.length) return [];

    // employee → their managers, then invert into manager → their employees.
    const teamByManager = new Map(); // managerID → Set<employeeID>
    const isPrimary = new Map();     // managerID → bool (primary for at least one listed employee)
    await Promise.all(
        employees.map(async (emp) => {
            const { primaryIds, matrixIds } = await resolveEmployeeManagers(emp);
            const add = (mgrId, primary) => {
                if (!teamByManager.has(mgrId)) teamByManager.set(mgrId, new Set());
                teamByManager.get(mgrId).add(emp._id.toString());
                if (primary) isPrimary.set(mgrId, true);
                else if (!isPrimary.has(mgrId)) isPrimary.set(mgrId, false); // don't downgrade a primary
            };
            for (const mgrId of primaryIds) add(mgrId, true);
            for (const mgrId of matrixIds) add(mgrId, false);
        })
    );
    if (!teamByManager.size) return [];

    // No organizationID filter here — a manager legitimately lives in another company.
    const managers = await Employee.find({
        _id: { $in: [...teamByManager.keys()] },
        status: "Active",
        whatsappOptIn: { $ne: false },
    }).select("firstname lastname contactnumber").lean();

    return managers
        .filter((m) => m.contactnumber)
        .map((m) => ({
            to: m.contactnumber,
            name: fullName(m) || "Manager",
            recipientType: MANAGER_AUDIENCE,
            relationLabel: isPrimary.get(m._id.toString()) ? "Reporting Manager" : "Matrix Manager",
            employeeID: m._id,
            employeeIDs: teamByManager.get(m._id.toString()) || new Set(),
        }));
};
