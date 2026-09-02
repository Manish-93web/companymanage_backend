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

// Back-compat alias for any consumer not yet made org-aware. Kept equal to the manager-inclusive
// set (the historical hardcoded behaviour) so nothing silently under-counts. Prefer
// getOnLeaveStatuses(config) in new/updated code.
export const ON_LEAVE_STATUSES = ON_LEAVE_STATUSES_MANAGER;
