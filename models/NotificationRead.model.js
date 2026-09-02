import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";
const { Schema } = mongoose;

const NotificationReadSchema = new Schema({
    notification: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "AppNotification",
        required: true
    },
    user: {
        type: mongoose.Schema.Types.ObjectId,
        required: true
    },
    userType: {
        type: String,
        enum: ["Admin", "HumanResources", "Employee"],
        required: true
    },
    readAt: {
        type: Date,
        default: Date.now
    }
}, { timestamps: false });

// Prevent duplicate reads
NotificationReadSchema.index({ notification: 1, user: 1, userType: 1 }, { unique: true });
// Fast unread lookup per user
NotificationReadSchema.index({ user: 1, userType: 1 });

export const NotificationRead = tenantModel("NotificationRead", NotificationReadSchema);
