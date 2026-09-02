/**
 * mergeKanpekiSalarySets.js — collapse duplicate Salary Set components across the Kanpeki
 * Group tree into ONE canonical record per name, living on Kanpeki Group (the shared
 * ancestor), for the companies whose config already agrees. Impavido Enterprises is
 * EXCLUDED by design (see --exclude): its 7 components are structured as flat fixed
 * amounts while Packmen Exim / Indebo Care LLP / PPT INC / Perfeita Botanics all use
 * Percentage-of-CTC — merging it in would silently change how future salary revisions
 * compute pay for its employees. Decision: leave Impavido's components as its own
 * separate org-level set, untouched, and merge only the four orgs that already agree.
 *
 * SalarySet is ancestor-scoped (resolves org → parent → grandparent, nearest-org-wins by
 * name — see utils/orgEntityMove.js), so moving the canonical up to Kanpeki Group keeps it
 * visible to every org below, same reasoning as scripts/moveMastersToParentOrg.js.
 *
 * Cross-references between components in the SAME merged batch are fine (HRA → Basic Pay
 * moving together); a reference to something staying behind would strand it — none exist
 * here (checked: no baseComponents/subtractComponents set on any of the 35 rows audited).
 *
 * Repoints every place a SalarySet ObjectId can live: Salary.salarySets.set,
 * SalaryCalculation.salarySetsBreakdown.set, SalaryRevision.oldSalarySets.set /
 * newSalarySets.set, Deputation.allowanceComponentID, WorkingHours.lwpDeductionCustomSets /
 * overtimeCalculationCustomSets, and SalarySet.baseComponents / formulaConfig.subtractComponents
 * (self-references) — before deleting the losing docs.
 *
 * Canonical selection per duplicate-name group (within the included orgs only):
 *   most payslip (Salary.salarySets) rows referencing it wins; ties by earliest createdAt.
 *
 *   node scripts/mergeKanpekiSalarySets.js                    # DRY RUN
 *   node scripts/mergeKanpekiSalarySets.js --apply             # writes
 *   node scripts/mergeKanpekiSalarySets.js --exclude "Impavido Enterprises Private Limited"
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import { Organization } from "../models/Organization.model.js";
import { SalarySet } from "../models/SalarySet.model.js";
import { Salary } from "../models/Salary.model.js";
import { SalaryCalculation } from "../models/SalaryCalculation.model.js";
import { SalaryRevision } from "../models/SalaryRevision.model.js";
import { Deputation } from "../models/Deputation.model.js";
import { WorkingHours } from "../models/WorkingHours.model.js";

dotenv.config();

const argOf = (flag, fallback) => {
    const i = process.argv.indexOf(flag);
    return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const APPLY = process.argv.includes("--apply");
const GROUP_NAME = argOf("--org", "Kanpeki Group");
const EXCLUDE_NAME = argOf("--exclude", "Impavido Enterprises Private Limited");
const normalizeName = (s) => String(s ?? "").replace(/\s+/g, " ").trim().toLowerCase();
const idStr = (v) => (v == null ? "" : (v._id || v).toString());

const SINGLE_REFS = [
    { Model: Deputation, field: "allowanceComponentID" },
];
const ARRAY_REFS = [
    { Model: WorkingHours, field: "lwpDeductionCustomSets" },
    { Model: WorkingHours, field: "overtimeCalculationCustomSets" },
    { Model: SalarySet, field: "baseComponents" },
    { Model: SalarySet, field: "formulaConfig.subtractComponents" },
];
// Nested-array-of-subdocument refs: { set: ObjectId, ... } inside an array on the doc.
const NESTED_SET_REFS = [
    { Model: Salary, arrayField: "salarySets" },
    { Model: SalaryCalculation, arrayField: "salarySetsBreakdown" },
    { Model: SalaryRevision, arrayField: "oldSalarySets" },
    { Model: SalaryRevision, arrayField: "newSalarySets" },
];

const countAndMaybeUpdateSingle = async (Model, field, oldId, newId, apply) => {
    const count = await Model.countDocuments({ [field]: oldId });
    if (count && apply) await Model.updateMany({ [field]: oldId }, { $set: { [field]: newId } });
    return count;
};
const countAndMaybeUpdateArray = async (Model, field, oldId, newId, apply) => {
    const count = await Model.countDocuments({ [field]: oldId });
    if (count && apply) {
        await Model.updateMany(
            { [field]: oldId },
            { $set: { [`${field}.$[elem]`]: newId } },
            { arrayFilters: [{ elem: oldId }] }
        );
    }
    return count;
};
const countAndMaybeUpdateNestedSet = async (Model, arrayField, oldId, newId, apply) => {
    const path = `${arrayField}.set`;
    const count = await Model.countDocuments({ [path]: oldId });
    if (count && apply) {
        await Model.updateMany(
            { [path]: oldId },
            { $set: { [`${arrayField}.$[elem].set`]: newId } },
            { arrayFilters: [{ "elem.set": oldId }] }
        );
    }
    return count;
};

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log(`Connected: ${mongoose.connection.name}   mode: ${APPLY ? "APPLY (writes)" : "DRY RUN (no writes)"}`);

    const group = await Organization.findOne({ name: new RegExp(`^${GROUP_NAME}$`, "i") }).lean();
    if (!group) { console.log(`⚠ Organization "${GROUP_NAME}" not found.`); await mongoose.disconnect(); return; }
    console.log(`Group org: ${group.name}  (${group._id})`);

    const allOrgs = await Organization.find({}).select("_id name parentOrganization").lean();
    const byParent = new Map();
    for (const o of allOrgs) {
        const p = o.parentOrganization ? String(o.parentOrganization) : null;
        if (!byParent.has(p)) byParent.set(p, []);
        byParent.get(p).push(o);
    }
    const descendants = [];
    const stack = [String(group._id)];
    while (stack.length) {
        const cur = stack.pop();
        for (const child of byParent.get(cur) || []) { descendants.push(child); stack.push(String(child._id)); }
    }
    const excludedOrg = descendants.find(d => normalizeName(d.name) === normalizeName(EXCLUDE_NAME));
    const includedOrgIDs = [group._id, ...descendants.filter(d => idStr(d._id) !== idStr(excludedOrg?._id)).map(d => d._id)];
    const orgNameOf = (id) => (id == null ? "—" : (allOrgs.find(o => String(o._id) === String(id))?.name || String(id)));

    console.log(`Included org(s): ${includedOrgIDs.map(orgNameOf).join(", ")}`);
    console.log(`Excluded: ${excludedOrg ? excludedOrg.name : "(none matched)"} — its components are left untouched, unmerged.\n`);

    const rows = await SalarySet.find({
        organizationID: { $in: includedOrgIDs },
        isSystemDefault: { $ne: true },
    }).sort({ name: 1 });

    const byName = new Map();
    for (const r of rows) {
        const key = normalizeName(r.name);
        if (!byName.has(key)) byName.set(key, []);
        byName.get(key).push(r);
    }
    const dupGroups = [...byName.entries()].filter(([, rs]) => rs.length > 1);
    console.log(`══ Salary Sets: ${dupGroups.length} duplicated name(s) among included orgs ══`);

    let groupsMerged = 0, losersDeleted = 0, refsRepointed = 0;

    for (const [, rs] of dupGroups.sort((a, b) => b[1].length - a[1].length)) {
        const payslipCounts = await Promise.all(rs.map(r => Salary.countDocuments({ "salarySets.set": r._id })));
        const withCounts = rs.map((r, i) => ({ r, payslips: payslipCounts[i] }));
        withCounts.sort((a, b) => b.payslips - a.payslips || new Date(a.r.createdAt) - new Date(b.r.createdAt));
        const canonical = withCounts[0].r;
        const losers = withCounts.slice(1).map(x => x.r);

        const needsPromotion = idStr(canonical.organizationID) !== idStr(group._id);
        console.log(`\n  "${canonical.name}" → canonical _id=${canonical._id}  (currently on ${orgNameOf(canonical.organizationID)}, calcType=${canonical.calcType})` +
            (needsPromotion ? `  [PROMOTE to ${group.name}]` : ""));

        if (APPLY && needsPromotion) {
            await SalarySet.updateOne({ _id: canonical._id }, { $set: { organizationID: group._id } });
        }

        for (const loser of losers) {
            console.log(`     merging loser _id=${loser._id}  org=${orgNameOf(loser.organizationID)}  calcType=${loser.calcType}`);
            let repointedHere = 0;

            for (const ref of SINGLE_REFS) {
                const n = await countAndMaybeUpdateSingle(ref.Model, ref.field, loser._id, canonical._id, APPLY);
                if (n) { console.log(`        ${ref.Model.modelName}.${ref.field}: ${n} doc(s)`); repointedHere += n; }
            }
            for (const ref of ARRAY_REFS) {
                const n = await countAndMaybeUpdateArray(ref.Model, ref.field, loser._id, canonical._id, APPLY);
                if (n) { console.log(`        ${ref.Model.modelName}.${ref.field}[]: ${n} doc(s)`); repointedHere += n; }
            }
            for (const ref of NESTED_SET_REFS) {
                const n = await countAndMaybeUpdateNestedSet(ref.Model, ref.arrayField, loser._id, canonical._id, APPLY);
                if (n) { console.log(`        ${ref.Model.modelName}.${ref.arrayField}[].set: ${n} doc(s)`); repointedHere += n; }
            }

            if (APPLY) await SalarySet.deleteOne({ _id: loser._id });
            refsRepointed += repointedHere;
            losersDeleted++;
        }
        groupsMerged++;
    }

    console.log(`\nSalary Sets summary: ${groupsMerged} name-group(s) merged, ${losersDeleted} loser doc(s) ${APPLY ? "deleted" : "would be deleted"}, ${refsRepointed} reference(s) ${APPLY ? "repointed" : "would be repointed"}.`);
    if (!APPLY) console.log("\nDry run only — re-run with --apply to write.");
    await mongoose.disconnect();
};

run().then(() => process.exit(0)).catch(async (err) => {
    console.error("FAILED:", err.message, err.stack);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
});
