import mongoose from "mongoose";
import { tenantModel } from "../utils/modelRegistry.js";

/**
 * WhatsAppLog — one record per WhatsApp message we attempt to send via Pinnacle.
 *
 * Created at send time (status "sent" or "failed"). The Pinnacle delivery webhook
 * later flips status → "delivered" / "read" / "failed" by matching `messageId`.
 *
 * Lets admins see, per org: how many messages went out, which template, to whom,
 * and how many were delivered / read / failed.
 */
const WhatsAppLogSchema = new mongoose.Schema({
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        index: true,
    },
    // Employee recipient (null when recipient is HR or an explicit phone with no employee link)
    employeeID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
        default: null,
    },
    // Who the message went to. Any new recipient kind MUST be added here or the log write
    // fails validation and the message silently disappears from reports.
    recipientType: {
        type: String,
        enum: ["Employee", "HR", "Admin", "Owner", "Manager", "Other"],
        default: "Employee",
    },
    to: { type: String, index: true },          // normalized phone (91XXXXXXXXXX)
    event: { type: String, default: "" },        // logical event key (config/whatsappTemplates.js)
    templateName: { type: String, default: "" },
    bodyParams: { type: [String], default: [] }, // values substituted into the template
    // Rendered, human-readable message text. Provider-INDEPENDENT — survives a BSP switch
    // even though templateName/messageId are provider-specific.
    messageBody: { type: String, default: "" },
    // Which BSP delivered this. Lets reports span multiple providers over time.
    provider: { type: String, default: "pinnacle", index: true },

    status: {
        type: String,
        enum: ["queued", "sent", "delivered", "read", "failed"],
        default: "queued",
        index: true,
    },
    messageId: { type: String, default: "", index: true }, // wamid.* — webhook matches on this
    errorMessage: { type: String, default: "" },

    // Idempotency marker for cron-driven sends (e.g. "waDigest:<orgId>:<shiftId>:2026-07-17").
    // A billable job checks for an existing key before sending, so an overlapping cron tick,
    // a restart mid-run, or a second app instance cannot double-charge the org.
    // Empty for ad-hoc/event-driven sends, which are naturally one-shot.
    dedupKey: { type: String, default: "" },

    // Status lifecycle timestamps (set as webhook callbacks arrive)
    sentAt: { type: Date },
    deliveredAt: { type: Date },
    readAt: { type: Date },
    failedAt: { type: Date },
}, { timestamps: true });

// Common query: a given org's recent messages
WhatsAppLogSchema.index({ organizationID: 1, createdAt: -1 });
// Idempotency lookup. Sparse+partial so only the cron sends that actually set a key are
// indexed — event-driven sends leave dedupKey "" and stay out of it.
WhatsAppLogSchema.index(
    { dedupKey: 1 },
    { partialFilterExpression: { dedupKey: { $gt: "" } } }
);

export const WhatsAppLog = tenantModel("WhatsAppLog", WhatsAppLogSchema);
