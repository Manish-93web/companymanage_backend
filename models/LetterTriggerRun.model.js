import mongoose from 'mongoose';
import { tenantModel } from '../utils/modelRegistry.js';

/**
 * LetterTriggerRun — the record of an automatic letter trigger deciding something.
 *
 * WHY THIS MODEL EXISTS
 * ---------------------
 * `services/LetterTrigger.service.js` is NON-FATAL BY CONTRACT: confirming an employee is
 * the real transaction and the letter is a consequence, so a failed auto-issue resolves
 * quietly and reports to `console.error`. That is the correct behaviour for the lifecycle
 * request — and it means a broken automation is INVISIBLE to the operator forever.
 *
 * The parent plan records exactly that failure: the shipped `relieving` type declares
 * `last_working_day` as REQUIRED, and the hook that fires it did not supply it, so the
 * trigger failed on every single relieving — silently — until a live run happened to catch
 * it. Nothing in the product could have shown it. An automation console built on top of
 * unobservable triggers would have shown green while nothing fired.
 *
 * So: every time a trigger MATCHES a letter type, it writes one row here saying what it
 * decided and why.
 *
 * WHAT IS **NOT** LOGGED
 * ----------------------
 * A lifecycle event that matches NO letter type writes nothing. That is the normal case —
 * most orgs bind two or three events — and logging it would bury the real rows under one
 * noise row per hire, per appraisal, per revision.
 *
 * NOT A LEGAL RECORD. The IssuedLetter is the legal record; this is operational telemetry
 * about the automation, and it is expired (see the TTL index below) rather than kept
 * forever.
 *
 * See Docs/LETTERS_AUTOMATION_AND_TEMPLATES_PLAN.md §5 Phase 6.3 (W3), gap A4.
 */

/**
 * What the trigger DID. Deliberately four distinct outcomes rather than ok/not-ok,
 * because the operator questions are different for each:
 *
 *  'issued'             — a letter exists. Nothing to do.
 *  'skipped_duplicate'  — already issued for this source record. Healthy idempotency,
 *                         not a problem, and must not be shown as a failure.
 *  'skipped_ineligible' — the trigger declined BEFORE attempting: a candidate-subject type
 *                         fired by an employee event, an inactive type. A configuration
 *                         mistake, visible immediately.
 *  'failed'             — it was attempted and did not produce a letter. THE ONE THAT
 *                         MATTERS, and the one that had no surface before this model.
 */
export const LETTER_TRIGGER_OUTCOMES = [
    'issued',
    'skipped_duplicate',
    'skipped_ineligible',
    'failed',
];

/** Where the trigger came from — the console groups and filters on this. */
export const LETTER_TRIGGER_SOURCES = [
    'lifecycle',   // a controller hook: hire, confirm, relieve, …
    'by-key',      // issueLetterByKey — the exit checklist naming one specific letter
    'scheduler',   // services/letterScheduler.js (time-based, nobody performed an action)
    'dry-run',     // the console's "what would happen" — never issues anything
];

const LetterTriggerRunSchema = new mongoose.Schema({
    // The org the LETTER belongs to — the subject's current employer as re-derived by
    // resolveSubjectOrg, NOT the snapshot on the lifecycle record. Same org the letter
    // itself is written under, so the console cannot show a row the letter list disagrees
    // with. See LetterTrigger.service.js rule 3.
    organizationID:  { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', index: true, default: null },

    event:           { type: String, required: true, index: true },

    // The type is stored BY KEY as well as by id: a system-default type resolved through
    // the scope precedence merge may be a different _id per org, and the key is what the
    // console groups by and what stays readable after a type is deleted.
    letterTypeID:    { type: mongoose.Schema.Types.ObjectId, default: null },
    letterTypeKey:   { type: String, default: '' },
    letterTypeLabel: { type: String, default: '' },

    employeeID:      { type: mongoose.Schema.Types.ObjectId, default: null },
    // Snapshot, so the run history stays readable after the employee is edited or archived.
    subjectName:     { type: String, default: '' },

    // The lifecycle record that fired this — the other half of the idempotency key, and
    // what lets an operator get from a failed run back to the transaction that caused it.
    triggerSourceID: { type: mongoose.Schema.Types.ObjectId, default: null },

    outcome:         { type: String, enum: LETTER_TRIGGER_OUTCOMES, required: true, index: true },
    // Human-readable, and written for a non-technical reader: this string is shown in the
    // console verbatim.
    reason:          { type: String, default: '' },

    letterID:        { type: mongoose.Schema.Types.ObjectId, default: null },
    referenceNumber: { type: String, default: '' },

    // ── The A4 lesson, recorded per run ──
    // `suppliedPromptKeys` is what the HOOK actually passed, captured at runtime rather
    // than declared, so drift between a hook and the static trigger catalog shows up as
    // data instead of having to be re-audited by hand. `missingPromptFields` is the
    // REQUIRED prompt fields of this type that the hook could not answer — the exact shape
    // of the bug that failed every relieving letter, silently, for the whole of Phase 3.
    suppliedPromptKeys:  { type: [String], default: [] },
    missingPromptFields: { type: [String], default: [] },

    source:          { type: String, enum: LETTER_TRIGGER_SOURCES, default: 'lifecycle' },
    // A dry run evaluates every decision except the issue itself. Kept in the same
    // collection so "what would happen" and "what happened" are read the same way, and
    // flagged so it can never be counted as a real issue.
    dryRun:          { type: Boolean, default: false, index: true },

    // Who performed the lifecycle action. Null for the scheduler — nobody did.
    actorId:         { type: mongoose.Schema.Types.ObjectId, default: null },
    actorType:       { type: String, default: '' },

    durationMs:      { type: Number, default: 0 },
}, { timestamps: true });

// The console's main read: this org's runs, newest first, optionally by event.
LetterTriggerRunSchema.index({ organizationID: 1, createdAt: -1 });
LetterTriggerRunSchema.index({ organizationID: 1, event: 1, letterTypeKey: 1, createdAt: -1 });
// "Show me only what is broken" — the reason the model exists.
LetterTriggerRunSchema.index({ organizationID: 1, outcome: 1, createdAt: -1 });

// RETENTION. Operational telemetry, not the legal record — the IssuedLetter is that, and it
// is never expired. 180 days keeps a full appraisal + increment cycle visible while stopping
// this from growing without bound on a busy tenant.
//
// ⚠️ TTL applies to dry runs too, which is intended: a dry run is a question the operator
// asked once, not history.
LetterTriggerRunSchema.index({ createdAt: 1 }, { expireAfterSeconds: 180 * 24 * 60 * 60 });

export const LetterTriggerRun = tenantModel('LetterTriggerRun', LetterTriggerRunSchema);

export default LetterTriggerRun;
