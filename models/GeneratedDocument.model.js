import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose';

// Record of every document generation event — one row per generated output.
const GeneratedDocumentSchema = new Schema({
    templateID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Template',
        required: true,
    },
    templateVersionNumber: {
        type: Number,
        required: true,
    },
    // Which tenant/org this generation belongs to. Required for org-scoped history
    // queries — without it a letter/document history listing cannot be safely filtered.
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        default: null,
        index: true,
    },
    generatedFor: {
        // NOTE: NOT required. A document may be generated for a Candidate who is not
        // yet an Employee (e.g. an offer letter issued from the recruitment pipeline).
        // At least one of employeeID / candidateID must be present. `required` cannot
        // express "either", so this is a PATH VALIDATOR rather than a pre('validate')
        // hook — a hook is skipped by validateSync() and by every query-level write,
        // so the rule would silently not hold for those callers.
        employeeID: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Employee',
            default: null,
            validate: {
                validator: function () {
                    // `this` is the document during document validation. On query-level
                    // validation it is the Query — nothing to cross-check, so allow.
                    if (!this || typeof this.get !== 'function') return true;
                    return !!(this.get('generatedFor.employeeID')
                        || this.get('generatedFor.candidateID')
                        || this.get('generatedFor.jobApplicationID'));
                },
                message: 'GeneratedDocument requires generatedFor.employeeID, generatedFor.candidateID or generatedFor.jobApplicationID',
            },
        },
        candidateID: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Candidate',
            default: null,
        },
        // ⚠️ A JobApplication does NOT always have a linked Candidate record — an
        // application captured directly (careers portal, bulk import, manual entry) can
        // carry the candidate's name and email on itself with `candidate: null`. Without
        // this field such an application had NO identifying id here at all, so the render
        // log refused to save and the whole issuance failed at the canonical render.
        //
        // Only the `offer` letter escaped, and only by accident: it requires approval, and
        // the pending branch renders via previewDocument, which writes no log row. Every
        // other candidate-subject letter (internship offer, and any a tenant creates)
        // failed outright. Found by rendering all 32 letters, not by static checks.
        jobApplicationID: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'JobApplication',
            default: null,
        },
        // Which module triggered or requested this generation
        module: {
            type: String,
            enum: ['payroll', 'hiring', 'lifecycle', 'manual'],
            default: 'manual',
        },
        // The ID of the triggering document (e.g. SalaryCalculation _id, Resignation _id)
        referenceID: {
            type: String,
            default: null,
        },
    },
    outputFormat: {
        type: String,
        enum: ['pdf', 'email', 'html'],
        default: 'pdf',
    },
    // The fully rendered HTML (Handlebars already resolved, ready for PDF/email)
    resolvedContent: {
        type: String,
        default: '',
    },
    // Path to the stored file (local or cloud URL) — null if not persisted
    filePath: {
        type: String,
        default: null,
    },
    generatedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'HumanResources',
        default: null,
    },
    status: {
        type: String,
        enum: ['pending', 'generated', 'failed', 'sent'],
        default: 'generated',
    },
    errorMessage: {
        type: String,
        default: null,
    },
}, { timestamps: true });

GeneratedDocumentSchema.index({ 'generatedFor.employeeID': 1, createdAt: -1 });
GeneratedDocumentSchema.index({ 'generatedFor.candidateID': 1, createdAt: -1 });
GeneratedDocumentSchema.index({ organizationID: 1, createdAt: -1 });
GeneratedDocumentSchema.index({ templateID: 1, createdAt: -1 });

export const GeneratedDocument = tenantModel('GeneratedDocument', GeneratedDocumentSchema);
