import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";
const { Schema } = mongoose;

const NotificationTypeConfigSchema = new Schema({
    enabled: { type: Boolean, default: true },
    roles: [{ type: String }] // which roles receive this type — empty = use default
}, { _id: false });

const NotificationConfigSchema = new Schema({
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true,
        unique: true
    },

    // Phase 1 categories — BOTH of these are the PRODUCT feed (DigitalBrandAI → every tenant:
    // release notes, feature notifications), managed from the Announcements tab in
    // AdminSidebarConfigPage and written as AppNotification.category "whats_new".
    // They are NOT company notices; see `notices` below.
    announcements: { type: NotificationTypeConfigSchema, default: () => ({ enabled: true, roles: [] }) },
    whatsNew: { type: NotificationTypeConfigSchema, default: () => ({ enabled: true, roles: [] }) },

    // ── Company notices (models/Notice.model.js) ──────────────────────────────
    // One company telling its OWN staff about a holiday, a policy or an event. Kept apart
    // from `announcements` on purpose: an org that mutes DigitalBrandAI's release notes has not
    // asked to mute its own HR broadcasts, and one switch doing both would be invisible in
    // either UI. Read via TYPE_CONFIG_MAP.noticePublished in utils/NotificationService.js.
    // Defaults ON — a notice the author explicitly published and targeted is not a digest
    // an org should have to discover and turn on.
    notices: { type: NotificationTypeConfigSchema, default: () => ({ enabled: true, roles: [] }) },

    // Phase 2 — System notifications
    leaveApplied: { type: NotificationTypeConfigSchema, default: () => ({ enabled: true, roles: ["Manager", "HR"] }) },
    leaveApproved: { type: NotificationTypeConfigSchema, default: () => ({ enabled: true, roles: ["Employee"] }) },
    leaveRejected: { type: NotificationTypeConfigSchema, default: () => ({ enabled: true, roles: ["Employee"] }) },
    transferCompleted: { type: NotificationTypeConfigSchema, default: () => ({ enabled: true, roles: ["Employee", "HR"] }) },
    salaryProcessed: { type: NotificationTypeConfigSchema, default: () => ({ enabled: true, roles: ["Employee"] }) },
    attendanceMissing: { type: NotificationTypeConfigSchema, default: () => ({ enabled: true, roles: ["Employee"] }) },

    // Phase 3 — Reminders (cron)
    checkinReminder: {
        enabled: { type: Boolean, default: false },
        minutesBefore: { type: Number, default: 15, min: 5, max: 60 }
    },
    checkoutReminder: {
        enabled: { type: Boolean, default: false },
        minutesAfter: { type: Number, default: 0, min: 0, max: 60 }
    },
    birthdayWishes: { type: NotificationTypeConfigSchema, default: () => ({ enabled: false, roles: [] }) },
    probationAlert: {
        enabled: { type: Boolean, default: true },
        daysBefore: { type: Number, default: 7, min: 1, max: 30 },
        roles: [{ type: String }]
    },
    // Self-assessment / manager-review deadline reminders (AppraisalCycle.selfAssessmentDeadline
    // / managerReviewDeadline). Off by default like every other opt-in reminder here.
    appraisalDeadlineReminder: {
        enabled: { type: Boolean, default: false },
        daysBefore: { type: Number, default: 3, min: 1, max: 30 },
        roles: [{ type: String }],
        // "company" = only this org's own appraisal cycles. "group" = this org + every
        // descendant org's cycles too, for a Group-level config to cover its whole child
        // tree from one place — same split as whatsapp.attendanceDigest.scope below.
        scope: { type: String, enum: ["company", "group"], default: "company" },
    },

    // ── Probation CONFIRMED (event, not a cron) ───────────────────────────────
    // Fires the moment HR/Owner confirms an employee. Unlike probationAlert (a
    // heads-up that a date is approaching) this is the outcome, and the audience is
    // wider: the employee themselves, plus whoever the org wants informed.
    //   roles — audience keys from config/digestAudiences.js getEventAudienceKeys(),
    //           which unlike the digest INCLUDES "Employee" (= the confirmed person,
    //           never a broadcast). Empty = nobody, so enabling without an audience
    //           sends nothing.
    probationConfirmed: {
        enabled: { type: Boolean, default: true },
        roles: { type: [String], default: () => ["Employee", "HR", "Owner"] },
        // Optional per-role narrowing: { HR: [id,...], Owner: [...] }. A role present in
        // `roles` but absent here means EVERYONE in that role. Same contract as the digest.
        recipientsByRole: { type: mongoose.Schema.Types.Mixed, default: {} },
    },

    // ── Shift roster published (event, not a cron) ────────────────────────────
    // Fires when HR/Admin publishes a month's shift roster (ShiftRosterPublication —
    // see Docs/SHIFT_HOW_IT_WORKS.md §10). Audience is fixed (every employee with a
    // shift assignment that month), so `roles` is unused here but kept for schema
    // consistency with every other event in this file.
    shiftRosterPublished: { type: NotificationTypeConfigSchema, default: () => ({ enabled: true, roles: [] }) },

    // ── Grievance module (events, not a cron) ─────────────────────────────────
    // One shared toggle for every grievance lifecycle signal (raised/assigned/resolved/
    // reopened) — same reasoning as deputationUpdate above: an org muting one of these
    // still wants the others, but four near-identical toggles for one module's launch is
    // not worth the settings-page clutter yet. Defaults ON — these are operational
    // signals (a case needs handling), not a digest an org has to discover and turn on.
    grievanceUpdates: { type: NotificationTypeConfigSchema, default: () => ({ enabled: true, roles: [] }) },

    // ── Regularization reminder (cron) ────────────────────────────────────────
    // Chases the EMPLOYEE who has attendance days that still need regularizing —
    // an Absent day, or a day they punched only once (missing check-in or check-out)
    // — and has not yet raised a request for it.
    //
    // Approved leave, holidays, weekly-offs and attendance-exempt days are NEVER
    // chased: the day list comes from utils/monthlyAttendanceEngine.js, which has
    // already resolved all of those into their own statuses.
    //
    // OFF by default — an org that does not use regularization should never be pinged.
    regularizationReminder: {
        enabled: { type: Boolean, default: false },
        // WHICH DAYS the reminder goes out. Empty = every day. Values are days of the
        // month (1–31), so an org can chase only around its payroll cut-off — e.g. [25, 28].
        // A day beyond the current month's length simply never matches; it is not clamped,
        // because clamping 31 → 30 would silently fire on a day the org did not choose.
        daysOfMonth: { type: [Number], default: [] },
        // Clock time (IST, "HH:mm") for the send. One reminder per employee per day.
        sendAt: { type: String, default: "10:00" },
        // How far back to scan for unregularized days. 30 covers a normal payroll month;
        // the window always ends YESTERDAY, since today is still in progress and a missing
        // check-out is not yet a problem.
        lookbackDays: { type: Number, default: 30, min: 1, max: 120 },
        // Which kinds of day count. An org that only cares about full absences can turn
        // the punch check off, and vice versa.
        includeAbsent: { type: Boolean, default: true },
        includeMissingPunch: { type: Boolean, default: true },
        // Also send HR one summary of how many employees still have open days — the
        // reminder chases employees, but HR owns the payroll cut-off.
        notifyApprovers: { type: Boolean, default: true },
    },

    // Aggregation settings
    aggregateManagerNotifs: { type: Boolean, default: true },
    // true = "5 pending leaves" instead of 5 separate notifications

    // WhatsApp channel (paid) — OFF by default; org must explicitly opt in.
    // Per-event sub-toggles let an org enable WhatsApp for only some Phase-1 events.
    whatsapp: {
        enabled: { type: Boolean, default: false },
        leaveApproved: { type: Boolean, default: true },
        leaveManagerApproved: { type: Boolean, default: true },
        leaveRejected: { type: Boolean, default: true },
        // OFF until the salary-slip template is created + Meta-approved (deferred) —
        // avoids failed-send log noise. Flip on once the template is live.
        salarySlipPublished: { type: Boolean, default: false },
        resignationSubmitted: { type: Boolean, default: true },
        // Both templates Meta-approved 2026-07-31, so these default ON like the leave events.
        // `probationConfirmed` gates BOTH probation templates (employee-facing and
        // management-facing) — see the `gateEvent` argument in utils/probationNotifier.js.
        // The in-app + push notification fires regardless of this toggle; it only decides
        // whether the paid WhatsApp channel is used as well.
        probationConfirmed: { type: Boolean, default: true },
        regularizationReminder: { type: Boolean, default: true },
        // Company notices. OFF until `saint_hrms_notice_published` is Meta-approved —
        // same reasoning as salarySlipPublished above: an unapproved template fails at
        // send time, and defaulting ON would fill WhatsAppLog with failures for every
        // notice an org publishes. Flip on once the template is live.
        // Note this toggle only decides whether the PAID channel is additionally used;
        // in-app and push fire regardless, gated by the `notices` block above.
        noticePublished: { type: Boolean, default: false },

        // Daily attendance digest to management (Present/Absent/Week-Off/On-Leave).
        // Unlike the events above this is an OBJECT, not a plain boolean, because the org also
        // chooses WHO receives it. OFF by default — one message per shift per day is billable.
        //   roles — audience keys from config/digestAudiences.js (HR / Admin / Manager / Owner).
        //           Empty = nobody, so enabling without picking an audience sends nothing.
        attendanceDigest: {
            enabled: { type: Boolean, default: false },
            roles: [{ type: String }],
            // Optional per-role narrowing: { HR: [id,...], Admin: [...], Owner: [...] }. A role that
            // is in `roles` but ABSENT here (or mapped to an empty array) means EVERYONE in that
            // role. Manager is never narrowed — each manager is auto-resolved to their own team.
            // Stored as Mixed so it survives lean() as a plain object; send-time resolution
            // intersects these ids with the org's real HR/Admin/Owner docs, so stale ids are safe.
            recipientsByRole: { type: mongoose.Schema.Types.Mixed, default: {} },
            // Clock time (IST, "HH:mm") at which the ONE daily message goes out for this org.
            // The digest covers every shift in a single message, grouped by shift inside each
            // bucket, so management gets one summary at a time THEY choose rather than a separate
            // message trickling in after each shift's grace window.
            sendAt: { type: String, default: "13:00" },
            // Who the message covers. "company" = this org's own employees (buckets grouped by
            // shift). "group" = this org PLUS every descendant org in ONE combined message
            // (buckets grouped by company) — for a holding/vertical org like Tweak NCR, so the
            // owner gets one Tweak summary instead of one message per branch. A vertical using
            // "group" keeps its branches' own digests OFF, or they would double-report.
            scope: { type: String, enum: ["company", "group"], default: "company" },
        },
    }
}, { timestamps: true });

export const NotificationConfig = tenantModel("NotificationConfig", NotificationConfigSchema);
