import { AppNotification } from "../models/AppNotification.model.js";
import { NotificationRead } from "../models/NotificationRead.model.js";
import { NotificationConfig } from "../models/NotificationConfig.model.js";
import PushDispatcher from "./PushDispatcher.js";
import { toMediaUrl } from "./mediaUrl.js";

/**
 * Central notification service — all controllers call this to emit notifications.
 * Handles: org-level config check, aggregation (dedup), and creation.
 *
 * Usage:
 *   await NotificationService.emit({
 *       type: "leave",
 *       orgID: "...",
 *       title: "Leave Approved",
 *       body: "Your Sick Leave (Apr 15-17) approved by HR Manager",
 *       recipients: [{ user: employeeId, userType: "Employee" }],
 *       link: "/leaves",
 *       relatedModel: "Leave",
 *       relatedId: leaveId,
 *   });
 */

// Config key mapping: notification type → config field name
const TYPE_CONFIG_MAP = {
    leaveApplied: "leaveApplied",
    leaveApproved: "leaveApproved",
    leaveRejected: "leaveRejected",
    // Reverting an Approved leave back to Pending is the same "approval reversed"
    // signal as a rejection — reuse that toggle rather than adding a new config field.
    leavePendingReverted: "leaveRejected",
    transferCompleted: "transferCompleted",
    salaryProcessed: "salaryProcessed",
    attendanceMissing: "attendanceMissing",
    probationAlert: "probationAlert",
    probationConfirmed: "probationConfirmed",
    // Deliberately NOT mapped here, unlike every sibling above. This job already gates
    // itself up front (`NotificationConfig.find({'appraisalDeadlineReminder.enabled': true})`
    // in runAppraisalDeadlineReminderJob) — including the `scope: 'group'` case, where the
    // enabled config belongs to the GROUP org but the notification's `orgID` is a CHILD org's.
    // If this were mapped, emit()'s own gate below would re-check `getOrgConfig(orgID)` against
    // the CHILD org's own (likely default-disabled) config and silently swallow every group-
    // scoped send — the exact scenario the `scope` field exists to support. See
    // Docs/APPRAISAL_MODULE_ROADMAP.md §5a.
    // appraisalDeadlineReminder: intentionally absent from TYPE_CONFIG_MAP
    birthdayWishes: "birthdayWishes",
    // One shared toggle for every deputation lifecycle transition (docs/DEPUTATION.md §7's
    // notification row) — submit/release/accept/reject/activate/repatriate all read this
    // ONE config field, deliberately not six. Unset = enabled, same opt-out default as
    // probationConfirmed: a deputation's workflow signal is operational, not a digest an
    // org has to discover and turn on. `deputationExpiringSoon` (the reminder) is
    // DELIBERATELY NOT gated here — see runDeputationSweepJob in notificationScheduler.js,
    // which always fires it: losing track of who is due back is exactly the failure §12.4
    // exists to close, so it is not made opt-in the way probationAlert's reminder is.
    deputationSubmitted: "deputationUpdate",
    deputationReleased: "deputationUpdate",
    deputationAccepted: "deputationUpdate",
    deputationRejected: "deputationUpdate",
    deputationActivated: "deputationUpdate",
    deputationRepatriated: "deputationUpdate",
    // HR notices (models/Notice.model.js). Points at its OWN config key, NOT the existing
    // `announcements` one, even though that key was already declared and inert. The
    // Announcements tab in AdminSidebarConfigPage is the product "What's New" feed — DigitalBrandAI
    // telling every tenant about a new release — while a notice is one company telling its
    // own staff about a holiday. Sharing the key would mean an org that mutes release notes
    // also mutes its own HR announcements, with nothing in either UI to explain why.
    noticePublished: "notices",
    shiftRosterPublished: "shiftRosterPublished",
    // One shared toggle for every grievance lifecycle signal — see grievanceUpdates in
    // NotificationConfig.model.js for the "why one, not four" reasoning.
    grievanceRaised: "grievanceUpdates",
    grievanceAssigned: "grievanceUpdates",
    grievanceResolved: "grievanceUpdates",
    grievanceReopened: "grievanceUpdates",
    // §8's "escalated" — added once PATCH /:id/escalate existed to raise it. Same shared
    // toggle, not a 5th one — grievanceUpdates' own reasoning ("one toggle for a whole
    // module's launch") applies just as much to this later-added event.
    grievanceEscalated: "grievanceUpdates",
    // The "stays put" outcomes (§4.2: no further stage configured, or one that resolved to
    // nobody) — GRIEVANCE_MANAGE holders need to know a case did NOT move, same toggle again.
    grievanceEscalationBlocked: "grievanceUpdates",
};

/**
 * Is a WhatsApp event enabled for this org?
 *
 * Most `whatsapp.<event>` entries are plain booleans that default to TRUE, so an UNSET value
 * must stay enabled. Richer events (attendanceDigest) store an object `{enabled, roles}` —
 * for those the decision is the nested `enabled`, otherwise a `{...} === false` test would
 * always pass and a disabled digest would still send.
 */
const isWhatsAppEventEnabled = (config, event) => {
    const entry = config?.whatsapp?.[event];
    if (entry && typeof entry === "object") return entry.enabled === true;
    return entry !== false;
};

// In-memory config cache (TTL 60s) to avoid DB call per notification
const _configCache = new Map();
const CONFIG_CACHE_TTL = 60_000;

const getOrgConfig = async (orgID) => {
    if (!orgID) return null;
    const key = orgID.toString();
    const cached = _configCache.get(key);
    if (cached && Date.now() - cached.ts < CONFIG_CACHE_TTL) return cached.data;

    const config = await NotificationConfig.findOne({ organizationID: orgID }).lean();
    _configCache.set(key, { data: config, ts: Date.now() });
    return config;
};

class NotificationService {

    /**
     * Emit a system notification.
     * @param {Object} params
     * @param {string} params.type - e.g. "leaveApplied", "leaveApproved", "transferCompleted"
     * @param {string|ObjectId} params.orgID - organization context
     * @param {string} params.title - notification title
     * @param {string} params.body - notification body text
     * @param {Array<{user: ObjectId, userType?: string}>} params.recipients - who receives this
     * @param {string} [params.link] - deep-link path
     * @param {string} [params.relatedModel] - e.g. "Leave", "Employee"
     * @param {ObjectId} [params.relatedId] - related document ID
     * @param {string} [params.priority] - "low", "normal", "high"
     * @param {string} [params.aggregationKey] - custom aggregation key (auto-generated if not provided)
     * @param {Date} [params.expiresAt] - auto-expire date
     * @param {boolean} [params.push=true] - false suppresses the MOBILE PUSH only. The in-app
     *   record is still written, so the notification stays readable in the app; this is not a
     *   way to send nothing. Added for notices, where the author picks channels per notice.
     */
    static async emit({ type, orgID, title, body, recipients, link, relatedModel, relatedId, priority, aggregationKey, expiresAt, isCrossOrg = false, crossOrgSourceOrgID = null, imageUrl = "", iconName = "", color = "", whatsapp = null, push = true }) {
        try {
            // 1. Check org config — is this type enabled?
            const configKey = TYPE_CONFIG_MAP[type];
            if (configKey && orgID) {
                const config = await getOrgConfig(orgID);
                if (config && config[configKey]?.enabled === false) return null;
            }

            if (!recipients?.length) return null;

            const userIds = recipients.map(r => r.user).filter(Boolean);
            if (!userIds.length) return null;

            // 2. Resolve push image + branding — explicit wins; else fall back to org
            const resolvedImageUrl = await this._resolveImageUrl(imageUrl, orgID);
            const { icon: resolvedIcon, color: resolvedColor } = await this._resolveBranding(iconName, color, orgID);

            // 3. Build aggregation key for dedup
            const aggKey = aggregationKey || this._buildAggregationKey(type, userIds, orgID);

            // 3. If aggregation key exists, upsert (update count instead of creating new)
            if (aggKey) {
                const existing = await AppNotification.findOneAndUpdate(
                    { aggregationKey: aggKey, isActive: true },
                    {
                        $set: { title, body, updatedAt: new Date(), priority: priority || "normal", isCrossOrg: !!isCrossOrg, crossOrgSourceOrgID: crossOrgSourceOrgID || null },
                        $inc: { aggregationCount: 1 },
                        $setOnInsert: {
                            category: "system",
                            type: this._mapTypeToCategory(type),
                            targetType: "specific",
                            targetUsers: userIds,
                            link: link || "",
                            relatedModel: relatedModel || "",
                            relatedId: relatedId || null,
                            createdByType: "System",
                            isActive: true,
                            expiresAt: expiresAt || null,
                            aggregationKey: aggKey,
                        }
                    },
                    { upsert: true, new: true }
                );

                // Clear reads so it shows as unread again after update
                if (existing) {
                    await NotificationRead.deleteMany({ notification: existing._id });
                }

                // Fire-and-forget push to mobile devices
                if (push) this._dispatchPush({ userIds, title, body, link, relatedModel, relatedId, priority, imageUrl: resolvedImageUrl, iconName: resolvedIcon, color: resolvedColor, notifId: existing?._id });

                // Fire-and-forget WhatsApp (only when caller opts in via `whatsapp` block)
                this._dispatchWhatsApp({ recipients: userIds, whatsapp, orgID });

                return existing;
            }

            // 4. No aggregation — create new notification
            const notif = await AppNotification.create({
                title, body,
                category: "system",
                type: this._mapTypeToCategory(type),
                priority: priority || "normal",
                targetType: "specific",
                targetUsers: userIds,
                link: link || "",
                relatedModel: relatedModel || "",
                relatedId: relatedId || null,
                createdByType: "System",
                isActive: true,
                expiresAt: expiresAt || null,
                isCrossOrg: !!isCrossOrg,
                crossOrgSourceOrgID: crossOrgSourceOrgID || null,
            });

            // 5. Fire-and-forget push to mobile devices (does not block in-app delivery)
            //
            // ⚠️ The resolved image/icon/color are passed here too. They used to be computed at
            // step 2 and then dropped on this branch — so every NON-aggregated notification
            // (transfer, probation, deputation, separation, notices: everything except leave,
            // salary and attendance-missing) pushed with the default icon and #667eea instead
            // of the org's own logo and brand colour, while the aggregated branch a few lines
            // up used them correctly. Pre-existing; fixed here because notices are non-aggregated
            // and would have inherited it.
            if (push) this._dispatchPush({ userIds, title, body, link, relatedModel, relatedId, priority, imageUrl: resolvedImageUrl, iconName: resolvedIcon, color: resolvedColor, notifId: notif._id });

            // 6. Fire-and-forget WhatsApp (only when caller opts in via `whatsapp` block)
            this._dispatchWhatsApp({ recipients: userIds, whatsapp, orgID });

            return notif;

        } catch (error) {
            // Non-fatal: notifications should never break the main flow
            console.error("[NotificationService] emit error:", error.message);
            return null;
        }
    }

    /**
     * Build aggregation key to prevent notification spam.
     * Same manager + same type + same month = 1 aggregated notification.
     */
    static _buildAggregationKey(type, userIds, orgID) {
        // Aggregate leave notifications per-recipient-set per-month
        if (type === "leaveApplied" || type === "leaveApproved" || type === "leaveRejected" || type === "leavePendingReverted") {
            const month = new Date().toISOString().slice(0, 7); // "2026-04"
            const sortedUsers = [...userIds].map(id => id.toString()).sort().join(",");
            return `${type}_${sortedUsers}_${month}`;
        }

        // Aggregate salary processed per-org per-month
        if (type === "salaryProcessed") {
            if (!orgID) return null; // can't aggregate without org
            const month = new Date().toISOString().slice(0, 7);
            return `${type}_${orgID}_${month}`;
        }

        // Aggregate attendance missing per-recipient per-day
        if (type === "attendanceMissing") {
            const day = new Date().toISOString().slice(0, 10); // "2026-04-14"
            const sortedUsers = [...userIds].map(id => id.toString()).sort().join(",");
            return `${type}_${sortedUsers}_${day}`;
        }

        // No aggregation for other types (transfer, etc.)
        return null;
    }

    /**
     * Map internal type key to AppNotification.type enum value.
     */
    static _mapTypeToCategory(type) {
        const map = {
            leaveApplied: "leave",
            leaveApproved: "leave",
            leaveRejected: "leave",
            leavePendingReverted: "leave",
            transferCompleted: "transfer",
            salaryProcessed: "salary",
            attendanceMissing: "attendance",
            probationAlert: "probation",
            probationConfirmed: "probation",
            birthdayWishes: "birthday",
            regularizationReminder: "regularization",
            regularizationApplied: "regularization",
            regularizationApproved: "regularization",
            regularizationRejected: "regularization",
            wfhodApplied: "attendance",
            wfhodApproved: "attendance",
            wfhodRejected: "attendance",
            holidayTomorrow: "holiday",
            checkinReminder: "checkin_reminder",
            checkoutReminder: "checkout_reminder",
            deputationSubmitted: "deputation",
            deputationReleased: "deputation",
            deputationAccepted: "deputation",
            deputationRejected: "deputation",
            deputationActivated: "deputation",
            deputationRepatriated: "deputation",
            deputationAcceptancePending: "deputation",
            deputationExpiringSoon: "deputation",
            // Employee auto-marked Inactive once their last working day passed
            // (services/separationScheduler.js).
            separationRelieved: "separation",
            // HR notice published to its audience (controllers/Notice.controller.js).
            noticePublished: "notice",
        };
        return map[type] || "info";
    }

    /**
     * Clear config cache for an org (call after config is updated).
     */
    static clearConfigCache(orgID) {
        if (orgID) _configCache.delete(orgID.toString());
        else _configCache.clear();
    }

    /**
     * Fire-and-forget mobile push. Never throws, never blocks the in-app emit flow.
     */
    static _dispatchPush({ userIds, title, body, link, relatedModel, relatedId, priority, imageUrl, iconName, color, notifId }) {
        try {
            PushDispatcher.sendToUsers({
                userIds,
                title,
                body,
                priority: priority === "high" ? "high" : "normal",
                imageUrl: imageUrl || "",
                iconName: iconName || "notif_icon",
                color: color || "#667eea",
                data: {
                    link: link || "",
                    relatedModel: relatedModel || "",
                    relatedId: relatedId ? String(relatedId) : "",
                    notifId: notifId ? String(notifId) : "",
                }
            }).catch(err => console.error("[NotificationService] push dispatch error:", err.message));
        } catch (e) {
            console.error("[NotificationService] _dispatchPush sync error:", e.message);
        }
    }

    /**
     * Fire-and-forget WhatsApp dispatch. Only runs when the caller passes a `whatsapp`
     * block (high-stakes events only — WhatsApp is a paid channel). Never throws, never
     * blocks the in-app emit flow.
     *
     * @param {Array<ObjectId>} recipients - Employee _ids to resolve phone numbers from
     * @param {Object|null} whatsapp - opt-in payload:
     *   { event, ctx }                              → resolve via config/whatsappTemplates.js
     *   { templateName, languageCode, bodyParams }  → explicit template
     *   { to }                                      → optional explicit phone(s); else resolved
     *                                                 from recipients' Employee.contactnumber
     * @param {string|ObjectId} orgID - org context (gates by per-org whatsapp.enabled)
     */
    static _dispatchWhatsApp({ recipients, whatsapp, orgID }) {
        if (!whatsapp) return;
        (async () => {
            try {
                const WhatsAppDispatcher = (await import("./WhatsAppDispatcher.js")).default;
                if (!WhatsAppDispatcher.isReady()) return; // env not configured / globally disabled

                // Master toggle lives on the Organization (set via the org create/update form).
                // WhatsApp is a paid channel → OFF unless the org explicitly enables it.
                if (!orgID) return;
                const { Organization } = await import("../models/Organization.model.js");
                const org = await Organization.findById(orgID).select("whatsappEnabled").lean();
                if (!org?.whatsappEnabled) return;
                // Per-event sub-toggle in NotificationConfig (defaults to enabled when unset)
                const config = await getOrgConfig(orgID);
                if (whatsapp.event && !isWhatsAppEventEnabled(config, whatsapp.event)) return;

                // Resolve template args — either via registry (event) or explicit fields.
                let templateArgs;
                if (whatsapp.event) {
                    const { resolveTemplate } = await import("../config/whatsappTemplates.js");
                    templateArgs = resolveTemplate(whatsapp.event, whatsapp.ctx || {});
                    if (!templateArgs) {
                        console.warn(`[NotificationService] unknown WhatsApp event: ${whatsapp.event}`);
                        return;
                    }
                } else if (whatsapp.templateName) {
                    templateArgs = {
                        templateName: whatsapp.templateName,
                        languageCode: whatsapp.languageCode || "en",
                        bodyParams: whatsapp.bodyParams || [],
                        headerImage: whatsapp.headerImage || "",
                        buttonUrlParams: whatsapp.buttonUrlParams || [],
                    };
                } else {
                    return;
                }

                // Resolve recipients: explicit `to` wins (no employee link), else
                // Employee.contactnumber (gated by whatsappOptIn). Keep employeeID for logging.
                let targets = []; // { to, employeeID, recipientType }
                if (Array.isArray(whatsapp.to) && whatsapp.to.length) {
                    targets = whatsapp.to.map(to => ({ to, employeeID: null, recipientType: whatsapp.recipientType || "Other" }));
                } else if (whatsapp.to) {
                    targets = [{ to: whatsapp.to, employeeID: null, recipientType: whatsapp.recipientType || "Other" }];
                } else if (recipients?.length) {
                    const { Employee } = await import("../models/Employee.model.js");
                    const emps = await Employee.find({
                        _id: { $in: recipients },
                        whatsappOptIn: { $ne: false },
                    }).select("contactnumber").lean();
                    targets = emps.filter(e => e.contactnumber).map(e => ({ to: e.contactnumber, employeeID: e._id, recipientType: "Employee" }));
                }
                if (!targets.length) return;

                for (const t of targets) {
                    const result = await WhatsAppDispatcher.sendTemplate({
                        to: t.to, ...templateArgs,
                        logMeta: { orgID, employeeID: t.employeeID, event: whatsapp.event || "", recipientType: t.recipientType, messageBody: templateArgs.messageBody || "" },
                    });
                    if (!result.ok && !result.skipped) {
                        console.error(`[NotificationService] WhatsApp send failed (${t.to}): ${result.error}`);
                    }
                }
            } catch (e) {
                console.error("[NotificationService] _dispatchWhatsApp error:", e.message);
            }
        })();
    }

    /**
     * Send personalized WhatsApp templates to many recipients in one call — used when
     * each recipient needs a DIFFERENT body context (e.g. salary slip: per-employee name
     * + net pay), which the single-context `whatsapp` block on emit() can't express.
     *
     * Applies the same gating as _dispatchWhatsApp (env ready + per-org enabled + per-event
     * toggle). Never throws.
     *
     * @param {string|ObjectId} orgID
     * @param {string} event - registry event key (config/whatsappTemplates.js)
     * @param {Array<{to:string, ctx:Object}>} items - one entry per recipient
     * @returns {Promise<{sent:number, failed:number, skipped?:string}>}
     */
    static async sendWhatsAppBulk({ orgID, event, items = [], gateEvent }) {
        try {
            if (!items.length) return { sent: 0, failed: 0, skipped: "no_items" };
            const WhatsAppDispatcher = (await import("./WhatsAppDispatcher.js")).default;
            if (!WhatsAppDispatcher.isReady()) return { sent: 0, failed: 0, skipped: "not_configured" };
            if (!orgID) return { sent: 0, failed: 0, skipped: "no_org" };

            const { Organization } = await import("../models/Organization.model.js");
            const org = await Organization.findById(orgID).select("whatsappEnabled").lean();
            if (!org?.whatsappEnabled) return { sent: 0, failed: 0, skipped: "org_disabled" };
            const config = await getOrgConfig(orgID);
            // `gateEvent` lets several TEMPLATES share ONE org toggle. Probation confirmation
            // sends two variants (employee-facing and management-facing); without this, the
            // variant with no `whatsapp.<key>` entry would fall through to the "unset = enabled"
            // default and keep sending after the org had switched the feature off.
            const gateKey = gateEvent || event;
            if (gateKey && !isWhatsAppEventEnabled(config, gateKey)) return { sent: 0, failed: 0, skipped: "event_disabled" };

            const { resolveTemplate } = await import("../config/whatsappTemplates.js");
            let sent = 0, failed = 0;
            for (const it of items) {
                if (!it?.to) { failed++; continue; }
                const args = event ? resolveTemplate(event, it.ctx || {}) : null;
                if (!args) { failed++; continue; }
                const r = await WhatsAppDispatcher.sendTemplate({
                    to: it.to, ...args,
                    logMeta: {
                        orgID,
                        employeeID: it.employeeID || null,
                        event,
                        recipientType: it.recipientType || "Employee",
                        messageBody: args.messageBody || "",
                        dedupKey: it.dedupKey || "",
                    },
                });
                if (r.ok) sent++;
                else if (!r.skipped) failed++;
            }
            return { sent, failed };
        } catch (e) {
            console.error("[NotificationService] sendWhatsAppBulk error:", e.message);
            return { sent: 0, failed: 0, error: e.message };
        }
    }

    /**
     * Resolve the image URL to use for the push notification.
     * Priority: explicit imageUrl > org logo > none.
     * Returns "" if nothing usable (FCM rejects data: URIs, so we skip those).
     * Converts relative URLs ("/uploads/foo.png") to absolute using API_LIVE_URL env.
     */
    static async _resolveImageUrl(explicit, orgID) {
        // 1. Explicit imageUrl wins (a blob ref → signed media URL so FCM can fetch it)
        if (explicit && typeof explicit === "string") {
            return this._toAbsoluteUrl(toMediaUrl(explicit));
        }
        // 2. Fall back to org logo (blob ref → signed media URL)
        if (orgID) {
            try {
                const { Organization } = await import("../models/Organization.model.js");
                const org = await Organization.findById(orgID).select("logo").lean();
                if (org?.logo) return this._toAbsoluteUrl(toMediaUrl(org.logo));
            } catch (e) {
                console.warn("[NotificationService] org logo fetch failed:", e.message);
            }
        }
        // 3. Ultimate fallback — DigitalBrandAI HRMS default app icon (env-configurable).
        // PNG preferred over JPEG for transparency support (no white box around logo
        // in notification preview).
        const defaultIcon = process.env.DEFAULT_PUSH_IMAGE_URL || "/uploads/digitalbrandai-logo.png";
        return this._toAbsoluteUrl(defaultIcon);
    }

    /**
     * Best-effort URL absolutization. Rules:
     *   - data: URIs are rejected (FCM cannot fetch them)
     *   - http(s):// passes through
     *   - leading slash ("/uploads/x.png") → prepend API_LIVE_URL
     *   - anything else → pass through (caller's problem)
     */
    static _toAbsoluteUrl(url) {
        if (!url || typeof url !== "string") return "";
        if (url.startsWith("data:")) return ""; // FCM can't fetch data URIs
        if (/^https?:\/\//i.test(url)) return url;
        if (url.startsWith("/")) {
            const base = (process.env.API_LIVE_URL || "").replace(/\/$/, "");
            return base ? `${base}${url}` : "";
        }
        return url;
    }

    /**
     * Resolve Android notification small-icon name + accent color.
     *   - iconName: must match a drawable resource in the mobile app
     *     (android/app/src/main/res/drawable/notif_icon.png — monochrome silhouette).
     *     Default: "notif_icon" (mobile dev creates this).
     *   - color: hex like "#667eea". Tints the small icon in the status bar.
     *     Priority: explicit > Organization.brandPrimary > default "#667eea".
     */
    static async _resolveBranding(explicitIcon, explicitColor, orgID) {
        let icon = explicitIcon && typeof explicitIcon === "string" ? explicitIcon : "notif_icon";
        let color = explicitColor && typeof explicitColor === "string" ? explicitColor : "";

        if (!color && orgID) {
            try {
                const { Organization } = await import("../models/Organization.model.js");
                const org = await Organization.findById(orgID).select("brandPrimary").lean();
                if (org?.brandPrimary && /^#[0-9a-fA-F]{6}$/.test(org.brandPrimary)) {
                    color = org.brandPrimary;
                }
            } catch { /* non-fatal */ }
        }

        if (!color) color = "#667eea";
        return { icon, color };
    }
}

export default NotificationService;
