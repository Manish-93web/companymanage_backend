/**
 * letterScheduler.js — the letters that go out because a DATE ARRIVED.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * Every letter trigger before this one fired because a person did something: a hire was
 * saved, an appraisal was approved, a leaver was relieved. That covers letters which
 * FOLLOW an action — and it cannot express the ones that must PRECEDE a date.
 *
 * A confirmation letter that arrives after probation has ended is late. So is a contract
 * renewal sent after the contract lapsed, and a retirement letter handed over on the
 * morning of retirement. Those three letters are only useful in the window BEFORE the
 * date, and nothing in the product could produce them: `node-cron` was used by
 * `notificationScheduler.js` and `policyScheduler.js`, and neither so much as mentioned
 * letters (plan §2, gap A1).
 *
 * ── FOUR RULES THIS FILE OBEYS ──────────────────────────────────────────────
 *
 * 1. IT ISSUES NOTHING ITSELF. Every job ends in `runTrigger`, the same entry point the
 *    controller hooks use. Scope resolution, precedence, subject-org derivation,
 *    idempotency, prompt validation, approval routing, numbering and the run log are all
 *    that one path. A scheduler that called `issueOneLetter` directly would be a second
 *    issuance path, free to drift from the first — and it would drift silently, at 3am.
 *
 * 2. IDEMPOTENCY COMES FROM `sourceID`, AND EVERY JOB MUST HAVE ONE. These jobs run daily
 *    and the date windows they scan OVERLAP by design: "probation ends within 14 days"
 *    matches the same probation on fourteen consecutive mornings. Without a stable
 *    `sourceID` per subject that is fourteen reference numbers in a legal series. Each job
 *    below names the record it keys on and why that record is the right one.
 *
 * 3. NOTHING FIRES FOR AN ORG THAT HAS NOT ASKED FOR IT. A job only acts where a letter
 *    type is bound to its event — `runTrigger` returns an empty report otherwise and
 *    writes no log row. `letterConfig.automation.enabled` is the org-level stop switch on
 *    top of that.
 *
 * 4. ONE ORG'S FAILURE IS ONE ORG'S FAILURE. Every org is processed in its own try/catch,
 *    so a single tenant with bad data cannot stop the sweep for everyone else — which is
 *    exactly what an unguarded `for` loop over orgs does.
 *
 * ⚠️ EVERY TENANT DATABASE. A cron tick carries no `X-Tenant-Code`, so a job registered
 * naively runs against the default connection only — the control plane plus the pooled
 * tenants — and a dedicated-DB tenant (Docs/DEDICATED_DB_TENANTS.md) silently receives no
 * scheduled letters at all. `sweepAllTenants` (utils/tenantSweep.js) runs each job once per
 * tenant database using the same context the request middleware sets. The jobs below are
 * written as if only one database existed, and none of them knows tenancy is happening.
 *
 * ⚠️ `notificationScheduler.js` and `policyScheduler.js` still have that gap — the same
 * one-line wrapper fixes them, but their ~14 jobs send email, push and WhatsApp, so
 * switching them on for every dedicated tenant is a behavioural change to raise
 * deliberately rather than to slip in here.
 *
 * See Docs/LETTERS_AUTOMATION_AND_TEMPLATES_PLAN.md §5 Phase 6.3 (W3), gaps A1 and A5.
 */

import cron from 'node-cron';
import { Organization } from '../models/Organization.model.js';
import { Employee } from '../models/Employee.model.js';
import { Probation } from '../models/Probation.model.js';
import { IssuedLetter } from '../models/IssuedLetter.model.js';
import { JobApplication } from '../models/JobApplication.model.js';
import { runTrigger } from './LetterTrigger.service.js';
import { remindLetterAcknowledgement } from './LetterDelivery.service.js';
import { sweepAllTenants } from '../utils/tenantSweep.js';

/**
 * TODAY, AS A CALENDAR DAY, AT UTC MIDNIGHT.
 *
 * Two different things have to be right here and they pull in opposite directions:
 *
 *  • WHICH DAY IT IS must be decided in IST. Production runs UTC, where `new Date()` is
 *    still on yesterday's date until 05:30 IST — every one of these jobs runs at 07:00 IST,
 *    so a server-local day would be correct by luck rather than by construction.
 *
 *  • THE VALUE COMPARED AGAINST must be UTC midnight, because that is how this codebase
 *    stores calendar dates — `probationEndDate`, `dateOfBirth` and date-typed prompt
 *    answers are all UTC-midnight instants, not local ones.
 *
 * Building the bound at IST midnight (00:00+05:30 = 18:30 UTC the previous day) instead
 * shifts every comparison by 5h30m, which silently drops anyone whose date falls exactly on
 * the first or last day of the window. That is not theoretical: it dropped an employee
 * retiring on the last day of the notice period in the test that caught it.
 */
const calendarDayUtc = (d = new Date()) => {
    // en-CA renders as YYYY-MM-DD, which `new Date()` parses as UTC midnight — no manual
    // month arithmetic and no locale surprises.
    const istDay = new Date(d).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    return new Date(`${istDay}T00:00:00.000Z`);
};

// UTC-day arithmetic. setUTCDate, not setDate: on a non-UTC host the local variant can
// land on the wrong instant across a DST boundary, and the whole point of these bounds is
// that they are exact UTC midnights.
const addDays = (d, n) => {
    const out = new Date(d);
    out.setUTCDate(out.getUTCDate() + n);
    return out;
};

// Windows are half-open — `$gte: start, $lt: endExclusive` — so a record stored at any time
// of day on the last day is still inside. An inclusive `$lte` on a midnight bound would
// include only records stored at exactly midnight on that final day.
const endOfWindow = (start, days) => addDays(start, days + 1);

const DEFAULTS = {
    probationDueDays: 14,
    contractExpiryDays: 30,
    retirementNoticeDays: 60,
    retirementAge: 58,
    acknowledgementChaseDays: 7,
    acknowledgementChaseMax: 3,
};

/**
 * Orgs with scheduled letter automation switched on.
 *
 * `$ne: false` rather than `=== true`: the field did not exist before this release, and an
 * org that predates it must be treated as opted IN, or every existing tenant would silently
 * have no scheduled automation the day it shipped.
 */
const automationOrgs = async () => Organization.find({
    'letterConfig.automation.enabled': { $ne: false },
}).select('_id name letterConfig.automation').lean();

const settingOf = (org, key) => {
    const v = org?.letterConfig?.automation?.[key];
    return typeof v === 'number' && Number.isFinite(v) ? v : DEFAULTS[key];
};

// ─── Job 1: probation about to end ────────────────────────────────────────────

/**
 * Fires `probation.due` for probations ending inside the notice window.
 *
 * IDEMPOTENCY KEY: the Probation record. One probation → one letter, which is right even
 * across an extension, because extending creates the new end date on the SAME record and
 * the company does not want a second confirmation letter for the same probation.
 *
 * `extendedUntil` overrides `probationEndDate` where present. That distinction is not
 * cosmetic: notificationScheduler's probation alert filtered on a field the model does not
 * even have (`endDate`) and therefore never fired once — fixed in the same change as this.
 */
export const runProbationDueJob = async () => {
    const today = calendarDayUtc();
    let fired = 0;

    for (const org of await automationOrgs()) {
        try {
            const until = endOfWindow(today, settingOf(org, 'probationDueDays'));
            const rows = await Probation.find({
                organizationID: org._id,
                status: { $in: ['On-Probation', 'Extended'] },
                $expr: {
                    $and: [
                        { $lt: [{ $ifNull: ['$extendedUntil', '$probationEndDate'] }, until] },
                        { $gte: [{ $ifNull: ['$extendedUntil', '$probationEndDate'] }, today] },
                    ],
                },
            }).select('_id employee organizationID probationEndDate extendedUntil').lean();

            for (const p of rows) {
                const endsOn = p.extendedUntil || p.probationEndDate;
                const report = await runTrigger({
                    event: 'probation.due',
                    employeeID: p.employee,
                    organizationID: p.organizationID,
                    sourceID: p._id,
                    promptValues: {
                        effective_date: endsOn,
                        probation_end_date: endsOn,
                        confirmation_date: endsOn,
                    },
                    source: 'scheduler',
                });
                fired += report.filter(r => r.ok && !r.skipped).length;
            }
        } catch (e) {
            console.error(`[LetterCron] probation.due failed for org ${org._id}:`, e.message);
        }
    }
    return fired;
};

// ─── Job 2: fixed-term contract about to expire ───────────────────────────────

/**
 * Fires `contract.expiring` for fixed-term contracts reaching their end.
 *
 * WHERE THE END DATE COMES FROM — and why it is not on Employee. There is no contract-end
 * field anywhere on the employee record; `employmentType` knows someone is on a Contract
 * and nothing knows until when. Adding a field would have created an event that could
 * never fire because nothing populates it — the `payroll.processed` mistake again.
 *
 * The date already exists: the shipped `fixed_term` letter type declares `contract_end` as
 * a REQUIRED prompt, so every issued Fixed-Term Employment Contract carries its own end
 * date in `promptValues`. The contract letter IS the contract. That also means this job is
 * exactly as complete as the company's own records — it can only know about contracts that
 * were actually issued through the system, which is the honest boundary.
 *
 * IDEMPOTENCY KEY: the issued contract letter. One contract → one renewal notice, and a
 * renewed contract is a NEW letter with a new end date, which correctly gets its own.
 */
/**
 * The letter types that ARE a fixed-term engagement, and the prompt key each stores its end
 * date under. Declared rather than inlined so adding a third kind is one line, and so
 * `verify:letter-automation` can prove every key here is a letter type that actually exists.
 */
const CONTRACT_SOURCES = [
    { letterTypeKey: 'fixed_term', endKey: 'contract_end' },
    { letterTypeKey: 'internship_offer', endKey: 'internship_end' },
];

/**
 * The employee a candidate-subject letter eventually became, or null.
 *
 * `JobApplication.convertedEmployeeID` is stamped by the hire bridge at conversion. Never
 * throws — a broken link must skip one intern, not abandon the sweep for the org.
 */
const convertedEmployeeOf = async (jobApplicationID) => {
    if (!jobApplicationID) return null;
    try {
        const app = await JobApplication.findById(jobApplicationID).select('convertedEmployeeID').lean();
        return app?.convertedEmployeeID || null;
    } catch {
        return null;
    }
};

export const runContractExpiryJob = async () => {
    const today = calendarDayUtc();
    let fired = 0;

    for (const org of await automationOrgs()) {
        try {
            const until = endOfWindow(today, settingOf(org, 'contractExpiryDays'));
            // ── WHICH LETTERS ARE "A CONTRACT WITH AN END DATE" ──
            // Two kinds, and they do NOT store the date under the same key — the shipped
            // Fixed-Term Contract declares `contract_end`, the Internship Offer declares
            // `internship_end`. An earlier version queried a single key across a made-up
            // type name (`'internship'`, which is not a key at all — the real ones are
            // `internship_offer` / `internship_certificate`), so it matched nothing forever
            // while looking exactly like "no contracts expiring".
            const contracts = [];
            for (const src of CONTRACT_SOURCES) {
                const rows = await IssuedLetter.find({
                    organizationID: org._id,
                    letterTypeKey: src.letterTypeKey,
                    status: { $in: ['issued', 'materialized', 'acknowledged'] },
                    // Stored as a real BSON Date (promptValues is Mixed, and
                    // validatePromptValues returns a Date for `type: 'date'`), so a date
                    // range is a valid query here.
                    [`promptValues.${src.endKey}`]: { $gte: today, $lt: until },
                }).select('_id subject organizationID promptValues letterTypeKey').lean();
                for (const r of rows) contracts.push({ letter: r, endKey: src.endKey });
            }

            for (const { letter: c, endKey } of contracts) {
                // An internship offer is CANDIDATE-subject: it was issued before the intern
                // existed as an employee, so `subject.employeeID` is null on it forever.
                // The link is the job application, which records who the candidate became
                // when they were converted. Without this hop, internships were structurally
                // invisible to this job no matter how the query was written.
                const employeeID = c.subject?.employeeID || await convertedEmployeeOf(c.subject?.jobApplicationID);
                // A contract issued to someone who never became an employee has nobody to
                // write to. Skipped rather than attempted — runTrigger would refuse it
                // anyway, and the log row would say nothing an operator could act on.
                if (!employeeID) continue;

                const endsOn = c.promptValues?.[endKey];
                const report = await runTrigger({
                    event: 'contract.expiring',
                    employeeID,
                    organizationID: c.organizationID,
                    sourceID: c._id,
                    promptValues: {
                        effective_date: endsOn,
                        contract_end_date: endsOn,
                        last_working_day: endsOn,
                    },
                    source: 'scheduler',
                });
                fired += report.filter(r => r.ok && !r.skipped).length;
            }
        } catch (e) {
            console.error(`[LetterCron] contract.expiring failed for org ${org._id}:`, e.message);
        }
    }
    return fired;
};

// ─── Job 3: retirement approaching ────────────────────────────────────────────

/**
 * Fires `retirement.due` for employees reaching superannuation.
 *
 * COMPUTED, NOT STORED. Nothing records a retirement date; it is date of birth plus the
 * company's retirement age, and both of those exist. Computing it per org matters because
 * the age is a company decision — 58 and 60 are both normal in India, and a group can run
 * both across its companies.
 *
 * The window is computed in JS rather than in the query: "born on the day that makes them
 * turn 58 between today and 60 days from now" is a date-arithmetic range on `dateOfBirth`,
 * and expressing it as an aggregation on the server buys nothing on a collection this
 * small while making the rule unreadable.
 *
 * IDEMPOTENCY KEY: the EMPLOYEE. Deliberate — a person retires once, so one retirement
 * letter per employee for all time is the correct constraint, and it is what stops this
 * daily job from issuing sixty numbered letters across a sixty-day notice window.
 */
export const runRetirementDueJob = async () => {
    const today = calendarDayUtc();
    let fired = 0;

    for (const org of await automationOrgs()) {
        try {
            const age = settingOf(org, 'retirementAge');
            const until = endOfWindow(today, settingOf(org, 'retirementNoticeDays'));

            // Someone retires inside the window iff their birthday falls in that same
            // window `age` years earlier. Shifting both ends back by the retirement age
            // turns "retires soon" into a plain date-of-birth range the database can index.
            // setUTCFullYear, matching how dateOfBirth is stored.
            const shiftYears = (d, years) => {
                const out = new Date(d);
                out.setUTCFullYear(out.getUTCFullYear() + years);
                return out;
            };
            const dobFrom = shiftYears(today, -age);
            const dobUntil = shiftYears(until, -age);

            const employees = await Employee.find({
                organizationID: org._id,
                status: 'Active',
                dateOfBirth: { $gte: dobFrom, $lt: dobUntil },
            }).select('_id organizationID dateOfBirth').lean();

            for (const e of employees) {
                const retiresOn = shiftYears(e.dateOfBirth, age);

                const report = await runTrigger({
                    event: 'retirement.due',
                    employeeID: e._id,
                    organizationID: e.organizationID,
                    // The employee, not a lifecycle record — see the note above.
                    sourceID: e._id,
                    promptValues: {
                        effective_date: retiresOn,
                        retirement_date: retiresOn,
                        last_working_day: retiresOn,
                    },
                    source: 'scheduler',
                });
                fired += report.filter(r => r.ok && !r.skipped).length;
            }
        } catch (e) {
            console.error(`[LetterCron] retirement.due failed for org ${org._id}:`, e.message);
        }
    }
    return fired;
};

// ─── Job 4: chase an unacknowledged letter ────────────────────────────────────

/**
 * Reminds employees about letters they were asked to acknowledge and have not.
 *
 * NOT A TRIGGER, AND DELIBERATELY NOT ONE. The other three jobs issue letters; this one
 * issues nothing. An appointment letter awaiting a signature must be chased, not reissued
 * — a second numbered copy of a letter someone has not signed is worse than silence
 * (plan §2, gap A5).
 *
 * IT MUST STOP. `acknowledgement.remindersSent` is the memory the scheduler has no other
 * way to keep: without it every run would re-chase everyone who has not signed, every day,
 * forever, from their own employer. The count is bumped in the same update that sends, so
 * a crash between the two loses a reminder rather than repeating one.
 */
export const runAcknowledgementChaseJob = async () => {
    const now = new Date();
    let chased = 0;

    for (const org of await automationOrgs()) {
        try {
            const gapDays = settingOf(org, 'acknowledgementChaseDays');
            const maxChases = settingOf(org, 'acknowledgementChaseMax');
            if (maxChases <= 0) continue;   // the company has switched chasing off

            const dueBefore = addDays(now, -gapDays);

            const pending = await IssuedLetter.find({
                organizationID: org._id,
                'acknowledgement.required': true,
                'acknowledgement.acknowledgedAt': null,
                status: { $in: ['issued', 'materialized'] },
                $and: [
                    {
                        // ⚠️ TYPE BRACKETING. `{ $lt: n }` matches only values that are
                        // ALREADY NUMBERS — it does NOT match a document where the field is
                        // absent. `remindersSent` is new, so NO existing letter has it, and
                        // the bare `$lt` form chased exactly nobody. Verified against the
                        // live database before this was written, not reasoned about:
                        // 1 unacknowledged letter, 0 matched by `$lt` alone, 1 matched with
                        // this guard.
                        $or: [
                            { 'acknowledgement.remindersSent': { $exists: false } },
                            { 'acknowledgement.remindersSent': null },
                            { 'acknowledgement.remindersSent': { $lt: maxChases } },
                        ],
                    },
                    {
                        // Never chased → chase once the gap has passed since ISSUE. Already
                        // chased → wait a full gap since the LAST reminder. Same absent-field
                        // problem, same fix: a letter issued before this field existed has
                        // no `lastReminderAt` key at all, not a null one.
                        $or: [
                            { 'acknowledgement.lastReminderAt': { $exists: false }, issuedAt: { $lte: dueBefore } },
                            { 'acknowledgement.lastReminderAt': null, issuedAt: { $lte: dueBefore } },
                            { 'acknowledgement.lastReminderAt': { $lte: dueBefore } },
                        ],
                    },
                ],
            }).select('_id subject letterTypeKey letterTypeLabel referenceNumber organizationID acknowledgement').lean();

            for (const letter of pending) {
                const employeeID = letter.subject?.employeeID;
                if (!employeeID) continue;   // a candidate has no ESS inbox to notify

                try {
                    // Email AND in-app/push, through the one place that knows how to reach
                    // the subject of a letter — see LetterDelivery.remindLetterAcknowledgement.
                    const out = await remindLetterAcknowledgement({
                        letter,
                        attempt: (letter.acknowledgement?.remindersSent || 0) + 1,
                        of: maxChases,
                    });

                    // `remindLetterAcknowledgement` never throws — both channels catch their
                    // own send failure internally and just report `false`. Advancing the
                    // counter on a call that RESOLVED rather than on a call that DELIVERED
                    // would let an employee with no email on file (and, say, a hiccuping
                    // notification service) burn through all `maxChases` attempts with
                    // nothing ever reaching them, after which the `$lt: maxChases` gate above
                    // permanently excludes the letter — the chase gives up forever, silently,
                    // having chased nobody. Only a delivered attempt counts as "used".
                    if (out.emailed || out.notified) {
                        await IssuedLetter.updateOne(
                            { _id: letter._id },
                            {
                                $inc: { 'acknowledgement.remindersSent': 1 },
                                $set: { 'acknowledgement.lastReminderAt': now },
                            },
                        );
                        chased++;
                    } else {
                        console.error(`[LetterCron] ack chase for letter ${letter._id}: neither channel delivered — not counted, will retry`);
                    }
                } catch (e) {
                    // One letter's reminder failing must not abandon the rest of the org.
                    console.error(`[LetterCron] ack chase failed for letter ${letter._id}:`, e.message);
                }
            }
        } catch (e) {
            console.error(`[LetterCron] ack chase failed for org ${org._id}:`, e.message);
        }
    }
    return chased;
};

// ─── Registration ─────────────────────────────────────────────────────────────

/**
 * All four jobs run in the small hours IST, staggered by fifteen minutes.
 *
 * Early because these letters are notices, and a notice generated at 07:05 is on the desk
 * of whoever approves it when they arrive. Staggered because three of them call
 * `runTrigger`, which renders and (for a letter type that needs one) allocates a reference
 * number — running them on the same tick would put three sweeps of every org through the
 * same path simultaneously for no benefit.
 */
export const startLetterScheduler = () => {
    // EVERY TENANT DATABASE, not just the default connection. A cron tick carries no
    // `X-Tenant-Code`, so without `sweepAllTenants` every job here would run against the
    // shared database alone and a dedicated-DB tenant would silently get no scheduled
    // letters at all — see utils/tenantSweep.js for why that is invisible rather than an
    // error. The jobs themselves stay single-database functions, so each can still be
    // imported and run directly against one database.
    cron.schedule('5 7 * * *',  sweepAllTenants('probation.due', runProbationDueJob),             { timezone: 'Asia/Kolkata' });
    cron.schedule('20 7 * * *', sweepAllTenants('contract.expiring', runContractExpiryJob),       { timezone: 'Asia/Kolkata' });
    cron.schedule('35 7 * * *', sweepAllTenants('retirement.due', runRetirementDueJob),           { timezone: 'Asia/Kolkata' });
    cron.schedule('50 7 * * *', sweepAllTenants('ack-chase', runAcknowledgementChaseJob),         { timezone: 'Asia/Kolkata' });

    console.log('[LetterCron] Letter scheduler started (probation-due 7:05, contract-expiry 7:20, retirement 7:35, acknowledgement chase 7:50 IST — all tenant databases)');
};

export default {
    startLetterScheduler,
    runProbationDueJob,
    runContractExpiryJob,
    runRetirementDueJob,
    runAcknowledgementChaseJob,
};
