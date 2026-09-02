/**
 * migrate-employee-salary-override.js — `Employee.salaryOrganizationID` → a `Deputation` row
 *
 * Phase 5 of docs/DEPUTATION.md (§13, "Migrate then drop" — decided by the user
 * 2026-08-09 rather than the original Phase 1-era plan of dropping the field outright).
 *
 *   node migrations/migrate-employee-salary-override.js            # dry-run (default)
 *   node migrations/migrate-employee-salary-override.js --fix      # apply
 *
 * Sweeps EVERY tenant database, not just the shared one.
 *
 * ── WHAT THIS REPLACES ───────────────────────────────────────────────────────────────
 * `Employee.salaryOrganizationID` was a field-level override: set it, and
 * `utils/assignmentResolver.js`'s `undeputed()` fallback routed that employee's payroll to
 * it — permanently, unconditionally, for every month past or future — with no approval,
 * no audit trail, no host-org visibility, and no window. It bypassed the entire
 * deputation ledger this project spent four phases building. `HandleSetPermanentSalaryOrg`
 * (Deputation.controller.js) and the "Perm. Org" button/dialog on the Deputations page are
 * its only UI.
 *
 * ── THE ONE RULE THIS MIGRATION FOLLOWS ─────────────────────────────────────────────
 * Same discipline as Phase 1's `migrate-embedded-deputations.js`: SEMANTIC NO-OP. Every
 * employee with an override must resolve to exactly the same payroll org after this runs
 * as before — nothing more.
 *
 *  1. WITHIN-ORGANIZATION, NOT A REAL DEPUTATION. The override never moved anyone's
 *     workplace — only payroll. So `hostOrganizationID = homeOrganizationID =
 *     employee.organizationID` (§9.8's within-org shape), and `toOwnership()` (the exact
 *     function `HandleAddDeputation` itself uses) derives `payrollOwner`/
 *     `payrollOrganizationID` from the override the same way the API always has.
 *
 *  2. OPEN FROM THE FLOOR, NEVER-ENDING. The raw field had no window — it applied to every
 *     month ever resolved, retroactively and going forward, because there was no date to
 *     check. `startDate` is pinned to SENTINEL_FLOOR (2000-01-01, the same "no payroll
 *     predates this" floor `SalaryReports.controller.js` already uses as MIN_PAYROLL_YEAR),
 *     `endDate: null`.
 *
 *  3. A REAL DEPUTATION ALWAYS WINS OVER THIS ONE, AUTOMATICALLY. The resolver's
 *     `selectInForce` rule is "whichever started LAST is in force" (§5.2). Every genuine
 *     deputation in this system starts in 2026 or later, so it always outranks a
 *     SENTINEL_FLOOR row for any month it actually covers — exactly mirroring the old
 *     code, where the override was only ever consulted in `undeputed()`, i.e. only when NO
 *     real deputation was in force. No manual conflict handling needed; the existing
 *     resolution rule already produces the right answer once both records exist.
 *
 * Idempotent: `{ employee, migratedFromEmployeeSalaryOverride: true }` identifies the row a
 * re-run should update rather than duplicate — an employee has at most one override (a
 * single scalar field, not a list), so no separate unique index is needed the way the
 * embedded-array migration required one.
 *
 * Deliberately does NOT touch `Employee.salaryOrganizationID` itself, `HandleSetPermanentSalaryOrg`,
 * or the "Perm. Org" UI. Those are a SEPARATE, later change — dropped only after this has
 * been run with --fix in every environment and verified (see the printed next-step). Removing
 * the field or the endpoint before that would make the override silently disappear for
 * anyone this migration has not yet reached.
 */
import "dotenv/config";
import mongoose from "mongoose";
import { Employee } from "../models/Employee.model.js";
import { Organization } from "../models/Organization.model.js";
import { Deputation } from "../models/Deputation.model.js";
import { toOwnership } from "../controllers/Deputation.controller.js";
import { forEachTenantDb } from "../utils/tenantSweep.js";
import { getTenantConn } from "../utils/tenantContext.js";

const FIX = process.argv.includes("--fix");

// "No payroll predates this" — the same floor SalaryReports.controller.js's
// MIN_PAYROLL_YEAR uses. Not employee.joiningDate: the raw field applied unconditionally
// regardless of when it was set, and joiningDate can be missing on older records.
const SENTINEL_FLOOR = new Date("2000-01-01T00:00:00.000Z");

const idStr = (v) => (v?._id || v)?.toString() || null;

const migrateOneDatabase = async () => {
    const dbName = getTenantConn()?.name || mongoose.connection.name;

    const employees = await Employee.find({ salaryOrganizationID: { $ne: null } })
        .select("empCode firstname lastname organizationID salaryOrganizationID")
        .lean();

    const report = { dbName, candidates: employees.length, created: 0, updated: 0, noOpSameOrg: [], skippedNoHomeOrg: [], applied: [] };
    if (employees.length === 0) return report;

    const orgIDs = new Set();
    for (const e of employees) { orgIDs.add(idStr(e.organizationID)); orgIDs.add(idStr(e.salaryOrganizationID)); }
    const orgs = await Organization.find({ _id: { $in: [...orgIDs].filter(Boolean) } }).select("name").lean();
    const orgName = new Map(orgs.map((o) => [String(o._id), o.name]));
    const nameOf = (id) => (id ? orgName.get(String(id)) || `<${String(id).slice(-6)}>` : "—");

    for (const emp of employees) {
        const who = `${emp.empCode || "—"} ${emp.firstname || ""} ${emp.lastname || ""}`.trim();
        const homeOrganizationID = idStr(emp.organizationID);
        const salaryOrganizationID = idStr(emp.salaryOrganizationID);

        if (!homeOrganizationID) {
            report.skippedNoHomeOrg.push(who);
            continue;
        }
        if (salaryOrganizationID === homeOrganizationID) {
            // A no-op override (points at the employee's own org) — nothing to preserve,
            // resolves the same with or without a migrated row. Reported, not migrated.
            report.noOpSameOrg.push(who);
            continue;
        }

        const ownership = toOwnership({ salaryOrganizationID, hostOrganizationID: homeOrganizationID, homeOrganizationID });

        const doc = {
            employee: emp._id,
            homeOrganizationID,
            hostOrganizationID: homeOrganizationID, // within-org — payroll-only override, workplace never moved
            ...ownership,
            startDate: SENTINEL_FLOOR,
            endDate: null,
            reason: "Migrated from the Permanent Salary Org override",
            status: "Active",
            migratedFromEmployeeSalaryOverride: true,
        };

        report.applied.push({ who, from: nameOf(homeOrganizationID), pays: nameOf(salaryOrganizationID) });

        if (!FIX) {
            const existing = await Deputation.findOne({ employee: emp._id, migratedFromEmployeeSalaryOverride: true }).select("_id").lean();
            if (existing) report.updated++; else report.created++;
            continue;
        }

        const existing = await Deputation.findOne({ employee: emp._id, migratedFromEmployeeSalaryOverride: true }).select("_id");
        if (existing) {
            Object.assign(existing, doc);
            await existing.save();
            report.updated++;
        } else {
            await Deputation.create(doc);
            report.created++;
        }
    }

    return report;
};

const printReport = (r) => {
    console.log(`\n══ ${r.dbName} ══`);
    if (r.candidates === 0) { console.log("   (no employees carry a salaryOrganizationID override)"); return; }

    console.log(`   ${r.candidates} employee(s) with salaryOrganizationID set`);
    console.log(`   ${FIX ? "created" : "would create"}: ${r.created}   ${FIX ? "updated" : "would update"}: ${r.updated}`);

    if (r.applied.length > 0) {
        console.log(`\n   ${r.applied.length} genuine override(s) migrated to an open-ended within-org deputation:`);
        for (const a of r.applied) console.log(`     ${a.who.padEnd(30)} ${a.from} → paid by ${a.pays}`);
    }
    if (r.noOpSameOrg.length > 0) {
        console.log(`\n   ${r.noOpSameOrg.length} override(s) pointed at the employee's own org — no-op, skipped:`);
        for (const w of r.noOpSameOrg) console.log(`     ${w}`);
    }
    if (r.skippedNoHomeOrg.length > 0) {
        console.log(`\n   ⚠ ${r.skippedNoHomeOrg.length} employee(s) SKIPPED — no organizationID, so there is no legal`);
        console.log(`     employer to anchor a deputation to:`);
        for (const w of r.skippedNoHomeOrg) console.log(`     ${w}`);
    }
};

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI || process.env.MONGO_URI);
    console.log(
        `Employee.salaryOrganizationID → Deputation migration\n` +
        `Mode: ${FIX ? "FIX (changes will be applied)" : "DRY-RUN (no changes)"}`
    );

    const reports = [];
    const { databases, failures } = await forEachTenantDb("deputation.migrate-salary-override", async () => {
        reports.push(await migrateOneDatabase());
    });

    reports.forEach(printReport);

    const t = reports.reduce((a, r) => ({
        created: a.created + r.created,
        updated: a.updated + r.updated,
        applied: a.applied + r.applied.length,
        skipped: a.skipped + r.skippedNoHomeOrg.length,
    }), { created: 0, updated: 0, applied: 0, skipped: 0 });

    console.log(
        `\n── TOTAL across ${databases} database(s)${failures ? `, ${failures} failed` : ""} ──\n` +
        `   ${t.applied} override(s) migrated   ${t.created} ${FIX ? "created" : "to create"}   ` +
        `${t.updated} ${FIX ? "updated" : "to update"}   ${t.skipped} skipped (no home org)`
    );

    if (!FIX) {
        console.log(`\nRun with --fix to apply:\n  node migrations/migrate-employee-salary-override.js --fix`);
    } else {
        console.log(
            `\nNEXT:\n` +
            `  1. Verify: for every migrated employee, resolveAssignmentForMonth(...) returns the\n` +
            `     same payrollOrgID now (via the new Deputation row) as it did before (via the raw\n` +
            `     field) — this migration does not include its own verify script; reuse\n` +
            `     scripts/verifyAssignmentResolver.js's approach or spot-check the migrated list above.\n` +
            `  2. Only once verified in every environment: remove Employee.salaryOrganizationID,\n` +
            `     HandleSetPermanentSalaryOrg (Deputation.controller.js + route), the "Perm. Org"\n` +
            `     button and PermanentSalaryOrgDialog (DeputationPage.jsx), and the salaryOrganizationID\n` +
            `     fallback in assignmentResolver.js's undeputed(). Not part of this migration on purpose —\n` +
            `     removing the field before every environment has been migrated would silently drop\n` +
            `     live payroll routing wherever this script has not yet been run with --fix.`
        );
    }

    await mongoose.connection.close();
    process.exit(0);
};

run().catch(async (e) => {
    console.error("migrate-employee-salary-override failed:", e);
    try { await mongoose.connection.close(); } catch { /* already closed */ }
    process.exit(1);
});
