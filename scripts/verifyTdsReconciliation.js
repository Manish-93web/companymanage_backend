/**
 * verifyTdsReconciliation.js — regression fixtures for WS2 forward TDS reconciliation.
 *
 * Tests the PURE projection math (projectReconciliation) — no DB. Runs the actual exported
 * function so future changes that shift the spread are caught.
 *
 * Scenarios use ₹3,00,000/month (₹36L annual) so tax is clearly non-zero under the
 * FY2025-26 New regime — where taxable income up to ₹12L is fully rebated (§87A).
 *
 *   node scripts/verifyTdsReconciliation.js
 */

import assert from "node:assert";
import { projectReconciliation } from "../utils/tdsReconciliation.js";

let pass = 0, fail = 0;
const money = (n) => "₹" + Math.round(n).toLocaleString("en-IN");
function check(label, actual, expected) {
    try { assert.strictEqual(actual, expected); console.log(`  ✅ ${label}: ${money(actual)}`); pass++; }
    catch { console.log(`  ❌ ${label}: got ${money(actual)}, expected ${money(expected)}`); fail++; }
}

// ── Scenario 1: declaration approved mid-year lowers TDS ──────────────────────
// New regime FY2025-26, ₹3,00,000/month, 6 months processed at the naive rate.
//   Naive (no declaration): taxable = 36,00,000 − 75,000 = 35,25,000
//     base = 3,00,000 + (35,25,000−24,00,000)×30% = 6,37,500 ; +4% cess = 6,63,000
//     ₹55,250/mo × 6 = ₹3,31,500 deducted YTD.
// HR approves ₹1,50,000 (80C). Corrected annual tax:
//   taxable = 36,00,000 − 75,000 − 1,50,000 = 33,75,000
//   base = 3,00,000 + (33,75,000−24,00,000)×30% = 5,92,500 ; +4% cess = 6,16,200
// remaining = 6,16,200 − 3,31,500 = 2,84,700 spread over 6 months = ₹47,450/month (was ₹55,250).
console.log("\nScenario 1 — ₹3L/mo New, 6 mo done, approve ₹1.5L 80C → TDS drops");
{
    const r = projectReconciliation({
        processedMonths: 6, totalGross: 1800000, totalTaxReimb: 0,
        tdsDeductedYTD: 331500, regime: "New", approvedDeductions: 150000, panValid: true,
    });
    check("projected annual gross", r.projectedAnnualGross, 3600000);
    check("corrected annual tax",   r.projectedAnnualTax,   616200);
    check("remaining months",       r.remainingMonths,      6);
    check("remaining liability",    r.remainingLiability,   284700);
    check("reconciled monthly TDS", r.monthlyTDS,           47450);
    // Sanity: year total ≈ corrected annual tax
    const yearTotal = 331500 + r.monthlyTDS * r.remainingMonths;
    assert.ok(Math.abs(yearTotal - r.projectedAnnualTax) <= r.remainingMonths, "year total must land on corrected annual tax (±rounding)");
    pass++; console.log(`  ✅ year total ${money(yearTotal)} ≈ corrected annual tax ${money(r.projectedAnnualTax)}`);
}

// ── Scenario 2: already over-deducted → remaining clamps to 0 ─────────────────
// Big deductions + high YTD deduction → nothing more owed → ₹0/month for the rest.
console.log("\nScenario 2 — over-deducted YTD → remaining monthly TDS = ₹0");
{
    const r = projectReconciliation({
        processedMonths: 6, totalGross: 1800000, tdsDeductedYTD: 650000,
        regime: "New", approvedDeductions: 200000, panValid: true,
    });
    // taxable = 36,00,000 − 75,000 − 2,00,000 = 33,25,000 → tax 6,00,600; YTD 6,50,000 > that
    check("corrected annual tax",   r.projectedAnnualTax, 600600);
    check("remaining liability",    r.remainingLiability, 0);
    check("reconciled monthly TDS", r.monthlyTDS,         0);
}

// ── Scenario 3: no PAN → §206AA floor drives the projection ───────────────────
// taxable 35,25,000; normal tax 6,63,000 but 20% flat = 7,05,000 (higher) → spread ₹1,17,500/mo.
console.log("\nScenario 3 — no valid PAN → §206AA 20% floor in projection");
{
    const r = projectReconciliation({
        processedMonths: 6, totalGross: 1800000, tdsDeductedYTD: 0,
        regime: "New", approvedDeductions: 0, panValid: false,
    });
    check("projected annual tax (§206AA)", r.projectedAnnualTax, 705000);
    check("reconciled monthly TDS",        r.monthlyTDS,         117500);
}

// ── Scenario 4: FY fully processed → no remaining months to spread ────────────
console.log("\nScenario 4 — 12 months processed → remainingMonths 0, monthly 0");
{
    const r = projectReconciliation({
        processedMonths: 12, totalGross: 3600000, tdsDeductedYTD: 663000,
        regime: "New", approvedDeductions: 0, panValid: true,
    });
    check("remaining months",       r.remainingMonths, 0);
    check("reconciled monthly TDS", r.monthlyTDS,      0);
}

console.log(`\n${fail === 0 ? "✅ ALL PASS" : "❌ FAILURES"} — ${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
