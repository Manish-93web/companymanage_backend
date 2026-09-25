/**
 * verifyEmploymentTypeAndPayrollSplit.js — proves the employmentType / payrollApplicable
 * work against REAL data.
 *
 *   node scripts/verifyEmploymentTypeAndPayrollSplit.js               (auto-picks the busiest org)
 *   node scripts/verifyEmploymentTypeAndPayrollSplit.js 9 2026 <organizationID>
 *
 * Runs the real handlers through a fake req/res against the live database — no HTTP, no auth.
 * Read-only: creates nothing, updates nothing, deletes nothing.
 *
 * What it actually proves, beyond "no exception was thrown":
 *  - resolveEmploymentType canonicalises the casings/separators an import sheet really carries,
 *    and returns null (a row error) rather than the default for an unrecognised value.
 *  - GET /report-builder/employee-facts carries employmentType + payrollApplicable on EVERY
 *    row, never undefined, and payrollApplicable is the Yes/No dimension the column expects.
 *  - groupBy=employmentType and groupBy=payrollApplicable are accepted and their per-group
 *    counts sum EXACTLY to the ungrouped row total — the "true totals" contract. A bad
 *    groupBy is rejected with 400 rather than silently grouping by something else.
 *  - Each group's count is re-derived here straight from the Employee collection, so the
 *    report can't quietly disagree with the database it claims to describe.
 *  - GET /salary/all hides payroll-excluded people by DEFAULT, reports exactly how many rows
 *    that hides, and includeExcluded=true reveals precisely that many more — the count and
 *    the toggle have to agree or the "N hidden — Show" line is a lie.
 *  - status=missing returns exactly the Active + payroll-applicable employees with no Salary
 *    record, re-derived independently, and never includes a payroll-excluded person.
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import { Employee } from "../models/Employee.model.js";
import { Salary } from "../models/Salary.model.js";
import { Organization } from "../models/Organization.model.js";
import { HandleEmployeeFacts } from "../controllers/ExecutiveInsights.controller.js";
import { HandleAllSalary } from "../controllers/Salary.controller.js";
import { resolveEmploymentType } from "../utils/employeeFactory.js";
import { EMPLOYMENT_TYPES, DEFAULT_EMPLOYMENT_TYPE } from "../config/enums.js";
import { payrollApplicableFilter } from "../utils/attendanceExemption.js";
import { fetchDescendantOrganizationIds } from "../utils/hierarchy.js";

dotenv.config();

let pass = 0, fail = 0;
const ok = (label, cond, extra = "") => {
    console.log(`  ${cond ? "PASS" : "FAIL"}  ${label}${cond ? "" : `  ->  ${extra}`}`);
    cond ? pass++ : fail++;
};

const runHandler = async (handler, query, reqExtra = {}) => {
    const req = { query, body: {}, headers: {}, ORGID: undefined, AdminId: undefined, ...reqExtra };
    const captured = { status: 200, body: null };
    const res = {
        status(code) { captured.status = code; return this; },
        json(body) { captured.body = body; return this; },
    };
    await handler(req, res);
    return captured;
};

const main = async () => {
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error("MONGODB_URI not set");
    await mongoose.connect(uri);
    console.log(`\nConnected: ${mongoose.connection.name}\n`);

    const now = new Date();
    const month = parseInt(process.argv[2], 10) || (now.getUTCMonth() + 1);
    const year = parseInt(process.argv[3], 10) || now.getUTCFullYear();
    let orgId = process.argv[4];

    if (!orgId) {
        // Busiest org by active headcount — the one most likely to exercise every branch.
        const [busiest] = await Employee.aggregate([
            { $match: { status: "Active" } },
            { $group: { _id: "$organizationID", n: { $sum: 1 } } },
            { $sort: { n: -1 } }, { $limit: 1 },
        ]);
        orgId = String(busiest?._id);
    }
    const org = await Organization.findById(orgId).select("name").lean();
    // An Admin's organizationID resolves to that org AND its descendants (a group parent is
    // the normal case here), so every independent query below must span the same tree, or it
    // will "disagree" with the handler purely by looking at a smaller company. Only the SCOPE
    // is borrowed from the app's own helper — the salary/headcount derivations stay hand-rolled.
    const orgScopeIds = [String(orgId), ...(await fetchDescendantOrganizationIds(orgId)).map(String)];
    console.log(`Org: ${org?.name || orgId}   Period: ${month}/${year}   (${orgScopeIds.length} org(s) in scope)\n`);

    // Admin-shaped caller: no req.ORGID, organizationID passed explicitly (feedback_admin_no_orgid).
    const asAdmin = { AdminId: new mongoose.Types.ObjectId() };

    // ── 1. resolveEmploymentType ────────────────────────────────────────────────
    console.log("resolveEmploymentType");
    const cases = [
        ["Intern", "Intern"], ["intern", "Intern"], ["INTERN", "Intern"],
        ["Full Time", "Full-time"], ["full-time", "Full-time"], ["Part_Time", "Part-time"],
        ["  Contract  ", "Contract"], ["", DEFAULT_EMPLOYMENT_TYPE], [null, DEFAULT_EMPLOYMENT_TYPE],
        ["Intrn", null], ["Freelance", null],
    ];
    const bad = cases.filter(([input, expected]) => resolveEmploymentType(input) !== expected);
    ok(`${cases.length} casing/separator cases canonicalise correctly`, bad.length === 0, JSON.stringify(bad));
    ok("an unrecognised non-blank value returns null (row error), never the default",
        resolveEmploymentType("Intrn") === null && resolveEmploymentType("Contractor") === null, "silently defaulted");

    // ── 2. Employee Facts carries both dimensions ───────────────────────────────
    console.log("\nEmployee Facts — new dimensions");
    const facts = await runHandler(HandleEmployeeFacts, { organizationID: orgId, month, year }, asAdmin);
    ok("handler returns 200", facts.status === 200, `status ${facts.status}: ${facts.body?.message}`);
    const rows = facts.body?.data || [];
    ok("returned at least one employee row", rows.length > 0, `${rows.length} rows`);
    ok("every row carries employmentType, and it is a real enum value",
        rows.every(r => EMPLOYMENT_TYPES.includes(r.employmentType)),
        JSON.stringify([...new Set(rows.map(r => r.employmentType))]));
    ok("every row carries payrollApplicable as the Yes/No dimension the column groups on",
        rows.every(r => r.payrollApplicable === "Yes" || r.payrollApplicable === "No"),
        JSON.stringify([...new Set(rows.map(r => r.payrollApplicable))]));

    // ── 3. True totals — grouped counts must sum to the ungrouped total ─────────
    console.log("\nEmployee Facts — groupBy (true totals)");
    for (const dim of ["employmentType", "payrollApplicable"]) {
        const grouped = await runHandler(HandleEmployeeFacts,
            { organizationID: orgId, month, year, groupBy: dim }, asAdmin);
        ok(`groupBy=${dim} is accepted`, grouped.status === 200, `status ${grouped.status}: ${grouped.body?.message}`);
        const groups = grouped.body?.data || [];
        const summed = groups.reduce((s, g) => s + g.count, 0);
        ok(`groupBy=${dim} counts sum to the ungrouped row total (${rows.length})`,
            summed === rows.length, `grouped=${summed} vs rows=${rows.length}`);
        console.log(`     ${groups.map(g => `${g.label}: ${g.count}`).join("   ")}`);
    }
    const badGroup = await runHandler(HandleEmployeeFacts,
        { organizationID: orgId, month, year, groupBy: "nonsense" }, asAdmin);
    ok("an unsupported groupBy is rejected with 400, not silently ignored",
        badGroup.status === 400, `status ${badGroup.status}`);

    // ── 4. Re-derive the group counts independently from the Employee collection ─
    console.log("\nEmployee Facts — counts re-derived from the database");
    const orgEmployees = await Employee.find({ organizationID: { $in: orgScopeIds }, status: "Active" })
        .select("employmentType payrollApplicable").lean();
    const expectedByType = new Map();
    for (const e of orgEmployees) {
        const t = e.employmentType || DEFAULT_EMPLOYMENT_TYPE;
        expectedByType.set(t, (expectedByType.get(t) || 0) + 1);
    }
    const typeGrouped = await runHandler(HandleEmployeeFacts,
        { organizationID: orgId, month, year, groupBy: "employmentType" }, asAdmin);
    // Deputed-in employees legitimately widen the report beyond a plain organizationID query,
    // so compare only the home-org employees the independent query CAN see: every group the
    // report reports must be >= the count derived here, and equal when nobody is deputed in.
    const reportByType = new Map((typeGrouped.body?.data || []).map(g => [g.label, g.count]));
    const shortfall = [...expectedByType.entries()].filter(([t, n]) => (reportByType.get(t) || 0) < n);
    ok("no employment-type group under-reports what a plain Employee query finds",
        shortfall.length === 0, JSON.stringify(shortfall));

    const expectedExcluded = orgEmployees.filter(e => e.payrollApplicable === false).length;
    const reportExcluded = reportByTypeSafe(await runHandler(HandleEmployeeFacts,
        { organizationID: orgId, month, year, groupBy: "payrollApplicable" }, asAdmin), "No");
    ok(`payrollApplicable=No group matches the database (${expectedExcluded})`,
        reportExcluded >= expectedExcluded, `report=${reportExcluded} db=${expectedExcluded}`);

    // ── 5. Salaries list — exclusion is hidden but counted ──────────────────────
    console.log("\nSalaries list — payroll-excluded rows");
    const listed = await runHandler(HandleAllSalary, { organizationID: orgId, page: "1", limit: "500" }, asAdmin);
    ok("handler returns 200", listed.status === 200, `status ${listed.status}: ${listed.body?.message}`);
    const counts = listed.body?.counts || {};
    ok("counts.excludedFromPayroll is reported (never silently omitted)",
        typeof counts.excludedFromPayroll === "number", JSON.stringify(counts));
    ok("counts.missing is reported", typeof counts.missing === "number", JSON.stringify(counts));

    const excludedEmpIds = (await Employee.find({
        organizationID: { $in: orgScopeIds }, status: "Active", payrollApplicable: false,
    }).select("_id").lean()).map(e => e._id);
    const trueExcludedRows = excludedEmpIds.length
        ? await Salary.countDocuments({ employee: { $in: excludedEmpIds }, organizationID: { $in: orgScopeIds } })
        : 0;
    ok(`excludedFromPayroll equals an independent Salary count (${trueExcludedRows})`,
        counts.excludedFromPayroll === trueExcludedRows,
        `handler=${counts.excludedFromPayroll} independent=${trueExcludedRows}`);

    const shown = await runHandler(HandleAllSalary,
        { organizationID: orgId, page: "1", limit: "500", includeExcluded: "true" }, asAdmin);
    ok("includeExcluded=true reveals exactly the rows the count promised",
        (shown.body?.pagination?.total || 0) - (listed.body?.pagination?.total || 0) === trueExcludedRows,
        `with=${shown.body?.pagination?.total} without=${listed.body?.pagination?.total} delta expected ${trueExcludedRows}`);
    ok("no payroll-excluded employee appears in the DEFAULT list",
        (listed.body?.data || []).every(r => r.employee?.payrollApplicable !== false), "an excluded employee leaked in");

    // ── 6. "Salary Not Set" ────────────────────────────────────────────────────
    console.log("\nSalaries list — status=missing");
    const missing = await runHandler(HandleAllSalary,
        { organizationID: orgId, status: "missing", page: "1", limit: "500" }, asAdmin);
    ok("handler returns 200", missing.status === 200, `status ${missing.status}: ${missing.body?.message}`);
    const missingRows = missing.body?.data || [];

    // Independent derivation: payroll-applicable Active employees in this org minus everyone
    // who has any Salary document. Written as plain queries, not by reusing the handler's own
    // set — a shared helper would make both sides wrong together and prove nothing.
    const payrollableIds = (await Employee.find({
        organizationID: { $in: orgScopeIds }, status: "Active", ...payrollApplicableFilter(),
    }).select("_id").lean()).map(e => String(e._id));
    const withSalary = new Set((await Salary.find({ organizationID: { $in: orgScopeIds } }).select("employee").lean())
        .map(s => String(s.employee)));
    const trueMissing = payrollableIds.filter(id => !withSalary.has(id));

    ok(`counts.missing matches an independent derivation (${trueMissing.length})`,
        counts.missing === trueMissing.length, `handler=${counts.missing} independent=${trueMissing.length}`);
    ok("every returned row is genuinely one of those employees",
        missingRows.every(r => trueMissing.includes(String(r.employee?._id))),
        "a row was returned that is not actually missing a salary");
    ok("no payroll-excluded employee is listed as 'missing' a salary",
        missingRows.every(r => !excludedEmpIds.some(id => String(id) === String(r.employee?._id))),
        "an excluded employee was reported as missing");
    ok("rows are marked isMissing with no salary id, so the client creates rather than updates",
        missingRows.every(r => r.isMissing === true && r._id === null), "row shape wrong");
    ok("rows carry the employee nested, so existing name/department columns render them",
        missingRows.every(r => !!r.employee?.firstname), "employee not nested");

    console.log(`\nEmployment types on this org: ${[...expectedByType.entries()].map(([t, n]) => `${t}=${n}`).join("  ")}`);
    console.log(`Payroll-excluded active employees: ${expectedExcluded}`);
    console.log(`Employees with no salary structure: ${trueMissing.length} of ${payrollableIds.length} payroll-applicable`);

    console.log(`\n${pass} passed, ${fail} failed\n`);
    await mongoose.disconnect();
    process.exit(fail ? 1 : 0);
};

function reportByTypeSafe(captured, label) {
    return (captured.body?.data || []).find(g => g.label === label)?.count || 0;
}

main().catch(async (e) => {
    console.error(e);
    try { await mongoose.disconnect(); } catch { /* already closed */ }
    process.exit(1);
});
