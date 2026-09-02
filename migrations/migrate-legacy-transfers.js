/**
 * Legacy Transfer Migration
 *
 * Before the April 14 2026 refactor, employee transfers cloned the record:
 *   - Old record: status=Inactive, email/contact prefixed with inactive_<timestamp>_
 *   - New record: fresh Active employee in the target org
 *
 * This caused attendance gaps in salary calc because records stayed under the old ID.
 *
 * What this script does:
 *   1. Finds all legacy cloned (inactive_) employee records
 *   2. Resolves chains (A → B → C where B is also a legacy clone of A)
 *   3. Matches each chain to the final Active employee
 *   4. Sets legacyEmployeeIDs on the Active employee (all old IDs in the chain)
 *   5. Re-points Attendance records from all old IDs → new (Active) ID
 *
 * Modes:
 *   node migrations/migrate-legacy-transfers.js            # dry-run (default, no changes)
 *   node migrations/migrate-legacy-transfers.js --fix      # apply changes
 *
 * Exit codes: 0 = success, 1 = unexpected error
 */

import "dotenv/config";
import mongoose from "mongoose";
import { Employee } from "../models/Employee.model.js";
import { Attendance } from "../models/Attendance.model.js";

const FIX = process.argv.includes("--fix");

function stripInactivePrefix(value) {
    if (!value) return value;
    return value.replace(/^inactive_\d+_/, "");
}

// Follow the transfer chain from a legacy clone to the final Active employee.
// Returns { chain: [oldId1, oldId2, ...], finalEmployee } or null if chain broken.
async function resolveChain(startEmp, allInactiveById) {
    const chain = [startEmp._id];
    const visited = new Set([String(startEmp._id)]);

    let current = startEmp;

    while (true) {
        const cleanContact = stripInactivePrefix(current.contactnumber);
        const password = current.password;

        // Find the next record: same clean contact + same password, not the current one
        const next = await Employee.findOne({
            contactnumber: { $in: [cleanContact, `inactive_${cleanContact}`, current.contactnumber === cleanContact ? null : current.contactnumber].filter(Boolean) },
            password,
            _id: { $nin: [...visited].map(id => new mongoose.Types.ObjectId(id)) }
        }).select("_id firstname lastname empCode email contactnumber password status organizationID legacyEmployeeIDs").lean();

        // Broader fallback: search only by password + clean contact (handles any prefix variant)
        let resolved = next;
        if (!resolved) {
            const allWithSamePassword = await Employee.find({
                password,
                _id: { $nin: [...visited].map(id => new mongoose.Types.ObjectId(id)) }
            }).select("_id firstname lastname empCode email contactnumber password status organizationID legacyEmployeeIDs").lean();

            resolved = allWithSamePassword.find(e => stripInactivePrefix(e.contactnumber) === cleanContact) || null;
        }

        if (!resolved) return null; // chain is broken — no counterpart found

        if (visited.has(String(resolved._id))) return null; // circular, shouldn't happen
        visited.add(String(resolved._id));

        if (resolved.status === "Active") {
            // Found the end of the chain
            return { chain, finalEmployee: resolved };
        }

        // This counterpart is also a legacy clone — continue the chain
        chain.push(resolved._id);
        current = resolved;
    }
}

async function run() {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
    if (!uri) {
        console.error("MONGODB_URI missing from env.");
        process.exit(1);
    }

    await mongoose.connect(uri);
    console.log(`Connected to DB.`);
    console.log(`Mode: ${FIX ? "FIX (changes will be applied)" : "DRY-RUN (no changes)"}\n`);

    // Find all inactive_ clones regardless of exact status (catches Block/Suspend too)
    const allLegacyClones = await Employee.find({
        email: /^inactive_\d+_/
    }).select("_id firstname lastname empCode email contactnumber password status organizationID").lean();

    // Separate into truly Inactive vs other statuses (warn on others)
    const inactiveClones = allLegacyClones.filter(e => e.status === "Inactive");
    const otherStatusClones = allLegacyClones.filter(e => e.status !== "Inactive");

    console.log(`Found ${allLegacyClones.length} total legacy cloned (inactive_ prefixed) records.`);
    console.log(`  Status=Inactive : ${inactiveClones.length}`);
    console.log(`  Other status    : ${otherStatusClones.length}`);

    if (otherStatusClones.length > 0) {
        console.log(`\n  WARNING — These have inactive_ email but unexpected status:`);
        for (const e of otherStatusClones) {
            console.log(`    ${e.empCode} (${e.firstname} ${e.lastname})  status=${e.status}  ID: ${e._id}`);
        }
    }

    if (allLegacyClones.length === 0) {
        console.log("\nNothing to migrate. All clear.");
        await mongoose.connection.close();
        return;
    }

    console.log();

    const allLegacyById = new Map(allLegacyClones.map(e => [String(e._id), e]));

    // Track which IDs are already part of a resolved chain (to avoid processing intermediate nodes twice)
    const processedIds = new Set();

    let matched = 0, alreadyLinked = 0, noMatch = 0;

    // Process all legacy clones — start chain resolution from each
    for (const legacyEmp of allLegacyClones) {
        if (processedIds.has(String(legacyEmp._id))) continue;

        const result = await resolveChain(legacyEmp, allLegacyById);

        if (!result) {
            console.log(`  NO MATCH  ${legacyEmp.empCode} (${legacyEmp.firstname} ${legacyEmp.lastname})  ID: ${legacyEmp._id}`);
            console.log(`            Reason: no active counterpart found via contact+password`);
            noMatch++;
            continue;
        }

        const { chain, finalEmployee } = result;

        // Mark all chain IDs as processed so we don't double-process intermediate nodes
        chain.forEach(id => processedIds.add(String(id)));

        const existingLegacyIds = (finalEmployee.legacyEmployeeIDs || []).map(String);
        const newIds = chain.filter(id => !existingLegacyIds.includes(String(id)));

        if (newIds.length === 0) {
            const names = chain.map(id => allLegacyById.get(String(id))?.empCode || id).join(" → ");
            console.log(`  ALREADY LINKED  chain: ${names} → ${finalEmployee.empCode}`);
            alreadyLinked++;
            continue;
        }

        // Count attendance records across the whole chain
        const attendanceCounts = await Promise.all(
            chain.map(id => Attendance.countDocuments({ employee: id }))
        );
        const totalAttendance = attendanceCounts.reduce((a, b) => a + b, 0);

        const chainNames = chain
            .map((id, i) => {
                const emp = allLegacyById.get(String(id));
                return `${emp?.empCode || id} (${emp?.firstname || '?'} ${emp?.lastname || ''})`;
            })
            .join(" → ");

        console.log(`  CHAIN FOUND`);
        console.log(`    Old chain : ${chainNames}`);
        console.log(`    Final     : ${finalEmployee.empCode} (${finalEmployee.firstname} ${finalEmployee.lastname})  ID: ${finalEmployee._id}  Org: ${finalEmployee.organizationID}`);
        console.log(`    Attendance: ${attendanceCounts.map((c, i) => `chain[${i}]=${c}`).join(", ")}  total=${totalAttendance}`);

        if (FIX) {
            // Set legacyEmployeeIDs on final active employee
            await Employee.updateOne(
                { _id: finalEmployee._id },
                { $addToSet: { legacyEmployeeIDs: { $each: chain } } }
            );

            // Migrate attendance records from every old ID in the chain → final active ID
            let totalMigrated = 0;
            for (const oldId of chain) {
                const r = await Attendance.updateMany(
                    { employee: oldId },
                    { $set: { employee: finalEmployee._id } }
                );
                totalMigrated += r.modifiedCount;
            }

            console.log(`    Migrated ${totalMigrated} attendance records.`);
            console.log(`    Done.\n`);
        } else {
            console.log();
        }

        matched++;
    }

    console.log(`─────────────────────────────────────`);
    console.log(`Summary`);
    console.log(`  Chains matched  : ${matched}`);
    console.log(`  Already linked  : ${alreadyLinked}`);
    console.log(`  No match found  : ${noMatch}`);

    if (!FIX && matched > 0) {
        console.log(`\nRun with --fix to apply changes:`);
        console.log(`  node migrations/migrate-legacy-transfers.js --fix`);
    }

    if (FIX && matched > 0) {
        console.log(`\nMigration complete.`);
    }

    await mongoose.connection.close();
}

run().catch(err => {
    console.error("Migration failed:", err);
    mongoose.connection.close();
    process.exit(1);
});
