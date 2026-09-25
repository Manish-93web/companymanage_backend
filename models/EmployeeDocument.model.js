import mongoose from 'mongoose';
import { tenantModel } from '../utils/modelRegistry.js';

/**
 * EmployeeDocument — an employee's KYC / statutory / education / experience document.
 *
 * The file itself is stored through the unified secure-upload stack (utils/fileStore.js —
 * Azure Blob in prod, disk fallback in dev), under category "employee-docs" namespaced per
 * employee. `fileUrl` holds the stored REFERENCE ("azure:<key>" or "/uploads/employee-docs/…"),
 * which is served ONLY through the authenticated GET /api/v1/secure-file route (never public).
 *
 * Powers the Employee Master Report's per-employee Documents panel: upload → verify → expiry
 * alerts. HR/Admin manage any employee in their org tree; an employee may upload/view their OWN
 * documents (verification stays with HR).
 */

// The document types an HR system tracks (KYC, statutory, education, experience, misc).
export const EMPLOYEE_DOCUMENT_TYPES = [
    'Aadhaar', 'PAN', 'Passport', 'DrivingLicense', 'VoterID',
    'BankProof', 'PhotoID', 'EducationalCertificate', 'ExperienceLetter',
    'RelievingLetter', 'PayslipPrev', 'OfferLetter', 'Form16Prev',
    'MedicalCertificate', 'AddressProof', 'Other',
    // System-issued letters (Docs/LETTER_TEMPLATE_ENGINE_PLAN.md). An issued letter is
    // filed into the employee's vault under one of these, so HR sees company-issued
    // documents alongside the ones the employee uploaded. LetterType.policy.vaultDocType
    // points at one of these values — keep the two in sync when adding a letter type.
    'AppointmentLetter', 'JoiningLetter', 'ConfirmationLetter', 'IncrementLetter',
    'PromotionLetter', 'TransferLetter', 'WarningLetter', 'TerminationLetter',
    'SalaryCertificate', 'NOC', 'BonafideCertificate',
    // Second wave — the letters a larger/MNC employer issues beyond the core lifecycle.
    'InternshipLetter', 'ContractLetter', 'ProbationExtensionLetter', 'DeputationLetter', 'RepatriationLetter',
    'PIPLetter', 'AppreciationLetter', 'BonusLetter', 'ESOPGrantLetter',
    'SuspensionLetter', 'ResignationAcceptance', 'FFSStatement',
    'VisaSupportLetter', 'WFHAuthorization', 'MaternityLeaveLetter', 'RetirementLetter',
    // Third wave — W5 market-parity additions (Docs/LETTERS_AUTOMATION_AND_TEMPLATES_PLAN.md §5 Phase 6.5).
    'LetterOfIntent', 'SalaryAdvanceLetter', 'PaternityLeaveLetter', 'ChargeSheetLetter', 'RetrenchmentLetter',
];

// Types for which an expiry date is meaningful (drives the "expiring soon" alerts).
export const EXPIRABLE_DOCUMENT_TYPES = new Set(['Passport', 'DrivingLicense', 'VoterID', 'MedicalCertificate']);

const EmployeeDocumentSchema = new mongoose.Schema({
    employee:       { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true, index: true },
    organizationID: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },

    docType:        { type: String, enum: EMPLOYEE_DOCUMENT_TYPES, required: true },
    title:          { type: String, default: '' },   // free-text label, e.g. "B.Tech Degree — 2019"

    // Stored file reference (see utils/fileStore.js) + metadata for display/download.
    fileUrl:        { type: String, required: true },
    fileName:       { type: String, default: '' },
    contentType:    { type: String, default: '' },

    number:         { type: String, default: '' },   // e.g. Aadhaar / PAN / Passport number
    issueDate:      { type: Date,   default: null },
    expiryDate:     { type: Date,   default: null },

    verified:       { type: Boolean, default: false },
    // NOTE: the actor may be an Employee, an HR (separate HumanResources collection) or a
    // control-plane Admin — so these are NOT ref'd to Employee. We snapshot a display name +
    // role instead of populating (mirrors how Log records performedBy).
    verifiedBy:     { type: mongoose.Schema.Types.ObjectId, default: null },
    verifiedByName: { type: String, default: '' },
    verifiedByRole: { type: String, default: '' },
    verifiedAt:     { type: Date, default: null },

    uploadedBy:     { type: mongoose.Schema.Types.ObjectId, default: null },
    uploadedByName: { type: String, default: '' },
    uploadedByRole: { type: String, default: '' },   // 'Employee' | 'HR' | 'Admin' — who filed it
    uploadedAt:     { type: Date, default: Date.now },

    notes:          { type: String, default: '' },
}, { timestamps: true });

EmployeeDocumentSchema.index({ employee: 1, docType: 1 });
EmployeeDocumentSchema.index({ organizationID: 1, verified: 1 });
EmployeeDocumentSchema.index({ organizationID: 1, expiryDate: 1 });

export const EmployeeDocument = tenantModel('EmployeeDocument', EmployeeDocumentSchema);
