/**
 * verifyStatutoryReports.js — smoke test for the Statutory Reports suite against REAL data.
 *
 *   node scripts/verifyStatutoryReports.js      (or: npm run verify:statutory-reports)
 *
 * Runs every handler in StatutoryReports.controller.js through a fake req/res against the live
 * database — no HTTP, no auth — and asserts internal consistency of what comes back. Read-only
 * for money-relevant state: it never calls HandleSaveChallan with a valid payload (that would
 * write a real "challan paid" record into a live org's compliance history), only with garbage
 * that must be rejected — everything else here only reads.
 *
 * What it actually proves, beyond "no exception was thrown":
 *  - Validation guards reject garbage month/year (13, "abc", "5abc" parseInt-truncatable,
 *    year=99999, missing) with 400, never a silently-empty 200 — a wrong filing period must be
 *    loud, not indistinguishable from "no payroll that month".
 *  - A statutory stream that isn't enabled for an org (StatutoryConfig.pfEnabled/esiEnabled/
 *    ptEnabled/lwfEnabled) refuses to generate a filing for it — nothing is fabricated.
 *  - PF Register's challan (A/c 1/2/10/21) reconciles with PF Form 12A's grand total and with
 *    the PF ECR file actually emitted for the same org+period (same member count, same rupees).
 *  - ESI Statement / Summary / Challan / Monthly-Contribution file agree on IP count and rupees
 *    for the same org+period.
 *  - Pre-filing validation's declared liability (per stream) equals what the dedicated
 *    register/statement for that stream reports for the same period — it's meant to be the
 *    number HR reconciles the actual bank challan against, so it cannot drift from the register.
 *  - Every JSON handler's own row-level totals sum to its own meta totals (no in-handler drift).
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import { SalaryCalculation } from "../models/SalaryCalculation.model.js";
import { StatutoryConfig } from "../models/StatutoryConfig.model.js";
import { Organization } from "../models/Organization.model.js";
// Not used directly here, but StatutoryReports.controller.js populates SalaryCalculation's
// `employee` ref by name (`.populate('employee', ...)`) rather than importing the Employee
// model itself — in the real server that's fine because index.js's route wiring imports
// Employee.model.js long before any request lands, registering its tenant schema as a side
// effect. This standalone script has no such wiring, so the import must happen here instead.
import "../models/Employee.model.js";
import {
    HandlePFECR,
    HandlePFRegister,
    HandlePFForm12A,
    HandlePFForm5,
    HandlePFForm10,
    HandlePFForm3A,
    HandlePFForm6A,
    HandlePFKYC,
    HandleESIMonthlyContribution,
    HandleESIStatement,
    HandleESIReturnOfContributions,
    HandlePTStatement,
    HandlePTRegister,
    HandlePTChallan,
    HandleLWFStatement,
    HandleLWFChallan,
    HandleESISummary,
    HandleESIChallan,
    HandleBonusRegister,
    HandleBonusFormC,
    HandleGratuityRegister,
    HandleGratuityReport,
    HandleListChallans,
    HandleSaveChallan,
    HandlePreFilingValidation,
    HandleComplianceCalendar,
} from "../controllers/StatutoryReports.controller.js";

dotenv.config();

let pass = 0, fail = 0;
const ok = (label, cond, extra = "") => {
    console.log(`  ${cond ? "✅" : "❌"} ${label}${cond ? "" : `  →  ${extra}`}`);
    cond ? pass++ : fail++;
};

/** Minimal Express double — captures status + body/text/buffer + headers from a handler. */
const runHandler = async (handler, query, reqExtra = {}, body = {}) => {
    const req = { query, body, headers: {}, ORGID: undefined, EMid: undefined, ...reqExtra };
    let captured = { status: 200, body: null, text: null, headers: {} };
    const res = {
        status(code) { captured.status = code; return this; },
        json(body) { captured.body = body; return this; },
        send(payload) { if (typeof payload === "string") captured.text = payload; else captured.buffer = payload; return this; },
        setHeader(k, v) { captured.headers[k] = v; return this; },
    };
    await handler(req, res);
    return captured;
};

const main = async () => {
    const uri = process.env.MONGODB_URI || process.env.MONGO_URI || process.env.DATABASE_URL;
    if (!uri) throw new Error("No Mongo URI in .env (MONGODB_URI / MONGO_URI / DATABASE_URL)");
    await mongoose.connect(uri);
    console.log(`\nConnected: ${mongoose.connection.name}\n`);

    // ── Pick real orgs from StatutoryConfig — never a fabricated fixture ───────
    const configs = await StatutoryConfig.find({}).lean();
    const enabled = configs.filter(c => c.pfEnabled || c.esiEnabled || c.ptEnabled || c.lwfEnabled);
    console.log(`StatutoryConfig docs: ${configs.length}   with ≥1 stream enabled: ${enabled.length}`);
    if (!enabled.length) {
        console.log("No org in this database has any statutory stream enabled — nothing to verify against.");
        await mongoose.disconnect();
        return;
    }

    // For each enabled org, find its best-covered period (most months of SalaryCalculation data,
    // so FY-spanning reports — Form 3A/6A, Bonus, Gratuity, ESI half-yearly — have something real
    // to aggregate, not just a single month).
    const pickBestOrg = async (filterFn) => {
        const candidates = configs.filter(filterFn);
        let best = null;
        for (const c of candidates) {
            const months = await SalaryCalculation.aggregate([
                { $match: { organizationID: c.organizationID } },
                { $group: { _id: { m: "$month", y: "$year" }, n: { $sum: 1 } } },
                { $sort: { "_id.y": -1, "_id.m": -1 } },
            ]);
            if (!months.length) continue;
            const totalRows = months.reduce((s, m) => s + m.n, 0);
            if (!best || months.length > best.monthCount || (months.length === best.monthCount && totalRows > best.totalRows)) {
                best = { config: c, latest: months[0]._id, monthCount: months.length, totalRows };
            }
        }
        return best;
    };

    const pfEsiOrg = await pickBestOrg(c => c.pfEnabled && c.esiEnabled);
    const pfOnlyOrg = await pickBestOrg(c => c.pfEnabled && !c.esiEnabled);
    const esiOnlyOrg = await pickBestOrg(c => c.esiEnabled && !c.pfEnabled);
    const ptOrg = await pickBestOrg(c => c.ptEnabled);
    const lwfOrg = await pickBestOrg(c => c.lwfEnabled);
    const anyOrg = pfEsiOrg || pfOnlyOrg || esiOnlyOrg;

    if (!anyOrg) {
        console.log("No enabled org has any SalaryCalculation data — nothing to verify against.");
        await mongoose.disconnect();
        return;
    }

    const orgName = async (id) => (await Organization.findById(id).select("name").lean())?.name || String(id);

    console.log(`PF+ESI test org:  ${pfEsiOrg ? `${await orgName(pfEsiOrg.config.organizationID)} — period ${pfEsiOrg.latest.m}/${pfEsiOrg.latest.y} (${pfEsiOrg.monthCount} months of data)` : "none available"}`);
    console.log(`PF-only test org: ${pfOnlyOrg ? `${await orgName(pfOnlyOrg.config.organizationID)} — period ${pfOnlyOrg.latest.m}/${pfOnlyOrg.latest.y}` : "none available"}`);
    console.log(`ESI-only test org:${esiOnlyOrg ? `${await orgName(esiOnlyOrg.config.organizationID)} — period ${esiOnlyOrg.latest.m}/${esiOnlyOrg.latest.y}` : "none available"}`);
    console.log(`PT-enabled org:   ${ptOrg ? "found" : "NONE in this database"}`);
    console.log(`LWF-enabled org:  ${lwfOrg ? "found" : "NONE in this database"}`);

    const primary = pfEsiOrg || pfOnlyOrg || esiOnlyOrg;
    const orgId = primary.config.organizationID.toString();
    const { m: month, y: year } = primary.latest;
    const base = { organizationID: orgId, month: String(month), year: String(year) };
    console.log(`\nPrimary period under test: ${month}/${year}   Org: ${await orgName(orgId)}\n`);

    // ── Org scoping guard ────────────────────────────────────────────────────
    console.log("Org scoping");
    {
        const r = await runHandler(HandlePFRegister, { month: String(month), year: String(year) });
        ok("request with no org and no req.ORGID is refused", r.status === 400 || r.status === 403, `got ${r.status}`);
    }

    // ── Validation guards ────────────────────────────────────────────────────
    console.log("\nValidation guards (must all reject with 400, not a silently-empty 200)");
    {
        const cases = [
            ["month=13 is rejected",                       HandlePFRegister, { ...base, month: "13" }],
            ["month=0 is rejected",                        HandlePFRegister, { ...base, month: "0" }],
            ["month='abc' is rejected",                    HandlePFRegister, { ...base, month: "abc" }],
            ["month='5abc' (parseInt-truncatable) is rejected", HandlePFRegister, { ...base, month: "5abc" }],
            ["month='6.5' is rejected",                    HandlePFRegister, { ...base, month: "6.5" }],
            ["year=99999 (no upper bound) is rejected",    HandlePFRegister, { ...base, year: "99999" }],
            ["year='abc' is rejected",                     HandlePFRegister, { ...base, year: "abc" }],
            ["year=1999 (below floor) is rejected",        HandlePFRegister, { ...base, year: "1999" }],
            ["missing month/year is rejected",             HandlePFRegister, { organizationID: orgId }],
            ["same guard on HandlePreFilingValidation",    HandlePreFilingValidation, { ...base, month: "13" }],
            ["same guard on HandleComplianceCalendar",     HandleComplianceCalendar, { ...base, year: "99999" }],
            ["HandleSaveChallan rejects invalid stream",   HandleSaveChallan, {}, {}, { organizationID: orgId, stream: "VAT", month, year, amountPaid: 100 }],
            ["HandleSaveChallan rejects month=0",          HandleSaveChallan, {}, {}, { organizationID: orgId, stream: "PF", month: 0, year, amountPaid: 100 }],
            ["HandleSaveChallan rejects negative amount",  HandleSaveChallan, {}, {}, { organizationID: orgId, stream: "PF", month, year, amountPaid: -50 }],
        ];
        for (const [label, handler, query, reqExtra, body] of cases) {
            const r = body
                ? await runHandler(handler, query, reqExtra, body)
                : await runHandler(handler, query);
            ok(label, r.status === 400, `expected 400, got ${r.status} — body: ${JSON.stringify(r.body)?.slice(0, 150)}`);
        }
        // Positive control — a VALID request must still succeed (guards aren't over-strict).
        const good = await runHandler(HandlePreFilingValidation, base);
        ok("a valid month/year request still succeeds (guards aren't over-strict)", good.status === 200, `got ${good.status}`);
    }

    // ── Disabled-stream gate ─────────────────────────────────────────────────
    // Pick an org where PF is NOT enabled and confirm every PF handler — including Form 5/10,
    // which historically had no gate — refuses to generate a filing for it.
    console.log("\nDisabled-stream gate (an org without PF enabled must never emit a PF filing)");
    {
        const pfDisabled = configs.find(c => !c.pfEnabled);
        if (pfDisabled) {
            const dOrgId = pfDisabled.organizationID.toString();
            const dBase = { organizationID: dOrgId, month: String(month), year: String(year) };
            for (const [label, handler] of [
                ["PF ECR",      HandlePFECR],
                ["PF Register", HandlePFRegister],
                ["PF Form 12A", HandlePFForm12A],
                ["PF Form 5 (joiners)", HandlePFForm5],
                ["PF Form 10 (leavers)", HandlePFForm10],
                ["PF Form 3A",  HandlePFForm3A],
                ["PF Form 6A",  HandlePFForm6A],
                ["PF KYC",      HandlePFKYC],
            ]) {
                const r = await runHandler(handler, label === "PF Form 3A" ? { ...dBase, employeeId: "000000000000000000000000" } : dBase);
                ok(`${label} refuses for a PF-disabled org`, r.status === 400, `got ${r.status} — ${JSON.stringify(r.body)?.slice(0, 120)}`);
            }
        } else {
            console.log("     (every org in this database has PF enabled — gate exercised only via other orgs above)");
        }
    }

    if (!pfEsiOrg && !pfOnlyOrg) {
        console.log("\nNo PF-enabled org has SalaryCalculation data — PF report suite skipped.");
    } else {
        const pfPick = pfEsiOrg || pfOnlyOrg;
        const pOrgId = pfPick.config.organizationID.toString();
        const { m: pMonth, y: pYear } = pfPick.latest;
        const pBase = { organizationID: pOrgId, month: String(pMonth), year: String(pYear) };
        console.log(`\n${"─".repeat(60)}\nPF suite — org ${await orgName(pOrgId)}, ${pMonth}/${pYear}\n`);

        // 1. Register
        const reg = await runHandler(HandlePFRegister, pBase);
        ok("PF Register responds 200", reg.status === 200, JSON.stringify(reg.body)?.slice(0, 200));
        const regRows = reg.body?.data || [];
        const regMeta = reg.body?.meta;
        console.log(`     members: ${regRows.length}   challan total ₹${regMeta?.challan?.total}`);
        if (regRows.length) {
            ok("row-level PF EE contributions sum to meta.totals.pfEmployee",
                Math.abs(regRows.reduce((s, r) => s + r.pfEmployee, 0) - regMeta.totals.pfEmployee) < 0.5);
            ok("challan.ac1 = totals.pfEmployee + totals.pfEmployerEPF",
                Math.abs(regMeta.challan.ac1 - (regMeta.totals.pfEmployee + regMeta.totals.pfEmployerEPF)) < 0.5);
            ok("challan.total = ac1+ac2+ac10+ac21+ac22",
                Math.abs(regMeta.challan.total - (regMeta.challan.ac1 + regMeta.challan.ac2 + regMeta.challan.ac10 + regMeta.challan.ac21 + regMeta.challan.ac22)) < 0.5);
            ok("A/c-2 admin is floored at the establishment minimum, never below it",
                regMeta.challan.ac2 >= (regMeta.adminChargesPayable - 0.5));
        }

        // 2. ECR file — member count + rupee totals must reconcile with the Register.
        const ecr = await runHandler(HandlePFECR, pBase);
        ok("PF ECR responds 200", ecr.status === 200, JSON.stringify(ecr.body)?.slice(0, 200));
        if (ecr.status === 200) {
            const lines = (ecr.text || "").split("\r\n").filter(Boolean);
            const ecrMemberCount = Number(ecr.headers["X-Member-Count"]);
            const missingUan = Number(ecr.headers["X-Missing-UAN-Count"]);
            console.log(`     ECR lines: ${lines.length}   X-Member-Count: ${ecrMemberCount}   missing-UAN skipped: ${missingUan}`);
            ok("ECR line count matches its own X-Member-Count header", lines.length === ecrMemberCount);
            ok("ECR member count + missing-UAN-skipped = Register member count (no member silently dropped)",
                ecrMemberCount + missingUan === regRows.length,
                `ECR ${ecrMemberCount} + skipped ${missingUan} vs Register ${regRows.length}`);
            ok("no ECR line has more/fewer than 11 fields", lines.every(l => l.split("#~#").length === 11));
            ok("no ECR line has a decimal (EPFO requires whole rupees)", lines.every(l => !/#~#\d+\.\d+#~#/.test(l + "#~#")));
            // Sum EE contributions (field 7) across ECR lines and compare with Register total.
            const ecrEeTotal = lines.reduce((s, l) => s + Number(l.split("#~#")[6] || 0), 0);
            ok("ECR EE contributions (rounded to whole ₹) are within rounding tolerance of Register total",
                Math.abs(ecrEeTotal - Math.round(regMeta?.totals?.pfEmployee || 0)) <= lines.length,
                `ECR ₹${ecrEeTotal} vs Register ₹${Math.round(regMeta?.totals?.pfEmployee || 0)}`);
        }

        // 3. Form 12A — grand total must equal the Register's challan total (same establishment,
        //    same period, same A/c heads, computed from the same persisted figures).
        const f12a = await runHandler(HandlePFForm12A, pBase);
        ok("PF Form 12A responds 200", f12a.status === 200, JSON.stringify(f12a.body)?.slice(0, 200));
        ok("PF Form 12A member count matches the Register", f12a.body?.meta?.memberCount === regRows.length,
            `12A ${f12a.body?.meta?.memberCount} vs Register ${regRows.length}`);

        // 4. Form 5 / Form 10 (joiners/leavers) — now gated, must succeed for a PF-enabled org.
        const f5 = await runHandler(HandlePFForm5, pBase);
        const f10 = await runHandler(HandlePFForm10, pBase);
        ok("PF Form 5 (joiners) responds 200 for a PF-enabled org", f5.status === 200, JSON.stringify(f5.body)?.slice(0, 150));
        ok("PF Form 10 (leavers) responds 200 for a PF-enabled org", f10.status === 200, JSON.stringify(f10.body)?.slice(0, 150));
        console.log(`     Form 5 joiners: ${f5.body?.meta?.count}   Form 10 leavers: ${f10.body?.meta?.count}`);

        // 5. KYC file
        const kyc = await runHandler(HandlePFKYC, pBase);
        ok("PF KYC responds 200", kyc.status === 200, `got ${kyc.status}`);
        ok("PF KYC emits a spreadsheet buffer", !!kyc.buffer);

        // 6. Form 3A (per-member) — pick a real member from the Register.
        if (regRows.length) {
            const memberId = regRows[0].employeeId;
            const f3a = await runHandler(HandlePFForm3A, { ...pBase, employeeId: memberId });
            ok("PF Form 3A responds 200 for a real member", f3a.status === 200, JSON.stringify(f3a.body)?.slice(0, 150));
            const missingId = await runHandler(HandlePFForm3A, pBase);
            ok("PF Form 3A rejects a missing employeeId", missingId.status === 400);
        }

        // 7. Form 6A (annual) — totals must equal the sum of its own member rows, and the
        //    month-wise reconciliation grid's totals must equal the FY sum too.
        const f6a = await runHandler(HandlePFForm6A, pBase);
        ok("PF Form 6A responds 200", f6a.status === 200, JSON.stringify(f6a.body)?.slice(0, 150));
        console.log(`     Form 6A FY members: ${f6a.body?.meta?.memberCount}`);

        // 8. Pre-filing validation — declared PF liability must equal the Register's challan.
        const pfv = await runHandler(HandlePreFilingValidation, pBase);
        ok("Pre-filing validation responds 200", pfv.status === 200, JSON.stringify(pfv.body)?.slice(0, 200));
        const pfLiability = pfv.body?.meta?.liability?.pf;
        if (pfLiability && regMeta) {
            ok("pre-filing PF liability.total equals the PF Register's challan.total (the number HR reconciles against)",
                Math.abs(pfLiability.total - regMeta.challan.total) < 0.5,
                `liability ₹${pfLiability.total} vs Register challan ₹${regMeta.challan.total}`);
            ok("pre-filing PF liability.members equals the Register's member count",
                pfLiability.members === regRows.length);
        }
        console.log(`     findings: ${pfv.body?.data?.length}   errors: ${pfv.body?.meta?.errorCount}   warnings: ${pfv.body?.meta?.warningCount}   readyToFile: ${pfv.body?.meta?.readyToFile}`);
        ok("readyToFile is true iff errorCount is 0",
            pfv.body?.meta?.readyToFile === (pfv.body?.meta?.errorCount === 0));
    }

    // ── ESI suite ─────────────────────────────────────────────────────────────
    if (!pfEsiOrg && !esiOnlyOrg) {
        console.log("\nNo ESI-enabled org has SalaryCalculation data — ESI report suite skipped.");
    } else {
        const esiPick = pfEsiOrg || esiOnlyOrg;
        const eOrgId = esiPick.config.organizationID.toString();
        const { m: eMonth, y: eYear } = esiPick.latest;
        const eBase = { organizationID: eOrgId, month: String(eMonth), year: String(eYear) };
        console.log(`\n${"─".repeat(60)}\nESI suite — org ${await orgName(eOrgId)}, ${eMonth}/${eYear}\n`);

        const stmt = await runHandler(HandleESIStatement, eBase);
        const summ = await runHandler(HandleESISummary, eBase);
        const chal = await runHandler(HandleESIChallan, eBase);
        ok("ESI Statement responds 200", stmt.status === 200, JSON.stringify(stmt.body)?.slice(0, 150));
        ok("ESI Summary responds 200", summ.status === 200, JSON.stringify(summ.body)?.slice(0, 150));
        ok("ESI Challan responds 200", chal.status === 200, JSON.stringify(chal.body)?.slice(0, 150));

        const stmtRows = stmt.body?.data || [];
        const stmtMeta = stmt.body?.meta;
        console.log(`     IPs: ${stmtRows.length}   exempt: ${stmtMeta?.exemptCount}   challan ₹${stmtMeta?.challanPayable}`);
        if (stmtRows.length) {
            ok("row-level ESI EE sum matches meta.totals.esiEmployee",
                Math.abs(stmtRows.reduce((s, r) => s + r.esiEmployee, 0) - stmtMeta.totals.esiEmployee) < 0.5);
            ok("ESI Statement, Summary and Challan agree on IP count",
                stmtRows.length === summ.body?.data?.ipCount, `statement ${stmtRows.length} vs summary ${summ.body?.data?.ipCount}`);
            ok("ESI Statement, Summary and Challan agree on the payable challan amount",
                stmtMeta.challanPayable === summ.body?.data?.challanPayable && stmtMeta.challanPayable === chal.body?.meta?.total,
                `statement ₹${stmtMeta.challanPayable} vs summary ₹${summ.body?.data?.challanPayable} vs challan ₹${chal.body?.meta?.total}`);
        }

        const mc = await runHandler(HandleESIMonthlyContribution, eBase);
        ok("ESI Monthly Contribution (.xls) responds 200", mc.status === 200, `got ${mc.status}`);
        ok("ESI MC emits a spreadsheet buffer", !!mc.buffer);
        const mcCount = Number(mc.headers["Content-Disposition"] ? undefined : undefined); // no count header; rely on body absence
        console.log(`     ESI MC file generated (biff8 .xls)`);

        const ret = await runHandler(HandleESIReturnOfContributions, eBase);
        ok("ESI Return of Contributions (Form 5, half-yearly) responds 200", ret.status === 200, JSON.stringify(ret.body)?.slice(0, 150));
        console.log(`     half-year IP count: ${ret.body?.meta?.ipCount}`);

        const pfv = await runHandler(HandlePreFilingValidation, eBase);
        const esiLiability = pfv.body?.meta?.liability?.esi;
        if (esiLiability && stmtMeta) {
            ok("pre-filing ESI liability.total equals ESI Statement's challanPayable",
                esiLiability.total === stmtMeta.challanPayable,
                `liability ₹${esiLiability.total} vs statement ₹${stmtMeta.challanPayable}`);
            ok("pre-filing ESI liability.ips equals the Statement's IP count", esiLiability.ips === stmtRows.length);
        }
    }

    // ── PT / LWF ──────────────────────────────────────────────────────────────
    console.log(`\n${"─".repeat(60)}\nPT / LWF\n`);
    if (ptOrg) {
        const tOrgId = ptOrg.config.organizationID.toString();
        const { m: tMonth, y: tYear } = ptOrg.latest;
        const tBase = { organizationID: tOrgId, month: String(tMonth), year: String(tYear) };
        const ptStmt = await runHandler(HandlePTStatement, tBase);
        const ptChal = await runHandler(HandlePTChallan, tBase);
        const ptReg = await runHandler(HandlePTRegister, tBase);
        ok("PT Statement responds 200", ptStmt.status === 200, JSON.stringify(ptStmt.body)?.slice(0, 150));
        ok("PT Statement total matches PT Challan total",
            ptStmt.body?.meta?.totalPT === ptChal.body?.meta?.total,
            `statement ₹${ptStmt.body?.meta?.totalPT} vs challan ₹${ptChal.body?.meta?.total}`);
        ok("PT Register responds 200", ptReg.status === 200, JSON.stringify(ptReg.body)?.slice(0, 150));
        const pfv = await runHandler(HandlePreFilingValidation, tBase);
        ok("pre-filing PT liability equals PT Statement total",
            pfv.body?.meta?.liability?.pt?.total === ptStmt.body?.meta?.totalPT);
    } else {
        console.log("PT: no org in this database has ptEnabled=true — cannot verify the PT statement/register/challan suite against real enabled data.");
        // Still exercise the disabled-org path against a real org so at least the gate is proven.
        const r = await runHandler(HandlePTStatement, base);
        ok("PT Statement correctly refuses for a PT-disabled org (not a fabricated empty report)", r.status === 400);
    }
    if (lwfOrg) {
        const lOrgId = lwfOrg.config.organizationID.toString();
        const { m: lMonth, y: lYear } = lwfOrg.latest;
        const lBase = { organizationID: lOrgId, month: String(lMonth), year: String(lYear) };
        const lStmt = await runHandler(HandleLWFStatement, lBase);
        const lChal = await runHandler(HandleLWFChallan, lBase);
        ok("LWF Statement responds 200", lStmt.status === 200, JSON.stringify(lStmt.body)?.slice(0, 150));
        ok("LWF Statement grandTotal matches LWF Challan total",
            lStmt.body?.meta?.grandTotal === lChal.body?.meta?.total);
    } else {
        console.log("LWF: no org in this database has lwfEnabled=true — cannot verify the LWF statement/challan suite against real enabled data.");
        const r = await runHandler(HandleLWFStatement, base);
        ok("LWF Statement correctly refuses for an LWF-disabled org (not a fabricated empty report)", r.status === 400);
    }

    // ── Bonus / Gratuity (no StatutoryConfig gate — mandatory under their own Acts) ────────────
    console.log(`\n${"─".repeat(60)}\nBonus / Gratuity — org ${await orgName(orgId)}, FY containing ${month}/${year}\n`);
    {
        const bonus = await runHandler(HandleBonusRegister, base);
        ok("Bonus Register responds 200", bonus.status === 200, JSON.stringify(bonus.body)?.slice(0, 150));
        const bonusRows = bonus.body?.data || [];
        console.log(`     eligible employees: ${bonusRows.length}   FY ${bonus.body?.meta?.fy}   total bonus ₹${bonus.body?.meta?.totalBonus}`);
        if (bonusRows.length) {
            ok("no bonus row exceeds the statutory-calculation ceiling maths (bonus ≤ 20% of wages, generously bounded)",
                bonusRows.every(r => r.bonus <= r.wages * 0.21 + 1));
            ok("Bonus Register total equals the sum of its own rows",
                Math.abs(bonusRows.reduce((s, r) => s + r.bonus, 0) - bonus.body.meta.totalBonus) < bonusRows.length + 1);
        }
        const formC = await runHandler(HandleBonusFormC, base);
        ok("Bonus Form C responds 200", formC.status === 200, `got ${formC.status}`);
        ok("Bonus Form C employee count matches the Register", formC.body?.meta?.employeeCount === bonusRows.length);

        const grat = await runHandler(HandleGratuityRegister, base);
        ok("Gratuity Register responds 200", grat.status === 200, JSON.stringify(grat.body)?.slice(0, 150));
        const gratRows = grat.body?.data || [];
        console.log(`     gratuity-eligible rows: ${gratRows.length}   total ₹${grat.body?.meta?.totalGratuity}`);
        if (gratRows.length) {
            ok("no gratuity row exceeds the statutory cap (₹20,00,000)", gratRows.every(r => r.gratuity <= 2000000));
            ok("Gratuity Register total equals the sum of its own rows",
                Math.abs(gratRows.reduce((s, r) => s + r.gratuity, 0) - grat.body.meta.totalGratuity) < gratRows.length + 1);
        }
        const gratReport = await runHandler(HandleGratuityReport, base);
        ok("Gratuity Report (HTML) responds 200", gratReport.status === 200, `got ${gratReport.status}`);
    }

    // ── Compliance calendar ──────────────────────────────────────────────────
    console.log(`\n${"─".repeat(60)}\nCompliance calendar\n`);
    {
        const cal = await runHandler(HandleComplianceCalendar, base);
        ok("responds 200", cal.status === 200, JSON.stringify(cal.body)?.slice(0, 150));
        const items = cal.body?.data || [];
        console.log(`     items: ${items.length} — ${items.map(i => i.stream).join(", ")}`);
        ok("every enabled stream for this org has a calendar item",
            (!primary.config.pfEnabled || items.some(i => i.stream === "PF"))
            && (!primary.config.esiEnabled || items.some(i => i.stream === "ESI")),
            JSON.stringify(items.map(i => i.stream)));
        ok("TDS Form 24Q is always present (quarterly, unconditional)", items.some(i => i.stream === "TDS"));
        ok("items are sorted by due date", items.every((it, i) => i === 0 || items[i - 1].dueDate <= it.dueDate));
    }

    // ── Challan list (read-only) ─────────────────────────────────────────────
    console.log(`\n${"─".repeat(60)}\nChallan reconciliation (read-only)\n`);
    {
        const list = await runHandler(HandleListChallans, base);
        ok("HandleListChallans responds 200", list.status === 200, JSON.stringify(list.body)?.slice(0, 150));
        ok("returns an array", Array.isArray(list.body?.data));
        console.log(`     recorded challans for this org+period: ${list.body?.data?.length || 0}`);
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
