/**
 * verifyNoticeDelivery.js — guards the "a notice actually reaches somebody" behaviour.
 *
 * Runs with NO database and NO server: the audience/lifecycle logic is pure, and the rest
 * is a static read of the files that have to agree with each other.
 *
 * THE BUG THIS GUARDS AGAINST. Creating a notice wrote a document and did nothing else —
 * no in-app notification, no push, no WhatsApp. Employees only ever saw a notice if they
 * happened to open the notices page. Recipient resolution existed only as a read-time `$or`
 * filter, so there was no fan-out to hook a notification onto, and the audience list had no
 * Designation option at all.
 *
 * Usage: npm run verify:notice
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
    NOTICE_AUDIENCES, NOTICE_CATEGORIES, NOTICE_PRIORITIES, NOTICE_STATUSES, ALL_ENUMS,
} from '../config/enums.js';
import { WA_TEMPLATES, resolveTemplate } from '../config/whatsappTemplates.js';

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
 * Source with comments removed. These files DOCUMENT the bugs they fix at length — the
 * resolver's header explains exactly what a mismatch between the two directions looks
 * like — so a naive substring search would match the explanation and report the bug it
 * is describing as present.
 */
const readCode = (rel) => read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');

// ── 1. The audience enum ─────────────────────────────────────────────────────
console.log('── Designation targeting exists everywhere it has to ──');
{
    assert(NOTICE_AUDIENCES.includes('Designation-Specific'),
        'Designation-Specific is a valid notice audience',
        'the client asked for designation targeting explicitly');

    const model = read('models/Notice.model.js');
    assert(/designations\s*:\s*\[/.test(model),
        'Notice.model.js has a designations array',
        'the audience value would validate but have nowhere to store its targets');
    assert(/NOTICE_AUDIENCES/.test(model),
        'Notice.model.js takes its audience enum from config/enums.js',
        'a hardcoded copy drifts the moment an audience is added');

    const ctrl = readCode('controllers/Notice.controller.js');
    assert(/Designation-Specific/.test(ctrl),
        'Notice.controller.js handles the Designation-Specific branch');
    assert(/Designation\.find\(/.test(ctrl),
        'designation targets are validated against real Designation rows',
        'without this an arbitrary id could be posted as a target');

    const resolver = readCode('utils/noticeAudienceResolver.js');
    assert(/case\s+["']Designation-Specific["']/.test(resolver),
        'the PUSH direction resolves Designation-Specific to employees');
    assert(/audience:\s*["']Designation-Specific["']/.test(resolver),
        'the PULL direction lets a designation-targeted notice be read');

    // ── The response has to CARRY it as far as the screen ────────────────────
    // A notice can be stored, delivered and still be invisible, which is worse than a
    // crash: every one of these was a silent drop found by audit, not by anything failing.
    assert(/designation_notices/.test(ctrl),
        'HandleAllNotice returns a designation_notices bucket');
    // The real merge lives in HRNoticesSlice.js, not AdminPageSlice.js/NoticesPage.jsx (a
    // stale target from before a refactor — confirmed by grepping the whole frontend for
    // every real reference to these buckets).
    assert(/designation_notices/.test(read('../companymanage_frontend/src/redux/Slices/HRNoticesSlice.js')),
        'HRNoticesSlice merges the designation_notices bucket',
        'a bucket missing from the merge is invisible — the notice is created and delivered and simply never appears in the Admin list');
    assert(/designation_notices/.test(read('swagger-employee.js')),
        'the documented response shape includes designation_notices');

    // The Admin twin of HandleAllNotice — same drift risk, different file.
    const admin = readCode('controllers/LegacyAdminReads.controller.js');
    const twin = admin.slice(admin.indexOf('HandleGetAllNoticesForAdmin'), admin.indexOf('HandleGetAllNoticesForAdmin') + 1500);
    assert(/populate\(["']designations["']/.test(twin),
        'the Admin notices twin populates designations',
        'without it a designation-targeted notice returns raw ObjectIds and renders an empty audience');
    assert(/isPinned:\s*-1/.test(twin),
        'the Admin notices twin sorts pinned-first like its counterpart');
}

// ── 2. The two directions cannot drift ───────────────────────────────────────
console.log('\n── Fan-out and read-filter agree on every audience ──');
{
    const resolver = readCode('utils/noticeAudienceResolver.js');

    // Split the file at the PULL function so each half is searched for its own audiences —
    // otherwise a value present only in one direction still matches the whole file.
    const pullStart = resolver.indexOf('buildNoticeVisibilityClauses');
    assert(pullStart > 0, 'buildNoticeVisibilityClauses exists in the resolver');
    const pushHalf = resolver.slice(0, pullStart);
    const pullHalf = resolver.slice(pullStart);

    for (const audience of NOTICE_AUDIENCES) {
        assert(pushHalf.includes(audience),
            `PUSH resolves "${audience}"`,
            'a notice with this audience would notify nobody');
        assert(pullHalf.includes(audience),
            `PULL exposes "${audience}"`,
            'employees would be pushed a notice they then cannot open');
    }

    // Both directions must live in ONE file — the Phase 1 lesson that produced bugs #1 and #4.
    const ctrl = readCode('controllers/Notice.controller.js');
    assert(/from\s+["']\.\.\/utils\/noticeAudienceResolver\.js["']/.test(ctrl),
        'the controller imports the resolver rather than carrying its own copy');
    assert(!/audience:\s*["']Organization["']\s*,\s*organizationID/.test(ctrl),
        'the controller does not rebuild the org visibility clause inline',
        'a second copy of the audience rules is exactly how the two directions drift apart');
}

// ── 3. Publication happens exactly once, through one function ────────────────
console.log('\n── Delivery has a single entry point and is idempotent ──');
{
    const ctrl = readCode('controllers/Notice.controller.js');

    assert(/export const publishNotice/.test(ctrl),
        'publishNotice is exported so the cron can reuse it');
    assert(/if\s*\(notice\.publishedAt\)\s*return/.test(ctrl),
        'publishNotice refuses a notice that already went out',
        'editing a published notice would re-push it to the whole company');
    assert(/_id:\s*notice\._id,\s*publishedAt:\s*null/.test(ctrl),
        'the publish stamp is claimed atomically in the query filter',
        'a read-then-write guard lets two app instances running the same cron tick both publish, and the whole company gets the notice twice');
    assert(/if\s*\(!claim\.modifiedCount\)/.test(ctrl),
        'losing the publish claim stops the dispatch',
        'claiming atomically but dispatching anyway defeats the point');
    assert(/NotificationService\.emit\(/.test(ctrl),
        'publication emits through NotificationService',
        'a hand-rolled AppNotification.create would skip push, config gating and branding');

    // Exactly one emit call in the whole controller — a second one is a second delivery path.
    const emits = (ctrl.match(/NotificationService\.emit\(/g) || []).length;
    assert(emits === 1,
        'exactly one emit call exists in the notice controller',
        `found ${emits} — every delivery must go through publishNotice()`);

    const sched = readCode('services/notificationScheduler.js');
    assert(/publishNotice/.test(sched),
        'the notice cron calls publishNotice()',
        'a cron that reimplements delivery is Phase 1 bug #1 all over again');
    assert(/status:\s*['"]Scheduled['"]/.test(sched),
        'the cron looks for Scheduled notices whose time has come');
    assert(/notice-schedule/.test(sched),
        'the notice sweep is registered with its own tenant-sweep label');
}

// ── 4. Lifecycle rules ───────────────────────────────────────────────────────
console.log('\n── Lifecycle: a future publishAt always wins ──');
{
    const ctrl = readCode('controllers/Notice.controller.js');
    assert(/resolveStatus/.test(ctrl), 'a single resolveStatus() decides the saved status');

    // The rule stated in prose in the controller, asserted here: a future date must never
    // publish immediately, whatever status the client asked for.
    const src = read('controllers/Notice.controller.js');
    // Match to the first `}` at column 0 — the arrow function's parameter list contains
    // `now = new Date()`, so a `\(([^)]*)\)` param capture stops at the WRONG parenthesis
    // and the extraction silently fails.
    const fnMatch = src.match(/const resolveStatus = ([\s\S]*?\n\})/);
    assert(!!fnMatch, 'resolveStatus is a readable single expression');
    if (fnMatch) {
        // The real function is executed rather than pattern-matched: the rule it enforces
        // ("a future date always wins") is behavioural, and a regex asserting the code LOOKS
        // right would keep passing after someone inverted the comparison.
        const resolveStatus = new Function(
            'NOTICE_STATUSES', 'oneOf',
            `return (${fnMatch[1]})`
        )(NOTICE_STATUSES, (v, allowed, fb) => (allowed.includes(v) ? v : fb));

        const now = new Date('2026-08-12T10:00:00Z');
        const future = new Date('2026-08-20T09:00:00Z');
        const past = new Date('2026-08-01T09:00:00Z');

        assert(resolveStatus('Published', future, now) === 'Scheduled',
            'a future publishAt forces Scheduled even when Published was requested',
            'this is the one mistake that cannot be undone once phones have buzzed');
        assert(resolveStatus('Published', past, now) === 'Published',
            'a past publishAt publishes immediately');
        assert(resolveStatus('Published', null, now) === 'Published',
            'no publishAt publishes immediately');
        assert(resolveStatus('Draft', future, now) === 'Draft',
            'a draft stays a draft regardless of dates');
        assert(resolveStatus('Draft', null, now) === 'Draft',
            'a draft with no date is still a draft');
        assert(resolveStatus('Scheduled', null, now) === 'Published',
            'asking for Scheduled with no date publishes rather than stranding the notice',
            'a Scheduled notice with publishAt null would never be picked up by the cron');
        assert(resolveStatus('nonsense', null, now) === 'Published',
            'an unknown status falls back to the pre-existing behaviour');
    }
}

// ── 5. Legacy rows stay visible ──────────────────────────────────────────────
console.log('\n── Notices created before `status` existed are still readable ──');
{
    const ctrl = readCode('controllers/Notice.controller.js');
    assert(/status:\s*\{\s*\$exists:\s*false\s*\}/.test(ctrl),
        'the employee visibility filter accepts rows with no status field',
        'a plain {status:"Published"} filter hides EVERY pre-existing notice from every employee');
    assert(/expiresAt:\s*\{\s*\$gt/.test(ctrl),
        'expiry is filtered in the query, not trusted from the status field',
        'if the cron is down an expired notice would stay on screen');
}

// ── 6. Notification plumbing ─────────────────────────────────────────────────
console.log('\n── The notification stack knows what a notice is ──');
{
    const svc = readCode('utils/NotificationService.js');
    assert(/noticePublished:\s*["']notices["']/.test(svc),
        'noticePublished is gated on its OWN config key, not `announcements`',
        'announcements is the product What\'s New feed — one switch must not mute both');
    assert(/noticePublished:\s*["']notice["']/.test(svc),
        'noticePublished maps to the AppNotification type "notice"');

    const appNotif = read('models/AppNotification.model.js');
    assert(/"notice"/.test(appNotif),
        'AppNotification.type accepts "notice"',
        'without the enum value every notice notification fails validation and silently emits nothing');

    const cfg = read('models/NotificationConfig.model.js');
    assert(/\n\s*notices:\s*\{/.test(cfg),
        'NotificationConfig declares a `notices` toggle');
    assert(/noticePublished:\s*\{\s*type:\s*Boolean/.test(cfg),
        'NotificationConfig declares the whatsapp.noticePublished sub-toggle');

    assert(/push\s*=\s*true/.test(svc),
        'emit() accepts a push flag so a notice can be in-app only');
}

// ── 7. WhatsApp template ─────────────────────────────────────────────────────
console.log('\n── The WhatsApp template is registered and Meta-safe ──');
{
    assert(!!WA_TEMPLATES.noticePublished,
        'noticePublished is registered in the template registry',
        'an unknown event is a silent warn+skip, indistinguishable from a disabled channel');

    const args = resolveTemplate('noticePublished', {
        companyName: 'A Very Long Example Private Limited',
        name: 'Priya',
        category: 'Policy',
        title: 'Diwali holiday\nschedule   updated',
        publishedOn: '12 Aug 2026',
    });
    assert(!!args, 'the template resolves to send arguments');
    if (args) {
        const bad = (args.bodyParams || []).filter(
            (p) => typeof p === 'string' && (/[\n\t]/.test(p) || /\s{4,}/.test(p))
        );
        assert(bad.length === 0,
            'no body parameter contains a newline, tab or 4+ spaces',
            `Meta rejects such values (#132018): ${JSON.stringify(bad)}`);
        assert((args.bodyParams || []).every((p) => String(p ?? '').length <= 1024),
            'every body parameter is inside Meta\'s 1024-character cap');
        assert((args.headerParams || []).every((p) => String(p ?? '').length <= 60),
            'the header parameter fits Meta\'s 60-character header limit',
            'a long company name fails at SEND time on a template approved with a short sample');
        assert(!/\{\{\d+\}\}$/.test(WA_TEMPLATES.noticePublished.body.trim()),
            'the template body does not end on a variable',
            'Meta rejects that at submission, which is invisible until someone tries to get it approved');
    }

    const cfg = read('models/NotificationConfig.model.js');
    const waBlock = cfg.slice(cfg.indexOf('whatsapp: {'));
    assert(/noticePublished:\s*\{\s*type:\s*Boolean,\s*default:\s*false/.test(waBlock),
        'whatsapp.noticePublished defaults to FALSE while the template is unapproved',
        'defaulting on would fill WhatsAppLog with failed sends for every notice');
}

// ── 8. Acknowledgment ────────────────────────────────────────────────────────
console.log('\n── Acknowledgment is per-person, paginated and cleaned up ──');
{
    const ack = read('models/NoticeAcknowledgment.model.js');
    assert(/\{\s*noticeID:\s*1,\s*employeeID:\s*1\s*\}\s*,\s*\{\s*unique:\s*true\s*\}/.test(ack),
        'one acknowledgment row per (notice, employee)',
        'without the unique index the upsert can race into duplicate rows and skew the stats');
    assert(/readAt/.test(ack) && /acknowledgedAt/.test(ack),
        'read and acknowledged are separate timestamps',
        'a compliance notice must distinguish "opened" from "confirmed"');

    const ctrl = readCode('controllers/Notice.controller.js');
    assert(/\$setOnInsert:\s*\{\s*readAt/.test(ctrl),
        'readAt is only stamped on insert',
        're-opening a notice must not reset when it was first seen');
    assert(/parseInt\(req\.query\.page/.test(ctrl) && /parseInt\(req\.query\.limit/.test(ctrl),
        'the acknowledgments endpoint is server-paginated',
        'an org-wide notice can address thousands of people');
    assert(/NoticeAcknowledgment\.deleteMany/.test(ctrl),
        'deleting a notice removes its acknowledgment rows',
        'orphan rows accumulate forever and would be counted against a later notice id');
    assert(/code\s*!==\s*11000/.test(ctrl),
        'a duplicate-key race on the acknowledgment upsert is retried, not 500ed',
        'two concurrent upserts (a double-clicked Acknowledge button) both miss the row and both insert; the unique index rejects the loser');
    assert(!/setDefaultsOnInsert/.test(ctrl),
        'the acknowledgment upsert does not use setDefaultsOnInsert',
        'Mongoose would inject acknowledgedAt:null into $setOnInsert while $set writes the same path — Mongo rejects that outright');
}

// ── 8b. Editing a notice does not strand its old targets ─────────────────────
console.log('\n── Changing the audience clears the legacy singular mirrors ──');
{
    const ctrl = readCode('controllers/Notice.controller.js');
    assert(/patch\.department = null/.test(ctrl) && /patch\.employee = null/.test(ctrl),
        'switching away from Department/Employee-Specific nulls the legacy singular field',
        'the back-reference diff reads `updated.department` too, so a stale id keeps the notice in Department.notice forever, on a department it no longer addresses');
}

// ── 9. Authorization ─────────────────────────────────────────────────────────
console.log('\n── A notice cannot be read or acknowledged by the wrong person ──');
{
    const ctrl = readCode('controllers/Notice.controller.js');
    assert(/const canReadNotice/.test(ctrl),
        'a single canReadNotice() decides employee-facing access');
    assert(/canReadNotice\(req,\s*notice\)/.test(ctrl),
        'the single-notice and acknowledge handlers both use it',
        'the old handler tested only the org tree, so any employee could open a notice addressed to one named colleague');
    assert(/guardOrgScope/.test(ctrl),
        'management handlers guard the org scope',
        'update/delete keyed only on a document id is a cross-tenant IDOR');

    // readCode, not read: the route file's own comment WARNS about this ordering and quotes
    // "/:noticeID" inside it, so a comment-inclusive search finds the warning before the
    // route and reports the very bug the warning exists to prevent. (Phase 1 audit #9.)
    const routes = readCode('routes/Notice.route.js');
    const channelsIdx = routes.indexOf('"/channels"');
    const paramIdx = routes.indexOf('"/:noticeID"');
    assert(channelsIdx > 0 && paramIdx > 0 && channelsIdx < paramIdx,
        'the static /channels route is declared before /:noticeID',
        'otherwise Express matches "channels" as a notice id and the endpoint 404s');
}

// ── 10. No hardcoded enums ───────────────────────────────────────────────────
console.log('\n── Enums are single-sourced ──');
{
    assert(!!ALL_ENUMS.notice,
        'notice enums are exposed on /config/enums for the frontend');
    for (const key of ['audiences', 'categories', 'priorities', 'statuses']) {
        assert(Array.isArray(ALL_ENUMS.notice[key]) && ALL_ENUMS.notice[key].length > 0,
            `ALL_ENUMS.notice.${key} is a non-empty list`);
    }
    assert(ALL_ENUMS.notice.audiences === NOTICE_AUDIENCES,
        'the exposed audience list IS the one the model validates against',
        'a copy would let the UI offer a value the schema rejects');

    assert(NOTICE_CATEGORIES.includes('General') && NOTICE_PRIORITIES.includes('Normal'),
        'the schema defaults are members of their own enums',
        'a default outside its enum fails validation on every insert');
    assert(NOTICE_STATUSES.includes('Published'),
        'the status default is a member of the status enum');
}

// ── Summary ──────────────────────────────────────────────────────────────────
console.log(`\n${checks} checks, ${failures} failed.`);
process.exit(failures ? 1 : 0);
