import mongoose from "mongoose"
import { Holiday } from "../models/Holiday.model.js"
import { HolidayCalendar } from "../models/HolidayCalendar.model.js"
import { HolidayCalendarAssignment } from "../models/HolidayCalendarAssignment.model.js"
import { RestrictedHolidayOptIn } from "../models/RestrictedHolidayOptIn.model.js"
import { fetchAncestorOrganizationIds } from "./hierarchy.js"
import { resolveAssignmentsBulk } from "./assignmentResolver.js"
import { HOLIDAY_SCOPE_TYPES, HOLIDAY_SCOPE_RANK } from "../config/enums.js"

// ─────────────────────────────────────────────────────────────────────────────
//  holidayResolver — "which holidays apply to THIS employee?"
//
//  Before Phase 4 the answer was purely org-level: every consumer ran
//  `Holiday.find({ organizationID: { $in: [ownOrg, ...ancestors] }, date: range })`
//  and every employee in an org got the same list. Departments could not differ.
//
//  Now an employee resolves to exactly ONE HolidayCalendar:
//
//      Employee > Department > Designation > Location > (org default)
//
//  first match wins, no merging. The order is HOLIDAY_SCOPE_TYPES, read as a rank —
//  it is not restated here, so the enum stays the single source of truth.
//
//  ── THE PART THAT IS EASY TO GET WRONG ──────────────────────────────────────
//  The org-default path is NOT "the employee's own org's calendar". It is the
//  ancestor UNION, because that is what the old queries did and payroll depends on
//  it: Tweak Saket / Promenade / Khan Market own zero holidays and see only the six
//  their parent Tweak NCR defines; Impavido sees its own 2 PLUS Kanpeki Group's 10.
//  Resolving those employees to a single own-org calendar would silently delete
//  holidays from live payroll for 176 people. So:
//
//      default path → own org's default calendar
//                   + EVERY ancestor org's default calendar
//                   + any holiday in that org chain with no calendarID
//
//      named path   → exactly that calendar's holidays. No union, no ancestors,
//                     no null-calendar pickup.
//
//  ── DEPUTATION: "own org" means the ATTENDANCE axis, not the employer ────────
//  DEPUTATION.md §3's Attendance row is explicit: "Host holiday calendar applies
//  when attendanceOwner: 'host'" (the default). An employee legally employed by
//  org A but working at org B's premises observes B's holidays, not A's — so the
//  org chain this resolver walks is `resolveAssignment(...).attendanceOrgID`,
//  not `employee.organizationID`, for anyone currently deputed with attendance on
//  the host. host department/designation are substituted the same way (mirrors
//  utils/deputationVisibility.js's fillDeputedHostFields) — a Department/
//  Designation-scoped calendar assignment in the host's tree is keyed to the
//  HOST's own Department/Designation collection; matching it against the
//  employee's home-side ids can never hit (they belong to a different org's
//  collection entirely), silently losing that finer scope down to the org
//  default. No-op for the non-deputed majority and for a deputation whose
//  attendanceOwner is 'home' — both leave the employee's own org untouched.
//  Found live 2026-08-17: Anshu Saini (home Salon Basics, deputed to Salon India
//  Technologies with attendanceOwner:'host') showed no Independence Day at all —
//  Salon India's Aug-15 holiday is org-scoped (not isSystemDefault), so it was
//  invisible from the Salon Basics org chain her records resolved against.
//
//  The named path being exact is the feature: it is the only way "Sales has no
//  holiday, only HR does" can be expressed without something leaking back in.
//
//  ── EXCEPT system defaults, which are unconditional on BOTH paths ────────────
//  isSystemDefault:true holidays (organizationID: null — e.g. Independence Day,
//  Republic Day, Gandhi Jayanti) are unioned into EVERY employee's list regardless
//  of path. They used to ride the default path only, on the theory that "named
//  path is exact" should apply to them too — that was wrong: a department calendar
//  scoping out ORG-level holidays ("Sales has none, HR does") is a legitimate
//  business choice; a department calendar silently deleting a day the whole
//  country observes is not a choice anyone made, it was this resolver treating
//  two different kinds of "default" as one. Found live 2026-08-14: every
//  named-calendar employee had no Independence Day at all while default-path
//  employees in the same org correctly did. Fixed by pushing `{isSystemDefault:
//  true}` unconditionally into sourceClauses and into every employee's collected
//  list, not gated on isDefaultPath. Do not re-gate this — it will silently
//  reintroduce the exact bug this comment is describing.
// ─────────────────────────────────────────────────────────────────────────────

const idOf = (v) => {
    if (v == null) return null
    if (typeof v === "string") return v
    if (v instanceof mongoose.Types.ObjectId) return v.toString()
    if (typeof v === "object" && v._id) return v._id.toString()
    return v.toString()
}

/** Org id of an employee — tolerant of organizationID being an ObjectId or a populated doc. */
export const orgIdOfEmployee = (emp) => idOf(emp?.organizationID)

/** Midnight-UTC normalisation. MUST be setUTCHours — holiday dates are stored as
 *  UTC midnight (verified: 0 of 31 live rows deviate) and every consumer compares
 *  against UTC-midnight day keys. Local setHours on an IST host shifts a day. */
export const normalizeHolidayDate = (date) => {
    const d = new Date(date)
    d.setUTCHours(0, 0, 0, 0)
    return d
}

// Every day a holiday covers, as UTC-midnight timestamps. Multi-day holidays
// (endDate set) expand to the whole span; single-day yields one entry.
// Bounded so a corrupt endDate far in the future cannot spin forever.
const MAX_HOLIDAY_SPAN_DAYS = 366
export const holidayDayStamps = (holiday) => {
    const start = normalizeHolidayDate(holiday.date)
    const stamps = [start.getTime()]
    if (!holiday.endDate) return stamps
    const end = normalizeHolidayDate(holiday.endDate)
    let cursor = start.getTime() + 86400000
    let guard = 0
    while (cursor <= end.getTime() && guard < MAX_HOLIDAY_SPAN_DAYS) {
        stamps.push(cursor)
        cursor += 86400000
        guard++
    }
    return stamps
}

// Org chain (own org first, then ancestors) with a per-call memo so a 400-employee
// payroll run across 6 orgs does 6 hierarchy lookups, not 400. fetchAncestorOrganizationIds
// is itself cached for 30 min, but the memo also collapses the await.
const buildOrgChains = async (orgIds) => {
    const chains = new Map()
    for (const orgId of orgIds) {
        if (!orgId || chains.has(orgId)) continue
        const ancestors = await fetchAncestorOrganizationIds(orgId)
        chains.set(orgId, [orgId, ...ancestors.map(a => a.toString())])
    }
    return chains
}

// Does this assignment match this employee? Total over HOLIDAY_SCOPE_TYPES: an
// unknown scopeType returns false (fails closed — never assigns a wrong calendar).
const assignmentMatches = (assignment, employee) => {
    switch (assignment.scopeType) {
        case "Employee":
            return (assignment.employeeIDs || []).some(id => idOf(id) === idOf(employee._id))
        case "Department":
            return (assignment.departmentIDs || []).some(id => idOf(id) === idOf(employee.department))
        case "Designation":
            return (assignment.designationIDs || []).some(id => idOf(id) === idOf(employee.designation))
        case "Location": {
            // Employee.workLocation is free text — compare case-insensitively and trimmed
            // so "Head Office" and "head office " are the same place.
            const empLoc = (employee.workLocation || "").trim().toLowerCase()
            if (!empLoc) return false
            return (assignment.locations || []).some(l => (l || "").trim().toLowerCase() === empLoc)
        }
        default:
            return false
    }
}

// Rank assignments most-specific first. Scope rank dominates; `priority` breaks ties
// WITHIN one scope type; createdAt breaks ties within one priority (stable + oldest-wins,
// matching LeavePlanAssignmentRule's `.sort({ priority: 1, createdAt: 1 })`).
const bySpecificity = (a, b) => {
    const ra = HOLIDAY_SCOPE_RANK[a.scopeType] ?? 99
    const rb = HOLIDAY_SCOPE_RANK[b.scopeType] ?? 99
    if (ra !== rb) return ra - rb
    if ((a.priority ?? 100) !== (b.priority ?? 100)) return (a.priority ?? 100) - (b.priority ?? 100)
    return new Date(a.createdAt || 0) - new Date(b.createdAt || 0)
}

/**
 * The batch index. ONE pass for a whole payroll run / attendance month.
 *
 * @param {Array}  employees  lean Employee docs. Each needs _id, organizationID and
 *                            — to match on those axes — department, designation,
 *                            workLocation. A missing field simply never matches that
 *                            scope type; it does not throw.
 * @param {Date}   startDate  inclusive range start (holidays overlapping the range)
 * @param {Date}   endDate    inclusive range end
 * @param {object} opts
 *        opts.includeRestricted  when true (default) restricted holidays are returned
 *                                in the list but ONLY for employees who claimed them.
 *
 * Query cost is constant: 1 calendars + 1 assignments + 1 holidays + 1 opt-ins,
 * plus one cached hierarchy walk per distinct org.
 *
 * @returns {Promise<HolidayIndex>}
 */
export const buildHolidayIndex = async (employees, startDate, endDate, opts = {}) => {
    const { includeRestricted = true } = opts
    // ⚠️ Normalise to PLAIN objects before anything spreads them. Two places below build a
    // new employee object with `{ ...emp, ... }` (hydration fill-in, deputation org remap),
    // and spreading a HYDRATED Mongoose document copies only its own props — `$__` and
    // `_doc` — silently dropping every schema field, `_id` included. The next loop then does
    // `emp._id.toString()` and dies with "Cannot read properties of undefined (reading
    // 'toString')". Found live 2026-08-19: `/attendance/my-attendance` 500'd for exactly one
    // employee — the only DEPUTED one, i.e. the only one whose org remap took the spread —
    // because HandleGetAttendanceByEmployee passes `Employee.findOne(...)` without `.lean()`.
    // The JSDoc asks for lean docs; this makes a hydrated one behave the same instead of
    // throwing. A doc that is already lean has no `toObject`, so this is a no-op for it.
    const list = (Array.isArray(employees) ? employees.filter(Boolean) : [])
        .map(e => (typeof e.toObject === "function" ? e.toObject() : e))

    const empty = makeIndex(new Map(), new Map(), new Map())
    if (!list.length) return empty

    // ── Projection safety net ───────────────────────────────────────────────────
    // Resolution matches on department / designation / workLocation. A caller whose
    // .select() omitted even ONE of the three would silently never match THAT axis —
    // no error, just an employee who should be on a Location-scoped calendar quietly
    // falling through to Department, or to the org default. That is the exact failure
    // mode this build keeps re-finding (a dropped field produces a shorter list, never
    // a throw), and it already happened once inside this same build: several existing
    // callers select department + designation for their OWN purposes but never
    // workLocation, because nothing needed it before this resolver existed.
    // `undefined` (Mongoose omitted the field) triggers hydration; `null`/`""` (field
    // was selected and is genuinely empty) does not — so this costs nothing for a
    // caller that already projects correctly.
    const needsHydration = list.filter(e =>
        e.department === undefined || e.designation === undefined || e.workLocation === undefined
    )
    let employeeList = list
    if (needsHydration.length) {
        const { Employee } = await import("../models/Employee.model.js")
        const hydrated = await Employee.find({ _id: { $in: needsHydration.map(e => e._id) } })
            .select("_id organizationID department designation workLocation")
            .lean()
        const byId = new Map(hydrated.map(h => [h._id.toString(), h]))
        employeeList = list.map(e => {
            const h = byId.get(e._id?.toString())
            return h ? { ...e, department: h.department, designation: h.designation, workLocation: h.workLocation } : e
        })
    }

    // ── Deputation: resolve org chain from the ATTENDANCE axis, not the employer ──
    // See the module header. `resolveAssignmentsBulk` is a no-op read (one Deputation
    // query for the whole batch) and returns `isDeputed:false` for everyone not
    // currently deputed, so this is a pass-through for the ordinary case.
    const deputationResolved = await resolveAssignmentsBulk(employeeList, endDate)
    employeeList = employeeList.map(emp => {
        const r = deputationResolved.get(idOf(emp._id))
        // Untouched unless actually deputed AND the attendance axis points at the host —
        // an attendanceOwner:'home' deputation (payroll/leave moved, attendance did not)
        // must keep resolving against the employee's own org, same as no deputation at all.
        if (!r?.isDeputed || idOf(r.attendanceOrgID) === idOf(r.legalOrgID)) return emp
        const dep = r.deputation
        return {
            ...emp,
            organizationID: r.attendanceOrgID,
            department: dep?.hostDepartmentID || emp.department,
            designation: dep?.hostDesignationID || emp.designation,
        }
    })

    const orgIds = [...new Set(employeeList.map(orgIdOfEmployee).filter(Boolean))]
    if (!orgIds.length) return empty

    const chains = await buildOrgChains(orgIds)
    const allChainOrgIds = [...new Set([...chains.values()].flat())]

    const [calendars, assignments] = await Promise.all([
        HolidayCalendar.find({ organizationID: { $in: allChainOrgIds }, isActive: true })
            .select("_id name organizationID isDefault restrictedHolidayQuota")
            .lean(),
        HolidayCalendarAssignment.find({ organizationID: { $in: allChainOrgIds }, isActive: true })
            .select("_id calendarID organizationID scopeType departmentIDs designationIDs employeeIDs locations priority createdAt")
            .lean(),
    ])

    const calendarById = new Map(calendars.map(c => [c._id.toString(), c]))
    // org → its default calendar (active only). A deactivated default simply drops out
    // and the org falls back to null-calendar holidays, which is the pre-Phase-4 read.
    const defaultCalByOrg = new Map()
    for (const c of calendars) {
        if (c.isDefault) defaultCalByOrg.set(c.organizationID.toString(), c)
    }

    // org → assignments declared AT that org, pre-sorted. Assignments pointing at a
    // missing/inactive calendar are dropped here so they can never win a match and
    // strand an employee on a calendar with no holidays.
    const assignmentsByOrg = new Map()
    for (const a of assignments) {
        if (!calendarById.has(idOf(a.calendarID))) continue
        const key = a.organizationID.toString()
        if (!assignmentsByOrg.has(key)) assignmentsByOrg.set(key, [])
        assignmentsByOrg.get(key).push(a)
    }
    for (const arr of assignmentsByOrg.values()) arr.sort(bySpecificity)

    // ── Resolve each employee to a calendar (or to the default union) ────────────
    const resolution = new Map() // empId → { calendarID|null, isDefaultPath, sourceCalendarIDs[], sourceOrgIDs[] }
    const namedCalIDs = new Set()
    const defaultCalIDs = new Set()
    const defaultOrgIDs = new Set()

    for (const emp of employeeList) {
        // Total, like the rest of this resolver: an employee with no resolvable id is
        // skipped (they get the empty-index reads) rather than throwing mid-payroll.
        const empId = idOf(emp._id)
        if (!empId) continue
        const orgId = orgIdOfEmployee(emp)
        const chain = (orgId && chains.get(orgId)) || []

        let matched = null
        // Own org first, then ancestors: a company's own assignment beats the group's.
        for (const chainOrgId of chain) {
            const candidates = assignmentsByOrg.get(chainOrgId) || []
            const hit = candidates.find(a => assignmentMatches(a, emp))
            if (hit) { matched = hit; break }
        }

        if (matched) {
            const calId = idOf(matched.calendarID)
            namedCalIDs.add(calId)
            resolution.set(empId, {
                calendarID: calId,
                calendarName: calendarById.get(calId)?.name || "",
                restrictedHolidayQuota: calendarById.get(calId)?.restrictedHolidayQuota || 0,
                isDefaultPath: false,
                assignmentID: matched._id.toString(),
                scopeType: matched.scopeType,
                sourceCalendarIDs: [calId],
                sourceOrgIDs: [],
                // Kept even on the named (exact) path — Mandatory holidays are the one
                // thing that still unions in regardless of path; see below.
                orgChain: chain,
            })
            continue
        }

        // Default path — the ancestor union that reproduces pre-Phase-4 behaviour.
        const chainDefaults = chain.map(o => defaultCalByOrg.get(o)).filter(Boolean)
        chainDefaults.forEach(c => defaultCalIDs.add(c._id.toString()))
        chain.forEach(o => defaultOrgIDs.add(o))
        const ownDefault = chainDefaults[0] || null
        resolution.set(empId, {
            calendarID: ownDefault ? ownDefault._id.toString() : null,
            calendarName: ownDefault?.name || "",
            restrictedHolidayQuota: ownDefault?.restrictedHolidayQuota || 0,
            isDefaultPath: true,
            assignmentID: null,
            scopeType: null,
            sourceCalendarIDs: chainDefaults.map(c => c._id.toString()),
            sourceOrgIDs: chain,
            orgChain: chain,
        })
    }

    // ── One holiday query covering every path ───────────────────────────────────
    // Multi-day holidays: a holiday overlaps the window when it STARTS on or before
    // the window end AND ends (endDate, or date when absent) on or after the start.
    const rangeStart = normalizeHolidayDate(startDate)
    const rangeEnd = new Date(endDate)
    const overlapsWindow = {
        date: { $lte: rangeEnd },
        $or: [
            { endDate: null, date: { $gte: rangeStart } },
            { endDate: { $exists: false }, date: { $gte: rangeStart } },
            { endDate: { $gte: rangeStart } },
        ],
    }

    const sourceClauses = []
    const allCalIDs = [...namedCalIDs, ...defaultCalIDs]
    if (allCalIDs.length) sourceClauses.push({ calendarID: { $in: allCalIDs } })
    if (defaultOrgIDs.size) {
        // Legacy/unstamped rows still belong to their org's default calendar.
        sourceClauses.push({ calendarID: null, organizationID: { $in: [...defaultOrgIDs] } })
    }
    // System defaults (isSystemDefault: true — e.g. Independence Day, Republic Day,
    // Gandhi Jayanti) are UNCONDITIONAL: every employee gets them regardless of which
    // calendar they resolve to. Unconditional, not "default path only" — a named
    // calendar's "exact, no union" rule exists to scope ORG-level holidays ("Sales has
    // none, HR does"); it was never meant to let a department calendar accidentally
    // opt someone out of a day the whole country observes. Confirmed live 2026-08-14:
    // named-calendar employees (e.g. Packmen Exi... staff, calendar-assigned, showing
    // their own Aug-28 holiday) had NO Independence Day (Aug 15, isSystemDefault) on
    // their attendance grid at all, while every default-path employee in the same org
    // correctly did. Always fetched, independent of whether any employee in this batch
    // is on the default path.
    sourceClauses.push({ isSystemDefault: true })
    // Mandatory (org-level, admin-set — distinct from isSystemDefault which is
    // PLATFORM-wide): an org's own holiday that must reach every calendar within that
    // org's tree, named or default, exactly like isSystemDefault does platform-wide.
    // Added 2026-08-14 precisely for this gap: a department calendar holding only one
    // local observance (e.g. Raksha Bandhan) silently excluded Independence Day for
    // everyone on it, because it is a real org-scoped Holiday (organizationID: Kanpeki
    // Group, calendarID: null), not isSystemDefault — "named path is exact" is correct
    // for ordinary org holidays, but an admin needs an escape hatch for the ones that
    // truly must survive it. Scoped to allChainOrgIds — same reasoning as every other
    // clause here, no reason to fetch a mandatory holiday from an unrelated org.
    sourceClauses.push({ isMandatory: true, organizationID: { $in: allChainOrgIds } })

    // A Mongo $or MUST NOT be empty — it throws rather than matching nothing.
    // (Same trap as Phase 2 audit #2.) No sources = nobody has a calendar = no holidays.
    if (!sourceClauses.length) return makeIndex(resolution, new Map(), new Map())

    const holidays = await Holiday.find({
        $and: [overlapsWindow, { $or: sourceClauses }],
    })
        .select("_id name date endDate isOptional isRestricted isHalfDay halfDaySession isMandatory description organizationID calendarID isSystemDefault")
        .sort({ date: 1 })
        .lean()

    // Bucket holidays by the source that can reach them.
    const byCalendar = new Map()   // calendarId → Holiday[]
    const byOrgNullCal = new Map() // orgId      → Holiday[]  (calendarID: null)
    const byOrgMandatory = new Map() // orgId    → Holiday[]  (isMandatory: true, any calendarID)
    const systemDefaults = []
    for (const h of holidays) {
        // Mandatory reaches every calendar in its own org's tree independent of
        // whichever bucket it ALSO falls into below — a calendar-scoped holiday can
        // still be marked Mandatory to guarantee it survives being placed on a
        // narrower named calendar too.
        if (h.isMandatory) {
            const orgKey = idOf(h.organizationID)
            if (orgKey) {
                if (!byOrgMandatory.has(orgKey)) byOrgMandatory.set(orgKey, [])
                byOrgMandatory.get(orgKey).push(h)
            }
        }
        const calId = idOf(h.calendarID)
        if (calId) {
            if (!byCalendar.has(calId)) byCalendar.set(calId, [])
            byCalendar.get(calId).push(h)
        } else if (h.isSystemDefault) {
            systemDefaults.push(h)
        } else {
            const orgKey = idOf(h.organizationID)
            if (!orgKey) continue
            if (!byOrgNullCal.has(orgKey)) byOrgNullCal.set(orgKey, [])
            byOrgNullCal.get(orgKey).push(h)
        }
    }

    // ── Restricted-holiday claims ───────────────────────────────────────────────
    // A restricted holiday is only non-working for whoever claimed it, so it needs a
    // per-employee filter rather than a per-calendar one.
    const restrictedIDs = holidays.filter(h => h.isRestricted).map(h => h._id)
    const claimsByEmp = new Map() // empId → Set<holidayId>
    if (includeRestricted && restrictedIDs.length) {
        const claims = await RestrictedHolidayOptIn.find({
            employeeID: { $in: employeeList.map(e => e._id) },
            holidayID: { $in: restrictedIDs },
        }).select("employeeID holidayID").lean()
        for (const c of claims) {
            const k = c.employeeID.toString()
            if (!claimsByEmp.has(k)) claimsByEmp.set(k, new Set())
            claimsByEmp.get(k).add(c.holidayID.toString())
        }
    }

    // ── Per-employee holiday lists ──────────────────────────────────────────────
    const listsByEmp = new Map()
    for (const [empId, res] of resolution.entries()) {
        const collected = []
        const seen = new Set()
        const push = (h) => {
            const k = h._id.toString()
            if (seen.has(k)) return
            // Restricted holidays only count for the employees who claimed them.
            if (h.isRestricted && !(claimsByEmp.get(empId)?.has(k))) return
            seen.add(k)
            collected.push(h)
        }
        for (const calId of res.sourceCalendarIDs) (byCalendar.get(calId) || []).forEach(push)
        if (res.isDefaultPath) {
            for (const orgId of res.sourceOrgIDs) (byOrgNullCal.get(orgId) || []).forEach(push)
        }
        // Unconditional — both paths. See the sourceClauses comment above.
        systemDefaults.forEach(push)
        // Mandatory holidays reach every calendar in the employee's OWN org chain
        // (self + ancestors) — named or default path alike. This is the whole point
        // of the flag: an org's holiday that must survive being placed on a narrower
        // named calendar. orgChain is set on every resolution entry above.
        for (const orgId of (res.orgChain || [])) (byOrgMandatory.get(orgId) || []).forEach(push)
        collected.sort((a, b) => new Date(a.date) - new Date(b.date))
        listsByEmp.set(empId, collected)
    }

    // dateTs → holiday, per employee. Multi-day holidays occupy every day they span.
    const stampsByEmp = new Map()
    for (const [empId, hs] of listsByEmp.entries()) {
        const m = new Map()
        for (const h of hs) {
            for (const ts of holidayDayStamps(h)) {
                if (!m.has(ts)) m.set(ts, h)
            }
        }
        stampsByEmp.set(empId, m)
    }

    return makeIndex(resolution, listsByEmp, stampsByEmp)
}

// The accessor object every call site uses. Kept tiny and total: an unknown employee
// id yields an empty list / no holiday rather than undefined, so a caller that forgot
// to include somebody degrades to "no holidays" instead of throwing mid-payroll.
const makeIndex = (resolution, listsByEmp, stampsByEmp) => ({
    /** Holiday docs applying to this employee within the built range. */
    listFor(employeeID) {
        return listsByEmp.get(idOf(employeeID)) || []
    },
    /** Mandatory (non-optional) holidays only — what payroll excludes from working days.
     *  ⚠️ NAME COLLISION: "mandatory" here means isOptional!==true, unrelated to the
     *  Holiday.isMandatory field (byOrgMandatory above) — that one means "reaches every
     *  calendar in the org, named or default". A holiday can be isMandatory:true and
     *  isOptional:true at once (rare, but not contradictory) and would count for THIS
     *  method only via its isOptional value, not its isMandatory value. Two different
     *  axes that happen to share an English word. */
    mandatoryFor(employeeID) {
        return this.listFor(employeeID).filter(h => h.isOptional !== true && h.isOptional !== "true")
    },
    /** Map<dateTs, holiday> for this employee. Multi-day holidays fill every day. */
    stampsFor(employeeID) {
        return stampsByEmp.get(idOf(employeeID)) || new Map()
    },
    /** Set<dateTs> of MANDATORY (= non-optional; see mandatoryFor's collision note)
     *  holiday days — the direct replacement for the old
     *  `holidays.map(h => normalizeDate(h.date).getTime())` sets. */
    mandatoryStampsFor(employeeID) {
        const out = new Set()
        for (const [ts, h] of this.stampsFor(employeeID).entries()) {
            if (h.isOptional !== true && h.isOptional !== "true") out.add(ts)
        }
        return out
    },
    /** The holiday doc covering `date` for this employee, else null. */
    holidayOn(employeeID, date) {
        const ts = date instanceof Date ? normalizeHolidayDate(date).getTime()
            : typeof date === "number" ? date
                : normalizeHolidayDate(date).getTime()
        return this.stampsFor(employeeID).get(ts) || null
    },
    /** True when `date` is a MANDATORY holiday for this employee. */
    isHoliday(employeeID, date) {
        const h = this.holidayOn(employeeID, date)
        return !!h && h.isOptional !== true && h.isOptional !== "true"
    },
    /** Resolution detail — which calendar and why. Drives the "Effective calendar"
     *  readout in the UI and the migration's before/after comparison. */
    resolutionFor(employeeID) {
        return resolution.get(idOf(employeeID)) || null
    },
    calendarIDFor(employeeID) {
        return resolution.get(idOf(employeeID))?.calendarID || null
    },
    calendarNameFor(employeeID) {
        return resolution.get(idOf(employeeID))?.calendarName || ""
    },
    /** Every employee id the index was built for. */
    employeeIDs() {
        return [...resolution.keys()]
    },
})

/** Single-employee convenience. Prefer buildHolidayIndex for more than one employee. */
export const getHolidaysForEmployee = async (employee, startDate, endDate, opts = {}) => {
    const index = await buildHolidayIndex([employee], startDate, endDate, opts)
    return index.listFor(employee._id)
}

/** Is `date` a mandatory holiday for this one employee? Used by the check-in guard. */
export const isHolidayForEmployee = async (employee, date) => {
    const day = normalizeHolidayDate(date)
    const index = await buildHolidayIndex([employee], day, day)
    return index.holidayOn(employee._id, day)
}

/**
 * Resolve just the calendar (no holiday fetch) for one employee. Mirrors
 * leavePlanResolver.resolveLeavePlanForEmployee's shape for callers that only need
 * "which calendar am I on?" — the assignment preview, the employee profile readout.
 */
export const resolveHolidayCalendarForEmployee = async (employee, organizationID = null) => {
    if (!employee?._id) return null
    // Build a plain shim rather than spreading — `employee` may be a hydrated Mongoose
    // doc, whose spread yields internal state instead of the fields we match on.
    const emp = {
        _id: employee._id,
        organizationID: organizationID || employee.organizationID,
        department: employee.department,
        designation: employee.designation,
        workLocation: employee.workLocation,
    }
    const today = normalizeHolidayDate(new Date())
    const index = await buildHolidayIndex([emp], today, today)
    const res = index.resolutionFor(emp._id)
    if (!res?.calendarID) return null
    return HolidayCalendar.findById(res.calendarID).lean()
}

/**
 * Org-level fallback for the few consumers that are genuinely NOT per-employee —
 * e.g. "does org X have a holiday today?" for the digest cron. Reproduces the old
 * org+ancestors union query exactly, including system defaults.
 *
 * Use this ONLY where there is no employee in hand. Anything that decides a working
 * day, a leave day or a pay day must use buildHolidayIndex, or departments cannot differ.
 */
export const getOrgHolidaysInRange = async (organizationID, startDate, endDate) => {
    if (!organizationID) return []
    const orgId = idOf(organizationID)
    const ancestors = await fetchAncestorOrganizationIds(orgId)
    const chain = [orgId, ...ancestors.map(a => a.toString())]
    const rangeStart = normalizeHolidayDate(startDate)
    return Holiday.find({
        $and: [
            {
                date: { $lte: new Date(endDate) },
                $or: [
                    { endDate: null, date: { $gte: rangeStart } },
                    { endDate: { $exists: false }, date: { $gte: rangeStart } },
                    { endDate: { $gte: rangeStart } },
                ],
            },
            { $or: [{ organizationID: { $in: chain } }, { isSystemDefault: true }] },
        ],
    })
        .select("_id name date endDate isOptional isRestricted isHalfDay halfDaySession organizationID calendarID")
        .sort({ date: 1 })
        .lean()
}

export { HOLIDAY_SCOPE_TYPES }
