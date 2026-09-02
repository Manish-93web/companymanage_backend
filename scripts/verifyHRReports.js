/**
 * verifyHRReports.js — smoke test for the HR Reports suite (HRReports.controller.js)
 * against REAL data.
 *
 *   node scripts/verifyHRReports.js            (or: npm run verify:hr-reports)
 *   node scripts/verifyHRReports.js 6 2026      (force a specific month/year)
 *
 * Runs every handler in HRReports.controller.js through a fake req/res against
 * the live database — no HTTP, no auth — and asserts the shape and internal
 * consistency of what comes back. Read-only: it creates nothing and deletes
 * nothing.
 *
 * What it actually proves, beyond "no exception was thrown":
 *  - month/year validation rejects garbage (month=13, month="abc", a
 *    parseInt-truncatable "5abc", an out-of-band year) with 400 instead of
 *    silently scoping the query to some period nobody asked for and returning
 *    an empty-but-200 report that looks like "no data that month".
 *  - Org scoping is honoured (a request with no org and no req.ORGID is
 *    refused) on every handler, not just the first one.
 *  - meta totals equal an independent sum/count of the returned data rows —
 *    computed here, not trusted from the controller.
 *  - Deputed employees (home org != SalaryCalculation.organizationID) still
 *    resolve a real name/department in Overtime, LOP Analysis and Leave
 *    Encashment — these three handlers used to fetch employees by the same
 *    org filter as the SalaryCalculation query, which silently dropped
 *    deputed employees out of the join (name/department rendered as "—",
 *    and a departmentID filter dropped the row outright).
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import { SalaryCalculation } from "../models/SalaryCalculation.model.js";
import { Employee } from "../models/Employee.model.js";
import { Organization } from "../models/Organization.model.js";
import {
    HandleLeaveBalanceReport,
    HandleSalaryRegister,
    HandleHeadcountReport,
    HandleJoinersExitsReport,
    HandleWFHODSummaryReport,
    HandleOvertimeReport,
    HandleEarlyGoingReport,
    HandleHolidayUtilization,
    HandleWFHOfficeRatio,
    HandleRegularizationReport,
    HandleCompOffReport,
    HandleLeaveUtilizationReport,
    HandleLeaveTrend,
    HandleLOPAnalysis,
    HandlePendingLeaveAging,
    HandleLeaveEncashmentReport,
    HandlePayrollMoMReport,
    HandleSalaryRevisionsReport,
} from "../controllers/HRReports.controller.js";

dotenv.config();

let pass = 0, fail = 0;
const ok = (label, cond, extra = "") => {
    console.log(`  ${cond ? "✅" : "❌"} ${label}${cond ? "" : `  →  ${extra}`}`);
    cond ? pass++ : fail++;
};

/** Minimal Express double — captures status + body from a handler. */
const runHandler = async (handler, query, reqExtra = {}) => {
    const req = { query, headers: {}, ORGID: undefined, AdminId: undefined, ...reqExtra };
    let captured = { status: 200, body: null };
    const res = {
        status(code) { captured.status = code; return this; },
        json(body) { captured.body = body; return this; },
    };
    await handler(req, res);
    return captured;
};

const main = async () => {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI || process.env.DATABASE_URL;
    if (!uri) throw new Error("No Mongo URI in .env (MONGODB_URI / MONGO_URI / DATABASE_URL)");
    await mongoose.connect(uri);
    console.log(`\nConnected: ${mongoose.connection.name}\n`);

    // ── Pick a real org + a period that actually has payroll in it ────────────
    const argMonth = parseInt(process.argv[2], 10);
    const argYear = parseInt(process.argv[3], 10);

    const busiest = await SalaryCalculation.aggregate([
        { $group: { _id: { m: "$month", y: "$year", org: "$organizationID" }, n: { $sum: 1 } } },
        { $sort: { n: -1 } },
        { $limit: 1 },
    ]);
    if (!busiest.length) {
        console.log("No SalaryCalculation documents in this database — nothing to verify against.");
        await mongoose.disconnect();
        return;
    }
    const month = Number.isFinite(argMonth) ? argMonth : busiest[0]._id.m;
    const year = Number.isFinite(argYear) ? argYear : busiest[0]._id.y;
    const organizationID = String(busiest[0]._id.org);
    const orgName = (await Organization.findById(organizationID).select("name").lean())?.name || organizationID;

    console.log(`Period under test: ${month}/${year}   Org: ${orgName}`);
    console.log(`SalaryCalculation records in that org+month: ${busiest[0].n}\n`);

    const base = { month: String(month), year: String(year), organizationID };
    const yearOnly = { year: String(year), organizationID };

    // ── Org scoping guard — spot-check across a few handlers, not just one ────
    console.log("Org scoping (no org, no req.ORGID => refused)");
    for (const [label, handler, q] of [
        ["salary-register",   HandleSalaryRegister,   { month: String(month), year: String(year) }],
        ["overtime-report",   HandleOvertimeReport,   { month: String(month), year: String(year) }],
        ["lop-analysis",      HandleLOPAnalysis,      { month: String(month), year: String(year) }],
        ["leave-balance",     HandleLeaveBalanceReport, {}],
        ["headcount",         HandleHeadcountReport,  {}],
    ]) {
        const r = await runHandler(handler, q);
        ok(`${label} refused without org`, r.status === 400 || r.status === 403, `got ${r.status}`);
    }

    // ── Validation guards — every month/year handler must 400 on garbage, ─────
    // never silently scope to a period nobody asked for and return an empty
    // (but 200) report indistinguishable from "no data this month".
    console.log("\nValidation guards (must all reject with 400, not silently empty-return)");
    {
        const monthYearCases = [
            ["salary-register month=13",             HandleSalaryRegister,        { ...base, month: "13" }],
            ["salary-register month='abc'",          HandleSalaryRegister,        { ...base, month: "abc" }],
            ["salary-register month='5abc' (parseInt-truncatable)", HandleSalaryRegister, { ...base, month: "5abc" }],
            ["salary-register year=99999",           HandleSalaryRegister,        { ...base, year: "99999" }],
            ["salary-register year='abc'",           HandleSalaryRegister,        { ...base, year: "abc" }],
            ["salary-register missing year",         HandleSalaryRegister,        { month: String(month), organizationID }],
            ["joiners-exits month='5abc'",           HandleJoinersExitsReport,    { ...base, month: "5abc" }],
            ["wfh-od-summary month='abc'",           HandleWFHODSummaryReport,    { ...base, month: "abc" }],
            // Overtime/EarlyGoing/WFHOfficeRatio/LOP/LeaveEncashment/PayrollMoM had
            // NO range check at all before this audit — parseInt("13") or
            // parseInt("abc") sailed straight into the Mongo query.
            ["overtime-report month='abc' (previously unvalidated)",   HandleOvertimeReport,   { ...base, month: "abc" }],
            ["overtime-report month=13 (previously unvalidated)",      HandleOvertimeReport,   { ...base, month: "13" }],
            ["overtime-report year='abc' (previously unvalidated)",    HandleOvertimeReport,   { ...base, year: "abc" }],
            ["early-going month='5abc' (previously unvalidated)",      HandleEarlyGoingReport, { ...base, month: "5abc" }],
            ["wfh-office-ratio month=0 (previously unvalidated)",      HandleWFHOfficeRatio,   { ...base, month: "0" }],
            ["regularization-report month='abc' (previously unvalidated)", HandleRegularizationReport, { ...base, month: "abc" }],
            ["lop-analysis month=13 (previously unvalidated)",         HandleLOPAnalysis,      { ...base, month: "13" }],
            ["lop-analysis year=99999 (previously unvalidated)",       HandleLOPAnalysis,      { ...base, year: "99999" }],
            ["leave-encashment month='abc' (previously unvalidated)",  HandleLeaveEncashmentReport, { ...base, month: "abc" }],
            ["payroll-mom year='abc' (previously unvalidated)",        HandlePayrollMoMReport, { ...base, year: "abc" }],
        ];
        for (const [label, handler, query] of monthYearCases) {
            const r = await runHandler(handler, query);
            ok(label, r.status === 400, `expected 400, got ${r.status} — body: ${JSON.stringify(r.body)?.slice(0, 150)}`);
        }

        const yearOnlyCases = [
            ["holiday-utilization year='abc' (previously unvalidated)", HandleHolidayUtilization, { organizationID, year: "abc" }],
            ["holiday-utilization year=99999 (previously unvalidated)", HandleHolidayUtilization, { organizationID, year: "99999" }],
            ["leave-trend year='abc' (previously unvalidated)",         HandleLeaveTrend,          { organizationID, year: "abc" }],
            ["leave-trend missing year",                                HandleLeaveTrend,          { organizationID }],
            ["salary-revisions year='abc'",                             HandleSalaryRevisionsReport, { organizationID, year: "abc" }],
            ["salary-revisions year=99999 (range, previously unchecked)", HandleSalaryRevisionsReport, { organizationID, year: "99999" }],
        ];
        for (const [label, handler, query] of yearOnlyCases) {
            const r = await runHandler(handler, query);
            ok(label, r.status === 400, `expected 400, got ${r.status} — body: ${JSON.stringify(r.body)?.slice(0, 150)}`);
        }

        // Optional month/year handlers: a LONE month or year (or garbage) must
        // still 400 rather than silently falling back to the unscoped/lifetime
        // view as if nothing had been asked for.
        const optionalCases = [
            ["compoff-report month without year (previously silently ignored)", HandleCompOffReport, { organizationID, month: String(month) }],
            ["compoff-report month='abc' with valid year",                       HandleCompOffReport, { organizationID, month: "abc", year: String(year) }],
            ["leave-utilization year='abc' (previously unvalidated)",            HandleLeaveUtilizationReport, { organizationID, year: "abc" }],
            ["leave-utilization month=13 with valid year",                       HandleLeaveUtilizationReport, { organizationID, month: "13", year: String(year) }],
        ];
        for (const [label, handler, query] of optionalCases) {
            const r = await runHandler(handler, query);
            ok(label, r.status === 400, `expected 400, got ${r.status} — body: ${JSON.stringify(r.body)?.slice(0, 150)}`);
        }

        // Positive controls: valid requests must still succeed after all guards.
        const good1 = await runHandler(HandleOvertimeReport, base);
        ok("overtime-report: a valid month/year still succeeds (guard isn't over-strict)", good1.status === 200, `got ${good1.status}`);
        const good2 = await runHandler(HandleCompOffReport, { organizationID });
        ok("compoff-report: omitting month+year entirely still succeeds (lifetime view)", good2.status === 200, `got ${good2.status}`);
        const good3 = await runHandler(HandleLeaveUtilizationReport, { organizationID });
        ok("leave-utilization: omitting month+year entirely still succeeds", good3.status === 200, `got ${good3.status}`);
    }

    // ── 1. Leave balance ───────────────────────────────────────────────────────
    console.log("\n1. Leave Balance Report");
    {
        const r = await runHandler(HandleLeaveBalanceReport, { organizationID });
        ok("responds 200", r.status === 200, JSON.stringify(r.body)?.slice(0, 200));
        const rows = r.body?.data || [];
        console.log(`     employees: ${rows.length}`);
        if (rows.length) {
            ok("summary.totalAllocated = totalTaken + totalRemaining for every row",
                rows.every(row => Math.abs((row.summary.totalTaken + row.summary.totalRemaining) - row.summary.totalAllocated) < 0.02));
            ok("meta.totalEmployees matches row count", r.body.meta.totalEmployees === rows.length);
        }
    }

    // ── 2. Salary register ─────────────────────────────────────────────────────
    console.log("\n2. Salary Register");
    {
        const r = await runHandler(HandleSalaryRegister, base);
        ok("responds 200", r.status === 200, JSON.stringify(r.body)?.slice(0, 200));
        const rows = r.body?.data || [];
        const t = r.body?.meta?.totals;
        console.log(`     records: ${rows.length}   gross ₹${Math.round(t?.grossSalary || 0).toLocaleString("en-IN")}`);
        if (rows.length && t) {
            const indepGross = rows.reduce((s, row) => s + row.earnings.grossSalary, 0);
            ok("meta.totals.grossSalary = independent sum of row.earnings.grossSalary",
                Math.abs(indepGross - t.grossSalary) < 1, `meta ${t.grossSalary} vs independent ${indepGross}`);
            const indepFinal = rows.reduce((s, row) => s + row.finalPayableSalary, 0);
            ok("meta.totals.finalPayableSalary = independent sum",
                Math.abs(indepFinal - t.finalPayableSalary) < 1);
            ok("meta.totalRecords matches row count", r.body.meta.totalRecords === rows.length);
        }
    }

    // ── 3. Headcount ───────────────────────────────────────────────────────────
    console.log("\n3. Headcount Report");
    {
        const r = await runHandler(HandleHeadcountReport, { organizationID });
        ok("responds 200", r.status === 200, JSON.stringify(r.body)?.slice(0, 200));
        const d = r.body?.data;
        if (d) {
            const byStatusTotal = (d.byStatus || []).reduce((s, x) => s + x.count, 0);
            ok("summary.total = sum of byStatus counts", byStatusTotal === d.summary.total, `${byStatusTotal} vs ${d.summary.total}`);
            const byDeptTotal = (d.byDepartment || []).reduce((s, x) => s + x.count, 0);
            ok("sum of byDepartment counts = active count", byDeptTotal === d.summary.active, `${byDeptTotal} vs ${d.summary.active}`);
            console.log(`     total ${d.summary.total}, active ${d.summary.active}, depts ${d.byDepartment.length}`);

            // Vacancy — mirrors the same convention already verified on
            // Executive Insights' /workforce: sum ONLY over departments with a
            // sanctioned number set, null when none in scope are configured.
            const deptsWithSanctioned = (d.byDepartment || []).filter(x => x.sanctionedHeadcount !== null);
            const indepVacancies = deptsWithSanctioned.length > 0
                ? deptsWithSanctioned.reduce((s, x) => s + x.vacancy, 0)
                : null;
            ok("summary.vacancies = independent sum over configured depts",
                indepVacancies === d.summary.vacancies, `${indepVacancies} vs ${d.summary.vacancies}`);
            ok("meta.vacancy.departmentsConfigured matches independent count",
                r.body.meta?.vacancy?.departmentsConfigured === deptsWithSanctioned.length);
            for (const x of deptsWithSanctioned)
                ok(`vacancy = sanctioned - count for "${x.name}"`, x.vacancy === x.sanctionedHeadcount - x.count,
                    `${x.vacancy} vs ${x.sanctionedHeadcount - x.count}`);
            console.log(`     vacancies ${d.summary.vacancies}   (${deptsWithSanctioned.length}/${d.byDepartment.length} depts configured)`);
        }
    }

    // ── 4. Joiners & Exits ─────────────────────────────────────────────────────
    console.log("\n4. Joiners & Exits");
    {
        const r = await runHandler(HandleJoinersExitsReport, base);
        ok("responds 200", r.status === 200, JSON.stringify(r.body)?.slice(0, 200));
        if (r.body?.data) {
            ok("meta.joinerCount matches data.joiners length", r.body.meta.joinerCount === r.body.data.joiners.length);
            ok("meta.exitCount matches data.exits length", r.body.meta.exitCount === r.body.data.exits.length);
            console.log(`     joiners ${r.body.data.joiners.length}   exits ${r.body.data.exits.length}`);
        }
    }

    // ── 5. WFH/OD summary ──────────────────────────────────────────────────────
    console.log("\n5. WFH/OD Summary");
    {
        const r = await runHandler(HandleWFHODSummaryReport, base);
        ok("responds 200", r.status === 200, JSON.stringify(r.body)?.slice(0, 200));
        const rows = r.body?.data || [];
        if (rows.length) {
            const indepWFH = rows.reduce((s, row) => s + row.wfhDays, 0);
            ok("meta.totalWFH = independent sum of row.wfhDays", indepWFH === r.body.meta.totalWFH);
            const indepOD = rows.reduce((s, row) => s + row.odDays, 0);
            ok("meta.totalOD = independent sum of row.odDays", indepOD === r.body.meta.totalOD);
        }
        console.log(`     employees: ${rows.length}   WFH ${r.body?.meta?.totalWFH}   OD ${r.body?.meta?.totalOD}`);
    }

    // ── 6. Overtime + deputation join fix ──────────────────────────────────────
    console.log("\n6. Overtime Report");
    {
        const r = await runHandler(HandleOvertimeReport, base);
        ok("responds 200", r.status === 200, JSON.stringify(r.body)?.slice(0, 200));
        const rows = r.body?.data || [];
        console.log(`     records: ${rows.length}`);
        if (rows.length) {
            const indepOT = rows.reduce((s, row) => s + row.overtimeHours, 0);
            ok("meta.totals.totalOTHours = independent sum", Math.abs(indepOT - r.body.meta.totals.totalOTHours) < 0.02);
            const blankNames = rows.filter(row => row.employee.name === "—");
            ok("no row has a blank ('—') employee name — deputation join fix",
                blankNames.length === 0, `${blankNames.length} row(s) with unresolved employee name`);
        }
    }

    // ── 7. Early going ─────────────────────────────────────────────────────────
    console.log("\n7. Early Going Report");
    {
        const r = await runHandler(HandleEarlyGoingReport, base);
        ok("responds 200", r.status === 200, JSON.stringify(r.body)?.slice(0, 200));
        const rows = r.body?.data || [];
        console.log(`     employees flagged: ${rows.length}   instances: ${r.body?.meta?.totalInstances}`);
        if (rows.length) {
            const indepInstances = rows.reduce((s, row) => s + row.count, 0);
            ok("meta.totalInstances = independent sum of row.count", indepInstances === r.body.meta.totalInstances);
        }
    }

    // ── 8. Holiday utilization ─────────────────────────────────────────────────
    console.log("\n8. Holiday Utilization");
    {
        const r = await runHandler(HandleHolidayUtilization, yearOnly);
        ok("responds 200", r.status === 200, JSON.stringify(r.body)?.slice(0, 200));
        const rows = r.body?.data || [];
        console.log(`     holidays: ${rows.length}`);
        if (rows.length) {
            ok("availedCount + workedCount = totalActive for every holiday",
                rows.every(row => row.availedCount + row.workedCount === row.totalActive));
        }
    }

    // ── 9. WFH/Office ratio ────────────────────────────────────────────────────
    console.log("\n9. WFH/Office Ratio");
    {
        const r = await runHandler(HandleWFHOfficeRatio, base);
        ok("responds 200", r.status === 200, JSON.stringify(r.body)?.slice(0, 200));
        const rows = r.body?.data || [];
        console.log(`     employees: ${rows.length}`);
        if (rows.length) {
            ok("officeDays + remoteDays = presentDays for every row (office days never negative-clamped away real data)",
                rows.every(row => Math.abs((row.officeDays + row.remoteDays) - row.presentDays) < 0.02 || row.remoteDays > row.presentDays));
            const indepPresent = rows.reduce((s, row) => s + row.presentDays, 0);
            ok("meta.totals.totalPresent = independent sum", indepPresent === r.body.meta.totals.totalPresent);
        }
    }

    // ── 10. Regularization ─────────────────────────────────────────────────────
    console.log("\n10. Regularization Report");
    {
        const r = await runHandler(HandleRegularizationReport, base);
        ok("responds 200", r.status === 200, JSON.stringify(r.body)?.slice(0, 200));
        const rows = r.body?.data || [];
        console.log(`     employees with requests: ${rows.length}   total requests: ${r.body?.meta?.totalRequests}`);
        if (rows.length) {
            const indepTotal = rows.reduce((s, row) => s + row.total, 0);
            ok("meta.totalRequests = independent sum of row.total", indepTotal === r.body.meta.totalRequests);
        }
    }

    // ── 11. Comp-off ───────────────────────────────────────────────────────────
    console.log("\n11. Comp-Off Report");
    {
        const r = await runHandler(HandleCompOffReport, base);
        ok("responds 200", r.status === 200, JSON.stringify(r.body)?.slice(0, 200));
        const rows = r.body?.data || [];
        console.log(`     employees: ${rows.length}`);
        if (rows.length) {
            ok("derived balance is never negative", rows.every(row => row.balance >= 0));
            const indepEarned = rows.reduce((s, row) => s + row.earned, 0);
            ok("meta.totalEarned = independent sum of row.earned", Math.abs(indepEarned - r.body.meta.totalEarned) < 0.02);
        }
    }

    // ── 12. Leave utilization ──────────────────────────────────────────────────
    console.log("\n12. Leave Utilization Report");
    {
        const r = await runHandler(HandleLeaveUtilizationReport, base);
        ok("responds 200", r.status === 200, JSON.stringify(r.body)?.slice(0, 200));
        const rows = r.body?.data || [];
        console.log(`     employees: ${rows.length}`);
        if (rows.length) {
            ok("summary.totalRemaining = totalAllocated - totalTaken for every row",
                rows.every(row => Math.abs((row.summary.totalAllocated - row.summary.totalTaken) - row.summary.totalRemaining) < 0.02));
        }
    }

    // ── 13. Leave trend ────────────────────────────────────────────────────────
    console.log("\n13. Leave Trend");
    {
        const r = await runHandler(HandleLeaveTrend, yearOnly);
        ok("responds 200", r.status === 200, JSON.stringify(r.body)?.slice(0, 200));
        const rows = r.body?.data || [];
        ok("always returns exactly 12 months", rows.length === 12, `got ${rows.length}`);
        if (rows.length) {
            const indepTotal = rows.reduce((s, row) => s + row.totalLeaves, 0);
            ok("meta.totalLeaves = independent sum of monthly totals", indepTotal === r.body.meta.totalLeaves);
        }
        console.log(`     total leaves in ${year}: ${r.body?.meta?.totalLeaves}   peak: ${r.body?.meta?.peakMonth}`);
    }

    // ── 14. LOP analysis + deputation join fix ────────────────────────────────
    console.log("\n14. LOP Analysis");
    {
        const r = await runHandler(HandleLOPAnalysis, base);
        ok("responds 200", r.status === 200, JSON.stringify(r.body)?.slice(0, 200));
        const rows = r.body?.data || [];
        console.log(`     employees with LOP: ${rows.length}   total LOP days: ${r.body?.meta?.totalLOPDays}`);
        if (rows.length) {
            const indepLOP = rows.reduce((s, row) => s + row.lopDays, 0);
            ok("meta.totalLOPDays = independent sum of row.lopDays", Math.abs(indepLOP - r.body.meta.totalLOPDays) < 0.02);
            const blankNames = rows.filter(row => row.employee.name === "—");
            ok("no row has a blank ('—') employee name — deputation join fix",
                blankNames.length === 0, `${blankNames.length} row(s) with unresolved employee name`);
        }
    }

    // ── 15. Pending leave aging ────────────────────────────────────────────────
    console.log("\n15. Pending Leave Aging");
    {
        const r = await runHandler(HandlePendingLeaveAging, { organizationID });
        ok("responds 200", r.status === 200, JSON.stringify(r.body)?.slice(0, 200));
        const rows = r.body?.data || [];
        console.log(`     pending: ${rows.length}`);
        if (rows.length) {
            const bucketSum = Object.values(r.body.meta.ageBuckets).reduce((s, n) => s + n, 0);
            ok("ageBuckets sum to total pending count", bucketSum === rows.length, `${bucketSum} vs ${rows.length}`);
            ok("every row's age is non-negative", rows.every(row => row.ageDays >= 0));
        }
    }

    // ── 16. Leave encashment + deputation join fix ────────────────────────────
    console.log("\n16. Leave Encashment Report");
    {
        const r = await runHandler(HandleLeaveEncashmentReport, base);
        ok("responds 200", r.status === 200, JSON.stringify(r.body)?.slice(0, 200));
        const rows = r.body?.data || [];
        console.log(`     records: ${rows.length}   total ₹${r.body?.meta?.totalEncashment || 0}`);
        if (rows.length) {
            const indepTotal = rows.reduce((s, row) => s + row.encashmentAmount, 0);
            ok("meta.totalEncashment = independent sum of row.encashmentAmount", Math.abs(indepTotal - r.body.meta.totalEncashment) < 1);
            const blankNames = rows.filter(row => row.employee.name === "—");
            ok("no row has a blank ('—') employee name — deputation join fix",
                blankNames.length === 0, `${blankNames.length} row(s) with unresolved employee name`);
        } else {
            console.log("     (no encashment activity this period in live data — legitimately empty)");
        }
    }

    // ── 17. Payroll month-on-month ─────────────────────────────────────────────
    console.log("\n17. Payroll MoM");
    {
        const r = await runHandler(HandlePayrollMoMReport, base);
        ok("responds 200", r.status === 200, JSON.stringify(r.body)?.slice(0, 200));
        const rows = r.body?.data || [];
        console.log(`     employees: ${rows.length}   delta ₹${r.body?.meta?.totals?.delta}`);
        if (rows.length) {
            const indepCurr = rows.reduce((s, row) => s + row.currPay, 0);
            ok("meta.totals.currTotal = independent sum of row.currPay", Math.abs(indepCurr - r.body.meta.totals.currTotal) < 1);
            const driverSum = (r.body.meta.drivers || []).reduce((s, d) => s + d.amount, 0);
            ok("driver buckets sum to the total delta (every employee's delta attributed to exactly one driver)",
                Math.abs(driverSum - r.body.meta.totals.delta) < rows.length * 2 /* rounding, 1 per row */,
                `drivers sum ₹${driverSum} vs total delta ₹${r.body.meta.totals.delta}`);
        }
    }

    // ── 18. Salary revisions ───────────────────────────────────────────────────
    console.log("\n18. Salary Revisions");
    {
        const r = await runHandler(HandleSalaryRevisionsReport, yearOnly);
        ok("responds 200", r.status === 200, JSON.stringify(r.body)?.slice(0, 200));
        const rows = r.body?.data || [];
        console.log(`     revisions in ${year}: ${rows.length}`);
        if (rows.length) {
            const indepIncrease = rows.reduce((s, row) => s + row.changeAmount, 0);
            ok("meta.totalIncrease = independent sum of row.changeAmount", Math.abs(Math.round(indepIncrease) - r.body.meta.totalIncrease) < 1);
            ok("meta.totalRevisions matches row count", r.body.meta.totalRevisions === rows.length);
        }
    }

    // ── Deputation-specific cross-check against known live mismatches ─────────
    // Independently confirm (outside the controller) that deputed employees
    // exist in this database at all, and that the org-scoped report for their
    // PAYING org resolves their name rather than showing "—".
    console.log("\nDeputation cross-check (independent of any single period above)");
    {
        const lopCalcs = await SalaryCalculation.find({ lopDays: { $gt: 0 } })
            .select("employee organizationID month year lopDays").lean();
        const empIds = [...new Set(lopCalcs.map(c => c.employee?.toString()).filter(Boolean))];
        const emps = await Employee.find({ _id: { $in: empIds } }).select("organizationID").lean();
        const homeOrgOf = new Map(emps.map(e => [e._id.toString(), e.organizationID?.toString()]));
        const mismatched = lopCalcs.filter(c => {
            const home = homeOrgOf.get(c.employee?.toString());
            return home && c.organizationID && home !== c.organizationID.toString();
        });
        console.log(`     deputed-employee LOP records found in live data: ${mismatched.length}`);
        if (mismatched.length) {
            const sample = mismatched[0];
            const r = await runHandler(HandleLOPAnalysis, {
                month: String(sample.month), year: String(sample.year), organizationID: sample.organizationID.toString(),
            });
            const row = (r.body?.data || []).find(x => String(x.employee._id) === sample.employee.toString());
            ok("a deputed employee's LOP row resolves a real name when the report is scoped to their PAYING org",
                !!row && row.employee.name !== "—", row ? `name: "${row.employee.name}"` : "row not found in report output");
        } else {
            console.log("     (no deputation/home-org mismatch in current live data — join fix unexercised by live data, verified by code review only)");
        }
    }

    console.log(`\n${"─".repeat(60)}\n  ${pass} passed, ${fail} failed\n`);
    await mongoose.disconnect();
    process.exit(fail ? 1 : 0);
};

main().catch(async (e) => {
    console.error("\nFATAL:", e);
    try { await mongoose.disconnect(); } catch { /* already down */ }
    process.exit(1);
});
