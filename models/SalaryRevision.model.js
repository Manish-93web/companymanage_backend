import mongoose from "mongoose"
import { tenantModel } from "../utils/modelRegistry.js";
const { Schema } = mongoose

// Tracks every CTC / salary-structure change for an employee over time.
// One row per hike/revision. Status machine: Pending → Approved → Applied (terminal)
//                                           └→ Rejected (terminal)
// On Approved, the revision is "live" — when SalaryCalculation runs for a month containing
// `effectiveFrom`, it pro-rates: old CTC for days before, new CTC for days on/after.
// After the calc successfully runs for the effective month, status flips to Applied + appliedToMonth/Year stamped.
const SalaryRevisionSchema = new Schema({
    employee: { type: Schema.Types.ObjectId, ref: "Employee", required: true, index: true },
    organizationID: { type: Schema.Types.ObjectId, ref: "Organization", required: true, index: true },

    // Snapshot of the structure BEFORE (for audit + rollback) and the new structure to activate.
    // Each entry matches Salary.salarySets shape — INCLUDING its per-line flags. Those flags
    // change how `value` is read (see Salary.model.js), so a snapshot that drops them is not a
    // snapshot: reverting from it silently re-derives a manually overridden component from its
    // formula, and re-reads a legacy pre-multiplied rupee figure as a percentage.
    oldSalarySets: [{
        set: { type: Schema.Types.ObjectId, ref: "SalarySet" },
        value: { type: Number, default: 0 },
        amount: { type: Number, default: 0 },
        formulaOverride: { type: Boolean, default: false },
        valueIsAmount: { type: Boolean, default: false }
    }],
    newSalarySets: [{
        set: { type: Schema.Types.ObjectId, ref: "SalarySet", required: true },
        value: { type: Number, default: 0 },
        amount: { type: Number, default: 0 },
        formulaOverride: { type: Boolean, default: false },
        valueIsAmount: { type: Boolean, default: false }
    }],
    // Denormalized totals for quick listing (sum of earning amounts)
    oldCTC: { type: Number, default: 0 },
    newCTC: { type: Number, required: true },

    // The Total Salary each structure is priced against. Required whenever any component is
    // `baseType: 'TotalSalary'` — such a component IS a percentage of this number, so a
    // snapshot without it cannot be re-priced. The pre-hike guard in
    // SalaryCalculation.controller.js restores `oldTotalSalary` alongside `oldSalarySets`;
    // without it, last month's structure would be priced against this month's total.
    oldTotalSalary: { type: Number, default: 0 },
    newTotalSalary: { type: Number, default: 0 },

    // Date from which the new structure is active. Mid-month effectiveFrom triggers pro-rata.
    effectiveFrom: { type: Date, required: true },

    reason: { type: String, default: "" },

    // ── Workflow ──────────────────────────────────────────────────────────
    status: {
        type: String,
        enum: ["Pending", "Approved", "Rejected", "Applied"],
        default: "Pending",
        index: true
    },
    requestedBy: { type: Schema.Types.ObjectId, required: true },
    requestedByModel: { type: String, enum: ["Admin", "HumanResources"], default: "HumanResources" },
    requestedAt: { type: Date, default: Date.now },

    approvedBy: { type: Schema.Types.ObjectId, default: null },
    approvedByModel: { type: String, enum: ["Admin", "HumanResources", ""], default: "" },
    approvedAt: { type: Date, default: null },

    rejectedBy: { type: Schema.Types.ObjectId, default: null },
    rejectedAt: { type: Date, default: null },
    rejectionReason: { type: String, default: "" },

    // Stamped when SalaryCalculation first honors this revision (so we don't re-apply on subsequent recalcs)
    appliedAt: { type: Date, default: null },
    appliedToMonth: { type: Number, default: null, min: 1, max: 12 },
    appliedToYear: { type: Number, default: null }
}, { timestamps: true })

// Useful: find the active (Approved) revision covering a given month for pro-rata math
SalaryRevisionSchema.index({ employee: 1, status: 1, effectiveFrom: 1 })

export const SalaryRevision = tenantModel("SalaryRevision", SalaryRevisionSchema)
