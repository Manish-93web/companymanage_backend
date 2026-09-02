/**
 * One-off migration: replace the stale 3-key unique index on incentives
 * { employee, month, year } with the current 4-key unique index
 * { employee, month, year, incentiveTypeName } that Incentive.model.js defines.
 *
 * Why: the Incentive schema was changed (2026-04-20, see
 * migrations/incentive-index-migration.md) to allow multiple incentive TYPES
 * per employee per month. Mongoose does not auto-drop stale indexes, so any
 * DB that hasn't run this still rejects a second incentive type for the same
 * employee/month/year with E11000 on `employee_1_month_1_year_1`, even though
 * HandleBulkCreateIncentives already scopes its own duplicate check by type.
 *
 * Usage:
 *   node migrations/fix-incentive-index.js
 *
 * Safe to re-run: tolerates the old index already being gone, and the new
 * index will also be (re)created automatically by Mongoose on next app start.
 * Does not touch any documents — index-only change.
 *
 * NOTE: if any dedicated-DB tenants exist, each has its own `incentives`
 * collection — run this against their MONGODB_URI too. This script only
 * touches the URI in MONGODB_URI/MONGO_URI.
 */

import mongoose from "mongoose";
import dotenv from "dotenv";

dotenv.config();

const OLD_INDEX_NAME = "employee_1_month_1_year_1";
const NEW_INDEX_NAME = "employee_1_month_1_year_1_incentiveTypeName_1";

async function run() {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
    if (!uri) {
        console.error("MONGODB_URI / MONGO_URI must be set in env.");
        process.exit(1);
    }

    await mongoose.connect(uri);
    console.log(`Connected to DB: ${mongoose.connection.name}`);

    const coll = mongoose.connection.collection("incentives");

    const indexes = await coll.indexes();
    console.log("Existing indexes:", indexes.map(i => i.name));

    const hasOld = indexes.some(i => i.name === OLD_INDEX_NAME);
    if (hasOld) {
        await coll.dropIndex(OLD_INDEX_NAME);
        console.log(`Dropped stale index '${OLD_INDEX_NAME}'.`);
    } else {
        console.log(`Index '${OLD_INDEX_NAME}' not present — nothing to drop.`);
    }

    const hasNew = indexes.some(i => i.name === NEW_INDEX_NAME);
    if (!hasNew) {
        await coll.createIndex(
            { employee: 1, month: 1, year: 1, incentiveTypeName: 1 },
            { unique: true, name: NEW_INDEX_NAME }
        );
        console.log(`Created index '${NEW_INDEX_NAME}'.`);
    } else {
        console.log(`Index '${NEW_INDEX_NAME}' already present.`);
    }

    console.log("Final indexes:", (await coll.indexes()).map(i => i.name));

    await mongoose.connection.close();
    console.log("Done.");
}

run().catch(err => {
    console.error("Migration failed:", err);
    mongoose.connection.close();
    process.exit(1);
});
