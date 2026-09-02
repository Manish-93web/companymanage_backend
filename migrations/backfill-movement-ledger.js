/**
 * backfill-movement-ledger.js — `TransferHistory` → `EmployeeMovement`
 *
 * Phase 1 of docs/DEPUTATION.md (§4.2). The deputation half of the ledger is written by
 * `migrate-embedded-deputations.js`; this fills in the transfers, so "my movement history"
 * and the HR movement register are complete from the first day they exist rather than
 * showing only what happened after the feature shipped.
 *
 *   node migrations/backfill-movement-ledger.js            # dry-run (default)
 *   node migrations/backfill-movement-ledger.js --fix      # apply
 *
 * Sweeps every tenant database.
 *
 * ── SAFE TO RE-RUN, AND SAFE TO IGNORE ──────────────────────────────────────────────
 * The ledger is DERIVED: `TransferHistory` stays the source of truth and is never
 * modified here except for its new `movementID` pointer. Rows are upserted on
 * (detailModel, detailID), which carries a unique index, so re-running updates in place.
 * If the ledger is ever wrong, deleting every `EmployeeMovement` row and re-running both
 * backfills rebuilds it exactly.
 *
 * ── ONE MAPPING WORTH KNOWING ───────────────────────────────────────────────────────
 * `TransferHistory.transferType` used to allow 'Deputation' and 'Repatriation'. Those
 * values were decorative — no code path could produce them, because a deputation does not
 * replace the primary assignment and so was never a TransferHistory row — and Phase 1
 * removed them from the enum. If any row in the database still carries one, it is REPORTED
 * rather than silently mapped: it would mean something did write it, which is a finding,
 * not a data-cleaning task.
 */
import "dotenv/config";
import mongoose from "mongoose";
import { TransferHistory } from "../models/TransferHistory.model.js";
import { EmployeeMovement } from "../models/EmployeeMovement.model.js";
import { forEachTenantDb } from "../utils/tenantSweep.js";
import { getTenantConn } from "../utils/tenantContext.js";

const FIX = process.argv.includes("--fix");

// 'Lateral' is what this codebase calls a plain transfer; the ledger's vocabulary (§2)
// calls it 'Transfer'. Promotion and Demotion carry across unchanged.
const MOVEMENT_TYPE_OF = { Lateral: "Transfer", Promotion: "Promotion", Demotion: "Demotion" };

const backfillOneDatabase = async () => {
    const dbName = getTenantConn()?.name || mongoose.connection.name;

    const transfers = await TransferHistory.find({})
        .select([
            "employee", "transferType", "status",
            "fromOrganizationID", "toOrganizationID",
            "fromDepartmentPath", "toDepartmentPath", "fromDesignationPath", "toDesignationPath",
            "effectiveDate", "transferDate",
            "transferredBy", "transferredByName", "reason", "remarks", "movementID",
        ].join(" "))
        .lean();

    const report = { dbName, transfers: transfers.length, created: 0, updated: 0, unexpectedType: [] };
    if (transfers.length === 0) return report;

    for (const t of transfers) {
        const movementType = MOVEMENT_TYPE_OF[t.transferType];
        if (!movementType) {
            // 'Deputation' / 'Repatriation' / anything unrecognised. Do not guess.
            report.unexpectedType.push({ id: String(t._id), type: t.transferType || "(unset)" });
            continue;
        }

        const existing = await EmployeeMovement.findOne({ detailModel: "TransferHistory", detailID: t._id }).select("_id").lean();

        if (!FIX) {
            if (existing) report.updated++; else report.created++;
            continue;
        }

        await EmployeeMovement.updateOne(
            { detailModel: "TransferHistory", detailID: t._id },
            {
                $set: {
                    employee: t.employee,
                    movementType,
                    fromOrganizationID: t.fromOrganizationID || null,
                    toOrganizationID: t.toOrganizationID || null,
                    fromDepartmentPath: t.fromDepartmentPath || "",
                    toDepartmentPath: t.toDepartmentPath || "",
                    fromDesignationPath: t.fromDesignationPath || "",
                    toDesignationPath: t.toDesignationPath || "",
                    // A transfer replaces the primary assignment, so it has no end date (§2).
                    effectiveDate: t.effectiveDate || t.transferDate || null,
                    endDate: null,
                    status: t.status || "Completed",
                    detailModel: "TransferHistory",
                    detailID: t._id,
                    initiatedBy: t.transferredBy || null,
                    initiatedByName: t.transferredByName || "",
                    reason: t.reason || "",
                    remarks: t.remarks || "",
                },
            },
            { upsert: true, setDefaultsOnInsert: true }
        );
        if (existing) report.updated++; else report.created++;

        if (!t.movementID) {
            const mv = existing || await EmployeeMovement.findOne({ detailModel: "TransferHistory", detailID: t._id }).select("_id").lean();
            if (mv) await TransferHistory.updateOne({ _id: t._id }, { $set: { movementID: mv._id } });
        }
    }

    return report;
};

const printReport = (r) => {
    console.log(`\n══ ${r.dbName} ══`);
    if (r.transfers === 0) { console.log("   (no transfer history)"); return; }
    console.log(`   ${r.transfers} transfer(s)`);
    console.log(`   ${FIX ? "created" : "would create"}: ${r.created}   ${FIX ? "updated" : "would update"}: ${r.updated}`);

    if (r.unexpectedType.length > 0) {
        console.log(`\n   ⚠ ${r.unexpectedType.length} row(s) carry a transferType with no ledger mapping —`);
        console.log(`     NOT backfilled. 'Deputation'/'Repatriation' here would mean something wrote a`);
        console.log(`     value no code path was supposed to produce; investigate before mapping it.`);
        for (const u of r.unexpectedType) console.log(`     ${u.id}  type=${u.type}`);
    }
};

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI || process.env.MONGO_URI);
    console.log(
        `Movement ledger backfill — TransferHistory → EmployeeMovement\n` +
        `Mode: ${FIX ? "FIX (changes will be applied)" : "DRY-RUN (no changes)"}`
    );

    const reports = [];
    const { databases, failures } = await forEachTenantDb("movement.backfill", async () => {
        reports.push(await backfillOneDatabase());
    });

    reports.forEach(printReport);

    const t = reports.reduce((a, r) => ({
        created: a.created + r.created,
        updated: a.updated + r.updated,
        odd: a.odd + r.unexpectedType.length,
    }), { created: 0, updated: 0, odd: 0 });

    console.log(
        `\n── TOTAL across ${databases} database(s)${failures ? `, ${failures} failed` : ""} ──\n` +
        `   ${t.created} ${FIX ? "created" : "to create"}   ${t.updated} ${FIX ? "updated" : "to update"}   ` +
        `${t.odd} unmapped`
    );
    if (!FIX) console.log(`\nRun with --fix to apply:\n  node migrations/backfill-movement-ledger.js --fix`);

    await mongoose.connection.close();
    process.exit(0);
};

run().catch(async (e) => {
    console.error("backfill-movement-ledger failed:", e);
    try { await mongoose.connection.close(); } catch { /* already closed */ }
    process.exit(1);
});
