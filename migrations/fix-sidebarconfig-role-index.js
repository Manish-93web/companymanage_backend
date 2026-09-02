/**
 * One-off migration: replace the single-field unique index on sidebarconfigs.role
 * with a compound unique index on { role, organizationID }.
 *
 * Why: SidebarConfig used to be ONE global document per role, shared by every
 * org on this DB. Owners (tenant-scoped HR accounts) can now save their own
 * org tree's sidebar override without touching every other org's layout, so
 * a doc is now keyed by (role, organizationID) — organizationID: null is the
 * global/platform template, non-null is a specific org tree's root id.
 * The old `role_1` unique index would reject that second doc for the same role.
 *
 * Existing docs already have organizationID unset (schema default: null), so
 * no data backfill is needed — they become the global template automatically.
 *
 * Usage:
 *   node migrations/fix-sidebarconfig-role-index.js
 *
 * Safe to re-run: tolerates the old index already being gone, and the new
 * index will also be (re)created automatically by Mongoose on next app start.
 *
 * NOTE: if any dedicated-DB tenants exist (see DEDICATED_DB_TENANTS.md), each
 * has its own `sidebarconfigs` collection — run this against their MONGODB_URI
 * too. This script only touches the URI in MONGODB_URI/MONGO_URI.
 */

import mongoose from "mongoose";
import dotenv from "dotenv";

dotenv.config();

const OLD_INDEX_NAME = "role_1";

async function run() {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
    if (!uri) {
        console.error("MONGODB_URI / MONGO_URI must be set in env.");
        process.exit(1);
    }

    await mongoose.connect(uri);
    console.log("Connected to DB.");

    const coll = mongoose.connection.collection("sidebarconfigs");

    const indexes = await coll.indexes();
    const hasOld = indexes.some(i => i.name === OLD_INDEX_NAME);
    if (hasOld) {
        await coll.dropIndex(OLD_INDEX_NAME);
        console.log(`Dropped existing index '${OLD_INDEX_NAME}'.`);
    } else {
        console.log(`Index '${OLD_INDEX_NAME}' not present — nothing to drop.`);
    }

    await coll.createIndex(
        { role: 1, organizationID: 1 },
        { unique: true, name: "role_1_organizationID_1" }
    );
    console.log("Created compound unique index on { role, organizationID }.");

    await mongoose.connection.close();
    console.log("Done.");
}

run().catch(err => {
    console.error("Migration failed:", err);
    mongoose.connection.close();
    process.exit(1);
});
