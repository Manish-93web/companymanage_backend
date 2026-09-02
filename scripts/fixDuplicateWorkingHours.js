/**
 * fixDuplicateWorkingHours.js — find (and optionally fix) organizations that have MORE THAN ONE
 * active WorkingHours config. `WorkingHours.getActiveConfig` already guards reads by taking the
 * newest (createdAt desc), but other code paths that build a plain `{orgId → config}` map from an
 * unsorted `find` can pick the WRONG duplicate. This enforces the same "newest wins" rule at rest.
 *
 *   node scripts/fixDuplicateWorkingHours.js          # DRY RUN — report only
 *   node scripts/fixDuplicateWorkingHours.js --fix     # deactivate all but the newest per org
 *
 * Non-destructive: "fix" only flips isActive:false on the stale duplicates (soft), never deletes.
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import { WorkingHours } from "../models/WorkingHours.model.js";
import { Organization } from "../models/Organization.model.js";

dotenv.config();
const APPLY = process.argv.includes("--fix");

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log(`DB: ${mongoose.connection.name}   mode: ${APPLY ? "FIX" : "DRY RUN"}\n`);

    const dupes = await WorkingHours.aggregate([
        { $match: { isActive: true } },
        { $group: { _id: "$organizationID", count: { $sum: 1 }, ids: { $push: "$_id" } } },
        { $match: { count: { $gt: 1 } } },
    ]);

    if (dupes.length === 0) { console.log("✅ No org has more than one active WorkingHours config."); await mongoose.connection.close(); process.exit(0); }

    let deactivated = 0;
    for (const d of dupes) {
        const org = d._id ? await Organization.findById(d._id).select("name").lean() : null;
        // Newest wins — same rule as getActiveConfig.
        const configs = await WorkingHours.find({ organizationID: d._id, isActive: true })
            .sort({ createdAt: -1 }).select("createdAt leaveApprovalMode").lean();
        const keep = configs[0];
        const stale = configs.slice(1);
        console.log(`⚠️  ${org?.name || "(no org)"}  [${d._id}] — ${configs.length} active configs`);
        console.log(`     KEEP  ${keep._id}  (newest ${keep.createdAt?.toISOString?.() || keep.createdAt}, leaveApprovalMode=${keep.leaveApprovalMode ?? "unset→FinalApproval"})`);
        for (const s of stale) {
            console.log(`     STALE ${s._id}  (${s.createdAt?.toISOString?.() || s.createdAt}, leaveApprovalMode=${s.leaveApprovalMode ?? "unset"})${APPLY ? "  → deactivating" : ""}`);
        }
        if (APPLY && stale.length) {
            await WorkingHours.updateMany({ _id: { $in: stale.map(s => s._id) } }, { $set: { isActive: false } });
            deactivated += stale.length;
        }
    }

    console.log(`\n${APPLY ? `✅ Deactivated ${deactivated} stale config(s) across ${dupes.length} org(s).` : `Found ${dupes.length} org(s) with duplicates. Re-run with --fix to deactivate the stale ones.`}`);
    await mongoose.connection.close();
    process.exit(0);
};
run().catch(e => { console.error("FATAL:", e?.message || e); process.exit(1); });
