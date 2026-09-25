import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from "mongoose";
import {
    NOTICE_AUDIENCES, NOTICE_CATEGORIES, NOTICE_PRIORITIES, NOTICE_STATUSES
} from "../config/enums.js";

const NoticeSchema = new Schema({
    title: {
        type: String,
        required: true
    },
    content: {
        type: String,
        required: true
    },
    audience: {
        type: String,
        required: true,
        enum: NOTICE_AUDIENCES
    },

    // Multi-target arrays (preferred). Legacy singular fields kept for back-compat reads.
    departments: [{ type: mongoose.Schema.Types.ObjectId, ref: "Department" }],
    // Designation targeting — the client's "Same for Designation" ask. Deliberately has NO
    // legacy singular mirror: `department`/`employee` below only exist because rows predating
    // the arrays carry them, and a field added today has no such history to honour.
    designations: [{ type: mongoose.Schema.Types.ObjectId, ref: "Designation" }],
    employees:   [{ type: mongoose.Schema.Types.ObjectId, ref: "Employee" }],
    teams:       [{ type: mongoose.Schema.Types.ObjectId, ref: "Team" }],

    department: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Department"
    },
    employee: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee"
    },
    createdby: {
        type: mongoose.Schema.Types.ObjectId,
        required: true,
        refPath: 'creatorModel'
    },
    creatorModel: {
        type: String,
        required: true,
        default: 'HumanResources',
        enum: ['HumanResources', 'Admin', 'Employee']
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization"
    },

    // ── Parity fields (Keka / greytHR / Zoho People / Darwinbox) ─────────────

    category: { type: String, enum: NOTICE_CATEGORIES, default: 'General' },
    priority: { type: String, enum: NOTICE_PRIORITIES, default: 'Normal' },

    // Sorts to the top of every list and board, regardless of date.
    isPinned: { type: Boolean, default: false },

    /**
     * Lifecycle. Defaults to Published because that is what "Create Notice" meant
     * before this phase — every existing row is a published notice, and an unset
     * field on those rows must keep reading that way.
     */
    status: { type: String, enum: NOTICE_STATUSES, default: 'Published', index: true },

    // When the notice becomes visible. Null/past = immediately. A future value with
    // status 'Scheduled' is what the notice cron looks for.
    publishAt: { type: Date, default: null },

    /**
     * When delivery ACTUALLY ran. This — not `status` — is the idempotency guard:
     * a status field can be flipped back and forth by an edit, but a notice that has
     * already pushed to 400 phones must never push again. publishNotice() refuses to
     * run a second time on a notice that has this set.
     */
    publishedAt: { type: Date, default: null },

    // Past this moment the notice drops out of employee-facing lists. HR still sees it.
    expiresAt: { type: Date, default: null },

    // Employee must explicitly acknowledge — drives the read/acked/pending stats.
    requireAcknowledgment: { type: Boolean, default: false },

    attachments: [{
        fileName: { type: String, default: "" },
        // Blob ref or path — rendered through utils/mediaUrl.js like every other upload.
        fileUrl: { type: String, default: "" },
        fileType: { type: String, default: "" },
        fileSize: { type: Number, default: 0 },
        _id: false,
    }],

    /**
     * Delivery channels. `inApp` is stored but never offered as OFF in the UI — it is the
     * notification record itself, so disabling it would mean "publish to nobody".
     * `whatsapp` is additionally gated at send time on Organization.whatsappEnabled and the
     * per-event NotificationConfig toggle, so ticking it here is a REQUEST to use the paid
     * channel, never a guarantee that it was used.
     */
    channels: {
        inApp:    { type: Boolean, default: true },
        push:     { type: Boolean, default: true },
        whatsapp: { type: Boolean, default: false },
    },

    // How many employees the fan-out actually resolved, stamped at publish time. Lets the
    // acknowledgment stats show a denominator without re-resolving the audience later —
    // which would drift as people join, leave or change department.
    recipientCount: { type: Number, default: 0 },
},
    {
        timestamps: true
    });

// List queries are always org-scoped and sorted newest-first, pinned on top.
NoticeSchema.index({ organizationID: 1, status: 1, isPinned: -1, createdAt: -1 })
// The cron's two sweeps: Scheduled rows due to publish, and Published rows due to expire.
NoticeSchema.index({ status: 1, publishAt: 1 })
NoticeSchema.index({ status: 1, expiresAt: 1 })

export const Notice = tenantModel("Notice", NoticeSchema)
