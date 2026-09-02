/**
 * mergeKanpekiDuplicateMasters.js — collapse duplicate Department / Designation masters
 * across the Kanpeki Group org tree into ONE canonical record per name, living on Kanpeki
 * Group itself (the shared parent), and repoint every document that references a losing
 * copy onto the canonical one before deleting the losers.
 *
 * Context: scripts/auditKanpekiDuplicateMasters.js found 5 duplicated department names and
 * 7 duplicated designation names in the Kanpeki Group tree (Kanpeki Group + Impavido,
 * Packmen Exim, Indebo Care LLP, PPT INC, PERFEITA BOTANICS). All are plain accidental
 * re-creates — identical description text, just created weeks apart as each child company
 * was onboarded. This is the mirror image of scripts/moveMastersToParentOrg.js: that script
 * moves a single already-correct master up to a parent; this one additionally MERGES two+
 * copies of the same name into one before/while it lands on the parent.
 *
 * Canonical selection per duplicate-name group:
 *   1. Prefer a copy that already sits on Kanpeki Group itself.
 *   2. Among the remaining candidates, the one with the most Employees linked wins
 *      (minimizes how many links need repointing).
 *   3. Ties broken by earliest createdAt.
 * If the winner is not already on Kanpeki Group, it is PROMOTED there (organizationID set
 * to the group) — safe because Department/Designation resolve over ancestors ∪ descendants,
 * and Kanpeki Group is an ancestor of every org in this tree, so nothing loses visibility.
 *
 * Every collection that can hold a Department/Designation ObjectId is repointed (see the
 * REFS tables below — enumerated from `grep ref: 'Department'|'Designation'` across
 * models/): Employee, Appraisal, AppraisalCycle, AssignmentRule, ClientLocation,
 * Deputation, GenerateRequest, HumanResources, Job, Notice, TransferHistory, and the
 * Department/Designation parentDepartment/parentDesignation self-reference (so any
 * sub-department under a losing root reparents onto the canonical root). The losing docs'
 * own `employees`/`HumanResources`/`notice` back-ref arrays are folded into the canonical
 * doc's arrays before the losers are deleted.
 *
 *   node scripts/mergeKanpekiDuplicateMasters.js                          # DRY RUN
 *   node scripts/mergeKanpekiDuplicateMasters.js --apply                  # writes
 *   node scripts/mergeKanpekiDuplicateMasters.js --entity departments     # restrict type
 *   node scripts/mergeKanpekiDuplicateMasters.js --org "Other Group"      # different tree
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import { Organization } from "../models/Organization.model.js";
import { Department } from "../models/Department.model.js";
import { Designation } from "../models/Designation.model.js";
import { Employee } from "../models/Employee.model.js";
import { Appraisal } from "../models/Appraisal.model.js";
import { AppraisalCycle } from "../models/AppraisalCycle.model.js";
import { AssignmentRule } from "../models/AssignmentRule.model.js";
import { ClientLocation } from "../models/ClientLocation.model.js";
import { Deputation } from "../models/Deputation.model.js";
import { GenerateRequest } from "../models/GenerateRequest.model.js";
import { HumanResources } from "../models/HR.model.js";
import { Job } from "../models/Job.model.js";
import { Notice } from "../models/Notice.model.js";
import { TransferHistory } from "../models/TransferHistory.model.js";

dotenv.config();

const argOf = (flag, fallback) => {
    const i = process.argv.indexOf(flag);
    return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const APPLY = process.argv.includes("--apply");
const GROUP_NAME = argOf("--org", "Kanpeki Group");
const ENTITY = (argOf("--entity", "both") || "both").toLowerCase();
const normalizeName = (s) => String(s ?? "").replace(/\s+/g, " ").trim().toLowerCase();
const idStr = (v) => (v == null ? "" : (v._id || v).toString());

// ── Reference tables: every place a Department/Designation ObjectId can live ──────────
const DEPARTMENT_SINGLE_REFS = [
    { Model: Employee, field: "department" },
    { Model: Appraisal, field: "departmentID" },
    { Model: Deputation, field: "hostDepartmentID" },
    { Model: GenerateRequest, field: "department" },
    { Model: HumanResources, field: "department" },
    { Model: Job, field: "departmentID" },
    { Model: Notice, field: "department" },
    { Model: TransferHistory, field: "fromDepartment" },
    { Model: TransferHistory, field: "toDepartment" },
    { Model: Department, field: "parentDepartment" }, // reparent sub-departments
];
const DEPARTMENT_ARRAY_REFS = [
    { Model: AppraisalCycle, field: "includedDepartments" },
    { Model: Notice, field: "departments" },
    { Model: AssignmentRule, field: "criteria.departmentIDs" },
];
const DEPARTMENT_SUBDOC_REFS = [
    { Model: ClientLocation, arrayField: "radiusOverrideByDepartment", idField: "departmentID" },
];

const DESIGNATION_SINGLE_REFS = [
    { Model: Employee, field: "designation" },
    { Model: Appraisal, field: "designationID" },
    { Model: Deputation, field: "hostDesignationID" },
    { Model: Job, field: "designationID" },
    { Model: TransferHistory, field: "fromDesignation" },
    { Model: TransferHistory, field: "toDesignation" },
    { Model: Designation, field: "parentDesignation" },
];
const DESIGNATION_ARRAY_REFS = [
    { Model: AppraisalCycle, field: "includedDesignations" },
    { Model: AssignmentRule, field: "criteria.designationIDs" },
];
const DESIGNATION_SUBDOC_REFS = [
    { Model: ClientLocation, arrayField: "radiusOverrideByDesignation", idField: "designationID" },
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
const countAndMaybeUpdateSubdoc = async (Model, arrayField, idField, oldId, newId, apply) => {
    const path = `${arrayField}.${idField}`;
    const count = await Model.countDocuments({ [path]: oldId });
    if (count && apply) {
        await Model.updateMany(
            { [path]: oldId },
            { $set: { [`${arrayField}.$[elem].${idField}`]: newId } },
            { arrayFilters: [{ [`elem.${idField}`]: oldId }] }
        );
    }
    return count;
};

const mergeEntityType = async ({ Model, label, employeeField, singleRefs, arrayRefs, subdocRefs, treeOrgIDs, group, orgNameOf }) => {
    const rows = await Model.find({
        organizationID: { $in: treeOrgIDs },
        isSystemDefault: { $ne: true },
    }).sort({ name: 1 });

    const byName = new Map();
    for (const r of rows) {
        const key = normalizeName(r.name);
        if (!byName.has(key)) byName.set(key, []);
        byName.get(key).push(r);
    }
    const dupGroups = [...byName.entries()].filter(([, rs]) => rs.length > 1);

    console.log(`\n══ ${label}: ${dupGroups.length} duplicated name(s) in tree ══`);
    let groupsMerged = 0, losersDeleted = 0, linksRepointed = 0;

    for (const [, rs] of dupGroups.sort((a, b) => b[1].length - a[1].length)) {
        const counts = await Promise.all(rs.map(r => Employee.countDocuments({ [employeeField]: r._id })));
        const withCounts = rs.map((r, i) => ({ r, headcount: counts[i] }));

        const onGroup = withCounts.filter(x => idStr(x.r.organizationID) === idStr(group._id));
        const pool = onGroup.length ? onGroup : withCounts;
        pool.sort((a, b) => b.headcount - a.headcount || new Date(a.r.createdAt) - new Date(b.r.createdAt));
        const canonical = pool[0].r;
        const losers = withCounts.map(x => x.r).filter(r => idStr(r._id) !== idStr(canonical._id));

        const needsPromotion = idStr(canonical.organizationID) !== idStr(group._id);
        console.log(`\n  "${canonical.name}" → canonical _id=${canonical._id}  (currently on ${orgNameOf(canonical.organizationID)})` +
            (needsPromotion ? `  [PROMOTE to ${group.name}]` : ""));

        if (APPLY && needsPromotion) {
            await Model.updateOne({ _id: canonical._id }, { $set: { organizationID: group._id } });
        }

        for (const loser of losers) {
            console.log(`     merging loser _id=${loser._id}  org=${orgNameOf(loser.organizationID)}  "${loser.description || ""}"`);
            let repointedHere = 0;

            for (const ref of singleRefs) {
                const n = await countAndMaybeUpdateSingle(ref.Model, ref.field, loser._id, canonical._id, APPLY);
                if (n) { console.log(`        ${ref.Model.modelName}.${ref.field}: ${n} doc(s)`); repointedHere += n; }
            }
            for (const ref of arrayRefs) {
                const n = await countAndMaybeUpdateArray(ref.Model, ref.field, loser._id, canonical._id, APPLY);
                if (n) { console.log(`        ${ref.Model.modelName}.${ref.field}[]: ${n} doc(s)`); repointedHere += n; }
            }
            for (const ref of subdocRefs) {
                const n = await countAndMaybeUpdateSubdoc(ref.Model, ref.arrayField, ref.idField, loser._id, canonical._id, APPLY);
                if (n) { console.log(`        ${ref.Model.modelName}.${ref.arrayField}[].${ref.idField}: ${n} doc(s)`); repointedHere += n; }
            }

            if (APPLY) {
                const mergeArrays = {};
                for (const arr of ["employees", "HumanResources", "notice"]) {
                    if (Array.isArray(loser[arr]) && loser[arr].length) mergeArrays[arr] = loser[arr];
                }
                if (Object.keys(mergeArrays).length) {
                    const addToSet = {};
                    for (const [k, v] of Object.entries(mergeArrays)) addToSet[k] = { $each: v };
                    await Model.updateOne({ _id: canonical._id }, { $addToSet: addToSet });
                }
                await Model.deleteOne({ _id: loser._id });
            }
            linksRepointed += repointedHere;
            losersDeleted++;
        }
        groupsMerged++;
    }

    console.log(`\n  ${label} summary: ${groupsMerged} name-group(s) merged, ${losersDeleted} loser doc(s) ${APPLY ? "deleted" : "would be deleted"}, ${linksRepointed} reference(s) ${APPLY ? "repointed" : "would be repointed"}.`);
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
    const treeOrgIDs = [group._id, ...descendants.map(d => d._id)];
    const orgNameOf = (id) => (id == null ? "—" : (allOrgs.find(o => String(o._id) === String(id))?.name || String(id)));

    if (ENTITY === "both" || ENTITY === "departments") {
        await mergeEntityType({
            Model: Department, label: "Departments", employeeField: "department",
            singleRefs: DEPARTMENT_SINGLE_REFS, arrayRefs: DEPARTMENT_ARRAY_REFS, subdocRefs: DEPARTMENT_SUBDOC_REFS,
            treeOrgIDs, group, orgNameOf,
        });
    }
    if (ENTITY === "both" || ENTITY === "designations") {
        await mergeEntityType({
            Model: Designation, label: "Designations", employeeField: "designation",
            singleRefs: DESIGNATION_SINGLE_REFS, arrayRefs: DESIGNATION_ARRAY_REFS, subdocRefs: DESIGNATION_SUBDOC_REFS,
            treeOrgIDs, group, orgNameOf,
        });
    }

    if (!APPLY) console.log("\nDry run only — re-run with --apply to write.");
    await mongoose.disconnect();
};

run().then(() => process.exit(0)).catch(async (err) => {
    console.error("FAILED:", err.message, err.stack);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
});
