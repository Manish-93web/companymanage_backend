import admin, { isFirebaseReady } from '../config/firebase.js';
import { Employee } from '../models/Employee.model.js';

/**
 * PushDispatcher — sends FCM pushes to users by ID.
 *
 * Reads from Employee.device.fcmToken (populated by HR approval of the Device
 * Change Request). Push is automatically gated by HR approval — unapproved
 * devices have no fcmToken in Employee.device and silently skip.
 *
 * Self-healing: invalid/expired tokens auto-cleared from Employee.device based
 * on FCM error codes. Quiet hours honoured (interpreted in IST).
 *
 * Usage:
 *   await PushDispatcher.sendToUsers({
 *       userIds: ["EMid_1", "EMid_2"],
 *       title: "Leave Approved",
 *       body: "Your sick leave is approved",
 *       data: { link: "/leaves", relatedModel: "Leave", relatedId: "..." }
 *   });
 */

const FCM_INVALID_CODES = new Set([
    "messaging/invalid-registration-token",
    "messaging/registration-token-not-registered",
    "messaging/invalid-argument",
]);

// Current IST clock-minutes (since midnight)
const _nowMinutesIST = () => {
    const ist = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
    return ist.getHours() * 60 + ist.getMinutes();
};

// Parse "HH:mm" → minutes-since-midnight, or null if invalid/empty
const _parseClock = (hhmm) => {
    if (!hhmm || typeof hhmm !== 'string') return null;
    const m = hhmm.match(/^([01]\d|2[0-3]):([0-5]\d)$/);
    if (!m) return null;
    return Number(m[1]) * 60 + Number(m[2]);
};

// Is `nowMin` inside the [start, end) window, supporting wrap-around (22:00 → 07:00)?
const _isInQuietWindow = (startMin, endMin, nowMin) => {
    if (startMin === null || endMin === null) return false;
    if (startMin === endMin) return false;
    if (startMin < endMin) return nowMin >= startMin && nowMin < endMin;
    return nowMin >= startMin || nowMin < endMin;
};

class PushDispatcher {

    /**
     * Send push to a list of user IDs (Employee _ids — HR/Admin pushes use Employee record too).
     * Only employees with: device.fcmToken set + device.approvedAt set + device.pushEnabled=true
     * will receive the push.
     */
    static async sendToUsers({ userIds, title, body, data = {}, priority = "high", imageUrl = "", iconName = "notif_icon", color = "#667eea" }) {
        if (!isFirebaseReady()) {
            try {
                const { initializeFirebase } = await import('../config/firebase.js');
                initializeFirebase();
            } catch { /* no-op */ }
        }
        if (!isFirebaseReady()) {
            return { sent: 0, failed: 0, cleaned: 0, skipped: 0, reason: "firebase_not_initialized" };
        }

        if (!userIds?.length) return { sent: 0, failed: 0, cleaned: 0, skipped: 0 };

        // ── Collect target tokens from ALL sources (multi-device, all roles) ──
        // 1) DeviceToken rows — the source of truth (Employee/Manager/HR/Admin, N devices each).
        // 2) Legacy Employee.device scalar — transition safety for employees who haven't
        //    re-registered into DeviceToken yet. Deduped by token string so no double-send.
        const { DeviceToken } = await import('../models/DeviceToken.model.js');
        const nowMin = _nowMinutesIST();

        const [deviceRows, employees] = await Promise.all([
            DeviceToken.find({ userId: { $in: userIds }, pushEnabled: { $ne: false } })
                .select('_id fcmToken quietHoursStart quietHoursEnd').lean(),
            Employee.find({
                _id: { $in: userIds },
                'device.fcmToken': { $exists: true, $ne: '' },
                'device.approvedAt': { $exists: true, $ne: null },
                'device.pushEnabled': { $ne: false },
            }).select('_id device.fcmToken device.quietHoursStart device.quietHoursEnd').lean(),
        ]);

        // token → owner { source: 'device' | 'employee', id } for targeted self-healing.
        const tokenToOwner = new Map();
        let skipped = 0;
        for (const d of deviceRows) {
            if (!d.fcmToken) continue;
            if (_isInQuietWindow(_parseClock(d.quietHoursStart), _parseClock(d.quietHoursEnd), nowMin)) { skipped++; continue; }
            if (!tokenToOwner.has(d.fcmToken)) tokenToOwner.set(d.fcmToken, { source: 'device', id: d._id });
        }
        for (const e of employees) {
            const t = e.device?.fcmToken;
            if (!t || tokenToOwner.has(t)) continue;
            if (_isInQuietWindow(_parseClock(e.device?.quietHoursStart), _parseClock(e.device?.quietHoursEnd), nowMin)) { skipped++; continue; }
            tokenToOwner.set(t, { source: 'employee', id: e._id });
        }

        const tokens = Array.from(tokenToOwner.keys());
        if (!tokens.length) return { sent: 0, failed: 0, cleaned: 0, skipped };

        // Build payload — coerce data values to strings (FCM requirement)
        const stringData = {};
        for (const [k, v] of Object.entries(data || {})) {
            if (v === null || v === undefined) continue;
            stringData[k] = typeof v === "string" ? v : String(v);
        }

        // FCM sendEachForMulticast caps at 500 tokens per call — chunk if needed
        const CHUNK = 500;
        let sent = 0, failed = 0;
        const invalidDeviceIds = []; // dead DeviceToken rows to delete
        const invalidEmpIds = [];    // employees whose legacy scalar token to clear
        const failures = []; // capture per-token error codes for diagnostics

        for (let i = 0; i < tokens.length; i += CHUNK) {
            const slice = tokens.slice(i, i + CHUNK);
            try {
                // Notification block — include imageUrl if provided (FCM auto-resolves
                // for both Android big-picture style and iOS rich-notification attachment).
                const notification = { title, body };
                if (imageUrl) notification.imageUrl = imageUrl;

                // Android notification block — REQUIRED for background/killed-state display.
                // FCM's foreground handler is in the app; for bg/killed Android system displays
                // the notification using these fields. Without `icon`, Android may drop the
                // notification or use a generic bell icon. Without `color`, the small icon
                // appears uncoloured.
                //
                // `icon` must match a drawable resource name in the mobile app
                // (android/app/src/main/res/drawable[-*]/notif_icon.png — silhouette / monochrome).
                // `color` is the accent tint applied to the small icon.
                const androidNotification = {
                    icon: iconName,
                    color,
                    sound: "default",
                    ...(imageUrl ? { imageUrl } : {}),
                };

                const message = {
                    tokens: slice,
                    notification,
                    data: stringData,
                    android: {
                        priority: priority === "high" ? "high" : "normal",
                        notification: androidNotification,
                    },
                    apns: {
                        headers: { "apns-priority": priority === "high" ? "10" : "5" },
                        payload: { aps: { sound: "default", "mutable-content": imageUrl ? 1 : 0 } },
                        // iOS rich notification — requires Notification Service Extension
                        // in the app to fetch the image. fcm_options.image is the standard.
                        ...(imageUrl ? { fcm_options: { image: imageUrl } } : {}),
                    },
                };

                const response = await admin.messaging().sendEachForMulticast(message);
                sent += response.successCount;
                failed += response.failureCount;

                response.responses.forEach((res, idx) => {
                    if (!res.success) {
                        const code = res.error?.code || 'unknown';
                        const msg = res.error?.message || 'no message';
                        const owner = tokenToOwner.get(slice[idx]);
                        console.error(`[PushDispatcher] FCM failure owner=${owner?.id} code=${code} msg=${msg}`);
                        failures.push({ code, message: msg });
                        if (FCM_INVALID_CODES.has(code) && owner) {
                            if (owner.source === 'device') invalidDeviceIds.push(owner.id);
                            else invalidEmpIds.push(owner.id);
                        }
                    }
                });
            } catch (error) {
                console.error("[PushDispatcher] batch send error:", error.message);
                failed += slice.length;
            }
        }

        // Self-healing cleanup — drop dead DeviceToken rows entirely, and clear the stale
        // scalar token from Employee.device (keeping approval/device-id intact so HR needn't
        // re-approve). Both run best-effort.
        if (invalidDeviceIds.length) {
            try {
                await DeviceToken.deleteMany({ _id: { $in: invalidDeviceIds } });
                console.log(`[PushDispatcher] Removed ${invalidDeviceIds.length} dead DeviceToken rows`);
            } catch (e) {
                console.error("[PushDispatcher] DeviceToken cleanup error:", e.message);
            }
        }
        if (invalidEmpIds.length) {
            try {
                await Employee.updateMany(
                    { _id: { $in: invalidEmpIds } },
                    { $set: { 'device.fcmToken': '', 'device.fcmLastSeenAt': null } }
                );
                console.log(`[PushDispatcher] Cleared ${invalidEmpIds.length} invalid legacy FCM tokens`);
            } catch (e) {
                console.error("[PushDispatcher] cleanup error:", e.message);
            }
        }

        return { sent, failed, cleaned: invalidDeviceIds.length + invalidEmpIds.length, skipped, failures };
    }

}

export default PushDispatcher;
