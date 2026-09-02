/* eslint-disable no-console */
/**
 * moveMastersToParentOrg.js — lift the shared masters (Departments, Designations,
 * Salary Sets, Leave Types) from one organization onto a parent (group) organization, so
 * every entity under that parent shares one list instead of each carrying a duplicate.
 *
 * Written for the BiggPockets group:
 *   BiggPockets Group of Companies          ← masters should live HERE
 *     ├─ BiggPocket Fintech Private Limited (BPFPL)  ← masters were created here
 *     └─ Aim Advisory Services Private Limited (AASPL)
 *
 * EMPLOYEES DO NOT MOVE. Only the master documents change organizationID; every employee
 * stays on their own company and keeps pointing at the master by ObjectId, which is why
 * the links survive untouched. What the move changes is VISIBILITY:
 *   - Department / Designation resolve over ancestors ∪ descendants ∪ system defaults
 *   - Salary Set / Leave Type resolve over ancestors ONLY, nearest-org-wins by name
 * A master on the group parent therefore reaches both BPFPL and AASPL employees, and the
 * same guards the API uses (utils/orgEntityMove.js) run on every row here — a move that
 * WOULD hide a master from someone already using it is reported and skipped, not applied.
 *
 * Sub-departments / sub-designations are carried along with their parent automatically.
 *
 *   node scripts/moveMastersToParentOrg.js --from "BiggPocket Fintech Private Limited" --to "BiggPockets Group of Companies"
 *       → DRY RUN: prints exactly what would move, changes nothing
 *
 *   node scripts/moveMastersToParentOrg.js --from "..." --to "..." --apply
 *       → performs the move
 *
 * Options:
 *   --only departments,salarysets   restrict to some entity types
 *                                   (departments | designations | salarysets | leavetypes; default: all)
 *   --names "Sales,Operations"      restrict to these master names (default: all)
 *
 * Runs against the DB in MONGODB_URI (the shared/control-plane DB, where the BiggPockets
 * tenant lives). A dedicated-DB tenant would need its own connection string here.
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import { Organization } from "../models/Organization.model.js";
import { Department } from "../models/Department.model.js";
import { Designation } from "../models/Designation.model.js";
import { Employee } from "../models/Employee.model.js";
import { SalarySet } from "../models/SalarySet.model.js";
import { LeaveType } from "../models/LeaveType.model.js";
import { Salary } from "../models/Salary.model.js";
import { Leave } from "../models/Leave.model.js";
import {
    validateOrgMove,
    validateAncestorScopedMove,
    salarySetUsageOrgIDs,
    leaveTypeUsageOrgIDs,
} from "../utils/orgEntityMove.js";

dotenv.config();

const argOf = (flag, fallback = null) => {
    const i = process.argv.indexOf(flag);
    return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const APPLY = process.argv.includes("--apply");
const FROM = argOf("--from");
const TO = argOf("--to");
const ONLY = (argOf("--only", "all") || "all").toLowerCase()
    .split(",").map(s => s.trim()).filter(Boolean);
const wants = (key) => ONLY.includes("all") || ONLY.includes("both") || ONLY.includes(key);
const NAME_FILTER = (argOf("--names") || "")
    .split(",").map(s => s.trim().toLowerCase()).filter(Boolean);

if (!FROM || !TO) {
    console.error("Usage: node scripts/moveMastersToParentOrg.js --from \"<source org name>\" --to \"<destination org name>\" [--apply]");
    process.exit(1);
}

// Match on a normalized name — org names in the wild carry trailing spaces, doubled spaces
// and the occasional non-breaking space, none of which a person can see in the UI they are
// copying from. Comparing normalized avoids a "not found" that looks like a typo but isn't.
const normalizeName = (s) => String(s ?? "").replace(/\s+/g, " ").trim().toLowerCase();

const findOrg = async (name, allOrgs) => {
    const key = normalizeName(name);
    const hits = allOrgs.filter(o => normalizeName(o.name) === key);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) throw new Error(`"${name}" matched ${hits.length} organizations — pass an _id instead`);

    // Not found: also accept a raw ObjectId, then show what IS available rather than
    // making the operator guess at spelling.
    const byId = allOrgs.find(o => String(o._id) === String(name).trim());
    if (byId) return byId;

    const near = allOrgs.filter(o => normalizeName(o.name).includes(key) || key.includes(normalizeName(o.name)));
    throw new Error(
        `Organization not found: "${name}"\n` +
        (near.length ? `  Did you mean:\n${near.map(o => `    - ${o.name}`).join("\n")}\n` : "") +
        `  Available organizations:\n${allOrgs.map(o => `    - ${o.name}`).join("\n")}`
    );
};

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log(`Connected. Mode: ${APPLY ? "APPLY (writes)" : "DRY RUN (no writes)"}\n`);

    const allOrgs = await Organization.find({}).select("_id name parentOrganization").lean();
    const source = await findOrg(FROM, allOrgs);
    const destination = await findOrg(TO, allOrgs);

    console.log(`FROM: ${source.name}  (${source._id})`);
    console.log(`TO  : ${destination.name}  (${destination._id})\n`);

    // The whole point is lifting masters onto a SHARED parent. Moving sideways or downward
    // is what the per-row guards are there to catch, but say so up front rather than
    // reporting the same rejection once per department.
    // `seen` is not paranoia: a parentOrganization cycle in the data would spin this
    // forever, and a migration script must fail loudly rather than hang.
    const ancestorsOfSource = new Set()
    const seen = new Set([String(source._id)])
    let walk = source
    while (walk?.parentOrganization && !seen.has(String(walk.parentOrganization))) {
        seen.add(String(walk.parentOrganization))
        ancestorsOfSource.add(String(walk.parentOrganization))
        walk = allOrgs.find(o => String(o._id) === String(walk.parentOrganization))
    }
    if (!ancestorsOfSource.has(String(destination._id))) {
        console.log(`⚠  "${destination.name}" is NOT a parent of "${source.name}". Masters are\n` +
            `   resolved upward, so anything moved there may become invisible to the source org.\n` +
            `   Each row is still checked individually below.\n`);
    }

    const summary = { moved: 0, skipped: 0, blocked: 0 };

    // ── Department / Designation ─────────────────────────────────────────────
    // Tree-scoped masters: visible to ancestors AND descendants, and they have their own
    // parent/child hierarchy, so only roots are moved and children follow.
    const targets = [];
    if (wants("departments")) {
        targets.push({ Model: Department, label: "Department", parentField: "parentDepartment", employeeField: "department" });
    }
    if (wants("designations")) {
        targets.push({ Model: Designation, label: "Designation", parentField: "parentDesignation", employeeField: "designation" });
    }

    for (const t of targets) {
        // Roots only — children follow their parent (validateOrgMove returns their ids).
        const roots = await t.Model.find({
            organizationID: source._id,
            isSystemDefault: { $ne: true },
            $or: [{ [t.parentField]: null }, { [t.parentField]: { $exists: false } }],
        }).sort({ name: 1 });

        const rows = NAME_FILTER.length
            ? roots.filter(r => NAME_FILTER.includes(String(r.name).toLowerCase()))
            : roots;

        console.log(`── ${t.label}s in ${source.name}: ${roots.length} root(s)` +
            (NAME_FILTER.length ? `, ${rows.length} matched --names` : "") + " ──");

        for (const row of rows) {
            // A same-named master may already exist on the destination — moving would leave
            // the group with two "Sales". Report it instead of creating the duplicate.
            const clash = await t.Model.findOne({
                organizationID: destination._id,
                name: new RegExp(`^${String(row.name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"),
                _id: { $ne: row._id },
            }).select("_id name");

            const check = await validateOrgMove(t.Model, row, destination._id, {
                parentField: t.parentField,
                employeeField: t.employeeField,
                label: t.label,
                allowedOrgs: null,
            });

            const headcount = await Employee.countDocuments({ [t.employeeField]: row._id });
            const kids = check.ok && check.moved ? check.childIDs.length : 0;

            if (clash) {
                summary.blocked++;
                console.log(`   ⛔ ${row.name}  — "${clash.name}" already exists on ${destination.name}. ` +
                    `Merge them manually (re-point employees, then delete one) before moving.`);
                continue;
            }
            if (!check.ok) {
                summary.blocked++;
                console.log(`   ⛔ ${row.name}  — ${check.message}`);
                continue;
            }
            if (!check.moved) {
                summary.skipped++;
                console.log(`   •  ${row.name}  — already on ${destination.name}`);
                continue;
            }

            console.log(`   ✓  ${row.name}` +
                (kids ? ` (+${kids} sub-${t.label.toLowerCase()}${kids === 1 ? "" : "s"})` : "") +
                `  — ${headcount} employee${headcount === 1 ? "" : "s"} linked, links preserved`);

            if (APPLY) {
                const ids = [row._id, ...check.childIDs];
                await t.Model.updateMany({ _id: { $in: ids } }, { $set: { organizationID: destination._id } });
            }
            summary.moved++;
        }
        console.log("");
    }

    // ── Salary Set / Leave Type ──────────────────────────────────────────────
    // Ancestor-scoped masters: a child org sees its own org and its parents, never its
    // siblings or children, and duplicate names resolve nearest-org-first. They have no
    // parent/child hierarchy of their own, but they DO cross-reference each other
    // (HRA → Basic Pay, a leave type → its set-off type), so the whole set is validated
    // as one batch: a reference that would be left behind blocks the move.
    const ancestorTargets = [];
    if (wants("salarysets")) {
        ancestorTargets.push({
            Model: SalarySet,
            label: "Salary Set",
            refPaths: ["baseComponents", "formulaConfig.subtractComponents"],
            usageOrgIDs: salarySetUsageOrgIDs,
            usageCount: (id) => Salary.countDocuments({ "salarySets.set": id }),
            usageNoun: "payslip",
        });
    }
    if (wants("leavetypes")) {
        ancestorTargets.push({
            Model: LeaveType,
            label: "Leave Type",
            refPaths: ["setoffLeaveTypeID"],
            usageOrgIDs: leaveTypeUsageOrgIDs,
            usageCount: (id) => Leave.countDocuments({ $or: [{ leaveType: id }, { originalLeaveTypeID: id }] }),
            usageNoun: "leave record",
        });
    }

    for (const t of ancestorTargets) {
        const all = await t.Model.find({
            organizationID: source._id,
            isSystemDefault: { $ne: true },
        }).sort({ name: 1 });

        const rows = NAME_FILTER.length
            ? all.filter(r => NAME_FILTER.includes(String(r.name).toLowerCase()))
            : all;

        console.log(`── ${t.label}s in ${source.name}: ${all.length}` +
            (NAME_FILTER.length ? `, ${rows.length} matched --names` : "") + " ──");

        // Everything in this pass moves together, so cross-references between these rows
        // are fine — only a reference to something staying behind is a problem.
        const batchIDs = rows.map(r => r._id);

        for (const row of rows) {
            const usageOrgs = await t.usageOrgIDs(row._id);
            const check = await validateAncestorScopedMove(t.Model, row, destination._id, {
                label: t.label,
                refPaths: t.refPaths,
                usageOrgIDs: usageOrgs,
                alsoMovingIDs: batchIDs,
                allowedOrgs: null,
            });

            if (!check.ok) {
                summary.blocked++;
                console.log(`   ⛔ ${row.name}  — ${check.message}`);
                continue;
            }
            if (!check.moved) {
                summary.skipped++;
                console.log(`   •  ${row.name}  — already on ${destination.name}`);
                continue;
            }

            const used = await t.usageCount(row._id);
            console.log(`   ✓  ${row.name}  — ${used} ${t.usageNoun}${used === 1 ? "" : "s"} reference it, links preserved`);

            if (APPLY) {
                await t.Model.updateOne({ _id: row._id }, { $set: { organizationID: destination._id } });
            }
            summary.moved++;
        }
        console.log("");
    }

    console.log(`==== ${summary.moved} to move, ${summary.skipped} already there, ${summary.blocked} blocked ====`);
    console.log("Employees are NOT touched — they stay on their own company and keep referencing these masters.");
    if (!APPLY && summary.moved > 0) console.log("Re-run with --apply to perform the move.");

    await mongoose.disconnect();
};

// Explicit exit: importing the models registers schemas and timers that keep the event
// loop alive, so the process would otherwise sit there after printing its report.
run().then(() => process.exit(0)).catch(async (err) => {
    console.error("FAILED:", err.message);
    await mongoose.disconnect().catch(() => { });
    process.exit(1);
});
