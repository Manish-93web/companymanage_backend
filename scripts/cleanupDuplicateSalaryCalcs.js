/**
 * cleanupDuplicateSalaryCalcs.js — find (and optionally merge) duplicate SalaryCalculation
 * docs for the same employee+month+year that exist under DIFFERENT organizationIDs.
 *
 *   node scripts/cleanupDuplicateSalaryCalcs.js                    # DRY RUN (default)
 *   node scripts/cleanupDuplicateSalaryCalcs.js --fix              # apply
 *   node scripts/cleanupDuplicateSalaryCalcs.js --employee <id>    # limit to one employee
 *   node scripts/cleanupDuplicateSalaryCalcs.js --month 4 --year 2026
 *
 * Why these exist: the unique index is {employee, month, year, organizationID}, and the
 * calculate path used to look up the existing doc filtered by the *billing* org. When a
 * deputation was added AFTER a month had already been calculated, the lookup missed the
 * original home-org doc and inserted a second one under the billing org. Both then coexist:
 * the list page (scoped to the home org) showed the stale one, while /calculate returned
 * the fresh one.
 *
 * Keep policy:
 *   - keeper = the most recently UPDATED doc in the group (that's the one /calculate has
 *     been writing to, and the one whose figures the user has been verifying)
 *   - keeper's organizationID is migrated to the employee's currently-effective billing org
 *   - the other docs are deleted
 *   - if ANY doc in the group is locked, the whole group is SKIPPED and reported for manual
 *     review — locked payroll has committed ledgers (arrears/reimbursements/loans) behind it
 *     and must never be deleted by a script
 */
import fs from "fs";
import path from "path";
import mongoose from "mongoose";
import dotenv from "dotenv";
import { SalaryCalculation } from "../models/SalaryCalculation.model.js";
import { Employee } from "../models/Employee.model.js";
import { resolveAssignmentForMonth } from "../utils/assignmentResolver.js";

dotenv.config();

const APPLY = process.argv.includes("--fix");
const argVal = (flag) => {
    const i = process.argv.indexOf(flag);
    return i > -1 ? process.argv[i + 1] : null;
};
const EMPLOYEE = argVal("--employee");
const MONTH = argVal("--month") ? parseInt(argVal("--month")) : null;
const YEAR = argVal("--year") ? parseInt(argVal("--year")) : null;

const inr = (n) => `₹${Number(n || 0).toLocaleString("en-IN")}`;
const oid = (v) => (v?._id || v)?.toString() || "—";

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log(`DB: ${mongoose.connection.name}   mode: ${APPLY ? "FIX" : "DRY RUN"}`);
    if (EMPLOYEE || MONTH || YEAR) {
        console.log(`filter: ${[EMPLOYEE && `employee=${EMPLOYEE}`, MONTH && `month=${MONTH}`, YEAR && `year=${YEAR}`].filter(Boolean).join("  ")}`);
    }
    console.log("");

    // 1. Group by employee+month+year, keep only groups with more than one doc.
    const match = {};
    if (EMPLOYEE) match.employee = new mongoose.Types.ObjectId(EMPLOYEE);
    if (MONTH) match.month = MONTH;
    if (YEAR) match.year = YEAR;

    const groups = await SalaryCalculation.aggregate([
        ...(Object.keys(match).length ? [{ $match: match }] : []),
        { $group: { _id: { employee: "$employee", month: "$month", year: "$year" }, ids: { $push: "$_id" }, count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
    ]);

    if (groups.length === 0) {
        console.log("No duplicate salary calculations found.");
        await mongoose.connection.close();
        process.exit(0);
    }

    console.log(`Found ${groups.length} duplicated employee/month/year group(s).\n`);

    let deletable = 0, migrations = 0, skippedLocked = 0;
    const deletedBackup = [];

    for (const g of groups) {
        const docs = await SalaryCalculation.find({ _id: { $in: g.ids } })
            .sort({ updatedAt: -1 })
            .lean();
        const emp = await Employee.findById(g._id.employee)
            .select("firstname lastname empCode organizationID deputations status")
            .lean();

        const label = emp
            ? `${emp.empCode || "—"} ${emp.firstname || ""} ${emp.lastname || ""}`.trim()
            : `(deleted employee ${g._id.employee})`;
        console.log(`── ${label}  ${String(g._id.month).padStart(2, "0")}/${g._id.year}  — ${docs.length} docs`);

        for (const d of docs) {
            console.log(
                `     ${d._id}  org=${oid(d.organizationID)}  home=${oid(d.homeOrganizationID)}  ` +
                `deputed=${d.isDeputed === true}  gross=${inr(d.grossSalary)}  net=${inr(d.finalPayableSalary)}  ` +
                `locked=${d.isLocked === true}  updated=${new Date(d.updatedAt).toISOString().slice(0, 10)}`
            );
        }

        // Locked payroll has committed ledgers (arrears/reimbursements/loans) behind it and is
        // the org's frozen source of truth — so a locked doc is always the KEEPER, never a
        // deletion target. Two locked docs for one month is a genuine conflict a human must
        // resolve, so that case is skipped.
        const locked = docs.filter((d) => d.isLocked);
        if (locked.length > 1) {
            console.log(`     ⚠ SKIPPED — ${locked.length} docs are locked; resolve manually.\n`);
            skippedLocked++;
            continue;
        }

        const keeper = locked[0] || docs[0]; // locked doc wins, else most recently updated
        const losers = docs.filter((d) => !d._id.equals(keeper._id));

        // Where the keeper *should* live per the employee's current deputation state.
        let targetOrgID = oid(keeper.organizationID);
        if (emp) {
            try {
                const eff = await resolveAssignmentForMonth(emp, g._id.month, g._id.year);
                targetOrgID = (eff.payrollOrgID || eff.legalOrgID).toString();
            } catch (e) {
                console.log(`     (could not resolve effective orgs: ${e.message} — keeping current org)`);
            }
        }

        // A locked doc is frozen — don't rewrite its org. Fix 2 (list/lock/delete scoping on
        // homeOrganizationID as well) already makes it visible from the home org.
        const needsMigration = oid(keeper.organizationID) !== targetOrgID && !keeper.isLocked;
        console.log(
            `     → KEEP ${keeper._id}${keeper.isLocked ? " [locked]" : ""}` +
            (needsMigration
                ? `  (migrate org ${oid(keeper.organizationID)} → ${targetOrgID})`
                : keeper.isLocked && oid(keeper.organizationID) !== targetOrgID
                    ? `  (org ${oid(keeper.organizationID)} ≠ ${targetOrgID}, left as-is — locked)`
                    : "  (org already correct)")
        );
        console.log(`     → DELETE ${losers.map((d) => d._id).join(", ")}`);

        deletable += losers.length;
        if (needsMigration) migrations++;

        if (APPLY) {
            // Full pre-delete snapshot so this is reversible (restore with mongoimport).
            deletedBackup.push(...(await SalaryCalculation.find({ _id: { $in: losers.map((d) => d._id) } }).lean()));
            // Delete first: the unique index would reject the migration while a loser still
            // occupies {employee, month, year, targetOrgID}.
            await SalaryCalculation.deleteMany({ _id: { $in: losers.map((d) => d._id) } });
            if (needsMigration) {
                await SalaryCalculation.updateOne({ _id: keeper._id }, { $set: { organizationID: targetOrgID } });
            }
            console.log(`     ✔ applied`);
        }
        console.log("");
    }

    if (deletedBackup.length > 0) {
        const dir = path.join(process.cwd(), "backups");
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `deleted-salary-calcs-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
        fs.writeFileSync(file, JSON.stringify(deletedBackup, null, 2));
        console.log(`Backup of ${deletedBackup.length} deleted doc(s): ${file}\n`);
    }

    console.log("─".repeat(60));
    console.log(`Groups: ${groups.length}   docs to delete: ${deletable}   org migrations: ${migrations}   skipped (locked): ${skippedLocked}`);
    console.log(APPLY ? "Applied." : "DRY RUN — nothing was changed. Re-run with --fix to apply.");

    await mongoose.connection.close();
    process.exit(0);
};

run().catch(async (err) => {
    console.error("Failed:", err);
    try { await mongoose.connection.close(); } catch { /* ignore */ }
    process.exit(1);
});
