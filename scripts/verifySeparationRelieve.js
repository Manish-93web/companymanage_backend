/**
 * verifySeparationRelieve.js — guards the "employee goes Inactive after their last
 * working day" behaviour.
 *
 * Runs with NO database and NO server: the date logic is pure, and the rest is a static
 * read of the files that have to agree with each other.
 *
 * THE BUG THIS GUARDS AGAINST. `HandleHRInitiateResignation` recorded `lastWorkingDay`
 * but never touched `status`, and no cron compared that date to today. An exited employee
 * therefore stayed `status: 'Active'` indefinitely — still able to log in, still able to
 * mark attendance, still picked up by payroll — until an HR remembered to press Relieve.
 *
 * Usage: npm run verify:separation
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { istStartOfDay, isBeforeToday } from '../utils/istDate.js';
import { SEPARATION_IN_PROGRESS_STATUSES, SEPARATION_STATUSES, EXIT_REASONS } from '../config/enums.js';
import { finalSeparationStatusFor } from '../utils/separationEffects.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let failures = 0;
let checks = 0;
const ok = (label) => { checks++; console.log(`  OK   ${label}`); };
const fail = (label, detail) => {
    checks++; failures++;
    console.error(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
};
const assert = (cond, label, detail) => (cond ? ok(label) : fail(label, detail));

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/**
 * Source with comments removed.
 *
 * Needed because these files DOCUMENT the bugs they fix — separationEffects.js explains
 * at length why it must never write 'Absconded'. A naive substring search hits that
 * explanation and reports the bug it is describing, so the check has to read code only.
 */
const readCode = (rel) => read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');

// ── 0. The fields are READABLE, not just writable ────────────────────────────
//
// Every read path in Employee.controller.js uses an explicit `.select(...)` allow-list, so a
// field added to the schema and written by the separation flow is returned by NOTHING until
// it is named there too. `rehireEligible` exists specifically to be surfaced during future
// candidate screening — which no API could do while it was missing from all four projections.
console.log('── Separation fields survive the employee read projections ──');
{
    const emp = fs.readFileSync(path.join(ROOT, 'controllers/Employee.controller.js'), 'utf8');

    assert(/const SEPARATION_READ_FIELDS\s*=/.test(emp),
        'a single SEPARATION_READ_FIELDS constant exists',
        'four hand-maintained copies is how three of the four end up stale');

    // Count the projections that append it. Three management-facing reads (list, by-HR,
    // post-update) plus one self-facing read with the narrower field set.
    const mgmt = (emp.match(/\+\s*SEPARATION_READ_FIELDS\)/g) || []).length;
    const self = (emp.match(/\+\s*SEPARATION_SELF_READ_FIELDS\)/g) || []).length;
    assert(mgmt === 3, 'all three management employee projections include the separation fields',
        `found ${mgmt} of 3 — a projection that omits them makes the data invisible with no error`);
    assert(self === 1, 'the employee self-profile projection includes the neutral separation facts',
        `found ${self} of 1`);

    // The employee's own profile must NOT carry the company's private judgement about them.
    const selfConst = emp.match(/const SEPARATION_SELF_READ_FIELDS\s*=\s*"([^"]*)"/);
    assert(!!selfConst, 'SEPARATION_SELF_READ_FIELDS is a readable literal');
    if (selfConst) {
        for (const priv of ['exitReason', 'exitReasonCategory', 'rehireEligible', 'noticePeriodShortfallDays']) {
            assert(!selfConst[1].split(/\s+/).includes(priv),
                `the self-profile does not expose ${priv}`,
                'ProfileUpdateRequest.controller.js already documents these as the company\'s judgement, not the employee\'s to read');
        }
    }
}

// ── 1. The date boundary ─────────────────────────────────────────────────────
console.log('── The last working day is a WORKED day ──');
{
    const DAY = 86400000;
    const now = Date.now();

    assert(isBeforeToday(new Date(now - DAY)) === true,
        'an LWD of yesterday counts as passed',
        'the sweep would never relieve anyone');

    assert(isBeforeToday(new Date(now)) === false,
        'an LWD of TODAY does not count as passed',
        'employees would be deactivated on their own last working day, a day early');

    assert(isBeforeToday(new Date(now + DAY)) === false,
        'an LWD of tomorrow does not count as passed');

    assert(isBeforeToday(null) === false && isBeforeToday(undefined) === false,
        'a null/absent LWD is never treated as passed',
        'every employee who never resigned would be swept');

    // The IST anchor is the whole point on a UTC host: 00:00 IST is 18:30 UTC the previous
    // day, so a naive UTC midnight would misclassify a 5h30m window every single day.
    const start = istStartOfDay(new Date('2026-08-12T10:00:00Z'));
    assert(start.toISOString() === '2026-08-11T18:30:00.000Z',
        'start-of-day is anchored to IST midnight, not the server timezone',
        `got ${start.toISOString()}, expected 2026-08-11T18:30:00.000Z`);
}

// ── 2. The status sets ───────────────────────────────────────────────────────
console.log('\n── The sweep looks for the right separation states ──');
{
    assert(SEPARATION_IN_PROGRESS_STATUSES.includes('Absconded'),
        "the legacy misspelling 'Absconded' is still swept",
        'rows written before the enum bug was fixed would stay Active forever');

    assert(!SEPARATION_STATUSES.includes('Absconded'),
        "'Absconded' is NOT a valid separation status (only the sweep tolerates it)");

    assert(SEPARATION_STATUSES.includes('Absconding'),
        "'Absconding' is the valid spelling");

    assert(!SEPARATION_IN_PROGRESS_STATUSES.includes('Active'),
        'a non-separating employee is never swept',
        'setting lastWorkingDay for any other reason would deactivate them');

    for (const done of ['Relieved', 'Settled']) {
        assert(!SEPARATION_IN_PROGRESS_STATUSES.includes(done),
            `'${done}' is not re-swept (already finished)`);
    }
}

// ── 3. The write that caused the invalid enum value ──────────────────────────
console.log('\n── The controller writes a valid separationStatus ──');
{
    const src = read('controllers/Resignation.controller.js');

    assert(!/separationStatus\s*=\s*[^;]*['"]Absconded['"]/.test(src),
        "HandleHRInitiateResignation no longer assigns the invalid 'Absconded'",
        'findByIdAndUpdate skips validators, so this value reaches the database unchallenged');

    assert(/isBeforeToday\(lastWorkingDay\)/.test(src),
        'a separation filed with an already-past LWD is relieved immediately',
        'a backdated termination would leave live credentials open until the next nightly sweep');

    assert(!/const allValidReasons\s*=\s*\[/.test(src) && /EXIT_REASONS/.test(src),
        'exit reasons come from config/enums.js, not an inline literal');

    assert(EXIT_REASONS.includes('Termination') && EXIT_REASONS.includes('Absconding'),
        'the shared reason list still carries the HR-initiated reasons');

    assert(/noticePeriodShortfallDays:\s*noticeShortfall/.test(src),
        'the notice shortfall is computed and persisted',
        'the Employee field would exist, be projected and be denylisted while never being written');

    assert(/const daysServed[\s\S]{0,300}istStartOfToday\(\)/.test(src),
        'the shortfall is computed server-side, not taken from the request body',
        'it drives an F&F recovery amount — a caller must not be able to post their own number');
}

// ── 3b. Both relieve paths run the SAME cascade ──────────────────────────────
console.log('\n── Relieving is a cascade, and both paths run all of it ──');
{
    const effects = read('utils/separationEffects.js');
    const controller = read('controllers/Resignation.controller.js');
    const sched = read('services/separationScheduler.js');

    // Relieving is not a status flip. If only the manual button runs the cascade, the
    // sweep produces an Inactive employee whose leave requests still sit in a manager's
    // queue, whose deputation still resolves a payroll org, and whose phone is still
    // being tracked.
    for (const [name, text] of [['the manual Relieve handler', controller], ['the nightly sweep', sched]]) {
        assert(/applyRelieveSideEffects\(/.test(text),
            `${name} runs the shared relieve cascade`,
            'this path would mark the employee Inactive and leave everything else running');
    }

    for (const [what, re] of [
        ['pending leave', /Leave\.updateMany/],
        ['pending WFH/OD', /WFHODRequest\.updateMany/],
        ['pending regularization', /RegularizationRequest\.updateMany/],
        ['pending comp-off', /CompOffRequest\.updateMany/],
        ['shift swaps', /ShiftSwapRequest\.updateMany/],
        ['active deputations', /Deputation\.updateMany/],
        ['in-progress appraisals', /Appraisal\.updateMany/],
        ['shift assignments', /EmployeeShift\.updateMany/],
        ['live location tracking', /liveTrackingEnabled:\s*false/],
        ['sessions issued before relieve (PII_SECURITY_HARDENING_PLAN.md, Workstream B)', /\$inc:\s*\{\s*tokenVersion:\s*1\s*\}/],
    ]) {
        assert(re.test(effects), `the cascade closes ${what}`);
    }

    assert(/status:\s*'Relieved'/.test(sched),
        'the sweep closes the Resignation record too',
        "otherwise the list shows them as awaiting relieve and the manual button would re-run the cascade");

    assert(!/'Absconded'/.test(readCode('utils/separationEffects.js')),
        "the cascade never writes the invalid 'Absconded'",
        'the manual relieve path carried this bug independently of the initiate path');

    assert(finalSeparationStatusFor('Absconding') === 'Absconding'
        && finalSeparationStatusFor('Termination') === 'Terminated'
        && finalSeparationStatusFor('Personal') === 'Relieved',
        'final separation status maps to valid enum values for every reason');

    assert(SEPARATION_STATUSES.includes(finalSeparationStatusFor('Absconding')),
        'the absconding outcome is a value the Employee schema actually allows',
        'findByIdAndUpdate skips validators, so an invalid one is written silently');
}

// ── 4. The sweep is actually wired up ────────────────────────────────────────
console.log('\n── The scheduler is registered ──');
{
    const index = read('index.js');
    assert(/startSeparationScheduler\(\)/.test(index),
        'startSeparationScheduler() is called from index.js',
        'the file can exist and be perfectly correct while never running');
    assert(/from '\.\/services\/separationScheduler\.js'/.test(index),
        'index.js imports the separation scheduler');

    const sched = read('services/separationScheduler.js');
    assert(/sweepAllTenants\(/.test(sched),
        'the sweep runs against every tenant database',
        'a cron tick carries no X-Tenant-Code, so dedicated-DB tenants would be skipped silently');
    assert(/status:\s*'Active'/.test(sched),
        "the query filters on status 'Active', which is what makes re-runs idempotent");
    assert(/e\.relievingDate \|\| e\.lastWorkingDay/.test(sched),
        'an existing relievingDate is never overwritten',
        'an HR-recorded relieving date is a statement the sweep must not overwrite');
    assert(/if \(!relieved\.length\) return summary/.test(sched),
        'audit entries and notifications cover only employees the cascade succeeded for',
        'a failed cascade would otherwise be audited and reported as a completed relieve');
}

// ── 5. Employees cannot edit their own exit ──────────────────────────────────
console.log('\n── Separation fields are not employee-editable ──');
{
    const src = read('controllers/ProfileUpdateRequest.controller.js');
    for (const field of ['lastWorkingDay', 'relievingDate', 'rehireEligible', 'exitReason']) {
        assert(new RegExp(`'${field}'`).test(src),
            `'${field}' is on the profile-update denylist`,
            field === 'lastWorkingDay'
                ? 'an employee could otherwise push back their own exit date and keep their access'
                : '');
    }
}

console.log(`\n${checks} checks, ${failures} failed.`);
if (failures > 0) process.exit(1);
