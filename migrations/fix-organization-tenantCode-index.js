/**
 * One-off migration: replace the broken sparse unique index on organizations.tenantCode
 * with a partial unique index that only applies when tenantCode is a string.
 *
 * Why: the schema sets `default: null`, so child orgs write `tenantCode: null`
 * explicitly. A `sparse` index only excludes documents where the field is MISSING,
 * not where it's null — so the second null org hit a duplicate-key error.
 *
 * Usage:
 *   node migrations/fix-organization-tenantCode-index.js
 *
 * Safe to re-run: it tolerates the old index already being gone, and the new
 * index will be (re)created automatically by Mongoose on next app start, but we
 * also create it here so the fix is complete after one run.
 */

import mongoose from "mongoose";
import dotenv from "dotenv";

dotenv.config();

const OLD_INDEX_NAME = "tenantCode_1";

async function run() {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
    if (!uri) {
        console.error("MONGODB_URI / MONGO_URI must be set in env.");
        process.exit(1);
    }

    await mongoose.connect(uri);
    console.log("Connected to DB.");

    const coll = mongoose.connection.collection("organizations");

    // 1. Drop the old sparse index if present
    const indexes = await coll.indexes();
    const hasOld = indexes.some(i => i.name === OLD_INDEX_NAME);
    if (hasOld) {
        await coll.dropIndex(OLD_INDEX_NAME);
        console.log(`Dropped existing index '${OLD_INDEX_NAME}'.`);
    } else {
        console.log(`Index '${OLD_INDEX_NAME}' not present — nothing to drop.`);
    }

    // 2. Create the new partial unique index
    await coll.createIndex(
        { tenantCode: 1 },
        {
            unique: true,
            partialFilterExpression: { tenantCode: { $type: "string" } },
            name: OLD_INDEX_NAME, // keep same name for consistency with schema
        }
    );
    console.log("Created partial unique index on tenantCode (string-only).");

    await mongoose.connection.close();
    console.log("Done.");
}

run().catch(err => {
    console.error("Migration failed:", err);
    mongoose.connection.close();
    process.exit(1);
});
