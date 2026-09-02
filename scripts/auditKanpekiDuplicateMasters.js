/**
 * auditKanpekiDuplicateMasters.js — READ-ONLY report of duplicate Departments,
 * Designations and Salary Sets across the Kanpeki Group org tree.
 *
 * Kanpeki Group is a GROUP parent with child companies underneath it (PERFEITA BOTANICS,
 * PPT INC, Indebo Care LLP, Packmen Exim, Impavido Enterprises, ...). Each child was
 * onboarded with its own copy of the same Departments/Designations/Salary Sets instead of
 * sharing one set living on the Group parent (the pattern documented for BiggPockets —
 * see scripts/moveMastersToParentOrg.js). This script finds every name that repeats
 * across more than one org in the tree, and for each duplicate reports:
 *   - which org(s) hold a copy, and how many employees/payroll rows reference each copy
 *   - whether the copies are configurationally IDENTICAL (safe to blindly merge) or DIFFER
 *     (calcType/percentage/taxability/etc — needs a human pick of which config wins)
 *
 * This does NOT write anything. It is step 1 — deciding the merge plan — before any
 * scripts/mergeDuplicateMastersToParentOrg.js-style move+repoint+delete is written.
 *
 *   node scripts/auditKanpekiDuplicateMasters.js
 *   node scripts/auditKanpekiDuplicateMasters.js --org "Kanpeki Group"   (override the name match)
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import { Organization } from "../models/Organization.model.js";
import { Department } from "../models/Department.model.js";
import { Designation } from "../models/Designation.model.js";
import { SalarySet } from "../models/SalarySet.model.js";
import { Employee } from "../models/Employee.model.js";
import { Salary } from "../models/Salary.model.js";
import { TenantRegistry } from "../models/TenantRegistry.model.js";

dotenv.config();

const argOf = (flag, fallback) => {
    const i = process.argv.indexOf(flag);
    return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const GROUP_NAME = argOf("--org", "Kanpeki Group");
const normalizeName = (s) => String(s ?? "").replace(/\s+/g, " ").trim().toLowerCase();

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log(`Connected: ${mongoose.connection.name}\n`);

    const group = await Organization.findOne({ name: new RegExp(`^${GROUP_NAME}$`, "i") }).lean();
    if (!group) {
        const tenantRow = await TenantRegistry.findOne({ displayName: new RegExp(GROUP_NAME, "i") }).lean();
        if (tenantRow) {
            console.log(`⚠ "${GROUP_NAME}" not found in this default DB, but IS a DEDICATED tenant`);
            console.log(`  (dbName="${tenantRow.dbName}"). This script only looked at the default DB.`);
        } else {
            console.log(`⚠ No organization matching "${GROUP_NAME}" found.`);
        }
        await mongoose.disconnect();
        return;
    }
    console.log(`Group org: ${group.name}  (${group._id})\n`);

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
        for (const child of byParent.get(cur) || []) {
            descendants.push(child);
            stack.push(String(child._id));
        }
    }
    const treeOrgIDs = [group._id, ...descendants.map(d => d._id)];
    console.log(`Tree: ${group.name} + ${descendants.length} descendant org(s):`);
    for (const d of descendants) console.log(`  - ${d.name}  (${d._id})`);
    console.log("");

    const orgNameOf = (id) => (id == null ? "—" : (allOrgs.find(o => String(o._id) === String(id))?.name || String(id)));

    // ── Departments / Designations (tree-scoped, compare on name + code + a few fields) ──
    const auditTreeScoped = async (Model, label, employeeField) => {
        const rows = await Model.find({
            organizationID: { $in: treeOrgIDs },
            isSystemDefault: { $ne: true },
        }).lean();

        const byName = new Map();
        for (const r of rows) {
            const key = normalizeName(r.name);
            if (!byName.has(key)) byName.set(key, []);
            byName.get(key).push(r);
        }

        const dups = [...byName.entries()].filter(([, rs]) => rs.length > 1);
        console.log(`── ${label}: ${rows.length} total in tree, ${dups.length} duplicated name(s) ──`);
        for (const [key, rs] of dups.sort((a, b) => b[1].length - a[1].length)) {
            console.log(`  "${rs[0].name}" — ${rs.length} copies:`);
            for (const r of rs) {
                const headcount = await Employee.countDocuments({ [employeeField]: r._id });
                const isGroup = String(r.organizationID) === String(group._id);
                console.log(`     ${isGroup ? "★ ON GROUP" : "  "} org=${orgNameOf(r.organizationID)}  _id=${r._id}  code="${r.code || ""}"  ` +
                    `parent=${r.parentDepartment || r.parentDesignation || "root"}  ${headcount} employee(s) linked  created=${r.createdAt?.toISOString?.().slice(0, 10)}`);
                console.log(`        desc="${(r.description || "").slice(0, 80)}"`);
            }
        }
        console.log("");
        return dups.length;
    };

    // ── Salary Sets (ancestor-scoped, compare on config too) ──
    const auditSalarySets = async () => {
        const rows = await SalarySet.find({
            organizationID: { $in: treeOrgIDs },
            isSystemDefault: { $ne: true },
        }).lean();

        const byName = new Map();
        for (const r of rows) {
            const key = normalizeName(r.name);
            if (!byName.has(key)) byName.set(key, []);
            byName.get(key).push(r);
        }

        const configFingerprint = (r) => JSON.stringify({
            type: r.type, calcType: r.calcType,
            pct: r.formulaConfig?.percentage ?? null,
            max: r.formulaConfig?.maxLimit ?? null,
            min: r.formulaConfig?.minLimit ?? null,
            base: (r.baseComponents || []).length,
            taxability: r.taxability, category: r.category,
            pf: r.includeInPFBase, esi: r.includeInESIBase,
            grat: r.includeInGratuityBase, bonus: r.includeInBonusBase,
        });

        const dups = [...byName.entries()].filter(([, rs]) => rs.length > 1);
        console.log(`── Salary Sets: ${rows.length} total in tree, ${dups.length} duplicated name(s) ──`);
        for (const [key, rs] of dups.sort((a, b) => b[1].length - a[1].length)) {
            const fps = new Set(rs.map(configFingerprint));
            console.log(`  "${rs[0].name}" — ${rs.length} copies  [${fps.size === 1 ? "IDENTICAL config" : `${fps.size} DIFFERENT configs — needs a pick`}]:`);
            for (const r of rs) {
                const payslipCount = await Salary.countDocuments({ "salarySets.set": r._id });
                const isGroup = String(r.organizationID) === String(group._id);
                console.log(`     ${isGroup ? "★ ON GROUP" : "  "} org=${orgNameOf(r.organizationID)}  _id=${r._id}  ` +
                    `type=${r.type}  calcType=${r.calcType}  pct=${r.formulaConfig?.percentage ?? "-"}  ` +
                    `category=${r.category}  ${payslipCount} payslip row(s) reference it`);
            }
        }
        console.log("");
        return dups.length;
    };

    const deptDups = await auditTreeScoped(Department, "Departments", "department");
    const desigDups = await auditTreeScoped(Designation, "Designations", "designation");
    const setDups = await auditSalarySets();

    console.log(`==== ${deptDups} duplicated department name(s), ${desigDups} duplicated designation name(s), ${setDups} duplicated salary set name(s) ====`);
    await mongoose.disconnect();
};

run().then(() => process.exit(0)).catch(async (err) => {
    console.error("FAILED:", err.message);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
});
