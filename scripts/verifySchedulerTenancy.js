/**
 * verifySchedulerTenancy.js — static guard: every cron job in this codebase sweeps every
 * tenant database.
 *
 * Runs with NO database and NO server.
 *
 * THE BUG THIS GUARDS AGAINST. A cron tick carries no `X-Tenant-Code`, so a job registered
 * directly with `cron.schedule(expr, job)` runs against the DEFAULT connection only — the
 * control plane plus the pooled/shared tenants. A dedicated-database tenant silently receives
 * NOTHING: no attendance-missing alerts, no birthday wishes, no policy overdue marks. Nothing
 * errors and nothing logs, because a job that finds no data is indistinguishable from a job
 * with none to find (see utils/tenantSweep.js's header and
 * Docs/LETTERS_AUTOMATION_AND_TEMPLATES_PLAN.md §5 change log entries (g) and this session's).
 *
 * `services/letterScheduler.js` closed this gap first, wrapping every registration in
 * `sweepAllTenants(label, job)`. This file proves the same is true of every other scheduler
 * file — see the SCHEDULER_FILES map below for the current set and each one's job count —
 * and that a job later added to any of them without the wrapper is caught, not silently
 * shipped.
 *
 * Usage: npm run verify:scheduler-tenancy
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let failures = 0;
let checks = 0;

const ok = (label) => { checks++; console.log(`  OK   ${label}`); };
const fail = (label, detail) => {
    checks++; failures++;
    console.error(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
};
const assert = (cond, label, detail) => (cond ? ok(label) : fail(label, detail));

/**
 * Every scheduler file, and how many cron jobs it is expected to register.
 *
 * PER-FILE rather than one grand total: a single total tells you the number moved but not
 * which file moved it, and it was already stale here (it claimed 11 notification jobs long
 * after that file had grown to 13, so the check reported a drift it could not locate).
 * Adding a job is meant to be a deliberate edit to this map — that is the guard working,
 * not the guard being in the way.
 */
const SCHEDULER_FILES = {
    'services/letterScheduler.js': 4,
    // 14th job added by the four-module parity build: 'notice-schedule' (publish scheduled
    // notices / expire past ones).
    'services/notificationScheduler.js': 14,
    'services/policyScheduler.js': 3,
    // LWD relieve sweep — marks employees Inactive once their last working day has passed.
    'services/separationScheduler.js': 1,
};

/**
 * Every `cron.schedule(expr, <jobArg>, opts)` call in a file, with `<jobArg>` as raw text.
 * Matches on the SECOND argument only — the third (options) is free-form and irrelevant here.
 */
const cronRegistrations = (text) =>
    [...text.matchAll(/cron\.schedule\([^,]+,\s*([^,]+),/g)].map(m => m[1].trim());

console.log('── Every scheduler file exists and imports sweepAllTenants ──');
const sources = {};
for (const rel of Object.keys(SCHEDULER_FILES)) {
    const file = path.join(ROOT, rel);
    const exists = fs.existsSync(file);
    assert(exists, `${rel} exists`);
    if (!exists) continue;
    const text = fs.readFileSync(file, 'utf8');
    sources[rel] = text;
    assert(/from ['"].*utils\/tenantSweep\.js['"]/.test(text),
        `${rel} imports sweepAllTenants`,
        'a scheduler file with unwrapped cron.schedule calls cannot pass the next check');
}

console.log('\n── Every cron.schedule registration is wrapped in sweepAllTenants(...) ──');
for (const [rel, expected] of Object.entries(SCHEDULER_FILES)) {
    const text = sources[rel];
    if (!text) continue;
    const registrations = cronRegistrations(text);
    assert(registrations.length > 0, `${rel} registers at least one cron job`,
        'no cron.schedule(...) call found — did the registration syntax change?');

    assert(registrations.length === expected,
        `${rel} registers its expected ${expected} job(s)`,
        `found ${registrations.length} — a job was added or removed without updating SCHEDULER_FILES in this guard`);

    const unwrapped = registrations.filter(r => !r.startsWith('sweepAllTenants('));
    assert(unwrapped.length === 0,
        `${rel}: every scheduled job sweeps all tenant databases (${registrations.length} job(s))`,
        unwrapped.length ? `${unwrapped.join(', ')} run(s) on the shared database only` : '');

    // Every sweepAllTenants(...) call must carry a distinct, non-empty label — the label is
    // what a failed sweep's log line names, and two jobs sharing one label makes that line
    // ambiguous about which job actually failed.
    const labels = [...text.matchAll(/sweepAllTenants\(\s*'([^']*)'/g)].map(m => m[1]);
    assert(labels.every(l => l.length > 0), `${rel}: every sweep has a non-empty label`);
    assert(new Set(labels).size === labels.length, `${rel}: every sweep label is unique`,
        'a duplicate label makes a tenant-sweep failure log ambiguous about which job failed');
}
console.log('\n── Negative-test: an unwrapped registration is actually caught ──');
{
    const decoy = cronRegistrations("cron.schedule('* * * * *', runSomeJob, { timezone: 'Asia/Kolkata' })");
    const decoyUnwrapped = decoy.filter(r => !r.startsWith('sweepAllTenants('));
    assert(decoyUnwrapped.length === 1,
        'a job registered without sweepAllTenants(...) is flagged by the same rule the file-level check uses',
        'the detection regex itself is broken, so a real regression could slip past silently');
}

console.log(`\n${checks} checks, ${failures} failed.`);
if (failures > 0) process.exit(1);
