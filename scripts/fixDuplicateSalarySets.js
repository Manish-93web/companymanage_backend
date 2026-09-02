/**
 * fixDuplicateSalarySets.js — repair Salary documents whose `salarySets` array attached
 * the SAME logical component twice: once as the global system-default config (e.g.
 * "Basic Pay", organizationID: null, isSystemDefault: true) and once as the org's own
 * override (e.g. "BASIC PAY", scoped to the employee's org or an ancestor org).
 *
 * Root cause (fixed in controllers/SalarySet.controller.js `HandleActiveSalarySets`):
 * the endpoint that lists "applicable" Salary Sets for an org used to union ALL matches
 * ($or: [org-or-ancestor, isSystemDefault]) instead of letting a more specific scope
 * shadow a less specific one — mirroring the exact-org > ancestor > system-default
 * resolver already used for LeaveType resolution. Every existing Salary create/update
 * before that fix could attach both rows: the org override got a real amount, the
 * shadowed system-default row was left at 0 (never shown/filled in the form) — so the
 * Salary Breakdown modal shows a duplicate "Basic Pay" line at +0, and any column/total
 * that does a first-match `.find()` by name can pick the wrong (0) row.
 *
 * This script re-resolves, PER SALARY DOCUMENT (using that doc's own organizationID and
 * its ancestor chain — matches how the set was resolved at creation time), which entries
 * for the same case/whitespace-normalized component name should collapse into one:
 *   rank 0..N = org is the doc's own org / an ancestor at distance N (lower wins)
 *   rank Infinity = isSystemDefault
 * All entries in a name-group are summed (value + amount) onto the best-ranked entry;
 * the rest are dropped from that document's `salarySets` array. No SalarySet config doc
 * is touched — the shadowing is now enforced going forward by the controller fix.
 *
 *   node scripts/fixDuplicateSalarySets.js          # DRY RUN — report only, no writes
 *   node scripts/fixDuplicateSalarySets.js --fix     # apply the merge described above
 *
 * Idempotent: re-running after --fix finds nothing left to merge.
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import { Salary } from "../models/Salary.model.js";
import { Organization } from "../models/Organization.model.js";
import "../models/SalarySet.model.js";

dotenv.config();
const APPLY = process.argv.includes("--fix");

const normalizeName = (name) => (name || "").trim().replace(/\s+/g, " ").toLowerCase();

const ancestorChainCache = new Map();
const getAncestorChain = async (orgID) => {
    const key = String(orgID);
    if (ancestorChainCache.has(key)) return ancestorChainCache.get(key);
    const chain = [key];
    let currentOrg = await Organization.findById(orgID).select("parentOrganization").lean();
    while (currentOrg && currentOrg.parentOrganization) {
        chain.push(String(currentOrg.parentOrganization));
        currentOrg = await Organization.findById(currentOrg.parentOrganization).select("parentOrganization").lean();
    }
    ancestorChainCache.set(key, chain);
    return chain;
};

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log(`DB: ${mongoose.connection.name}   mode: ${APPLY ? "FIX" : "DRY RUN"}\n`);

    const salaries = await Salary.find({}).populate("salarySets.set", "name isSystemDefault organizationID");
    let docsFixed = 0, rowsMerged = 0, docsScanned = 0;

    for (const sal of salaries) {
        docsScanned++;
        if (!Array.isArray(sal.salarySets) || sal.salarySets.length < 2) continue;

        const ancestorChain = sal.organizationID ? await getAncestorChain(sal.organizationID) : [];
        const rankOf = (entry) => {
            if (!entry.set || typeof entry.set !== "object") return ancestorChain.length; // unpopulated/dangling ref — treat as worst
            if (entry.set.isSystemDefault) return ancestorChain.length;
            const idx = ancestorChain.findIndex(id => id === String(entry.set.organizationID));
            return idx === -1 ? ancestorChain.length : idx;
        };

        const byName = new Map();
        for (const entry of sal.salarySets) {
            const name = entry.set?.name;
            if (!name) continue;
            const key = normalizeName(name);
            if (!byName.has(key)) byName.set(key, []);
            byName.get(key).push(entry);
        }

        const dupGroups = Array.from(byName.entries()).filter(([, entries]) => entries.length > 1);
        if (dupGroups.length === 0) continue;

        console.log(`⚠️  Salary ${sal._id}  employee=${sal.employee}  org=${sal.organizationID}`);
        const keepEntries = [];
        const untouchedEntries = sal.salarySets.filter(e => {
            const name = e.set?.name;
            return !name || !dupGroups.some(([key]) => key === normalizeName(name));
        });

        for (const [, entries] of dupGroups) {
            const sorted = [...entries].sort((a, b) => rankOf(a) - rankOf(b));
            const winner = sorted[0];
            const mergedValue = entries.reduce((sum, e) => sum + (Number(e.value) || 0), 0);
            const mergedAmount = entries.reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
            console.log(`     "${winner.set.name}" — ${entries.length} rows [${entries.map(e => `${e.set?.name}${e.set?.isSystemDefault ? '(system)' : ''}=${e.amount}`).join(', ')}] → keep set=${winner.set._id} amount=${mergedAmount}`);
            keepEntries.push({ set: winner.set._id, value: mergedValue, amount: mergedAmount });
            rowsMerged += entries.length - 1;
        }

        if (APPLY) {
            sal.salarySets = [...untouchedEntries.map(e => ({ set: e.set?._id || e.set, value: e.value, amount: e.amount })), ...keepEntries];
            await sal.save();
        }
        docsFixed++;
    }

    console.log(`\nScanned ${docsScanned} Salary document(s).`);
    console.log(APPLY
        ? `✅ Fixed ${docsFixed} Salary document(s), merged away ${rowsMerged} duplicate row(s).`
        : `Found ${docsFixed} Salary document(s) with duplicate rows (${rowsMerged} row(s) would be merged away). Re-run with --fix to apply.`);

    await mongoose.connection.close();
    process.exit(0);
};
run().catch(e => { console.error("FATAL:", e?.message || e); process.exit(1); });
