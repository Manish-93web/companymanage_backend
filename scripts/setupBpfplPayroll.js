/**
 * setupBpfplPayroll.js — creates StatutoryConfig + 6 Salary Sets for BiggPocket Fintech Pvt Ltd
 * (BPFPL), decoded from "BPFPL_Salary Register_June 2026.xlsx" actual numbers:
 *
 *   PF  = min(12% × (Basic + Special Allowance), 1800)   — wage ceiling ₹15,000
 *         verified: Keshav Sharma PF=1733 = round(12% × (14250+190)); everyone else capped at 1800
 *   ESI = ceil(0.75% × Gross) when Gross ≤ ₹21,000, else 0
 *         verified: Kailash Ram 153 = 0.75%×20400 (exact); Joginder 125 = ceil(0.75%×16578)
 *   PT/LWF: no PT column in the register at all → left OFF (likely Delhi; confirm location with client)
 *   HRA = exactly 50% of Basic in every row → Formula component
 *
 *   node scripts/setupBpfplPayroll.js            # DRY RUN
 *   node scripts/setupBpfplPayroll.js --apply     # actually create StatutoryConfig + SalarySets
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import { Organization } from "../models/Organization.model.js";
import { StatutoryConfig } from "../models/StatutoryConfig.model.js";
import { SalarySet } from "../models/SalarySet.model.js";

dotenv.config();
const APPLY = process.argv.includes("--apply");

const salarySetsToCreate = [
    {
        name: "Basic Pay", type: "Earning", calcType: "Flat", category: "Basic",
        taxability: "Taxable",
        includeInPFBase: true, includeInESIBase: true, includeInGratuityBase: true, includeInBonusBase: true,
        description: "Per-employee base pay (manually assigned per employee).",
    },
    {
        name: "HRA", type: "Earning", calcType: "Formula", category: "Allowance",
        taxability: "PartiallyTaxable", taxSection: "10(13A)",
        includeInPFBase: false, includeInESIBase: true, includeInGratuityBase: false, includeInBonusBase: false,
        formulaConfig: { percentage: 50 }, // baseComponents=[Basic Pay] wired after Basic Pay is created (needs its _id)
        description: "50% of Basic Pay — confirmed exact ratio across the whole June register.",
    },
    {
        name: "Special Allowance", type: "Earning", calcType: "Flat", category: "Allowance",
        taxability: "Taxable",
        includeInPFBase: true, includeInESIBase: true, includeInGratuityBase: false, includeInBonusBase: true,
        description: "PF wage base = Basic + Special Allowance (verified from Keshav Sharma's uncapped PF figure).",
    },
    {
        name: "Incentive", type: "Earning", calcType: "Flat", category: "Bonus",
        taxability: "Taxable",
        includeInPFBase: false, includeInESIBase: true, includeInGratuityBase: false, includeInBonusBase: false,
    },
    {
        name: "Children Education Allowance", type: "Earning", calcType: "Flat", category: "Allowance",
        taxability: "Taxable",
        includeInPFBase: false, includeInESIBase: true, includeInGratuityBase: false, includeInBonusBase: false,
    },
    {
        name: "Children Hostel Allowance", type: "Earning", calcType: "Flat", category: "Allowance",
        taxability: "Taxable",
        includeInPFBase: false, includeInESIBase: true, includeInGratuityBase: false, includeInBonusBase: false,
    },
];

const statutoryConfigDoc = {
    pfEnabled: true,
    pfEmployeePercent: 12,
    pfEmployerPercent: 12,
    pfEPSPercent: 8.33,
    pfEPSWageCeiling: 15000,
    pfWageCeiling: 15000,
    pfApplyOnComponents: ["Basic", "Special Allowance"], // legacy keyword fallback; includeInPFBase flags are primary
    esiEnabled: true,
    esiEmployeePercent: 0.75,
    esiEmployerPercent: 3.25,
    esiWageCeiling: 21000,
    ptEnabled: false,   // no PT column in the register — confirm work location with client before enabling
    lwfEnabled: false,  // same — confirm state before enabling
    tdsEnabled: true,
    taxRegime: "New",
    tdsProjectionMethod: "YTD",
};

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log(`DB: ${mongoose.connection.name}   mode: ${APPLY ? "APPLY" : "DRY RUN"}\n`);

    const org = await Organization.findOne({ name: { $regex: /bigg ?pocket|bpfpl/i } }).select("name").lean();
    console.log(`Organization: ${org.name} [${org._id}]\n`);

    // ---- StatutoryConfig ----
    const existingStat = await StatutoryConfig.findOne({ organizationID: org._id });
    if (existingStat) {
        console.log(`⚠️  StatutoryConfig already exists [${existingStat._id}] — this script will not overwrite it.`);
    } else {
        console.log("StatutoryConfig to create:\n", JSON.stringify(statutoryConfigDoc, null, 2));
    }

    // ---- SalarySets ----
    const existingSets = await SalarySet.find({ organizationID: org._id });
    const existingByName = new Map(existingSets.map(s => [s.name.toLowerCase(), s]));
    const toCreate = salarySetsToCreate.filter(s => !existingByName.has(s.name.toLowerCase()));

    // Existing docs whose flags/category don't match the decoded formula need a PATCH, not a skip
    // (e.g. "Basic Pay" was created via the UI before includeInPFBase/ESIBase were checked+saved).
    const toPatch = [];
    for (const spec of salarySetsToCreate) {
        const existing = existingByName.get(spec.name.toLowerCase());
        if (!existing) continue;
        const mismatched = ["category", "includeInPFBase", "includeInESIBase", "includeInGratuityBase", "includeInBonusBase"]
            .filter(k => existing[k] !== spec[k]);
        if (mismatched.length) toPatch.push({ existing, spec, mismatched });
    }

    console.log(`\nSalarySets to create: ${toCreate.map(s => s.name).join(", ") || "(none)"}`);
    if (toPatch.length) {
        console.log(`SalarySets to PATCH (already exist, but fields differ from the decoded formula):`);
        toPatch.forEach(({ existing, spec, mismatched }) => {
            console.log(`   "${existing.name}" [${existing._id}]:`);
            mismatched.forEach(k => console.log(`      ${k}: ${JSON.stringify(existing[k])} -> ${JSON.stringify(spec[k])}`));
        });
    }

    if (!APPLY) {
        console.log("\nDry run only — re-run with --apply to create these.");
        await mongoose.connection.close();
        process.exit(0);
    }

    if (!existingStat) {
        const created = await StatutoryConfig.create({ organizationID: org._id, ...statutoryConfigDoc });
        console.log(`\n✅ Created StatutoryConfig [${created._id}]`);
    }

    for (const { existing, spec, mismatched } of toPatch) {
        const update = {};
        mismatched.forEach(k => { update[k] = spec[k]; });
        await SalarySet.updateOne({ _id: existing._id }, { $set: update });
        console.log(`✅ Patched "${existing.name}" [${existing._id}]: ${mismatched.join(", ")}`);
    }

    const createdSets = {};
    for (const s of toCreate) {
        if (s.name === "HRA") continue; // create after Basic Pay so we can wire baseComponents
        const doc = await SalarySet.create({ organizationID: org._id, isActive: true, ...s });
        createdSets[s.name] = doc;
        console.log(`✅ Created SalarySet "${doc.name}" [${doc._id}]`);
    }

    const hraDef = toCreate.find(s => s.name === "HRA");
    if (hraDef) {
        const basicDoc = createdSets["Basic Pay"] || await SalarySet.findOne({ organizationID: org._id, name: "Basic Pay" });
        if (!basicDoc) {
            console.log("⚠️  Could not find/create 'Basic Pay' to wire HRA's baseComponents — creating HRA without it.");
        }
        const hraDoc = await SalarySet.create({
            organizationID: org._id, isActive: true, ...hraDef,
            baseComponents: basicDoc ? [basicDoc._id] : [],
        });
        console.log(`✅ Created SalarySet "HRA" [${hraDoc._id}]${basicDoc ? ` (50% of Basic Pay [${basicDoc._id}])` : ""}`);
    }

    await mongoose.connection.close();
    process.exit(0);
};

run().catch(e => { console.error("FATAL:", e?.message || e); process.exit(1); });
