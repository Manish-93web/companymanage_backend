/**
 * migrate-embedded-deputations.js — `Employee.deputations[]` → the `Deputation` collection
 *
 * Phase 1 of docs/DEPUTATION.md (§4.1, §13). Also writes the `EmployeeMovement` ledger row
 * for each deputation (§4.2).
 *
 *   node migrations/migrate-embedded-deputations.js            # dry-run (default)
 *   node migrations/migrate-embedded-deputations.js --fix      # apply
 *
 * Sweeps EVERY tenant database, not just the shared one.
 *
 * ── THE ONE RULE THIS MIGRATION FOLLOWS ─────────────────────────────────────────────
 * It must be a SEMANTIC NO-OP. Phase 1's exit criterion is byte-identical payroll, so
 * every migrated record has to resolve to exactly the org the embedded array resolved to.
 * That drives three decisions that would otherwise look like sloppiness:
 *
 *  1. THE OWNERSHIP AXES ARE SET TO TODAY'S BEHAVIOUR, NOT TO THE SCHEMA DEFAULTS.
 *     The model's defaults are the TARGET design for records created from Phase 2 on.
 *     Existing records get what the code does *now*, which is not the same thing:
 *
 *       leavePolicyOwner   → 'host'  (Leave.controller reads workingOrgID for leave
 *                                     types and the holiday calendar)
 *       attendanceOwner    → 'host'  (Attendance.controller reads workingOrgID)
 *       leaveApprovalOwner → 'home'  (HandleAllLeaves scopes on employee.organizationID —
 *                                     the host org never sees the request at all)
 *       appraisalOwner     → 'home'  (nothing in appraisals is deputation-aware)
 *
 *     Writing the schema defaults instead would hand Phase 2 a silent behaviour change on
 *     every pre-existing deputation, dressed up as a data migration.
 *
 *  2. DATES ARE COPIED VERBATIM — never normalised to UTC midnight. `HandleEndDeputation`
 *     used to store a time-bearing `endDate` (§12.7), and rounding one down to midnight
 *     narrows its window, which can flip resolution at a month boundary. Any such date is
 *     REPORTED instead, so it is a decision rather than a side effect.
 *
 *  3. THE SAME-TREE GUARD IS NOT RE-RUN. Every deputation in production names a salary org
 *     in a different organization tree (§12.8). Dropping or rewriting those rows to satisfy
 *     a rule they predate would lose live payroll routing. They migrate as-is and are
 *     listed in the report.
 *
 * Idempotent: each row carries `migratedFromEmbeddedID` under a unique index, so a re-run
 * updates rather than duplicates. The embedded array is left in place — deprecated and
 * read-only — so a rollback still has its data. Phase 5 drops it.
 */
import "dotenv/config";
import mongoose from "mongoose";
import { Employee } from "../models/Employee.model.js";
import { Organization } from "../models/Organization.model.js";
import { Deputation } from "../models/Deputation.model.js";
import { EmployeeMovement } from "../models/EmployeeMovement.model.js";
import { toOwnership } from "../controllers/Deputation.controller.js";
import { fetchEntireTreeIds } from "../utils/hierarchy.js";
import { forEachTenantDb } from "../utils/tenantSweep.js";
import { getTenantConn } from "../utils/tenantContext.js";

const FIX = process.argv.includes("--fix");

const idStr = (v) => (v?._id || v)?.toString() || null;
const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "open-ended");

/** True when the stored date carries a time, i.e. it is not UTC midnight. */
const isTimeBearing = (d) => !!d && new Date(d).getTime() % 86400000 !== 0;

// Today's behaviour, per the header. Deliberately NOT the model defaults.
const CURRENT_BEHAVIOUR_AXES = {
    leavePolicyOwner: "host",
    attendanceOwner: "host",
    leaveApprovalOwner: "home",
    appraisalOwner: "home",
};

const migrateOneDatabase = async () => {
    const dbName = getTenantConn()?.name || mongoose.connection.name;

    // Bring the collection's indexes in line with the schema before writing. Mongoose only
    // CREATES missing indexes on init — it never alters one whose options changed — so a
    // database that ran an earlier build of this migration would still carry the original
    // `sparse: true` unique index on `migratedFromEmbeddedID`. That index makes `null` a
    // duplicate, which means the second deputation ever created through the API fails with
    // E11000. syncIndexes drops it and builds the partial one. No-op once corrected.
    if (FIX) {
        const dropped = await Deputation.syncIndexes();
        if (dropped?.length) console.log(`   [${dbName}] rebuilt index(es): ${dropped.join(", ")}`);
        await EmployeeMovement.syncIndexes();
    }

    const employees = await Employee.find({ "deputations.0": { $exists: true } })
        .select("empCode firstname lastname organizationID deputations")
        .lean();

    const report = {
        dbName,
        employees: employees.length,
        created: 0,
        updated: 0,
        skippedNoOrg: [],
        crossTree: [],
        thirdPartyPayroll: [],
        timeBearingDates: [],
        internal: 0,
        ledgerRows: 0,
    };
    if (employees.length === 0) return report;

    // Org names for the report only.
    const orgIDs = new Set();
    for (const e of employees) {
        orgIDs.add(idStr(e.organizationID));
        for (const d of e.deputations || []) {
            orgIDs.add(idStr(d.toOrganizationID));
            orgIDs.add(idStr(d.salaryOrganizationID));
        }
    }
    const orgs = await Organization.find({ _id: { $in: [...orgIDs].filter(Boolean) } }).select("name").lean();
    const orgName = new Map(orgs.map((o) => [String(o._id), o.name]));
    const nameOf = (id) => (id ? orgName.get(String(id)) || `<${String(id).slice(-6)}>` : "—");

    const treeCache = new Map();
    const treeOf = async (orgID) => {
        if (!treeCache.has(orgID)) treeCache.set(orgID, await fetchEntireTreeIds(orgID));
        return treeCache.get(orgID);
    };

    for (const emp of employees) {
        const who = `${emp.empCode || "—"} ${emp.firstname || ""} ${emp.lastname || ""}`.trim();
        const homeOrganizationID = idStr(emp.organizationID);

        if (!homeOrganizationID) {
            // Nothing to snapshot as the legal employer, and `homeOrganizationID` is
            // required. Reported rather than guessed at.
            report.skippedNoOrg.push({ who, count: (emp.deputations || []).length });
            continue;
        }

        const tree = await treeOf(homeOrganizationID);

        for (const dep of emp.deputations || []) {
            const hostOrganizationID = idStr(dep.toOrganizationID);
            const salaryOrganizationID = idStr(dep.salaryOrganizationID);
            const ownership = toOwnership({ salaryOrganizationID, hostOrganizationID, homeOrganizationID });

            if (hostOrganizationID === homeOrganizationID) report.internal++;

            if (ownership.payrollOwner === "other") {
                report.thirdPartyPayroll.push({
                    who, window: `${day(dep.startDate)} → ${day(dep.endDate)}`,
                    home: nameOf(homeOrganizationID), pays: nameOf(ownership.payrollOrganizationID),
                });
            }

            // §12.8 — record it, do not reject it.
            const outOfTree = [hostOrganizationID, ownership.payrollOrganizationID]
                .filter(Boolean)
                .filter((o) => !tree.includes(o));
            if (outOfTree.length > 0) {
                report.crossTree.push({
                    who, window: `${day(dep.startDate)} → ${day(dep.endDate)}`,
                    home: nameOf(homeOrganizationID), outside: outOfTree.map(nameOf).join(", "),
                });
            }

            for (const [field, value] of [["startDate", dep.startDate], ["endDate", dep.endDate]]) {
                if (isTimeBearing(value)) {
                    report.timeBearingDates.push({ who, field, value: new Date(value).toISOString() });
                }
            }

            const doc = {
                employee: emp._id,
                homeOrganizationID,
                hostOrganizationID,
                ...ownership,
                ...CURRENT_BEHAVIOUR_AXES,
                startDate: dep.startDate,   // verbatim — see header note 2
                endDate: dep.endDate ?? null,
                reason: dep.reason || "",
                status: dep.status || "Active",
                createdBy: dep.createdBy || null,
                migratedFromEmbeddedID: dep._id,
            };

            const existing = await Deputation.findOne({ migratedFromEmbeddedID: dep._id }).select("_id").lean();

            if (!FIX) {
                if (existing) report.updated++; else report.created++;
                continue;
            }

            // create() on insert rather than an upsert, so the schema's validation and its
            // pre('validate') hook actually run — an upsert would happily write a
            // payrollOwner of 'other' with no org and put the employee in nobody's payroll.
            let saved;
            if (existing) {
                await Deputation.updateOne({ _id: existing._id }, { $set: doc });
                saved = existing;
                report.updated++;
            } else {
                saved = await Deputation.create(doc);
                report.created++;
            }

            // Keep the original authoring time rather than the migration's. `timestamps:
            // false` stops mongoose overwriting it right back.
            if (dep.createdAt) {
                await Deputation.updateOne({ _id: saved._id }, { $set: { createdAt: dep.createdAt } }, { timestamps: false });
            }

            // §4.2 ledger row, keyed on the detail record so it is upserted, not duplicated.
            await EmployeeMovement.updateOne(
                { detailModel: "Deputation", detailID: saved._id },
                {
                    $set: {
                        employee: emp._id,
                        movementType: "Deputation",
                        fromOrganizationID: homeOrganizationID,
                        toOrganizationID: hostOrganizationID,
                        effectiveDate: dep.startDate,
                        endDate: dep.endDate ?? null,
                        status: doc.status,
                        detailModel: "Deputation",
                        detailID: saved._id,
                        initiatedBy: dep.createdBy || null,
                        reason: dep.reason || "",
                    },
                },
                { upsert: true }
            );
            report.ledgerRows++;

            if (!saved.movementID) {
                const mv = await EmployeeMovement.findOne({ detailModel: "Deputation", detailID: saved._id }).select("_id").lean();
                if (mv) await Deputation.updateOne({ _id: saved._id }, { $set: { movementID: mv._id } });
            }
        }
    }

    return report;
};

const printReport = (r) => {
    console.log(`\n══ ${r.dbName} ══`);
    if (r.employees === 0) { console.log("   (no employees carry embedded deputations)"); return; }

    console.log(`   ${r.employees} employee(s) with embedded deputations`);
    console.log(`   ${FIX ? "created" : "would create"}: ${r.created}   ${FIX ? "updated" : "would update"}: ${r.updated}`);
    if (FIX) console.log(`   ledger rows written: ${r.ledgerRows}`);
    if (r.internal > 0) {
        console.log(`   ${r.internal} within-organization deputation(s) — host org == home org (§9.8). Not an error.`);
    }

    if (r.thirdPartyPayroll.length > 0) {
        console.log(`\n   ${r.thirdPartyPayroll.length} record(s) pay from a THIRD org → payrollOwner 'other' (§3.1):`);
        for (const t of r.thirdPartyPayroll) console.log(`     ${t.who.padEnd(30)} ${t.window}   ${t.home} → paid by ${t.pays}`);
    }

    if (r.crossTree.length > 0) {
        console.log(`\n   ⚠ ${r.crossTree.length} record(s) name an org OUTSIDE the home org's tree (§12.8).`);
        console.log(`     Migrated as-is — rewriting them would change live payroll routing. HR cannot`);
        console.log(`     currently EDIT these through the UI: guardDeputationWrite rejects the save.`);
        for (const c of r.crossTree) console.log(`     ${c.who.padEnd(30)} ${c.window}   home ${c.home}  outside: ${c.outside}`);
    }

    if (r.timeBearingDates.length > 0) {
        console.log(`\n   ⚠ ${r.timeBearingDates.length} date(s) carry a time instead of UTC midnight (§12.7).`);
        console.log(`     Copied verbatim: rounding one down narrows its window and can flip the org at a`);
        console.log(`     month boundary. Fix them deliberately if they are wrong, not as a side effect.`);
        for (const t of r.timeBearingDates) console.log(`     ${t.who.padEnd(30)} ${t.field} = ${t.value}`);
    }

    if (r.skippedNoOrg.length > 0) {
        console.log(`\n   ⚠ ${r.skippedNoOrg.length} employee(s) SKIPPED — no organizationID, so there is no legal`);
        console.log(`     employer to snapshot. Their deputations were not migrated:`);
        for (const s of r.skippedNoOrg) console.log(`     ${s.who}  (${s.count} deputation(s))`);
    }
};

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI || process.env.MONGO_URI);
    console.log(
        `Deputation migration — embedded array → Deputation collection\n` +
        `Mode: ${FIX ? "FIX (changes will be applied)" : "DRY-RUN (no changes)"}`
    );

    const reports = [];
    const { databases, failures } = await forEachTenantDb("deputation.migrate", async () => {
        reports.push(await migrateOneDatabase());
    });

    reports.forEach(printReport);

    const t = reports.reduce((a, r) => ({
        created: a.created + r.created,
        updated: a.updated + r.updated,
        crossTree: a.crossTree + r.crossTree.length,
        skipped: a.skipped + r.skippedNoOrg.length,
    }), { created: 0, updated: 0, crossTree: 0, skipped: 0 });

    console.log(
        `\n── TOTAL across ${databases} database(s)${failures ? `, ${failures} failed` : ""} ──\n` +
        `   ${t.created} ${FIX ? "created" : "to create"}   ${t.updated} ${FIX ? "updated" : "to update"}   ` +
        `${t.crossTree} cross-tree   ${t.skipped} skipped`
    );

    if (!FIX) {
        console.log(`\nRun with --fix to apply:\n  node migrations/migrate-embedded-deputations.js --fix`);
    } else {
        console.log(
            `\nNEXT — verify the migration resolved identically to the array it replaced:\n` +
            `  node scripts/auditDeputationOverlaps.js\n` +
            `Zero employee-month diffs is Phase 1's byte-identical exit criterion (DEPUTATION.md §13).`
        );
    }

    await mongoose.connection.close();
    process.exit(0);
};

run().catch(async (e) => {
    console.error("migrate-embedded-deputations failed:", e);
    try { await mongoose.connection.close(); } catch { /* already closed */ }
    process.exit(1);
});
