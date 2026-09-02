/**
 * PayslipComposer.service.js — assembles a block-authored Payslip/Tax-Slip template
 * into Handlebars HTML. Sibling to LetterComposer.service.js, same shape and contract:
 *
 * WHAT THIS IS
 * ------------
 * A block-authored Template (category 'Salary Slip' or 'Tax Slip', authoringMode
 * 'blocks') stores `blocks[]` (ordered, each with its own config). Neither is renderable
 * on its own. This composer turns them into a single Handlebars source string written to
 * `Template.content` on save — so TemplateEngine, DocumentGenerator and every existing
 * consumer keep working with no knowledge of blocks at all, exactly like the letter
 * engine.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 * ---------------------------------
 * It does not resolve data. The output still contains `{{merge_fields}}` — VariableResolver
 * fills them in at render time, per-org/per-employee, exactly as the raw-HTML templates do.
 *
 * WHERE THE MARKUP COMES FROM
 * ----------------------------
 * Every renderer below is a parameterised port of the already hand-written, already
 * render-verified fragments in seed/templates/systemTemplates.data.js (the `T`/`BLUE`/
 * `IND`/`TAXC`/`DEF` style bundles and the `LETTERHEAD`/`CLOSING`/`bar`/`barWithTotal`
 * helpers) — not new HTML invented from scratch.
 *
 * SECURITY / STYLING
 * -------------------
 * Same rules as every template in this system: INLINE STYLES ONLY (no <style> blocks —
 * DOMPurify strips them on every render/preview path), and any string that comes from
 * block CONFIG (not from resolved employee/org data) is HTML-escaped via `esc()` — merge
 * fields survive escaping intact because esc() deliberately does not touch `{`/`}`.
 */

import { esc } from './VariableResolver.service.js';

const bool = (v, fallback = false) => (typeof v === 'boolean' ? v : fallback);
const HEX_RE = /^#[0-9a-fA-F]{3,8}$/;

// ─── Shared inline-style fragments ─────────────────────────────────────────────
const CELL      = 'border:1px solid #9ca3af;padding:4px 6px;font-size:11px;';
const CELL_NUM  = `${CELL}text-align:right;`;
const CELL_BOLD = `${CELL}font-weight:bold;`;
const HEAD      = 'border:1px solid #9ca3af;padding:4px 6px;font-size:11px;font-weight:bold;text-align:left;background:#f9fafb;';
const HEAD_NUM  = 'border:1px solid #9ca3af;padding:4px 6px;font-size:11px;font-weight:bold;text-align:right;background:#f9fafb;';
const TOT       = 'border:1px solid #9ca3af;padding:5px 6px;font-size:11px;font-weight:bold;background:#f9fafb;';
const TOT_NUM   = `${TOT}text-align:right;`;
const BAR_LEFT  = 'border:1px solid #000;padding:5px 8px;background:#000;color:#fff;font-weight:bold;text-align:left;font-size:11px;';
const BAR_RIGHT = 'border:1px solid #000;padding:5px 8px;background:#000;color:#fff;font-weight:bold;text-align:right;font-size:11px;';
const LBL       = 'padding:2px 8px 2px 0;font-weight:bold;white-space:nowrap;vertical-align:top;font-size:11px;';
const VAL       = 'padding:2px 0;vertical-align:top;font-size:11px;';

const barHtml = (text, color) => `<table style="width:100%;border-collapse:collapse;margin-bottom:8px;"><tr><td style="border:1px solid ${color};padding:5px;background:${color};color:#fff;font-weight:bold;text-align:center;letter-spacing:.4px;font-size:11px;">${text}</td></tr></table>`;

// ─── 1. Letterhead ──────────────────────────────────────────────────────────────
const renderLetterhead = (cfg) => {
    const showAddress = bool(cfg.showAddress, true);
    if (cfg.layout === 'centered') {
        return `
<table style="margin:0 auto 8px auto;border-collapse:collapse;">
  <tr>
    {{#if company_logo}}<td style="padding-right:10px;vertical-align:middle;"><img src="{{company_logo}}" alt="" style="max-height:60px;max-width:180px;object-fit:contain;display:block;" /></td>{{/if}}
    <td style="vertical-align:middle;text-align:center;">
      <div style="font-size:18px;font-weight:bold;text-transform:uppercase;letter-spacing:.5px;">{{company_name}}</div>
      ${showAddress ? `{{#if company_address}}<div style="font-size:11px;font-weight:bold;text-transform:uppercase;padding:0 30px;margin-top:2px;">{{company_address}}</div>{{/if}}` : ''}
    </td>
  </tr>
</table>`;
    }
    return `
<table style="width:100%;border-collapse:collapse;border:1px solid #999;margin-bottom:10px;">
  <tr>
    <td style="padding:8px 12px;width:38%;vertical-align:middle;">
      {{#if company_logo}}<img src="{{company_logo}}" alt="" style="max-height:44px;max-width:190px;object-fit:contain;display:block;" />{{/if}}
    </td>
    <td style="padding:8px 12px;text-align:right;vertical-align:middle;">
      <div style="font-size:14px;font-weight:bold;">{{company_name}}</div>
      ${showAddress ? `<div style="font-size:10px;">{{company_address}}</div>` : ''}
    </td>
  </tr>
</table>`;
};

// ─── 2. Title Bar ───────────────────────────────────────────────────────────────
const TITLE_STYLES = ['blackBar', 'colorBar', 'plainLeft', 'plainCentered'];

const renderTitleBar = (cfg) => {
    const style = TITLE_STYLES.includes(cfg.style) ? cfg.style : 'blackBar';
    // esc() leaves {{ }} untouched, so the default's merge fields survive.
    const text = esc(cfg.text || 'PAYSLIP FOR {{pay_month}} {{pay_year}}');
    if (style === 'blackBar') return barHtml(text, '#000');
    if (style === 'colorBar') return barHtml(text, HEX_RE.test(cfg.color || '') ? cfg.color : '#123a70');
    if (style === 'plainCentered') return `<div style="font-size:13px;text-transform:uppercase;text-align:center;font-weight:bold;margin:0 0 8px 0;">${text}</div>`;
    return `<div style="font-size:13px;text-transform:uppercase;margin:0 0 8px 2px;">${text}</div>`;
};

// ─── 3. Employee Info Grid ──────────────────────────────────────────────────────
// Field registry: label + the merge variable + an optional gate (an org Payslip Setting
// show_* flag, or "only show when truthy" for a plain data field like LOP days).
const INFO_FIELDS = {
    code:        { label: 'Code',             variable: 'employee_code' },
    name:        { label: 'Name',             variable: 'employee_name' },
    pan:         { label: 'PAN',               variable: 'pan_number' },
    designation: { label: 'Designation',       variable: 'designation' },
    department:  { label: 'Department',        variable: 'department' },
    location:    { label: 'Location',          variable: 'location' },
    doj:         { label: 'Date of Joining',   variable: 'joining_date' },
    leavingDate: { label: 'Leaving Date',      variable: 'leaving_date' },
    bankName:    { label: 'Bank',              variable: 'bank_name',            gate: 'show_bank_account' },
    bankAccount: { label: 'Bank A/C. No.',     variable: 'bank_account_number',  gate: 'show_bank_account' },
    pfNumber:    { label: 'EPF No.',           variable: 'epf_number',           gate: 'show_pf_number' },
    uan:         { label: 'UAN',               variable: 'uan_number',           gate: 'show_uan' },
    esiNumber:   { label: 'ESI No',            variable: 'esi_number',           gate: 'show_esi_number' },
    paidDays:    { label: 'Paid Days',         variable: 'pay_days' },
    monthDays:   { label: 'Month Days',        variable: 'days_in_month' },
    lopDays:     { label: 'LOP Days',          variable: 'lop_days',             gateTruthy: true },
    taxRegime:   { label: 'Tax Regime',        variable: 'tax_regime' },
};
export const PAYSLIP_INFO_FIELD_KEYS = Object.keys(INFO_FIELDS);

const DEFAULT_INFO_FIELDS = [
    'code', 'name', 'doj', 'department', 'designation',
    'pan', 'pfNumber', 'uan', 'esiNumber', 'paidDays', 'monthDays', 'lopDays',
];

const renderEmployeeInfoGrid = (cfg) => {
    const requested = (Array.isArray(cfg.fields) && cfg.fields.length ? cfg.fields : DEFAULT_INFO_FIELDS)
        .filter(f => INFO_FIELDS[f]);
    // Coerced: `config` is a Mixed sub-document, so it stores whatever the client sent —
    // a select that round-trips through a form or an imported design can arrive as "1".
    const columns = Number(cfg.columns) === 1 ? 1 : 2;
    const bordered = cfg.style !== 'plain';

    const row = (key) => {
        const f = INFO_FIELDS[key];
        const inner = `<td style="${LBL}">${esc(f.label)}</td><td style="${VAL}">: {{${f.variable}}}</td>`;
        if (f.gate) return `{{#if ${f.gate}}}<tr>${inner}</tr>{{/if}}`;
        if (f.gateTruthy) return `{{#if ${f.variable}}}<tr>${inner}</tr>{{/if}}`;
        return `<tr>${inner}</tr>`;
    };

    const outerBorder = bordered ? 'border:1px solid #9ca3af;' : '';
    if (columns === 1) {
        return `<table style="width:100%;border-collapse:collapse;${outerBorder}margin-bottom:8px;"><tr><td style="padding:8px;">
<table>${requested.map(row).join('\n')}</table>
</td></tr></table>`;
    }

    const mid = Math.ceil(requested.length / 2);
    const left = requested.slice(0, mid);
    const right = requested.slice(mid);
    return `
<table style="width:100%;border-collapse:collapse;${outerBorder}margin-bottom:8px;">
  <tr>
    <td style="width:50%;padding:8px;vertical-align:top;${bordered ? 'border-right:1px solid #9ca3af;' : ''}">
      <table>${left.map(row).join('\n')}</table>
    </td>
    <td style="width:50%;padding:8px;vertical-align:top;">
      <table>${right.map(row).join('\n')}</table>
    </td>
  </tr>
</table>`;
};

// ─── 4/5. Earnings / Deductions tables ──────────────────────────────────────────
// Exported as plain functions (not just via RENDERERS) so composePayslipHtml can
// auto-pair them side by side when both are enabled and adjacent.
const EARNINGS_COLUMN_STYLES = ['simple', 'rateMonthlyArrearTotal', 'actualEarned'];

const earningsTableInner = (cfg) => {
    // Fallback MUST match this block's catalog `defaultConfig.columnStyle`, or a block
    // stored without the key renders one layout while the settings panel shows another
    // selected — the panel reads its displayed value from defaultConfig.
    const style = EARNINGS_COLUMN_STYLES.includes(cfg.columnStyle) ? cfg.columnStyle : 'rateMonthlyArrearTotal';
    const showTotal = bool(cfg.showTotal, true);

    if (style === 'rateMonthlyArrearTotal') {
        return `
<table style="width:100%;border-collapse:collapse;">
  <tr><td colspan="5" style="${BAR_LEFT}text-align:center;">EARNINGS (INR)</td></tr>
  <tr><td style="${HEAD}">COMPONENTS</td><td style="${HEAD_NUM}">RATE</td><td style="${HEAD_NUM}">MONTHLY</td><td style="${HEAD_NUM}">ARREAR</td><td style="${HEAD_NUM}">TOTAL</td></tr>
  {{#each earnings}}
  <tr><td style="${CELL_BOLD}">{{label}}</td><td style="${CELL_NUM}">{{rate}}</td><td style="${CELL_NUM}">{{monthly}}</td><td style="${CELL_NUM}">{{arrear}}</td><td style="${CELL_NUM}">{{total}}</td></tr>
  {{/each}}
  ${showTotal ? `<tr><td style="${TOT}">TOTAL EARNINGS</td><td style="${TOT_NUM}">{{earnings_totals.rate}}</td><td style="${TOT_NUM}">{{earnings_totals.monthly}}</td><td style="${TOT_NUM}">{{earnings_totals.arrear}}</td><td style="${TOT_NUM}">{{earnings_totals.total}}</td></tr>` : ''}
</table>`;
    }
    if (style === 'actualEarned') {
        return `
<table style="width:100%;border-collapse:collapse;">
  <tr><td colspan="3" style="${BAR_LEFT}text-align:center;">EARNINGS</td></tr>
  <tr><td style="${HEAD}">DESCRIPTION</td><td style="${HEAD_NUM}">ACTUAL</td><td style="${HEAD_NUM}">EARNED</td></tr>
  {{#each earnings}}
  <tr><td style="${CELL_BOLD}">{{label}}</td><td style="${CELL_NUM}">{{actual}}</td><td style="${CELL_NUM}">{{earned}}</td></tr>
  {{/each}}
  ${showTotal ? `<tr><td style="${TOT}">TOTAL EARNINGS</td><td style="${TOT_NUM}">{{formatCurrency gross_salary_num}}</td><td style="${TOT_NUM}">{{formatCurrency earnings_totals.earned_num}}</td></tr>` : ''}
</table>`;
    }
    return `
<table style="width:100%;border-collapse:collapse;">
  <tr><td colspan="2" style="${BAR_LEFT}text-align:center;">EARNINGS</td></tr>
  <tr><td style="${HEAD}">DESCRIPTION</td><td style="${HEAD_NUM}">AMOUNT</td></tr>
  {{#each earnings}}
  <tr><td style="${CELL_BOLD}">{{label}}</td><td style="${CELL_NUM}">{{amount}}</td></tr>
  {{/each}}
  ${showTotal ? `<tr><td style="${TOT}">TOTAL EARNINGS</td><td style="${TOT_NUM}">{{formatCurrency earnings_totals.total}}</td></tr>` : ''}
</table>`;
};

const deductionsTableInner = (cfg) => {
    const showTotal = bool(cfg.showTotal, true);
    return `
<table style="width:100%;border-collapse:collapse;">
  <tr><td colspan="2" style="${BAR_LEFT}text-align:center;">DEDUCTIONS</td></tr>
  <tr><td style="${HEAD}">DESCRIPTION</td><td style="${HEAD_NUM}">AMOUNT</td></tr>
  {{#each deductions}}
  <tr><td style="${CELL_BOLD}">{{label}}</td><td style="${CELL_NUM}">{{amount}}</td></tr>
  {{/each}}
  ${showTotal ? `<tr><td style="${TOT}">TOTAL DEDUCTIONS</td><td style="${TOT_NUM}">{{formatCurrency total_deductions_num}}</td></tr>` : ''}
</table>`;
};

const renderEarningsTable   = (cfg) => `<div style="margin-bottom:8px;">${earningsTableInner(cfg)}</div>`;
const renderDeductionsTable = (cfg) => `<div style="margin-bottom:8px;">${deductionsTableInner(cfg)}</div>`;

// ─── 6. Summary / Totals ────────────────────────────────────────────────────────
// `basis` is a real, user-facing choice between the two self-consistent figure pairs
// the resolver exposes (see VariableResolver.service.js resolvePayrollContext comments):
//  - finalPayable → net_pay_num/net_pay_words/total_salary_num (pro-rated payout base)
//  - netSalary    → net_salary_num/net_salary_words/net_salary_plus_extras_num (the base
//    the built-in "Default Layout" view has always used)
const renderSummaryTotals = (cfg) => {
    const basis = cfg.basis === 'netSalary' ? 'netSalary' : 'finalPayable';
    const netVar   = basis === 'netSalary' ? 'net_salary_num' : 'net_pay_num';
    const wordsVar = basis === 'netSalary' ? 'net_salary_words' : 'net_pay_words';
    const totalVar = basis === 'netSalary' ? 'net_salary_plus_extras_num' : 'total_salary_num';
    const labelExpr = (cfg.totalLabelSource === 'custom' && cfg.customLabel)
        ? esc(cfg.customLabel)
        : '{{total_salary_label}}';
    const showWords = bool(cfg.showWords, true);

    return `
<table style="width:100%;border-collapse:collapse;margin-bottom:8px;">
  <tr><td style="${LBL}">TOTAL EARNINGS - TOTAL DEDUCTIONS</td><td style="${VAL}font-weight:bold;text-align:right;">{{formatCurrency ${netVar}}}</td></tr>
  {{#if has_reimbursement}}<tr><td style="${LBL}">REIMBURSEMENT</td><td style="${VAL}text-align:right;">{{formatCurrency reimbursement_amount_num}}</td></tr>{{/if}}
  {{#if has_arrear}}<tr><td style="${LBL}">ARREARS</td><td style="${VAL}text-align:right;">{{formatCurrency arrear_amount_num}}</td></tr>{{/if}}
  <tr><td style="${LBL}">${labelExpr}</td><td style="${VAL}font-weight:bold;font-size:13px;text-align:right;">{{formatCurrency ${totalVar}}}</td></tr>
</table>
${showWords ? `<div style="font-size:12px;font-weight:bold;border-bottom:1px solid #9ca3af;padding:4px 2px;margin-bottom:8px;">{{${wordsVar}}}</div>` : ''}`;
};

// ─── 7. Leave Balance ────────────────────────────────────────────────────────────
const renderLeaveBalanceTable = () => `
{{#if show_leave_balance}}
${barHtml('LEAVE BALANCE', '#000')}
<table style="width:100%;border-collapse:collapse;margin-bottom:8px;">
  <tr><td style="${HEAD}">LEAVE TYPE</td><td style="${HEAD_NUM}">OPENING</td><td style="${HEAD_NUM}">AVAILED</td><td style="${HEAD_NUM}">CLOSING</td></tr>
  {{#each leave_balance}}
  <tr><td style="${CELL}">{{type}}</td><td style="${CELL_NUM}">{{opening}}</td><td style="${CELL_NUM}">{{availed}}</td><td style="${CELL_NUM}">{{closing}}</td></tr>
  {{/each}}
</table>
{{/if}}`;

// ─── 8. Tax Computation ──────────────────────────────────────────────────────────
const renderTaxComputation = (cfg) => {
    const showIncomeHeads = bool(cfg.showIncomeHeads, true);
    const showNetTaxWorksheet = bool(cfg.showNetTaxWorksheet, true);
    const showMonthWiseTDS = bool(cfg.showMonthWiseTDS, true);
    const showHraExemption = bool(cfg.showHraExemption, true);
    const grid4x3 = cfg.tdsGridStyle === 'grid4x3';
    const compact = cfg.componentColumns === 'compactYtdTaxable';

    let html = '';

    if (showIncomeHeads) {
        html += `
{{#if show_ytd_block}}
<table style="width:100%;border-collapse:collapse;"><tr><td style="${BAR_LEFT}">A. INCOME UNDER SALARY HEADS</td><td style="${BAR_RIGHT}">{{fixed2 tax.incomeUnderSalaryHeads}}</td></tr></table>
<table style="width:100%;border-collapse:collapse;margin-bottom:8px;">
  <tr>
    <td style="${HEAD}">COMPONENTS</td>
    <td style="${HEAD_NUM}">Earning YTD</td>
    ${compact ? '' : `<td style="${HEAD_NUM}">Projected Annual Earning</td><td style="${HEAD_NUM}">Exempted Income</td>`}
    <td style="${HEAD_NUM}">Taxable Income</td>
  </tr>
  {{#each tax.components}}
  <tr>
    <td style="${CELL_BOLD}">{{name}}</td>
    <td style="${CELL_NUM}">{{fixed2 ytd}}</td>
    ${compact ? '' : `<td style="${CELL_NUM}">{{fixed2 projected}}</td><td style="${CELL_NUM}">{{fixed2 exempted}}</td>`}
    <td style="${CELL_NUM}">{{fixed2 taxable}}</td>
  </tr>
  {{/each}}
</table>
{{/if}}`;
    }

    html += `
<table style="width:100%;border-collapse:collapse;margin-bottom:8px;">
  <tr><td style="${BAR_LEFT}">B. PREVIOUS EMPLOYER INCOME</td><td style="${BAR_RIGHT}">{{fixed2 tax.previousEmployerIncome}}</td></tr>
  <tr><td style="${BAR_LEFT}">C. OTHER INCOME/ LOSS</td><td style="${BAR_RIGHT}">{{fixed2 tax.otherIncome}}</td></tr>
  <tr><td style="${BAR_LEFT}">D. GROSS TOTAL INCOME (A+B+C)</td><td style="${BAR_RIGHT}">{{fixed2 tax.grossTotalIncome}}</td></tr>
  <tr><td style="${BAR_LEFT}">E. STANDARD DEDUCTION</td><td style="${BAR_RIGHT}">{{fixed2 tax.standardDeduction}}</td></tr>
  <tr><td style="${BAR_LEFT}">F. DEDUCTION UNDER SECTION 80 C</td><td style="${BAR_RIGHT}">{{fixed2 tax.deduction80C}}</td></tr>
  <tr><td style="${BAR_LEFT}">G. DEDUCTION UNDER CHAPTER SECTION VIA</td><td style="${BAR_RIGHT}">{{fixed2 tax.chapterVIA}}</td></tr>
</table>`;

    if (showNetTaxWorksheet) {
        html += `
{{#if show_tax_computation}}
<table style="width:100%;border-collapse:collapse;margin-bottom:8px;">
  <tr><td colspan="2" style="${BAR_LEFT}">NET TAX</td></tr>
  <tr><td style="${CELL_BOLD}">Net Taxable Income (D-E-F-G)</td><td style="${CELL_NUM}">{{fixed2 tax.netTax.netTaxableIncome}}</td></tr>
  <tr><td style="${CELL_BOLD}">Tax on Total Income</td><td style="${CELL_NUM}">{{fixed2 tax.netTax.taxOnTotalIncome}}</td></tr>
  <tr><td style="${CELL_BOLD}">Professional Tax</td><td style="${CELL_NUM}">{{fixed2 tax.netTax.professionalTax}}</td></tr>
  <tr><td style="${CELL_BOLD}">Sur Charge</td><td style="${CELL_NUM}">{{fixed2 tax.netTax.surcharge}}</td></tr>
  <tr><td style="${CELL_BOLD}">Marginal Relief</td><td style="${CELL_NUM}">{{fixed2 tax.netTax.marginalRelief}}</td></tr>
  <tr><td style="${CELL_BOLD}">Ecess</td><td style="${CELL_NUM}">{{fixed2 tax.netTax.cess}}</td></tr>
  <tr><td style="${CELL_BOLD}">Tax</td><td style="${CELL_NUM}">{{fixed2 tax.netTax.tax}}</td></tr>
  <tr><td style="${CELL_BOLD}">Rebate under Section 87 A</td><td style="${CELL_NUM}">{{fixed2 tax.netTax.rebate87A}}</td></tr>
  <tr><td style="${CELL_BOLD}">Additional Tax</td><td style="${CELL_NUM}">{{fixed2 tax.netTax.additionalTax}}</td></tr>
  <tr><td style="${TOT}">Net Tax (K-L)</td><td style="${TOT_NUM}">{{fixed2 tax.netTax.netTax}}</td></tr>
  <tr><td style="${CELL_BOLD}">TDS till Month</td><td style="${CELL_NUM}">{{fixed2 tax.netTax.tdsTillMonth}}</td></tr>
  <tr><td style="${CELL_BOLD}">Tax deducted from previous employer</td><td style="${CELL_NUM}">{{fixed2 tax.netTax.prevEmployerTDS}}</td></tr>
  <tr><td style="${TOT}">TDS to be deducted (M-N-O)</td><td style="${TOT_NUM}">{{fixed2 tax.netTax.tdsToBeDeducted}}</td></tr>
</table>
{{/if}}`;
    }

    if (showMonthWiseTDS) {
        if (grid4x3) {
            // tax.monthWiseTDS is a fixed 12-entry Apr→Mar array (see taxSlipEngine.js) —
            // indexed access is safe; a shorter array just renders blank trailing cells.
            const chunk = (start) => {
                const heads = [0, 1, 2, 3].map(i => `<td style="${HEAD_NUM}text-align:center;">{{monthName tax.monthWiseTDS.[${start + i}].month}}</td>`).join('');
                const vals  = [0, 1, 2, 3].map(i => `<td style="${CELL_NUM}text-align:center;">{{fixed2 tax.monthWiseTDS.[${start + i}].tds}}</td>`).join('');
                return `<tr>${heads}</tr><tr>${vals}</tr>`;
            };
            html += `
{{#if show_tax_computation}}
<table style="width:100%;border-collapse:collapse;table-layout:fixed;margin-bottom:8px;">
  <tr><td colspan="4" style="${BAR_LEFT}">MONTH WISE TDS</td></tr>
  ${chunk(0)}${chunk(4)}${chunk(8)}
</table>
{{/if}}`;
        } else {
            html += `
{{#if show_tax_computation}}
<table style="width:100%;border-collapse:collapse;table-layout:fixed;margin-bottom:8px;">
  <tr><td colspan="12" style="${BAR_LEFT}">MONTH WISE TDS</td></tr>
  <tr>{{#each tax.monthWiseTDS}}<td style="${HEAD_NUM}text-align:center;">{{monthName month}}</td>{{/each}}</tr>
  <tr>{{#each tax.monthWiseTDS}}<td style="${CELL_NUM}text-align:center;">{{fixed2 tds}}</td>{{/each}}</tr>
</table>
{{/if}}`;
        }
    }

    if (showHraExemption) {
        html += `
{{#if show_tax_computation}}
<table style="width:100%;border-collapse:collapse;margin-bottom:8px;">
  <tr><td colspan="2" style="${BAR_LEFT}">HRA EXEMPTION</td></tr>
  <tr><td style="${HEAD}"></td><td style="${HEAD_NUM}">Total</td></tr>
  <tr><td style="${CELL_BOLD}">Actual Rent Paid</td><td style="${CELL_NUM}">{{fixed2 tax.hra.actualRentPaid}}</td></tr>
  <tr><td style="${CELL_BOLD}">X. HRA</td><td style="${CELL_NUM}">{{fixed2 tax.hra.hraReceived}}</td></tr>
  <tr><td style="${CELL_BOLD}">Y. 50% of Basic</td><td style="${CELL_NUM}">{{fixed2 tax.hra.fiftyOrForty}}</td></tr>
  <tr><td style="${CELL_BOLD}">Z. Actual rent paid- 10% of Basic</td><td style="${CELL_NUM}">{{fixed2 tax.hra.rentMinus10}}</td></tr>
  <tr><td style="${TOT}">Min of X, Y &amp; Z</td><td style="${TOT_NUM}">{{fixed2 tax.hra.exemption}}</td></tr>
</table>
{{/if}}`;
    }

    return html;
};

// ─── 9. Signatory / Closing ──────────────────────────────────────────────────────
const renderSignatoryClosing = () => `
<div style="text-align:center;color:#888;letter-spacing:1px;margin:16px 0 8px;">..................................................... Cut Here .....................................................</div>
{{#if signatory_name}}
<div style="margin-top:10px;text-align:right;">
  <div>For {{company_name}}</div>
  {{#if signatory_signature}}<div><img src="{{signatory_signature}}" alt="" style="max-height:46px;object-fit:contain;display:inline-block;" /></div>{{/if}}
  <div style="font-weight:bold;border-top:1px solid #000;display:inline-block;padding-top:3px;min-width:170px;">{{signatory_name}}</div>
  {{#if signatory_designation}}<div style="color:#444;">{{signatory_designation}}</div>{{/if}}
</div>
{{/if}}
{{#if system_generated_note}}
<div style="margin-top:14px;font-size:10px;"><b>Note:</b> {{system_generated_note_text}}</div>
{{/if}}`;

// ─── 10. Custom HTML escape hatch ────────────────────────────────────────────────
// Markup by design and by author intent — same trust model as the letter engine's
// `rawHtml` block. Not run through esc(): it IS supposed to be markup.
const renderRawHtml = (cfg) => (cfg.html || '').trim();

// ─── Catalog ─────────────────────────────────────────────────────────────────────

export const PAYSLIP_BLOCK_CATALOG = [
    {
        key: 'letterhead', label: 'Letterhead', icon: 'Building2', singleton: true,
        description: 'Company logo and name/address. Comes from Payslip Settings, not from this template.',
        defaultConfig: { layout: 'split', showAddress: true },
        configFields: [
            { key: 'layout', label: 'Layout', type: 'select', options: ['split', 'centered'] },
            { key: 'showAddress', label: 'Show company address', type: 'boolean' },
        ],
    },
    {
        key: 'titleBar', label: 'Title Bar', icon: 'Heading', singleton: false,
        description: 'The "PAYSLIP FOR THE MONTH OF …" heading.',
        defaultConfig: { text: 'PAYSLIP FOR {{pay_month}} {{pay_year}}', style: 'blackBar' },
        configFields: [
            { key: 'text', label: 'Heading text', type: 'text', mergeFields: true },
            { key: 'style', label: 'Style', type: 'select', options: TITLE_STYLES },
            { key: 'color', label: 'Bar colour (hex, colorBar style only)', type: 'text' },
        ],
    },
    {
        key: 'employeeInfoGrid', label: 'Employee Info Grid', icon: 'IdCard', singleton: true,
        description: 'Code, name, PAN, statutory numbers, attendance days, etc.',
        defaultConfig: { fields: DEFAULT_INFO_FIELDS, columns: 2, style: 'bordered' },
        configFields: [
            { key: 'fields', label: 'Fields to show', type: 'multiselect', optionsFrom: 'employeeInfoFields' },
            { key: 'columns', label: 'Columns', type: 'select', options: [1, 2] },
            { key: 'style', label: 'Style', type: 'select', options: ['bordered', 'plain'] },
        ],
    },
    {
        key: 'earningsTable', label: 'Earnings Table', icon: 'Table', singleton: false,
        description: 'Earnings breakdown. Auto-pairs side-by-side with Deductions when both are enabled and adjacent.',
        defaultConfig: { columnStyle: 'rateMonthlyArrearTotal', showTotal: true },
        configFields: [
            { key: 'columnStyle', label: 'Columns', type: 'select', options: EARNINGS_COLUMN_STYLES },
            { key: 'showTotal', label: 'Show total row', type: 'boolean' },
        ],
    },
    {
        key: 'deductionsTable', label: 'Deductions Table', icon: 'Table', singleton: false,
        description: 'Deductions breakdown. Auto-pairs side-by-side with Earnings when both are enabled and adjacent.',
        defaultConfig: { showTotal: true },
        configFields: [
            { key: 'showTotal', label: 'Show total row', type: 'boolean' },
        ],
    },
    {
        key: 'summaryTotals', label: 'Totals / Net Pay', icon: 'Calculator', singleton: true,
        description: 'Net pay footer — the renameable "Total Salary" line lives here.',
        defaultConfig: { basis: 'finalPayable', totalLabelSource: 'orgSetting', showWords: true },
        configFields: [
            { key: 'basis', label: 'Net-pay basis', type: 'select', options: ['finalPayable', 'netSalary'] },
            { key: 'totalLabelSource', label: 'Total-salary label', type: 'select', options: ['orgSetting', 'custom'] },
            { key: 'customLabel', label: 'Custom label text (when "custom")', type: 'text' },
            { key: 'showWords', label: 'Show net pay in words', type: 'boolean' },
        ],
    },
    {
        key: 'leaveBalanceTable', label: 'Leave Balance', icon: 'CalendarDays', singleton: true,
        description: 'Opening/availed/closing per leave type. Still gated by the org\'s "Leave Balance table" Payslip Setting.',
        defaultConfig: {},
        configFields: [],
    },
    {
        key: 'taxComputation', label: 'Tax Computation', icon: 'Percent', singleton: true,
        description: 'Income-head YTD table, net-tax worksheet, month-wise TDS and HRA exemption.',
        defaultConfig: {
            showIncomeHeads: true, showNetTaxWorksheet: true, showMonthWiseTDS: true,
            tdsGridStyle: 'single12col', showHraExemption: true, componentColumns: 'full5col',
        },
        configFields: [
            { key: 'showIncomeHeads', label: 'Show income-head YTD table', type: 'boolean' },
            { key: 'componentColumns', label: 'Income-head columns', type: 'select', options: ['full5col', 'compactYtdTaxable'] },
            { key: 'showNetTaxWorksheet', label: 'Show net-tax worksheet', type: 'boolean' },
            { key: 'showMonthWiseTDS', label: 'Show month-wise TDS', type: 'boolean' },
            { key: 'tdsGridStyle', label: 'Month-wise TDS layout', type: 'select', options: ['single12col', 'grid4x3'] },
            { key: 'showHraExemption', label: 'Show HRA exemption', type: 'boolean' },
        ],
    },
    {
        key: 'signatoryClosing', label: 'Signatory / Closing', icon: 'PenLine', singleton: true,
        description: 'Signature block or system-generated note — fully driven by Payslip Settings.',
        defaultConfig: {},
        configFields: [],
    },
    {
        key: 'rawHtml', label: 'Custom HTML', icon: 'Code', singleton: false,
        description: 'Escape hatch for markup the blocks cannot express. Inline styles only.',
        defaultConfig: { html: '' },
        configFields: [
            { key: 'html', label: 'HTML', type: 'html', mergeFields: true },
        ],
    },
];

const RENDERERS = {
    letterhead:        renderLetterhead,
    titleBar:          renderTitleBar,
    employeeInfoGrid:  renderEmployeeInfoGrid,
    earningsTable:     renderEarningsTable,
    deductionsTable:   renderDeductionsTable,
    summaryTotals:     renderSummaryTotals,
    leaveBalanceTable: renderLeaveBalanceTable,
    taxComputation:    renderTaxComputation,
    signatoryClosing:  renderSignatoryClosing,
    rawHtml:           renderRawHtml,
};

export const PAYSLIP_BLOCK_KEYS = PAYSLIP_BLOCK_CATALOG.map(b => b.key);

// ─── Starter layouts ─────────────────────────────────────────────────────────────
export const defaultSalarySlipBlocks = () => ([
    { key: 'letterhead',        enabled: true, order: 0, config: { layout: 'split', showAddress: true } },
    { key: 'titleBar',          enabled: true, order: 1, config: { text: 'PAYSLIP FOR {{pay_month}} {{pay_year}}', style: 'blackBar' } },
    { key: 'employeeInfoGrid',  enabled: true, order: 2, config: {} },
    { key: 'earningsTable',     enabled: true, order: 3, config: { columnStyle: 'rateMonthlyArrearTotal', showTotal: true } },
    { key: 'deductionsTable',   enabled: true, order: 4, config: { showTotal: true } },
    { key: 'summaryTotals',     enabled: true, order: 5, config: { basis: 'finalPayable', totalLabelSource: 'orgSetting', showWords: true } },
    { key: 'leaveBalanceTable', enabled: true, order: 6, config: {} },
    { key: 'signatoryClosing',  enabled: true, order: 7, config: {} },
]);

export const defaultTaxSlipBlocks = () => ([
    { key: 'letterhead',       enabled: true, order: 0, config: { layout: 'split', showAddress: true } },
    { key: 'titleBar',         enabled: true, order: 1, config: { text: 'TAX SLIP FOR {{pay_month}} {{pay_year}}', style: 'blackBar' } },
    { key: 'employeeInfoGrid', enabled: true, order: 2, config: { fields: ['name', 'pan', 'code', 'designation', 'doj', 'location', 'taxRegime'] } },
    { key: 'taxComputation',   enabled: true, order: 3, config: {} },
    { key: 'signatoryClosing', enabled: true, order: 4, config: {} },
]);

// ─── Validation ──────────────────────────────────────────────────────────────────
export const validatePayslipBlocks = (blocks) => {
    const errors = [];
    if (!Array.isArray(blocks)) return ['blocks must be an array'];
    if (!blocks.length) return ['blocks must contain at least one block'];

    const seen = new Map();
    blocks.forEach((b, i) => {
        if (!b || typeof b !== 'object' || Array.isArray(b)) { errors.push(`blocks[${i}] must be an object`); return; }
        if (!b.key || typeof b.key !== 'string') { errors.push(`blocks[${i}].key is required`); return; }
        if (!RENDERERS[b.key]) {
            errors.push(`blocks[${i}].key "${b.key}" is not a known block. Known blocks: ${PAYSLIP_BLOCK_KEYS.join(', ')}`);
            return;
        }
        if (b.config !== undefined && (typeof b.config !== 'object' || b.config === null || Array.isArray(b.config))) {
            errors.push(`blocks[${i}].config must be an object`);
        }
        seen.set(b.key, (seen.get(b.key) || 0) + 1);
    });

    for (const def of PAYSLIP_BLOCK_CATALOG) {
        if (def.singleton && (seen.get(def.key) || 0) > 1) {
            errors.push(`Block "${def.label}" can only appear once`);
        }
    }
    return errors;
};

// ─── Compose ─────────────────────────────────────────────────────────────────────
/**
 * Compose blocks into the Handlebars source stored in Template.content.
 * @param {Object} params
 * @param {Array} params.blocks — Template.blocks
 * @returns {string} Handlebars HTML
 */
export const composePayslipHtml = ({ blocks = [] } = {}) => {
    const ordered = [...blocks]
        .filter(b => b && b.enabled !== false && RENDERERS[b.key])
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

    const cfgOf = (b) => (b.config && typeof b.config === 'object' && !Array.isArray(b.config)) ? b.config : {};
    const parts = [];

    for (let i = 0; i < ordered.length; i++) {
        const b = ordered[i];

        // Auto-pair Earnings + Deductions side by side when adjacent — mirrors the
        // visual convention every hand-built payslip template already uses.
        if (b.key === 'earningsTable' && ordered[i + 1]?.key === 'deductionsTable') {
            const next = ordered[i + 1];
            parts.push(`
<table style="width:100%;border-collapse:collapse;margin-bottom:8px;">
  <tr>
    <td style="width:60%;vertical-align:top;padding-right:6px;">${earningsTableInner(cfgOf(b))}</td>
    <td style="width:40%;vertical-align:top;padding-left:6px;">${deductionsTableInner(cfgOf(next))}</td>
  </tr>
</table>`);
            i++; // consumed the paired deductionsTable block
            continue;
        }

        const html = RENDERERS[b.key](cfgOf(b));
        if (html && html.trim()) parts.push(html);
    }

    return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:11px;color:#000;background:#fff;">
${parts.join('\n')}
</div>`;
};
