import mongoose from "mongoose";
import { tenantModel } from "../utils/modelRegistry.js";

// One document per (org, calendar month) — tracks whether that month's shift roster
// (ShiftSchedule rows) has been announced to employees (Published) and/or frozen against
// further edits (Locked). Absence of a document = Draft (the default, unpublished state).
// See Docs/SHIFT_HOW_IT_WORKS.md §10.
const ShiftRosterPublicationSchema = new mongoose.Schema({
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true,
        index: true
    },
    year: {
        type: Number,
        required: true
    },
    month: {
        type: Number, // 1-12
        required: true,
        min: 1,
        max: 12
    },
    status: {
        type: String,
        enum: ["Published", "Locked"], // "Draft" is the absence of a document, never stored
        required: true
    },
    publishedBy: { type: mongoose.Schema.Types.ObjectId, refPath: "publishedByType" },
    publishedByType: { type: String, enum: ["Admin", "HumanResources", "Manager"] },
    publishedAt: { type: Date },
    lockedBy: { type: mongoose.Schema.Types.ObjectId, refPath: "lockedByType" },
    lockedByType: { type: String, enum: ["Admin", "HumanResources", "Manager"] },
    lockedAt: { type: Date }
}, {
    timestamps: true
});

ShiftRosterPublicationSchema.index({ organizationID: 1, year: 1, month: 1 }, { unique: true });

export const ShiftRosterPublication = tenantModel("ShiftRosterPublication", ShiftRosterPublicationSchema);
