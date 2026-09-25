/**
 * IncomeTaxReport.controller.js
 *
 * Per-employee + multi-employee Income Tax Reports — Indian payroll context.
 *
 * Sub-reports (all FY = Apr-Mar, format "YYYY-YY" e.g. "2025-26"):
 *   1. GET /profile/:employeeId             — Tax profile (PAN, regime, FY YTD)
 *   2. GET /tds-summary/:employeeId         — Month-wise TDS for FY
 *   3. GET /annual-computation/:employeeId  — Form 16 Part B worksheet
 *   4. GET /form-24q/:employeeId            — Quarterly TDS return rows
 *   5. GET /investment-declaration/:employeeId — Section-wise 80C / 80D / etc
 *   6. GET /regime-comparison/:employeeId   — Old vs New regime tax liability
 *   7. GET /hra-exemption/:employeeId       — HRA calculation (rent vs received)
 *   8. GET /year-on-year/:employeeId        — Multi-FY comparison
 *   9. GET /pan-compliance                  — Org-level missing/invalid PAN audit
 *  10. GET /bulk-summary                    — Multi-employee FY summary
 */

import { Employee }          from "../models/Employee.model.js";
import { Organization }      from "../models/Organization.model.js";
import { SalaryCalculation } from "../models/SalaryCalculation.model.js";
import { SalarySet }         from "../models/SalarySet.model.js";
import { TaxDeclaration }    from "../models/TaxDeclaration.model.js";
import { StatutoryConfig }   from "../models/StatutoryConfig.model.js";
import { Form16Record }      from "../models/Form16Record.model.js";
import { Deputation }        from "../models/Deputation.model.js";
import { TDSChallan }        from "../models/TDSChallan.model.js";
import { fillDeputedHostFields } from "../utils/deputationVisibility.js";
import { fetchDescendantOrganizationIds } from "../utils/hierarchy.js";
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js";
import { buildForm24QText, form24QFileName } from "../utils/form24qExport.js";
import { getTaxConfig } from "../utils/taxConfigCache.js";
import { logAction }         from "../utils/logger.js";
import {
    STANDARD_DEDUCTION,
    computeAnnualTaxBreakdown,
} from "../utils/taxSlabs.js";
import { isValidPAN, normalisePAN } from "../utils/pan.js";
import NotificationService          from "../utils/NotificationService.js";
import emailService, { buildEmployeeAppUrl } from "../utils/emailService.js";
import { saveFile }                 from "../utils/fileStore.js";
import AdmZip                       from "adm-zip";

// ─── FY helpers ──────────────────────────────────────────────────────────────
// Indian financial year runs April → March. FY string is "YYYY-YY", e.g. "2025-26".
// Returns { startYear, endYear, monthPairs: [{month, year}, ...] } (12 entries Apr→Mar).
export const parseFY = (fy) => {
    if (!fy || typeof fy !== "string" || !/^\d{4}-\d{2}$/.test(fy))
        throw new Error("financialYear must be in 'YYYY-YY' format (e.g. '2025-26')");
    const startYear = parseInt(fy.slice(0, 4), 10);
    const endYear   = startYear + 1;
    const monthPairs = [];
    for (let m = 4; m <= 12; m++) monthPairs.push({ month: m, year: startYear });
    for (let m = 1; m <= 3; m++)  monthPairs.push({ month: m, year: endYear });
    return { startYear, endYear, monthPairs };
};

// Current FY based on today's date (used as default)
export const currentFY = () => {
    const now = new Date();
    const y = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
    return `${y}-${String(y + 1).slice(2)}`;
};

// Quarters within a FY (24Q quarterly TDS return). Q1=Apr-Jun, Q2=Jul-Sep, Q3=Oct-Dec, Q4=Jan-Mar.
const FY_QUARTERS = {
    Q1: { label: "Q1 (Apr-Jun)", months: [{ q: 4 }, { q: 5 }, { q: 6 }], yearOffset: 0 },
    Q2: { label: "Q2 (Jul-Sep)", months: [{ q: 7 }, { q: 8 }, { q: 9 }], yearOffset: 0 },
    Q3: { label: "Q3 (Oct-Dec)", months: [{ q: 10 }, { q: 11 }, { q: 12 }], yearOffset: 0 },
    Q4: { label: "Q4 (Jan-Mar)", months: [{ q: 1 }, { q: 2 }, { q: 3 }], yearOffset: 1 },
};

// ─── Auth helper ─────────────────────────────────────────────────────────────
// Admin (no req.ORGID) sees all; HR limited to their org tree.
const canAccessEmployee = async (req, empOrgId) => {
    if (!req.ORGID) return true;
    const allowed = await resolveScopedOrgIds(req);  // own tree ∪ grant — docs/ORG_SCOPE.md
    return allowed.has(empOrgId?.toString());
};

// ─── Section enums ──────────────────────────────────────────────────────────
// New regime blocks claim of these sections. MUST stay in lockstep with
// TaxDeclaration.controller.js NEW_REGIME_BLOCKED — otherwise HR/employee/payroll
// views diverge on which deductions apply. (80CCD1B is intentionally NOT blocked here,
// matching the controller.) HRA §10(13A) exemption is also unavailable under New.
const NEW_REGIME_BLOCKED = new Set(['80C', '80D', '24b', 'HRA', '80G', '80E', '80TTA', '80EEA']);
// All Chapter VI-A deduction sections we surface (matches TaxDeclaration.model.js enum, minus HRA
// which is a §10 salary exemption, not a Chapter VI-A deduction).
const CHAPTER_VIA_SECTIONS = ['80C', '80D', '80CCD1B', '24b', '80G', '80E', '80TTA', '80EEA'];
// Human-readable section descriptions for Form 16 / reports.
const SECTION_LABELS = {
    '80C':     '80C — Life Insurance / ELSS / PF / PPF / Home Loan Principal / Tuition',
    '80CCD1B': '80CCD(1B) — NPS Self Contribution (additional ₹50,000)',
    '80D':     '80D — Medical Insurance Premium',
    '24b':     '24(b) — Interest on Housing Loan (self-occupied)',
    '80G':     '80G — Donations to approved funds / charities',
    '80E':     '80E — Interest on Education Loan',
    '80TTA':   '80TTA — Interest on Savings Bank Account',
    '80EEA':   '80EEA — Additional Interest on Housing Loan (affordable housing)',
};
// Default caps used only when a TaxDeclaration doc doesn't carry its own .caps map (every doc should — see TaxDeclaration.model.js default).
// null = no statutory monetary cap (e.g. 80E education-loan interest, 80G donations — qualifying-amount rules apply instead).
const DEFAULT_SECTION_CAPS = {
    '80C': 150000, '80D': 100000, '80CCD1B': 50000, '24b': 200000,
    '80TTA': 10000, '80EEA': 150000, '80E': null, '80G': null,
};

// Read effective per-section caps from the declaration doc when available (the doc stores them at submission time).
const getEffectiveCaps = (declarationDoc) => {
    const docCaps = declarationDoc?.caps;
    if (!docCaps) return DEFAULT_SECTION_CAPS;
    // Mongoose Map → plain object
    const asObj = typeof docCaps.get === "function"
        ? Object.fromEntries(docCaps)
        : (docCaps.toJSON ? docCaps.toJSON() : { ...docCaps });
    return { ...DEFAULT_SECTION_CAPS, ...asObj };
};

// Resolve the regime to use for THIS report context. Precedence:
//   1. Explicit query param override
//   2. effectiveTaxRegime stored on the latest processed SalaryCalculation (source of truth for past payroll)
//   3. TaxDeclaration.taxRegime for this FY
//   4. Employee.taxRegimePreference
//   5. Org-level StatutoryConfig.taxRegime
//   6. "New" (current Indian default)
// `calcs` may be empty / undefined. `statutoryConfig` may be null.
const resolveRegime = ({ override, calcs, declaration, employee, statutoryConfig }) => {
    if (override === "Old" || override === "New") return override;
    if (Array.isArray(calcs) && calcs.length) {
        // Use the chronologically latest calc that recorded an effectiveTaxRegime.
        const sorted = [...calcs].sort((a, b) => (b.year - a.year) || (b.month - a.month));
        const fromCalc = sorted.map(c => c?.statutory?.effectiveTaxRegime).find(r => r === "Old" || r === "New");
        if (fromCalc) return fromCalc;
    }
    if (declaration?.taxRegime === "Old" || declaration?.taxRegime === "New") return declaration.taxRegime;
    if (employee?.taxRegimePreference === "Old" || employee?.taxRegimePreference === "New") return employee.taxRegimePreference;
    if (statutoryConfig?.taxRegime === "Old" || statutoryConfig?.taxRegime === "New") return statutoryConfig.taxRegime;
    return "New";
};

// Sum APPROVED deductions from a TaxDeclaration doc, using the doc's own caps.
// Returns a per-section map for every Chapter VI-A section + HRA + total.
// `total` is the deductible amount that reduces taxable income (excludes HRA — which is a §10
// salary exemption applied separately, and excludes 24b which is reported as a house-property loss
// but is folded into `total` here so the taxable-income arithmetic stays identical to payroll).
const sumDeclarationDeductions = (declarationDoc, regime) => {
    const caps = getEffectiveCaps(declarationDoc);
    const out  = {};
    for (const sec of CHAPTER_VIA_SECTIONS) out[sec] = 0;
    out.HRA = 0;
    out.total = 0;
    if (!declarationDoc?.declarations) return out;
    for (const item of declarationDoc.declarations) {
        const amt = item.approvedAmount || 0;
        if (regime === "New" && NEW_REGIME_BLOCKED.has(item.section)) continue;
        if (out[item.section] != null) out[item.section] += amt;
    }
    // Defensive cap-enforce (TaxDeclaration controller already enforces at write — this is a belt-and-braces check
    // for any legacy docs predating the cap-enforce logic). null cap = no monetary limit.
    for (const sec of Object.keys(caps)) {
        if (out[sec] != null && caps[sec] != null && out[sec] > caps[sec]) out[sec] = caps[sec];
    }
    // Deductible total = all Chapter VI-A sections (24b included — nets to the same taxable income
    // whether shown as a Ch VI-A deduction or a house-property loss). HRA is excluded (a §10 exemption).
    out.total = CHAPTER_VIA_SECTIONS.reduce((s, sec) => s + (out[sec] || 0), 0);
    return out;
};

// Look up the salary component flag from the SalaryCalculation breakdown. Schema persists {set, name, type, amount, masterValue}
// — the includeInPFBase / taxability flags live on the SalarySet master, not the breakdown copy. We name-match against
// commonly-used component names (configurable per org via SalarySet.name). HRA-specific components rarely have a structural flag,
// so name matching is industry-standard practice for HRA exemption calculators.
export const HRA_NAME_PATTERNS    = [/hra/i, /house\s*rent/i];
export const BASIC_NAME_PATTERNS  = [/^basic/i, /\bbasic\s+pay\b/i, /\bbasic\b/i];
export const DA_NAME_PATTERNS     = [/^da$/i, /dearness/i];
export const matchesAny = (name = "", patterns = []) => patterns.some(re => re.test(name));

// Aggregate SalaryCalculation rows over a FY's month pairs.
const aggregateFY = (calcs) =>
    calcs.reduce((a, c) => {
        const s = c.statutory || {};
        a.monthsProcessed   += 1;
        a.totalGross        += c.grossSalary             || 0;
        a.totalDeductions   += c.totalDeductions          || 0;
        a.totalNet          += c.finalPayableSalary       || 0;
        a.taxableReimb      += c.taxableReimbursementAmount || 0;
        a.pfEmployee        += s.pfEmployee              || 0;
        a.pfEmployer        += s.pfEmployer              || 0;
        a.esiEmployee       += s.esiEmployee             || 0;
        a.esiEmployer       += s.esiEmployer             || 0;
        a.pt                += s.pt                      || 0;
        a.tds               += s.tds                     || 0;
        a.totalEmpStatutory += s.totalEmployeeStatutory   || 0;
        a.perquisiteAmount  += s.perquisiteAmount         || 0;
        return a;
    }, {
        monthsProcessed: 0,
        totalGross: 0, totalDeductions: 0, totalNet: 0, taxableReimb: 0,
        pfEmployee: 0, pfEmployer: 0, esiEmployee: 0, esiEmployer: 0,
        pt: 0, tds: 0, totalEmpStatutory: 0, perquisiteAmount: 0,
    });

// ═════════════════════════════════════════════════════════════════════════════
// 1. TAX PROFILE
//    GET /api/v1/income-tax-report/profile/:employeeId?fy=2025-26
// ═════════════════════════════════════════════════════════════════════════════
export const HandleITRProfile = async (req, res) => {
    try {
        const { employeeId } = req.params;
        const fy = req.query.fy || currentFY();
        const { monthPairs, startYear, endYear } = parseFY(fy);

        const emp = await Employee.findById(employeeId)
            .populate("organizationID", "name logo")
            .populate("department",     "name")
            .populate("designation",    "name")
            .select([
                "firstname lastname empCode email contactnumber",
                "joiningDate dateOfBirth gender",
                "panNumber aadharNumber",
                "status role department designation organizationID",
                "taxRegimePreference",
                "profilePhoto",
            ].join(" "))
            .lean();

        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" });

        const empOrgId = emp.organizationID?._id?.toString() ?? emp.organizationID?.toString();
        if (!await canAccessEmployee(req, empOrgId))
            return res.status(403).json({ success: false, message: "Not authorized for this employee" });

        // Org-level statutory config — provides the regime fallback when employee hasn't elected one.
        const [calcs, declaration, statutoryConfig, activeDeputation] = await Promise.all([
            SalaryCalculation.find({ employee: employeeId, $or: monthPairs })
                .select("month year grossSalary totalDeductions finalPayableSalary taxableReimbursementAmount statutory")
                .lean(),
            TaxDeclaration.findOne({ employee: employeeId, financialYear: fy }).lean(),
            StatutoryConfig.findOne({ organizationID: empOrgId }).select("taxRegime").lean(),
            Deputation.findOne({ employee: employeeId, status: "Active" })
                .populate("hostOrganizationID", "name")
                .populate("payrollOrganizationID", "name")
                .lean(),
        ]);

        // Surface the deputation fact (works-at vs who-pays) only when it adds real information
        // beyond the home org already shown — never override which org counts as "home" here,
        // that's a data-model question, not a display one.
        const deputationInfo = activeDeputation ? {
            hostOrgName:    activeDeputation.hostOrganizationID?.name || null,
            payrollOrgName: activeDeputation.payrollOrganizationID?.name || null,
        } : null;

        const fyAgg = aggregateFY(calcs);

        // PAN validity — shared helper (utils/pan.js), same rule payroll §206AA uses.
        const pan = normalisePAN(emp.panNumber);
        const panValid = isValidPAN(pan);

        const effectiveRegime = resolveRegime({ calcs, declaration, employee: emp, statutoryConfig });

        logAction(req, "READ", "IncomeTaxReport", employeeId, "Profile", null, null,
            `IT report profile — ${emp.empCode} FY ${fy}`);

        return res.status(200).json({
            success: true,
            data: {
                employee: emp,
                deputation: deputationInfo,
                pan: {
                    value:   pan || null,
                    valid:   panValid,
                    missing: !pan,
                    note:    !pan ? "TDS will be deducted at higher rate (20%) under Sec 206AA" :
                             !panValid ? "PAN format appears invalid — verify before Form 24Q filing" : null,
                },
                financialYear:  fy,
                fyWindow:       { startYear, endYear, startMonth: 4, endMonth: 3 },
                fySummary:      fyAgg,
                taxRegime:           effectiveRegime,
                taxRegimePreference: emp.taxRegimePreference || null,
                orgDefaultRegime:    statutoryConfig?.taxRegime || null,
                declaration:    declaration ? {
                    _id: declaration._id,
                    status: declaration.status,
                    taxRegime: declaration.taxRegime,
                    totalDeclared: declaration.totalDeclared,
                    totalApproved: declaration.totalApproved,
                    submittedAt: declaration.submittedAt,
                    reviewedAt: declaration.reviewedAt,
                } : null,
            },
        });
    } catch (err) {
        console.error("[IncomeTaxReport/profile]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ═════════════════════════════════════════════════════════════════════════════
// 2. TDS SUMMARY (Month-wise for the FY)
//    GET /api/v1/income-tax-report/tds-summary/:employeeId?fy=2025-26
// ═════════════════════════════════════════════════════════════════════════════
export const HandleTDSSummary = async (req, res) => {
    try {
        const { employeeId } = req.params;
        const fy = req.query.fy || currentFY();
        const { monthPairs } = parseFY(fy);

        const emp = await Employee.findById(employeeId).select("organizationID empCode").lean();
        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" });
        if (!await canAccessEmployee(req, emp.organizationID?.toString()))
            return res.status(403).json({ success: false, message: "Not authorized" });

        const calcs = await SalaryCalculation.find({ employee: employeeId, $or: monthPairs })
            .select("month year grossSalary totalDeductions finalPayableSalary taxableReimbursementAmount statutory")
            .lean();

        // Pad with placeholder rows for months that haven't been processed yet, so the FY table
        // always shows 12 rows (Apr → Mar) and the UI doesn't need to know about Indian FY ordering.
        const byKey = new Map(calcs.map(c => [`${c.month}-${c.year}`, c]));
        const data = monthPairs.map(({ month, year }) => {
            const c = byKey.get(`${month}-${year}`);
            if (!c) return {
                month, year, processed: false,
                grossSalary: 0, taxableReimbursementAmount: 0,
                tds: 0, effectiveTaxRegime: null,
            };
            const s = c.statutory || {};
            return {
                month: c.month,
                year:  c.year,
                processed: true,
                grossSalary:                c.grossSalary || 0,
                taxableReimbursementAmount: c.taxableReimbursementAmount || 0,
                tds:                        s.tds || 0,
                pfEmployee:                 s.pfEmployee || 0,
                esiEmployee:                s.esiEmployee || 0,
                pt:                         s.pt || 0,
                effectiveTaxRegime:         s.effectiveTaxRegime || null,
                totalDeductions:            c.totalDeductions || 0,
                finalPayableSalary:         c.finalPayableSalary || 0,
            };
        });

        const totals = data.reduce((a, r) => {
            a.tds              += r.tds || 0;
            a.grossSalary      += r.grossSalary || 0;
            a.taxableReimb     += r.taxableReimbursementAmount || 0;
            a.pfEmployee       += r.pfEmployee || 0;
            a.esiEmployee      += r.esiEmployee || 0;
            a.pt               += r.pt || 0;
            a.totalDeductions  += r.totalDeductions || 0;
            a.finalPayable     += r.finalPayableSalary || 0;
            return a;
        }, { tds: 0, grossSalary: 0, taxableReimb: 0, pfEmployee: 0, esiEmployee: 0, pt: 0, totalDeductions: 0, finalPayable: 0 });

        const processedMonths = data.filter(r => r.processed).length;
        const remainingMonths = 12 - processedMonths;
        const avgMonthlyTDS   = processedMonths ? Math.round(totals.tds / processedMonths) : 0;
        const projectedAnnualTDS = totals.tds + (avgMonthlyTDS * remainingMonths);

        return res.status(200).json({
            success: true,
            data,
            meta: {
                financialYear: fy,
                processedMonths,
                remainingMonths,
                totals,
                avgMonthlyTDS,
                projectedAnnualTDS,
            },
        });
    } catch (err) {
        console.error("[IncomeTaxReport/tds-summary]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ═════════════════════════════════════════════════════════════════════════════
// 3. ANNUAL TAX COMPUTATION (Form 16 Part B worksheet)
//    GET /api/v1/income-tax-report/annual-computation/:employeeId?fy=2025-26&regime=Old|New
// ═════════════════════════════════════════════════════════════════════════════
export const HandleAnnualTaxComputation = async (req, res) => {
    try {
        const { employeeId } = req.params;
        const fy = req.query.fy || currentFY();
        parseFY(fy); // validate FY format

        const emp = await Employee.findById(employeeId)
            .populate("organizationID", "name")
            .select("firstname lastname empCode panNumber organizationID taxRegimePreference").lean();
        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" });
        const empOrgId = emp.organizationID?._id?.toString() ?? emp.organizationID?.toString();
        if (!await canAccessEmployee(req, empOrgId))
            return res.status(403).json({ success: false, message: "Not authorized" });

        // Single source of truth — same figure-set that feeds the Form 16 Part B certificate.
        const d = await computeForm16Figures(emp, fy, req);
        const { regime, agg } = d;

        logAction(req, "READ", "IncomeTaxReport", employeeId, "AnnualComputation", null, null,
            `IT annual computation — ${emp.empCode} FY ${fy} regime ${regime}`);

        // Map a figure-set → the worksheet shape the UI renders.
        const toWorksheet = (f) => {
            const chapterVIA = { total: f.chapterVIADeductible };
            for (const r of f.chapterVIARows) chapterVIA[r.section] = r.deductible;
            chapterVIA['24b'] = f.housePropertyLoss; // surfaced separately as a house-property loss
            return {
                salary17_1:             f.salary17_1,
                perquisite17_2:         f.perquisite17_2,
                profits17_3:            f.profits17_3,
                grossSalaryTotal:       f.grossSalary,
                previousEmployerSalary: f.prevSalary,
                exemptU10:              f.exemptU10Total,
                hraExempt:              f.hraExempt,
                balanceAfterExempt:     f.balanceAfterExempt,
                standardDeduction:      f.stdDed,
                entertainmentAllowance: f.entertainment16ii,
                professionalTax:        f.professionalTax,
                sec16Total:             f.sec16Total,
                incomeChargeableSalaries: f.incomeChargeableSalaries,
                housePropertyLoss:      f.housePropertyLoss,
                otherIncome:            f.otherIncome,
                grossTotalIncome:       f.grossTotalIncome,
                chapterVIARows:         f.chapterVIARows,
                chapterVIA,
                chapterVIADeductible:   f.chapterVIADeductible,
                taxableIncome:          f.taxableIncome,
                tax:                    f.tax,
                relief89:               f.relief89,
                netTaxPayable:          f.netTaxPayable,
                tdsDeductedYTD:         f.tdsDeducted,
                previousEmployerTDS:    f.prevTDS,
                tdsCredit:              f.tdsCredit,
                balanceTaxPayable:      f.balanceTaxPayable,
                expectedRefund:         f.expectedRefund,
                projectedMonthlyTDS:    f.projectedMonthlyTDS,
            };
        };

        const worksheet = {
            ...toWorksheet(d), // d = ACTUAL (top-level)
            // ── Legacy keys (kept so existing UI keeps working) ──
            grossSalary:          agg.totalGross,
            taxableReimbursement: agg.taxableReimb,
            perquisiteValue:      agg.perquisiteAmount,
            annualGrossIncome:    d.grossSalary,
        };
        const projectedWorksheet = toWorksheet(d.projected);

        return res.status(200).json({
            success: true,
            data: {
                employee: {
                    _id: emp._id, empCode: emp.empCode,
                    name: `${emp.firstname || ""} ${emp.lastname || ""}`.trim(),
                    pan: emp.panNumber || null,
                    organization: emp.organizationID?.name || null,
                },
                financialYear: fy,
                regime,
                monthsProcessed: d.monthsProcessed,
                isPartialYear:   d.isPartialYear,   // true when 1–11 months processed (projection differs from actual)
                worksheet,                          // ACTUAL (YTD)
                projectedWorksheet,                 // PROJECTED (annualised run-rate)
                declarationStatus: d.declaration?.status || "Not Filed",
            },
        });
    } catch (err) {
        console.error("[IncomeTaxReport/annual-computation]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ═════════════════════════════════════════════════════════════════════════════
// 4. FORM 24Q (Quarterly TDS Return)
//    GET /api/v1/income-tax-report/form-24q/:employeeId?fy=2025-26&quarter=Q1|Q2|Q3|Q4
// ═════════════════════════════════════════════════════════════════════════════
export const HandleForm24Q = async (req, res) => {
    try {
        const { employeeId } = req.params;
        const fy = req.query.fy || currentFY();
        const quarter = req.query.quarter; // optional — if omitted, returns all 4 quarters
        const { startYear, endYear } = parseFY(fy);

        const emp = await Employee.findById(employeeId)
            .select("firstname lastname empCode panNumber organizationID").lean();
        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" });
        if (!await canAccessEmployee(req, emp.organizationID?.toString()))
            return res.status(403).json({ success: false, message: "Not authorized" });

        const buildQuarterPairs = (qKey) => {
            const q = FY_QUARTERS[qKey];
            if (!q) return null;
            const yr = q.yearOffset === 0 ? startYear : endYear;
            return q.months.map(m => ({ month: m.q, year: yr }));
        };

        const fetchQuarter = async (qKey) => {
            const pairs = buildQuarterPairs(qKey);
            if (!pairs) return null;
            const calcs = await SalaryCalculation.find({ employee: employeeId, $or: pairs })
                .select("month year grossSalary taxableReimbursementAmount statutory")
                .lean();
            const rows = pairs.map(({ month, year }) => {
                const c = calcs.find(x => x.month === month && x.year === year);
                if (!c) return { month, year, processed: false, grossSalary: 0, taxableReimbursementAmount: 0, tds: 0 };
                return {
                    month, year, processed: true,
                    grossSalary: c.grossSalary || 0,
                    taxableReimbursementAmount: c.taxableReimbursementAmount || 0,
                    tds: c.statutory?.tds || 0,
                };
            });
            const totals = rows.reduce((a, r) => ({
                grossSalary: a.grossSalary + (r.grossSalary || 0),
                taxableReimbursement: a.taxableReimbursement + (r.taxableReimbursementAmount || 0),
                tds: a.tds + (r.tds || 0),
            }), { grossSalary: 0, taxableReimbursement: 0, tds: 0 });
            return {
                quarter: qKey,
                label:   FY_QUARTERS[qKey].label,
                rows,
                totals,
            };
        };

        const quartersToFetch = quarter ? [quarter] : ["Q1", "Q2", "Q3", "Q4"];
        const data = (await Promise.all(quartersToFetch.map(fetchQuarter))).filter(Boolean);

        const yearlyTotals = data.reduce((a, q) => ({
            grossSalary: a.grossSalary + q.totals.grossSalary,
            taxableReimbursement: a.taxableReimbursement + q.totals.taxableReimbursement,
            tds: a.tds + q.totals.tds,
        }), { grossSalary: 0, taxableReimbursement: 0, tds: 0 });

        return res.status(200).json({
            success: true,
            data,
            meta: {
                financialYear: fy,
                quarter: quarter || "ALL",
                employee: {
                    _id: emp._id, empCode: emp.empCode,
                    name: `${emp.firstname || ""} ${emp.lastname || ""}`.trim(),
                    pan: emp.panNumber || null,
                },
                yearlyTotals,
            },
        });
    } catch (err) {
        console.error("[IncomeTaxReport/form-24q]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ═════════════════════════════════════════════════════════════════════════════
// 5. INVESTMENT DECLARATION (Section-wise utilization)
//    GET /api/v1/income-tax-report/investment-declaration/:employeeId?fy=2025-26
// ═════════════════════════════════════════════════════════════════════════════
export const HandleInvestmentDeclaration = async (req, res) => {
    try {
        const { employeeId } = req.params;
        const fy = req.query.fy || currentFY();

        const emp = await Employee.findById(employeeId)
            .select("firstname lastname empCode organizationID").lean();
        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" });
        if (!await canAccessEmployee(req, emp.organizationID?.toString()))
            return res.status(403).json({ success: false, message: "Not authorized" });

        const declaration = await TaxDeclaration.findOne({ employee: employeeId, financialYear: fy }).lean();

        // Build section-wise rollup (declared / approved / cap / utilization%) using the
        // declaration doc's stored caps when present — falls back to current defaults.
        const effectiveCaps = getEffectiveCaps(declaration);
        const sections = ['80C', '80D', '80CCD1B', '24b', 'HRA'];
        const rollup = sections.map(section => {
            const items = (declaration?.declarations || []).filter(d => d.section === section);
            const declared = items.reduce((s, i) => s + (i.declaredAmount || 0), 0);
            const approved = items.reduce((s, i) => s + (i.approvedAmount || 0), 0);
            const cap = effectiveCaps[section] ?? null;
            return {
                section,
                cap,
                declared,
                approved,
                items,
                utilization: cap ? Math.round((approved / cap) * 100) : null,
                proofStatusCounts: items.reduce((a, i) => {
                    a[i.proofStatus] = (a[i.proofStatus] || 0) + 1;
                    return a;
                }, {}),
            };
        });

        const totals = rollup.reduce((a, r) => {
            a.totalDeclared += r.declared;
            a.totalApproved += r.approved;
            return a;
        }, { totalDeclared: 0, totalApproved: 0 });

        return res.status(200).json({
            success: true,
            data: {
                declaration: declaration || null,
                sections: rollup,
                totals,
                regime: declaration?.taxRegime || null,
                status: declaration?.status   || "Not Filed",
                financialYear: fy,
            },
        });
    } catch (err) {
        console.error("[IncomeTaxReport/investment-declaration]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ═════════════════════════════════════════════════════════════════════════════
// 6. TAX REGIME COMPARISON (Old vs New)
//    GET /api/v1/income-tax-report/regime-comparison/:employeeId?fy=2025-26
// ═════════════════════════════════════════════════════════════════════════════
export const HandleRegimeComparison = async (req, res) => {
    try {
        const { employeeId } = req.params;
        const fy = req.query.fy || currentFY();
        const { monthPairs } = parseFY(fy);

        const emp = await Employee.findById(employeeId)
            .select("firstname lastname empCode organizationID taxRegimePreference").lean();
        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" });
        const empOrgId = emp.organizationID?.toString();
        if (!await canAccessEmployee(req, empOrgId))
            return res.status(403).json({ success: false, message: "Not authorized" });

        const [calcs, declaration, statutoryConfig] = await Promise.all([
            SalaryCalculation.find({ employee: employeeId, $or: monthPairs })
                .select("month year grossSalary taxableReimbursementAmount statutory").lean(),
            TaxDeclaration.findOne({ employee: employeeId, financialYear: fy }).lean(),
            StatutoryConfig.findOne({ organizationID: empOrgId }).select("taxRegime").lean(),
        ]);
        const grossYTD = calcs.reduce((s, c) => s + (c.grossSalary || 0) + (c.taxableReimbursementAmount || 0), 0);

        // Annualize if FY is mid-flight: projected = grossYTD × 12 / monthsProcessed.
        // When FY hasn't started running yet (no calcs), projection = 0 and the worksheet shows zero tax.
        const monthsProcessed = calcs.length;
        const projectedAnnualGross = monthsProcessed ? Math.round((grossYTD / monthsProcessed) * 12) : 0;

        // OLD regime view — uses Old's standard deduction + Ch VI-A
        const taxCfgReg = await getTaxConfig(fy);
        const oldSections = sumDeclarationDeductions(declaration, "Old");
        const oldTaxable = Math.max(0, projectedAnnualGross - (taxCfgReg.standardDeduction.Old ?? STANDARD_DEDUCTION.Old) - oldSections.total);
        const oldTax     = computeAnnualTaxBreakdown(oldTaxable, "Old", taxCfgReg);

        // NEW regime view — only standard deduction (Ch VI-A items blocked except 80CCD2 which we don't track)
        const newTaxable = Math.max(0, projectedAnnualGross - (taxCfgReg.standardDeduction.New ?? STANDARD_DEDUCTION.New));
        const newTax     = computeAnnualTaxBreakdown(newTaxable, "New", taxCfgReg);

        const recommendation = oldTax.totalTax < newTax.totalTax ? "Old" :
                               newTax.totalTax < oldTax.totalTax ? "New" : "Either";
        const annualSavings  = Math.abs(oldTax.totalTax - newTax.totalTax);

        return res.status(200).json({
            success: true,
            data: {
                employee: {
                    _id: emp._id, empCode: emp.empCode,
                    name: `${emp.firstname || ""} ${emp.lastname || ""}`.trim(),
                    currentRegime: resolveRegime({ calcs, declaration, employee: emp, statutoryConfig }),
                },
                financialYear: fy,
                projectedAnnualGross,
                monthsProcessed,
                old: {
                    standardDeduction: STANDARD_DEDUCTION.Old,
                    chapterVIA: oldSections,
                    taxableIncome: oldTaxable,
                    tax: oldTax,
                },
                new: {
                    standardDeduction: STANDARD_DEDUCTION.New,
                    chapterVIA: { '80C': 0, '80D': 0, '80CCD1B': 0, '24b': 0, total: 0 },
                    taxableIncome: newTaxable,
                    tax: newTax,
                },
                recommendation,
                annualSavings,
                takeHomeImpact: annualSavings, // post-tax in-hand difference for the year
            },
        });
    } catch (err) {
        console.error("[IncomeTaxReport/regime-comparison]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ═════════════════════════════════════════════════════════════════════════════
// 7. HRA EXEMPTION COMPUTATION
//    GET /api/v1/income-tax-report/hra-exemption/:employeeId?fy=2025-26&rentPaid=<monthly>&metro=true|false
// ═════════════════════════════════════════════════════════════════════════════
// Min-of:
//   a) Actual HRA received
//   b) 50% of Basic (metro) or 40% (non-metro)
//   c) Rent paid − 10% of Basic
export const HandleHRAExemption = async (req, res) => {
    try {
        const { employeeId } = req.params;
        const fy = req.query.fy || currentFY();
        const { monthPairs } = parseFY(fy);
        const monthlyRent = Number(req.query.rentPaid) || 0;
        const isMetro     = req.query.metro === "true";

        const emp = await Employee.findById(employeeId)
            .select("firstname lastname empCode organizationID").lean();
        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" });
        if (!await canAccessEmployee(req, emp.organizationID?.toString()))
            return res.status(403).json({ success: false, message: "Not authorized" });

        const calcs = await SalaryCalculation.find({ employee: employeeId, $or: monthPairs })
            .select("month year salarySetsBreakdown").lean();

        // Tally Basic + DA + HRA from the persisted breakdown. The breakdown stores
        // {set, name, type, amount, masterValue} — only `name` carries identity, so we
        // match against component-name patterns. SalarySet master flags (includeInPFBase etc.)
        // are NOT denormalized onto the breakdown, so name-matching is the practical path.
        let totalBasic = 0, totalDA = 0, totalHRA = 0;
        const matchedComponents = new Set();
        for (const c of calcs) {
            for (const item of (c.salarySetsBreakdown || [])) {
                if (item.type !== "Earning") continue;
                const name = item.name || "";
                if      (matchesAny(name, HRA_NAME_PATTERNS))   { totalHRA   += item.amount || 0; matchedComponents.add(name); }
                else if (matchesAny(name, DA_NAME_PATTERNS))    { totalDA    += item.amount || 0; matchedComponents.add(name); }
                else if (matchesAny(name, BASIC_NAME_PATTERNS)) { totalBasic += item.amount || 0; matchedComponents.add(name); }
            }
        }

        const basicPlusDA = totalBasic + totalDA;
        const cityPct     = isMetro ? 0.50 : 0.40;
        const annualRent  = monthlyRent * 12;

        const a = totalHRA;
        const b = Math.round(basicPlusDA * cityPct);
        const c = Math.max(0, annualRent - Math.round(basicPlusDA * 0.10));
        const hraExempt   = Math.min(a, b, c);
        const hraTaxable  = Math.max(0, totalHRA - hraExempt);

        return res.status(200).json({
            success: true,
            data: {
                financialYear: fy,
                basic: totalBasic,
                da:    totalDA,
                basicPlusDA,
                hraReceived: totalHRA,
                monthlyRent,
                annualRent,
                isMetro,
                comparison: {
                    actualHRA:                 a,
                    fiftyOrFortyPctOfBasicDA:  b,
                    rentMinus10PctOfBasicDA:   c,
                },
                hraExempt,
                hraTaxable,
                matchedComponents: Array.from(matchedComponents),
                warning: (totalBasic === 0 && totalHRA === 0)
                    ? "No Basic or HRA component matched in this employee's salary breakdown — HRA exemption cannot be computed. Check SalarySet names."
                    : null,
                note: monthlyRent === 0
                    ? "Enter monthly rent paid to compute HRA exemption (Sec 10(13A))."
                    : `HRA exemption = min(actual HRA, ${isMetro ? "50%" : "40%"} of Basic+DA, rent − 10% of Basic+DA)`,
            },
        });
    } catch (err) {
        console.error("[IncomeTaxReport/hra-exemption]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ═════════════════════════════════════════════════════════════════════════════
// 8. YEAR-ON-YEAR COMPARISON
//    GET /api/v1/income-tax-report/year-on-year/:employeeId?years=3
// ═════════════════════════════════════════════════════════════════════════════
export const HandleYearOnYear = async (req, res) => {
    try {
        const { employeeId } = req.params;
        const yearsBack = Math.min(7, Math.max(1, parseInt(req.query.years || "3", 10)));

        const emp = await Employee.findById(employeeId)
            .select("firstname lastname empCode organizationID").lean();
        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" });
        if (!await canAccessEmployee(req, emp.organizationID?.toString()))
            return res.status(403).json({ success: false, message: "Not authorized" });

        const now      = new Date();
        const currStart = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
        const fys = Array.from({ length: yearsBack }, (_, i) => {
            const y = currStart - i;
            return `${y}-${String(y + 1).slice(2)}`;
        });

        const rows = [];
        for (const fy of fys) {
            const { monthPairs } = parseFY(fy);
            const calcs = await SalaryCalculation.find({ employee: employeeId, $or: monthPairs })
                .select("grossSalary totalDeductions finalPayableSalary taxableReimbursementAmount statutory").lean();
            const agg  = aggregateFY(calcs);
            const declaration = await TaxDeclaration.findOne({ employee: employeeId, financialYear: fy })
                .select("taxRegime totalApproved status").lean();
            rows.push({
                financialYear:     fy,
                monthsProcessed:   agg.monthsProcessed,
                annualGross:       agg.totalGross + agg.taxableReimb,
                totalDeductions:   agg.totalDeductions,
                netPaid:           agg.totalNet,
                tds:               agg.tds,
                pfEmployee:        agg.pfEmployee,
                esiEmployee:       agg.esiEmployee,
                pt:                agg.pt,
                taxRegime:         declaration?.taxRegime || null,
                declarationStatus: declaration?.status    || "Not Filed",
                chapterVIAApproved:declaration?.totalApproved || 0,
            });
        }

        // YOY deltas
        const withDeltas = rows.map((r, i) => {
            const prev = rows[i + 1]; // older year
            const delta = (key) => prev ? r[key] - prev[key] : null;
            const pct   = (key) => prev && prev[key] ? Math.round(((r[key] - prev[key]) / prev[key]) * 100) : null;
            return {
                ...r,
                yoy: prev ? {
                    grossDelta:     delta("annualGross"),
                    grossDeltaPct:  pct("annualGross"),
                    tdsDelta:       delta("tds"),
                    tdsDeltaPct:    pct("tds"),
                    netDelta:       delta("netPaid"),
                    netDeltaPct:    pct("netPaid"),
                } : null,
            };
        });

        return res.status(200).json({
            success: true,
            data: withDeltas,
            meta: { yearsBack, employee: { _id: emp._id, empCode: emp.empCode, name: `${emp.firstname || ""} ${emp.lastname || ""}`.trim() } },
        });
    } catch (err) {
        console.error("[IncomeTaxReport/year-on-year]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ═════════════════════════════════════════════════════════════════════════════
// 9. PAN COMPLIANCE (org-level audit)
//    GET /api/v1/income-tax-report/pan-compliance?organizationID=<id>
// ═════════════════════════════════════════════════════════════════════════════
// Lists employees with missing or malformed PAN — these will attract Sec 206AA
// higher TDS (20%) on every salary credit.
export const HandlePANCompliance = async (req, res) => {
    try {
        const { organizationID } = req.query;

        const orgFilter = {};
        if (organizationID) {
            if (req.ORGID) {
                const allowed = await resolveScopedOrgIds(req);  // own tree ∪ grant — docs/ORG_SCOPE.md
                if (!allowed.has(organizationID.toString()))
                    return res.status(403).json({ success: false, message: "Not authorized for this organization" });
            }
            orgFilter.organizationID = organizationID;
        } else if (req.ORGID) {
            orgFilter.organizationID = { $in: [...(await resolveScopedOrgIds(req))] };  // own tree ∪ grant — docs/ORG_SCOPE.md
        }

        const employees = await Employee.find({ ...orgFilter, status: "Active" })
            .populate("organizationID", "name")
            .populate("department",     "name")
            .populate("designation",    "name")
            .select("firstname lastname empCode panNumber organizationID department designation")
            .lean();
        await fillDeputedHostFields(employees);

        const data = employees.map(emp => {
            const pan = normalisePAN(emp.panNumber);
            const valid = isValidPAN(pan);
            return {
                _id:          emp._id,
                empCode:      emp.empCode,
                firstname:    emp.firstname,
                lastname:     emp.lastname,
                pan:          pan || null,
                panValid:     valid,
                panMissing:   !pan,
                organization: emp.organizationID?.name || null,
                department:   emp.department?.name || null,
                designation:  emp.designation?.name || null,
                risk:         !pan ? "Missing PAN — TDS @20% (Sec 206AA)" :
                              !valid ? "Invalid PAN format — flagged for 24Q" : "OK",
            };
        });

        const summary = {
            total:       data.length,
            missing:     data.filter(d => d.panMissing).length,
            invalid:     data.filter(d => !d.panMissing && !d.panValid).length,
            compliant:   data.filter(d => d.panValid).length,
        };

        return res.status(200).json({
            success: true,
            data,
            meta: { summary },
        });
    } catch (err) {
        console.error("[IncomeTaxReport/pan-compliance]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ═════════════════════════════════════════════════════════════════════════════
// 10. BULK MULTI-EMPLOYEE INCOME-TAX SUMMARY
//    GET /api/v1/income-tax-report/bulk-summary?employeeIds=a,b,c&fy=2025-26
//    or       ?organizationID=<id>&allInOrg=1&fy=2025-26
// ═════════════════════════════════════════════════════════════════════════════
export const HandleITRBulkSummary = async (req, res) => {
    try {
        const { employeeIds, organizationID, allInOrg } = req.query;
        const fy = req.query.fy || currentFY();
        const { monthPairs } = parseFY(fy);
        const bulkTaxCfg = await getTaxConfig(fy);

        // Owner-facing list controls. `all=1` bypasses paging entirely — the Excel export
        // must contain every employee, not just the page currently on screen.
        const wantAll   = req.query.all === "1" || req.query.all === "true";
        const page      = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit     = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 25));
        const search    = (req.query.search || "").trim().toLowerCase();
        const SORTABLE  = new Set([
            "tdsPaidYTD", "annualGross", "projectedAnnualGross", "projectedAnnualTax",
            "projectedMonthlyTDS", "taxableIncome", "balancePayable", "expectedRefund",
            "monthsProcessed", "name",
        ]);
        const sortBy    = SORTABLE.has(req.query.sortBy) ? req.query.sortBy : "tdsPaidYTD";
        const sortDir   = req.query.sortDir === "asc" ? 1 : -1;

        let ids = [];
        if (allInOrg === "1" || allInOrg === "true") {
            if (!organizationID)
                return res.status(400).json({ success: false, message: "organizationID required with allInOrg" });
            if (req.ORGID) {
                const allowed = await resolveScopedOrgIds(req);  // own tree ∪ grant — docs/ORG_SCOPE.md
                if (!allowed.has(organizationID.toString()))
                    return res.status(403).json({ success: false, message: "Not authorized for this organization" });
            }
            // Parent-org rollup: include the picked org + every descendant org.
            const orgDescendants = await fetchDescendantOrganizationIds(organizationID);
            const orgScope = [organizationID, ...orgDescendants];
            const list = await Employee.find({ organizationID: { $in: orgScope }, status: "Active" }).select("_id").lean();
            ids = list.map(e => e._id.toString());
        } else {
            if (!employeeIds)
                return res.status(400).json({ success: false, message: "employeeIds required" });
            ids = employeeIds.split(",").map(s => s.trim()).filter(Boolean);
        }
        if (!ids.length)
            return res.status(200).json({ success: true, data: [], meta: { records: 0, totals: {}, financialYear: fy } });

        const employees = await Employee.find({ _id: { $in: ids } })
            .populate("organizationID", "name")
            .populate("department",     "name")
            .populate("designation",    "name")
            .select("firstname lastname empCode panNumber organizationID department designation status taxRegimePreference")
            .lean();
        await fillDeputedHostFields(employees);

        const allowed = [];
        for (const e of employees) {
            const orgId = e.organizationID?._id?.toString() ?? e.organizationID?.toString();
            if (await canAccessEmployee(req, orgId)) allowed.push(e);
        }
        if (!allowed.length)
            return res.status(403).json({ success: false, message: "Not authorized for any of the selected employees" });

        const allowedIds = allowed.map(e => e._id);
        // Org-level statutory configs — keyed by org id to provide regime fallback per employee.
        const uniqueOrgIds = [...new Set(allowed.map(e =>
            e.organizationID?._id?.toString() ?? e.organizationID?.toString()
        ).filter(Boolean))];

        const [calcs, declarations, statutoryConfigs] = await Promise.all([
            SalaryCalculation.find({ employee: { $in: allowedIds }, $or: monthPairs })
                .select("employee month year grossSalary totalDeductions finalPayableSalary taxableReimbursementAmount statutory")
                .lean(),
            TaxDeclaration.find({ employee: { $in: allowedIds }, financialYear: fy })
                .select("employee taxRegime status totalApproved totalDeclared declarations caps")
                .lean(),
            StatutoryConfig.find({ organizationID: { $in: uniqueOrgIds } }).select("organizationID taxRegime").lean(),
        ]);

        const byEmp = new Map();
        for (const c of calcs) {
            const k = c.employee.toString();
            if (!byEmp.has(k)) byEmp.set(k, []);
            byEmp.get(k).push(c);
        }
        const declByEmp = new Map(declarations.map(d => [d.employee.toString(), d]));
        const configByOrg = new Map(statutoryConfigs.map(c => [c.organizationID.toString(), c]));

        const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
        const data = allowed.map(emp => {
            const rows = byEmp.get(emp._id.toString()) || [];
            const agg  = aggregateFY(rows);
            const decl = declByEmp.get(emp._id.toString());
            const orgIdStr = emp.organizationID?._id?.toString() ?? emp.organizationID?.toString();
            const statutoryConfig = configByOrg.get(orgIdStr) || null;
            const regime = resolveRegime({ calcs: rows, declaration: decl, employee: emp, statutoryConfig });
            const sections = sumDeclarationDeductions(decl, regime);
            const annualGross = agg.totalGross + agg.taxableReimb;
            const stdDed = (bulkTaxCfg?.standardDeduction?.[regime]) ?? STANDARD_DEDUCTION[regime] ?? STANDARD_DEDUCTION.New;
            const taxableIncome = Math.max(0, annualGross - stdDed - sections.total);
            const tax = computeAnnualTaxBreakdown(taxableIncome, regime, bulkTaxCfg);
            // ── Projected (annualised run-rate) — meaningful mid-year when only some months are processed.
            const factor = (agg.monthsProcessed > 0 && agg.monthsProcessed < 12) ? (12 / agg.monthsProcessed) : 1;
            const projectedAnnualGross  = Math.round(annualGross * factor);
            const projTaxable           = Math.max(0, projectedAnnualGross - stdDed - sections.total);
            const projTax               = computeAnnualTaxBreakdown(projTaxable, regime, bulkTaxCfg);
            const remaining             = (12 - agg.monthsProcessed) > 0 ? (12 - agg.monthsProcessed) : 12;
            const projectedMonthlyTDS   = Math.round(Math.max(0, projTax.totalTax - agg.tds) / remaining);
            const pan = (emp.panNumber || "").toUpperCase().trim();
            return {
                employee: {
                    _id:          emp._id,
                    empCode:      emp.empCode,
                    firstname:    emp.firstname,
                    lastname:     emp.lastname,
                    organization: emp.organizationID?.name || null,
                    department:   emp.department?.name     || null,
                    designation:  emp.designation?.name    || null,
                    status:       emp.status,
                },
                pan:                pan || null,
                panValid:           pan ? PAN_REGEX.test(pan) : false,
                regime,
                declarationStatus:  decl?.status || "Not Filed",
                monthsProcessed:    agg.monthsProcessed,
                annualGross,
                standardDeduction:  stdDed,
                chapterVIAApproved: sections.total,
                taxableIncome,
                annualTaxLiability: tax.totalTax,        // ACTUAL (based on processed months)
                projectedAnnualGross,                    // annualised run-rate gross
                projectedAnnualTax: projTax.totalTax,    // tax on the projected annual income
                // Monthly instalment payroll deducts = (projected annual tax − TDS paid) ÷ months left.
                projectedMonthlyTDS,
                tdsPaidYTD:         agg.tds,
                balancePayable:     Math.max(0, tax.totalTax - agg.tds),
                expectedRefund:     Math.max(0, agg.tds - tax.totalTax),
            };
        });

        const totals = data.reduce((a, r) => {
            a.annualGross        += r.annualGross;
            a.chapterVIAApproved += r.chapterVIAApproved;
            a.taxableIncome      += r.taxableIncome;
            a.annualTaxLiability += r.annualTaxLiability;
            a.projectedAnnualGross += r.projectedAnnualGross;
            a.projectedAnnualTax += r.projectedAnnualTax;
            a.projectedMonthlyTDS += r.projectedMonthlyTDS;
            a.tdsPaidYTD         += r.tdsPaidYTD;
            a.balancePayable     += r.balancePayable;
            a.expectedRefund     += r.expectedRefund;
            return a;
        }, { annualGross: 0, chapterVIAApproved: 0, taxableIncome: 0, annualTaxLiability: 0, projectedAnnualGross: 0, projectedAnnualTax: 0, projectedMonthlyTDS: 0, tdsPaidYTD: 0, balancePayable: 0, expectedRefund: 0 });

        // ── Company-wide month-wise rollup ───────────────────────────────────────
        // The salary rows already loaded above, regrouped by period instead of by employee,
        // so the Owner's monthly view costs no extra query.
        //
        // `processed` is the load-bearing flag: a month nobody has been paid for yet must
        // render as PENDING, never as ₹0. An unrun month drawn as a zero bar reads as "TDS
        // collapsed that month" — the same misreading a phantom 100%-LOP record once produced
        // on the per-employee table.
        const monthlyIndex = new Map(
            monthPairs.map(({ month, year }) => [`${month}-${year}`, {
                month, year, tds: 0, gross: 0, employeeCount: 0, processed: false,
            }])
        );
        for (const c of calcs) {
            const bucket = monthlyIndex.get(`${c.month}-${c.year}`);
            if (!bucket) continue;
            bucket.tds           += c.statutory?.tds || 0;
            bucket.gross         += (c.grossSalary || 0) + (c.taxableReimbursementAmount || 0);
            bucket.employeeCount += 1;
            bucket.processed      = true;
        }
        const monthly = monthPairs.map(({ month, year }) => {
            const b = monthlyIndex.get(`${month}-${year}`);
            return { ...b, tds: Math.round(b.tds), gross: Math.round(b.gross) };
        });

        // `totals` and `monthly` are computed across the FULL employee set. Only the rows
        // handed back are narrowed below, so the KPI tiles stay correct while paging.
        const totalRecords = data.length;
        let rows = data;
        if (search) {
            rows = rows.filter(r => {
                const e = r.employee || {};
                return [
                    `${e.firstname || ""} ${e.lastname || ""}`, e.empCode, r.pan,
                    e.department, e.designation, e.organization,
                ].some(v => (v || "").toString().toLowerCase().includes(search));
            });
        }
        const nameOf = (r) => `${r.employee?.firstname || ""} ${r.employee?.lastname || ""}`.trim().toLowerCase();
        rows = [...rows].sort((a, b) => sortBy === "name"
            ? nameOf(a).localeCompare(nameOf(b)) * sortDir
            : ((a[sortBy] || 0) - (b[sortBy] || 0)) * sortDir);

        const matched    = rows.length;
        const totalPages = wantAll ? 1 : Math.max(1, Math.ceil(matched / limit));
        const safePage   = wantAll ? 1 : Math.min(page, totalPages);
        if (!wantAll) rows = rows.slice((safePage - 1) * limit, safePage * limit);

        logAction(req, "READ", "IncomeTaxReport", null, "BulkSummary", null, null,
            `IT bulk — ${totalRecords} employee(s) FY ${fy}`);

        return res.status(200).json({
            success: true,
            data: rows,
            meta: {
                financialYear: fy,
                records:       totalRecords,   // full set — drives the "Employees" KPI
                matched,                       // after search, before paging
                returned:      rows.length,
                page:          safePage,
                limit:         wantAll ? matched : limit,
                totalPages,
                sortBy,
                sortDir:       sortDir === 1 ? "asc" : "desc",
                totals,
                monthly,
            },
        });
    } catch (err) {
        console.error("[IncomeTaxReport/bulk-summary]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ═════════════════════════════════════════════════════════════════════════════
// FORM 16 — Part A (TRACES upload) + Part B (HRMS-generated salary annexure)
// ═════════════════════════════════════════════════════════════════════════════

// ── Helper: SINGLE SOURCE OF TRUTH for the annual Form 16 Part B figure-set ──
// Produces the full ITD-notified numbered computation. Consumed by the Form 16 HTML
// renderer, the Annual Computation report tab, Form 24Q Annexure II, and the employee
// self-service /me endpoints — so all views foot to the identical taxable income & tax.
//
// This is the AUTHORITATIVE annual reconciliation: it applies HRA §10(13A) exemption,
// Professional Tax §16(iii), §24(b) house-property loss, previous-employer income (Form 12B),
// and every Chapter VI-A section. Any difference between this and the sum of monthly TDS
// surfaces (correctly) as the refund / balance-payable line — exactly like a real Form 16.
export const computeForm16Figures = async (emp, fy, req) => {
    const { monthPairs } = parseFY(fy);
    const empOrgId = emp.organizationID?._id?.toString() ?? emp.organizationID?.toString();
    const [calcs, declaration, statutoryConfig] = await Promise.all([
        SalaryCalculation.find({ employee: emp._id, $or: monthPairs })
            .select("month year grossSalary totalDeductions finalPayableSalary taxableReimbursementAmount statutory")
            .lean(),
        TaxDeclaration.findOne({ employee: emp._id, financialYear: fy }).lean(),
        StatutoryConfig.findOne({ organizationID: empOrgId }).select("taxRegime").lean(),
    ]);
    const agg    = aggregateFY(calcs);
    const regime = resolveRegime({ override: req?.query?.regime, calcs, declaration, employee: emp, statutoryConfig });
    const taxCfg = await getTaxConfig(fy);
    const stdDed = taxCfg.standardDeduction?.[regime] ?? STANDARD_DEDUCTION[regime] ?? STANDARD_DEDUCTION.New;
    const sectionWise = sumDeclarationDeductions(declaration, regime);
    const monthsProcessed = agg.monthsProcessed;

    // ── Non-scaled (annual) figures — same for Actual and Projected ──
    // 1(e) Previous-employer income (Form 12B) — counted only when HR-verified.
    const pe = declaration?.previousEmployer;
    const prevSalary = (pe?.enabled && pe?.verifiedByHR) ? (pe.grossSalary || 0) : 0;
    const prevTDS    = (pe?.enabled && pe?.verifiedByHR) ? (pe.tdsDeducted || 0) : 0;
    // 2. Allowances exempt u/s 10 (HRA §10(13A) — Old regime only) — declaration is annual.
    const hraItem   = (declaration?.declarations || []).find(d => d.section === 'HRA');
    const hraExempt = (regime === 'Old' && hraItem) ? (hraItem.approvedAmount || hraItem.hraComputedExemption || 0) : 0;
    const exemptU10Total = hraExempt;
    // 6. House-property loss (§24b) + Chapter VI-A — declaration is annual, NOT run-rate.
    const housePropertyLoss = sectionWise['24b'] || 0;
    const chapterVIARows = CHAPTER_VIA_SECTIONS
        .filter(sec => sec !== '24b')
        .map(sec => ({ section: sec, label: SECTION_LABELS[sec] || sec, deductible: sectionWise[sec] || 0 }));
    const chapterVIADeductible = chapterVIARows.reduce((s, r) => s + r.deductible, 0);

    // Build the full figure-set for a given run-rate scale `factor`:
    //   factor = 1              → ACTUAL (sum of processed months)
    //   factor = 12/monthsDone  → PROJECTED (annualised run-rate)
    // Only run-rate items (gross salary, perquisites, taxable reimbursements, Professional Tax)
    // are scaled. Standard deduction, Chapter VI-A, HRA exemption, §24b and previous-employer
    // amounts are annual and stay fixed. TDS deducted is always the ACTUAL amount deducted so far.
    const buildFigures = (factor) => {
        const grossTotal = Math.round(agg.totalGross * factor);
        const reimb      = Math.round(agg.taxableReimb * factor);
        const perq       = Math.round(agg.perquisiteAmount * factor);
        const ptv        = Math.round(agg.pt * factor);

        const salary17_1     = Math.max(0, (grossTotal - perq) + reimb);   // §17(1)
        const perquisite17_2 = perq;                                       // §17(2)
        const profits17_3    = 0;                                          // §17(3)
        const grossSalary    = salary17_1 + perquisite17_2 + profits17_3;  // 1(d)

        const balanceAfterExempt = Math.max(0, grossSalary + prevSalary - exemptU10Total); // 3

        const professionalTax = ptv;                                       // §16(iii)
        const sec16Total = stdDed + 0 + professionalTax;
        const incomeChargeableSalaries = Math.max(0, balanceAfterExempt - sec16Total);     // 5

        const grossTotalIncome = Math.max(0, incomeChargeableSalaries - housePropertyLoss); // 8
        const taxableIncome    = Math.max(0, grossTotalIncome - chapterVIADeductible);      // 11
        const tax = computeAnnualTaxBreakdown(taxableIncome, regime, taxCfg);               // 12-15

        const relief89      = 0;
        const netTaxPayable = Math.max(0, tax.totalTax - relief89);                         // 18
        const tdsCredit     = agg.tds + prevTDS;
        const balance       = netTaxPayable - tdsCredit;
        const remaining     = (12 - monthsProcessed) > 0 ? (12 - monthsProcessed) : 12;
        // Monthly instalment payroll would deduct = (net annual tax − TDS already deducted) ÷ months left.
        const projectedMonthlyTDS = Math.round(Math.max(0, netTaxPayable - agg.tds) / remaining);

        return {
            salary17_1, perquisite17_2, profits17_3, grossSalary,
            prevSalary, prevTDS, hraExempt, exemptU10Total, balanceAfterExempt,
            stdDed, entertainment16ii: 0, professionalTax, sec16Total, incomeChargeableSalaries,
            housePropertyLoss, otherIncome: 0, grossTotalIncome,
            chapterVIARows, chapterVIADeductible,
            taxableIncome, tax, relief89, netTaxPayable,
            tdsDeducted: agg.tds, tdsCredit,
            balanceTaxPayable: Math.max(0, balance),
            expectedRefund:    Math.max(0, -balance),
            balance, projectedMonthlyTDS,
        };
    };

    const actual = buildFigures(1);
    // Projected only when the FY is mid-flight (1–11 months processed); else identical to actual.
    const factor = (monthsProcessed > 0 && monthsProcessed < 12) ? (12 / monthsProcessed) : 1;
    const projected = buildFigures(factor);

    // Top-level = ACTUAL figures (Form 16 certificate + legacy consumers). `.projected` = annualised.
    return {
        ...actual,
        agg, regime, declaration, taxCfg, sectionWise,
        monthsProcessed,
        isPartialYear: factor !== 1,
        annualizationFactor: factor,
        projected,
    };
};

// ── Helper: rupee formatting ──
const rupee = (n) => '₹' + Math.round(n ?? 0).toLocaleString('en-IN');

// ── Helper: render Part B HTML in the official ITD-notified numbered layout ──
const renderPartBHtml = (emp, org, fy, d) => {
    const { startYear, endYear } = parseFY(fy);
    const from = `01-Apr-${startYear}`;
    const to   = `31-Mar-${endYear}`;
    const esc  = (s) => String(s ?? '').replace(/[&<>]/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;' }[c]));
    const nl   = (v) => (v == null || v === 0) ? 'Nil' : rupee(v);
    const t    = d.tax;
    const empName = `${emp.firstname || ''} ${emp.lastname || ''}`.trim();

    // Row helpers — every row has the SAME 3 columns: [No. | Particulars | Amount].
    // sub = indented detail line (blank number cell), main = numbered clause, tot = bold total.
    const sub  = (label, value) =>
        `<tr><td class="cn"></td><td class="ci">${esc(label)}</td><td class="amt">${value}</td></tr>`;
    const midv = (label, value) =>
        `<tr><td class="cn"></td><td class="ci">${esc(label)}</td><td class="amt">${value}</td></tr>`;
    const main = (num, label, value, bold = false) =>
        `<tr class="${bold?'tot':''}"><td class="cn">${num}</td><td class="pc">${esc(label)}</td><td class="amt">${value}</td></tr>`;
    const head = (label) =>
        `<tr><td colspan="3" class="hd">${esc(label)}</td></tr>`;

    const org16 = org.tanNumber || org.TAN || org.tan || '';
    const chVIARows = d.chapterVIARows.map(r => sub(r.label, nl(r.deductible))).join('');

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Form 16 — Part B — ${esc(empName)} — FY ${fy}</title>
<style>
  body{font-family:'Times New Roman',Georgia,serif;font-size:12.5px;margin:0;padding:0;color:#111}
  @page{size:A4;margin:12mm}
  @media print{body{margin:0}.page{box-shadow:none;border:none}}
  .page{max-width:820px;margin:auto;padding:24px;box-shadow:0 0 6px rgba(0,0,0,.12)}
  .title{text-align:center;border:1.5px solid #222;padding:8px}
  .title h1{font-size:15px;margin:0;letter-spacing:.5px}
  .title h2{font-size:12px;margin:3px 0 0;font-weight:400}
  .title .sub{font-size:11px;color:#444;margin-top:2px}
  .partab{border:1.5px solid #222;border-top:none;display:flex}
  .partab>div{flex:1;padding:9px 11px;font-size:11.5px;line-height:1.6}
  .partab>div:first-child{border-right:1px solid #222}
  .partab .row{margin-top:3px}
  .label{font-size:10px;color:#555;text-transform:uppercase;letter-spacing:.5px;font-family:Arial,sans-serif;margin-bottom:2px}
  .value{font-size:12.5px;font-weight:700;margin:2px 0 3px}
  table{width:100%;border-collapse:collapse;font-size:12px;margin-top:0}
  table td{border:1px solid #bbb;padding:4px 8px;vertical-align:top;word-wrap:break-word}
  .cn{width:38px;text-align:center;color:#444}
  .pc{width:auto}
  .ci{padding-left:26px;color:#333}
  .amt{width:140px;text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
  .hd{background:#eef3fb;font-weight:700;font-family:Arial,sans-serif;font-size:11.5px;letter-spacing:.3px}
  tr.tot td{font-weight:700;background:#fafafa}
  .verify{border:1.5px solid #222;border-top:none;padding:10px 12px;font-size:11px}
  .verify .grid{display:flex;gap:24px;margin-top:8px}
  .verify .grid>div{flex:1}
  .sign-line{margin-top:34px;border-top:1px solid #333;padding-top:4px;width:220px;text-align:center;font-size:10.5px}
  .refund{color:#15803d;font-weight:700} .payable{color:#b91c1c;font-weight:700}
  .notice{font-size:9.5px;color:#888;margin-top:12px;font-family:Arial,sans-serif}
  .flag{font-size:10.5px;padding:5px 9px;border-radius:4px;font-family:Arial,sans-serif;margin-top:8px}
</style>
</head>
<body>
<div class="page">
  <div class="title">
    <h1>FORM No. 16 — PART B</h1>
    <h2>[See rule 31(1)(a)] — Certificate under Section 203 of the Income-tax Act, 1961</h2>
    <div class="sub">Details of Salary Paid and any other income and tax deducted &nbsp;|&nbsp; Financial Year ${fy} &nbsp;(${from} to ${to}) &nbsp;·&nbsp; Assessment Year ${endYear}-${String(endYear+1).slice(2)}</div>
  </div>

  <div class="partab">
    <div>
      <div class="label">Name and Address of the Employer / Deductor</div>
      <div class="value">${esc(org.name) || '—'}</div>
      <div class="row" style="font-size:10.5px;color:#555">${esc(org.Address || org.address || '')}</div>
      ${org16 ? `<div class="row" style="font-size:10.5px">TAN of Deductor: <strong>${esc(String(org16).toUpperCase())}</strong></div>` : ''}
      ${org.PAN ? `<div class="row" style="font-size:10.5px">PAN of Deductor: <strong>${esc(normalisePAN(org.PAN))}</strong></div>` : ''}
    </div>
    <div>
      <div class="label">Name and Designation of the Employee</div>
      <div class="value">${esc(empName) || '—'}</div>
      <div class="row" style="font-size:10.5px;color:#555">Employee Code: ${esc(emp.empCode) || '—'}</div>
      <div class="row" style="font-size:10.5px">PAN of Employee: <strong>${esc(normalisePAN(emp.panNumber) || 'Not Provided')}</strong></div>
      <div class="row" style="font-size:10.5px">Whether opted for taxation u/s 115BAC (New Regime): <strong>${d.regime === 'New' ? 'Yes' : 'No'}</strong> &nbsp;(${esc(d.regime)} Regime)</div>
    </div>
  </div>

  <table>
    ${head('GROSS SALARY')}
    ${sub('(a) Salary as per provisions contained in section 17(1)', rupee(d.salary17_1))}
    ${sub('(b) Value of perquisites under section 17(2) (per Form No. 12BA)', nl(d.perquisite17_2))}
    ${sub('(c) Profits in lieu of salary under section 17(3)', nl(d.profits17_3))}
    ${main('1', '(d) Total', rupee(d.grossSalary), true)}
    ${d.prevSalary ? main('', 'Add: Reported total amount of salary received from other employer(s) [Form 12B]', rupee(d.prevSalary)) : ''}

    ${head('ALLOWANCES EXEMPT UNDER SECTION 10')}
    ${sub('House Rent Allowance under section 10(13A)', nl(d.hraExempt))}
    ${main('2', 'Total amount of exemption claimed under section 10', d.exemptU10Total ? rupee(d.exemptU10Total) : 'Nil', true)}

    ${main('3', 'Total amount of salary received (1 − 2)', rupee(d.balanceAfterExempt), true)}

    ${head('DEDUCTIONS UNDER SECTION 16')}
    ${sub('(a) Standard deduction under section 16(ia)', rupee(d.stdDed))}
    ${sub('(b) Entertainment allowance under section 16(ii)', nl(d.entertainment16ii))}
    ${sub('(c) Tax on employment / Professional Tax under section 16(iii)', nl(d.professionalTax))}
    ${main('4', 'Total amount of deductions under section 16', rupee(d.sec16Total), true)}

    ${main('5', 'Income chargeable under the head "Salaries" (3 − 4)', rupee(d.incomeChargeableSalaries), true)}

    ${head('OTHER INCOME REPORTED BY EMPLOYEE')}
    ${sub('(a) Income/(loss) from house property [incl. sec 24(b) interest]', d.housePropertyLoss ? `(${rupee(d.housePropertyLoss)})` : 'Nil')}
    ${sub('(b) Income under the head "Other Sources"', nl(d.otherIncome))}
    ${main('6', 'Total amount of other income reported', d.housePropertyLoss ? `(${rupee(d.housePropertyLoss)})` : 'Nil', true)}

    ${main('7', 'Gross total income (5 + 6)', rupee(d.grossTotalIncome), true)}

    ${head('DEDUCTIONS UNDER CHAPTER VI-A (from approved Investment Declaration)')}
    ${chVIARows || sub('No Chapter VI-A deductions approved', 'Nil')}
    ${main('8', 'Aggregate of deductible amount under Chapter VI-A', rupee(d.chapterVIADeductible), true)}

    ${main('9', 'Total taxable income (7 − 8)', rupee(d.taxableIncome), true)}

    ${head('TAX COMPUTATION')}
    ${main('10', `Tax on total income at slab rates (${d.regime} Regime)`, rupee(t.taxBeforeRebate))}
    ${main('11', 'Less: Rebate under section 87A', t.rebate87A ? `(${rupee(t.rebate87A)})` : 'Nil')}
    ${main('12', 'Surcharge, wherever applicable', nl(t.surcharge))}
    ${main('13', 'Health and Education Cess @ 4%', rupee(t.cess))}
    ${main('14', 'Total tax liability (10 − 11 + 12 + 13)', rupee(t.totalTax), true)}
    ${main('15', 'Less: Relief under section 89', d.relief89 ? `(${rupee(d.relief89)})` : 'Nil')}
    ${main('16', 'Net tax payable (14 − 15)', rupee(d.netTaxPayable), true)}

    ${head('VERIFICATION OF TAX DEDUCTED / REFUND')}
    ${main('17', 'Total tax deducted at source (TDS) by employer', rupee(d.tdsDeducted))}
    ${d.prevTDS ? main('', 'Add: TDS by previous employer (per Form 12B)', rupee(d.prevTDS)) : ''}
    ${d.prevTDS ? midv('Total tax credit available', rupee(d.tdsCredit)) : ''}
    ${d.balance > 0
        ? main('18', 'Balance Tax Payable (self-assessment / advance tax)', `<span class="payable">${rupee(d.balance)}</span>`, true)
        : main('18', 'Refund due (excess TDS deducted)', `<span class="refund">${rupee(-d.balance)}</span>`, true)}
  </table>

  ${(!d.declaration || d.declaration.status === 'Not Filed')
    ? '<div class="flag" style="color:#b45309;background:#fef3c7">⚠ No approved Investment Declaration found for this FY. Tax computed without Chapter VI-A deductions.</div>'
    : `<div class="flag" style="color:#166534;background:#dcfce7">✔ Declaration status: <strong>${esc(d.declaration.status)}</strong> — approved amounts applied above.</div>`}

  <div class="verify">
    <strong>VERIFICATION</strong>
    <div style="margin-top:5px;line-height:1.5">
      I, ____________________________, son/daughter of ____________________________ working in the capacity of
      <strong>Authorised Signatory</strong> of <strong>${esc(org.name) || 'the employer'}</strong>, do hereby certify that the
      information given above is true, complete and correct and is based on the books of account, documents, TDS statements,
      and other available records.
    </div>
    <div class="grid">
      <div>
        <div>Place: ____________________</div>
        <div style="margin-top:4px">Date: ____________________</div>
      </div>
      <div style="text-align:right">
        <div class="sign-line" style="margin-left:auto">Signature of person responsible for deduction of tax<br>Full Name &amp; Designation</div>
      </div>
    </div>
  </div>

  <div class="notice">
    This is a computer-generated Form 16 Part B (annexure) produced by ${esc(org.name) || 'the employer'} HRMS from payroll and the
    approved investment declaration. Part A (TDS certificate) is downloaded and issued separately from the TRACES portal.
    The annual computation above is the authoritative reconciliation — any difference from the sum of monthly TDS appears on line 18.
  </div>
</div>
</body>
</html>`;
};

// ── 11. FORM 16 — Generate Part B for one employee ───────────────────────────
// GET  /form16/:employeeId?fy=2025-26&force=true
// POST /form16/generate/:employeeId  (body: { financialYear })
export const HandleGenerateForm16PartB = async (req, res) => {
    try {
        const { employeeId } = req.params;
        const fy  = req.query.fy || req.body?.financialYear || currentFY();
        const force = req.query.force === 'true' || req.body?.force === true;
        parseFY(fy); // validate format

        const emp = await Employee.findById(employeeId)
            .populate('organizationID', 'name Address tanNumber')
            .select('firstname lastname empCode panNumber organizationID taxRegimePreference').lean();
        if (!emp) return res.status(404).json({ success: false, message: 'Employee not found' });
        const empOrgId = emp.organizationID?._id?.toString() ?? emp.organizationID?.toString();
        if (!await canAccessEmployee(req, empOrgId))
            return res.status(403).json({ success: false, message: 'Not authorized' });

        let record = await Form16Record.findOne({ employee: employeeId, financialYear: fy }).lean();
        // Finalized certificates are frozen — serve the stored snapshot as-is (immutable once issued).
        if (record?.isFinalized) {
            if (force) return res.status(409).json({ success: false, message: 'Form 16 is finalized and cannot be regenerated.' });
            return res.status(200).json({ success: true, message: 'Form 16 Part B retrieved (finalized)', data: record });
        }
        // Not finalized → always (re)generate from current data so format / config changes are reflected.

        const d   = await computeForm16Figures(emp, fy, req);
        const org = emp.organizationID || {};
        const html = renderPartBHtml(emp, org, fy, d);

        const hrId = req.HRid || req.AdminId || null;
        const updated = await Form16Record.findOneAndUpdate(
            { employee: employeeId, financialYear: fy },
            {
                $set: {
                    organizationID: empOrgId,
                    partBHtml: html,
                    partBGeneratedAt: new Date(),
                    partBGeneratedBy: hrId,
                    status: record?.tracesPartAFileUrl ? 'complete' : 'part-b-ready',
                },
            },
            { upsert: true, new: true }
        ).lean();

        logAction(req, 'CREATE', 'Form16Record', employeeId, 'GeneratePartB', null, null,
            `Form 16 Part B generated — ${emp.empCode} FY ${fy}`);

        return res.status(200).json({ success: true, message: 'Form 16 Part B generated', data: updated });
    } catch (err) {
        console.error('[IncomeTaxReport/form16-generate]', err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── 12. FORM 16 — Bulk generate Part B for all employees in an org ────────────
// POST /form16/bulk-generate   body: { financialYear, organizationID?, force? }
export const HandleBulkGenerateForm16 = async (req, res) => {
    try {
        const { financialYear, organizationID, force } = req.body;
        const fy = financialYear || currentFY();
        parseFY(fy);

        const orgId = organizationID || req.ORGID;
        if (!orgId) return res.status(400).json({ success: false, message: 'organizationID is required' });

        // HR scope guard: if caller has an ORGID, the target org must be in their subtree
        if (req.ORGID && !await canAccessEmployee(req, orgId.toString()))
            return res.status(403).json({ success: false, message: 'Not authorized for this organization' });

        const descendants  = await fetchDescendantOrganizationIds(orgId);
        const allowedOrgs  = [orgId.toString(), ...descendants.map(String)];
        const employees    = await Employee.find({ organizationID: { $in: allowedOrgs }, status: 'Active' })
            .populate('organizationID', 'name Address tanNumber')
            .select('firstname lastname empCode panNumber organizationID taxRegimePreference')
            .lean();

        const results = await Promise.allSettled(employees.map(async (emp) => {
            const existing = await Form16Record.findOne({ employee: emp._id, financialYear: fy }).lean();
            if (existing?.partBHtml && !force) return { empId: emp._id, skipped: true };
            const d    = await computeForm16Figures(emp, fy, null);
            const org  = emp.organizationID || {};
            const html = renderPartBHtml(emp, org, fy, d);
            const hrId = req.HRid || req.AdminId || null;
            await Form16Record.findOneAndUpdate(
                { employee: emp._id, financialYear: fy },
                { $set: {
                    organizationID: emp.organizationID?._id ?? emp.organizationID,
                    partBHtml: html, partBGeneratedAt: new Date(), partBGeneratedBy: hrId,
                    status: existing?.tracesPartAFileUrl ? 'complete' : 'part-b-ready',
                }},
                { upsert: true }
            );
            return { empId: emp._id, empCode: emp.empCode, name: `${emp.firstname} ${emp.lastname || ''}`.trim() };
        }));

        const generated = results.filter(r => r.status === 'fulfilled' && !r.value?.skipped).map(r => r.value);
        const skipped   = results.filter(r => r.status === 'fulfilled' && r.value?.skipped).length;
        const errors    = results.filter(r => r.status === 'rejected').map(r => r.reason?.message);

        logAction(req, 'CREATE', 'Form16Record', orgId, 'BulkGeneratePartB', null, null,
            `Bulk Form 16 Part B — FY ${fy} — ${generated.length} generated, ${skipped} skipped, ${errors.length} failed`);

        return res.status(200).json({ success: true, message: `Generated for ${generated.length} employees`, data: { generated, skipped, errors } });
    } catch (err) {
        console.error('[IncomeTaxReport/form16-bulk]', err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── 13. FORM 16 — List records for an org + FY ───────────────────────────────
// GET /form16?fy=2025-26&organizationID=xxx
export const HandleGetForm16Records = async (req, res) => {
    try {
        const fy    = req.query.fy || currentFY();
        const orgId = req.query.organizationID || req.ORGID;

        const query = { financialYear: fy };
        if (orgId) {
            const descendants = await fetchDescendantOrganizationIds(orgId);
            query.organizationID = { $in: [orgId, ...descendants] };
        }

        const records = await Form16Record.find(query)
            .populate({
                path: 'employee',
                select: 'firstname lastname empCode panNumber department',
                populate: { path: 'department', select: 'name' },
            })
            .populate('organizationID', 'name')
            .select('-partBHtml') // exclude large HTML from list response
            .sort({ updatedAt: -1 })
            .lean();
        await fillDeputedHostFields(records.map(r => r.employee).filter(Boolean));

        // Summary counts for KPI cards
        const summary = {
            total:      records.length,
            partBReady: records.filter(r => ['part-b-ready', 'complete'].includes(r.status)).length,
            partADone:  records.filter(r => ['part-a-uploaded', 'complete'].includes(r.status)).length,
            complete:   records.filter(r => r.status === 'complete').length,
            pending:    records.filter(r => r.status === 'pending').length,
            finalized:  records.filter(r => r.isFinalized).length,
        };

        return res.status(200).json({ success: true, data: records, total: records.length, meta: { summary } });
    } catch (err) {
        console.error('[IncomeTaxReport/form16-list]', err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── 14. FORM 16 — Upload TRACES Part A PDF ────────────────────────────────────
// POST /form16/upload-part-a/:employeeId  (multipart: file = PDF)
export const HandleUploadTracesPartA = async (req, res) => {
    try {
        const { employeeId } = req.params;
        const fy = req.query.fy || req.body?.fy || currentFY();
        if (!req.file) return res.status(400).json({ success: false, message: 'PDF file is required' });

        const emp = await Employee.findById(employeeId).select('organizationID empCode').lean();
        if (!emp) return res.status(404).json({ success: false, message: 'Employee not found' });
        const empOrgId = emp.organizationID?.toString();
        if (!await canAccessEmployee(req, empOrgId))
            return res.status(403).json({ success: false, message: 'Not authorized' });

        const { ref: fileUrl } = await saveFile({
            buffer: req.file.buffer, category: 'form16',
            originalname: req.file.originalname, contentType: req.file.mimetype,
        });
        const hrId    = req.HRid || req.AdminId || null;

        const record = await Form16Record.findOneAndUpdate(
            { employee: employeeId, financialYear: fy },
            { $set: {
                organizationID: empOrgId,
                tracesPartAFileUrl: fileUrl,
                tracesPartAUploadedAt: new Date(),
                tracesPartAUploadedBy: hrId,
                status: 'part-a-uploaded',
            }},
            { upsert: true, new: true }
        ).lean();

        // Promote to complete if Part B also exists
        const isComplete = !!record.partBHtml;
        if (isComplete) {
            await Form16Record.updateOne({ _id: record._id }, { $set: { status: 'complete' } });
        }

        // Notify employee when Form 16 becomes fully available (Part A + Part B both ready)
        if (isComplete) {
            NotificationService.emit({
                type: 'form16Ready',
                orgID: emp.organizationID,
                title: `Form 16 Ready for FY ${fy}`,
                body: `Your Form 16 (Part A + Part B) for FY ${fy} is now available. You can view and download it from the Payroll section.`,
                recipients: [{ user: employeeId }],
                link: '/my-form16',
                relatedModel: 'Form16Record',
                relatedId: record._id,
            }).catch(() => {});

            // Email notification — fetch email from employee doc (emp only has basic fields here)
            Employee.findById(employeeId).select('email firstname lastname').lean().then(fullEmp => {
                if (fullEmp?.email) {
                    emailService.sendForm16Ready({
                        to: fullEmp.email,
                        name: `${fullEmp.firstname} ${fullEmp.lastname || ''}`.trim(),
                        fy,
                        loginUrl: buildEmployeeAppUrl("/dashboard/my-form16"),
                    }).catch(() => {});
                }
            }).catch(() => {});
        }

        logAction(req, 'UPLOAD', 'Form16Record', employeeId, 'UploadPartA', null, null,
            `TRACES Part A uploaded — ${emp.empCode} FY ${fy}`);

        return res.status(200).json({ success: true, message: 'Part A uploaded', data: { ...record, status: record.partBHtml ? 'complete' : 'part-a-uploaded' } });
    } catch (err) {
        console.error('[IncomeTaxReport/form16-upload-part-a]', err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── 15. FORM 16 — Finalize (issue to employee) ───────────────────────────────
// POST /form16/finalize/:employeeId    body: { financialYear }
export const HandleFinalizeForm16 = async (req, res) => {
    try {
        const { employeeId } = req.params;
        const fy = req.body?.financialYear || req.query.fy || currentFY();
        parseFY(fy);

        const emp = await Employee.findById(employeeId).select('organizationID email firstname lastname empCode').lean();
        if (!emp) return res.status(404).json({ success: false, message: 'Employee not found' });
        if (!await canAccessEmployee(req, emp.organizationID?.toString()))
            return res.status(403).json({ success: false, message: 'Not authorized' });

        const record = await Form16Record.findOne({ employee: employeeId, financialYear: fy });
        if (!record) return res.status(404).json({ success: false, message: 'Form 16 record not found for this FY' });
        if (record.status !== 'complete')
            return res.status(400).json({ success: false, message: `Cannot finalize: record status is '${record.status}'. Both Part A and Part B must be ready.` });
        if (record.isFinalized)
            return res.status(409).json({ success: false, message: 'Already finalized' });

        const hrId = req.HRid || req.AdminId || null;
        record.isFinalized = true;
        record.finalizedAt = new Date();
        record.finalizedBy = hrId;
        await record.save();

        // In-app + email notification
        NotificationService.emit({
            type: 'form16Issued',
            orgID: emp.organizationID,
            title: `Form 16 Issued for FY ${fy}`,
            body: `Your official Form 16 has been issued by HR for FY ${fy}. You can now download it for income tax filing.`,
            recipients: [{ user: employeeId }],
            link: '/my-form16',
            relatedModel: 'Form16Record',
            relatedId: record._id,
        }).catch(() => {});

        if (emp.email) {
            emailService.sendForm16Ready({
                to: emp.email,
                name: `${emp.firstname} ${emp.lastname || ''}`.trim(),
                fy,
                loginUrl: buildEmployeeAppUrl("/dashboard/my-form16"),
            }).catch(() => {});
            // Mark email sent
            await Form16Record.updateOne({ _id: record._id }, { $set: { emailSentAt: new Date() } });
        }

        logAction(req, 'UPDATE', 'Form16Record', employeeId, 'Finalize', null, null,
            `Form 16 finalized — ${emp.empCode} FY ${fy}`);

        return res.status(200).json({ success: true, message: 'Form 16 finalized and issued to employee', data: record });
    } catch (err) {
        console.error('[IncomeTaxReport/form16-finalize]', err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── 16. FORM 16 — Bulk finalize all complete records for an org/FY ─────────────
// POST /form16/finalize-bulk   body: { financialYear, organizationID? }
export const HandleBulkFinalizeForm16 = async (req, res) => {
    try {
        const { financialYear, organizationID } = req.body;
        const fy = financialYear || currentFY();
        parseFY(fy);

        const orgId = organizationID || req.ORGID;
        if (!orgId) return res.status(400).json({ success: false, message: 'organizationID is required' });
        if (req.ORGID && !await canAccessEmployee(req, orgId.toString()))
            return res.status(403).json({ success: false, message: 'Not authorized for this organization' });

        const descendants = await fetchDescendantOrganizationIds(orgId);
        const allowedOrgs = [orgId.toString(), ...descendants.map(String)];

        const records = await Form16Record.find({
            financialYear: fy,
            organizationID: { $in: allowedOrgs },
            status: 'complete',
            isFinalized: false,
        }).populate('employee', 'email firstname lastname empCode organizationID').lean();

        if (!records.length) {
            return res.status(200).json({ success: true, message: 'No unfinalized complete records found', data: { finalized: 0 } });
        }

        const hrId = req.HRid || req.AdminId || null;
        const now  = new Date();

        await Form16Record.updateMany(
            { _id: { $in: records.map(r => r._id) } },
            { $set: { isFinalized: true, finalizedAt: now, finalizedBy: hrId } }
        );

        // Notify each employee
        for (const record of records) {
            const emp = record.employee;
            if (!emp) continue;
            NotificationService.emit({
                type: 'form16Issued',
                orgID: record.organizationID,
                title: `Form 16 Issued for FY ${fy}`,
                body: `Your official Form 16 has been issued for FY ${fy}. You can now download it for income tax filing.`,
                recipients: [{ user: emp._id }],
                link: '/my-form16',
                relatedModel: 'Form16Record',
                relatedId: record._id,
            }).catch(() => {});

            if (emp.email) {
                emailService.sendForm16Ready({
                    to: emp.email,
                    name: `${emp.firstname} ${emp.lastname || ''}`.trim(),
                    fy,
                    loginUrl: buildEmployeeAppUrl("/dashboard/my-form16"),
                }).catch(() => {});
            }
        }

        // Mark emailSentAt on all finalized records that have employee email
        const withEmail = records.filter(r => r.employee?.email).map(r => r._id);
        if (withEmail.length) {
            await Form16Record.updateMany({ _id: { $in: withEmail } }, { $set: { emailSentAt: now } });
        }

        logAction(req, 'UPDATE', 'Form16Record', orgId, 'BulkFinalize', null, null,
            `Bulk Form 16 finalize — FY ${fy} — ${records.length} records`);

        return res.status(200).json({
            success: true,
            message: `Finalized and emailed Form 16 for ${records.length} employees`,
            data: { finalized: records.length, emailed: withEmail.length },
        });
    } catch (err) {
        console.error('[IncomeTaxReport/form16-finalize-bulk]', err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── 17. FORM 16 — Bulk upload TRACES Part A via ZIP ──────────────────────────
// POST /form16/bulk-upload-part-a    multipart: file = .zip
// TRACES zips Part A PDFs named like FORM16A_<TAN>_<PAN>_<Q>.pdf or <PAN>*.pdf.
// We extract each PDF, match PAN from filename to an employee, and store per-employee.
export const HandleBulkUploadTracesPartAZip = async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ success: false, message: 'ZIP file is required' });
        const fy = req.body?.financialYear || req.query.fy || currentFY();
        parseFY(fy);

        const orgId = req.body?.organizationID || req.ORGID;
        if (req.ORGID && orgId && !await canAccessEmployee(req, orgId.toString()))
            return res.status(403).json({ success: false, message: 'Not authorized for this organization' });

        // Extract all PDFs from zip
        const zip = new AdmZip(req.file.buffer);
        const entries = zip.getEntries().filter(e =>
            !e.isDirectory && e.entryName.toLowerCase().endsWith('.pdf')
        );
        if (!entries.length) return res.status(400).json({ success: false, message: 'No PDF files found in the ZIP' });

        // Build PAN → employee lookup for the org
        const descendants = orgId ? await fetchDescendantOrganizationIds(orgId) : [];
        const allowedOrgs = orgId ? [orgId.toString(), ...descendants.map(String)] : null;
        const empQuery = { status: 'Active', panNumber: { $exists: true, $ne: '' } };
        if (allowedOrgs) empQuery.organizationID = { $in: allowedOrgs };
        const employees = await Employee.find(empQuery).select('panNumber organizationID empCode firstname lastname email').lean();

        const panToEmp = {};
        for (const e of employees) {
            const pan = normalisePAN(e.panNumber);
            if (pan) panToEmp[pan] = e;
        }

        // PAN regex — Indian PAN: 5 alpha + 4 digit + 1 alpha (case-insensitive in filename)
        const PAN_RE = /[A-Z]{5}[0-9]{4}[A-Z]/i;

        const hrId   = req.HRid || req.AdminId || null;
        const now    = new Date();
        const matched = [], unmatched = [], errors = [];

        for (const entry of entries) {
            const filename = entry.entryName.split('/').pop(); // strip dir prefix
            const panMatch = filename.match(PAN_RE);
            if (!panMatch) { unmatched.push(filename); continue; }
            const pan = normalisePAN(panMatch[0]);
            const emp = panToEmp[pan];
            if (!emp) { unmatched.push(`${filename} (PAN: ${pan})`); continue; }

            try {
                const { ref: fileUrl } = await saveFile({
                    buffer: entry.getData(), category: 'form16',
                    originalname: filename, contentType: 'application/pdf',
                });

                const record = await Form16Record.findOneAndUpdate(
                    { employee: emp._id, financialYear: fy },
                    { $set: {
                        organizationID: emp.organizationID,
                        tracesPartAFileUrl: fileUrl,
                        tracesPartAUploadedAt: now,
                        tracesPartAUploadedBy: hrId,
                        status: 'part-a-uploaded',
                    }},
                    { upsert: true, new: true }
                ).lean();

                // Promote to complete if Part B exists
                const isComplete = !!record.partBHtml;
                if (isComplete) {
                    await Form16Record.updateOne({ _id: record._id }, { $set: { status: 'complete' } });
                    NotificationService.emit({
                        type: 'form16Ready',
                        orgID: emp.organizationID,
                        title: `Form 16 Ready for FY ${fy}`,
                        body: `Your Form 16 (Part A + Part B) for FY ${fy} is now available.`,
                        recipients: [{ user: emp._id }],
                        link: '/my-form16',
                        relatedModel: 'Form16Record',
                        relatedId: record._id,
                    }).catch(() => {});
                    if (emp.email) {
                        emailService.sendForm16Ready({
                            to: emp.email,
                            name: `${emp.firstname} ${emp.lastname || ''}`.trim(),
                            fy,
                            loginUrl: buildEmployeeAppUrl("/dashboard/my-form16"),
                        }).catch(() => {});
                    }
                }
                // Was `file: safeName` — a variable that never existed anywhere in this file
                // (ReferenceError on every successfully-matched PDF, i.e. the success path of
                // the Form-16 bulk upload). `filename` is the in-scope name this loop uses
                // everywhere else, including the catch below.
                matched.push({ empCode: emp.empCode, pan, file: filename, complete: isComplete });
            } catch (fileErr) {
                errors.push(`${filename}: ${fileErr.message}`);
            }
        }

        logAction(req, 'UPLOAD', 'Form16Record', orgId, 'BulkZipUploadPartA', null, null,
            `Bulk TRACES Part A ZIP — FY ${fy} — ${matched.length} matched, ${unmatched.length} unmatched`);

        return res.status(200).json({
            success: true,
            message: `Processed ${entries.length} PDFs: ${matched.length} matched, ${unmatched.length} unmatched, ${errors.length} errors`,
            data: { matched, unmatched, errors },
        });
    } catch (err) {
        console.error('[IncomeTaxReport/form16-bulk-zip]', err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ── 18. FORM 16 — Employee self-service: get own Form 16 record ──────────────
// GET /form16/me/:fy   (requires VerifyEmployeeToken — sets req.EMid)
// ── 19. Employee self-service /me wrappers for tax report handlers ────────────
// Each wrapper forces employeeId from the verified token → IDOR is impossible.
// canAccessEmployee returns true when req.ORGID is absent (employee tokens don't carry ORGID).
const makeSelfHandler = (handler) => (req, res) => {
    if (!req.EMid) return res.status(401).json({ success: false, message: 'Unauthorized' });
    req.params = { ...req.params, employeeId: req.EMid.toString() };
    return handler(req, res);
};

export const HandleGetMyTaxProfile        = makeSelfHandler(HandleITRProfile);
export const HandleGetMyTDSSummary        = makeSelfHandler(HandleTDSSummary);
export const HandleGetMyAnnualComputation = makeSelfHandler(HandleAnnualTaxComputation);
export const HandleGetMyRegimeComparison  = makeSelfHandler(HandleRegimeComparison);
export const HandleGetMyHRAExemption      = makeSelfHandler(HandleHRAExemption);

// ═════════════════════════════════════════════════════════════════════════════
// 21. FORM 24Q EXPORT — Org-wide pipe-delimited FVU text file for NSDL RPU
//     GET /form-24q-export?fy=2025-26&quarter=Q1&organizationID=<id>
// ═════════════════════════════════════════════════════════════════════════════
export const HandleForm24QExport = async (req, res) => {
    try {
        const fy      = req.query.fy || currentFY();
        const quarter = req.query.quarter;
        if (!quarter) return res.status(400).json({ success: false, message: 'quarter is required (Q1/Q2/Q3/Q4)' });
        if (!['Q1', 'Q2', 'Q3', 'Q4'].includes(quarter))
            return res.status(400).json({ success: false, message: 'quarter must be Q1, Q2, Q3, or Q4' });

        const { startYear, endYear } = parseFY(fy);
        const orgId = req.query.organizationID || req.ORGID?.toString();
        if (!orgId) return res.status(400).json({ success: false, message: 'organizationID required' });
        if (req.ORGID && !await canAccessEmployee(req, orgId.toString()))
            return res.status(403).json({ success: false, message: 'Not authorized' });

        // Fetch org details (TAN, PAN, name, address)
        const org = await Organization.findById(orgId)
            .select('name TAN PAN email contactNumber address')
            .lean();
        if (!org) return res.status(404).json({ success: false, message: 'Organization not found' });

        // Fetch challans for this org + FY + quarter
        const challans = await TDSChallan.find({ organization: orgId, financialYear: fy, quarter })
            .sort({ challanDate: 1 })
            .lean();

        if (!challans.length)
            return res.status(400).json({
                success: false,
                message: `No challans found for ${fy} ${quarter}. Add at least one challan before exporting.`,
            });

        // Fetch all employees in the org
        const orgDescendants = await fetchDescendantOrganizationIds(orgId);
        const allOrgIds      = [orgId, ...orgDescendants];

        const employees = await Employee.find({ organizationID: { $in: allOrgIds }, status: 'Active' })
            .select('firstname lastname empCode panNumber organizationID')
            .lean();

        if (!employees.length)
            return res.status(400).json({
                success: false,
                message: 'No active employees found for this organisation and financial year.',
            });

        // Fetch salary calculations for the quarter months
        const Q_MONTHS = FY_QUARTERS[quarter];
        if (!Q_MONTHS) return res.status(400).json({ success: false, message: 'Invalid quarter' });

        const monthPairs = Q_MONTHS.months.map(m => ({
            month: m.q,
            year:  Q_MONTHS.yearOffset === 0 ? startYear : endYear,
        }));

        const empIds = employees.map(e => e._id);
        const calcs  = await SalaryCalculation.find({ employee: { $in: empIds }, $or: monthPairs })
            .select('employee month year grossSalary statutory')
            .lean();

        // Group calcs by employee
        const calcByEmp = new Map();
        for (const c of calcs) {
            const k = c.employee.toString();
            if (!calcByEmp.has(k)) calcByEmp.set(k, []);
            calcByEmp.get(k).push(c);
        }

        // Build deductees array (only employees with at least one processed month)
        const deductees = [];
        for (const emp of employees) {
            const months = calcByEmp.get(emp._id.toString()) || [];
            if (!months.length) continue;
            deductees.push({ employee: emp, months });
        }

        const text     = buildForm24QText(org, fy, quarter, challans, deductees);
        const filename = form24QFileName(org, fy, quarter);

        logAction(req, 'EXPORT', 'TDSChallan', orgId, 'Form24QExport', null, null,
            `24Q export — FY ${fy} ${quarter} — ${deductees.length} deductees, ${challans.length} challan(s)`);

        res.setHeader('Content-Type',        'text/plain; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        return res.status(200).send(text);
    } catch (err) {
        console.error('[IncomeTaxReport/form-24q-export]', err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ═════════════════════════════════════════════════════════════════════════════
// 22. FORM 12BA — Statement of Perquisites (§17(2)) — accompanies Form 16
//    GET /api/v1/income-tax-report/form-12ba/:employeeId?fy=2025-26
// ═════════════════════════════════════════════════════════════════════════════
// Itemises perquisite-category salary components (matched via SalarySet.category='Perquisite'
// against the persisted breakdown's `set` ref) across the FY. Falls back to the payroll
// §17(2) scalar total when component-level attribution isn't available (legacy rows).
export const HandleForm12BA = async (req, res) => {
    try {
        const { employeeId } = req.params;
        const fy = req.query.fy || currentFY();
        const { monthPairs, startYear, endYear } = parseFY(fy);

        const emp = await Employee.findById(employeeId)
            .populate("organizationID", "name Address address TAN tanNumber PAN")
            .populate("designation", "name")
            .select("firstname lastname empCode panNumber designation organizationID")
            .lean();
        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" });
        const empOrgId = emp.organizationID?._id?.toString() ?? emp.organizationID?.toString();
        if (!await canAccessEmployee(req, empOrgId))
            return res.status(403).json({ success: false, message: "Not authorized" });

        const [calcs, perqSets] = await Promise.all([
            SalaryCalculation.find({ employee: employeeId, $or: monthPairs })
                .select("month year salarySetsBreakdown statutory").lean(),
            SalarySet.find({ organizationID: empOrgId, category: 'Perquisite' }).select("_id name").lean(),
        ]);

        const perqSetIds   = new Set(perqSets.map(s => s._id.toString()));
        const perqSetNames = new Map(perqSets.map(s => [s._id.toString(), s.name]));

        // Aggregate perquisite components by name across the FY (match on the SalarySet `set` ref).
        const byName = new Map();
        for (const c of calcs) {
            for (const item of (c.salarySetsBreakdown || [])) {
                if (item.type !== 'Earning') continue;
                const sid = item.set?.toString();
                if (!sid || !perqSetIds.has(sid)) continue;
                const name = perqSetNames.get(sid) || item.name || 'Perquisite';
                byName.set(name, (byName.get(name) || 0) + (item.amount || 0));
            }
        }

        // Payroll-recorded §17(2) scalar — used as a lump-sum fallback when per-component match is empty.
        const statutoryTotal = calcs.reduce((s, c) => s + (c.statutory?.perquisiteAmount || 0), 0);

        let perquisites = [...byName.entries()]
            .filter(([, v]) => v > 0)
            .map(([name, value], i) => ({
                slNo: i + 1, nature: name, value: Math.round(value),
                amountRecovered: 0, taxableValue: Math.round(value),
            }));
        if (!perquisites.length && statutoryTotal > 0) {
            perquisites = [{ slNo: 1, nature: 'Perquisites (as per payroll §17(2))',
                value: Math.round(statutoryTotal), amountRecovered: 0, taxableValue: Math.round(statutoryTotal) }];
        }
        const totalPerquisite = perquisites.reduce((s, p) => s + p.taxableValue, 0);

        logAction(req, "READ", "IncomeTaxReport", employeeId, "Form12BA", null, null,
            `Form 12BA perquisites — ${emp.empCode} FY ${fy}`);

        return res.status(200).json({
            success: true,
            data: {
                financialYear: fy,
                assessmentYear: `${endYear}-${String(endYear + 1).slice(2)}`,
                period: { from: `01-Apr-${startYear}`, to: `31-Mar-${endYear}` },
                employer: {
                    name: emp.organizationID?.name || null,
                    address: emp.organizationID?.Address || emp.organizationID?.address || null,
                    tan: emp.organizationID?.tanNumber || emp.organizationID?.TAN || null,
                },
                employee: {
                    _id: emp._id, empCode: emp.empCode,
                    name: `${emp.firstname || ''} ${emp.lastname || ''}`.trim(),
                    pan: emp.panNumber || null,
                    designation: emp.designation?.name || null,
                },
                perquisites,
                totalPerquisite,
                note: perquisites.length
                    ? 'Perquisite values are the taxable amounts included in salary under §17(2), already reflected in monthly TDS.'
                    : 'No perquisite-category salary components found for this employee in this FY.',
            },
        });
    } catch (err) {
        console.error("[IncomeTaxReport/form-12ba]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ═════════════════════════════════════════════════════════════════════════════
// 23. FORM 24Q — ANNEXURE II (deductee-wise ANNUAL salary details, filed with Q4)
//    GET /api/v1/income-tax-report/form-24q-annexure-ii?organizationID=<id>&fy=2025-26
// ═════════════════════════════════════════════════════════════════════════════
export const HandleForm24QAnnexureII = async (req, res) => {
    try {
        const fy = req.query.fy || currentFY();
        const { endYear } = parseFY(fy);
        const orgId = req.query.organizationID || req.ORGID?.toString();
        if (!orgId) return res.status(400).json({ success: false, message: "organizationID required" });
        if (req.ORGID && !await canAccessEmployee(req, orgId.toString()))
            return res.status(403).json({ success: false, message: "Not authorized for this organization" });

        const descendants = await fetchDescendantOrganizationIds(orgId);
        const orgScope = [orgId, ...descendants];
        const employees = await Employee.find({ organizationID: { $in: orgScope }, status: 'Active' })
            .populate("organizationID", "name")
            .select("firstname lastname empCode panNumber organizationID taxRegimePreference")
            .lean();

        // Reuse the SAME authoritative Form 16 figure-set per employee → parity with certificates.
        const computed = await Promise.all(employees.map(emp =>
            computeForm16Figures(emp, fy, null).then(d => ({ emp, d })).catch(() => null)
        ));

        const rows = [];
        for (const c of computed) {
            if (!c) continue;
            const { emp, d } = c;
            if (!d.agg.monthsProcessed) continue; // no processed payroll this FY → not a deductee
            const pan = normalisePAN(emp.panNumber);
            rows.push({
                employee: { _id: emp._id, empCode: emp.empCode, name: `${emp.firstname || ''} ${emp.lastname || ''}`.trim() },
                pan: pan || null,
                panValid: isValidPAN(pan),
                regime: d.regime,
                grossSalary:              d.grossSalary,
                exemptU10:                d.exemptU10Total,
                sec16:                    d.sec16Total,
                incomeChargeableSalaries: d.incomeChargeableSalaries,
                grossTotalIncome:         d.grossTotalIncome,
                chapterVIADeductible:     d.chapterVIADeductible,
                taxableIncome:            d.taxableIncome,
                rebate87A:                d.tax.rebate87A,
                surcharge:                d.tax.surcharge,
                cess:                     d.tax.cess,
                totalTax:                 d.tax.totalTax,
                projectedMonthlyTDS:      Math.round(
                    Math.max(0, d.tax.totalTax - d.tdsDeducted) / ((12 - d.agg.monthsProcessed) > 0 ? (12 - d.agg.monthsProcessed) : 12)
                ),
                tdsDeducted:              d.tdsDeducted,
                balancePayable:           d.balanceTaxPayable,
                refund:                   d.expectedRefund,
            });
        }

        const totals = rows.reduce((a, r) => {
            a.grossSalary += r.grossSalary; a.taxableIncome += r.taxableIncome;
            a.totalTax += r.totalTax; a.tdsDeducted += r.tdsDeducted;
            a.projectedMonthlyTDS += r.projectedMonthlyTDS;
            a.chapterVIADeductible += r.chapterVIADeductible;
            a.balancePayable += r.balancePayable; a.refund += r.refund;
            return a;
        }, { grossSalary: 0, taxableIncome: 0, totalTax: 0, tdsDeducted: 0, projectedMonthlyTDS: 0, chapterVIADeductible: 0, balancePayable: 0, refund: 0 });

        logAction(req, "READ", "IncomeTaxReport", orgId, "Form24QAnnexureII", null, null,
            `24Q Annexure II — FY ${fy} — ${rows.length} deductees`);

        return res.status(200).json({
            success: true,
            data: rows,
            meta: {
                financialYear: fy,
                assessmentYear: `${endYear}-${String(endYear + 1).slice(2)}`,
                deductees: rows.length,
                totals,
                note: "Annexure II reports annual deductee-wise salary details, filed with the Q4 Form 24Q return.",
            },
        });
    } catch (err) {
        console.error("[IncomeTaxReport/form-24q-annexure-ii]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// ═════════════════════════════════════════════════════════════════════════════
// 24. ORG-WIDE TDS REGISTER — month × employee TDS deducted vs deposited (challans)
//    GET /api/v1/income-tax-report/tds-register?organizationID=<id>&fy=2025-26
// ═════════════════════════════════════════════════════════════════════════════
export const HandleTDSRegister = async (req, res) => {
    try {
        const fy = req.query.fy || currentFY();
        const { monthPairs } = parseFY(fy);
        const orgId = req.query.organizationID || req.ORGID?.toString();
        if (!orgId) return res.status(400).json({ success: false, message: "organizationID required" });
        if (req.ORGID && !await canAccessEmployee(req, orgId.toString()))
            return res.status(403).json({ success: false, message: "Not authorized for this organization" });

        const descendants = await fetchDescendantOrganizationIds(orgId);
        const orgScope = [orgId, ...descendants];

        const employees = await Employee.find({ organizationID: { $in: orgScope }, status: 'Active' })
            .populate("department", "name")
            .select("firstname lastname empCode panNumber department").lean();
        await fillDeputedHostFields(employees);
        const empIds = employees.map(e => e._id);

        const [calcs, challans] = await Promise.all([
            SalaryCalculation.find({ employee: { $in: empIds }, $or: monthPairs })
                .select("employee month year statutory.tds").lean(),
            TDSChallan.find({ organization: { $in: orgScope }, financialYear: fy })
                .select("quarter depositAmount").lean(),
        ]);

        // Index TDS by employee → "month-year"
        const tdsByEmp = new Map();
        for (const c of calcs) {
            const k = c.employee.toString();
            if (!tdsByEmp.has(k)) tdsByEmp.set(k, {});
            tdsByEmp.get(k)[`${c.month}-${c.year}`] = (c.statutory?.tds || 0);
        }

        const monthKeys = monthPairs.map(({ month, year }) => ({ month, year, key: `${month}-${year}` }));
        const rows = employees.map(emp => {
            const map = tdsByEmp.get(emp._id.toString()) || {};
            const months = monthKeys.map(mk => Math.round(map[mk.key] || 0));
            const total = months.reduce((s, v) => s + v, 0);
            return {
                employee: { _id: emp._id, empCode: emp.empCode, name: `${emp.firstname || ''} ${emp.lastname || ''}`.trim() },
                pan: normalisePAN(emp.panNumber) || null,
                department: emp.department?.name || null,
                months, total,
            };
        }).filter(r => r.total > 0);

        // Column (monthly) totals of TDS deducted
        const monthlyDeducted = monthKeys.map((_, i) => rows.reduce((s, r) => s + r.months[i], 0));
        const totalDeducted = monthlyDeducted.reduce((s, v) => s + v, 0);

        // Quarterly deducted vs deposited (challan reconciliation)
        const Q_OF_MONTH = { 4: 'Q1', 5: 'Q1', 6: 'Q1', 7: 'Q2', 8: 'Q2', 9: 'Q2', 10: 'Q3', 11: 'Q3', 12: 'Q3', 1: 'Q4', 2: 'Q4', 3: 'Q4' };
        const quarterlyDeducted = { Q1: 0, Q2: 0, Q3: 0, Q4: 0 };
        monthKeys.forEach((mk, i) => { quarterlyDeducted[Q_OF_MONTH[mk.month]] += monthlyDeducted[i]; });
        const quarterlyDeposited = { Q1: 0, Q2: 0, Q3: 0, Q4: 0 };
        for (const ch of challans) quarterlyDeposited[ch.quarter] = (quarterlyDeposited[ch.quarter] || 0) + (ch.depositAmount || 0);
        const reconciliation = ['Q1', 'Q2', 'Q3', 'Q4'].map(q => ({
            quarter: q,
            deducted:   Math.round(quarterlyDeducted[q]),
            deposited:  Math.round(quarterlyDeposited[q]),
            difference: Math.round(quarterlyDeducted[q] - quarterlyDeposited[q]),
        }));
        const totalDeposited = Object.values(quarterlyDeposited).reduce((s, v) => s + v, 0);

        logAction(req, "READ", "IncomeTaxReport", orgId, "TDSRegister", null, null,
            `TDS register — FY ${fy} — ${rows.length} employees`);

        return res.status(200).json({
            success: true,
            data: rows,
            meta: {
                financialYear: fy,
                months: monthKeys.map(mk => ({ month: mk.month, year: mk.year })),
                monthlyDeducted: monthlyDeducted.map(v => Math.round(v)),
                totalDeducted:   Math.round(totalDeducted),
                totalDeposited:  Math.round(totalDeposited),
                reconciliation,
                employees: rows.length,
            },
        });
    } catch (err) {
        console.error("[IncomeTaxReport/tds-register]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

// Employee self-service: own Form 12BA
export const HandleGetMyForm12BA = makeSelfHandler(HandleForm12BA);

// ── 20. FORM 16 — Employee self-service: get own Form 16 record ──────────────
// GET /form16/me/:fy   (requires VerifyEmployeeToken — sets req.EMid)
export const HandleGetMyForm16 = async (req, res) => {
    try {
        const employeeId = req.EMid;
        if (!employeeId) return res.status(401).json({ success: false, message: 'Unauthorized' });
        const fy = req.params.fy || currentFY();
        parseFY(fy);

        const record = await Form16Record.findOne({ employee: employeeId, financialYear: fy })
            .select('financialYear status partBHtml partBGeneratedAt tracesPartAFileUrl tracesPartAUploadedAt isFinalized')
            .lean();

        if (!record) return res.status(404).json({ success: false, message: 'Form 16 not yet generated for this FY' });

        // For non-finalized records, render Part B live from current data so the employee always
        // sees the latest format / computation. Once HR finalizes (issues) the certificate, the
        // stored snapshot is frozen and served as-is.
        if (record.partBHtml && !record.isFinalized) {
            try {
                const emp = await Employee.findById(employeeId)
                    .populate('organizationID', 'name Address address TAN tanNumber PAN')
                    .select('firstname lastname empCode panNumber organizationID taxRegimePreference').lean();
                if (emp) {
                    const d = await computeForm16Figures(emp, fy, null);
                    record.partBHtml = renderPartBHtml(emp, emp.organizationID || {}, fy, d);
                }
            } catch (e) {
                console.error('[IncomeTaxReport/form16-me] live-render fallback:', e.message);
            }
        }
        return res.status(200).json({ success: true, data: record });
    } catch (err) {
        console.error('[IncomeTaxReport/form16-me]', err);
        return res.status(500).json({ success: false, message: err.message });
    }
};
