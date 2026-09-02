/**
 * LetterAutomation.controller.js — the automation console's API.
 *
 * WHAT PROBLEM THIS SOLVES
 * ------------------------
 * Auto-issue was one dropdown buried inside a per-letter-type dialog. To answer "which
 * letters send themselves, and are they working?" an operator had to open thirteen letter
 * types one at a time and read a dropdown in each — and even then the answer was only what
 * was CONFIGURED, never what actually happened, because triggers are non-fatal and report
 * to `console.error`. A letter type could have been failing on every hire for months with
 * nothing to show for it (plan §2, gaps A2/A4).
 *
 * This gives the whole map in one read: every event, the letters bound to it, whether each
 * binding can even work, and when it last fired or last failed.
 *
 * ── THREE THINGS IT REFUSES TO DO ───────────────────────────────────────────
 *
 * 1. IT DOES NOT RE-IMPLEMENT TRIGGER RESOLUTION. Which types fire for an event is decided
 *    by `resolveTriggeredTypes` in the trigger service, through the scope-precedence merge.
 *    A console that resolved types its own way would eventually disagree with what actually
 *    fires — and it would disagree in the direction of showing green. It reads the same
 *    letter types through the same scope helpers.
 *
 * 2. A DRY RUN NEVER ISSUES. `runTrigger({ dryRun: true })` evaluates scope, precedence,
 *    subject type, idempotency and prompt satisfiability against real data and then stops.
 *    A reference number is a monotonic legal series; a rehearsal must not consume one.
 *
 * 3. IT DOES NOT EDIT LETTER TYPES. The only writes are the automation switch and the
 *    binding itself. Everything else about a letter type stays in its own screen, so this
 *    page cannot become a second, half-complete letter-type editor.
 *
 * See Docs/LETTERS_AUTOMATION_AND_TEMPLATES_PLAN.md §5 Phase 6.3 (W3).
 */

import mongoose from 'mongoose';
import { LetterType } from '../models/LetterType.model.js';
import { LetterTriggerRun } from '../models/LetterTriggerRun.model.js';
import { Employee } from '../models/Employee.model.js';
import {
    LETTER_TRIGGER_CATALOG, RETIRED_LETTER_TRIGGER_EVENTS, triggerSupplies,
} from '../config/letterTriggerCatalog.js';
import { unsatisfiablePrompts } from '../utils/letterPrompts.js';
import { resolveLetterScopeOrgIds, buildLetterScopeFilter, buildLetterTypeScopeFilter, mergeByScopePrecedence } from '../utils/letterScope.js';
import { resolveRequestedOrgInScope } from '../utils/orgScopeGuard.js';
import { runTrigger } from '../services/LetterTrigger.service.js';
import { parseBool } from '../utils/requestCoerce.js';

const bad = (res, message, status = 400) =>
    res.status(status).json({ success: false, message });

/**
 * WHICH ORG THIS CONSOLE IS LOOKING AT.
 *
 * Automation is an ACT-ON decision — it changes what a company sends — so the scope is the
 * caller's own org PLUS ITS DESCENDANTS, which is exactly what `isOrgInScope` means. A
 * group HR sitting at the parent must be able to manage a subsidiary's automation; pinning
 * them to `req.ORGID` would have made the company picker on the page decorative, and every
 * subsidiary unmanageable from the only place its HR exists.
 *
 * An Admin has no org of their own at all, so they MUST name one — without it there is no
 * scope to resolve letter types against and the map would quietly show system defaults
 * only, which reads as "this company has no automation".
 *
 * The requested org is never trusted on its face: it is checked against the caller's
 * subtree, and an out-of-scope request falls back to their own org rather than 403-ing, so
 * a stale picker value cannot lock someone out of their own page.
 */
const resolveConsoleOrg = async (req) =>
    (await resolveRequestedOrgInScope(req, req.query?.organizationID || req.body?.organizationID)) || '';

/** Every letter type visible to this org, collapsed by the shared precedence rule. */
const scopedTypes = async (organizationID) => {
    const scopeOrgIds = await resolveLetterScopeOrgIds(organizationID);
    const rows = await LetterType.find(buildLetterTypeScopeFilter(scopeOrgIds))
        .select('key label icon subjectType active promptFields policy organizationID isSystemDefault')
        .lean();
    return mergeByScopePrecedence(rows, scopeOrgIds, 'key');
};

/**
 * THE MAP: every event, with the letters bound to it and the health of each binding.
 *
 * GET /api/v1/letter-automation/map?organizationID=
 */
export const HandleAutomationMap = async (req, res) => {
    try {
        const organizationID = await resolveConsoleOrg(req);
        if (!organizationID) return bad(res, 'Select a company to see its automation.');

        const types = await scopedTypes(organizationID);

        // Last fired / last failed, for every bound type, in ONE aggregation rather than
        // two queries per row. Dry runs are excluded: a rehearsal is not a firing, and
        // counting one as "last fired" would show an automation as healthy on the strength
        // of a run that deliberately issued nothing.
        const orgObjectId = new mongoose.Types.ObjectId(organizationID);
        const stats = await LetterTriggerRun.aggregate([
            { $match: { organizationID: orgObjectId, dryRun: { $ne: true } } },
            { $sort: { createdAt: -1 } },
            {
                $group: {
                    _id: { event: '$event', letterTypeKey: '$letterTypeKey' },
                    lastRunAt:     { $first: '$createdAt' },
                    lastOutcome:   { $first: '$outcome' },
                    lastReason:    { $first: '$reason' },
                    lastSubject:   { $first: '$subjectName' },
                    issued:        { $sum: { $cond: [{ $eq: ['$outcome', 'issued'] }, 1, 0] } },
                    failed:        { $sum: { $cond: [{ $eq: ['$outcome', 'failed'] }, 1, 0] } },
                    skipped:       { $sum: { $cond: [{ $in: ['$outcome', ['skipped_duplicate', 'skipped_ineligible']] }, 1, 0] } },
                    lastFailureAt: { $max: { $cond: [{ $eq: ['$outcome', 'failed'] }, '$createdAt', null] } },
                },
            },
        ]);
        const statBy = new Map(stats.map(s => [`${s._id.event}::${s._id.letterTypeKey}`, s]));

        const events = LETTER_TRIGGER_CATALOG.map((entry) => {
            const bound = types
                .filter(t => t.policy?.autoTriggerEvent === entry.event)
                .map((t) => {
                    const supplies = triggerSupplies(entry.event);
                    const missing = unsatisfiablePrompts(t.promptFields, supplies);
                    const s = statBy.get(`${entry.event}::${t.key}`) || null;

                    // WHY A BINDING IS OR IS NOT LIVE. Four separate reasons, because the
                    // fix is different for each and "not working" would tell the operator
                    // nothing. Order matters: the most fundamental problem is reported,
                    // not the first one found by accident.
                    let health = 'ok';
                    let healthReason = '';
                    if (t.active !== true) {
                        health = 'off';
                        healthReason = 'This letter type is switched off, so nothing is issued.';
                    } else if (t.policy?.autoTriggerEnabled === false) {
                        health = 'paused';
                        healthReason = 'Automation is paused for this letter. The binding is kept.';
                    } else if (t.subjectType !== entry.subjectType) {
                        health = 'broken';
                        healthReason = `This letter is addressed to a ${t.subjectType}, but this event is about a ${entry.subjectType}. It can never be issued here.`;
                    } else if (missing.length) {
                        health = 'broken';
                        healthReason = `This event cannot supply ${missing.map(m => `"${m.label}"`).join(', ')}, which this letter requires. It will fail every time.`;
                    } else if (s?.lastOutcome === 'failed') {
                        health = 'failing';
                        healthReason = s.lastReason || 'The last attempt did not produce a letter.';
                    }

                    return {
                        letterTypeID: t._id,
                        key: t.key,
                        label: t.label,
                        icon: t.icon || '',
                        subjectType: t.subjectType,
                        active: t.active === true,
                        enabled: t.policy?.autoTriggerEnabled !== false,
                        isSystemDefault: !!t.isSystemDefault,
                        requiresApproval: t.policy?.requiresApproval === true,
                        health,
                        healthReason,
                        missingPromptFields: missing.map(m => m.label),
                        lastRunAt:     s?.lastRunAt || null,
                        lastOutcome:   s?.lastOutcome || '',
                        lastReason:    s?.lastReason || '',
                        lastSubject:   s?.lastSubject || '',
                        lastFailureAt: s?.lastFailureAt || null,
                        counts: { issued: s?.issued || 0, failed: s?.failed || 0, skipped: s?.skipped || 0 },
                    };
                });

            return { ...entry, letters: bound };
        });

        // Letter types with nothing bound — offered so the operator can turn automation ON
        // from this page instead of hunting for the type and opening its policy dialog.
        //
        // A SHARED STANDARD LETTER IS EXCLUDED. Its automation belongs to every tenant, so
        // HandleUpdateBinding refuses to write it and tells the operator to clone first. It
        // was being offered in the picker anyway, which meant choosing one produced a 403 —
        // an action the UI offered and the server always refused.
        const unbound = types
            .filter(t => !t.policy?.autoTriggerEvent)
            .filter(t => !t.isSystemDefault && !!t.organizationID)
            .map(t => ({
                letterTypeID: t._id, key: t.key, label: t.label,
                icon: t.icon || '', subjectType: t.subjectType, active: t.active === true,
            }));

        return res.status(200).json({
            success: true,
            data: {
                organizationID,
                events,
                unbound,
                retiredEvents: RETIRED_LETTER_TRIGGER_EVENTS,
                summary: {
                    bound:   events.reduce((n, e) => n + e.letters.length, 0),
                    live:    events.reduce((n, e) => n + e.letters.filter(l => l.health === 'ok').length, 0),
                    broken:  events.reduce((n, e) => n + e.letters.filter(l => l.health === 'broken').length, 0),
                    failing: events.reduce((n, e) => n + e.letters.filter(l => l.health === 'failing').length, 0),
                    paused:  events.reduce((n, e) => n + e.letters.filter(l => l.health === 'paused').length, 0),
                },
            },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

/**
 * PAUSE / RESUME a binding, or REBIND a letter type to a different event.
 *
 * PATCH /api/v1/letter-automation/binding/:letterTypeID   { enabled?, event? }
 *
 * `enabled` and `event` are separate on purpose — see LetterType.policy.autoTriggerEnabled.
 * Pausing must not throw away which event the letter was bound to, or resuming means
 * finding it again in a dropdown of thirteen.
 */
export const HandleUpdateBinding = async (req, res) => {
    try {
        const { letterTypeID } = req.params;
        if (!mongoose.Types.ObjectId.isValid(letterTypeID)) return bad(res, 'A valid letter type is required');

        const organizationID = await resolveConsoleOrg(req);
        if (!organizationID) return bad(res, 'Select a company first.');

        const letterType = await LetterType.findById(letterTypeID).select('key label organizationID isSystemDefault policy subjectType promptFields').lean();
        if (!letterType) return bad(res, 'Letter type not found', 404);

        // A SYSTEM DEFAULT IS SHARED BY EVERY TENANT. Editing its automation here would
        // switch that letter on or off for every company that has not cloned it. The
        // sanctioned path is the same one the letter-type screen uses: clone it, then
        // configure the copy. Refused with the instruction rather than a bare 403.
        if (letterType.isSystemDefault || !letterType.organizationID) {
            return bad(res,
                'This is a shared standard letter used by every company. Make this company\'s own copy of it first (Letter Types → Clone), then set its automation.',
                403);
        }
        // Scope: an org may only touch its own rows. `guardOrgScope` covers the route, and
        // this is the same check restated on the document actually being written.
        if (String(letterType.organizationID) !== String(organizationID)) {
            return bad(res, 'This letter belongs to another company.', 403);
        }

        const patch = {};
        let warning = '';

        if (req.body?.enabled !== undefined) {
            patch['policy.autoTriggerEnabled'] = parseBool(req.body.enabled) === true;
        }
        if (req.body?.event !== undefined) {
            const event = String(req.body.event || '');
            // '' is a legitimate value — it means "issue this by hand only".
            if (event) {
                const entry = LETTER_TRIGGER_CATALOG.find(e => e.event === event);
                if (!entry) return bad(res, 'That is not an event a letter can be bound to.');

                // ── REFUSED AT BIND TIME, NOT DISCOVERED LATER ──
                // An employee event cannot issue a candidate letter: every merge field would
                // resolve blank, and the trigger refuses at run time. Accepting the binding
                // and letting the console show it in red a week later is how this whole class
                // of bug stayed invisible in the first place.
                if (entry.subjectType !== letterType.subjectType) {
                    return bad(res,
                        `"${letterType.label}" is addressed to a ${letterType.subjectType}, but "${entry.label}" is about a ${entry.subjectType}. It could never be issued, so it has not been bound.`);
                }

                // A required prompt the event cannot answer means the auto-issue fails every
                // single time. Not refused — the company may be about to make the field
                // optional, or the hook may be about to supply it — but it is SAID, because
                // "This letter will now be sent automatically" would otherwise be a lie.
                const missing = unsatisfiablePrompts(letterType.promptFields, triggerSupplies(event));
                if (missing.length) {
                    warning = `Bound, but it will not produce a letter yet: "${entry.label}" cannot supply ${missing.map(m => `"${m.label}"`).join(', ')}, which this letter requires. Make those fields optional, or issue this letter by hand.`;
                }
            }

            patch['policy.autoTriggerEvent'] = event;
            // Binding to a new event RESUMES it. Otherwise a letter paused months ago would
            // be rebound and silently stay off — the operator would have made a change and
            // seen nothing happen.
            if (event && req.body?.enabled === undefined) patch['policy.autoTriggerEnabled'] = true;
        }
        if (!Object.keys(patch).length) return bad(res, 'Nothing to change.');

        await LetterType.updateOne({ _id: letterTypeID }, { $set: patch });
        const updated = await LetterType.findById(letterTypeID).select('key label policy active').lean();

        return res.status(200).json({
            success: true,
            message: warning || 'Automation updated',
            warning,
            data: updated,
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

/**
 * DRY RUN — "what would happen if this event fired for this person, right now?"
 *
 * POST /api/v1/letter-automation/dry-run   { event, employeeID, organizationID? }
 *
 * Runs the REAL trigger against REAL data with the issue withheld, so the answer accounts
 * for scope, precedence, the subject's actual org, whether a letter already exists for that
 * record, and whether the event can answer the letter's required prompts. A simulation that
 * re-implemented those rules would be a second implementation free to drift, and would drift
 * towards saying yes.
 */
export const HandleDryRun = async (req, res) => {
    try {
        const organizationID = await resolveConsoleOrg(req);
        if (!organizationID) return bad(res, 'Select a company first.');

        const { event, employeeID } = req.body || {};
        const entry = LETTER_TRIGGER_CATALOG.find(e => e.event === event);
        if (!entry) return bad(res, 'Choose an event to test.');

        // A CANDIDATE EVENT CANNOT BE TESTED WITH AN EMPLOYEE. `offer.accepted` is about
        // someone who has no Employee record yet, so running it against an employee would
        // faithfully report "not applicable" every single time — a correct answer to the
        // wrong question, and one an operator would read as "this automation is broken".
        // Said plainly instead of quietly returning an empty result.
        if (entry.subjectType !== 'employee') {
            return bad(res,
                `"${entry.label}" happens to a candidate, not an employee, so it cannot be tested against one. It is exercised by a real acceptance on the careers page.`);
        }

        if (!mongoose.Types.ObjectId.isValid(employeeID)) {
            return bad(res, 'Choose an employee to test with.');
        }

        // The employee must be one this caller can see. Without this the console would be a
        // cross-tenant probe: pick any ObjectId and read back that person's name and which
        // letters their company issues.
        const scopeOrgIds = await resolveLetterScopeOrgIds(organizationID);
        const employee = await Employee.findOne({ _id: employeeID, organizationID: { $in: scopeOrgIds } })
            .select('_id firstname lastname empCode organizationID').lean();
        if (!employee) return bad(res, 'That employee is not in this company.', 404);

        // The event's OWN prompt keys, filled with a marker rather than left blank. A dry
        // run answers "is this binding capable of firing", and blanks would make every
        // binding look broken for a reason that is an artefact of the test.
        const promptValues = Object.fromEntries(triggerSupplies(event).map(k => [k, '(supplied at run time)']));

        const report = await runTrigger({
            event,
            employeeID: String(employee._id),
            organizationID: String(employee.organizationID || organizationID),
            sourceID: null,
            promptValues,
            actorId: req.HRid || req.AdminId || null,
            actorType: req.AdminId ? 'Admin' : 'HR',
            role: req.Role,
            source: 'dry-run',
            dryRun: true,
        });

        return res.status(200).json({
            success: true,
            data: {
                event,
                subject: `${employee.firstname || ''} ${employee.lastname || ''}`.trim() + (employee.empCode ? ` (${employee.empCode})` : ''),
                results: report,
                // An empty report is a real answer and the most confusing one to see as a
                // blank panel, so it is said in words.
                message: report.length
                    ? ''
                    : 'No letter is set to send itself on this event for this company. Nothing would happen.',
            },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

/**
 * THE RUN HISTORY — what actually happened.
 *
 * GET /api/v1/letter-automation/runs?event=&outcome=&letterTypeKey=&includeDryRuns=&page=&limit=
 */
export const HandleAutomationRuns = async (req, res) => {
    try {
        const organizationID = await resolveConsoleOrg(req);
        if (!organizationID) return bad(res, 'Select a company first.');

        const { event, outcome, letterTypeKey } = req.query;
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));

        const query = { organizationID };
        if (event) query.event = event;
        if (outcome) query.outcome = outcome;
        if (letterTypeKey) query.letterTypeKey = letterTypeKey;
        // Dry runs are OUT by default. They are questions someone asked, not history, and
        // mixing them in makes "did this fire?" unanswerable at a glance.
        if (parseBool(req.query.includeDryRuns) !== true) query.dryRun = { $ne: true };

        const [rows, total] = await Promise.all([
            LetterTriggerRun.find(query).sort({ createdAt: -1 })
                .skip((page - 1) * limit).limit(limit).lean(),
            LetterTriggerRun.countDocuments(query),
        ]);

        return res.status(200).json({
            success: true,
            data: rows,
            meta: { page, limit, total, pages: Math.ceil(total / limit) || 1 },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

export default {
    HandleAutomationMap,
    HandleUpdateBinding,
    HandleDryRun,
    HandleAutomationRuns,
};
