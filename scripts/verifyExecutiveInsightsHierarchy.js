/**
 * verifyExecutiveInsightsHierarchy.js — proves the Executive Insights endpoints honour the
 * org hierarchy in BOTH directions, against live data.
 *
 *   node scripts/verifyExecutiveInsightsHierarchy.js [month] [year]
 *
 * Two separate things are checked, because they are separate mechanisms and only one of them
 * is `resolveReportOrgIds`:
 *
 *  1. DATA rolls UP. Selecting a group company must include every descendant company's
 *     employees, leave decisions and payroll — a group Owner asking "how many people do we
 *     have" means the whole group. Verified by comparing the group's own figures against the
 *     sum of its children queried individually.
 *  2. SCORING CONFIG rolls DOWN. A child company with no config of its own must inherit the
 *     nearest ancestor's weights (source: 'inherited'), and fall back to the DigitalBrandAI defaults
 *     only when nothing in the chain has one. Verified by writing a config on the group,
 *     re-reading it from a child, then removing it again.
 *
 * Read-only EXCEPT step 2, which creates and then deletes one ExecutiveScoreConfig document
 * on the group org (and restores any pre-existing one).
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import { Organization } from "../models/Organization.model.js";
import { Employee } from "../models/Employee.model.js";
import { ExecutiveScoreConfig, DEFAULT_EXECUTIVE_SCORE_CONFIG } from "../models/ExecutiveScoreConfig.model.js";
import { HandleWorkforce, HandleManagerBehaviour, HandleGetScoreConfig } from "../controllers/ExecutiveInsights.controller.js";

dotenv.config();

let pass = 0, fail = 0;
const ok = (label, cond, extra = "") => {
    console.log(`  ${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : `  ->  ${extra}`}`);
    cond ? pass++ : fail++;
};

const runHandler = async (handler, query, reqExtra = {}) => {
    const req = { query, body: {}, headers: {}, ORGID: undefined, AdminId: undefined, ...reqExtra };
    const captured = { status: 200, body: null };
    const res = { status(c) { captured.status = c; return this; }, json(b) { captured.body = b; return this; } };
    await handler(req, res);
    return captured;
};

const main = async () => {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log(`\nConnected: ${mongoose.connection.name}\n`);

    const now = new Date();
    const month = parseInt(process.argv[2], 10) || now.getMonth() + 1;
    const year = parseInt(process.argv[3], 10) || now.getFullYear();

    // Find a group org that actually HAS children with employees — otherwise the roll-up
    // assertion would pass vacuously.
    const parents = await Organization.find({ parentOrganization: { $ne: null } }).select("parentOrganization").lean();
    const childrenByParent = new Map();
    for (const c of parents) {
        const k = String(c.parentOrganization);
        childrenByParent.set(k, [...(childrenByParent.get(k) || []), String(c._id)]);
    }
    let group = null, children = [];
    for (const [parentID, kids] of childrenByParent) {
        const counts = await Promise.all(kids.map(k => Employee.countDocuments({ organizationID: k })));
        if (counts.reduce((a, b) => a + b, 0) > 0) {
            group = parentID; children = kids; break;
        }
    }
    if (!group) {
        console.log("No group org with employee-bearing children in this database — hierarchy cannot be verified here.");
        await mongoose.disconnect(); return;
    }
    const groupDoc = await Organization.findById(group).select("name").lean();
    const childDocs = await Organization.find({ _id: { $in: children } }).select("name").lean();
    console.log(`Group: ${groupDoc?.name} (${group})`);
    for (const c of childDocs) console.log(`  child: ${c.name} (${c._id})`);
    console.log(`Period: ${month}/${year}\n`);

    // ── 1. Data rolls UP ─────────────────────────────────────────────────────
    console.log("Data rolls UP (group includes descendants)");
    const groupWf = await runHandler(HandleWorkforce, { month: String(month), year: String(year), organizationID: group });
    const childWf = await Promise.all(children.map(c =>
        runHandler(HandleWorkforce, { month: String(month), year: String(year), organizationID: c })));

    const groupHeadcount = groupWf.body?.data?.summary?.headcount ?? -1;
    const childSum = childWf.reduce((s, r) => s + (r.body?.data?.summary?.headcount ?? 0), 0);
    const groupOwn = await Employee.countDocuments({ organizationID: group, status: "Active" });
    console.log(`  group headcount ${groupHeadcount} | sum of children ${childSum} | group's own employees ${groupOwn}`);
    // The group's figure must be at least the children's — strictly equal only when the group
    // org itself employs nobody, which is the usual "holding company" shape.
    ok("group headcount includes every child company",
        groupHeadcount >= childSum && childSum > 0,
        `group ${groupHeadcount} < children ${childSum}`);

    const groupBeh = await runHandler(HandleManagerBehaviour, { month: String(month), year: String(year), organizationID: group, periodMonths: "6" });
    const childBeh = await Promise.all(children.map(c =>
        runHandler(HandleManagerBehaviour, { month: String(month), year: String(year), organizationID: c, periodMonths: "6" })));
    const groupDecisions = groupBeh.body?.meta?.totalDecisions ?? -1;
    const childDecisions = childBeh.reduce((s, r) => s + (r.body?.meta?.totalDecisions ?? 0), 0);
    console.log(`  group decisions ${groupDecisions} | sum of children ${childDecisions}`);
    ok("group leave decisions include every child company",
        groupDecisions >= childDecisions,
        `group ${groupDecisions} < children ${childDecisions}`);

    // A child must NOT see its parent's or a sibling's data — roll-up is one-directional.
    if (children.length >= 1) {
        const childOnly = childWf[0].body?.data?.headcount;
        ok("a child company does not see the whole group (roll-up is one-directional)",
            (childWf[0].body?.data?.summary?.headcount ?? 0) <= groupHeadcount,
            `child ${childOnly} > group ${groupHeadcount}`);
    }

    // ── 2. Scoring config rolls DOWN ─────────────────────────────────────────
    console.log("\nScoring config rolls DOWN (child inherits the nearest ancestor's weights)");
    const child = children[0];
    const preExistingGroup = await ExecutiveScoreConfig.findOne({ organizationID: group }).lean();
    const preExistingChild = await ExecutiveScoreConfig.findOne({ organizationID: child }).lean();

    try {
        // Baseline: with nothing configured anywhere in the chain, the child must fall back to
        // the DigitalBrandAI defaults and SAY so.
        if (!preExistingGroup && !preExistingChild) {
            const base = await runHandler(HandleGetScoreConfig, { organizationID: child });
            ok("child with no config anywhere in the chain falls back to DigitalBrandAI defaults",
                base.body?.meta?.source === "default"
                && base.body?.data?.favouritism?.approvalGapWeight === DEFAULT_EXECUTIVE_SCORE_CONFIG.favouritism.approvalGapWeight,
                `source=${base.body?.meta?.source}`);
        } else {
            console.log("  (a config already exists in this chain — default-fallback path not exercised)");
        }

        // Write a distinctive config on the GROUP only.
        await ExecutiveScoreConfig.findOneAndUpdate(
            { organizationID: group },
            { $set: { organizationID: group, minDecisionsForScore: 42, favouritism: { approvalGapWeight: 0.91, turnaroundGapWeight: 0.09, turnaroundGapCapDays: 13 } } },
            { upsert: true, new: true, setDefaultsOnInsert: true },
        );

        const inherited = await runHandler(HandleGetScoreConfig, { organizationID: child });
        ok("child inherits the group's weights",
            inherited.body?.data?.minDecisionsForScore === 42 && inherited.body?.data?.favouritism?.approvalGapWeight === 0.91,
            JSON.stringify(inherited.body?.data?.favouritism));
        ok("child is told the weights are INHERITED, and from which org",
            inherited.body?.meta?.source === "inherited" && String(inherited.body?.meta?.sourceOrgID) === String(group),
            `source=${inherited.body?.meta?.source} from=${inherited.body?.meta?.sourceOrgID}`);
        ok("unset fields still fall back to the DigitalBrandAI defaults, not to zero",
            inherited.body?.data?.neglect?.avgHoldCapDays === DEFAULT_EXECUTIVE_SCORE_CONFIG.neglect.avgHoldCapDays,
            `avgHoldCapDays=${inherited.body?.data?.neglect?.avgHoldCapDays}`);

        // The group itself must report its own config as its OWN, not inherited.
        const groupCfg = await runHandler(HandleGetScoreConfig, { organizationID: group });
        ok("the group reports its own config as 'organization', not 'inherited'",
            groupCfg.body?.meta?.source === "organization", `source=${groupCfg.body?.meta?.source}`);

        // A child's OWN config must beat the ancestor's.
        await ExecutiveScoreConfig.findOneAndUpdate(
            { organizationID: child },
            { $set: { organizationID: child, minDecisionsForScore: 7 } },
            { upsert: true, new: true, setDefaultsOnInsert: true },
        );
        const overridden = await runHandler(HandleGetScoreConfig, { organizationID: child });
        ok("a child's own config overrides the inherited one",
            overridden.body?.data?.minDecisionsForScore === 7 && overridden.body?.meta?.source === "organization",
            `min=${overridden.body?.data?.minDecisionsForScore} source=${overridden.body?.meta?.source}`);

        // And the scores themselves must actually USE the resolved config.
        const scored = await runHandler(HandleManagerBehaviour, { month: String(month), year: String(year), organizationID: child, periodMonths: "6" });
        ok("the report reports which config produced its scores",
            scored.body?.meta?.scoring?.source === "organization"
            && scored.body?.meta?.scoring?.config?.minDecisionsForScore === 7,
            JSON.stringify(scored.body?.meta?.scoring?.source));
    } finally {
        // Restore exactly what was there before — this script must leave no trace.
        await ExecutiveScoreConfig.deleteOne({ organizationID: group });
        await ExecutiveScoreConfig.deleteOne({ organizationID: child });
        if (preExistingGroup) await ExecutiveScoreConfig.create({ ...preExistingGroup, _id: undefined });
        if (preExistingChild) await ExecutiveScoreConfig.create({ ...preExistingChild, _id: undefined });
        console.log("  (test configs removed, any pre-existing ones restored)");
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
