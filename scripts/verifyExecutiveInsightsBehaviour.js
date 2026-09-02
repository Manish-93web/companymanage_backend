/**
 * verifyExecutiveInsightsBehaviour.js — proves GET /executive-insights/manager-behaviour
 * against REAL data.
 *
 *   node scripts/verifyExecutiveInsightsBehaviour.js                 (auto-picks the busiest org)
 *   node scripts/verifyExecutiveInsightsBehaviour.js 7 2026 <organizationID> [periodMonths]
 *
 * Runs the handler through a fake req/res against the live database — no HTTP, no auth.
 * Read-only.
 *
 * What it proves beyond "no exception was thrown":
 *  - Org scoping + month/year validation are enforced (403 / 400, not a silently wrong period).
 *  - Every per-approver figure is RE-DERIVED here by walking raw Leave documents in plain
 *    JavaScript — a completely different route to the answer than the handler's aggregation,
 *    so a bug would have to occur identically in both to pass.
 *  - Hold time is measured from the PREVIOUS stage, not from the request date, on
 *    multi-stage requests — the thing that would silently charge an HR for a manager's delay.
 *  - approved + rejected = decisions, and decisions >= distinct requests (the same request
 *    can genuinely be actioned twice).
 *  - Rates are null (never 0) where the denominator is 0, and pagination slices without
 *    losing or duplicating a row.
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import { Leave } from "../models/Leave.model.js";
import { Organization } from "../models/Organization.model.js";
import { HandleManagerBehaviour } from "../controllers/ExecutiveInsights.controller.js";
import { resolveReportOrgIds } from "../utils/reportScope.js";

dotenv.config();

let pass = 0, fail = 0;
const ok = (label, cond, extra = "") => {
    console.log(`  ${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : `  ->  ${extra}`}`);
    cond ? pass++ : fail++;
};

const runHandler = async (handler, query, reqExtra = {}) => {
    const req = { query, headers: {}, ORGID: undefined, AdminId: undefined, ...reqExtra };
    const captured = { status: 200, body: null };
    const res = {
        status(code) { captured.status = code; return this; },
        json(body) { captured.body = body; return this; },
    };
    await handler(req, res);
    return captured;
};

const MS_PER_DAY = 1000 * 60 * 60 * 24;
const DELAYED = 3;   // must match DELAYED_DECISION_DAYS in the controller

const main = async () => {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI || process.env.DATABASE_URL;
    if (!uri) throw new Error("No Mongo URI in .env");
    await mongoose.connect(uri);
    console.log(`\nConnected: ${mongoose.connection.name}\n`);

    const argMonth = parseInt(process.argv[2], 10);
    const argYear = parseInt(process.argv[3], 10);
    const argOrg = process.argv[4];
    const periodMonths = parseInt(process.argv[5], 10) || 6;

    let organizationID = argOrg;
    if (!organizationID) {
        const busiest = await Leave.aggregate([
            { $match: { "approvalHistory.0": { $exists: true } } },
            { $group: { _id: "$organizationID", n: { $sum: 1 } } },
            { $sort: { n: -1 } }, { $limit: 1 },
        ]);
        if (!busiest.length) {
            console.log("No leave with an approval trail in this database — nothing to verify.");
            await mongoose.disconnect(); return;
        }
        organizationID = String(busiest[0]._id);
    }
    const now = new Date();
    const month = Number.isFinite(argMonth) ? argMonth : now.getMonth() + 1;
    const year = Number.isFinite(argYear) ? argYear : now.getFullYear();
    const orgName = (await Organization.findById(organizationID).select("name").lean())?.name || organizationID;
    console.log(`Period: ${month}/${year} back ${periodMonths} months   Org: ${orgName}\n`);

    console.log("Guards");
    ok("no organizationID + no req.ORGID => 403",
        (await runHandler(HandleManagerBehaviour, { month: String(month), year: String(year) })).status === 403);
    ok("month=abc => 400",
        (await runHandler(HandleManagerBehaviour, { month: "abc", year: String(year), organizationID })).status === 400);

    const r = await runHandler(HandleManagerBehaviour, {
        month: String(month), year: String(year), organizationID, periodMonths: String(periodMonths),
    });
    if (r.status !== 200) {
        console.log(`\nHandler returned ${r.status}: ${r.body?.message}`);
        await mongoose.disconnect(); process.exit(1);
    }
    const rows = r.body.data, meta = r.body.meta;
    console.log(`\nReturned: ${meta.approverCount} approver(s), ${meta.totalDecisions} decisions, ${meta.totalDelayed} delayed (>${meta.delayedThresholdDays}d), org avg hold ${meta.orgAvgHoldDays} days`);
    console.log(`Coverage: ${meta.coverage.withApprovalTrail}/${meta.coverage.decidedRequestsInWindow} decided requests have a trail (${meta.coverage.pct}%)`);
    if (meta.scoring?.coverageGate) {
        console.log(`Coverage gate: withheld=${meta.scoring.coverageGate.withheldForLowCoverage} (needs >= ${meta.scoring.coverageGate.minCoveragePctRequired}%)`);
    }
    for (const a of rows) {
        console.log(`  ${a.name} (${a.role}) decisions=${a.decisions} req=${a.requests} appr=${a.approved} rej=${a.rejected} rate=${a.approvalRatePct}% avgHold=${a.avgHoldDays}d max=${a.maxHoldDays}d delayed=${a.delayedDecisions}`);
    }

    // ── Independent re-derivation, in plain JS over raw documents ────────────
    const { orgIDs } = await resolveReportOrgIds({ query: {} }, organizationID);
    const orgObjectIds = orgIDs.map(id => new mongoose.Types.ObjectId(id));
    const windowStart = new Date(Date.UTC(year, month - periodMonths, 1));
    const windowEnd = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));

    const raw = await Leave.find({
        organizationID: { $in: orgObjectIds }, "approvalHistory.0": { $exists: true },
    }).select("employee createdAt approvalHistory").lean();

    const expect = new Map();
    let multiStageChecked = 0;
    for (const l of raw) {
        const hist = l.approvalHistory || [];
        for (let i = 0; i < hist.length; i++) {
            const e = hist[i];
            if (!e.at || new Date(e.at) < windowStart || new Date(e.at) > windowEnd) continue;
            const from = i === 0 ? l.createdAt : (hist[i - 1].at || l.createdAt);
            if (i > 0) multiStageChecked++;
            const key = String(e.approvedBy);
            if (!expect.has(key)) expect.set(key, { decisions: 0, approved: 0, rejected: 0, holdSum: 0, timed: 0, delayed: 0, requests: new Set(), employees: new Set(), perEmp: new Map() });
            const a = expect.get(key);
            a.decisions++;
            if (e.status === "Approved") a.approved++;
            if (e.status === "Rejected") a.rejected++;
            a.requests.add(String(l._id));
            a.employees.add(String(l.employee));
            const days = from ? (new Date(e.at) - new Date(from)) / MS_PER_DAY : null;
            if (days !== null && days >= 0) { a.holdSum += days; a.timed++; }
            if (days !== null && days > DELAYED) a.delayed++;

            // Per-(approver, employee) — the layer the comparison columns are built on.
            const ek = String(l.employee);
            if (!a.perEmp.has(ek)) a.perEmp.set(ek, { decisions: 0, approved: 0, timed: 0, holdSum: 0 });
            const pe = a.perEmp.get(ek);
            pe.decisions++;
            if (e.status === "Approved") pe.approved++;
            if (days !== null && days >= 0) { pe.timed++; pe.holdSum += days; }
        }
    }

    console.log(`\nIndependently re-derived (${multiStageChecked} decision(s) measured from a PREVIOUS stage, not the request date)`);
    ok(`approver count matches (${expect.size})`, rows.length === expect.size, `handler ${rows.length}`);

    let mismatches = [];
    for (const a of rows) {
        const e = expect.get(a.approverID);
        if (!e) { mismatches.push(`${a.name}: not found in re-derivation`); continue; }
        const avg = e.timed > 0 ? Math.round((e.holdSum / e.timed) * 100) / 100 : null;
        if (a.decisions !== e.decisions) mismatches.push(`${a.name}: decisions ${a.decisions} vs ${e.decisions}`);
        if (a.approved !== e.approved) mismatches.push(`${a.name}: approved ${a.approved} vs ${e.approved}`);
        if (a.rejected !== e.rejected) mismatches.push(`${a.name}: rejected ${a.rejected} vs ${e.rejected}`);
        if (a.requests !== e.requests.size) mismatches.push(`${a.name}: requests ${a.requests} vs ${e.requests.size}`);
        if (a.employeesCovered !== e.employees.size) mismatches.push(`${a.name}: employees ${a.employeesCovered} vs ${e.employees.size}`);
        if (a.delayedDecisions !== e.delayed) mismatches.push(`${a.name}: delayed ${a.delayedDecisions} vs ${e.delayed}`);
        if (avg === null ? a.avgHoldDays !== null : Math.abs(a.avgHoldDays - avg) > 0.011) mismatches.push(`${a.name}: avgHold ${a.avgHoldDays} vs ${avg}`);
    }
    ok("every per-approver figure matches the independent walk", mismatches.length === 0, mismatches.join(" | "));
    if (multiStageChecked === 0) console.log("  (no multi-stage decision in this window — the previous-stage rule was not exercised here)");

    // ── Comparison columns ───────────────────────────────────────────────────
    const MIN_CMP = meta.comparison?.minDecisionsPerEmployee ?? 3;
    let cmpMismatches = [], exercised = 0;
    for (const a of rows) {
        const e = expect.get(a.approverID);
        if (!e) continue;
        const cmp = [...e.perEmp.values()].filter(p => p.decisions >= MIN_CMP)
            .map(p => ({ approvalPct: Math.round((p.approved / p.decisions) * 10000) / 100 }));
        if (a.comparedEmployees !== cmp.length) cmpMismatches.push(`${a.name}: comparedEmployees ${a.comparedEmployees} vs ${cmp.length}`);
        if (cmp.length >= 2) {
            exercised++;
            const pcts = cmp.map(c => c.approvalPct);
            const spread = Math.round((Math.max(...pcts) - Math.min(...pcts)) * 100) / 100;
            if (Math.abs((a.approvalSpreadPts ?? -1) - spread) > 0.011) cmpMismatches.push(`${a.name}: approvalSpreadPts ${a.approvalSpreadPts} vs ${spread}`);
            if (!a.mostApprovedEmployee || !a.leastApprovedEmployee) cmpMismatches.push(`${a.name}: spread reported without naming both ends`);
        } else if (a.approvalSpreadPts !== null) {
            // The important direction: fewer than two comparable employees must be null, NOT
            // 0 — a 0 there would read as "treats everyone identically".
            cmpMismatches.push(`${a.name}: spread should be null with ${cmp.length} comparable employee(s), got ${a.approvalSpreadPts}`);
        }
    }
    ok("comparison columns match the independent per-employee walk", cmpMismatches.length === 0, cmpMismatches.join(" | "));
    console.log(exercised > 0
        ? `  spread was computable for ${exercised} approver(s) (>= 2 employees with >= ${MIN_CMP} decisions each)`
        : `  (no approver has 2+ employees with >= ${MIN_CMP} decisions in this window — the spread maths was not exercised, only its null path)`);

    console.log("\nInternal consistency");
    ok("approved + rejected = decisions, for every approver",
        rows.every(a => a.approved + a.rejected === a.decisions), "mismatch");
    ok("decisions >= distinct requests, for every approver",
        rows.every(a => a.decisions >= a.requests), "more requests than decisions is impossible");
    ok("approval% + rejection% = 100 wherever there are decisions",
        rows.every(a => a.decisions === 0 || Math.abs(a.approvalRatePct + a.rejectionRatePct - 100) < 0.011), "mismatch");
    ok("rates are null (not 0) when there is nothing to divide by",
        rows.every(a => a.decisions > 0 ? a.approvalRatePct !== null : a.approvalRatePct === null), "0% reported for no decisions");
    ok("avgHoldDays is null (not 0) when no decision had a usable timestamp pair",
        rows.every(a => a.avgHoldDays === null || a.avgHoldDays >= 0), "negative or fabricated average");
    ok("meta.totalDecisions equals the sum of the rows",
        meta.totalDecisions === rows.reduce((s, a) => s + a.decisions, 0), "mismatch");
    ok("coverage is reported honestly, not assumed complete",
        typeof meta.coverage?.decidedRequestsInWindow === "number" && typeof meta.coverage?.withApprovalTrail === "number"
        && meta.coverage.withApprovalTrail <= meta.coverage.decidedRequestsInWindow, "coverage missing or impossible");
    // ── Tier D scores ────────────────────────────────────────────────────────
    // These are heuristics, so the bar is not "is the number right" (there is no ground
    // truth) but "is it reproducible, explainable, and honest about what it could not
    // measure". Each assertion below checks one of those three.
    console.log("\nScores");
    const cfg = meta.scoring?.config;
    ok("the report states where its weights came from", !!cfg && ["organization", "inherited", "default"].includes(meta.scoring?.source),
        `source=${meta.scoring?.source}`);
    ok("scores are labelled as heuristics, not predictions",
        /heuristic|not validated/i.test(meta.scoring?.interpretation || ""), meta.scoring?.interpretation);
    ok("Conflict Probability is still absent AND says why",
        !!meta.scoring?.unavailable?.conflictProbability
        && !rows.some(r => "conflictProbability" in r), "either computed or silently dropped");

    const scoreProblems = [];
    // An org can switch scoring off; the rows then carry no score keys at all, which is the
    // intended behaviour (hide, don't show zeros) rather than a failure.
    if (meta.scoring?.enabled === false) {
        ok("scoring disabled => no score keys on any row, rather than zeros",
            !rows.some(r => r.favouritism || r.neglect), "score keys present while scoring is off");
    } else {
    for (const r of rows) {
        for (const key of ["favouritism", "neglect"]) {
            const s = r[key];
            if (!s) { scoreProblems.push(`${r.name}: ${key} missing entirely`); continue; }
            // Below the evidence bar the score MUST be null, and must say why.
            if (r.decisions < cfg.minDecisionsForScore) {
                if (s.value !== null) scoreProblems.push(`${r.name}: ${key} scored on only ${r.decisions} decisions`);
                if (!s.reason) scoreProblems.push(`${r.name}: ${key} is null with no reason given`);
                continue;
            }
            if (s.value === null) { if (!s.reason) scoreProblems.push(`${r.name}: ${key} null with no reason`); continue; }
            if (s.value < 0 || s.value > 100) scoreProblems.push(`${r.name}: ${key}=${s.value} outside 0-100`);
            if (!s.band) scoreProblems.push(`${r.name}: ${key} has a value but no band`);
            const expectedBand = s.value >= cfg.bands.highBand ? "High" : s.value >= cfg.bands.moderateBand ? "Moderate" : "Low";
            if (s.band !== expectedBand) scoreProblems.push(`${r.name}: ${key} band ${s.band}, expected ${expectedBand} for ${s.value}`);
            // Interpretability: contributions must reconstruct the score.
            if (!s.factors?.length) scoreProblems.push(`${r.name}: ${key} has a value but no factor breakdown`);
            const contrib = (s.factors || []).reduce((a, f) => a + (f.contribution ?? 0), 0);
            if (Math.abs(contrib - s.value) > 0.05) scoreProblems.push(`${r.name}: ${key} factors sum to ${contrib.toFixed(2)} but score is ${s.value}`);
            // A factor that could not be measured must be null, never silently 0.
            for (const f of s.factors || []) {
                if (f.raw === null && f.contribution !== null) scoreProblems.push(`${r.name}: ${key}/${f.key} contributed despite an unmeasurable input`);
            }
        }
    }
    ok("every score is in range, correctly banded, and its factors sum back to it",
        scoreProblems.length === 0, scoreProblems.slice(0, 4).join(" | "));

    // ── Coverage gate (2026-08-31) ─────────────────────────────────────────────
    // A partial approvalHistory trail is not just a smaller sample, it can be an UNEVENLY
    // smaller one — so below meta.scoring.coverageGate's threshold, every score must be
    // withheld regardless of how many decisions an approver individually has. Proving this
    // actually fires (not just that the field exists) needs a row with enough decisions to
    // otherwise have cleared minDecisionsForScore.
    const gate = meta.scoring?.coverageGate;
    if (gate) {
        const eligibleRows = rows.filter(r => r.decisions >= cfg.minDecisionsForScore);
        if (gate.withheldForLowCoverage) {
            ok("coverage gate ACTUALLY FIRES: every decision-eligible approver is still nulled with the coverage reason",
                eligibleRows.every(r => r.favouritism?.value === null && r.neglect?.value === null
                    && /coverage/i.test(r.favouritism?.reason || "") && /coverage/i.test(r.neglect?.reason || "")),
                "a decision-eligible approver scored despite the gate being withheld=true");
            ok("coverage gate exercised on a non-trivial sample (not just an empty period)",
                eligibleRows.length > 0, "no approver had enough decisions to prove the gate suppressed anything");
        } else {
            ok("coverage gate not withheld => no score was nulled FOR the coverage reason specifically",
                !rows.some(r => /coverage/i.test(r.favouritism?.reason || "") || /coverage/i.test(r.neglect?.reason || "")),
                "a score cites the coverage gate while withheldForLowCoverage=false");
        }
    }

    const scored = rows.filter(r => r.favouritism?.value !== null || r.neglect?.value !== null);
    console.log(`  ${scored.length}/${rows.length} approver(s) cleared the ${cfg?.minDecisionsForScore}-decision bar and got a score`);
    for (const r of scored) {
        console.log(`    ${r.name}: favouritism=${r.favouritism?.value ?? "—"} (${r.favouritism?.band ?? "n/a"}) neglect=${r.neglect?.value ?? "—"} (${r.neglect?.band ?? "n/a"})`);
    }
    }

    // Pagination must slice, not lose or duplicate.
    const p1 = await runHandler(HandleManagerBehaviour, { month: String(month), year: String(year), organizationID, periodMonths: String(periodMonths), page: "1", limit: "2" });
    const p2 = await runHandler(HandleManagerBehaviour, { month: String(month), year: String(year), organizationID, periodMonths: String(periodMonths), page: "2", limit: "2" });
    const ids = [...p1.body.data, ...p2.body.data].map(a => a.approverID);
    ok("page 1 + page 2 are disjoint and match the unpaginated head",
        new Set(ids).size === ids.length && ids.every((id, i) => id === rows[i]?.approverID),
        `${ids.join(",")} vs ${rows.slice(0, 4).map(a => a.approverID).join(",")}`);
    ok("pagination meta reports the full total, not the page size",
        p1.body.meta.pagination.total === rows.length, `${p1.body.meta.pagination.total} vs ${rows.length}`);

    console.log(`\n${pass} passed, ${fail} failed\n`);
    await mongoose.disconnect();
    process.exit(fail ? 1 : 0);
};

main().catch(async (e) => {
    console.error(e);
    try { await mongoose.disconnect(); } catch { /* already closed */ }
    process.exit(1);
});
