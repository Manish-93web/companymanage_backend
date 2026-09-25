import mongoose from 'mongoose';
import { tenantModel } from '../utils/modelRegistry.js';
import { LETTER_TRIGGER_CATALOG_EVENTS } from '../config/letterTriggerCatalog.js';
import { AUTO_SOURCE_TOKENS } from '../config/letterAutoSources.js';

/**
 * LetterType — a kind of letter a company can issue.
 *
 * This model exists to remove the hardcode at the centre of the old design: letter
 * kinds used to be values in `Template.category`'s enum, so supporting a new letter
 * ("Deputation Letter") meant a schema change and a deploy. Here a letter type is
 * DATA — the 15 Indian standards ship as `isSystemDefault` rows, and any company can
 * create its own, with its own prompt fields, numbering series and issuance policy.
 *
 * Resolution order mirrors the rest of the app (see utils/hierarchy.js consumers):
 * an org's own type wins over a same-key system default.
 *
 * See Docs/LETTER_TEMPLATE_ENGINE_PLAN.md §4.1.
 */

// What the letter is issued TO. Drives which resolver context is loaded, and whether
// the subject is looked up in Employee or in Candidate (offer letters go to people
// who are not employees yet — this is why the distinction is a first-class field).
export const LETTER_SUBJECT_TYPES = ['employee', 'candidate'];

// Mirrors GeneratedDocument.generatedFor.module so issuance rows can be grouped
// with the rest of the document history.
export const LETTER_MODULES = ['payroll', 'hiring', 'lifecycle', 'manual'];

/**
 * Events that can auto-issue a letter.
 *
 * DERIVED, NOT DECLARED. This list and the `triggers` enum in Template.model.js used to be
 * two hand-maintained copies of the same strings, kept in step by a comment — which is
 * precisely how `payroll.processed` survived in both enums for a whole phase with no
 * emitter anywhere. Both now read the ONE list in config/letterTriggerCatalog.js, where
 * each event also carries its business label, its subject type and the prompt keys its
 * hooks supply. An event that is not described there cannot be bound to a letter.
 *
 * Order is the catalog's: joining → employed → leaving, so the automation console renders
 * the map as a timeline rather than as an alphabetical list.
 *
 * ⚠️ `payroll.processed` was REMOVED (2026-07-28) — zero emitters for its whole life, so
 * every letter type bound to it was silently inert. See RETIRED_LETTER_TRIGGER_EVENTS for
 * why it is retired rather than emitted, and normalizeRetiredTriggerEvents() (in
 * services/LetterTrigger.service.js) for how stored bindings are cleared.
 */
export const LETTER_TRIGGER_EVENTS = LETTER_TRIGGER_CATALOG_EVENTS;

// Field types HR can be prompted for at issue time.
//
// 'employee' stores an Employee _id and RENDERS THE PERSON'S NAME. It exists because
// fields like "Reporting To" were free text, so a manager's name was typed by hand onto a
// legal document — a typo shipped, and nothing linked the letter to the actual person.
// The id is retained in promptValues for audit; the template still just prints {{key}}.
// 'salaryComponents' holds an ARRAY of { salarySetId, monthly } — the amounts HR types
// per salary component. It drives the compensation annexure: gross is the sum of what was
// entered, and PF/ESI/PT/TDS are then computed by statutoryEngine from the org's own
// StatutoryConfig, so the letter and the payslip cannot disagree.
export const PROMPT_FIELD_TYPES = ['text', 'textarea', 'number', 'currency', 'date', 'select', 'boolean', 'employee', 'salaryComponents'];

// When the reference-number counter resets.
export const NUMBERING_RESET_CYCLES = ['never', 'fy', 'calendar'];

/**
 * WHO approves a letter of this type.
 *
 *  'permission' — anyone holding `approverPermission` may approve. This is what shipped in
 *                 Phase 3, and it stays the default: most companies want "any HR admin".
 *  'user'       — a NAMED person. The letter is routed to them, they are notified, and
 *                 nobody else can approve it even if they hold the permission.
 *
 * The precedent is VisitSchedule.approverMode / ProfileUpdateRequest.assignedApproverID:
 * the routing decision is SNAPSHOTTED onto the pending record at raise time, so editing
 * this letter type later never re-routes a letter that is already awaiting approval.
 */
export const LETTER_APPROVER_MODES = ['permission', 'user'];

// Approving is behind VerifyHRorAdminToken, so the only principals who can ever action a
// letter are an HR user or the platform Admin. An Employee (even a manager) cannot, and
// naming one would create a letter nobody is able to approve.
export const LETTER_APPROVER_USER_TYPES = ['HumanResources', 'Admin'];

/**
 * A field HR fills in when issuing this letter type. This is what makes offer and
 * appointment letters possible at all: they need values (offered CTC, probation
 * months, notice period) that exist in no model. Answers are stored on the
 * IssuedLetter for audit and re-issue, and exposed to the template as merge fields.
 */
const promptFieldSchema = new mongoose.Schema({
    key:          { type: String, required: true },   // merge-field name, e.g. 'offered_ctc'
    label:        { type: String, required: true },
    type:         { type: String, enum: PROMPT_FIELD_TYPES, default: 'text' },
    options:      { type: [String], default: [] },    // for type 'select'
    required:     { type: Boolean, default: false },
    defaultValue: { type: String, default: '' },
    helpText:     { type: String, default: '' },
    order:        { type: Number, default: 0 },
    /**
     * WHERE THIS ANSWER ALREADY LIVES, so the form resolves it instead of asking again.
     *
     * A blank token is the normal case: the field is a genuine question only a human can
     * answer (offered CTC, effective date). A token names a configuration this company
     * already maintains — `workingHours.hours`, `workingHours.weeklyOff` — and the value
     * is read from there, per org, with the same child→parent inheritance that
     * configuration itself uses (utils/letterServiceConditions.js).
     *
     * It stays a DEFAULT, not a lock. A typed answer still wins, because one person's
     * contract can legitimately differ from the org default; what it removes is the
     * retyping, and with it the possibility of a letter stating terms the company's own
     * attendance configuration contradicts.
     *
     * Enum rather than free text: an unrecognised token would resolve to nothing and the
     * field would silently render blank on a legal document.
     */
    autoSource:   { type: String, enum: ['', ...AUTO_SOURCE_TOKENS], default: '' },
}, { _id: false });

/**
 * Reference-number series FORMAT, e.g. BPFPL/OL/2026-27/0042.
 *
 * This holds only the shape of the number. The live counter deliberately does NOT live
 * here — see models/LetterNumberSeries.model.js. A LetterType may be a system default
 * (`organizationID: null`) shared by every tenant, so a counter on this document would
 * be incremented by all of them, producing gapped series on each tenant's legal
 * documents and leaking issuance volume between tenants. The counter is keyed on
 * (organizationID, letterTypeKey) instead, which is per-tenant by construction.
 */
const numberingSchema = new mongoose.Schema({
    enabled:    { type: Boolean, default: true },
    // Tokens: {PREFIX} {FY} {YYYY} {MM} {SEQ}. Anything else is literal.
    // Must contain {SEQ}, or every letter of this type gets the same reference number.
    pattern:    { type: String, default: '{PREFIX}/{FY}/{SEQ}' },
    prefix:     { type: String, default: '' },        // blank → org shortName is used at issue time
    padding:    { type: Number, default: 4, min: 1, max: 10 },
    resetCycle: { type: String, enum: NUMBERING_RESET_CYCLES, default: 'fy' },
}, { _id: false });

/**
 * How this letter type behaves when issued. These fields make the previously-inert
 * Template flags (`requiresApproval`, `triggers`) actually do something.
 */
const policySchema = new mongoose.Schema({
    requiresApproval:       { type: Boolean, default: false },
    // Permission key the approver must hold (e.g. 'LETTER_APPROVE').
    approverPermission:     { type: String, default: 'LETTER_APPROVE' },
    // Route to a NAMED approver instead of "anyone with the permission".
    // `approverPermission` still gates the ROUTE in both modes — naming someone narrows
    // who may approve, it never grants approval rights to someone without the permission.
    approverMode:           { type: String, enum: LETTER_APPROVER_MODES, default: 'permission' },
    approverUserID:         { type: mongoose.Schema.Types.ObjectId, refPath: 'policy.approverUserType', default: null },
    approverUserType:       { type: String, enum: [...LETTER_APPROVER_USER_TYPES, ''], default: '' },
    // Auto-issue on this lifecycle event. '' = manual issue only.
    autoTriggerEvent:       { type: String, enum: [...LETTER_TRIGGER_EVENTS, ''], default: '' },
    // The ON/OFF switch for that binding, kept SEPARATE from the binding itself.
    //
    // The automation console needs a one-click "stop this for now" — the letters are going
    // out wrong, or a company is mid-restructure. Clearing `autoTriggerEvent` would do it,
    // and would also throw away which event it was bound to, so switching back on means
    // finding the right event again from a dropdown of thirteen. A boolean makes it
    // reversible in one click, which is the whole point.
    //
    // Absent on every row that predates this field, and `!== false` is the test everywhere,
    // so existing automation keeps running untouched.
    autoTriggerEnabled:     { type: Boolean, default: true },
    // Notify the subject that the letter is ready. Follows the existing
    // "your document is ready, log in to view" convention (utils/emailService.js) —
    // NOT an attachment, because the PDF may not be materialized yet (plan §6).
    emailOnIssue:           { type: Boolean, default: false },
    /**
     * HOLD THE LETTER BACK FROM THE EMPLOYEE UNTIL SOMEONE RELEASES IT.
     *
     * For a letter that is complete the moment it renders, `issued` means "given" and this
     * stays false — every letter behaves exactly as before. For one that is printed, signed
     * by hand, scanned and only then handed over, `issued` means "generated": the subject
     * must not see it until the signed copy exists. Issue → print → sign → scan → Release.
     *
     * Snapshotted onto each letter at issue time (IssuedLetter.release.heldFromSubject).
     */
    holdForRelease:         { type: Boolean, default: false },
    requiresAcknowledgement:{ type: Boolean, default: false },
    // File a copy into the employee's document vault when the PDF materializes.
    storeToVault:           { type: Boolean, default: true },
    // Must be a value from EMPLOYEE_DOCUMENT_TYPES (EmployeeDocument.model.js).
    vaultDocType:           { type: String, default: 'Other' },
    allowBulk:              { type: Boolean, default: false },
}, { _id: false });

const LetterTypeSchema = new mongoose.Schema({
    // Stable machine key ('offer', 'appointment', 'custom_deputation'). Templates and
    // triggers resolve by key, so it must not change once letters have been issued.
    key:            { type: String, required: true, trim: true },
    label:          { type: String, required: true, trim: true },
    description:    { type: String, default: '' },

    // null + isSystemDefault:true = shared across tenants. Otherwise org-owned.
    organizationID: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', default: null, index: true },
    isSystemDefault:{ type: Boolean, default: false },
    // Meaningful ONLY when isSystemDefault is true. Empty (default) = visible to every
    // tenant, same as this row behaved before the field existed. A non-empty list
    // restricts the row to exactly those org trees (own + descendants) — a super-admin
    // publishing a letter type to specific companies rather than the whole platform.
    // Mirrors PermissionAssignment.scopeOrganizationIDs' empty-means-unrestricted
    // convention. See utils/letterScope.js buildLetterScopeFilter, the one place this
    // is enforced for every reader.
    assignedOrganizationIDs: {
        type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Organization' }],
        default: [],
    },

    subjectType:    { type: String, enum: LETTER_SUBJECT_TYPES, default: 'employee' },
    module:         { type: String, enum: LETTER_MODULES, default: 'lifecycle' },
    icon:           { type: String, default: 'FileText' },   // lucide-react icon name
    order:          { type: Number, default: 0 },

    promptFields:   { type: [promptFieldSchema], default: [] },
    numbering:      { type: numberingSchema, default: () => ({}) },
    policy:         { type: policySchema, default: () => ({}) },

    active:         { type: Boolean, default: true },

    // Load the FY-wide tax computation into the render context (the expensive
    // resolver branch behind `includeTax`). Only payroll document types — the tax
    // slip — need it; it is what `Template.category === 'Tax Slip'` used to mean.
    // Deliberately NOT settable through the LetterType API: it selects a resolver
    // branch rather than describing the letter, so it is written by the seeders and
    // the §7.2 migration only. See utils/templateContext.js.
    requiresTaxContext: { type: Boolean, default: false },

    createdBy:      { type: mongoose.Schema.Types.ObjectId, default: null },
    updatedBy:      { type: mongoose.Schema.Types.ObjectId, default: null },
}, { timestamps: true });

// One row per key per org (null orgID = the system-default row for that key).
LetterTypeSchema.index({ organizationID: 1, key: 1 }, { unique: true });
LetterTypeSchema.index({ organizationID: 1, active: 1 });
// Trigger lookup: "which letter type auto-issues on this event for this org?"
LetterTypeSchema.index({ 'policy.autoTriggerEvent': 1, active: 1 });

export const LetterType = tenantModel('LetterType', LetterTypeSchema);
