/**
 * verifyTdsSlabs.js — regression fixtures for WS1 (surcharge in monthly TDS + §206AA).
 *
 * Pure math — no DB. Runs the ACTUAL exported functions from utils/taxSlabs.js so any
 * future Finance-Bill edit that shifts a number is caught here.
 *
 *   node scripts/verifyTdsSlabs.js
 *
 * Expected values below were computed by hand (New regime, FY 2025-26, no declarations)
 * and cross-checked against the slab tables. Update them deliberately when slabs change.
 *
 * FY2025-26 New-regime slabs: 0–4L nil · 4–8L 5% · 8–12L 10% · 12–16L 15% · 16–20L 20%
 *   · 20–24L 25% · >24L 30% (cumulative base at ₹24L = ₹3,00,000). §87A full rebate ≤ ₹12L.
 */

import assert from "node:assert";
import {
    computeMonthlyTDS,
    computeAnnualTaxBreakdown,
    STANDARD_DEDUCTION,
} from "../utils/taxSlabs.js";

let pass = 0, fail = 0;
const money = (n) => "₹" + n.toLocaleString("en-IN");

function check(label, actual, expected) {
    try {
        assert.strictEqual(actual, expected);
        console.log(`  ✅ ${label}: ${money(actual)}`);
        pass++;
    } catch {
        console.log(`  ❌ ${label}: got ${money(actual)}, expected ${money(expected)}`);
        fail++;
    }
}

// ── Case A: ₹60L annual (monthly ₹5,00,000), New regime, valid PAN ────────────
// taxable = 60,00,000 − 75,000 = 59,25,000
// base = 3,00,000 + (59,25,000 − 24,00,000)×30% = 13,57,500
// surcharge (>50L, New) = 10% → 1,35,750 ; cess 4% → 59,730 ; total = 15,52,980
// monthly = round(15,52,980 / 12) = 1,29,415
console.log("\nCase A — ₹60L annual, New regime, valid PAN (surcharge band: 10%)");
{
    const r = computeMonthlyTDS({ monthlyGross: 500000, regime: "New" });
    check("monthly TDS", r.tds, 129415);
    check("monthly surcharge portion", r.surcharge, Math.round(135750 / 12));
    assert.strictEqual(r.pan206aaApplied, false); pass++;
    console.log("  ✅ pan206aaApplied = false");
    // Prove surcharge is actually included: without surcharge the monthly would be ₹1,17,650.
    assert.ok(r.tds > 117650, "surcharge must raise monthly TDS above the no-surcharge figure"); pass++;
    console.log("  ✅ surcharge raises TDS above the no-surcharge figure (₹1,17,650)");
}

// ── Case B: ₹1.2Cr annual (monthly ₹10,00,000), New regime ────────────────────
// taxable = 1,19,25,000 ; base = 31,57,500 ; surcharge (>1Cr) 15% = 4,73,625
// cess = 1,45,245 ; total = 37,76,370 ; monthly = 3,14,698
console.log("\nCase B — ₹1.2Cr annual, New regime (surcharge band: 15%)");
{
    const r = computeMonthlyTDS({ monthlyGross: 1000000, regime: "New" });
    check("monthly TDS", r.tds, 314698);
}

// ── Case C: ₹6Cr annual (monthly ₹50,00,000), New regime ──────────────────────
// taxable = 5,99,25,000 ; base = 1,75,57,500 ; surcharge (New caps at 25%) = 43,89,375
// cess = 8,77,875 ; total = 2,28,24,750 ; monthly = 19,02,063
// Also proves New-regime 25% cap (Old would be 37%).
console.log("\nCase C — ₹6Cr annual, New regime (surcharge capped at 25%)");
{
    const r = computeMonthlyTDS({ monthlyGross: 5000000, regime: "New" });
    check("monthly TDS", r.tds, 1902063);
    const oldBreak = computeAnnualTaxBreakdown(59925000, "Old");
    const newBreak = computeAnnualTaxBreakdown(59925000, "New");
    assert.ok(oldBreak.surcharge > newBreak.surcharge, "Old regime 37% surcharge must exceed New 25%"); pass++;
    console.log(`  ✅ Old surcharge (${money(oldBreak.surcharge)}) > New surcharge (${money(newBreak.surcharge)}) — 37% vs 25% cap`);
}

// ── Case D: ₹12L annual (monthly ₹1,00,000), New regime, NO PAN → §206AA binds ─
// taxable = 11,25,000 ≤ ₹12L → full §87A rebate → normal tax = ₹0 (monthly ₹0)
// §206AA flat 20% of taxable = ₹2,25,000 → monthly ₹18,750 (higher → binds)
console.log("\nCase D — ₹12L annual, New regime, NO valid PAN (§206AA 20% floor binds; normal = ₹0 after rebate)");
{
    const withPan = computeMonthlyTDS({ monthlyGross: 100000, regime: "New", panValid: true });
    check("normal monthly TDS (valid PAN, fully rebated)", withPan.tds, 0);
    const noPan = computeMonthlyTDS({ monthlyGross: 100000, regime: "New", panValid: false });
    check("§206AA monthly TDS (no PAN)", noPan.tds, Math.round(Math.round(1125000 * 0.20) / 12));
    assert.strictEqual(noPan.pan206aaApplied, true); pass++;
    console.log("  ✅ pan206aaApplied = true (floor was binding)");
    assert.ok(noPan.tds > withPan.tds, "§206AA must deduct more than normal here"); pass++;
    console.log("  ✅ §206AA deducts more than normal rate");
}

// ── Case E: high earner with NO PAN → §206AA does NOT bind (normal > 20%) ──────
// At ₹6Cr, effective rate ≈ 38% > 20%, so max() keeps the normal (higher) figure.
console.log("\nCase E — ₹6Cr annual, NO PAN (normal rate already > 20% → §206AA does NOT bind)");
{
    const noPan = computeMonthlyTDS({ monthlyGross: 5000000, regime: "New", panValid: false });
    check("monthly TDS unchanged by §206AA", noPan.tds, 1902063);
    assert.strictEqual(noPan.pan206aaApplied, false); pass++;
    console.log("  ✅ pan206aaApplied = false (normal rate is higher)");
}

// ── Sanity: standard deduction constants unchanged ────────────────────────────
console.log("\nSanity — standard deduction constants");
check("New std deduction", STANDARD_DEDUCTION.New, 75000);
check("Old std deduction", STANDARD_DEDUCTION.Old, 50000);

console.log(`\n${fail === 0 ? "✅ ALL PASS" : "❌ FAILURES"} — ${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
