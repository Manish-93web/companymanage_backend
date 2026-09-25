/**
 * LetterComposer.service.js — assembles a block-authored letter into Handlebars HTML.
 *
 * WHAT THIS IS
 * ------------
 * A block-authored Template stores `blocks[]` (ordered, each with its own config) and
 * `bodyHtml` (the one free-form rich-text block). Neither is renderable on its own. The
 * composer turns them into a single Handlebars source string which is written to
 * `Template.content` on save — so TemplateEngine, DocumentGenerator, the version
 * snapshots and the payslip flow all keep working with no knowledge of blocks at all.
 *
 * WHAT IT DELIBERATELY DOES **NOT** DO
 * ------------------------------------
 * It does not resolve data. The output still contains `{{merge_fields}}`, including the
 * letterhead, signatory-slot and page-setup fields produced by
 * `VariableResolver.resolveLetterContext`. That is what makes ONE system-default letter
 * design render with every tenant's own logo, address, signatories, margins and fonts.
 * Freezing resolved values in at save time would defeat the entire engine.
 *
 * SECURITY
 * --------
 * The composed letter is rendered in an `iframe srcdoc` (plan §6) precisely to bypass
 * DOMPurify's `<style>` stripping — and a same-origin srcdoc iframe EXECUTES SCRIPTS.
 * So every string that comes from block CONFIG is HTML-escaped here. Markup is accepted
 * from exactly two places, both of which are markup by design and by author intent:
 * the `body` block (TipTap output) and the `rawHtml` escape hatch (plan §5, D1).
 * HTML-escaping leaves `{{ }}` untouched, so merge fields survive escaping intact.
 *
 * STYLING
 * -------
 * INLINE STYLES ONLY, everywhere. Same rule as the payslip templates (§11a) and for the
 * same reason: every frontend render path calls DOMPurify with no config, which strips
 * `<style>` blocks entirely.
 *
 * See Docs/LETTER_TEMPLATE_ENGINE_PLAN.md §5.
 */

// ─── Escaping ─────────────────────────────────────────────────────────────────

// The resolver assembles markup from user-editable text the same way (the letterhead
// address block), under the same threat model. Sharing its escaper keeps ONE
// implementation rather than two that can quietly drift apart.
// `{`/`}` are intentionally not escaped — Handlebars merge fields must survive, and
// they are inert as HTML.
import { esc } from './VariableResolver.service.js';

const bool = (v, fallback = false) => (typeof v === 'boolean' ? v : fallback);

const ALIGNMENTS = ['left', 'center', 'right'];
const align = (v, fallback = 'left') => (ALIGNMENTS.includes(v) ? v : fallback);

// ─── Subject-dependent merge fields ───────────────────────────────────────────

/**
 * Which merge field holds each recipient detail. An offer letter's recipient is a
 * Candidate, who has no employee code, department or designation record — the resolver
 * exposes a different (smaller) set of keys for them (`resolveCandidateContext`). The
 * composer picks the right key per subject type rather than emitting employee fields
 * that would silently render blank on every offer letter.
 */
const RECIPIENT_FIELDS = {
    employee: {
        name:        { label: 'Name',        variable: 'employee_name' },
        code:        { label: 'Employee Code', variable: 'employee_code' },
        designation: { label: 'Designation', variable: 'designation' },
        department:  { label: 'Department',  variable: 'department' },
        email:       { label: 'Email',       variable: 'employee_email' },
        contact:     { label: 'Contact',     variable: 'employee_contact' },
        joiningDate: { label: 'Date of Joining', variable: 'joining_date' },
    },
    candidate: {
        name:        { label: 'Name',        variable: 'candidate_name' },
        designation: { label: 'Position',    variable: 'designation' },
        email:       { label: 'Email',       variable: 'candidate_email' },
        contact:     { label: 'Contact',     variable: 'candidate_phone' },
    },
};

export const RECIPIENT_FIELD_KEYS = {
    employee:  Object.keys(RECIPIENT_FIELDS.employee),
    candidate: Object.keys(RECIPIENT_FIELDS.candidate),
};

// ─── Block renderers ──────────────────────────────────────────────────────────
//
// Each renderer takes (config, ctx) and returns an HTML fragment, or '' to render
// nothing. `ctx` carries { subjectType, bodyHtml, salutation, salutationOwner }.

/**
 * WHERE THE SALUTATION PRINTS
 * --------------------------
 * An Indian business letter reads:  address block → Subject: … → Dear <name>, → body.
 * The salutation belongs immediately ABOVE THE BODY, under the subject line — it opens the
 * prose, it is not part of the address block.
 *
 * It is still CONFIGURED on the recipient block, because that is the block that decides the
 * letter is addressed to a person at all: a certificate ("To Whomsoever It May Concern")
 * carries no recipient block, and must not sprout a "Dear …" from having a body. Keeping
 * the config there also means every design already saved keeps its own wording — nothing to
 * migrate.
 *
 * So config lives on `recipient`, output lives on `body`. When a design has no body block
 * the recipient block prints it itself, exactly as before, rather than dropping it.
 */
const salutationLine = (ctx, marginTop) => {
    const s = ctx.salutation;
    if (!s || !s.show) return '';
    // Always left-aligned and never justified: a centred or justified body must not drag
    // "Dear <name>," along with it.
    return `<div style="text-align:left;margin:${marginTop} 0 3mm 0;">${s.word} {{${s.variable}}},</div>`;
};

const renderLetterhead = (cfg) => {
    const showAddress = bool(cfg.showAddress, true);
    const showRule = bool(cfg.showRule, true);

    // letterhead_mode is resolved from the org's brand profile, so one design serves
    // logo-based, HTML-based and letterhead-less companies alike.
    //
    // `data-block="letterhead"` is what lets the PDF renderer HOIST this out of the content
    // flow and into a running page header, so the letterhead repeats on page 2 and beyond
    // instead of appearing once and leaving every later page bare (see
    // LetterPdf.service.js `extractLetterhead`). It is an attribute rather than a class
    // because the composer's house rule is inline styles only — no CSS classes — and a
    // marker that looked like a style hook would eventually be treated as one.
    //
    // It changes nothing about the HTML render: an unknown data-attribute is inert.
    return `
<div data-block="letterhead" style="margin-bottom:6mm;">
  {{#if letterhead_html}}
    <div>{{{letterhead_html}}}</div>
  {{else}}
    {{#if letterhead_logo}}
      <div style="text-align:{{letterhead_alignment}};">
        <img src="{{letterhead_logo}}" alt="" style="height:{{letterhead_logo_height}};max-width:70%;object-fit:contain;" />
      </div>
    {{/if}}
  {{/if}}
  ${showAddress ? `{{#if company_address_block}}<div style="margin-top:2mm;text-align:{{letterhead_alignment}};">{{{company_address_block}}}</div>{{/if}}` : ''}
  ${showRule ? `{{#if letterhead_show_rule}}<hr style="border:none;border-top:1px solid #333;margin:4mm 0 0 0;" />{{/if}}` : ''}
</div>`;
};

const renderRefDate = (cfg) => {
    const showRef = bool(cfg.showRef, true);
    const showDate = bool(cfg.showDate, true);
    if (!showRef && !showDate) return '';

    // Ref left / date right is the standard Indian business-letter layout; a single
    // visible element falls back to the configured alignment.
    const both = showRef && showDate;
    const a = align(cfg.alignment, 'left');

    const ref = showRef ? `{{#if has_reference}}<div><strong>Ref:</strong> {{reference_number}}</div>{{/if}}` : '';
    const date = showDate ? `<div><strong>Date:</strong> {{letter_date}}</div>` : '';

    if (both) {
        return `
<table style="width:100%;border-collapse:collapse;margin-bottom:6mm;">
  <tr>
    <td style="text-align:left;vertical-align:top;border:none;padding:0;">${ref}</td>
    <td style="text-align:right;vertical-align:top;border:none;padding:0;">${date}</td>
  </tr>
</table>`;
    }
    return `<div style="text-align:${a};margin-bottom:6mm;">${ref}${date}</div>`;
};

const renderRecipient = (cfg, ctx) => {
    const map = RECIPIENT_FIELDS[ctx.subjectType] || RECIPIENT_FIELDS.employee;
    // Default to name only: a letter addressed to a person, not a data dump.
    const requested = Array.isArray(cfg.fields) && cfg.fields.length ? cfg.fields : ['name'];
    const fields = requested.filter(f => map[f]);
    if (!fields.length) return '';

    const showLabels = bool(cfg.showLabels, false);

    const lines = fields.map((f) => {
        const { label, variable } = map[f];
        // Wrapped in {{#if}} so an absent value collapses instead of leaving a stray
        // label or an empty line in a legal document.
        const inner = showLabels
            ? `${esc(label)}: {{${variable}}}`
            : `{{${variable}}}`;
        const weight = f === 'name' ? 'font-weight:bold;' : '';
        return `  {{#if ${variable}}}<div style="${weight}">${inner}</div>{{/if}}`;
    }).join('\n');

    // Only when this design has no body block to carry it — see salutationLine().
    const trailing = ctx.salutationOwner === 'recipient' ? `\n  ${salutationLine(ctx, '3mm')}` : '';

    return `
<div style="margin-bottom:5mm;">
${lines}${trailing}
</div>`;
};

const renderSubject = (cfg) => {
    const text = esc(cfg.text || '');
    if (!text.trim()) return '';
    const styles = [
        'margin:0 0 5mm 0;',
        `text-align:${align(cfg.alignment, 'left')};`,
        bool(cfg.bold, true) ? 'font-weight:bold;' : '',
        bool(cfg.underline, false) ? 'text-decoration:underline;' : '',
    ].join('');
    const prefix = bool(cfg.showPrefix, true) ? 'Subject: ' : '';
    return `<div style="${styles}">${prefix}${text}</div>`;
};

/**
 * The rich-text body. This is TipTap output — markup by design, passed through.
 * It is the ONE block whose content is authored as HTML by a human in a WYSIWYG.
 */
const renderBody = (cfg, ctx) => {
    const html = (ctx.bodyHtml || '').trim();
    // The salutation opens the body, so it renders even while the body is still empty —
    // otherwise a half-written letter loses "Dear <name>," from the live preview.
    const opening = ctx.salutationOwner === 'body' ? salutationLine(ctx, '0') : '';
    if (!html && !opening) return '';
    return `<div style="text-align:${align(cfg.alignment, 'left')};margin-bottom:5mm;">${opening ? `\n${opening}` : ''}${html ? `\n${html}` : ''}\n</div>`;
};

/**
 * Salary annexure.
 *
 * `salaryMaster` reads the resolved payroll context (the same `earnings` / `deductions`
 * arrays the payslip templates use). `offerCtc` prints the CTC captured as a prompt
 * field at issue time — an offer letter's recipient has no salary master to read.
 *
 * The plan also lists an `appraisal` source; there is no appraisal block in
 * VariableResolver today, so it is deliberately NOT offered rather than shipped as an
 * option that silently renders an empty table.
 */
const ANNEXURE_SOURCES = ['salaryMaster', 'offerCtc', 'ctcDerived'];

const renderSalaryAnnexure = (cfg) => {
    const source = ANNEXURE_SOURCES.includes(cfg.source) ? cfg.source : 'salaryMaster';
    const title = esc(cfg.title ?? 'Annexure — Compensation Details');
    const heading = title.trim()
        ? `<div style="font-weight:bold;margin:0 0 3mm 0;">${title}</div>`
        : '';

    // Derived from the CTC using the org's OWN salary structure + statutory config
    // (services/CtcBreakup.service.js). This is the annexure a real appointment letter
    // carries: components, gross, employer contributions, deductions.
    //
    // It degrades to the single CTC row rather than vanishing, because the person receiving
    // this letter still needs to see the number they were offered even when the company has
    // not configured a derivable structure. The Issue screen warns about that BEFORE a
    // reference number is allocated — the letter itself is not the place to complain.
    if (source === 'ctcDerived') {
        const cell = 'border:1px solid #999;padding:2mm;';
        const head = `${cell}background:#f2f2f2;font-weight:bold;`;
        const showAnnual = bool(cfg.showAnnual, true);
        const showEmployer = bool(cfg.showEmployer, true);
        const showDeductions = bool(cfg.showDeductions, true);
        // TDS is a PROJECTION — it moves with investment declarations and the regime the
        // employee later picks. On a payslip that is fine; on a signed letter stating a
        // package it reads as a commitment, so it can be dropped while the deductions the
        // company actually controls (PF, ESI, PT) stay. Defaults to ON: every design saved
        // before this option existed keeps rendering exactly as it did.
        // ⚠️ Hiding TDS also hides NET TAKE-HOME, and that is not tidiness. `ctc_net_monthly`
        // is gross minus EVERY deduction including TDS, so with the TDS row gone the printed
        // net no longer reconciles with the rows above it — the reader subtracts PF from
        // gross, gets a different number, and the letter looks wrong. Better to state no net
        // than a net nobody can arrive at.
        const showTds = bool(cfg.showTds, true);
        // The `showInWords` setting existed but only the salaryMaster branch read it, so a
        // ctcDerived annexure printed the amount in words whatever the design asked for.
        const showDerivedWords = bool(cfg.showInWords, true);
        // A bonus row is inherently an ANNUAL figure — with no per-annum column there is no
        // cell to put it in, so it is silently omitted rather than printed as a dash next
        // to a dash.
        const showBonus = bool(cfg.showBonus, false) && showAnnual;
        const cols = showAnnual ? 3 : 2;
        const amountCells = (path) => showAnnual
            ? `<td style="${cell}text-align:right;">{{${path}.monthly}}</td><td style="${cell}text-align:right;">{{${path}.annual}}</td>`
            : `<td style="${cell}text-align:right;">{{${path}.monthly}}</td>`;
        const totalCells = (m, a) => showAnnual
            ? `<td style="${cell}text-align:right;font-weight:bold;">{{${m}}}</td><td style="${cell}text-align:right;font-weight:bold;">{{${a}}}</td>`
            : `<td style="${cell}text-align:right;font-weight:bold;">{{${m}}}</td>`;
        const sectionRow = (text) => `<tr><td colspan="${cols}" style="${cell}background:#fafafa;font-weight:bold;">${text}</td></tr>`;

        return `
{{#if ctc_breakup_available}}
<div style="margin-bottom:5mm;">
  ${heading}
  <table style="width:100%;border-collapse:collapse;">
    <thead>
      <tr>
        <th style="${head}text-align:left;">Component</th>
        <th style="${head}text-align:right;">Per Month</th>
        ${showAnnual ? `<th style="${head}text-align:right;">Per Annum</th>` : ''}
      </tr>
    </thead>
    <tbody>
      {{#each ctc_rows}}
      <tr><td style="${cell}">{{this.label}}</td>${amountCells('this')}</tr>
      {{/each}}
      <tr><td style="${cell}font-weight:bold;">Gross Salary</td>${totalCells('ctc_gross_monthly', 'ctc_gross_annual')}</tr>
      ${showEmployer ? `{{#if ctc_employer_rows.length}}
      ${sectionRow('Employer Contributions')}
      {{#each ctc_employer_rows}}
      <tr><td style="${cell}">{{this.label}}</td>${amountCells('this')}</tr>
      {{/each}}
      {{/if}}` : ''}
      <tr><td style="${cell}font-weight:bold;">Cost to Company</td>${totalCells('ctc_total_monthly', 'ctc_total_annual')}</tr>
      ${showBonus ? `{{#if bonus_amount_raw}}
      <tr><td style="${cell}">Annual Bonus</td><td style="${cell}text-align:right;">&mdash;</td><td style="${cell}text-align:right;">{{bonus_amount}}</td></tr>
      <tr><td style="${cell}font-weight:bold;">Total Annual Compensation</td><td style="${cell}text-align:right;font-weight:bold;">&mdash;</td><td style="${cell}text-align:right;font-weight:bold;">{{ctc_total_with_bonus_annual}}</td></tr>
      {{/if}}` : ''}
      ${showDeductions ? `{{#if ctc_deduction_rows.length}}
      ${sectionRow('Deductions')}
      {{#each ctc_deduction_rows}}${showTds ? '' : '{{#unless this.is_tds}}'}
      <tr><td style="${cell}">{{this.label}}</td>${amountCells('this')}</tr>
      ${showTds ? '' : '{{/unless}}'}{{/each}}
      ${showTds ? `<tr><td style="${cell}font-weight:bold;">Net Take-Home (indicative)</td>${totalCells('ctc_net_monthly', 'ctc_net_annual')}</tr>` : ''}
      {{/if}}` : ''}
    </tbody>
  </table>
  ${showDerivedWords ? `{{#if offered_ctc_words}}<div style="margin-top:2mm;font-style:italic;">({{offered_ctc_words}})</div>{{/if}}` : ''}
</div>
{{else}}
{{#if offered_ctc}}
<div style="margin-bottom:5mm;">
  ${heading}
  <table style="width:100%;border-collapse:collapse;">
    <tr>
      <td style="${cell}">Annual CTC</td>
      <td style="${cell}text-align:right;font-weight:bold;">{{offered_ctc}}</td>
    </tr>
  </table>
  ${showDerivedWords ? `{{#if offered_ctc_words}}<div style="margin-top:2mm;font-style:italic;">({{offered_ctc_words}})</div>{{/if}}` : ''}
</div>
{{/if}}
{{/if}}`;
    }

    if (source === 'offerCtc') {
        const label = esc(cfg.ctcLabel ?? 'Annual CTC');
        const showWords = bool(cfg.showInWords, true);
        return `
{{#if offered_ctc}}
<div style="margin-bottom:5mm;">
  ${heading}
  <table style="width:100%;border-collapse:collapse;">
    <tr>
      <td style="border:1px solid #999;padding:2mm;">${label}</td>
      <td style="border:1px solid #999;padding:2mm;text-align:right;font-weight:bold;">{{offered_ctc}}</td>
    </tr>
  </table>
  ${showWords ? `{{#if offered_ctc_words}}<div style="margin-top:2mm;font-style:italic;">({{offered_ctc_words}})</div>{{/if}}` : ''}
</div>
{{/if}}`;
    }

    const showDeductions = bool(cfg.showDeductions, true);
    const showTotals = bool(cfg.showTotals, true);
    const period = cfg.period === 'annual' ? 'annual' : 'monthly';
    const amountHeading = esc(period === 'annual' ? (cfg.annualLabel ?? 'Per Annum') : (cfg.monthlyLabel ?? 'Per Month'));

    return `
{{#if earnings}}
<div style="margin-bottom:5mm;">
  ${heading}
  <table style="width:100%;border-collapse:collapse;">
    <thead>
      <tr>
        <th style="border:1px solid #999;padding:2mm;text-align:left;background:#f2f2f2;">Component</th>
        <th style="border:1px solid #999;padding:2mm;text-align:right;background:#f2f2f2;">${amountHeading}</th>
      </tr>
    </thead>
    <tbody>
      {{#each earnings}}
      <tr>
        <td style="border:1px solid #999;padding:2mm;">{{this.label}}</td>
        <td style="border:1px solid #999;padding:2mm;text-align:right;">{{this.amount}}</td>
      </tr>
      {{/each}}
      ${showTotals ? `
      <tr>
        <td style="border:1px solid #999;padding:2mm;font-weight:bold;">Gross</td>
        <td style="border:1px solid #999;padding:2mm;text-align:right;font-weight:bold;">{{gross_salary}}</td>
      </tr>` : ''}
      ${showDeductions ? `
      {{#each deductions}}
      <tr>
        <td style="border:1px solid #999;padding:2mm;">Less: {{this.label}}</td>
        <td style="border:1px solid #999;padding:2mm;text-align:right;">{{this.amount}}</td>
      </tr>
      {{/each}}` : ''}
      ${(showTotals && showDeductions) ? `
      <tr>
        <td style="border:1px solid #999;padding:2mm;font-weight:bold;">Net</td>
        <td style="border:1px solid #999;padding:2mm;text-align:right;font-weight:bold;">{{net_salary}}</td>
      </tr>` : ''}
    </tbody>
  </table>
</div>
{{/if}}`;
};

const renderTermsList = (cfg) => {
    const clauses = (Array.isArray(cfg.clauses) ? cfg.clauses : [])
        .map(c => (typeof c === 'string' ? c : c?.text))
        .filter(c => c && String(c).trim());
    if (!clauses.length) return '';

    const title = esc(cfg.title ?? '');
    const ordered = bool(cfg.ordered, true);
    const tag = ordered ? 'ol' : 'ul';
    const items = clauses
        .map(c => `    <li style="margin-bottom:2mm;">${esc(c)}</li>`)
        .join('\n');

    return `
<div style="margin-bottom:5mm;">
  ${title.trim() ? `<div style="font-weight:bold;margin-bottom:2mm;">${title}</div>` : ''}
  <${tag} style="margin:0;padding-left:6mm;">
${items}
  </${tag}>
</div>`;
};

/**
 * Signature row — addressed by SLOT, never by person, so changing the signing authority
 * is a config edit in Organization.letterConfig and touches no template.
 * An unfilled slot renders nothing at all (not an empty column with a stray line).
 */
const SIGNATORY_SLOT_VARIABLES = {
    primary:   'signatory_primary',
    secondary: 'signatory_secondary',
    witness:   'signatory_witness',
    employee:  'signatory_employee',
};

const renderSignatureRow = (cfg) => {
    const requested = Array.isArray(cfg.slots) && cfg.slots.length ? cfg.slots : ['primary'];
    const slots = requested.filter(s => SIGNATORY_SLOT_VARIABLES[s]);
    if (!slots.length) return '';

    const showImage = bool(cfg.showImage, true);
    const showDesignation = bool(cfg.showDesignation, true);
    const showLine = bool(cfg.showLine, true);
    const closing = esc(cfg.closing ?? 'Yours sincerely,');
    const width = Math.floor(100 / slots.length);

    const cells = slots.map((slot, slotIndex) => {
        const v = SIGNATORY_SLOT_VARIABLES[slot];
        // The `employee` slot is the recipient's own acceptance signature: it has no
        // configured name, so it must still render its line when the slot is empty.
        const isEmployeeSlot = slot === 'employee';
        const inner = `
      ${showImage ? `{{#if ${v}.has_signature}}<div><img src="{{${v}.signature}}" alt="" style="height:14mm;max-width:90%;object-fit:contain;" /></div>{{/if}}` : ''}
      ${showLine ? `<div style="border-bottom:1px solid #333;height:${showImage ? '2mm' : '12mm'};margin-bottom:1.5mm;"></div>` : ''}
      {{#if ${v}.name}}<div style="font-weight:bold;">{{${v}.name}}</div>{{/if}}
      ${showDesignation ? `{{#if ${v}.designation}}<div style="font-size:0.9em;">{{${v}.designation}}</div>{{/if}}` : ''}`;

        const cell = `    <td style="width:${width}%;vertical-align:bottom;border:none;padding:0 3mm 0 0;">${inner}
    </td>`;

        // A configured slot with nobody in it must not print a NAMED signature line — the
        // engine never invents a signatory. The `employee` slot is the exception: it is the
        // recipient's own acceptance line, so it never has a configured name and always
        // renders.
        if (isEmployeeSlot) return cell;

        // ── The unnamed-signatory fallback ──
        // Collapsing the column entirely was the original behaviour, and it ends the letter
        // on a dangling "Yours sincerely," with nothing under it — which is exactly what a
        // real company sees, because an org that has not filled in Letter Settings has no
        // signatories at all (live: Indebo Care LLP, 47 employees, zero configured).
        // A letter that stops mid-air reads as broken.
        //
        // So the FIRST slot falls back to the standard unnamed convention — a signature
        // rule over "Authorised Signatory". That invents nobody: it is the same thing a
        // printed letter carries when it is signed for the company rather than by a named
        // person. Later slots still collapse, because two "Authorised Signatory" columns
        // would be worse than one.
        const fallbackCell = slotIndex === 0
            ? `    <td style="width:${width}%;vertical-align:bottom;border:none;padding:0 3mm 0 0;">
      ${showLine ? `<div style="border-bottom:1px solid #333;height:12mm;margin-bottom:1.5mm;"></div>` : ''}
      ${showDesignation ? '<div style="font-size:0.9em;">Authorised Signatory</div>' : ''}
    </td>`
            : '';

        return `{{#if ${v}.name}}\n${cell}\n{{else}}\n${fallbackCell}\n{{/if}}`;
    }).join('\n');

    return `
<div style="margin-top:10mm;">
  ${closing.trim() ? `<div style="margin-bottom:6mm;">${closing}</div>` : ''}
  <table style="width:100%;border-collapse:collapse;">
    <tr>
${cells}
    </tr>
  </table>
</div>`;
};

const renderAcknowledgementSlip = (cfg) => {
    const text = esc(cfg.text ?? 'I have read, understood and accept the terms stated above.');
    const showTearOff = bool(cfg.showTearOff, true);
    const nameLabel = esc(cfg.nameLabel ?? 'Name');
    const dateLabel = esc(cfg.dateLabel ?? 'Date');
    const signLabel = esc(cfg.signatureLabel ?? 'Signature');

    return `
<div style="margin-top:10mm;">
  ${showTearOff ? `<div style="border-top:1px dashed #666;margin-bottom:4mm;"></div>` : ''}
  <div style="margin-bottom:6mm;">${text}</div>
  <table style="width:100%;border-collapse:collapse;">
    <tr>
      <td style="width:40%;border:none;padding:0;"><div style="border-bottom:1px solid #333;height:10mm;"></div><div>${signLabel}</div></td>
      <td style="width:20%;border:none;padding:0;"></td>
      <td style="width:40%;border:none;padding:0;"><div style="border-bottom:1px solid #333;height:10mm;"></div><div>${nameLabel} / ${dateLabel}</div></td>
    </tr>
  </table>
</div>`;
};

// html2canvas paginates on height, so a page break is a spacer that pushes content past
// the fold rather than a CSS `page-break-after` (which the canvas renderer ignores).
const renderPageBreak = () =>
    `<div style="page-break-after:always;break-after:page;height:0;"></div>`;

const renderRawHtml = (cfg) => {
    const html = (cfg.html || '').trim();
    return html ? `<div>\n${html}\n</div>` : '';
};

const renderFooterNote = (cfg) => {
    const showOrgNote = bool(cfg.showOrgFooterNote, true);
    const showProfileFooter = bool(cfg.showProfileFooter, true);
    if (!showOrgNote && !showProfileFooter) return '';
    return `
<div style="margin-top:8mm;font-size:0.85em;color:#444;">
  ${showProfileFooter ? `{{#if footer_html}}<div>{{{footer_html}}}</div>{{/if}}` : ''}
  ${showOrgNote ? `{{#if footer_note}}<div>{{footer_note}}</div>{{/if}}` : ''}
</div>`;
};

// ─── Block catalog ────────────────────────────────────────────────────────────
//
// The single source of truth for what a block IS: its renderer, its default config and
// the config fields the builder UI must offer. The frontend reads this over
// `GET /api/v1/template/blocks/catalog` instead of carrying its own copy, so adding a
// block kind is a backend-only change.

export const LETTER_BLOCK_CATALOG = [
    {
        key: 'letterhead',
        label: 'Letterhead',
        description: 'Company logo, registered address and divider. Comes from the letterhead (brand profile), not from this template.',
        icon: 'Building2',
        singleton: true,
        defaultConfig: { showAddress: true, showRule: true },
        configFields: [
            { key: 'showAddress', label: 'Show address block', type: 'boolean' },
            { key: 'showRule', label: 'Show divider rule', type: 'boolean' },
        ],
    },
    {
        key: 'refDate',
        label: 'Reference & Date',
        description: 'Reference number and the letter date.',
        icon: 'Hash',
        singleton: true,
        defaultConfig: { showRef: true, showDate: true, alignment: 'left' },
        configFields: [
            { key: 'showRef', label: 'Show reference number', type: 'boolean' },
            { key: 'showDate', label: 'Show date', type: 'boolean' },
            { key: 'alignment', label: 'Alignment (single field only)', type: 'select', options: ALIGNMENTS },
        ],
    },
    {
        key: 'recipient',
        label: 'Recipient',
        description: 'Who the letter is addressed to. The salutation is set here but prints under the subject line, at the top of the body.',
        icon: 'User',
        singleton: true,
        defaultConfig: { fields: ['name'], showLabels: false, showSalutation: true, salutation: 'Dear' },
        configFields: [
            { key: 'fields', label: 'Details to print', type: 'multiselect', optionsFrom: 'recipientFields' },
            { key: 'showLabels', label: 'Show field labels', type: 'boolean' },
            { key: 'showSalutation', label: 'Show salutation (prints above the body)', type: 'boolean' },
            { key: 'salutation', label: 'Salutation', type: 'text' },
        ],
    },
    {
        key: 'subject',
        label: 'Subject',
        description: 'Subject line. Merge fields allowed.',
        icon: 'Type',
        singleton: true,
        defaultConfig: { text: '', showPrefix: true, bold: true, underline: false, alignment: 'left' },
        configFields: [
            { key: 'text', label: 'Subject text', type: 'text', mergeFields: true },
            { key: 'showPrefix', label: 'Prefix with "Subject:"', type: 'boolean' },
            { key: 'bold', label: 'Bold', type: 'boolean' },
            { key: 'underline', label: 'Underline', type: 'boolean' },
            { key: 'alignment', label: 'Alignment', type: 'select', options: ALIGNMENTS },
        ],
    },
    {
        key: 'body',
        label: 'Body',
        description: 'The letter body — rich text with merge fields. Opens with the salutation set on the Recipient block.',
        icon: 'AlignLeft',
        singleton: true,
        isBody: true,
        defaultConfig: { alignment: 'left' },
        configFields: [
            { key: 'alignment', label: 'Alignment', type: 'select', options: ALIGNMENTS },
        ],
    },
    {
        key: 'salaryAnnexure',
        label: 'Salary Annexure',
        description: 'Compensation table — from the salary master, or from the CTC captured at issue time.',
        icon: 'Table',
        defaultConfig: {
            source: 'salaryMaster', title: 'Annexure — Compensation Details',
            period: 'monthly', showDeductions: true, showTotals: true, showInWords: true, showTds: true,
        },
        configFields: [
            { key: 'source', label: 'Figures from', type: 'select', options: ANNEXURE_SOURCES },
            { key: 'title', label: 'Table heading', type: 'text' },
            { key: 'period', label: 'Period (salary master)', type: 'select', options: ['monthly', 'annual'] },
            { key: 'showDeductions', label: 'Show deductions', type: 'boolean' },
            { key: 'showTotals', label: 'Show gross / net rows', type: 'boolean' },
            { key: 'showInWords', label: 'Show CTC in words (offer CTC)', type: 'boolean' },
            // `ctcDerived` columns/sections. Declared here because the catalog is what the
            // builder's config panel renders from — an undeclared key is unsettable in the
            // UI and is flagged by verify:letter-compose.
            { key: 'showAnnual',   label: 'Show per-annum column', type: 'boolean' },
            { key: 'showEmployer', label: 'Show employer contributions', type: 'boolean' },
            { key: 'showTds',      label: 'Show TDS row (a projection, not a fixed figure)', type: 'boolean' },
            // A CONTRACTUAL/ANNUAL bonus, printed as its own annual-only row plus a
            // combined total — never folded into the monthly components above, because
            // that would inflate the PF/ESI base a monthly component feeds. Needs the
            // letter type to declare a `currency` prompt field keyed exactly `bonus_amount`
            // (see VariableResolver.service.js's `ctc_total_with_bonus_annual`). A ONE-TIME
            // bonus belongs in the body as a sentence, not here — see
            // Docs/LETTERS_HOW_IT_WORKS.md §3c gap 4.
            { key: 'showBonus',    label: 'Show annual bonus row (needs a "bonus_amount" prompt field)', type: 'boolean' },
        ],
    },
    {
        key: 'termsList',
        label: 'Terms & Clauses',
        description: 'Numbered or bulleted clause list. Each clause may use merge fields.',
        icon: 'ListOrdered',
        defaultConfig: { title: 'Terms of Employment', ordered: true, clauses: [] },
        configFields: [
            { key: 'title', label: 'Heading', type: 'text' },
            { key: 'ordered', label: 'Numbered list', type: 'boolean' },
            { key: 'clauses', label: 'Clauses', type: 'stringlist', mergeFields: true },
        ],
    },
    {
        key: 'signatureRow',
        label: 'Signatures',
        description: 'Signature columns by slot. Who signs is set in Letter Settings, not here.',
        icon: 'PenLine',
        defaultConfig: { slots: ['primary'], showImage: true, showDesignation: true, showLine: true, closing: 'Yours sincerely,' },
        configFields: [
            { key: 'slots', label: 'Slots', type: 'multiselect', optionsFrom: 'signatorySlots' },
            { key: 'closing', label: 'Closing line', type: 'text' },
            { key: 'showImage', label: 'Show signature image', type: 'boolean' },
            { key: 'showDesignation', label: 'Show designation', type: 'boolean' },
            { key: 'showLine', label: 'Show signature line', type: 'boolean' },
        ],
    },
    {
        key: 'acknowledgementSlip',
        label: 'Acknowledgement Slip',
        description: 'Tear-off acceptance slip with signature, name and date.',
        icon: 'Scissors',
        defaultConfig: {
            text: 'I have read, understood and accept the terms stated above.',
            showTearOff: true, nameLabel: 'Name', dateLabel: 'Date', signatureLabel: 'Signature',
        },
        configFields: [
            { key: 'text', label: 'Acknowledgement text', type: 'textarea', mergeFields: true },
            { key: 'showTearOff', label: 'Show tear-off line', type: 'boolean' },
            { key: 'signatureLabel', label: 'Signature label', type: 'text' },
            { key: 'nameLabel', label: 'Name label', type: 'text' },
            { key: 'dateLabel', label: 'Date label', type: 'text' },
        ],
    },
    {
        key: 'footerNote',
        label: 'Footer Note',
        description: 'Letterhead footer and the org-wide footer note.',
        icon: 'Minus',
        singleton: true,
        defaultConfig: { showProfileFooter: true, showOrgFooterNote: true },
        configFields: [
            { key: 'showProfileFooter', label: 'Show letterhead footer', type: 'boolean' },
            { key: 'showOrgFooterNote', label: 'Show organisation footer note', type: 'boolean' },
        ],
    },
    {
        key: 'pageBreak',
        label: 'Page Break',
        // ⚠️ HONEST DESCRIPTION. This emits `page-break-after:always`, which a PRINT or a
        // server-side renderer honours — but the shipped materializer (lib/letterToPdf.js)
        // rasterizes the whole letter into ONE canvas with html2canvas and then slices it
        // at fixed A4 heights, and a slicing paginator cannot see a CSS page break. So in
        // the stored PDF today this block has no effect. It is kept because it is
        // semantically correct and because PdfRenderer is designed to be swapped for a
        // server-side renderer later — but the label must not promise behaviour the
        // current output does not have.
        description: 'Marks a page break. Honoured when printing; the stored PDF is rasterized in one pass, so it has no effect there yet.',
        icon: 'SeparatorHorizontal',
        defaultConfig: {},
        configFields: [],
    },
    {
        key: 'rawHtml',
        label: 'Custom HTML',
        description: 'Escape hatch for markup the blocks cannot express. Inline styles only.',
        icon: 'Code',
        defaultConfig: { html: '' },
        configFields: [
            { key: 'html', label: 'HTML', type: 'html', mergeFields: true },
        ],
    },
];

const RENDERERS = {
    letterhead:          renderLetterhead,
    refDate:             renderRefDate,
    recipient:           renderRecipient,
    subject:             renderSubject,
    body:                renderBody,
    salaryAnnexure:      renderSalaryAnnexure,
    termsList:           renderTermsList,
    signatureRow:        renderSignatureRow,
    acknowledgementSlip: renderAcknowledgementSlip,
    footerNote:          renderFooterNote,
    pageBreak:           renderPageBreak,
    rawHtml:             renderRawHtml,
};

export const LETTER_BLOCK_KEYS = LETTER_BLOCK_CATALOG.map(b => b.key);

/** The starting layout for a brand-new block-authored letter. */
export const defaultLetterBlocks = () => ([
    { key: 'letterhead',   enabled: true, order: 0, config: { showAddress: true, showRule: true } },
    { key: 'refDate',      enabled: true, order: 1, config: { showRef: true, showDate: true } },
    { key: 'recipient',    enabled: true, order: 2, config: { fields: ['name'], showSalutation: true, salutation: 'Dear' } },
    { key: 'subject',      enabled: true, order: 3, config: { text: '', showPrefix: true, bold: true } },
    { key: 'body',         enabled: true, order: 4, config: {} },
    { key: 'signatureRow', enabled: true, order: 5, config: { slots: ['primary'], showImage: true, showDesignation: true } },
]);

// ─── Validation ───────────────────────────────────────────────────────────────

/**
 * Structural validation of a blocks array. Returns a list of human-readable errors;
 * an empty list means composable.
 *
 * Kept separate from compose() so a controller can reject a bad payload with 400 and a
 * useful message, rather than silently persisting a template that renders wrong — the
 * failure mode the Phase 1 hardening was all about.
 */
export const validateBlocks = (blocks) => {
    const errors = [];
    if (!Array.isArray(blocks)) return ['blocks must be an array'];
    if (!blocks.length) return ['blocks must contain at least one block'];

    const seen = new Map();
    blocks.forEach((b, i) => {
        if (!b || typeof b !== 'object' || Array.isArray(b)) {
            errors.push(`blocks[${i}] must be an object`);
            return;
        }
        if (!b.key || typeof b.key !== 'string') {
            errors.push(`blocks[${i}].key is required`);
            return;
        }
        if (!RENDERERS[b.key]) {
            errors.push(`blocks[${i}].key "${b.key}" is not a known block. Known blocks: ${LETTER_BLOCK_KEYS.join(', ')}`);
            return;
        }
        if (b.config !== undefined && (typeof b.config !== 'object' || b.config === null || Array.isArray(b.config))) {
            errors.push(`blocks[${i}].config must be an object`);
        }
        seen.set(b.key, (seen.get(b.key) || 0) + 1);
    });

    for (const def of LETTER_BLOCK_CATALOG) {
        if (def.singleton && (seen.get(def.key) || 0) > 1) {
            errors.push(`Block "${def.label}" can only appear once`);
        }
    }

    return errors;
};

// ─── Compose ──────────────────────────────────────────────────────────────────

/**
 * Compose blocks + rich-text body into the Handlebars source stored in Template.content.
 *
 * @param {Object} params
 * @param {Array}  params.blocks       — Template.blocks
 * @param {string} params.bodyHtml     — Template.bodyHtml (TipTap output)
 * @param {string} params.subjectType  — 'employee' | 'candidate' (from the LetterType)
 * @returns {string} Handlebars HTML
 */
export const composeLetterHtml = ({ blocks = [], bodyHtml = '', subjectType = 'employee' } = {}) => {
    const type = RECIPIENT_FIELDS[subjectType] ? subjectType : 'employee';

    const ordered = [...blocks]
        .filter(b => b && b.enabled !== false && RENDERERS[b.key])
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

    // The salutation is configured on `recipient` and printed by `body` — see
    // salutationLine(). Resolved here because neither renderer can see the other block.
    //
    // Keyed on the BLOCK EXISTING, not on it having a config. Every renderer is already
    // called with `{}` when a block carries no config object, so deciding from the config
    // instead would mean a recipient block saved without one lost its salutation entirely —
    // a silent behaviour change from before the salutation moved, for the one shape of
    // stored data nobody would think to re-test.
    const recipientBlock = ordered.find(b => b.key === 'recipient');
    const recipientCfg = (recipientBlock?.config && typeof recipientBlock.config === 'object' && !Array.isArray(recipientBlock.config))
        ? recipientBlock.config
        : {};
    const salutation = recipientBlock
        ? {
            show: recipientCfg.showSalutation !== false,
            word: esc(recipientCfg.salutation ?? 'Dear'),
            variable: (RECIPIENT_FIELDS[type] || RECIPIENT_FIELDS.employee).name.variable,
        }
        : null;

    const ctx = {
        subjectType: type,
        bodyHtml,
        salutation,
        // eslint-disable-next-line no-nested-ternary
        salutationOwner: !salutation ? null : (ordered.some(b => b.key === 'body') ? 'body' : 'recipient'),
    };

    // A simple identifier only — `visibleIf` names a BOOLEAN prompt field this letter type
    // declares, not arbitrary text, and it is composed straight into the Handlebars source
    // below. Anything else is ignored (renders unconditionally) rather than producing a
    // broken template.
    const isSimpleIdentifier = (s) => typeof s === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(s);

    const parts = ordered
        .map((b) => {
            const rendered = RENDERERS[b.key](b.config && typeof b.config === 'object' ? b.config : {}, ctx);
            if (!rendered || !rendered.trim()) return '';
            // GENERIC per-block visibility gate, keyed to a boolean prompt-field answer —
            // e.g. a full CTC component breakdown some recipients get and others don't,
            // decided per issuance (and per person in Bulk, via OVERRIDABLE_TYPES), from
            // ONE published design rather than a second design to keep in sync. `enabled`
            // above is the DESIGN-TIME twin of this: permanently on/off vs decided at
            // issue time.
            return isSimpleIdentifier(b.visibleIf) ? `{{#if ${b.visibleIf}}}${rendered}{{/if}}` : rendered;
        })
        .filter(part => part && part.trim());

    // `data-block="watermark"` lets the PDF renderer lift this OUT of the content flow and
    // draw it as a page background instead. It matters more than it looks: the PDF path
    // ignores `position:absolute`, so without the marker this div renders as a normal
    // in-flow block — a 64pt heading (or a full-width image) shoved in above the letter,
    // pushing the real content down. It was documented as "the watermark does not print",
    // which was simply wrong; it printed, in the worst possible place.
    //
    // The watermark sits behind the content; it is a brand-profile setting, so it is
    // emitted unconditionally and collapses when the org has not enabled one.
    //
    // `watermark_full_page` switches it from a mark to STATIONERY: the artwork is the whole
    // pre-printed sheet, so it is drawn edge to edge, upright and unshrunk, under everything.
    // `data-full-page` is what carries that distinction into the PDF renderer, which cannot
    // read the intent off `width:100%` alone.
    const watermark = `
{{#if watermark_enabled}}
{{#if watermark_full_page}}
<div data-block="watermark" data-full-page="1" style="position:absolute;top:0;left:0;width:100%;height:100%;opacity:{{watermark_opacity}};pointer-events:none;z-index:0;">
  <img src="{{watermark_image}}" alt="" style="width:100%;height:100%;display:block;" />
</div>
{{else}}
<div data-block="watermark" style="position:absolute;top:45%;left:0;right:0;text-align:center;opacity:{{watermark_opacity}};font-size:64pt;font-weight:bold;color:#888;transform:rotate(-30deg);pointer-events:none;z-index:0;">
  {{#if watermark_image}}<img src="{{watermark_image}}" alt="" style="max-width:60%;" />{{else}}{{watermark_text}}{{/if}}
</div>
{{/if}}
{{/if}}`;

    // class="page" is what lib/htmlToPdf.js captures — keep it.
    //
    // Stationery needs the page box to hold the sheet's real proportions: this div's height
    // is otherwise driven by the content, so a three-line letter would squash a full sheet of
    // artwork into three lines' worth of space. `overflow:hidden` clips the other direction —
    // artwork spilling below a short letter — so the HTML preview reads as one A4 page.
    return `<div class="page" style="position:relative;box-sizing:border-box;background:#ffffff;color:#111111;margin:0 auto;width:{{page_width}};max-width:100%;{{#if watermark_full_page}}min-height:{{page_height}};overflow:hidden;{{/if}}padding:{{page_padding}};font-family:{{page_font_family}};font-size:{{page_font_size}};line-height:{{page_line_height}};">
${watermark}
<div style="position:relative;z-index:1;">
${parts.join('\n')}
</div>
</div>`;
};
