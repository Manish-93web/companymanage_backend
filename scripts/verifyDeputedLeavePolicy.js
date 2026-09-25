/**
 * verifyDeputedLeavePolicy.js — read-only, runs against live data.
 *
 * Checks the two defects fixed on 2026-09-05, both found on Anshu Saini (home SALON BASICS,
 * deputed to Salon India Technologies, `leavePolicyOwner: 'host'`):
 *
 *   1. `leaveApprovalMode` must be resolved from the employee's `leavePolicyOrgID`
 *      (docs/DEPUTATION.md §3), not from their home org and not from `Leave.organizationID`.
 *      Home was FinalApproval, host was ManagerApproval, so her Manager-Approved leave was
 *      dropped everywhere — calendar, reports, balance and payroll.
 *
 *   2. The attendance handlers' leave merge must be scoped by EMPLOYEE, not by org: a
 *      deputed-in employee's Leave rows carry their HOME org forever, so an org AND can
 *      never match them and the host org's calendar painted them Absent.
 *
 * Behaviour-neutrality for undeputed employees is asserted explicitly — that is the property
 * that makes this safe for payroll.
 *
 *   node scripts/verifyDeputedLeavePolicy.js
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import {
    getOnLeaveStatuses,
    getOnLeaveStatusesForEmployee,
    buildOnLeaveStatusResolverForEmployees,
    buildLeaveStatusMatchForEmployees,
} from "../utils/leaveStatus.js";
import { resolveAssignment } from "../utils/assignmentResolver.js";
import { computeMonthlyAttendanceForEmployees } from "../utils/monthlyAttendanceEngine.js";
import { WorkingHours } from "../models/WorkingHours.model.js";
import { Employee } from "../models/Employee.model.js";
import { Deputation } from "../models/Deputation.model.js";
import { Leave } from "../models/Leave.model.js";
import "../models/LeaveType.model.js"; // registers the schema the engine's Leave populate needs

dotenv.config();

let passed = 0, failed = 0;
const check = (label, actual, expected) => {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    console.log(`  ${ok ? "✅" : "❌"} ${label}`);
    if (!ok) console.log(`       expected ${JSON.stringify(expected)}\n       actual   ${JSON.stringify(actual)}`);
    ok ? passed++ : failed++;
};
const assertTrue = (label, cond) => check(label, !!cond, true);

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 20000 });
    console.log(`\nConnected to ${mongoose.connection.name}\n`);

    // ── Pick a live subject: an in-force deputation whose policy org runs a DIFFERENT
    //    leaveApprovalMode from the employee's home org. That mismatch is the whole bug.
    const deps = await Deputation.find({ status: { $in: ["Active", "Approved"] } }).lean();
    let subject = null;
    for (const dep of deps) {
        const emp = await Employee.findById(dep.employee).select("organizationID empCode firstname lastname").lean();
        if (!emp) continue;
        const resolved = await resolveAssignment(emp, new Date());
        if (!resolved?.isDeputed) continue;
        const homeMode = getOnLeaveStatuses(await WorkingHours.getActiveConfig(emp.organizationID));
        const policyMode = getOnLeaveStatuses(await WorkingHours.getActiveConfig(resolved.leavePolicyOrgID));
        if (JSON.stringify(homeMode) !== JSON.stringify(policyMode)) {
            subject = { emp, resolved, homeMode, policyMode };
            break;
        }
    }

    if (!subject) {
        console.log("No in-force deputation with a home/policy leaveApprovalMode mismatch in this DB.");
        console.log("Nothing to assert — the fix is a no-op here by construction.\n");
        await mongoose.connection.close();
        process.exit(0);
    }

    const { emp, resolved, homeMode, policyMode } = subject;
    const empIdStr = emp._id.toString();
    console.log(`Subject: ${emp.empCode} ${emp.firstname} ${emp.lastname || ""}`.trim());
    console.log(`  home org mode   : ${JSON.stringify(homeMode)}`);
    console.log(`  policy org mode : ${JSON.stringify(policyMode)}  (leavePolicyOrgID)\n`);

    console.log("T1 — the employee-keyed helpers follow leavePolicyOrgID, not the home org");
    check("getOnLeaveStatusesForEmployee = policy org's set", await getOnLeaveStatusesForEmployee(emp), policyMode);
    const resolver = await buildOnLeaveStatusResolverForEmployees([emp]);
    check("bulk resolver = policy org's set", resolver(emp._id), policyMode);
    assertTrue("…and it is NOT the home org's set (the defect)", JSON.stringify(resolver(emp._id)) !== JSON.stringify(homeMode));

    console.log("\nT2 — behaviour-neutral for an UNDEPUTED colleague in the same home org");
    const deputedIds = await Deputation.distinct("employee");
    const plain = await Employee.findOne({
        organizationID: emp.organizationID,
        status: "Active",
        _id: { $nin: deputedIds },
    }).select("organizationID empCode firstname").lean();
    if (plain) {
        check(`${plain.empCode} still resolves to the home-org set`, await getOnLeaveStatusesForEmployee(plain), homeMode);
    } else {
        console.log("  ⚠️  no undeputed Active colleague in that org to compare against — skipped");
    }

    console.log("\nT3 — mixed team partitions into an $or, single-mode team stays flat");
    if (plain) {
        const mixed = await buildLeaveStatusMatchForEmployees([emp, plain]);
        assertTrue("mixed modes → $or with 2 branches", Array.isArray(mixed.$or) && mixed.$or.length === 2);
        const flat = await buildLeaveStatusMatchForEmployees([plain]);
        check("single mode → flat status match, no employee constraint", flat, { status: { $in: homeMode } });
    }

    console.log("\nT4 — the monthly attendance engine renders an intermediate leave as L");
    // Find a leave of this employee whose status counts under the policy org but NOT under home.
    const candidate = await Leave.findOne({
        employee: emp._id,
        status: { $in: policyMode.filter(s => !homeMode.includes(s)) },
    }).sort({ startdate: -1 }).lean();

    if (!candidate) {
        console.log("  ⚠️  this employee has no leave sitting at an intermediate status — skipped");
    } else {
        const d = new Date(candidate.startdate);
        const m = d.getUTCMonth() + 1, y = d.getUTCFullYear();
        const empDoc = await Employee.findById(emp._id)
            .select("_id organizationID weeklyOffs firstname lastname empCode department designation workLocation joiningDate")
            .lean();
        const { results } = await computeMonthlyAttendanceForEmployees([empDoc], m, y);
        const dayKey = `${y}-${String(m).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
        const day = (results[0]?.dailyAttendance || []).find(x => {
            const xd = new Date(x.date);
            return `${xd.getUTCFullYear()}-${String(xd.getUTCMonth() + 1).padStart(2, "0")}-${String(xd.getUTCDate()).padStart(2, "0")}` === dayKey;
        });
        console.log(`  leave ${dayKey} status "${candidate.status}" → engine day status "${day?.status}"`);
        assertTrue(`${dayKey} renders as Leave, not Absent`, day?.status === "Leave" || day?.status === "Half-Leave");
    }

    console.log("\nT5 — an unknown employee falls back to the safe default set");
    const unknownResolver = await buildOnLeaveStatusResolverForEmployees([emp]);
    check("unresolvable id → FinalApproval", unknownResolver(new mongoose.Types.ObjectId()), getOnLeaveStatuses(null));
    check("empty input → FinalApproval", (await buildOnLeaveStatusResolverForEmployees([]))(empIdStr), getOnLeaveStatuses(null));

    console.log(`\n──────────────\n${failed ? "❌ FAILURES" : "✅ ALL PASS"}  —  ${passed} passed, ${failed} failed\n`);
    await mongoose.connection.close();
    process.exit(failed ? 1 : 0);
};

run().catch(async (err) => {
    console.error("Fatal:", err);
    await mongoose.connection.close().catch(() => {});
    process.exit(1);
});
