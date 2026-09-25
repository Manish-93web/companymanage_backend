// Single source of truth for which Leave.status values mean the employee is effectively
// ON LEAVE — used for BOTH attendance display (calendar / scheduler / heatmap / reports)
// AND salary deduction / leave-balance "taken".
//
// The Leave workflow has intermediate sign-off states. WHEN a day starts counting as "L"
// (Leave) instead of "A" (Absent/Present) is now an org-level policy, configured on the
// org's WorkingHours document via `leaveApprovalMode`:
//
//   'FinalApproval'   (default) → only a fully "Approved" leave counts. "Manager Approved"
//                                 is intermediate: the day stays A and is NOT deducted in
//                                 salary until HR/Admin give the final "Approved".
//   'ManagerApproval'           → "Manager Approved" onward already counts as on-leave
//                                 (calendar L + salary deduction). Final "Approved" is
//                                 optional oversight.
//
// Always derive the status set from the org's config via getOnLeaveStatuses(config). Consumers
// that operate per-organization should fetch the org's WorkingHours config (WorkingHours.getActiveConfig)
// and pass it in.
//
// ── Which org, for a DEPUTED employee (docs/DEPUTATION.md §3) ────────────────────────────
// `leaveApprovalMode` is a leave-policy rule, so it follows the deputation's `leavePolicyOwner`
// axis — resolved as `leavePolicyOrgID` by utils/assignmentResolver.js — NOT the employee's home
// org and NOT the org stamped on the Leave document (`Leave.organizationID` is always the home
// org and never changes, so keying off it silently applies the wrong company's policy). For an
// undeputed employee `leavePolicyOrgID` IS the home org, so this is behaviour-neutral for them.
//
// Consumers that have employees in hand must therefore use the EMPLOYEE-keyed helpers below
// (`buildOnLeaveStatusResolverForEmployees` / `getOnLeaveStatusesForEmployee`). The org-keyed
// `buildOnLeaveStatusResolver` remains for the aggregation/`$match` paths that genuinely have
// no employee context, and is correct for every undeputed employee.

// Only the terminal "Approved" state counts (two-step workflow — the default).
// NOTE: in a 3-level flow, "HR Approved" is still awaiting Admin final and does NOT count here.
export const ON_LEAVE_STATUSES_FINAL = ["Approved"];

// Any approval level counts as on-leave.
export const ON_LEAVE_STATUSES_MANAGER = ["Manager Approved", "HR Approved", "Approved"];

/**
 * Return the Leave.status values that count as "on leave" for a given org, based on its
 * WorkingHours `leaveApprovalMode`. Falls back to the safe default ('FinalApproval') when
 * no config is available.
 * @param {{leaveApprovalMode?: string}|null|undefined} workingHoursConfig
 * @returns {string[]}
 */
export function getOnLeaveStatuses(workingHoursConfig) {
    return workingHoursConfig?.leaveApprovalMode === "ManagerApproval"
        ? ON_LEAVE_STATUSES_MANAGER
        : ON_LEAVE_STATUSES_FINAL;
}

/**
 * Build a HIERARCHY-AWARE, per-org resolver for batch/multi-org consumers whose leaves span
 * several organizations (e.g. an admin scheduler across a group tree, or a cross-org manager's
 * team). For each org it resolves the EFFECTIVE WorkingHours config via
 * `WorkingHours.getActiveConfig` — which returns the org's own active config, else walks up the
 * parent/group-company chain (ancestor fallback) — so a child org that inherits its policy from
 * the group company gets the group's `leaveApprovalMode`, not the hardcoded default.
 *
 * IMPORTANT (cross-company / group-company rule): callers must pass the EMPLOYEE's org (the
 * subject of the leave / the org the attendance is computed against), NEVER the approver's org.
 * A cross-org or group-level reporting manager approving a leave must not change which policy
 * applies — the policy follows the employee's legal entity, mirroring Darwinbox/greytHR/Keka/
 * SuccessFactors multi-entity behaviour.
 *
 * getActiveConfig is memory-cached (15 min) so calling it per unique org is cheap.
 * @param {Array<string|import('mongoose').Types.ObjectId>} orgIDs
 * @returns {Promise<(orgID: string|import('mongoose').Types.ObjectId|null|undefined) => string[]>}
 */
export async function buildOnLeaveStatusResolver(orgIDs) {
    // Lazy import avoids any load-order/circular concerns and keeps the pure exports above
    // usable without pulling in the model layer.
    const { WorkingHours } = await import("../models/WorkingHours.model.js");
    const statusesByOrg = new Map();
    const uniqueOrgIDs = [...new Set((orgIDs || []).map(o => (o != null ? o.toString() : null)).filter(Boolean))];
    await Promise.all(uniqueOrgIDs.map(async (orgIDStr) => {
        const config = await WorkingHours.getActiveConfig(orgIDStr);
        statusesByOrg.set(orgIDStr, getOnLeaveStatuses(config));
    }));
    // Unknown/undefined org → safe default set (FinalApproval).
    return (orgID) => statusesByOrg.get(orgID != null ? orgID.toString() : "") || getOnLeaveStatuses(null);
}

/**
 * EMPLOYEE-keyed resolver — the deputation-correct form of `buildOnLeaveStatusResolver`, and the
 * one to reach for whenever the caller has employees rather than bare org ids.
 *
 * Resolves each employee's `leavePolicyOrgID` (docs/DEPUTATION.md §3 — the `leavePolicyOwner`
 * axis) in ONE bulk deputation query, then that org's effective `leaveApprovalMode`. An
 * undeputed employee resolves to their own org, so this returns exactly what the org-keyed
 * resolver did for them — the only rows whose answer changes are deputed ones whose policy org
 * is a different company from the one stamped on their Leave documents.
 *
 * @param {Array<Object|string|import('mongoose').Types.ObjectId>} employees
 *        Employee documents (preferred — must carry `organizationID`) or ids.
 * @param {Date} date  The day the policy is resolved AT; deputations are effective-dated, so a
 *                     report over a past month should pass a day inside it, not `new Date()`.
 * @returns {Promise<(employeeID: string|import('mongoose').Types.ObjectId|null|undefined) => string[]>}
 */
export async function buildOnLeaveStatusResolverForEmployees(employees, date = new Date()) {
    const { resolveAssignmentsBulk } = await import("./assignmentResolver.js");
    const list = (employees || []).filter(Boolean);
    if (list.length === 0) return () => getOnLeaveStatuses(null);

    const assignments = await resolveAssignmentsBulk(list, date);
    const policyOrgByEmployee = new Map();
    for (const [empID, resolved] of assignments) {
        if (resolved?.leavePolicyOrgID) policyOrgByEmployee.set(empID, resolved.leavePolicyOrgID.toString());
    }

    // One WorkingHours resolution per DISTINCT policy org, not per employee.
    const byOrg = await buildOnLeaveStatusResolver([...new Set(policyOrgByEmployee.values())]);
    return (employeeID) => {
        const orgID = policyOrgByEmployee.get(employeeID != null ? employeeID.toString() : "");
        // Unknown employee (not in the resolved set) → safe default, same as the org-keyed form.
        return orgID ? byOrg(orgID) : getOnLeaveStatuses(null);
    };
}

/**
 * Single-employee form of the above — for the balance / salary paths that already work one
 * employee at a time. NEVER call this inside a loop over employees (docs/DEPUTATION.md §5.3);
 * use `buildOnLeaveStatusResolverForEmployees` there.
 *
 * @param {Object|string|import('mongoose').Types.ObjectId} employeeOrID
 * @param {Date} date
 * @returns {Promise<string[]>}
 */
export async function getOnLeaveStatusesForEmployee(employeeOrID, date = new Date()) {
    if (!employeeOrID) return getOnLeaveStatuses(null);
    const [{ resolveAssignment }, { WorkingHours }] = await Promise.all([
        import("./assignmentResolver.js"),
        import("../models/WorkingHours.model.js"),
    ]);
    const resolved = await resolveAssignment(employeeOrID, date);
    if (!resolved?.leavePolicyOrgID) return getOnLeaveStatuses(null);
    return getOnLeaveStatuses(await WorkingHours.getActiveConfig(resolved.leavePolicyOrgID.toString()));
}

/**
 * Build a per-org-correct Leave `status` match fragment for AGGREGATION `$match` stages (where
 * per-document resolution isn't possible). Groups the involved orgs by their resolved status set
 * and returns an `$or` of `{ <orgField>: { $in: [...] }, status: { $in: [...] } }` branches, so
 * orgs in ManagerApproval and FinalApproval mode are matched with their own set in one query.
 * Hierarchy-aware (child orgs inherit the group's mode).
 * @param {Array<string|import('mongoose').Types.ObjectId>} orgIDs
 * @param {string} orgFieldPath  field on the Leave doc holding its org (default "organizationID")
 * @returns {Promise<object>} a match fragment to spread into an aggregation `$match`
 */
export async function buildLeaveStatusMatch(orgIDs, orgFieldPath = "organizationID") {
    const mongoose = (await import("mongoose")).default;
    const resolve = await buildOnLeaveStatusResolver(orgIDs);
    const bySet = new Map(); // setSignature → { statuses, orgs: ObjectId[] }
    for (const oid of new Set((orgIDs || []).map(o => (o != null ? o.toString() : null)).filter(Boolean))) {
        const statuses = resolve(oid);
        const key = [...statuses].sort().join("|");
        if (!bySet.has(key)) bySet.set(key, { statuses, orgs: [] });
        bySet.get(key).orgs.push(new mongoose.Types.ObjectId(oid));
    }
    const branches = [...bySet.values()].map(({ statuses, orgs }) => ({
        [orgFieldPath]: { $in: orgs },
        status: { $in: statuses },
    }));
    if (branches.length === 0) return { status: { $in: getOnLeaveStatuses(null) } };
    if (branches.length === 1) return branches[0];
    return { $or: branches };
}

/**
 * EMPLOYEE-keyed counterpart of `buildLeaveStatusMatch`, for `find`/`$match` stages over a known
 * set of employees (a manager's team, an org's roster). Groups the employees by their resolved
 * status set and returns a fragment safe to spread alongside the caller's own `employee` filter.
 *
 * When every employee resolves to the same set — the overwhelmingly common case — the fragment is
 * just `{ status: { $in: [...] } }` and touches no other field. Only a genuinely mixed set (e.g. a
 * cross-org team, or a deputed member whose leave-policy org runs a different mode) produces an
 * `$or` over employee ids.
 *
 * @param {Array<Object|string|import('mongoose').Types.ObjectId>} employees
 * @param {Date} date  the day the deputation/policy is resolved at
 * @param {string} employeeFieldPath  field on the Leave doc holding the employee (default "employee")
 * @returns {Promise<object>}
 */
export async function buildLeaveStatusMatchForEmployees(employees, date = new Date(), employeeFieldPath = "employee") {
    const mongoose = (await import("mongoose")).default;
    const list = (employees || []).filter(Boolean);
    if (list.length === 0) return { status: { $in: getOnLeaveStatuses(null) } };

    const resolve = await buildOnLeaveStatusResolverForEmployees(list, date);
    const bySet = new Map(); // setSignature → { statuses, ids: ObjectId[] }
    for (const e of list) {
        const id = (e?._id || e)?.toString();
        if (!id) continue;
        const statuses = resolve(id);
        const key = [...statuses].sort().join("|");
        if (!bySet.has(key)) bySet.set(key, { statuses, ids: [] });
        bySet.get(key).ids.push(new mongoose.Types.ObjectId(id));
    }

    const branches = [...bySet.values()];
    if (branches.length === 0) return { status: { $in: getOnLeaveStatuses(null) } };
    if (branches.length === 1) return { status: { $in: branches[0].statuses } };
    return {
        $or: branches.map(({ statuses, ids }) => ({
            [employeeFieldPath]: { $in: ids },
            status: { $in: statuses },
        })),
    };
}

// Back-compat alias for any consumer not yet made org-aware. Kept equal to the manager-inclusive
// set (the historical hardcoded behaviour) so nothing silently under-counts. Prefer
// getOnLeaveStatuses(config) in new/updated code.
export const ON_LEAVE_STATUSES = ON_LEAVE_STATUSES_MANAGER;
