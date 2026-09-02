import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from "mongoose";

// Single source of truth for which request titles belong to the Device Requests module
// (device login/change approval) as opposed to general employee requests. Legacy documents
// created before the `category` field existed only have a matching `requesttitle`, so both
// the write path (tagging category on create) and read path (query fallback) key off this.
export const DEVICE_REQUEST_TITLES = ["Device Approval", "Device Change Request"]

const GenerateRequestSchema = new Schema({
    requesttitle: {
        type: String,
        required: true
    },
    // Backend-enforced split between the Requests module (general) and Device Requests
    // module (device registry) — the two pages query on this instead of the frontend
    // re-deriving it from requesttitle string matching.
    category: {
        type: String,
        enum: ['General', 'Device'],
        default: 'General'
    },
    requestconent: {
        type: String,
        required: true
    },
    employee: {
        type: mongoose.Schema.Types.ObjectId,
        required: true,
        ref: "Employee"
    },
    // Not required — a deputed employee's home-side department/designation are cleared
    // to null (their real desk is the deputation's hostDepartmentID), so a device or
    // general request raised while deputed legitimately has no department to attach to.
    department: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Department"
    },
    approvedby: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: "approvedByType"
    },
    approvedByType: {
        type: String,
        enum: ["HumanResources", "Employee", "Admin"],
        required: false
    },
    approvalDate: {
        type: Date,
        required: false
    },
    status: {
        type: String,
        required: true,
        enum: ['Pending', 'Approved', 'Rejected'],
        default: 'Pending'
    },
    remark: {
        type: String,
        default: ""
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization"
    }
}, { timestamps: true });

export const GenerateRequest = tenantModel("GenerateRequest", GenerateRequestSchema)