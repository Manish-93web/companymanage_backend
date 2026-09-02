/**
 * auditDeputationOverlaps.js — payroll-impact report for a change to deputation resolution.
 *
 * READ-ONLY. There is no --fix, by design: this script changes nothing. It answers one
 * question before a resolution change reaches a payroll run —
 *
 *   "For which employee-months does the resolved payroll / working organization CHANGE?"
 *
 * ── WHAT IT MEASURES CHANGED WITH PHASE 1 (2026-08-05) ──────────────────────────────
 * The "before" side has always been the legacy first-match-wins resolution read from the
 * EMBEDDED `Employee.deputations[]` array (dropped from the schema in Phase 5, but its raw
 * data — if any is still present on a document — reads fine via `.lean()` regardless),
 * replicated below. The "after" side calls `resolveAssignmentForMonth` directly
 * (`utils/assignmentResolver.js`) — Phase 5 dropped the `getEffectiveOrgs` wrapper this
 * script used to import; the two remaining shape differences are `billingOrgID` →
 * `payrollOrgID` and `homeOrgID` → `legalOrgID`, handled inline below.
 *
 * So this is now a MIGRATION-FIDELITY check as well as a selection check, and it is the
 * instrument for Phase 1's byte-identical exit criterion (docs/DEPUTATION.md §13):
 *
 *   RUN IT AFTER `migrations/migrate-embedded-deputations.js --fix`. Zero diffs means the
 *   collection resolves every employee-month exactly as the array did. Run BEFORE the
 *   migration and the collection is empty, so every deputed employee-month reports as
 *   falling back to the home org — that is the script working, not a regression. It warns
 *   when it detects that state rather than letting you read the output the wrong way.
 *
 * Background (docs/DEPUTATION.md §12.1). `getEffectiveOrgs` used to take the FIRST
 * `deputations[]` element whose window overlapped the month. The array is push-ordered, so
 * an older Completed deputation that still touched the month beat the one actually running:
 * deputed to B for Jan–Mar, then to C from 15 Mar, and March resolved to B — wrong payroll
 * org, wrong shift rules, no error. Anyone already paid under the old resolution shows up
 * here, so the move is a decision rather than a surprise in the next salary register.
 *
 * It also lists the two data conditions that made the bug reachable and that the Phase 0
 * write-path validation now rejects on create/update (§12.3, §12.4):
 *   • OVERLAP      — two non-Cancelled deputations covering the same dates
 *   • STALE ACTIVE — status Active with an endDate in the past (the lazy expiry sweep in
 *                    HandleGetDeputations only runs when someone opens the list page)
 *
 * Every tenant database is swept, not just the shared one — a dedicated-DB tenant is
 * exactly where an unnoticed payroll move would hurt most.
 *
 *   node scripts/auditDeputationOverlaps.js
 *   node scripts/auditDeputationOverlaps.js --from 2025-04 --to 2026-08
 *   node scripts/auditDeputationOverlaps.js --org <organizationId>
 *   node scripts/auditDeputationOverlaps.js --json          # machine-readable
 *
 * Default window: 12 months back through 3 months ahead of today.
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import { Employee } from "../models/Employee.model.js";
import { Organization } from "../models/Organization.model.js";
import { Deputation } from "../models/Deputation.model.js";
import { resolveAssignmentForMonth } from "../utils/assignmentResolver.js";
import { forEachTenantDb } from "../utils/tenantSweep.js";
import { getTenantConn } from "../utils/tenantContext.js";

dotenv.config();

const argOf = (name) => {
    const i = process.argv.indexOf(name);
    return i > -1 ? process.argv[i + 1] : null;
};
const ORG = argOf("--org");
const AS_JSON = process.argv.includes("--json");

const parseMonthArg = (v, fallback) => {
    if (!v) return fallback;
    const [y, m] = v.split("-").map(Number);
    if (!y || !m || m < 1 || m > 12) throw new Error(`Bad month "${v}" — expected YYYY-MM`);
    return { year: y, month: m };
};

const today = new Date();
const shiftMonths = (n) => {
    const d = new Date(today.getFullYear(), today.getMonth() + n, 1);
    return { year: d.getFullYear(), month: d.getMonth() + 1 };
};
const FROM = parseMonthArg(argOf("--from"), shiftMonths(-12));
const TO = parseMonthArg(argOf("--to"), shiftMonths(3));

const monthsBetween = (from, to) => {
    const out = [];
    let y = from.year, m = from.month;
    while (y < to.year || (y === to.year && m <= to.month)) {
        out.push({ year: y, month: m });
        if (++m > 12) { m = 1; y++; }
    }
    return out;
};

const idStr = (v) => (v?._id || v)?.toString() || null;
const label = (m) => `${m.year}-${String(m.month).padStart(2, "0")}`;
const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "open-ended");

/**
 * The PRE-FIX resolution, replicated verbatim: first array element whose window overlaps the
 * month, Cancelled excluded, then the permanent-salary-org fallback. Kept as a local copy on
 * purpose — the "after" side imports the real `getEffectiveOrgs`, so this script keeps
 * reporting truthfully as that function evolves, instead of comparing two copies of itself.
 */
const legacyEffectiveOrgs = (employee, month, year) => {
    const monthStart = new Date(year, month - 1, 1);
    const monthEnd = new Date(year, month, 0, 23, 59, 59, 999);
    const homeOrgID = idStr(employee.organizationID);

    const dep = (employee.deputations || []).find((d) => {
        if (d.status === "Cancelled") return false;
        const s = new Date(d.startDate);
        const e = d.endDate ? new Date(d.endDate) : null;
        return s <= monthEnd && (!e || e >= monthStart);
    });

    if (dep) {
        const workingOrgID = idStr(dep.toOrganizationID) || homeOrgID;
        const billingOrgID = idStr(dep.salaryOrganizationID) || workingOrgID;
        return { homeOrgID, workingOrgID, billingOrgID, deputation: dep };
    }
    if (employee.salaryOrganizationID) {
        return { homeOrgID, workingOrgID: homeOrgID, billingOrgID: idStr(employee.salaryOrganizationID), deputation: null };
    }
    return { homeOrgID, workingOrgID: homeOrgID, billingOrgID: homeOrgID, deputation: null };
};

const windowsOverlap = (a, b) => {
    const aS = new Date(a.startDate).getTime();
    const aE = a.endDate ? new Date(a.endDate).getTime() : Infinity;
    const bS = new Date(b.startDate).getTime();
    const bE = b.endDate ? new Date(b.endDate).getTime() : Infinity;
    return aS <= bE && aE >= bS;
};

const auditOneDatabase = async () => {
    const dbName = getTenantConn()?.name || mongoose.connection.name;

    const filter = { "deputations.0": { $exists: true } };
    if (ORG) filter.organizationID = ORG;

    const employees = await Employee.find(filter)
        .select("firstname lastname empCode organizationID salaryOrganizationID deputations")
        .lean();

    if (employees.length === 0) return { dbName, employees: 0, diffs: [], overlaps: [], staleActive: [], notMigrated: false };

    // Embedded rows but an empty collection means the Phase 1 migration has not been run
    // here yet. Every diff below would then just be "the collection has nothing in it",
    // which reads exactly like a mass payroll move if you don't know that.
    const migratedCount = await Deputation.countDocuments({});
    const notMigrated = migratedCount === 0;

    // Resolve org names once for everything the report can mention.
    const orgIDs = new Set();
    for (const e of employees) {
        orgIDs.add(idStr(e.organizationID));
        orgIDs.add(idStr(e.salaryOrganizationID));
        for (const d of e.deputations || []) {
            orgIDs.add(idStr(d.toOrganizationID));
            orgIDs.add(idStr(d.salaryOrganizationID));
        }
    }
    const orgs = await Organization.find({ _id: { $in: [...orgIDs].filter(Boolean) } }).select("name").lean();
    const orgName = new Map(orgs.map((o) => [o._id.toString(), o.name]));
    const nameOf = (id) => (id ? orgName.get(id.toString()) || `<${String(id).slice(-6)}>` : "—");

    const months = monthsBetween(FROM, TO);
    const diffs = [];
    const overlaps = [];
    const staleActive = [];
    const now = Date.now();

    for (const emp of employees) {
        const who = `${emp.empCode || "—"} ${emp.firstname || ""} ${emp.lastname || ""}`.trim();
        const deps = emp.deputations || [];

        // ── Data conditions that made §12.1 reachable ────────────────────────────
        const live = deps.filter((d) => d.status !== "Cancelled");
        for (let i = 0; i < live.length; i++) {
            for (let j = i + 1; j < live.length; j++) {
                if (!windowsOverlap(live[i], live[j])) continue;
                overlaps.push({
                    employee: who, employeeID: emp._id.toString(),
                    a: `${live[i].status} ${day(live[i].startDate)} → ${day(live[i].endDate)} @ ${nameOf(idStr(live[i].toOrganizationID))}`,
                    b: `${live[j].status} ${day(live[j].startDate)} → ${day(live[j].endDate)} @ ${nameOf(idStr(live[j].toOrganizationID))}`,
                });
            }
        }
        for (const d of deps) {
            if (d.status === "Active" && d.endDate && new Date(d.endDate).getTime() < now) {
                staleActive.push({
                    employee: who, employeeID: emp._id.toString(),
                    window: `${day(d.startDate)} → ${day(d.endDate)}`,
                    host: nameOf(idStr(d.toOrganizationID)),
                });
            }
        }

        // ── Month-by-month before/after resolution ───────────────────────────────
        for (const m of months) {
            const before = legacyEffectiveOrgs(emp, m.month, m.year);
            const after = await resolveAssignmentForMonth(emp, m.month, m.year);

            const beforeBilling = idStr(before.billingOrgID);
            const afterBilling = idStr(after.payrollOrgID);
            const beforeWorking = idStr(before.workingOrgID);
            const afterWorking = idStr(after.workingOrgID);
            if (beforeBilling === afterBilling && beforeWorking === afterWorking) continue;

            diffs.push({
                employee: who,
                employeeID: emp._id.toString(),
                month: label(m),
                payrollBefore: nameOf(beforeBilling),
                payrollAfter: nameOf(afterBilling),
                payrollChanged: beforeBilling !== afterBilling,
                workingBefore: nameOf(beforeWorking),
                workingAfter: nameOf(afterWorking),
                workingChanged: beforeWorking !== afterWorking,
            });
        }
    }

    return { dbName, employees: employees.length, diffs, overlaps, staleActive, notMigrated };
};

const printReport = (r) => {
    console.log(`\n══ ${r.dbName} — ${r.employees} employee(s) with deputations ══`);
    if (r.employees === 0) { console.log("   (nothing to audit)"); return; }

    if (r.notMigrated) {
        console.log(`   ⚠ The Deputation collection is EMPTY in this database while ${r.employees} employee(s)`);
        console.log(`     still carry embedded deputations. The Phase 1 migration has not run here, so every`);
        console.log(`     diff below is "nothing to resolve from", not a payroll move. Run:`);
        console.log(`       node migrations/migrate-embedded-deputations.js --fix`);
        console.log(`     and re-run this audit to get the real answer.`);
    }

    if (r.diffs.length === 0) {
        console.log("   ✔ No employee-month changes payroll or working organization under the fixed selection.");
    } else {
        const payrollMoves = r.diffs.filter((d) => d.payrollChanged);
        console.log(`   ⚠ ${r.diffs.length} employee-month(s) resolve differently — ${payrollMoves.length} of them change the PAYROLL org:`);
        for (const d of r.diffs) {
            const bits = [];
            if (d.payrollChanged) bits.push(`payroll ${d.payrollBefore} → ${d.payrollAfter}`);
            if (d.workingChanged) bits.push(`working ${d.workingBefore} → ${d.workingAfter}`);
            console.log(`     ${d.month}  ${d.employee.padEnd(32)} ${bits.join("  |  ")}`);
        }
    }

    if (r.overlaps.length > 0) {
        console.log(`\n   ${r.overlaps.length} overlapping deputation pair(s) — the data condition behind §12.1;`);
        console.log(`   the Phase 0 write-path validation now rejects creating these:`);
        for (const o of r.overlaps) {
            console.log(`     ${o.employee}`);
            console.log(`        A: ${o.a}`);
            console.log(`        B: ${o.b}`);
        }
    }

    if (r.staleActive.length > 0) {
        console.log(`\n   ${r.staleActive.length} deputation(s) still 'Active' past their end date (§12.4 — expiry only`);
        console.log(`   sweeps when someone opens the list page; the daily cron lands in Phase 3):`);
        for (const s of r.staleActive) {
            console.log(`     ${s.employee.padEnd(32)} ${s.window}  @ ${s.host}`);
        }
    }
};

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log(
        `Deputation resolution audit — READ ONLY\n` +
        `Window: ${label(FROM)} → ${label(TO)}${ORG ? `   org: ${ORG}` : ""}`
    );

    const reports = [];
    const { databases, failures } = await forEachTenantDb("deputation.audit", async () => {
        reports.push(await auditOneDatabase());
    });

    if (AS_JSON) {
        console.log(JSON.stringify({ window: { from: label(FROM), to: label(TO) }, databases, failures, reports }, null, 2));
    } else {
        reports.forEach(printReport);
        const totals = reports.reduce(
            (a, r) => ({
                diffs: a.diffs + r.diffs.length,
                payroll: a.payroll + r.diffs.filter((d) => d.payrollChanged).length,
                overlaps: a.overlaps + r.overlaps.length,
                stale: a.stale + r.staleActive.length,
            }),
            { diffs: 0, payroll: 0, overlaps: 0, stale: 0 }
        );
        console.log(
            `\n── TOTAL across ${databases} database(s)${failures ? `, ${failures} failed` : ""} ──\n` +
            `   ${totals.diffs} employee-month(s) resolve differently (${totals.payroll} change the payroll org)\n` +
            `   ${totals.overlaps} overlapping pair(s)   ${totals.stale} stale-Active deputation(s)`
        );
        if (totals.payroll > 0) {
            console.log(
                `\n   NEXT: each payroll-org change above moves an employee between salary registers.\n` +
                `   Confirm the new org is the one actually paying before the next run is locked.`
            );
        }
    }

    await mongoose.connection.close();
    process.exit(0);
};

run().catch(async (e) => {
    console.error("auditDeputationOverlaps failed:", e);
    try { await mongoose.connection.close(); } catch { /* already closed */ }
    process.exit(1);
});
