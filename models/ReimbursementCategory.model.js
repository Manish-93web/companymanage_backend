import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose'

// Dynamic list of expense categories an employee can claim reimbursements for.
// Replaces the hardcoded enum that was on Reimbursement.category.
// System defaults (organizationID=null, isSystemDefault=true) are visible to ALL orgs.
// Org-scoped categories are visible only to that org.
const ReimbursementCategorySchema = new Schema({
    name: { type: String, required: true, trim: true },
    description: { type: String, default: '' },
    // Optional hex color for the category badge (e.g. "#2563eb")
    color: { type: String, default: '' },
    // Optional lucide icon name (e.g. "Plane", "HeartPulse") — frontend can render it
    icon: { type: String, default: '' },
    // If true, reimbursements of this category are added to taxable gross (TDS applies).
    // Default false — most expense reimbursements are tax-exempt business expenses.
    isTaxable: { type: Boolean, default: false },
    // If false, this category is paid outside payroll (e.g. owner pays separately).
    // Phase 5 of SalaryCalc skips these entirely; they never appear in the payslip.
    includeInSalaryCalc: { type: Boolean, default: true },
    // Only meaningful on a mileage/travel category — when set, the monthly auto-travel-claim
    // job (services/notificationScheduler.js runTravelClaimAutoGenJob) multiplies an employee's
    // GPS-tracked distance for the month by this rate to draft a Reimbursement claim.
    ratePerKm: { type: Number, default: null, min: 0 },
    isActive: { type: Boolean, default: true },
    isSystemDefault: { type: Boolean, default: false },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        default: null
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, default: null },
    createdByModel: {
        type: String,
        enum: ['Admin', 'HumanResources', ''],
        default: ''
    }
}, { timestamps: true })

// Unique name per org (null orgID for system defaults — index allows one of that too)
ReimbursementCategorySchema.index({ organizationID: 1, name: 1 }, { unique: true })

export const ReimbursementCategory = tenantModel('ReimbursementCategory', ReimbursementCategorySchema)
