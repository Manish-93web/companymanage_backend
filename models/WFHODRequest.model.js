import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";
const { Schema } = mongoose;

const WFHODRequestSchema = new Schema({
    employee: {
        type: mongoose.Schema.Types.ObjectId,
        required: true,
        ref: "Employee"
    },
    date: {
        type: Date,
        required: true
    },
    requestType: {
        type: String,
        enum: ['WFH', 'OD'],
        required: true
    },
    reason: {
        type: String,
        required: true,
        trim: true
    },
    clientLocation: {
        type: String,
        default: "",
        trim: true
    },
    status: {
        type: String,
        required: true,
        enum: ['Pending', 'Approved', 'Rejected'],
        default: 'Pending'
    },
    approvedBy: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: "approvedByType"
    },
    approvedByType: {
        type: String,
        enum: ["Admin", "HumanResources", "Employee"],
        required: false
    },
    approvedByName: {
        type: String,
        default: ""
    },
    approvedAt: {
        type: Date,
        default: null
    },
    remark: {
        type: String,
        default: ""
    },
    // Links all days created together from a date-range submission
    groupId: {
        type: String,
        default: null,
        index: true
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        required: true,
        ref: "Organization"
    }
}, { timestamps: true });

// One active (non-rejected) request per employee per date
WFHODRequestSchema.index(
    { employee: 1, date: 1 },
    { unique: true, partialFilterExpression: { status: { $in: ["Pending", "Approved"] } } }
);
// Org-level date range queries (used by WFH/OD Summary report)
WFHODRequestSchema.index({ organizationID: 1, date: 1, status: 1 });

export const WFHODRequest = tenantModel("WFHODRequest", WFHODRequestSchema);
