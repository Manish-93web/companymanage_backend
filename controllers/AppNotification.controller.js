import { AppNotification } from "../models/AppNotification.model.js";
import { NotificationRead } from "../models/NotificationRead.model.js";
import { tenantModel } from "../utils/modelRegistry.js";
import { guardOrgScope } from "../utils/orgScopeGuard.js";
import mongoose from "mongoose";

// Inline schema for tour completions (lightweight — no separate model file).
// tenantModel so a dedicated tenant's tour state lives in its own DB.
const TourCompletionSchema = new mongoose.Schema({
    user: { type: mongoose.Schema.Types.ObjectId, required: true },
    userType: { type: String, required: true },
    tourId: { type: String, required: true },
}, { timestamps: true });
TourCompletionSchema.index({ user: 1, userType: 1, tourId: 1 }, { unique: true });
const TourCompletion = tenantModel("TourCompletion", TourCompletionSchema);

// Helper: get user info from request (supports both VerifyToken and VerifyHRorAdminToken formats)
const getUserFromReq = (req) => {
    // VerifyHRorAdminToken / VerifyAdminToken sets: req.AdminId, req.HRid, req.EMid
    if (req.AdminId) return { userId: req.AdminId, userType: "Admin", role: "Admin" };
    if (req.HRid) return { userId: req.HRid, userType: "HumanResources", role: req.Role || "HR" };
    if (req.EMid) return { userId: req.EMid, userType: "Employee", role: req.Role || "Employee" };
    // VerifyToken sets: req.userId, req.userType, req.Role
    if (req.userId && req.userType) {
        const typeMap = { "Admin": "Admin", "HR": "HumanResources", "Employee": "Employee" };
        return { userId: req.userId, userType: typeMap[req.userType] || req.userType, role: req.Role || req.userType };
    }
    return null;
};

// ── GET /notifications — Fetch notifications for current user ──────────────
export const HandleGetNotifications = async (req, res) => {
    try {
        const user = getUserFromReq(req);
        if (!user) return res.status(401).json({ success: false, message: "Unauthorized" });

        const limit = parseInt(req.query.limit) || 30;
        const orgID = req.ORGID;

        // Build match: notifications this user should see
        const targetMatch = {
            isActive: true,
            $or: [
                { expiresAt: null },
                { expiresAt: { $gt: new Date() } }
            ]
        };

        // Target filtering: all OR role match OR org match OR specific user
        const targetConditions = [
            { targetType: "all" },
            { targetType: "role", targetRoles: { $in: [user.role, user.role.replace("HR-", "")] } }
        ];
        if (orgID) targetConditions.push({ targetType: "org", targetOrgID: orgID });
        targetConditions.push({ targetType: "specific", targetUsers: user.userId });

        targetMatch.$and = [{ $or: targetConditions }];

        // Fetch notifications
        const notifications = await AppNotification.find(targetMatch)
            .sort({ priority: -1, createdAt: -1 })
            .limit(limit)
            .lean();

        if (!notifications.length) {
            return res.status(200).json({ success: true, notifications: [], unreadCount: 0 });
        }

        // Get read status for this user (single query for all notifications)
        const notifIds = notifications.map(n => n._id);
        const reads = await NotificationRead.find({
            notification: { $in: notifIds },
            user: user.userId,
            userType: user.userType
        }).select("notification").lean();

        const readSet = new Set(reads.map(r => r.notification.toString()));

        // Attach isRead flag + count unread
        let unreadCount = 0;
        const result = notifications.map(n => {
            const isRead = readSet.has(n._id.toString());
            if (!isRead) unreadCount++;
            return { ...n, isRead };
        });

        return res.status(200).json({ success: true, notifications: result, unreadCount });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── PATCH /notifications/read — Mark specific notification(s) as read ──────
export const HandleMarkRead = async (req, res) => {
    try {
        const user = getUserFromReq(req);
        if (!user) return res.status(401).json({ success: false, message: "Unauthorized" });

        const { notificationIds } = req.body;
        if (!Array.isArray(notificationIds) || !notificationIds.length) {
            return res.status(400).json({ success: false, message: "notificationIds array required" });
        }

        const ops = notificationIds.map(id => ({
            updateOne: {
                filter: { notification: id, user: user.userId, userType: user.userType },
                update: { $setOnInsert: { notification: id, user: user.userId, userType: user.userType, readAt: new Date() } },
                upsert: true
            }
        }));

        await NotificationRead.bulkWrite(ops);
        return res.status(200).json({ success: true, message: "Marked as read" });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── PATCH /notifications/read-all — Mark all as read for current user ──────
export const HandleMarkAllRead = async (req, res) => {
    try {
        const user = getUserFromReq(req);
        if (!user) return res.status(401).json({ success: false, message: "Unauthorized" });

        // Get all notification IDs this user can see
        const targetConditions = [
            { targetType: "all" },
            { targetType: "role", targetRoles: { $in: [user.role, user.role.replace("HR-", "")] } },
            { targetType: "specific", targetUsers: user.userId }
        ];
        if (req.ORGID) targetConditions.push({ targetType: "org", targetOrgID: req.ORGID });

        const notifs = await AppNotification.find({
            isActive: true,
            $or: targetConditions
        }).select("_id").lean();

        if (notifs.length) {
            const ops = notifs.map(n => ({
                updateOne: {
                    filter: { notification: n._id, user: user.userId, userType: user.userType },
                    update: { $setOnInsert: { notification: n._id, user: user.userId, userType: user.userType, readAt: new Date() } },
                    upsert: true
                }
            }));
            await NotificationRead.bulkWrite(ops);
        }

        return res.status(200).json({ success: true, message: "All marked as read" });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── POST /notifications — Create notification (Admin only) ─────────────────
export const HandleCreateNotification = async (req, res) => {
    try {
        const { title, body, category, type, targetType, targetRoles, targetOrgID, version, link, priority } = req.body;

        if (!title || !body || !category) {
            return res.status(400).json({ success: false, message: "title, body, and category are required" });
        }

        const notification = await AppNotification.create({
            title, body,
            category: category || "announcement",
            type: type || "info",
            targetType: targetType || "all",
            targetRoles: targetRoles || [],
            targetOrgID: targetOrgID || null,
            version: version || "",
            link: link || "",
            priority: priority || "normal",
            createdBy: req.AdminId,
            createdByType: "Admin",
            isActive: true
        });

        return res.status(201).json({ success: true, message: "Notification created", data: notification });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── PATCH /notifications/:id — Update notification (Admin only) ────────────
export const HandleUpdateNotification = async (req, res) => {
    try {
        const { id } = req.params;
        const updates = req.body;

        const notification = await AppNotification.findByIdAndUpdate(id, { $set: updates }, { new: true });
        if (!notification) return res.status(404).json({ success: false, message: "Notification not found" });

        return res.status(200).json({ success: true, message: "Updated", data: notification });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── DELETE /notifications/:id — Delete notification (Admin only) ───────────
export const HandleDeleteNotification = async (req, res) => {
    try {
        const { id } = req.params;
        const notification = await AppNotification.findByIdAndDelete(id);
        if (!notification) return res.status(404).json({ success: false, message: "Notification not found" });

        // Clean up reads
        await NotificationRead.deleteMany({ notification: id });

        return res.status(200).json({ success: true, message: "Deleted" });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── GET /notifications/admin — List all for admin management ───────────────
export const HandleGetAllAdmin = async (req, res) => {
    try {
        const { category, isActive } = req.query;
        const filter = {};
        if (category) filter.category = category;
        if (isActive !== undefined) filter.isActive = isActive === "true";

        const notifications = await AppNotification.find(filter)
            .sort({ createdAt: -1 })
            .lean();

        return res.status(200).json({ success: true, data: notifications });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── GET /notifications/config/:orgID — Get notification config for an org ──
export const HandleGetNotificationConfig = async (req, res) => {
    try {
        const { orgID } = req.params;
        if (!(await guardOrgScope(req, res, orgID))) return;
        const { NotificationConfig } = await import("../models/NotificationConfig.model.js");

        let config = await NotificationConfig.findOne({ organizationID: orgID }).lean();
        if (!config) {
            config = { organizationID: orgID, _isDefault: true };
        }
        // Ship the valid attendance-digest audiences alongside the config so the UI renders the
        // picker from the server's derived list (schema role enum + Owner) instead of keeping
        // its own copy that could drift.
        const { getDigestAudienceKeys, getEventAudienceKeys } = await import("../config/digestAudiences.js");
        // Also ship the org's CURRENT master WhatsApp switch, fresh from the DB. The digest UI
        // gates on this; reading it here (rather than from a possibly-stale org list the page
        // already had in memory) means enabling WhatsApp on the org form takes effect immediately.
        const { Organization } = await import("../models/Organization.model.js");
        const org = await Organization.findById(orgID).select("whatsappEnabled").lean();

        // Descendant companies + their CURRENT digest state, so the UI can offer the same
        // "apply to child companies" cascade the organization form has for the master WhatsApp
        // switch. Shipped here (one $graphLookup + two finds) rather than letting the client fan
        // out N `GET /config/:id` calls just to render the checkboxes.
        const { fetchDescendantOrganizationIds } = await import("../utils/hierarchy.js");
        const descendantIds = await fetchDescendantOrganizationIds(orgID);
        let childOrgs = [];
        if (descendantIds.length) {
            const [orgs, childConfigs] = await Promise.all([
                Organization.find({ _id: { $in: descendantIds } }).select("name whatsappEnabled status").lean(),
                NotificationConfig.find({ organizationID: { $in: descendantIds } })
                    .select("organizationID whatsapp.attendanceDigest.enabled").lean(),
            ]);
            const digestOn = new Map(
                childConfigs.map((c) => [String(c.organizationID), c.whatsapp?.attendanceDigest?.enabled === true])
            );
            childOrgs = orgs
                .filter((o) => (o.status || "Active") === "Active")
                .map((o) => ({
                    _id: String(o._id),
                    name: o.name || "—",
                    whatsappEnabled: o.whatsappEnabled === true,
                    digestEnabled: digestOn.get(String(o._id)) === true,
                }))
                .sort((a, b) => a.name.localeCompare(b.name));
        }

        return res.status(200).json({
            success: true,
            data: config,
            meta: {
                digestAudiences: getDigestAudienceKeys(),
                // Event notifications (probation confirmed, …) may additionally target the
                // employee the event is about, which the digest — a management report — never does.
                eventAudiences: getEventAudienceKeys(),
                whatsappEnabled: org?.whatsappEnabled === true,
                childOrgs,
            },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── GET /notifications/config/:orgID/digest-recipients ────────────────────
// Candidate people for the attendance-digest audience, so the org can pick SPECIFIC
// HR / Admin / Owner recipients (not just "all of the role"). Managers are intentionally
// absent — they are auto-resolved to their own team at send time, never hand-picked.
// Candidate people per role for ONE org. Shared by the picker endpoint below and by the
// child-company fan-out in HandleUpdateNotificationConfig — hand-picked recipient ids belong to
// the org they were chosen in, so copying them to a child requires re-validating against that
// child's own HR/Admin/Owner records.
const collectDigestCandidates = async (orgID) => {
    const { HumanResources } = await import("../models/HR.model.js");
    const { findOwnersForOrg } = await import("../utils/ownerAssignment.js");

    const [hr, admin, owners] = await Promise.all([
        HumanResources.find({ organizationID: orgID, role: "HR" }).select("firstname lastname contactnumber").lean(),
        HumanResources.find({ organizationID: orgID, role: "Admin" }).select("firstname lastname contactnumber").lean(),
        findOwnersForOrg(orgID),
    ]);

    const shapeHR = (arr) => arr.map((d) => ({
        _id: String(d._id),
        name: [d.firstname, d.lastname].filter(Boolean).join(" ") || "—",
        contactnumber: d.contactnumber || "",
    }));
    const shapeOwner = (arr) => arr.map((o) => ({
        _id: String(o._id),
        name: o.name || "Owner",
        contactnumber: o.contactnumber || "",
    }));

    return { HR: shapeHR(hr), Admin: shapeHR(admin), Owner: shapeOwner(owners) };
};

export const HandleGetDigestRecipients = async (req, res) => {
    try {
        const { orgID } = req.params;
        if (!(await guardOrgScope(req, res, orgID))) return;
        return res.status(200).json({ success: true, data: await collectDigestCandidates(orgID) });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── PATCH /notifications/config/:orgID — Update notification config ────────
export const HandleUpdateNotificationConfig = async (req, res) => {
    try {
        const { orgID } = req.params;
        if (!(await guardOrgScope(req, res, orgID))) return;
        const updates = req.body;
        const { NotificationConfig } = await import("../models/NotificationConfig.model.js");

        // Child-company cascade control keys — pulled out BEFORE the flatten/$set below, or they
        // would be written into the config document as stray fields.
        const childScopeIDs = updates.digestChildScopeIDs;
        const childApplyToIDs = updates.digestApplyToChildIDs;
        delete updates.digestChildScopeIDs;
        delete updates.digestApplyToChildIDs;

        // ⚠️ express-mongo-sanitize (index.js) STRIPS every request-body key containing a dot, so a
        // client CANNOT send dot-notation $set paths — they silently vanish and the update becomes a
        // no-op. Clients therefore send NESTED objects, and we flatten them into dotted paths here
        // (dots we create server-side are never sanitized).
        //
        // Flatten ONE level only: { whatsapp: { attendanceDigest: {...} } } → { "whatsapp.attendanceDigest": {...} }.
        // That keeps sibling keys (whatsapp.leaveApproved, …) intact — $set-ing the whole `whatsapp`
        // object would wipe them — while still replacing a group wholesale so removed entries go away.
        const flattenOneLevel = (src) => {
            const out = {};
            for (const [k, v] of Object.entries(src || {})) {
                const isPlainObject = v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);
                if (isPlainObject) {
                    for (const [ck, cv] of Object.entries(v)) out[`${k}.${ck}`] = cv;
                } else {
                    out[k] = v;
                }
            }
            return out;
        };
        for (const [k, v] of Object.entries(flattenOneLevel(updates))) {
            if (!(k in updates)) updates[k] = v;
        }
        // Drop the now-redundant nested parents so $set doesn't replace a whole subtree.
        for (const k of Object.keys(updates)) {
            const v = updates[k];
            const isPlainObject = v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);
            if (isPlainObject && Object.keys(v).length && !k.includes(".")) delete updates[k];
        }

        // Drop unknown audience keys before they reach the DB — the cron resolves recipients off
        // this list, and an unrecognised key would just silently never match anyone.
        // Callers send EITHER dot-notation ($set paths, as the settings grid does) or a nested
        // object, so both shapes are handled.
        const { sanitizeAudienceRoles, getDigestAudienceKeys } = await import("../config/digestAudiences.js");
        const DOT_PATH = "whatsapp.attendanceDigest.roles";
        if (Array.isArray(updates?.[DOT_PATH])) {
            updates[DOT_PATH] = sanitizeAudienceRoles(updates[DOT_PATH]);
        }
        if (Array.isArray(updates?.["whatsapp.attendanceDigest"]?.roles)) {
            updates["whatsapp.attendanceDigest"].roles = sanitizeAudienceRoles(updates["whatsapp.attendanceDigest"].roles);
        }
        if (Array.isArray(updates?.whatsapp?.attendanceDigest?.roles)) {
            updates.whatsapp.attendanceDigest.roles = sanitizeAudienceRoles(updates.whatsapp.attendanceDigest.roles);
        }

        // Normalise the per-role recipient map: keep only valid role keys, coerce values to string
        // id arrays. (Send-time also intersects with the org's real docs, so this is just hygiene.)
        const validRoles = new Set(getDigestAudienceKeys());
        const cleanRecipientMap = (m) => {
            if (!m || typeof m !== "object") return {};
            const out = {};
            for (const [role, ids] of Object.entries(m)) {
                if (!validRoles.has(role)) continue;
                out[role] = [...new Set((Array.isArray(ids) ? ids : []).map((x) => String(x)).filter(Boolean))];
            }
            return out;
        };
        // Normalise the digest scope — anything other than the explicit opt-in is "company".
        if (updates?.["whatsapp.attendanceDigest"] && updates["whatsapp.attendanceDigest"].scope !== "group") {
            updates["whatsapp.attendanceDigest"].scope = "company";
        }

        const RMAP_DOT = "whatsapp.attendanceDigest.recipientsByRole";
        if (updates?.[RMAP_DOT]) {
            updates[RMAP_DOT] = cleanRecipientMap(updates[RMAP_DOT]);
        }
        if (updates?.["whatsapp.attendanceDigest"]?.recipientsByRole) {
            updates["whatsapp.attendanceDigest"].recipientsByRole = cleanRecipientMap(updates["whatsapp.attendanceDigest"].recipientsByRole);
        }
        if (updates?.whatsapp?.attendanceDigest?.recipientsByRole) {
            updates.whatsapp.attendanceDigest.recipientsByRole = cleanRecipientMap(updates.whatsapp.attendanceDigest.recipientsByRole);
        }

        // ── Event-notification audiences (probation confirmed, …) ────────────────────────────
        // Same hygiene as the digest above, but against the WIDER key set that also allows
        // "Employee" — for an event, the person the event is about is a legitimate recipient.
        const { sanitizeEventAudienceRoles, getEventAudienceKeys } = await import("../config/digestAudiences.js");
        const validEventRoles = new Set(getEventAudienceKeys());
        const cleanEventRecipientMap = (m) => {
            if (!m || typeof m !== "object") return {};
            const out = {};
            for (const [role, ids] of Object.entries(m)) {
                if (!validEventRoles.has(role)) continue;
                out[role] = [...new Set((Array.isArray(ids) ? ids : []).map((x) => String(x)).filter(Boolean))];
            }
            return out;
        };
        for (const base of ["probationConfirmed"]) {
            if (Array.isArray(updates?.[`${base}.roles`])) {
                updates[`${base}.roles`] = sanitizeEventAudienceRoles(updates[`${base}.roles`]);
            }
            if (Array.isArray(updates?.[base]?.roles)) {
                updates[base].roles = sanitizeEventAudienceRoles(updates[base].roles);
            }
            if (updates?.[`${base}.recipientsByRole`]) {
                updates[`${base}.recipientsByRole`] = cleanEventRecipientMap(updates[`${base}.recipientsByRole`]);
            }
            if (updates?.[base]?.recipientsByRole) {
                updates[base].recipientsByRole = cleanEventRecipientMap(updates[base].recipientsByRole);
            }
        }

        // ── Regularization reminder schedule ─────────────────────────────────────────────────
        // Only real calendar days survive. A junk value would never match a date and the
        // reminder would look enabled while silently never firing.
        const cleanDaysOfMonth = (v) => [...new Set(
            (Array.isArray(v) ? v : []).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 31)
        )].sort((a, b) => a - b);
        const REG_DAYS_DOT = "regularizationReminder.daysOfMonth";
        if (REG_DAYS_DOT in updates) updates[REG_DAYS_DOT] = cleanDaysOfMonth(updates[REG_DAYS_DOT]);
        if (Array.isArray(updates?.regularizationReminder?.daysOfMonth)) {
            updates.regularizationReminder.daysOfMonth = cleanDaysOfMonth(updates.regularizationReminder.daysOfMonth);
        }
        // "HH:mm" or the schema default — a malformed time parses to null at send time and
        // would skip the org forever.
        const cleanClock = (v) => (/^([01]\d|2[0-3]):([0-5]\d)$/.test(String(v || "")) ? String(v) : "10:00");
        const REG_AT_DOT = "regularizationReminder.sendAt";
        if (REG_AT_DOT in updates) updates[REG_AT_DOT] = cleanClock(updates[REG_AT_DOT]);
        if (updates?.regularizationReminder?.sendAt !== undefined) {
            updates.regularizationReminder.sendAt = cleanClock(updates.regularizationReminder.sendAt);
        }

        const config = await NotificationConfig.findOneAndUpdate(
            { organizationID: orgID },
            { $set: updates },
            { upsert: true, new: true }
        );

        try {
            const { default: NotificationService } = await import("../utils/NotificationService.js");
            NotificationService.clearConfigCache(orgID);
        } catch (_) {}

        // ── Apply the attendance digest to child companies ────────────────────────────────────
        // Mirrors the organization form's "WhatsApp for child companies" cascade: `scope` is every
        // child that was shown to the user and `applyTo` the ticked subset, so an UNTICKED child is
        // turned off rather than merely left alone. Both lists are intersected with the real
        // descendant set, so an id from outside this tree can never be written.
        let childResult = null;
        const digestUpdate = updates["whatsapp.attendanceDigest"];
        if (Array.isArray(childScopeIDs) && childScopeIDs.length && digestUpdate) {
            const { fetchDescendantOrganizationIds } = await import("../utils/hierarchy.js");
            const allowed = new Set((await fetchDescendantOrganizationIds(orgID)).map((id) => String(id)));
            const scope = [...new Set(childScopeIDs.map((id) => String(id)).filter(Boolean))].filter((id) => allowed.has(id));
            const onSet = new Set(
                (Array.isArray(childApplyToIDs) ? childApplyToIDs : []).map((id) => String(id)).filter((id) => allowed.has(id))
            );

            const turnedOn = [], turnedOff = [], noRecipients = [];
            for (const childId of scope) {
                if (!onSet.has(childId)) {
                    // Only flip the switch — the child's audience choices are left intact so
                    // re-ticking it later restores what was configured before.
                    await NotificationConfig.updateOne(
                        { organizationID: childId },
                        { $set: { "whatsapp.attendanceDigest.enabled": false } },
                        { upsert: true }
                    );
                    turnedOff.push(childId);
                    continue;
                }

                // Hand-picked recipients are ids of people belonging to the org they were picked
                // in, so they are re-validated against THIS child's own HR/Admin/Owner records.
                // If a role was narrowed to specific people and none of them exist here, the role
                // is dropped for this child — an empty list would otherwise silently widen to
                // "everyone in that role" and message people who were never chosen.
                const candidates = await collectDigestCandidates(childId);
                const parentMap = digestUpdate.recipientsByRole || {};
                const childRoles = [], childMap = {};
                for (const role of (digestUpdate.roles || [])) {
                    const picked = parentMap[role];
                    if (!Array.isArray(picked) || !picked.length) { childRoles.push(role); continue; } // "everyone"
                    const valid = new Set((candidates[role] || []).map((p) => p._id));
                    const kept = picked.map((id) => String(id)).filter((id) => valid.has(id));
                    if (!kept.length) continue;
                    childRoles.push(role);
                    childMap[role] = kept;
                }
                if (!childRoles.length) noRecipients.push(childId);

                await NotificationConfig.updateOne(
                    { organizationID: childId },
                    { $set: { "whatsapp.attendanceDigest": {
                        enabled: digestUpdate.enabled === true,
                        roles: childRoles,
                        recipientsByRole: childMap,
                        // The whole group reports at the same moment unless a company is later
                        // edited on its own — that is the point of setting it on the parent.
                        sendAt: digestUpdate.sendAt || "13:00",
                        // Never cascade "group" — a child rolling up ITS descendants while the
                        // parent also rolls it up would double-report every employee.
                        scope: "company",
                    } } },
                    { upsert: true }
                );
                turnedOn.push(childId);
            }

            try {
                const { default: NotificationService } = await import("../utils/NotificationService.js");
                for (const id of [...turnedOn, ...turnedOff]) NotificationService.clearConfigCache(id);
            } catch (_) {}

            childResult = { turnedOn: turnedOn.length, turnedOff: turnedOff.length, noRecipients };
        }

        return res.status(200).json({ success: true, message: "Config updated", data: config, childResult });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── GET /notifications/tours — Get all completed tour IDs for current user ─
export const HandleGetCompletedTours = async (req, res) => {
    try {
        const user = getUserFromReq(req);
        if (!user) return res.status(401).json({ success: false, message: "Unauthorized" });

        const completed = await TourCompletion.find({ user: user.userId, userType: user.userType }).select("tourId").lean();
        const tourIds = completed.map(c => c.tourId);
        return res.status(200).json({ success: true, data: tourIds });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── POST /notifications/tours — Mark a tour as completed ───────────────────
export const HandleCompleteTour = async (req, res) => {
    try {
        const user = getUserFromReq(req);
        if (!user) return res.status(401).json({ success: false, message: "Unauthorized" });

        const { tourId } = req.body;
        if (!tourId) return res.status(400).json({ success: false, message: "tourId required" });

        await TourCompletion.findOneAndUpdate(
            { user: user.userId, userType: user.userType, tourId },
            { $setOnInsert: { user: user.userId, userType: user.userType, tourId } },
            { upsert: true }
        );
        return res.status(200).json({ success: true, message: "Tour marked complete" });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── POST /notifications/refresh-fcm-token — called by mobile app ──────────
// Lightweight: updates ONLY the FCM-specific fields on the caller's Employee.device.
// Mobile app should call this on every successful login + on AppState foreground
// + on messaging().onTokenRefresh.
//
// Does NOT change deviceId / model / approval status — those are managed by the
// existing Device Change Request flow. Refuses if the device hasn't been approved
// yet (HR approval still gates push delivery — security preserved).
export const HandleRefreshFcmToken = async (req, res) => {
    try {
        // Works for ALL roles: Employee/Manager (Employee collection), HR (HumanResources),
        // Admin. Each device is upserted as its own DeviceToken row → multi-device push.
        let userType, userId;
        if (req.EMid)        { userType = "Employee";        userId = req.EMid; }
        else if (req.HRid)   { userType = "HumanResources";  userId = req.HRid; }
        else if (req.AdminId){ userType = "Admin";           userId = req.AdminId; }
        else return res.status(401).json({ success: false, message: "Authentication required" });

        const { fcmToken, fcmPlatform, appVersion, deviceId, deviceName } = req.body || {};
        if (!fcmToken || typeof fcmToken !== "string") {
            return res.status(400).json({ success: false, message: "fcmToken required" });
        }
        if (fcmPlatform && !["ios", "android", "web"].includes(fcmPlatform)) {
            return res.status(400).json({ success: false, message: "fcmPlatform must be ios|android|web" });
        }

        // Employees stay gated on the HR-approved login device (security unchanged);
        // keep the legacy Employee.device scalar in sync for existing readers / test-push.
        if (userType === "Employee") {
            const { Employee } = await import("../models/Employee.model.js");
            const emp = await Employee.findById(userId).select("device").lean();
            if (!emp) return res.status(404).json({ success: false, message: "Employee not found" });
            if (!emp.device?.deviceId) {
                return res.status(409).json({ success: false, message: "No registered device — submit a Device Change Request first", requiresDeviceRequest: true });
            }
            if (!emp.device?.approvedAt) {
                return res.status(409).json({ success: false, message: "Device approval pending — wait for HR/Admin to approve", requiresApproval: true });
            }
            await Employee.updateOne({ _id: userId }, { $set: {
                "device.fcmToken": fcmToken,
                "device.fcmPlatform": fcmPlatform || emp.device.fcmPlatform || "",
                "device.fcmLastSeenAt": new Date(),
                "device.appVersion": appVersion || emp.device.appVersion || "",
            }});
        }

        // Upsert by the unique token: re-registering the same token re-points it to this
        // owner; a different token (new install/device) creates another row.
        const { DeviceToken } = await import("../models/DeviceToken.model.js");
        await DeviceToken.findOneAndUpdate(
            { fcmToken },
            {
                $set: {
                    userType, userId,
                    organizationID: req.ORGID || null,
                    platform: fcmPlatform || "",
                    deviceId: deviceId || "",
                    deviceName: deviceName || "",
                    appVersion: appVersion || "",
                    lastSeenAt: new Date(),
                },
                $setOnInsert: { pushEnabled: true },
            },
            { upsert: true, new: true }
        );

        return res.status(200).json({ success: true, message: "FCM token registered" });
    } catch (error) {
        console.error("[RefreshFcmToken] error:", error.message);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── POST /notifications/test-push/:employeeId — Admin diagnostic ──────────
// Sends a test push to a specific employee's approved device. Admin-only.
// Useful for verifying FCM end-to-end without setting up a full workflow event.
export const HandleSendTestPushToEmployee = async (req, res) => {
    try {
        const { employeeId } = req.params;
        const { title, body, imageUrl, iconName, color } = req.body || {};
        if (!employeeId) return res.status(400).json({ success: false, message: "employeeId param required" });

        const { Employee } = await import("../models/Employee.model.js");
        const emp = await Employee.findById(employeeId).select("email firstname lastname device organizationID").lean();
        if (!emp) return res.status(404).json({ success: false, message: "Employee not found" });

        // Diagnostic info — return what we know about the device even if push fails
        const diag = {
            employee: { email: emp.email, name: `${emp.firstname || ''} ${emp.lastname || ''}`.trim() },
            hasFcmToken: !!emp.device?.fcmToken,
            fcmPlatform: emp.device?.fcmPlatform || null,
            approved: !!emp.device?.approvedAt,
            pushEnabled: emp.device?.pushEnabled !== false,
            quietHoursStart: emp.device?.quietHoursStart || null,
            quietHoursEnd: emp.device?.quietHoursEnd || null,
        };

        if (!diag.hasFcmToken) {
            return res.status(200).json({ success: false, message: "Employee has no FCM token (device not registered or token cleared on failure)", diagnostics: diag });
        }
        if (!diag.approved) {
            return res.status(200).json({ success: false, message: "Employee's device is not approved — push gated by HR approval", diagnostics: diag });
        }

        // Resolve image + branding: explicit wins; else fall back to org logo / brandPrimary
        const NotificationService = (await import("../utils/NotificationService.js")).default;
        const resolvedImage = await NotificationService._resolveImageUrl(imageUrl || "", emp.organizationID);
        const { icon: resolvedIcon, color: resolvedColor } = await NotificationService._resolveBranding(iconName || "", color || "", emp.organizationID);

        const PushDispatcher = (await import("../utils/PushDispatcher.js")).default;
        const result = await PushDispatcher.sendToUsers({
            userIds: [employeeId],
            title: title || "Test Push 🔔",
            body: body || `Hello ${diag.employee.name || diag.employee.email}! If you see this, FCM is wired up correctly.`,
            data: { link: "/", test: "true" },
            priority: "high",
            imageUrl: resolvedImage,
            iconName: resolvedIcon,
            color: resolvedColor,
        });
        diag.imageUrl = resolvedImage || null;
        diag.iconName = resolvedIcon;
        diag.color = resolvedColor;

        return res.status(200).json({
            success: true,
            message: result.sent > 0 ? "Push dispatched" : "Push dispatch returned 0 sent — see diagnostics",
            diagnostics: diag,
            dispatcher: result,
        });
    } catch (error) {
        console.error("[TestPush] error:", error.message);
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ── POST /notifications/test-whatsapp — Admin diagnostic ──────────────────
// Sends a WhatsApp template directly via WhatsAppDispatcher and returns Pinnacle's
// RAW response. Bypasses per-org config gating (pure connectivity/credential test).
// Use this to confirm PINNACLE_BASE_URL + PINNACLE_API_KEY + PINNACLE_PHONE_NUMBER_ID
// are correct: a "template not found"-style error means AUTH WORKS (host/key correct);
// "Authentication Failed" means the base URL or key is wrong for this account.
//
// Body: { to, templateName?, languageCode?, bodyParams?: string[] }
export const HandleSendTestWhatsApp = async (req, res) => {
    try {
        const { to, templateName, languageCode, bodyParams, orgID, event, employeeId } = req.body || {};
        if (!to) return res.status(400).json({ success: false, message: "`to` (phone number) is required" });

        const WhatsAppDispatcher = (await import("../utils/WhatsAppDispatcher.js")).default;
        const { normalizeIndianPhone } = await import("../utils/WhatsAppDispatcher.js");

        // Echo non-secret config so the caller can see exactly what was used
        const config = {
            baseUrl: process.env.PINNACLE_BASE_URL || null,
            phoneNumberId: process.env.PINNACLE_PHONE_NUMBER_ID || null,
            apiKeyPresent: !!process.env.PINNACLE_API_KEY,
            apiKeyMasked: process.env.PINNACLE_API_KEY
                ? `${process.env.PINNACLE_API_KEY.slice(0, 4)}…${process.env.PINNACLE_API_KEY.slice(-4)}`
                : null,
            ready: WhatsAppDispatcher.isReady(),
            normalizedTo: normalizeIndianPhone(to),
        };

        if (!WhatsAppDispatcher.isReady()) {
            return res.status(200).json({
                success: false,
                message: "WhatsApp not configured — set PINNACLE_BASE_URL, PINNACLE_API_KEY, PINNACLE_PHONE_NUMBER_ID in .env (or WHATSAPP_DISABLED=true is set)",
                config,
            });
        }

        // If an orgID is supplied, the send is LOGGED to WhatsAppLog (so you can see it in
        // the WhatsApp Message Logs view). Without orgID, it's a pure connectivity test (no log).
        let logMeta = null;
        if (orgID) {
            const params = Array.isArray(bodyParams) ? bodyParams : [];
            let messageBody = "";
            if (event) {
                try {
                    const { renderBody } = await import("../config/whatsappTemplates.js");
                    messageBody = renderBody(event, params);
                } catch { /* non-fatal */ }
            }
            logMeta = { orgID, employeeID: employeeId || null, event: event || "test", recipientType: "Other", messageBody };
        }

        const result = await WhatsAppDispatcher.sendTemplate({
            to,
            templateName: templateName || process.env.WA_TPL_LEAVE_APPROVED || "saint_hrms_leave_approved",
            languageCode: languageCode || process.env.WA_TPL_LANG || "en",
            bodyParams: Array.isArray(bodyParams) ? bodyParams : [],
            logMeta,
        });

        return res.status(200).json({
            success: result.ok,
            message: result.ok
                ? `WhatsApp sent — messageId ${result.messageId}`
                : `WhatsApp failed: ${result.error || result.skipped}`,
            config,
            result,
        });
    } catch (error) {
        console.error("[TestWhatsApp] error:", error.message);
        return res.status(500).json({ success: false, message: error.message });
    }
};
