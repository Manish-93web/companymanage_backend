/**
 * uploadBpfplSalaries.js — imports June 2026 base salary structure for BiggPocket Fintech Pvt
 * Ltd (BPFPL) from "BPFPL_Salary Register_June 2026 (1).xlsx" into the `Salary` model.
 *
 * This is the INPUT layer the SalaryCalculation engine reads from (SalaryCalculation.controller
 * does `Salary.findOne({employee...})` to get an employee's base structure before computing PF/
 * ESI/TDS/attendance-based LOP) — NOT the final payslip. Mirrors HandleBulkImportSalaries
 * (controllers/Admin.controller.js) exactly: same SalarySet-name column matching, same
 * calculateSalaryStructure({treatAllAsAbsolute:true}) call, same {employee,organizationID} upsert.
 *
 * Columns imported: Basic Pay, Special Allowance, Incentive, Children Education Allowance,
 * Children Hostel Allowance (all Flat). HRA is deliberately NOT a column — it's a Formula
 * component (50% of Basic Pay) and calculateSalaryStructure always recomputes Formula types from
 * their formula regardless of input, auto-added by the controller's own formulaSets loop.
 * PF/ESI/Income Tax are NOT columns either — no matching SalarySet exists for them by design;
 * StatutoryConfig (already set) computes those live when SalaryCalculation runs.
 *
 *   node scripts/uploadBpfplSalaries.js            # DRY RUN
 *   node scripts/uploadBpfplSalaries.js --apply     # writes into Salary via bulkWrite
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import XLSX from "xlsx";
import { Organization } from "../models/Organization.model.js";
import { Employee } from "../models/Employee.model.js";
import { SalarySet } from "../models/SalarySet.model.js";
import { Salary } from "../models/Salary.model.js";
import { calculateSalaryStructure } from "../utils/salaryEngine.js";

dotenv.config();
const APPLY = process.argv.includes("--apply");
const SRC_PATH = String.raw`C:\Users\DELL\Downloads\BPFPL_Salary Register_June 2026 (1).xlsx`;
const MONTH = 6, YEAR = 2026;

// Excel column name -> SalarySet name (must match exactly what's already created for BPFPL)
const COLUMN_TO_SET = {
    "BASIC": "Basic Pay",
    "SPECIAL ALLOWANCE": "Special Allowance",
    "INCENTIVE": "Incentive",
    "CHILDREN EDUCATION ALLOWANCE": "Children Education Allowance",
    "CHILDREN HOSTEL ALLOWANCE": "Children Hostel Allowance",
};

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log(`DB: ${mongoose.connection.name}   mode: ${APPLY ? "APPLY" : "DRY RUN"}\n`);

    const org = await Organization.findOne({ name: { $regex: /bigg ?pocket|bpfpl/i } }).select("name").lean();
    console.log(`Organization: ${org.name} [${org._id}]`);

    const orgSalarySets = await SalarySet.find({ organizationID: org._id, isActive: true });
    const setByName = new Map(orgSalarySets.map(s => [s.name, s]));
    const missing = Object.values(COLUMN_TO_SET).filter(n => !setByName.has(n));
    if (missing.length) {
        console.error(`Missing SalarySets: ${missing.join(", ")} — create them first.`);
        await mongoose.connection.close();
        process.exit(1);
    }
    console.log(`SalarySets found: ${[...setByName.keys()].join(", ")}\n`);

    const employees = await Employee.find({ organizationID: org._id }).select("empCode").lean();
    const empByCode = new Map(employees.map(e => [e.empCode.toLowerCase(), e]));

    const wb = XLSX.readFile(SRC_PATH, { cellDates: true });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: "" });

    const headerRow = rows[2].map(h => String(h || "").trim().toUpperCase());
    const colIdx = {};
    for (const [excelCol, setName] of Object.entries(COLUMN_TO_SET)) {
        const idx = headerRow.indexOf(excelCol);
        if (idx === -1) { console.error(`Column "${excelCol}" not found in header row.`); process.exit(1); }
        colIdx[setName] = idx;
    }
    const empCodeCol = headerRow.indexOf("EMPLOYEE NO");

    const bulkOps = [];
    const unmatched = [];
    const formulaSets = orgSalarySets.filter(ss => ss.calcType === "Formula");

    for (let r = 3; r < rows.length; r++) {
        const row = rows[r];
        const codeRaw = row[empCodeCol];
        if (!codeRaw || !String(codeRaw).trim().startsWith("BPFT")) continue;
        const code = String(codeRaw).trim().toLowerCase();
        const emp = empByCode.get(code);
        if (!emp) { unmatched.push(codeRaw); continue; }

        const salarySets = [];
        for (const setName of Object.values(COLUMN_TO_SET)) {
            const amount = parseFloat(row[colIdx[setName]]);
            if (!isNaN(amount)) {
                const ssDoc = setByName.get(setName);
                salarySets.push({ set: ssDoc._id, value: amount, amount, _type: ssDoc.type });
            }
        }
        if (salarySets.length === 0) continue;

        // Same as controller: ensure every Formula set is present so calculateSalaryStructure
        // evaluates it (value is irrelevant for Formula types — always recomputed from formula).
        const inputSetsForEngine = [...salarySets];
        for (const fSet of formulaSets) {
            if (!inputSetsForEngine.some(s => s.set.toString() === fSet._id.toString())) {
                inputSetsForEngine.push({ set: fSet._id, value: 0 });
            }
        }

        const { basicpay, bonuses, deductions, netpay, usedSets } = calculateSalaryStructure(
            inputSetsForEngine, orgSalarySets, { treatAllAsAbsolute: true }
        );

        bulkOps.push({
            updateOne: {
                filter: { employee: emp._id, organizationID: org._id, month: MONTH, year: YEAR },
                update: {
                    $set: {
                        basicpay, bonuses, deductions, netpay,
                        currency: "INR", status: "Paid",
                        salarySets: usedSets,
                        organizationID: org._id, month: MONTH, year: YEAR,
                    },
                },
                upsert: true,
            },
        });
    }

    if (unmatched.length) console.log(`⚠️ Unmatched empCodes: ${unmatched.join(", ")}`);
    console.log(`Records to write: ${bulkOps.length}`);
    if (bulkOps.length) {
        const sample = bulkOps[0].updateOne.update.$set;
        console.log(`Sample record: basicpay=${sample.basicpay}, bonuses(HRA)=${sample.bonuses}, deductions=${sample.deductions}, netpay=${sample.netpay}`);
    }

    if (!APPLY) {
        console.log("\nDry run only — re-run with --apply to write these records.");
        await mongoose.connection.close();
        process.exit(0);
    }

    const result = await Salary.bulkWrite(bulkOps);
    console.log(`\n✅ Done. Upserted: ${result.upsertedCount}, Modified: ${result.modifiedCount}, Matched: ${result.matchedCount}.`);

    await mongoose.connection.close();
    process.exit(0);
};

run().catch(e => { console.error("FATAL:", e?.message || e); process.exit(1); });
