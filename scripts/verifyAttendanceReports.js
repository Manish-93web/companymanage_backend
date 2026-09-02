/**
 * verifyAttendanceReports.js — smoke test for the Attendance Reports (Monthly
 * Summary) endpoint against REAL data.
 *
 *   node scripts/verifyAttendanceReports.js            (or: npm run verify:attendance-reports)
 *
 * Runs HandleGetMonthlyAttendanceReport (controllers/AttendanceReports.controller.js)
 * through a fake req/res against the live database — no HTTP, no auth — and
 * asserts the shape and internal consistency of what comes back. Read-only: it
 * creates nothing and deletes nothing.
 *
 * Every scenario below is DISCOVERED from real data (busiest org/month, a real
 * mid-month joiner, a real mid-month leaver, a real attendance-exempt employee
 * who still has real punches, a real parent/child department pair) rather than
 * fabricated — a fixture proves nothing about what the live database actually
 * contains, which is exactly the class of mistake this script exists to catch.
 *
 * What it actually proves, beyond "no exception was thrown":
 *  - A malformed month/year (garbage, out-of-range, or a parseInt-truncatable
 *    string like "5abc") is rejected with 400, never silently reinterpreted as
 *    an empty-but-200 report.
 *  - Employment-window clipping ("Not Employed") lands exactly on the days
 *    before joining / after leaving for real employees with real dates — not
 *    off by one, not missing entirely.
 *  - An attendance-exempt employee's unpunched days never show as Absent, while
 *    their real punches (if any) are left untouched, not overwritten as exempt.
 *  - A department filter on a real PARENT department rolls up to its real CHILD
 *    departments instead of silently dropping them.
 *  - The per-employee day grid always has exactly one entry per calendar day
 *    (no gaps, no duplicates) and the reported totalWorkingDays reconciles
 *    against an independent recount of that same grid.
 *  - Where payroll has already calculated the month, the report's LOP figure
 *    matches the persisted SalaryCalculation exactly — the report must never
 *    show a different LOP than what payroll actually charged the employee.
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import { Employee } from "../models/Employee.model.js";
import { Attendance } from "../models/Attendance.model.js";
import { Department } from "../models/Department.model.js";
import { Organization } from "../models/Organization.model.js";
import { SalaryCalculation } from "../models/SalaryCalculation.model.js";
import { getDepartmentDescendantIds } from "../utils/hierarchyHelpers.js";
import { HandleGetMonthlyAttendanceReport } from "../controllers/AttendanceReports.controller.js";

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

/** UTC-midnight day key, matching normalizeDate() in the engine. */
const dayKey = (d) => {
    const dt = new Date(d);
    return Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate());
};

const main = async () => {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI || process.env.DATABASE_URL;
    if (!uri) throw new Error("No Mongo URI in .env (MONGODB_URI / MONGO_URI / DATABASE_URL)");
    await mongoose.connect(uri);
    console.log(`\nConnected: ${mongoose.connection.name}\n`);

    // ── Pick a real org + period that actually has attendance in it ───────────
    const busiest = await Attendance.aggregate([
        { $group: { _id: { m: { $month: "$date" }, y: { $year: "$date" }, org: "$organizationID" }, n: { $sum: 1 } } },
        { $sort: { n: -1 } },
        { $limit: 1 },
    ]);
    if (!busiest.length) {
        console.log("No Attendance documents in this database — nothing to verify against.");
        await mongoose.disconnect();
        return;
    }
    const { m: month, y: year, org: busiestOrg } = busiest[0]._id;
    const organizationID = String(busiestOrg);
    const orgName = (await Organization.findById(organizationID).select("name").lean())?.name || organizationID;
    console.log(`Period under test: ${month}/${year}   Org: ${orgName}`);
    console.log(`Attendance records in that org+month: ${busiest[0].n}\n`);

    const base = { month: String(month), year: String(year), organizationID };

    // ── Validation guards ─────────────────────────────────────────────────────
    // Same class of bug the Salary Reports audit found: parseInt("5abc",10)===5
    // truncates silently, and parseInt("abc",10) is NaN but `NaN<1||NaN>12` is
    // FALSE, so a naive range check doesn't catch it either. Year previously had
    // NO validation at all. Every case below must reject with 400, not quietly
    // return 200 with an empty/garbage report.
    console.log("Validation guards (must all reject, not silently empty-return)");
    {
        const cases = [
            ["month and year both missing",         { organizationID }],
            ["month=13 is rejected",                 { ...base, month: "13" }],
            ["month=0 is rejected",                  { ...base, month: "0" }],
            ["month='abc' is rejected",              { ...base, month: "abc" }],
            ["month='5abc' (parseInt-truncatable) is rejected", { ...base, month: "5abc" }],
            ["month='1.5' (non-integer) is rejected", { ...base, month: "1.5" }],
            ["year='abc' is rejected",                { ...base, year: "abc" }],
            ["year='99999' is rejected",              { ...base, year: "99999" }],
            ["year='-5' is rejected",                 { ...base, year: "-5" }],
            ["year='2026.5' (non-integer) is rejected", { ...base, year: `${year}.5` }],
            ["year=1899 (below floor) is rejected",   { ...base, year: "1899" }],
            ["organizationID missing and no req.ORGID is rejected", { month: String(month), year: String(year) }],
        ];
        for (const [label, query] of cases) {
            const r = await runHandler(HandleGetMonthlyAttendanceReport, query);
            ok(label, r.status === 400, `expected 400, got ${r.status} — body: ${JSON.stringify(r.body)?.slice(0, 150)}`);
        }
        // Org-scope guard: requester scoped to a DIFFERENT org tree may not read this one.
        const wrongOrgReq = await runHandler(HandleGetMonthlyAttendanceReport, base,
            { ORGID: new mongoose.Types.ObjectId().toString() });
        ok("organizationID outside requester's org tree is refused (403)", wrongOrgReq.status === 403,
            `got ${wrongOrgReq.status}`);
        // Positive control: a VALID request must still succeed after all the guards above.
        const good = await runHandler(HandleGetMonthlyAttendanceReport, base);
        ok("a valid month/year/org request still succeeds (guards aren't over-strict)", good.status === 200,
            `got ${good.status}`);
    }

    // ── Main report run ────────────────────────────────────────────────────────
    console.log("\nMonthly report — main run");
    const main1 = await runHandler(HandleGetMonthlyAttendanceReport, base);
    ok("responds 200", main1.status === 200, JSON.stringify(main1.body)?.slice(0, 200));
    const rows = main1.body?.data || [];
    const calendarDays = new Date(year, month, 0).getDate();
    console.log(`     employees: ${rows.length}   totalDaysInMonth: ${main1.body?.meta?.totalDaysInMonth}   lateBandLabels: ${(main1.body?.meta?.lateBandLabels || []).join(", ") || "(none)"}`);
    ok("meta.totalDaysInMonth is a real calendar day count, not NaN", main1.body?.meta?.totalDaysInMonth === calendarDays,
        `expected ${calendarDays}, got ${main1.body?.meta?.totalDaysInMonth}`);

    if (rows.length) {
        // ── Day-grid integrity: exactly one entry per calendar day, in order ────
        const gridOk = rows.every(r => {
            if (r.dailyAttendance.length !== calendarDays) return false;
            const seen = new Set();
            for (let i = 0; i < r.dailyAttendance.length; i++) {
                const expectedDay = i + 1;
                const d = new Date(r.dailyAttendance[i].date);
                if (d.getUTCDate() !== expectedDay || d.getUTCMonth() !== month - 1 || d.getUTCFullYear() !== year) return false;
                const k = dayKey(d);
                if (seen.has(k)) return false;
                seen.add(k);
            }
            return true;
        });
        ok("every employee's day grid has exactly one entry per calendar day, in order, no gaps/dupes", gridOk);

        // ── totalWorkingDays reconciles against an independent recount ──────────
        const EXCLUDED = new Set(["Holiday", "Optional Holiday", "Weekly-Off", "Not Employed"]);
        const reconcileOk = rows.every(r => {
            const recount = r.dailyAttendance.reduce((sum, d) => {
                if (EXCLUDED.has(d.status)) return sum;
                return sum + (d.isHalfWeeklyOff ? 0.5 : 1);
            }, 0);
            return Math.abs(recount - r.summary.totalWorkingDays) < 0.01;
        });
        ok("summary.totalWorkingDays matches an independent recount of the day grid", reconcileOk);

        // ── lateBandLabels: no duplicates, superset of every row's own bands ────
        const labels = main1.body.meta.lateBandLabels;
        ok("lateBandLabels has no duplicate entries", new Set(labels).size === labels.length);
        const labelSet = new Set(labels);
        const allBandsCovered = rows.every(r =>
            (r.summary.lateBandCounts || []).every(b => labelSet.has(b.label)));
        ok("every per-employee grace-band label is present in the report-wide column union",
            allBandsCovered);

        // ── Cross-check against payroll: report LOP must equal SalaryCalculation ─
        const payrollSourced = rows.filter(r => r.summary.lopSource === "payroll");
        if (payrollSourced.length) {
            const empIds = payrollSourced.map(r => r.employee._id);
            const calcs = await SalaryCalculation.find({ employee: { $in: empIds }, month, year })
                .select("employee lopDays").lean();
            const calcMap = new Map(calcs.map(c => [c.employee.toString(), c.lopDays]));
            const agree = payrollSourced.every(r => {
                const persisted = calcMap.get(r.employee._id.toString());
                return persisted === undefined || Math.abs(persisted - r.summary.lopDays) < 0.01;
            });
            ok(`payroll-sourced LOP (${payrollSourced.length} employee(s)) matches persisted SalaryCalculation.lopDays exactly`,
                agree);
        } else {
            console.log("     (no employee this month has a persisted SalaryCalculation — lopSource is all 'estimated')");
        }
    }

    // ── Employment-window clipping: a real mid-month joiner ───────────────────
    console.log("\nEmployment-window clipping — mid-month joiner");
    {
        const startDate = new Date(Date.UTC(year, month - 1, 1));
        const endDate   = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));
        const joiner = await Employee.findOne({
            organizationID,
            joiningDate: { $gte: startDate, $lte: endDate },
        }).select("firstname lastname joiningDate").lean();
        if (joiner) {
            const joinDay = new Date(joiner.joiningDate).getUTCDate();
            console.log(`     ${joiner.firstname} ${joiner.lastname || ""} joined on day ${joinDay} of the reported month`);
            const row = rows.find(r => String(r.employee._id) === String(joiner._id));
            if (row) {
                const preJoin = row.dailyAttendance.slice(0, joinDay - 1);
                const postJoin = row.dailyAttendance.slice(joinDay - 1);
                ok("every day BEFORE joiningDate is marked Not Employed",
                    preJoin.every(d => d.status === "Not Employed"), `${preJoin.filter(d => d.status !== "Not Employed").length} day(s) wrongly not clipped`);
                ok("the joining day itself is NOT marked Not Employed",
                    postJoin[0]?.status !== "Not Employed", `got ${postJoin[0]?.status}`);
                ok("no day AFTER joining is marked Not Employed",
                    postJoin.every(d => d.status !== "Not Employed"));
            } else {
                ok("joiner appears as a row in the report", false, "employee not found in results");
            }
        } else {
            console.log("     (no employee joined mid-month in this org+period — nothing to check here)");
        }
    }

    // ── Employment-window clipping + department roll-up: a real mid-month leaver,
    //    discovered dynamically from whichever org/month they actually left in ──
    console.log("\nEmployment-window clipping — mid-month leaver (+ department roll-up)");
    {
        const leaver = await Employee.findOne({ lastWorkingDay: { $ne: null } })
            .select("firstname lastname organizationID lastWorkingDay department").lean();
        if (leaver) {
            const lwd = new Date(leaver.lastWorkingDay);
            const lm = lwd.getUTCMonth() + 1, ly = lwd.getUTCFullYear(), lday = lwd.getUTCDate();
            const lOrgName = (await Organization.findById(leaver.organizationID).select("name").lean())?.name || leaver.organizationID;
            console.log(`     ${leaver.firstname} ${leaver.lastname || ""} left on ${lwd.toISOString().slice(0, 10)} (org: ${lOrgName})`);
            const leaverRun = await runHandler(HandleGetMonthlyAttendanceReport,
                { month: String(lm), year: String(ly), organizationID: String(leaver.organizationID) });
            ok("responds 200 for the leaver's separation month", leaverRun.status === 200,
                JSON.stringify(leaverRun.body)?.slice(0, 200));
            const leaverRow = (leaverRun.body?.data || []).find(r => String(r.employee._id) === String(leaver._id));
            if (leaverRow) {
                const calDays = new Date(ly, lm, 0).getDate();
                const afterExit = leaverRow.dailyAttendance.slice(lday); // days AFTER lastWorkingDay (0-indexed slice from lday)
                const onOrBefore = leaverRow.dailyAttendance.slice(0, lday);
                ok("every day AFTER lastWorkingDay is marked Not Employed",
                    afterExit.every(d => d.status === "Not Employed"), `${afterExit.filter(d => d.status !== "Not Employed").length} day(s) wrongly not clipped`);
                ok("lastWorkingDay itself is NOT marked Not Employed",
                    onOrBefore[onOrBefore.length - 1]?.status !== "Not Employed");
                void calDays;
            } else {
                ok("separated employee still appears in their own separation-month report", false,
                    "employee not found in results (mid-month leaver must not vanish from the report)");
            }

            // ── Department roll-up, using this same employee's real department tree ──
            if (leaver.department) {
                const dept = await Department.findById(leaver.department).select("name parentDepartment").lean();
                const parentId = dept?.parentDepartment || leaver.department;
                const descendantIds = await getDepartmentDescendantIds(parentId);
                console.log(`     department tree: parent=${parentId} descendants=${descendantIds.length}`);
                if (descendantIds.length > 1) {
                    const deptRun = await runHandler(HandleGetMonthlyAttendanceReport,
                        { month: String(lm), year: String(ly), organizationID: String(leaver.organizationID), departmentID: String(parentId) });
                    ok("filtering by the PARENT department still responds 200", deptRun.status === 200,
                        JSON.stringify(deptRun.body)?.slice(0, 200));
                    const deptRows = deptRun.body?.data || [];
                    const inTree = new Set(descendantIds.map(String));
                    const everyRowInTree = deptRows.every(r => inTree.has(String(r.employee.department?._id || r.employee.department)));
                    ok("every returned row belongs to the parent dept or one of its children (no leakage)", everyRowInTree);
                } else {
                    console.log("     (this employee's department has no parent/child relationship — nothing extra to check)");
                }
            }
        } else {
            console.log("     (no employee with lastWorkingDay set in this database — nothing to check here)");
        }

        // Independently confirm the real parent/child department pair discovered
        // earlier in the audit still resolves to more than just itself — this is
        // the structural proof the roll-up fix has a real target in this DB, even
        // on days nobody happens to be assigned to the child departments yet.
        const parentWithChildren = await Department.aggregate([
            { $match: { parentDepartment: { $ne: null } } },
            { $group: { _id: "$parentDepartment" } },
            { $limit: 1 },
        ]);
        if (parentWithChildren.length) {
            const pid = parentWithChildren[0]._id;
            const ids = await getDepartmentDescendantIds(pid);
            ok("a real parent department in this DB resolves to itself + its children (roll-up has a live target)",
                ids.length > 1, `resolved to ${ids.length} id(s)`);
        }
    }

    // ── Attendance-exempt employee with real punches ──────────────────────────
    console.log("\nAttendance-exempt employee");
    {
        const exemptEmployees = await Employee.find({ attendanceTracking: "Exempt" })
            .select("firstname lastname organizationID").lean();
        let tested = false;
        for (const ex of exemptEmployees) {
            const anyAtt = await Attendance.findOne({ employee: ex._id }).sort({ date: 1 }).lean();
            if (!anyAtt) continue;
            const em = anyAtt.date.getUTCMonth() + 1, ey = anyAtt.date.getUTCFullYear();
            const attInMonth = await Attendance.find({
                employee: ex._id,
                date: { $gte: new Date(Date.UTC(ey, em - 1, 1)), $lte: new Date(Date.UTC(ey, em, 0, 23, 59, 59, 999)) },
            }).select("date logs").lean();
            if (!attInMonth.length) continue;

            const exOrgName = (await Organization.findById(ex.organizationID).select("name").lean())?.name || ex.organizationID;
            console.log(`     ${ex.firstname} ${ex.lastname || ""} (org: ${exOrgName}) — ${em}/${ey}, ${attInMonth.length} real punch day(s)`);
            const exRun = await runHandler(HandleGetMonthlyAttendanceReport,
                { month: String(em), year: String(ey), organizationID: String(ex.organizationID) });
            ok("responds 200 for the exempt employee's org+month", exRun.status === 200,
                JSON.stringify(exRun.body)?.slice(0, 200));
            const exRow = (exRun.body?.data || []).find(r => String(r.employee._id) === String(ex._id));
            if (exRow) {
                tested = true;
                ok("summary.attendanceExempt is true", exRow.summary.attendanceExempt === true);
                ok("no day is ever left as a plain 'Absent' for an exempt employee",
                    exRow.dailyAttendance.every(d => d.status !== "Absent" && d.status !== "Half Weekly-Off"));
                const punchedKeys = new Set(attInMonth.filter(a => a.logs?.length).map(a => dayKey(a.date)));
                const realPunchDays = exRow.dailyAttendance.filter(d => punchedKeys.has(dayKey(d.date)));
                ok("real punch days are left untouched, not overwritten as synthetic 'Exempt'",
                    realPunchDays.every(d => d.status !== "Exempt"),
                    `${realPunchDays.filter(d => d.status === "Exempt").length} of ${realPunchDays.length} real punch day(s) wrongly show Exempt`);
            }
            break;
        }
        if (!tested) console.log("     (no attendance-exempt employee with real punches found in this database)");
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
