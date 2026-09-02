// One-off cleanup: delete all July 2026 Attendance records for BiggPocket Fintech (BPFPL)
// and Aim Advisory Services (AASPL) — 67 employees total (55 + 12) — so the July import can
// be redone from scratch. Scoped strictly to July 2026; June (and any other month) is left
// untouched.
//
// Safe by default: running with no flags only COUNTS what would be deleted and does nothing
// else. Add --apply to actually delete.
//   node scripts/deleteBPFPLAASPLJulyAttendance.js            (dry run — counts only)
//   node scripts/deleteBPFPLAASPLJulyAttendance.js --apply    (actually deletes)
import mongoose from "mongoose";
import dotenv from "dotenv";
import { Attendance } from "../models/Attendance.model.js";
import { Employee } from "../models/Employee.model.js";
import { Organization } from "../models/Organization.model.js";

dotenv.config();

const APPLY = process.argv.includes("--apply");

const JULY_START = new Date("2026-07-01T00:00:00.000Z");
const AUGUST_START = new Date("2026-08-01T00:00:00.000Z");

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log(`DB: ${mongoose.connection.name}`);
    console.log(`Mode: ${APPLY ? "APPLY (will delete)" : "DRY RUN (counts only, nothing deleted)"}\n`);

    const bpfpl = await Organization.findOne({ name: /biggpocket fintech/i }).lean();
    const aaspl = await Organization.findOne({ name: /aim advisory/i }).lean();
    if (!bpfpl || !aaspl) {
        console.log("Could not find one or both organizations — aborting.");
        return;
    }

    const bpfplEmpIds = (await Employee.find({ organizationID: bpfpl._id }).select("_id").lean()).map(e => e._id);
    const aasplEmpIds = (await Employee.find({ organizationID: aaspl._id }).select("_id").lean()).map(e => e._id);
    const allEmpIds = [...bpfplEmpIds, ...aasplEmpIds];

    console.log(`BPFPL employees: ${bpfplEmpIds.length}`);
    console.log(`AASPL employees: ${aasplEmpIds.length}`);
    console.log(`Total: ${allEmpIds.length}\n`);

    const filter = {
        employee: { $in: allEmpIds },
        date: { $gte: JULY_START, $lt: AUGUST_START },
    };

    const bpfplCount = await Attendance.countDocuments({ employee: { $in: bpfplEmpIds }, date: { $gte: JULY_START, $lt: AUGUST_START } });
    const aasplCount = await Attendance.countDocuments({ employee: { $in: aasplEmpIds }, date: { $gte: JULY_START, $lt: AUGUST_START } });
    console.log(`July 2026 Attendance records — BPFPL: ${bpfplCount}, AASPL: ${aasplCount}, Total: ${bpfplCount + aasplCount}`);

    if (!APPLY) {
        console.log("\nDry run only — nothing deleted. Re-run with --apply to actually delete these records.");
        await mongoose.disconnect();
        return;
    }

    const result = await Attendance.deleteMany(filter);
    console.log(`\nDeleted ${result.deletedCount} Attendance record(s) for July 2026 (BPFPL + AASPL).`);
    console.log("June (and any other month) was left untouched.");

    await mongoose.disconnect();
};

run().catch(e => { console.error(e); process.exit(1); });
