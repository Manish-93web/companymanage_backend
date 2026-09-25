/**
 * LetterTrigger.service.js — lifecycle events that issue letters by themselves.
 *
 * This replaces `DocumentGenerator.generateForTrigger`, which was written before the
 * letter engine existed. That function matched on `Template.triggers`, called
 * `generateDocument`, and produced a render-log row: no reference number, no IssuedLetter,
 * nothing in anyone's vault, nothing an auditor could point at. It also had zero call
 * sites, so nothing has ever depended on that behaviour. A lifecycle event that "issues a
 * letter" now goes through exactly the same pipeline a human uses.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THREE RULES THIS FILE EXISTS TO ENFORCE
 *
 * 1. NON-FATAL, ALWAYS. Confirming an employee, approving an appraisal and relieving a
 *    leaver are the real transactions; the letter is a consequence. `runTrigger` therefore
 *    resolves — never rejects — and every call site wraps it in its own try/catch as well.
 *    A missing letterhead must not turn a completed confirmation into a 500 with the
 *    confirmation already written.
 *
 * 2. ONE EVENT, ONE LETTER PER TYPE. Lifecycle endpoints get retried, double-clicked and
 *    replayed. Reference numbers are a monotonic legal series, so a second run must not
 *    quietly mint a second numbered copy of the same letter. `triggerSourceID` +
 *    `letterTypeKey` is the idempotency key.
 *
 * 3. THE ORG COMES FROM THE EMPLOYEE, NEVER FROM A REQUEST. Callers pass the organization
 *    they read off the lifecycle document, but that is a SNAPSHOT taken when the record was
 *    created — a transfer or deputation since then makes it stale. `resolveSubjectOrg`
 *    re-derives the employee's current employer, and everything downstream (type
 *    resolution, the idempotency check, the letter itself) keys off that ONE org, matching
 *    what `issueOneLetter` independently derives from the subject. The record's org is only
 *    a fallback. No client input reaches this path at all.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Hook points are listed in Docs/LETTER_TEMPLATE_ENGINE_PLAN.md §2.3.
 */

import mongoose from 'mongoose';
import { LetterType } from '../models/LetterType.model.js';
import { Template } from '../models/Template.model.js';
import { IssuedLetter } from '../models/IssuedLetter.model.js';
import { LetterTriggerRun } from '../models/LetterTriggerRun.model.js';
import { Employee } from '../models/Employee.model.js';
import { resolveLetterScopeOrgIds, buildLetterScopeFilter, buildLetterTypeScopeFilter, mergeByScopePrecedence } from '../utils/letterScope.js';
import { unsatisfiablePrompts } from '../utils/letterPrompts.js';
import { RETIRED_LETTER_TRIGGER_EVENTS } from '../config/letterTriggerCatalog.js';
import { issueOneLetter } from '../controllers/IssuedLetter.controller.js';

// ─── The run log ──────────────────────────────────────────────────────────────

/**
 * RECORD WHAT THIS TRIGGER DECIDED.
 *
 * Rule 1 above makes a failed auto-issue non-fatal and therefore INVISIBLE — it reaches
 * `console.error` and nowhere a human will ever look. The parent plan's `relieving` bug
 * (a required prompt the hook never supplied) failed on every single relieving for a whole
 * phase because of exactly that. One row per DECISION is what makes the automation
 * observable, and it is the prerequisite for the console: a console built over
 * unobservable triggers shows green while nothing fires.
 *
 * ⚠️ ONLY WHEN A TYPE MATCHED. A lifecycle event that matches no letter type writes
 * nothing — that is the normal case, and logging it would bury the real rows under one
 * noise row per hire.
 *
 * ⚠️ NEVER THROWS, NEVER AWAITED-INTO-FAILURE. Logging is telemetry about a non-fatal
 * path; if the log write fails, the lifecycle transaction must still succeed and the
 * letter must still have been issued. A logger that could break the thing it observes
 * would be worse than no logger.
 */
const logRun = async (row) => {
    try {
        await LetterTriggerRun.create(row);
    } catch (e) {
        console.error('[LetterTrigger] run log write failed:', e.message);
    }
};

/** Subject name for the log — snapshotted so history survives an edit. Never throws. */
const subjectNameOf = async (employeeID) => {
    try {
        const e = await Employee.findById(employeeID).select('firstname lastname empCode').lean();
        if (!e) return '';
        return [`${e.firstname || ''} ${e.lastname || ''}`.trim(), e.empCode ? `(${e.empCode})` : '']
            .filter(Boolean).join(' ');
    } catch {
        return '';
    }
};

/** The prompt keys a hook actually passed — recorded so catalog drift shows up as data. */
const suppliedKeysOf = (promptValues) => Object.entries(promptValues || {})
    .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
    .map(([k]) => k);

/**
 * Clear letter-type bindings that point at an event nobody emits any more.
 *
 * `payroll.processed` was in the enum from Phase 3 with zero emitters, so a type bound to
 * it was inert forever and the operator was never told. Removing it from the enum is only
 * half the fix: a stored row still holding it would fail schema validation on the operator's
 * NEXT unrelated save of that letter type, which turns a silent bug into a confusing one.
 *
 * Called once at boot from the letter-type seeder. Reports what it cleared rather than
 * doing it quietly — someone configured that binding on purpose.
 */
export const normalizeRetiredTriggerEvents = async () => {
    const retired = RETIRED_LETTER_TRIGGER_EVENTS.map(r => r.event);
    if (!retired.length) return { cleared: 0, templatesCleared: 0 };
    try {
        const res = await LetterType.updateMany(
            { 'policy.autoTriggerEvent': { $in: retired } },
            { $set: { 'policy.autoTriggerEvent': '' } },
        );

        // ⚠️ BOTH ENUMS, NOT JUST ONE. `Template.triggers` carried the same list — that is
        // why the two were merged into one catalog — so a Template still holding a retired
        // value would fail validation on its owner's next unrelated save just as a LetterType
        // would. Cleaning only the LetterType would have left half a migration behind, which
        // is the harder half to find later. `$pull`, not `$set`: this one is an ARRAY.
        const tplRes = await Template.updateMany(
            { triggers: { $in: retired } },
            { $pull: { triggers: { $in: retired } } },
        );

        const cleared = res?.modifiedCount || 0;
        const templatesCleared = tplRes?.modifiedCount || 0;
        if (cleared || templatesCleared) {
            console.log(`[LetterTrigger] cleared a retired trigger event (${retired.join(', ')}) from ${cleared} letter type(s) and ${templatesCleared} template(s). They never fired.`);
        }
        return { cleared, templatesCleared };
    } catch (e) {
        console.error('[LetterTrigger] retired-event cleanup failed:', e.message);
        return { cleared: 0, templatesCleared: 0, error: e.message };
    }
};

/**
 * The letter types this org has told us to auto-issue on this event.
 *
 * Collapsed BY KEY through the shared precedence rule, which is the whole reason a company
 * can clone "Confirmation Letter", tweak it, and still get exactly one letter: the org's
 * own row and the system default it was cloned from both exist, and only the nearest one
 * survives. Without the collapse a confirmed employee would receive two confirmation
 * letters with two reference numbers.
 *
 * ⚠️ MERGE FIRST, FILTER SECOND — and never the other way round (letterScope.js says so
 * explicitly, and this is precisely the case it warns about). `HandleCloneLetterType`
 * clears `autoTriggerEvent` on every clone, exactly so a copy does not double-fire
 * alongside its source. So an org that has cloned "Confirmation Letter" has a row that
 * does NOT match this event, shadowing a system row that DOES. Filtering in the query
 * would drop the org's row before the merge could see it, the system default would
 * reappear, and the auto-issue the operator switched off would keep firing forever — from
 * a row they cannot even edit. The same applies to a deactivated override.
 */
const resolveTriggeredTypes = async (organizationID, event) => {
    const scopeOrgIds = await resolveLetterScopeOrgIds(organizationID);
    // Everything in scope, unfiltered. This is a small collection (the shipped set is 15
    // rows plus whatever the tenant has added), and correctness here is worth the read.
    const rows = await LetterType.find(buildLetterTypeScopeFilter(scopeOrgIds)).lean();
    if (!rows.length) return [];
    return mergeByScopePrecedence(rows, scopeOrgIds, 'key')
        .filter(t => t.active === true
            && t.policy?.autoTriggerEvent === event
            // The console's one-click pause. `!== false` and not `=== true`, because every
            // row that predates the field has no value at all and must keep firing.
            && t.policy?.autoTriggerEnabled !== false);
};

/**
 * A request-shaped context for a letter the SYSTEM is issuing.
 *
 * `issueOneLetter` takes a `req` because a person is normally issuing. Here nobody is, so
 * this supplies the three things it actually reads — and supplies them honestly:
 *
 *   • `ORGID` is the SUBJECT'S OWN ORG, so `isOrgInScope` stays a real check rather than a
 *     bypass. It is not a super-user context: an auto-trigger can only ever issue within
 *     the org of the record that fired it, which is exactly the intended authority.
 *   • `HRid` / `AdminId` is whoever performed the lifecycle action, so the letter's
 *     `issuedBy` names the HR who approved the appraisal rather than "nobody".
 *   • `Role` is recorded for the audit trail.
 */
const systemRequest = ({ organizationID, actorId = null, actorType = '', role = '' }) => ({
    ORGID: organizationID,
    HRid: actorType === 'Admin' ? null : (actorId || null),
    AdminId: actorType === 'Admin' ? (actorId || null) : null,
    Role: role || (actorType === 'Admin' ? 'Admin' : 'HR'),
    // Present so anything reading request metadata finds an object rather than undefined.
    headers: {},
    body: {},
    query: {},
    params: {},
});

/**
 * Has this exact letter already been auto-issued for this exact record?
 *
 * Cancelled, failed and revoked rows deliberately do NOT count: a letter that was
 * rejected, blew up mid-render, or was withdrawn after issuance (e.g. HR caught it was
 * issued against wrong Employee data) should be re-attempted if the lifecycle action is
 * repeated. Cancelled and failed never consumed a reference number; a revoked one did,
 * but it no longer represents "this event was handled" — that's the whole point of
 * revoking it.
 */
const alreadyIssued = async ({ triggerSourceID, letterTypeKey }) => {
    if (!triggerSourceID) return false;
    // ⚠️ DELIBERATELY NOT SCOPED BY ORG. `triggerSourceID` is a globally unique ObjectId,
    // so the org adds no disambiguation — it only adds a way to MISS.
    //
    // The lifecycle record carries a SNAPSHOT of the org taken when it was created, while
    // the letter is written under the employee's CURRENT employer (issuance re-derives the
    // org from the subject). Those diverge whenever the employee is transferred or deputed
    // between the record's creation and the trigger firing. With the org in this predicate,
    // the letter would be written under org A and looked up under org B — the check would
    // silently find nothing, and a retried lifecycle action would mint a SECOND reference
    // number for the same event in a legally-numbered series. That is the precise failure
    // this function exists to prevent.
    const existing = await IssuedLetter.findOne({
        triggerSourceID,
        letterTypeKey,
        status: { $nin: ['cancelled', 'failed', 'revoked'] },
    }).select('_id referenceNumber organizationID').lean();
    return existing || false;
};

/**
 * THE ORG A TRIGGERED LETTER BELONGS TO.
 *
 * Callers pass the org off the lifecycle record, which is a snapshot. `issueOneLetter`
 * ignores that and re-derives the org from the SUBJECT ("the subject decides the org"), so
 * resolving letter types against the record's org would let a transferred or deputed
 * employee's letter be resolved under one company's design and numbering series while
 * being written under another's.
 *
 * Resolving the employee's employer here makes type resolution, the idempotency check and
 * the letter itself all agree on one org. The record's org stays as the fallback for an
 * employee row that somehow has none.
 */
const resolveSubjectOrg = async (employeeID, fallbackOrgID) => {
    try {
        const employee = await Employee.findById(employeeID).select('organizationID').lean();
        return String(employee?.organizationID || fallbackOrgID);
    } catch {
        return String(fallbackOrgID);
    }
};

/**
 * FIRE A LIFECYCLE TRIGGER.
 *
 * @param {object}  p
 * @param {string}  p.event            one of LETTER_TRIGGER_EVENTS
 * @param {string}  [p.employeeID]     the subject, when the event is about an employee
 * @param {string}  [p.candidateID]    the subject, when the event is about a candidate
 * @param {string}  [p.jobApplicationID] the candidate's application (either identifies them)
 * @param {string}  p.organizationID   read off the lifecycle record, never off a request
 * @param {string}  p.sourceID         the lifecycle record's _id (idempotency + provenance)
 * @param {object}  [p.promptValues]   answers this event can supply from its own record.
 *                                     Keys the letter type does not declare are reported
 *                                     as `ignored` and dropped — supplying a superset is
 *                                     safe, and is what lets one hook feed several
 *                                     differently-configured letter types.
 * @param {string}  [p.actorId]        who performed the lifecycle action
 * @param {string}  [p.actorType]      'Admin' | 'HR'
 * @param {string}  [p.role]
 * @param {string}  [p.source]         'lifecycle' | 'scheduler' | 'dry-run' — for the run log
 * @param {boolean} [p.dryRun]         evaluate everything, issue nothing. A reference number
 *                                     is a legal series; a rehearsal must not consume one.
 * @param {string}  [p.subjectName]    snapshot for the run log when the subject is not an
 *                                     employee (a candidate has no Employee row to read)
 * @returns {Promise<Array<{letterTypeKey: string, ok: boolean, skipped?: string,
 *                          referenceNumber?: string, letterID?: any, message?: string}>>}
 *          A report, never a throw. Empty means no letter type is configured for this
 *          event in this org — the normal case, and not a problem.
 */
export const runTrigger = async ({
    event, employeeID = null, candidateID = null, jobApplicationID = null,
    organizationID, sourceID = null,
    promptValues = {}, actorId = null, actorType = '', role = '',
    source = 'lifecycle', dryRun = false, subjectName = '',
}) => {
    const report = [];
    try {
        if (!event || !organizationID) return report;

        // WHICH KIND OF PERSON THIS EVENT IS ABOUT. An offer is accepted by a CANDIDATE,
        // who is not an employee yet and has no Employee row to read — that is why
        // `subjectType` is a first-class field on LetterType. Everything downstream
        // (org resolution, type eligibility, the issue call) branches on this one value.
        const subjectKind = employeeID ? 'employee' : 'candidate';
        if (subjectKind === 'employee' && !mongoose.Types.ObjectId.isValid(employeeID)) return report;
        if (subjectKind === 'candidate' && !candidateID && !jobApplicationID) return report;

        // One org for everything that follows — the employee's employer, not the snapshot
        // on the lifecycle record (see resolveSubjectOrg). A candidate has no employer to
        // re-derive, so the hiring org passed by the caller is the only truth there.
        const letterOrgID = subjectKind === 'employee'
            ? await resolveSubjectOrg(employeeID, organizationID)
            : String(organizationID);

        const types = await resolveTriggeredTypes(letterOrgID, event);
        // NOTHING CONFIGURED → NOTHING LOGGED. The normal case for most events in most
        // orgs; a row here would be one noise row per hire, per appraisal, per revision.
        if (!types.length) return report;

        const req = systemRequest({ organizationID: letterOrgID, actorId, actorType, role });
        const triggerSourceID = (sourceID && mongoose.Types.ObjectId.isValid(sourceID)) ? sourceID : null;

        // Resolved once, and only now that we know a letter type matched.
        const name = subjectName || (subjectKind === 'employee' ? await subjectNameOf(employeeID) : '');
        const suppliedPromptKeys = suppliedKeysOf(promptValues);

        const baseRow = {
            organizationID: letterOrgID,
            event,
            employeeID: subjectKind === 'employee' ? employeeID : null,
            subjectName: name,
            triggerSourceID,
            suppliedPromptKeys,
            source,
            dryRun,
            actorId,
            actorType,
        };

        for (const letterType of types) {
            const startedAt = Date.now();
            const typeRow = {
                ...baseRow,
                letterTypeID: letterType._id,
                letterTypeKey: letterType.key,
                letterTypeLabel: letterType.label || letterType.key,
            };

            // An event about an employee cannot issue a candidate-subject letter and vice
            // versa — the merge fields would resolve to nothing. Refused rather than
            // attempted, so the record says something an operator can act on instead of
            // "render failed".
            if (letterType.subjectType !== subjectKind) {
                const reason = `This letter is addressed to a ${letterType.subjectType}, but the event is about ${subjectKind === 'employee' ? 'an employee' : 'a candidate'}.`;
                report.push({ letterTypeKey: letterType.key, ok: false, skipped: reason });
                await logRun({ ...typeRow, outcome: 'skipped_ineligible', reason, durationMs: Date.now() - startedAt });
                continue;
            }

            // ── The A4 pre-flight ──
            // Recorded BEFORE attempting, because this is the failure that hides: the
            // issue call reports "X is required" into a report nobody reads, and the
            // binding then fails identically forever. Naming the fields on the row is what
            // lets the console say "this can never work, and here is the field".
            const missing = unsatisfiablePrompts(letterType.promptFields, promptValues);
            const missingPromptFields = missing.map(m => m.label);

            const dup = await alreadyIssued({ triggerSourceID, letterTypeKey: letterType.key });
            if (dup) {
                report.push({
                    letterTypeKey: letterType.key, ok: true, skipped: 'already issued for this record',
                    referenceNumber: dup.referenceNumber || '', letterID: dup._id,
                });
                await logRun({
                    ...typeRow, outcome: 'skipped_duplicate',
                    reason: 'A letter of this type already exists for this record — not issued twice.',
                    letterID: dup._id, referenceNumber: dup.referenceNumber || '',
                    missingPromptFields, durationMs: Date.now() - startedAt,
                });
                continue;
            }

            // A DRY RUN STOPS HERE. Everything above is a real evaluation against real
            // data — scope, precedence, subject type, idempotency, prompt satisfiability —
            // so the answer is worth something. Only the issue itself is withheld, because
            // a reference number is a legal series and a rehearsal must not consume one.
            if (dryRun) {
                const wouldFail = missingPromptFields.length > 0;
                const reason = wouldFail
                    ? `Would FAIL — this event cannot supply: ${missingPromptFields.join(', ')}.`
                    : 'Would issue this letter.';
                report.push({ letterTypeKey: letterType.key, ok: !wouldFail, skipped: 'dry run', message: reason });
                await logRun({
                    ...typeRow, outcome: wouldFail ? 'failed' : 'issued', reason,
                    missingPromptFields, durationMs: Date.now() - startedAt,
                });
                continue;
            }

            try {
                const result = await issueOneLetter({
                    req,
                    letterTypeID: String(letterType._id),
                    ...(subjectKind === 'employee'
                        ? { employeeID: String(employeeID) }
                        : { candidateID: candidateID ? String(candidateID) : undefined,
                            jobApplicationID: jobApplicationID ? String(jobApplicationID) : undefined }),
                    promptValues,
                    triggerEvent: event,
                    triggerSourceID,
                });
                report.push({
                    letterTypeKey: letterType.key,
                    ok: !!result.ok,
                    referenceNumber: result.letter?.referenceNumber || '',
                    letterID: result.letter?._id || null,
                    message: result.message,
                });
                await logRun({
                    ...typeRow,
                    outcome: result.ok ? 'issued' : 'failed',
                    reason: result.ok ? '' : (result.message || 'The letter could not be issued.'),
                    letterID: result.letter?._id || null,
                    referenceNumber: result.letter?.referenceNumber || '',
                    missingPromptFields, durationMs: Date.now() - startedAt,
                });
                if (!result.ok) {
                    // Loud in the log, silent to the user: the lifecycle action succeeded,
                    // and the operator can still issue the letter by hand.
                    console.error(`[LetterTrigger] ${event} → "${letterType.key}" not issued: ${result.message}`);
                }
            } catch (e) {
                report.push({ letterTypeKey: letterType.key, ok: false, message: e.message });
                await logRun({
                    ...typeRow, outcome: 'failed', reason: e.message,
                    missingPromptFields, durationMs: Date.now() - startedAt,
                });
                console.error(`[LetterTrigger] ${event} → "${letterType.key}" threw:`, e.message);
            }
        }
    } catch (e) {
        // The catch of last resort. Reaching here means the trigger machinery itself broke;
        // the lifecycle request that called us must still succeed.
        console.error(`[LetterTrigger] ${event} failed:`, e.message);
    }
    return report;
};

/**
 * ISSUE ONE SPECIFIC LETTER TYPE, BY KEY.
 *
 * For the places that know exactly which letter they mean rather than "whatever this org
 * bound to this event" — the exit checklist's "Relieving Letter Issued" item being the
 * case this was written for.
 *
 * Shares `runTrigger`'s idempotency, its non-fatal contract and its system request, so a
 * checklist tick and a lifecycle event cannot produce two numbered copies of the same
 * letter for the same record. That matters here specifically: the shipped `experience`
 * type is bound to `exit.checklist.completed` AND is the letter the "Experience Letter
 * Issued" item names, so ticking the last item runs both paths — and the second one finds
 * the first one's letter and stops.
 *
 * Resolved BY KEY through the same precedence merge, so an org's own clone of "Relieving
 * Letter" is used in preference to the system default.
 *
 * @returns {Promise<{ok: boolean, letterID?: any, referenceNumber?: string,
 *                     message?: string, skipped?: string}>} never throws
 */
export const issueLetterByKey = async ({
    letterTypeKey, employeeID, organizationID, sourceID = null, triggerEvent = '',
    promptValues = {}, actorId = null, actorType = '', role = '', source = 'by-key',
}) => {
    const startedAt = Date.now();
    try {
        if (!letterTypeKey || !employeeID || !organizationID) return { ok: false, skipped: 'missing inputs' };
        if (!mongoose.Types.ObjectId.isValid(employeeID)) return { ok: false, skipped: 'invalid employee' };

        // Same rule as runTrigger: the employee's employer decides the org, not the
        // lifecycle record's snapshot of it.
        const letterOrgID = await resolveSubjectOrg(employeeID, organizationID);
        const scopeOrgIds = await resolveLetterScopeOrgIds(letterOrgID);
        const rows = await LetterType.find({
            key: letterTypeKey,
            ...buildLetterTypeScopeFilter(scopeOrgIds),
        }).lean();
        if (!rows.length) return { ok: false, skipped: `no letter type "${letterTypeKey}" is available to this organisation` };

        const [letterType] = mergeByScopePrecedence(rows, scopeOrgIds, 'key');

        // Same observability contract as runTrigger: a type MATCHED by key, so every
        // decision from here on is recorded. This path is how the exit checklist issues
        // the relieving and experience letters, and it was every bit as silent.
        const typeRow = {
            organizationID: letterOrgID,
            event: triggerEvent || `by-key:${letterTypeKey}`,
            letterTypeID: letterType?._id || null,
            letterTypeKey,
            letterTypeLabel: letterType?.label || letterTypeKey,
            employeeID,
            subjectName: await subjectNameOf(employeeID),
            triggerSourceID: (sourceID && mongoose.Types.ObjectId.isValid(sourceID)) ? sourceID : null,
            suppliedPromptKeys: suppliedKeysOf(promptValues),
            source,
            actorId,
            actorType,
        };

        if (!letterType || letterType.active !== true) {
            const reason = `"${letterTypeKey}" is switched off, so no letter was issued.`;
            await logRun({ ...typeRow, outcome: 'skipped_ineligible', reason, durationMs: Date.now() - startedAt });
            return { ok: false, skipped: reason };
        }
        if (letterType.subjectType !== 'employee') {
            const reason = 'This letter is addressed to a candidate, but the event is about an employee.';
            await logRun({ ...typeRow, outcome: 'skipped_ineligible', reason, durationMs: Date.now() - startedAt });
            return { ok: false, skipped: reason };
        }

        const triggerSourceID = typeRow.triggerSourceID;
        const missingPromptFields = unsatisfiablePrompts(letterType.promptFields, promptValues).map(m => m.label);

        const dup = await alreadyIssued({ triggerSourceID, letterTypeKey: letterType.key });
        if (dup) {
            await logRun({
                ...typeRow, outcome: 'skipped_duplicate',
                reason: 'A letter of this type already exists for this record — not issued twice.',
                letterID: dup._id, referenceNumber: dup.referenceNumber || '',
                missingPromptFields, durationMs: Date.now() - startedAt,
            });
            return { ok: true, skipped: 'already issued for this record', letterID: dup._id, referenceNumber: dup.referenceNumber || '' };
        }

        const result = await issueOneLetter({
            req: systemRequest({ organizationID: letterOrgID, actorId, actorType, role }),
            letterTypeID: String(letterType._id),
            employeeID: String(employeeID),
            promptValues,
            triggerEvent,
            triggerSourceID,
        });
        await logRun({
            ...typeRow,
            outcome: result.ok ? 'issued' : 'failed',
            reason: result.ok ? '' : (result.message || 'The letter could not be issued.'),
            letterID: result.letter?._id || null,
            referenceNumber: result.letter?.referenceNumber || '',
            missingPromptFields, durationMs: Date.now() - startedAt,
        });
        if (!result.ok) console.error(`[LetterTrigger] "${letterTypeKey}" not issued: ${result.message}`);
        return {
            ok: !!result.ok,
            letterID: result.letter?._id || null,
            referenceNumber: result.letter?.referenceNumber || '',
            message: result.message,
        };
    } catch (e) {
        console.error(`[LetterTrigger] issueLetterByKey("${letterTypeKey}") failed:`, e.message);
        return { ok: false, message: e.message };
    }
};

export default { runTrigger, issueLetterByKey, normalizeRetiredTriggerEvents };
