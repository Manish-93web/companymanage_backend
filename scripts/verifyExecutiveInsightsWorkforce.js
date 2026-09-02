/**
 * verifyExecutiveInsightsWorkforce.js — proves GET /executive-insights/workforce against
 * REAL data.
 *
 *   node scripts/verifyExecutiveInsightsWorkforce.js            (auto-picks the busiest org)
 *   node scripts/verifyExecutiveInsightsWorkforce.js 7 2026 <organizationID>
 *
 * Runs the handler through a fake req/res against the live database — no HTTP, no auth.
 * Read-only: creates nothing, deletes nothing.
 *
 * What it actually proves, beyond "no exception was thrown":
 *  - Org scoping is enforced (no org + no req.ORGID => 403) and month/year validation
 *    rejects garbage with 400 rather than silently reporting on some other period.
 *  - Every headline number is RE-DERIVED here with an independent query and compared:
 *    headcount, joiners, exits and the age-bucket total are each recomputed straight from
 *    the Employee collection, not trusted from the controller.
 *  - The carried-forward trend (closing = opening + joiners − exits) matches a genuine
 *    as-of count taken independently for the final month — this is the one piece of the
 *    handler that trades a re-count for arithmetic, so it is the piece worth checking.
 *  - Attrition is null (never 0) when average headcount is 0, and retention is its exact
 *    complement.
 *  - byDepartment sums equal the summary totals, so the table can't disagree with the tiles.
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import { Employee } from "../models/Employee.model.js";
import { Organization } from "../models/Organization.model.js";
import { HandleWorkforce } from "../controllers/ExecutiveInsights.controller.js";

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

// Independent re-implementations of the handler's definitions, written as plain Mongo
// queries rather than reusing its aggregation — a shared helper would make both sides
// wrong together and prove nothing.
//
// Exit date follows utils/statutoryReportUtils.js `exitDateOf`: lastWorkingDay →
// relievingDate → resignationDate. Raw `resignationDate` is the SUBMISSION date
// (Resignation.controller.js sets it to `new Date()` when a resignation is filed), so using
// it alone drops notice-period employees out of headcount early and books exits a month or
// more too soon — that was a real bug, caught by this script's notice-period assertion.
const exitDateOf = (e) => e.lastWorkingDay || e.relievingDate || e.resignationDate || null;
const notUnknownExit = {
    $nor: [{ status: { $ne: "Active" }, lastWorkingDay: null, relievingDate: null, resignationDate: null }],
};
// Expressed with $expr so the same three-field precedence is applied inside Mongo, matching
// exitDateOf() above without importing anything from the controller.
const EXIT_DATE = { $ifNull: ["$lastWorkingDay", { $ifNull: ["$relievingDate", { $ifNull: ["$resignationDate", null] }] }] };
const presentAt = (orgIDs, d) => ({
    organizationID: { $in: orgIDs },
    ...notUnknownExit,
    joiningDate: { $not: { $gt: d } },   // null/missing joiningDate passes, as the handler intends
    $expr: { $or: [{ $eq: [EXIT_DATE, null] }, { $gt: [EXIT_DATE, d] }] },
});

const main = async () => {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI || process.env.DATABASE_URL;
    if (!uri) throw new Error("No Mongo URI in .env (MONGODB_URI / MONGO_URI / DATABASE_URL)");
    await mongoose.connect(uri);
    console.log(`\nConnected: ${mongoose.connection.name}\n`);

    const argMonth = parseInt(process.argv[2], 10);
    const argYear = parseInt(process.argv[3], 10);
    const argOrg = process.argv[4];

    // Pick the org with the most employees — the one where a wrong number is visible.
    let organizationID = argOrg;
    if (!organizationID) {
        const busiest = await Employee.aggregate([
            { $group: { _id: "$organizationID", n: { $sum: 1 } } },
            { $sort: { n: -1 } },
            { $limit: 1 },
        ]);
        if (!busiest.length) {
            console.log("No Employee documents in this database — nothing to verify against.");
            await mongoose.disconnect();
            return;
        }
        organizationID = String(busiest[0]._id);
    }
    const now = new Date();
    const month = Number.isFinite(argMonth) ? argMonth : now.getMonth() + 1;
    const year = Number.isFinite(argYear) ? argYear : now.getFullYear();
    const orgName = (await Organization.findById(organizationID).select("name").lean())?.name || organizationID;

    console.log(`Period under test: ${month}/${year}   Org: ${orgName} (${organizationID})\n`);

    // ── Guards ───────────────────────────────────────────────────────────────
    console.log("Guards");
    const noOrg = await runHandler(HandleWorkforce, { month: String(month), year: String(year) });
    ok("no organizationID + no req.ORGID => 403", noOrg.status === 403, `got ${noOrg.status}`);
    const badMonth = await runHandler(HandleWorkforce, { month: "13", year: String(year), organizationID });
    ok("month=13 => 400", badMonth.status === 400, `got ${badMonth.status}`);
    const badYear = await runHandler(HandleWorkforce, { month: String(month), year: "1899", organizationID });
    ok("year=1899 => 400", badYear.status === 400, `got ${badYear.status}`);

    // ── Real run ─────────────────────────────────────────────────────────────
    const trendMonths = 12;
    const r = await runHandler(HandleWorkforce, {
        month: String(month), year: String(year), organizationID, trendMonths: String(trendMonths),
    });
    if (r.status !== 200) {
        console.log(`\nHandler returned ${r.status}: ${r.body?.message}`);
        await mongoose.disconnect();
        process.exit(1);
    }
    const { summary, byDepartment, ageDistribution, trend } = r.body.data;
    const meta = r.body.meta;

    console.log("\nReturned");
    console.log(`  headcount ${summary.headcount} | joiners ${summary.joiners} | exits ${summary.exits} | net ${summary.netChange}`);
    console.log(`  attrition ${summary.attritionPct}% | retention ${summary.retentionPct}% | avg tenure ${summary.avgTenureMonths} months`);
    console.log(`  departments ${byDepartment.length} | age buckets ${ageDistribution.map(b => `${b.bucket}:${b.count}`).join(" ")}`);
    console.log(`  excluded: unknownExitDate ${meta.excluded.unknownExitDate}, noJoiningDate ${meta.excluded.noJoiningDate}`);

    // The handler resolves org scope to org + descendants; re-resolve the same way here so
    // a group org with child companies is compared against the same population.
    const { resolveReportOrgIds } = await import("../utils/reportScope.js");
    const { orgIDs } = await resolveReportOrgIds({ query: {} }, organizationID);
    const orgObjectIds = orgIDs.map(id => new mongoose.Types.ObjectId(id));

    const monthStart = new Date(Date.UTC(year, month - 1, 1));
    const monthEnd = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));

    console.log("\nIndependently re-derived");
    const realHeadcount = await Employee.countDocuments(presentAt(orgObjectIds, monthEnd));
    ok(`headcount = independent as-of count (${realHeadcount})`, summary.headcount === realHeadcount,
        `handler ${summary.headcount}`);

    const realJoiners = await Employee.countDocuments({
        organizationID: { $in: orgObjectIds }, ...notUnknownExit,
        joiningDate: { $gte: monthStart, $lte: monthEnd },
    });
    ok(`joiners = independent count (${realJoiners})`, summary.joiners === realJoiners, `handler ${summary.joiners}`);

    const realExits = await Employee.countDocuments({
        organizationID: { $in: orgObjectIds }, ...notUnknownExit,
        $expr: { $and: [{ $ne: [EXIT_DATE, null] }, { $gte: [EXIT_DATE, monthStart] }, { $lte: [EXIT_DATE, monthEnd] }] },
    });
    ok(`exits = independent count (${realExits})`, summary.exits === realExits, `handler ${summary.exits}`);

    // ── The regression this script exists for ────────────────────────────────
    // `resignationDate` is written when a resignation is SUBMITTED, not when the person
    // leaves. Anyone with a future lastWorkingDay is still on the payroll and MUST be in
    // headcount; anyone already past it must not be. Both directions are checked, because
    // the original bug got the first one wrong while looking perfectly plausible.
    console.log("\nNotice-period / exit-date precedence");
    const separating = await Employee.find({
        organizationID: { $in: orgObjectIds },
        $or: [{ lastWorkingDay: { $ne: null } }, { relievingDate: { $ne: null } }, { resignationDate: { $ne: null } }],
    }).select("empCode status lastWorkingDay relievingDate resignationDate").maxTimeMS(30000).lean();

    const stillEmployed = separating.filter(e => { const x = exitDateOf(e); return x && new Date(x) > monthEnd; });
    const alreadyGone = separating.filter(e => { const x = exitDateOf(e); return x && new Date(x) <= monthEnd; });
    const misdated = separating.filter(e => e.resignationDate && exitDateOf(e)
        && new Date(e.resignationDate).getTime() !== new Date(exitDateOf(e)).getTime());
    console.log(`  ${separating.length} separating employee(s): ${stillEmployed.length} not yet gone, ${alreadyGone.length} already left, ${misdated.length} where resignationDate != real exit date`);

    // Two independent ways the old raw-resignationDate logic gets a real employee wrong.
    // Each is counted explicitly so a zero here reads as "not exercised", not as "passed".
    const droppedEarlyByOldLogic = stillEmployed.filter(e => e.resignationDate && new Date(e.resignationDate) <= monthEnd);
    const keptForeverByOldLogic = alreadyGone.filter(e => !e.resignationDate);
    console.log(`  old logic would wrongly drop ${droppedEarlyByOldLogic.length} still-employed and wrongly keep ${keptForeverByOldLogic.length} already-gone`);
    if (stillEmployed.length) {
        console.log(`    still employed e.g. ${stillEmployed.slice(0, 3).map(e => `${e.empCode} exits ${new Date(exitDateOf(e)).toISOString().slice(0, 10)}`).join(", ")}`);
    }
    // The independent as-of count above already applies the corrected precedence, so this
    // equality IS the assertion — but only meaningful when at least one case exists.
    if (droppedEarlyByOldLogic.length + keptForeverByOldLogic.length > 0) {
        ok(`headcount uses the exit-date precedence, not raw resignationDate (${droppedEarlyByOldLogic.length + keptForeverByOldLogic.length} employee(s) would be miscounted otherwise)`,
            summary.headcount === realHeadcount, `handler ${summary.headcount} vs corrected ${realHeadcount}`);
    } else {
        console.log("  (no employee in this org distinguishes the two definitions — assertion not exercised here)");
    }

    // ── Internal consistency ─────────────────────────────────────────────────
    console.log("\nInternal consistency");
    const deptHeadcount = byDepartment.reduce((s, d) => s + d.headcount, 0);
    const deptJoiners = byDepartment.reduce((s, d) => s + d.joiners, 0);
    const deptExits = byDepartment.reduce((s, d) => s + d.exits, 0);
    ok("byDepartment headcount sums to summary.headcount", deptHeadcount === summary.headcount, `${deptHeadcount} vs ${summary.headcount}`);
    ok("byDepartment joiners sums to summary.joiners", deptJoiners === summary.joiners, `${deptJoiners} vs ${summary.joiners}`);
    ok("byDepartment exits sums to summary.exits", deptExits === summary.exits, `${deptExits} vs ${summary.exits}`);
    ok("every department netChange = joiners - exits",
        byDepartment.every(d => d.netChange === d.joiners - d.exits), "mismatch");

    const ageTotal = ageDistribution.reduce((s, b) => s + b.count, 0);
    ok("age buckets total = headcount", ageTotal === summary.headcount, `${ageTotal} vs ${summary.headcount}`);

    ok(`trend has ${trendMonths} points`, trend.length === trendMonths, `got ${trend.length}`);
    ok("trend ends on the requested month", trend.at(-1).month === month && trend.at(-1).year === year,
        `${trend.at(-1).month}/${trend.at(-1).year}`);
    ok("every trend point: closing = opening + joiners - exits",
        trend.every(t => t.closing === t.opening + t.joiners - t.exits), "mismatch");
    ok("trend is continuous (each opening = previous closing)",
        trend.every((t, i) => i === 0 || t.opening === trend[i - 1].closing), "gap in series");
    ok("final trend closing = independently counted headcount",
        trend.at(-1).closing === realHeadcount, `${trend.at(-1).closing} vs ${realHeadcount}`);

    // The carried-forward series is only trustworthy if it lands on a REAL as-of count for a
    // month in the middle too, not just the last one — a single anchor could hide a drift.
    const midIdx = Math.floor(trend.length / 2);
    const mid = trend[midIdx];
    const midEnd = new Date(Date.UTC(mid.year, mid.month, 0, 23, 59, 59, 999));
    const realMidClosing = await Employee.countDocuments(presentAt(orgObjectIds, midEnd));
    ok(`mid-series (${mid.label}) closing = independent as-of count (${realMidClosing})`,
        mid.closing === realMidClosing, `carried-forward ${mid.closing}`);

    ok("attrition is null (not 0) whenever average headcount is 0",
        trend.every(t => ((t.opening + t.closing) / 2 > 0) || t.attritionPct === null), "0% reported for an empty month");
    ok("retention is the exact complement of attrition",
        trend.every(t => t.attritionPct === null
            ? t.retentionPct === null
            : Math.abs((t.attritionPct + t.retentionPct) - 100) < 0.011), "mismatch");

    // Vacancy Count is now supported (Department.sanctionedHeadcount, added 2026-08-31), but
    // no department has a number configured on this live org yet — so the honest result is
    // still null (not faked as 0), with meta explaining the gap rather than declaring the
    // feature unsupported outright.
    ok("vacancy is null when no department has a sanctioned number configured yet, not faked as 0",
        summary.vacancies === null && meta.vacancy?.supported === true
        && meta.vacancy?.departmentsConfigured === 0 && !!meta.vacancy?.reason, "missing");
    ok("attrition formula is documented in meta", typeof meta.attritionFormula === "string" && meta.attritionFormula.length > 20, "missing");

    console.log("\nTrend");
    for (const t of trend) {
        console.log(`  ${t.label.padEnd(9)} open ${String(t.opening).padStart(4)}  +${String(t.joiners).padStart(3)}  -${String(t.exits).padStart(3)}  close ${String(t.closing).padStart(4)}   attrition ${t.attritionPct === null ? "n/a" : `${t.attritionPct}%`}`);
    }

    console.log(`\n${pass} passed, ${fail} failed\n`);
    await mongoose.disconnect();
    process.exit(fail ? 1 : 0);
};

main().catch(async (e) => {
    console.error(e);
    try { await mongoose.disconnect(); } catch { /* already closed */ }
    process.exit(1);
});
