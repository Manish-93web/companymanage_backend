import mongoose from "mongoose";
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from "mongoose";

const LocationTrackingSchema = new Schema({
    employeeID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
        required: true
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true
    },
    lat: { type: Number, required: true },
    lng: { type: Number, required: true },
    accuracy: { type: Number, default: null }, // meters
    speed: { type: Number, default: null },    // m/s
    heading: { type: Number, default: null },  // degrees 0-360 (0=N, 90=E)
    source: {
        type: String,
        enum: ["socket", "rest"],
        default: "rest",
        // 'socket' = pushed over WebSocket (live); 'rest' = POST /ping (legacy/offline flush)
    },
    // Which client location this ping is associated with (if determinable)
    clientLocationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "ClientLocation",
        default: null
    },
    // Date only (for session grouping / daily route queries)
    sessionDate: { type: Date, required: true },
    timestamp: { type: Date, default: Date.now }
}, { timestamps: false });

LocationTrackingSchema.index({ employeeID: 1, sessionDate: 1 });
LocationTrackingSchema.index({ organizationID: 1, sessionDate: 1 });
// TTL: auto-delete pings older than 90 days
LocationTrackingSchema.index({ timestamp: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 90 });

export const LocationTracking = tenantModel("LocationTracking", LocationTrackingSchema);
