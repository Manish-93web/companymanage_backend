import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from "mongoose";

const TaxDeclarationItemSchema = new Schema({
    section: {
        type: String,
        enum: ['80C', '80D', '80CCD1B', '24b', 'HRA', '80G', '80E', '80TTA', '80EEA'],
        required: true
    },
    subCategory: {
        type: String,
        required: true
    },
    declaredAmount: { type: Number, required: true, min: 0 },
    approvedAmount: { type: Number, default: 0, min: 0 },
    // HRA-specific fields (only populated when section === 'HRA')
    hraMonthlyRent: { type: Number, default: 0 },       // monthly rent paid by employee
    hraIsMetroCity: { type: Boolean, default: false },   // metro = 50% of basic; non-metro = 40%
    hraComputedExemption: { type: Number, default: 0 }, // system-computed max exemption (read-only; HR uses for reference)
    proofSubmitted: { type: Boolean, default: false },
    proofUrls: [{ type: String }],
    proofStatus: {
        type: String,
        enum: ['Not Submitted', 'Submitted', 'Verified', 'Rejected'],
        default: 'Not Submitted'
    },
    proofRejectionReason: { type: String, default: '' }
}, { _id: true });

const TaxDeclarationSchema = new Schema({
    employee: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
        required: true
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: true
    },
    financialYear: {
        type: String,
        required: true
    },
    taxRegime: {
        type: String,
        enum: ['Old', 'New'],
        required: true
    },
    declarations: [TaxDeclarationItemSchema],
    totalDeclared: { type: Number, default: 0 },
    totalApproved: { type: Number, default: 0 },
    status: {
        type: String,
        enum: ['Draft', 'Submitted', 'Approved', 'Partially Approved', 'Rejected', 'Proof Pending', 'Proof Verified'],
        default: 'Draft'
    },
    submittedAt: { type: Date, default: null },
    // Set only when someone other than the employee filled this in (HR/Owner entering
    // on the employee's behalf) — null for a normal employee self-service declaration.
    enteredBy: { type: mongoose.Schema.Types.ObjectId, default: null },
    enteredByName: { type: String, default: '' },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
    reviewedByName: { type: String, default: '' },
    reviewedAt: { type: Date, default: null },
    reviewRemarks: { type: String, default: '' },
    caps: {
        type: Map,
        of: Number,
        default: { '80C': 150000, '80D': 100000, '80CCD1B': 50000, '24b': 200000 }
    },

    // ── Previous Employer Income (Form 12B) ───────────────────────────────────
    // Employees who joined mid-year must declare income earned + TDS cut by the
    // previous employer so it can be included in the annual projection (GreytHR
    // and Keka both mandate this for correct year-end TDS). HR verifies against
    // the Form 16 uploaded by the employee.
    previousEmployer: {
        enabled:      { type: Boolean, default: false },
        employerName: { type: String, default: '' },
        grossSalary:  { type: Number, default: 0 },   // Gross earned at prev employer this FY
        tdsDeducted:  { type: Number, default: 0 },   // TDS already cut by prev employer
        monthsWorked: { type: Number, default: 0, min: 0, max: 12 },
        form16Url:    { type: String, default: '' },  // Uploaded Form 16 Part B from prev employer
        verifiedByHR: { type: Boolean, default: false }
    }
}, { timestamps: true });

TaxDeclarationSchema.index({ employee: 1, financialYear: 1 }, { unique: true });
TaxDeclarationSchema.index({ organizationID: 1, financialYear: 1, status: 1 });

export const TaxDeclaration = tenantModel("TaxDeclaration", TaxDeclarationSchema);
