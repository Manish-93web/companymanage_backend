import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";
const { Schema } = mongoose;

const AppNotificationSchema = new Schema({
    // Content
    title: { type: String, required: true, trim: true },
    body: { type: String, required: true, trim: true },

    // Classification
    category: {
        type: String,
        enum: ["announcement", "whats_new", "system", "reminder"],
        required: true
    },
    type: {
        type: String,
        enum: [
            "feature", "update", "bugfix", "info",
            "leave", "attendance", "transfer", "salary", "probation",
            "checkin_reminder", "checkout_reminder", "birthday",
            "regularization", "holiday", "deputation", "separation", "notice"
        ],
        default: "info"
    },
    priority: {
        type: String,
        enum: ["low", "normal", "high"],
        default: "normal"
    },

    // Targeting
    targetType: {
        type: String,
        enum: ["all", "role", "org", "specific"],
        default: "all"
    },
    targetRoles: [{ type: String }],
    targetOrgID: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", default: null },
    targetUsers: [{ type: mongoose.Schema.Types.ObjectId }],

    // Metadata
    version: { type: String, default: "" },
    link: { type: String, default: "" },
    relatedModel: { type: String, default: "" },
    relatedId: { type: mongoose.Schema.Types.ObjectId, default: null },

    // Aggregation (Phase 2 — prevents duplicate notifications)
    aggregationKey: { type: String },
    aggregationCount: { type: Number, default: 1 },

    // Cross-org branding — true when the notification concerns a cross-company relationship
    // (e.g. leave request from a matrix-org subordinate, approver in a sibling org). UI uses
    // this flag to render an amber "cross-company" badge / email subject prefix.
    isCrossOrg: { type: Boolean, default: false },
    crossOrgSourceOrgID: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", default: null },

    // Lifecycle
    isActive: { type: Boolean, default: true },
    expiresAt: { type: Date, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, default: null },
    createdByType: { type: String, enum: ["Admin", "HumanResources", "System", ""], default: "" }
}, { timestamps: true });

// Fetch notifications for a user's role/org
AppNotificationSchema.index({ category: 1, isActive: 1, createdAt: -1 });
AppNotificationSchema.index({ targetType: 1, isActive: 1, createdAt: -1 });
AppNotificationSchema.index({ targetOrgID: 1, isActive: 1, createdAt: -1 });
// Aggregation dedup — upsert on same key
AppNotificationSchema.index({ aggregationKey: 1 }, { unique: true, sparse: true });
// Auto-delete expired notifications
AppNotificationSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const AppNotification = tenantModel("AppNotification", AppNotificationSchema);
