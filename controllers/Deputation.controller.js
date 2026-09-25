// ─────────────────────────────────────────────────────────────────────────────
//  Deputation controller  —  Phase 1: rebuilt on the `Deputation` collection
// ─────────────────────────────────────────────────────────────────────────────
//  Spec: docs/DEPUTATION.md. §4.1 is the model, §5 the resolver, §10 the RBAC
//  contract, §12 the defect log this file's history lives in.
//
//  WHAT CHANGED IN PHASE 1, AND WHAT DELIBERATELY DID NOT
//
//  Changed: the store. Deputations are documents in their own collection instead of a
//  push-ordered array inside `Employee`, so "who is deputed INTO org B" is an index
//  lookup rather than a full collection scan, and the record has somewhere to put an
//  approval trail, extension history and letter links.
//
//  NOT changed: the HTTP contract. `DigitalBrandAI.Hrms.Frontend` is the LIVE copy and still
//  posts `toOrganizationID` / `salaryOrganizationID` and reads them back. Those two
//  fields are translated to and from the ownership matrix at this boundary — see
//  `toOwnership` / `toLegacySalaryOrg` below — so Phase 1 is a storage change the UI
//  cannot observe. Phase 4 replaces the UI and this shim goes with it.
//
//  Resolution does NOT live here. Org-deciding logic belongs in
//  `utils/assignmentResolver.js` (§5) — do not add any to this file.
// ─────────────────────────────────────────────────────────────────────────────
import mongoose from "mongoose";
import { Employee } from "../models/Employee.model.js";
import { Organization } from "../models/Organization.model.js";
import { Department } from "../models/Department.model.js";
import { Designation } from "../models/Designation.model.js";
import { Shift } from "../models/Shift.model.js";
import { SalarySet } from "../models/SalarySet.model.js";
import { Deputation } from "../models/Deputation.model.js";
import { EmployeeMovement } from "../models/EmployeeMovement.model.js";
import { fetchAncestorOrganizationIds, resolveInheritedOrgFlag } from "../utils/hierarchy.js";
import { guardOrgScope, resolveScopedOrgIds } from "../utils/orgScopeGuard.js";
import { logAction } from "../utils/logger.js";
import { DEPUTATION_RESOLVING_STATUSES, DEPUTATION_OWNER_AXES, DEPUTATION_LEAVE_APPROVAL_OWNERS, DEPUTATION_RECHARGE_MODES } from "../config/enums.js";
import {
    notifyDeputationSubmitted,
    notifyDeputationReleased,
    notifyDeputationActivated,
    notifyDeputationRejected,
    notifyDeputationRepatriated,
} from "../utils/deputationNotifier.js";

// ── Helpers ─────────────────────────────────────────────────────────────────
const ms = (d) => new Date(d).getTime();
const orgIdOf = (v) => (v?._id || v)?.toString() || null;

/**
 * Do the closed intervals [aStart, aEnd] and [bStart, bEnd] intersect?
 * A null end date means open-ended, i.e. +Infinity.
 */
const windowsOverlap = (aStart, aEnd, bStart, bEnd) =>
    ms(aStart) <= (bEnd ? ms(bEnd) : Infinity) && (aEnd ? ms(aEnd) : Infinity) >= ms(bStart);

/** One day before `date`, used to truncate a superseded deputation without leaving an overlap. */
const dayBefore = (date) => new Date(ms(date) - 24 * 60 * 60 * 1000);

/** `YYYY-MM-DD` → UTC midnight, matching how every deputation date is stored (§12.7). */
const toUTCDate = (v) => {
    if (!v) return null;
    if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) return new Date(`${v}T00:00:00.000Z`);
    const d = new Date(v);
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0));
};

// ── Legacy field ⇄ ownership matrix translation (the live-UI shim) ───────────

/**
 * `salaryOrganizationID` (what the UI sends) → the payroll axis of the ownership
 * matrix (what the model stores). The mapping is the one the migration uses, so a
 * record created through the API and a record migrated from the array are identical:
 *
 *   null / == host  → 'host'    (null always meant "the host pays" — §11)
 *   == home         → 'home'
 *   anything else   → 'other' + payrollOrganizationID  (§3.1 — the live case)
 */
export const toOwnership = ({ salaryOrganizationID, hostOrganizationID, homeOrganizationID }) => {
    const sal = orgIdOf(salaryOrganizationID);
    const host = orgIdOf(hostOrganizationID);
    const home = orgIdOf(homeOrganizationID);
    if (!sal || sal === host) return { payrollOwner: "host", payrollOrganizationID: null };
    if (sal === home) return { payrollOwner: "home", payrollOrganizationID: null };
    return { payrollOwner: "other", payrollOrganizationID: sal };
};

/** The inverse, for responses the live UI still reads. */
const toLegacySalaryOrg = (dep) => {
    if (dep.payrollOwner === "other") return dep.payrollOrganizationID || null;
    if (dep.payrollOwner === "home") return dep.homeOrganizationID || null;
    return null; // 'host' — the UI's "unset, so the working org pays"
};

/** A `Deputation` document in the shape the live frontend expects of an array element. */
const toLegacyShape = (dep) => ({
    _id: dep._id,
    toOrganizationID: dep.hostOrganizationID,
    salaryOrganizationID: toLegacySalaryOrg(dep),
    startDate: dep.startDate,
    endDate: dep.endDate,
    reason: dep.reason,
    status: dep.status,
    createdBy: dep.createdBy,
    createdAt: dep.createdAt,
    // New fields, additive — the pre-Phase-4 UI ignores them, Phase 4 reads/writes them.
    payrollOwner: dep.payrollOwner,
    payrollOrganizationID: dep.payrollOrganizationID,
    homeOrganizationID: dep.homeOrganizationID,
    isInternal: orgIdOf(dep.hostOrganizationID) === orgIdOf(dep.homeOrganizationID),
    leaveApprovalOwner: dep.leaveApprovalOwner,
    leavePolicyOwner: dep.leavePolicyOwner,
    attendanceOwner: dep.attendanceOwner,
    appraisalOwner: dep.appraisalOwner,
    hostManagerIDs: dep.hostManagerIDs,
    hostDepartmentID: dep.hostDepartmentID,
    hostDesignationID: dep.hostDesignationID,
    hostShiftID: dep.hostShiftID,
    extensionHistory: dep.extensionHistory,
    // §8 — cost & recharge, field-level DEPUTATION_COST_MANAGE-gated on write (never on
    // read: hiding these from the payload would just break the UI's read-only rendering
    // for someone who lacks the permission, since PermissionGate already handles that).
    deputationAllowance: dep.deputationAllowance,
    allowanceComponentID: dep.allowanceComponentID,
    costCenter: dep.costCenter,
    rechargeMode: dep.rechargeMode,
    rechargeMarginPct: dep.rechargeMarginPct,
    rechargeFixedAmount: dep.rechargeFixedAmount,
});

/**
 * Ownership axes + host-side assignment fields (§3, §4.1) — validated and normalised from
 * the request body. Shared by add/update/bulk so the write paths cannot validate
 * differently. Returns only the keys actually present in `body`, so a caller
 * (`HandleUpdateDeputation`) can spread the result without clobbering a field the request
 * didn't touch.
 *
 * Before this, none of these fields were ever accepted from a request at all — every
 * deputation ran on schema defaults only, because the ownership-preset UI that would set
 * them didn't exist yet (docs/DEPUTATION.md §0, item 7).
 *
 * @param {object} body
 * @param {string|null} [hostOrgID] the deputation's (post-write) host org — when given,
 *   hostDepartmentID/hostDesignationID/hostShiftID are required to belong to that org or one
 *   of its ancestors (masters commonly live on a group/parent org — same rule
 *   HandleTransferEmployee already enforces for targetDepartmentID/targetDesignationID on a
 *   permanent move, Admin.controller.js). Omitted on a call site that isn't touching the host
 *   org this request (e.g. HandleUpdateDeputation without a host-org change) — the check is
 *   then skipped rather than silently passed.
 */
const extractOwnershipFields = async (body, hostOrgID = null) => {
    const out = {};
    const errors = [];

    for (const field of ["leavePolicyOwner", "attendanceOwner", "appraisalOwner"]) {
        if (body[field] === undefined) continue;
        if (!DEPUTATION_OWNER_AXES.includes(body[field])) {
            errors.push(`${field} must be one of: ${DEPUTATION_OWNER_AXES.join(", ")}.`);
        } else {
            out[field] = body[field];
        }
    }

    if (body.leaveApprovalOwner !== undefined) {
        if (!DEPUTATION_LEAVE_APPROVAL_OWNERS.includes(body.leaveApprovalOwner)) {
            errors.push(`leaveApprovalOwner must be one of: ${DEPUTATION_LEAVE_APPROVAL_OWNERS.join(", ")}.`);
        } else {
            out.leaveApprovalOwner = body.leaveApprovalOwner;
        }
    }

    if (body.hostManagerIDs !== undefined) {
        const ids = (Array.isArray(body.hostManagerIDs) ? body.hostManagerIDs : []).filter(Boolean);
        const validIds = ids.filter((id) => mongoose.Types.ObjectId.isValid(id));
        if (validIds.length !== ids.length) {
            errors.push("hostManagerIDs contains an invalid employee id.");
        } else if (validIds.length) {
            const found = await Employee.countDocuments({ _id: { $in: validIds } });
            if (found !== validIds.length) errors.push("One or more hostManagerIDs were not found.");
        }
        out.hostManagerIDs = validIds;
    }

    const orgScopedFields = ["hostDepartmentID", "hostDesignationID", "hostShiftID"].filter((f) => body[f] !== undefined && body[f]);
    const ancestorOrgIds = hostOrgID && orgScopedFields.length ? await fetchAncestorOrganizationIds(hostOrgID) : [];
    const allowedOrgIds = hostOrgID ? new Set([String(hostOrgID), ...ancestorOrgIds.map(String)]) : null;

    for (const [field, Model, label] of [
        ["hostDepartmentID", Department, "hostDepartmentID"],
        ["hostDesignationID", Designation, "hostDesignationID"],
        ["hostShiftID", Shift, "hostShiftID"],
    ]) {
        if (body[field] === undefined) continue;
        const val = body[field] || null;
        if (!val) { out[field] = null; continue; }
        if (!mongoose.Types.ObjectId.isValid(val)) { errors.push(`Invalid ${label}.`); continue; }
        const doc = await Model.findById(val).select("organizationID").lean();
        if (!doc) { errors.push(`${label} not found.`); continue; }
        if (allowedOrgIds && doc.organizationID && !allowedOrgIds.has(String(doc.organizationID))) {
            errors.push(`${label} does not belong to the host organization or its parent organizations.`);
            continue;
        }
        out[field] = val;
    }

    return { fields: out, errors };
};

/**
 * Does the caller hold DEPUTATION_COST_MANAGE? §10.1 splits it from DEPUTATION_MANAGE
 * specifically so Accounts can own the cost/recharge fields without being able to move
 * people — and, symmetrically, so a plain DEPUTATION_MANAGE holder cannot silently set them.
 *
 * A legacy-role caller (Admin, HR-HR, HR-Admin, HR-Manager) never gets `req.userPermissions`
 * populated at all — `authorizeOrRole` (routes/Deputation.route.js) short-circuits straight
 * to `next()` for them before `authorize()` ever runs, exactly as it does for every other
 * field on this endpoint (§10.4.1) — so they have always had, and keep, unrestricted access.
 * Only a caller who actually went through the granular RBAC path (`req.userPermissions` is a
 * real array) is checked against the key.
 */
const hasCostManagePermission = (req) =>
    req.userPermissions === undefined || req.userPermissions.includes("DEPUTATION_COST_MANAGE");

const DEPUTATION_COST_FIELDS = ["deputationAllowance", "allowanceComponentID", "costCenter", "rechargeMode", "rechargeMarginPct", "rechargeFixedAmount"];

/**
 * Cost & recharge fields (§8) — validated and normalised from the request body, gated on
 * `DEPUTATION_COST_MANAGE` (checked here, not just at the route, since the route only knows
 * DEPUTATION_MANAGE was held, never which fields were touched). Shared by add/update so both
 * write paths enforce the same gate and the same "an allowance needs somewhere to post to"
 * rule. Returns only the keys actually present in `body`.
 *
 * @param {object} body
 * @param {object} req
 * @param {number|null} [existingAllowance] the deputation's current deputationAllowance (edit path)
 * @param {string|null} [existingComponentID] the deputation's current allowanceComponentID (edit path)
 */
const extractCostFields = async (body, req, existingAllowance = 0, existingComponentID = null) => {
    const out = {};
    const errors = [];

    const touched = DEPUTATION_COST_FIELDS.filter((f) => body[f] !== undefined);
    if (touched.length === 0) return { fields: out, errors };

    if (!hasCostManagePermission(req)) {
        errors.push("You do not have permission to set deputation cost/recharge fields (requires DEPUTATION_COST_MANAGE).");
        return { fields: out, errors };
    }

    if (body.deputationAllowance !== undefined) {
        const amt = Number(body.deputationAllowance);
        if (!Number.isFinite(amt) || amt < 0) errors.push("deputationAllowance must be a non-negative number.");
        else out.deputationAllowance = amt;
    }

    if (body.allowanceComponentID !== undefined) {
        const val = body.allowanceComponentID || null;
        if (!val) {
            out.allowanceComponentID = null;
        } else if (!mongoose.Types.ObjectId.isValid(val)) {
            errors.push("Invalid allowanceComponentID.");
        } else {
            const comp = await SalarySet.exists({ _id: val, type: "Earning" });
            if (!comp) errors.push("allowanceComponentID must reference an existing Earning salary component.");
            else out.allowanceComponentID = val;
        }
    }

    if (body.costCenter !== undefined) out.costCenter = String(body.costCenter || "").slice(0, 100);

    if (body.rechargeMode !== undefined) {
        if (!DEPUTATION_RECHARGE_MODES.includes(body.rechargeMode)) errors.push(`rechargeMode must be one of: ${DEPUTATION_RECHARGE_MODES.join(", ")}.`);
        else out.rechargeMode = body.rechargeMode;
    }
    if (body.rechargeMarginPct !== undefined) {
        const pct = Number(body.rechargeMarginPct);
        if (!Number.isFinite(pct) || pct < 0) errors.push("rechargeMarginPct must be a non-negative number.");
        else out.rechargeMarginPct = pct;
    }
    if (body.rechargeFixedAmount !== undefined) {
        const amt = Number(body.rechargeFixedAmount);
        if (!Number.isFinite(amt) || amt < 0) errors.push("rechargeFixedAmount must be a non-negative number.");
        else out.rechargeFixedAmount = amt;
    }

    // An allowance with nowhere to post loses its tax treatment entirely (§8's whole
    // point) — so it needs a component, whether that's newly set in this same request or
    // already on the record from before.
    const effectiveAllowance = out.deputationAllowance !== undefined ? out.deputationAllowance : existingAllowance;
    const effectiveComponentID = out.allowanceComponentID !== undefined ? out.allowanceComponentID : existingComponentID;
    if (effectiveAllowance > 0 && !effectiveComponentID) {
        errors.push("deputationAllowance requires allowanceComponentID (which earning head it posts to) to be set.");
    }

    return { fields: out, errors };
};

/**
 * Keep the shared movement ledger (§4.2) in step with a deputation.
 *
 * The ledger is DERIVED — the `Deputation` document is the source of truth — so a
 * failure here must not fail the write that succeeded, and it is fully rebuildable by
 * `migrations/backfill-movement-ledger.js`. It is still logged rather than swallowed:
 * a ledger that silently stops updating looks exactly like a module nobody uses.
 */
const syncMovementLedger = async (dep, actor = {}) => {
    try {
        await EmployeeMovement.updateOne(
            { detailModel: "Deputation", detailID: dep._id },
            {
                $set: {
                    employee: dep.employee,
                    movementType: "Deputation",
                    fromOrganizationID: dep.homeOrganizationID,
                    toOrganizationID: dep.hostOrganizationID,
                    effectiveDate: dep.startDate,
                    endDate: dep.endDate,
                    status: dep.status,
                    detailModel: "Deputation",
                    detailID: dep._id,
                    initiatedBy: dep.createdBy || null,
                    initiatedByName: actor.name || "",
                    reason: dep.reason || "",
                    remarks: dep.remarks || "",
                },
            },
            { upsert: true }
        );
    } catch (e) {
        console.error("syncMovementLedger failed for deputation", String(dep._id), e.message);
    }
};

/**
 * Everything that happens the moment a deputation becomes Active — regardless of which
 * door it came through: direct create (`deputationApprovalMode: 'direct'`), a release
 * that needs no acceptance step (`'release'`), or an explicit accept (`'both'`). One
 * function so the three call sites cannot drift on what "activation" means — the doc
 * treats them as the same event, `employee.deputed` (§13 Phase 3).
 *
 * Non-fatal by construction: a deputation is already committed by the time this runs.
 */
const fireDeputationActivationSideEffects = async ({ dep, employee, actor = {} }) => {
    try {
        const hostOrg = await Organization.findById(orgIdOf(dep.hostOrganizationID)).select("name").lean();
        const { runTrigger } = await import("../services/LetterTrigger.service.js");
        await runTrigger({
            event: "employee.deputed",
            employeeID: employee._id,
            organizationID: orgIdOf(dep.homeOrganizationID) || orgIdOf(employee.organizationID),
            sourceID: dep._id,
            promptValues: {
                deputed_to: hostOrg?.name || "",
                deputation_from: dep.startDate,
                deputation_to: dep.endDate,
            },
            actorId: actor.HRid || actor.AdminId || actor.EMid,
            actorType: actor.AdminId ? "Admin" : "HR",
            role: actor.Role,
        });
    } catch (_) { /* non-fatal — a letter must never fail activation */ }

    try {
        await notifyDeputationActivated({ dep, employee });
    } catch (_) { /* non-fatal */ }
};

/**
 * Everything that happens the moment a deputation ends in repatriation — early
 * (`HandleRepatriateDeputation` / the "complete" action on `HandleEndDeputation`, the
 * live UI's only path today) or on schedule (the daily sweep, §6 —
 * `services/notificationScheduler.js`'s `runDeputationSweepJob` imports this directly
 * rather than duplicating the letter-trigger + notify pair a second time). One function
 * for the same reason as activation: `employee.repatriated` is one event no matter which
 * door.
 */
export const fireDeputationRepatriationSideEffects = async ({ dep, employee, actor = {} }) => {
    try {
        const hostOrg = await Organization.findById(orgIdOf(dep.hostOrganizationID)).select("name").lean();
        const { runTrigger } = await import("../services/LetterTrigger.service.js");
        await runTrigger({
            event: "employee.repatriated",
            employeeID: employee._id,
            organizationID: orgIdOf(dep.homeOrganizationID) || orgIdOf(employee.organizationID),
            sourceID: dep._id,
            promptValues: {
                repatriated_from: hostOrg?.name || "",
                repatriation_date: dep.actualEndDate || dep.endDate,
            },
            actorId: actor.HRid || actor.AdminId || actor.EMid,
            actorType: actor.AdminId ? "Admin" : "HR",
            role: actor.Role,
        });
    } catch (_) { /* non-fatal — a letter must never fail repatriation */ }

    try {
        await notifyDeputationRepatriated({ dep, employee });
    } catch (_) { /* non-fatal */ }
};

/**
 * Write-path guard for every deputation mutation. One real check plus an existence check
 * on any org id supplied (§10.4.2):
 *
 *  1. ORG SCOPE — the actor must hold write scope over the employee's HOME org (own
 *     org + descendants; Admin is cross-tenant by design). Without this, any
 *     authenticated HR could depute any employee of any tenant by supplying an _id —
 *     the IDOR logged as §12.2. This is the real trust boundary: only someone already
 *     authorized to write the employee's home org can call this at all.
 *  2. EXISTENCE — the HOST and PAYROLL org ids, if supplied, must name real orgs.
 *
 * Deliberately NOT carried over from the transfer module: its "source and target are the
 * same organization" rejection. For a transfer that is a no-op; for a deputation
 * host === home is the normal within-organization (dept-to-dept) case (§9.8).
 *
 * §12.8, resolved 2026-08-06 — the payroll org is checked for EXISTENCE only, never tree
 * membership; §3.1 documents payroll as the one axis that needs no organizational
 * presence, a shared paymaster or third-party cost centre is a real arrangement.
 *
 * §12.8 re-resolved 2026-08-12 — the HOST org's SAME-TREE requirement (kept at the first
 * resolution: "the guard was right about the HOST org, where someone has to physically
 * be") is now dropped too. Real, current, user-confirmed data disproved the assumption
 * behind it: Salon Basics (a staffing/payroll entity) deputes employees to Tweak
 * Promenade and Salon India Technologies — both standalone org trees with no shared
 * ancestor, not one customer's group the tree fails to model as previously assumed for
 * the payroll case. Asked explicitly (AskUserQuestion): confirmed these are unrelated org
 * trees, not a security boundary to protect — direction was to relax it the same way
 * payroll already is. ORG SCOPE (item 1) remains the only real gate: an actor who cannot
 * already write the employee's home org is stopped there, before host/payroll are even
 * looked at, on both this endpoint and every other deputation mutation. Host is still
 * validated for EXISTENCE — an invalid or deleted org id still 404s.
 *
 * Writes the response and returns false when the caller is not allowed to proceed.
 *
 * @param {object} opts
 * @param {*} [opts.hostOrgID]     where the employee will work — existence required only
 * @param {*} [opts.payrollOrgID]  who pays — existence required only
 */
const guardDeputationWrite = async (req, res, employee, { hostOrgID = null, payrollOrgID = null } = {}) => {
    const homeOrgID = orgIdOf(employee.organizationID);
    if (!homeOrgID) {
        res.status(400).json({ success: false, message: "Employee has no organization assigned. Cannot depute." });
        return false;
    }

    if (!(await guardOrgScope(req, res, homeOrgID))) return false;

    const host = orgIdOf(hostOrgID);
    const payroll = orgIdOf(payrollOrgID);
    if (!host && !payroll) return true;

    const checkExists = async (orgID, label) => {
        if (!mongoose.Types.ObjectId.isValid(orgID)) {
            res.status(400).json({ success: false, message: `Invalid ${label} organization id supplied.` });
            return false;
        }
        const exists = await Organization.exists({ _id: orgID });
        if (!exists) {
            res.status(404).json({ success: false, message: `${label} organization not found.` });
            return false;
        }
        return true;
    };

    if (host) {
        if (!(await checkExists(host, "Target"))) return false;
    }

    if (payroll) {
        if (!(await checkExists(payroll, "Payroll"))) return false;
    }

    return true;
};

/**
 * Deputations for `employeeID` (excluding `skipID`) that resolve an org and whose
 * window intersects [start, end] (§12.3).
 */
const findOverlapping = async (employeeID, start, end, skipID = null) => {
    const q = {
        employee: employeeID,
        status: { $in: DEPUTATION_RESOLVING_STATUSES },
        startDate: { $lte: end || new Date(8640000000000000) },
        $or: [{ endDate: null }, { endDate: { $gte: start } }],
    };
    if (skipID) q._id = { $ne: skipID };
    const found = await Deputation.find(q).lean();
    // The date filter above cannot express "open-ended new window", so re-check in JS
    // with the same helper the rest of the module uses.
    return found.filter((d) => windowsOverlap(start, end, d.startDate, d.endDate));
};

// ── GET all deputations for org (or specific employee) ──────────────────────
export const HandleGetDeputations = async (req, res) => {
    try {
        const { employeeID, organizationID, status } = req.query;

        const filters = [];
        if (employeeID && mongoose.Types.ObjectId.isValid(employeeID)) {
            filters.push({ employee: new mongoose.Types.ObjectId(employeeID) });
        } else if (organizationID && organizationID !== "all" && mongoose.Types.ObjectId.isValid(organizationID)) {
            const orgOID = new mongoose.Types.ObjectId(organizationID);
            filters.push({
                $or: [
                    { homeOrganizationID: orgOID },
                    { hostOrganizationID: orgOID },
                    { payrollOrganizationID: orgOID },
                ],
            });
        }

        // Scope every org-bound caller to their org + descendants, UNIONED with any explicit
        // scope grant (req.scopeOrganizationIDs — an HR/Owner assigned an arbitrary, non-
        // hierarchical subset of sibling companies via Access Control Hub) + those orgs'
        // descendants. Only Admin sees all.
        //
        // This used to test `req.HRid`, which was safe only while `RoleAuthorization` meant
        // HR and Admin were the ONLY callers that could reach the handler. Opening the route
        // to permission holders (§12.5) broke that assumption: an Accounts Executive reaches
        // it on an EMPLOYEE token, so `req.HRid` is undefined and every deputation in the
        // tenant — every org, every employee — fell out unscoped (§12.6). The permission
        // says what you may do, never whose records you may do it to.
        //
        // Fail closed: a non-Admin caller with no ORGID and no explicit scope grant has no
        // derivable scope, so it must be a refusal, never an unfiltered read. (Admin
        // legitimately has no ORGID — §10.4.4.)
        if (!req.AdminId) {
            const scopedIds = await resolveScopedOrgIds(req);
            if (scopedIds.size === 0) {
                return res.status(403).json({
                    success: false,
                    message: "Your session has no organization context, so deputations cannot be scoped.",
                });
            }
            const visibleOrgIds = [...scopedIds].map((id) => new mongoose.Types.ObjectId(id));
            filters.push({
                $or: [
                    { homeOrganizationID: { $in: visibleOrgIds } },
                    { hostOrganizationID: { $in: visibleOrgIds } },
                    { payrollOrganizationID: { $in: visibleOrgIds } },
                ],
            });
        }

        const query = filters.length > 0 ? { $and: filters } : {};

        // §12.4 — CLOSED by the Phase 3 daily sweep (`runDeputationSweepJob`,
        // services/notificationScheduler.js), which now repatriates on schedule with a
        // letter and notifications. This opportunistic bulk update stays as a harmless,
        // immediate backstop between cron runs — a bare status flip only, no letter, no
        // notification, since a full repatriation (actualEndDate + side effects) belongs
        // to `fireDeputationRepatriationSideEffects`, not a read endpoint. Resolution was
        // never affected either way — selection is driven by the date window, not status.
        const today = new Date();
        today.setUTCHours(0, 0, 0, 0);
        await Deputation.updateMany(
            { ...query, status: "Active", endDate: { $ne: null, $lt: today } },
            { $set: { status: "Completed" } }
        );

        const deputationQuery = { ...query };
        if (status) deputationQuery.status = status;

        const deputations = await Deputation.find(deputationQuery)
            .populate("hostOrganizationID", "name")
            .populate("homeOrganizationID", "name")
            .populate("payrollOrganizationID", "name")
            .populate("hostManagerIDs", "firstname lastname empCode")
            .populate("hostDepartmentID", "name")
            .populate("hostDesignationID", "name")
            .populate("hostShiftID", "shiftName startTime endTime")
            .populate("allowanceComponentID", "name")
            .sort({ startDate: -1 })
            .lean();

        // Group by employee, matching the response shape the live UI reads.
        const employeeIDs = [...new Set(deputations.map((d) => String(d.employee)))];
        if (employeeID && mongoose.Types.ObjectId.isValid(employeeID) && !employeeIDs.includes(String(employeeID))) {
            // Asked about one employee who has no deputations — the Add dialog still needs
            // their header block, so return the employee with an empty list.
            employeeIDs.push(String(employeeID));
        }

        const employees = await Employee.find({ _id: { $in: employeeIDs.map((id) => new mongoose.Types.ObjectId(id)) } })
            .select("firstname lastname empCode organizationID salaryOrganizationID")
            .populate("organizationID", "name")
            .populate("salaryOrganizationID", "name")
            .lean();
        const employeeByID = new Map(employees.map((e) => [String(e._id), e]));

        const grouped = new Map();
        for (const dep of deputations) {
            const key = String(dep.employee);
            if (!grouped.has(key)) grouped.set(key, []);
            grouped.get(key).push(toLegacyShape(dep));
        }

        const result = [];
        for (const id of employeeIDs) {
            const emp = employeeByID.get(id);
            if (!emp) continue; // employee deleted; the deputation row is orphaned
            const deps = grouped.get(id) || [];
            if (deps.length === 0 && !employeeID) continue;
            result.push({
                employee: {
                    _id: emp._id,
                    name: `${emp.firstname} ${emp.lastname || ""}`.trim(),
                    empCode: emp.empCode,
                    homeOrg: emp.organizationID,
                    permanentSalaryOrg: emp.salaryOrganizationID,
                },
                deputations: deps,
            });
        }

        return res.status(200).json({ success: true, data: result });
    } catch (err) {
        console.error("HandleGetDeputations error:", err);
        return res.status(500).json({ success: false, message: "Internal Server Error", error: err.message });
    }
};

// ── ADD deputation ───────────────────────────────────────────────────────────
export const HandleAddDeputation = async (req, res) => {
    try {
        const { employeeID, toOrganizationID, salaryOrganizationID, startDate, endDate, reason, dryRun } = req.body;
        // Dry-run — validate everything a real create would check, write nothing. Added for
        // HandleImportDeputations' all-or-none contract (user request): the import validates
        // every row this way FIRST, and only if every single one passes does it call this
        // same function again for real. One function, not a duplicated validation path, so
        // "would succeed" and "did succeed" can never quietly disagree.
        const isDryRun = dryRun === true || dryRun === "true";

        if (!employeeID || !toOrganizationID || !startDate) {
            return res.status(400).json({ success: false, message: "employeeID, toOrganizationID and startDate are required" });
        }

        const newStart = toUTCDate(startDate);
        const newEnd = endDate ? toUTCDate(endDate) : null;
        if (newEnd && newEnd < newStart) {
            return res.status(400).json({ success: false, message: "End date cannot be before start date" });
        }

        const employee = await Employee.findById(employeeID);
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });

        // §12.2 — org scope over the home org. §12.8 — same-tree for the host org only.
        if (!(await guardDeputationWrite(req, res, employee, { hostOrgID: toOrganizationID, payrollOrgID: salaryOrganizationID }))) return;

        // §3 — ownership axes + host-side assignment, all optional. Validated before any
        // write so a bad value never leaves a supersede half-applied.
        const { fields: ownershipFields, errors: ownershipErrors } = await extractOwnershipFields(req.body, toOrganizationID);
        if (ownershipErrors.length) {
            return res.status(400).json({ success: false, message: ownershipErrors.join(" ") });
        }

        // §8 — cost & recharge fields, gated on DEPUTATION_COST_MANAGE. A brand-new
        // deputation has no existing allowance/component to fall back to.
        const { fields: costFields, errors: costErrors } = await extractCostFields(req.body, req);
        if (costErrors.length) {
            return res.status(400).json({ success: false, message: costErrors.join(" ") });
        }

        const homeOrganizationID = employee.organizationID?._id || employee.organizationID;

        // §12.3 — overlap validation. An earlier-starting Active deputation is truncated
        // (the supersede this handler always intended); anything else that overlaps —
        // Completed records, back-dated windows, duplicates — is a hard rejection, because
        // a Completed record still resolves the payroll org for months inside its window.
        const overlapping = await findOverlapping(employee._id, newStart, newEnd);
        const supersedeIDs = overlapping
            .filter((d) => d.status === "Active" && ms(d.startDate) < ms(newStart))
            .map((d) => d._id);
        const supersedeSet = new Set(supersedeIDs.map(String));
        const conflicting = overlapping.filter((d) => !supersedeSet.has(String(d._id)));

        if (conflicting.length > 0) {
            const c = conflicting[0];
            return res.status(400).json({
                success: false,
                message: `Date range overlaps an existing ${c.status.toLowerCase()} deputation `
                    + `(${new Date(c.startDate).toISOString().slice(0, 10)} → `
                    + `${c.endDate ? new Date(c.endDate).toISOString().slice(0, 10) : "open-ended"}). `
                    + `Edit or cancel that deputation first.`,
            });
        }

        // Everything above is a real check against real data (org scope, ownership fields,
        // overlap) — the answer is worth something. A dry run stops here, before the first
        // write, and never supersedes a live record just to validate a hypothetical one.
        if (isDryRun) {
            return res.status(200).json({ success: true, dryRun: true, message: "Valid — this deputation can be created." });
        }

        // Supersede: close the running deputation the day BEFORE the new one starts, so the
        // two windows never both cover a payroll month. (Truncating to the new start itself
        // left a one-day overlap — the second hole in §12.3.)
        if (supersedeIDs.length > 0) {
            await Deputation.updateMany(
                { _id: { $in: supersedeIDs } },
                { $set: { status: "Completed", endDate: dayBefore(newStart) } }
            );
        }

        // §6 — the org's approval workflow decides where a new deputation STARTS.
        // 'direct' (the default) is today's behaviour, unchanged: HR writes it and it is
        // Active immediately, so the live UI's single "Add" action needs no edit. 'release'
        // and 'both' land in Draft instead — there is no save-draft/submit split in the
        // current UI, so "Add" is treated as filling the form; HandleSubmitDeputation (Phase
        // 3, new) is what actually starts the approval chain once Phase 4 exposes it.
        const approvalMode = await resolveInheritedOrgFlag(homeOrganizationID, "deputationApprovalMode", "direct");
        const initialStatus = approvalMode === "direct" ? "Active" : "Draft";

        const created = await Deputation.create({
            employee: employee._id,
            homeOrganizationID,
            hostOrganizationID: toOrganizationID,
            ...toOwnership({ salaryOrganizationID, hostOrganizationID: toOrganizationID, homeOrganizationID }),
            ...ownershipFields,
            ...costFields,
            startDate: newStart,
            endDate: newEnd,
            reason: reason || "",
            status: initialStatus,
            // `req.HRID` (capital D) is never set by the auth middleware — it is `req.HRid`,
            // so every HR-created deputation used to record createdBy: null.
            createdBy: req.HRid || req.AdminId || req.EMid || null,
            createdByType: req.HRid ? "HumanResources" : req.AdminId ? "Admin" : "Employee",
        });

        await syncMovementLedger(created);

        logAction(req, "CREATE", "Employee", employee._id, "Employee", {}, { deputations: toOrganizationID, startDate, endDate, reason },
            `Deputation ${initialStatus === "Active" ? "created" : "drafted"} for ${employee.firstname} ${employee.lastname || ""}`.trim());

        const populated = await Deputation.findById(created._id)
            .populate("hostOrganizationID", "name")
            .populate("payrollOrganizationID", "name")
            .populate("hostManagerIDs", "firstname lastname empCode")
            .populate("hostDepartmentID", "name")
            .populate("hostDesignationID", "name")
            .populate("hostShiftID", "shiftName startTime endTime")
            .populate("allowanceComponentID", "name")
            .lean();

        if (initialStatus === "Active") {
            await fireDeputationActivationSideEffects({ dep: populated, employee, actor: req });
        }

        return res.status(201).json({ success: true, message: `Deputation ${initialStatus === "Active" ? "added" : "saved as draft"}`, data: toLegacyShape(populated) });
    } catch (err) {
        console.error("HandleAddDeputation error:", err);
        return res.status(500).json({ success: false, message: "Internal Server Error", error: err.message });
    }
};

// ── UPDATE deputation (edit dates/reason) ────────────────────────────────────
export const HandleUpdateDeputation = async (req, res) => {
    try {
        const { employeeID, deputationID, toOrganizationID, salaryOrganizationID, startDate, endDate, reason, status } = req.body;

        const employee = await Employee.findById(employeeID);
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });

        // §12.2 — org scope over the home org. §12.8 — same-tree for the host org only.
        if (!(await guardDeputationWrite(req, res, employee, { hostOrgID: toOrganizationID, payrollOrgID: salaryOrganizationID }))) return;

        const dep = await Deputation.findOne({ _id: deputationID, employee: employee._id });
        if (!dep) return res.status(404).json({ success: false, message: "Deputation not found" });

        // §3 — ownership axes + host-side assignment, all optional (edit path). Host org is
        // whichever the request leaves in effect — the new one if it's changing, else the
        // record's current one — so hostDepartmentID etc. are always checked against where
        // the employee will actually be working, not a stale org from before this edit.
        const effectiveHostOrgID = toOrganizationID || orgIdOf(dep.hostOrganizationID);
        const { fields: ownershipFields, errors: ownershipErrors } = await extractOwnershipFields(req.body, effectiveHostOrgID);
        if (ownershipErrors.length) {
            return res.status(400).json({ success: false, message: ownershipErrors.join(" ") });
        }

        // §8 — cost & recharge fields, gated on DEPUTATION_COST_MANAGE. Existing values
        // carry over so "an allowance needs a component" is checked against the RESULT of
        // this edit, not just whatever this one request happens to touch.
        const { fields: costFields, errors: costErrors } = await extractCostFields(
            req.body, req, dep.deputationAllowance, orgIdOf(dep.allowanceComponentID)
        );
        if (costErrors.length) {
            return res.status(400).json({ success: false, message: costErrors.join(" ") });
        }

        // Phase 3 finding: before Draft/PendingRelease/PendingAcceptance were reachable
        // states, this endpoint's free-form `status` field could only ever move between
        // Active/Completed/Cancelled — there was no approval workflow to bypass. Now that
        // there is one, a plain DEPUTATION_MANAGE holder passing `status: "Active"` here
        // would skip release/accept entirely, undermining §10.2's whole "one key, two
        // scopes" model. Every workflow-controlled state now has its own endpoint with the
        // correct scope and side effects (submit/release/accept/reject); this generic edit
        // path may no longer set any of them directly.
        const WORKFLOW_CONTROLLED_STATUSES = new Set(["Draft", "PendingRelease", "PendingAcceptance", "Active", "Rejected"]);
        if (status && status !== dep.status && WORKFLOW_CONTROLLED_STATUSES.has(status)) {
            return res.status(400).json({
                success: false,
                message: `"${status}" can only be set through the deputation workflow (submit/release/accept/reject), not by editing the record directly.`,
            });
        }

        const newStart = startDate ? toUTCDate(startDate) : dep.startDate;
        const newEnd = endDate !== undefined ? (endDate ? toUTCDate(endDate) : null) : dep.endDate;
        if (newEnd && newEnd < newStart) {
            return res.status(400).json({ success: false, message: "End date cannot be before start date" });
        }

        // Prevent editing dates into an overlap. Scoped to statuses that RESOLVE an org,
        // not just Active: a Completed record still decides the payroll org for months
        // inside its window (§12.1), so overlapping it is just as wrong.
        const newStatus = status || dep.status;
        if (DEPUTATION_RESOLVING_STATUSES.includes(newStatus)) {
            const conflicting = await findOverlapping(employee._id, newStart, newEnd, dep._id);
            if (conflicting.length > 0) {
                const c = conflicting[0];
                return res.status(400).json({
                    success: false,
                    message: `Date range overlaps an existing ${c.status.toLowerCase()} deputation `
                        + `(${new Date(c.startDate).toISOString().slice(0, 10)} → `
                        + `${c.endDate ? new Date(c.endDate).toISOString().slice(0, 10) : "open-ended"}).`,
                });
            }
        }

        if (toOrganizationID) dep.hostOrganizationID = toOrganizationID;
        // The payroll axis is derived from both orgs, so it is recomputed whenever either
        // side of the pair moves — not only when salaryOrganizationID is in the body.
        if (salaryOrganizationID !== undefined || toOrganizationID) {
            const salary = salaryOrganizationID !== undefined ? salaryOrganizationID : toLegacySalaryOrg(dep);
            const ownership = toOwnership({
                salaryOrganizationID: salary,
                hostOrganizationID: dep.hostOrganizationID,
                homeOrganizationID: dep.homeOrganizationID,
            });
            dep.payrollOwner = ownership.payrollOwner;
            dep.payrollOrganizationID = ownership.payrollOrganizationID;
        }
        if (startDate) dep.startDate = newStart;
        if (endDate !== undefined) dep.endDate = newEnd;
        if (reason !== undefined) dep.reason = reason;
        if (status) dep.status = status;
        Object.assign(dep, ownershipFields);
        Object.assign(dep, costFields);

        await dep.save();
        await syncMovementLedger(dep);

        logAction(req, "UPDATE", "Employee", employee._id, "Employee", {}, { toOrganizationID, startDate, endDate, reason, status },
            `Deputation updated for ${employee.firstname} ${employee.lastname || ""}`.trim());

        return res.status(200).json({ success: true, message: "Deputation updated", data: toLegacyShape(dep.toObject()) });
    } catch (err) {
        console.error("HandleUpdateDeputation error:", err);
        return res.status(500).json({ success: false, message: "Internal Server Error", error: err.message });
    }
};

// ── END / CANCEL deputation ──────────────────────────────────────────────────
export const HandleEndDeputation = async (req, res) => {
    try {
        const { employeeID, deputationID, endDate, action } = req.body;
        // action: "complete" | "cancel"

        const employee = await Employee.findById(employeeID);
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });

        // §12.2 — org scope over the home org. No target org is supplied by this route.
        if (!(await guardDeputationWrite(req, res, employee))) return;

        const dep = await Deputation.findOne({ _id: deputationID, employee: employee._id });
        if (!dep) return res.status(404).json({ success: false, message: "Deputation not found" });

        dep.status = action === "cancel" ? "Cancelled" : "Completed";
        // Normalised to UTC midnight even on the `new Date()` fallback. Storing a
        // time-bearing end date meant a deputation closed late on the last day of a month
        // still satisfied `endDate >= monthStart` for the NEXT month — the second,
        // timezone-independent half of §12.7.
        dep.endDate = toUTCDate(endDate || new Date());
        if (dep.status === "Completed") dep.actualEndDate = dep.endDate;

        await dep.save();
        await syncMovementLedger(dep);

        logAction(req, "UPDATE", "Employee", employee._id, "Employee", {}, { deputationID, action, endDate: dep.endDate },
            `Deputation ${dep.status.toLowerCase()} for ${employee.firstname} ${employee.lastname || ""}`.trim());

        // This is the live UI's only path to a repatriation today (§13 Phase 3's dedicated
        // HandleRepatriateDeputation is a new, additional entry point — not a replacement).
        // "Cancelled" is not a repatriation: nothing was ever delivered to hand a letter to.
        if (dep.status === "Completed") {
            await fireDeputationRepatriationSideEffects({ dep: dep.toObject(), employee, actor: req });
        }

        return res.status(200).json({ success: true, message: `Deputation ${dep.status.toLowerCase()}`, data: toLegacyShape(dep.toObject()) });
    } catch (err) {
        console.error("HandleEndDeputation error:", err);
        return res.status(500).json({ success: false, message: "Internal Server Error", error: err.message });
    }
};

// ── SET permanent salary org ─────────────────────────────────────────────────
export const HandleSetPermanentSalaryOrg = async (req, res) => {
    try {
        const { employeeID, salaryOrganizationID } = req.body;

        const employee = await Employee.findById(employeeID);
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });

        // §12.2 — org scope over the home org. §12.8 — the salary org needs only to exist.
        if (!(await guardDeputationWrite(req, res, employee, { payrollOrgID: salaryOrganizationID }))) return;

        employee.salaryOrganizationID = salaryOrganizationID || null;
        await employee.save();

        logAction(req, "UPDATE", "Employee", employee._id, "Employee", {}, { salaryOrganizationID },
            `Permanent salary org updated for ${employee.firstname} ${employee.lastname || ""}`.trim());

        return res.status(200).json({ success: true, message: "Permanent salary org updated" });
    } catch (err) {
        console.error("HandleSetPermanentSalaryOrg error:", err);
        return res.status(500).json({ success: false, message: "Internal Server Error", error: err.message });
    }
};

// ── WORKFLOW (Phase 3, §6) ───────────────────────────────────────────────────
//
//  Draft ──submit──► PendingRelease ──release──► Active | PendingAcceptance
//                          │                              │
//                        reject                        accept/reject
//                          ▼                              ▼
//                      Rejected                    Active | Rejected
//
//  Active ──extend──► Active   |   Active ──repatriate/endDate──► Completed
//  Active ──convert-to-transfer──► Completed + TransferHistory row
//
//  §10.2 — one permission key (DEPUTATION_APPROVE), two org scopes: release checks the
//  HOME org, accept checks the HOST org. Submit/extend/repatriate/convert stay on
//  DEPUTATION_MANAGE, home-org scoped, same as create/edit (§10.1).

// ── SUBMIT deputation (Draft → PendingRelease) ───────────────────────────────
export const HandleSubmitDeputation = async (req, res) => {
    try {
        const { employeeID, deputationID } = req.body;
        const employee = await Employee.findById(employeeID);
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });
        if (!(await guardDeputationWrite(req, res, employee))) return;

        const dep = await Deputation.findOne({ _id: deputationID, employee: employee._id });
        if (!dep) return res.status(404).json({ success: false, message: "Deputation not found" });
        if (dep.status !== "Draft") {
            return res.status(400).json({ success: false, message: `Only a Draft deputation can be submitted (current status: ${dep.status}).` });
        }

        dep.status = "PendingRelease";
        await dep.save();
        await syncMovementLedger(dep);

        logAction(req, "UPDATE", "Employee", employee._id, "Employee", { status: "Draft" }, { status: "PendingRelease" },
            `Deputation submitted for release approval — ${employee.firstname} ${employee.lastname || ""}`.trim());

        try { await notifyDeputationSubmitted({ dep: dep.toObject(), employee }); } catch (_) { /* non-fatal */ }

        return res.status(200).json({ success: true, message: "Submitted for release approval", data: toLegacyShape(dep.toObject()) });
    } catch (err) {
        console.error("HandleSubmitDeputation error:", err);
        return res.status(500).json({ success: false, message: "Internal Server Error", error: err.message });
    }
};

// ── RELEASE deputation (PendingRelease → Active | PendingAcceptance) ────────
export const HandleReleaseDeputation = async (req, res) => {
    try {
        const { employeeID, deputationID, remarks } = req.body;
        const employee = await Employee.findById(employeeID);
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });
        // §10.2 — release is scoped to the HOME org.
        if (!(await guardDeputationWrite(req, res, employee))) return;

        const dep = await Deputation.findOne({ _id: deputationID, employee: employee._id });
        if (!dep) return res.status(404).json({ success: false, message: "Deputation not found" });
        if (dep.status !== "PendingRelease") {
            return res.status(400).json({ success: false, message: `Only a deputation Pending Release can be released (current status: ${dep.status}).` });
        }

        dep.releaseApprovedBy = req.HRid || req.AdminId || req.EMid || null;
        dep.releaseApprovedAt = new Date();
        if (remarks !== undefined) dep.remarks = remarks;

        // 'release' mode has no acceptance step — released IS activated. 'both' still
        // needs the host org to accept. ('direct' never reaches PendingRelease at all —
        // HandleAddDeputation skips straight to Active for it — so this branch is only
        // reachable for 'release' and 'both'; the fallback still resolves to Active
        // rather than stranding a record if the org's mode changed after submission.)
        const approvalMode = await resolveInheritedOrgFlag(orgIdOf(dep.homeOrganizationID), "deputationApprovalMode", "direct");
        const nextStatus = approvalMode === "both" ? "PendingAcceptance" : "Active";
        dep.status = nextStatus;

        await dep.save();
        await syncMovementLedger(dep);

        logAction(req, "UPDATE", "Employee", employee._id, "Employee", { status: "PendingRelease" }, { status: nextStatus },
            `Deputation released for ${employee.firstname} ${employee.lastname || ""}`.trim());

        const populated = await Deputation.findById(dep._id).populate("hostOrganizationID", "name").lean();
        if (nextStatus === "Active") {
            await fireDeputationActivationSideEffects({ dep: populated, employee, actor: req });
        } else {
            try { await notifyDeputationReleased({ dep: populated, employee }); } catch (_) { /* non-fatal */ }
        }

        return res.status(200).json({
            success: true,
            message: nextStatus === "Active" ? "Deputation released and activated" : "Deputation released — awaiting host acceptance",
            data: toLegacyShape(populated),
        });
    } catch (err) {
        console.error("HandleReleaseDeputation error:", err);
        return res.status(500).json({ success: false, message: "Internal Server Error", error: err.message });
    }
};

// ── ACCEPT deputation (PendingAcceptance → Active) ───────────────────────────
export const HandleAcceptDeputation = async (req, res) => {
    try {
        const { employeeID, deputationID, remarks } = req.body;
        const employee = await Employee.findById(employeeID);
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });

        const dep = await Deputation.findOne({ _id: deputationID, employee: employee._id });
        if (!dep) return res.status(404).json({ success: false, message: "Deputation not found" });

        // §10.2 — accept is scoped to the HOST org, deliberately NOT guardDeputationWrite
        // (which checks the home org). A different org — typically a different person —
        // than whoever released it.
        if (!(await guardOrgScope(req, res, orgIdOf(dep.hostOrganizationID)))) return;

        if (dep.status !== "PendingAcceptance") {
            return res.status(400).json({ success: false, message: `Only a deputation Pending Acceptance can be accepted (current status: ${dep.status}).` });
        }

        dep.acceptedBy = req.HRid || req.AdminId || req.EMid || null;
        dep.acceptedAt = new Date();
        if (remarks !== undefined) dep.remarks = remarks;
        dep.status = "Active";

        await dep.save();
        await syncMovementLedger(dep);

        logAction(req, "UPDATE", "Employee", employee._id, "Employee", { status: "PendingAcceptance" }, { status: "Active" },
            `Deputation accepted for ${employee.firstname} ${employee.lastname || ""}`.trim());

        const populated = await Deputation.findById(dep._id).populate("hostOrganizationID", "name").lean();
        await fireDeputationActivationSideEffects({ dep: populated, employee, actor: req });

        return res.status(200).json({ success: true, message: "Deputation accepted and activated", data: toLegacyShape(populated) });
    } catch (err) {
        console.error("HandleAcceptDeputation error:", err);
        return res.status(500).json({ success: false, message: "Internal Server Error", error: err.message });
    }
};

// ── REJECT deputation (PendingRelease | PendingAcceptance → Rejected) ───────
export const HandleRejectDeputation = async (req, res) => {
    try {
        const { employeeID, deputationID, rejectionReason } = req.body;
        const employee = await Employee.findById(employeeID);
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });

        const dep = await Deputation.findOne({ _id: deputationID, employee: employee._id });
        if (!dep) return res.status(404).json({ success: false, message: "Deputation not found" });

        // §10.2 — one key, two scopes depending on WHERE in the workflow the rejection
        // happens: the home org can decline before release, the host org can decline on
        // arrival. Never both for the same record.
        if (dep.status === "PendingRelease") {
            if (!(await guardDeputationWrite(req, res, employee))) return;
        } else if (dep.status === "PendingAcceptance") {
            if (!(await guardOrgScope(req, res, orgIdOf(dep.hostOrganizationID)))) return;
        } else {
            return res.status(400).json({ success: false, message: `Cannot reject a deputation in "${dep.status}" status.` });
        }

        dep.rejectedBy = req.HRid || req.AdminId || req.EMid || null;
        dep.rejectedAt = new Date();
        dep.rejectionReason = rejectionReason || "";
        const previousStatus = dep.status;
        dep.status = "Rejected";

        await dep.save();
        await syncMovementLedger(dep);

        logAction(req, "UPDATE", "Employee", employee._id, "Employee", { status: previousStatus }, { status: "Rejected" },
            `Deputation rejected for ${employee.firstname} ${employee.lastname || ""}`.trim());

        const populated = await Deputation.findById(dep._id).populate("hostOrganizationID", "name").lean();
        try { await notifyDeputationRejected({ dep: populated, employee, reason: dep.rejectionReason }); } catch (_) { /* non-fatal */ }

        return res.status(200).json({ success: true, message: "Deputation rejected", data: toLegacyShape(populated) });
    } catch (err) {
        console.error("HandleRejectDeputation error:", err);
        return res.status(500).json({ success: false, message: "Internal Server Error", error: err.message });
    }
};

// ── EXTEND deputation (Active → Active, extensionHistory) ───────────────────
export const HandleExtendDeputation = async (req, res) => {
    try {
        const { employeeID, deputationID, newEndDate, reason } = req.body;
        if (newEndDate === undefined) {
            return res.status(400).json({ success: false, message: "newEndDate is required (pass null for open-ended)." });
        }

        const employee = await Employee.findById(employeeID);
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });
        if (!(await guardDeputationWrite(req, res, employee))) return;

        const dep = await Deputation.findOne({ _id: deputationID, employee: employee._id });
        if (!dep) return res.status(404).json({ success: false, message: "Deputation not found" });
        if (dep.status !== "Active") {
            return res.status(400).json({ success: false, message: `Only an Active deputation can be extended (current status: ${dep.status}).` });
        }

        const normalizedNewEnd = newEndDate ? toUTCDate(newEndDate) : null;
        if (normalizedNewEnd && normalizedNewEnd < dep.startDate) {
            return res.status(400).json({ success: false, message: "New end date cannot be before the deputation's start date." });
        }

        // §12.3 — extending forward must not walk into a window another deputation
        // already resolves. Same rule every other date-window write in this file follows.
        const conflicting = await findOverlapping(employee._id, dep.startDate, normalizedNewEnd, dep._id);
        if (conflicting.length > 0) {
            const c = conflicting[0];
            return res.status(400).json({
                success: false,
                message: `Cannot extend — overlaps an existing ${c.status.toLowerCase()} deputation `
                    + `(${new Date(c.startDate).toISOString().slice(0, 10)} → `
                    + `${c.endDate ? new Date(c.endDate).toISOString().slice(0, 10) : "open-ended"}).`,
            });
        }

        const previousEndDate = dep.endDate;
        dep.extensionHistory = [...(dep.extensionHistory || []), {
            previousEndDate,
            newEndDate: normalizedNewEnd,
            reason: reason || "",
            extendedBy: req.HRid || req.AdminId || req.EMid || null,
            extendedAt: new Date(),
        }];
        dep.endDate = normalizedNewEnd;

        await dep.save();
        await syncMovementLedger(dep);

        logAction(req, "UPDATE", "Employee", employee._id, "Employee", { endDate: previousEndDate }, { endDate: normalizedNewEnd },
            `Deputation extended for ${employee.firstname} ${employee.lastname || ""}`.trim());

        return res.status(200).json({ success: true, message: "Deputation extended", data: toLegacyShape(dep.toObject()) });
    } catch (err) {
        console.error("HandleExtendDeputation error:", err);
        return res.status(500).json({ success: false, message: "Internal Server Error", error: err.message });
    }
};

// ── REPATRIATE deputation (Active → Completed, early or on schedule) ────────
export const HandleRepatriateDeputation = async (req, res) => {
    try {
        const { employeeID, deputationID, actualEndDate } = req.body;
        const employee = await Employee.findById(employeeID);
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });
        if (!(await guardDeputationWrite(req, res, employee))) return;

        const dep = await Deputation.findOne({ _id: deputationID, employee: employee._id });
        if (!dep) return res.status(404).json({ success: false, message: "Deputation not found" });
        if (dep.status !== "Active") {
            return res.status(400).json({ success: false, message: `Only an Active deputation can be repatriated (current status: ${dep.status}).` });
        }

        const endedOn = toUTCDate(actualEndDate || new Date());
        // §12.7 — endDate is what resolves the assignment window (Completed still resolves
        // — DEPUTATION_RESOLVING_STATUSES includes it), so it must move to the REAL end,
        // not stay at whatever was originally planned. Leaving a future planned endDate in
        // place would keep resolving the employee to the host org for the gap between an
        // early return and that original date.
        dep.endDate = endedOn;
        dep.actualEndDate = endedOn;
        dep.status = "Completed";

        await dep.save();
        await syncMovementLedger(dep);

        logAction(req, "UPDATE", "Employee", employee._id, "Employee", { status: "Active" }, { status: "Completed", actualEndDate: endedOn },
            `Employee repatriated — ${employee.firstname} ${employee.lastname || ""}`.trim());

        const populated = await Deputation.findById(dep._id).populate("hostOrganizationID", "name").lean();
        await fireDeputationRepatriationSideEffects({ dep: populated, employee, actor: req });

        return res.status(200).json({ success: true, message: "Employee repatriated", data: toLegacyShape(populated) });
    } catch (err) {
        console.error("HandleRepatriateDeputation error:", err);
        return res.status(500).json({ success: false, message: "Internal Server Error", error: err.message });
    }
};

// ── CONVERT deputation TO A PERMANENT TRANSFER (Active → Completed + TransferHistory) ─
export const HandleConvertDeputationToTransfer = async (req, res) => {
    try {
        const {
            employeeID, deputationID,
            salaryAction, pendingLeaveAction, reportingManagerAction, newReportingManagerIDs,
            targetDepartmentID, targetDesignationID, targetJobGradeID,
            reason, remarks, effectiveDate,
        } = req.body;

        const employee = await Employee.findById(employeeID);
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });
        // §10.2 names no dedicated scope for this action; treated as the home org "manage"
        // decision it is — same scope as edit/extend/repatriate (DEPUTATION_MANAGE).
        if (!(await guardDeputationWrite(req, res, employee))) return;

        const dep = await Deputation.findOne({ _id: deputationID, employee: employee._id });
        if (!dep) return res.status(404).json({ success: false, message: "Deputation not found" });
        if (dep.status !== "Active") {
            return res.status(400).json({ success: false, message: `Only an Active deputation can be converted to a transfer (current status: ${dep.status}).` });
        }

        const hasHostManagers = (dep.hostManagerIDs || []).length > 0;
        const transferBody = {
            employeeID,
            targetOrganizationID: orgIdOf(dep.hostOrganizationID),
            targetDepartmentID: targetDepartmentID ?? orgIdOf(dep.hostDepartmentID) ?? undefined,
            targetDesignationID: targetDesignationID ?? orgIdOf(dep.hostDesignationID) ?? undefined,
            targetJobGradeID,
            reason: reason || dep.reason || "Converted from deputation",
            remarks,
            effectiveDate: effectiveDate || new Date(),
            salaryAction: salaryAction || "clone",
            pendingLeaveAction: pendingLeaveAction || "none",
            reportingManagerAction: reportingManagerAction || (hasHostManagers ? "set" : "keep"),
            newReportingManagerIDs: newReportingManagerIDs || (hasHostManagers ? dep.hostManagerIDs.map(orgIdOf) : undefined),
            transferType: "Lateral",
        };

        // Bridge into the mature, already-audited Transfer module (§2 — "shared workflow,
        // two resolution rules") instead of re-deriving pro-rata, empCode regeneration,
        // reporting-manager handling and cross-org audit here. An explicit field list, not
        // a shallow `{...req}` spread — mirrors LetterTrigger.service.js's `systemRequest`,
        // except this carries the REAL actor's identity: a real HR/Admin initiates this
        // action, not a scheduler, so HandleTransferEmployee's own hierarchy authorization
        // and the TransferHistory audit trail must name them, not "system". Its own
        // same-tree check is untouched by §12.8 — that guard is about the payroll AXIS on
        // a temporary loan, never about where a PERMANENT move is allowed to land.
        const bridgeReq = {
            HRid: req.HRid, AdminId: req.AdminId, EMid: req.EMid, ORGID: req.ORGID, Role: req.Role,
            userId: req.userId, headers: req.headers || {}, ip: req.ip, socket: req.socket,
            body: transferBody,
        };
        let capturedStatus = 200, capturedBody = null;
        const bridgeRes = {
            status(code) { capturedStatus = code; return this; },
            json(payload) { capturedBody = payload; return this; },
        };

        const { HandleTransferEmployee } = await import("./Admin.controller.js");
        await HandleTransferEmployee(bridgeReq, bridgeRes);

        if (!capturedBody?.success) {
            return res.status(capturedStatus || 400).json(capturedBody || { success: false, message: "Transfer failed." });
        }

        const endedOn = toUTCDate(transferBody.effectiveDate);
        dep.endDate = endedOn;
        dep.actualEndDate = endedOn;
        dep.status = "Completed";
        // NOTE: HandleTransferEmployee does not yet write an EmployeeMovement ledger row
        // (models/TransferHistory.model.js's "written alongside new transfers from Phase 3"
        // comment names a Phase this session did not touch — Admin.controller.js is outside
        // this Phase 3 plan's file list). `convertedToTransferID` still links the two
        // records directly; full ledger parity for ALL transfers is a pre-existing gap,
        // logged here rather than silently expanded into.
        dep.convertedToTransferID = capturedBody.transferHistory?._id || null;
        await dep.save();
        await syncMovementLedger(dep);

        logAction(req, "UPDATE", "Employee", employee._id, "Employee", { status: "Active" }, { status: "Completed", convertedToTransferID: dep.convertedToTransferID },
            `Deputation converted to a permanent transfer — ${employee.firstname} ${employee.lastname || ""}`.trim());

        return res.status(200).json({
            success: true,
            message: "Deputation converted to a permanent transfer",
            data: capturedBody.data,
            transferHistory: capturedBody.transferHistory,
        });
    } catch (err) {
        console.error("HandleConvertDeputationToTransfer error:", err);
        return res.status(500).json({ success: false, message: "Internal Server Error", error: err.message });
    }
};

// ── EXCEL IMPORT — bulk-create from parsed rows (Phase 4, added at the user's request) ─
//
// ALL-OR-NONE (user request, explicit): every row is validated FIRST, and the batch is
// written to the database only if every single row passes. One bad row must not leave
// nine good ones half-imported. Two phases:
//
//   PHASE 1 — resolve empCode/org NAMES to ids, then call HandleAddDeputation itself with
//   `dryRun: true` for every row. Nothing is written in this phase — not even the
//   overlap-supersede update HandleAddDeputation would normally make (dryRun stops it
//   before that, see HandleAddDeputation). Every row is checked, even after an earlier
//   one fails, so the report is complete rather than "stops at the first problem".
//   Rows for the SAME employee within this batch are also checked against EACH OTHER —
//   the dry run only sees what is already in the database, so two rows for one person
//   with overlapping dates would each dry-run clean in isolation and only collide when
//   actually written, which is exactly the half-committed state "all or none" rules out.
//
//   PHASE 2 — reached only if every row passed. Calls HandleAddDeputation for real, in the
//   same order. Both phases go through HandleAddDeputation itself — dry-run and real are
//   the SAME validation code path — never a second, hand-written copy of its checks.
//
// Mirrors the codebase's canonical import contract otherwise (Admin.controller.js's
// HandleBulkCreateLeaveTypesForAdmin: validate-then-execute; AdminImportDialog.jsx:
// client parses the .xlsx with ExcelJS and POSTs plain JSON rows — this endpoint never
// touches a file). Response shape is the row-array style (`details.success/failed`).
const REQUIRED_IMPORT_COLUMNS = ["empCode", "hostOrganization", "startDate"];

/** Resolve one row's empCode/org names to ids. Never throws — returns { error } instead. */
const resolveImportRow = async (row) => {
    const empCode = String(row.empCode || "").trim();
    const hostOrgName = String(row.hostOrganization || "").trim();
    const startDate = row.startDate;

    const missing = REQUIRED_IMPORT_COLUMNS.filter((c) => !String(row[c] || "").trim());
    if (missing.length) return { empCode, error: `Missing required field(s): ${missing.join(", ")}` };

    // empCode is unique per-org, not necessarily tenant-wide (§10.4 / enforceGroupUniqueEmpCodes
    // is opt-in) — an exact match count of 1 is required, never "take the first one", or a
    // colliding code could silently depute the wrong person.
    const matches = await Employee.find({ empCode }).select("_id firstname lastname organizationID").limit(2);
    if (matches.length === 0) return { empCode, error: "Employee not found" };
    if (matches.length > 1) return { empCode, error: "empCode is not unique — multiple employees found. Use Bulk Depute instead." };
    const employee = matches[0];

    const hostOrg = await Organization.findOne({ name: hostOrgName }).select("_id").lean();
    if (!hostOrg) return { empCode, error: `Organization "${hostOrgName}" not found` };

    let salaryOrgId = null;
    const salaryOrgName = String(row.salaryOrganization || "").trim();
    if (salaryOrgName) {
        const salaryOrg = await Organization.findOne({ name: salaryOrgName }).select("_id").lean();
        if (!salaryOrg) return { empCode, error: `Salary organization "${salaryOrgName}" not found` };
        salaryOrgId = salaryOrg._id;
    }

    return {
        empCode, employee, error: null,
        body: {
            employeeID: String(employee._id),
            toOrganizationID: String(hostOrg._id),
            salaryOrganizationID: salaryOrgId ? String(salaryOrgId) : null,
            startDate,
            endDate: row.endDate || null,
            reason: row.reason || "",
        },
    };
};

/** POST-shaped call into HandleAddDeputation without a real HTTP round trip. */
const callAddDeputation = async (req, body) => {
    const bridgeReq = {
        HRid: req.HRid, AdminId: req.AdminId, EMid: req.EMid, ORGID: req.ORGID, Role: req.Role,
        headers: req.headers || {}, ip: req.ip, socket: req.socket, body,
    };
    let capturedBody = null;
    const bridgeRes = { status() { return this; }, json(p) { capturedBody = p; return this; } };
    await HandleAddDeputation(bridgeReq, bridgeRes);
    return capturedBody;
};

export const HandleImportDeputations = async (req, res) => {
    try {
        const { deputations } = req.body;
        if (!Array.isArray(deputations) || deputations.length === 0) {
            return res.status(400).json({ success: false, message: "Invalid data format. Expected an array of deputations." });
        }

        // ── Phase 1: resolve + dry-run validate every row, write nothing ──────────
        const resolved = await Promise.all(deputations.map(resolveImportRow));

        // Batch-local overlap check — the same employee named on two rows with
        // overlapping windows would each dry-run clean against the DB alone.
        const batchWindows = new Map(); // employeeID -> [{start, end, rowIndex}]
        resolved.forEach((r, i) => {
            if (r.error || !r.employee) return;
            const empId = String(r.employee._id);
            const start = toUTCDate(r.body.startDate);
            const end = r.body.endDate ? toUTCDate(r.body.endDate) : null;
            const prior = batchWindows.get(empId) || [];
            const clash = prior.find((w) => windowsOverlap(start, end, w.start, w.end));
            if (clash) {
                r.error = `Overlaps another row for the same employee in this file (row ${clash.rowIndex + 2}).`;
            } else {
                prior.push({ start, end, rowIndex: i });
                batchWindows.set(empId, prior);
            }
        });

        const dryRunResults = await Promise.all(resolved.map(async (r) => {
            if (r.error) return r;
            const body = await callAddDeputation(req, { ...r.body, dryRun: true });
            if (!body?.success) return { ...r, error: body?.message || "Validation failed" };
            return r;
        }));

        const failures = dryRunResults
            .map((r, i) => ({ r, i }))
            .filter(({ r }) => r.error)
            .map(({ r, i }) => ({ identifier: r.empCode || `(row ${i + 2})`, reason: r.error }));

        if (failures.length > 0) {
            return res.status(200).json({
                success: false,
                message: `Import validation failed — ${failures.length} of ${deputations.length} row(s) have a problem. Nothing was imported; fix these and re-upload.`,
                details: { success: [], failed: failures },
            });
        }

        // ── Phase 2: every row is valid — write them for real, same order ─────────
        const results = { success: [], failed: [] };
        for (const r of dryRunResults) {
            const body = await callAddDeputation(req, r.body);
            if (body?.success) {
                results.success.push({ empCode: r.empCode, name: `${r.employee.firstname} ${r.employee.lastname || ""}`.trim() });
            } else {
                // Should not happen — Phase 1 validated this exact row — but a race between
                // the two phases (another request modifying the same employee) is possible,
                // so this is reported rather than silently swallowed.
                results.failed.push({ identifier: r.empCode, reason: body?.message || "Could not create deputation" });
            }
        }

        return res.status(200).json({
            success: true,
            message: `Import complete — ${results.success.length} deputed${results.failed.length ? `, ${results.failed.length} failed mid-import (see details)` : ""}.`,
            details: results,
        });
    } catch (err) {
        console.error("HandleImportDeputations error:", err);
        return res.status(500).json({ success: false, message: "Internal Server Error", error: err.message });
    }
};

// `getEffectiveOrgs` — the pre-Phase-1 compatibility wrapper over `resolveAssignmentForMonth`
// — dropped here in Phase 5 (docs/DEPUTATION.md §13/§14). Its last two callers
// (scripts/cleanupDuplicateSalaryCalcs.js, scripts/auditDeputationOverlaps.js) now call
// `resolveAssignmentForMonth` directly. Do not re-add it — use the resolver.
