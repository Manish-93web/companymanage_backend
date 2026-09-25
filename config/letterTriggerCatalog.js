/**
 * letterTriggerCatalog.js — what each letter-trigger event IS, in business words.
 *
 * WHY A CATALOG AND NOT JUST THE ENUM
 * -----------------------------------
 * `LETTER_TRIGGER_EVENTS` is a list of strings like `exit.checklist.completed`. That is
 * enough for a database enum and useless for the person deciding which letters should send
 * themselves. The automation console reads THIS file, so the operator sees "The exit
 * checklist is fully ticked" rather than a dotted identifier, and sees what each event can
 * answer before binding a letter to it.
 *
 * ── `supplies` IS THE POINT OF THIS FILE ─────────────────────────────────────
 * A hook that cannot supply a REQUIRED prompt field produces an auto-issue that fails every
 * single time, silently — triggers are non-fatal and report to `console.error` only. That
 * exact bug shipped in Phase 3: the `relieving` type requires `last_working_day` and the
 * hook did not pass it. `supplies` lists the prompt keys each event's hooks pass, so
 * `unsatisfiablePrompts()` (utils/letterPrompts.js) can answer "can this binding EVER
 * work?" statically — at the moment the operator binds it, not months later.
 *
 * ⚠️ MAINTENANCE RULE. `supplies` is hand-declared and CAN drift from the hooks. Two things
 * hold it honest:
 *   1. `npm run verify:letter-automation` fails if this catalog and `LETTER_TRIGGER_EVENTS`
 *      disagree in either direction, and if any shipped letter type is bound to an event
 *      that cannot answer its required prompts.
 *   2. Every real run records the keys the hook ACTUALLY passed
 *      (`LetterTriggerRun.suppliedPromptKeys`), so drift becomes visible as data instead of
 *      needing a re-audit. The console shows both.
 * Adding a hook that passes a new key means adding it here in the same commit.
 *
 * See Docs/LETTERS_AUTOMATION_AND_TEMPLATES_PLAN.md §2 (gaps A1–A5) and §5 Phase 6.3.
 */

/**
 * `origin`:
 *   'lifecycle' — a person did something and a controller hook fired. Instant.
 *   'scheduler' — nobody did anything; a date arrived. services/letterScheduler.js.
 *
 * `subjectType` is what the event can address. An employee event cannot issue a
 * candidate-subject letter (its merge fields resolve to nothing), and the trigger service
 * refuses rather than rendering a blank letter — so the console can warn before that
 * happens instead of showing a mysterious "skipped" a week later.
 */
export const LETTER_TRIGGER_CATALOG = [
    // ── Joining ──────────────────────────────────────────────────────────────
    {
        event: 'offer.accepted',
        label: 'Candidate accepts an offer',
        description: 'The candidate acknowledges the offer letter from the careers portal.',
        origin: 'lifecycle',
        subjectType: 'candidate',
        // ⚠️ `proposed_joining` IS CONDITIONAL — spread-if-present, so it is supplied only
        // when the offer actually carries a joining date. An offer sent without one cannot
        // answer it, and the shipped Joining Instructions letter requires it (a letter
        // telling someone to report on a blank date is worse than no letter). The run log
        // records that case as a failure with the field named, rather than hiding it.
        supplies: ['acceptance_date', 'effective_date', 'proposed_joining'],
        sites: ['controllers/Careers.controller.js — HandleAcknowledgeOfferLetter'],
    },
    {
        event: 'employee.hire',
        label: 'A new employee is created',
        description: 'An employee record is created directly, or a candidate is converted to an employee.',
        origin: 'lifecycle',
        subjectType: 'employee',
        supplies: ['proposed_joining', 'actual_joining_date', 'effective_date'],
        sites: [
            'controllers/Admin.controller.js — HandleCreateEmployee',
            'utils/hireBridge.js — convertCandidateToEmployee',
        ],
    },

    // ── While employed ───────────────────────────────────────────────────────
    {
        event: 'probation.due',
        label: 'Probation is about to end',
        description: 'A probation period reaches its review window. Fires without anyone acting — used for the confirmation or probation-extension letter that has to go out BEFORE the date.',
        origin: 'scheduler',
        subjectType: 'employee',
        supplies: ['effective_date', 'probation_end_date', 'confirmation_date'],
        sites: ['services/letterScheduler.js — probationDueJob'],
    },
    {
        event: 'probation.confirmed',
        label: 'An employee is confirmed',
        description: 'Probation is closed as confirmed.',
        origin: 'lifecycle',
        subjectType: 'employee',
        supplies: ['effective_date'],
        sites: ['controllers/Probation.controller.js — HandleConfirmProbation'],
    },
    {
        event: 'appraisal.completed',
        label: 'An appraisal is approved',
        description: 'A performance appraisal is approved, singly or in a bulk approval.',
        origin: 'lifecycle',
        subjectType: 'employee',
        supplies: ['effective_date', 'offered_ctc'],
        sites: ['controllers/Appraisal.controller.js — approve (single) and bulk approve'],
    },
    {
        event: 'salary.revised',
        label: 'A salary revision goes live',
        description: 'A salary revision is approved and becomes effective.',
        origin: 'lifecycle',
        subjectType: 'employee',
        supplies: ['effective_date', 'offered_ctc'],
        sites: ['controllers/SalaryRevision.controller.js — approve'],
    },
    {
        event: 'employee.transferred',
        label: 'An employee is transferred',
        description: 'An employee moves to another company or location in the group.',
        origin: 'lifecycle',
        subjectType: 'employee',
        supplies: ['effective_date', 'transfer_to_location'],
        sites: ['controllers/Admin.controller.js — HandleTransferEmployee'],
    },
    {
        event: 'employee.deputed',
        label: 'A deputation is activated',
        description: 'A deputation becomes Active — created directly under approval mode "direct", released with no acceptance step needed under "release", or accepted by the host org under "both".',
        origin: 'lifecycle',
        subjectType: 'employee',
        supplies: ['deputed_to', 'deputation_from', 'deputation_to'],
        sites: [
            'controllers/Deputation.controller.js — HandleAddDeputation (direct mode)',
            'controllers/Deputation.controller.js — HandleReleaseDeputation (release mode)',
            'controllers/Deputation.controller.js — HandleAcceptDeputation',
        ],
    },
    {
        event: 'employee.repatriated',
        label: 'An employee returns from deputation',
        description: 'A deputation ends — its planned end date is reached, or HR repatriates the employee early.',
        origin: 'lifecycle',
        subjectType: 'employee',
        supplies: ['repatriated_from', 'repatriation_date'],
        sites: [
            'controllers/Deputation.controller.js — HandleRepatriateDeputation',
            'services/notificationScheduler.js — runDeputationSweepJob (auto-repatriation on endDate, §6)',
        ],
    },
    {
        event: 'contract.expiring',
        label: 'A fixed-term contract is about to expire',
        description: 'A fixed-term or internship contract reaches its notice window. Used for renewal or non-renewal letters, which are worthless after the date has passed.',
        origin: 'scheduler',
        subjectType: 'employee',
        supplies: ['effective_date', 'contract_end_date', 'last_working_day'],
        sites: ['services/letterScheduler.js — contractExpiryJob'],
    },
    {
        event: 'retirement.due',
        label: 'Retirement date is approaching',
        description: 'An employee reaches the retirement notice window, computed from date of birth and the company retirement age.',
        origin: 'scheduler',
        subjectType: 'employee',
        supplies: ['effective_date', 'retirement_date', 'last_working_day'],
        sites: ['services/letterScheduler.js — retirementDueJob'],
    },

    // ── Leaving ──────────────────────────────────────────────────────────────
    {
        event: 'resignation.approved',
        label: 'A resignation is accepted',
        description: 'HR accepts a resignation and the last working day is confirmed.',
        origin: 'lifecycle',
        subjectType: 'employee',
        supplies: ['effective_date', 'last_working_day'],
        sites: ['controllers/Resignation.controller.js — accept'],
    },
    {
        event: 'exit.checklist.completed',
        label: 'The exit checklist is fully ticked',
        description: 'Every item on a leaver\'s exit checklist is complete.',
        origin: 'lifecycle',
        subjectType: 'employee',
        // ⚠️ CONDITIONAL. exitPromptValues() returns these three keys ONLY when the
        // resignation carries a date; with none it returns {} and a type requiring
        // last_working_day cannot be issued. Declared as supplied because that is the
        // normal path — the run log records the empty case when it happens.
        supplies: ['last_working_day', 'relieving_date', 'effective_date'],
        sites: ['controllers/ExitChecklist.controller.js — item tick (by key) and whole checklist'],
    },
    {
        event: 'employee.relieved',
        label: 'An employee is relieved',
        description: 'The leaver is formally relieved on their last day.',
        origin: 'lifecycle',
        subjectType: 'employee',
        supplies: ['effective_date', 'relieving_date', 'last_working_day'],
        sites: ['controllers/Resignation.controller.js — relieve'],
    },
    {
        event: 'ffs.settled',
        label: 'Full & final settlement is paid',
        description: 'The leaver\'s full and final settlement is marked settled.',
        origin: 'lifecycle',
        subjectType: 'employee',
        // ⚠️ CONDITIONAL. `last_working_day` is passed only when the FFS record carries
        // one — spread-if-present, so a settlement with no date supplies just the first
        // key and the run log records the shortfall.
        supplies: ['effective_date', 'last_working_day'],
        sites: ['controllers/FullFinalSettlement.controller.js — settle'],
    },

    // ── Grievance (GRIEVANCE_MODULE_PLAN.md §8 "Letter engine") ─────────────────
    {
        event: 'grievance.raised',
        label: 'A grievance is raised',
        description: 'An employee\'s grievance is submitted — the acknowledgement letter confirming it was received.',
        origin: 'lifecycle',
        subjectType: 'employee',
        supplies: ['effective_date', 'grievance_no', 'category_label'],
        sites: ['controllers/Grievance.controller.js — HandleRaiseGrievance'],
    },
    {
        event: 'grievance.resolved',
        label: 'A grievance is resolved',
        description: 'A grievance is marked resolved — the closure letter confirming the outcome.',
        origin: 'lifecycle',
        subjectType: 'employee',
        supplies: ['effective_date', 'grievance_no', 'category_label', 'resolution_note'],
        sites: ['controllers/Grievance.controller.js — HandleUpdateGrievanceStatus'],
    },
];

/**
 * Events that were once bindable and are not any more.
 *
 * `payroll.processed` sat in the enum from Phase 3 with ZERO emitters anywhere in the
 * backend, so a letter type bound to it was silently inert forever and the operator got no
 * error, ever (gap A2). It is retired rather than emitted: no standard HR letter is issued
 * because payroll ran — payslips are not letters — and emitting a per-employee trigger on a
 * payroll run would mint thousands of reference numbers in a legally-numbered series from
 * one click. A company that wants a letter per revision already has `salary.revised`.
 *
 * Kept as data, not deleted, so `normalizeRetiredTriggerEvents()` can clear the stored
 * bindings and the console can explain what happened instead of showing a blank dropdown.
 */
export const RETIRED_LETTER_TRIGGER_EVENTS = [
    {
        event: 'payroll.processed',
        reason: 'Never fired — no payroll code ever raised it. Bind salary revisions to "A salary revision goes live" instead.',
    },
];

const BY_EVENT = new Map(LETTER_TRIGGER_CATALOG.map(e => [e.event, e]));

/** The catalog entry for an event, or null. Never throws on an unknown string. */
export const triggerCatalogEntry = (event) => BY_EVENT.get(event) || null;

/** Business label for an event, falling back to the raw key so nothing renders blank. */
export const triggerLabel = (event) =>
    BY_EVENT.get(event)?.label || event || '';

/** The prompt keys an event's hooks pass. Unknown event → [] (satisfies nothing). */
export const triggerSupplies = (event) =>
    BY_EVENT.get(event)?.supplies || [];

export const LETTER_TRIGGER_CATALOG_EVENTS = LETTER_TRIGGER_CATALOG.map(e => e.event);

export default LETTER_TRIGGER_CATALOG;
