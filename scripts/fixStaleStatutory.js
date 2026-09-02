/**
 * fixStaleStatutory.js — repair SalaryCalculation docs whose `statutory` block no longer
 * matches their own earnings.
 *
 * Two ways a doc gets here:
 *   1. Revise didn't re-price statutory (fixed in applyRevisionToCalculation). A month first
 *      calculated with 0 present days ran at a ~5/31 factor, so PF/ESI were priced on ~₹11k;
 *      the revise then restored full pay and left that block frozen.
 *   2. The ESI ceiling used to be tested against the PRO-RATED month gross instead of the
 *      wage rate (fixed in statutoryEngine.computeESI), so a low-attendance month could pull
 *      a well-above-₹21k employee into ESI.
 *
 * Detection (either is enough):
 *   • |statutory.esiWageBase − grossSalary| > ₹1        → block priced on a different gross
 *   • esiExempt === false while the CONTRACTED monthly gross > esiWageCeiling → wrong coverage
 *
 * Repair runs the exact same recompute the revise path now uses, then moves
 * finalPayableSalary / totalDeductions by the statutory delta. TDS is carried forward
 * untouched (annual projection — the next Calculate trues it up).
 *
 *   node scripts/fixStaleStatutory.js                       # dry run, whole DB
 *   node scripts/fixStaleStatutory.js --month=7 --year=2026 # dry run, one payroll month
 *   node scripts/fixStaleStatutory.js --month=7 --year=2026 --apply
 *   node scripts/fixStaleStatutory.js --uri=mongodb://…/ems_tenant_ag --apply   # per-tenant DB
 *
 * Locked payrolls are skipped (they are signed off — re-open them deliberately instead).
 */

import mongoose from "mongoose";
import dotenv from "dotenv";
import { SalaryCalculation } from "../models/SalaryCalculation.model.js";
import { recomputeStatutoryForRevision, findStatutoryConfigWithFallback } from "../controllers/SalaryCalculation.controller.js";

dotenv.config();

const arg = (name) => {
    const hit = process.argv.find(a => a.startsWith(`--${name}=`));
    return hit ? hit.split('=').slice(1).join('=') : null;
};
const APPLY = process.argv.includes('--apply');
const MONTH = arg('month') ? Number(arg('month')) : null;
const YEAR  = arg('year')  ? Number(arg('year'))  : null;
const URI   = arg('uri') || process.env.MONGODB_URI;

const inr = (n) => `₹${(Math.round((Number(n) || 0) * 100) / 100).toLocaleString('en-IN')}`;

// Contracted (full-month) gross from the stored breakdown — same Flat/Percentage rule the
// revise layer uses, at factor 1.0.
const contractedGross = (rows = []) => {
    const flat = rows
        .filter(i => i.type === 'Earning' && i.calcType !== 'Percentage')
        .reduce((s, i) => s + (Number(i.masterValue ?? i.amount) || 0), 0);
    return rows
        .filter(i => i.type === 'Earning')
        .reduce((s, i) => s + (i.calcType === 'Percentage'
            ? flat * (Number(i.masterValue) || 0) / 100
            : (Number(i.masterValue ?? i.amount) || 0)), 0);
};

async function run() {
    if (!URI) { console.error("MONGODB_URI (or --uri=) required"); process.exit(1); }
    await mongoose.connect(URI);
    console.log(`\nConnected to ${mongoose.connection.name}  —  ${APPLY ? 'APPLY' : 'DRY RUN'}\n`);

    const query = { isLocked: { $ne: true } };
    if (MONTH) query.month = MONTH;
    if (YEAR)  query.year  = YEAR;

    // Oldest month first. The ESI contribution-period continuation rule reads the PREVIOUS
    // months' esiExempt flags, so a wrongly-covered June must be repaired before July is
    // judged — otherwise July inherits "was contributing at period start" from bad data.
    const docs = await SalaryCalculation.find(query)
        .sort({ year: 1, month: 1 })
        .populate('employee', 'empCode firstname lastname');
    console.log(`Scanned ${docs.length} unlocked calculation(s)${MONTH ? ` for ${MONTH}/${YEAR}` : ''}\n`);

    // Statutory config per org (with the same parent-org fallback payroll uses) — cached.
    const cfgCache = new Map();
    const configFor = async (orgID) => {
        const k = String(orgID);
        if (!cfgCache.has(k)) {
            const { config } = await findStatutoryConfigWithFallback(orgID);
            cfgCache.set(k, config || null);
        }
        return cfgCache.get(k);
    };

    let flagged = 0, fixed = 0;
    for (const doc of docs) {
        const st = doc.statutory;
        if (!st) continue;
        const rows = doc.salarySetsBreakdown || [];
        if (rows.length === 0) continue;

        // Orgs with no statutory setup have an all-zero block by design — not stale, skip.
        const cfg = await configFor(doc.organizationID || doc.homeOrganizationID);
        if (!cfg) continue;
        const ceiling = cfg.esiEnabled ? (cfg.esiWageCeiling ?? 21000) : null;
        const contracted = contractedGross(rows);
        const baseDrift = Math.abs((Number(st.esiWageBase) || 0) - (Number(doc.grossSalary) || 0)) > 1;
        const wrongCoverage = ceiling != null && st.esiExempt === false && contracted > ceiling;
        if (!baseDrift && !wrongCoverage) continue;
        // A doc with a wholly ZERO statutory block never had statutory applied (org enabled it
        // later, or the employee is fully opted out). Re-pricing it would INTRODUCE a deduction
        // into an already-paid payslip — that is a payroll decision, not a stale-data repair.
        // Only over-deduction (wrongCoverage) is corrected in that case.
        if ((Number(st.totalEmployeeStatutory) || 0) === 0 && !wrongCoverage) continue;

        flagged++;
        const emp = doc.employee || {};
        const before = { pf: st.pfEmployee, esi: st.esiEmployee, total: st.totalEmployeeStatutory, net: doc.finalPayableSalary };

        const reason = [baseDrift && 'base-drift', wrongCoverage && 'wrong-ESI-coverage'].filter(Boolean).join(' + ');
        console.log(`${emp.empCode || doc.employee} ${emp.firstname || ''} ${emp.lastname || ''} — ${doc.month}/${doc.year}  [${reason}]`);
        console.log(`   gross ${inr(doc.grossSalary)} · contracted ${inr(contracted)} · statutory priced on ${inr(st.esiWageBase)}`);

        const delta = await recomputeStatutoryForRevision(doc, doc.grossSalary);
        const after = doc.statutory;
        console.log(`   PF ${inr(before.pf)} → ${inr(after.pfEmployee)} · ESI ${inr(before.esi)} → ${inr(after.esiEmployee)}${after.esiExempt ? ' (exempt)' : ''}`);

        if (Math.abs(delta) < 0.01 && before.esi === after.esiEmployee && before.pf === after.pfEmployee) {
            console.log(`   → no change needed\n`);
            continue;
        }

        doc.finalPayableSalary = Math.max(0, Math.round((doc.finalPayableSalary - delta) * 100) / 100);
        doc.totalDeductions    = Math.round(((doc.totalDeductions || 0) + delta) * 100) / 100;
        console.log(`   net ${inr(before.net)} → ${inr(doc.finalPayableSalary)}`);

        if (APPLY) { await doc.save(); fixed++; console.log(`   ✅ saved\n`); }
        else console.log(`   (dry run — not saved)\n`);
    }

    console.log('──────────────');
    console.log(`${flagged} flagged · ${APPLY ? `${fixed} repaired` : 'nothing written (add --apply)'}`);
    await mongoose.disconnect();
}

run().catch(async (e) => { console.error(e); await mongoose.disconnect(); process.exit(1); });
