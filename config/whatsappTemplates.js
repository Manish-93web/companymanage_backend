/**
 * WhatsApp template registry — single source of truth for Phase-1 templates.
 *
 * Callers never pass raw template names. They pass a logical event key + a context
 * object; this registry maps it to the approved Pinnacle/Meta template name and
 * builds the ordered body params ({{1}}, {{2}}, ...).
 *
 * Template NAMES are env-overridable because the name approved in the Pinnacle
 * dashboard must match EXACTLY — if you submit a different name there, just set the
 * matching env var instead of editing code.
 *
 * IMPORTANT: the param ORDER and COUNT below must match the {{n}} placeholders in
 * the template body you submit for Meta approval (see memory doc for body text).
 */

const env = (key, fallback) => process.env[key] || fallback;

// Meta hard limits on a template PARAMETER value (not the body text itself):
//   - no newlines, tabs, or 4+ consecutive spaces
//   - max 1024 characters
// A digest name-list can breach both, so lists are comma-joined and truncated with "+N more".
const PARAM_MAX_CHARS = 1024;

/**
 * Render a list of names as ONE Meta-safe parameter value.
 * Never returns "" — Meta rejects empty parameters — so an empty list becomes "None".
 */
export const formatNameList = (names = [], emptyLabel = "None", separator = ", ", maxChars = PARAM_MAX_CHARS) => {
    const clean = names
        .map((n) => String(n ?? "").replace(/\s+/g, " ").trim())   // kills newlines/tabs/runs of spaces
        .filter(Boolean);
    if (!clean.length) return emptyLabel;

    let out = "";
    for (let i = 0; i < clean.length; i++) {
        const candidate = out ? `${out}${separator}${clean[i]}` : clean[i];
        // Reserve room for the "+N more" suffix we'd have to append if we stop here.
        const suffix = ` +${clean.length - i} more`;
        if (candidate.length + (i < clean.length - 1 ? suffix.length : 0) > maxChars) {
            return out ? `${out} +${clean.length - i} more` : `${clean.length} employees`;
        }
        out = candidate;
    }
    return out;
};

/**
 * "(4) • Ratan • Rakesh • Zaim" — the count and the names as ONE parameter.
 *
 * They are merged rather than sent as two placeholders because Meta rejects a template whose
 * variable count is high relative to its body length ("too many variables for its length").
 * Merging halves the digest's variable count and keeps the template approvable.
 *
 * Bullets, not commas: one-name-per-line is impossible because Meta rejects any parameter value
 * containing a newline (#132018) — and that is a limit on the VALUE, so no amount of editing the
 * approved template can work around it. Bullets are the closest readable substitute on one line.
 */
export const formatCountedNameList = (names = [], maxChars = PARAM_MAX_CHARS) => {
    const list = formatNameList(names, "None", " • ", maxChars);
    return names?.length ? `(${names.length}) • ${list}` : list;
};

/**
 * One bucket (Present / Absent / …) of a WHOLE-ORG digest, grouped by shift:
 *
 *   "(6) Morning Shift: Jatin • Uvesh | Second Shift: HIMANI VERMA"
 *
 * The org gets ONE message covering every shift, so each bucket must still say which shift a
 * person belongs to. It is all one line because Meta rejects any parameter value containing a
 * newline (#132018) — a limit on the VALUE, not the template, so no template can work around it.
 *
 * @param {Array<{shift: string, names: string[]}>} groups  ordered, empty groups are dropped
 */
export const formatShiftGroupedList = (groups = [], maxChars = PARAM_MAX_CHARS) => {
    const clean = groups
        .map((g) => ({
            shift: String(g?.shift ?? "").replace(/\s+/g, " ").trim() || "Shift",
            names: (g?.names || []).map((n) => String(n ?? "").replace(/\s+/g, " ").trim()).filter(Boolean),
        }))
        .filter((g) => g.names.length);
    if (!clean.length) return "None";

    const total = clean.reduce((n, g) => n + g.names.length, 0);
    const prefix = `(${total}) `;
    let out = "";
    for (let i = 0; i < clean.length; i++) {
        const g = clean[i];
        const chunk = `${g.shift}: ${g.names.join(" • ")}`;
        const candidate = out ? `${out} | ${chunk}` : chunk;
        // Reserve room for the "+N more" we would have to append if we stop here.
        const remainingShifts = clean.length - i;
        const suffix = ` +${remainingShifts} more`;
        if (prefix.length + candidate.length + (i < clean.length - 1 ? suffix.length : 0) > maxChars) {
            return out ? `${prefix}${out} +${remainingShifts} more` : `${prefix}${total} employees`;
        }
        out = candidate;
    }
    return `${prefix}${out}`;
};

// A digest bucket arrives either flat (["Amit","Riya"]) or grouped by shift
// ([{shift:"Morning Shift", names:[...]}, ...]). Render whichever was given.
const bucketList = (bucket, maxChars = PARAM_MAX_CHARS) =>
    Array.isArray(bucket) && bucket.length && typeof bucket[0] === "object" && bucket[0] !== null
        ? formatShiftGroupedList(bucket, maxChars)
        : formatCountedNameList(bucket, maxChars);

// Which attendance-digest template is live, resolved ONCE at import (a .env change needs a restart
// anyway). Everything about the digest — its name, its body text for the stored preview, and the
// parameter shape build() emits — keys off this, so the three can never disagree.
const DIGEST_TPL_NAME = env("WA_TPL_ATTENDANCE_DIGEST", "saint_hrms_attendance_digest_daily");
const DIGEST_IS_V2 = /_v2$/.test(DIGEST_TPL_NAME);
const DIGEST_BODY_V1 = "Hi {{1}},\n\nHere is today's attendance summary for your team.\n\nDate: {{2}}\nShift: {{3}} (starts {{4}})\n\n*Present*\n{{5}}\n\n*Absent*\n{{6}}\n\n*Week Off*\n{{7}}\n\n*On Leave*\n{{8}}\n\nPlease follow up with the absentees if required.";
const DIGEST_BODY_V2 = "Hi {{1}},\n\nAttendance summary for {{2}}, as at {{3}}.\n\n*Present*\n{{4}}\n\n*Absent*\n{{5}}\n\n*Week Off*\n{{6}}\n\n*On Leave*\n{{7}}\n\nPlease follow up with the absentees if required.";

// The product footer, in one place. A footer is static text in an approved template —
// changing this string means re-submitting every template that uses it for Meta approval,
// so it must never be assembled per-caller.
const PRODUCT_FOOTER = "Powered by DigitalBrandAI";

// Meta rejects a template component that BEGINS or ENDS with a variable
// ("Variables can't be at the start or end of the template"). Every header below therefore
// wraps {{1}} in text on BOTH sides, and every body ends on a sentence rather than a value.
// Breaking that rule fails at SUBMISSION time, not at send time — so it is invisible until
// someone tries to get the template approved.
const HEADER_MAX_CHARS = 60;

// Legal suffixes eat most of the header budget and carry no information here.
const COMPANY_ABBREVIATIONS = [
    [/\bPrivate\s+Limited\b/gi, "Pvt Ltd"],
    [/\bLimited\b/gi, "Ltd"],
    [/\bCorporation\b/gi, "Corp"],
    [/\bIncorporated\b/gi, "Inc"],
    [/\bCompany\b/gi, "Co"],
];

/**
 * Company name trimmed to whatever room the header wrapper leaves.
 *
 * Meta counts the SUBSTITUTED value against the 60-character header limit, so a long org
 * name ("PERFEITA BOTANICS PRIVATE LIMITED") would fail at send time on a template that
 * passed approval with a short sample. Abbreviating the legal suffix usually recovers
 * enough room; a hard trim on a word boundary is the fallback.
 *
 * @param {string} headerTpl the header text INCLUDING its {{n}} — the wrapper length is
 *                           derived from it, so editing the header keeps the budget correct
 */
export const fitHeaderCompany = (headerTpl, name) => {
    let clean = String(name || "Your Company").replace(/\s+/g, " ").trim() || "Your Company";
    const budget = HEADER_MAX_CHARS - headerTpl.replace(/\{\{\d+\}\}/g, "").length;
    if (budget <= 0) return "";
    if (clean.length <= budget) return clean;

    for (const [pattern, short] of COMPANY_ABBREVIATIONS) {
        clean = clean.replace(pattern, short).replace(/\s+/g, " ").trim();
        if (clean.length <= budget) return clean;
    }

    // Still too long — cut at the last whole word that fits rather than mid-name.
    const cut = clean.slice(0, budget);
    const lastSpace = cut.lastIndexOf(" ");
    return (lastSpace > budget / 2 ? cut.slice(0, lastSpace) : cut).trim();
};

const PROBATION_HEADER  = "Probation Update - {{1}} HR";
const ATTENDANCE_HEADER = "Attendance Update - {{1}} HR";
const NOTICE_HEADER     = "Notice from {{1}} HR";

export const WA_TEMPLATES = {
    // → Employee: leave approved. Body vars: name, leaveType, dateRange, approver
    leaveApproved: {
        name: env("WA_TPL_LEAVE_APPROVED", "saint_hrms_leave_approved"),
        languageCode: env("WA_TPL_LANG", "en"),
        body: "Hi {{1}},\n\nYour leave request for {{2}} ({{3}}) has been approved by {{4}}.\n\nEnjoy your time off!\n\n— DigitalBrandAI HRMS",
        build: (ctx = {}) => ({
            bodyParams: [ctx.name, ctx.leaveType, ctx.dateRange, ctx.approver],
        }),
    },

    // → Employee: leave approved by MANAGER (first level — pending HR confirmation).
    // Body vars: name, leaveType, dateRange, managerName
    leaveManagerApproved: {
        name: env("WA_TPL_LEAVE_MANAGER_APPROVED", "saint_hrms_leave_manager_approved"),
        languageCode: env("WA_TPL_LANG", "en"),
        body: "Hi {{1}},\n\nYour leave request for {{2}} ({{3}}) has been approved by your manager {{4}} and is now pending HR confirmation.\n\n— DigitalBrandAI HRMS",
        build: (ctx = {}) => ({
            bodyParams: [ctx.name, ctx.leaveType, ctx.dateRange, ctx.manager],
        }),
    },

    // → Employee: leave rejected. Body vars: name, leaveType, dateRange, approver, reason
    leaveRejected: {
        name: env("WA_TPL_LEAVE_REJECTED", "saint_hrms_leave_rejected"),
        languageCode: env("WA_TPL_LANG", "en"),
        body: "Hi {{1}},\n\nUnfortunately, your leave request for {{2}} ({{3}}) was rejected by {{4}}.\n\nReason: {{5}}\n\nPlease contact your manager for clarification.\n\n— DigitalBrandAI HRMS",
        build: (ctx = {}) => ({
            bodyParams: [ctx.name, ctx.leaveType, ctx.dateRange, ctx.approver, ctx.reason || "Not specified"],
        }),
    },

    // → Employee: salary slip published. Body vars: name, monthYear, netAmount
    salarySlipPublished: {
        name: env("WA_TPL_SALARY_SLIP", "saint_hrms_salary_slip_published"),
        languageCode: env("WA_TPL_LANG", "en"),
        body: "Hi {{1}},\n\nYour salary slip for {{2}} has been published. Net amount: ₹{{3}}.\n\n— DigitalBrandAI HRMS",
        build: (ctx = {}) => ({
            bodyParams: [ctx.name, ctx.monthYear, ctx.netAmount],
        }),
    },

    // → Management (HR / Reporting Manager / Admin / Owner): daily attendance digest for ONE
    // shift batch. One message per shift so an employee is never listed as absent before their
    // own shift's grace window has elapsed (a 12:00 PM shift must not appear in the 10:00 AM run).
    //
    // Header var: company name (text header — org logos live behind a private proxy Meta cannot
    //             fetch, so a text header is used rather than an image header).
    // Body  vars: greeting ("Rahul (Reporting Manager)" — name + how they relate to the team),
    //             date, shiftName, shiftStart, then ONE "count - names" value per bucket.
    //             Count and names share a parameter, and the surrounding prose is deliberately
    //             wordy: Meta rejects templates with too many variables for their body length.
    attendanceDigest: {
        name: DIGEST_TPL_NAME,
        languageCode: env("WA_TPL_LANG", "en"),
        header: "{{1}} Attendance Update",
        body: DIGEST_IS_V2 ? DIGEST_BODY_V2 : DIGEST_BODY_V1,
        footer: PRODUCT_FOOTER,
        // TWO approved shapes exist, and the shape MUST match whichever template name is in use or
        // Meta rejects the send on parameter count:
        //   v1 `saint_hrms_attendance_digest_daily` — 8 body vars, carries a "Shift: X (starts Y)"
        //      line from when each shift got its own message.
        //   v2 `saint_hrms_attendance_digest_v2`    — 7 body vars, no Shift line (the digest is now
        //      ONE message covering every shift, grouped inside each bucket), date and time split.
        // Switching is therefore a pure env change: set WA_TPL_ATTENDANCE_DIGEST to the v2 name.
        build: (ctx = {}) => {
            const isV2 = DIGEST_IS_V2;
            // Greeting is a single string ("Name (Role)"); sanitise it like any param value.
            const greeting = String(ctx.greeting || "Team").replace(/\s+/g, " ").trim();
            const date = ctx.date || "-";
            const time = ctx.time || "-";
            const fixed = isV2
                ? [greeting, date, time]
                : [greeting, `${date} — status as @ ${time}`, ctx.shiftName || "General", ctx.shiftStart || "-"];

            // A bucket is EITHER a flat name array (single-shift org / legacy callers) or an
            // ordered [{shift, names}] grouping for the whole-org / whole-group digest.
            const rawBuckets = [ctx.present, ctx.absent, ctx.weekOff, ctx.onLeave];
            let lists = rawBuckets.map((b) => bucketList(b));

            // Meta rejects the SEND with #132005 ("Translated text too long") when the RENDERED
            // body passes ~1024 chars — a per-parameter cap alone is not enough once a group digest
            // covers several companies. When over budget, re-render the buckets under a shared
            // allocation: Absent first (it is the digest's whole point), then On-Leave, then
            // Week-Off; Present absorbs the squeeze since its size is the least actionable detail.
            const bodyText = isV2 ? DIGEST_BODY_V2 : DIGEST_BODY_V1;
            const MAX_RENDERED_BODY = 1000;
            const staticLen = bodyText.replace(/\{\{\d+\}\}/g, "").length;
            const fixedLen = fixed.reduce((n, s) => n + String(s).length, 0);
            if (staticLen + fixedLen + lists.reduce((n, s) => n + s.length, 0) > MAX_RENDERED_BODY) {
                const budget = Math.max(160, MAX_RENDERED_BODY - staticLen - fixedLen);
                const need = lists.map((s) => s.length);
                const caps = [0, 0, 0, 0];
                let left = budget;
                const byPriority = [1, 3, 2, 0]; // absent, onLeave, weekOff, present
                byPriority.forEach((i, k) => {
                    const reserveForRest = 40 * (byPriority.length - 1 - k); // leave the others ≥40 each
                    caps[i] = Math.max(40, Math.min(need[i], left - reserveForRest));
                    left -= caps[i];
                });
                lists = rawBuckets.map((b, i) => bucketList(b, caps[i]));
            }

            return {
                headerParams: [ctx.companyName || "Your Company"],
                bodyParams: [...fixed, ...lists],
            };
        },
    },

    // → The CONFIRMED EMPLOYEE: their own probation is complete.
    // Separate from the management template below because addressing someone in the third
    // person about themselves ("Hi Priya, Priya has been confirmed…") reads as a mistake.
    //
    // Header var: company name — a TEXT header, not an image. Org logos live behind a
    //             private media proxy Meta cannot fetch, so an image header would fail.
    //             It carries a trailing label because Meta rejects a text header whose
    //             entire content is a single variable.
    // Body vars: name, effectiveDate, confirmedBy
    probationConfirmedEmployee: {
        name: env("WA_TPL_PROBATION_CONFIRMED_EMP", "saint_hrms_probation_confirmed_employee"),
        languageCode: env("WA_TPL_LANG", "en"),
        header: PROBATION_HEADER,
        body: "Hi {{1}},\n\nCongratulations! You have successfully completed your probation period and are now confirmed as a permanent employee, with effect from {{2}}.\n\nConfirmed by: {{3}}\n\nWe look forward to your continued contribution.",
        footer: PRODUCT_FOOTER,
        build: (ctx = {}) => ({
            headerParams: [fitHeaderCompany(PROBATION_HEADER, ctx.companyName)],
            bodyParams: [ctx.name, ctx.effectiveDate, ctx.confirmedBy],
        }),
    },

    // → Owner / HR / Admin / Reporting Manager: an employee has been confirmed.
    // Carries WHO confirmed and WHEN, because that is the part an approver is accountable
    // for and the part `Probation.extendedUntil`-style fields cannot answer after the fact.
    // Header var: company name. Body vars: recipientName, empName, empCode, confirmedBy, confirmedOn
    probationConfirmed: {
        name: env("WA_TPL_PROBATION_CONFIRMED", "saint_hrms_probation_confirmed"),
        languageCode: env("WA_TPL_LANG", "en"),
        header: PROBATION_HEADER,
        // The closing line is not filler: without it the body would END on {{5}} and Meta
        // rejects the template at submission ("Variables can't be at the start or end").
        body: "Hi {{1}},\n\n{{2}} ({{3}}) has completed their probation period and has been confirmed as a permanent employee.\n\nConfirmed by: {{4}}\nConfirmed on: {{5}}\n\nNo action is required from your side.",
        footer: PRODUCT_FOOTER,
        build: (ctx = {}) => ({
            headerParams: [fitHeaderCompany(PROBATION_HEADER, ctx.companyName)],
            bodyParams: [ctx.recipientName || "Team", ctx.empName, ctx.empCode || "-", ctx.confirmedBy, ctx.confirmedOn],
        }),
    },

    // → Employee: attendance days that still need a regularization request raised.
    // `dates` is a Meta-safe joined list (no newlines) built by formatNameList.
    // Header var: company name. Body vars: name, count, dates
    regularizationReminder: {
        name: env("WA_TPL_REGULARIZATION_REMINDER", "saint_hrms_regularization_reminder"),
        languageCode: env("WA_TPL_LANG", "en"),
        header: ATTENDANCE_HEADER,
        body: "Hi {{1}},\n\nOur records show {{2}} attendance day(s) that still need to be regularized — these are days marked absent, or where a check-in or check-out is missing.\n\nDates: {{3}}\n\nPlease raise an attendance regularization request from the HRMS app so your attendance is corrected before payroll is processed.",
        footer: PRODUCT_FOOTER,
        build: (ctx = {}) => ({
            headerParams: [fitHeaderCompany(ATTENDANCE_HEADER, ctx.companyName)],
            // Reuse the same list formatter the digest uses: it strips newlines, caps the
            // value at Meta's 1024-char parameter limit and appends "+N more" instead of
            // letting the send fail on an over-long parameter.
            bodyParams: [ctx.name, String(ctx.count ?? 0), formatNameList(ctx.dates || [], "-")],
        }),
    },

    // → Employee: a company notice has been published to them.
    //
    // ⚠️ NOT Meta-approved yet. `NotificationConfig.whatsapp.noticePublished` therefore
    // defaults to FALSE, so nothing is attempted until the template goes live. Registering
    // it here anyway is deliberate: `_dispatchWhatsApp` treats an UNKNOWN event as a warn +
    // skip, which is indistinguishable in the logs from a deliberately-disabled channel.
    // With the entry present, turning the toggle on before approval fails loudly at the
    // provider — a real error, in WhatsAppLog, that says what is actually wrong.
    //
    // The notice BODY is not sent. It can be arbitrarily long and carries HTML, and Meta
    // caps a parameter at 1024 chars with no newlines (see PARAM_MAX_CHARS) — so WhatsApp
    // carries the title and a "check the app" nudge, and the app carries the content.
    //
    // Header var: company name. Body vars: name, category, title, publishedOn
    noticePublished: {
        name: env("WA_TPL_NOTICE_PUBLISHED", "saint_hrms_notice_published"),
        languageCode: env("WA_TPL_LANG", "en"),
        header: NOTICE_HEADER,
        // Closing sentence is load-bearing: Meta rejects a template whose body ends on a
        // variable ("Variables can't be at the start or end of the template").
        body: "Hi {{1}},\n\nA new {{2}} notice has been published for you:\n\n*{{3}}*\n\nPublished on: {{4}}\n\nPlease open the HRMS app to read it in full.",
        footer: PRODUCT_FOOTER,
        build: (ctx = {}) => ({
            headerParams: [fitHeaderCompany(NOTICE_HEADER, ctx.companyName)],
            bodyParams: [
                ctx.name || "Team",
                String(ctx.category || "General").toLowerCase(),
                // A title is free text typed by HR — sanitise it like any other param value
                // (no newlines/tabs/4+ spaces) and keep it inside Meta's per-param cap.
                formatNameList([ctx.title], "Notice"),
                ctx.publishedOn || "-",
            ],
        }),
    },

    // → HR: resignation submitted. Body vars: hrName, empName, empCode, submittedDate, lastWorkingDay
    resignationSubmitted: {
        name: env("WA_TPL_RESIGNATION", "saint_hrms_resignation_submitted"),
        languageCode: env("WA_TPL_LANG", "en"),
        body: "Hi {{1}},\n\nA resignation has been submitted by {{2}} ({{3}}) on {{4}}.\nLast Working Day requested: {{5}}.\n\nPlease process the exit checklist.\n\n— DigitalBrandAI HRMS",
        build: (ctx = {}) => ({
            bodyParams: [ctx.hrName || "Team", ctx.empName, ctx.empCode || "-", ctx.submittedDate, ctx.lastWorkingDay],
        }),
    },
};

/**
 * Render a template's body into the final human-readable text by substituting
 * {{1}}, {{2}}, ... with bodyParams. Used to store a provider-INDEPENDENT copy of the
 * exact message we sent (so reports survive a BSP switch). Returns "" if no body template.
 */
export function renderBody(eventKey, bodyParams = [], headerParams = []) {
    const tpl = WA_TEMPLATES[eventKey];
    if (!tpl?.body) return "";
    const fill = (text, params) => text.replace(/\{\{(\d+)\}\}/g, (_, n) => {
        const v = params[Number(n) - 1];
        return v === undefined || v === null ? "" : String(v);
    });
    // Header/footer are optional and numbered independently of the body ({{1}} in a header is
    // NOT body {{1}}), so each section is filled from its own params.
    return [
        tpl.header ? fill(tpl.header, headerParams) : "",
        fill(tpl.body, bodyParams),
        tpl.footer || "",
    ].filter(Boolean).join("\n\n");
}

/**
 * Resolve a logical event + context into the args WhatsAppDispatcher.sendTemplate needs.
 * Returns null if the event key is unknown.
 */
export function resolveTemplate(eventKey, ctx = {}) {
    const tpl = WA_TEMPLATES[eventKey];
    if (!tpl) return null;
    const built = tpl.build ? tpl.build(ctx) : {};
    const bodyParams = built.bodyParams || [];
    const headerParams = built.headerParams || [];
    return {
        templateName: tpl.name,
        languageCode: tpl.languageCode || "en",
        bodyParams,
        headerImage: built.headerImage || "",
        headerParams,
        buttonUrlParams: built.buttonUrlParams || [],
        messageBody: renderBody(eventKey, bodyParams, headerParams), // provider-independent rendered text
    };
}

export default WA_TEMPLATES;
