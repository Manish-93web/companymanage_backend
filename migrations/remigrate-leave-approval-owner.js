/**
 * remigrate-leave-approval-owner.js — set `leaveApprovalOwner` to the decided default
 *
 * docs/DEPUTATION.md §13 "Decided" item 1. Phase 2.
 *
 *   node migrations/remigrate-leave-approval-owner.js            # dry-run (default)
 *   node migrations/remigrate-leave-approval-owner.js --fix      # apply
 *
 * Sweeps every tenant database.
 *
 * ── WHY EXISTING RECORDS ARE TOUCHED AT ALL ─────────────────────────────────────────
 * The Phase 1 migration wrote `leaveApprovalOwner: 'home'` onto every record it created,
 * because Phase 1's exit criterion was byte-identical payroll and 'home' is what the code
 * did at the time (`HandleAllLeaves` scoped on `employee.organizationID`, so the host org
 * never saw the request).
 *
 * But no code path READ that field before Phase 2. So 'home' was never proven behaviour
 * worth preserving — it was an artifact of when the migration ran. Leaving those records
 * pinned to the old default while every new deputation gets 'both' would be an
 * inconsistency nobody chose, and it would be invisible: two employees deputed under
 * identical circumstances would route leave differently depending on which side of a
 * deploy they were created on.
 *
 * The change is strictly WIDENING — 'both' is the union of home and host, so no approver
 * who could act before loses the ability. That is why this is safe to apply in bulk.
 *
 * ── WHAT IT DELIBERATELY DOES NOT DO ────────────────────────────────────────────────
 * Only records still carrying the Phase 1 migration value are touched — identified by
 * `migratedFromEmbeddedID` being set AND the field still being 'home'. A record where
 * someone has since deliberately chosen 'home' or 'host' through the UI is left alone:
 * this migration corrects a default nobody picked, it does not overrule a human.
 */
import "dotenv/config";
import mongoose from "mongoose";
import { Deputation } from "../models/Deputation.model.js";
import { Employee } from "../models/Employee.model.js";
import { Organization } from "../models/Organization.model.js";
import { forEachTenantDb } from "../utils/tenantSweep.js";
import { getTenantConn } from "../utils/tenantContext.js";

const FIX = process.argv.includes("--fix");

// The value Phase 1's migration wrote, and the value §13 Decided 1 settled on.
const PHASE1_MIGRATION_VALUE = "home";
const DECIDED_DEFAULT = "both";

const idStr = (v) => (v?._id || v)?.toString() || null;
const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "open-ended");

const migrateOneDatabase = async () => {
    const dbName = getTenantConn()?.name || mongoose.connection.name;

    // Only Phase-1-migrated records still sitting on the old default.
    const candidates = await Deputation.find({
        migratedFromEmbeddedID: { $ne: null },
        leaveApprovalOwner: PHASE1_MIGRATION_VALUE,
    }).lean();

    const report = { dbName, updated: 0, rows: [], skippedDeliberate: 0 };

    // Anything migrated but NOT on the old default has been deliberately changed since —
    // counted and reported so "why didn't it move" has a visible answer.
    report.skippedDeliberate = await Deputation.countDocuments({
        migratedFromEmbeddedID: { $ne: null },
        leaveApprovalOwner: { $ne: PHASE1_MIGRATION_VALUE },
    });

    if (candidates.length === 0) return report;

    const empIDs = [...new Set(candidates.map((d) => idStr(d.employee)))];
    const employees = await Employee.find({ _id: { $in: empIDs } }).select("empCode firstname lastname").lean();
    const empByID = new Map(employees.map((e) => [idStr(e._id), e]));

    const orgIDs = [...new Set(candidates.flatMap((d) => [idStr(d.homeOrganizationID), idStr(d.hostOrganizationID)]).filter(Boolean))];
    const orgs = await Organization.find({ _id: { $in: orgIDs } }).select("name").lean();
    const orgByID = new Map(orgs.map((o) => [idStr(o._id), o.name]));
    const nameOf = (id) => (id ? orgByID.get(String(id)) || `<${String(id).slice(-6)}>` : "—");

    for (const dep of candidates) {
        const e = empByID.get(idStr(dep.employee));
        report.rows.push({
            who: `${e?.empCode || "—"} ${e?.firstname || ""} ${e?.lastname || ""}`.trim(),
            window: `${day(dep.startDate)} → ${day(dep.endDate)}`,
            home: nameOf(dep.homeOrganizationID),
            host: nameOf(dep.hostOrganizationID),
        });
    }

    if (FIX) {
        const res = await Deputation.updateMany(
            { _id: { $in: candidates.map((d) => d._id) } },
            { $set: { leaveApprovalOwner: DECIDED_DEFAULT } }
        );
        report.updated = res.modifiedCount ?? candidates.length;
    } else {
        report.updated = candidates.length;
    }

    return report;
};

const printReport = (r) => {
    console.log(`\n══ ${r.dbName} ══`);
    if (r.rows.length === 0) {
        console.log(`   (nothing on the old '${PHASE1_MIGRATION_VALUE}' default)`);
    } else {
        console.log(`   ${FIX ? "updated" : "would update"} ${r.updated} record(s): '${PHASE1_MIGRATION_VALUE}' → '${DECIDED_DEFAULT}'`);
        for (const row of r.rows) {
            console.log(`     ${row.who.padEnd(30)} ${row.window}   ${row.home} → ${row.host}`);
        }
    }
    if (r.skippedDeliberate > 0) {
        console.log(`   ${r.skippedDeliberate} migrated record(s) left alone — already changed from the Phase 1 default,`);
        console.log(`   i.e. somebody chose that value deliberately. This migration does not overrule a human.`);
    }
};

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI || process.env.MONGO_URI);
    console.log(
        `Deputation leaveApprovalOwner re-migration — '${PHASE1_MIGRATION_VALUE}' → '${DECIDED_DEFAULT}' (DEPUTATION.md §13 Decided 1)\n` +
        `Mode: ${FIX ? "FIX (changes will be applied)" : "DRY-RUN (no changes)"}`
    );

    const reports = [];
    const { databases, failures } = await forEachTenantDb("deputation.remigrate-leaveowner", async () => {
        reports.push(await migrateOneDatabase());
    });

    reports.forEach(printReport);
    const total = reports.reduce((a, r) => a + r.updated, 0);
    console.log(
        `\n── TOTAL across ${databases} database(s)${failures ? `, ${failures} failed` : ""} ──\n` +
        `   ${total} record(s) ${FIX ? "updated" : "to update"}`
    );
    if (!FIX && total > 0) {
        console.log(`\nRun with --fix to apply:\n  node migrations/remigrate-leave-approval-owner.js --fix`);
    }

    await mongoose.connection.close();
    process.exit(0);
};

run().catch(async (e) => {
    console.error("remigrate-leave-approval-owner failed:", e);
    try { await mongoose.connection.close(); } catch { /* already closed */ }
    process.exit(1);
});
