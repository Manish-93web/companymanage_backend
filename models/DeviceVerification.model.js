import mongoose from 'mongoose'
import { Schema } from 'mongoose'
import { tenantModel } from '../utils/modelRegistry.js'

// Self-service device-verification challenge for Admin/HR mobile logins. Unlike
// Employee/Manager's device binding (GenerateRequest, category "Device" — approved by
// another human), Admin has no superior to approve it, and gating a routine HR phone
// swap behind Admin approval is an unneeded operational burden the Employee flow doesn't
// have to justify. An OTP emailed to the account's own address verifies it instead — see
// utils/deviceBinding.js.
const DeviceVerificationSchema = new Schema({
    userType: {
        type: String,
        enum: ['Admin', 'HumanResources'],
        required: true,
    },
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        required: true,
        refPath: 'userType',
    },
    deviceId: { type: String, required: true },
    deviceModel: { type: String },
    deviceName: { type: String },
    osVersion: { type: String },
    otpHash: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    attempts: { type: Number, default: 0 },
}, { timestamps: true })

// One active challenge per (user, device) — a retried login for the same unverified
// device replaces the row instead of piling up duplicates.
DeviceVerificationSchema.index({ userType: 1, userId: 1, deviceId: 1 })

export const DeviceVerification = tenantModel('DeviceVerification', DeviceVerificationSchema)
