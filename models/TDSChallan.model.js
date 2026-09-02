import mongoose, { Schema } from 'mongoose';
import { tenantModel } from '../utils/modelRegistry.js';

const TDSChallanSchema = new Schema({
    organization: {
        type: mongoose.Schema.Types.ObjectId,
        ref:  'Organization',
        required: true,
        index: true,
    },
    financialYear: {
        type: String,
        required: true,
        match: /^\d{4}-\d{2}$/,
    },
    quarter: {
        type: String,
        required: true,
        enum: ['Q1', 'Q2', 'Q3', 'Q4'],
    },
    bsrCode: {
        type: String,
        required: true,
        trim: true,
        uppercase: true,
        match: /^\d{7}$/,
        comment: '7-digit BSR code of the bank branch where TDS was deposited',
    },
    challanDate: {
        type: Date,
        required: true,
        comment: 'Date on which TDS was deposited to the bank',
    },
    challanSerialNo: {
        type: String,
        required: true,
        trim: true,
        match: /^\d{1,5}$/,
        comment: '5-digit challan serial number from the bank receipt',
    },
    depositAmount: {
        type: Number,
        required: true,
        min: 0,
        comment: 'Total TDS amount deposited (must match sum of employee TDS for the mapped period)',
    },
    section: {
        type: String,
        default: '192A',
        enum: ['192A', '192B', '193', '194', '194A', '194B', '194BB', '194C', '194D', '194DA', '194E',
               '194EE', '194F', '194G', '194H', '194I', '194J', '194L', '194LA', '194LB', '194LBA',
               '194LC', '194LD', '195', '196A', '196B', '196C', '196D'],
    },
    sectionCode: {
        type: String,
        default: '92A',
        comment: 'NSDL section code — 92A for 192A salary, 92B for 192B pension',
    },
    remarks: {
        type: String,
        default: '',
        trim: true,
    },
    createdBy: {
        type: mongoose.Schema.Types.ObjectId,
        default: null,
    },
}, { timestamps: true });

TDSChallanSchema.index({ organization: 1, financialYear: 1, quarter: 1 });

export const TDSChallan = tenantModel('TDSChallan', TDSChallanSchema);
