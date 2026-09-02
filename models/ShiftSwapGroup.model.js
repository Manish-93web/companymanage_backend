import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";

const ShiftSwapGroupSchema = new mongoose.Schema(
    {
        organizationID: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Organization',
            required: true,
            index: true,
        },
        shiftAId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Shift',
            required: true,
        },
        shiftBId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Shift',
            required: true,
        },
        effectiveDate: {
            type: Date,
            required: true,
        },
        reason: {
            type: String,
            default: '',
            trim: true,
        },
        status: {
            type: String,
            enum: ['Applied', 'Rejected'],
            default: 'Applied',
        },
        // Snapshot of employees at the time of swap
        employeesFromA: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Employee' }],
        employeesFromB: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Employee' }],

        createdBy: {
            type: mongoose.Schema.Types.ObjectId,
            refPath: 'createdByType',
        },
        createdByType: {
            type: String,
            enum: ['Admin', 'HumanResources', 'Employee'],
        },
        approverRemark: {
            type: String,
            default: '',
        },
    },
    { timestamps: true }
);

ShiftSwapGroupSchema.index({ organizationID: 1, createdAt: -1 });
ShiftSwapGroupSchema.index({ shiftAId: 1, shiftBId: 1, effectiveDate: 1 });

export const ShiftSwapGroup = tenantModel('ShiftSwapGroup', ShiftSwapGroupSchema);
