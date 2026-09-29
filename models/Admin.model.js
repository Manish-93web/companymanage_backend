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
    // Self-service device-verification record for mobile login (see utils/deviceBinding.js).
    // Admin has no superior to approve a device change the way Employee/Manager's
    // GenerateRequest queue does, so a matching deviceId here (set once the OTP emailed to
    // this account's own address is verified) is what lets a later mobile login skip the
    // OTP challenge. Absent entirely for every account that has never logged in from mobile.
    device: {
        deviceId: { type: String },
        model: { type: String },
        name: { type: String },
        osVersion: { type: String },
        verifiedAt: { type: Date },
    }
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

