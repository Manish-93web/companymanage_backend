import mongoose from "mongoose";
import { Schema } from "mongoose";
import { tenantModel } from "../utils/modelRegistry.js";

const OrganizationHierarchySchema = new Schema({
    parentOrganizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true
    },
    childOrganizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true
    },
    levelName: {
        type: String, // e.g., "Vertical", "SubVertical"
        default: ""
    },
    depth: {
        type: Number,
        default: 0
    }
}, {
    timestamps: true
});

// Index for efficient querying of children
OrganizationHierarchySchema.index({ parentOrganizationID: 1 });
OrganizationHierarchySchema.index({ childOrganizationID: 1 });

export const OrganizationHierarchy = tenantModel("OrganizationHierarchy", OrganizationHierarchySchema);
