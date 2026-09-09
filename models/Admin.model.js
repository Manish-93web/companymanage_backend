import mongoose from 'mongoose'
import { Schema } from "mongoose";

const AdminSchema = new Schema({
    firstname: {
        type: String,
        required: true
    },
    lastname: {
        type: String,
        required: true
    },
    email: {
        type: String,
        required: true,
        unique: true,
        validate: {
            validator: function (value) {
                return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
            },
            message: 'Invalid email address format',
        }
    },
    password: {
        type: String,
        required: true,
    },
    contactnumber: {
        type: String,
        required: true,
    },
    role: {
        type: String,
        enum: ["Admin"],
        required: true,
        default: "Admin"
    },
    lastlogin: {
        type: Date,
        default: new Date()
    },
    isverified: {
        type: Boolean,
        default: true  // Admin doesn't need email verification
    },
    // Mobile device this account is bound to. Set only after a successful OTP challenge
    // (utils/deviceBinding.js) — Admin has no superior to approve a device the way
    // Employee/Manager do via GenerateRequest, so this is self-service-verified instead.
    device: {
        deviceId: { type: String },
        model: { type: String },
        name: { type: String },
        osVersion: { type: String },
        verifiedAt: { type: Date },
    },
}, {
    timestamps: true
});

// Strip the password hash from every serialized output (res.json / toObject / spread).
// bcrypt.compare reads `password` off the in-memory doc directly, so it is unaffected.
const stripSensitiveAdmin = (doc, ret) => {
    delete ret.password
    return ret
}
AdminSchema.set('toJSON', { transform: stripSensitiveAdmin })
AdminSchema.set('toObject', { transform: stripSensitiveAdmin })

export const Admin = mongoose.model("Admin", AdminSchema)

