import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from "mongoose";

const LeaveSchema = new Schema({
  employee: {
    type: mongoose.Schema.Types.ObjectId,
    required: true,
    ref: "Employee"
  },
  startdate: {
    type: Date,
    required: true
  },
  enddate: {
    type: Date,
    required: true
  },
  title: {
    type: String,
    required: true,
    default: "Leave Application"
  },
  reason: {
    type: String,
    required: true
  },
  leaveType: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "LeaveType",
    required: true
  },
  durationType: {
    type: String,
    enum: ["Half Day", "Single Day", "Multiple Days"],
    default: "Single Day",
    required: true
  },
  halfDaySession: {
    type: String,
    enum: ["First Half", "Second Half"],
    required: false
  },
  isHalfDay: {
    type: Boolean,
    default: false,
    description: "If true, this leave counts as 0.5 day instead of 1 day"
  },
  status: {
    type: String,
    required: true,
    // Pending          → awaiting first-level approval (Manager if multi-level, else HR/Admin)
    // Manager Approved → Manager signed off; awaiting HR confirmation
    // HR Approved      → HR confirmed; awaiting Admin final (only when 3-level is configured)
    // Approved         → fully approved at all required levels
    // Rejected         → rejected at any stage
    enum: ["Pending", "Manager Approved", "HR Approved", "Approved", "Rejected"],
    default: "Pending"
  },
  approvedby: {
    type: mongoose.Schema.Types.ObjectId,
    refPath: "approvedByType"
  },
  approvedByType: {
    type: String,
    enum: ["Admin", "HumanResources", "Employee", "Manager"],
    required: false
  },
  approvedByName: {
    type: String,
    default: ""
  },
  // Multi-level approval history — each entry is one sign-off stage
  approvalHistory: {
    type: [{
      stage: { type: String, enum: ["Manager", "HR", "Admin"] },
      status: { type: String, enum: ["Approved", "Rejected", "Pending"] },
      approvedBy: { type: mongoose.Schema.Types.ObjectId },
      approvedByType: { type: String, enum: ["Admin", "HumanResources", "Manager"] },
      approvedByName: { type: String },
      remark: { type: String, default: "" },
      at: { type: Date, default: Date.now }
    }],
    default: []
  },
  remark: {
    type: String,
    default: ""
  },
  organizationID: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Organization"
  },
  originalLeaveTypeID: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "LeaveType",
    default: null,
    comment: "Set when auto-setoff was applied — the leave type originally requested by the employee"
  },
  workflowInstanceID: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "WorkflowInstance",
    default: null
  },
  // Set when this Leave row was created via the back-dated "Bulk Mark Used"
  // historical-usage importer. Allows one-click rollback of an entire batch.
  importBatchID: {
    type: String,
    default: null,
    index: true
  },
  // Number of days, out of this leave's total day-count, that are Loss-of-Pay —
  // auto-converted because the request exceeded the employee's available balance and the
  // leave type's negativeBalancePolicy allowed it (see utils/leaveProRata negative-balance
  // handling in Leave.controller.js HandleCreateLeave). These trailing days (chronologically
  // last, by getLeaveDayList order) do NOT count toward paid "taken"/balance deduction for
  // this leaveType, and are treated as unpaid by the salary engine exactly like an
  // isPaid:false leave type. 0 = fully paid (today's behavior, unchanged).
  lopDays: {
    type: Number,
    default: 0,
    min: 0
  }
}, { timestamps: true });

// ── Indexes ────────────────────────────────────────────────────────────────────
// Primary query pattern: fetch approved leaves for a set of employees in a date range
LeaveSchema.index({ employee: 1, status: 1 });
// Covers date-range overlap queries (attendance reports, salary calc, leave balance)
LeaveSchema.index({ employee: 1, startdate: 1, enddate: 1 });
// Org-level leave dashboard queries (HR sees all leaves in their org)
LeaveSchema.index({ organizationID: 1, status: 1, startdate: 1 });

export const Leave = tenantModel("Leave", LeaveSchema)