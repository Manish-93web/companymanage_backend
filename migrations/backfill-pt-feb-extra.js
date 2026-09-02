/**
 * Backfill PT February special (febExtra) + PT annual cap on existing StatutoryConfig docs.
 *
 * Phase-1 statutory work (2026-07) added:
 *   - `febExtra` on PT slab rows (e.g. Maharashtra top slab ₹200 → ₹300 in February), and
 *   - `ptAnnualCap` (default ₹2,500) at the config level.
 * New/re-seeded configs pick these up automatically (getDefaultPTSlabs / schema default), but
 * configs SAVED BEFORE the change keep their old persisted ptSlabs (no febExtra) and would
 * still deduct ₹200 in February (₹2,400/yr instead of ₹2,500). This one-time, idempotent
 * migration copies the missing febExtra from the built-in table onto any matching persisted
 * slab, and backfills ptAnnualCap where absent. Customised slabs are left untouched (only
 * rows whose from/to/monthlyPT match the state default are updated).
 *
 * Database-per-tenant: the connected DB IS the tenant DB, so run once per tenant by pointing
 * MONGO_URI / MONGODB_URI at each tenant database.
 *
 * Modes:
 *   node migrations/backfill-pt-feb-extra.js            # dry-run (default, no changes)
 *   node migrations/backfill-pt-feb-extra.js --fix      # apply changes
 *
 * Exit codes: 0 = success, 1 = unexpected error
 */

import "dotenv/config";
import mongoose from "mongoose";
import { StatutoryConfig } from "../models/StatutoryConfig.model.js";

const FIX = process.argv.includes("--fix");

const slabKey = (s) => `${s.from}|${s.to ?? "null"}|${s.monthlyPT}`;

async function run() {
    const uri = process.env.MONGO_URI || process.env.MONGODB_URI;
    if (!uri) { console.error("✖ Set MONGO_URI or MONGODB_URI first."); process.exit(1); }
    await mongoose.connect(uri);
    console.log(`Connected to ${mongoose.connection.name} — ${FIX ? "APPLYING changes" : "DRY-RUN (no writes)"}\n`);

    const configs = await StatutoryConfig.find({ ptState: { $ne: "None" }, "ptSlabs.0": { $exists: true } });
    let touched = 0;

    for (const cfg of configs) {
        const defaults = StatutoryConfig.getDefaultPTSlabs(cfg.ptState) || [];
        // Map default febExtra by slab identity (from/to/monthlyPT).
        const febByKey = new Map(defaults.filter(d => d.febExtra > 0).map(d => [slabKey(d), d.febExtra]));

        const changes = [];
        cfg.ptSlabs.forEach((s, i) => {
            const wanted = febByKey.get(slabKey(s));
            if (wanted && !(s.febExtra > 0)) { s.febExtra = wanted; changes.push(`slab[${i}] ₹${s.monthlyPT} → +₹${wanted} Feb`); }
        });
        if (cfg.ptAnnualCap == null) { cfg.ptAnnualCap = 2500; changes.push("ptAnnualCap → ₹2,500"); }

        if (changes.length) {
            touched++;
            console.log(`• org ${cfg.organizationID} (${cfg.ptState}): ${changes.join("; ")}`);
            if (FIX) { cfg.markModified("ptSlabs"); await cfg.save(); }
        }
    }

    console.log(`\n${FIX ? "Updated" : "Would update"} ${touched} config(s). ${touched && !FIX ? "Re-run with --fix to apply." : ""}`);
    await mongoose.connection.close();
}

run().catch(async (err) => {
    console.error("✖ Migration failed:", err);
    try { await mongoose.connection.close(); } catch { /* ignore */ }
    process.exit(1);
});
