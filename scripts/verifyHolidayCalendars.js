/**
 * verifyHolidayCalendars.js — guards Phase 4 (Holiday: per-department calendars).
 *
 * Runs with NO database and NO server. Two halves:
 *   1. Pure-logic checks on the exported helpers that don't need Mongo — date
 *      normalisation, multi-day expansion.
 *   2. A static read of every file this phase touched, asserting the invariants a
 *      later edit could silently break. `buildHolidayIndex` itself needs a live
 *      Mongo connection (it queries HolidayCalendar/HolidayCalendarAssignment/
 *      Holiday directly), so its resolution logic cannot be unit-tested here —
 *      this is why the static half matters more than usual for this phase.
 *
 * THE BUG THIS GUARDS AGAINST. Before this phase, every holiday consumer read
 * `Holiday.find({ organizationID })` directly — one list per org, no way to give
 * Sales fewer holidays than HR. ~15 call sites had to migrate to resolve a holiday
 * list PER EMPLOYEE instead. A single call site left on the old query, or a
 * `.select()` that drops department/designation/workLocation before it reaches the
 * resolver, produces a shorter holiday list with no error — exactly the failure
 * mode every earlier phase of this build kept re-finding.
 *
 * Usage: npm run verify:holiday-calendars
 */

import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import {
    normalizeHolidayDate,
    holidayDayStamps,
    orgIdOfEmployee,
} from '../utils/holidayResolver.js'
import { HOLIDAY_SCOPE_TYPES, HOLIDAY_SCOPE_RANK, HOLIDAY_SCOPE_FIELD } from '../config/enums.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

let failures = 0
let checks = 0
const ok = (label) => { checks++; console.log(`  OK   ${label}`) }
const fail = (label, detail) => {
    checks++; failures++
    console.error(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`)
}
const assert = (cond, label, detail) => (cond ? ok(label) : fail(label, detail))

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
/**
 * Source with comments stripped. These files document, at length, the exact bugs
 * they fix — a naive substring search hits the explanation and passes on the
 * strength of a comment. Phase 1 audit #9, Phase 2 audit #8, Phase 3 audit #8 were
 * all exactly this, so every check below reads code only.
 */
const readCode = (rel) => read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')

// Count occurrences of a (non-global) regex in a string.
const countOf = (re, s) => (s.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g')) || []).length

// ─────────────────────────────────────────────────────────────────────────────
console.log('\n── 1. Pure-logic: date handling ──')

{
    const withTime = new Date('2026-03-04T18:45:00.000Z')
    const norm = normalizeHolidayDate(withTime)
    assert(norm.getUTCHours() === 0 && norm.getUTCMinutes() === 0, 'normalizeHolidayDate zeroes the UTC time-of-day')
    assert(norm.getUTCDate() === withTime.getUTCDate(), 'normalizeHolidayDate does not shift the calendar day')
}
{
    const single = { date: new Date('2026-01-26T00:00:00.000Z'), endDate: null }
    const stamps = holidayDayStamps(single)
    assert(stamps.length === 1, 'a single-day holiday yields exactly one stamp')
    assert(stamps[0] === normalizeHolidayDate(single.date).getTime(), 'the stamp matches the normalised date')
}
{
    // Diwali-break style: 3 calendar days inclusive.
    const multi = { date: new Date('2026-11-08T00:00:00.000Z'), endDate: new Date('2026-11-10T00:00:00.000Z') }
    const stamps = holidayDayStamps(multi)
    assert(stamps.length === 3, 'a 3-day span expands to 3 stamps', `got ${stamps.length}`)
    const days = stamps.map(t => new Date(t).getUTCDate())
    assert(days.join(',') === '8,9,10', 'the span covers exactly the start..end days inclusive', days.join(','))
}
{
    // Guard against a corrupt/absurd endDate spinning forever.
    const runaway = { date: new Date('2026-01-01T00:00:00.000Z'), endDate: new Date('2099-01-01T00:00:00.000Z') }
    const stamps = holidayDayStamps(runaway)
    // 1 (start) + up to MAX_HOLIDAY_SPAN_DAYS continuation days = 367, not unbounded.
    assert(stamps.length <= 367, 'a runaway endDate is bounded rather than looping unbounded', `got ${stamps.length}`)
}
{
    assert(orgIdOfEmployee({ organizationID: '68abc0000000000000000001' }) === '68abc0000000000000000001',
        'orgIdOfEmployee handles a raw id string')
    assert(orgIdOfEmployee({ organizationID: { _id: '68abc0000000000000000002', name: 'Acme' } }) === '68abc0000000000000000002',
        'orgIdOfEmployee handles a populated organizationID doc')
    assert(orgIdOfEmployee({}) === null, 'orgIdOfEmployee returns null for a missing organizationID, not a throw')
}

// ─────────────────────────────────────────────────────────────────────────────
console.log('\n── 2. Precedence enum — order IS the resolution order ──')

{
    assert(JSON.stringify(HOLIDAY_SCOPE_TYPES) === JSON.stringify(['Employee', 'Department', 'Designation', 'Location']),
        'HOLIDAY_SCOPE_TYPES is Employee > Department > Designation > Location',
        JSON.stringify(HOLIDAY_SCOPE_TYPES))
    assert(HOLIDAY_SCOPE_RANK.Employee < HOLIDAY_SCOPE_RANK.Department
        && HOLIDAY_SCOPE_RANK.Department < HOLIDAY_SCOPE_RANK.Designation
        && HOLIDAY_SCOPE_RANK.Designation < HOLIDAY_SCOPE_RANK.Location,
        'HOLIDAY_SCOPE_RANK is strictly increasing in the locked precedence order')
    for (const t of HOLIDAY_SCOPE_TYPES) {
        assert(!!HOLIDAY_SCOPE_FIELD[t], `HOLIDAY_SCOPE_FIELD has an entry for scope type "${t}"`,
            'an unmapped scope type would let the resolver silently never match it')
    }
}

// ─────────────────────────────────────────────────────────────────────────────
console.log('\n── 3. holidayResolver.js — the safety nets that keep call sites honest ──')

{
    const resolver = readCode('utils/holidayResolver.js')

    // The projection safety net: OR, not AND — a single missing field must trigger
    // hydration, because a caller can select department+designation but forget
    // workLocation (this happened during this very build) and Location assignments
    // would silently never match for that caller.
    assert(/e\.department === undefined \|\| e\.designation === undefined \|\| e\.workLocation === undefined/.test(resolver),
        'the projection safety net hydrates on ANY missing field (||), not only when all three are absent (&&)',
        'an &&-combined check misses the "2 of 3 selected" case that already happened once in this build')

    // Phase 2 audit #2's exact trap, recurring risk: an empty $or throws in Mongo.
    assert(/if\s*\(!sourceClauses\.length\)\s*return/.test(resolver),
        'buildHolidayIndex guards an empty $or before querying Holiday',
        'Mongo REJECTS an empty $or outright — same trap as Phase 2 audit #2')

    // The ancestor-union default path must still be there — this is what keeps
    // Tweak Saket / Promenade / Khan Market (0 own holidays, 6 inherited) working.
    assert(/chain\.map\(o => defaultCalByOrg\.get\(o\)\)/.test(resolver),
        'the default-path resolution walks the WHOLE org chain, not just the employee\'s own org',
        'without ancestor union, every employee whose org owns zero holidays of its own loses them')

    // Restricted holidays must never count for someone who has not claimed them.
    assert(/if \(h\.isRestricted && !\(claimsByEmp\.get\(empId\)\?\.has\(k\)\)\) return/.test(resolver),
        'a restricted holiday is excluded from an employee\'s list unless THEY claimed it',
        'without this, a restricted/floating holiday would silently close the office for everyone')

    // getOrgHolidaysInRange (the deliberate org-level escape hatch) must stay
    // clearly scoped to callers with no employee in hand.
    assert(/Use this ONLY where there is no employee in hand/.test(read('utils/holidayResolver.js')),
        'getOrgHolidaysInRange documents that it must not be used where an employee is available',
        'this is the one function a lazy future edit could reach for instead of buildHolidayIndex')

    // isSystemDefault (platform-wide) must be unconditional — found live 2026-08-14:
    // it used to ride the default path only, so a named-calendar employee got NO
    // Independence Day at all while every default-path employee in the same org did.
    assert(/sourceClauses\.push\(\{ isSystemDefault: true \}\)/.test(resolver)
        && !/if\s*\(defaultOrgIDs\.size\)\s*\{[^}]*isSystemDefault: true/s.test(resolver),
        'isSystemDefault is pushed into sourceClauses unconditionally, not gated on defaultOrgIDs.size',
        'gating it back inside the defaultOrgIDs branch reintroduces the exact live bug this guards')
    assert(/systemDefaults\.forEach\(push\)/.test(resolver)
        && !/if\s*\(res\.isDefaultPath\)\s*\{[^}]*systemDefaults\.forEach\(push\)/s.test(resolver),
        'systemDefaults.forEach(push) runs for every employee, not gated on res.isDefaultPath',
        'gating it back inside isDefaultPath reintroduces the exact live bug this guards')

    // Mandatory (org-level, admin-set — distinct from isSystemDefault) must ALSO be
    // unconditional across both paths: it exists specifically so a named calendar
    // that only has one local holiday (e.g. Raksha Bandhan) cannot silently exclude
    // a day the whole org must observe (e.g. Independence Day) just because that
    // specific holiday isn't isSystemDefault.
    assert(/isMandatory: true, organizationID: \{ \$in: allChainOrgIds \}/.test(resolver),
        'sourceClauses fetches isMandatory holidays scoped to every employee\'s org chain',
        'without this the query never even fetches Mandatory-flagged holidays')
    assert(/for \(const orgId of \(res\.orgChain \|\| \[\]\)\) \(byOrgMandatory\.get\(orgId\) \|\| \[\]\)\.forEach\(push\)/.test(resolver)
        && !/if\s*\(res\.isDefaultPath\)\s*\{[^}]*byOrgMandatory/s.test(resolver),
        'byOrgMandatory unions into every employee\'s list via orgChain, not gated on isDefaultPath',
        'gating it inside isDefaultPath would silently exclude Mandatory holidays for every named-calendar employee — the exact case this flag exists for')
    assert(/orgChain: chain/.test(resolver),
        'resolution stores orgChain on BOTH the named and default paths',
        'without orgChain on the named path, Mandatory holidays could never reach a named-calendar employee')
}

// ─────────────────────────────────────────────────────────────────────────────
console.log('\n── 4. Call sites — nobody reads Holiday directly for resolution anymore ──')

// Every file that used to run its own `Holiday.find/findOne` against organizationID
// for "what holidays apply here" must now go through the resolver. Holiday.controller.js
// and HolidayCalendar.controller.js are exempt — they ARE the resolver's data source /
// management CRUD, not a resolution consumer.
const MIGRATED_FILES = [
    'controllers/Attendance.controller.js',
    'controllers/Leave.controller.js',
    'controllers/SalaryCalculation.controller.js',
    'controllers/CompOffRequest.controller.js',
    'controllers/Dashboard.controller.js',
    'controllers/Manager.controller.js',
    'controllers/HRReports.controller.js',
    'controllers/AttendanceHeatmap.controller.js',
    'utils/monthlyAttendanceEngine.js',
    'utils/monthlyAttendanceReportEngine.js',
    'utils/workflowHandlers.js',
    'utils/leaveDayContext.js',
]

for (const rel of MIGRATED_FILES) {
    const code = readCode(rel)
    const directReads = countOf(/Holiday\.(find|findOne|aggregate|countDocuments)\s*\(/, code)
    assert(directReads === 0, `${rel} has no direct Holiday.find/findOne left`,
        `found ${directReads} — a leftover direct read means this file did not migrate to the resolver`)

    const usesResolver = /from ['"].*holidayResolver\.js['"]/.test(code) || /from ['"]\.\/leaveDayContext\.js['"]/.test(code) || /from ['"]\.\.\/utils\/leaveDayContext\.js['"]/.test(code)
    assert(usesResolver, `${rel} imports the holiday resolver (directly or via leaveDayContext)`,
        'no direct read AND no resolver import would mean holidays are not being resolved at all here')
}

// notificationScheduler.js dynamic-imports the resolver per-job rather than at module
// top (matches its existing convention for every other model in the file), so check
// for the dynamic import form specifically.
{
    const sched = readCode('services/notificationScheduler.js')
    const directReads = countOf(/Holiday\.(find|findOne|aggregate|countDocuments)\s*\(/, sched)
    // Job 8 (Holiday Tomorrow Reminder) legitimately still enumerates Holiday docs —
    // it IS the anchor list the job iterates, not a per-employee resolution read.
    assert(directReads === 1, 'notificationScheduler.js has exactly one direct Holiday.find (job 8\'s own anchor list)',
        `found ${directReads} — any other direct read here should have become buildHolidayIndex/getOrgHolidaysInRange`)
    assert(/buildHolidayIndex/.test(sched), 'notificationScheduler.js uses buildHolidayIndex for per-employee jobs')
    assert(/getOrgHolidaysInRange/.test(sched), 'notificationScheduler.js uses getOrgHolidaysInRange for the whole-company digest')
}

// The two hand-copied getHolidaysAndWeeklyOffs implementations (Leave.controller.js,
// workflowHandlers.js) were Phase-1-lesson duplication — must now be ONE shared function.
{
    const leaveCtl = readCode('controllers/Leave.controller.js')
    const wfHandlers = readCode('utils/workflowHandlers.js')
    assert(!/const getHolidaysAndWeeklyOffs\s*=/.test(leaveCtl),
        'Leave.controller.js no longer has its own copy of getHolidaysAndWeeklyOffs')
    assert(!/const getHolidaysAndWeeklyOffs\s*=/.test(wfHandlers),
        'workflowHandlers.js no longer has its own copy of getHolidaysAndWeeklyOffs')
    assert(/getHolidaysAndWeeklyOffs.*leaveDayContext/.test(leaveCtl) || /leaveDayContext.*getHolidaysAndWeeklyOffs/.test(leaveCtl.replace(/\r?\n/g, ' ')),
        'Leave.controller.js imports the shared getHolidaysAndWeeklyOffs from leaveDayContext.js')
    const shared = readCode('utils/leaveDayContext.js')
    assert(/export const getHolidaysAndWeeklyOffs/.test(shared), 'utils/leaveDayContext.js exports the single shared implementation')
}

// ─────────────────────────────────────────────────────────────────────────────
console.log('\n── 5. Route ordering — literal paths before the /:calendarID wildcard ──')

{
    const routeSrc = read('routes/HolidayCalendar.route.js')
    const literalPaths = ['/active', '/assignments', '/preview', '/work-locations', '/restricted']
    const wildcardIdx = routeSrc.indexOf("'/:calendarID'")
    assert(wildcardIdx > -1, "routes/HolidayCalendar.route.js declares '/:calendarID'")
    for (const p of literalPaths) {
        const idx = routeSrc.indexOf(`'${p}`)
        assert(idx > -1 && idx < wildcardIdx, `'${p}' is declared before the '/:calendarID' wildcard`,
            'Express matches in declaration order — a wildcard declared first would swallow every literal path after it')
    }
}

// ─────────────────────────────────────────────────────────────────────────────
console.log('\n── 6. Model invariants ──')

{
    const calModel = readCode('models/HolidayCalendar.model.js')
    assert(/isDefault: true \}\s*\}\s*\)/.test(calModel.replace(/\s+/g, ' ')),
        'HolidayCalendar has a partial unique index scoping isDefault:true',
        'without it, two calendars could both claim isDefault for one org')
    assert(/organizationID: 1, name: 1 \}, \{ unique: true \}/.test(calModel.replace(/\s+/g, ' ')),
        'HolidayCalendar enforces unique (organizationID, name)')

    const optInModel = readCode('models/RestrictedHolidayOptIn.model.js')
    assert(/employeeID: 1, holidayID: 1 \}, \{ unique: true \}/.test(optInModel.replace(/\s+/g, ' ')),
        'RestrictedHolidayOptIn enforces one claim per (employee, holiday)',
        'without it a double-clicked Claim button could eat two quota slots')

    const holidayModel = readCode('models/Holiday.model.js')
    assert(/calendarID:\s*\{/.test(holidayModel), 'Holiday.model.js has the calendarID field')
    assert(/isRestricted:\s*\{/.test(holidayModel), 'Holiday.model.js has the isRestricted field')
    assert(/isHalfDay:\s*\{/.test(holidayModel), 'Holiday.model.js has the isHalfDay field')
    assert(/isMandatory:\s*\{/.test(holidayModel), 'Holiday.model.js has the isMandatory field')
}

// ─────────────────────────────────────────────────────────────────────────────
console.log('\n── 7. HolidayCalendar.controller.js — org-scope + business rules ──')

{
    const calCtl = readCode('controllers/HolidayCalendar.controller.js')

    const guardCount = countOf(/guardOrgScope\(/, calCtl)
    assert(guardCount >= 8, 'HolidayCalendar.controller.js scopes writes/reads with guardOrgScope at every mutation point',
        `found ${guardCount} call sites — an unscoped write would let an HR act on another tenant's calendar`)

    assert(/The default calendar cannot be deactivated/.test(calCtl),
        'deactivating an org\'s default calendar is refused',
        'silently dropping the fallback would strand every unassigned employee with no calendar')
    assert(/The default calendar cannot be deleted/.test(calCtl),
        'deleting an org\'s default calendar is refused')
    assert(/must have a default calendar/.test(calCtl),
        'un-defaulting the only default calendar in an org is refused')
    assert(/still has \$\{parts\.join/.test(calCtl.replace(/\s+/g, ' ')) || /still has/.test(calCtl),
        'deleting a calendar that still holds holidays or assignments is refused',
        'silent deletion would re-home those employees onto the org default without anyone choosing that')

    // E11000 double-claim handling — the exact shape of Phase 2 audit #5's fix,
    // reapplied here for the restricted-holiday claim upsert.
    assert(/e\?\.code !== 11000/.test(calCtl),
        'HandleClaimRestrictedHoliday treats a duplicate-key race as success, not a 500',
        'two concurrent clicks both missing the row and both inserting is the same shape Phase 2 audit #5 fixed for notice acknowledgements')

    // The preview endpoint must run the REAL resolver, not a second implementation.
    assert(/HandlePreviewAssignments[\s\S]{0,2000}buildHolidayIndex/.test(calCtl),
        'HandlePreviewAssignments calls buildHolidayIndex — the preview IS the real resolver, not a lookalike',
        'a hand-rolled preview implementation could drift from what payroll actually does, showing an admin the wrong outcome')

    // Create/update must hand back a POPULATED assignment — a raw ObjectId response
    // unshifts/replaces the row with bare ids, rendering every name in the "Applies
    // To" / calendar / org columns blank until the next refetch. Found on a second,
    // client-prompted audit pass — asserted here so it can't quietly regress.
    for (const handler of ['HandleCreateAssignment', 'HandleUpdateAssignment']) {
        const start = calCtl.indexOf(`export const ${handler}`)
        assert(start > -1, `${handler} exists`)
        const nextExport = calCtl.indexOf('export const', start + 10)
        const body = calCtl.slice(start, nextExport > -1 ? nextExport : calCtl.length)
        const populateCount = countOf(/\.populate\(/, body)
        assert(populateCount >= 5, `${handler} populates its response (calendar/org/department/designation/employee) before returning`,
            `found ${populateCount} .populate() calls — a bare-ObjectId response is a silent-blank-row bug, not a 500, so nothing would flag it except this check`)
    }
}

// ─────────────────────────────────────────────────────────────────────────────
console.log('\n── 8. Holiday.controller.js — calendar-aware CRUD ──')

{
    const holCtl = readCode('controllers/Holiday.controller.js')
    assert(/const resolveCalendarForWrite/.test(holCtl), 'Holiday.controller.js has resolveCalendarForWrite')
    const createUsesIt = /HandleCreateHoliday[\s\S]{0,2000}resolveCalendarForWrite/.test(holCtl)
    const updateUsesIt = /HandleUpdateHoliday[\s\S]{0,3000}resolveCalendarForWrite/.test(holCtl)
    assert(createUsesIt, 'HandleCreateHoliday resolves calendarID (explicit or org default)')
    assert(updateUsesIt, 'HandleUpdateHoliday resolves calendarID when the field is present in the request')
    assert(/isHalfDay.*cannot span multiple days/.test(holCtl.replace(/\r?\n/g, ' ')),
        'a half-day holiday is rejected if it spans more than one calendar day')
}

// ─────────────────────────────────────────────────────────────────────────────
console.log('\n── 9. Migration script — dry-run by default, every write gated on --apply ──')

{
    const mig = readCode('scripts/migrateHolidayCalendars.js')
    assert(/const APPLY = args\.includes\('--apply'\)/.test(mig), 'migrateHolidayCalendars.js requires an explicit --apply flag to write')

    // Every HolidayCalendar.create / Holiday.updateMany call must be gated on APPLY —
    // a script that writes during a "dry run" is the one thing these scripts must never do.
    const createCalls = [...mig.matchAll(/HolidayCalendar\.create\(/g)]
    for (const m of createCalls) {
        const before = mig.slice(Math.max(0, m.index - 200), m.index)
        assert(/if\s*\(APPLY\)/.test(before), 'a HolidayCalendar.create call is guarded by "if (APPLY)"',
            'an ungated create would write during a dry run, contradicting the printed "DRY RUN" banner')
    }
    const updateCalls = [...mig.matchAll(/Holiday\.updateMany\(/g)]
    for (const m of updateCalls) {
        const before = mig.slice(Math.max(0, m.index - 200), m.index)
        assert(/if\s*\(APPLY/.test(before), 'a Holiday.updateMany call is guarded by "if (APPLY...)"')
    }

    // Idempotency: only calendarID:null, non-system-default holidays are candidates —
    // an already-stamped holiday (or a named-calendar holiday an admin set by hand)
    // must never be re-stamped or overwritten.
    assert(/calendarID: null,\s*\n?\s*isSystemDefault: \{ \$ne: true \}/.test(mig.replace(/\s+/g, ' ').replace('calendarID: null, isSystemDefault', 'calendarID: null,\nisSystemDefault')) || /calendarID: null,\s*isSystemDefault: \{ \$ne: true \}/.test(mig),
        'the candidate-holiday query only matches calendarID:null, non-system-default rows',
        'without this filter, re-running the script (or running it after an admin manually assigned a calendar) could overwrite a deliberate choice')

    assert(/isDefault: true/.test(mig) && /DEFAULT_CALENDAR_NAME/.test(mig),
        'the script creates the calendar with isDefault:true and a named constant, not a magic string repeated twice')
}

// ─────────────────────────────────────────────────────────────────────────────
console.log('\n── 10. Frontend — the pre-existing dropped-field bug, and the new leak fix ──')

const FRONTEND_ROOT = path.resolve(ROOT, '..', 'companymanage_frontend')
const readFrontend = (rel) => fs.readFileSync(path.join(FRONTEND_ROOT, rel), 'utf8')
const readFrontendCode = (rel) => readFrontend(rel)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')

if (!fs.existsSync(FRONTEND_ROOT)) {
    console.log('  SKIP frontend checks — companymanage_frontend not found next to this repo')
} else {
    const thunk = readFrontendCode('src/redux/Thunks/HolidayThunk.js')

    // The exact bug this build found live: createHoliday/updateHoliday silently
    // dropped endDate and isSystemDefault, so multi-day and system-default holidays
    // were never reachable through the API even though the backend supported them
    // (0 of 31 live holidays had an endDate — this is WHY).
    const createBody = (thunk.match(/createHoliday\s*=\s*createAsyncThunk\([\s\S]{0,1200}?\}\s*\)\s*;/) || [''])[0]
    assert(/\bendDate\b/.test(createBody), 'createHoliday thunk sends endDate',
        'the original thunk destructured and posted only name/date/isOptional/description/organizationID — endDate silently never left the browser')
    assert(/\bisSystemDefault\b/.test(createBody), 'createHoliday thunk sends isSystemDefault')
    assert(/\bcalendarID\b/.test(createBody), 'createHoliday thunk sends calendarID')
    assert(/\bisMandatory\b/.test(createBody), 'createHoliday thunk sends isMandatory')

    const updateBody = (thunk.match(/updateHoliday\s*=\s*createAsyncThunk\([\s\S]{0,1200}?\}\s*\)\s*;/) || [''])[0]
    assert(/\bendDate\b/.test(updateBody), 'updateHoliday thunk sends endDate')
    assert(/\bcalendarID\b/.test(updateBody), 'updateHoliday thunk sends calendarID')
    assert(/\bisRestricted\b/.test(updateBody), 'updateHoliday thunk sends isRestricted')
    assert(/\bisHalfDay\b/.test(updateBody), 'updateHoliday thunk sends isHalfDay')
    assert(/\bisMandatory\b/.test(updateBody), 'updateHoliday thunk sends isMandatory')

    // The org-filter leak this build found live during testing: the frontend's "All
    // Organizations" choice must not silently ask the backend for zero org filter —
    // this asserts the SYMPTOM side (the thunk still omits organizationID when
    // unset, which is correct) is paired with the backend now defending that case.
    const fetchAllBody = (thunk.match(/fetchAllHolidays\s*=\s*createAsyncThunk\([\s\S]{0,1200}?\}\s*\)\s*;/) || [''])[0]
    assert(/if\s*\(organizationID\)\s*params\.append\("organizationID"/.test(fetchAllBody),
        'fetchAllHolidays only appends organizationID when one is actually selected',
        'this confirms "All Organizations" really does send no org param — the backend, not the frontend, must be the one scoping it')

    const holidayCtl = readCode('controllers/Holiday.controller.js')
    assert(/let orgIDsToQuery = null/.test(holidayCtl),
        'HandleGetAllHolidays computes an explicit org filter rather than defaulting query to {}',
        'this is the fix for the live leak: Owner picking "All Organizations" was seeing every tenant\'s holidays')
    assert(/resolveScopedOrgIds\(req\)/.test(holidayCtl),
        'HandleGetAllHolidays falls back to the caller\'s own scoped org tree when no organizationID is given')

    // The page itself must exist at its new shared location and the old duplicate
    // must be gone — "no duplicate UI, no duplicate API" was an explicit instruction
    // partway through this build.
    const pagePath = path.join(FRONTEND_ROOT, 'src/pages/shared/HolidayManagementPage.jsx')
    const oldPagePath = path.join(FRONTEND_ROOT, 'src/pages/Admin/AdminHolidayManagement.jsx')
    assert(fs.existsSync(pagePath), 'the shared HolidayManagementPage.jsx exists at pages/shared/')
    assert(!fs.existsSync(oldPagePath), 'the old pages/Admin/AdminHolidayManagement.jsx duplicate is gone',
        'two pages hitting the same API is exactly the duplication this build was told to avoid')

    const routes = readFrontendCode('src/routes/DashboardRoutes.jsx')
    assert(countOf(/path:\s*"holidays"/, routes) === 1,
        'exactly one "holidays" route is registered — no admin/HR split')
}

// ─────────────────────────────────────────────────────────────────────────────
console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : 'FAILURES FOUND'} — ${checks - failures}/${checks} passed`)
if (failures > 0) process.exit(1)
