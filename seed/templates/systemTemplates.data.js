/**
 * systemTemplates.data.js
 *
 * Pure template DATA (no model imports) so the HTML can be unit-rendered without a DB.
 * Consumed by seed/seedSystemTemplates.js.
 *
 * ⚠️ INLINE STYLES ONLY — NO <style> BLOCKS.
 * The template preview and the generated-document viewer run the HTML through
 * `DOMPurify.sanitize()`, which strips <style> elements. Every existing template in
 * DefaultTemplates.js follows this same rule (0 style blocks / 270 inline style attrs).
 * A <style> block renders completely unstyled. Keep all CSS in style="..." attributes.
 */

// ── Shared inline-style fragments (kept as constants so the markup stays readable) ──
const T = {
    table:    'width:100%;border-collapse:collapse;',
    slip:     "font-family:Arial,Helvetica,sans-serif;font-size:11px;color:#000;background:#fff;",
    // info grid
    lbl:      'border:1px solid #bbb;padding:5px 7px;font-weight:bold;background:#f2f2f2;width:17%;vertical-align:middle;',
    val:      'border:1px solid #bbb;padding:5px 7px;vertical-align:middle;',
    // generic data cells
    cell:     'border:1px solid #bbb;padding:4px 6px;',
    cellNum:  'border:1px solid #bbb;padding:4px 6px;text-align:right;',
    cellBold: 'border:1px solid #bbb;padding:4px 6px;font-weight:bold;',
    head:     'border:1px solid #bbb;padding:4px 6px;background:#f2f2f2;font-weight:bold;text-align:left;',
    headNum:  'border:1px solid #bbb;padding:4px 6px;background:#f2f2f2;font-weight:bold;text-align:right;',
    tot:      'border:1px solid #bbb;padding:4px 6px;font-weight:bold;background:#fafafa;',
    totNum:   'border:1px solid #bbb;padding:4px 6px;font-weight:bold;background:#fafafa;text-align:right;',
    // black bars
    barCell:  'border:1px solid #000;padding:5px;background:#000;color:#fff;font-weight:bold;text-align:center;letter-spacing:.3px;',
    barLeft:  'border:1px solid #000;padding:5px 8px;background:#000;color:#fff;font-weight:bold;text-align:left;',
    barRight: 'border:1px solid #000;padding:5px 8px;background:#000;color:#fff;font-weight:bold;text-align:right;',
    sec:      'margin-top:10px;',
}

// Full-width section bar (single label). Defaults to the black theme; pass a `cellStyle`
// (e.g. a `.barCell` from one of the colour bundles below) to reuse it for another theme.
const bar = (text, cellStyle = T.barCell) =>
    `<table style="${T.table}margin-top:10px;"><tr><td style="${cellStyle}">${text}</td></tr></table>`

// Section bar with a right-aligned amount (tax-slip A–G blocks). Defaults to the black
// theme; pass `leftStyle`/`rightStyle` (e.g. `.barLeft`/`.barRight` from a colour bundle)
// to reuse it for another theme.
const barWithTotal = (label, valueExpr, leftStyle = T.barLeft, rightStyle = T.barRight) =>
    `<table style="${T.table}margin-top:10px;"><tr>` +
    `<td style="${leftStyle}">${label}</td>` +
    `<td style="${rightStyle}">${valueExpr}</td>` +
    `</tr></table>`

// ── Colour bundles for the additional style-family templates below. Each mirrors the
// shape of `T`'s grid/bar/cell styles so bar()/barWithTotal() and the same markup skeleton
// can be reused — only the palette changes. ──────────────────────────────────────────────

// "IT Services Detailed" — blue accent, same statement skeleton as the default payslip.
const BLUE = {
    barCell:  'border:1px solid #123a70;padding:6px;background:#123a70;color:#fff;font-weight:bold;text-align:center;letter-spacing:.4px;',
    barLeft:  'border:1px solid #123a70;padding:6px 8px;background:#123a70;color:#fff;font-weight:bold;text-align:left;',
    barRight: 'border:1px solid #123a70;padding:6px 8px;background:#123a70;color:#fff;font-weight:bold;text-align:right;',
    lbl:      'border:1px solid #c3d2e8;padding:5px 7px;font-weight:bold;background:#eaf0fb;width:17%;vertical-align:middle;color:#123a70;',
    val:      'border:1px solid #c3d2e8;padding:5px 7px;vertical-align:middle;',
    head:     'border:1px solid #c3d2e8;padding:4px 6px;background:#eaf0fb;font-weight:bold;text-align:left;color:#123a70;',
    headNum:  'border:1px solid #c3d2e8;padding:4px 6px;background:#eaf0fb;font-weight:bold;text-align:right;color:#123a70;',
    cell:     'border:1px solid #c3d2e8;padding:4px 6px;',
    cellBold: 'border:1px solid #c3d2e8;padding:4px 6px;font-weight:bold;',
    cellNum:  'border:1px solid #c3d2e8;padding:4px 6px;text-align:right;',
    tot:      'border:1px solid #123a70;padding:5px 6px;font-weight:bold;background:#dbe6fa;color:#123a70;',
    totNum:   'border:1px solid #123a70;padding:5px 6px;font-weight:bold;background:#dbe6fa;text-align:right;color:#123a70;',
}

// "Manufacturing / Attendance-Heavy" — thick black borders, monospace, industrial register look.
const IND = {
    slip:     "font-family:'Courier New',Courier,monospace;font-size:11px;color:#000;background:#fff;",
    barCell:  'border:2px solid #000;padding:6px;background:#000;color:#fff;font-weight:bold;text-align:center;letter-spacing:.5px;',
    barLeft:  'border:2px solid #000;padding:6px 8px;background:#000;color:#fff;font-weight:bold;text-align:left;',
    barRight: 'border:2px solid #000;padding:6px 8px;background:#000;color:#fff;font-weight:bold;text-align:right;',
    lbl:      'border:2px solid #000;padding:5px 7px;font-weight:bold;background:#e5e5e5;width:17%;vertical-align:middle;',
    val:      'border:2px solid #000;padding:5px 7px;vertical-align:middle;',
    head:     'border:2px solid #000;padding:4px 6px;background:#000;color:#fff;font-weight:bold;text-align:left;',
    headNum:  'border:2px solid #000;padding:4px 6px;background:#000;color:#fff;font-weight:bold;text-align:right;',
    cell:     'border:2px solid #000;padding:4px 6px;',
    cellBold: 'border:2px solid #000;padding:4px 6px;font-weight:bold;',
    cellNum:  'border:2px solid #000;padding:4px 6px;text-align:right;',
    tot:      'border:2px solid #000;padding:5px 6px;font-weight:bold;background:#e5e5e5;',
    totNum:   'border:2px solid #000;padding:5px 6px;font-weight:bold;background:#e5e5e5;text-align:right;',
}

// "Tax Slip — Compact" — indigo accent, same worksheet skeleton as the default tax slip.
const TAXC = {
    barCell:  'border:1px solid #4338ca;padding:6px;background:#4338ca;color:#fff;font-weight:bold;text-align:center;letter-spacing:.4px;',
    barLeft:  'border:1px solid #4338ca;padding:6px 8px;background:#4338ca;color:#fff;font-weight:bold;text-align:left;',
    barRight: 'border:1px solid #4338ca;padding:6px 8px;background:#4338ca;color:#fff;font-weight:bold;text-align:right;',
    lbl:      'border:1px solid #d4d0f7;padding:5px 7px;font-weight:bold;background:#f1effc;width:17%;vertical-align:middle;color:#4338ca;',
    val:      'border:1px solid #d4d0f7;padding:5px 7px;vertical-align:middle;',
    head:     'border:1px solid #d4d0f7;padding:4px 6px;background:#f1effc;font-weight:bold;text-align:left;color:#4338ca;',
    headNum:  'border:1px solid #d4d0f7;padding:4px 6px;background:#f1effc;font-weight:bold;text-align:right;color:#4338ca;',
    cell:     'border:1px solid #d4d0f7;padding:4px 6px;',
    cellBold: 'border:1px solid #d4d0f7;padding:4px 6px;font-weight:bold;',
    cellNum:  'border:1px solid #d4d0f7;padding:4px 6px;text-align:right;',
    tot:      'border:1px solid #4338ca;padding:5px 6px;font-weight:bold;background:#e3e1fa;color:#4338ca;',
    totNum:   'border:1px solid #4338ca;padding:5px 6px;font-weight:bold;background:#e3e1fa;text-align:right;color:#4338ca;',
}

// "Default Layout (Editable)" — mirrors the built-in React "Default Layout" view
// (DigitalBrandAI.Hrms.Frontend/src/pages/Employees/SalarySlipPreview.jsx) so an org can keep
// exactly that look while gaining the ability to edit it (e.g. rename "Total Salary").
//
// The built-in view is Tailwind; these are its computed values, so the two layouts are
// pixel-comparable rather than merely similar:
//   text-xs → 12px · text-[11px] → 11px · text-sm → 14px · text-base → 16px · text-lg → 18px
//   border-gray-400 → #9ca3af (box + the ONE vertical divider) · border-gray-100 → #f3f4f6
//   (the light row rules) · bg-gray-50 → #f9fafb (header/total bands) · text-red-700 → #b91c1c
// Note what is deliberately NOT here: a border on every cell. The built-in layout is one
// outlined box with a single vertical divider, not a spreadsheet grid — that grid is the
// most visible thing the earlier port got wrong.
const DEF = {
    // Body cells: no side borders; only the hairline rule under each row.
    cell:      'padding:3px 4px;font-size:12px;font-weight:bold;border-bottom:1px solid #f3f4f6;height:24px;',
    cellNum:   'padding:3px 4px;font-size:12px;font-weight:bold;border-bottom:1px solid #f3f4f6;height:24px;text-align:right;',
    // …except the earnings/deductions divider, which runs the full height of the table.
    cellDiv:   'padding:3px 4px;font-size:12px;font-weight:bold;border-bottom:1px solid #f3f4f6;height:24px;text-align:right;border-right:1px solid #9ca3af;',
    cellDedu:  'padding:3px 4px 3px 8px;font-size:12px;font-weight:bold;border-bottom:1px solid #f3f4f6;height:24px;',
    head:      'padding:4px;font-size:12px;font-weight:bold;text-align:left;background:#f9fafb;border-bottom:1px solid #9ca3af;',
    headNum:   'padding:4px;font-size:12px;font-weight:bold;text-align:right;background:#f9fafb;border-bottom:1px solid #9ca3af;',
    headDiv:   'padding:4px;font-size:12px;font-weight:bold;text-align:right;background:#f9fafb;border-bottom:1px solid #9ca3af;border-right:1px solid #9ca3af;',
    headDedu:  'padding:4px 4px 4px 8px;font-size:12px;font-weight:bold;text-align:left;background:#f9fafb;border-bottom:1px solid #9ca3af;',
    bar:       'padding:4px;font-size:11px;font-weight:bold;text-align:center;letter-spacing:3px;color:#1f2937;text-transform:uppercase;',
    barDiv:    'padding:4px;font-size:11px;font-weight:bold;text-align:center;letter-spacing:3px;color:#1f2937;text-transform:uppercase;border-right:1px solid #9ca3af;',
    tot:       'padding:4px;font-size:12px;font-weight:bold;background:#f9fafb;border-top:1px solid #9ca3af;',
    totNum:    'padding:4px;font-size:12px;font-weight:bold;background:#f9fafb;border-top:1px solid #9ca3af;text-align:right;',
    totDiv:    'padding:4px;font-size:12px;font-weight:bold;background:#f9fafb;border-top:1px solid #9ca3af;text-align:right;border-right:1px solid #9ca3af;',
    totDedu:   'padding:4px 4px 4px 8px;font-size:12px;font-weight:bold;background:#f9fafb;border-top:1px solid #9ca3af;',
    // Info panes (top half of the box)
    infoL:     'padding:8px;vertical-align:top;border-right:1px solid #9ca3af;border-bottom:1px solid #9ca3af;',
    infoR:     'padding:8px;vertical-align:top;border-bottom:1px solid #9ca3af;',
    infoLbl:   'padding:2px 0;font-size:12px;font-weight:bold;white-space:nowrap;vertical-align:middle;width:140px;',
    infoVal:   'padding:2px 0;font-size:12px;font-weight:bold;vertical-align:middle;',
    // Summary rows under the box
    row:       'border-bottom:1px solid #9ca3af;padding:6px 8px;font-size:12px;font-weight:bold;',
    rowLast:   'padding:6px 8px;font-size:12px;font-weight:bold;',
    // The take-home figure is the one number printed larger (text-base) in the built-in view.
    rowLastNum:'padding:6px 8px;font-size:16px;font-weight:bold;text-align:right;',
}

// "Global MNC Compact" — light borderless-row theme (not a `bar` colour family; used inline below).
const MNC = {
    hr:      'border:none;border-bottom:1px solid #d1d5db;padding:7px 4px;',
    hrNum:   'border:none;border-bottom:1px solid #d1d5db;padding:7px 4px;text-align:right;',
    hrLabel: 'border:none;border-bottom:1px solid #d1d5db;padding:7px 4px;color:#6b7280;font-size:10px;text-transform:uppercase;letter-spacing:.5px;',
    section: 'padding:4px 0;color:#0f766e;font-size:11px;font-weight:bold;text-transform:uppercase;letter-spacing:.6px;border-bottom:2px solid #0f766e;',
    netBox:  'padding:14px 18px;background:#f0fdfa;border:1px solid #0f766e;',
    netLbl:  'font-size:10px;color:#0f766e;text-transform:uppercase;letter-spacing:.6px;',
    netVal:  'font-size:22px;font-weight:bold;color:#0f766e;',
}

// ── Letterhead: logo left, company name/address right (table layout = PDF-safe) ──
const LETTERHEAD = `
  <table style="${T.table}border:1px solid #999;margin-bottom:10px;">
    <tr>
      <td style="padding:8px 12px;width:38%;vertical-align:middle;">
        {{#if company_logo}}<img src="{{company_logo}}" alt="" style="max-height:44px;max-width:190px;object-fit:contain;display:block;" />{{/if}}
      </td>
      <td style="padding:8px 12px;text-align:right;vertical-align:middle;">
        <div style="font-size:14px;font-weight:bold;">{{company_name}}</div>
        <div style="font-size:10px;">{{company_address}}</div>
      </td>
    </tr>
  </table>`

const CLOSING = `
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
  {{/if}}`

// ═══════════════════════════════════════════════════════════════════════════════
// 1. PAYSLIP — statement layout (logo letterhead, black bars, Rate/Monthly/Arrear/Total)
// ═══════════════════════════════════════════════════════════════════════════════
const PAYSLIP_HTML = `<div style="${T.slip}">
${LETTERHEAD}
${bar('PAYSLIP FOR {{pay_month}} {{pay_year}}')}

  <table style="${T.table}margin-top:10px;">
    <tr>
      <td style="${T.lbl}">Name</td><td style="${T.val}">{{employee_name}}</td>
      <td style="${T.lbl}">PAN</td><td style="${T.val}">{{pan_number}}</td>
    </tr>
    <tr>
      <td style="${T.lbl}">Employee Code</td><td style="${T.val}">{{employee_code}}</td>
      <td style="${T.lbl}">Sex</td><td style="${T.val}">{{gender}}</td>
    </tr>
    <tr>
      <td style="${T.lbl}">Designation</td><td style="${T.val}">{{designation}}</td>
      {{#if show_bank_account}}<td style="${T.lbl}">Account Number</td><td style="${T.val}">{{bank_account_number}}</td>{{else}}<td style="${T.val}"></td><td style="${T.val}"></td>{{/if}}
    </tr>
    <tr>
      <td style="${T.lbl}">Location</td><td style="${T.val}">{{location}}</td>
      {{#if show_pf_number}}<td style="${T.lbl}">PF Account Number</td><td style="${T.val}">{{pf_account_number}}</td>{{else}}<td style="${T.val}"></td><td style="${T.val}"></td>{{/if}}
    </tr>
    <tr>
      <td style="${T.lbl}">Joining Date</td><td style="${T.val}">{{joining_date}}</td>
      {{#if show_uan}}<td style="${T.lbl}">PF UAN</td><td style="${T.val}">{{uan_number}}</td>{{else}}<td style="${T.val}"></td><td style="${T.val}"></td>{{/if}}
    </tr>
    <tr>
      <td style="${T.lbl}">Leaving Date</td><td style="${T.val}">{{leaving_date}}</td>
      {{#if show_esi_number}}<td style="${T.lbl}">ESI Number</td><td style="${T.val}">{{esi_number}}</td>{{else}}<td style="${T.val}"></td><td style="${T.val}"></td>{{/if}}
    </tr>
    <tr>
      <td style="${T.lbl}">Tax Regime</td><td style="${T.val}">{{tax_regime}}</td>
      <td style="${T.val}"></td><td style="${T.val}"></td>
    </tr>
  </table>

  <table style="${T.table}margin-top:10px;table-layout:fixed;">
    <tr>
      <td style="${T.barCell}">PAY DAYS:</td>
      <td style="${T.barCell}">ATTENDANCE ARREAR DAYS:</td>
      <td style="${T.barCell}">INCREMENT ARREAR DAYS:</td>
    </tr>
    <tr>
      <td style="${T.cellNum}text-align:center;">{{fixed2 pay_days}}</td>
      <td style="${T.cellNum}text-align:center;">0.00</td>
      <td style="${T.cellNum}text-align:center;">0.00</td>
    </tr>
  </table>

  <table style="${T.table}margin-top:10px;">
    <tr>
      <td style="width:60%;vertical-align:top;padding-right:6px;">
        <table style="${T.table}">
          <tr><td colspan="5" style="${T.barCell}">EARNINGS (INR)</td></tr>
          <tr>
            <td style="${T.head}">COMPONENTS</td>
            <td style="${T.headNum}">RATE</td>
            <td style="${T.headNum}">MONTHLY</td>
            <td style="${T.headNum}">ARREAR</td>
            <td style="${T.headNum}">TOTAL</td>
          </tr>
          {{#each earnings}}
          <tr>
            <td style="${T.cellBold}">{{label}}</td>
            <td style="${T.cellNum}">{{rate}}</td>
            <td style="${T.cellNum}">{{monthly}}</td>
            <td style="${T.cellNum}">{{arrear}}</td>
            <td style="${T.cellNum}">{{total}}</td>
          </tr>
          {{/each}}
          <tr>
            <td style="${T.tot}">TOTAL EARNINGS</td>
            <td style="${T.totNum}">{{earnings_totals.rate}}</td>
            <td style="${T.totNum}">{{earnings_totals.monthly}}</td>
            <td style="${T.totNum}">{{earnings_totals.arrear}}</td>
            <td style="${T.totNum}">{{earnings_totals.total}}</td>
          </tr>
        </table>
      </td>
      <td style="width:40%;vertical-align:top;padding-left:6px;">
        <table style="${T.table}">
          <tr><td colspan="2" style="${T.barCell}">DEDUCTIONS (INR)</td></tr>
          <tr>
            <td style="${T.head}">COMPONENTS</td>
            <td style="${T.headNum}">TOTAL</td>
          </tr>
          {{#each deductions}}
          <tr>
            <td style="${T.cellBold}">{{label}}</td>
            <td style="${T.cellNum}">{{num}}</td>
          </tr>
          {{/each}}
          <tr>
            <td style="${T.tot}">TOTAL DEDUCTIONS</td>
            <td style="${T.totNum}">{{total_deductions_num}}</td>
          </tr>
        </table>
      </td>
    </tr>
  </table>

  <table style="${T.table}margin-top:10px;">
    <tr><td style="${T.lbl}">NET PAY (INR)</td><td style="${T.val}font-weight:bold;">{{net_pay_num}}</td></tr>
    {{#if has_reimbursement}}<tr><td style="${T.lbl}">REIMBURSEMENT (INR)</td><td style="${T.val}">{{reimbursement_amount_num}}</td></tr>{{/if}}
    {{#if has_arrear}}<tr><td style="${T.lbl}">ARREARS (INR)</td><td style="${T.val}">{{arrear_amount_num}}</td></tr>{{/if}}
    {{#if has_extra_pay}}<tr><td style="${T.lbl}">TOTAL SALARY (INR)</td><td style="${T.val}font-weight:bold;">{{total_salary_num}}</td></tr>{{/if}}
    <tr><td style="${T.lbl}">NET PAY IN WORDS</td><td style="${T.val}">{{net_pay_words}}</td></tr>
  </table>

  {{#if show_leave_balance}}
${bar('LEAVE BALANCE')}
  <table style="${T.table}">
    <tr>
      <td style="${T.head}">LEAVE TYPE</td>
      <td style="${T.headNum}">OPENING BALANCE</td>
      <td style="${T.headNum}">AVAILED LEAVE</td>
      <td style="${T.headNum}">CLOSING BALANCE</td>
    </tr>
    {{#each leave_balance}}
    <tr>
      <td style="${T.cell}">{{type}}</td>
      <td style="${T.cellNum}">{{opening}}</td>
      <td style="${T.cellNum}">{{availed}}</td>
      <td style="${T.cellNum}">{{closing}}</td>
    </tr>
    {{/each}}
  </table>
  {{/if}}
${CLOSING}
</div>`

// ═══════════════════════════════════════════════════════════════════════════════
// 2. TAX SLIP — A–G blocks, net-tax worksheet, month-wise TDS, HRA exemption
//    All values come from the `tax` context (utils/taxSlipEngine.js).
// ═══════════════════════════════════════════════════════════════════════════════
const TAXSLIP_HTML = `<div style="${T.slip}">
${LETTERHEAD}
${bar('TAX SLIP FOR {{pay_month}} {{pay_year}}')}

  <table style="${T.table}margin-top:10px;">
    <tr>
      <td style="${T.lbl}">Name</td><td style="${T.val}">{{employee_name}}</td>
      <td style="${T.lbl}">PAN</td><td style="${T.val}">{{pan_number}}</td>
    </tr>
    <tr>
      <td style="${T.lbl}">Employee Code</td><td style="${T.val}">{{employee_code}}</td>
      <td style="${T.lbl}">Sex</td><td style="${T.val}">{{gender}}</td>
    </tr>
    <tr>
      <td style="${T.lbl}">Designation</td><td style="${T.val}">{{designation}}</td>
      <td style="${T.lbl}">Joining Date</td><td style="${T.val}">{{joining_date}}</td>
    </tr>
    <tr>
      <td style="${T.lbl}">Location</td><td style="${T.val}">{{location}}</td>
      <td style="${T.lbl}">Tax Regime</td><td style="${T.val}">{{tax_regime}}</td>
    </tr>
  </table>

  {{#if show_ytd_block}}
${barWithTotal('A. INCOME UNDER SALARY HEADS', '{{fixed2 tax.incomeUnderSalaryHeads}}')}
  <table style="${T.table}">
    <tr>
      <td style="${T.head}">COMPONENTS</td>
      <td style="${T.headNum}">Earning YTD</td>
      <td style="${T.headNum}">Projected Annual Earning</td>
      <td style="${T.headNum}">Exempted Income</td>
      <td style="${T.headNum}">Taxable Income</td>
    </tr>
    {{#each tax.components}}
    <tr>
      <td style="${T.cellBold}">{{name}}</td>
      <td style="${T.cellNum}">{{fixed2 ytd}}</td>
      <td style="${T.cellNum}">{{fixed2 projected}}</td>
      <td style="${T.cellNum}">{{fixed2 exempted}}</td>
      <td style="${T.cellNum}">{{fixed2 taxable}}</td>
    </tr>
    {{/each}}
  </table>
  {{/if}}

${barWithTotal('B. PREVIOUS EMPLOYER INCOME', '{{fixed2 tax.previousEmployerIncome}}')}
${barWithTotal('C. OTHER INCOME/ LOSS', '{{fixed2 tax.otherIncome}}')}
${barWithTotal('D. GROSS TOTAL INCOME (A+B+C)', '{{fixed2 tax.grossTotalIncome}}')}
${barWithTotal('E. STANDARD DEDUCTION', '{{fixed2 tax.standardDeduction}}')}
${barWithTotal('F. DEDUCTION UNDER SECTION 80 C', '{{fixed2 tax.deduction80C}}')}
${barWithTotal('G. DEDUCTION UNDER CHAPTER SECTION VIA', '{{fixed2 tax.chapterVIA}}')}

  {{#if show_tax_computation}}
  <table style="${T.table}margin-top:10px;"><tr><td colspan="2" style="${T.barLeft}">NET TAX</td></tr>
    <tr><td style="${T.cellBold}">Net Taxable Income (D-E-F-G)</td><td style="${T.cellNum}">{{fixed2 tax.netTax.netTaxableIncome}}</td></tr>
    <tr><td style="${T.cellBold}">Tax on Total Income</td><td style="${T.cellNum}">{{fixed2 tax.netTax.taxOnTotalIncome}}</td></tr>
    <tr><td style="${T.cellBold}">Professional Tax</td><td style="${T.cellNum}">{{fixed2 tax.netTax.professionalTax}}</td></tr>
    <tr><td style="${T.cellBold}">Sur Charge</td><td style="${T.cellNum}">{{fixed2 tax.netTax.surcharge}}</td></tr>
    <tr><td style="${T.cellBold}">Marginal Relief</td><td style="${T.cellNum}">{{fixed2 tax.netTax.marginalRelief}}</td></tr>
    <tr><td style="${T.cellBold}">Ecess</td><td style="${T.cellNum}">{{fixed2 tax.netTax.cess}}</td></tr>
    <tr><td style="${T.cellBold}">Tax</td><td style="${T.cellNum}">{{fixed2 tax.netTax.tax}}</td></tr>
    <tr><td style="${T.cellBold}">Rebate under Section 87 A</td><td style="${T.cellNum}">{{fixed2 tax.netTax.rebate87A}}</td></tr>
    <tr><td style="${T.cellBold}">Additional Tax</td><td style="${T.cellNum}">{{fixed2 tax.netTax.additionalTax}}</td></tr>
    <tr><td style="${T.tot}">Net Tax (K-L)</td><td style="${T.totNum}">{{fixed2 tax.netTax.netTax}}</td></tr>
    <tr><td style="${T.cellBold}">TDS till Month</td><td style="${T.cellNum}">{{fixed2 tax.netTax.tdsTillMonth}}</td></tr>
    <tr><td style="${T.cellBold}">Tax deducted from previous employer</td><td style="${T.cellNum}">{{fixed2 tax.netTax.prevEmployerTDS}}</td></tr>
    <tr><td style="${T.tot}">TDS to be deducted (M-N-O)</td><td style="${T.totNum}">{{fixed2 tax.netTax.tdsToBeDeducted}}</td></tr>
  </table>

  <table style="${T.table}margin-top:10px;table-layout:fixed;">
    <tr><td colspan="12" style="${T.barLeft}">MONTH WISE TDS</td></tr>
    <tr>{{#each tax.monthWiseTDS}}<td style="${T.headNum}text-align:center;">{{monthName month}}</td>{{/each}}</tr>
    <tr>{{#each tax.monthWiseTDS}}<td style="${T.cellNum}text-align:center;">{{fixed2 tds}}</td>{{/each}}</tr>
  </table>

  <table style="${T.table}margin-top:10px;">
    <tr><td colspan="2" style="${T.barLeft}">HRA EXEMPTION</td></tr>
    <tr><td style="${T.head}"></td><td style="${T.headNum}">Total</td></tr>
    <tr><td style="${T.cellBold}">Actual Rent Paid</td><td style="${T.cellNum}">{{fixed2 tax.hra.actualRentPaid}}</td></tr>
    <tr><td style="${T.cellBold}">X. HRA</td><td style="${T.cellNum}">{{fixed2 tax.hra.hraReceived}}</td></tr>
    <tr><td style="${T.cellBold}">Y. 50% of Basic</td><td style="${T.cellNum}">{{fixed2 tax.hra.fiftyOrForty}}</td></tr>
    <tr><td style="${T.cellBold}">Z. Actual rent paid- 10% of Basic</td><td style="${T.cellNum}">{{fixed2 tax.hra.rentMinus10}}</td></tr>
    <tr><td style="${T.tot}">Min of X, Y &amp; Z</td><td style="${T.totNum}">{{fixed2 tax.hra.exemption}}</td></tr>
  </table>
  {{/if}}
${CLOSING}
</div>`

// ═══════════════════════════════════════════════════════════════════════════════
// 3. PAYSLIP — "IT Services Detailed": blue accent letterhead bar, attendance strip,
//    simple Component/Amount earnings & deductions, net-pay band. Same info/behaviour
//    as the default Payslip template — only the palette and column layout differ.
// ═══════════════════════════════════════════════════════════════════════════════
const PAYSLIP_IT_HTML = `<div style="${T.slip}">
${LETTERHEAD}
${bar('PAYSLIP FOR {{pay_month}} {{pay_year}}', BLUE.barCell)}

  <table style="${T.table}margin-top:10px;">
    <tr>
      <td style="${BLUE.lbl}">Employee Name</td><td style="${BLUE.val}">{{employee_name}}</td>
      <td style="${BLUE.lbl}">Employee Code</td><td style="${BLUE.val}">{{employee_code}}</td>
    </tr>
    <tr>
      <td style="${BLUE.lbl}">Designation</td><td style="${BLUE.val}">{{designation}}</td>
      <td style="${BLUE.lbl}">Department</td><td style="${BLUE.val}">{{department}}</td>
    </tr>
    <tr>
      <td style="${BLUE.lbl}">Location</td><td style="${BLUE.val}">{{location}}</td>
      <td style="${BLUE.lbl}">Date of Joining</td><td style="${BLUE.val}">{{joining_date}}</td>
    </tr>
    <tr>
      <td style="${BLUE.lbl}">PAN</td><td style="${BLUE.val}">{{pan_number}}</td>
      {{#if show_pf_number}}<td style="${BLUE.lbl}">PF Account Number</td><td style="${BLUE.val}">{{pf_account_number}}</td>{{else}}<td style="${BLUE.val}"></td><td style="${BLUE.val}"></td>{{/if}}
    </tr>
    <tr>
      {{#if show_uan}}<td style="${BLUE.lbl}">PF UAN</td><td style="${BLUE.val}">{{uan_number}}</td>{{else}}<td style="${BLUE.val}"></td><td style="${BLUE.val}"></td>{{/if}}
      {{#if show_esi_number}}<td style="${BLUE.lbl}">ESI Number</td><td style="${BLUE.val}">{{esi_number}}</td>{{else}}<td style="${BLUE.val}"></td><td style="${BLUE.val}"></td>{{/if}}
    </tr>
    <tr>
      {{#if show_bank_account}}<td style="${BLUE.lbl}">Bank Account Number</td><td style="${BLUE.val}">{{bank_account_number}}</td>{{else}}<td style="${BLUE.val}"></td><td style="${BLUE.val}"></td>{{/if}}
      <td style="${BLUE.lbl}">Tax Regime</td><td style="${BLUE.val}">{{tax_regime}}</td>
    </tr>
  </table>

  <table style="${T.table}margin-top:10px;table-layout:fixed;">
    <tr>
      <td style="${BLUE.barCell}">DAYS IN MONTH</td>
      <td style="${BLUE.barCell}">PRESENT DAYS</td>
      <td style="${BLUE.barCell}">PAY DAYS</td>
    </tr>
    <tr>
      <td style="${BLUE.cellNum}text-align:center;">{{days_in_month}}</td>
      <td style="${BLUE.cellNum}text-align:center;">{{present_days}}</td>
      <td style="${BLUE.cellNum}text-align:center;">{{fixed2 pay_days}}</td>
    </tr>
  </table>

  <table style="${T.table}margin-top:10px;">
    <tr>
      <td style="width:50%;vertical-align:top;padding-right:6px;">
        <table style="${T.table}">
          <tr><td colspan="2" style="${BLUE.barCell}">EARNINGS</td></tr>
          <tr><td style="${BLUE.head}">COMPONENT</td><td style="${BLUE.headNum}">AMOUNT</td></tr>
          {{#each earnings}}
          <tr><td style="${BLUE.cellBold}">{{label}}</td><td style="${BLUE.cellNum}">{{amount}}</td></tr>
          {{/each}}
          <tr><td style="${BLUE.tot}">TOTAL EARNINGS</td><td style="${BLUE.totNum}">{{formatCurrency earnings_totals.total}}</td></tr>
        </table>
      </td>
      <td style="width:50%;vertical-align:top;padding-left:6px;">
        <table style="${T.table}">
          <tr><td colspan="2" style="${BLUE.barCell}">DEDUCTIONS</td></tr>
          <tr><td style="${BLUE.head}">COMPONENT</td><td style="${BLUE.headNum}">AMOUNT</td></tr>
          {{#each deductions}}
          <tr><td style="${BLUE.cellBold}">{{label}}</td><td style="${BLUE.cellNum}">{{amount}}</td></tr>
          {{/each}}
          <tr><td style="${BLUE.tot}">TOTAL DEDUCTIONS</td><td style="${BLUE.totNum}">{{formatCurrency total_deductions_num}}</td></tr>
        </table>
      </td>
    </tr>
  </table>

  <table style="${T.table}margin-top:10px;">
    <tr><td style="${BLUE.lbl}">NET PAY</td><td style="border:2px solid #123a70;padding:8px 10px;background:#123a70;color:#fff;font-weight:bold;font-size:14px;">{{formatCurrency net_pay_num}}</td></tr>
    {{#if has_reimbursement}}<tr><td style="${BLUE.lbl}">Reimbursement</td><td style="${BLUE.val}">{{formatCurrency reimbursement_amount_num}}</td></tr>{{/if}}
    {{#if has_arrear}}<tr><td style="${BLUE.lbl}">Arrears</td><td style="${BLUE.val}">{{formatCurrency arrear_amount_num}}</td></tr>{{/if}}
    {{#if has_extra_pay}}<tr><td style="${BLUE.lbl}">Total Salary</td><td style="${BLUE.val}font-weight:bold;">{{formatCurrency total_salary_num}}</td></tr>{{/if}}
    <tr><td style="${BLUE.lbl}">Net Pay in Words</td><td style="${BLUE.val}">{{net_pay_words}}</td></tr>
  </table>

  {{#if show_leave_balance}}
${bar('LEAVE BALANCE', BLUE.barCell)}
  <table style="${T.table}">
    <tr>
      <td style="${BLUE.head}">LEAVE TYPE</td>
      <td style="${BLUE.headNum}">OPENING</td>
      <td style="${BLUE.headNum}">AVAILED</td>
      <td style="${BLUE.headNum}">CLOSING</td>
    </tr>
    {{#each leave_balance}}
    <tr>
      <td style="${BLUE.cell}">{{type}}</td>
      <td style="${BLUE.cellNum}">{{opening}}</td>
      <td style="${BLUE.cellNum}">{{availed}}</td>
      <td style="${BLUE.cellNum}">{{closing}}</td>
    </tr>
    {{/each}}
  </table>
  {{/if}}
${CLOSING}
</div>`

// ═══════════════════════════════════════════════════════════════════════════════
// 4. PAYSLIP — "Global MNC Compact": minimalist single-page summary, no black bars,
//    thin bottom-border rows, large Net Pay callout. Skips the statutory info grid
//    (still respects show_bank_account for a one-line bank footer) and renders leave
//    balance as a compact borderless table.
// ═══════════════════════════════════════════════════════════════════════════════
const PAYSLIP_MNC_HTML = `<div style="${T.slip}font-family:'Segoe UI',Arial,Helvetica,sans-serif;">
  <table style="${T.table}margin-bottom:14px;">
    <tr>
      <td style="padding:0;width:55%;vertical-align:middle;">
        {{#if company_logo}}<img src="{{company_logo}}" alt="" style="max-height:38px;max-width:170px;object-fit:contain;display:block;" />{{/if}}
        <div style="font-size:13px;font-weight:bold;margin-top:4px;">{{company_name}}</div>
      </td>
      <td style="padding:0;text-align:right;vertical-align:middle;">
        <div style="font-size:10px;color:#6b7280;text-transform:uppercase;letter-spacing:.6px;">Payslip</div>
        <div style="font-size:13px;font-weight:bold;">{{pay_month}} {{pay_year}}</div>
      </td>
    </tr>
  </table>

  <table style="${T.table}margin-bottom:14px;">
    <tr>
      <td style="${MNC.hrLabel}width:25%;">Employee</td>
      <td style="${MNC.hr}width:25%;">{{employee_name}}</td>
      <td style="${MNC.hrLabel}width:25%;">Employee ID</td>
      <td style="${MNC.hr}width:25%;">{{employee_code}}</td>
    </tr>
    <tr>
      <td style="${MNC.hrLabel}">Designation</td>
      <td style="${MNC.hr}">{{designation}}</td>
      <td style="${MNC.hrLabel}">Department</td>
      <td style="${MNC.hr}">{{department}}</td>
    </tr>
  </table>

  <table style="${T.table}margin-bottom:10px;"><tr><td style="${MNC.netBox}" colspan="2">
    <div style="${MNC.netLbl}">Net Pay</div>
    <div style="${MNC.netVal}">{{formatCurrency net_pay_num}}</div>
    <div style="font-size:10px;color:#374151;margin-top:2px;">{{net_pay_words}}</div>
  </td></tr></table>

  <table style="${T.table}margin-top:14px;">
    <tr>
      <td style="width:50%;vertical-align:top;padding-right:10px;">
        <div style="${MNC.section}">Earnings</div>
        <table style="${T.table}">
          {{#each earnings}}
          <tr><td style="${MNC.hr}">{{label}}</td><td style="${MNC.hrNum}">{{amount}}</td></tr>
          {{/each}}
          <tr><td style="${MNC.hr}font-weight:bold;">Total Earnings</td><td style="${MNC.hrNum}font-weight:bold;">{{formatCurrency earnings_totals.total}}</td></tr>
        </table>
      </td>
      <td style="width:50%;vertical-align:top;padding-left:10px;">
        <div style="${MNC.section}">Deductions</div>
        <table style="${T.table}">
          {{#each deductions}}
          <tr><td style="${MNC.hr}">{{label}}</td><td style="${MNC.hrNum}">{{amount}}</td></tr>
          {{/each}}
          <tr><td style="${MNC.hr}font-weight:bold;">Total Deductions</td><td style="${MNC.hrNum}font-weight:bold;">{{formatCurrency total_deductions_num}}</td></tr>
        </table>
      </td>
    </tr>
  </table>

  {{#if has_extra_pay}}
  <table style="${T.table}margin-top:10px;">
    {{#if has_reimbursement}}<tr><td style="${MNC.hrLabel}">Reimbursement</td><td style="${MNC.hrNum}">{{formatCurrency reimbursement_amount_num}}</td></tr>{{/if}}
    {{#if has_arrear}}<tr><td style="${MNC.hrLabel}">Arrears</td><td style="${MNC.hrNum}">{{formatCurrency arrear_amount_num}}</td></tr>{{/if}}
    <tr><td style="${MNC.hrLabel}font-weight:bold;">Total Salary</td><td style="${MNC.hrNum}font-weight:bold;">{{formatCurrency total_salary_num}}</td></tr>
  </table>
  {{/if}}

  {{#if show_leave_balance}}
  <div style="${MNC.section}margin-top:14px;">Leave Balance</div>
  <table style="${T.table}">
    <tr>
      <td style="${MNC.hrLabel}">Type</td><td style="${MNC.hrLabel}text-align:right;">Opening</td><td style="${MNC.hrLabel}text-align:right;">Availed</td><td style="${MNC.hrLabel}text-align:right;">Closing</td>
    </tr>
    {{#each leave_balance}}
    <tr><td style="${MNC.hr}">{{type}}</td><td style="${MNC.hrNum}">{{opening}}</td><td style="${MNC.hrNum}">{{availed}}</td><td style="${MNC.hrNum}">{{closing}}</td></tr>
    {{/each}}
  </table>
  {{/if}}

  {{#if show_bank_account}}
  <div style="margin-top:14px;font-size:10px;color:#6b7280;">Bank: {{bank_name}} &middot; A/C {{bank_account_number}} &middot; IFSC {{ifsc_code}}</div>
  {{/if}}
${CLOSING}
</div>`

// ═══════════════════════════════════════════════════════════════════════════════
// 5. PAYSLIP — "Manufacturing / Attendance-Heavy": thick black borders, monospace,
//    attendance summary (days-in-month/working/present/pay-days) up front before
//    the Rate/Monthly/Arrear/Total earnings grid — for shop-floor/wage workforces.
// ═══════════════════════════════════════════════════════════════════════════════
const PAYSLIP_MFG_HTML = `<div style="${IND.slip}">
  <table style="${T.table}border:3px double #000;margin-bottom:10px;">
    <tr>
      <td style="padding:8px 12px;width:38%;vertical-align:middle;">
        {{#if company_logo}}<img src="{{company_logo}}" alt="" style="max-height:44px;max-width:190px;object-fit:contain;display:block;" />{{/if}}
      </td>
      <td style="padding:8px 12px;text-align:right;vertical-align:middle;">
        <div style="font-size:14px;font-weight:bold;">{{company_name}}</div>
        <div style="font-size:10px;">{{company_address}}</div>
      </td>
    </tr>
  </table>
${bar('WAGES / SALARY SLIP FOR {{pay_month}} {{pay_year}}', IND.barCell)}

  <table style="${T.table}margin-top:10px;">
    <tr>
      <td style="${IND.lbl}">Employee Name</td><td style="${IND.val}">{{employee_name}}</td>
      <td style="${IND.lbl}">Employee Code</td><td style="${IND.val}">{{employee_code}}</td>
    </tr>
    <tr>
      <td style="${IND.lbl}">Designation</td><td style="${IND.val}">{{designation}}</td>
      <td style="${IND.lbl}">Department</td><td style="${IND.val}">{{department}}</td>
    </tr>
    <tr>
      <td style="${IND.lbl}">Location</td><td style="${IND.val}">{{location}}</td>
      {{#if show_bank_account}}<td style="${IND.lbl}">Bank A/C Number</td><td style="${IND.val}">{{bank_account_number}}</td>{{else}}<td style="${IND.val}"></td><td style="${IND.val}"></td>{{/if}}
    </tr>
    <tr>
      {{#if show_pf_number}}<td style="${IND.lbl}">PF Account Number</td><td style="${IND.val}">{{pf_account_number}}</td>{{else}}<td style="${IND.val}"></td><td style="${IND.val}"></td>{{/if}}
      {{#if show_esi_number}}<td style="${IND.lbl}">ESI Number</td><td style="${IND.val}">{{esi_number}}</td>{{else}}<td style="${IND.val}"></td><td style="${IND.val}"></td>{{/if}}
    </tr>
  </table>

${bar('ATTENDANCE SUMMARY', IND.barCell)}
  <table style="${T.table}table-layout:fixed;">
    <tr>
      <td style="${IND.head}text-align:center;">DAYS IN MONTH</td>
      <td style="${IND.head}text-align:center;">TOTAL WORKING DAYS</td>
      <td style="${IND.head}text-align:center;">PRESENT DAYS</td>
      <td style="${IND.head}text-align:center;">PAY DAYS</td>
    </tr>
    <tr>
      <td style="${IND.cellNum}text-align:center;">{{days_in_month}}</td>
      <td style="${IND.cellNum}text-align:center;">{{total_working_days}}</td>
      <td style="${IND.cellNum}text-align:center;">{{present_days}}</td>
      <td style="${IND.cellNum}text-align:center;">{{fixed2 pay_days}}</td>
    </tr>
  </table>

  <table style="${T.table}margin-top:10px;">
    <tr>
      <td style="width:60%;vertical-align:top;padding-right:6px;">
        <table style="${T.table}">
          <tr><td colspan="5" style="${IND.barCell}">EARNINGS (INR)</td></tr>
          <tr>
            <td style="${IND.head}">COMPONENTS</td>
            <td style="${IND.headNum}">RATE</td>
            <td style="${IND.headNum}">MONTHLY</td>
            <td style="${IND.headNum}">ARREAR</td>
            <td style="${IND.headNum}">TOTAL</td>
          </tr>
          {{#each earnings}}
          <tr>
            <td style="${IND.cellBold}">{{label}}</td>
            <td style="${IND.cellNum}">{{rate}}</td>
            <td style="${IND.cellNum}">{{monthly}}</td>
            <td style="${IND.cellNum}">{{arrear}}</td>
            <td style="${IND.cellNum}">{{total}}</td>
          </tr>
          {{/each}}
          <tr>
            <td style="${IND.tot}">TOTAL EARNINGS</td>
            <td style="${IND.totNum}">{{earnings_totals.rate}}</td>
            <td style="${IND.totNum}">{{earnings_totals.monthly}}</td>
            <td style="${IND.totNum}">{{earnings_totals.arrear}}</td>
            <td style="${IND.totNum}">{{earnings_totals.total}}</td>
          </tr>
        </table>
      </td>
      <td style="width:40%;vertical-align:top;padding-left:6px;">
        <table style="${T.table}">
          <tr><td colspan="2" style="${IND.barCell}">DEDUCTIONS (INR)</td></tr>
          <tr>
            <td style="${IND.head}">COMPONENTS</td>
            <td style="${IND.headNum}">TOTAL</td>
          </tr>
          {{#each deductions}}
          <tr>
            <td style="${IND.cellBold}">{{label}}</td>
            <td style="${IND.cellNum}">{{num}}</td>
          </tr>
          {{/each}}
          <tr>
            <td style="${IND.tot}">TOTAL DEDUCTIONS</td>
            <td style="${IND.totNum}">{{total_deductions_num}}</td>
          </tr>
        </table>
      </td>
    </tr>
  </table>

  <table style="${T.table}margin-top:10px;">
    <tr><td style="${IND.lbl}">NET PAY (INR)</td><td style="${IND.val}font-weight:bold;">{{net_pay_num}}</td></tr>
    {{#if has_reimbursement}}<tr><td style="${IND.lbl}">REIMBURSEMENT (INR)</td><td style="${IND.val}">{{reimbursement_amount_num}}</td></tr>{{/if}}
    {{#if has_arrear}}<tr><td style="${IND.lbl}">ARREARS (INR)</td><td style="${IND.val}">{{arrear_amount_num}}</td></tr>{{/if}}
    {{#if has_extra_pay}}<tr><td style="${IND.lbl}">TOTAL SALARY (INR)</td><td style="${IND.val}font-weight:bold;">{{total_salary_num}}</td></tr>{{/if}}
    <tr><td style="${IND.lbl}">NET PAY IN WORDS</td><td style="${IND.val}">{{net_pay_words}}</td></tr>
  </table>

  {{#if show_leave_balance}}
${bar('LEAVE BALANCE', IND.barCell)}
  <table style="${T.table}">
    <tr>
      <td style="${IND.head}">LEAVE TYPE</td>
      <td style="${IND.headNum}">OPENING BALANCE</td>
      <td style="${IND.headNum}">AVAILED LEAVE</td>
      <td style="${IND.headNum}">CLOSING BALANCE</td>
    </tr>
    {{#each leave_balance}}
    <tr>
      <td style="${IND.cell}">{{type}}</td>
      <td style="${IND.cellNum}">{{opening}}</td>
      <td style="${IND.cellNum}">{{availed}}</td>
      <td style="${IND.cellNum}">{{closing}}</td>
    </tr>
    {{/each}}
  </table>
  {{/if}}
${CLOSING}
</div>`

// ═══════════════════════════════════════════════════════════════════════════════
// 6. TAX SLIP — "Compact HRA & TDS Summary": indigo accent, condensed A-block (YTD +
//    Taxable columns only, drops Projected/Exempted), and a 4x3 month-wise TDS grid
//    instead of a single 12-wide row — friendlier to a narrower single-page printout.
// ═══════════════════════════════════════════════════════════════════════════════
const TAXSLIP_COMPACT_HTML = `<div style="${T.slip}">
${LETTERHEAD}
${bar('TAX SLIP FOR {{pay_month}} {{pay_year}} (SUMMARY)', TAXC.barCell)}

  <table style="${T.table}margin-top:10px;">
    <tr>
      <td style="${TAXC.lbl}">Name</td><td style="${TAXC.val}">{{employee_name}}</td>
      <td style="${TAXC.lbl}">PAN</td><td style="${TAXC.val}">{{pan_number}}</td>
    </tr>
    <tr>
      <td style="${TAXC.lbl}">Employee Code</td><td style="${TAXC.val}">{{employee_code}}</td>
      <td style="${TAXC.lbl}">Designation</td><td style="${TAXC.val}">{{designation}}</td>
    </tr>
    <tr>
      <td style="${TAXC.lbl}">Financial Year</td><td style="${TAXC.val}">{{tax.financialYear}}</td>
      <td style="${TAXC.lbl}">Tax Regime</td><td style="${TAXC.val}">{{tax_regime}}</td>
    </tr>
  </table>

  {{#if show_ytd_block}}
${barWithTotal('A. INCOME UNDER SALARY HEADS', '{{fixed2 tax.incomeUnderSalaryHeads}}', TAXC.barLeft, TAXC.barRight)}
  <table style="${T.table}">
    <tr>
      <td style="${TAXC.head}">COMPONENTS</td>
      <td style="${TAXC.headNum}">EARNING YTD</td>
      <td style="${TAXC.headNum}">TAXABLE</td>
    </tr>
    {{#each tax.components}}
    <tr>
      <td style="${TAXC.cellBold}">{{name}}</td>
      <td style="${TAXC.cellNum}">{{fixed2 ytd}}</td>
      <td style="${TAXC.cellNum}">{{fixed2 taxable}}</td>
    </tr>
    {{/each}}
  </table>
  {{/if}}

${barWithTotal('B. PREVIOUS EMPLOYER INCOME', '{{fixed2 tax.previousEmployerIncome}}', TAXC.barLeft, TAXC.barRight)}
${barWithTotal('C. OTHER INCOME/ LOSS', '{{fixed2 tax.otherIncome}}', TAXC.barLeft, TAXC.barRight)}
${barWithTotal('D. GROSS TOTAL INCOME (A+B+C)', '{{fixed2 tax.grossTotalIncome}}', TAXC.barLeft, TAXC.barRight)}
${barWithTotal('E. STANDARD DEDUCTION', '{{fixed2 tax.standardDeduction}}', TAXC.barLeft, TAXC.barRight)}
${barWithTotal('F. DEDUCTION UNDER SECTION 80 C', '{{fixed2 tax.deduction80C}}', TAXC.barLeft, TAXC.barRight)}
${barWithTotal('G. DEDUCTION UNDER CHAPTER SECTION VIA', '{{fixed2 tax.chapterVIA}}', TAXC.barLeft, TAXC.barRight)}

  {{#if show_tax_computation}}
  <table style="${T.table}margin-top:10px;"><tr><td colspan="2" style="${TAXC.barLeft}">NET TAX</td></tr>
    <tr><td style="${TAXC.cellBold}">Net Taxable Income (D-E-F-G)</td><td style="${TAXC.cellNum}">{{fixed2 tax.netTax.netTaxableIncome}}</td></tr>
    <tr><td style="${TAXC.cellBold}">Tax on Total Income</td><td style="${TAXC.cellNum}">{{fixed2 tax.netTax.taxOnTotalIncome}}</td></tr>
    <tr><td style="${TAXC.cellBold}">Professional Tax</td><td style="${TAXC.cellNum}">{{fixed2 tax.netTax.professionalTax}}</td></tr>
    <tr><td style="${TAXC.cellBold}">Sur Charge</td><td style="${TAXC.cellNum}">{{fixed2 tax.netTax.surcharge}}</td></tr>
    <tr><td style="${TAXC.cellBold}">Marginal Relief</td><td style="${TAXC.cellNum}">{{fixed2 tax.netTax.marginalRelief}}</td></tr>
    <tr><td style="${TAXC.cellBold}">Ecess</td><td style="${TAXC.cellNum}">{{fixed2 tax.netTax.cess}}</td></tr>
    <tr><td style="${TAXC.cellBold}">Tax</td><td style="${TAXC.cellNum}">{{fixed2 tax.netTax.tax}}</td></tr>
    <tr><td style="${TAXC.cellBold}">Rebate under Section 87 A</td><td style="${TAXC.cellNum}">{{fixed2 tax.netTax.rebate87A}}</td></tr>
    <tr><td style="${TAXC.cellBold}">Additional Tax</td><td style="${TAXC.cellNum}">{{fixed2 tax.netTax.additionalTax}}</td></tr>
    <tr><td style="${TAXC.tot}">Net Tax (K-L)</td><td style="${TAXC.totNum}">{{fixed2 tax.netTax.netTax}}</td></tr>
    <tr><td style="${TAXC.cellBold}">TDS till Month</td><td style="${TAXC.cellNum}">{{fixed2 tax.netTax.tdsTillMonth}}</td></tr>
    <tr><td style="${TAXC.cellBold}">Tax deducted from previous employer</td><td style="${TAXC.cellNum}">{{fixed2 tax.netTax.prevEmployerTDS}}</td></tr>
    <tr><td style="${TAXC.tot}">TDS to be deducted (M-N-O)</td><td style="${TAXC.totNum}">{{fixed2 tax.netTax.tdsToBeDeducted}}</td></tr>
  </table>

  <table style="${T.table}margin-top:10px;table-layout:fixed;">
    <tr><td colspan="4" style="${TAXC.barLeft}">MONTH WISE TDS</td></tr>
    <tr>
      <td style="${TAXC.headNum}text-align:center;">{{monthName tax.monthWiseTDS.[0].month}}</td>
      <td style="${TAXC.headNum}text-align:center;">{{monthName tax.monthWiseTDS.[1].month}}</td>
      <td style="${TAXC.headNum}text-align:center;">{{monthName tax.monthWiseTDS.[2].month}}</td>
      <td style="${TAXC.headNum}text-align:center;">{{monthName tax.monthWiseTDS.[3].month}}</td>
    </tr>
    <tr>
      <td style="${TAXC.cellNum}text-align:center;">{{fixed2 tax.monthWiseTDS.[0].tds}}</td>
      <td style="${TAXC.cellNum}text-align:center;">{{fixed2 tax.monthWiseTDS.[1].tds}}</td>
      <td style="${TAXC.cellNum}text-align:center;">{{fixed2 tax.monthWiseTDS.[2].tds}}</td>
      <td style="${TAXC.cellNum}text-align:center;">{{fixed2 tax.monthWiseTDS.[3].tds}}</td>
    </tr>
    <tr>
      <td style="${TAXC.headNum}text-align:center;">{{monthName tax.monthWiseTDS.[4].month}}</td>
      <td style="${TAXC.headNum}text-align:center;">{{monthName tax.monthWiseTDS.[5].month}}</td>
      <td style="${TAXC.headNum}text-align:center;">{{monthName tax.monthWiseTDS.[6].month}}</td>
      <td style="${TAXC.headNum}text-align:center;">{{monthName tax.monthWiseTDS.[7].month}}</td>
    </tr>
    <tr>
      <td style="${TAXC.cellNum}text-align:center;">{{fixed2 tax.monthWiseTDS.[4].tds}}</td>
      <td style="${TAXC.cellNum}text-align:center;">{{fixed2 tax.monthWiseTDS.[5].tds}}</td>
      <td style="${TAXC.cellNum}text-align:center;">{{fixed2 tax.monthWiseTDS.[6].tds}}</td>
      <td style="${TAXC.cellNum}text-align:center;">{{fixed2 tax.monthWiseTDS.[7].tds}}</td>
    </tr>
    <tr>
      <td style="${TAXC.headNum}text-align:center;">{{monthName tax.monthWiseTDS.[8].month}}</td>
      <td style="${TAXC.headNum}text-align:center;">{{monthName tax.monthWiseTDS.[9].month}}</td>
      <td style="${TAXC.headNum}text-align:center;">{{monthName tax.monthWiseTDS.[10].month}}</td>
      <td style="${TAXC.headNum}text-align:center;">{{monthName tax.monthWiseTDS.[11].month}}</td>
    </tr>
    <tr>
      <td style="${TAXC.cellNum}text-align:center;">{{fixed2 tax.monthWiseTDS.[8].tds}}</td>
      <td style="${TAXC.cellNum}text-align:center;">{{fixed2 tax.monthWiseTDS.[9].tds}}</td>
      <td style="${TAXC.cellNum}text-align:center;">{{fixed2 tax.monthWiseTDS.[10].tds}}</td>
      <td style="${TAXC.cellNum}text-align:center;">{{fixed2 tax.monthWiseTDS.[11].tds}}</td>
    </tr>
  </table>

  <table style="${T.table}margin-top:10px;">
    <tr><td colspan="2" style="${TAXC.barLeft}">HRA EXEMPTION</td></tr>
    <tr><td style="${TAXC.head}"></td><td style="${TAXC.headNum}">Total</td></tr>
    <tr><td style="${TAXC.cellBold}">Actual Rent Paid</td><td style="${TAXC.cellNum}">{{fixed2 tax.hra.actualRentPaid}}</td></tr>
    <tr><td style="${TAXC.cellBold}">X. HRA</td><td style="${TAXC.cellNum}">{{fixed2 tax.hra.hraReceived}}</td></tr>
    <tr><td style="${TAXC.cellBold}">Y. 50% of Basic</td><td style="${TAXC.cellNum}">{{fixed2 tax.hra.fiftyOrForty}}</td></tr>
    <tr><td style="${TAXC.cellBold}">Z. Actual rent paid- 10% of Basic</td><td style="${TAXC.cellNum}">{{fixed2 tax.hra.rentMinus10}}</td></tr>
    <tr><td style="${TAXC.tot}">Min of X, Y &amp; Z</td><td style="${TAXC.totNum}">{{fixed2 tax.hra.exemption}}</td></tr>
  </table>
  {{/if}}
${CLOSING}
</div>`

// ═══════════════════════════════════════════════════════════════════════════════
// 7. PAYSLIP — "Default Layout (Editable)": a faithful port of the built-in React
//    "Default Layout" view so an org that already relies on that exact look can
//    keep it, while gaining the ability to edit it — most importantly, renaming the
//    "Total Salary" footer label via {{total_salary_label}} (Payslip Settings →
//    Footer Note & Labels), which the hardcoded React view cannot do at all.
//    CODE/NAME/DOJ/BANK/DEPT/DESIGNATION | PAN/EPF/UAN/ESI/PAID-MONTH-LOP DAYS info grid,
//    EARNINGS (Description/Actual/Earned — Earned is attendance-prorated) + DEDUCTIONS
//    side by side, then TOTAL EARNINGS - TOTAL DEDUCTIONS / reimbursement / arrears /
//    {{total_salary_label}}. NOTE: intentionally does NOT port the legacy view's
//    §206AA / mid-year-reconciliation / perquisite notices or the TDS computation
//    breakdown panel — those aren't modelled as Template Library variables and no
//    other seeded template carries them either.
//
//    STRUCTURE — this is ONE table, not four. The built-in view draws a single outlined
//    box whose top half is the two info panes and whose bottom half is the earnings and
//    deductions halves, separated by ONE full-height vertical rule; rows are divided by
//    hairlines, never boxed. Splitting it into separate per-side tables (as the first port
//    did) produces a bordered spreadsheet that reads nothing like the original, so keep
//    the single-table + colgroup skeleton if you edit this.
//    Amounts print via {{amount2}} (plain, 2dp — "13,198.67"), NOT {{formatCurrency}}:
//    the built-in view uses Intl decimal formatting with no ₹ and no rounding.
//    Body rows come pre-zipped and padded from {{slip_rows}} — Handlebars can neither pair
//    earnings[i] with deductions[i] nor pad to a fixed 10-row height on its own.
// ═══════════════════════════════════════════════════════════════════════════════
const PAYSLIP_DEFAULT_HTML = `<div style="font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:12px;color:#000;background:#fff;">
  <table style="margin:0 auto 12px auto;border-collapse:collapse;">
    <tr>
      {{#if company_logo}}<td style="padding-right:16px;vertical-align:middle;"><img src="{{company_logo}}" alt="" style="max-height:64px;max-width:180px;object-fit:contain;display:block;" /></td>{{/if}}
      <td style="vertical-align:middle;text-align:center;">
        <div style="font-size:20px;font-weight:bold;text-transform:uppercase;letter-spacing:.6px;margin-bottom:4px;">{{company_name}}</div>
        {{#if company_address}}<div style="font-size:14px;font-weight:bold;text-transform:uppercase;padding:0 48px;">{{company_address}}</div>{{/if}}
      </td>
    </tr>
  </table>

  <div style="font-size:18px;text-transform:uppercase;padding-left:4px;margin-bottom:8px;">PAYSLIP FOR THE MONTH OF {{pay_month}} {{pay_year}}</div>

  <table style="width:100%;border-collapse:collapse;border:1px solid #9ca3af;table-layout:fixed;">
    <colgroup>
      <col style="width:20%;" /><col style="width:15%;" /><col style="width:15%;" /><col style="width:35%;" /><col style="width:15%;" />
    </colgroup>
    <tr>
      <td colspan="3" style="${DEF.infoL}">
        <table style="border-collapse:collapse;">
          <tr><td style="${DEF.infoLbl}">CODE</td><td style="${DEF.infoVal}">: {{employee_code}}</td></tr>
          <tr><td style="${DEF.infoLbl}">NAME</td><td style="${DEF.infoVal}">: {{employee_name}}</td></tr>
          <tr><td style="${DEF.infoLbl}">DATE OF JOINING</td><td style="${DEF.infoVal}">: {{formatDate joining_date format="medium"}}</td></tr>
          {{#if show_bank_account}}
          <tr><td style="${DEF.infoLbl}">BANK</td><td style="${DEF.infoVal}">: {{bank_name}}</td></tr>
          <tr><td style="${DEF.infoLbl}">BANK A/C. NO.</td><td style="${DEF.infoVal}">: {{bank_account_number}}</td></tr>
          {{/if}}
          <tr><td style="${DEF.infoLbl}">DEPARTMENT</td><td style="${DEF.infoVal}">: {{department}}</td></tr>
          <tr><td style="${DEF.infoLbl}">DESIGNATION</td><td style="${DEF.infoVal}">: {{designation}}</td></tr>
        </table>
      </td>
      <td colspan="2" style="${DEF.infoR}">
        <table style="border-collapse:collapse;">
          <tr><td style="${DEF.infoLbl}">PAN</td><td style="${DEF.infoVal}">: {{pan_number}}</td></tr>
          {{#if show_pf_number}}<tr><td style="${DEF.infoLbl}">EPF NO.</td><td style="${DEF.infoVal}">: {{epf_number}}</td></tr>{{/if}}
          {{#if show_uan}}<tr><td style="${DEF.infoLbl}">UAN</td><td style="${DEF.infoVal}">: {{uan_number}}</td></tr>{{/if}}
          {{#if show_esi_number}}<tr><td style="${DEF.infoLbl}">ESI NO</td><td style="${DEF.infoVal}">: {{esi_number}}</td></tr>{{/if}}
          <tr><td style="${DEF.infoLbl}">PAID DAYS</td><td style="${DEF.infoVal}">: {{pay_days}}</td></tr>
          <tr><td style="${DEF.infoLbl}">MONTH DAYS</td><td style="${DEF.infoVal}">: {{days_in_month}}</td></tr>
          {{#if lop_days}}<tr><td style="${DEF.infoLbl}color:#b91c1c;">LOP DAYS</td><td style="${DEF.infoVal}color:#b91c1c;">: {{lop_days}}</td></tr>{{/if}}
        </table>
      </td>
    </tr>

    <tr>
      <td colspan="3" style="${DEF.barDiv}">E A R N I N G S</td>
      <td colspan="2" style="${DEF.bar}">D E D U C T I O N S</td>
    </tr>

    <tr>
      <td style="${DEF.head}">DESCRIPTION</td>
      <td style="${DEF.headNum}">ACTUAL</td>
      <td style="${DEF.headDiv}">EARNED</td>
      <td style="${DEF.headDedu}">DESCRIPTION</td>
      <td style="${DEF.headNum}">DEDUCTION</td>
    </tr>

    {{#each slip_rows}}
    <tr>
      <td style="${DEF.cell}">{{earning_label}}</td>
      <td style="${DEF.cellNum}">{{earning_actual}}</td>
      <td style="${DEF.cellDiv}">{{earning_earned}}</td>
      <td style="${DEF.cellDedu}">{{deduction_label}}</td>
      <td style="${DEF.cellNum}">{{deduction_amount}}</td>
    </tr>
    {{/each}}

    <tr>
      <td style="${DEF.tot}">TOTAL EARNINGS</td>
      <td style="${DEF.totNum}">{{amount2 earnings_totals.actual_raw}}</td>
      <td style="${DEF.totDiv}">{{amount2 earnings_totals.earned_raw}}</td>
      <td style="${DEF.totDedu}">TOTAL DEDUCTIONS</td>
      <td style="${DEF.totNum}">{{amount2 total_deductions_raw}}</td>
    </tr>
  </table>

  <table style="width:100%;border-collapse:collapse;border-left:1px solid #9ca3af;border-right:1px solid #9ca3af;border-bottom:1px solid #9ca3af;">
    <tr>
      <td style="${DEF.row}">TOTAL EARNINGS - TOTAL DEDUCTIONS</td>
      <td style="${DEF.row}text-align:right;">{{amount2 net_pay_raw}}</td>
    </tr>
    {{#each reimbursements}}
    <tr>
      <td style="${DEF.row}">REIMBURSEMENT – {{label}}{{#if is_taxable}} <span style="color:#f97316;">(TAXABLE)</span>{{/if}}</td>
      <td style="${DEF.row}text-align:right;">{{amount2 raw}}</td>
    </tr>
    {{/each}}
    {{#unless reimbursements}}{{#if has_reimbursement}}
    <tr>
      <td style="${DEF.row}">REIMBURSEMENT</td>
      <td style="${DEF.row}text-align:right;">{{amount2 reimbursement_amount_raw}}</td>
    </tr>
    {{/if}}{{/unless}}
    {{#if has_arrear}}
    <tr>
      <td style="${DEF.row}">ARREARS</td>
      <td style="${DEF.row}text-align:right;">{{amount2 arrear_amount_raw}}</td>
    </tr>
    {{/if}}
    <tr>
      <td style="${DEF.rowLast}">{{total_salary_label}}</td>
      <td style="${DEF.rowLastNum}">{{amount2 total_salary_raw}}</td>
    </tr>
  </table>

  <div style="border-bottom:1px solid #9ca3af;padding:0 4px 4px 4px;margin-top:4px;font-size:14px;font-weight:bold;">{{net_pay_words}}</div>

  {{#if signatory_name}}
  <table style="width:100%;margin-top:40px;border-collapse:collapse;">
    <tr>
      <td style="width:60%;vertical-align:bottom;font-size:11px;font-style:italic;color:#6b7280;">{{#if system_generated_note}}{{system_generated_note_text}}{{/if}}</td>
      <td style="vertical-align:bottom;text-align:center;font-size:12px;">
        <div style="font-weight:600;margin-bottom:4px;">For {{company_name}}</div>
        {{#if signatory_signature}}<div><img src="{{signatory_signature}}" alt="" style="max-height:48px;object-fit:contain;display:inline-block;margin-bottom:4px;" /></div>{{/if}}
        <div style="font-weight:bold;border-top:1px solid #9ca3af;padding-top:4px;min-width:160px;">{{signatory_name}}</div>
        {{#if signatory_designation}}<div style="color:#4b5563;">{{signatory_designation}}</div>{{/if}}
      </td>
    </tr>
  </table>
  {{else}}
  {{#if system_generated_note}}
  <div style="margin-top:32px;text-align:center;font-size:12px;font-style:italic;font-weight:600;">{{system_generated_note_text}}</div>
  {{/if}}
  {{/if}}
</div>`

export const SYSTEM_TEMPLATES = [
    {
        name: "Payslip — Statement (Logo Letterhead)",
        category: "Salary Slip",
        description: "Statement-style payslip with company logo letterhead, employee/statutory grid, Rate/Monthly/Arrear/Total earnings, deductions, net pay in words and leave balance. Blocks respect Payslip Settings.",
        tags: ["payslip", "statement", "logo", "leave-balance", "india"],
        content: PAYSLIP_HTML,
        outputFormats: ["pdf", "html"],
        status: "published",
    },
    {
        name: "Tax Slip — Monthly Statement",
        category: "Tax Slip",
        description: "Monthly tax slip: per-component YTD/projected/exempt/taxable, A–G income blocks, net-tax worksheet, month-wise TDS (Apr–Mar) and HRA exemption. Blocks respect Payslip Settings.",
        tags: ["tax-slip", "tds", "hra", "statement", "india"],
        content: TAXSLIP_HTML,
        outputFormats: ["pdf", "html"],
        status: "published",
    },
    {
        name: "Payslip — IT Services Detailed",
        category: "Salary Slip",
        description: "Detailed statement-style payslip in the IT/services-company idiom: blue accent letterhead bar, attendance strip (days in month / present / pay days), simple component-amount earnings & deductions, and a highlighted net-pay band. Blocks respect Payslip Settings.",
        tags: ["payslip", "statement", "it-services", "attendance", "india"],
        content: PAYSLIP_IT_HTML,
        outputFormats: ["pdf", "html"],
        status: "published",
    },
    {
        name: "Payslip — Global MNC Compact",
        category: "Salary Slip",
        description: "Minimalist single-page payslip in the global-MNC/consulting idiom: light bottom-border rows instead of a full grid, a large net-pay callout, simple earnings/deductions lists and a compact leave-balance line. Blocks respect Payslip Settings.",
        tags: ["payslip", "compact", "mnc", "minimal", "india"],
        content: PAYSLIP_MNC_HTML,
        outputFormats: ["pdf", "html"],
        status: "published",
    },
    {
        name: "Payslip — Manufacturing (Attendance-Heavy)",
        category: "Salary Slip",
        description: "Attendance-first wage-slip layout for shop-floor/manufacturing workforces: prominent days-in-month/working/present/pay-days summary up front, thick-bordered monospace earnings & deductions grid, and detailed leave balance. Blocks respect Payslip Settings.",
        tags: ["payslip", "attendance", "manufacturing", "wages", "india"],
        content: PAYSLIP_MFG_HTML,
        outputFormats: ["pdf", "html"],
        status: "published",
    },
    {
        name: "Tax Slip — Compact HRA & TDS Summary",
        category: "Tax Slip",
        description: "Condensed single-page tax slip: summarised income-head table (YTD/Taxable only), A–G blocks, net-tax worksheet, a 4x3 month-wise TDS grid and HRA exemption. Blocks respect Payslip Settings.",
        tags: ["tax-slip", "tds", "hra", "compact", "india"],
        content: TAXSLIP_COMPACT_HTML,
        outputFormats: ["pdf", "html"],
        status: "published",
    },
    {
        name: "Payslip — Default Layout (Editable)",
        category: "Salary Slip",
        description: "Editable port of the built-in 'Default Layout' React view: CODE/NAME/DOJ/BANK/DEPT/DESIGNATION | PAN/EPF/UAN/ESI/PAID-MONTH-LOP-days info grid, Description/Actual/Earned earnings (Earned is attendance-prorated) + Deductions, and TOTAL EARNINGS - TOTAL DEDUCTIONS / reimbursement / arrears / a renameable 'Total Salary' footer label (Payslip Settings → Footer Note & Labels). Blocks respect Payslip Settings.",
        tags: ["payslip", "default", "statement", "attendance", "india"],
        content: PAYSLIP_DEFAULT_HTML,
        outputFormats: ["pdf", "html"],
        status: "published",
    },
]
