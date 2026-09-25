/**
 * seedBiggPocketIncrementLetter.js — the Increment Letter the BiggPockets group issues.
 *
 * ⚠️ ORG-OWNED, NOT A SYSTEM DEFAULT. The shipped letter catalog was deleted on 2026-08-18
 * and a boot-time purge (utils/purgeRetiredLetterCatalog.js) removes any system letter type
 * it finds, so a row written with `organizationID: null` here would vanish on the next
 * restart. See Docs/LETTERS_HOW_IT_WORKS.md §0.
 *
 * ONE TYPE ON THE GROUP, TWO LETTERHEADS. The wording is the same for both operating
 * companies — the only per-company difference is the sheet it prints on, and that is
 * resolved separately, per org, from each company's own brand profile
 * (scripts/setupBiggPocketLetterheads.js). So the type and its design live on
 * "BiggPockets Group of Companies" and both children inherit them, rather than being
 * duplicated into two designs that would then have to be edited twice. A child that later
 * wants its own wording can be given its own design, which outranks the group's for that
 * company only (utils/letterScope.js `pickDesignForType`).
 *
 * NO EMPLOYEE DATA IS BAKED IN. The amounts and the effective date are prompt fields asked
 * at issue time (and promotable to per-employee columns on the Bulk Issue screen); the
 * name, code and designation are merge fields read from the employee record.
 *
 * USAGE
 *   node scripts/seedBiggPocketIncrementLetter.js            # dry run — writes nothing
 *   node scripts/seedBiggPocketIncrementLetter.js --apply
 *   node scripts/seedBiggPocketIncrementLetter.js --undo     # remove exactly what it created
 */
import dotenv from 'dotenv';
dotenv.config();
import mongoose from 'mongoose';

const APPLY = process.argv.includes('--apply');
const UNDO = process.argv.includes('--undo');

const TAG = 'biggpocket-letter-seed';

// TIGHT ON PURPOSE. The stationery leaves only ~214mm of writable height (28mm clears the
// logo, 55mm clears the blue footer band), and this letter has to land its whole text on
// page 1 so the annexure owns page 2. At 4mm between paragraphs it ran two paragraphs over;
// at 2.5mm the Format-5 rewrite (which adds the 5-row rating table to page 1) pushed its
// closing confidentiality line alone onto a page of its own. 1.8mm holds the whole body.
const P = 'margin:0 0 1.8mm 0;text-align:justify;';

const LETTER_TYPE = {
    // Matches the app-wide deep-link convention every "Issue increment letter" shortcut
    // sends (`letterTypeKey=increment` — SalaryRevisionRosterBody.jsx, SalaryRevisionsPage.jsx,
    // AppraisalsPage.jsx, all 5 call sites). Originally seeded as 'increment_letter', which
    // silently didn't match any of them — corrected 2026-09-07, alongside a live rename of
    // the already-seeded document so this script's lookup-by-key still finds it on the next run.
    key: 'increment',
    label: 'Increment Letter',
    icon: 'TrendingUp',
    order: 10,
    description: 'Confirms a salary increment and the date it takes effect.',
    subjectType: 'employee',
    module: 'lifecycle',
    // The two structure fields are what the letter is actually about. `revised_structure`
    // is typed per employee; `previous_structure` is optional because the resolver already
    // knows the employee's current package — from their Salary Revision if the increment
    // was recorded there, otherwise from their salary master. Both routes are supported on
    // purpose: BiggPocket and Aim type theirs today, and neither should have to retype an
    // increment that payroll already holds.
    promptFields: [
        { key: 'effective_date', label: 'Effective From', type: 'date', required: true, order: 1,
          helpText: 'The date the revised salary starts applying.' },
        { key: 'revised_structure', label: 'Revised salary structure', type: 'salaryComponents', required: true, order: 2,
          helpText: 'The new monthly amount per component. Gross, employer PF and total CTC are computed from these.' },
        { key: 'previous_structure', label: 'Previous salary structure', type: 'salaryComponents', required: false, order: 3,
          helpText: 'Leave blank to use what the system already holds for this employee.' },
        // OPTIONAL — left blank on a letter with no bonus this round, in which case the
        // {{#if bonus_amount_raw}} paragraph below collapses and nothing prints. Printed as
        // a BODY SENTENCE, not an annexure line: a one-time bonus stated as a monthly
        // component would inflate the PF/ESI base (Docs/LETTERS_HOW_IT_WORKS.md §3c gap 4).
        // The design's Salary Annexure block can additionally turn on "Show annual bonus
        // row" if this specific round's bonus is CONTRACTUAL/recurring rather than one-time —
        // same field, no change needed here.
        { key: 'bonus_amount', label: 'Bonus (if any)', type: 'currency', required: false, order: 4,
          helpText: 'Leave blank if this round carries no bonus.' },
        { key: 'bonus_payable_on', label: 'Bonus payable on', type: 'text', required: false, order: 5,
          helpText: 'e.g. "March 2027" or "along with the March 2027 payroll".' },
        // OPTIONAL — mirrors bonus_amount: left blank on a round with no retrospective
        // arrears, in which case the {{#if arrears_from}} paragraph collapses.
        { key: 'arrears_from', label: 'Arrears from', type: 'date', required: false, order: 6,
          helpText: 'Leave blank if this round has no retrospective arrears to pay.' },
        { key: 'arrears_to', label: 'Arrears to', type: 'date', required: false, order: 7,
          helpText: 'The last day the arrears period covers.' },
        { key: 'arrears_payable_on', label: 'Arrears payable in', type: 'text', required: false, order: 8,
          helpText: 'e.g. "September 2026".' },
        // Gates page 2 (the pageBreak + salaryAnnexure blocks below) via each block's
        // `visibleIf` — see LetterComposer.service.js's composeLetterHtml. Defaults to
        // TRUE so leaving this untouched keeps today's exact letter (page 1 summary +
        // page 2 full breakdown); switching it off for a specific issuance (or a specific
        // person in Bulk, once `boolean` joins OVERRIDABLE_TYPES) drops straight to the
        // two-line "Previous CTC / Revised CTC" summary already in the page-1 body table.
        { key: 'show_full_breakup', label: 'Show full salary component breakdown', type: 'boolean', required: false, order: 9,
          defaultValue: 'true',
          helpText: 'Off prints just Previous CTC → Revised CTC. On (default) also adds the full component-by-component annexure on page 2.' },
    ],
    numbering: { enabled: true, pattern: '{PREFIX}/INC/{FY}/{SEQ}', padding: 4, resetCycle: 'fy' },
    // ⭐ WITHOUT `allowBulk` THIS LETTER IS INVISIBLE ON THE BULK ISSUE SCREEN. It defaults to
    // false on LetterType (a letter is not mass-issuable until someone says so), and the Bulk
    // page filters on `policy.allowBulk === true` — so the type listed fine on single Issue
    // and showed "No item found" on Bulk, which reads like the type is missing rather than
    // like a policy decision. An increment round IS the bulk case: 53 people at once.
    policy: {
        allowBulk: true,
        // HELD UNTIL RELEASED. Both companies sign these by hand, so `issued` here means
        // "generated", not "given": the letter is printed, signed, scanned, and only then
        // released. Without this the employee sees an unsigned letter in their portal
        // seconds after Issue is clicked. Release from Letters → the Held badge.
        holdForRelease: true,
    },
};

// PAGE 1 is the letter, PAGE 2 is the annexure — the product owner's layout. The break is
// explicit rather than left to the flow: without it the structure table lands wherever the
// body happens to end, which differs per employee (a longer name, a two-line designation),
// so no two letters in the same batch would break in the same place.
const BLOCKS = [
    { key: 'letterhead', config: { showAddress: true, showRule: true } },
    // Titled as the client's own Format-5.docx titles it, not as the module names the type.
    { key: 'rawHtml', config: { html: '<div style="text-align:center;font-weight:bold;font-size:13pt;margin:0 0 3mm 0;">REVISION OF COMPENSATION LETTER</div>' } },
    { key: 'refDate', config: { showRef: true, showDate: true, alignment: 'left' } },
    // NAME ONLY, as Format-5 addresses it — no Employee ID / Designation / Department lines.
    // Not merely cosmetic fidelity: those three lines are ~12mm, and page 1 is over budget by
    // almost exactly that once the sample's own closing confidentiality paragraph is on it.
    // Dropping them is what lets that paragraph sit where the client put it instead of
    // orphaning onto a page of its own. The person is still identified on the annexure page,
    // which carries Name and Designation in its own table (and is the page that gets detached).
    { key: 'rawHtml', config: { html:
          '<div style="margin:3mm 0 3mm 0;">'
        + '<div>To,</div>'
        + '<div style="font-weight:bold;">{{employee_name}}</div>'
        + '</div>' } },
    { key: 'subject', config: { text: 'Compensation Revision', showPrefix: true, bold: true, underline: false, alignment: 'left' } },
    { key: 'body', config: { alignment: 'left' } },
    // Both gated on `show_full_breakup` (see the prompt field above) — the break and the
    // annexure that follows it are one unit: a break with nothing after it would leave a
    // trailing near-blank page, so they are switched together, not independently.
    { key: 'pageBreak', config: {}, visibleIf: 'show_full_breakup' },
    // The revised structure, priced by the org's own StatutoryConfig: components, Gross
    // Salary, employer PF/ESI and Total CTC. `ctcDerived` reads the `revised_structure`
    // amounts (services/VariableResolver.service.js picks that field by name), so the
    // annexure and the comparison table on page 1 can never quote different numbers.
    // THE TABLE STOPS AT COST TO COMPANY, by the product owner's decision (2026-09-04). The
    // letter states the PACKAGE — components, employer PF, total CTC. What is deducted from
    // it (employee PF, TDS) and the net that follows are payslip matters: they move with
    // attendance, declarations and the tax regime, so a fixed figure for them on a signed
    // letter would be wrong within a month. Employer PF is NOT a deduction and stays — it is
    // what makes the CTC ₹1,80,000 rather than the ₹1,78,200 gross.
    //
    // `showTds` is left configured for the day the deductions section is switched back on:
    // Letter Types → Edit template → Salary Annexure.
    // `showBonus` prints the "Annual Bonus" / "Total Annual Compensation" rows FROM THE SAME
    // `bonus_amount` field the body paragraph below uses (LetterComposer.service.js), gated
    // on `bonus_amount_raw` so a round with no bonus prints neither. Matches the client's own
    // reference format (Format-5.docx), which carries the discretionary annual bonus as an
    // annexure line, not just body text.
    //
    // Format-5 heads its annexure "Annexure" and repeats the person it belongs to, because
    // the page is detached and photocopied on its own — a bare table of numbers with no name
    // on it cannot be filed against anybody. `refDate`/the addressee block are page 1 only.
    { key: 'rawHtml', config: { html:
          '<div style="font-weight:bold;margin:0 0 3mm 0;">Annexure</div>'
        + '<table style="width:100%;border-collapse:collapse;margin:0 0 3mm 0;">'
        + '<tr><td style="border:1px solid #999;padding:1.4mm;width:35%;">Name</td>'
        + '<td style="border:1px solid #999;padding:1.4mm;font-weight:bold;">{{employee_name}}</td></tr>'
        + '{{#if designation}}<tr><td style="border:1px solid #999;padding:1.4mm;">Designation</td>'
        + '<td style="border:1px solid #999;padding:1.4mm;">{{designation}}</td></tr>{{/if}}'
        + '</table>' }, visibleIf: 'show_full_breakup' },
    { key: 'salaryAnnexure', config: { source: 'ctcDerived', title: '', showAnnual: true, showEmployer: true, showDeductions: false, showTds: false, showInWords: true, showBonus: true }, visibleIf: 'show_full_breakup' },
    // Signed AFTER the annexure, not before it: the signature closes the whole document,
    // and a letter that is signed on page 2 above a table nobody has signed for reads as
    // two documents stapled together. Both companies sign by hand, so the name is a rule
    // to write on rather than a printed name nobody put there. "Warm regards" and the
    // spelling "Authorized" are Format-5's own.
    { key: 'rawHtml', config: { html:
          '<div style="margin-top:8mm;">Warm regards,</div>'
        + '<div style="margin-top:2mm;font-weight:bold;">For {{company_name}}</div>'
        + '<div style="margin-top:16mm;font-weight:bold;">Authorized Signatory</div>'
        + '<div style="margin-top:1mm;">Name_________________</div>' } },
    // NO footerNote block. Both letterheads print their footer as part of the sheet itself
    // (footer.mode 'none', no org footer note), so the block contributes nothing — but it
    // still emits a node, and landing just past the bottom margin it produced an entirely
    // BLANK third page carrying only the stationery.
].map((b, i) => ({ ...b, order: i, enabled: true }));

// 1.1mm, not the 1.4mm the annexure uses: this padding is multiplied by the rating table's
// five rows on the one page that has no room to spare.
const CELL = 'border:1px solid #999;padding:1.1mm;';
const HEAD = `${CELL}background:#f2f2f2;font-weight:bold;`;
const NUM = `${CELL}text-align:right;`;

// WORDING IS THE CLIENT'S OWN, from Format-5.docx — not a paraphrase of it.
//
// The 2026-09-04 letter was written before that sample existed and was only ANNOTATED with
// its missing clauses on 09-06, which left the two visibly different from the first line
// down: a different title, a different opening, and an "Existing vs Revised" comparison
// table Format-5 does not have at all. Since old and new shared an identical opening
// paragraph, every check from the top of page 1 looked unchanged, and the letter read as
// "the update never applied" when in fact only the clauses below the fold had moved.
// This is now the sample's own structure and sentences.
//
// NOTE: no Existing/Revised table. Format-5 states the package once, in the annexure, and
// says so in the opening line ("enclosed herewith in Annexure"). Quoting a before/after on
// page 1 as well is what made the letter argue with its own annexure whenever a component
// was priced by formula.
const BODY_HTML =
      `<p style="${P}">Dear <strong>{{employee_name}}</strong>,</p>`
    + `<p style="${P}">We are pleased to inform you that your compensation package stands revised with `
    + `effect from <strong>{{effective_date}}</strong>. Breakup of the revised compensation package is `
    + `enclosed herewith in Annexure.</p>`
    // THE WHOLE VARIABLE-BONUS SECTION IS GATED, not just the table. A person on a package
    // with no variable component has no Target Annual Bonus for these percentages to be a
    // percentage OF — printing the scale anyway states a bonus scheme they are not on, which
    // on a signed compensation letter is a promise nobody meant to make. Format-5 carries it
    // unconditionally because the sample is a letter for someone who HAS one.
    //
    // `bonus_amount_raw`, not `bonus_amount`: `fmtCurrency(0)` renders the truthy string "₹0",
    // so guarding on the formatted field would print all of this for an explicit zero too.
    // Same guard the annexure's own bonus row uses, so the two can never disagree — the
    // scale prints exactly when the annexure shows a bonus line.
    + `{{#if bonus_amount_raw}}`
    + `<p style="${P}">The variable compensation continues to be at the discretion of Management and will `
    + `be based on achievement of agreed KPIs and Company Performance.</p>`
    + `<p style="${P}">Further, the payment of variable bonus will be based on a performance rating and `
    + `will be paid as below:</p>`
    + `<table style="width:100%;border-collapse:collapse;margin:0 0 3mm 0;">`
    + `<tr><td style="${CELL}">Rating 1 (substantially exceeds expectations)</td><td style="${CELL}">100 to 110% of Target Annual Bonus</td></tr>`
    + `<tr><td style="${CELL}">Rating 2 (meets expectations fully)</td><td style="${CELL}">75 to 100% of Target Annual Bonus</td></tr>`
    + `<tr><td style="${CELL}">Rating 3 (mostly meets expectations)</td><td style="${CELL}">50 to 75% of Target Annual Bonus</td></tr>`
    + `<tr><td style="${CELL}">Rating 4 (partially meets expectations)</td><td style="${CELL}">30 to 50% of Target Annual Bonus</td></tr>`
    + `<tr><td style="${CELL}">Rating 5 (below expectations)</td><td style="${CELL}">No Bonus</td></tr>`
    + `</table>{{/if}}`
    // Round-specific, so still gated — a revision with no retrospective period collapses it.
    + `{{#if arrears_from}}<p style="${P}">The arrears of increments from <strong>{{arrears_from}}</strong> `
    + `&ndash; <strong>{{arrears_to}}</strong> will be paid`
    + `{{#if arrears_payable_on}} in <strong>{{arrears_payable_on}}</strong>{{/if}}.</p>{{/if}}`
    + `<p style="${P}">The above revision of the basic salary and other allowances is subject to applicable `
    + `tax/withholding tax. Also, it is clarified that as per past practice any variable pay components and `
    + `arrears related to the above-mentioned increment shall be forfeited in case you have resigned on or `
    + `before the date of payment of the respective amounts.</p>`
    // ⚠️ THE GROUP BRAND, HARDCODED — deliberately NOT `{{company_name}}`. That merge field
    // resolves to the EMPLOYING entity, so an Aim Advisory letter read "the best traditions of
    // Aim Advisory Services Private Limited". Format-5 names the group here ("the best
    // traditions of BiggPocket") because this sentence is about the house both companies
    // belong to, not the one signing the letter — which is still named, correctly and
    // separately, in "For {{company_name}}" above the signature.
    + `<p style="${P}">We value your contribution and take this opportunity to thank you for the efforts put `
    + `in by you at work. We are confident that you will continue to contribute to a high standard of `
    + `excellence, in keeping with the best traditions of <strong>BiggPocket</strong>.</p>`
    // Closes page 1, exactly where Format-5 closes it. It only fits because the addressee
    // block above is name-only — see that block's comment.
    + `<p style="${P}">As always, the Company compensation system as well as your compensation is personal `
    + `and confidential and should not be discussed with others either within or outside the Company.</p>`;

const DESIGN = {
    name: 'Increment Letter — BiggPockets Standard',
    subject: 'Salary Increment',
    blocks: BLOCKS,
    bodyHtml: BODY_HTML,
};

const main = async () => {
    await mongoose.connect(process.env.MONGODB_URI || process.env.MONGO_URI);
    const { LetterType } = await import('../models/LetterType.model.js');
    const { Template } = await import('../models/Template.model.js');
    const { Organization } = await import('../models/Organization.model.js');
    const { composeLetterHtml } = await import('../services/LetterComposer.service.js');

    console.log(`\n${UNDO ? '=== UNDO ===' : APPLY ? '=== APPLYING ===' : '=== DRY RUN (pass --apply to write) ==='}`);
    console.log(`database: ${mongoose.connection.db.databaseName}\n`);

    const group = await Organization.findOne({ name: /^BiggPocket.*Group/i }).select('name').lean();
    if (!group) throw new Error('BiggPockets Group of Companies not found');

    if (UNDO) {
        const t = await Template.deleteMany({ tags: TAG });
        const l = await LetterType.deleteMany({ description: new RegExp(`\\[${TAG}\\]$`) });
        console.log(`removed ${l.deletedCount} letter type(s) and ${t.deletedCount} design(s).\n`);
        await mongoose.disconnect();
        return;
    }

    let typeID;
    const existingType = await LetterType.findOne({ organizationID: group._id, key: LETTER_TYPE.key }).lean();
    if (existingType) {
        typeID = existingType._id;
        // Re-sync the prompt fields, but only on a row this script owns — a type someone has
        // since edited by hand must not be silently rewritten from here.
        const isOurs = new RegExp(`\\[${TAG}\\]$`).test(existingType.description || '');
        const fieldsDiffer = JSON.stringify((existingType.promptFields || []).map(x => [x.key, x.label, x.type, !!x.required]))
            !== JSON.stringify(LETTER_TYPE.promptFields.map(x => [x.key, x.label, x.type, !!x.required]));
        // `allowBulk` is re-synced too. It was missed on the first run and defaults to false,
        // which hides the letter from the Bulk Issue screen entirely — and a re-sync limited
        // to prompt fields could not correct it.
        const bulkDiffers = !!existingType.policy?.allowBulk !== !!LETTER_TYPE.policy.allowBulk;
        const holdDiffers = !!existingType.policy?.holdForRelease !== !!LETTER_TYPE.policy.holdForRelease;
        const differs = fieldsDiffer || bulkDiffers || holdDiffers;
        if (isOurs && differs) {
            console.log(`  ~ ${LETTER_TYPE.label} — re-synced on ${group.name}`
                + `${fieldsDiffer ? ' (prompt fields)' : ''}${bulkDiffers ? ` (allowBulk → ${LETTER_TYPE.policy.allowBulk})` : ''}`
                + `${holdDiffers ? ` (holdForRelease → ${LETTER_TYPE.policy.holdForRelease})` : ''}`);
            if (APPLY) {
                await LetterType.updateOne({ _id: existingType._id }, {
                    $set: {
                        promptFields: LETTER_TYPE.promptFields,
                        'policy.allowBulk': LETTER_TYPE.policy.allowBulk,
                        'policy.holdForRelease': LETTER_TYPE.policy.holdForRelease,
                    },
                });
            }
        } else {
            console.log(`  = ${LETTER_TYPE.label} already exists on ${group.name}${isOurs ? '' : ' (hand-edited — left alone)'}`);
        }
    } else {
        console.log(`  + ${LETTER_TYPE.label} → ${group.name}  (${LETTER_TYPE.promptFields.length} prompt fields, ref ${LETTER_TYPE.numbering.pattern})`);
        if (APPLY) {
            const created = await LetterType.create({
                ...LETTER_TYPE,
                description: `${LETTER_TYPE.description} [${TAG}]`,
                organizationID: group._id,
                isSystemDefault: false,
                active: true,
            });
            typeID = created._id;
        }
    }

    const existingDesign = await Template.findOne({ organizationID: group._id, name: DESIGN.name }).lean();
    if (existingDesign) {
        // Re-sync the wording and layout, but only on a row this script owns — the same rule
        // the letter type follows above. Without this the script cannot correct a design it
        // has already written, which is exactly what "the letter goes out without a signature
        // line" needed.
        const isOurs = (existingDesign.tags || []).includes(TAG);
        // `visibleIf` included alongside key/config — a block gaining or losing this
        // per-issuance conditional (composeLetterHtml) is a real layout change even when
        // its own key and config are untouched, and this diff is what --apply gates on.
        const differs = JSON.stringify([existingDesign.blocks?.map(b => [b.key, b.config, b.visibleIf]), existingDesign.bodyHtml])
            !== JSON.stringify([DESIGN.blocks.map(b => [b.key, b.config, b.visibleIf]), DESIGN.bodyHtml]);
        if (isOurs && differs) {
            console.log(`  ~ ${DESIGN.name} — wording/layout re-synced on ${group.name}`);
            if (APPLY) {
                await Template.updateOne({ _id: existingDesign._id }, {
                    $set: {
                        blocks: DESIGN.blocks,
                        bodyHtml: DESIGN.bodyHtml,
                        content: composeLetterHtml({ blocks: DESIGN.blocks, bodyHtml: DESIGN.bodyHtml, subjectType: LETTER_TYPE.subjectType }),
                        subject: DESIGN.subject,
                    },
                });
            }
        } else {
            console.log(`  = ${DESIGN.name} already exists on ${group.name}${isOurs ? '' : ' (hand-edited — left alone)'}`);
        }
    } else {
        console.log(`  + ${DESIGN.name} → ${group.name}`);
        if (APPLY) {
            await Template.create({
                name: DESIGN.name,
                category: 'Custom',
                letterTypeID: typeID,
                organizationID: group._id,
                isSystemDefault: false,
                authoringMode: 'blocks',
                blocks: DESIGN.blocks,
                bodyHtml: DESIGN.bodyHtml,
                content: composeLetterHtml({ blocks: DESIGN.blocks, bodyHtml: DESIGN.bodyHtml, subjectType: LETTER_TYPE.subjectType }),
                subject: DESIGN.subject,
                outputFormats: ['pdf'],
                // Published — an unpublished design cannot be issued, and looks configured
                // on every other screen right up until someone tries to send it.
                status: 'published',
                tags: [TAG],
            });
        }
    }

    console.log(APPLY
        ? '\nDone. Both child companies inherit this letter — each prints on its own letterhead.\n'
        : '\nDry run — nothing was written. Re-run with --apply.\n');
    await mongoose.disconnect();
};

main().then(() => process.exit(0)).catch(e => { console.error('FAILED:', e); process.exit(1); });
