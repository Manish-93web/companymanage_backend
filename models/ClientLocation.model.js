import mongoose from "mongoose";
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from "mongoose";

const ClientLocationSchema = new Schema({
    name: {
        type: String,
        required: true,
        trim: true
    },
    address: {
        type: String,
        required: true
    },
    location: {
        lat: { type: String, required: true },
        lng: { type: String, required: true }
    },
    radiusMeters: {
        type: Number,
        default: 200, // Default geofence radius
        min: 10
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true
    },
    contactPerson: {
        type: String,
        default: ""
    },
    contactNumber: {
        type: String,
        default: ""
    },
    isActive: {
        type: Boolean,
        default: true
    },
    // Radius override per designation — highest priority (Designation → Department → Base)
    radiusOverrideByDesignation: [{
        designationID: { type: mongoose.Schema.Types.ObjectId, ref: 'Designation', required: true },
        radiusMeters: { type: Number, required: true, min: 10 }
    }],
    // Radius override per department — applies when no designation override matches
    radiusOverrideByDepartment: [{
        departmentID: { type: mongoose.Schema.Types.ObjectId, ref: 'Department', required: true },
        radiusMeters: { type: Number, required: true, min: 10 }
    }],
    // Per-zone visit tracker config. Each field is tri-state so admins can
    // disable a prompt entirely for clients that don't want photos/notes,
    // make it optional, or enforce it. Existing zones default to "optional"
    // which mirrors current UX (capture when given, never block).
    visitConfig: {
        photoRequired:   { type: String, enum: ["disabled", "optional", "mandatory"], default: "optional" },
        notesRequired:   { type: String, enum: ["disabled", "optional", "mandatory"], default: "optional" },
        outcomeRequired: { type: String, enum: ["disabled", "optional", "mandatory"], default: "optional" },
        // Visits shorter than this duration are auto-flagged for manager review.
        // 0 = no minimum.
        minDurationMinutes: { type: Number, default: 0, min: 0 },
        // Org-customizable outcome dropdown values (no hardcoded enum).
        outcomeOptions: [{ type: String, trim: true }]
    }
}, { timestamps: true });

// Index for geospatial queries if we convert lat/lng to GeoJSON later, 
// for now simple index on orgID is enough
ClientLocationSchema.index({ organizationID: 1 });

export const ClientLocation = tenantModel("ClientLocation", ClientLocationSchema);
