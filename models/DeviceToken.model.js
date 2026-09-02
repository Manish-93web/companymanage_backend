import mongoose from "mongoose";
import { tenantModel } from "../utils/modelRegistry.js";

/**
 * DeviceToken — one row per (user, device) FCM registration.
 *
 * Replaces the single scalar `Employee.device.fcmToken` as the push source of truth so that:
 *   • ALL roles can receive push (Employee / Manager live in the Employee collection;
 *     HR lives in HumanResources; Admin in Admin) — keyed by (userType, userId).
 *   • A user can have MULTIPLE devices — each device is its own row, all get the push.
 *
 * PushDispatcher reads these rows (plus, transitionally, the legacy Employee.device token)
 * and self-heals by deleting rows whose token FCM reports as invalid. The mobile app upserts
 * a row on every login / foreground / onTokenRefresh via POST /api/v1/notifications/refresh-fcm-token.
 *
 * Note: this governs push DELIVERY only. LOGIN device-binding/approval (Employee/Manager)
 * is a separate security control in the auth flow and is unchanged.
 */
const DeviceTokenSchema = new mongoose.Schema({
    // Which collection the owner lives in, + their _id. userType distinguishes an
    // Employee _id from an HR/Admin _id (ObjectIds are unique in practice but this
    // keeps lookups explicit and lets us target a role).
    userType:       { type: String, enum: ["Employee", "HumanResources", "Admin"], required: true, index: true },
    userId:         { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    organizationID: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", default: null, index: true },

    // The FCM registration token — unique across the collection (a token belongs to
    // exactly one install; re-registering the same token just re-points its owner).
    fcmToken:       { type: String, required: true, unique: true },
    platform:       { type: String, enum: ["ios", "android", "web", ""], default: "" },

    // Device identity (for display / dedupe / audit) — mirrors the login device object.
    deviceId:       { type: String, default: "" },
    deviceName:     { type: String, default: "" },
    appVersion:     { type: String, default: "" },

    // Per-device delivery prefs (parity with the old Employee.device fields).
    pushEnabled:     { type: Boolean, default: true },
    quietHoursStart: { type: String, default: "" }, // "HH:mm" 24h IST, empty = disabled
    quietHoursEnd:   { type: String, default: "" },

    lastSeenAt:     { type: Date, default: Date.now },
}, { timestamps: true });

// Fast lookup of all of a user's devices when dispatching.
DeviceTokenSchema.index({ userId: 1, pushEnabled: 1 });

export const DeviceToken = tenantModel("DeviceToken", DeviceTokenSchema);
