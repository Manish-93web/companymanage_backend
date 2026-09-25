/**
 * verifyGrievance.js — GRIEVANCE_MODULE_PLAN.md §9, all 8 steps, against REAL data.
 *
 *   node scripts/verifyGrievance.js [organizationID]
 *
 * Runs handlers through a fake req/res against the live database — no HTTP, no auth token.
 *
 * ⚠️ UNLIKE most other verify*.js scripts in this folder, this one is NOT read-only. Steps 1,
 * 2, 4, 5, 6 and 7 each need a real document in a state today's live data may not currently
 * happen to be in (a breached-but-paused SLA, a confidential case, an illegal transition
 * attempt, a case overdue for escalation, a manager with enough grievances against them to
 * clear the scoring bar) — so this script creates a small number of TEMPORARY Grievance
 * documents, tagged with a `VERIFY-` grievanceNo prefix, and deletes every one of them in a
 * `finally` block regardless of pass/fail. Point this at a local/dev database, never at a
 * production one — see the DB switch the user made before asking for this run.
 *
 * ⚠️ STEP 6 GOES FURTHER: it calls the REAL escalation cron function
 * (`runGrievanceEscalationSweep`), which matches on `resolveDueAt`/`status`
 * ACROSS THE WHOLE DATABASE, not just this script's own test org — that is the real cron's
 * real behavior, reused deliberately rather than re-implemented for the test. Any OTHER
 * genuinely overdue grievance already in this database gets swept too (a real notification,
 * a real logAction entry, a real status/escalationLevel change) as a side effect of running
 * this script. Harmless on a fresh/local database with no real unresolved cases yet — do not
 * run this against a database where that isn't true.
 *
 * What each step proves (GRIEVANCE_MODULE_PLAN.md §9's own numbering):
 *  1. SLA maths — the pause clock is EXCLUDED from the breach boundary, exactly, not just
 *     "roughly less breachy". Tests computeSlaState() directly (the same function /list,
 *     /:id and /summary all read), not a hand-rolled second copy of the maths.
 *  2. Confidentiality — a confidential case is visible to an entitled holder and the current
 *     assignee, invisible to a plain GRIEVANCE_VIEW holder AND to the manager who is the
 *     `againstEmployee` (not an automatic viewer, §4.3), and Admin always sees it. The LEAK
 *     to catch is `meta.pagination.total` differing between an entitled and a non-entitled
 *     view — a total that doesn't move is a leak even if the rows look right.
 *  3. Pagination correctness — /summary's `byCategory` is computed over the WHOLE filtered
 *     set, verified by independently tallying every /list page (small page size, several
 *     pages) and asserting the two agree — not comparing against page 1 alone.
 *  4. Org scope, both directions — a group org's /list sees a child's grievance; a sibling
 *     does not. Skipped with a clear note if this database has no org with an ancestor (no
 *     group/child pair to test against) rather than fabricating one.
 *  5. State machine — GRIEVANCE_STATUS_TRANSITIONS is exhaustively walked: every status ×
 *     every OTHER status not in its own allowed-list must be rejected by
 *     HandleUpdateGrievanceStatus, not just the couple of examples the plan doc names.
 *  6. Escalation cron — one sweep call escalates a genuinely overdue case by exactly one
 *     level (or flags it exhausted when its category has no configured stage); a SECOND
 *     sweep call, same still-overdue case, must NOT touch it again once escalationExhausted
 *     is set — that's the guard against re-notifying GRIEVANCE_MANAGE holders every day.
 *  7. Conflict Probability — a manager below minGrievancesForConflictScore gets null + a
 *     reason (never 0); a manager pushed over that bar gets a score whose factor
 *     contributions sum back to the reported value.
 *  8. Both request shapes — Admin (explicit organizationID, no req.ORGID) and HR/Owner
 *     (req.ORGID, no organizationID query param) against the same org return the same set.
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import { Employee } from "../models/Employee.model.js";
import { Organization } from "../models/Organization.model.js";
import { Lookup } from "../models/Lookup.model.js";
import { Grievance } from "../models/Grievance.model.js";
import {
    HandleListGrievances,
    HandleGetGrievanceSummary,
    HandleUpdateGrievanceStatus,
    GRIEVANCE_STATUS_TRANSITIONS,
} from "../controllers/Grievance.controller.js";
import { runGrievanceEscalationSweep } from "../services/grievanceEscalationScheduler.js";
import { HandleGrievanceAnalytics } from "../controllers/ExecutiveInsights.controller.js";
import { fetchAncestorOrganizationIds } from "../utils/hierarchy.js";
import { computeSlaState } from "../utils/caseSla.js";

dotenv.config();

let pass = 0, fail = 0;
const ok = (label, cond, extra = "") => {
    console.log(`  ${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : `  ->  ${extra}`}`);
    cond ? pass++ : fail++;
};

const runHandler = async (handler, { query = {}, params = {}, body = {}, ...reqExtra } = {}) => {
    const req = { query, params, body, headers: {}, ORGID: undefined, AdminId: undefined, ...reqExtra };
    const captured = { status: 200, body: null };
    const res = {
        status(code) { captured.status = code; return this; },
        json(body) { captured.body = body; return this; },
        setHeader() { return this; },
        end() { return this; },
    };
    await handler(req, res);
    return captured;
};

// Every doc this script creates carries this prefix — cleanup deletes by prefix as a second
// safety net even if the in-memory id list is somehow lost (e.g. the script crashes before
// finally runs on a previous broken run).
const RUN_TAG = `VERIFY-${Date.now()}`;
const createdIds = [];

const main = async () => {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI || process.env.DATABASE_URL;
    if (!uri) throw new Error("No Mongo URI in .env");
    await mongoose.connect(uri);
    console.log(`\nConnected: ${mongoose.connection.name}`);
    console.log(`This run's temporary grievances are tagged "${RUN_TAG}-*" and will be deleted at the end.\n`);

    // ── Fixtures: pick real, existing data rather than fabricating an org/employee from
    // scratch — Employee has many required fields this script has no business inventing. ──
    const argOrgId = process.argv[2];
    let org, employees;
    if (argOrgId) {
        org = await Organization.findById(argOrgId).lean();
        if (!org) throw new Error(`No organization ${argOrgId}`);
        employees = await Employee.find({ organizationID: org._id, status: "Active" }).select("_id firstname lastname department").limit(5).lean();
    }
    if (!org || employees.length < 2) {
        // Auto-pick: the org with the most active employees, so there's room for distinct
        // raiser/against/assignee people without reusing the same person twice.
        const busiest = await Employee.aggregate([
            { $match: { status: "Active" } },
            { $group: { _id: "$organizationID", n: { $sum: 1 } } },
            { $sort: { n: -1 } }, { $limit: 1 },
        ]);
        if (!busiest.length) { console.log("No active employees in this database — nothing to verify against."); await mongoose.disconnect(); return; }
        org = await Organization.findById(busiest[0]._id).lean();
        employees = await Employee.find({ organizationID: org._id, status: "Active" }).select("_id firstname lastname department").limit(5).lean();
    }
    if (employees.length < 2) { console.log(`Org ${org.name} has fewer than 2 active employees — nothing to verify against.`); await mongoose.disconnect(); return; }

    const category = await Lookup.findOne({ domain: "grievance.category", $or: [{ organizationID: org._id }, { organizationID: null }], isActive: true }).lean();
    if (!category) { console.log(`No active grievance.category Lookup reachable from org ${org.name} — seed one first (utils/seedLookups.js).`); await mongoose.disconnect(); return; }

    const empA = employees[0], empB = employees[1];
    console.log(`Org: ${org.name} (${org._id})`);
    console.log(`Employees: A=${empA.firstname} ${empA.lastname || ""} (${empA._id})  B=${empB.firstname} ${empB.lastname || ""} (${empB._id})`);
    console.log(`Category: ${category.code}\n`);

    const makeGrievance = async (overrides = {}) => {
        const doc = new Grievance({
            grievanceNo: `${RUN_TAG}-${createdIds.length + 1}`,
            organizationID: org._id,
            raisedBy: empA._id, raisedByModel: "Employee", raisedForEmployee: empA._id,
            categoryCode: category.code,
            subject: "verifyGrievance.js test case", description: "Created by scripts/verifyGrievance.js — safe to delete.",
            priority: "Medium", status: "open",
            raisedByNameSnapshot: `${empA.firstname} ${empA.lastname || ""}`.trim(),
            departmentIDSnapshot: empA.department || null,
            ...overrides,
        });
        await doc.save();
        createdIds.push(doc._id);
        return doc;
    };

    // ══════════════════════════════════════════════════════════════════════════
    console.log("=== 1. SLA maths — pause is excluded from the breach boundary, exactly ===");
    // Raw computeSlaState() calls, the SAME function /list, /:id and /summary all share —
    // not a second hand-rolled implementation of the maths.
    {
        const now = new Date();
        // Unpaused, 1 second past due => breached.
        const s1 = computeSlaState({ status: "in_progress", resolveDueAt: new Date(now.getTime() - 1000), pausedMs: 0, lastPausedAt: null, firstRespondedAt: null }, now);
        ok("unpaused, 1s past due => resolveBreached", s1.resolveBreached === true, JSON.stringify(s1));

        // Due in 1s, but paused 5s worth => effective due date is 4s in the FUTURE. Proves
        // pausedMs actually SHIFTS the boundary rather than being a cosmetic field nobody reads.
        const s2 = computeSlaState({ status: "in_progress", resolveDueAt: new Date(now.getTime() + 1000), pausedMs: 5000, lastPausedAt: null, firstRespondedAt: null }, now);
        ok("due in 1s but 5s of accumulated pause => NOT breached (pause shifted the boundary past now)", s2.resolveBreached === false, JSON.stringify(s2));

        // Due in 1s, paused 5s worth, but ALSO 10s already elapsed past that shifted boundary
        // (raw due date pushed 9s into the past) => breached despite the pause credit — proves
        // the exclusion is exact, not "any pause at all suppresses breach forever".
        const s3 = computeSlaState({ status: "in_progress", resolveDueAt: new Date(now.getTime() - 9000), pausedMs: 5000, lastPausedAt: null, firstRespondedAt: null }, now);
        ok("9s raw-overdue with only 5s of pause credit => STILL breached (exclusion is exact, not unlimited)", s3.resolveBreached === true, JSON.stringify(s3));

        // A LIVE pause (status is currently awaiting_requester) must ALSO count the ongoing
        // gap since lastPausedAt, not just the already-banked pausedMs — otherwise a case
        // sitting in awaiting_requester right now would show as breaching while paused.
        const s4 = computeSlaState({ status: "awaiting_requester", resolveDueAt: new Date(now.getTime() + 1000), pausedMs: 0, lastPausedAt: new Date(now.getTime() - 5000), firstRespondedAt: null }, now);
        ok("currently paused (live gap counted, not just banked pausedMs) => NOT breached", s4.resolveBreached === false, JSON.stringify(s4));

        // A REAL document, round-tripped through the DB, pause -> resume -> breach.
        const sla = category.metadata?.resolveByHours;
        const doc = await makeGrievance({
            status: "in_progress",
            resolveDueAt: sla != null ? new Date(now.getTime() + sla * 3600000) : new Date(now.getTime() + 100 * 3600000),
        });
        doc.status = "awaiting_requester";
        doc.lastPausedAt = new Date(now.getTime() - 2 * 3600000); // paused 2h ago
        await doc.save();
        // Resume — same bookkeeping pushTimelineEntry() applies on a real status change.
        const pauseGapMs = Date.now() - doc.lastPausedAt.getTime();
        doc.pausedMs = (doc.pausedMs || 0) + pauseGapMs;
        doc.lastPausedAt = null;
        doc.status = "in_progress";
        await doc.save();
        ok("round-tripped pause/resume banked ~2h in pausedMs", Math.abs(doc.pausedMs - 2 * 3600000) < 5000, `pausedMs=${doc.pausedMs}`);
        // Now force it just past its (unshifted) due date by less than the banked pause —
        // the LIVE document, read back fresh, must NOT show as breached.
        doc.resolveDueAt = new Date(Date.now() - 60 * 60000); // 1h "raw" overdue
        await doc.save();
        const fresh = await Grievance.findById(doc._id).lean();
        const liveState = computeSlaState(fresh);
        ok("live document: 1h raw-overdue with 2h banked pause => NOT breached", liveState.resolveBreached === false, JSON.stringify(liveState));
    }

    // ══════════════════════════════════════════════════════════════════════════
    console.log("\n=== 2. Confidentiality across 4 viewer types ===");
    {
        const doc = await makeGrievance({
            isConfidential: true, status: "in_progress",
            assignedTo: empA._id, assignedToModel: "Employee",
            againstEmployee: empB._id,
        });

        // Two FRESH, unrelated identities — neither the assignee (empA) nor the subject
        // (empB) — so "entitled via GRIEVANCE_CONFIDENTIAL" and "plain GRIEVANCE_VIEW" are
        // each tested as their OWN path, not accidentally passing via the assignee bypass.
        const entitledViewerId = new mongoose.Types.ObjectId();
        const unrelatedViewerId = new mongoose.Types.ObjectId();

        // §3.3: "&includeConfidential= default false; honoured ONLY if the caller holds
        // GRIEVANCE_CONFIDENTIAL" — an entitled caller does NOT see confidential rows by
        // default either; they have to ask via this flag. Admin needs it too (isConfidential
        // entitles nobody to a wider DEFAULT view, only to a wider view when they opt in).
        const entitled = await runHandler(HandleListGrievances, { query: { organizationID: String(org._id), includeConfidential: "true" }, ORGID: String(org._id), userId: String(entitledViewerId), userPermissions: ["GRIEVANCE_VIEW", "GRIEVANCE_CONFIDENTIAL"] });
        const plain = await runHandler(HandleListGrievances, { query: { organizationID: String(org._id), includeConfidential: "true" }, ORGID: String(org._id), userId: String(unrelatedViewerId), userPermissions: ["GRIEVANCE_VIEW"] });
        // §4.3: "the reporting manager of the againstEmployee must NOT be an automatic
        // viewer" — simulated here by the VIEWER'S OWN identity (req.userId) being the
        // against-employee themselves, the sharpest version of that same rule: not even the
        // subject of the complaint sees it without entitlement or being the assignee.
        const subjectViewer = await runHandler(HandleListGrievances, { query: { organizationID: String(org._id), includeConfidential: "true" }, ORGID: String(org._id), userId: String(empB._id), userPermissions: ["GRIEVANCE_VIEW"] });
        const admin = await runHandler(HandleListGrievances, { query: { organizationID: String(org._id), includeConfidential: "true" }, AdminId: "verify-script-admin" });

        const seesIt = (r) => (r.body?.data || []).some((g) => String(g._id) === String(doc._id));
        ok("entitled holder (GRIEVANCE_CONFIDENTIAL + includeConfidential=true) sees the case", seesIt(entitled), JSON.stringify(entitled.body?.meta?.pagination));
        ok("plain GRIEVANCE_VIEW holder (not assignee, not against) does NOT see it EVEN IF they also pass includeConfidential=true — the flag is honoured only when entitled",
            !seesIt(plain));
        ok("the against-employee themselves (no entitlement) does NOT see it", !seesIt(subjectViewer));
        ok("Admin, with includeConfidential=true, sees it", seesIt(admin));
        // The leak to catch: a total that doesn't move between entitled and non-entitled is
        // a leak even when the ROWS look correctly filtered.
        ok("meta.pagination.total DIFFERS between entitled and non-entitled views (not just the rows)",
            entitled.body?.meta?.pagination?.total > plain.body?.meta?.pagination?.total,
            `entitled=${entitled.body?.meta?.pagination?.total} plain=${plain.body?.meta?.pagination?.total}`);

        // Now the assignee path — empA is the assignedTo above, must see it despite lacking
        // GRIEVANCE_CONFIDENTIAL — and WITHOUT includeConfidential=true, proving the assignee
        // bypass is unconditional, unlike the entitled-holder path above.
        const assignee = await runHandler(HandleListGrievances, { query: { organizationID: String(org._id) }, ORGID: String(org._id), userId: String(empA._id), userPermissions: ["GRIEVANCE_VIEW"] });
        ok("the current ASSIGNEE sees it even without GRIEVANCE_CONFIDENTIAL or includeConfidential=true", seesIt(assignee));

        // And the DEFAULT view (no includeConfidential at all) for someone who WOULD be
        // entitled if they asked — proves the opt-in is real, not a no-op default-true.
        const entitledButDefault = await runHandler(HandleListGrievances, { query: { organizationID: String(org._id) }, ORGID: String(org._id), userId: String(entitledViewerId), userPermissions: ["GRIEVANCE_VIEW", "GRIEVANCE_CONFIDENTIAL"] });
        ok("even an entitled holder does NOT see it by default, without passing includeConfidential=true", !seesIt(entitledButDefault));
    }

    // ══════════════════════════════════════════════════════════════════════════
    console.log("\n=== 3. Pagination correctness — /summary's byCategory matches an independent full /list tally ===");
    {
        // A second category (if one exists) so the tally has more than one bucket to prove
        // against; falls back to the same category twice otherwise (still proves the sum,
        // just over one bucket).
        const category2 = (await Lookup.find({ domain: "grievance.category", $or: [{ organizationID: org._id }, { organizationID: null }], isActive: true }).limit(2).lean())[1] || category;
        await makeGrievance({ categoryCode: category.code });
        await makeGrievance({ categoryCode: category2.code });
        await makeGrievance({ categoryCode: category2.code });

        // Walk EVERY /list page at a small page size and tally categoryCode counts by hand —
        // never compare against page 1 alone.
        const tally = new Map();
        let page = 1, seen = 0, totalReported = null;
        while (true) {
            const r = await runHandler(HandleListGrievances, { query: { organizationID: String(org._id), page: String(page), limit: "2" }, ORGID: String(org._id), AdminId: "verify-script-admin" });
            const rows = r.body?.data || [];
            if (totalReported === null) totalReported = r.body?.meta?.pagination?.total;
            for (const row of rows) tally.set(row.categoryCode, (tally.get(row.categoryCode) || 0) + 1);
            seen += rows.length;
            if (page >= (r.body?.meta?.pagination?.pages || 1) || rows.length === 0) break;
            page++;
            if (page > 200) throw new Error("pagination walk exceeded 200 pages — probable infinite loop, aborting");
        }
        ok("walking every /list page accounts for the full reported total", seen === totalReported, `walked=${seen} total=${totalReported}`);

        const summaryRes = await runHandler(HandleGetGrievanceSummary, { query: { organizationID: String(org._id) }, ORGID: String(org._id), AdminId: "verify-script-admin" });
        const byCategory = summaryRes.body?.data?.byCategory || [];
        let mismatches = [];
        for (const [code, count] of tally) {
            const summaryCount = byCategory.find((c) => c.code === code)?.count;
            if (summaryCount !== count) mismatches.push(`${code}: tally=${count} summary=${summaryCount}`);
        }
        ok("/summary's byCategory counts match the independently-tallied full /list walk", mismatches.length === 0, mismatches.join(" | "));
    }

    // ══════════════════════════════════════════════════════════════════════════
    console.log("\n=== 4. Org scope, both directions ===");
    {
        // Look for a real group/child pair in this database rather than fabricating one —
        // an org's own ancestor chain IS the group/child relationship.
        const candidates = await Organization.find({}).select("_id name parentOrganization").limit(30).lean();
        let child = null, ancestors = [];
        for (const c of candidates) {
            const a = await fetchAncestorOrganizationIds(c._id);
            if (a.length) { child = c; ancestors = a; break; }
        }
        if (!child) {
            console.log("  SKIPPED — no organization in this database has an ancestor (no group/child pair to test against).");
        } else {
            const groupId = ancestors[ancestors.length - 1]; // furthest ancestor = the top group
            // A TRUE sibling shares the child's own immediate parent. Fall back to any org
            // outside child's own ancestor chain (and not child itself) if no true sibling
            // exists — still a genuinely unrelated org for the "must not leak" half of this
            // test, just not the tightest possible case.
            const sameParent = child.parentOrganization
                ? await Organization.find({ parentOrganization: child.parentOrganization, _id: { $ne: child._id } }).select("_id name").limit(5).lean()
                : [];
            const ancestorIdStrs = new Set(ancestors.map(String));
            const sibling = sameParent[0] || candidates.find((c) => String(c._id) !== String(child._id) && !ancestorIdStrs.has(String(c._id)));

            const childDoc = await makeGrievance({ organizationID: child._id });
            const seesIt = (r) => (r.body?.data || []).some((g) => String(g._id) === String(childDoc._id));

            const asGroup = await runHandler(HandleListGrievances, { query: { organizationID: String(groupId) }, AdminId: "verify-script-admin" });
            ok(`group org sees its CHILD's grievance`, seesIt(asGroup), `group=${groupId}`);

            const asChild = await runHandler(HandleListGrievances, { query: { organizationID: String(child._id) }, AdminId: "verify-script-admin" });
            ok(`child org sees its OWN grievance`, seesIt(asChild));

            if (sibling) {
                const asSibling = await runHandler(HandleListGrievances, { query: { organizationID: String(sibling._id) }, AdminId: "verify-script-admin" });
                ok(`sibling org does NOT see it`, !seesIt(asSibling), `sibling=${sibling._id}`);
            } else {
                console.log("  (no sibling org found under the same parent — skipped that half)");
            }
        }
    }

    // ══════════════════════════════════════════════════════════════════════════
    console.log("\n=== 5. State machine — EVERY illegal transition is rejected, exhaustively ===");
    {
        const allStatuses = Object.keys(GRIEVANCE_STATUS_TRANSITIONS);
        let illegalChecked = 0, illegalFailures = [];
        for (const fromStatus of allStatuses) {
            const doc = await makeGrievance({ status: fromStatus });
            const allowed = new Set((GRIEVANCE_STATUS_TRANSITIONS[fromStatus] || []).filter((s) => s !== "withdrawn"));
            for (const toStatus of allStatuses) {
                if (toStatus === fromStatus || allowed.has(toStatus)) continue;
                illegalChecked++;
                const r = await runHandler(HandleUpdateGrievanceStatus, {
                    params: { id: String(doc._id) }, body: { toStatus, resolutionCode: "x" },
                    ORGID: String(org._id), userId: String(empA._id), userPermissions: ["GRIEVANCE_MANAGE"],
                });
                if (r.status !== 400) illegalFailures.push(`${fromStatus} -> ${toStatus} returned ${r.status}, expected 400`);
            }
        }
        ok(`every illegal transition rejected with 400 (${illegalChecked} combinations checked across ${allStatuses.length} statuses)`,
            illegalFailures.length === 0, illegalFailures.slice(0, 5).join(" | "));

        // And the mirror: at least one LEGAL transition from a live status must succeed, so
        // the exhaustive-rejection result above isn't just "every request 400s regardless".
        const legalDoc = await makeGrievance({ status: "open" });
        const legalR = await runHandler(HandleUpdateGrievanceStatus, {
            params: { id: String(legalDoc._id) }, body: { toStatus: "acknowledged" },
            ORGID: String(org._id), userId: String(empA._id), userPermissions: ["GRIEVANCE_MANAGE"],
        });
        ok("a LEGAL transition (open -> acknowledged) succeeds", legalR.status === 200, `status=${legalR.status} msg=${legalR.body?.message}`);
    }

    // ══════════════════════════════════════════════════════════════════════════
    console.log("\n=== 6. Escalation cron — one level per sweep, no re-processing once exhausted ===");
    // ⚠️ runGrievanceEscalationSweep() matches on resolveDueAt/status ACROSS THE WHOLE
    // DATABASE, not scoped to this script's test org — that's the real cron's real behavior,
    // reused deliberately rather than re-implemented, but it means any OTHER genuinely
    // overdue grievance already in this database gets swept too (real notification, real
    // logAction entry). Harmless on a fresh/local DB; do not run this step's sweep call
    // against a database with real unresolved cases you don't want touched yet.
    {
        // Test against whatever this category's OWN escalation path ACTUALLY is right now,
        // rather than assuming it's empty — a prior browser-test session may have configured
        // one via GrievanceConfigPage, and asserting against a guessed state would be
        // dishonest. Both branches prove the real rule either way.
        const stageCount = (category.metadata?.escalationPath || []).length;
        const overdue = await makeGrievance({
            status: "in_progress",
            resolveDueAt: new Date(Date.now() - 60 * 60000), // 1h overdue
        });
        await runGrievanceEscalationSweep();
        const afterFirst = await Grievance.findById(overdue._id).lean();
        if (stageCount === 0) {
            ok("category has NO escalation stage configured => first sweep flips escalationExhausted, never silently no-ops",
                afterFirst.escalationExhausted === true, JSON.stringify({ level: afterFirst.escalationLevel, exhausted: afterFirst.escalationExhausted }));
            ok("escalationLevel stays 0 when exhausted immediately (nowhere to escalate TO)", afterFirst.escalationLevel === 0);
        } else {
            ok("category HAS an escalation stage configured => first sweep escalates by exactly one level",
                afterFirst.escalationLevel === 1 && afterFirst.status === "escalated" && !afterFirst.escalationExhausted,
                JSON.stringify({ level: afterFirst.escalationLevel, status: afterFirst.status, exhausted: afterFirst.escalationExhausted }));
        }

        // SECOND sweep, same still-overdue doc. If it exhausted on the first sweep, it must
        // NOT be reprocessed at all (escalationExhausted excludes it from the match query) —
        // proven by timeline length staying the same. If it escalated to level 1 and a
        // second stage exists, a second sweep legitimately advances it again; either way the
        // level must never jump by MORE than one per sweep call.
        const timelineLenBefore = afterFirst.timeline.length;
        await runGrievanceEscalationSweep();
        const afterSecond = await Grievance.findById(overdue._id).lean();
        if (afterFirst.escalationExhausted) {
            ok("second sweep on the SAME still-overdue, now-exhausted case does NOT touch it again",
                afterSecond.timeline.length === timelineLenBefore, `before=${timelineLenBefore} after=${afterSecond.timeline.length}`);
        } else {
            ok("second sweep never advances escalationLevel by more than one",
                afterSecond.escalationLevel <= afterFirst.escalationLevel + 1,
                `level ${afterFirst.escalationLevel} -> ${afterSecond.escalationLevel}`);
        }
    }

    // ══════════════════════════════════════════════════════════════════════════
    console.log("\n=== 7. Conflict Probability — null-gate below the evidence bar, factors sum to the score ===");
    {
        const now = new Date();
        const analyticsQuery = { organizationID: String(org._id), month: String(now.getMonth() + 1), year: String(now.getFullYear()), periodMonths: "3" };

        const before = await runHandler(HandleGrievanceAnalytics, { query: analyticsQuery, ORGID: String(org._id), AdminId: "verify-script-admin" });
        const minGrievances = before.body?.meta?.scoring?.config?.minGrievancesForConflictScore ?? 3;

        // Push empB's grievancesAgainst count to exactly the evidence bar — the ONLY thing
        // minGrievancesForConflictScore actually gates on. All from the same complainant
        // (empA) on purpose here: distinctComplainants=1 either way, which is itself a real
        // case worth having pass through the maths (one person filing repeatedly is not the
        // same signal as several people each filing once, and the score must handle both).
        for (let i = 0; i < minGrievances; i++) {
            await makeGrievance({ againstEmployee: empB._id, raisedForEmployee: empA._id, raisedBy: empA._id });
        }

        const after = await runHandler(HandleGrievanceAnalytics, { query: analyticsQuery, ORGID: String(org._id), AdminId: "verify-script-admin" });
        const rowB = (after.body?.data || []).find((r) => r.managerID === String(empB._id));
        ok("manager pushed to exactly the evidence bar appears in the analytics rows", !!rowB, `looked for ${empB._id}`);
        if (rowB) {
            const cp = rowB.conflictProbability;
            ok("conflictProbability is either a real score or null+reason, never a bare 0",
                cp && (cp.value === null ? !!cp.reason : (cp.value >= 0 && cp.value <= 100)), JSON.stringify(cp));
            if (cp?.value !== null) {
                const contrib = (cp.factors || []).reduce((s, f) => s + (f.contribution ?? 0), 0);
                ok("conflictProbability's factor contributions sum back to its value", Math.abs(contrib - cp.value) < 0.05, `sum=${contrib.toFixed(2)} value=${cp.value}`);
            }
        }

        // A manager who appears via team-attribution or a single against-case, still below
        // the bar, must be null + a reason naming the bar, never a computed 0.
        await makeGrievance({ againstEmployee: empA._id, raisedForEmployee: empB._id, raisedBy: empB._id });
        const belowRes = await runHandler(HandleGrievanceAnalytics, { query: analyticsQuery, ORGID: String(org._id), AdminId: "verify-script-admin" });
        const rowA = (belowRes.body?.data || []).find((r) => r.managerID === String(empA._id));
        if (rowA && rowA.grievancesAgainst < minGrievances) {
            ok("manager below the evidence bar => conflictProbability is null with a reason (never 0)",
                rowA.conflictProbability?.value === null && !!rowA.conflictProbability?.reason, JSON.stringify(rowA.conflictProbability));
        } else {
            console.log("  (could not isolate a below-bar row this run — skipped, not a failure)");
        }
    }

    // ══════════════════════════════════════════════════════════════════════════
    console.log("\n=== 8. Both request shapes — Admin (explicit org) vs HR/Owner (req.ORGID) ===");
    {
        // Both requests carry a MATCHING `userId` shape — the real VerifyHRorAdminToken
        // middleware always sets `req.userId = decoded.AdminId` for a real Admin request too
        // (Auth.middleware.js), so a fake Admin req that omits it (as an earlier version of
        // this script did) is not an accurate double: `buildConfidentialityMatch` grants an
        // "I am the current assignee" bypass keyed on `req.userId`, and comparing a request
        // that HAS that key against one that doesn't is comparing different permission
        // shapes, not the same org through two request SHAPES. Neither identity here is
        // tied to any document's `assignedTo` (a fresh ObjectId each), so the bypass is a
        // no-op for both — an apples-to-apples total.
        const adminUserId = new mongoose.Types.ObjectId();
        const hrUserId = new mongoose.Types.ObjectId();
        const asAdmin = await runHandler(HandleListGrievances, { query: { organizationID: String(org._id) }, AdminId: "verify-script-admin", userId: String(adminUserId) });
        const asHR = await runHandler(HandleListGrievances, { query: {}, ORGID: String(org._id), userId: String(hrUserId), userPermissions: ["GRIEVANCE_VIEW", "GRIEVANCE_CONFIDENTIAL"] });
        ok("Admin (explicit organizationID) and HR (req.ORGID, no query param) both succeed", asAdmin.status === 200 && asHR.status === 200, `admin=${asAdmin.status} hr=${asHR.status}`);
        ok("both shapes report the SAME total for the same org",
            asAdmin.body?.meta?.pagination?.total === asHR.body?.meta?.pagination?.total,
            `admin=${asAdmin.body?.meta?.pagination?.total} hr=${asHR.body?.meta?.pagination?.total}`);
    }

    console.log(`\n${pass} passed, ${fail} failed\n`);
};

main()
    .catch((e) => { console.error(e); fail++; })
    .finally(async () => {
        try {
            if (createdIds.length) {
                const res = await Grievance.deleteMany({ _id: { $in: createdIds } });
                console.log(`Cleanup: deleted ${res.deletedCount} temporary grievance(s) (tag ${RUN_TAG}).`);
            }
            // Second safety net by tag prefix, in case createdIds was incomplete (e.g. a
            // crash between .save() and the push, though the two are adjacent on purpose).
            const strayRes = await Grievance.deleteMany({ grievanceNo: { $regex: `^${RUN_TAG}-` } });
            if (strayRes.deletedCount) console.log(`Cleanup: also removed ${strayRes.deletedCount} stray tagged document(s).`);
        } catch (cleanupErr) {
            console.error("Cleanup failed — you may need to manually remove documents matching grievanceNo /^" + RUN_TAG + "-/:", cleanupErr.message);
        }
        await mongoose.disconnect();
        process.exit(fail ? 1 : 0);
    });
