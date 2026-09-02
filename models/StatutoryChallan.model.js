import mongoose from 'mongoose';
import { tenantModel } from '../utils/modelRegistry.js';

/**
 * StatutoryChallan — a record of an actual statutory payment made (PF / ESI / PT / LWF), so the
 * Compliance tab can reconcile the amount PAID against the amount the payroll engine COMPUTED as
 * the liability for that stream + period. This is the "liability-vs-challan reconciliation"
 * differentiator (greytHR stops at file generation). Mirrors the TDSChallan pattern.
 */
const StatutoryChallanSchema = new mongoose.Schema({
    organizationID: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    stream:         { type: String, enum: ['PF', 'ESI', 'PT', 'LWF'], required: true },
    month:          { type: Number, min: 1, max: 12, required: true },
    year:           { type: Number, required: true },
    amountPaid:     { type: Number, required: true, default: 0 },
    challanNumber:  { type: String, default: '' },   // TRRN / CIN / GRN / challan serial
    paymentDate:    { type: Date,   default: null },
    bankName:       { type: String, default: '' },
    remarks:        { type: String, default: '' },
    createdBy:      { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', default: null },
}, { timestamps: true });

// One challan record per org+stream+period (upsert on re-entry).
StatutoryChallanSchema.index({ organizationID: 1, stream: 1, year: 1, month: 1 }, { unique: true });

export const StatutoryChallan = tenantModel('StatutoryChallan', StatutoryChallanSchema);
