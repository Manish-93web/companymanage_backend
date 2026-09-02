/**
 * taxSlipEngine.js
 *
 * Assembles the data for a monthly **Tax Slip** (Uneecops-style), for ONE employee
 * for the financial year containing the given payroll month. It REUSES the existing
 * tax suite — it does not re-implement tax law:
 *   - `computeForm16Figures` (IncomeTaxReport.controller) → B–G blocks, net-tax, regime, projection.
 *   - Month-wise TDS is read from `SalaryCalculation.statutory.tds` (same source as HandleTDSSummary).
 *   - HRA exemption uses the same Basic+DA min-of-three convention as HandleHRAExemption.
 *
 * The 3 genuinely-new aggregations (do not exist elsewhere) are built here:
 *   1. Per-component YTD (sum of salarySetsBreakdown Earnings across processed FY months).
 *   2. Per-component projected (remaining-months run-rate): ytd / monthsDone × monthsRemaining.
 *   3. Per-component exempt/taxable split (join breakdown → SalarySet master taxability).
 *
 * Column semantics match the reference PDF:
 *   Earning-YTD | Projected-Annual (remaining months) | Exempted | Taxable (= ytd + projected − exempted)
 *
 * See Docs/PAYSLIP_TEMPLATE_ENGINE_PLAN.md §6b.
 */

import { SalaryCalculation } from '../models/SalaryCalculation.model.js';
import { SalarySet } from '../models/SalarySet.model.js';
import { Employee } from '../models/Employee.model.js';
import {
    parseFY,
    computeForm16Figures,
    HRA_NAME_PATTERNS,
    BASIC_NAME_PATTERNS,
    DA_NAME_PATTERNS,
    matchesAny,
} from '../controllers/IncomeTaxReport.controller.js';

// Indian FY (Apr→Mar) string "YYYY-YY" for a payroll month/year.
const fyForMonth = (month, year) => {
    const startYear = Number(month) <= 3 ? Number(year) - 1 : Number(year);
    return `${startYear}-${String(startYear + 1).slice(2)}`;
};

const r0 = (n) => Math.round(Number(n) || 0);

/**
 * @param {Object}   p
 * @param {string}   p.employeeId
 * @param {number}   p.month  1–12 (payroll month)
 * @param {number}   p.year   full year
 * @param {Object}   [p.req]  optional request (only used for a ?regime override)
 * @returns {Promise<Object|null>} tax-slip data block, or null if employee missing
 */
export const computeTaxSlipData = async ({ employeeId, month, year, req = null }) => {
    const emp = await Employee.findById(employeeId)
        .select('organizationID taxRegimePreference').lean();
    if (!emp) return null;

    const fy = fyForMonth(month, year);
    const { monthPairs } = parseFY(fy);

    // Reuse the Form-16 figure-set (B–G, net-tax, regime, projection factor).
    const figures = await computeForm16Figures(emp, fy, req);
    const regime = figures.regime;
    const monthsProcessed = figures.monthsProcessed || 0;
    const monthsRemaining = Math.max(0, 12 - monthsProcessed);

    // Per-component YTD from the persisted breakdown (Earnings only).
    const calcs = await SalaryCalculation.find({ employee: employeeId, $or: monthPairs })
        .select('month year salarySetsBreakdown statutory').lean();

    const ytdByName = new Map(); // name → { name, set, ytd }
    for (const c of calcs) {
        for (const item of (c.salarySetsBreakdown || [])) {
            if (item.type !== 'Earning') continue;
            const key = (item.name || 'Earning').trim();
            const cur = ytdByName.get(key) || { name: key, set: item.set || null, ytd: 0 };
            cur.ytd += item.amount || 0;
            if (!cur.set && item.set) cur.set = item.set;
            ytdByName.set(key, cur);
        }
    }

    // Join to SalarySet master for taxability / exemption limit.
    const setIds = [...ytdByName.values()].map(v => v.set).filter(Boolean);
    const sets = setIds.length
        ? await SalarySet.find({ _id: { $in: setIds } })
            .select('taxability taxExemptionLimit name').lean()
        : [];
    const setById = new Map(sets.map(s => [String(s._id), s]));

    // HRA §10(13A) annual exemption (Old regime only) — reused from figures.
    const hraExemptAnnual = figures.hraExempt || 0;

    const components = [...ytdByName.values()].map(v => {
        const ytd = r0(v.ytd);
        // Projected = remaining-months run-rate (matches reference "Projected Annual Earning").
        const projected = monthsProcessed > 0
            ? r0((v.ytd / monthsProcessed) * monthsRemaining)
            : 0;
        const annual = ytd + projected;

        const cfg = v.set ? setById.get(String(v.set)) : null;
        const taxability = cfg?.taxability || 'Taxable';
        const limit = cfg?.taxExemptionLimit;

        let exempted = 0;
        if (regime === 'Old') {
            // §10 exemptions apply only under the Old regime.
            if (taxability === 'NonTaxable') exempted = annual;
            else if (taxability === 'PartiallyTaxable') exempted = (limit != null) ? Math.min(annual, limit) : annual;
            // HRA exemption from the approved declaration, applied to the HRA component.
            if (matchesAny(v.name, HRA_NAME_PATTERNS) && hraExemptAnnual > 0) {
                exempted = Math.max(exempted, Math.min(annual, r0(hraExemptAnnual)));
            }
        }
        // New regime → exempted stays 0 (matches the reference New-regime slip).
        const taxable = Math.max(0, annual - exempted);
        return { name: v.name, ytd, projected, exempted, taxable };
    });

    const totals = components.reduce((a, c) => {
        a.ytd += c.ytd; a.projected += c.projected; a.exempted += c.exempted; a.taxable += c.taxable;
        return a;
    }, { ytd: 0, projected: 0, exempted: 0, taxable: 0 });

    // A–G blocks (reference arithmetic: D = A+B+C; NetTaxable = D−E−F−G).
    const incomeUnderSalaryHeads = totals.taxable;                 // A
    const previousEmployerIncome = figures.prevSalary || 0;        // B
    const otherIncome = 0;                                         // C — not tracked → 0 (honest)
    const grossTotalIncome = incomeUnderSalaryHeads + previousEmployerIncome + otherIncome; // D
    const standardDeduction = figures.stdDed || 0;                // E
    const deduction80C = figures.sectionWise?.['80C'] || 0;       // F
    const chapterVIA = figures.chapterVIADeductible || 0;         // G
    const netTaxableIncome = Math.max(0, grossTotalIncome - standardDeduction - deduction80C - chapterVIA);

    // Month-wise TDS (Apr→Mar), same source/order as HandleTDSSummary.
    const byKey = new Map(calcs.map(c => [`${c.month}-${c.year}`, c]));
    const monthWiseTDS = monthPairs.map(({ month: m, year: y }) => {
        const c = byKey.get(`${m}-${y}`);
        return { month: m, year: y, tds: c ? r0(c.statutory?.tds) : 0 };
    });

    // HRA exemption block (Basic+DA min-of-three; rent from the approved declaration).
    const decl = figures.declaration;
    const hraDecl = (decl?.declarations || []).find(d => d.section === 'HRA');
    const monthlyRent = hraDecl?.hraMonthlyRent || 0;
    const isMetro = !!hraDecl?.hraIsMetroCity;
    let totalBasic = 0, totalDA = 0, totalHRA = 0;
    for (const c of calcs) {
        for (const item of (c.salarySetsBreakdown || [])) {
            if (item.type !== 'Earning') continue;
            const n = item.name || '';
            if (matchesAny(n, HRA_NAME_PATTERNS)) totalHRA += item.amount || 0;
            else if (matchesAny(n, DA_NAME_PATTERNS)) totalDA += item.amount || 0;
            else if (matchesAny(n, BASIC_NAME_PATTERNS)) totalBasic += item.amount || 0;
        }
    }
    const basicPlusDA = totalBasic + totalDA;
    const annualRent = monthlyRent * 12;
    const hraA = r0(totalHRA);
    const hraB = r0(basicPlusDA * (isMetro ? 0.50 : 0.40));
    const hraC = Math.max(0, r0(annualRent - basicPlusDA * 0.10));
    const hraExemption = regime === 'Old' ? Math.min(hraA, hraB, hraC) : 0;

    // Net-tax block — label mapping matches the reference tax-slip layout.
    const tax = figures.tax || {};
    const netTax = {
        netTaxableIncome,
        taxOnTotalIncome: Math.max(0, r0((tax.taxBeforeRebate || 0) - (tax.rebate87A || 0))), // post-rebate, pre-cess
        professionalTax:  figures.professionalTax || 0,
        surcharge:        r0(tax.surcharge),
        marginalRelief:   0,      // folded into totals by taxSlabs; explicit line = 0
        cess:             r0(tax.cess),
        tax:              r0(tax.taxBeforeRebate || tax.baseTax), // slab tax before 87A rebate
        rebate87A:        r0(tax.rebate87A),
        additionalTax:    0,      // no separate field (§206AA folded) → 0
        netTax:           r0(tax.totalTax),
        tdsTillMonth:     figures.tdsDeducted || 0,
        prevEmployerTDS:  figures.prevTDS || 0,
        tdsToBeDeducted:  figures.balanceTaxPayable || 0,
    };

    return {
        financialYear: fy,
        regime,
        monthsProcessed,
        monthsRemaining,
        components,
        totals,
        incomeUnderSalaryHeads,      // A
        previousEmployerIncome,      // B
        otherIncome,                 // C
        grossTotalIncome,            // D
        standardDeduction,           // E
        deduction80C,                // F
        chapterVIA,                  // G
        monthWiseTDS,
        hra: {
            actualRentPaid: annualRent,
            hraReceived:    hraA,
            fiftyOrForty:   hraB,
            rentMinus10:    hraC,
            exemption:      hraExemption,
        },
        netTax,
    };
};
