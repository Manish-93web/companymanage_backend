/**
 * TEMP diagnostic (read-only): why does a leave render as "L" on the attendance calendar?
 * Prints an employee's overlapping leaves + statuses, their org's leaveApprovalMode, and what
 * the resolver decides should count as "on leave".
 *   node scripts/diagnoseLeaveL.js "Hemant" 2026 6
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import { Employee } from "../models/Employee.model.js";
import { Leave } from "../models/Leave.model.js";
import { Organization } from "../models/Organization.model.js";
import { WorkingHours } from "../models/WorkingHours.model.js";
import { LeaveType } from "../models/LeaveType.model.js";
import { getOnLeaveStatuses } from "../utils/leaveStatus.js";
void LeaveType; // ensure schema is registered for populate

dotenv.config();
const [nameLike = "Hemant", year = "2026", month = "6"] = process.argv.slice(2);

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log(`DB: ${mongoose.connection.name}\n`);

    const emp = await Employee.findOne({
        $or: [{ firstname: new RegExp(nameLike, "i") }, { empCode: new RegExp(nameLike, "i") }],
    }).select("firstname lastname empCode organizationID").lean();
    if (!emp) { console.log("Employee not found for", nameLike); process.exit(0); }

    const org = await Organization.findById(emp.organizationID).select("name parentOrganization").lean();
    const cfg = await WorkingHours.getActiveConfig(emp.organizationID);
    const onLeave = getOnLeaveStatuses(cfg);

    console.log(`Employee : ${emp.firstname} ${emp.lastname} (${emp.empCode})`);
    console.log(`Org      : ${org?.name}  [${emp.organizationID}]  parent=${org?.parentOrganization || "none"}`);
    console.log(`WorkingHours config found: ${cfg ? "yes (org " + cfg.organizationID + ")" : "NONE"}`);
    console.log(`leaveApprovalMode: ${cfg?.leaveApprovalMode ?? "(unset → defaults to FinalApproval)"}`);
    console.log(`→ statuses that COUNT as L / taken: ${JSON.stringify(onLeave)}\n`);

    const y = Number(year), m = Number(month);
    const mStart = new Date(Date.UTC(y, m - 1, 1));
    const mEnd = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));
    const leaves = await Leave.find({
        employee: emp._id,
        $or: [
            { startdate: { $gte: mStart, $lte: mEnd } },
            { enddate: { $gte: mStart, $lte: mEnd } },
            { startdate: { $lte: mStart }, enddate: { $gte: mEnd } },
        ],
    }).populate("leaveType", "name").select("startdate enddate status isHalfDay leaveType organizationID").lean();

    console.log(`Leaves overlapping ${y}-${String(m).padStart(2, "0")}:  (${leaves.length})`);
    for (const l of leaves) {
        const counts = onLeave.includes(l.status);
        const d = (x) => new Date(x).toISOString().slice(0, 10);
        console.log(`  ${counts ? "🟩 L " : "⬜ A "} ${d(l.startdate)}→${d(l.enddate)}  ${(l.leaveType?.name || "?").padEnd(16)} status=${l.status.padEnd(16)} org=${l.organizationID}  ${counts ? "" : "(should NOT show L)"}`);
    }

    await mongoose.connection.close();
    process.exit(0);
};
run().catch(e => { console.error("FATAL:", e?.message || e); process.exit(1); });
