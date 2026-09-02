/**
 * seedKanpekiLetters.js — create the letters the Kanpeki companies actually send, from
 * their own documents in `Letter Format - All Company/`.
 *
 * ⚠️ THESE ARE ORG-OWNED ROWS, NOT SYSTEM DEFAULTS. Every LetterType and Template written
 * here carries a real `organizationID` and `isSystemDefault: false`. That is not incidental:
 * the shipped 41-type catalog was deleted on 2026-08-18 and a boot-time purge
 * (utils/purgeRetiredLetterCatalog.js) now deletes any system letter type it finds. A row
 * written with `organizationID: null` here would be erased on the next restart.
 *
 * ── WHAT THE SOURCE DOCUMENTS ACTUALLY SHOW ─────────────────────────────────
 *
 * Reading all 16 files, the letters collapse to FOUR kinds, not the fifteen the folder
 * suggests — most files are the same letter issued to different people:
 *
 *   1. OFFER LETTER — two variants, not five.
 *      Impavido, Indebo, PPT and Perfeita share one 25-clause template verbatim (same
 *      Non-Compete, Confidentiality, Pandemic Policy and General wording). What differs
 *      between them is per-PERSON data — salary, joining date, working area — which is
 *      what prompt fields are for, not what separate designs are for.
 *      Packmen's is a genuinely different, shorter 16-clause letter (no Non-Compete, six-
 *      month probation instead of three), so it gets its own design.
 *   2. APPRAISAL / INCREMENT — one wording everywhere. The only per-company text is the
 *      company name and the HR phone, both of which are merge fields already.
 *   3. RELIEVING CUM EXPERIENCE — one wording everywhere.
 *   4. TERMINATION — the same shape in Indebo's, Perfeita's and Packmen's files.
 *      `Packman-TERMINATION.pdf` is NOT a template: it is ~15 real termination and warning
 *      emails to named employees. A standard letter is derived from their common shape
 *      rather than any individual one being copied.
 *
 * So: 4 letter types on the GROUP (every company inherits them), and 5 designs — 4 shared
 * on the group, plus Packmen's own offer letter, which outranks the group's for Packmen
 * only (utils/letterScope.js `pickDesignForType`).
 *
 * ── WHAT WAS DELIBERATELY NOT COPIED ────────────────────────────────────────
 *
 * The source files are real issued letters, so they are full of one person's data — Nidhi's
 * salary, Dipasha's dates, Akanksha's D.A. None of it is transcribed. Every such value is
 * either a merge field resolved from the employee record, or a prompt field asked at issue
 * time. Working hours and the weekly off are neither: they carry `autoSource`, so they are
 * read from each company's Working Hours master (config/letterAutoSources.js).
 *
 * USAGE
 *   node scripts/seedKanpekiLetters.js            # dry run — reports, writes nothing
 *   node scripts/seedKanpekiLetters.js --apply
 *   node scripts/seedKanpekiLetters.js --undo     # remove exactly what this script created
 */

import dotenv from 'dotenv';
dotenv.config();
import mongoose from 'mongoose';

const APPLY = process.argv.includes('--apply');
const UNDO = process.argv.includes('--undo');

// Every row this script writes is tagged, so --undo can remove precisely what it added and
// nothing a human has since authored alongside it.
const TAG = 'kanpeki-letter-seed';

const P = 'margin:0 0 4mm 0;text-align:justify;';

// ─── Blocks ───────────────────────────────────────────────────────────────────

const layout = (...blocks) => blocks.map((b, i) => ({ ...b, order: i, enabled: true }));
const block = (key, config = {}) => ({ key, config });

const letterhead = () => block('letterhead', { showAddress: true, showRule: true });
const refDate = () => block('refDate', { showRef: true, showDate: true, alignment: 'left' });
const body = () => block('body', { alignment: 'left' });
const footerNote = () => block('footerNote', { showProfileFooter: true, showOrgFooterNote: true });
const recipient = (fields) => block('recipient', {
    fields, showLabels: false, showSalutation: true, salutation: 'Dear',
});
const subject = (text) => block('subject', {
    text, showPrefix: true, bold: true, underline: false, alignment: 'left',
});
const terms = (title, clauses) => block('termsList', { title, ordered: true, clauses });
const signatures = (closing) => block('signatureRow', {
    slots: ['primary'], showImage: true, showDesignation: true, showLine: true, closing,
});
const acknowledgement = (text) => block('acknowledgementSlip', {
    text, showTearOff: true, nameLabel: 'Name', dateLabel: 'Date', signatureLabel: 'Signature',
});

// ─── Prompt fields ────────────────────────────────────────────────────────────

const f = (key, label, type, extra = {}) => ({ key, label, type, required: false, ...extra });

const BLANK_FOR_COMPANY_STANDARD = 'Leave blank to use this company’s standard';

/**
 * The offer letter's questions. `working_hours` and `weekly_off` are NOT questions — they
 * carry `autoSource`, so each company's Working Hours master answers them (child org's own,
 * else the group's) and the issue form shows them read-only.
 */
const OFFER_PROMPTS = [
    f('offered_salary', 'Gross Salary (monthly)', 'currency', { required: true, order: 1 }),
    f('work_area', 'Working Area', 'text', { order: 2, helpText: 'e.g. Delhi NCR, Nashik' }),
    f('date_of_joining', 'Date of Joining', 'date', { required: true, order: 3 }),
    f('working_hours', 'Working Hours', 'text', {
        order: 4, autoSource: 'workingHours.hours',
        helpText: 'Read from this company’s Working Hours — type only to override',
    }),
    f('weekly_off', 'Weekly Off', 'text', {
        order: 5, autoSource: 'workingHours.weeklyOff',
        helpText: 'Read from this company’s Working Hours — type only to override',
    }),
    // ⚠️ NO defaultValue ON ANY OF THESE FIVE, deliberately.
    //
    // Both offer designs hang off ONE letter type, so they share these prompt fields — and
    // therefore would share their defaults. But the two companies' policies differ: the
    // Kanpeki-standard letter is three months' probation and 60 days' F&F, Packmen's is six
    // and 30. A shared default of '3' filled the field before Packmen's own design fallback
    // could speak, so Packmen would have issued offers stating a three-month probation it
    // does not operate — silently, and on a signed legal document.
    //
    // Left blank, each design's own {{#if}}/{{else}} supplies its company's figure. A typed
    // answer still overrides both, which is the point of the field existing at all.
    f('probation_months', 'Probation (months)', 'number', { order: 6, helpText: BLANK_FOR_COMPANY_STANDARD }),
    f('notice_period', 'Notice Period (after confirmation)', 'text', { order: 7, helpText: BLANK_FOR_COMPANY_STANDARD }),
    f('fnf_days', 'Full & Final (working days)', 'number', { order: 8, helpText: BLANK_FOR_COMPANY_STANDARD }),
    f('retirement_age', 'Retirement Age (years)', 'number', { order: 9, helpText: BLANK_FOR_COMPANY_STANDARD }),
    f('jurisdiction_city', 'Jurisdiction (courts at)', 'text', { order: 10, helpText: BLANK_FOR_COMPANY_STANDARD }),
    f('da_rate', 'Daily Allowance', 'text', { order: 11, helpText: 'Leave blank if this role has no D.A.' }),
    f('responsibilities', 'Responsibilities', 'textarea', { order: 12 }),
];

const APPRAISAL_PROMPTS = [
    f('effective_date', 'Effective From', 'date', { required: true, order: 1 }),
    f('previous_salary', 'Previous Salary', 'currency', { required: true, order: 2 }),
    f('updated_salary', 'Updated Salary', 'currency', { required: true, order: 3 }),
    f('previous_da', 'Previous D.A.', 'currency', { order: 4, helpText: 'Leave blank if not applicable' }),
    f('updated_da', 'Updated D.A.', 'currency', { order: 5 }),
];

const RELIEVING_PROMPTS = [
    f('last_working_day', 'Relieved With Effect From', 'date', { required: true, order: 1 }),
    f('conduct_remark', 'Conduct Remark', 'textarea', {
        order: 2,
        defaultValue: 'During her/his working tenure she/he has been a hardworking, sincere and dedicated employee.',
    }),
];

const TERMINATION_PROMPTS = [
    f('termination_date', 'Termination Effective From', 'date', { required: true, order: 1 }),
    f('termination_reasons', 'Reasons', 'textarea', {
        required: true, order: 2,
        helpText: 'One reason per line — each becomes a numbered point.',
    }),
    f('additional_observation', 'Additional Observation', 'textarea', { order: 3 }),
];

// ─── Letter types (all created on the GROUP, so every company inherits them) ──

const LETTER_TYPES = [
    {
        key: 'offer_letter', label: 'Offer Letter', icon: 'FileSignature', order: 10,
        description: 'Issued to a selected candidate before joining.',
        subjectType: 'candidate', module: 'hiring',
        promptFields: OFFER_PROMPTS,
        numbering: { enabled: true, pattern: '{PREFIX}/OL/{FY}/{SEQ}', padding: 4, resetCycle: 'fy' },
    },
    {
        key: 'appraisal_letter', label: 'Appraisal / Increment Letter', icon: 'TrendingUp', order: 20,
        description: 'Confirms a salary revision and its effective date.',
        subjectType: 'employee', module: 'lifecycle',
        promptFields: APPRAISAL_PROMPTS,
        numbering: { enabled: true, pattern: '{PREFIX}/APP/{FY}/{SEQ}', padding: 4, resetCycle: 'fy' },
    },
    {
        key: 'relieving_experience', label: 'Relieving cum Experience Letter', icon: 'DoorOpen', order: 30,
        description: 'Relieves an employee and certifies their tenure and conduct in one letter.',
        subjectType: 'employee', module: 'lifecycle',
        promptFields: RELIEVING_PROMPTS,
        numbering: { enabled: true, pattern: '{PREFIX}/REL/{FY}/{SEQ}', padding: 4, resetCycle: 'fy' },
    },
    {
        key: 'termination_letter', label: 'Termination Letter', icon: 'UserX', order: 40,
        description: 'Terminates employment, stating the reasons relied on.',
        subjectType: 'employee', module: 'lifecycle',
        promptFields: TERMINATION_PROMPTS,
        numbering: { enabled: true, pattern: '{PREFIX}/TER/{FY}/{SEQ}', padding: 4, resetCycle: 'fy' },
    },
];

// ─── Designs ──────────────────────────────────────────────────────────────────

/** The 25-clause letter Impavido, Indebo, PPT and Perfeita all issue. */
const OFFER_CLAUSES_SHARED = [
    'Gross Salary — You will be paid a salary of {{offered_salary}} per month.{{#if da_rate}} Daily allowance: {{da_rate}}. Travel is extra, on actuals, and all travel and accommodation bookings are handled by the Travel Desk.{{/if}}{{#if working_hours}} Your working hours will be {{working_hours}}.{{/if}}{{#if weekly_off}} Your weekly off will ordinarily be {{weekly_off}}.{{/if}}',
    'Date of Joining — Your date of joining is {{date_of_joining}}.',
    'Salary Increase — An increase in your salary will be reviewed after 12 months from the date of joining, as per the policy of the Company. Increments will be on the basis of demonstrated results and effectiveness of performance during the period under review.',
    'Probation — You shall be on probation for a period of {{#if probation_months}}{{probation_months}}{{else}}three (3){{/if}} months from the date of joining. During this period your performance and conduct will be evaluated, and the Company reserves the right to terminate your employment without notice or compensation, or to extend the probation period at its discretion if your performance does not meet expectations.',
    'Confirmation — Upon successful completion of the probation period and a satisfactory performance review, you may be confirmed in writing as a permanent employee. Confirmation shall be at the sole discretion of the Company.',
    'Working Hours &amp; Location — Working hours shall be as per the policy notified from time to time. You may be transferred to any other location, branch or department in India or abroad at the discretion of the Company.',
    'Notice Period and Termination — Once confirmed, either party may terminate this agreement by giving {{#if notice_period}}{{notice_period}}{{else}}one (1) month{{/if}}’s written notice or salary in lieu thereof. In case of gross misconduct, breach of trust, misappropriation, breach of confidentiality or violation of Company policy, termination may be immediate, without notice or compensation. The Company reserves the right to place you on garden leave during the notice period.',
    'Duties and Responsibilities — You shall perform all responsibilities assigned to you diligently, in good faith and in the best interests of the Company. You shall not engage in any employment, business or occupation, whether part-time or full-time, outside the Company without prior written consent.{{#if responsibilities}} Responsibilities: {{responsibilities}}{{/if}}',
    'Code of Conduct — You are expected to maintain professional behaviour and integrity at all times; to refrain from misconduct, intoxication, harassment or misrepresentation to clients, partners, associates and affiliates; not to engage in unauthorised handling, misuse or dumping of products, samples or materials; and to comply strictly with all internal policies, including safety, hygiene, marketing and customer-interaction protocols. Any breach of this Code is a ground for termination of services without notice.',
    'Confidentiality — You shall not, during or after your employment, disclose, use or exploit any confidential or proprietary information relating to the Company, its products, formulations, clients, vendors or operations, without express written consent. This clause shall survive termination.',
    'Non-Compete &amp; Non-Solicitation — For a period of six (6) months after cessation of employment you shall not engage, directly or indirectly, in any business or employment competing with the Company in the field of beauty, cosmetics or skincare, and shall not solicit or attempt to solicit any employee, consultant, client, vendor or partner of the Company.',
    'Company Property — All assets, samples, equipment, documents, devices, promotional material and other items belonging to the Company shall be returned in good condition before your final settlement. Any loss or damage may be adjusted against dues payable to you.',
    'Full and Final Settlement — Before your exit all pending dues must be cleared, all Company property returned, and clearance obtained from the relevant departments. Final dues will be released only after these formalities are complete. Full and final settlement will be processed within {{#if fnf_days}}{{fnf_days}}{{else}}60{{/if}} working days.',
    'Data Privacy — You shall adhere to applicable data protection laws and Company policies in handling customer or employee data. Any breach or unauthorised disclosure will invite disciplinary action and potential legal consequences.',
    'Dispute Resolution &amp; Governing Law — This agreement shall be governed by Indian law. Any dispute arising shall be subject to the exclusive jurisdiction of the courts at {{#if jurisdiction_city}}{{jurisdiction_city}}{{else}}Dwarka, New Delhi{{/if}}. The Company may, at its discretion, refer any dispute to arbitration in accordance with the Arbitration and Conciliation Act, 1996.',
    'Leave — You will be governed by the current Leave Policy of the Company for permanent employees.',
    'Travel — Whenever you are required to undertake travel on Company work, you will be reimbursed travel expenses as per Company rules.',
    'Responsibilities — In view of your office, you must perform effectively to ensure results. Your performance will be reviewed as per the Company’s Performance Management System.',
    'Retirement Age — The normal retirement age for all employees is {{#if retirement_age}}{{retirement_age}}{{else}}60{{/if}} years.',
    'Conflict of Interest — You will not seek full-time or part-time employment with, or be involved in any way with, a competitor’s business activities, either directly or indirectly, during your employment with the Company and for a period of 12 months following cessation of your employment.',
    'Contract / Bond with Previous Employers — It will be your personal responsibility to discharge all obligations arising out of any contract or bond with previous employers.',
    'General — The above terms and conditions are based on Company policy, procedures and other rules and regulations currently applicable to the Company’s employees, and are subject to amendment and adjustment from time to time. This letter supersedes all prior discussions, representations and agreements. Any modification shall be in writing and signed by an authorised representative. If any provision is found unenforceable, the remainder shall continue to be valid.',
    'Pandemic Policy — If any government-enforced lockdown takes place, or the business is directly affected by any pandemic, the Company reserves the right to discontinue employment and/or withhold remuneration due for the affected period.',
];

/** Packmen's own, shorter letter. */
const OFFER_CLAUSES_PACKMEN = [
    'Gross Salary — You will be paid a salary of {{offered_salary}} per month.{{#if working_hours}} Your working hours will be {{working_hours}}.{{/if}}{{#if weekly_off}} Your weekly off will ordinarily be {{weekly_off}}.{{/if}}',
    'Date of Joining — Your date of joining is {{date_of_joining}}.',
    'Salary Increase — An increase in your salary will be reviewed after 12 months from the date of joining, as per the policy of the Company. Increments will be on the basis of demonstrated results and effectiveness of performance during the period under review.',
    'Probation Period — You will be on probation for a period of {{#if probation_months}}{{probation_months}}{{else}}six{{/if}} months from the date of your appointment. On satisfactory completion of the probation period you will be confirmed in service.',
    'Leave — You will be governed by the current Leave Policy of the Company for permanent employees.',
    'Travel — Whenever you are required to undertake travel on Company work, you will be reimbursed travel expenses as per Company rules.',
    'Responsibilities — In view of your office, you must perform effectively to ensure results. Your performance will be reviewed as per the Company’s Performance Management System.',
    'Retirement Age — The normal retirement age for all employees is {{#if retirement_age}}{{retirement_age}}{{else}}60{{/if}} years.',
    'Notice Period — While on probation, this appointment may be terminated by either side by giving seven days’ notice. On confirmation, this appointment may be terminated by either side by giving {{#if notice_period}}{{notice_period}}{{else}}one month{{/if}}’s notice, or salary in lieu of the notice period.',
    'Conflict of Interest — You will not seek full-time or part-time employment with, or be involved in any way with, a competitor’s business activities, either directly or indirectly, during your employment with the Company and for a period of 12 months following cessation of your employment.',
    'Confidential Information — You will not at any time, without the consent of the Company, disclose, divulge or make public — except under legal obligation — any information regarding the Company’s affairs, administration or research, whether confided to you or otherwise made known to you in the course of your service.',
    'Contract / Bond with Previous Employers — It will be your personal responsibility to discharge all obligations arising out of any contract or bond with previous employers.',
    'Full and Final Settlement — Full and final settlement will be processed within {{#if fnf_days}}{{fnf_days}}{{else}}30{{/if}} working days.',
    'General — The above terms and conditions are based on Company policy, procedures and other rules and regulations currently applicable to the Company’s employees, and are subject to amendment and adjustment from time to time.',
    'Pandemic Policy — If any government-enforced lockdown takes place, or the business is directly affected by any pandemic, the Company reserves the right to discontinue employment and/or withhold remuneration due for the affected period.',
];

const offerDesign = (name, clauses) => ({
    name,
    subject: 'Offer Letter',
    blocks: layout(
        letterhead(), refDate(),
        recipient(['name', 'designation']),
        subject('Offer Letter'),
        body(),
        terms('Terms and Conditions', clauses),
        signatures('Yours truly,'),
        acknowledgement('I accept the appointment on the terms and conditions stated above.'),
        footerNote(),
    ),
    bodyHtml:
        `<p style="${P}">This has reference to your application and the subsequent interviews you had with {{company_name}}. We are pleased to offer you the position of <strong>{{designation}}</strong>{{#if work_area}}, with working area <strong>{{work_area}}</strong>{{/if}}.</p>`
        + `<p style="${P}">Your employment will be governed by the terms and conditions set out below.</p>`,
});

const DESIGNS = [
    {
        typeKey: 'offer_letter', org: 'group',
        ...offerDesign('Offer Letter — Kanpeki Standard', OFFER_CLAUSES_SHARED),
    },
    {
        // Outranks the group's design for Packmen only — utils/letterScope.js pickDesignForType.
        typeKey: 'offer_letter', org: /^Packmen/i,
        ...offerDesign('Offer Letter — Packmen Exim', OFFER_CLAUSES_PACKMEN),
    },
    {
        typeKey: 'appraisal_letter', org: 'group',
        name: 'Appraisal / Increment Letter — Standard',
        subject: 'Salary Revision',
        blocks: layout(
            letterhead(), refDate(),
            recipient(['name', 'designation']),
            subject('Salary Revision'),
            body(),
            signatures('Best regards,'),
            footerNote(),
        ),
        bodyHtml:
            `<p style="${P}">We are pleased to inform you that you have been awarded a salary hike, effective <strong>{{effective_date}}</strong>. This increase is in recognition of your outstanding performance and your contribution to the company over the past year.</p>`
            + `<p style="margin:0 0 2mm 0;"><strong>Please check the details below</strong></p>`
            + `<p style="margin:0 0 1mm 0;">Previous Salary &mdash; {{previous_salary}}</p>`
            + `<p style="margin:0 0 1mm 0;">Updated Salary &mdash; {{updated_salary}}</p>`
            + `{{#if previous_da}}<p style="margin:0 0 1mm 0;">Previous D.A. &mdash; {{previous_da}}</p>{{/if}}`
            + `{{#if updated_da}}<p style="margin:0 0 4mm 0;">Updated D.A. &mdash; {{updated_da}}</p>{{/if}}`
            + `<p style="${P}">Your hard work, dedication and commitment to excellence have not gone unnoticed. You have consistently exceeded expectations and have been a valuable asset to our team.</p>`
            + `<p style="${P}">Please accept our sincerest congratulations on your well-deserved raise. We look forward to your continued success and contribution to the company.</p>`,
    },
    {
        typeKey: 'relieving_experience', org: 'group',
        name: 'Relieving cum Experience Letter — Standard',
        subject: 'Relieving cum Experience Letter',
        blocks: layout(
            letterhead(), refDate(),
            recipient(['name', 'code', 'designation']),
            subject('Relieving cum Experience Letter'),
            body(),
            signatures('Best regards,'),
            footerNote(),
        ),
        bodyHtml:
            `<p style="${P}">This is to certify that <strong>{{employee_name}}</strong> has worked with {{company_name}} as <strong>{{designation}}</strong> with effect from <strong>{{joining_date}}</strong>.{{#if conduct_remark}} {{conduct_remark}}{{/if}}</p>`
            + `<p style="${P}"><strong>{{employee_name}}</strong> is hereby relieved from official duties with effect from <strong>{{last_working_day}}</strong>.</p>`
            + `<p style="${P}">It is further certified that all dues have been cleared with the company, and that no claim exists on the employee’s behalf or on the company’s behalf any further.</p>`
            + `<p style="${P}">We wish every success for all future endeavours.</p>`,
    },
    {
        typeKey: 'termination_letter', org: 'group',
        name: 'Termination Letter — Standard',
        subject: 'Termination of Employment',
        blocks: layout(
            letterhead(), refDate(),
            recipient(['name', 'code', 'designation']),
            subject('Termination of Employment'),
            body(),
            signatures('Yours truly,'),
            footerNote(),
        ),
        bodyHtml:
            `<p style="${P}">This letter serves to inform you that your employment with {{company_name}} has been terminated with effect from <strong>{{termination_date}}</strong>.</p>`
            + `<p style="${P}">The decision to terminate your employment has been made for the following reasons:</p>`
            + `<p style="margin:0 0 4mm 0;padding:2mm 0 2mm 4mm;border-left:3px solid #999;">{{termination_reasons}}</p>`
            + `{{#if additional_observation}}<p style="${P}">{{additional_observation}}</p>{{/if}}`
            + `<p style="${P}">You are required to return all Company property in your possession and to complete the exit formalities. Your full and final settlement will be processed in accordance with Company policy.</p>`
            + `<p style="${P}">If you have any questions or concerns, please do not hesitate to reach out.</p>`,
    },
];

// ─── Run ──────────────────────────────────────────────────────────────────────

const main = async () => {
    await mongoose.connect(process.env.MONGODB_URI || process.env.MONGO_URI);
    const { LetterType } = await import('../models/LetterType.model.js');
    const { Template } = await import('../models/Template.model.js');
    const { Organization } = await import('../models/Organization.model.js');
    const { composeLetterHtml } = await import('../services/LetterComposer.service.js');

    console.log(`\n${UNDO ? '=== UNDO ===' : APPLY ? '=== APPLYING ===' : '=== DRY RUN (pass --apply to write) ==='}`);
    console.log(`database: ${mongoose.connection.db.databaseName}\n`);

    const group = await Organization.findOne({ name: /^Kanpeki/i }).select('name').lean();
    if (!group) throw new Error('Kanpeki Group not found');

    if (UNDO) {
        const t = await Template.deleteMany({ tags: TAG });
        const l = await LetterType.deleteMany({ description: new RegExp(`\\[${TAG}\\]$`) });
        console.log(`removed ${l.deletedCount} letter type(s) and ${t.deletedCount} design(s).\n`);
        await mongoose.disconnect();
        return;
    }

    const typeIdByKey = new Map();

    for (const t of LETTER_TYPES) {
        const existing = await LetterType.findOne({ organizationID: group._id, key: t.key }).lean();
        if (existing) {
            typeIdByKey.set(t.key, existing._id);

            // RE-SYNC the prompt fields when this script owns the row.
            //
            // Skipping an existing type entirely made the script un-runnable as a fix: the
            // prompt DEFAULTS shipped in the first run were wrong for Packmen (a shared
            // default of 3 months' probation overrode its own six-month fallback), and there
            // was no way to correct them short of deleting the type and everything bound to
            // it. Restricted to rows carrying this script's tag, so a letter type a human
            // has since authored or edited by hand is never rewritten from here.
            const isOurs = new RegExp(`\\[${TAG}\\]$`).test(existing.description || '');
            const differs = JSON.stringify((existing.promptFields || []).map(x => [x.key, x.defaultValue || '', x.autoSource || '', x.helpText || '']))
                !== JSON.stringify(t.promptFields.map(x => [x.key, x.defaultValue || '', x.autoSource || '', x.helpText || '']));

            if (isOurs && differs) {
                console.log(`  ~ ${t.label.padEnd(34)} prompt fields re-synced on ${group.name}`);
                if (APPLY) {
                    await LetterType.updateOne({ _id: existing._id }, { $set: { promptFields: t.promptFields } });
                }
            } else {
                console.log(`  = ${t.label.padEnd(34)} already exists on ${group.name}${isOurs ? '' : ' (hand-edited — left alone)'}`);
            }
            continue;
        }
        console.log(`  + ${t.label.padEnd(34)} → ${group.name}  (${t.promptFields.length} prompt fields)`);
        if (!APPLY) { typeIdByKey.set(t.key, null); continue; }
        const created = await LetterType.create({
            ...t,
            // Tagged so --undo can find it. The user sees the sentence before the tag.
            description: `${t.description} [${TAG}]`,
            organizationID: group._id,
            isSystemDefault: false,
            active: true,
        });
        typeIdByKey.set(t.key, created._id);
    }

    console.log('');
    for (const d of DESIGNS) {
        const org = d.org === 'group' ? group : await Organization.findOne({ name: d.org }).select('name').lean();
        const typeID = typeIdByKey.get(d.typeKey);
        const label = `${d.name}`;

        const existing = await Template.findOne({ organizationID: org._id, name: d.name }).lean();
        if (existing) {
            console.log(`  = ${label.padEnd(40)} already exists on ${org.name}`);
            continue;
        }
        console.log(`  + ${label.padEnd(40)} → ${org.name}`);
        if (!APPLY) continue;

        const letterType = await LetterType.findById(typeID).select('subjectType').lean();
        const content = composeLetterHtml({
            blocks: d.blocks,
            bodyHtml: d.bodyHtml,
            subjectType: letterType.subjectType,
        });
        await Template.create({
            name: d.name,
            category: 'Custom',
            letterTypeID: typeID,
            organizationID: org._id,
            isSystemDefault: false,
            authoringMode: 'blocks',
            blocks: d.blocks,
            bodyHtml: d.bodyHtml,
            content,
            subject: d.subject,
            outputFormats: ['pdf'],
            // Published, because a design that cannot be issued is not a finished job — and
            // "not ready" is exactly the state the Mapping screen exists to flag.
            status: 'published',
            tags: [TAG],
        });
    }

    console.log(APPLY
        ? '\nDone. Letters → Letter Types to review; Mapping shows the per-company picture.\n'
        : '\nDry run — nothing was written. Re-run with --apply.\n');
    await mongoose.disconnect();
};

main().then(() => process.exit(0)).catch(e => { console.error('FAILED:', e); process.exit(1); });
