/**
 * lopEngine.js
 *
 * Single source of truth for "how many days of pay does this employee lose in
 * this month". Extracted verbatim from computeEmployeeSalaryCore (salaryEngine
 * §3 absent days → §4 sandwich rule → §5 auto leave-priority absorption) so that
 * payroll and the monthly attendance report produce IDENTICAL LOP numbers.
 *
 * This mirrors the greytHR/Keka model: raw unpaid days are first absorbed
 * against the employee's available paid-leave balance in a configured priority
 * order (CL → SL → EL by default); only the residual is real Loss of Pay. That
 * absorption IS the "LOP after adjustment" that clients expect to see.
 *
 * Pure: no DB, no Mongoose instances, no mutation of caller-owned inputs
 * (`leaveBalance` is read into a local Map, never written back — balance
 * write-back remains the caller's concern, exactly as before).
 *
 * NOTE ON SCOPE: late-coming/grace-band pay penalties are deliberately NOT part
 * of this number. In salaryEngine they are a separate money-side deduction
 * (`bandLatePenaltyDays` → latePenaltyDeduction) and adding them here would
 * double-count band days that already downgraded the day's attendance weight.
 * Callers that need to show "LOP due to late" must surface it as its own field.
 */

/** Collapse a datetime to midnight UTC so all date comparisons are consistent */
const normalizeDate = (d) => {
    const dt = new Date(d);
    return new Date(Date.UTC(dt.getFullYear(), dt.getMonth(), dt.getDate()));
};

// leavePriorityOrder's own schema default is the literal ['CL','SL','EL'] — but the
// field's documented contract is "leave type NAMES", and real orgs name their types
// "Casual Leave" etc., not two-letter codes. Left as-is, that default silently never
// matched anything, so auto-absorption was a no-op for every org that never customized
// this field away from the default (confirmed live for WorldMark 2026-08-29 — every
// SalaryCalculation showed autoLeaveDays:0 even in a month with real CL balance
// available). This is a small, EXACT-match-only alias table for those 3 default codes
// — deliberately not a fuzzy/substring match: a "contains" match on 'casual' would have
// ambiguously matched BOTH "Casual Leave" and "Ho Casual Leave" for this exact org.
const PRIORITY_ALIAS_NAMES = {
    CL: ['casual leave'],
    SL: ['sick leave'],
    EL: ['earned leave', 'privilege leave'],
};

/**
 * Resolves one leavePriorityOrder entry to a real LeaveType. Exact name match always
 * wins (so an org that customized this list to its own real names, or happens to have
 * a type literally named "CL", is completely unaffected). Only when no exact match
 * exists does a known default short-code fall back to its common full-name alias.
 */
const resolveLeaveTypeForPriorityEntry = (name, leaveTypesByName) => {
    if (!leaveTypesByName) return null;
    const upper = String(name).toUpperCase();
    const exact = leaveTypesByName.get(upper);
    if (exact) return exact;
    const aliases = PRIORITY_ALIAS_NAMES[upper];
    if (!aliases) return null;
    for (const alias of aliases) {
        const hit = leaveTypesByName.get(alias.toUpperCase());
        if (hit) return hit;
    }
    return null;
};

/**
 * computeLopForMonth
 *
 * @param {Object}  p
 * @param {Date[]}  p.workingDates            Days the employee was expected to work.
 * @param {Map}     p.attendanceMap           dateTs → attendance weight (1.0 / 0.5).
 * @param {Map}     p.leaveMap                dateTs → leave weight (1.0 / 0.5). PAID leave only —
 *                                            unpaid leave must be absent from this map so it
 *                                            correctly falls through as an unpaid day.
 * @param {Set}     [p.optionalHolidayTimeSet] dateTs of optional holidays — never LOP when unworked.
 * @param {Date[]}  [p.weeklyOffDates]        Needed for the sandwich rule.
 * @param {Date[]}  [p.halfWeeklyOffDates]    Half week-off dates (Keka/greytHR "half day off"):
 *                                            these ARE workingDates but only 0.5 day is expected,
 *                                            so an unworked one costs at most 0.5 LOP.
 * @param {Date[]}  [p.holidayDates]          Needed for the sandwich rule.
 * @param {Object}  [p.workingHoursConfig]    Drives `sandwichRuleEnabled` + `leavePriorityOrder`.
 * @param {Array}   [p.leaveBalance]          employee.leaveBalance — [{ leaveType, balance }].
 * @param {Map}     [p.leaveTypesByName]      UPPERCASE name → LeaveType doc.
 * @param {number}  [p.compOffBalance]        employee.compOffBalance — only consulted when the
 *                                            org has opted in by adding 'CompOff' to
 *                                            leavePriorityOrder (default order never includes
 *                                            it, so this is a no-op for every org that hasn't).
 *                                            Read-only here, exactly like leaveBalance — never
 *                                            decremented; that stays the caller's concern.
 * @param {boolean} [p.attendanceExempt]      Whole-month exemption: owner/director/management
 *                                            who draws a fixed salary and does not punch.
 *                                            Resolve it via utils/attendanceExemption.js —
 *                                            never infer it here.
 * @param {Function}[p.isExemptOn]            (date) => boolean. Overrides the flat flag when the
 *                                            employee has effective-dated history, so a change
 *                                            mid-month applies only from its effective date.
 *                                            Build with buildExemptionPredicate().
 * @param {Map}     [p.unpaidLeaveMap]        dateTs → unpaid-leave weight (1.0 / 0.5). Only
 *                                            read on the exempt path, where it is the sole
 *                                            remaining source of LOP. Tracked employees do not
 *                                            need it: unpaid leave is simply absent from
 *                                            `leaveMap` and falls through §3 as an unpaid day.
 * @param {Set}     [p.notYetElapsedSet]      dateTs of workingDates still ahead of today (IST) —
 *                                            build with utils/istDate.js's notYetElapsedTimeSet().
 *                                            A day that hasn't happened yet can never have real
 *                                            attendance, so (like an optional holiday) it is never
 *                                            charged as absence — unless leave/attendance already
 *                                            covers it (e.g. pre-approved leave for a future date).
 *
 * @returns {{
 *   absentDays: number,          // AFTER auto-leave absorption (what payroll deducts as absence)
 *   rawAbsentDays: number,       // BEFORE absorption (incl. sandwich) — the "gross" unpaid quantum
 *   autoLeaveDays: number,       // days absorbed by paid-leave balance = the "adjustment"
 *   autoLeaveBreakdown: Array,   // [{ leaveTypeName, days }]
 *   lopDays: number,             // residual Loss of Pay = "TOTAL LOP after adjustment"
 *   lopDates: Date[],
 *   absentDates: Date[],         // raw §3 hits, pre-sandwich
 *   halfDayAbsentDates: Date[],
 *   sandwichAddedDays: number,   // days added purely by the sandwich rule
 * }}
 */
export const computeLopForMonth = ({
    workingDates,
    attendanceMap,
    leaveMap,
    optionalHolidayTimeSet = new Set(),
    weeklyOffDates = [],
    halfWeeklyOffDates = [],
    holidayDates = [],
    workingHoursConfig = null,
    leaveBalance = [],
    leaveTypesByName = null,
    attendanceExempt = false,
    isExemptOn = null,
    unpaidLeaveMap = new Map(),
    compOffBalance = 0,
    notYetElapsedSet = new Set(),
}) => {
    const halfWoTimeSet = new Set(halfWeeklyOffDates.map(d => normalizeDate(d).getTime()));

    // Exemption is resolved PER DAY, not per month, so an effective-dated change
    // splits a month correctly: promote someone to management on the 15th and days
    // 1-14 still evaluate against attendance while 15-31 are exempt, in one run.
    // Callers without dated history pass the plain boolean and pay nothing for it.
    const exemptOn = isExemptOn || (() => attendanceExempt);

    // ── 3. Absent days ────────────────────────────────────────────────────────
    let absentDays = 0;
    const absentDates = [], halfDayAbsentDates = [], sandwichTriggerDates = [];
    // Exempt-day LOP is tracked apart from attendance-derived absence: it is an
    // explicit election to go unpaid, so §5 must never absorb it against a paid-leave
    // balance the employee did not ask to spend.
    let exemptUnpaidDays = 0;
    const exemptUnpaidDates = [];
    let exemptWorkingDays = 0;
    for (const wd of workingDates) {
        const t = normalizeDate(wd).getTime();

        // ── Exempt day ────────────────────────────────────────────────────────
        // Attendance does not drive pay, so an unpunched day is never an absence,
        // it cannot trigger the sandwich rule, and no leave balance is consumed.
        // Approved LWP is the one thing that still deducts.
        if (exemptOn(wd)) {
            exemptWorkingDays++;
            const u = unpaidLeaveMap.get(t) || 0;
            if (u > 0) {
                exemptUnpaidDays += Math.min(halfWoTimeSet.has(t) ? 0.5 : 1.0, u);
                exemptUnpaidDates.push(wd);
            }
            continue;
        }

        const attW = attendanceMap.get(t) || 0;
        const lvW = leaveMap.get(t) || 0;
        if (optionalHolidayTimeSet.has(t) && attW === 0 && lvW === 0) continue;
        // A working day that hasn't happened yet cannot have real attendance — treat it as
        // provisionally paid (like a present day) instead of absent/LOP. A re-run once the
        // day has occurred (before payday/locking) picks up real attendance and corrects it.
        if (notYetElapsedSet.has(t) && attW === 0 && lvW === 0) continue;
        // Half week-off: only 0.5 day is expected — missing it entirely costs 0.5,
        // and any worked/leave weight ≥ 0.5 fully covers the expectation.
        const expected = halfWoTimeSet.has(t) ? 0.5 : 1.0;
        const unpaid = expected - Math.min(expected, attW + lvW);
        if (unpaid > 0) {
            absentDays += unpaid;
            absentDates.push(wd);
            if (unpaid < 1.0) halfDayAbsentDates.push(wd);
            if (unpaid >= 1.0) sandwichTriggerDates.push(wd);
        }
    }
    const rawAbsentBeforeSandwich = absentDays;

    // ── 4. Sandwich rule ──────────────────────────────────────────────────────
    // A contiguous run of weekly-offs/holidays flanked on BOTH sides by a full-day
    // absence becomes unpaid too. Only full-day absences trigger it (a half-day
    // present on either side breaks the sandwich) — hence sandwichTriggerDates.
    const finalAbsentDatesSet = new Set(absentDates.map(d => normalizeDate(d).getTime()));
    if (workingHoursConfig?.sandwichRuleEnabled && weeklyOffDates.length > 0) {
        // Optional holidays are excluded here even though `holidayDates` carries them —
        // an unworked optional holiday is unconditionally free (line ~126 above skips it
        // before it can ever reach sandwichTriggerDates). Letting it into a sandwich block
        // would silently override that guarantee: merged with an adjacent weekly-off into
        // one block, it could get swept into LOP despite Layer 3's own rule that it's never
        // charged. Only genuinely non-working days (weekly-offs + FIXED holidays) form a block.
        const sortedNonWorking = [...weeklyOffDates, ...holidayDates]
            .filter(d => !optionalHolidayTimeSet.has(normalizeDate(d).getTime()))
            .sort((a, b) => new Date(a) - new Date(b));
        const blocks = []; let cur = [];
        for (const d of sortedNonWorking) {
            const nd = normalizeDate(new Date(d));
            if (!cur.length) { cur.push(nd); continue; }
            const diff = (nd - cur[cur.length - 1]) / 86400000;
            if (diff === 1) cur.push(nd); else { blocks.push([...cur]); cur = [nd]; }
        }
        if (cur.length) blocks.push(cur);

        for (const block of blocks) {
            const first = block[0], last = block[block.length - 1];
            const beforeWD = [...workingDates].sort((a, b) => normalizeDate(b) - normalizeDate(a)).find(d => normalizeDate(d) < first);
            const afterWD  = [...workingDates].sort((a, b) => normalizeDate(a) - normalizeDate(b)).find(d => normalizeDate(d) > last);
            if (!beforeWD || !afterWD) continue;
            const bAbs = sandwichTriggerDates.some(d => normalizeDate(d).getTime() === normalizeDate(beforeWD).getTime());
            const aAbs = sandwichTriggerDates.some(d => normalizeDate(d).getTime() === normalizeDate(afterWD).getTime());
            if (bAbs && aAbs) {
                for (const bd of block) {
                    const bT = normalizeDate(bd).getTime();
                    if (!finalAbsentDatesSet.has(bT)) { finalAbsentDatesSet.add(bT); absentDays += 1; }
                }
            }
        }
    }
    const rawAbsentDays = absentDays;

    // ── 5. Auto leave-priority absorption ────────────────────────────────────
    // This is the "after adjustment" step: unpaid days are covered by whatever
    // paid-leave balance the employee still has, in the org's configured order.
    let autoLeaveDays = 0, lopDays = 0;
    const autoLeaveBreakdown = [];
    const priorityOrder = workingHoursConfig?.leavePriorityOrder || ['CL', 'SL', 'EL'];
    if (priorityOrder.length > 0 && absentDays > 0 && (leaveTypesByName || compOffBalance > 0)) {
        try {
            const balances = new Map();
            for (const e of (leaveBalance || [])) balances.set(e.leaveType.toString(), e.balance || 0);
            // Separate pool, not a leaveBalance/LeaveType entry — Comp-Off is a scalar on
            // Employee, so it only participates when an org explicitly lists 'CompOff' in
            // leavePriorityOrder (see the model comment there for the opt-in convention).
            let compOffAvail = Math.max(0, compOffBalance || 0);
            let rem = absentDays;
            for (const name of priorityOrder) {
                if (rem <= 0) break;
                // A real, org-configured LeaveType with this exact name always wins — an org
                // that already has its own "Comp Off" LeaveType (isCompOff or otherwise) keeps
                // using ITS balance unambiguously. Only when no such LeaveType exists does the
                // name fall through to the employee.compOffBalance scalar pool, so this can
                // never silently shadow a real, differently-tracked balance of the same name.
                const lt = resolveLeaveTypeForPriorityEntry(name, leaveTypesByName);
                const isCompOff = !lt && String(name).toUpperCase().replace(/[\s-]/g, '') === 'COMPOFF';
                if (isCompOff) {
                    if (compOffAvail <= 0) continue;
                    const covered = Math.min(compOffAvail, rem);
                    autoLeaveDays += covered; rem -= covered;
                    compOffAvail -= covered;
                    const ex = autoLeaveBreakdown.find(b => b.leaveTypeName === 'Comp-Off');
                    if (ex) ex.days += covered; else autoLeaveBreakdown.push({ leaveTypeName: 'Comp-Off', days: covered });
                    continue;
                }
                if (!lt) continue;
                const avail = balances.get(lt._id.toString()) || 0;
                if (avail <= 0) continue;
                const covered = Math.min(avail, rem);
                autoLeaveDays += covered; rem -= covered;
                balances.set(lt._id.toString(), avail - covered);
                const ex = autoLeaveBreakdown.find(b => b.leaveTypeName === lt.name);
                if (ex) ex.days += covered; else autoLeaveBreakdown.push({ leaveTypeName: lt.name, days: covered });
            }
            lopDays = Math.max(0, rem);
            absentDays = Math.max(0, absentDays - autoLeaveDays);
        } catch (e) {
            console.error('[computeLopForMonth] Leave-priority (non-fatal):', e.message);
            lopDays = absentDays;
        }
    } else { lopDays = absentDays; }

    const sortedAbsents = Array.from(finalAbsentDatesSet).map(t => new Date(t)).sort((a, b) => a - b);
    const lopDates = lopDays > 0 ? sortedAbsents.slice(Math.round(autoLeaveDays)) : [];

    // Fold the exempt days' LWP back in AFTER §5, so it is never absorbed against a
    // paid-leave balance. It reaches payroll as ordinary LOP: proration, ECR NCP days
    // and the LOP report all treat it exactly like any other unpaid day.
    if (exemptUnpaidDays > 0) {
        absentDays += exemptUnpaidDays;
        lopDays += exemptUnpaidDays;
        lopDates.push(...exemptUnpaidDates);
        for (const d of exemptUnpaidDates) finalAbsentDatesSet.add(normalizeDate(d).getTime());
    }
    const finalAbsentDates = Array.from(finalAbsentDatesSet).map(t => new Date(t)).sort((a, b) => a - b);

    return {
        absentDays,
        rawAbsentDays: rawAbsentDays + exemptUnpaidDays,
        autoLeaveDays,
        autoLeaveBreakdown,
        lopDays,
        lopDates,
        absentDates: [...absentDates, ...exemptUnpaidDates],
        // True only when EVERY working day in the month was exempt — a partially
        // exempt month (effective-dated change) is not badged as exempt overall.
        attendanceExempt: workingDates.length > 0 && exemptWorkingDays === workingDates.length,
        attendanceExemptDays: exemptWorkingDays,
        // Absent dates INCLUDING sandwich-rule additions (absentDates is pre-sandwich).
        finalAbsentDates,
        halfDayAbsentDates,
        sandwichAddedDays: rawAbsentDays - rawAbsentBeforeSandwich,
    };
};

export default computeLopForMonth;
