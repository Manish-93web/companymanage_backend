import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from "mongoose";


const AttendanceSchema = new Schema({
    employee: {
        type: mongoose.Schema.Types.ObjectId,
        required: true,
        ref: "Employee"
    },
    date: {
        type: Date,
        required: true
    },
    logs: [
        {
            checkIn: {
                type: Date,
                required: true
            },
            checkOut: {
                type: Date,
                default: null
            },
            checkOutLocation: {
                type: String,
                default: null
            },
            checkOutLocationName: {
                type: String,
                default: null
            },
            checkOutDevice: {
                type: String,
                default: null
            },
            location: {
                type: String,
                default: null
            },
            locationName: {
                type: String,
                default: null
            },
            checkInDistance: {
                type: Number,
                default: null
            },
            checkInStatus: {
                type: String,
                enum: ['On-site', 'Remote', 'Unknown'],
                default: 'Unknown'
            },
            checkOutDistance: {
                type: Number,
                default: null
            },
            checkOutStatus: {
                type: String,
                enum: ['On-site', 'Remote', 'Unknown'],
                default: 'Unknown'
            },
            device: {
                type: String,
                default: null
            },
            markedBy: {
                type: String,
                default: null
            },
            isManual: {
                type: Boolean,
                default: false
            },
            // Distinguishes a geofence-triggered auto check-in/out from a manual one, additive
            // to `isManual` (which stays true/false for "did HR/Admin/Manager mark this on the
            // employee's behalf" — unrelated concern). Defaults preserve existing rows as Manual.
            checkInSource: {
                type: String,
                enum: ['Manual', 'GeoAuto', 'Biometric'],
                default: 'Manual'
            },
            checkOutSource: {
                type: String,
                enum: ['Manual', 'GeoAuto', 'Biometric'],
                default: 'Manual'
            },
            clientLocationID: {
                type: mongoose.Schema.Types.ObjectId,
                ref: "ClientLocation",
                default: null
            },
            visitPhoto: {
                type: String, // URL/Path to photo, captured at check-in
                default: null
            },
            checkOutPhoto: {
                type: String, // URL/Path to photo, captured at check-out
                default: null
            },
            verificationStatus: {
                type: String,
                enum: ['Auto-Verified', 'Pending-Manual', 'Flagged', 'Rejected', 'None'],
                default: 'None'
            },
            // Where the punch/check-in physically happened when it differs from the employee's
            // home org — set for cross-org group-company biometric punches (traveling staff who
            // punch at a sibling company's device). The doc-level `organizationID` still stays the
            // employee's home org; this records the punch SITE for group reporting. Null otherwise.
            sourceOrganizationID: {
                type: mongoose.Schema.Types.ObjectId,
                ref: "Organization",
                default: null
            }
        }
    ],
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization"
    },
    remarks: {
        type: String,
        default: ""
    },
    approvalDetails: {
        status: { type: String, enum: ['Pending', 'Approved', 'Rejected'], default: 'Approved' },
        approvedBy: { type: mongoose.Schema.Types.ObjectId, refPath: 'approvalDetails.approvedByType' },
        approvedByType: { type: String, enum: ['Admin', 'HumanResources', 'Employee', 'Manager'] },
        approvedByName: { type: String },
        approvedAt: { type: Date },
        remark: { type: String }
    },
    // Manual status override by Manager/HR/Admin — takes precedence over computed status
    overrideStatus: {
        type: String,
        enum: ['Present', 'Absent', 'Half Day', 'Leave-Adjust', 'WFH', 'OD', 'CO', 'CW', null],
        default: null
    },
    overrideDetails: {
        reason: { type: String, default: null },
        markedBy: { type: String, default: null },        // role: "Manager", "HR-HR", "Admin", etc.
        markedByID: { type: mongoose.Schema.Types.ObjectId, default: null },
        markedAt: { type: Date, default: null },
        linkedLeaveID: { type: mongoose.Schema.Types.ObjectId, ref: 'Leave', default: null },
        linkedWFHODRequestID: { type: mongoose.Schema.Types.ObjectId, ref: 'WFHODRequest', default: null },
        linkedCompOffRequestID: { type: mongoose.Schema.Types.ObjectId, ref: 'CompOffRequest', default: null },
        // True when linkedCompOffRequestID was CREATED by this override itself (no employee
        // ever submitted it) — on Clear, this gets deleted rather than reopened as Pending.
        compOffRequestAutoCreated: { type: Boolean, default: false },
        // Direct employee.compOffBalance delta applied by this override (e.g. -1 for a
        // "Comp-Off Leave" override with no backing request/leave record) — reversed on Clear.
        compOffAdjustment: { type: Number, default: null },
        halfDayPart: { type: String, enum: ['First Half', 'Second Half', null], default: null }
    }
}, { timestamps: true });

// Compound index to ensure one document per employee per day
AttendanceSchema.index({ employee: 1, date: 1 }, { unique: true });
// Index for Admin Reports (Date Range + Org)
AttendanceSchema.index({ organizationID: 1, date: 1 });
// Sparse index for visit report queries (only indexes docs where field exists)
AttendanceSchema.index({ 'logs.clientLocationID': 1 }, { sparse: true });
// PARTIAL index for the Approval Inbox's attendance queue (UnifiedApprovals.controller.js's
// 'AttendanceApproval' module) and the Attendance Approvals page. The field defaults to
// 'Approved' on every document, so a plain index would cover the whole collection; restricting
// it to 'Pending' keeps it tiny — only orgs running WorkingHours.attendanceApprovalEnabled
// ever produce those rows — while still serving the only query that reads it.
AttendanceSchema.index(
    { 'approvalDetails.status': 1 },
    { partialFilterExpression: { 'approvalDetails.status': 'Pending' } }
);

export const Attendance = tenantModel("Attendance", AttendanceSchema)