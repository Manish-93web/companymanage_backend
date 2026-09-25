/**
 * cleanupOrphanLeaveOverrides.js — find (and optionally fix) Attendance docs whose
 * overrideStatus is 'Leave-Adjust' but which are NOT backed by an actual "on-leave" leave
 * (per the employee's org leaveApprovalMode) covering that date. These orphans render as a
 * bogus "L" on the attendance calendar (e.g. a day whose leave was later Rejected/left Pending).
 *
 *   node scripts/cleanupOrphanLeaveOverrides.js                 # DRY RUN
 *   node scripts/cleanupOrphanLeaveOverrides.js --fix           # apply
 *   node scripts/cleanupOrphanLeaveOverrides.js --org <id>      # limit to one org
 *
 * Fix policy (non-destructive-ish):
 *   - doc has real punches (logs.length>0) → just clear overrideStatus (keep the attendance)
 *   - doc is a pure override shell (logs=0)  → delete it (day falls back to its natural status)
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import { Employee } from "../models/Employee.model.js";
import { Attendance } from "../models/Attendance.model.js";
import { Leave } from "../models/Leave.model.js";
import { buildOnLeaveStatusResolverForEmployees } from "../utils/leaveStatus.js";

dotenv.config();
const APPLY = process.argv.includes("--fix");
const orgArgIdx = process.argv.indexOf("--org");
const ORG = orgArgIdx > -1 ? process.argv[orgArgIdx + 1] : null;

const dayKey = (d) => new Date(d).toISOString().slice(0, 10);

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log(`DB: ${mongoose.connection.name}   mode: ${APPLY ? "FIX" : "DRY RUN"}${ORG ? `   org: ${ORG}` : ""}\n`);

    // 1. All Leave-Adjust override attendance docs (optionally org-scoped via its employees).
    let empFilter = {};
    if (ORG) {
        const empIds = await Employee.find({ organizationID: ORG }).distinct("_id");
        empFilter = { employee: { $in: empIds } };
    }
    const overrides = await Attendance.find({ overrideStatus: "Leave-Adjust", ...empFilter })
        .select("employee date logs").lean();
    if (overrides.length === 0) { console.log("No 'Leave-Adjust' override records found."); await mongoose.connection.close(); process.exit(0); }

    // 2. Resolve each involved employee's org + on-leave status set (hierarchy-aware).
    const empIds = [...new Set(overrides.map(o => o.employee.toString()))];
    const emps = await Employee.find({ _id: { $in: empIds } }).select("organizationID empCode firstname").lean();
    const empLabel = new Map(emps.map(e => [e._id.toString(), `${e.empCode || ""} ${e.firstname || ""}`.trim()]));
    // Per-EMPLOYEE: a deputed employee's on-leave statuses come from their `leavePolicyOrgID`.
    // This script DELETES overrides that look orphaned, so resolving the wrong status set here
    // would drop overrides that are in fact backed by a counting leave.
    const resolver = await buildOnLeaveStatusResolverForEmployees(emps);

    // 3. Pull each employee's on-leave leaves once, index day-covered set per employee.
    const leaves = await Leave.find({ employee: { $in: empIds } })
        .select("employee startdate enddate status").lean();
    const coveredByEmp = new Map(); // empId → Set<'YYYY-MM-DD'>
    for (const l of leaves) {
        const eid = l.employee.toString();
        if (!resolver(eid).includes(l.status)) continue; // only count on-leave statuses
        if (!coveredByEmp.has(eid)) coveredByEmp.set(eid, new Set());
        const set = coveredByEmp.get(eid);
        let cur = new Date(Date.UTC(new Date(l.startdate).getUTCFullYear(), new Date(l.startdate).getUTCMonth(), new Date(l.startdate).getUTCDate()));
        const end = new Date(l.enddate);
        while (cur <= end) { set.add(dayKey(cur)); cur.setUTCDate(cur.getUTCDate() + 1); }
    }

    // 4. Flag overrides with no covering on-leave leave.
    const orphans = overrides.filter(o => !(coveredByEmp.get(o.employee.toString())?.has(dayKey(o.date))));
    const toDelete = orphans.filter(o => !(o.logs?.length > 0));
    const toClear  = orphans.filter(o => o.logs?.length > 0);

    console.log(`Total Leave-Adjust overrides : ${overrides.length}`);
    console.log(`Orphaned (no approved leave) : ${orphans.length}   → delete shells: ${toDelete.length}, clear-override on punched: ${toClear.length}\n`);
    const byEmp = {};
    for (const o of orphans) { const k = empLabel.get(o.employee.toString()) || o.employee; (byEmp[k] ||= []).push(dayKey(o.date)); }
    for (const [emp, days] of Object.entries(byEmp).sort()) console.log(`  ${emp.padEnd(22)} ${days.sort().join(", ")}`);

    if (APPLY && orphans.length) {
        if (toDelete.length) await Attendance.deleteMany({ _id: { $in: toDelete.map(o => o._id) } });
        if (toClear.length)  await Attendance.updateMany({ _id: { $in: toClear.map(o => o._id) } }, { $unset: { overrideStatus: "" } });
        console.log(`\n✅ Deleted ${toDelete.length} shell override(s), cleared override on ${toClear.length} punched day(s).`);
    } else if (orphans.length) {
        console.log(`\nRe-run with --fix to remove these orphaned overrides.`);
    }
    await mongoose.connection.close();
    process.exit(0);
};
run().catch(e => { console.error("FATAL:", e?.message || e); process.exit(1); });
