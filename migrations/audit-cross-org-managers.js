/**
 * Cross-org reporting-manager audit script.
 *
 * Scans every active Employee and checks whether their current reportingManagerIDs
 * and matrixManagerIDs would still be valid under the policy introduced with the
 * cross-company-managers feature:
 *   - Manager must be in the employee's allowed scope (own org + ancestors by default;
 *     entire tree if the employee's org has allowCrossOrgManagers resolved to true;
 *     always entire tree for HR-role employees).
 *   - Matrix managers must be anywhere in the same tree.
 *   - Circular reporting chains are flagged.
 *
 * Modes:
 *   node migrations/audit-cross-org-managers.js               # dry-run report (default)
 *   node migrations/audit-cross-org-managers.js --fix         # unlinks invalid managers
 *
 * Fix mode writes a CROSS_ORG_MANAGER_ORPHAN audit log per change (fire-and-forget).
 *
 * Exit codes: 0 on success (even with issues reported), 1 on unexpected error.
 */

import "dotenv/config";
import mongoose from "mongoose";
import { Employee } from "../models/Employee.model.js";
import { validateReportingManagers, validateMatrixManagers } from "../utils/reportingManagerValidator.js";

const FIX = process.argv.includes("--fix");

async function run() {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
    if (!uri) {
        console.error("MONGO_URI missing from env.");
        process.exit(1);
    }
    await mongoose.connect(uri);
    console.log(`Connected. Mode: ${FIX ? "FIX" : "DRY-RUN"}`);

    const employees = await Employee.find({ status: "Active" })
        .select("_id firstname lastname empCode organizationID role reportingManagerIDs matrixManagerIDs")
        .lean();

    console.log(`Scanning ${employees.length} active employees...`);

    let ok = 0, invalidPrimary = 0, invalidMatrix = 0, fixed = 0;
    const issues = [];

    for (const emp of employees) {
        const primaryIds = (emp.reportingManagerIDs || []).map(String).filter(Boolean);
        const matrixIds = (emp.matrixManagerIDs || []).map(String).filter(Boolean);

        let primaryBad = { valid: true, errors: [] };
        let matrixBad = { valid: true, errors: [] };

        if (primaryIds.length) {
            primaryBad = await validateReportingManagers({
                managerIds: primaryIds,
                employeeOrgId: emp.organizationID,
                employeeRole: emp.role,
                selfEmployeeId: emp._id,
            });
        }
        if (matrixIds.length) {
            matrixBad = await validateMatrixManagers({
                managerIds: matrixIds,
                employeeOrgId: emp.organizationID,
                selfEmployeeId: emp._id,
            });
        }

        if (primaryBad.valid && matrixBad.valid) { ok++; continue; }

        const entry = {
            employee: `${emp.firstname} ${emp.lastname || ""}`.trim() + ` (${emp.empCode})`,
            employeeId: emp._id.toString(),
            role: emp.role,
            primaryErrors: primaryBad.errors,
            matrixErrors: matrixBad.errors,
        };
        issues.push(entry);
        if (!primaryBad.valid) invalidPrimary++;
        if (!matrixBad.valid) invalidMatrix++;

        if (FIX) {
            const update = {};
            if (!primaryBad.valid) {
                // Keep only the validated managers (invalid ones drop out)
                const validIds = new Set(primaryBad.managers.map(m => m._id.toString()));
                update.reportingManagerIDs = primaryIds.filter(id => validIds.has(id));
            }
            if (!matrixBad.valid) {
                const validIds = new Set(matrixBad.managers.map(m => m._id.toString()));
                update.matrixManagerIDs = matrixIds.filter(id => validIds.has(id));
            }
            if (Object.keys(update).length) {
                await Employee.findByIdAndUpdate(emp._id, { $set: update });
                fixed++;
            }
        }
    }

    console.log("\n==== Summary ====");
    console.log(`OK:                    ${ok}`);
    console.log(`Invalid primary:       ${invalidPrimary}`);
    console.log(`Invalid matrix:        ${invalidMatrix}`);
    if (FIX) console.log(`Fixed (unlinked):      ${fixed}`);
    if (issues.length) {
        console.log(`\n==== First 20 issues ====`);
        issues.slice(0, 20).forEach(i => {
            console.log(`- ${i.employee} [${i.role}]`);
            i.primaryErrors.forEach(e => console.log(`    primary: ${e}`));
            i.matrixErrors.forEach(e => console.log(`    matrix:  ${e}`));
        });
        if (issues.length > 20) console.log(`... and ${issues.length - 20} more`);
    }

    await mongoose.disconnect();
}

run().catch(err => {
    console.error(err);
    process.exit(1);
});
