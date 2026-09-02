/**
 * verifyBulkLop.js — regression test for the Manual LOP Override feature (single Revise +
 * Bulk LOP), driving the ACTUAL exported applyRevisionToCalculation() against real Mongo,
 * using ephemeral SalaryCalculation docs (deleted in a finally block by _id).
 *
 *   node scripts/verifyBulkLop.js      (or: npm run verify:bulk-lop)
 *
 * Proves:
 *  1. A manual override replaces lopDays and correctly recomputes deduction/gross/net pay.
 *  2. A second override REPLACES (not adds to) the first — true override semantics.
 *  3. manualLopDays=0 clears LOP entirely (full pay for that component).
 *  4. An override larger than the month is clamped to totalDaysInMonth.
 *  5. finalPayableSalary never goes negative even at a full-month override.
 *  6. Simulated Bulk LOP across several employees — independently correct, no cross-contamination.
 *  7. CRITICAL: the override survives a simulated Recalculate — reproduces the exact bug this
 *     session found (a fresh $set silently reverting lopDays while manualLopDays stayed stale)
 *     and proves the fix (re-applying the override immediately after) resolves it.
 *  8. A late-penalty waiver refunds the EXACT sets chosen, at their own amounts — Grace-Bands
 *     sets are individually priced, so the old count × average math paid out the wrong figure.
 *     Also proves an LOP-only revise never disturbs an existing penalty waiver.
 */

import mongoose from "mongoose";
import dotenv from "dotenv";
import { SalaryCalculation } from "../models/SalaryCalculation.model.js";
import { applyRevisionToCalculation } from "../controllers/SalaryCalculation.controller.js";

dotenv.config();

let pass = 0, fail = 0;
const created = [];

function check(label, actual, expected) {
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    console.log(`  ${ok ? "✅" : "❌"} ${label}${ok ? "" : `  →  got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`}`);
    ok ? pass++ : fail++;
}
function checkClose(label, actual, expected, eps = 0.01) {
    const ok = Math.abs(Number(actual) - Number(expected)) < eps;
    console.log(`  ${ok ? "✅" : "❌"} ${label}${ok ? "" : `  →  got ${actual}, expected ~${expected}`}`);
    ok ? pass++ : fail++;
}

// 30-day month, gross 30000 (single "Basic Pay" Earning component so pro-ration math is
// actually exercised), per-day 1000, starting with 2 auto-computed LOP days already baked in.
async function makeCalc() {
    const setId = new mongoose.Types.ObjectId();
    const doc = await SalaryCalculation.create({
        employee: new mongoose.Types.ObjectId(),
        organizationID: new mongoose.Types.ObjectId(),
        month: 7, year: 2026,
        totalDaysInMonth: 30, weeklyOffs: 4, publicHolidays: 1,
        totalWorkingDays: 25, presentDays: 23, approvedLeaveDays: 0, absentDays: 2,
        netPay: 30000, perDaySalary: 1000, deduction: 2000,
        grossSalary: 30000, finalPayableSalary: 28000,
        totalEarnings: 30000, totalDeductions: 2000,
        lopDays: 2,
        lopDates: [new Date(Date.UTC(2026, 6, 5)), new Date(Date.UTC(2026, 6, 6))],
        absentDates: [new Date(Date.UTC(2026, 6, 5)), new Date(Date.UTC(2026, 6, 6))],
        salarySetsBreakdown: [
            { set: setId, name: "Basic Pay", type: "Earning", calcType: "Flat", amount: 30000, masterValue: 30000 },
        ],
        isLocked: false,
        attendanceDetails: [],
    });
    created.push(doc._id);
    return doc;
}

async function run() {
    if (!process.env.MONGODB_URI) { console.error("MONGODB_URI required"); process.exit(1); }
    await mongoose.connect(process.env.MONGODB_URI);
    console.log(`\nConnected to ${mongoose.connection.name}\n`);

    try {
        // ── T1: Basic override ──────────────────────────────────────────────
        console.log("T1 — manual override sets lopDays, recomputes deduction/gross/net pay");
        const calc = await makeCalc();
        const actorId = new mongoose.Types.ObjectId("aaaaaaaaaaaaaaaaaaaaaaaa");
        await applyRevisionToCalculation(calc, { manualLopDays: 5, manualLopReason: "Policy violation" }, actorId);
        await calc.save();
        check("lopDays overwritten to override value", calc.lopDays, 5);
        check("manualLopDays recorded", calc.manualLopDays, 5);
        check("manualLopReason recorded", calc.manualLopReason, "Policy violation");
        check("manualLopSetBy recorded", String(calc.manualLopSetBy), String(actorId));
        check("manualLopSetAt recorded", calc.manualLopSetAt instanceof Date, true);
        check("isRevised flagged", calc.isRevised, true);
        // Earnings are pro-rated, so the LOP cost lives in the REDUCED gross. Charging it again
        // as a deduction would bill the same days twice — the double-count guard in
        // applyRevisionToCalculation zeroes the absent portion of `deduction` in that case.
        checkClose("deduction excludes LWP when gross is pro-rated (no double-count)", calc.deduction, 0);
        checkClose("gross re-prorated at (30-5)/30 factor: 30000×25/30", calc.grossSalary, 25000);
        checkClose("finalPayableSalary = the pro-rated gross itself", calc.finalPayableSalary, 25000);

        // ── T2: Second override REPLACES, not adds ──────────────────────────
        console.log("\nT2 — a second override replaces the first (true override, not additive)");
        await applyRevisionToCalculation(calc, { manualLopDays: 1, manualLopReason: "Corrected" }, null);
        await calc.save();
        check("lopDays replaced to 1 (NOT 5+1=6)", calc.lopDays, 1);
        check("manualLopReason updated", calc.manualLopReason, "Corrected");
        checkClose("deduction still excludes the pro-rated LWP", calc.deduction, 0);
        checkClose("gross re-prorated to 30000×29/30", calc.grossSalary, 29000);
        checkClose("finalPayableSalary", calc.finalPayableSalary, 29000);

        // ── T3: Zero clears LOP entirely ──────────────────────────────────────
        console.log("\nT3 — manualLopDays=0 clears LOP (full pay)");
        await applyRevisionToCalculation(calc, { manualLopDays: 0 }, null);
        await calc.save();
        check("lopDays = 0", calc.lopDays, 0);
        checkClose("deduction = 0", calc.deduction, 0);
        checkClose("gross back to full 30000", calc.grossSalary, 30000);
        checkClose("finalPayableSalary = full 30000", calc.finalPayableSalary, 30000);

        // ── T4: Clamp + never-negative guard ──────────────────────────────────
        console.log("\nT4 — override > month length is clamped, finalPayableSalary never negative");
        await applyRevisionToCalculation(calc, { manualLopDays: 999 }, null);
        await calc.save();
        check("lopDays clamped to totalDaysInMonth (30)", calc.lopDays, 30);
        checkClose("gross prorated to 0 at full-month LOP", calc.grossSalary, 0);
        checkClose("finalPayableSalary clamped to 0, not negative", calc.finalPayableSalary, 0);
        check("finalPayableSalary is never < 0", calc.finalPayableSalary >= 0, true);

        // ── T5: Simulated Bulk LOP across several employees ─────────────────────
        console.log("\nT5 — simulated Bulk LOP across 3 independent ephemeral employees");
        const [c0, c1, c2] = await Promise.all([makeCalc(), makeCalc(), makeCalc()]);
        const rows = [{ calc: c0, lopDays: 3 }, { calc: c1, lopDays: 0 }, { calc: c2, lopDays: 10 }];
        for (const row of rows) {
            await applyRevisionToCalculation(row.calc, { manualLopDays: row.lopDays, manualLopReason: "Bulk LOP entry" }, null);
            await row.calc.save();
        }
        check("employee[0] lopDays=3", c0.lopDays, 3);
        check("employee[1] lopDays=0 (LOP cleared)", c1.lopDays, 0);
        check("employee[2] lopDays=10", c2.lopDays, 10);
        check("no cross-contamination between rows", [c0.lopDays, c1.lopDays, c2.lopDays], [3, 0, 10]);
        check("each row's manualLopReason independently set", [c0.manualLopReason, c1.manualLopReason, c2.manualLopReason], ["Bulk LOP entry", "Bulk LOP entry", "Bulk LOP entry"]);

        // ── T6: CRITICAL — override survives a simulated Recalculate ────────────
        console.log("\nT6 — manual override survives a simulated Recalculate (the bug found + fixed this session)");
        const recalc = await makeCalc();
        await applyRevisionToCalculation(recalc, { manualLopDays: 4, manualLopReason: "HR discretion" }, null);
        await recalc.save();
        check("override applied before simulated recalculate", recalc.lopDays, 4);

        // Simulate exactly what the salary engine + findByIdAndUpdate($set) do on a plain
        // Recalculate: a fresh calcData with a DIFFERENT auto-computed lopDays overwrites the
        // document via a partial $set. manualLopDays/manualLopReason are NOT in calcData, so
        // they're untouched (stale) by this update — this is the exact mechanism of the bug.
        const freshCalcData = { lopDays: 0, deduction: 0, grossSalary: 30000, finalPayableSalary: 30000 };
        await SalaryCalculation.findByIdAndUpdate(recalc._id, { $set: freshCalcData });
        let reloaded = await SalaryCalculation.findById(recalc._id);
        check("WITHOUT the fix: fresh $set reverts lopDays to the auto value (0)", reloaded.lopDays, 0);
        check("WITHOUT the fix: manualLopDays field left stale (still 4) — the inconsistency", reloaded.manualLopDays, 4);
        console.log("     ⚠ lopDays=0 but manualLopDays=4 — UI would show a wrong number with a misleading '(manual)' badge");
        console.log("     → now applying the fix's re-apply step (added to HandleCalculateMonthlySalary / HandleBulkCalculateSalary):");

        if (reloaded.manualLopDays != null) {
            await applyRevisionToCalculation(
                reloaded,
                { manualLopDays: reloaded.manualLopDays, manualLopReason: reloaded.manualLopReason },
                reloaded.manualLopSetBy
            );
            await reloaded.save();
        }
        reloaded = await SalaryCalculation.findById(recalc._id);
        check("AFTER the fix: lopDays re-asserted to the override (4)", reloaded.lopDays, 4);
        check("AFTER the fix: manualLopDays still 4 (consistent with lopDays)", reloaded.manualLopDays, 4);
        checkClose("AFTER the fix: gross re-prorated at (30-4)/30", reloaded.grossSalary, 26000);
        checkClose("AFTER the fix: finalPayableSalary reflects the override again", reloaded.finalPayableSalary, 26000);

        // ── T7: Late-penalty waiver is priced per SET, not per average ──────────
        // Grace-Bands mode emits one penalty set per late day, each priced by that day's band,
        // so the sets are NOT interchangeable. Waiving "2 sets" at the average refunded the
        // wrong money; the waiver now carries the set INDICES and refunds their real amounts.
        console.log("\nT7 — late-penalty waiver refunds the EXACT sets chosen (unequal Bands-mode sets)");
        const pen = await makeCalc();
        // 3 sets worth ₹900 / ₹450 / ₹450 = ₹1800 total. Average would be ₹600 each — so any
        // average-based math is off by ₹300 the moment a specific set is picked.
        pen.latePenaltyOccurrences = 3;
        pen.latePenaltySets = [
            { dates: [new Date(Date.UTC(2026, 6, 8))], amount: 900, label: "Full-day band" },
            { dates: [new Date(Date.UTC(2026, 6, 9))], amount: 450, label: "Half-day band" },
            { dates: [new Date(Date.UTC(2026, 6, 10))], amount: 450, label: "Half-day band" },
        ];
        pen.latePenaltyDeduction = 1800;
        pen.deduction = 2000 + 1800;
        await pen.save();

        // Waive ONLY the expensive first set → ₹900 forgiven, ₹900 still charged.
        await applyRevisionToCalculation(pen, { manualLopDays: 0, waivedLatePenaltySetIndices: [0] }, null);
        await pen.save();
        check("waived set count recorded", pen.waivedLatePenaltySets, 1);
        check("waived set IDENTITY recorded", pen.waivedLatePenaltySetIndices, [0]);
        checkClose("remaining penalty = sets 2+3 at their OWN amounts (450+450), not 2×avg(600)", pen.latePenaltyDeduction, 900);
        check("not flagged fully waived", pen.waivedLatePenalty, false);

        // Waive a CHEAP set instead → ₹450 forgiven, ₹1350 still charged. An average-based
        // implementation would report ₹1200 for both this and the case above.
        await applyRevisionToCalculation(pen, { manualLopDays: 0, waivedLatePenaltySetIndices: [1] }, null);
        await pen.save();
        check("waiver re-pointed to set 2", pen.waivedLatePenaltySetIndices, [1]);
        checkClose("remaining penalty = 900+450 (waiving a cheap set costs less than a dear one)", pen.latePenaltyDeduction, 1350);

        // Bulk Revise's all-or-nothing waive → every set forgiven.
        await applyRevisionToCalculation(pen, { waivedLatePenaltySetIndices: [0, 1, 2] }, null);
        await pen.save();
        check("all sets waived", pen.waivedLatePenaltySetIndices, [0, 1, 2]);
        checkClose("penalty fully removed", pen.latePenaltyDeduction, 0);
        check("flagged fully waived", pen.waivedLatePenalty, true);

        // Un-waive everything — the reversal must restore the full original ₹1800 even though
        // latePenaltyDeduction has been mutated down to 0 (it reads latePenaltySets, not itself).
        await applyRevisionToCalculation(pen, { waivedLatePenaltySetIndices: [] }, null);
        await pen.save();
        check("no sets waived", pen.waivedLatePenaltySetIndices, []);
        checkClose("full original penalty restored from latePenaltySets", pen.latePenaltyDeduction, 1800);

        // A call that says nothing about penalties (e.g. a plain Bulk LOP row) must not disturb
        // an existing waiver — this is what the "don't re-point at sets 1..N" guard protects.
        await applyRevisionToCalculation(pen, { waivedLatePenaltySetIndices: [2] }, null);
        await pen.save();
        await applyRevisionToCalculation(pen, { manualLopDays: 3, manualLopReason: "LOP only" }, null);
        await pen.save();
        check("LOP-only revise leaves the waived set identity alone", pen.waivedLatePenaltySetIndices, [2]);
        checkClose("LOP-only revise leaves the penalty amount alone", pen.latePenaltyDeduction, 1350);

        // ── T8: PARTIAL waivers — waive N of M sets, in every direction ────────
        // Bulk Revise lets HR waive an arbitrary subset per employee ("2 of Kohana's 6"), so
        // every add / remove / re-point / clamp path has to land on the right rupee figure.
        console.log("\nT8 — partial waivers: waive N of M sets, grown, shrunk, re-pointed, clamped");
        const part = await makeCalc();
        // 6 UNEQUAL sets totalling ₹3000. The average is ₹500 — deliberately different from every
        // individual amount, so any average-based math is provably wrong on every assertion below.
        const AMTS = [900, 450, 450, 300, 300, 600];
        part.latePenaltyOccurrences = 6;
        part.latePenaltySets = AMTS.map((amount, i) => ({ dates: [new Date(Date.UTC(2026, 6, 8 + i))], amount }));
        part.latePenaltyDeduction = 3000;
        part.deduction = 2000 + 3000;           // 2000 LWP baseline (2 lopDays × ₹1000) + penalty
        await part.save();

        // A — waive the 2 dearest sets. Average math would say 2×500=1000 waived; truth is 1350.
        await applyRevisionToCalculation(part, { manualLopDays: 0, waivedLatePenaltySetIndices: [0, 1] }, null);
        await part.save();
        check("A: count = 2 of 6", part.waivedLatePenaltySets, 2);
        check("A: identity preserved", part.waivedLatePenaltySetIndices, [0, 1]);
        checkClose("A: remaining = 450+300+300+600 = 1650 (NOT 6-2 × avg500 = 2000)", part.latePenaltyDeduction, 1650);
        checkClose("A: net = full gross 30000 − 1650 remaining penalty", part.finalPayableSalary, 28350);

        // B — same COUNT, different sets. Proves the math keys on identity, not on how many.
        await applyRevisionToCalculation(part, { waivedLatePenaltySetIndices: [3, 4] }, null);
        await part.save();
        check("B: still 2 sets waived", part.waivedLatePenaltySets, 2);
        checkClose("B: but only 300+300=600 forgiven, so 2400 remains (vs 1650 in A)", part.latePenaltyDeduction, 2400);
        checkClose("B: net reflects the cheaper waiver", part.finalPayableSalary, 27600);

        // C — GROW the waiver to 3 sets.
        await applyRevisionToCalculation(part, { waivedLatePenaltySetIndices: [3, 4, 0] }, null);
        await part.save();
        check("C: 3 sets waived, stored sorted", part.waivedLatePenaltySetIndices, [0, 3, 4]);
        checkClose("C: 900+300+300 forgiven → 1500 remains", part.latePenaltyDeduction, 1500);

        // D — SHRINK back to a single set. Un-waiving must re-charge, reading the original
        //     amounts off latePenaltySets (latePenaltyDeduction has been mutated repeatedly).
        await applyRevisionToCalculation(part, { waivedLatePenaltySetIndices: [5] }, null);
        await part.save();
        check("D: 1 set waived", part.waivedLatePenaltySetIndices, [5]);
        checkClose("D: only 600 forgiven → 2400 remains", part.latePenaltyDeduction, 2400);

        // E — out-of-range indices are dropped, not trusted.
        await applyRevisionToCalculation(part, { waivedLatePenaltySetIndices: [4, 5, 99, -1] }, null);
        await part.save();
        check("E: phantom indices 99/-1 discarded", part.waivedLatePenaltySetIndices, [4, 5]);
        checkClose("E: 300+600 forgiven → 2100 remains", part.latePenaltyDeduction, 2100);

        // F — duplicates collapse (a Set, not a list) so they can't over-credit.
        await applyRevisionToCalculation(part, { waivedLatePenaltySetIndices: [2, 2, 2] }, null);
        await part.save();
        check("F: duplicates deduped to one set", part.waivedLatePenaltySets, 1);
        checkClose("F: 450 forgiven once, not 3×450 → 2550 remains", part.latePenaltyDeduction, 2550);

        // G — LOP override and a partial waiver in the SAME call (the Bulk Revise row shape).
        await applyRevisionToCalculation(part, { manualLopDays: 3, waivedLatePenaltySetIndices: [0] }, null);
        await part.save();
        check("G: LOP applied alongside the waiver", part.lopDays, 3);
        checkClose("G: gross pro-rated at (30-3)/30", part.grossSalary, 27000);
        checkClose("G: 900 forgiven → 2100 penalty remains", part.latePenaltyDeduction, 2100);
        checkClose("G: net = 27000 − 2100", part.finalPayableSalary, 24900);

        // H — an LOP-only revise must not disturb the waiver that is already in place.
        await applyRevisionToCalculation(part, { manualLopDays: 1, manualLopReason: "LOP only" }, null);
        await part.save();
        check("H: waiver identity untouched by an LOP-only call", part.waivedLatePenaltySetIndices, [0]);
        checkClose("H: penalty amount untouched", part.latePenaltyDeduction, 2100);
        checkClose("H: net = 29000 gross − 2100", part.finalPayableSalary, 26900);

        // I — waive every set (Bulk Revise's "Waive all"), then restore every set.
        await applyRevisionToCalculation(part, { waivedLatePenaltySetIndices: [0, 1, 2, 3, 4, 5] }, null);
        await part.save();
        check("I: flagged fully waived", part.waivedLatePenalty, true);
        checkClose("I: penalty zeroed", part.latePenaltyDeduction, 0);
        await applyRevisionToCalculation(part, { waivedLatePenaltySetIndices: [] }, null);
        await part.save();
        check("I: fully-waived flag cleared on restore", part.waivedLatePenalty, false);
        checkClose("I: full 3000 re-charged from latePenaltySets", part.latePenaltyDeduction, 3000);

        // J — a Recalculate can emit FEWER sets than the waiver referenced (fewer late days this
        //     run). Stale high indices must be dropped rather than silently forgiving set 0.
        part.latePenaltyOccurrences = 3;
        part.latePenaltySets = AMTS.slice(0, 3).map((amount, i) => ({ dates: [new Date(Date.UTC(2026, 6, 8 + i))], amount }));
        part.latePenaltyDeduction = 1800;
        part.waivedLatePenaltySetIndices = [4, 5];
        part.waivedLatePenaltySets = 2;
        await part.save();
        await applyRevisionToCalculation(part, { manualLopDays: 0 }, null);
        await part.save();
        check("J: stale out-of-range waiver indices dropped after the set list shrank", part.waivedLatePenaltySetIndices, []);
        checkClose("J: nothing forgiven — full 900+450+450 charged", part.latePenaltyDeduction, 1800);

        // K — the real-world shape from the client's screen: 6 EQUAL sets, waive 2 of them.
        //     Equal sets are where a count and an identity agree, so this pins the common case.
        console.log("\nT9 — Simple-mode shape: 6 equal sets (₹483.87), waive 2 of 6");
        const kohana = await makeCalc();
        kohana.latePenaltyOccurrences = 6;
        kohana.latePenaltySets = Array.from({ length: 6 }, (_, i) => ({
            dates: [new Date(Date.UTC(2026, 6, 8 + i))], amount: 483.87,
        }));
        kohana.latePenaltyDeduction = 2903.22;
        kohana.deduction = 2000 + 2903.22;
        await kohana.save();
        await applyRevisionToCalculation(kohana, { manualLopDays: 9, waivedLatePenaltySetIndices: [0, 1] }, null);
        await kohana.save();
        check("K: 2 of 6 waived", kohana.waivedLatePenaltySets, 2);
        check("K: not flagged fully waived", kohana.waivedLatePenalty, false);
        checkClose("K: 967.74 forgiven → 1935.48 remains", kohana.latePenaltyDeduction, 1935.48);
        checkClose("K: gross pro-rated at (30-9)/30 = 21000", kohana.grossSalary, 21000);
        checkClose("K: net = 21000 − 1935.48", kohana.finalPayableSalary, 19064.52);
        // Equal sets: waiving a DIFFERENT 2 must cost exactly the same (the count-vs-identity
        // distinction is invisible here — which is why Bands mode is where it bites).
        await applyRevisionToCalculation(kohana, { waivedLatePenaltySetIndices: [4, 5] }, null);
        await kohana.save();
        checkClose("K: any 2 equal sets cost the same", kohana.latePenaltyDeduction, 1935.48);

        // ── T10: per-date waivers, including HALF-day waiving ──────────────────
        // The Revise modal lets HR forgive a full-day absence only half-way (waiveDays 0.5),
        // and must never forgive MORE than a day actually cost.
        console.log("\nT10 — per-date waivers: full, half, and the over-credit cap");
        const wv = await makeCalc();
        // 4 unpaid days at ₹1000/day: 3 full-day absences + 1 half-day (worth ₹500).
        wv.lopDays = 3.5;
        wv.absentDays = 3.5;
        const D = n => new Date(Date.UTC(2026, 6, n));
        wv.absentDates = [D(1), D(2), D(3), D(4)];
        wv.lopDates = [D(1), D(2), D(3), D(4)];
        wv.halfDayAbsentDates = [D(4)];
        wv.deduction = 3500;                     // 3.5 days × ₹1000
        await wv.save();

        // A — waive ONE full-day absence at HALF (the option that was missing from the UI).
        await applyRevisionToCalculation(wv, { waivedDates: [{ date: D(1), waiveDays: 0.5, reason: "Half forgiven" }] }, null);
        await wv.save();
        checkClose("A: 0.5 day credited on a full-day absence", wv.waivedDeductionDates[0].waiveDays, 0.5);
        checkClose("A: credit = 0.5 × ₹1000", wv.waivedDeductionDates[0].amount, 500);
        checkClose("A: unpaid days 3.5 − 0.5 = 3", wv.lopDays, 3);
        checkClose("A: gross pro-rated at (30-3)/30", wv.grossSalary, 27000);

        // B — over-credit cap: asking to waive a FULL day on the half-day absence must clamp
        //     to 0.5. Without the cap the employee gains ₹500 of pay they never lost.
        await applyRevisionToCalculation(wv, { waivedDates: [{ date: D(4), waiveDays: 1, reason: "Over-ask" }] }, null);
        await wv.save();
        checkClose("B: full-day ask on a half-day absence clamped to 0.5", wv.waivedDeductionDates[0].waiveDays, 0.5);
        checkClose("B: credit capped at ₹500, not ₹1000", wv.waivedDeductionDates[0].amount, 500);
        checkClose("B: unpaid days 3.5 − 0.5 = 3", wv.lopDays, 3);

        // C — mixed set: two full days forgiven outright, one full day forgiven by half,
        //     and the half-day absence forgiven (0.5). Total credited = 1+1+0.5+0.5 = 3.
        await applyRevisionToCalculation(wv, {
            waivedDates: [
                { date: D(1), waiveDays: 1 },
                { date: D(2), waiveDays: 1 },
                { date: D(3), waiveDays: 0.5 },
                { date: D(4), waiveDays: 0.5 },
            ]
        }, null);
        await wv.save();
        check("C: all four dates recorded", wv.waivedDeductionDates.length, 4);
        checkClose("C: total credited = 3 days", wv.waivedDeductionDates.reduce((s, w) => s + w.waiveDays, 0), 3);
        checkClose("C: total money = ₹3000", wv.waivedDeductionDates.reduce((s, w) => s + w.amount, 0), 3000);
        checkClose("C: unpaid days 3.5 − 3 = 0.5", wv.lopDays, 0.5);
        checkClose("C: gross pro-rated at (30-0.5)/30 = 29500", wv.grossSalary, 29500);

        // D — waivedDates is the COMPLETE desired state: sending [] un-waives everything.
        await applyRevisionToCalculation(wv, { waivedDates: [] }, null);
        await wv.save();
        check("D: empty list clears every waiver", wv.waivedDeductionDates.length, 0);
        checkClose("D: full 3.5 unpaid days restored", wv.lopDays, 3.5);
        checkClose("D: gross back to (30-3.5)/30 = 26500", wv.grossSalary, 26500);

        // ── T11: fractional (half-day) LOP through the BULK path ───────────────
        // Bulk LOP / Bulk Revise let HR type 0.5. Nothing may round that to a whole day —
        // half a day of pay on a full roster is real money.
        console.log("\nT11 — 0.5 LOP days survive the bulk path (no rounding to whole days)");
        const halfLop = await makeCalc();
        await applyRevisionToCalculation(halfLop, { manualLopDays: 0.5, manualLopReason: "Bulk Revise Salary" }, null);
        await halfLop.save();
        check("0.5 stored as-is, not rounded", halfLop.lopDays, 0.5);
        check("manualLopDays keeps the fraction", halfLop.manualLopDays, 0.5);
        checkClose("gross pro-rated at (30-0.5)/30 = 29500", halfLop.grossSalary, 29500);
        checkClose("net = 29500 — the LOP sits inside the pro-rated gross", halfLop.finalPayableSalary, 29500);

        // Not just a 0/1 special case — a mid-range fraction replaces cleanly too.
        await applyRevisionToCalculation(halfLop, { manualLopDays: 2.5 }, null);
        await halfLop.save();
        check("2.5 replaces 0.5 (override, not additive)", halfLop.lopDays, 2.5);
        checkClose("gross pro-rated at (30-2.5)/30 = 27500", halfLop.grossSalary, 27500);

        // Round-trip through Mongo — proves the field is a Double, not silently an Int.
        const reloadedHalf = await SalaryCalculation.findById(halfLop._id).lean();
        check("0.5 precision survives a DB round-trip", reloadedHalf.lopDays, 2.5);
        checkClose("and so does the pro-rated gross", reloadedHalf.grossSalary, 27500);

        console.log(`\n──────────────\n${fail === 0 ? "✅ ALL PASS" : "❌ FAILURES"}  —  ${pass} passed, ${fail} failed\n`);
    } finally {
        await SalaryCalculation.deleteMany({ _id: { $in: created } });
        console.log(`Cleaned up ${created.length} ephemeral calculations.`);
        await mongoose.connection.close();
    }
    process.exit(fail === 0 ? 0 : 1);
}

run().catch(async (err) => {
    console.error("FATAL:", err?.message || err);
    console.error(err?.stack);
    try {
        await SalaryCalculation.deleteMany({ _id: { $in: created } });
        await mongoose.connection.close();
    } catch { /* ignore */ }
    process.exit(1);
});
