/**
 * StatutoryReports.controller.js
 *
 * Statutory RETURNS / REPORTS for Indian payroll compliance — PF (EPFO), ESI (ESIC),
 * Professional Tax (state), Labour Welfare Fund (state).
 *
 * These reports READ the statutory amounts already computed by utils/statutoryEngine.js and
 * persisted on SalaryCalculation.statutory (pfEmployee, pfEmployerEPS/EPF, pfAdminCharges,
 * pfEDLI, esiEmployee/Employer, pt, lwfEmployee/Employer). They NEVER recompute contributions.
 * Wage bases + NCP that aren't persisted are derived in utils/statutoryReportUtils.js (single
 * source, can't drift from the engine).
 *
 * Portal files (ECR .txt, ESI MC .xls) are emitted as attachments. Registers/statements return
 * JSON for on-screen SmartTable + client-side Excel export. Forms render as HTML → client PDF.
 *
 * TDS-side reports are elsewhere (IncomeTaxReport.controller.js) and already at parity — not here.
 *
 * Report catalog (Phase 2, §F of Docs/STATUTORY_COMPLIANCE_PLAN.md):
 *   PF  → GET /pf/ecr, /pf/register           (Form 5/10/12A/3A/6A + KYC to follow)
 *   ESI → (MC .xls, statement, Form 7 to follow)
 *   PT  → (statement, register, state forms to follow)
 *   LWF → (statement, challans to follow)
 */

import XLSX from 'xlsx';
import { Organization }      from '../models/Organization.model.js';
import { StatutoryConfig }   from '../models/StatutoryConfig.model.js';
import { SalaryCalculation } from '../models/SalaryCalculation.model.js';
import { StatutoryChallan }  from '../models/StatutoryChallan.model.js';
import { computeGratuityBase } from '../utils/statutoryEngine.js';
import { gratuityService, computeGratuityAmount } from '../utils/gratuityEngine.js';
import { EmploymentSpell } from '../models/EmploymentSpell.model.js';
import { resolveScopedOrgIds } from '../utils/orgScopeGuard.js';
import {
    getMonthlySalaryCalcs,
    derivePFWages,
    deriveNCPDays,
    pfAdminChargesWithMin,
    esicExitReasonCode,
    esicMCReasonCode,
    exitDateOf,
    isInReportMonth,
    round2,
} from '../utils/statutoryReportUtils.js';
import {
    renderForm5,
    renderForm10,
    renderForm12A,
    renderForm3A,
    renderForm6A,
    renderESIReturnOfContributions,
    renderChallan,
    renderBonusFormC,
    renderGratuityRegister,
} from '../utils/statutoryFormsHtml.js';

const MONTHS = ['', 'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];
const pad2 = (n) => String(n).padStart(2, '0');
const fullName = (e) => [e?.firstname, e?.lastname].filter(Boolean).join(' ').trim();

// ─── Auth / scope helper ─────────────────────────────────────────────────────
// Resolve the target org from query (Admin) or token (HR), enforce org-tree scope,
// and return { orgId } or throw a {status,message} error object.
const resolveOrgScope = async (req) => {
    const orgId = req.query.organizationID || req.body?.organizationID || req.ORGID?.toString();
    if (!orgId) throw { status: 400, message: 'organizationID is required' };
    // HR (req.ORGID present) may only reach their own org sub-tree; Admin (no ORGID) sees all.
    if (req.ORGID) {
        const allowed = await resolveScopedOrgIds(req);  // own tree ∪ grant — docs/ORG_SCOPE.md
        if (!allowed.has(orgId.toString())) throw { status: 403, message: 'Not authorized for this organization' };
    }
    return { orgId };
};

// Validate + coerce month/year query params.
// Number() (not parseInt) + Number.isInteger, so a malformed value like "5abc" or "6.5" is
// rejected outright instead of parseInt silently truncating it to a plausible-looking 5/6 — a
// truncated value would quietly scope a compliance report/filing to the wrong period. A bounded
// year range (matches HandleSaveChallan's own 2000–2100 bound) is required too: without an upper
// bound, year=99999 sails through and simply matches zero SalaryCalculation rows, returning a
// misleadingly-empty 200 instead of the 400 a garbage input deserves.
const MIN_STATUTORY_YEAR = 2000, MAX_STATUTORY_YEAR = 2100;
const parseMonthYear = (req) => {
    const month = Number(req.query.month);
    const year = Number(req.query.year);
    if (!Number.isInteger(month) || month < 1 || month > 12) throw { status: 400, message: 'month (1–12) is required' };
    if (!Number.isInteger(year) || year < MIN_STATUTORY_YEAR || year > MAX_STATUTORY_YEAR)
        throw { status: 400, message: `year must be between ${MIN_STATUTORY_YEAR} and ${MAX_STATUTORY_YEAR}` };
    return { month, year };
};

const sendErr = (res, err) => {
    const status = err?.status || 500;
    return res.status(status).json({ success: false, message: err?.message || 'Internal Server Error' });
};

// Load org + statutory config together (both needed for every report header).
const loadContext = async (orgId) => {
    const [org, config] = await Promise.all([
        Organization.findById(orgId).lean(),
        StatutoryConfig.findOne({ organizationID: orgId }).lean(),
    ]);
    return { org, config };
};

// ══════════════════════════════════════════════════════════════════════════════
// PF / EPF
// ══════════════════════════════════════════════════════════════════════════════

/**
 * GET /api/v1/statutory-reports/pf/ecr?organizationID=&month=&year=
 *
 * EPFO ECR 2.0 machine file (verified against EPFO's ECR_ForEmployers_FileStructure +
 * Introduction_ECR2.0 specs). Plain text, ONE line per member, exactly 11 fields per line
 * separated by `#~#` (10 delimiters, no trailing delimiter), CRLF line endings, NO header/
 * trailer row, integers only (no decimals/commas), ASCII (no BOM). Field order:
 *   1 UAN · 2 Name · 3 Gross Wages · 4 EPF Wages · 5 EPS Wages · 6 EDLI Wages ·
 *   7 EE Share Remitted · 8 EPS Contribution Remitted · 9 ER Share Remitted (EPF−EPS diff) ·
 *   10 NCP Days · 11 Refund of Advances
 * A full-LOP member appears with all wages/contribs 0 and NCP = days in the wage month.
 * The portal computes the challan (A/c-2 admin ₹500 min + A/c-21 EDLI + establishment summary)
 * separately during "Prepare Challan" — the text file carries member lines only.
 */
export const HandlePFECR = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const { org, config } = await loadContext(orgId);
        if (!config?.pfEnabled) throw { status: 400, message: 'PF is not enabled for this organization' };

        const calcs = await getMonthlySalaryCalcs({ orgId, month, year });

        const lines = [];
        let skippedNoUan = 0;
        for (const c of calcs) {
            const emp = c.employee;
            const st = c.statutory || {};
            // A PF member appears in the ECR even in a zero-wage month (full LOP) — that line
            // carries the NCP days. isPfMemberCalc also drops opt-outs and orphaned (deleted-
            // employee) calcs so no blank-identity line is ever emitted.
            if (!isPfMemberCalc(c)) continue;

            const w = derivePFWages(c, config);
            const uan = (emp?.uanNumber || '').replace(/\D/g, '');
            // A member with no UAN CANNOT be filed — a blank-UAN line makes EPFO reject the whole
            // file. Skip them from the emitted file but surface the count (X-Missing-UAN-Count +
            // the pre-filing validation flag it) so HR can seed the UAN and re-generate.
            if (!uan) { skippedNoUan++; continue; }

            // EPFO: names may contain only A–Z and '.' (no other special chars).
            const name = fullName(emp).toUpperCase().replace(/[^A-Z. ]/g, '').trim();
            const grossW = Math.round(w.grossWages);
            // EPFO NCP rule: when the member earned NO wages this month (full LOP), NCP must equal
            // the number of days in the wage month; otherwise NCP = the LOP days.
            const ncp = grossW === 0 ? (Number(c.totalDaysInMonth) || 0) : deriveNCPDays(c);

            lines.push([
                uan,                                  // 1 UAN (12-digit)
                name,                                 // 2 Member name (as per UAN)
                grossW,                               // 3 Gross wages
                w.epfWages,                           // 4 EPF wages (cap ₹15,000)
                w.epsWages,                           // 5 EPS wages
                w.edliWages,                          // 6 EDLI wages
                Math.round(st.pfEmployee || 0),       // 7 EE share remitted (12% of EPF wages)
                Math.round(st.pfEmployerEPS || 0),    // 8 EPS contribution remitted (8.33% capped)
                Math.round(st.pfEmployerEPF || 0),    // 9 ER share remitted (EPF−EPS diff)
                ncp,                                  // 10 NCP days (whole days)
                0,                                    // 11 Refund of advances (not tracked)
            ].join('#~#'));
        }

        // ECR 2.0: plain-text, one member per line, CRLF-separated, NO header/trailer, NO trailing
        // blank line (a stray empty last record triggers a validation error), integers only.
        const text = lines.join('\r\n');
        const estCode = (config.pfEstablishmentCode || 'ESTABLISHMENT').replace(/[^A-Za-z0-9]/g, '');
        const filename = `ECR_${estCode}_${pad2(month)}${year}.txt`;

        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.setHeader('X-Member-Count', String(lines.length));
        res.setHeader('X-Missing-UAN-Count', String(skippedNoUan));
        return res.status(200).send(text);
    } catch (err) {
        return sendErr(res, err);
    }
};

/**
 * GET /api/v1/statutory-reports/pf/register?organizationID=&month=&year=
 *
 * PF Monthly Register — per-member EE PF, ER EPF, EPS, EDLI, admin, PF wages + establishment
 * totals. A/c-2 admin charges are floored at the ₹500 establishment minimum (A5). JSON for the
 * on-screen table + client Excel export.
 */
export const HandlePFRegister = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const { org, config } = await loadContext(orgId);
        if (!config?.pfEnabled) throw { status: 400, message: 'PF is not enabled for this organization' };

        const calcs = await getMonthlySalaryCalcs({ orgId, month, year });

        const rows = [];
        const totals = { epfWages: 0, epsWages: 0, pfEmployee: 0, pfEmployerEPF: 0, pfEmployerEPS: 0, pfEDLI: 0, pfAdminCharges: 0 };
        for (const c of calcs) {
            const emp = c.employee;
            const st = c.statutory || {};
            // Include PF-enrolled members even in a zero-wage (full-LOP) month; excludes opt-outs
            // and orphaned (deleted-employee) calcs.
            if (!isPfMemberCalc(c)) continue;

            const w = derivePFWages(c, config);
            const row = {
                employeeId: emp?._id?.toString() || '',
                empCode: emp?.empCode || '',
                name: fullName(emp),
                uan: emp?.uanNumber || '',
                pfNumber: emp?.epfNumber || '',
                grossWages: round2(w.grossWages),
                epfWages: w.epfWages,
                epsWages: w.epsWages,
                pfEmployee: round2(st.pfEmployee),          // A/c 1 EE
                pfEmployerEPF: round2(st.pfEmployerEPF),     // A/c 1 ER
                pfEmployerEPS: round2(st.pfEmployerEPS),     // A/c 10 (pension)
                pfEDLI: round2(st.pfEDLI),                   // A/c 21
                pfAdminCharges: round2(st.pfAdminCharges),   // A/c 2 (per-employee, pre-min)
                ncpDays: deriveNCPDays(c),
            };
            rows.push(row);
            totals.epfWages += row.epfWages;
            totals.epsWages += row.epsWages;
            totals.pfEmployee += row.pfEmployee;
            totals.pfEmployerEPF += row.pfEmployerEPF;
            totals.pfEmployerEPS += row.pfEmployerEPS;
            totals.pfEDLI += row.pfEDLI;
            totals.pfAdminCharges += row.pfAdminCharges;
        }

        // A5 — establishment-level A/c-2 admin minimum (default ₹500). Applied to the TOTAL only.
        const adminChargesPayable = pfAdminChargesWithMin(totals.pfAdminCharges, config);
        const adminMinApplied = adminChargesPayable > round2(totals.pfAdminCharges);

        // Challan A/c heads (what the establishment actually deposits).
        const challan = {
            ac1: round2(totals.pfEmployee + totals.pfEmployerEPF), // EPF (EE + ER)
            ac2: adminChargesPayable,                              // Admin (floored)
            ac10: round2(totals.pfEmployerEPS),                    // EPS
            ac21: round2(totals.pfEDLI),                           // EDLI
            ac22: 0,                                               // EDLI admin (nil since 2015)
        };
        challan.total = round2(challan.ac1 + challan.ac2 + challan.ac10 + challan.ac21 + challan.ac22);

        return res.status(200).json({
            success: true,
            data: rows,
            meta: {
                organization: org?.name || '',
                establishmentCode: config.pfEstablishmentCode || '',
                month, year, monthLabel: MONTHS[month],
                memberCount: rows.length,
                totals: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, round2(v)])),
                adminChargesPayable, adminMinApplied,
                challan,
            },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

// ESIC "number of days for which wages paid/payable" = calendar days on rolls minus unpaid (LOP)
// days. This correctly INCLUDES paid weekly-offs + holidays (which presentDays excludes). For a
// prorated month (mid-month join/exit) use the engine's prorated paidDays.
const paidDaysOf = (c) => {
    const prorated = Number(c?.prorateInfo?.paidDays);
    if (prorated > 0) return Math.round(prorated);
    return Math.max(0, Math.round((Number(c?.totalDaysInMonth) || 0) - (Number(c?.lopDays) || 0)));
};

// Emit a spreadsheet as an attachment (SheetJS). bookType 'xlsx' (default) or 'biff8' (.xls —
// required by the ESIC MC portal). When `allText` is set, every cell is forced to a text/string
// type (preserves leading zeros on IP numbers, which ESIC rejects if stripped).
const sendXlsx = (res, aoa, { sheetName, filename, cols, bookType = 'xlsx', allText = false }) => {
    const ws = XLSX.utils.aoa_to_sheet(aoa.map(row => row.map(v => v == null ? '' : String(v))));
    if (allText) {
        // Force text cell type on every populated cell.
        const range = XLSX.utils.decode_range(ws['!ref']);
        for (let R = range.s.r; R <= range.e.r; R++) {
            for (let C = range.s.c; C <= range.e.c; C++) {
                const addr = XLSX.utils.encode_cell({ r: R, c: C });
                if (ws[addr]) { ws[addr].t = 's'; ws[addr].z = '@'; }
            }
        }
    }
    if (cols) ws['!cols'] = cols;
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, sheetName);
    const buf = XLSX.write(wb, { type: 'buffer', bookType });
    const mime = bookType === 'biff8'
        ? 'application/vnd.ms-excel'
        : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.status(200).send(buf);
};

// ══════════════════════════════════════════════════════════════════════════════
// ESI
// ══════════════════════════════════════════════════════════════════════════════

// ESIC MC template column headers — VERBATIM from the official MC_Template1.xls (including
// ESIC's own "workings" typo). Any deviation causes portal rejection.
const ESIC_MC_HEADERS = [
    'IP Number (10 Digits)',
    'IP Name ( Only alphabets and space )',
    'No of Days for which wages paid/payable during the month',
    'Total Monthly Wages',
    'Reason Code for Zero workings days(numeric only; provide 0 for all other reasons- Click on the link for reference)',
    'Last Working Day ( FormatDD-MM-YYYY)',
];

/**
 * GET /api/v1/statutory-reports/esi/monthly-contribution?organizationID=&month=&year=
 *
 * ESIC Monthly Contribution (MC) bulk-upload file — generated to the OFFICIAL MC_Template1.xls
 * spec (verified): a genuine Excel 97-2003 **.xls (BIFF8)** workbook, one header row + exactly 6
 * TEXT-formatted columns A–F (headers verbatim above), no formulas, days/wages as whole numbers,
 * dates DD-MM-YYYY. Every ESI-covered IP mapped this month is listed. Reason Code = 0 with blank
 * Last-Working-Day for any IP with ≥1 working day; a separation code (2 Left Service, etc.) with
 * the LWD only when the IP has 0 working days. Above-ceiling (exempt) IPs are excluded.
 */
export const HandleESIMonthlyContribution = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const { config } = await loadContext(orgId);
        if (!config?.esiEnabled) throw { status: 400, message: 'ESI is not enabled for this organization' };

        const calcs = await getMonthlySalaryCalcs({ orgId, month, year });

        const aoa = [ESIC_MC_HEADERS];
        let count = 0;
        for (const c of calcs) {
            const emp = c.employee;
            const st = c.statutory || {};
            if (!emp) continue;                                  // orphaned calc (deleted employee)
            // Include every ESI-covered IP (not above-ceiling exempt, has an IP number OR a
            // contribution) — even a zero-wage (full-LOP) IP, who is filed with 0 days + a reason.
            if (st.esiExempt) continue;                          // above ₹21k ceiling → not covered
            const covered = !!emp.esiNumber || st.esiEmployee > 0 || st.esiEmployer > 0;
            if (!covered) continue;

            const days = paidDaysOf(c);                          // whole days (rounded)
            const esiWages = days > 0 ? Math.round(Number(st.esiWageBase) || c.grossSalary || 0) : 0;

            // Reason code: ESIC requires 0 (blank LWD) for any IP with ≥1 working day. Only a
            // zero-day IP carries a separation reason code + Last Working Day. Exit is driven by
            // the exit DATE in the month (LWD/relieving/resignation) — not by separationStatus,
            // which can lag — defaulting to code 2 (Left Service) when the status hasn't flipped.
            let reasonCode = '0';
            let lwd = '';
            if (days === 0) {
                const exitDate = exitDateOf(emp);
                if (isInReportMonth(exitDate, month, year)) {
                    reasonCode = esicMCReasonCode(emp?.separationStatus)?.code || '2'; // default Left Service
                    lwd = `${pad2(new Date(exitDate).getDate())}-${pad2(new Date(exitDate).getMonth() + 1)}-${new Date(exitDate).getFullYear()}`;
                } else {
                    reasonCode = '1';                            // On Leave (zero wage, still employed)
                }
            }

            aoa.push([
                emp?.esiNumber || '',                            // A IP Number (10 digits, text)
                fullName(emp).toUpperCase().replace(/[^A-Z ]/g, '').trim(), // B alphabets + space only
                String(days),                                    // C No. of days
                String(esiWages),                                // D Total monthly wages (whole ₹)
                reasonCode,                                      // E Reason code (0 / 1 / 2 …)
                lwd,                                             // F Last working day (DD-MM-YYYY) or blank
            ]);
            count++;
        }

        const empCode = (config.esiEmployerCode || 'ESIC').replace(/[^A-Za-z0-9]/g, '');
        return sendXlsx(res, aoa, {
            sheetName: 'Sheet1',
            filename: `ESI_MC_${empCode}_${pad2(month)}${year}.xls`,
            bookType: 'biff8',   // ESIC accepts Excel 97-2003 (.xls) only
            allText: true,       // all cells Text — preserves the leading zero on IP numbers
            cols: [{ wch: 16 }, { wch: 28 }, { wch: 14 }, { wch: 16 }, { wch: 20 }, { wch: 16 }],
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

/**
 * GET /api/v1/statutory-reports/esi/statement?organizationID=&month=&year=
 *
 * ESI Monthly Statement — per-IP EE + ER ESI + wages + days, with establishment totals and the
 * challan payable. JSON for the on-screen table + client Excel export.
 */
export const HandleESIStatement = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const { org, config } = await loadContext(orgId);
        if (!config?.esiEnabled) throw { status: 400, message: 'ESI is not enabled for this organization' };

        const calcs = await getMonthlySalaryCalcs({ orgId, month, year });

        const rows = [];
        const totals = { wages: 0, esiEmployee: 0, esiEmployer: 0 };
        let exemptCount = 0;
        for (const c of calcs) {
            const emp = c.employee;
            const st = c.statutory || {};
            if (!emp) continue;                                  // orphaned calc (deleted employee)
            if (st.esiExempt) { exemptCount++; continue; }
            if (!(st.esiEmployee > 0 || st.esiEmployer > 0)) continue;

            const wages = Math.round(Number(st.esiWageBase) || c.grossSalary || 0);
            rows.push({
                empCode: emp?.empCode || '',
                name: fullName(emp),
                ipNumber: emp?.esiNumber || '',
                daysWorked: paidDaysOf(c),
                wages,
                esiEmployee: round2(st.esiEmployee),
                esiEmployer: round2(st.esiEmployer),
                total: round2((st.esiEmployee || 0) + (st.esiEmployer || 0)),
            });
            totals.wages += wages;
            totals.esiEmployee += st.esiEmployee || 0;
            totals.esiEmployer += st.esiEmployer || 0;
        }

        // ESIC challan is rounded up to the next rupee at the establishment level.
        const challanPayable = Math.ceil(totals.esiEmployee + totals.esiEmployer);

        return res.status(200).json({
            success: true,
            data: rows,
            meta: {
                organization: org?.name || '',
                employerCode: config.esiEmployerCode || '',
                month, year, monthLabel: MONTHS[month],
                ipCount: rows.length, exemptCount,
                totals: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, round2(v)])),
                challanPayable,
            },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

// ══════════════════════════════════════════════════════════════════════════════
// Professional Tax (PT)
// ══════════════════════════════════════════════════════════════════════════════

// Indian FY (Apr→Mar) month pairs containing a given calendar month/year.
const fyMonthPairs = (month, year) => {
    const startYear = month >= 4 ? year : year - 1;
    const pairs = [];
    for (let m = 4; m <= 12; m++) pairs.push({ month: m, year: startYear });
    for (let m = 1; m <= 3; m++)  pairs.push({ month: m, year: startYear + 1 });
    return { startYear, pairs, label: `${startYear}-${String(startYear + 1).slice(2)}` };
};

/**
 * GET /api/v1/statutory-reports/pt/statement?organizationID=&month=&year=
 *
 * PT Monthly Statement — per-employee PT deducted for the month + establishment total.
 * State comes from StatutoryConfig.ptState. JSON for table + client Excel export.
 */
export const HandlePTStatement = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const { org, config } = await loadContext(orgId);
        if (!config?.ptEnabled) throw { status: 400, message: 'PT is not enabled for this organization' };

        const calcs = await getMonthlySalaryCalcs({ orgId, month, year });
        const rows = [];
        let total = 0;
        for (const c of calcs) {
            const st = c.statutory || {};
            if (!c.employee) continue;                           // orphaned calc (deleted employee)
            if (!(st.pt > 0)) continue;
            rows.push({
                empCode: c.employee?.empCode || '',
                name: fullName(c.employee),
                grossSalary: Math.round(c.grossSalary || 0),
                pt: round2(st.pt),
            });
            total += st.pt || 0;
        }

        return res.status(200).json({
            success: true,
            data: rows,
            meta: {
                organization: org?.name || '',
                state: config.ptState || 'None',
                ptecNumber: config.ptRegistrationNumberEC || '',
                ptrcNumber: config.ptRegistrationNumberRC || '',
                month, year, monthLabel: MONTHS[month],
                employeeCount: rows.length,
                totalPT: round2(total),
            },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

/**
 * GET /api/v1/statutory-reports/pt/register?organizationID=&month=&year=
 *
 * PT Register — YTD PT per employee across the FY that contains the given month, with the
 * constitutional ₹2,500/FY cap check (flags any employee whose YTD PT exceeds the cap).
 */
export const HandlePTRegister = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const { org, config } = await loadContext(orgId);
        if (!config?.ptEnabled) throw { status: 400, message: 'PT is not enabled for this organization' };

        const { pairs, label } = fyMonthPairs(month, year);
        const cap = config.ptAnnualCap ?? 2500;

        // YTD = months from FY start THROUGH the selected month only (never count months that
        // haven't occurred yet, even if payroll was run ahead).
        const cutoff = pairs.findIndex(p => p.month === month && p.year === year);
        const ytdPairs = cutoff >= 0 ? pairs.slice(0, cutoff + 1) : pairs;

        const calcs = await SalaryCalculation.find({
            organizationID: orgId,
            $or: ytdPairs,
        }).populate('employee', 'firstname lastname empCode').lean();

        // Aggregate PT per employee across the FY-to-date.
        const byEmp = new Map();
        for (const c of calcs) {
            if (!c.employee) continue;                 // skip orphaned calcs (deleted employee)
            const st = c.statutory || {};
            if (!(st.pt > 0)) continue;
            const id = c.employee._id.toString();
            if (!byEmp.has(id)) {
                byEmp.set(id, {
                    empCode: c.employee?.empCode || '',
                    name: fullName(c.employee),
                    months: {},
                    ytdPT: 0,
                });
            }
            const rec = byEmp.get(id);
            rec.months[c.month] = round2(st.pt);
            rec.ytdPT += st.pt || 0;
        }

        let overCapCount = 0;
        const rows = [...byEmp.values()].map(r => {
            const ytdPT = round2(r.ytdPT);
            const overCap = ytdPT > cap + 0.01;
            if (overCap) overCapCount++;
            return { ...r, ytdPT, overCap };
        });

        return res.status(200).json({
            success: true,
            data: rows,
            meta: {
                organization: org?.name || '',
                state: config.ptState || 'None',
                fy: label, annualCap: cap,
                employeeCount: rows.length, overCapCount,
                totalPT: round2(rows.reduce((s, r) => s + r.ytdPT, 0)),
            },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

// ══════════════════════════════════════════════════════════════════════════════
// Labour Welfare Fund (LWF)
// ══════════════════════════════════════════════════════════════════════════════

/**
 * GET /api/v1/statutory-reports/lwf/statement?organizationID=&month=&year=
 *
 * LWF Contribution Statement — per-employee EE + ER LWF for the month. LWF only deducts in the
 * configured due month(s) (Monthly = every month; HalfYearly/Annual = lwfDeductionMonths), so a
 * non-due month legitimately returns zero rows.
 */
export const HandleLWFStatement = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const { org, config } = await loadContext(orgId);
        if (!config?.lwfEnabled) throw { status: 400, message: 'LWF is not enabled for this organization' };

        const calcs = await getMonthlySalaryCalcs({ orgId, month, year });
        const rows = [];
        const totals = { lwfEmployee: 0, lwfEmployer: 0 };
        for (const c of calcs) {
            const st = c.statutory || {};
            if (!c.employee) continue;                           // orphaned calc (deleted employee)
            if (!(st.lwfEmployee > 0 || st.lwfEmployer > 0)) continue;
            rows.push({
                empCode: c.employee?.empCode || '',
                name: fullName(c.employee),
                lwfEmployee: round2(st.lwfEmployee),
                lwfEmployer: round2(st.lwfEmployer),
                total: round2((st.lwfEmployee || 0) + (st.lwfEmployer || 0)),
            });
            totals.lwfEmployee += st.lwfEmployee || 0;
            totals.lwfEmployer += st.lwfEmployer || 0;
        }

        const isDueMonth = config.lwfFrequency === 'Monthly'
            || (Array.isArray(config.lwfDeductionMonths) && config.lwfDeductionMonths.includes(month));

        return res.status(200).json({
            success: true,
            data: rows,
            meta: {
                organization: org?.name || '',
                state: config.lwfState || 'None',
                registrationNumber: config.lwfRegistrationNumber || '',
                frequency: config.lwfFrequency,
                deductionMonths: config.lwfDeductionMonths || [],
                isDueMonth,
                month, year, monthLabel: MONTHS[month],
                employeeCount: rows.length,
                totals: Object.fromEntries(Object.entries(totals).map(([k, v]) => [k, round2(v)])),
                grandTotal: round2(totals.lwfEmployee + totals.lwfEmployer),
            },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

// ══════════════════════════════════════════════════════════════════════════════
// PF PAPER FORMS (HTML → client PDF) + KYC
// ══════════════════════════════════════════════════════════════════════════════

// True when `date` falls in the given calendar month/year.
const dateInMonth = (d, month, year) => d
    && new Date(d).getMonth() + 1 === month && new Date(d).getFullYear() === year;

// Is this calc a PF member? (mirrors the ECR/register gate)
const isPfMemberCalc = (c) => {
    const emp = c.employee, st = c.statutory || {};
    if (!emp) return false;               // orphaned calc (deleted employee) — never emit
    if (emp.pfOptOut) return false;
    return st.pfEmployee > 0 || st.pfEmployer > 0 || !!emp.uanNumber || !!emp.epfNumber || (Number(st.pfWageBase) > 0);
};

/**
 * GET /api/v1/statutory-reports/pf/form-12a?organizationID=&month=&year=
 * PF Form 12A — monthly statement of contributions (A/c heads). Returns { data: { html } }.
 */
export const HandlePFForm12A = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const { org, config } = await loadContext(orgId);
        if (!config?.pfEnabled) throw { status: 400, message: 'PF is not enabled for this organization' };

        const calcs = await getMonthlySalaryCalcs({ orgId, month, year });
        const s = { memberCount: 0, totalWages: 0, epsWages: 0, eeEPF: 0, erEPF: 0, eps: 0, admin: 0, edli: 0, joiners: 0, leavers: 0 };
        for (const c of calcs) {
            if (!isPfMemberCalc(c)) continue;
            const st = c.statutory || {};
            const w = derivePFWages(c, config);
            s.memberCount++;
            s.totalWages += w.epfWages;
            s.epsWages += w.epsWages;
            s.eeEPF += st.pfEmployee || 0;
            s.erEPF += st.pfEmployerEPF || 0;
            s.eps += st.pfEmployerEPS || 0;
            s.admin += st.pfAdminCharges || 0;
            s.edli += st.pfEDLI || 0;
            // Subscriber reconciliation (Form 5 joiners / Form 10 leavers this month).
            if (dateInMonth(c.employee?.joiningDate, month, year)) s.joiners++;
            if (esicExitReasonCode(c.employee?.separationStatus) && dateInMonth(exitDateOf(c.employee), month, year)) s.leavers++;
        }
        s.admin = pfAdminChargesWithMin(s.admin, config); // A5 establishment min
        s.grandTotal = round2(s.eeEPF + s.erEPF + s.eps + s.admin + s.edli);
        ['totalWages', 'epsWages', 'eeEPF', 'erEPF', 'eps', 'edli'].forEach(k => { s[k] = round2(s[k]); });

        const html = renderForm12A({ org, config, monthLabel: MONTHS[month], year, summary: s });
        return res.status(200).json({ success: true, data: { html }, meta: { memberCount: s.memberCount } });
    } catch (err) {
        return sendErr(res, err);
    }
};

/**
 * GET /api/v1/statutory-reports/pf/form-5?organizationID=&month=&year=   (joiners)
 * GET /api/v1/statutory-reports/pf/form-10?organizationID=&month=&year=  (leavers)
 */
export const HandlePFForm5 = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const { org, config } = await loadContext(orgId);
        // Every other PF handler in this file gates on pfEnabled; this one didn't, so an org that
        // has never registered for PF (but has legacy/master-data UAN numbers on some employees)
        // could still generate a filable-looking EPFO Form 5 — a real gap, confirmed against live
        // data (an ESI-only org with pfEnabled:false, whose employee carries a UAN, produced a
        // joiner row here).
        if (!config?.pfEnabled) throw { status: 400, message: 'PF is not enabled for this organization' };
        const calcs = await getMonthlySalaryCalcs({ orgId, month, year });
        const rows = calcs
            .filter(c => isPfMemberCalc(c) && dateInMonth(c.employee?.joiningDate, month, year))
            .map(c => ({
                accountNo: c.employee?.epfNumber || c.employee?.uanNumber || '',
                name: fullName(c.employee),
                father: c.employee?.fatherName || c.employee?.spouseName || '',
                dob: c.employee?.dateOfBirth,
                sex: (c.employee?.gender || '').charAt(0).toUpperCase(),
                doj: c.employee?.joiningDate,
                prevService: '',
            }));
        const html = renderForm5({ org, config, monthLabel: MONTHS[month], year, rows });
        return res.status(200).json({ success: true, data: { html }, meta: { count: rows.length } });
    } catch (err) {
        return sendErr(res, err);
    }
};

export const HandlePFForm10 = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const { org, config } = await loadContext(orgId);
        // See HandlePFForm5 above — same gate, for the same reason (leavers form must not be
        // generated for an org that hasn't enabled/registered for PF).
        if (!config?.pfEnabled) throw { status: 400, message: 'PF is not enabled for this organization' };
        const calcs = await getMonthlySalaryCalcs({ orgId, month, year });
        const rows = calcs
            // A member is a leaver if their exit date (LWD / relieving / resignation) falls in the
            // month — driven by the DATE, not by separationStatus (which can lag the actual exit).
            .filter(c => c.employee && dateInMonth(exitDateOf(c.employee), month, year))
            .map(c => ({
                accountNo: c.employee?.epfNumber || c.employee?.uanNumber || '',
                name: fullName(c.employee),
                father: c.employee?.fatherName || c.employee?.spouseName || '',
                dol: exitDateOf(c.employee),
                reason: esicExitReasonCode(c.employee?.separationStatus)?.label || 'Cessation of service',
            }));
        const html = renderForm10({ org, config, monthLabel: MONTHS[month], year, rows });
        return res.status(200).json({ success: true, data: { html }, meta: { count: rows.length } });
    } catch (err) {
        return sendErr(res, err);
    }
};

// Aggregate PF figures across an FY (for Form 3A / 6A): per-member months + totals, AND a
// month-wise A/c-head reconciliation grid (A/c 1/10/21/2) for Form 6A.
const aggregatePFByMember = async (orgId, config, pairs) => {
    const calcs = await SalaryCalculation.find({ organizationID: orgId, $or: pairs })
        .populate('employee', 'firstname lastname empCode uanNumber epfNumber fatherName spouseName pfOptOut')
        .lean();
    const byEmp = new Map();
    const recon = { months: {}, totals: { ac1: 0, ac10: 0, ac21: 0, ac2: 0 } };
    for (const c of calcs) {
        if (!c.employee || !isPfMemberCalc(c)) continue;
        const st = c.statutory || {};
        const id = c.employee._id.toString();
        if (!byEmp.has(id)) {
            byEmp.set(id, {
                id, name: fullName(c.employee), uan: c.employee.uanNumber || '',
                pfNumber: c.employee.epfNumber || '',
                father: c.employee.fatherName || c.employee.spouseName || '', months: {},
                totals: { wages: 0, ee: 0, erEPF: 0, eps: 0 },
            });
        }
        const rec = byEmp.get(id);
        const w = derivePFWages(c, config);
        rec.months[c.month] = {
            wages: w.epfWages, ee: st.pfEmployee || 0, erEPF: st.pfEmployerEPF || 0,
            eps: st.pfEmployerEPS || 0, ncp: deriveNCPDays(c),
        };
        rec.totals.wages += w.epfWages;
        rec.totals.ee += st.pfEmployee || 0;
        rec.totals.erEPF += st.pfEmployerEPF || 0;
        rec.totals.eps += st.pfEmployerEPS || 0;
        // Month-wise A/c reconciliation.
        const rm = recon.months[c.month] || (recon.months[c.month] = { ac1: 0, ac10: 0, ac21: 0, ac2: 0 });
        rm.ac1 += (st.pfEmployee || 0) + (st.pfEmployerEPF || 0);
        rm.ac10 += st.pfEmployerEPS || 0;
        rm.ac21 += st.pfEDLI || 0;
        rm.ac2 += st.pfAdminCharges || 0;
        recon.totals.ac1 += (st.pfEmployee || 0) + (st.pfEmployerEPF || 0);
        recon.totals.ac10 += st.pfEmployerEPS || 0;
        recon.totals.ac21 += st.pfEDLI || 0;
        recon.totals.ac2 += st.pfAdminCharges || 0;
    }
    return { members: [...byEmp.values()], reconciliation: recon };
};

/**
 * GET /api/v1/statutory-reports/pf/form-3a?organizationID=&month=&year=&employeeId=
 * PF Form 3A — a member's annual contribution card for the FY containing month/year.
 */
export const HandlePFForm3A = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const employeeId = req.query.employeeId;
        if (!employeeId) throw { status: 400, message: 'employeeId is required for Form 3A' };
        const { org, config } = await loadContext(orgId);
        if (!config?.pfEnabled) throw { status: 400, message: 'PF is not enabled for this organization' };

        const { pairs, label } = fyMonthPairs(month, year);
        const { members } = await aggregatePFByMember(orgId, config, pairs);
        const member = members.find(m => m.id === employeeId.toString());
        if (!member) throw { status: 404, message: 'No PF contributions found for this member in the FY' };

        const html = renderForm3A({ org, config, fyLabel: label, member });
        return res.status(200).json({ success: true, data: { html }, meta: { fy: label } });
    } catch (err) {
        return sendErr(res, err);
    }
};

/**
 * GET /api/v1/statutory-reports/pf/form-6a?organizationID=&month=&year=
 * PF Form 6A — annual consolidated return (all members) for the FY containing month/year.
 */
export const HandlePFForm6A = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const { org, config } = await loadContext(orgId);
        if (!config?.pfEnabled) throw { status: 400, message: 'PF is not enabled for this organization' };

        const { pairs, label } = fyMonthPairs(month, year);
        const { members: agg, reconciliation } = await aggregatePFByMember(orgId, config, pairs);
        const members = agg
            .map(m => ({ name: m.name, pfNumber: m.pfNumber, uan: m.uan, wages: m.totals.wages, ee: m.totals.ee, erEPF: m.totals.erEPF, eps: m.totals.eps }))
            .sort((a, b) => a.name.localeCompare(b.name));
        const totals = members.reduce((t, m) => ({
            wages: t.wages + m.wages, ee: t.ee + m.ee, erEPF: t.erEPF + m.erEPF, eps: t.eps + m.eps,
        }), { wages: 0, ee: 0, erEPF: 0, eps: 0 });

        const html = renderForm6A({ org, config, fyLabel: label, members, totals, reconciliation });
        return res.status(200).json({ success: true, data: { html }, meta: { fy: label, memberCount: members.length } });
    } catch (err) {
        return sendErr(res, err);
    }
};

/**
 * GET /api/v1/statutory-reports/pf/kyc?organizationID=&month=&year=
 * PF KYC seeding sheet (.xls) — UAN + identity docs (Aadhaar/PAN/Bank) per PF member for
 * UAN-KYC upload prep. (EPFO's exact KYC text layout varies; this is a prep register.)
 */
export const HandlePFKYC = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const { config } = await loadContext(orgId);
        if (!config?.pfEnabled) throw { status: 400, message: 'PF is not enabled for this organization' };

        const calcs = await getMonthlySalaryCalcs({ orgId, month, year });
        const header = ['Emp Code', 'Name', 'UAN', 'PF Number', 'Aadhaar', 'PAN', 'Bank A/c', 'IFSC', 'Bank Name'];
        const aoa = [header];
        for (const c of calcs) {
            if (!isPfMemberCalc(c)) continue;
            const e = c.employee || {};
            aoa.push([
                String(e.empCode || ''), fullName(e).toUpperCase(),
                String(e.uanNumber || ''), String(e.epfNumber || ''),
                String(e.aadharNumber || ''), String((e.panNumber || '').toUpperCase()),
                String(e.bankAccountNumber || ''), String((e.ifscCode || '').toUpperCase()),
                String(e.bankName || ''),
            ]);
        }
        const estCode = (config.pfEstablishmentCode || 'PF').replace(/[^A-Za-z0-9]/g, '');
        return sendXlsx(res, aoa, {
            sheetName: 'PF KYC',
            filename: `PF_KYC_${estCode}_${pad2(month)}${year}.xlsx`,
            cols: [{ wch: 12 }, { wch: 26 }, { wch: 14 }, { wch: 16 }, { wch: 14 }, { wch: 12 }, { wch: 18 }, { wch: 12 }, { wch: 20 }],
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

// ══════════════════════════════════════════════════════════════════════════════
// ESI Form 5 — half-yearly Return of Contributions (Regulation 26)
// ══════════════════════════════════════════════════════════════════════════════

// ESI contribution periods: Apr–Sep (H1) and Oct–Mar (H2).
const esiHalfYear = (month, year) => {
    if (month >= 4 && month <= 9) {
        return { months: [4, 5, 6, 7, 8, 9].map(m => ({ month: m, year })), label: `Apr–Sep ${year}` };
    }
    if (month >= 10) {
        return { months: [10, 11, 12].map(m => ({ month: m, year })).concat([1, 2, 3].map(m => ({ month: m, year: year + 1 }))), label: `Oct ${year} – Mar ${year + 1}` };
    }
    // Jan–Mar → belongs to the Oct(prev)–Mar period.
    return { months: [10, 11, 12].map(m => ({ month: m, year: year - 1 })).concat([1, 2, 3].map(m => ({ month: m, year }))), label: `Oct ${year - 1} – Mar ${year}` };
};

/**
 * GET /api/v1/statutory-reports/esi/return-of-contributions?organizationID=&month=&year=
 * ESI Form 5 (Reg. 26) — half-yearly Return of Contributions for the contribution period
 * (Apr–Sep / Oct–Mar) containing month/year.
 */
export const HandleESIReturnOfContributions = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const { org, config } = await loadContext(orgId);
        if (!config?.esiEnabled) throw { status: 400, message: 'ESI is not enabled for this organization' };

        const { months, label } = esiHalfYear(month, year);
        const calcs = await SalaryCalculation.find({ organizationID: orgId, $or: months })
            .populate('employee', 'firstname lastname esiNumber separationStatus lastWorkingDay relievingDate').lean();

        const byEmp = new Map();
        for (const c of calcs) {
            if (!c.employee) continue;
            const st = c.statutory || {};
            if (st.esiExempt || !(st.esiEmployee > 0 || st.esiEmployer > 0)) continue;
            const id = c.employee._id.toString();
            if (!byEmp.has(id)) {
                // Still working = not in a terminal separation state.
                byEmp.set(id, {
                    name: fullName(c.employee), ip: c.employee.esiNumber || '',
                    days: 0, wages: 0, ee: 0, er: 0,
                    stillWorking: !esicExitReasonCode(c.employee.separationStatus),
                });
            }
            const rec = byEmp.get(id);
            rec.days += paidDaysOf(c);
            rec.wages += Number(st.esiWageBase) || c.grossSalary || 0;
            rec.ee += st.esiEmployee || 0;
            rec.er += st.esiEmployer || 0;
        }
        const members = [...byEmp.values()].sort((a, b) => a.name.localeCompare(b.name));
        const totals = members.reduce((t, m) => ({ days: t.days + m.days, wages: t.wages + m.wages, ee: t.ee + m.ee, er: t.er + m.er }), { days: 0, wages: 0, ee: 0, er: 0 });

        const html = renderESIReturnOfContributions({ org, config, periodLabel: label, members, totals });
        return res.status(200).json({ success: true, data: { html }, meta: { period: label, ipCount: members.length } });
    } catch (err) {
        return sendErr(res, err);
    }
};

// ══════════════════════════════════════════════════════════════════════════════
// PT / LWF state challans
// ══════════════════════════════════════════════════════════════════════════════

/**
 * GET /api/v1/statutory-reports/pt/challan?organizationID=&month=&year=
 * Professional Tax payment challan (state-parameterised) for the month.
 */
export const HandlePTChallan = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const { org, config } = await loadContext(orgId);
        if (!config?.ptEnabled) throw { status: 400, message: 'PT is not enabled for this organization' };

        const calcs = await getMonthlySalaryCalcs({ orgId, month, year });
        let total = 0, count = 0;
        // Group employees by the PT amount deducted → slab-wise grid (Form III-B / Form 5 body).
        const byAmount = new Map();
        for (const c of calcs) {
            if (!c.employee) continue;
            const pt = c.statutory?.pt || 0;
            if (pt > 0) {
                total += pt; count++;
                byAmount.set(pt, (byAmount.get(pt) || 0) + 1);
            }
        }
        const slabTable = [...byAmount.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([rate, cnt]) => ({ slab: `PT @ ₹${rate}/month`, rate, count: cnt, amount: round2(rate * cnt) }));

        const html = renderChallan({
            kind: 'PT', org, config, periodLabel: `${MONTHS[month]} ${year}`,
            stateName: config.ptState || 'State', regNo: config.ptRegistrationNumberRC || '',
            employeeCount: count, slabTable,
            lines: [
                { label: 'Amount of Tax', amount: round2(total) },
                { label: 'Interest u/s (delayed payment)', amount: 0 },
                { label: 'Penalty', amount: 0 },
            ],
            total: round2(total),
        });
        return res.status(200).json({ success: true, data: { html }, meta: { total: round2(total), employeeCount: count } });
    } catch (err) {
        return sendErr(res, err);
    }
};

/**
 * GET /api/v1/statutory-reports/lwf/challan?organizationID=&month=&year=
 * Labour Welfare Fund payment challan (state-parameterised) for the month.
 */
export const HandleLWFChallan = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const { org, config } = await loadContext(orgId);
        if (!config?.lwfEnabled) throw { status: 400, message: 'LWF is not enabled for this organization' };

        const calcs = await getMonthlySalaryCalcs({ orgId, month, year });
        let ee = 0, er = 0, count = 0;
        for (const c of calcs) {
            const st = c.statutory || {};
            if (!c.employee) continue;
            if (st.lwfEmployee > 0 || st.lwfEmployer > 0) { ee += st.lwfEmployee || 0; er += st.lwfEmployer || 0; count++; }
        }
        const total = round2(ee + er);
        const html = renderChallan({
            kind: 'LWF', org, config, periodLabel: `${MONTHS[month]} ${year}`,
            stateName: config.lwfState || 'State', regNo: config.lwfRegistrationNumber || '',
            employeeCount: count,
            lines: [
                { label: `Employees' contribution (@ ₹${config.lwfEmployeeAmount ?? 0} × ${count})`, amount: round2(ee) },
                { label: `Employer's contribution (@ ₹${config.lwfEmployerAmount ?? 0} × ${count})`, amount: round2(er) },
            ],
            total,
        });
        return res.status(200).json({ success: true, data: { html }, meta: { total, employeeCount: count } });
    } catch (err) {
        return sendErr(res, err);
    }
};

// ══════════════════════════════════════════════════════════════════════════════
// ⭐ DIFFERENTIATORS — pre-filing validation + compliance calendar
// ══════════════════════════════════════════════════════════════════════════════

/**
 * GET /api/v1/statutory-reports/validation?organizationID=&month=&year=
 *
 * Pre-filing validation — scans the month's payroll and surfaces issues that would cause a
 * portal rejection or a compliance gap BEFORE filing (missing UAN/IP/PAN, missing establishment
 * codes, PT over the ₹2,500 cap, admin-below-min auto-floor), plus the expected challan totals
 * per stream so HR can reconcile against the amount actually paid. greytHR stops at file-gen —
 * this is our pre-filing safety net.
 */
export const HandlePreFilingValidation = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const { org, config } = await loadContext(orgId);
        const calcs = await getMonthlySalaryCalcs({ orgId, month, year });

        const findings = []; // { stream, severity: 'error'|'warning'|'info', message, count?, employees? }
        const add = (stream, severity, message, employees) =>
            findings.push({ stream, severity, message, count: employees?.length, employees: employees?.slice(0, 50) });

        const liability = {};

        // ── PF ──
        if (config?.pfEnabled) {
            const pfMembers = calcs.filter(isPfMemberCalc);
            const noUan = pfMembers.filter(c => !c.employee?.uanNumber).map(c => fullName(c.employee) || c.employee?.empCode);
            if (!config.pfEstablishmentCode) add('PF', 'error', 'PF establishment code is not set (required for the ECR header/filename). Add it in Statutory Config.');
            if (noUan.length) add('PF', 'warning', `${noUan.length} PF member(s) have no UAN — EPFO requires a UAN per member.`, noUan);
            let eeEPF = 0, erEPF = 0, eps = 0, admin = 0, edli = 0;
            for (const c of pfMembers) {
                const st = c.statutory || {};
                eeEPF += st.pfEmployee || 0; erEPF += st.pfEmployerEPF || 0; eps += st.pfEmployerEPS || 0;
                admin += st.pfAdminCharges || 0; edli += st.pfEDLI || 0;
            }
            const adminFloored = pfAdminChargesWithMin(admin, config);
            if (adminFloored > round2(admin)) add('PF', 'info', `A/c-2 admin charges auto-raised to the ₹${config.pfAdminChargesMin ?? 500} establishment minimum (was ${round2(admin)}).`);
            liability.pf = { ac1: round2(eeEPF + erEPF), ac2: adminFloored, ac10: round2(eps), ac21: round2(edli), total: round2(eeEPF + erEPF + eps + adminFloored + edli), members: pfMembers.length };
        }

        // ── ESI ──
        if (config?.esiEnabled) {
            const ips = calcs.filter(c => c.employee && !c.statutory?.esiExempt && (c.statutory?.esiEmployee > 0 || c.statutory?.esiEmployer > 0));
            const noIp = ips.filter(c => !c.employee?.esiNumber).map(c => fullName(c.employee) || c.employee?.empCode);
            if (!config.esiEmployerCode) add('ESI', 'error', 'ESIC employer code is not set (required for the MC file header).');
            if (noIp.length) add('ESI', 'warning', `${noIp.length} contributing IP(s) have no ESIC/IP number.`, noIp);
            let ee = 0, er = 0;
            for (const c of ips) { ee += c.statutory.esiEmployee || 0; er += c.statutory.esiEmployer || 0; }
            liability.esi = { ee: round2(ee), er: round2(er), total: Math.ceil(ee + er), ips: ips.length };
        }

        // ── PT (cap check across FY-to-date) ──
        if (config?.ptEnabled) {
            const { pairs } = fyMonthPairs(month, year);
            const cutoff = pairs.findIndex(p => p.month === month && p.year === year);
            const ytdPairs = cutoff >= 0 ? pairs.slice(0, cutoff + 1) : pairs;
            const fyCalcs = await SalaryCalculation.find({ organizationID: orgId, $or: ytdPairs })
                .populate('employee', 'firstname lastname empCode').lean();
            const cap = config.ptAnnualCap ?? 2500;
            const ytd = new Map();
            for (const c of fyCalcs) {
                if (!c.employee || !(c.statutory?.pt > 0)) continue;
                const id = c.employee._id.toString();
                ytd.set(id, { name: fullName(c.employee), pt: (ytd.get(id)?.pt || 0) + c.statutory.pt });
            }
            const overCap = [...ytd.values()].filter(v => v.pt > cap + 0.01).map(v => `${v.name} (₹${Math.round(v.pt)})`);
            if (overCap.length) add('PT', 'error', `${overCap.length} employee(s) exceed the ₹${cap} annual PT cap YTD.`, overCap);
            if (!config.ptRegistrationNumberRC) add('PT', 'warning', 'PT Registration Certificate (PTRC) number is not set.');
            // Match HandlePTStatement/HandlePTChallan's own filter (skip orphaned calcs whose
            // employee was later deleted) — otherwise this declared liability can silently drift
            // above the PT Statement/Register totals it's supposed to reconcile against.
            const monthPT = calcs.reduce((s, c) => s + (c.employee ? (c.statutory?.pt || 0) : 0), 0);
            liability.pt = { total: round2(monthPT) };
        }

        // ── LWF (only on due months) ──
        if (config?.lwfEnabled) {
            const isDue = config.lwfFrequency === 'Monthly'
                || (Array.isArray(config.lwfDeductionMonths) && config.lwfDeductionMonths.includes(month));
            if (isDue) {
                if (!config.lwfRegistrationNumber) add('LWF', 'warning', 'LWF registration number is not set.');
                let ee = 0, er = 0;
                for (const c of calcs) { if (!c.employee) continue; ee += c.statutory?.lwfEmployee || 0; er += c.statutory?.lwfEmployer || 0; }
                liability.lwf = { ee: round2(ee), er: round2(er), total: round2(ee + er) };
            }
        }

        const errorCount = findings.filter(f => f.severity === 'error').length;
        const warningCount = findings.filter(f => f.severity === 'warning').length;
        return res.status(200).json({
            success: true,
            data: findings,
            meta: {
                organization: org?.name || '',
                month, year, monthLabel: MONTHS[month],
                errorCount, warningCount,
                readyToFile: errorCount === 0,
                liability,
            },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

/**
 * GET /api/v1/statutory-reports/calendar?organizationID=&month=&year=
 *
 * Compliance calendar — statutory due dates for the given payroll month (PF ECR, ESI contribution,
 * PT, LWF, plus the quarterly TDS 24Q), so HR sees what's due and when at a glance.
 */
export const HandleComplianceCalendar = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const { org, config } = await loadContext(orgId);

        // Next-month date for "due by Nth of following month" deadlines.
        const nextM = month === 12 ? 1 : month + 1;
        const nextY = month === 12 ? year + 1 : year;
        const dueOn = (day, m = nextM, y = nextY) => new Date(y, m - 1, day).toISOString().slice(0, 10);
        const items = [];

        if (config?.pfEnabled) items.push({ stream: 'PF', title: 'EPF ECR upload & challan payment', dueDate: dueOn(15), note: 'EPFO — by 15th of the following month' });
        if (config?.esiEnabled) items.push({ stream: 'ESI', title: 'ESI contribution payment', dueDate: dueOn(15), note: 'ESIC — by 15th of the following month' });
        if (config?.ptEnabled) items.push({ stream: 'PT', title: `Professional Tax payment (${config.ptState || 'state'})`, dueDate: dueOn(21), note: 'State-specific — typically by ~21st (verify your state deadline)' });
        if (config?.lwfEnabled) {
            const isDue = config.lwfFrequency === 'Monthly'
                || (Array.isArray(config.lwfDeductionMonths) && config.lwfDeductionMonths.includes(month));
            if (isDue) items.push({ stream: 'LWF', title: `Labour Welfare Fund payment (${config.lwfState || 'state'})`, dueDate: dueOn(15), note: `${config.lwfFrequency} — state deadline (verify)` });
        }
        // Quarterly TDS 24Q — due at end of the month following the quarter.
        const q = month <= 3 ? 4 : month <= 6 ? 1 : month <= 9 ? 2 : 3;
        const qDueMonthYear = { 1: { m: 7, y: year }, 2: { m: 10, y: year }, 3: { m: 1, y: year + 1 }, 4: { m: 5, y: year } }[q];
        items.push({ stream: 'TDS', title: `Form 24Q Q${q} (TDS return)`, dueDate: dueOn(31, qDueMonthYear.m, qDueMonthYear.y), note: 'Quarterly — end of the month following the quarter' });

        return res.status(200).json({
            success: true,
            data: items.sort((a, b) => a.dueDate.localeCompare(b.dueDate)),
            meta: { organization: org?.name || '', month, year, monthLabel: MONTHS[month] },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

// ══════════════════════════════════════════════════════════════════════════════
// ESI — Monthly Summary + Challan
// ══════════════════════════════════════════════════════════════════════════════

/**
 * GET /api/v1/statutory-reports/esi/summary?organizationID=&month=&year=
 * ESI Monthly Summary — org-level totals (IP count, wages, EE/ER, challan). JSON.
 */
export const HandleESISummary = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const { org, config } = await loadContext(orgId);
        if (!config?.esiEnabled) throw { status: 400, message: 'ESI is not enabled for this organization' };
        const calcs = await getMonthlySalaryCalcs({ orgId, month, year });
        let ipCount = 0, wages = 0, ee = 0, er = 0, exemptCount = 0;
        for (const c of calcs) {
            const st = c.statutory || {};
            if (!c.employee) continue;                           // orphaned calc (deleted employee)
            if (st.esiExempt) { exemptCount++; continue; }
            if (!(st.esiEmployee > 0 || st.esiEmployer > 0)) continue;
            ipCount++;
            wages += Number(st.esiWageBase) || c.grossSalary || 0;
            ee += st.esiEmployee || 0; er += st.esiEmployer || 0;
        }
        return res.status(200).json({
            success: true,
            data: { ipCount, exemptCount, wages: round2(wages), employeeContribution: round2(ee), employerContribution: round2(er), challanPayable: Math.ceil(ee + er) },
            meta: { organization: org?.name || '', employerCode: config.esiEmployerCode || '', month, year, monthLabel: MONTHS[month] },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

/**
 * GET /api/v1/statutory-reports/esi/challan?organizationID=&month=&year=
 * ESI payment challan (HTML → PDF).
 */
export const HandleESIChallan = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const { org, config } = await loadContext(orgId);
        if (!config?.esiEnabled) throw { status: 400, message: 'ESI is not enabled for this organization' };
        const calcs = await getMonthlySalaryCalcs({ orgId, month, year });
        let ee = 0, er = 0, count = 0;
        for (const c of calcs) {
            const st = c.statutory || {};
            if (!c.employee) continue;                           // orphaned calc (deleted employee)
            if (st.esiExempt || !(st.esiEmployee > 0 || st.esiEmployer > 0)) continue;
            ee += st.esiEmployee || 0; er += st.esiEmployer || 0; count++;
        }
        const total = Math.ceil(ee + er);
        const html = renderChallan({
            kind: 'ESI', org, config, periodLabel: `${MONTHS[month]} ${year}`,
            stateName: 'ESIC', regNo: config.esiEmployerCode || '', regLabel: 'ESIC Employer Code',
            employeeCount: count,
            lines: [
                { label: `Employees' contribution (0.75%)`, amount: round2(ee) },
                { label: `Employer's contribution (3.25%)`, amount: round2(er) },
            ],
            total,
        });
        return res.status(200).json({ success: true, data: { html }, meta: { total, ipCount: count } });
    } catch (err) {
        return sendErr(res, err);
    }
};

// ══════════════════════════════════════════════════════════════════════════════
// F5 — Bonus (Payment of Bonus Act) + Gratuity (Payment of Gratuity Act)
// ══════════════════════════════════════════════════════════════════════════════

// Aggregate each employee's annual Basic+DA (gratuity base) + days worked across an FY.
// Bonus calc ceiling (₹7,000/month, Payment of Bonus Act) — capped PER MONTH, not on the average.
const BONUS_CALC_CEILING = 7000;
const aggregateAnnualBasicDA = async (orgId, pairs) => {
    // Sort chronologically so `lastBasicDA` is genuinely the LAST processed month (Mongo natural
    // order is not month order; revisions/reprocessing reshuffle it).
    const calcs = await SalaryCalculation.find({ organizationID: orgId, $or: pairs })
        .sort({ year: 1, month: 1 })
        .populate('employee', 'firstname lastname empCode fatherName spouseName joiningDate status separationStatus').lean();
    const byEmp = new Map();
    for (const c of calcs) {
        if (!c.employee) continue;
        const id = c.employee._id.toString();
        const basicDA = computeGratuityBase(c.salarySetsBreakdown || []);
        if (!byEmp.has(id)) {
            byEmp.set(id, {
                id, name: fullName(c.employee),
                father: c.employee.fatherName || c.employee.spouseName || '',
                joiningDate: c.employee.joiningDate, status: c.employee.status,
                annualBasicDA: 0, bonusBaseAnnual: 0, months: 0, lastBasicDA: 0, daysWorked: 0,
            });
        }
        const rec = byEmp.get(id);
        rec.annualBasicDA += basicDA;
        rec.bonusBaseAnnual += Math.min(basicDA, BONUS_CALC_CEILING); // per-month capped
        rec.months += 1;
        rec.lastBasicDA = basicDA; // chronologically last (query is sorted asc)
        rec.daysWorked += Math.round((Number(c.presentDays) || 0) + (Number(c.approvedLeaveDays) || 0));
    }
    return [...byEmp.values()];
};

/**
 * GET /api/v1/statutory-reports/bonus/register?organizationID=&month=&year=&percent=
 * Statutory Bonus register (JSON) — Payment of Bonus Act. Eligible: monthly Basic+DA ≤ ₹21,000.
 * Bonus = percent (default 8.33%, statutory min) of Basic+DA, wage capped at ₹7,000/month for the
 * calculation (statutory calculation ceiling), across the FY containing month/year.
 */
export const HandleBonusRegister = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const { org } = await loadContext(orgId);
        const percent = Math.min(20, Math.max(8.33, parseFloat(req.query.percent) || 8.33));
        const ELIG_CEIL = 21000; // Payment of Bonus Act eligibility ceiling (monthly Basic+DA)

        const { pairs, label } = fyMonthPairs(month, year);
        const emps = await aggregateAnnualBasicDA(orgId, pairs);
        const rows = [];
        let totalWages = 0, totalBonus = 0;
        for (const e of emps) {
            const avgMonthlyBasicDA = e.months > 0 ? e.annualBasicDA / e.months : 0;
            if (avgMonthlyBasicDA > ELIG_CEIL) continue; // above eligibility ceiling → not entitled
            // Bonus on the PER-MONTH-capped wage base (each month capped at ₹7,000, summed).
            const bonus = Math.round(e.bonusBaseAnnual * percent / 100);
            rows.push({ name: e.name, father: e.father, daysWorked: e.daysWorked, wages: Math.round(e.annualBasicDA), bonus });
            totalWages += e.annualBasicDA; totalBonus += bonus;
        }
        return res.status(200).json({
            success: true, data: rows,
            meta: { organization: org?.name || '', fy: label, bonusPercent: percent, employeeCount: rows.length, totalWages: Math.round(totalWages), totalBonus },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

/** GET /api/v1/statutory-reports/bonus/form-c — Bonus Form C (HTML → PDF). */
export const HandleBonusFormC = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const { org, config } = await loadContext(orgId);
        const percent = Math.min(20, Math.max(8.33, parseFloat(req.query.percent) || 8.33));
        const ELIG_CEIL = 21000;
        const { pairs, label } = fyMonthPairs(month, year);
        const emps = await aggregateAnnualBasicDA(orgId, pairs);
        const rows = [];
        const totals = { wages: 0, bonus: 0 };
        for (const e of emps) {
            const avg = e.months > 0 ? e.annualBasicDA / e.months : 0;
            if (avg > ELIG_CEIL) continue;
            const bonus = Math.round(e.bonusBaseAnnual * percent / 100);
            rows.push({ name: e.name, father: e.father, daysWorked: e.daysWorked, wages: Math.round(e.annualBasicDA), bonus });
            totals.wages += e.annualBasicDA; totals.bonus += bonus;
        }
        const html = renderBonusFormC({ org, config, fyLabel: label, rows, totals: { wages: Math.round(totals.wages), bonus: totals.bonus }, bonusPercent: percent });
        return res.status(200).json({ success: true, data: { html }, meta: { fy: label, employeeCount: rows.length } });
    } catch (err) {
        return sendErr(res, err);
    }
};

// Eligibility + amount math now lives in utils/gratuityEngine.js — the single source also
// used by Full & Final Settlement, config-driven via StatutoryConfig.gratuity* fields.
//
// Rejoin continuity: bulk-fetches EmploymentSpell records for the WHOLE batch in one query
// (not per-employee — most employees were never a rejoin, so an N+1 lookup here would be
// pure waste across a register that can span the whole org) and shifts joiningDate back by
// the frozen priorTenureDays for anyone whose rejoin was recorded with restoreTenure:true.
// No-op for everyone else. See utils/employmentSpellResolver.js for the single-employee
// equivalent used elsewhere (F&F settlement, one employee at a time — no batching needed there).
const gratuityRowsFor = async (emps, asOn, config) => {
    const empIds = emps.map(e => e.id).filter(Boolean);
    const spells = empIds.length ? await EmploymentSpell.find({ employeeID: { $in: empIds } }).lean() : [];
    const tenureShiftDaysByEmpId = new Map(
        spells.filter(s => s.rejoinPolicy?.restoreTenure && s.priorTenureDays).map(s => [s.employeeID.toString(), s.priorTenureDays])
    );

    const rows = [];
    let totalGratuity = 0;
    for (const e of emps) {
        if (!e.joiningDate) continue;
        const shiftDays = tenureShiftDaysByEmpId.get(e.id);
        const effectiveJoiningDate = shiftDays
            ? new Date(new Date(e.joiningDate).getTime() - shiftDays * 24 * 60 * 60 * 1000)
            : e.joiningDate;
        const svc = gratuityService(effectiveJoiningDate, asOn, config);
        if (!svc) continue;
        const gratuity = computeGratuityAmount(e.lastBasicDA, effectiveJoiningDate, asOn, config);
        rows.push({ name: e.name, doj: e.joiningDate, years: svc.years, wages: Math.round(e.lastBasicDA), eligible: svc.eligible, gratuity });
        totalGratuity += gratuity;
    }
    rows.sort((a, b) => b.gratuity - a.gratuity);
    return { rows, totalGratuity };
};

/**
 * GET /api/v1/statutory-reports/gratuity/register?organizationID=&month=&year=
 * Gratuity accrual register (JSON) — (15/26) × last (Basic+DA) × completed years, per employee.
 */
export const HandleGratuityRegister = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const { org, config } = await loadContext(orgId);
        const { pairs, label } = fyMonthPairs(month, year);
        const emps = await aggregateAnnualBasicDA(orgId, pairs);
        const asOn = new Date(month >= 4 ? year + 1 : year, 2, 31); // 31-Mar of the FY end
        const { rows, totalGratuity } = await gratuityRowsFor(emps, asOn, config);
        return res.status(200).json({
            success: true, data: rows,
            meta: { organization: org?.name || '', fy: label, asOn: asOn.toISOString().slice(0, 10), employeeCount: rows.length, totalGratuity },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

/** GET /api/v1/statutory-reports/gratuity/report — Gratuity register (HTML → PDF). */
export const HandleGratuityReport = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const { org, config } = await loadContext(orgId);
        const { pairs } = fyMonthPairs(month, year);
        const emps = await aggregateAnnualBasicDA(orgId, pairs);
        const asOn = new Date(month >= 4 ? year + 1 : year, 2, 31);
        const { rows, totalGratuity } = await gratuityRowsFor(emps, asOn, config);
        const html = renderGratuityRegister({ org, config, asOnLabel: asOn.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }), rows, totals: { gratuity: totalGratuity } });
        return res.status(200).json({ success: true, data: { html }, meta: { employeeCount: rows.length } });
    } catch (err) {
        return sendErr(res, err);
    }
};

// ══════════════════════════════════════════════════════════════════════════════
// ⭐ Challan reconciliation (record actual payments vs computed liability)
// ══════════════════════════════════════════════════════════════════════════════

/** GET /api/v1/statutory-reports/challans?organizationID=&month=&year= — recorded payments. */
export const HandleListChallans = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { month, year } = parseMonthYear(req);
        const challans = await StatutoryChallan.find({ organizationID: orgId, month, year }).lean();
        return res.status(200).json({ success: true, data: challans });
    } catch (err) {
        return sendErr(res, err);
    }
};

/** POST /api/v1/statutory-reports/challans — record/update a paid challan (upsert per stream+period). */
export const HandleSaveChallan = async (req, res) => {
    try {
        const { orgId } = await resolveOrgScope(req);
        const { stream, month, year, amountPaid, challanNumber, paymentDate, bankName, remarks } = req.body;
        if (!['PF', 'ESI', 'PT', 'LWF'].includes(stream)) throw { status: 400, message: 'Invalid stream' };
        const m = Number(month), y = Number(year), amt = Number(amountPaid);
        if (!(m >= 1 && m <= 12)) throw { status: 400, message: 'month must be 1–12' };
        if (!(y >= 2000 && y <= 2100)) throw { status: 400, message: 'valid year is required' };
        if (!(amt >= 0)) throw { status: 400, message: 'amountPaid must be a non-negative number' };
        const doc = await StatutoryChallan.findOneAndUpdate(
            { organizationID: orgId, stream, month: m, year: y },
            { $set: { amountPaid: Math.round(amt * 100) / 100, challanNumber: challanNumber || '', paymentDate: paymentDate || null, bankName: bankName || '', remarks: remarks || '', createdBy: req.EMid || null } },
            { new: true, upsert: true, runValidators: true },
        );
        return res.status(200).json({ success: true, data: doc, message: 'Challan recorded' });
    } catch (err) {
        return sendErr(res, err);
    }
};
