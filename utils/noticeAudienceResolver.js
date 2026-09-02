/**
 * noticeAudienceResolver.js — who a notice reaches, in BOTH directions.
 *
 * A notice audience has to be answered two ways that must never disagree:
 *
 *   PUSH  (notice → employees)  `resolveNoticeRecipients(notice)`
 *         Used at publish time to fan out in-app / push / WhatsApp.
 *
 *   PULL  (employee → notices)  `buildNoticeVisibilityClauses(ctx)`
 *         Used by GET /notice/all to decide what an employee may read.
 *
 * They are INVERSES of one another, not the same query, so they cannot literally share
 * one function — but they can share one FILE, and they must be edited together. Phase 1
 * of this build shipped two bugs (#1 and #4) whose sole cause was the same behaviour
 * living in two places, one of which was later fixed and the other forgotten. If you add
 * an audience type, add it to BOTH functions below and to NOTICE_AUDIENCES in
 * config/enums.js. A mismatch is silent and nasty: employees get a push for a notice they
 * then cannot open, or a notice they can read that never notified them.
 *
 * ── Org scoping, and why the two directions look asymmetric ──────────────────
 * PULL adds the employee's ANCESTOR orgs for the 'Organization' audience, so a broadcast
 * from a parent company reaches its children. PUSH therefore expands the notice's org to
 * its DESCENDANTS. Those are the same rule read from opposite ends, not a discrepancy.
 *
 * Department / Designation / Team / Employee audiences are matched on the target id ALONE,
 * with no org filter, in both directions — deliberately. Masters frequently live on a GROUP
 * organization while the employees carrying them sit on child orgs (see
 * project_group_org_shared_masters), so an org filter here would drop exactly the people
 * the notice was aimed at. The org boundary is enforced where it belongs: at CREATE time,
 * where every target is validated against the notice's own org tree.
 */

import { Employee } from "../models/Employee.model.js";
import { Team } from "../models/Team.model.js";
import { fetchDescendantOrganizationIds, fetchAncestorOrganizationIds } from "./hierarchy.js";

// Employees in these states are skipped by the fan-out. A relieved or blocked employee
// cannot log in, so an in-app notification would be unreadable and a push/WhatsApp to
// them is worse than useless. The PULL side needs no matching filter — those accounts
// never reach a request in the first place.
const DELIVERABLE_STATUSES = ["Active"];

const idStr = (v) => (v?._id || v)?.toString();

/**
 * PUSH direction — resolve a notice to the Employee _ids that should receive it.
 *
 * @param {Object} notice - a Notice document or lean object
 * @returns {Promise<Array<ObjectId>>} deduped Employee _ids (empty when nothing matches)
 */
export const resolveNoticeRecipients = async (notice) => {
    if (!notice?.audience) return [];

    const baseFilter = { status: { $in: DELIVERABLE_STATUSES } };
    let match = null;

    switch (notice.audience) {
        case "Organization": {
            const orgID = idStr(notice.organizationID);
            if (!orgID) return [];
            // Inverse of the PULL side's ancestor walk: a notice posted on a parent org
            // reaches every employee in that org AND in every org beneath it.
            const descendants = await fetchDescendantOrganizationIds(orgID);
            match = { organizationID: { $in: [orgID, ...descendants] } };
            break;
        }

        case "Department-Specific": {
            const ids = collectTargets(notice, "departments", "department");
            if (!ids.length) return [];
            match = { department: { $in: ids } };
            break;
        }

        case "Designation-Specific": {
            const ids = collectTargets(notice, "designations");
            if (!ids.length) return [];
            match = { designation: { $in: ids } };
            break;
        }

        case "Employee-Specific": {
            const ids = collectTargets(notice, "employees", "employee");
            if (!ids.length) return [];
            match = { _id: { $in: ids } };
            break;
        }

        case "Team-Specific": {
            const ids = collectTargets(notice, "teams");
            if (!ids.length) return [];
            // A team's audience is its MEMBERS plus whoever runs it — a manager who is
            // not also listed as a member still needs to hear their own team's notice.
            const teams = await Team.find({ _id: { $in: ids } })
                .select("members manager teamLead").lean();
            const memberIDs = [...new Set(teams.flatMap(t => [
                ...(t.members || []),
                ...(t.manager ? [t.manager] : []),
                ...(t.teamLead ? [t.teamLead] : []),
            ]).map(idStr).filter(Boolean))];
            if (!memberIDs.length) return [];
            match = { _id: { $in: memberIDs } };
            break;
        }

        default:
            // An audience value the schema allows but this function has not learnt yet.
            // Returning [] is the safe direction (nothing delivered) but it is a bug —
            // say so loudly rather than letting a notice silently reach no one.
            console.error(`[noticeAudienceResolver] unhandled audience "${notice.audience}" — no recipients resolved`);
            return [];
    }

    const employees = await Employee.find({ ...baseFilter, ...match }).select("_id").lean();
    return employees.map(e => e._id);
};

/**
 * PULL direction — the `$or` clauses that decide which notices ONE employee may read.
 *
 * Returned as clauses (not a finished query) so the caller can combine them with its own
 * status / expiry filters. Order mirrors resolveNoticeRecipients above so the two read
 * as one list.
 *
 * @param {Object} ctx
 * @param {ObjectId|string} ctx.employeeID
 * @param {ObjectId|string} [ctx.department]
 * @param {ObjectId|string} [ctx.designation]
 * @param {ObjectId|string} [ctx.organizationID]
 * @param {Array<ObjectId>} [ctx.teamIDs]
 * @returns {Promise<Array<Object>>} clauses for `query.$or`
 */
export const buildNoticeVisibilityClauses = async ({
    employeeID, department, designation, organizationID, teamIDs = [],
}) => {
    const clauses = [];

    if (organizationID) {
        // Inverse of the PUSH side's descendant expansion — see the header note.
        const ancestors = await fetchAncestorOrganizationIds(organizationID);
        clauses.push({
            audience: "Organization",
            organizationID: { $in: [organizationID, ...ancestors] },
        });
    }

    if (department) {
        clauses.push({
            audience: "Department-Specific",
            $or: [{ departments: department }, { department }],
        });
    }

    if (designation) {
        clauses.push({ audience: "Designation-Specific", designations: designation });
    }

    if (employeeID) {
        clauses.push({
            audience: "Employee-Specific",
            $or: [{ employees: employeeID }, { employee: employeeID }],
        });
    }

    if (teamIDs.length) {
        clauses.push({ audience: "Team-Specific", teams: { $in: teamIDs } });
    }

    return clauses;
};

/**
 * Every team an employee belongs to or runs — the `teamIDs` input above. Kept here rather
 * than in the controller because it is half of the Team-Specific audience definition, and
 * the PUSH side's team expansion has to stay in step with it.
 */
export const resolveEmployeeTeamIDs = async (employeeID) => {
    if (!employeeID) return [];
    const teams = await Team.find({
        $or: [{ manager: employeeID }, { teamLead: employeeID }, { members: employeeID }],
    }).select("_id").lean();
    return teams.map(t => t._id);
};

/**
 * Read a notice's targets from the array field, falling back to the legacy singular field.
 * Rows created before the multi-target arrays existed carry only `department` / `employee`,
 * and they must keep resolving — the PULL side has always honoured them.
 */
function collectTargets(notice, arrayField, legacyField) {
    const fromArray = (notice[arrayField] || []).map(idStr).filter(Boolean);
    if (fromArray.length) return fromArray;
    const legacy = legacyField ? idStr(notice[legacyField]) : null;
    return legacy ? [legacy] : [];
}
