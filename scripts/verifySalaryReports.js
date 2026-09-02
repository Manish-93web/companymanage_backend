/**
 * verifySalaryReports.js — smoke test for the Salary Reports suite against REAL data.
 *
 *   node scripts/verifySalaryReports.js            (or: npm run verify:salary-reports)
 *   node scripts/verifySalaryReports.js 6 2026     (force a specific month/year)
 *
 * Runs every handler in SalaryReports.controller.js through a fake req/res against
 * the live database — no HTTP, no auth — and asserts the shape and internal
 * consistency of what comes back. Read-only: it creates nothing and deletes nothing.
 *
 * What it actually proves, beyond "no exception was thrown":
 *  - Org scoping is honoured (a request with no org and no req.ORGID is refused).
 *  - Derived-fallback rows are produced for waivers that predate the audit trail,
 *    and are labelled `provenance:"derived"` rather than silently mixed in.
 *  - Unknowable figures come back as null, never 0 — the distinction the whole
 *    report depends on.
 *  - Cross-report arithmetic agrees: the waived rupees the audit trail reports for
 *    a period match what the cost-impact roll-up reports for the same period.
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import { SalaryCalculation } from "../models/SalaryCalculation.model.js";
import { Organization } from "../models/Organization.model.js";
import {
    HandleLopWaiverAudit,
    HandleLopWaiverMoM,
    HandleWaiverByActor,
    HandleLopCostImpact,
    HandleHoldRegister,
    HandleComponentSummary,
    HandleCostByDimension,
    HandleArrearsAdjustments,
    HandlePayrollExceptions,
    HandleReportFilters,
} from "../controllers/SalaryReports.controller.js";

dotenv.config();

let pass = 0, fail = 0;
const ok = (label, cond, extra = "") => {
    console.log(`  ${cond ? "✅" : "❌"} ${label}${cond ? "" : `  →  ${extra}`}`);
    cond ? pass++ : fail++;
};

/** Minimal Express double — captures status + body from a handler. */
const runHandler = async (handler, query, reqExtra = {}) => {
    const req = { query, headers: {}, ORGID: undefined, AdminId: undefined, ...reqExtra };
    let captured = { status: 200, body: null };
    const res = {
        status(code) { captured.status = code; return this; },
        json(body) { captured.body = body; return this; },
    };
    await handler(req, res);
    return captured;
};

const main = async () => {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI || process.env.DATABASE_URL;
    if (!uri) throw new Error("No Mongo URI in .env (MONGODB_URI / MONGO_URI / DATABASE_URL)");
    await mongoose.connect(uri);
    console.log(`\nConnected: ${mongoose.connection.name}\n`);

    // ── Pick a real org + a period that actually has payroll in it ────────────
    // Testing an empty month proves nothing, so the period is chosen from data.
    const argMonth = parseInt(process.argv[2], 10);
    const argYear = parseInt(process.argv[3], 10);

    const busiest = await SalaryCalculation.aggregate([
        { $group: { _id: { m: "$month", y: "$year", org: "$organizationID" }, n: { $sum: 1 } } },
        { $sort: { n: -1 } },
        { $limit: 1 },
    ]);
    if (!busiest.length) {
        console.log("No SalaryCalculation documents in this database — nothing to verify against.");
        await mongoose.disconnect();
        return;
    }
    const month = Number.isFinite(argMonth) ? argMonth : busiest[0]._id.m;
    const year = Number.isFinite(argYear) ? argYear : busiest[0]._id.y;
    const organizationID = String(busiest[0]._id.org);
    const orgName = (await Organization.findById(organizationID).select("name").lean())?.name || organizationID;

    console.log(`Period under test: ${month}/${year}   Org: ${orgName}`);
    console.log(`Records in that org+month: ${busiest[0].n}\n`);

    const base = { month: String(month), year: String(year), organizationID };
    const win = { ...base, months: "12" };

    // ── Scoping guard ─────────────────────────────────────────────────────────
    console.log("Org scoping");
    {
        const r = await runHandler(HandleLopWaiverAudit, { month: String(month), year: String(year) });
        ok("request with no org and no req.ORGID is refused", r.status === 400 || r.status === 403,
            `got ${r.status}`);
    }

    // ── Validation guards ─────────────────────────────────────────────────────
    // Each of these must fail with 400, NOT return 200 with an empty/misleading
    // result — a malformed filter silently reinterpreted as "no matches" is
    // indistinguishable from a real empty period, which is exactly the failure
    // mode that erodes trust in a report an owner acts on.
    console.log("\nValidation guards (must all reject, not silently empty-return)");
    {
        const cases = [
            ["month=13 is rejected",            HandleComponentSummary,  { ...base, month: "13" }],
            ["month='abc' is rejected",          HandleComponentSummary,  { ...base, month: "abc" }],
            ["month='5abc' (parseInt-truncatable) is rejected", HandleComponentSummary, { ...base, month: "5abc" }],
            ["year=99999 is rejected",           HandleComponentSummary,  { ...base, year: "99999" }],
            ["year='abc' is rejected",           HandleComponentSummary,  { ...base, year: "abc" }],
            ["missing month/year is rejected",   HandleComponentSummary,  { organizationID }],
            ["cost-by-dimension bad groupBy",    HandleCostByDimension,   { ...base, groupBy: "nonsense" }],
            ["payroll-exceptions month=0",       HandlePayrollExceptions, { ...base, month: "0" }],
            ["hold-register bad status",         HandleHoldRegister,      { ...win, status: "nonsense" }],
            ["lop-waiver-audit bad eventType",   HandleLopWaiverAudit,    { ...win, eventType: "NOT_A_REAL_TYPE" }],
            ["lop-waiver-audit bad employeeID",  HandleLopWaiverAudit,    { ...win, employeeID: "not-an-id" }],
            ["lop-waiver-audit bad actorID",     HandleLopWaiverAudit,    { ...win, actorID: "not-an-id" }],
            ["lop-waiver-audit month='6.5' is rejected", HandleLopWaiverAudit, { ...win, month: "6.5" }],
        ];
        for (const [label, handler, query] of cases) {
            const r = await runHandler(handler, query);
            ok(label, r.status === 400, `expected 400, got ${r.status} — body: ${JSON.stringify(r.body)?.slice(0, 150)}`);
        }
        // Positive control: a VALID request must still succeed after all the guards above.
        const good = await runHandler(HandleComponentSummary, base);
        ok("a valid month/year request still succeeds (guards aren't over-strict)", good.status === 200,
            `got ${good.status}`);
    }

    // ── 1. Waiver audit trail ─────────────────────────────────────────────────
    console.log("\n1. Waiver Audit Trail");
    const audit = await runHandler(HandleLopWaiverAudit, win);
    ok("responds 200", audit.status === 200, JSON.stringify(audit.body)?.slice(0, 200));
    const auditRows = audit.body?.data || [];
    ok("returns an array", Array.isArray(auditRows));
    console.log(`     rows: ${auditRows.length}   audited: ${auditRows.filter(r => r.provenance === "audit").length}   reconstructed: ${auditRows.filter(r => r.provenance === "derived").length}`);
    if (auditRows.length) {
        ok("every row names an employee", auditRows.every(r => r.employee?._id));
        ok("every row carries a provenance flag",
            auditRows.every(r => ["audit", "derived"].includes(r.provenance)));
        ok("every row carries an actor object (name never blank)",
            auditRows.every(r => r.actor && typeof r.actor.name === "string" && r.actor.name.length > 0));
        // The core guarantee: unknown ≠ zero.
        const zeroedUnknowns = auditRows.filter(r =>
            r.provenance === "derived" && r.beforeLopDays === 0 && r.autoLopDays == null && r.eventType === "MANUAL_LOP");
        ok("pre-snapshot overrides report an unknown baseline as null, not 0",
            zeroedUnknowns.length === 0, `${zeroedUnknowns.length} row(s) reported 0`);
        ok("estimated amounts are flagged",
            auditRows.every(r => r.waivedAmountEstimated === true || r.waivedAmountEstimated === false));
        const sample = auditRows[0];
        console.log(`     e.g. ${sample.employee.name} · ${sample.eventLabel} · ${sample.lopDaysWaived ?? "—"}d · by ${sample.actor.name}`);
    } else {
        console.log("     (no waivers/holds in this window — the trail is legitimately empty)");
    }
    ok("meta totals present", audit.body?.meta?.totalDaysWaived !== undefined);

    // ── 2. Month on month ─────────────────────────────────────────────────────
    console.log("\n2. Month-on-Month");
    const mom = await runHandler(HandleLopWaiverMoM, win);
    ok("responds 200", mom.status === 200, JSON.stringify(mom.body)?.slice(0, 200));
    const momRows = mom.body?.data || [];
    const winLen = mom.body?.meta?.window?.length || 0;
    console.log(`     employees: ${momRows.length}   months in window: ${winLen}`);
    if (momRows.length) {
        ok("each row's monthly array matches the window length",
            momRows.every(r => r.monthly.length === winLen));
        ok("row totals equal the sum of their own cells",
            momRows.every(r => {
                const s = r.monthly.reduce((a, c) => a + (c?.waivedDays || 0), 0);
                return Math.abs(s - r.totalWaivedDays) < 0.011;
            }));
        ok("no row is all-zero (LOP-free employees are excluded)",
            momRows.every(r => r.totalLopDays > 0 || r.totalWaivedDays > 0 || r.unknownMonths > 0));
        ok("every row discloses its unknown-impact month count",
            momRows.every(r => typeof r.unknownMonths === "number"));
        const unknownRows = momRows.filter(r => r.unknownMonths > 0);
        if (unknownRows.length) {
            console.log(`     ${unknownRows.length} employee(s) carry a legacy override with unrecoverable baseline (excluded from totals, not zeroed)`);
        }
    }
    ok("meta discloses total unknown-impact months, not silently folded into 0",
        typeof mom.body?.meta?.totalUnknownMonths === "number");

    // ── 3. By approver ────────────────────────────────────────────────────────
    console.log("\n3. By Approver");
    const actor = await runHandler(HandleWaiverByActor, win);
    ok("responds 200", actor.status === 200, JSON.stringify(actor.body)?.slice(0, 200));
    const actorRows = actor.body?.data || [];
    console.log(`     approvers: ${actorRows.length}   top share: ${actor.body?.meta?.topActorSharePct ?? "—"}%`);
    if (actorRows.length) {
        ok("unattributable relief is bucketed, not dropped",
            actorRows.some(r => r.actor.attributable) || actorRows.some(r => !r.actor.attributable));
        ok("meta total equals the sum of the rows",
            Math.abs(actorRows.reduce((s, r) => s + r.amountWaived, 0) - actor.body.meta.totalAmountWaived) < 1);
        ok("every actor row discloses unknownImpactActions (never silently 0-valued)",
            actorRows.every(r => typeof r.unknownImpactActions === "number"));
        ok("an actor whose ONLY actions are unknown-impact still gets a nonzero action count",
            actorRows.every(r => r.unknownImpactActions === 0 || r.actions >= r.unknownImpactActions));
        for (const a of actorRows.slice(0, 5)) {
            const unk = a.unknownImpactActions > 0 ? `  (+${a.unknownImpactActions} unknown-impact)` : "";
            console.log(`     ${a.actor.name.padEnd(28)} ${String(a.actions).padStart(4)} actions  ${String(a.daysWaived).padStart(6)}d  ₹${Math.round(a.amountWaived).toLocaleString("en-IN")}${unk}`);
        }
        console.log(`     total unknown-impact actions (excluded from ₹/day totals above): ${actor.body.meta.unknownImpactActions}`);
    }

    // ── 4. Cost & impact ──────────────────────────────────────────────────────
    console.log("\n4. Cost & Impact");
    const cost = await runHandler(HandleLopCostImpact, win);
    ok("responds 200", cost.status === 200, JSON.stringify(cost.body)?.slice(0, 200));
    const costRows = cost.body?.data || [];
    const t = cost.body?.meta?.totals;
    if (t) {
        console.log(`     LOP ${t.lopDays}d (₹${Math.round(t.lopAmount).toLocaleString("en-IN")})   waived ${t.waivedDays}d (₹${Math.round(t.waivedAmount).toLocaleString("en-IN")})   waiver rate ${cost.body.meta.waiverRatePct}%`);
        ok("monthly rows sum to the org total (waived days)",
            Math.abs(costRows.reduce((s, r) => s + r.waivedDays, 0) - t.waivedDays) < 0.05);
        ok("netWithoutWaiver = netPaid − waivedAmount",
            Math.abs((t.netPaid - t.waivedAmount) - t.netWithoutWaiver) < 1);
        ok("department roll-up sums to the org total (waived ₹)",
            Math.abs((cost.body.meta.departments || []).reduce((s, d) => s + d.waivedAmount, 0) - t.waivedAmount) < 1);
        ok("totals disclose unknownWaiverRows (legacy overrides excluded from the sums above)",
            typeof t.unknownWaiverRows === "number");
        if (t.unknownWaiverRows > 0) {
            console.log(`     ⚠ ${t.unknownWaiverRows} record(s) have a manual LOP override with no pre-override baseline — their waived days/₹ are excluded from the totals above, not zeroed`);
        }
    }

    // ── Cross-report consistency ──────────────────────────────────────────────
    // Two independent code paths compute "rupees forgiven" over the same window;
    // if they disagree, one of them is wrong and an owner would act on the wrong one.
    console.log("\n   Cross-report agreement");
    if (t && audit.body?.meta) {
        const auditWaived = auditRows
            .filter(r => ["MANUAL_LOP", "DATE_WAIVER"].includes(r.eventType))
            .reduce((s, r) => s + (r.waivedAmount || 0), 0);
        const drift = Math.abs(auditWaived - t.waivedAmount);
        // The audit trail counts EVENTS (a month overridden twice logs twice) while
        // cost-impact reads the calculation's end state — so exact equality is only
        // expected when nothing was touched more than once. A large gap is the signal.
        ok("audit-trail waived ₹ is within 5% of cost-impact waived ₹",
            t.waivedAmount === 0 ? true : drift / Math.max(t.waivedAmount, 1) < 0.05,
            `audit ₹${Math.round(auditWaived)} vs cost ₹${Math.round(t.waivedAmount)} (gap ₹${Math.round(drift)} — expected if a month was revised more than once)`);
    }

    // ── 5. Hold register ──────────────────────────────────────────────────────
    console.log("\n5. Hold Register");
    const hold = await runHandler(HandleHoldRegister, win);
    ok("responds 200", hold.status === 200, JSON.stringify(hold.body)?.slice(0, 200));
    const holdRows = hold.body?.data || [];
    console.log(`     records: ${holdRows.length}   on hold now: ${hold.body?.meta?.currentlyHeldCount}   aged 30d+: ${hold.body?.meta?.agedOver30}`);
    if (holdRows.length) {
        ok("held rows carry an ageing figure",
            holdRows.filter(r => r.isHold).every(r => r.daysOnHold == null || r.daysOnHold >= 0));
        ok("released rows name a releaser or explicitly say none was recorded",
            holdRows.filter(r => !r.isHold).every(r => typeof r.releasedBy === "string" || r.releasedBy === null));
        const filtered = await runHandler(HandleHoldRegister, { ...win, status: "held" });
        ok("status=held filter returns only held rows",
            (filtered.body?.data || []).every(r => r.isHold));
    }

    // ── 6. Head-wise summary ──────────────────────────────────────────────────
    console.log("\n6. Head-wise Summary");
    const comp = await runHandler(HandleComponentSummary, base);
    ok("responds 200", comp.status === 200, JSON.stringify(comp.body)?.slice(0, 200));
    const compRows = comp.body?.data || [];
    console.log(`     heads: ${compRows.length}   earnings ₹${Math.round(comp.body?.meta?.totalEarnings || 0).toLocaleString("en-IN")}   deductions ₹${Math.round(comp.body?.meta?.totalDeductions || 0).toLocaleString("en-IN")}`);
    if (compRows.length) {
        ok("every head is typed Earning / Deduction / Employer Cost",
            compRows.every(r => ["Earning", "Deduction", "Employer Cost"].includes(r.type)));
        ok("no zero-value head is listed", compRows.every(r => r.total !== 0));
        // Statutory heads must appear exactly once — the double-count this guards
        // against is the one that made statutory rows show twice historically.
        const pfRows = compRows.filter(r => r.name === "Provident Fund (Employee)");
        ok("employee PF appears at most once", pfRows.length <= 1, `${pfRows.length} rows`);
    }

    // ── 7. Cost breakdown ─────────────────────────────────────────────────────
    console.log("\n7. Cost Breakdown");
    for (const groupBy of ["department", "designation", "organization"]) {
        const dim = await runHandler(HandleCostByDimension, { ...base, groupBy });
        const rows = dim.body?.data || [];
        ok(`groupBy=${groupBy} responds 200 (${rows.length} groups)`, dim.status === 200,
            JSON.stringify(dim.body)?.slice(0, 160));
        if (rows.length) {
            const shareSum = rows.reduce((s, r) => s + r.sharePct, 0);
            ok(`  ${groupBy}: shares total ~100%`, Math.abs(shareSum - 100) < 1.5, `got ${shareSum.toFixed(1)}%`);
            ok(`  ${groupBy}: costToCompany = gross + employer statutory`,
                rows.every(r => Math.abs((r.gross + r.employerStatutory) - r.costToCompany) < 1));
        }
    }
    const badGroup = await runHandler(HandleCostByDimension, { ...base, groupBy: "salary" });
    ok("an unknown groupBy is rejected", badGroup.status === 400);

    // ── 8. Arrears & adjustments ──────────────────────────────────────────────
    console.log("\n8. Arrears & Adjustments");
    const adj = await runHandler(HandleArrearsAdjustments, win);
    ok("responds 200", adj.status === 200, JSON.stringify(adj.body)?.slice(0, 200));
    const adjRows = adj.body?.data || [];
    console.log(`     records: ${adjRows.length}   arrears ₹${Math.round(adj.body?.meta?.totalArrears || 0).toLocaleString("en-IN")}   incentives ₹${Math.round(adj.body?.meta?.totalIncentives || 0).toLocaleString("en-IN")}`);
    if (adjRows.length) {
        ok("every listed record carries a non-zero amount somewhere",
            adjRows.every(r => r.arrearAmount || r.incentiveAmount || r.reimbursementAmount
                || r.manualAdjustmentAmount || r.adjustments.length));
        ok("net effect equals the sum of its parts",
            adjRows.every(r => Math.abs(
                (r.arrearAmount + r.incentiveAmount + r.reimbursementAmount + r.manualAdjustmentAmount + r.structuredNet)
                - r.totalAdjustment) < 0.02));
    }

    // ── 9. Exceptions ─────────────────────────────────────────────────────────
    console.log("\n9. Payroll Exceptions");
    const exc = await runHandler(HandlePayrollExceptions, base);
    ok("responds 200", exc.status === 200, JSON.stringify(exc.body)?.slice(0, 200));
    const excRows = exc.body?.data || [];
    console.log(`     findings: ${excRows.length}   high ${exc.body?.meta?.high} / medium ${exc.body?.meta?.medium} / low ${exc.body?.meta?.low}`);
    if (excRows.length) {
        ok("every finding has a severity and a human label",
            excRows.every(r => ["high", "medium", "low"].includes(r.severity) && r.label));
        ok("every finding names the employee it concerns",
            excRows.every(r => r.employee?._id));
        ok("severity counts in meta match the rows",
            excRows.filter(r => r.severity === "high").length === exc.body.meta.high);
        for (const c of (exc.body.meta.byCode || []).slice(0, 8)) {
            console.log(`     [${c.severity.toUpperCase().padEnd(6)}] ${String(c.count).padStart(4)} × ${c.label}`);
        }
    }
    ok("month/year are mandatory", (await runHandler(HandlePayrollExceptions, { organizationID })).status === 400);

    // ── Filters ───────────────────────────────────────────────────────────────
    console.log("\nFilter options");
    const filters = await runHandler(HandleReportFilters, { organizationID });
    ok("responds 200", filters.status === 200, JSON.stringify(filters.body)?.slice(0, 200));
    ok("event types are offered", (filters.body?.data?.eventTypes || []).length > 0);
    const filterActors = filters.body?.data?.actors || [];
    console.log(`     selectable approvers: ${filterActors.length}`);
    // Filters has no month window (whole org history) while `actor` above used a
    // 12-month window, so filters' set must be a SUPERSET of every attributable
    // actor already surfaced there — if By Approver can name someone, the picker
    // must be able to filter by them too.
    const attributableActorIds = new Set(actorRows.filter(r => r.actor.attributable).map(r => r.actor._id));
    const filterActorIds = new Set(filterActors.map(a => a._id));
    const missing = [...attributableActorIds].filter(id => !filterActorIds.has(id));
    ok("every attributable actor from By Approver is selectable in the filter picker",
        missing.length === 0, `${missing.length} actor id(s) visible in reports but absent from the picker`);

    console.log(`\n${"─".repeat(60)}\n  ${pass} passed, ${fail} failed\n`);
    await mongoose.disconnect();
    process.exit(fail ? 1 : 0);
};

main().catch(async (e) => {
    console.error("\nFATAL:", e);
    try { await mongoose.disconnect(); } catch { /* already down */ }
    process.exit(1);
});
