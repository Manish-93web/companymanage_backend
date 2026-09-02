import mongoose from 'mongoose';
import { tenantModel } from '../utils/modelRegistry.js';

const { Schema } = mongoose;

const SlabSchema = new Schema(
    { upTo: { type: Number, default: null }, rate: { type: Number, required: true }, base: { type: Number, default: 0 } },
    { _id: false }
);
const BandSchema = new Schema(
    { upTo: { type: Number, default: null }, rate: { type: Number, required: true } },
    { _id: false }
);

const TaxConfigSchema = new Schema({
    financialYear:  { type: String, required: true, unique: true }, // "2025-26"
    cessRate:       { type: Number, default: 0.04 },               // 4%
    sec206AARate:   { type: Number, default: 0.20 },               // 20% — §206AA (no PAN)
    standardDeduction: {
        Old: { type: Number, default: 50000 },
        New: { type: Number, default: 75000 },
    },
    rebate87ALimit: {
        Old: { type: Number, default: 500000 },
        New: { type: Number, default: 1200000 },   // FY2025-26 New-regime full rebate up to ₹12L
    },
    slabs: {
        Old: { type: [SlabSchema], default: [] },
        New: { type: [SlabSchema], default: [] },
    },
    surchargeBands: {
        Old: { type: [BandSchema], default: [] },
        New: { type: [BandSchema], default: [] },
    },
    updatedBy: { type: Schema.Types.ObjectId },
}, { timestamps: true });

export const TaxConfig = tenantModel('TaxConfig', TaxConfigSchema);
