/**
 * verifyLeaveApprovalMode.js — end-to-end regression for the per-org Leave Approval Finality
 * feature (WorkingHours.leaveApprovalMode) across the CROSS-COMPANY / GROUP-COMPANY hierarchy.
 *
 *   node scripts/verifyLeaveApprovalMode.js      (or: npm run verify:leave-mode)
 *
 * It drives the ACTUAL exported code — WorkingHours.getActiveConfig (ancestor fallback),
 * buildOnLeaveStatusResolver, getOnLeaveStatuses, and the salary engine's calculateLeaveDays —
 * against real Mongo, using EPHEMERAL orgs/configs that are deleted in a finally block.
 *
 * Scenario tree (all ephemeral, marker-tagged):
 *   GROUP (parent, has WorkingHours)  ─┬─ CHILD  (employee lives here; usually inherits GROUP)
 *   OTHERCO (separate company)         │        (the cross-company reporting manager's org)
 *
 * Proves:
 *   1. Group→child cascade: CHILD with no own config inherits GROUP's leaveApprovalMode.
 *   2. Both modes flip the L-vs-A / salary decision (Manager Approved counts only in ManagerApproval).
 *   3. Child override wins over the group default.
 *   4. Cross-company: the policy follows the EMPLOYEE's org, never the approver's.
 */

import mongoose from "mongoose";
import dotenv from "dotenv";
import { Organization } from "../models/Organization.model.js";
import { WorkingHours } from "../models/WorkingHours.model.js";
import { memoryCache } from "../utils/cache.js";
import {
    getOnLeaveStatuses,
    buildOnLeaveStatusResolver,
    buildLeaveStatusMatch,
} from "../utils/leaveStatus.js";
import { calculateLeaveDays } from "../utils/salaryEngine.js";

dotenv.config();

const MARK = "__LAM_VERIFY__";
let pass = 0, fail = 0;
const created = { orgs: [], whc: [] };

const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (a) => [...a].sort();

function check(label, actual, expected) {
    const ok = eq(actual, expected);
    console.log(`  ${ok ? "✅" : "❌"} ${label}${ok ? "" : `  →  got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`}`);
    ok ? pass++ : fail++;
}

// A single mid-month full-day leave, one per workflow status. leaveType paid.
const MONTH_START = new Date(Date.UTC(2026, 6, 1));
const MONTH_END = new Date(Date.UTC(2026, 6, 31, 23, 59, 59, 999));
const leaveOfStatus = (status, orgID) => ({
    status,
    organizationID: orgID,
    startdate: new Date(Date.UTC(2026, 6, 15)),
    enddate: new Date(Date.UTC(2026, 6, 15)),
    isHalfDay: false,
    leaveType: { isPaid: true, name: "CL" },
});
const leaveDays = (leave, onLeaveStatuses) =>
    calculateLeaveDays([leave], MONTH_START, MONTH_END, [], [], onLeaveStatuses).totalLeaveDays;

// Clear the 15-min getActiveConfig cache for every ephemeral org (child keys cache the
// inherited parent config, so they must be cleared too whenever any config changes).
function clearCaches() {
    for (const o of created.orgs) memoryCache.delete(`WorkingHours:${o._id}`);
}

async function makeOrg(label, parentId = null) {
    const org = await Organization.create({
        name: `${MARK} ${label}`,
        description: MARK,
        OrganizationURL: `https://lam-verify.local/${label}`,
        OrganizationMail: `${label}@lam-verify.local`,
        orgType: new mongoose.Types.ObjectId(), // presence-only ref; existence not required
        parentOrganization: parentId,
    });
    created.orgs.push(org);
    return org;
}
async function setMode(orgId, mode) {
    let doc = await WorkingHours.findOne({ organizationID: orgId, isActive: true });
    if (doc) {
        doc.leaveApprovalMode = mode;
        await doc.save();
    } else {
        doc = await WorkingHours.create({ organizationID: orgId, standardWorkingHours: 9, leaveApprovalMode: mode, isActive: true });
        created.whc.push(doc);
    }
    clearCaches();
    return doc;
}
async function removeConfig(orgId) {
    await WorkingHours.deleteMany({ organizationID: orgId });
    clearCaches();
}

async function run() {
    if (!process.env.MONGODB_URI) { console.error("MONGODB_URI required"); process.exit(1); }
    await mongoose.connect(process.env.MONGODB_URI);
    console.log(`\nConnected to ${mongoose.connection.name}\n`);

    // Pre-clean any leftovers from a previously-crashed run (avoids unique-index collisions).
    const stale = await Organization.find({ description: MARK }).select("_id");
    if (stale.length) {
        const staleIds = stale.map(o => o._id);
        await WorkingHours.deleteMany({ organizationID: { $in: staleIds } });
        await Organization.deleteMany({ _id: { $in: staleIds } });
        console.log(`Pre-cleaned ${staleIds.length} stale marker orgs.\n`);
    }

    try {
        const GROUP = await makeOrg("GROUP");
        const CHILD = await makeOrg("CHILD", GROUP._id);
        const OTHERCO = await makeOrg("OTHERCO");
        console.log(`Ephemeral tree: GROUP=${GROUP._id}  CHILD(parent=GROUP)=${CHILD._id}  OTHERCO=${OTHERCO._id}\n`);

        // ── T1: Group→Child cascade, ManagerApproval ─────────────────────────────
        console.log("T1 — CHILD (no own config) inherits GROUP=ManagerApproval");
        await setMode(GROUP._id, "ManagerApproval");
        await removeConfig(CHILD._id);
        const cfgChild = await WorkingHours.getActiveConfig(CHILD._id);
        check("getActiveConfig(CHILD) resolves to GROUP's doc", String(cfgChild?.organizationID), String(GROUP._id));
        check("inherited mode = ManagerApproval", cfgChild?.leaveApprovalMode, "ManagerApproval");
        let resolve = await buildOnLeaveStatusResolver([CHILD._id]);
        check("resolver(CHILD) includes 'Manager Approved'", sorted(resolve(CHILD._id)), sorted(["Manager Approved", "HR Approved", "Approved"]));
        check("salary counts a Manager-Approved leave (1 day)", leaveDays(leaveOfStatus("Manager Approved"), resolve(CHILD._id)), 1);

        // ── T2: Group flips to FinalApproval ─────────────────────────────────────
        console.log("\nT2 — GROUP flips to FinalApproval (two-step)");
        await setMode(GROUP._id, "FinalApproval");
        resolve = await buildOnLeaveStatusResolver([CHILD._id]);
        check("resolver(CHILD) = ['Approved'] only", sorted(resolve(CHILD._id)), ["Approved"]);
        check("Manager-Approved leave now counts 0 days", leaveDays(leaveOfStatus("Manager Approved"), resolve(CHILD._id)), 0);
        check("fully-Approved leave still counts 1 day", leaveDays(leaveOfStatus("Approved"), resolve(CHILD._id)), 1);

        // ── T3: Child override beats group default (both directions) ─────────────
        console.log("\nT3 — CHILD's own config overrides GROUP");
        await setMode(GROUP._id, "FinalApproval");
        await setMode(CHILD._id, "ManagerApproval");
        resolve = await buildOnLeaveStatusResolver([CHILD._id]);
        check("CHILD override=ManagerApproval wins over GROUP=FinalApproval", resolve(CHILD._id).includes("Manager Approved"), true);
        await setMode(GROUP._id, "ManagerApproval");
        await setMode(CHILD._id, "FinalApproval");
        resolve = await buildOnLeaveStatusResolver([CHILD._id]);
        check("CHILD override=FinalApproval wins over GROUP=ManagerApproval", sorted(resolve(CHILD._id)), ["Approved"]);

        // ── T4: Cross-company — policy follows the EMPLOYEE, not the approver ─────
        console.log("\nT4 — cross-company: manager in OTHERCO, employee in CHILD");
        await setMode(CHILD._id, "FinalApproval");   // employee's org policy
        await setMode(OTHERCO._id, "ManagerApproval"); // approver's org policy (must be ignored)
        resolve = await buildOnLeaveStatusResolver([CHILD._id, OTHERCO._id]);
        check("employee(CHILD) governed by CHILD policy = ['Approved']", sorted(resolve(CHILD._id)), ["Approved"]);
        check("approver(OTHERCO) policy differs (ManagerApproval) — proving orgs are independent", resolve(OTHERCO._id).includes("Manager Approved"), true);
        check("a Manager-Approved leave for the CHILD employee counts 0 despite ManagerApproval approver", leaveDays(leaveOfStatus("Manager Approved"), resolve(CHILD._id)), 0);

        // ── T5: aggregation match helper partitions orgs by mode (used by trend/team reports) ──
        console.log("\nT5 — buildLeaveStatusMatch partitions mixed-mode orgs for $match");
        await setMode(CHILD._id, "ManagerApproval");
        await setMode(OTHERCO._id, "FinalApproval");
        const m = await buildLeaveStatusMatch([CHILD._id, OTHERCO._id]);
        check("mixed modes → $or with 2 branches", Array.isArray(m.$or) && m.$or.length === 2, true);
        const branchFor = (orgId) => (m.$or || []).find(b => (b.organizationID?.$in || []).some(x => String(x) === String(orgId)));
        check("CHILD branch = ManagerApproval set", sorted(branchFor(CHILD._id)?.status?.$in || []), sorted(["Manager Approved", "HR Approved", "Approved"]));
        check("OTHERCO branch = FinalApproval set", branchFor(OTHERCO._id)?.status?.$in || [], ["Approved"]);
        const m1 = await buildLeaveStatusMatch([CHILD._id]);
        check("single mode → collapses to a flat status match (no $or)", m1.$or === undefined && sorted(m1.status?.$in || []), sorted(["Manager Approved", "HR Approved", "Approved"]));

        // ── Sanity: pure helper direct ───────────────────────────────────────────
        console.log("\nT6 — getOnLeaveStatuses pure mapping");
        check("null config → FinalApproval default", getOnLeaveStatuses(null), ["Approved"]);
        check("ManagerApproval config", sorted(getOnLeaveStatuses({ leaveApprovalMode: "ManagerApproval" })), sorted(["Manager Approved", "HR Approved", "Approved"]));

        console.log(`\n──────────────\n${fail === 0 ? "✅ ALL PASS" : "❌ FAILURES"}  —  ${pass} passed, ${fail} failed\n`);
    } finally {
        // Cleanup — delete every ephemeral doc we created.
        const orgIds = created.orgs.map(o => o._id);
        await WorkingHours.deleteMany({ organizationID: { $in: orgIds } });
        await Organization.deleteMany({ _id: { $in: orgIds } });
        clearCaches();
        console.log(`Cleaned up ${orgIds.length} orgs + their WorkingHours.`);
        await mongoose.connection.close();
    }
    process.exit(fail === 0 ? 0 : 1);
}

run().catch(async (err) => {
    console.error("FATAL:", err?.message || err);
    try {
        const orgIds = created.orgs.map(o => o._id);
        if (orgIds.length) {
            await WorkingHours.deleteMany({ organizationID: { $in: orgIds } });
            await Organization.deleteMany({ _id: { $in: orgIds } });
        }
        await mongoose.connection.close();
    } catch { /* ignore */ }
    process.exit(1);
});
