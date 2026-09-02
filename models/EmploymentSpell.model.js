import mongoose from "mongoose";
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from "mongoose";

// One record PER REJOIN EVENT — not a general spell history. Rejoining an employee in this
// codebase creates a brand-new Employee document (chained backward via
// previousSpellEmployeeID), rather than reopening the old one, so "the spell" this model
// tracks is the POLICY DECISION HR made about that one rejoin, plus a frozen snapshot of the
// prior spell's dates. The raw chain-walk (for display) stays on
// Employee.previousSpellEmployeeID / GET /employee/:id/employment-history — this model adds
// what that pointer alone can't carry: the rejoinPolicy toggles and their computed effect.
//
// Snapshotted (not live-recomputed) on purpose — the prior Employee doc could be edited
// later; freezing priorSpellStartDate/EndDate/priorTenureDays at rejoin time keeps this an
// audit record, matching how LeaveAdjustment/manualLopReason already freeze provenance
// elsewhere in this codebase.
const EmploymentSpellSchema = new Schema({
    employeeID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
        required: true,
        unique: true // one rejoin decision per (new) employee document
    },
    previousSpellEmployeeID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
        required: true
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true
    },
    priorSpellStartDate: { type: Date, default: null },
    priorSpellEndDate: { type: Date, default: null },
    // = priorSpellEndDate - priorSpellStartDate in days, computed once at rejoin time.
    priorTenureDays: { type: Number, default: 0, min: 0 },
    exitReason: { type: String, default: null },
    // Denormalized copy of the new doc's joiningDate, for querying "rejoins this quarter"
    // without joining back to Employee.
    rejoinDate: { type: Date, required: true },
    rejoinPolicy: {
        restoreTenure: { type: Boolean, default: false },
        restoreBalances: { type: Boolean, default: false },
        // Matches today's zero-code default: a fresh Employee doc's own joiningDate already
        // restarts every eligibility clock with no extra logic needed.
        resetEligibility: { type: Boolean, default: true }
    },
    // Audit trail of what HandleCreateEmployeeForAdmin actually copied, only populated when
    // rejoinPolicy.restoreBalances is true.
    balancesRestoredSnapshot: {
        type: [{
            leaveTypeName: { type: String, required: true },
            days: { type: Number, required: true, min: 0 }
        }],
        default: []
    },
    notes: { type: String, default: "" },
    createdBy: { type: mongoose.Schema.Types.ObjectId, default: null },
    createdByType: { type: String, enum: ["Admin", "HumanResources"], default: null }
}, { timestamps: true });

EmploymentSpellSchema.index({ organizationID: 1, rejoinDate: -1 });
EmploymentSpellSchema.index({ previousSpellEmployeeID: 1 });

export const EmploymentSpell = tenantModel("EmploymentSpell", EmploymentSpellSchema);
