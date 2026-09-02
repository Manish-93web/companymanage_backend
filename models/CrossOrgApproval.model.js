import mongoose from "mongoose";
import { tenantModel } from "../utils/modelRegistry.js";
const { Schema } = mongoose;

/**
 * CrossOrgApproval — when an org has requireCrossOrgApproval=true (resolved via ancestor
 * inheritance similar to allowCrossOrgManagers), any cross-org manager assignment creates
 * a Pending record here. A parent-group HR reviews from an inbox and approves/rejects.
 * On approve: the manager link is written to the Employee. On reject: discarded + audit log.
 */
const CrossOrgApprovalSchema = new Schema({
    employee: { type: Schema.Types.ObjectId, ref: "Employee", required: true },
    employeeOrgID: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    manager: { type: Schema.Types.ObjectId, ref: "Employee", required: true },
    managerOrgID: { type: Schema.Types.ObjectId, ref: "Organization", required: true },
    mode: { type: String, enum: ["primary", "matrix"], default: "primary" },
    action: { type: String, enum: ["add", "replace-all"], default: "add" },
    status: { type: String, enum: ["Pending", "Approved", "Rejected", "Expired"], default: "Pending" },
    requestedBy: { type: Schema.Types.ObjectId, required: true },
    requestedByType: { type: String, enum: ["Admin", "HumanResources", "Employee"], required: true },
    requestedByName: { type: String, default: "" },
    reviewedBy: { type: Schema.Types.ObjectId, default: null },
    reviewedByType: { type: String, enum: ["Admin", "HumanResources"], default: null },
    reviewedByName: { type: String, default: "" },
    reviewedAt: { type: Date, default: null },
    remarks: { type: String, default: "" },
    reason: { type: String, default: "" },
    // If an employee-side record already has this manager (e.g. matrix) we record the prior
    // snapshot so rejection can restore; for "add" flow the snapshot is just the pre-state array.
    priorManagerIDs: [{ type: Schema.Types.ObjectId, ref: "Employee" }],
    // Soft-expiry: Pending records older than this date are transitioned to Expired on next list.
    // No TTL index — records are kept for audit. Status is set programmatically.
    expireAt: { type: Date, default: () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000) }
}, { timestamps: true });

CrossOrgApprovalSchema.index({ status: 1, employeeOrgID: 1, createdAt: -1 });
CrossOrgApprovalSchema.index({ employee: 1, status: 1 });

export const CrossOrgApproval = tenantModel("CrossOrgApproval", CrossOrgApprovalSchema);
