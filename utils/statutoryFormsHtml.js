/**
 * statutoryFormsHtml.js
 *
 * Server-side HTML renderers for statutory paper forms, reproduced as faithful facsimiles of the
 * OFFICIAL prescribed government layouts (title + statutory citation + header block + exact column
 * order + declaration/signature block). The frontend rasterises each to PDF via `lib/htmlToPdf.js`
 * (same pipeline as Form 16 Part B).
 *
 * Forms covered (with their real statutory basis):
 *   PF Form 5   — Return of employees qualifying for membership (EPFS 1952 Para 36(2)(a); EPS 1995 Para 20(4))
 *   PF Form 10  — Return of members leaving service (EPFS 1952 Para 36(2)(a) & (b))
 *   PF Form 12A — Statement of contribution (EPFS 1952 Para 38(2))
 *   PF Form 3A  — Member's annual contribution card (EPFS Paras 35 & 42; EPS Para 19)
 *   PF Form 6A  — Annual consolidated statement of contributions (EPFS Para 43; EPS Para 20(4))
 *   ESI Form 5  — Return of Contributions, half-yearly (ESI (Gen.) Regulations 1950, Reg. 26)
 *   PT / LWF    — state payment challans
 *
 * ⚠️ Layouts follow the official prescribed structure; verify against the current govt form before
 * official submission (most of these are now filed online — ECR / ESIC RC / state portals).
 */

const esc = (s) => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const n0 = (v) => (v == null || v === '' ) ? '' : Math.round(Number(v) || 0).toLocaleString('en-IN');
const money = (n) => `${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmtDate = (d) => d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: '2-digit', year: 'numeric' }) : '';

// Indian-format amount in words (rupees + paise), e.g. "Rupees One Lakh Twenty Three Thousand only".
const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten',
    'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
const twoDigits = (n) => n < 20 ? ONES[n] : (TENS[Math.floor(n / 10)] + (n % 10 ? ' ' + ONES[n % 10] : ''));
const threeDigits = (n) => (n >= 100 ? ONES[Math.floor(n / 100)] + ' Hundred' + (n % 100 ? ' ' + twoDigits(n % 100) : '') : twoDigits(n));
function amountInWords(amount) {
    const abs = Math.abs(Number(amount) || 0);
    let n = Math.floor(abs);
    let paise = Math.round((abs - n) * 100);
    if (paise === 100) { n += 1; paise = 0; } // carry rounding into rupees (avoids "undefined Paise")
    if (n === 0 && !paise) return 'Rupees Zero only';
    const parts = [];
    const crore = Math.floor(n / 10000000); n %= 10000000;
    const lakh = Math.floor(n / 100000); n %= 100000;
    const thousand = Math.floor(n / 1000); n %= 1000;
    if (crore) parts.push(threeDigits(crore) + ' Crore');
    if (lakh) parts.push(threeDigits(lakh) + ' Lakh');
    if (thousand) parts.push(threeDigits(thousand) + ' Thousand');
    if (n) parts.push(threeDigits(n));
    let words = 'Rupees ' + (parts.join(' ') || 'Zero');
    if (paise) words += ' and ' + twoDigits(paise) + ' Paise';
    return words + ' only';
}

const CSS = `
  *{box-sizing:border-box}
  body{font-family:'Times New Roman',Georgia,serif;font-size:11.5px;margin:0;color:#000;line-height:1.35}
  @page{size:A4;margin:10mm}
  @media print{body{margin:0}.page{box-shadow:none;border:none}}
  .page{max-width:960px;margin:auto;padding:18px;border:1px solid #000}
  .scheme{text-align:center;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.3px;margin-bottom:2px}
  .formno{text-align:center;font-size:16px;font-weight:800;border:2px solid #000;display:inline-block;padding:1px 14px;margin:4px auto}
  .formno-wrap{text-align:center}
  .citation{text-align:center;font-size:10px;font-style:italic;margin:4px 0 2px}
  .formtitle{text-align:center;font-size:12.5px;font-weight:700;margin:6px 0}
  .subtitle{text-align:center;font-size:11px;margin:2px 0 8px}
  .hdr{border:1px solid #000;margin:8px 0;padding:0}
  .hdr .r{display:flex;border-bottom:1px solid #000}
  .hdr .r:last-child{border-bottom:none}
  .hdr .c{flex:1;padding:4px 8px;border-right:1px solid #000;font-size:10.5px}
  .hdr .c:last-child{border-right:none}
  .hdr .k{font-size:8.5px;text-transform:uppercase;color:#333;letter-spacing:.3px;font-family:Arial,sans-serif}
  .hdr .v{font-weight:700;font-size:11px;min-height:14px}
  table{width:100%;border-collapse:collapse;font-size:10px;margin-top:6px}
  th,td{border:1px solid #000;padding:3px 5px;vertical-align:top}
  th{background:#f0f0f0;font-family:Arial,sans-serif;font-size:8.8px;font-weight:700;text-align:center;letter-spacing:.2px}
  td.num,th.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
  td.c,th.c{text-align:center}
  tr.tot td{font-weight:700;background:#f6f6f6}
  .scrollwrap{overflow-x:auto}
  .decl{font-size:9.5px;margin-top:10px;border:1px solid #000;padding:6px 8px;background:#fafafa}
  .decl b{font-weight:700}
  .sign{display:flex;justify-content:space-between;align-items:flex-end;margin-top:26px;font-size:10.5px}
  .sign .box{text-align:center;min-width:200px}
  .sign .line{border-top:1px solid #000;padding-top:3px;margin-top:26px}
  .empty{text-align:center;color:#555;padding:20px;font-style:italic;border:1px solid #000;margin-top:6px}
  .notice{font-size:8px;color:#888;margin-top:10px;font-family:Arial,sans-serif;text-align:center}
`;

// Header cell grid (label/value pairs). rows = array of arrays of {k,v}.
const hdrGrid = (rows) => `<div class="hdr">${rows.map(r =>
    `<div class="r">${r.map(c => `<div class="c"><div class="k">${esc(c.k)}</div><div class="v">${esc(c.v ?? '')}</div></div>`).join('')}</div>`
).join('')}</div>`;

const signBlock = (sig, dateLabel = 'Date') => {
    const s = sig || {};
    return `<div class="sign">
        <div class="box"><div class="line">${dateLabel}${s.place ? ` &nbsp; Place: ${esc(s.place)}` : ''}</div></div>
        <div class="box"><div class="line">Signature of the Employer / Authorised Officer${s.name ? `<br>${esc(s.name)}` : ''}${s.designation ? ` — ${esc(s.designation)}` : ''}<br><span style="font-size:9px">(with stamp / seal of the Establishment)</span></div></div>
    </div>`;
};

/**
 * Shell wrapper. `scheme` = the Act/Scheme lines; `formNo`; `citation`; `formTitle`; `subtitle`;
 * `headerHtml` (from hdrGrid); `bodyHtml`; `footerHtml` (declaration + sign).
 */
function shell({ scheme, formNo, citation, formTitle, subtitle, headerHtml = '', bodyHtml = '', footerHtml = '' }) {
    return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<title>${esc(formNo)} — ${esc(formTitle)}</title><style>${CSS}</style></head>
<body><div class="page">
  <div class="scheme">${esc(scheme)}</div>
  <div class="formno-wrap"><span class="formno">${esc(formNo)}</span></div>
  ${citation ? `<div class="citation">${esc(citation)}</div>` : ''}
  <div class="formtitle">${esc(formTitle)}</div>
  ${subtitle ? `<div class="subtitle">${subtitle}</div>` : ''}
  ${headerHtml}
  ${bodyHtml}
  ${footerHtml}
  <div class="notice">Computer-generated facsimile via Digital BrandAI HRMS — layout follows the official prescribed form; verify before submission.</div>
</div></body></html>`;
}

const EPF_SCHEME = "Employees' Provident Fund Scheme, 1952";

// ── PF Form 5 — Return of employees qualifying for membership ─────────────────
export function renderForm5({ org, config, monthLabel, year, rows }) {
    const header = hdrGrid([
        [{ k: 'Name & Address of the Factory / Establishment', v: `${org?.name || ''}${org?.Address ? ', ' + org.Address : ''}` }],
        [{ k: 'Code No. of the Factory / Establishment', v: config?.pfEstablishmentCode }, { k: 'Month', v: `${monthLabel} ${year}` }],
    ]);
    const body = rows.length
        ? `<table>
        <tr><th>Sl. No.</th><th>Account No.</th><th>Name of Employee (in block capitals)</th><th>Father's / Husband's Name</th><th>Date of Birth</th><th>Sex</th><th>Date of joining the Fund</th><th>Total period of previous service</th><th>Remarks</th></tr>
        ${rows.map((r, i) => `<tr><td class="c">${i + 1}</td><td>${esc(r.accountNo)}</td><td>${esc((r.name || '').toUpperCase())}</td><td>${esc(r.father)}</td><td class="c">${esc(fmtDate(r.dob))}</td><td class="c">${esc(r.sex)}</td><td class="c">${esc(fmtDate(r.doj))}</td><td class="c">${esc(r.prevService || 'Nil')}</td><td></td></tr>`).join('')}
      </table>`
        : `<div class="empty">No employees qualified for membership during ${esc(monthLabel)} ${year}.</div>`;
    return shell({
        scheme: EPF_SCHEME, formNo: 'FORM 5',
        citation: "[Paragraph 36(2)(a) of the Employees' Provident Funds Scheme, 1952 and Para 20(4) of the Employees' Pension Scheme, 1995]",
        formTitle: "Return of Employees qualifying for membership to the Employees' Provident Fund, Employees' Pension Fund and Employees' Deposit Linked Insurance Fund for the first time",
        subtitle: `during the month of <b>${esc(monthLabel)} ${year}</b>`,
        headerHtml: header, bodyHtml: body,
        footerHtml: signBlock(config?.signatory),
    });
}

// ── PF Form 10 — Return of members leaving service ───────────────────────────
export function renderForm10({ org, config, monthLabel, year, rows }) {
    const header = hdrGrid([
        [{ k: 'Name & Address of the Factory / Establishment', v: `${org?.name || ''}${org?.Address ? ', ' + org.Address : ''}` }],
        [{ k: 'Code No.', v: config?.pfEstablishmentCode }, { k: 'Month', v: `${monthLabel} ${year}` }],
    ]);
    const body = rows.length
        ? `<table>
        <tr><th>Sl. No.</th><th>Account No.</th><th>Name of Member (in block letters)</th><th>Father's / Husband's Name</th><th>Date of leaving service</th><th>Reasons for leaving service</th><th>Remarks</th></tr>
        ${rows.map((r, i) => `<tr><td class="c">${i + 1}</td><td>${esc(r.accountNo)}</td><td>${esc((r.name || '').toUpperCase())}</td><td>${esc(r.father)}</td><td class="c">${esc(fmtDate(r.dol))}</td><td>${esc(r.reason)}</td><td></td></tr>`).join('')}
      </table>`
        : `<div class="empty">No members left service during ${esc(monthLabel)} ${year}.</div>`;
    const footer = `<div class="decl">Certified that in respect of members shown above who left service on account of retrenchment / dismissal, the requirements of the applicable statute (Industrial Disputes Act, 1947 where applicable) have been complied with.</div>${signBlock(config?.signatory)}`;
    return shell({
        scheme: EPF_SCHEME, formNo: 'FORM 10',
        citation: "[Paragraph 36(2)(a) & (b) of the Employees' Provident Funds Scheme, 1952]",
        formTitle: 'Return of Members leaving service',
        subtitle: `during the month of <b>${esc(monthLabel)} ${year}</b>`,
        headerHtml: header, bodyHtml: body, footerHtml: footer,
    });
}

// ── PF Form 12A (Revised) — Statement of Contribution ────────────────────────
export function renderForm12A({ org, config, monthLabel, year, summary }) {
    const s = summary;
    const header = hdrGrid([
        [{ k: 'Name & Address of the Establishment', v: `${org?.name || ''}${org?.Address ? ', ' + org.Address : ''}` }],
        [{ k: 'Code No. of the Establishment', v: config?.pfEstablishmentCode },
         { k: 'Total No. of Subscribers', v: s.memberCount },
         { k: 'Currency Period', v: `01-Apr-${year} to 31-Mar-${year + 1}` }],
    ]);
    const body = `
    <table>
      <tr><th rowspan="2">Account</th><th rowspan="2">Wages on which contributions recovered (Rs.)</th><th>Worker's Share (Rs.)</th><th>Employer's Share (Rs.)</th><th rowspan="2">Total Remitted (Rs.)</th></tr>
      <tr><th>Amount</th><th>Amount</th></tr>
      <tr><td>A/c No. 1 — EPF</td><td class="num">${money(s.totalWages)}</td><td class="num">${money(s.eeEPF)}</td><td class="num">${money(s.erEPF)}</td><td class="num">${money(s.eeEPF + s.erEPF)}</td></tr>
      <tr><td>A/c No. 10 — Pension Fund (EPS)</td><td class="num">${money(Math.min(s.totalWages, s.epsWages ?? s.totalWages))}</td><td class="num">—</td><td class="num">${money(s.eps)}</td><td class="num">${money(s.eps)}</td></tr>
      <tr><td>A/c No. 2 — Administration Charges</td><td class="num">${money(s.totalWages)}</td><td class="num">—</td><td class="num">${money(s.admin)}</td><td class="num">${money(s.admin)}</td></tr>
      <tr><td>A/c No. 21 — EDLI</td><td class="num">${money(s.totalWages)}</td><td class="num">—</td><td class="num">${money(s.edli)}</td><td class="num">${money(s.edli)}</td></tr>
      <tr><td>A/c No. 22 — EDLI Administration</td><td class="num">${money(s.totalWages)}</td><td class="num">—</td><td class="num">${money(0)}</td><td class="num">${money(0)}</td></tr>
      <tr class="tot"><td>Total</td><td class="num">${money(s.totalWages)}</td><td class="num">${money(s.eeEPF)}</td><td class="num">${money(s.erEPF + s.eps + s.admin + s.edli)}</td><td class="num">${money(s.grandTotal)}</td></tr>
    </table>
    <table style="margin-top:8px">
      <tr><th colspan="4">Subscriber Reconciliation</th></tr>
      <tr><td>No. of subscribers as per last month</td><td class="num">${n0(s.prevCount ?? '')}</td><td>Add: New subscribers (Form 5)</td><td class="num">${n0(s.joiners)}</td></tr>
      <tr><td>Less: Subscribers left service (Form 10)</td><td class="num">${n0(s.leavers)}</td><td class="tot">Total subscribers this month</td><td class="num tot">${n0(s.memberCount)}</td></tr>
    </table>`;
    return shell({
        scheme: EPF_SCHEME, formNo: 'FORM 12-A (Revised)',
        citation: "[Paragraph 38(2) of the Employees' Provident Funds Scheme, 1952]",
        formTitle: 'Statement of Contribution',
        subtitle: `for the month of <b>${esc(monthLabel)} ${year}</b>`,
        headerHtml: header, bodyHtml: body,
        footerHtml: signBlock(config?.signatory),
    });
}

// ── PF Form 3A — Member's Annual Contribution Card ───────────────────────────
export function renderForm3A({ org, config, fyLabel, member }) {
    const ORDER = [4, 5, 6, 7, 8, 9, 10, 11, 12, 1, 2, 3];
    const LBL = { 4: 'April', 5: 'May', 6: 'June', 7: 'July', 8: 'August', 9: 'September', 10: 'October', 11: 'November', 12: 'December', 1: 'January', 2: 'February', 3: 'March' };
    const header = hdrGrid([
        [{ k: 'Account No.', v: member.pfNumber }, { k: 'Name / Surname (in block capitals)', v: (member.name || '').toUpperCase() }],
        [{ k: "Father's / Husband's Name", v: member.father }, { k: 'Name & Address of the Establishment', v: org?.name }],
        [{ k: 'Statutory rate of contribution', v: `${config?.pfEmployeePercent ?? 12}%` }, { k: 'Currency Period', v: `01-Apr-${fyLabel.slice(0, 4)} to 31-Mar-20${fyLabel.slice(-2)}` }],
    ]);
    const rows = ORDER.map(m => {
        const d = member.months[m] || {};
        return `<tr><td>${LBL[m]}</td><td class="num">${n0(d.wages)}</td><td class="num">${n0(d.ee)}</td><td class="num">${n0(d.erEPF)}</td><td class="num">${n0(d.eps)}</td><td class="num">${d.refund ? n0(d.refund) : ''}</td><td class="c">${d.ncp ? d.ncp : ''}</td><td></td></tr>`;
    }).join('');
    const t = member.totals;
    const body = `<table>
      <tr><th rowspan="2">Month</th><th rowspan="2">Amount of Wages (Rs.)</th><th rowspan="2">Worker's Share E.P.F. (Rs.)</th><th colspan="2">Employer's Share (Rs.)</th><th rowspan="2">Refund of Advance (Rs.)</th><th rowspan="2">No. of days of non-contributing service</th><th rowspan="2">Remarks</th></tr>
      <tr><th>E.P.F. (A/c 1)</th><th>Pension (A/c 10)</th></tr>
      ${rows}
      <tr class="tot"><td>Total</td><td class="num">${n0(t.wages)}</td><td class="num">${n0(t.ee)}</td><td class="num">${n0(t.erEPF)}</td><td class="num">${n0(t.eps)}</td><td></td><td></td><td></td></tr>
    </table>`;
    const footer = `<div class="decl">Certified that the total amount of contributions (both shares) indicated in this card, i.e. <b>Rs. ${money(t.ee)}</b> (worker's share) and <b>Rs. ${money(t.erEPF + t.eps)}</b> (employer's share), has already been remitted in full in EPF A/c No. 1 and Pension A/c No. 10. Any difference is solely due to rounding off of contributions to the nearest rupee under the rules.</div>${signBlock(config?.signatory)}`;
    return shell({
        scheme: EPF_SCHEME, formNo: 'FORM 3-A (Revised)',
        citation: "[Paras 35 & 42 of the Employees' Provident Funds Scheme, 1952 and Para 19 of the Employees' Pension Scheme, 1995]",
        formTitle: "Contribution Card for Currency Period (For Unexempted Establishments only)",
        subtitle: `Financial Year <b>${esc(fyLabel)}</b>`,
        headerHtml: header, bodyHtml: body, footerHtml: footer,
    });
}

// ── PF Form 6A — Annual Consolidated Statement of Contributions ──────────────
export function renderForm6A({ org, config, fyLabel, members, totals, reconciliation }) {
    const header = hdrGrid([
        [{ k: 'Name & Address of the Establishment', v: `${org?.name || ''}${org?.Address ? ', ' + org.Address : ''}` }],
        [{ k: 'Code No. of the Establishment', v: config?.pfEstablishmentCode },
         { k: 'Statutory rate of contribution', v: `${config?.pfEmployeePercent ?? 12}%` },
         { k: 'Currency Period', v: `01-Apr-${fyLabel.slice(0, 4)} to 31-Mar-20${fyLabel.slice(-2)}` }],
    ]);
    const memberTable = members.length
        ? `<div class="scrollwrap"><table>
        <tr><th>Sl. No.</th><th>Account No.</th><th>Name of Member (block letters)</th><th>Wages, Retaining Allowance &amp; D.A. on which contributions paid (Rs.)</th><th>Worker's Contribution E.P.F. (Rs.)</th><th>Employer's Contribution E.P.F. (Rs.)</th><th>Pension Fund Contribution (Rs.)</th><th>Refund of Advance (Rs.)</th><th>Rate of higher voluntary contribution (if any)</th><th>Remarks</th></tr>
        ${members.map((m, i) => `<tr><td class="c">${i + 1}</td><td>${esc(m.pfNumber)}</td><td>${esc((m.name || '').toUpperCase())}</td><td class="num">${n0(m.wages)}</td><td class="num">${n0(m.ee)}</td><td class="num">${n0(m.erEPF)}</td><td class="num">${n0(m.eps)}</td><td></td><td></td><td></td></tr>`).join('')}
        <tr class="tot"><td colspan="3">Total (${members.length} members)</td><td class="num">${n0(totals.wages)}</td><td class="num">${n0(totals.ee)}</td><td class="num">${n0(totals.erEPF)}</td><td class="num">${n0(totals.eps)}</td><td></td><td></td><td></td></tr>
      </table></div>`
        : `<div class="empty">No PF members for FY ${esc(fyLabel)}.</div>`;

    // Reconciliation of Remittances grid (A/c heads by month).
    const MON = { 4: 'Apr', 5: 'May', 6: 'Jun', 7: 'Jul', 8: 'Aug', 9: 'Sep', 10: 'Oct', 11: 'Nov', 12: 'Dec', 1: 'Jan', 2: 'Feb', 3: 'Mar' };
    const ORDER = [4, 5, 6, 7, 8, 9, 10, 11, 12, 1, 2, 3];
    const rt = reconciliation.totals;
    const recon = `<div style="margin-top:12px;font-weight:700;font-size:11px">Reconciliation of Remittances</div>
      <div class="scrollwrap"><table>
        <tr><th>Month</th><th>A/c 1 — EPF (Rs.)</th><th>A/c 10 — Pension (Rs.)</th><th>A/c 21 — EDLI (Rs.)</th><th>A/c 2 — Admin (Rs.)</th><th>A/c 22 — EDLI Admin (Rs.)</th><th>Aggregate (Rs.)</th></tr>
        ${ORDER.map(m => { const d = reconciliation.months[m] || {}; return `<tr><td>${MON[m]}</td><td class="num">${n0(d.ac1)}</td><td class="num">${n0(d.ac10)}</td><td class="num">${n0(d.ac21)}</td><td class="num">${n0(d.ac2)}</td><td class="num">0</td><td class="num">${n0((d.ac1 || 0) + (d.ac10 || 0) + (d.ac21 || 0) + (d.ac2 || 0))}</td></tr>`; }).join('')}
        <tr class="tot"><td>Total</td><td class="num">${n0(rt.ac1)}</td><td class="num">${n0(rt.ac10)}</td><td class="num">${n0(rt.ac21)}</td><td class="num">${n0(rt.ac2)}</td><td class="num">0</td><td class="num">${n0(rt.ac1 + rt.ac10 + rt.ac21 + rt.ac2)}</td></tr>
      </table></div>`;

    const footer = `<div class="decl">Certified that Form 3A, duly completed, of all the members listed in this statement are enclosed. The statement includes the names of all members who were in service at any time during the currency period, including those who left service.</div>${signBlock(config?.signatory)}`;
    return shell({
        scheme: "The Employees' Provident Fund Scheme, 1952 · The Employees' Pension Scheme, 1995",
        formNo: 'FORM 6A',
        citation: "[Paragraph 43 of the E.P.F. Scheme, 1952 and Paragraph 20(4) of the E.P.S., 1995] — For Unexempted Establishments only",
        formTitle: 'Annual Statement of Contribution',
        subtitle: `Currency Period <b>${esc(fyLabel)}</b>`,
        headerHtml: header, bodyHtml: memberTable + recon, footerHtml: footer,
    });
}

// ── ESI Form 5 — Return of Contributions (half-yearly, Regulation 26) ────────
export function renderESIReturnOfContributions({ org, config, periodLabel, members, totals }) {
    const header = hdrGrid([
        [{ k: 'Name & Address of the Factory / Establishment', v: `${org?.name || ''}${org?.Address ? ', ' + org.Address : ''}` }],
        [{ k: "Employer's Code No.", v: config?.esiEmployerCode }, { k: 'Contribution Period', v: periodLabel }],
    ]);
    const decl = `<div class="decl">I hereby declare that this return includes each and every employee to whom the ESI Act, 1948 applies during the contribution period to which this return relates, and that the contributions in respect of the employer's and employees' share have been correctly paid in accordance with the provisions of the Act and the Regulations.</div>`;
    const body = members.length
        ? `<div class="scrollwrap"><table>
        <tr><th>Sl. No.</th><th>Insurance Number</th><th>Name of the Insured Person</th><th>No. of days for which wages paid</th><th>Total amount of wages paid (Rs.)</th><th>Employee's contribution deducted (Rs.)</th><th>Average Daily Wages (Rs.)</th><th>Whether still continues working</th><th>Remarks</th></tr>
        ${members.map((m, i) => `<tr><td class="c">${i + 1}</td><td>${esc(m.ip)}</td><td>${esc((m.name || '').toUpperCase())}</td><td class="num">${m.days}</td><td class="num">${money(m.wages)}</td><td class="num">${money(m.ee)}</td><td class="num">${money(m.days > 0 ? m.wages / m.days : 0)}</td><td class="c">${esc(m.stillWorking ? 'Yes' : 'No')}</td><td></td></tr>`).join('')}
        <tr class="tot"><td colspan="3">Total (${members.length} IPs)</td><td class="num">${n0(totals.days)}</td><td class="num">${money(totals.wages)}</td><td class="num">${money(totals.ee)}</td><td></td><td></td><td></td></tr>
      </table></div>`
        : `<div class="empty">No contributing insured persons for ${esc(periodLabel)}.</div>`;
    const summary = `<table style="margin-top:8px;width:60%">
        <tr><td>Total Employees' Share of Contribution</td><td class="num">${money(totals.ee)}</td></tr>
        <tr><td>Total Employer's Share of Contribution</td><td class="num">${money(totals.er)}</td></tr>
        <tr class="tot"><td>Total Contribution Payable</td><td class="num">${money(totals.ee + totals.er)}</td></tr>
      </table>`;
    const footer = `<div class="decl" style="background:#fff">Due dates: for the contribution period ending 31st March — <b>12th May</b>; for the contribution period ending 30th September — <b>11th November</b>. A Chartered Accountant's certificate is required where the employer has 40 or more employees.</div>${signBlock(config?.signatory)}`;
    return shell({
        scheme: "Employees' State Insurance Corporation", formNo: 'FORM 5',
        citation: '[Regulation 26 of the Employees\' State Insurance (General) Regulations, 1950]',
        formTitle: 'Return of Contributions',
        subtitle: `Contribution Period: <b>${esc(periodLabel)}</b>`,
        headerHtml: header, bodyHtml: decl + body + summary, footerHtml: footer,
    });
}

// ── Bonus Form C — Payment of Bonus Act, 1965 (Rule 4(c)) ────────────────────
export function renderBonusFormC({ org, config, fyLabel, rows, totals, bonusPercent }) {
    const header = hdrGrid([
        [{ k: 'Name & Address of the Establishment', v: `${org?.name || ''}${org?.Address ? ', ' + org.Address : ''}` }],
        [{ k: 'Accounting Year', v: fyLabel }, { k: 'Rate of Bonus', v: `${bonusPercent}%` }, { k: 'No. of Employees', v: rows.length }],
    ]);
    const body = rows.length
        ? `<div class="scrollwrap"><table>
        <tr><th>Sl. No.</th><th>Name of the Employee</th><th>Father's / Husband's Name</th><th>Whether completed 15 years of age</th><th>No. of days worked in the year</th><th>Total salary / wage (Basic + DA) (Rs.)</th><th>Amount of Bonus payable (Rs.)</th><th>Deductions (interim / Puja bonus) (Rs.)</th><th>Net amount payable (Rs.)</th><th>Amount actually paid (Rs.)</th><th>Date &amp; Signature / Thumb-impression</th></tr>
        ${rows.map((r, i) => `<tr><td class="c">${i + 1}</td><td>${esc(r.name)}</td><td>${esc(r.father)}</td><td class="c">Yes</td><td class="num">${r.daysWorked}</td><td class="num">${n0(r.wages)}</td><td class="num">${n0(r.bonus)}</td><td class="num">0</td><td class="num">${n0(r.bonus)}</td><td class="num"></td><td></td></tr>`).join('')}
        <tr class="tot"><td colspan="5">Total (${rows.length} employees)</td><td class="num">${n0(totals.wages)}</td><td class="num">${n0(totals.bonus)}</td><td class="num">0</td><td class="num">${n0(totals.bonus)}</td><td></td><td></td></tr>
      </table></div>`
        : `<div class="empty">No employees eligible for statutory bonus in ${esc(fyLabel)}.</div>`;
    return shell({
        scheme: 'The Payment of Bonus Act, 1965', formNo: 'FORM C',
        citation: '[See Rule 4(c)] — Bonus paid to employees for the accounting year',
        formTitle: 'Register showing the details of Bonus paid to the Employees',
        subtitle: `Accounting Year <b>${esc(fyLabel)}</b>`,
        headerHtml: header, bodyHtml: body,
        footerHtml: signBlock(config?.signatory),
    });
}

// ── Gratuity Register (Payment of Gratuity Act, 1972) ────────────────────────
export function renderGratuityRegister({ org, config, asOnLabel, rows, totals }) {
    const header = hdrGrid([
        [{ k: 'Name & Address of the Establishment', v: `${org?.name || ''}${org?.Address ? ', ' + org.Address : ''}` }],
        [{ k: 'Position as on', v: asOnLabel }, { k: 'No. of Employees', v: rows.length }, { k: 'Formula', v: '(15 / 26) × last (Basic+DA) × years' }],
    ]);
    const body = rows.length
        ? `<div class="scrollwrap"><table>
        <tr><th>Sl. No.</th><th>Name of the Employee</th><th>Date of Joining</th><th>Completed Years of Service</th><th>Last drawn wages (Basic + DA) (Rs.)</th><th>Eligible (≥ 5 yrs)</th><th>Accrued Gratuity (Rs.)</th></tr>
        ${rows.map((r, i) => `<tr><td class="c">${i + 1}</td><td>${esc(r.name)}</td><td class="c">${esc(fmtDate(r.doj))}</td><td class="num">${r.years}</td><td class="num">${n0(r.wages)}</td><td class="c">${r.eligible ? 'Yes' : 'No'}</td><td class="num">${n0(r.gratuity)}</td></tr>`).join('')}
        <tr class="tot"><td colspan="6">Total accrued gratuity liability</td><td class="num">${n0(totals.gratuity)}</td></tr>
      </table></div>`
        : `<div class="empty">No employees on record.</div>`;
    return shell({
        scheme: 'The Payment of Gratuity Act, 1972', formNo: 'GRATUITY REGISTER',
        citation: 'Gratuity accrual per employee — for provisioning & compliance (statutory ceiling ₹20,00,000)',
        formTitle: 'Register of Accrued Gratuity',
        subtitle: `As on <b>${esc(asOnLabel)}</b>`,
        headerHtml: header, bodyHtml: body,
        footerHtml: signBlock(config?.signatory),
    });
}

// ── PT / LWF payment challan (state-parameterised) ───────────────────────────
// Maharashtra uses "Chalan MTR-6" (Account Head 0028) for PT; other states use their own
// challan; LWF states use Form A-1 / Form D style. This one facsimile covers all, driven by
// `kind` + `stateName` and the establishment's configured registration numbers.
export function renderChallan({ kind, org, config, periodLabel, stateName, regNo, regLabel, slabTable, lines, total, employeeCount }) {
    const isPT = kind === 'PT';
    const isESI = kind === 'ESI';
    const isMH = /maharashtra/i.test(stateName || '');
    if (isESI) {
        return shell({
            scheme: "Employees' State Insurance Corporation", formNo: 'ESI CHALLAN',
            citation: '[Payment of contribution under the ESI Act, 1948]',
            formTitle: 'ESI — Contribution Payment Challan',
            subtitle: esc(periodLabel),
            headerHtml: hdrGrid([
                [{ k: 'Name & Address of the Establishment', v: `${org?.name || ''}${org?.Address ? ', ' + org.Address : ''}` }],
                [{ k: regLabel || 'ESIC Employer Code', v: regNo }, { k: 'No. of IPs', v: employeeCount ?? '' }, { k: 'Period', v: periodLabel }],
            ]),
            bodyHtml: `<table><tr><th style="text-align:left">Particulars</th><th>Amount (Rs.)</th></tr>${lines.map(l => `<tr><td>${esc(l.label)}</td><td class="num">${money(l.amount)}</td></tr>`).join('')}<tr class="tot"><td>Total Contribution Payable</td><td class="num">${money(total)}</td></tr></table><div style="margin-top:6px;font-size:10.5px"><b>Amount in words:</b> ${esc(amountInWords(total))}</div>`,
            footerHtml: signBlock(config?.signatory),
        });
    }
    const header = hdrGrid([
        [{ k: 'Name & Address of the Establishment', v: `${org?.name || ''}${org?.Address ? ', ' + org.Address : ''}` }],
        [{ k: regLabel || (isPT ? 'R.C. No. (PTRC / TIN)' : 'LWF Registration / Code No.'), v: regNo },
         { k: 'PAN', v: org?.PAN || '' },
         { k: isPT ? 'Return Period' : 'Contribution Period', v: periodLabel }],
        [{ k: 'State', v: stateName },
         ...(isPT ? [{ k: 'Account Head', v: isMH ? '0028 — Profession Tax (00280012)' : 'Professional Tax' }] : [{ k: 'No. of Employees', v: employeeCount ?? '' }]),
         { k: 'Type of Payment', v: isPT ? 'Amount of Tax' : 'Contribution' }],
    ]);

    // Optional slab-wise grid (PT — the statutory Form III-B / Form 5 body).
    const slabHtml = slabTable && slabTable.length
        ? `<table style="margin-bottom:8px">
            <tr><th>Sr. No.</th><th style="text-align:left">Salary / Wage Slab (per month)</th><th>Rate of Tax (Rs./month)</th><th>No. of Employees</th><th>Amount of Tax (Rs.)</th></tr>
            ${slabTable.map((s, i) => `<tr><td class="c">${i + 1}</td><td>${esc(s.slab)}</td><td class="num">${money(s.rate)}</td><td class="num">${s.count}</td><td class="num">${money(s.amount)}</td></tr>`).join('')}
          </table>` : '';

    const body = `${slabHtml}<table>
      <tr><th style="text-align:left">Particulars</th><th>Amount (Rs.)</th></tr>
      ${lines.map(l => `<tr><td>${esc(l.label)}</td><td class="num">${money(l.amount)}</td></tr>`).join('')}
      <tr class="tot"><td>Total Amount Payable</td><td class="num">${money(total)}</td></tr>
    </table>
    <div style="margin-top:6px;font-size:10.5px"><b>Amount in words:</b> ${esc(amountInWords(total))}</div>
    <table style="margin-top:8px;width:70%">
      <tr><th colspan="2" style="text-align:left">Details of Payment</th></tr>
      <tr><td>Mode of Payment</td><td>Cash / Cheque / DD / Online (NEFT/RTGS)</td></tr>
      <tr><td>Instrument / Transaction (CIN/GRN) No. &amp; Date</td><td></td></tr>
      <tr><td>Bank &amp; Branch</td><td></td></tr>
    </table>`;
    const footer = `<div class="decl" style="background:#fff">I declare that the particulars furnished above are true and correct to the best of my knowledge and belief.</div>${signBlock(config?.signatory)}`;
    return shell({
        scheme: isPT ? `Professional Tax — ${stateName}` : `Labour Welfare Fund — ${stateName}`,
        formNo: isPT ? (isMH ? 'CHALAN MTR-6' : 'P.T. CHALLAN') : 'L.W.F. CHALLAN / RETURN',
        citation: isPT
            ? `[Under the ${stateName} State Tax on Professions, Trades, Callings and Employments Act]`
            : `[Under the ${stateName} Labour Welfare Fund Act]`,
        formTitle: isPT ? 'Professional Tax — Payment Challan' : 'Labour Welfare Fund — Statement cum Challan',
        subtitle: esc(periodLabel),
        headerHtml: header, bodyHtml: body, footerHtml: footer,
    });
}
