import mongoose from 'mongoose';
import { tenantModel } from '../utils/modelRegistry.js';

/**
 * IssuedLetter — the record of a letter actually issued to a person.
 *
 * Distinct from GeneratedDocument, which stays the low-level render log. This is the
 * business record: it owns the reference number, the approval and acknowledgement
 * state, the prompt-field answers, and the pointer to the stored PDF.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * CRITICAL — "HTML is canonical, PDF is a materialization" (plan §6).
 *
 * Deployment is Azure App Service zip-deploy with no Docker, so there is no headless
 * browser server-side. Issuance therefore completes WITHOUT a PDF: the server renders
 * canonical HTML, allocates the reference number, and sets status 'issued'. The PDF is
 * produced by the first browser that opens the letter and POSTed back
 * (POST /letter/:id/attach), which sets filePath and moves status to 'materialized'.
 *
 * => NEVER treat a null `filePath` as "not issued". A letter with status 'issued' is
 *    fully and legally issued; it simply has not been rasterized yet.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * See Docs/LETTER_TEMPLATE_ENGINE_PLAN.md §4.4.
 */

export const ISSUED_LETTER_STATUSES = [
    'draft',            // saved, not issued — no reference number allocated yet
    'pending_approval', // awaiting an approver (LetterType.policy.requiresApproval)
    'approved',         // approved, not yet issued
    'issued',           // canonical HTML + reference number exist; PDF not yet materialized
    'materialized',     // PDF stored in blob storage and (if configured) filed to the vault
    'acknowledged',     // subject has e-signed / acknowledged receipt
    'cancelled',
    'failed',
    // Withdrawn AFTER being issued — see releaseSchema comment above. Distinct from
    // 'cancelled', which only ever happens pre-issuance (a rejected approval) and never
    // consumed a reference number.
    'revoked',
];

export const ACKNOWLEDGEMENT_METHODS = ['typed', 'otp'];

/**
 * Who the letter was issued to. Polymorphic because offer letters go to Candidates
 * who are not Employees yet. The name/email snapshots make history readable even
 * after the source record is edited, deleted, or converted to an employee.
 */
const subjectSchema = new mongoose.Schema({
    // The kind must agree with which id is populated. Expressed as a PATH VALIDATOR
    // rather than a pre('validate') hook, because a hook is skipped by validateSync()
    // and by every query-level write — the rule would then silently not hold.
    kind: {
        type: String,
        enum: ['employee', 'candidate'],
        required: true,
        validate: {
            validator: function (v) {
                if (!this || typeof this.get !== 'function') return true;
                if (v === 'employee')  return !!this.get('employeeID');
                if (v === 'candidate') return !!(this.get('candidateID') || this.get('jobApplicationID'));
                return true;
            },
            message: props => props.value === 'employee'
                ? 'IssuedLetter: subject.kind "employee" requires subject.employeeID'
                : 'IssuedLetter: subject.kind "candidate" requires subject.candidateID or subject.jobApplicationID',
        },
    },
    employeeID:        { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', default: null },
    candidateID:       { type: mongoose.Schema.Types.ObjectId, ref: 'Candidate', default: null },
    jobApplicationID:  { type: mongoose.Schema.Types.ObjectId, ref: 'JobApplication', default: null },
    snapshotName:      { type: String, default: '' },
    snapshotEmail:     { type: String, default: '' },
    snapshotEmpCode:   { type: String, default: '' },
}, { _id: false });

const approvalSchema = new mongoose.Schema({
    required:       { type: Boolean, default: false },

    // ── WHO IS SUPPOSED TO APPROVE (routing), as distinct from who did ──
    // SNAPSHOTTED from LetterType.policy when the letter is raised, never re-read at
    // approve time. Editing the letter type afterwards must not silently re-route a
    // letter that someone has already been told to approve — the same rule as
    // VisitSchedule.assignedApproverID and ProfileUpdateRequest.assignedApproverID.
    //
    // null means "anyone holding the type's approverPermission", which is the default
    // behaviour and what every letter raised before this field existed carries.
    assignedApproverID:   { type: mongoose.Schema.Types.ObjectId, refPath: 'approval.assignedApproverType', default: null },
    assignedApproverType: { type: String, enum: ['HumanResources', 'Admin', ''], default: '' },
    // Name at routing time, so history stays readable if the approver leaves.
    assignedApproverName: { type: String, default: '' },

    // ── WHO ACTUALLY APPROVED ──
    approvedBy:     { type: mongoose.Schema.Types.ObjectId, default: null },
    approvedByName: { type: String, default: '' },
    approvedByRole: { type: String, default: '' },
    approvedAt:     { type: Date, default: null },
    rejectedReason: { type: String, default: '' },
}, { _id: false });

const acknowledgementSchema = new mongoose.Schema({
    required:        { type: Boolean, default: false },
    acknowledgedAt:  { type: Date, default: null },
    signedName:      { type: String, default: '' },   // typed full name — the e-signature
    signedFromIp:    { type: String, default: '' },
    method:          { type: String, enum: [...ACKNOWLEDGEMENT_METHODS, ''], default: '' },
    // ── Chasing an unacknowledged letter (services/letterScheduler.js) ──
    // The count is what makes the reminder STOP. Without a stored tally the scheduler
    // would have no memory between runs and would chase the same person every day
    // forever — from their own employer, about a letter they may have deliberately not
    // signed. `lastReminderAt` spaces the reminders; `remindersSent` ends them.
    remindersSent:   { type: Number, default: 0 },
    lastReminderAt:  { type: Date, default: null },
}, { _id: false });

const deliverySchema = new mongoose.Schema({
    emailedAt:        { type: Date, default: null },
    emailTo:          { type: String, default: '' },
    // The EmployeeDocument row created when the PDF was filed into the vault.
    vaultDocumentID:  { type: mongoose.Schema.Types.ObjectId, ref: 'EmployeeDocument', default: null },
}, { _id: false });

/**
 * WHETHER THE SUBJECT MAY SEE THIS LETTER YET.
 *
 * A letter is visible to its subject the moment it is `issued` — which is right for a letter
 * that is complete when it is generated, and wrong for one that is printed, signed by hand,
 * scanned and only then given to the person. Without this, an increment letter appeared in
 * 53 employees' portals unsigned, seconds after HR clicked Issue.
 *
 * `heldFromSubject` is SNAPSHOTTED from `LetterType.policy.holdForRelease` when the letter is
 * raised, never re-read afterwards — the same rule as `approval.assignedApproverID`. Turning
 * the policy on later must not retroactively pull back letters people have already been given,
 * and turning it off must not silently publish a stack of unsigned ones.
 *
 * Releasing is one-way. There is no "un-release": a document the employee has already been
 * shown cannot be un-shown, and a flag that pretended otherwise would be a lie in the audit
 * trail. Withdrawing a letter is `revoked`, which is a different and visible act.
 */
const releaseSchema = new mongoose.Schema({
    heldFromSubject: { type: Boolean, default: false },
    releasedAt:      { type: Date, default: null },
    releasedBy:      { type: mongoose.Schema.Types.ObjectId, default: null },
    releasedByName:  { type: String, default: '' },
}, { _id: false });

const IssuedLetterSchema = new mongoose.Schema({
    letterTypeID:          { type: mongoose.Schema.Types.ObjectId, ref: 'LetterType', required: true, index: true },
    letterTypeKey:         { type: String, default: '' },   // snapshot — survives type rename/delete
    letterTypeLabel:       { type: String, default: '' },
    templateID:            { type: mongoose.Schema.Types.ObjectId, ref: 'Template', default: null },
    templateVersionNumber: { type: Number, default: null },
    brandProfileID:        { type: mongoose.Schema.Types.ObjectId, ref: 'DocumentBrandProfile', default: null },

    organizationID:        { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },

    subject:               { type: subjectSchema, required: true },

    // Allocated atomically at issue time. Blank while the letter is a draft.
    referenceNumber:       { type: String, default: '' },

    // The prompt-field answers HR supplied (LetterType.promptFields). Retained so the
    // letter can be reproduced or re-issued exactly, and for audit.
    promptValues:          { type: mongoose.Schema.Types.Mixed, default: {} },

    // The canonical rendered output. This — not the PDF — is the letter of record.
    renderedHtml:          { type: String, default: '' },
    // fileStore reference ("azure:<key>" or "/uploads/letters/…"), category 'letters'.
    // null until the PDF is materialized. NOT a signal of whether the letter was issued.
    filePath:              { type: String, default: null },

    status:                { type: String, enum: ISSUED_LETTER_STATUSES, default: 'draft', index: true },
    approval:              { type: approvalSchema, default: () => ({}) },
    acknowledgement:       { type: acknowledgementSchema, default: () => ({}) },
    delivery:              { type: deliverySchema, default: () => ({}) },
    release:               { type: releaseSchema, default: () => ({}) },

    // Groups a bulk run so partial failures can be reported per subject.
    batchID:               { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
    // Set when the letter was auto-issued by a lifecycle hook rather than raised by a
    // person — one of LETTER_TRIGGER_EVENTS (LetterType.model.js).
    triggerEvent:          { type: String, default: '' },
    // The LIFECYCLE RECORD that caused the auto-issue (Appraisal _id, Resignation _id,
    // ExitChecklist _id, …). Separate from `sourceReferenceID` below, which the issuance
    // code has always written with the GeneratedDocument render-log id — a different
    // thing entirely, and what HandleAttachLetterPdf reads to backfill the log's filePath.
    // The two were conflated in this model's original comment; they are now distinct
    // fields so neither has to be guessed from context.
    triggerSourceID:       { type: mongoose.Schema.Types.ObjectId, default: null },
    // The GeneratedDocument render-log row produced by the canonical render.
    sourceReferenceID:     { type: String, default: null },

    issuedAt:              { type: Date, default: null },
    issuedBy:              { type: mongoose.Schema.Types.ObjectId, default: null },
    issuedByName:          { type: String, default: '' },
    issuedByRole:          { type: String, default: '' },
    cancelledReason:       { type: String, default: '' },
    errorMessage:          { type: String, default: '' },

    // ── Withdrawal, post-issuance (status 'revoked') ──
    revokedAt:             { type: Date, default: null },
    revokedBy:             { type: mongoose.Schema.Types.ObjectId, default: null },
    revokedByName:         { type: String, default: '' },
    revokedReason:         { type: String, default: '' },
}, { timestamps: true });

// Reference numbers are unique per org. Partial so the many blank drafts don't collide.
IssuedLetterSchema.index(
    { organizationID: 1, referenceNumber: 1 },
    { unique: true, partialFilterExpression: { referenceNumber: { $type: 'string', $gt: '' } } }
);
IssuedLetterSchema.index({ organizationID: 1, status: 1, createdAt: -1 });
IssuedLetterSchema.index({ 'subject.employeeID': 1, createdAt: -1 });
IssuedLetterSchema.index({ 'subject.candidateID': 1, createdAt: -1 });
// Drives the "Pending Letters" tray — issued but not yet rasterized.
IssuedLetterSchema.index({ organizationID: 1, filePath: 1, status: 1 });
// "Letters waiting for ME" — the named-approver inbox.
IssuedLetterSchema.index({ 'approval.assignedApproverID': 1, status: 1 });
// An auto-trigger must be able to ask "have I already issued this letter for this
// record?" cheaply, or a retried lifecycle request issues a second numbered copy.
IssuedLetterSchema.index({ triggerSourceID: 1, letterTypeKey: 1 });

export const IssuedLetter = tenantModel('IssuedLetter', IssuedLetterSchema);
