/**
 * _pfCalcExport.js — one-off: dump the PF calculation breakdown for named employees to Excel.
 *   node scripts/_pfCalcExport.js "Deepak Kumar" "Abhay Sharma"
 * Read-only. Uses each employee's most recent SalaryCalculation record (already computed by
 * the real engine) plus the org's StatutoryConfig to show the formula that produced it.
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import XLSX from "xlsx";
import { Employee } from "../models/Employee.model.js";
import { SalaryCalculation } from "../models/SalaryCalculation.model.js";
import { StatutoryConfig } from "../models/StatutoryConfig.model.js";
import { Organization } from "../models/Organization.model.js";

dotenv.config();

const names = process.argv.slice(2);
if (names.length === 0) names.push("Deepak Kumar", "Abhay Sharma");

const fmtINR = (n) => `Rs ${Number(n ?? 0).toLocaleString("en-IN")}`;

// StatutoryConfig with parent-org fallback (walks parentOrganization, nearest-first) —
// mirrors resolveStatutoryConfig in utils/tdsReconciliation.js.
async function resolveStatutoryConfig(orgID) {
    let config = await StatutoryConfig.findOne({ organizationID: orgID }).lean();
    if (config) return config;
    let currentId = orgID;
    const visited = new Set([String(currentId)]);
    while (true) {
        const org = await Organization.findById(currentId).select("parentOrganization").lean();
        if (!org?.parentOrganization) break;
        const parentId = String(org.parentOrganization);
        if (visited.has(parentId)) break;
        visited.add(parentId);
        config = await StatutoryConfig.findOne({ organizationID: parentId }).lean();
        if (config) return config;
        currentId = parentId;
    }
    return null;
}

async function main() {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI;
    if (!uri) throw new Error("No Mongo URI in .env");
    await mongoose.connect(uri);
    console.log(`Connected: ${mongoose.connection.name}`);

    const rows = [];

    for (const fullName of names) {
        const [firstname, ...rest] = fullName.trim().split(/\s+/);
        const lastname = rest.join(" ");
        const emp = await Employee.findOne({
            firstname: new RegExp(`^${firstname}$`, "i"),
            ...(lastname ? { lastname: new RegExp(`^${lastname}$`, "i") } : {}),
        }).populate("organizationID", "name").lean();

        if (!emp) {
            console.log(`NOT FOUND: ${fullName}`);
            rows.push({ Employee: fullName, Note: "Employee not found" });
            continue;
        }

        const calc = await SalaryCalculation.findOne({ employee: emp._id })
            .sort({ year: -1, month: -1 })
            .lean();

        if (!calc) {
            console.log(`NO SALARY CALC: ${fullName}`);
            rows.push({ Employee: fullName, Note: "No SalaryCalculation record found" });
            continue;
        }

        const config = await resolveStatutoryConfig(calc.organizationID);
        const org = await Organization.findById(calc.organizationID).select("name").lean();

        const pfComponents = (calc.salarySetsBreakdown || []).filter(
            (item) => item.set && item.type === "Earning"
        );

        const wageCeiling = config?.pfWageCeiling ?? 15000;
        const basis = emp.pfContributionBasis || "Default";
        const restrict = basis === "Actual" ? false
            : (basis === "Ceiling" || basis === "Flat") ? true
            : (config?.pfRestrictToCeiling !== false);
        const flat = basis === "Flat" ? true
            : (basis === "Ceiling" || basis === "Actual") ? false
            : !!config?.pfFlatAtCeiling;

        // Reconstruct which components fed the PF base — SalarySet.includeInPFBase is the
        // authority but salarySetsBreakdown doesn't carry that flag, so infer the base from
        // amounts that sum to statutory.pfBase-equivalent isn't stored either; show the
        // components that are commonly PF-applicable (Basic Pay + whatever the config lists)
        // alongside the persisted statutory numbers, which are the real authority.
        const pfEmployee = calc.statutory?.pfEmployee ?? 0;
        const pfEmployer = calc.statutory?.pfEmployer ?? 0;
        const pfEmployerEPS = calc.statutory?.pfEmployerEPS ?? 0;
        const pfEmployerEPF = calc.statutory?.pfEmployerEPF ?? 0;
        const impliedBase = Math.round((pfEmployee / (config?.pfEmployeePercent ?? 12)) * 100);

        const formula = flat
            ? `Flat: 12% of ceiling (Rs ${wageCeiling}), regardless of actual PF wages`
            : restrict
                ? `12% of min(PF wages, Rs ${wageCeiling})`
                : `12% of full PF wages (no cap)`;

        rows.push({
            Employee: `${emp.firstname} ${emp.lastname || ""}`.trim(),
            Organization: org?.name || "",
            Period: `${calc.month}/${calc.year}`,
            "Basic Pay": pfComponents.find(c => /basic/i.test(c.name))?.amount ?? "",
            "Special Allowance": pfComponents.find(c => /special allowance/i.test(c.name))?.amount ?? "",
            "PF Wage Base (implied)": impliedBase,
            "Wage Ceiling": wageCeiling,
            "Contribution Basis": basis,
            Formula: formula,
            "Employee PF (12%)": pfEmployee,
            "Employer PF (12%)": pfEmployer,
            "  - EPS (8.33%, Acc 10)": pfEmployerEPS,
            "  - EPF (Acc 1)": pfEmployerEPF,
            "Total PF (Employee+Employer)": pfEmployee + pfEmployer,
        });

        console.log(`${fullName}: base~=Rs${impliedBase}, ceiling=Rs${wageCeiling}, basis=${basis}, employeePF=Rs${pfEmployee}`);
    }

    const ws = XLSX.utils.json_to_sheet(rows);
    ws["!cols"] = Object.keys(rows[0] || {}).map(k => ({ wch: Math.max(14, k.length + 2) }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "PF Calculation");
    const outPath = process.argv[process.argv.length - 1].endsWith(".xlsx")
        ? process.argv[process.argv.length - 1]
        : "PF_Calculation_Export.xlsx";
    XLSX.writeFile(wb, outPath);
    console.log(`Written: ${outPath}`);

    await mongoose.disconnect();
}

main().catch((err) => { console.error(err); process.exit(1); });
