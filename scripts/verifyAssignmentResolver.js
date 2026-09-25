/**
 * verifyAssignmentResolver.js — behaviour checks for utils/assignmentResolver.js
 *
 * READ-ONLY. Run after `migrations/migrate-embedded-deputations.js --fix`.
 *
 *   node scripts/verifyAssignmentResolver.js
 *
 * `scripts/auditDeputationOverlaps.js` answers "does the collection resolve the same org
 * the embedded array did" — the byte-identical gate. This answers the questions that gate
 * cannot, because the old array had no way to express them:
 *
 *   1. Are the ownership axes populated, and does `statutoryOrgID` really pin to the legal
 *      employer even when payroll sits elsewhere? (§7 — the one that produces the wrong PT
 *      slab under the wrong TAN if it is ever wrong.)
 *   2. Does `payrollScopedEmployeeIDs` select exactly the employees `resolveAssignment`
 *      then bills to that org? Selection and resolution disagreeing is the failure §12.7
 *      warned about, and it is invisible in any single-org report.
 *   3. Does bulk resolution agree with single resolution, employee for employee? (§5.3
 *      makes bulk mandatory in loops, so a divergence would hit payroll and nothing else.)
 *   4. Is the movement ledger in step with the deputations it describes? (§4.2)
 *   5. Do the UTC month bounds actually sit at UTC midnight? (§12.7)
 *
 * Exit code 1 if any check fails, so it can gate a deploy.
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import { Employee } from "../models/Employee.model.js";
import { Organization } from "../models/Organization.model.js";
import { Deputation } from "../models/Deputation.model.js";
import { EmployeeMovement } from "../models/EmployeeMovement.model.js";
import {
    resolveAssignmentForMonth,
    resolveAssignmentsBulkForMonth,
    payrollScopedEmployeeIDs,
    deputedInEmployeeIDs,
    utcMonthBounds,
} from "../utils/assignmentResolver.js";
import { forEachTenantDb } from "../utils/tenantSweep.js";
import { getTenantConn } from "../utils/tenantContext.js";

dotenv.config();

let failures = 0;
const ok = (msg) => console.log(`   ✔ ${msg}`);
const bad = (msg) => { failures++; console.log(`   ✘ ${msg}`); };
const idStr = (v) => (v?._id || v)?.toString() || null;

const monthsOf = (dep) => {
    // Every month the deputation window touches, capped so an open-ended one does not
    // enumerate forever.
    const out = [];
    const s = new Date(dep.startDate);
    const e = dep.endDate ? new Date(dep.endDate) : new Date();
    let y = s.getUTCFullYear(), m = s.getUTCMonth() + 1;
    while ((y < e.getUTCFullYear() || (y === e.getUTCFullYear() && m <= e.getUTCMonth() + 1)) && out.length < 36) {
        out.push({ month: m, year: y });
        if (++m > 12) { m = 1; y++; }
    }
    return out;
};

const verifyOneDatabase = async () => {
    const dbName = getTenantConn()?.name || mongoose.connection.name;
    console.log(`\n══ ${dbName} ══`);

    const deputations = await Deputation.find({}).lean();
    if (deputations.length === 0) { console.log("   (no deputations)"); return; }
    console.log(`   ${deputations.length} deputation(s)`);

    const orgs = await Organization.find({}).select("name").lean();
    const nameOf = (id) => (id ? (orgs.find((o) => String(o._id) === String(id))?.name || `<${String(id).slice(-6)}>`) : "—");

    // ── 1. Ownership axes + statutory pinning ────────────────────────────────
    const missingAxis = deputations.filter((d) =>
        !d.payrollOwner || !d.leaveApprovalOwner || !d.leavePolicyOwner || !d.attendanceOwner || !d.appraisalOwner);
    if (missingAxis.length === 0) ok("every deputation carries all five ownership axes");
    else bad(`${missingAxis.length} deputation(s) missing an ownership axis`);

    const badOther = deputations.filter((d) => d.payrollOwner === "other" && !d.payrollOrganizationID);
    if (badOther.length === 0) ok("no payrollOwner:'other' record is missing payrollOrganizationID (§3.1)");
    else bad(`${badOther.length} record(s) claim a third-party payer but name no org — those employees bill to nobody`);

    const byOwner = deputations.reduce((a, d) => ({ ...a, [d.payrollOwner]: (a[d.payrollOwner] || 0) + 1 }), {});
    console.log(`   payrollOwner distribution: ${JSON.stringify(byOwner)}`);

    // ── 2. Statutory follows the legal employer, per employee-month (§7) ─────
    let statutoryChecked = 0, statutoryWrong = 0, payrollElsewhere = 0;
    for (const dep of deputations) {
        const emp = await Employee.findById(dep.employee).select("organizationID salaryOrganizationID").lean();
        if (!emp) continue;
        for (const { month, year } of monthsOf(dep)) {
            const r = await resolveAssignmentForMonth(emp, month, year);
            if (!r) continue;
            statutoryChecked++;
            if (idStr(r.statutoryOrgID) !== idStr(emp.organizationID)) statutoryWrong++;
            if (idStr(r.payrollOrgID) !== idStr(r.statutoryOrgID)) payrollElsewhere++;
        }
    }
    if (statutoryWrong === 0) ok(`statutoryOrgID === legal employer across ${statutoryChecked} employee-month(s)`);
    else bad(`${statutoryWrong} employee-month(s) resolve statutory to somebody other than the legal employer`);
    console.log(`   (${payrollElsewhere} of those months are paid by an org that is NOT the statutory org — `
        + `exactly the split §7 exists to keep honest)`);

    // ── 3. Selection agrees with resolution ──────────────────────────────────
    const orgIDs = [...new Set(deputations.flatMap((d) => [
        idStr(d.homeOrganizationID), idStr(d.hostOrganizationID), idStr(d.payrollOrganizationID),
    ].filter(Boolean)))];
    const sampleMonths = [...new Map(deputations.flatMap(monthsOf).map((m) => [`${m.year}-${m.month}`, m])).values()].slice(0, 24);

    let mismatches = 0, selected = 0;
    for (const org of orgIDs) {
        for (const { month, year } of sampleMonths) {
            const ids = await payrollScopedEmployeeIDs([org], month, year);
            selected += ids.length;
            for (const id of ids) {
                const emp = await Employee.findById(id).select("organizationID salaryOrganizationID").lean();
                const r = await resolveAssignmentForMonth(emp, month, year);
                if (idStr(r?.payrollOrgID) !== String(org)) {
                    mismatches++;
                    console.log(`      ${nameOf(org)} ${year}-${month}: selected ${id} but resolves to ${nameOf(r?.payrollOrgID)}`);
                }
            }
        }
    }
    if (mismatches === 0) ok(`payrollScopedEmployeeIDs agrees with the resolver on all ${selected} selection(s) across ${orgIDs.length} org(s)`);
    else bad(`${mismatches} employee-month(s) would be pulled into one org's payroll run and computed under another`);

    // ── 4. Bulk === single ───────────────────────────────────────────────────
    const empIDs = [...new Set(deputations.map((d) => String(d.employee)))];
    const employees = await Employee.find({ _id: { $in: empIDs } }).select("organizationID salaryOrganizationID").lean();
    let bulkDiffs = 0, bulkChecked = 0;
    for (const { month, year } of sampleMonths) {
        const bulk = await resolveAssignmentsBulkForMonth(employees, month, year);
        for (const emp of employees) {
            const single = await resolveAssignmentForMonth(emp, month, year);
            const b = bulk.get(String(emp._id));
            bulkChecked++;
            if (idStr(b?.payrollOrgID) !== idStr(single?.payrollOrgID) || idStr(b?.workingOrgID) !== idStr(single?.workingOrgID)) {
                bulkDiffs++;
            }
        }
    }
    if (bulkDiffs === 0) ok(`bulk resolution matches single resolution across ${bulkChecked} employee-month(s)`);
    else bad(`${bulkDiffs} employee-month(s) resolve differently in bulk than singly — payroll uses bulk`);

    // ── 5. Ledger in step ────────────────────────────────────────────────────
    const ledger = await EmployeeMovement.find({ detailModel: "Deputation" }).lean();
    const ledgerByDetail = new Map(ledger.map((l) => [String(l.detailID), l]));
    const missingLedger = deputations.filter((d) => !ledgerByDetail.has(String(d._id)));
    if (missingLedger.length === 0) ok(`every deputation has an EmployeeMovement row (${ledger.length} total)`);
    else bad(`${missingLedger.length} deputation(s) have no ledger row`);

    const staleStatus = deputations.filter((d) => {
        const l = ledgerByDetail.get(String(d._id));
        return l && l.status !== d.status;
    });
    if (staleStatus.length === 0) ok("ledger status matches the deputation it describes");
    else bad(`${staleStatus.length} ledger row(s) disagree with their deputation's status`);

    const unlinked = deputations.filter((d) => !d.movementID);
    if (unlinked.length === 0) ok("every deputation points back at its ledger row (movementID set)");
    else bad(`${unlinked.length} deputation(s) have no movementID`);

    // ── 6. The live-UI shim round-trips (§11) ────────────────────────────────
    // `DigitalBrandAI.Hrms.Frontend` is the LIVE copy and still reads `toOrganizationID` /
    // `salaryOrganizationID`. Phase 1 stores the ownership matrix instead and translates
    // at the controller boundary, so the shim has to reproduce what the embedded array
    // showed — exactly. A drift here is silently wrong data on a screen HR acts on.
    const migrated = deputations.filter((d) => d.migratedFromEmbeddedID);
    if (migrated.length > 0) {
        const owners = await Employee.find({ _id: { $in: migrated.map((d) => d.employee) } })
            .select("deputations").lean();
        const embeddedByID = new Map();
        for (const e of owners) for (const d of e.deputations || []) embeddedByID.set(String(d._id), d);

        let shimDrift = 0, shimChecked = 0;
        for (const d of migrated) {
            const original = embeddedByID.get(String(d.migratedFromEmbeddedID));
            if (!original) continue;
            shimChecked++;
            // Inverse of toOwnership, as the controller computes it for responses.
            const shown = d.payrollOwner === "other" ? idStr(d.payrollOrganizationID)
                : d.payrollOwner === "home" ? idStr(d.homeOrganizationID)
                    : null;
            // The array's null and an explicit "== host" both meant "the host pays", so
            // both legitimately render as null now.
            const before = idStr(original.salaryOrganizationID);
            const beforeNormalised = (!before || before === idStr(d.hostOrganizationID)) ? null : before;
            if (shown !== beforeNormalised || idStr(d.hostOrganizationID) !== idStr(original.toOrganizationID)) {
                shimDrift++;
                console.log(`      ${d._id}: UI would show host=${nameOf(d.hostOrganizationID)} salary=${nameOf(shown)}, `
                    + `was host=${nameOf(original.toOrganizationID)} salary=${nameOf(beforeNormalised)}`);
            }
        }
        if (shimDrift === 0) ok(`legacy response shape round-trips for all ${shimChecked} migrated record(s) — the live UI sees what it saw before`);
        else bad(`${shimDrift} migrated record(s) would render differently in the live UI`);
    }

    // ── 7. Deputed-in excludes within-org records (§9.8) ─────────────────────
    const internal = deputations.filter((d) => idStr(d.hostOrganizationID) === idStr(d.homeOrganizationID));
    if (internal.length > 0) {
        const hostOrgs = [...new Set(internal.map((d) => idStr(d.hostOrganizationID)))];
        const inIDs = await deputedInEmployeeIDs(hostOrgs, null);
        const leaked = internal.filter((d) => inIDs.some((i) => String(i) === String(d.employee)));
        if (leaked.length === 0) ok(`${internal.length} within-organization deputation(s) correctly excluded from "deputed in"`);
        else bad(`${leaked.length} within-org deputation(s) counted as deputed IN — the org would double-count its own staff`);
    }
};

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI || process.env.MONGO_URI);
    console.log("Assignment resolver verification — READ ONLY");

    // ── UTC bounds (§12.7) — no database needed, but it gates everything above ──
    console.log("\n══ UTC month bounds (§12.7) ══");
    const { start, end } = utcMonthBounds(3, 2026);
    if (start.toISOString() === "2026-03-01T00:00:00.000Z" && end.toISOString() === "2026-03-31T23:59:59.999Z") {
        ok(`March 2026 → ${start.toISOString()} .. ${end.toISOString()} (server TZ is ${Intl.DateTimeFormat().resolvedOptions().timeZone})`);
    } else {
        bad(`month bounds are not UTC: ${start.toISOString()} .. ${end.toISOString()}`);
    }

    const { databases, failures: sweepFailures } = await forEachTenantDb("resolver.verify", verifyOneDatabase);

    console.log(`\n── ${databases} database(s) checked${sweepFailures ? `, ${sweepFailures} failed` : ""} ──`);
    console.log(failures === 0 ? "✔ ALL CHECKS PASSED" : `✘ ${failures} CHECK(S) FAILED`);

    await mongoose.connection.close();
    process.exit(failures === 0 && sweepFailures === 0 ? 0 : 1);
};

run().catch(async (e) => {
    console.error("verifyAssignmentResolver failed:", e);
    try { await mongoose.connection.close(); } catch { /* already closed */ }
    process.exit(1);
});
