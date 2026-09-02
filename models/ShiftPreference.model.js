import mongoose from "mongoose";
import { tenantModel } from "../utils/modelRegistry.js";

// One document per employee — an upsert-managed "standing preference," not a
// per-period request. HR/Admin read this before assigning/rotating shifts;
// nothing here auto-assigns anything (see Docs/SHIFT_HOW_IT_WORKS.md §9).
const ShiftPreferenceSchema = new mongoose.Schema({
    employeeID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
        required: true,
        unique: true,
        index: true
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true,
        index: true
    },
    // Ranked — first entry is the employee's most-preferred shift.
    preferredShiftIDs: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: "Shift"
    }],
    notes: {
        type: String,
        default: "",
        trim: true,
        maxlength: [300, "Notes cannot exceed 300 characters"]
    }
}, {
    timestamps: true
});

export const ShiftPreference = tenantModel("ShiftPreference", ShiftPreferenceSchema);
