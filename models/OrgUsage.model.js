import mongoose from "mongoose";
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from "mongoose";

/**
 * OrgUsage — monthly metered-quota usage bucket, one doc per (org, period).
 *
 * `period` is "YYYY-MM" (the calendar month). Because each month is its own doc,
 * quotas "reset" naturally on the 1st with NO cron — the quota helper just reads
 * the current-month bucket. `usage` is a Map keyed by channel (whatsapp/email/
 * sms/storage…) so new metered channels need no schema change.
 *
 * Storage is a running gauge (not per-month), so it is NOT stored here — it would
 * live on a separate gauge once a real object store exists. Today only the
 * per-month send counters (whatsapp, email) are written.
 */
const OrgUsageSchema = new Schema({
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true,
        index: true
    },
    period: {
        type: String,           // "YYYY-MM"
        required: true
    },
    usage: {
        type: Map,
        of: Number,
        default: {}
    }
}, { timestamps: true });

// One bucket per org per month
OrgUsageSchema.index({ organizationID: 1, period: 1 }, { unique: true });

export const OrgUsage = tenantModel("OrgUsage", OrgUsageSchema);
