import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";
const { Schema } = mongoose;

/**
 * One row per (notice, employee) that has been opened and/or acknowledged.
 *
 * Rows are created LAZILY — opening a notice upserts one with `readAt`, acknowledging
 * sets `acknowledgedAt` on the same row. Nothing is pre-seeded at publish time: a
 * 2,000-employee org-wide notice would otherwise write 2,000 rows to record that nobody
 * has read it yet. The "pending" bucket in the stats is therefore a SUBTRACTION
 * (Notice.recipientCount − rows), not a count of rows.
 *
 * `readAt` ≠ `acknowledgedAt` on purpose: opening a notice is passive, and a compliance
 * notice needs to distinguish "they saw it" from "they confirmed it".
 */
const NoticeAcknowledgmentSchema = new Schema({
    noticeID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Notice",
        required: true
    },
    employeeID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
        required: true
    },
    // Denormalised so the stats endpoint can org-scope without joining back to Notice.
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization"
    },
    readAt: { type: Date, default: null },
    acknowledgedAt: { type: Date, default: null },
}, { timestamps: true });

// One row per person per notice — the upsert in HandleAcknowledgeNotice relies on this.
NoticeAcknowledgmentSchema.index({ noticeID: 1, employeeID: 1 }, { unique: true });
// Stats query: every row for one notice, split by whether acknowledgedAt is set.
NoticeAcknowledgmentSchema.index({ noticeID: 1, acknowledgedAt: 1 });
// "Which notices has this employee already read?" — powers the unread badge.
NoticeAcknowledgmentSchema.index({ employeeID: 1, readAt: 1 });

export const NoticeAcknowledgment = tenantModel("NoticeAcknowledgment", NoticeAcknowledgmentSchema);
