import mongoose from "mongoose";
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from "mongoose";

const VisitScheduleSchema = new Schema({
    employeeID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
        required: true
    },
    // How the visit came to exist:
    //   "Scheduled"      → a manager pre-assigned it (clientLocationID + scheduledDate set,
    //                      fulfilled later via check-in/check-out).
    //   "Self-Initiated" → the employee filed an ad-hoc report themselves ("New Report"),
    //                      one-shot: details + selfie submitted together → straight to review.
    source: {
        type: String,
        enum: ["Scheduled", "Self-Initiated", "Imported"],
        default: "Scheduled"
    },
    // Legacy/primary single client for scheduled visits AND the geofence anchor for a
    // self-initiated report (first selected existing zone). Optional now because a
    // self-initiated report may reference only typed client names with no saved zone.
    clientLocationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "ClientLocation",
        default: null
    },
    // Multi-client support for self-initiated reports: a mix of existing zones
    // (clientLocationID set) and free-typed names (name only, clientLocationID null).
    // For scheduled visits this stays empty and clientLocationID above is used.
    clients: [{
        clientLocationID: { type: mongoose.Schema.Types.ObjectId, ref: "ClientLocation", default: null },
        name: { type: String, trim: true, default: "" }
    }],
    scheduledDate: {
        type: Date,
        default: null
    },
    status: {
        type: String,
        enum: ["Scheduled", "Visit-Started", "Completed", "Missed", "Cancelled"],
        default: "Scheduled"
    },
    priority: {
        type: String,
        enum: ["High", "Medium", "Low"],
        default: "Medium"
    },
    visitNotes: {
        type: String,
        default: ""
    },
    // Reference to the attendance log that fulfilled this visit
    attendanceLogID: {
        type: mongoose.Schema.Types.ObjectId,
        default: null
    },
    assignedBy: {
        type: mongoose.Schema.Types.ObjectId, // User ID of manager who assigned
        ref: "Employee",
        default: null
    },
    // ─── Visit Tracker (check-in / check-out at the client site) ──────────────
    // Both subdocs are optional — populated by the mobile app when the
    // employee taps "Start Visit" / "End Visit". Photo + notes are gated by
    // ClientLocation.visitConfig at controller level, not enforced here, so
    // a zone with photoRequired="disabled" simply leaves photoURL empty.
    checkIn: {
        time: { type: Date, default: null },
        lat: { type: Number, default: null },
        lng: { type: Number, default: null },
        distanceFromZone: { type: Number, default: null }, // meters from zone center
        // Human-readable address for lat/lng — reviewers can't read raw coordinates.
        // Sent by the client if its device geocoder resolved one, else reverse-geocoded
        // server-side non-blocking after save (same pattern as Attendance.locationName).
        address: { type: String, default: "" },
        photoURL: { type: String, default: "" },
        notes: { type: String, default: "" },
        // Device that captured this check-in — same field/shape as Attendance.model.js's
        // device/checkOutDevice. Optional passthrough, no validation.
        device: { type: String, default: "" }
    },
    checkOut: {
        time: { type: Date, default: null },
        lat: { type: Number, default: null },
        lng: { type: Number, default: null },
        distanceFromZone: { type: Number, default: null },
        address: { type: String, default: "" },
        photoURL: { type: String, default: "" },
        notes: { type: String, default: "" },
        outcome: { type: String, default: "" },
        device: { type: String, default: "" }
    },
    durationMinutes: { type: Number, default: null }, // checkOut.time - checkIn.time
    autoFlagged: { type: Boolean, default: false },
    autoFlagReason: { type: String, default: "" }, // "Out of zone" | "Too brief" | etc.
    verificationStatus: {
        type: String,
        enum: ["Auto-Verified", "Pending-Manual", "Verified", "Flagged", "Rejected"],
        default: "Pending-Manual"
    },
    verifiedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", default: null },
    verifiedAt: { type: Date, default: null },
    verifierComment: { type: String, default: "" },
    // ─── Approval routing (self-initiated reports) ───────────────────────────
    // Captured from Organization.visitReportConfig at submit time so the routing
    // decision is frozen even if org config changes later.
    //   "Manager"    → route to the employee's reporting manager (assignedApproverID = that manager)
    //   "HR"         → any HR in the org tree (assignedApproverID null, existing HR scope handles it)
    //   "SpecificHR" → a single named approver (assignedApproverID set to that Employee)
    approverMode: {
        type: String,
        enum: ["Manager", "HR", "SpecificHR"],
        default: "Manager"
    },
    assignedApproverID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
        default: null
    }
}, { timestamps: true });

// Ensure unique visit per client per day for an employee? 
// Maybe not unique, they might visit morning and evening. 
// But generally good to index for retrieval.
VisitScheduleSchema.index({ employeeID: 1, scheduledDate: 1 });
VisitScheduleSchema.index({ clientLocationID: 1 });

export const VisitSchedule = tenantModel("VisitSchedule", VisitScheduleSchema);
