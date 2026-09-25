/**
 * VariableResolver.service.js
 *
 * Assembles the Handlebars context object from live MongoDB data.
 * Each resolver function returns a partial context that is merged
 * into the final flat object passed to the template engine.
 *
 * Design principles:
 *  - NO hardcoded values — everything comes from the DB
 *  - Every field has a safe fallback (empty string / 0 / [])
 *  - Salary loops (earnings / deductions) are built from real SalaryCalculation data
 *  - A single exported function `resolveVariables` is the public API
 */

import { Employee } from '../models/Employee.model.js';
import { Salary } from '../models/Salary.model.js';
import { SalaryCalculation } from '../models/SalaryCalculation.model.js';
import { Organization } from '../models/Organization.model.js';
import { SalarySet } from '../models/SalarySet.model.js';
import { Resignation } from '../models/Resignation.model.js';
import { HumanResources } from '../models/HR.model.js';
import { StatutoryConfig } from '../models/StatutoryConfig.model.js';
import { LetterType } from '../models/LetterType.model.js';
import { DocumentBrandProfile, ALIGNMENTS } from '../models/DocumentBrandProfile.model.js';
import { Candidate } from '../models/Candidate.model.js';
import { JobApplication } from '../models/JobApplication.model.js';
import { resolveInheritedOrgString, fetchAncestorOrganizationIds } from '../utils/hierarchy.js';
import { resolveLetterScopeOrgIds, resolveEffectiveSignatories } from '../utils/letterScope.js';
import { resolveAutoSourceValues, applyAutoSourceDefaults, isAutoSource } from '../utils/letterServiceConditions.js';
import { isHexColor } from '../utils/requestCoerce.js';
import { readAsDataUri } from '../utils/fileStore.js';
import { buildPayslipLines } from '../utils/payslipLines.js';
import { deriveCtcBreakup, breakupFromComponents } from './CtcBreakup.service.js';
import { amountToWordsINR } from '../utils/amountInWords.js';

// App-default "system generated" note when an org has not set its own text.
// (Structural UI default, not business data — overridable per-org via payslipConfig.)
// Exported so the built-in salary-slip data controller uses the exact same fallback.
export const DEFAULT_SYSTEM_NOTE = 'This is a system generated payslip and does not require any signature.';

// ─── Internal helpers ─────────────────────────────────────────────────────────

const safe = (v, fallback = '') => (v !== undefined && v !== null ? String(v) : fallback);

// HTML-escape a PLAIN-TEXT value that is being concatenated into markup.
// Handlebars escapes {{var}} automatically, but values we assemble into HTML ourselves
// (e.g. the letterhead address block) bypass that entirely — and the composed letter is
// rendered in a same-origin `iframe srcdoc`, which executes scripts. Use this for any
// user-editable text that becomes markup; do NOT use it for fields that are markup by
// design (letterhead/footer/override HTML).
// Exported: the Phase-2 letter composer assembles markup the same way and needs the
// identical escaping rule — one implementation, not two that can drift.
export const esc = (v) => safe(v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

/**
 * NO TRAILING ".00". Salaries are whole rupees, and a forced two decimals put "₹9,90,000.00"
 * on every line of a salary annexure — noise that makes a column of figures harder to read
 * and looks like machine output rather than a letter. Paise are still printed when a figure
 * genuinely has them (a prorated month, a derived split), so nothing is rounded away here:
 * `minimumFractionDigits: 0` drops the padding, `maximumFractionDigits: 2` keeps the truth.
 */
const fmtCurrency = (amount, currency = 'INR') => {
    const n = Number(amount || 0);
    try {
        return new Intl.NumberFormat('en-IN', {
            style: 'currency',
            currency,
            minimumFractionDigits: 0,
            maximumFractionDigits: 2,
        }).format(n);
    } catch {
        return `₹${Number.isInteger(n) ? n : n.toFixed(2)}`;
    }
};

const fmtDate = (dateVal) => {
    if (!dateVal) return '';
    const d = new Date(dateVal);
    if (isNaN(d.getTime())) return '';
    const monthNames = ['January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December'];
    return `${String(d.getDate()).padStart(2, '0')} ${monthNames[d.getMonth()]} ${d.getFullYear()}`;
};

/**
 * Length of service, counted to the LAST WORKING DAY when the person has left.
 *
 * Counting to "now" for a leaver overstates their service by however long ago they left,
 * and an experience certificate is the one document where that figure is the point: it
 * would state "from 01 April 2022 to 31 August 2026" on one line and "total service of
 * 4 years 6 months" on the next, contradicting itself.
 */
const calcExperience = (joiningDate, endDate = null) => {
    if (!joiningDate) return '';
    const start = new Date(joiningDate);
    const now = endDate ? new Date(endDate) : new Date();
    if (Number.isNaN(now.getTime())) return calcExperience(joiningDate);
    let years = now.getFullYear() - start.getFullYear();
    let months = now.getMonth() - start.getMonth();
    if (months < 0) { years--; months += 12; }
    if (years === 0) return `${months} month${months !== 1 ? 's' : ''}`;
    return `${years} year${years !== 1 ? 's' : ''} ${months} month${months !== 1 ? 's' : ''}`;
};

// INDIAN scale (lakh/crore), not international. The old implementation printed
// "Nine Hundred Thousand Rupees Only" directly beneath a figure rendered as ₹9,00,000 —
// the same document contradicting itself. Single-sourced in utils/amountInWords.js.
const toWordsCapitalized = (amount) => amountToWordsINR(amount);

// ─── Employee context ─────────────────────────────────────────────────────────

const resolveEmployeeContext = async (employeeID) => {
    if (!employeeID) return {};
    const emp = await Employee.findById(employeeID)
        .populate('department', 'name')
        .populate('designation', 'name')
        .lean();
    if (!emp) return {};

    // Tax regime: employee preference wins; else the org's StatutoryConfig; else the
    // statutory schema default ('New'). Mirrors the salary engine's resolution order.
    let taxRegime = (emp.taxRegimePreference || '').trim();
    if (!taxRegime && emp.organizationID) {
        const sc = await StatutoryConfig.findOne({ organizationID: emp.organizationID })
            .select('taxRegime').lean();
        taxRegime = sc?.taxRegime || 'New';
    }
    if (!taxRegime) taxRegime = 'New';

    return {
        employee_name:       `${safe(emp.firstname)} ${safe(emp.lastname)}`.trim(),
        location:            safe(emp.workLocation),
        leaving_date:        fmtDate(emp.relievingDate),
        pf_account_number:   safe(emp.epfNumber),
        tax_regime:          taxRegime,
        employee_firstname:  safe(emp.firstname),
        employee_lastname:   safe(emp.lastname),
        employee_code:       safe(emp.empCode),
        employee_email:      safe(emp.email),
        employee_contact:    safe(emp.contactnumber),
        designation:         safe(emp.designation?.name),
        department:          safe(emp.department?.name),
        joining_date:        fmtDate(emp.joiningDate),
        gender:              safe(emp.gender),
        pan_number:          safe(emp.panNumber),
        uan_number:          safe(emp.uanNumber),
        epf_number:          safe(emp.epfNumber),
        esi_number:          safe(emp.esiNumber),
        bank_account_number: safe(emp.bankAccountNumber),
        bank_name:           safe(emp.bankName),
        ifsc_code:           safe(emp.ifscCode),
        bank_branch:         safe(emp.bankBranch),
        date_of_birth:       fmtDate(emp.dateOfBirth),
        nationality:         safe(emp.nationality),
        blood_group:         safe(emp.bloodGroup),
        father_name:         safe(emp.fatherName),
        spouse_name:         safe(emp.spouseName),
        marital_status:      safe(emp.maritalStatus),
        aadhar_number:       safe(emp.aadharNumber),
        passport_number:     safe(emp.passportNumber),
        emergency_contact_name:  safe(emp.emergencyContactName),
        emergency_contact_phone: safe(emp.emergencyContactPhone),
        current_address:     emp.currentAddress ? `${safe(emp.currentAddress.street)}, ${safe(emp.currentAddress.city)}, ${safe(emp.currentAddress.state)} - ${safe(emp.currentAddress.pincode)}` : '',
        notice_period_days:  emp.noticePeriodDays || 0,
        experience_years:    calcExperience(emp.joiningDate, emp.relievingDate || null),
        // Raw values for computed fields
        _joining_date_raw:   emp.joiningDate,
        _employee_org_id:    safe(emp.organizationID),
    };
};

// ─── Organisation context ─────────────────────────────────────────────────────

const resolveOrgContext = async (orgID) => {
    if (!orgID) return {};
    const org = await Organization.findById(orgID).lean();
    if (!org) return {};

    const cfg = org.payslipConfig || {};

    // Letterhead logo per configured source. brandLogo inherits child→parent→"".
    let company_logo = '';
    const logoSource = cfg.logoSource || 'brandLogo';
    if (logoSource === 'logo') {
        company_logo = org.logo || '';
    } else if (logoSource === 'brandLogo') {
        company_logo = (org.brandLogo && org.brandLogo.trim())
            ? org.brandLogo
            : await resolveInheritedOrgString(org.parentOrganization, 'brandLogo', '');
    } // 'none' → stays ''

    // A stored ref ("azure:…", "/uploads/…") is NOT loadable by an <img>. The JSON APIs get
    // away with holding refs because mediaResponse.middleware rewrites every ref FIELD in a
    // response into a signed /api/v1/media URL — but a rendered template leaves here as ONE
    // html string, so the ref is invisible to that middleware and the letterhead came out
    // blank on every template-rendered payslip while the built-in React view showed the logo.
    // Inline it, exactly as the letter path does (readAsDataUri also survives html2canvas,
    // which cannot authenticate to a private blob). Data-URIs/public URLs pass through.
    company_logo = await readAsDataUri(company_logo);

    const sig = cfg.signatory || {};
    const show = cfg.show || {};
    const showNote = cfg.showSystemGeneratedNote !== false; // default true
    // A per-block toggle is ON unless explicitly set to false (defaults all-true).
    const on = (v) => v !== false;

    return {
        company_name:    safe(org.name),
        company_address: safe(org.Address),
        company_email:   safe(org.OrganizationMail),
        gst_number:      safe(org.gstNo),

        // Presentation (payslipConfig)
        company_logo,
        signatory_name:        safe(sig.name),
        signatory_designation: safe(sig.designation),
        // Same ref→renderable treatment as the logo above: a signature held as a stored ref
        // would print as a broken image on the payslip.
        signatory_signature:   await readAsDataUri(safe(sig.signatureImage)),
        system_generated_note: showNote,
        system_generated_note_text: showNote
            ? (safe(cfg.systemGeneratedNoteText).trim() || DEFAULT_SYSTEM_NOTE)
            : '',
        show_leave_balance:  on(show.leaveBalance),
        show_uan:            on(show.uan),
        show_pf_number:      on(show.pfNumber),
        show_esi_number:     on(show.esiNumber),
        show_bank_account:   on(show.bankAccount),
        show_ytd_block:      on(show.ytdBlock),
        show_tax_computation:on(show.taxComputation),
        show_loan_details:   on(show.loanDetails),
        // Per-org override for the "TOTAL SALARY" footer label (e.g. a client wants
        // "Total Monthly CTC" instead). "" in the DB = use the app default text.
        total_salary_label: safe(cfg.labels?.totalSalary).trim() || 'Total Salary',
    };
};

// ─── Candidate context (letters issued before someone is an employee) ─────────

/**
 * An offer letter is issued to a person who is NOT yet an Employee, so the whole
 * employee-centric pipeline has nothing to resolve. This produces the same-shaped
 * subject fields from the recruitment records instead, so ONE template can address
 * either a candidate or an employee.
 *
 * Fields deliberately mirror resolveEmployeeContext's names (employee_name, designation…)
 * so a template body written for one works for the other.
 */
const resolveCandidateContext = async (candidateID, jobApplicationID = null) => {
    if (!candidateID && !jobApplicationID) return {};

    let app = null;
    if (jobApplicationID) {
        // Job stores the department as a REF (`departmentID`), not a string — nested
        // populate, or `department` silently renders blank on every offer letter.
        app = await JobApplication.findById(jobApplicationID)
            .select('candidateName candidateEmail candidatePhone offer job candidate')
            .populate({
                path: 'job',
                select: 'title location departmentID',
                populate: { path: 'departmentID', select: 'name' },
            })
            .lean()
            .catch(() => null);
    }
    let cand = null;
    if (candidateID || app?.candidate) {
        cand = await Candidate.findById(candidateID || app.candidate)
            .select('fullName email mobile')
            .lean()
            .catch(() => null);
    }
    if (!app && !cand) return {};

    const name = app?.candidateName || cand?.fullName || '';
    const offer = app?.offer || {};

    return {
        candidate_name:  safe(name),
        candidate_email: safe(app?.candidateEmail || cand?.email),
        candidate_phone: safe(app?.candidatePhone || cand?.mobile),

        // Subject aliases — same keys the employee resolver emits, so a single template
        // body addresses either subject kind without branching.
        employee_name: safe(name),
        designation:   safe(app?.job?.title),
        department:    safe(app?.job?.departmentID?.name),
        work_location: safe(app?.job?.location),

        // Offer figures already captured in the ATS. Prompt fields override these when
        // HR supplies a different number at issue time (merge order below).
        offered_ctc:      offer.offerCtc != null ? fmtCurrency(offer.offerCtc) : '',
        offered_ctc_raw:  offer.offerCtc ?? 0,
        proposed_joining: offer.joiningDate ? fmtDate(offer.joiningDate) : '',

        is_candidate: true,
    };
};

// ─── Letter context (letterhead, signatories, reference number, prompt answers) ─

/**
 * Renders the org's registered-address block.
 *
 * Organization stores only a flat `Address` string — there are no city/state/pincode
 * fields — so a profile may override the whole block with its own markup. That also
 * covers the common cases where the registered address differs from the work address,
 * and differs per legal entity in a group. (Decision O4 in the plan doc.)
 *
 * INLINE STYLES ONLY: every frontend render path calls DOMPurify with no config, which
 * strips <style> blocks entirely.
 */
const hexColor = (v) => (isHexColor(v) ? v : '');

const buildAddressBlock = (org, ab = {}) => {
    // `overrideHtml` is markup BY DESIGN (an admin composing a custom letterhead), so it
    // is passed through. Everything else below is PLAIN TEXT from org fields that HR can
    // edit, and it is concatenated into markup — so it must be escaped.
    //
    // This is not theoretical: the composed letter is rendered in an `iframe srcdoc`
    // (plan §6) specifically to bypass DOMPurify's <style> stripping, and a same-origin
    // srcdoc iframe EXECUTES SCRIPTS. Unescaped, an org's `Address` field would be
    // stored XSS against every employee who opens a letter, with no sanitiser in the
    // path by design. Escape at build time instead.
    let inner;
    if (ab.useOrgAddress === false) {
        inner = safe(ab.overrideHtml);
    } else {
        const lines = [];
        if (org.Address) lines.push(esc(org.Address));
        const contact = [];
        if (ab.showPhone !== false && org.phone) contact.push(esc(org.phone));
        if (ab.showEmail !== false && org.OrganizationMail) contact.push(esc(org.OrganizationMail));
        if (ab.showWebsite !== false && org.website) contact.push(esc(org.website));
        if (contact.length) lines.push(contact.join(' | '));

        const ids = [];
        if (ab.showGst && org.gstNo) ids.push(`GSTIN: ${esc(org.gstNo)}`);
        if (ab.showCin && org.CIN) ids.push(`CIN: ${esc(org.CIN)}`);
        if (ab.showPan && org.PAN) ids.push(`PAN: ${esc(org.PAN)}`);
        if (ids.length) lines.push(ids.join(' | '));

        inner = lines.length
            ? lines.map(l => `<div style="font-size:10pt;line-height:1.4;">${l}</div>`).join('')
            : '';
    }
    if (!inner) return '';

    // Presentation wrapper — lets a plain typed address sit on a coloured bar / be
    // centred / go bold with no HTML authoring required. `text-align` and `color` are
    // inherited CSS properties, so they cascade into the per-line divs above without
    // those divs needing their own styling.
    const styles = [`text-align:${ALIGNMENTS.includes(ab.alignment) ? ab.alignment : 'left'}`];
    const bg = hexColor(ab.backgroundColor);
    const fg = hexColor(ab.textColor);
    if (bg) styles.push(`background:${bg}`, 'padding:2mm 3mm');
    if (fg) styles.push(`color:${fg}`);
    if (ab.bold) styles.push('font-weight:bold');
    return `<div style="${styles.join(';')};">${inner}</div>`;
};

/**
 * Structured "Text" header banner (header.mode === 'text') — the no-HTML-required path
 * to a coloured/bold/centred company-name line. Alignment is shared with the logo mode
 * (header.alignment); colour/weight/size are per-banner.
 *
 * `useOrgName` / `useOrgIdentifiers` read the org actually issuing the letter (`org`, the
 * SAME parameter buildAddressBlock reads its GST/PAN/CIN from) — never the profile's own
 * organizationID. That is what lets one profile saved on a GROUP org be shared by every
 * child company and still print each child's own registered name and GSTIN/PAN, instead
 * of stamping one hardcoded name on every child's letters.
 */
const buildHeaderText = (header, org) => {
    const t = header.text || {};
    const line1 = t.useOrgName !== false ? esc(org.name) : esc(t.line1);

    // GSTIN/PAN conventionally sit at opposite ends of one line, not centred together as
    // one string — a <table> left/right split, the same technique renderRefDate already
    // uses for ref-left/date-right (LetterComposer.service.js), not flexbox: this markup
    // is rasterized by html2canvas for the stored PDF, and table cells are the layout
    // primitive already proven to survive that pipeline.
    let left = '';
    let right = '';
    if (t.useOrgIdentifiers) {
        left = org.gstNo ? `GSTIN - ${esc(org.gstNo)}` : '';
        const rightParts = [];
        if (org.PAN) rightParts.push(`PAN - ${esc(org.PAN)}`);
        if (org.CIN) rightParts.push(`CIN - ${esc(org.CIN)}`);
        right = rightParts.join('   ');
    } else {
        left = esc(t.line2Left);
        right = esc(t.line2Right);
    }
    const hasLine2 = left || right;
    if (!line1 && !hasLine2) return '';

    const align = ALIGNMENTS.includes(header.alignment) ? header.alignment : 'left';
    const color = hexColor(t.color) || '#111111';
    const size = Number.isFinite(t.fontSizePt) ? t.fontSizePt : 16;
    const weight = t.bold !== false ? 'font-weight:bold;' : '';
    const subSize = Math.round(size * 0.6);

    const l1 = line1
        ? `<div style="text-align:${align};color:${color};${weight}font-size:${size}pt;">${line1}</div>`
        : '';
    // Explicit choice, not inferred from what's filled in: 'split' always prints
    // left/right at opposite ends (one side blank if only one is set); 'single' always
    // joins them into one line that follows the same Alignment as the company name — so
    // filling BOTH GSTIN and PAN under 'single' still centres them together as one line.
    const l2 = !hasLine2
        ? ''
        : t.line2Layout === 'single'
            ? `<div style="text-align:${align};color:${color};font-size:${subSize}pt;margin-top:1mm;">${[left, right].filter(Boolean).join('   ')}</div>`
            : `<table style="width:100%;border-collapse:collapse;color:${color};font-size:${subSize}pt;margin-top:1mm;">
  <tr>
    <td style="text-align:left;vertical-align:top;border:none;padding:0;">${left}</td>
    <td style="text-align:right;vertical-align:top;border:none;padding:0;">${right}</td>
  </tr>
</table>`;
    return `${l1}${l2}`;
};

/**
 * Footer HTML, presentation-wrapped — same no-HTML-required pattern as buildAddressBlock,
 * so content moved into the footer (e.g. a relocated address bar) doesn't need the author
 * to hand-write inline styles to centre it, colour it or put it on a background bar.
 */
const buildFooterHtml = (footer = {}) => {
    if (footer.mode !== 'html') return '';
    const inner = safe(footer.html);
    if (!inner) return '';

    const styles = [`text-align:${ALIGNMENTS.includes(footer.alignment) ? footer.alignment : 'left'}`];
    const bg = hexColor(footer.backgroundColor);
    const fg = hexColor(footer.textColor);
    if (bg) styles.push(`background:${bg}`, 'padding:2mm 3mm');
    if (fg) styles.push(`color:${fg}`);
    if (footer.bold) styles.push('font-weight:bold');
    return `<div style="${styles.join(';')};">${inner}</div>`;
};

/**
 * The two prompt-field keys an increment letter uses to carry a salary STRUCTURE.
 *
 * Well-known keys, in the same way `offered_ctc` already is: a letter type declares them,
 * the resolver knows what they mean, and the annexure block prints them. Naming them here
 * rather than sniffing the field list keeps "which field is the revised structure?" a
 * stated fact instead of a guess about ordering.
 */
const INCREMENT_PREVIOUS_KEY = 'previous_structure';
const INCREMENT_REVISED_KEY = 'revised_structure';

/**
 * Old-structure-vs-revised-structure annexure for an increment letter.
 *
 * WHERE THE NUMBERS COME FROM, in order. Both routes are supported deliberately: a company
 * that runs its increments through the Salary Revision module should never retype them,
 * and a company that has not (yet) recorded them there must still be able to issue the
 * letter. Typed answers win, because they are what the person issuing the letter decided.
 *
 *   revised  ← typed `revised_structure`  → else the employee's SalaryRevision.newSalarySets
 *   previous ← typed `previous_structure` → else SalaryRevision.oldSalarySets
 *                                         → else the employee's current salary master
 *
 * A ROW THAT IS ZERO ON BOTH SIDES IS DROPPED. These structures carry components that only
 * apply to part of the workforce — Children Education / Hostel Allowance are paid above a
 * salary threshold — and printing "0" against them on everyone else's letter states a
 * benefit that is not part of their package. A component that is zero on ONE side is kept:
 * that is an allowance the increment added or removed, which is exactly what the letter is
 * about.
 *
 * Never throws: an annexure that cannot be built collapses (`increment_available` false)
 * and the letter still issues.
 */
const resolveIncrementContext = async ({ orgID, employeeID, letterType, promptValues, currency }) => {
    const empty = {
        increment_available: false,
        increment_rows: [],
        increment_old_total_monthly: '', increment_old_total_annual: '',
        increment_new_total_monthly: '', increment_new_total_annual: '',
    };

    // Only letters that declare the revised-structure field are increment letters. Without
    // this gate every letter would pay for the queries below.
    const declares = (letterType?.promptFields || []).some(f => f.key === INCREMENT_REVISED_KEY);
    if (!declares || !orgID) return empty;

    try {
        // [{ salarySetId, monthly }] as typed on the issue form, or [{ set, amount }] as
        // stored on a SalaryRevision / Salary master. One shape out: Map<setId, monthly>.
        const toMap = (list) => {
            const map = new Map();
            for (const row of (Array.isArray(list) ? list : [])) {
                const id = row?.salarySetId || row?.set;
                const amount = Number(row?.monthly ?? row?.amount);
                if (id && Number.isFinite(amount)) map.set(String(id), amount);
            }
            return map;
        };

        let previous = toMap(promptValues?.[INCREMENT_PREVIOUS_KEY]);
        let revised = toMap(promptValues?.[INCREMENT_REVISED_KEY]);

        if ((!previous.size || !revised.size) && employeeID) {
            const { SalaryRevision } = await import('../models/SalaryRevision.model.js');
            const revision = await SalaryRevision.findOne({ employee: employeeID })
                .sort({ effectiveFrom: -1 }).lean();
            if (revision) {
                if (!previous.size) previous = toMap(revision.oldSalarySets);
                if (!revised.size) revised = toMap(revision.newSalarySets);
            }
        }

        // Last resort for the OLD side only: what the employee is on today. There is no
        // equivalent fallback for the revised side — inventing the new structure is exactly
        // the thing this letter must never do.
        if (!previous.size && employeeID) {
            const current = await Salary.findOne({ employee: employeeID }).sort({ year: -1, month: -1 }).lean();
            if (current) previous = toMap(current.salarySets);
        }

        if (!revised.size) return empty;

        // PRICED THROUGH THE SAME SERVICE THE REVISED ANNEXURE USES, on both sides. Summing
        // the components by hand here would compare an old GROSS against a new CTC — two
        // different bases — and print an increment percentage that is simply wrong. The
        // employer's PF/ESI and gratuity come from the company's own StatutoryConfig, so
        // both sides are costed exactly as payroll costs them.
        const toComponents = (map) => [...map].map(([salarySetId, monthly]) => ({ salarySetId, monthly }));
        const [oldBk, newBk] = await Promise.all([
            previous.size
                ? breakupFromComponents({ organizationID: orgID, components: toComponents(previous) }).catch(() => ({ ok: false }))
                : Promise.resolve({ ok: false }),
            breakupFromComponents({ organizationID: orgID, components: toComponents(revised) }).catch(() => ({ ok: false })),
        ]);
        if (!newBk.ok) return empty;

        const money = (n) => fmtCurrency(n, currency);
        const hasOld = !!oldBk.ok && oldBk.ctcAnnual > 0;

        // Whole percent: a letter states "12%", not "12.37%". Rounded to one decimal only
        // when the rounding would otherwise read as a different number.
        let percent = '';
        if (hasOld && newBk.ctcAnnual > oldBk.ctcAnnual) {
            const raw = ((newBk.ctcAnnual - oldBk.ctcAnnual) / oldBk.ctcAnnual) * 100;
            percent = `${Math.round(raw * 10) / 10}%`;
        }

        return {
            increment_available: true,
            increment_has_previous: hasOld,
            increment_old_ctc_annual:    hasOld ? money(oldBk.ctcAnnual) : '',
            increment_old_ctc_monthly:   hasOld ? money(oldBk.ctcMonthly) : '',
            increment_old_gross_monthly: hasOld ? money(oldBk.grossMonthly) : '',
            increment_old_gross_annual:  hasOld ? money(oldBk.grossAnnual) : '',
            increment_new_ctc_annual:    money(newBk.ctcAnnual),
            increment_new_ctc_monthly:   money(newBk.ctcMonthly),
            increment_new_gross_monthly: money(newBk.grossMonthly),
            increment_new_gross_annual:  money(newBk.grossAnnual),
            increment_percent: percent,
        };
    } catch {
        // A structure problem must not stop a letter being issued.
        return empty;
    }
};

/**
 * Resolves everything a LETTER needs that a payslip does not: the letterhead (brand
 * profile), the signatory slots, the reference number, and the prompt-field answers.
 *
 * Opt-in (`includeLetter`) so payslip/tax-slip renders don't pay for these queries.
 *
 * Signatories are addressed by SLOT, never by person: a template says
 * {{signatory_primary.name}}, so replacing the signing authority is a config edit and
 * touches no template. A slot with no configured signatory resolves to an empty object,
 * and Handlebars renders {{signatory_primary.name}} as "" — the block simply disappears.
 */
const resolveLetterContext = async ({
    orgID,
    // Who the letter is for. Needed by the increment annexure, which falls back to the
    // employee's OWN recorded revision / salary master when the structure was not typed.
    employeeID = null,
    letterTypeID = null,
    brandProfileID = null,
    promptValues = {},
    referenceNumber = '',
    currency = 'INR',
}) => {
    if (!orgID) return {};

    const org = await Organization.findById(orgID)
        .select('letterConfig name shortName Address phone OrganizationMail website gstNo CIN PAN brandLogo logo parentOrganization')
        .lean();
    if (!org) return {};

    const cfg = org.letterConfig || {};

    // NOTE: these lookups deliberately do NOT swallow errors.
    // They used to end in `.catch(() => null)`, which made a transient DB failure
    // indistinguishable from "not configured": the letter rendered with no letterhead
    // and no signatories, and was then issued and stored as the letter of record. A
    // letterhead-less legal letter must be a loud failure, not a quiet one — the caller
    // wraps issuance and marks the letter failed rather than persisting a broken one.
    // `profile` is reassigned below by the inheritance fallback.
    let [letterType, profile] = await Promise.all([
        letterTypeID
            ? LetterType.findById(letterTypeID).select('key label promptFields policy').lean()
            : Promise.resolve(null),
        // Explicit profile → the org's default → none (bare body, no letterhead).
        (brandProfileID || cfg.defaultBrandProfileId)
            ? DocumentBrandProfile.findById(brandProfileID || cfg.defaultBrandProfileId).lean()
            : Promise.resolve(null),
    ]);

    // A configured letterhead that no longer exists is a misconfiguration, not an
    // absence — surface it instead of silently printing a bare letter.
    if ((brandProfileID || cfg.defaultBrandProfileId) && !profile) {
        throw new Error('Configured letterhead (DocumentBrandProfile) not found — letter cannot be composed');
    }

    // ── Letterhead inheritance: own → nearest ancestor → system default ──
    // Only when NOTHING is configured here; a configured-but-missing profile still
    // throws above. Two reasons this is not optional:
    //   • Every other inheritable setting in this codebase resolves child→parent
    //     (resolveInheritedOrgString for branding, resolveInheritedOrgFlag for policy), so
    //     a subsidiary silently printing letters with no letterhead while its parent has
    //     one contradicts the rest of the product.
    //   • The seeded system letterhead is deliberately `isDefault: false`, so out of the
    //     box EVERY org resolved to letterhead_mode 'none' — no logo, no address — on
    //     letters that are legal documents.
    let resolvedProfile = profile;
    if (!resolvedProfile) {
        const ancestorIds = await fetchAncestorOrganizationIds(orgID);
        for (const ancestorId of ancestorIds) {
            const ancestor = await Organization.findById(ancestorId)
                .select('letterConfig.defaultBrandProfileId').lean();
            const inheritedId = ancestor?.letterConfig?.defaultBrandProfileId;
            if (!inheritedId) continue;
            resolvedProfile = await DocumentBrandProfile.findById(inheritedId).lean();
            if (resolvedProfile) break;
        }
    }
    if (!resolvedProfile) {
        resolvedProfile = await DocumentBrandProfile
            .findOne({ isSystemDefault: true, active: { $ne: false } })
            .lean();
    }
    profile = resolvedProfile;

    // ── Letterhead ──
    const header = profile?.header || {};
    let letterhead_logo = '';
    if (header.mode === 'logo') {
        if (header.logoSource === 'upload') {
            letterhead_logo = safe(header.logoDataUri);
        } else if (header.logoSource === 'logo') {
            letterhead_logo = safe(org.logo);
        } else {
            letterhead_logo = (org.brandLogo && org.brandLogo.trim())
                ? org.brandLogo
                : await resolveInheritedOrgString(org.parentOrganization, 'brandLogo', '');
        }
        // The org's logo fields hold a STORED REFERENCE ("azure:<key>" / "/uploads/…"),
        // which no <img> can load — and the letter is rasterized in the browser by
        // html2canvas, which cannot authenticate to a private blob. Left as a ref, the
        // letterhead is simply blank on every issued letter, silently. Inline it.
        // (Already-inline data-URIs and public URLs pass straight through.)
        letterhead_logo = await readAsDataUri(letterhead_logo);
    }

    // ── Signatory slots ──
    // Own org's signatories if set, else the nearest ancestor's (utils/letterScope.js
    // resolveEffectiveSignatories — the SAME function LetterConfig.controller.js uses to
    // decide what the settings page shows, so "what you'd see configured" and "what
    // actually prints" can never disagree). Previously this read `cfg.signatories`
    // directly — exact-org only — so a child org with nothing configured silently fell
    // all the way through to the generic unnamed "Authorised Signatory" line
    // (renderSignatureRow's fallback below) even when its Group parent had a real one.
    const signatoryScopeOrgIds = await resolveLetterScopeOrgIds(orgID);
    const { signatories: effectiveSignatories } = await resolveEffectiveSignatories(signatoryScopeOrgIds);

    // A signatory with an empty appliesToLetterTypes applies to every letter type.
    const applicable = (Array.isArray(effectiveSignatories) ? effectiveSignatories : [])
        .filter(s => {
            const restrict = s.appliesToLetterTypes || [];
            if (!restrict.length) return true;
            if (!letterTypeID) return false;
            return restrict.map(String).includes(String(letterTypeID));
        })
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

    const slotObj = (s) => (s ? {
        name: safe(s.name),
        designation: safe(s.designation),
        signature: safe(s.signatureImage),
        has_signature: !!(s.signatureImage && s.signatureImage.trim()),
    } : { name: '', designation: '', signature: '', has_signature: false });

    const bySlot = {};
    for (const s of applicable) {
        if (!bySlot[s.slot]) bySlot[s.slot] = s;   // first by order wins the slot
    }

    // ── Auto-sourced answers ──
    // A prompt field carrying an `autoSource` names configuration this company already
    // maintains (working hours, the weekly off) — so the letter READS it rather than
    // printing whatever was typed on the form, or the hardcoded string that used to ship
    // as its default. Resolved per org with the WorkingHours master's own child→parent
    // inheritance, so a child company prints its own week and one without prints the
    // group's. A typed answer still wins: this only fills blanks.
    //
    // Skipped entirely unless this letter type declares one, so the other letter types pay
    // nothing for the lookup.
    const promptFieldList = letterType?.promptFields || [];
    let effectivePromptValues = promptValues || {};
    if (promptFieldList.some(f => isAutoSource(f?.autoSource))) {
        const { values: autoValues } = await resolveAutoSourceValues(orgID);
        effectivePromptValues = applyAutoSourceDefaults(promptFieldList, effectivePromptValues, autoValues);
    }

    // ── Prompt answers → merge fields ──
    // Typed formatting so a template prints "₹12,00,000" and "01 Aug 2026" without any
    // arithmetic or formatting logic in the template itself (templates stay dumb).
    const fieldTypes = Object.fromEntries(
        promptFieldList.map(f => [f.key, f.type || 'text'])
    );

    // An `employee`-typed answer STORES an Employee _id and RENDERS the person's name, so
    // a manager named on a legal letter is a real link to a real record rather than a
    // hand-typed string that can be misspelled or go stale. Resolved in ONE query for all
    // such fields — a letter type may declare several (reporting_to, approved_by, …).
    const employeeAnswerKeys = Object.keys(effectivePromptValues || {})
        .filter(k => (fieldTypes[k] || 'text') === 'employee'
            && /^[a-f\d]{24}$/i.test(String(effectivePromptValues[k] || '').trim()));
    const employeeAnswers = new Map();
    if (employeeAnswerKeys.length) {
        const ids = [...new Set(employeeAnswerKeys.map(k => String(effectivePromptValues[k]).trim()))];
        const rows = await Employee.find({ _id: { $in: ids } })
            .select('firstname lastname empCode designation')
            .populate('designation', 'name')
            .lean();
        for (const r of rows) employeeAnswers.set(String(r._id), r);
    }

    const promptCtx = {};
    for (const [k, v] of Object.entries(effectivePromptValues || {})) {
        if (v === undefined || v === null || v === '') { promptCtx[k] = ''; continue; }
        const type = fieldTypes[k] || 'text';
        if (type === 'employee') {
            const raw = String(v).trim();
            const isId = /^[a-f\d]{24}$/i.test(raw);
            const emp = employeeAnswers.get(raw);
            // Three cases, in order:
            //  • a resolvable id  → the person's CURRENT name
            //  • a legacy free-text answer (this field was `text` before, and old
            //    IssuedLetter.promptValues still hold typed names) → passed through, so
            //    re-rendering an old letter never blanks a name it printed before
            //  • an id that no longer resolves → '' rather than a raw ObjectId on a legal
            //    document — the same "blank beats wrong" rule as the letterhead logo
            promptCtx[k] = emp
                ? `${safe(emp.firstname)} ${safe(emp.lastname)}`.trim()
                : (isId ? '' : safe(v));
            promptCtx[`${k}_id`] = isId ? raw : '';
            promptCtx[`${k}_code`] = safe(emp?.empCode);
            promptCtx[`${k}_designation`] = safe(emp?.designation?.name);
        } else if (type === 'currency') {
            const n = Number(v);
            promptCtx[k] = Number.isFinite(n) ? fmtCurrency(n, currency) : safe(v);
            promptCtx[`${k}_raw`] = Number.isFinite(n) ? n : 0;
            promptCtx[`${k}_words`] = Number.isFinite(n) ? toWordsCapitalized(n) : '';
        } else if (type === 'date') {
            promptCtx[k] = fmtDate(v);
            promptCtx[`${k}_raw`] = v;
        } else if (type === 'boolean') {
            promptCtx[k] = !!v;
        } else {
            promptCtx[k] = safe(v);
        }
    }

    // ── Derived CTC annexure ──
    // An offer or appointment letter states a CTC for someone who usually has NO salary
    // master yet (a candidate, a new joiner), so the component break-up has to be derived
    // from that CTC using the org's own SalarySet structure and StatutoryConfig.
    //
    // Computed only when a CTC was actually captured, so no other letter pays for the two
    // queries. Never throws: a letter must still issue when the salary structure is not
    // configured — the design falls back to the single CTC row, and `ctc_breakup_note`
    // carries the reason so the Issue screen can warn BEFORE anything is numbered.
    let ctcCtx = {
        ctc_breakup_available: false,
        ctc_breakup_note: '',
        ctc_rows: [], ctc_employer_rows: [], ctc_deduction_rows: [],
        ctc_gross_monthly: '', ctc_gross_annual: '',
        ctc_total_monthly: '', ctc_total_annual: '',
        ctc_net_monthly: '',
        // CTC + a CONTRACTUAL/ANNUAL bonus (the letter type's `bonus_amount` prompt field,
        // resolved into `promptCtx` below like any other currency field) — never folded
        // into `ctc_total_annual` itself, so the CTC row keeps meaning "the recurring
        // package" even on a letter that also states a bonus. See salaryAnnexure's
        // `showBonus` (LetterComposer.service.js) for where this prints.
        ctc_total_with_bonus_annual: '',
    };
    // Whichever `salaryComponents`-typed field this letter type declares. Entered amounts
    // WIN over derivation: they are what the company decided to pay, whereas a derived
    // split is an inference from a total. Derivation is the fallback for letters that only
    // captured a CTC.
    //
    // An INCREMENT letter declares TWO structure fields — the previous one and the revised
    // one — so "the first salaryComponents field" is no longer a safe way to pick. The
    // annexure must always price the REVISED structure; pricing the previous one would
    // print the employee's OLD package as their new one, which is the worst possible
    // failure for this letter and would look perfectly plausible on the page.
    const componentsKey = promptFieldList
        .find(f => f.type === 'salaryComponents' && f.key === INCREMENT_REVISED_KEY)?.key
        ?? promptFieldList.find(f => f.type === 'salaryComponents')?.key;
    const enteredComponents = componentsKey ? effectivePromptValues?.[componentsKey] : null;

    const ctcAnswer = Number(effectivePromptValues?.offered_ctc);
    if (Array.isArray(enteredComponents) && enteredComponents.length) {
        try {
            const bk = await breakupFromComponents({ organizationID: orgID, components: enteredComponents });
            if (bk.ok) {
                const money = (n) => fmtCurrency(n, currency);
                ctcCtx = {
                    ctc_breakup_available: true,
                    ctc_breakup_note: '',
                    ctc_rows:           bk.rows.filter(r => r.monthly > 0).map(r => ({ label: safe(r.label), monthly: money(r.monthly), annual: money(r.annual) })),
                    ctc_employer_rows:  bk.employerContributions.map(r => ({ label: safe(r.label), monthly: money(r.monthly), annual: money(r.annual) })),
                    ctc_deduction_rows: bk.deductions.map(r => ({ label: safe(r.label), kind: safe(r.kind), is_tds: r.kind === 'tds', monthly: money(r.monthly), annual: money(r.annual) })),
                    ctc_gross_monthly:  money(bk.grossMonthly),
                    ctc_gross_annual:   money(bk.grossAnnual),
                    ctc_total_monthly:  money(bk.ctcMonthly),
                    ctc_total_annual:   money(bk.ctcAnnual),
                    ctc_net_monthly:    money(bk.netMonthly),
                    ctc_net_annual:     money(bk.netMonthly * 12),
                    ctc_total_with_bonus_annual: money(bk.ctcAnnual + (promptCtx.bonus_amount_raw || 0)),
                };
                // The letter states the CTC that the entered components actually add up to,
                // so a stale `offered_ctc` typed earlier can never contradict the table
                // printed directly beneath it.
                promptCtx.offered_ctc = money(bk.ctcAnnual);
                promptCtx.offered_ctc_raw = bk.ctcAnnual;
                promptCtx.offered_ctc_words = toWordsCapitalized(bk.ctcAnnual);
            } else {
                ctcCtx.ctc_breakup_note = safe(bk.reason);
            }
        } catch (e) {
            ctcCtx.ctc_breakup_note = `The salary break-up could not be priced: ${e.message}`;
        }
    } else if (Number.isFinite(ctcAnswer) && ctcAnswer > 0) {
        try {
            const bk = await deriveCtcBreakup({ organizationID: orgID, annualCtc: ctcAnswer });
            if (bk.ok) {
                const money = (n) => fmtCurrency(n, currency);
                ctcCtx = {
                    ctc_breakup_available: true,
                    ctc_breakup_note: '',
                    ctc_rows:           bk.rows.filter(r => r.monthly > 0).map(r => ({ label: safe(r.label), monthly: money(r.monthly), annual: money(r.annual) })),
                    ctc_employer_rows:  bk.employerContributions.map(r => ({ label: safe(r.label), monthly: money(r.monthly), annual: money(r.annual) })),
                    ctc_deduction_rows: bk.deductions.map(r => ({ label: safe(r.label), kind: safe(r.kind), is_tds: r.kind === 'tds', monthly: money(r.monthly), annual: money(r.annual) })),
                    ctc_gross_monthly:  money(bk.grossMonthly),
                    ctc_gross_annual:   money(bk.grossAnnual),
                    ctc_total_monthly:  money(bk.ctcMonthly),
                    ctc_total_annual:   money(bk.ctcAnnual),
                    ctc_net_monthly:    money(bk.netMonthly),
                    ctc_net_annual:     money(bk.netMonthly * 12),
                    ctc_total_with_bonus_annual: money(bk.ctcAnnual + (promptCtx.bonus_amount_raw || 0)),
                };
            } else {
                ctcCtx.ctc_breakup_note = safe(bk.reason);
            }
        } catch (e) {
            // A structure problem must not stop a letter being issued.
            ctcCtx.ctc_breakup_note = `The salary break-up could not be derived: ${e.message}`;
        }
    }

    // ── Increment annexure (old structure vs revised structure) ──
    const incrementCtx = await resolveIncrementContext({
        orgID, employeeID, letterType, promptValues: effectivePromptValues, currency,
    });

    // ── Page setup ──
    // The composer (services/LetterComposer.service.js) emits a page wrapper that reads
    // these, so page size / margins / typography stay a BRAND PROFILE setting rather than
    // being frozen into each template's composed HTML at save time. A system-default
    // letter design therefore renders at each org's own page setup.
    const page = profile?.page || {};
    // Printable widths in mm. Letter and Legal share a width; only the height differs,
    // and the flow layout never pins a height.
    const PAGE_WIDTH_MM = { A4: 210, Letter: 216, Legal: 216 };
    // Heights matter only for full-page stationery, which needs the sheet drawn at its real
    // proportions even when the letter is three lines long.
    const PAGE_HEIGHT_MM = { A4: 297, Letter: 279, Legal: 356 };
    const pageSize = PAGE_WIDTH_MM[page.size] ? page.size : 'A4';
    const m = page.marginsMm || {};
    const mv = (v, fallback) => (Number.isFinite(v) ? v : fallback);

    return {
        // Page setup
        page_size:        pageSize,
        page_width:       `${PAGE_WIDTH_MM[pageSize]}mm`,
        page_height:      `${PAGE_HEIGHT_MM[pageSize]}mm`,
        page_padding:     `${mv(m.top, 20)}mm ${mv(m.right, 18)}mm ${mv(m.bottom, 20)}mm ${mv(m.left, 18)}mm`,
        page_font_family: safe(page.fontFamily, 'Arial, Helvetica, sans-serif'),
        page_font_size:   `${mv(page.fontSizePt, 11)}pt`,
        page_line_height: String(mv(page.lineHeight, 1.5)),

        // Letterhead
        letterhead_logo,
        letterhead_logo_height: header.heightMm ? `${header.heightMm}mm` : '18mm',
        letterhead_alignment:   safe(header.alignment, 'left'),
        letterhead_html:        header.mode === 'html' ? safe(header.html)
                               : header.mode === 'text' ? buildHeaderText(header, org) : '',
        letterhead_show_rule:   header.showRule !== false,
        letterhead_mode:        safe(header.mode, 'none'),
        company_address_block:  buildAddressBlock(org, profile?.addressBlock || {}),
        footer_html:            buildFooterHtml(profile?.footer),
        footer_note:            safe(cfg.defaultFooterNote),
        watermark_enabled:      !!profile?.watermark?.enabled,
        watermark_text:         safe(profile?.watermark?.text),
        watermark_image:        safe(profile?.watermark?.imageDataUri),
        watermark_opacity:      profile?.watermark?.opacity ?? 0.08,
        watermark_full_page:    !!profile?.watermark?.fullPage,

        // Signatories, addressed by slot
        signatory_primary:   slotObj(bySlot.primary),
        signatory_secondary: slotObj(bySlot.secondary),
        signatory_witness:   slotObj(bySlot.witness),
        signatory_employee:  slotObj(bySlot.employee),
        has_signatories:     applicable.length > 0,

        // Letter identity
        reference_number: safe(referenceNumber),
        has_reference:    !!(referenceNumber && String(referenceNumber).trim()),
        letter_type_key:   safe(letterType?.key),
        letter_type_label: safe(letterType?.label),

        // Derived CTC annexure
        ...ctcCtx,

        // Increment annexure — old vs revised, component by component
        ...incrementCtx,

        // Prompt-field answers (may be overwritten by explicit caller overrides)
        ...promptCtx,
    };
};

// ─── Payroll context ──────────────────────────────────────────────────────────

/**
 * Resolves salary context from the latest SalaryCalculation for an employee.
 * If salaryCalcID is provided, uses that specific calculation (for payslip generation).
 *
 * @param {string} employeeID
 * @param {string|null} salaryCalcID — specific SalaryCalculation _id (optional)
 * @param {string} currency
 */
const resolvePayrollContext = async (employeeID, salaryCalcID = null, currency = 'INR') => {
    if (!employeeID) return {};

    // ── Row shapes — shared by BOTH the calculation path and the salary-master fallback.
    // `amount` stays a formatted string (existing templates depend on it). rate/monthly/
    // arrear/total/num are RAW ROUNDED NUMBERS for statement-style templates, which print
    // them plainly ("41958", not "₹41,958.00"). Keeping ONE definition for both paths is
    // deliberate: when the fallback had its own shape, template previews rendered empty
    // component cells while live payroll rendered fine.
    // `proRateFactor` is OPTIONAL and additive: callers that don't pass it (e.g. the
    // salary-master fallback below, which has no attendance data at all) get factor 1,
    // so `actual === earned` there — same "don't fabricate what we don't know" rule the
    // rest of this fallback already follows. Mirrors the built-in "Default Layout"
    // React view's own actual/earned math (SalarySlipPreview.jsx) so a Handlebars port
    // of that layout shows the SAME prorated figures, not a re-derived approximation.
    const earningRow = (label, amt, proRateFactor = 1) => {
        const a = Number(amt || 0);
        const n = Math.round(a);
        // Overtime / Extra-Work-Pay are already actuals-based — never pro-rated further,
        // exactly like the built-in layout's exemption for these two component names.
        const isActualsBased = label === 'Overtime Pay' || label === 'Extra Work Pay (Off-Day/Holiday)';
        // `amt` comes from buildPayslipLines, which reads salarySetsBreakdown[].amount — that
        // is ALREADY this month's pro-rated earning. So it IS the EARNED figure; multiplying
        // it by the factor again pro-rated a second time (a 0.5-day LOP on ₹35,500 printed
        // ACTUAL 34,927 / EARNED 34,364 instead of ACTUAL 35,500 / EARNED 34,927). ACTUAL is
        // the contracted full-month amount, i.e. the earned figure un-pro-rated. Overtime and
        // extra-work pay are actuals by nature — never pro-rated, so both columns match.
        const earnedRaw = a;
        const actualRaw = (isActualsBased || !(proRateFactor > 0)) ? a : a / proRateFactor;
        return {
            label, amount: fmtCurrency(a, currency), raw: a, rate: n, monthly: n, arrear: 0, total: n,
            actual: fmtCurrency(actualRaw, currency), actual_num: Math.round(actualRaw), actual_raw: actualRaw,
            earned: fmtCurrency(earnedRaw, currency), earned_num: Math.round(earnedRaw),
            // UNROUNDED, so a layout can print paise ("7,475.56") the way the built-in view
            // does. `*_num` stays rounded for the statement layouts that print whole rupees.
            earned_raw: earnedRaw,
        };
    };
    const deductionRow = (label, amt) => {
        const a = Number(amt || 0);
        return { label, amount: fmtCurrency(a, currency), raw: a, num: Math.round(a) };
    };
    const sumCols = (rows) => rows.reduce((a, e) => {
        a.rate += e.rate || 0; a.monthly += e.monthly || 0;
        a.arrear += e.arrear || 0; a.total += e.total || 0;
        a.actual_num += e.actual_num || 0; a.earned_num += e.earned_num || 0;
        a.actual_raw += e.actual_raw || 0; a.earned_raw += e.earned_raw || 0;
        return a;
    }, { rate: 0, monthly: 0, arrear: 0, total: 0, actual_num: 0, earned_num: 0, actual_raw: 0, earned_raw: 0 });
    // Plain Indian-formatted amount, no currency symbol — "7,475.56". What the built-in
    // "Default Layout" view prints (its formatCurrency is Intl decimal, not currency style).
    const fmtPlain = (n) => {
        try {
            return new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
                .format(Number(n || 0));
        } catch { return Number(n || 0).toFixed(2); }
    };

    // The built-in layout prints EARNINGS and DEDUCTIONS as two halves of ONE table, pairing
    // earnings[i] with deductions[i] on a shared row, and pads the body to 10 rows so a short
    // slip keeps the same box height. Handlebars can neither zip two arrays nor count, so the
    // zipped+padded body is resolved here and a layout just iterates `slip_rows`.
    const zipSlipRows = (earnRows, dedRows, minRows = 10) => {
        const count = Math.max(earnRows.length, dedRows.length, minRows);
        return Array.from({ length: count }, (_, i) => {
            const e = earnRows[i];
            const d = dedRows[i];
            return {
                earning_label:    e ? e.label : '',
                earning_actual:   e ? fmtPlain(e.actual_raw) : '',
                earning_earned:   e ? fmtPlain(e.earned_raw) : '',
                deduction_label:  d ? d.label : '',
                deduction_amount: d ? fmtPlain(d.raw) : '',
            };
        });
    };

    // NOTE: these deliberately do NOT populate a `salaryID`. SalaryCalculation has no such
    // path (verified against the model — it carries `salarySetsBreakdown` instead), and
    // Mongoose 8 throws `Cannot populate path 'salaryID'` under its default strictPopulate.
    // That made EVERY live (non-mock) render fail — payslip, letter, any real-data preview —
    // while the mock-data paths that most previews use sailed through, which is why it
    // survived unnoticed. The legacy fallback it was feeding is restored below, from the
    // Salary master, and only when it is actually needed.
    let calc = null;
    if (salaryCalcID) {
        calc = await SalaryCalculation.findById(salaryCalcID).lean();
    } else {
        // No explicit calculation (e.g. the template preview) → use the employee's most
        // recent processed payroll, so a preview shows REAL figures (pay period, earnings,
        // net pay) instead of a structure-only stub with a blank month and zero totals.
        calc = await SalaryCalculation.findOne({ employee: employeeID })
            .sort({ year: -1, month: -1 })
            .lean();
    }

    // ── Fallback: employee has NO processed payroll at all → build from the Salary master
    //    (their configured Salary Sets). The structure/components are real; there is no
    //    pay period, so period-specific fields stay empty rather than being invented.
    if (!calc) {
        const salary = await Salary.findOne({ employee: employeeID })
            .sort({ createdAt: -1 })
            .populate('salarySets.set')
            .lean();
        if (!salary) return {};

        const salarySetConfigs = await SalarySet.find({
            _id: { $in: (salary.salarySets || []).map(s => s.set?._id || s.set) }
        }).lean();
        const configMap = new Map(salarySetConfigs.map(c => [String(c._id), c]));
        const typeOf = (s) => configMap.get(String(s.set?._id || s.set))?.type;
        const nameOf = (s, d) => safe(configMap.get(String(s.set?._id || s.set))?.name, d);

        const earnings = (salary.salarySets || [])
            .filter(s => typeOf(s) === 'Earning')
            .map(s => earningRow(nameOf(s, 'Earning'), s.amount || s.value));
        const deductionsList = (salary.salarySets || [])
            .filter(s => typeOf(s) === 'Deduction')
            .map(s => deductionRow(nameOf(s, 'Deduction'), s.amount || s.value));

        const grossSalary = earnings.reduce((sum, e) => sum + e.raw, 0);
        const totalDeduct = deductionsList.reduce((sum, d) => sum + d.raw, 0);
        const netSalary   = grossSalary - totalDeduct;

        return {
            basic_pay:          fmtCurrency(salary.basicpay, currency),
            gross_salary:       fmtCurrency(grossSalary || salary.basicpay, currency),
            total_deductions:   fmtCurrency(totalDeduct || salary.deductions, currency),
            net_salary:         fmtCurrency(netSalary || salary.netpay, currency),
            net_salary_words:   toWordsCapitalized(netSalary || salary.netpay),
            ctc:                fmtCurrency((salary.basicpay + (salary.bonuses || 0)) * 12, currency),
            pay_month:          '',
            pay_year:           '',
            total_working_days: 0,
            present_days:       0,
            days_in_month:      0,
            earnings:           earnings,
            deductions:         deductionsList,

            // Statement-template shape — MUST mirror the calculation path below.
            earnings_totals:      sumCols(earnings),
            gross_salary_num:     Math.round(grossSalary),
            total_deductions_num: Math.round(totalDeduct),
            net_salary_num:       Math.round(netSalary),
            final_payable_num:    Math.round(netSalary),
            net_pay_num:          Math.round(netSalary),
            net_pay_words:        toWordsCapitalized(netSalary),
            total_salary_num:     Math.round(netSalary),
            net_salary_plus_extras_num: Math.round(netSalary),
            arrear_amount_num:        0,
            reimbursement_amount_num: 0,
            has_reimbursement: false,
            has_arrear:        false,
            has_extra_pay:     false,
            pay_days:   0,
            month_days: 0,
            lop_days:   0,

            // Unrounded variants — same shape as the calculation path above.
            gross_salary_raw:         grossSalary,
            total_deductions_raw:     totalDeduct,
            net_pay_raw:              netSalary,
            reimbursement_amount_raw: 0,
            arrear_amount_raw:        0,
            total_salary_raw:         netSalary,
            reimbursements:           [],
            slip_rows:                zipSlipRows(earnings, deductionsList),
        };
    }

    const monthNames = ['January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December'];

    // Use salarySetsBreakdown from SalaryCalculation (includes statutory rows added by statutoryEngine)
    // Fall back to salarySets master record when breakdown is absent (legacy calculations)
    const hasBreakdown = Array.isArray(calc.salarySetsBreakdown) && calc.salarySetsBreakdown.length > 0;

    // The legacy fallback source. Loaded ONLY when the calculation predates
    // salarySetsBreakdown, so the normal path costs no extra queries.
    let salaryMaster = null;
    if (!hasBreakdown) {
        salaryMaster = await Salary.findOne({ employee: employeeID })
            .sort({ createdAt: -1 })
            .populate('salarySets.set')
            .lean();
    }

    // Rows come from utils/payslipLines.js — the SAME builder the built-in "Default Layout"
    // React view is served by (SalarySlipData.controller.js). Reading salarySetsBreakdown
    // directly here (as this used to) silently dropped everything the controller adds on top
    // of it — Absent/LWP, late penalty, loan EMIs and ALL statutory deductions (PF/ESI/PT/
    // LWF/TDS) — so a template-rendered slip understated deductions against the built-in one.
    // 'with' correction is the mode an actually-issued/downloaded slip uses.
    const lines = buildPayslipLines({
        salaryCalculation: calc,
        employeeSalary: salaryMaster,
        correctionMode: 'with',
    });

    const proRateFactor = lines.effectiveProRateFactor;
    const effectivePaidDays = lines.effectivePaidDays;

    const earningsSource = lines.earnings.map(e => earningRow(safe(e.name), e.amount, proRateFactor));
    const deductionsSource = lines.deductions.map(d => deductionRow(safe(d.name), d.amount));

    const netSalary = Number(calc.netPay || calc.netSalary || 0);
    // The ACTUAL payout for the period (pro-rated). The built-in slip uses this as "net";
    // reimbursement + arrears sit on top of it (see total_salary_num below).
    const netPayValue = Number(lines.netSalary ?? calc.finalPayableSalary ?? netSalary);
    const reimbRaw = Number(calc.reimbursementAmount || 0);
    const arrearRaw = Number(calc.arrearAmount || 0);
    const reimbNum = Math.round(reimbRaw);
    const arrearNum = Math.round(arrearRaw);

    // Column totals for the earnings table footer (Rate | Monthly | Arrear | Total).
    const earningsTotals = sumCols(earningsSource);
    const deductionsTotalRaw = deductionsSource.reduce((s, d) => s + (d.raw || 0), 0);
    const deductionsTotalNum = Math.round(deductionsTotalRaw);

    // Per-item reimbursement lines, mirroring the built-in view's footer breakdown
    // (one row per claim, taxable ones flagged) instead of a single lumped amount.
    const reimbursements = (calc.reimbursementBreakdown || []).map(item => ({
        label: safe(item.title || item.category).toUpperCase(),
        raw: Number(item.amount || 0),
        amount: fmtCurrency(item.amount || 0, currency),
        is_taxable: !!item.isTaxable,
    }));

    return {
        basic_pay:          fmtCurrency(calc.basicSalary || salaryMaster?.basicpay, currency),
        gross_salary:       fmtCurrency(calc.grossSalary, currency),
        total_deductions:   fmtCurrency(calc.totalDeductions, currency),
        net_salary:         fmtCurrency(netSalary, currency),
        net_salary_words:   toWordsCapitalized(netSalary),
        ctc:                fmtCurrency(calc.annualCTC || (Number(salaryMaster?.basicpay || 0) * 12), currency),
        pay_month:          monthNames[(calc.month || 1) - 1] || '',
        pay_year:           String(calc.year || ''),
        total_working_days: Number(calc.totalWorkingDays || 0),
        present_days:       Number(calc.presentDays || 0),
        days_in_month:      Number(calc.totalDaysInMonth || 0),
        earnings:           earningsSource,
        deductions:         deductionsSource,
        reimbursement_amount: fmtCurrency(calc.reimbursementAmount || 0, currency),
        arrear_amount:        fmtCurrency(calc.arrearAmount || 0, currency),
        final_payable:        fmtCurrency(calc.finalPayableSalary || netSalary, currency),

        // ── Plain-number variants for statement-style templates ──────────────
        earnings_totals:      earningsTotals,
        gross_salary_num:     Math.round(Number(calc.grossSalary || 0)),
        total_deductions_num: deductionsTotalNum,
        net_salary_num:       Math.round(netSalary),
        final_payable_num:    Math.round(netPayValue),
        arrear_amount_num:    arrearNum,
        reimbursement_amount_num: reimbNum,
        pay_days:             effectivePaidDays,
        month_days:           Number(calc.totalDaysInMonth || 0),
        lop_days:             Number(calc.lopDays || 0),

        // ── UNROUNDED variants ───────────────────────────────────────────────
        // The built-in "Default Layout" prints paise (7,475.56 / 13,198.67). A port of it
        // must read these, not the rounded *_num fields, or every row is off by up to ₹1
        // and the columns visibly stop adding up against the same slip's other layout.
        gross_salary_raw:         lines.grossSalary,
        total_deductions_raw:     deductionsTotalRaw,
        net_pay_raw:              netPayValue,
        reimbursement_amount_raw: reimbRaw,
        arrear_amount_raw:        arrearRaw,
        total_salary_raw:         netPayValue + reimbRaw + arrearRaw,
        reimbursements,
        // Earnings|deductions zipped onto shared rows and padded to 10 — the built-in
        // "Default Layout" body, ready to iterate.
        slip_rows:            zipSlipRows(earningsSource, deductionsSource),

        // Net pay + words as a SELF-CONSISTENT pair for statement layouts. Uses
        // finalPayableSalary (the actual pro-rated payout) — the same base the built-in
        // slip treats as net. `net_salary`/`net_salary_words` above are left untouched so
        // existing templates keep their current behaviour.
        net_pay_num:          Math.round(netPayValue),
        net_pay_words:        toWordsCapitalized(netPayValue),
        // Mirrors the built-in slip's footer architecture: reimbursement + arrears are
        // ADDED ON TOP of net pay (they are not inside finalPayableSalary). Without these
        // a statement template would silently under-report the actual payout.
        total_salary_num:     Math.round(netPayValue) + reimbNum + arrearNum,
        // Deprecated alias of total_salary_num. It used to be based on calc.netPay, on the
        // belief that this was the built-in "Default Layout" view's total-salary base — it
        // is not: that view uses finalPayableSalary in "with correction" mode, so the alias
        // printed a DIFFERENT (higher, un-pro-rated) total than the very layout it claimed
        // to mirror. Kept only so already-saved org templates that reference it keep working.
        net_salary_plus_extras_num: Math.round(netPayValue) + reimbNum + arrearNum,
        has_reimbursement:    reimbNum !== 0,
        has_arrear:           arrearNum !== 0,
        has_extra_pay:        (reimbNum !== 0 || arrearNum !== 0),
    };
};

// ─── HR context ───────────────────────────────────────────────────────────────

const resolveHRContext = async (hrID) => {
    if (!hrID) return {};
    const hr = await HumanResources.findById(hrID).select('firstname lastname email').lean();
    if (!hr) return {};
    return {
        hr_name:  `${safe(hr.firstname)} ${safe(hr.lastname)}`.trim(),
        hr_email: safe(hr.email),
    };
};

// ─── Resignation / lifecycle context ─────────────────────────────────────────

const resolveResignationContext = async (employeeID) => {
    if (!employeeID) return {};
    const res = await Resignation.findOne({
        employee: employeeID,
        status: { $in: ['Accepted', 'Relieved'] }
    }).sort({ updatedAt: -1 }).lean();

    if (!res) return {};
    return {
        last_working_day: fmtDate(res.confirmedLastDay || res.proposedLastDay),
        relief_date:      fmtDate(res.confirmedLastDay || res.proposedLastDay),
    };
};

// ─── Leave-balance context ────────────────────────────────────────────────────

// Reuses the SAME canonical computation as the leave-balance endpoint
// (utils/leaveBalanceList.js) — no duplicated leave logic. Returns a payslip-ready
// array: per leave type { type, opening, availed, closing }.
const resolveLeaveContext = async (employeeID, orgID) => {
    if (!employeeID) return { leave_balance: [] };
    try {
        const { getEmployeeLeaveBalanceList } = await import('../utils/leaveBalanceList.js');
        const { result } = await getEmployeeLeaveBalanceList({ employeeId: employeeID, callerOrgId: orgID });
        const leave_balance = (result || []).map(r => ({
            type:    safe(r.name),
            opening: Number(r.openingBalance || 0).toFixed(2),
            availed: Number(r.availed || 0).toFixed(2),
            closing: Number(r.remaining || 0).toFixed(2),
        }));
        return { leave_balance };
    } catch (err) {
        // Never fail a document render because leave data is unavailable — but do not
        // fail silently either, or a blank leave table looks like "zero balance".
        console.error('[VariableResolver] leave_balance resolution failed:', err.message);
        return { leave_balance: [] };
    }
};

// ─── Tax-slip context ─────────────────────────────────────────────────────────

// Only resolved for Tax Slip templates (opt-in via `includeTax`) — the computation
// spans the whole FY and is far heavier than a payslip render needs.
// Delegates entirely to utils/taxSlipEngine.js (which itself reuses computeForm16Figures).
const resolveTaxContext = async (employeeID, salaryCalcID) => {
    if (!employeeID || !salaryCalcID) return {};
    try {
        const calc = await SalaryCalculation.findById(salaryCalcID).select('month year').lean();
        if (!calc) return {};
        const { computeTaxSlipData } = await import('../utils/taxSlipEngine.js');
        const tax = await computeTaxSlipData({
            employeeId: employeeID,
            month: calc.month,
            year: calc.year,
        });
        return tax ? { tax } : {};
    } catch (err) {
        // A blank tax slip is indistinguishable from "no tax due" — log loudly.
        console.error('[VariableResolver] tax-slip resolution failed:', err.message);
        return {};
    }
};

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Resolve all variables for a given employee and optional references.
 *
 * @param {Object} params
 * @param {string}      params.employeeID     — Required. Target employee.
 * @param {string}      params.orgID          — Organisation ID (for company details).
 * @param {string|null} params.hrID           — HR who is generating (for signatory fields).
 * @param {string|null} params.salaryCalcID   — SalaryCalculation _id for payslip templates.
 * @param {string|null} params.resignationID  — Resignation _id (for experience letter).
 * @param {string}      params.currency       — ISO currency code, default 'INR'.
 * @param {Object}      params.overrides      — Caller-supplied overrides (highest priority).
 * @returns {Promise<Object>} flat Handlebars context
 */
export const resolveVariables = async ({
    employeeID,
    orgID,
    hrID       = null,
    salaryCalcID  = null,
    currency   = 'INR',
    includeTax = false,
    overrides  = {},
    // ── Letter issuance (opt-in; see Docs/LETTER_TEMPLATE_ENGINE_PLAN.md) ──
    // includeLetter adds the letterhead / signatory-slot / reference-number block.
    // candidateID (or jobApplicationID) makes the SUBJECT a candidate rather than an
    // employee — this is what allows an offer letter to be issued to someone who has
    // no Employee record yet.
    includeLetter    = false,
    candidateID      = null,
    jobApplicationID = null,
    letterTypeID     = null,
    brandProfileID   = null,
    promptValues     = {},
    referenceNumber  = '',
}) => {
    // The document is ABOUT the employee, so company details (name/address/logo/signatory)
    // must come from the EMPLOYEE's employer org — not the caller's. This matters twice:
    //   • Admin has no req.ORGID at all → callers pass null → company block rendered blank.
    //   • HR at a parent company previewing a CHILD-org employee would otherwise stamp the
    //     parent's name/logo onto that employee's payslip.
    // Falls back to the passed orgID (e.g. mock previews with no employee).
    let effectiveOrgID = orgID || null;
    if (employeeID) {
        try {
            const empOrg = await Employee.findById(employeeID).select('organizationID').lean();
            if (empOrg?.organizationID) effectiveOrgID = String(empOrg.organizationID);
        } catch { /* keep the passed orgID */ }
    }

    // Resolve all data sources in parallel — avoids serial waterfall queries
    const [empCtx, orgCtx, payrollCtx, hrCtx, resignCtx, leaveCtx, taxCtx, candCtx, letterCtx] = await Promise.all([
        resolveEmployeeContext(employeeID),
        resolveOrgContext(effectiveOrgID),
        resolvePayrollContext(employeeID, salaryCalcID, currency),
        resolveHRContext(hrID),
        resolveResignationContext(employeeID),
        resolveLeaveContext(employeeID, effectiveOrgID),
        includeTax ? resolveTaxContext(employeeID, salaryCalcID) : Promise.resolve({}),
        (candidateID || jobApplicationID)
            ? resolveCandidateContext(candidateID, jobApplicationID)
            : Promise.resolve({}),
        includeLetter
            ? resolveLetterContext({
                orgID: effectiveOrgID, employeeID,
                letterTypeID, brandProfileID, promptValues, referenceNumber, currency,
            })
            : Promise.resolve({}),
    ]);

    const today = new Date();
    const monthNames = ['January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December'];

    const documentCtx = {
        letter_date:    fmtDate(today),
        effective_date: fmtDate(today),
        current_month:  monthNames[today.getMonth()],
        current_year:   String(today.getFullYear()),
    };

    // Merge order: employee → org → payroll → hr → resignation → document → caller overrides
    // Later keys overwrite earlier ones — overrides always win
    //
    // Placement of the two letter blocks is deliberate:
    //  • candCtx sits AFTER empCtx so that, for a candidate-subject letter, the candidate's
    //    name/designation win the shared subject keys. (For an employee-subject letter
    //    candCtx is {} and changes nothing.)
    //  • letterCtx sits after both so HR's prompt-field answers beat the ATS's stored
    //    figures — if HR types a revised CTC at issue time, that is the number printed.
    const merged = {
        ...empCtx,
        ...candCtx,
        ...orgCtx,
        ...payrollCtx,
        ...hrCtx,
        ...resignCtx,
        ...leaveCtx,
        ...taxCtx,
        ...documentCtx,
        ...letterCtx,
        ...overrides,
    };

    // Strip internal raw fields (prefixed with _) before passing to Handlebars
    for (const key of Object.keys(merged)) {
        if (key.startsWith('_')) delete merged[key];
    }

    return merged;
};

/**
 * Build a mock context with realistic placeholder values.
 * Used for the preview screen when "Use mock data" is toggled on.
 */
export const buildMockContext = () => ({
    employee_name:       'Ravi Kumar',
    employee_firstname:  'Ravi',
    employee_lastname:   'Kumar',
    employee_code:       'AKS-ENG-001',
    employee_email:      'ravi.kumar@company.com',
    employee_contact:    '+91 9876543210',
    designation:         'Software Engineer',
    department:          'Engineering',
    joining_date:        '01 April 2024',
    gender:              'Male',
    pan_number:          'ABCDE1234F',
    uan_number:          '100123456789',
    epf_number:          'KA/BNG/00123/000/001',
    esi_number:          '1234567890',
    bank_account_number: '12345678901',
    bank_name:           'HDFC Bank',
    experience_years:    '2 years 3 months',
    company_name:        'DigitalBrandAI Technologies Pvt Ltd',
    company_address:     '123 Tech Park, Bangalore, KA 560001',
    company_email:       'hr@digitalbrandai.com',
    gst_number:          '29ABCDE1234F1Z5',
    hr_name:             'Priya Sharma',
    hr_email:            'priya.sharma@digitalbrandai.com',
    // Mock figures are internally consistent: 65,000 gross − 2,488 deductions = 62,512 net
    // (+ 5,000 reimbursement = 67,512 total). Keep them adding up — the statement templates
    // print the component rows AND the totals side by side, so any mismatch is visible.
    basic_pay:           '₹50,000.00',
    gross_salary:        '₹65,000.00',
    total_deductions:    '₹2,488.00',
    net_salary:          '₹62,512.00',
    net_salary_words:    'Sixty Two Thousand Five Hundred Twelve Rupees Only',
    ctc:                 '₹7,80,000.00',
    pay_month:           'March',
    pay_year:            '2026',
    total_working_days:  26,
    present_days:        24,
    days_in_month:       31,
    // NOTE: statement-style templates read the plain-number columns
    // (rate/monthly/arrear/total on earnings, num on deductions). Keep these in sync
    // with resolvePayrollContext's earningRow()/deductionRow() shapes, or the mock
    // preview renders empty cells while live data renders fine.
    earnings: [
        { label: 'Basic Pay', amount: '₹50,000.00', raw: 50000, rate: 50000, monthly: 50000, arrear: 0, total: 50000, actual: '₹50,000.00', actual_num: 50000, actual_raw: 50000, earned: '₹50,000.00', earned_num: 50000, earned_raw: 50000 },
        { label: 'HRA',       amount: '₹15,000.00', raw: 15000, rate: 15000, monthly: 15000, arrear: 0, total: 15000, actual: '₹15,000.00', actual_num: 15000, actual_raw: 15000, earned: '₹15,000.00', earned_num: 15000, earned_raw: 15000 },
    ],
    deductions: [
        { label: 'Provident Fund (PF)',   amount: '₹1,800.00', raw: 1800,  num: 1800 },
        { label: 'ESI',                   amount: '₹487.50',   raw: 487.5, num: 488 },
        { label: 'Professional Tax (PT)', amount: '₹200.00',   raw: 200,   num: 200 },
    ],
    reimbursement_amount: '₹5,000.00',
    arrear_amount:        '₹0.00',
    final_payable:        '₹63,200.00',
    ifsc_code:            'HDFC0001234',
    bank_branch:          'Koramangala, Bangalore',
    letter_date:      '04 April 2026',
    effective_date:   '01 April 2026',
    current_month:    'April',
    current_year:     '2026',
    last_working_day: '30 April 2026',
    relief_date:      '30 April 2026',
    // Payslip presentation (payslipConfig-driven)
    location:            'Bangalore',
    leaving_date:        '',
    pf_account_number:   'KA/BNG/00123/000/001',
    tax_regime:          'New',
    company_logo:        '',
    signatory_name:        'Priya Sharma',
    signatory_designation: 'HR Manager',
    signatory_signature:   '',
    system_generated_note: true,
    system_generated_note_text: DEFAULT_SYSTEM_NOTE,
    show_leave_balance:  true,
    show_uan:            true,
    show_pf_number:      true,
    show_esi_number:     true,
    show_bank_account:   true,
    show_ytd_block:      true,
    show_tax_computation:true,
    show_loan_details:   true,
    total_salary_label:  'Total Salary',
    leave_balance: [
        { type: 'Casual or Sick Leave', opening: '6.00', availed: '1.00', closing: '5.00' },
        { type: 'Earned Leave',         opening: '31.25', availed: '0.00', closing: '32.50' },
    ],
    earnings_totals:      { rate: 65000, monthly: 65000, arrear: 0, total: 65000, actual_num: 65000, earned_num: 65000, actual_raw: 65000, earned_raw: 65000 },
    gross_salary_num:     65000,
    total_deductions_num: 2488,
    net_salary_num:       62512,
    final_payable_num:    62512,
    arrear_amount_num:    0,
    reimbursement_amount_num: 5000,
    pay_days:             31,
    month_days:           31,
    net_pay_num:          62512,
    net_pay_words:        'Sixty Two Thousand Five Hundred Twelve Rupees Only',
    total_salary_num:     67512,
    net_salary_plus_extras_num: 67512,
    lop_days:             0,
    has_reimbursement:    true,
    has_arrear:           false,
    has_extra_pay:        true,
    // Unrounded variants + footer rows — keep in sync with resolvePayrollContext, or the
    // "Default Layout (Editable)" preview renders blank amounts while live data renders fine.
    gross_salary_raw:         65000,
    total_deductions_raw:     2488,
    net_pay_raw:              62512,
    reimbursement_amount_raw: 5000,
    arrear_amount_raw:        0,
    total_salary_raw:         67512,
    reimbursements: [
        { label: 'TRAVEL', raw: 5000, amount: '₹5,000.00', is_taxable: false },
    ],
    slip_rows: [
        { earning_label: 'Basic Pay', earning_actual: '50,000.00', earning_earned: '50,000.00', deduction_label: 'Provident Fund (PF)', deduction_amount: '1,800.00' },
        { earning_label: 'HRA',       earning_actual: '15,000.00', earning_earned: '15,000.00', deduction_label: 'ESI',                 deduction_amount: '487.50' },
        { earning_label: '', earning_actual: '', earning_earned: '', deduction_label: 'Professional Tax (PT)', deduction_amount: '200.00' },
        ...Array.from({ length: 7 }, () => ({
            earning_label: '', earning_actual: '', earning_earned: '', deduction_label: '', deduction_amount: '',
        })),
    ],
    // ── Letter mock (resolved live only when includeLetter is set) ──
    // Kept in sync with resolveLetterContext / resolveCandidateContext. If these drift,
    // the editor preview renders empty signature and letterhead blocks while a live
    // issue renders fine — the exact failure mode called out in the payslip doc §11a.2.
    // Page setup — must mirror resolveLetterContext's page block, or the builder preview
    // lays out at different margins/typography than the issued letter.
    page_size:        'A4',
    page_width:       '210mm',
    page_height:      '297mm',
    page_padding:     '20mm 18mm 20mm 18mm',
    page_font_family: 'Arial, Helvetica, sans-serif',
    page_font_size:   '11pt',
    page_line_height: '1.5',
    letterhead_logo:        '',
    letterhead_logo_height: '18mm',
    letterhead_alignment:   'left',
    letterhead_html:        '',
    letterhead_show_rule:   true,
    letterhead_mode:        'logo',
    company_address_block:  '<div style="font-size:10pt;line-height:1.4;">1st Floor, Prestige Tech Park, Bengaluru 560103</div>'
                          + '<div style="font-size:10pt;line-height:1.4;">+91 80 4000 1234 | hr@example.com | www.example.com</div>',
    footer_html:            '',
    footer_note:            '',
    watermark_enabled:      false,
    watermark_text:         '',
    watermark_image:        '',
    watermark_opacity:      0.08,
    watermark_full_page:    false,
    signatory_primary:   { name: 'Priya Sharma', designation: 'HR Manager',        signature: '', has_signature: false },
    signatory_secondary: { name: 'Arun Menon',   designation: 'Director — People', signature: '', has_signature: false },
    signatory_witness:   { name: '',             designation: '',                  signature: '', has_signature: false },
    signatory_employee:  { name: '',             designation: '',                  signature: '', has_signature: false },
    has_signatories:     true,
    reference_number:    'ACME/OL/2026-27/0042',
    has_reference:       true,
    letter_type_key:     'offer',
    letter_type_label:   'Offer Letter',
    // Candidate-subject mock (an offer letter's recipient is not an Employee)
    candidate_name:   'Ravi Kumar',
    candidate_email:  'ravi.kumar@example.com',
    candidate_phone:  '+91 98765 43210',
    is_candidate:     false,
    // Derived CTC annexure — must mirror resolveLetterContext's ctcCtx block, or the
    // builder preview renders an empty annexure while a real issue renders a full one.
    ctc_breakup_available: true,
    ctc_breakup_note:      '',
    ctc_rows: [
        { label: 'Basic Pay', monthly: '₹50,000.00', annual: '₹6,00,000.00' },
        { label: 'HRA',       monthly: '₹20,000.00', annual: '₹2,40,000.00' },
        { label: 'Conveyance', monthly: '₹1,600.00', annual: '₹19,200.00' },
    ],
    ctc_employer_rows: [
        { label: 'Employer PF',      monthly: '₹1,800.00', annual: '₹21,600.00' },
        { label: 'PF Admin Charges', monthly: '₹75.00',    annual: '₹900.00' },
    ],
    ctc_deduction_rows: [
        { label: 'Provident Fund',   kind: 'pf',  is_tds: false, monthly: '₹1,800', annual: '₹21,600' },
        { label: 'Professional Tax', kind: 'pt',  is_tds: false, monthly: '₹200',   annual: '₹2,400' },
        { label: 'TDS',              kind: 'tds', is_tds: true,  monthly: '₹4,150', annual: '₹49,800' },
    ],
    ctc_gross_monthly: '₹71,600.00',
    ctc_gross_annual:  '₹8,59,200.00',
    ctc_total_monthly: '₹73,475.00',
    ctc_total_annual:  '₹8,81,700.00',
    ctc_net_monthly:   '₹69,600.00',
    ctc_net_annual:    '₹8,35,200.00',
    ctc_total_with_bonus_annual: '₹9,31,700.00',

    // Increment annexure — must mirror resolveIncrementContext, for the same reason as the
    // block above: a preview that shows an empty comparison would send someone looking for
    // a bug in a design that is fine.
    increment_available:         true,
    increment_has_previous:      true,
    increment_old_ctc_annual:    '₹7,80,000.00',
    increment_old_ctc_monthly:   '₹65,000.00',
    increment_old_gross_monthly: '₹63,400.00',
    increment_old_gross_annual:  '₹7,60,800.00',
    increment_new_ctc_annual:    '₹8,81,700.00',
    increment_new_ctc_monthly:   '₹73,475.00',
    increment_new_gross_monthly: '₹71,600.00',
    increment_new_gross_annual:  '₹8,59,200.00',
    increment_percent:           '13%',

    // Common prompt-field answers, formatted exactly as resolveLetterContext emits them
    offered_ctc:        '₹12,00,000.00',
    offered_ctc_raw:    1200000,
    offered_ctc_words:  'Twelve Lakh Rupees Only',
    // A CONTRACTUAL/ANNUAL bonus (currency-typed `bonus_amount` prompt field) — mocked so a
    // design with salaryAnnexure's `showBonus` on previews its bonus row instead of looking
    // broken (the row is gated on `bonus_amount_raw`, same §11a.2 drift as every other mock
    // above). ₹50,000 on top of the ₹8,81,700 CTC mock above = the ₹9,31,700 total mocked there.
    bonus_amount:       '₹50,000.00',
    bonus_amount_raw:   50000,
    bonus_amount_words: 'Fifty Thousand Rupees Only',
    bonus_payable_on:   'March 2027',
    proposed_joining:   '01 August 2026',
    probation_months:   '6',
    notice_period:      '30 days',
    // `reporting_to` is an `employee`-typed prompt: the id is stored, the NAME renders.
    // The _id/_code/_designation companions must be mocked too, or a design that prints
    // "reporting to X, <designation>" previews blank and issues fine (§11a.2 drift).
    reporting_to:             'Arun Menon',
    reporting_to_id:          '000000000000000000000000',
    reporting_to_code:        'EMP0007',
    reporting_to_designation: 'Director — People',
    // Prompt fields a letter type may declare. They are
    // resolved live from the issue-time answers, but the system letter DESIGNS reference
    // them — without a mock the builder preview would show blanks where the issued letter
    // shows content, which is precisely the §11a.2 drift this mock exists to prevent.
    work_location:        'Bengaluru',
    offer_valid_till:     '15 July 2026',
    actual_joining_date:  '01 August 2026',
    new_designation:      'Senior Software Engineer',
    new_grade:            'M2',
    transfer_to_location: 'Pune',
    transfer_reason:      'Project requirement at the client location',
    incident_date:        '18 March 2026',
    incident:             'Repeated late reporting to work without prior intimation.',
    expected_action:      'Report at the rostered shift start time with immediate effect.',
    allegation:           'Unauthorised absence from duty between 10 March 2026 and 14 March 2026.',
    reply_by:             '25 April 2026',
    termination_date:     '30 April 2026',
    termination_reason:   'Continued unsatisfactory performance despite counselling.',
    dues_note:            'Full and final settlement will be released within 45 days of the last working day.',
    addressed_to:         'The Branch Manager, Example Bank, Koramangala',
    purpose:              'a housing loan application',
    noc_purpose:          'the employee applying for a visitor visa',
    // Tax Slip mock (resolved live only for category 'Tax Slip')
    tax: {
        financialYear: '2026-27', regime: 'New',
        monthsProcessed: 3, monthsRemaining: 9,
        components: [
            { name: 'Basic', ytd: 150000, projected: 450000, exempted: 0, taxable: 600000 },
            { name: 'HRA',   ytd: 45000,  projected: 135000, exempted: 0, taxable: 180000 },
        ],
        totals: { ytd: 195000, projected: 585000, exempted: 0, taxable: 780000 },
        incomeUnderSalaryHeads: 780000,
        previousEmployerIncome: 0,
        otherIncome: 0,
        grossTotalIncome: 780000,
        standardDeduction: 75000,
        deduction80C: 0,
        chapterVIA: 0,
        monthWiseTDS: [
            { month: 4, year: 2026, tds: 0 }, { month: 5, year: 2026, tds: 0 }, { month: 6, year: 2026, tds: 0 },
            { month: 7, year: 2026, tds: 0 }, { month: 8, year: 2026, tds: 0 }, { month: 9, year: 2026, tds: 0 },
            { month: 10, year: 2026, tds: 0 }, { month: 11, year: 2026, tds: 0 }, { month: 12, year: 2026, tds: 0 },
            { month: 1, year: 2027, tds: 0 }, { month: 2, year: 2027, tds: 0 }, { month: 3, year: 2027, tds: 0 },
        ],
        hra: { actualRentPaid: 0, hraReceived: 180000, fiftyOrForty: 0, rentMinus10: 0, exemption: 0 },
        netTax: {
            netTaxableIncome: 705000, taxOnTotalIncome: 0, professionalTax: 0,
            surcharge: 0, marginalRelief: 0, cess: 0, tax: 22750, rebate87A: 22750,
            additionalTax: 0, netTax: 0, tdsTillMonth: 0, prevEmployerTDS: 0, tdsToBeDeducted: 0,
        },
    },
});

/**
 * KEYS THAT DESCRIBE THE COMPANY, NOT THE PERSON.
 *
 * Every one is produced by `resolveOrgContext` / `resolveLetterContext` from the
 * organisation's own records — its letterhead brand profile, its address, its authorised
 * signatories, its page setup. They are listed rather than inferred because
 * `buildPreviewContext` below has to treat them differently from everything else: for
 * these, the ORG'S REAL VALUE WINS EVEN WHEN IT IS EMPTY.
 *
 * That asymmetry is the whole point. A company whose letterhead prints no address block
 * must PREVIEW with no address block — falling back to the mock's plausible-looking
 * "1st Floor, Prestige Tech Park, Bengaluru 560103" would show a letterhead that company
 * has never had and will never send. For the person-and-money keys the opposite is true: a
 * blank is just an unanswered form, and the mock's placeholder is what makes the design
 * readable while it is being designed.
 */
export const LETTER_BRANDING_KEYS = [
    // Page setup (brand profile)
    'page_size', 'page_width', 'page_height', 'page_padding', 'page_font_family', 'page_font_size', 'page_line_height',
    // Letterhead, footer, watermark
    'letterhead_logo', 'letterhead_logo_height', 'letterhead_alignment', 'letterhead_html',
    'letterhead_show_rule', 'letterhead_mode', 'company_address_block',
    'footer_html', 'footer_note',
    'watermark_enabled', 'watermark_text', 'watermark_image', 'watermark_opacity', 'watermark_full_page',
    // Who signs
    'signatory_primary', 'signatory_secondary', 'signatory_witness', 'signatory_employee',
    'has_signatories',
    // Company identity
    'company_name', 'company_address', 'company_email', 'gst_number', 'company_logo',
];

/**
 * buildPreviewContext — sample PERSON, real COMPANY.
 *
 * THE BUG THIS FIXES. Every preview in the module (the block builder's live preview and the
 * gallery's per-letter render) rendered `buildMockContext()` and nothing else, so a company
 * that had designed its own letterhead previewed somebody else's: the mock's hardcoded
 * "DigitalBrandAI Technologies Pvt Ltd", "1st Floor, Prestige Tech Park, Bengaluru 560103", and a
 * pair of invented signatories. The one question a preview exists to answer — "is this what
 * we will send?" — was answered with a letter no tenant would ever issue, and a real
 * letterhead misconfiguration was invisible until an actual letter had been numbered and
 * filed.
 *
 * So the two halves are resolved from different places, each from the one that can be
 * right about it:
 *   • the COMPANY (letterhead, address, signatories, page setup) — resolved live for this
 *     org, through the SAME `resolveVariables` path issuance uses, including the
 *     letterhead's own→ancestor→system inheritance;
 *   • the PERSON and the money (name, designation, CTC, dates) — still mock, because a
 *     preview must not read an employee's salary or PAN, and because a design is being
 *     looked at before anyone has been chosen.
 *
 * Everything the org resolves NON-BLANK wins over the mock; branding keys win even blank
 * (see LETTER_BRANDING_KEYS). With no orgID this degrades to exactly the previous
 * behaviour — a pure mock — so a super-admin previewing with no company selected is
 * unaffected.
 *
 * @returns {Promise<Object>} a render context
 */
export const buildPreviewContext = async ({
    orgID          = null,
    letterTypeID   = null,
    brandProfileID = null,
    promptValues   = {},
    hrID           = null,
    currency       = 'INR',
} = {}) => {
    const mock = buildMockContext();
    if (!orgID) return mock;

    let real;
    try {
        real = await resolveVariables({
            employeeID: null,           // no person is being previewed — that is the point
            orgID, hrID, currency,
            includeLetter: true, letterTypeID, brandProfileID, promptValues,
        });
    } catch (e) {
        // A preview must still render when the company's letter config is broken — the
        // builder is often exactly where someone is on their way to FIXING it. The reason
        // is logged rather than swallowed silently.
        console.error('[buildPreviewContext] falling back to mock branding:', e.message);
        return mock;
    }

    const merged = { ...mock };
    for (const [k, v] of Object.entries(real)) {
        if (LETTER_BRANDING_KEYS.includes(k)) { merged[k] = v; continue; }
        // Anything else only overrides the mock when it actually says something: an
        // unanswered prompt field must leave the sample answer visible, or a designer
        // previewing an offer letter sees "a CTC of ." where the mock used to show a
        // formatted figure.
        const blank = v === undefined || v === null || v === ''
            || (Array.isArray(v) && v.length === 0);
        if (!blank) merged[k] = v;
    }
    return merged;
};
