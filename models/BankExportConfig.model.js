import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";

// One doc per org — the employer's OWN debit-side bank details used to fill in the
// columns bank bulk-upload files expect from the paying entity (not the employee).
// No parent-org inheritance (unlike StatutoryConfig): a debit account belongs to one
// specific legal entity's bank account, not something a child org should silently
// inherit from a Group parent that may bank elsewhere entirely.
const BankExportConfigSchema = new mongoose.Schema({
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true,
        unique: true
    },
    debitAccountNumber:     { type: String, default: "", trim: true },
    debitAccountHolderName: { type: String, default: "", trim: true },
    corporateId:            { type: String, default: "", trim: true }, // bank-assigned corporate/customer ID
}, { timestamps: true });

export const BankExportConfig = tenantModel('BankExportConfig', BankExportConfigSchema);
