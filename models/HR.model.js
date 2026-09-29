import mongoose from 'mongoose'
import { Schema } from "mongoose";
import { tenantModel } from "../utils/modelRegistry.js";
import { getTenantCode } from "../utils/tenantContext.js";

const HumanResourcesSchema = new Schema({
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
        enum: ["HR", "Employee", "Admin", "Manager"],
        required: true,
        default: "HR"
    },
    // Deactivation switch — Employee already has this (`status`); HR never did, so there
    // was no way to suspend a real HR login while keeping the record for history/audit
    // (delete was the only option). Checked at login only (UnifiedAuth + HandleHRLogin),
    // same as Employee's own status check — not on every request, so an already-issued
    // JWT (up to 7d) keeps working until it expires, matching Employee's existing behavior.
    status: {
        type: String,
        enum: ["Active", "Inactive"],
        default: "Active"
    },
    lastlogin: {
        type: Date,
        default: new Date()
    },
    isverified: {
        type: Boolean,
        default: false
    },
    verificationtoken: {
        type: String
    },
    verificationtokenexpires: {
        type: Date
    },
    resetpasswordtoken: {
        type: String
    },
    resetpasswordexpires: {
        type: Date
    },
    department: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Department",
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization"
    },
    // Reverse link for an HR who ALSO has an Employee record for pay/attendance (created via
    // "Create Associated Employee Profile" or a later retrofit link) — null for every
    // standalone HR login and for every pre-existing record, so no migration is needed.
    // Never required, never read by auth/login; purely an optional cross-reference.
    linkedEmployeeID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
        default: null
    },
    // Self-service device-verification record for mobile login (see utils/deviceBinding.js).
    // Gating a routine HR phone swap behind Admin approval (like Employee/Manager's
    // GenerateRequest queue) is an unneeded operational burden, so a matching deviceId here
    // (set once the OTP emailed to this account's own address is verified) is what lets a
    // later mobile login skip the OTP challenge. Absent entirely for every account that has
    // never logged in from mobile.
    device: {
        deviceId: { type: String },
        model: { type: String },
        name: { type: String },
        osVersion: { type: String },
        verifiedAt: { type: Date },
    },
    createdByType: {
        type: String,
        enum: ["Admin", "HumanResources"],
        default: "HumanResources"
    },
    createdById: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: "createdByType" // Will reference "Admin" or "HumanResources" model
    }
}, {
    timestamps: true
});

// Strip sensitive fields from every serialized output (res.json / toObject / spread).
// bcrypt.compare reads `password` off the in-memory doc directly, so it is unaffected.
const stripSensitiveHR = (doc, ret) => {
    delete ret.password
    delete ret.resetpasswordtoken
    delete ret.resetpasswordexpires
    delete ret.verificationtoken
    delete ret.verificationtokenexpires
    return ret
}
HumanResourcesSchema.set('toJSON', { transform: stripSensitiveHR })
HumanResourcesSchema.set('toObject', { transform: stripSensitiveHR })

// Same login-directory registration as Employee — see Employee.model.js for why.
HumanResourcesSchema.pre('save', function (next) {
    this.$locals.wasNew = this.isNew
    next()
})
HumanResourcesSchema.post('save', function (doc) {
    if (!doc.$locals.wasNew) return
    const tenantCode = getTenantCode()
    if (!tenantCode) return
    import("../utils/tenantDirectory.js")
        .then(({ addDirectoryEntries }) => addDirectoryEntries(tenantCode, [{ email: doc.email, contactnumber: doc.contactnumber }]))
        .catch(() => {})
})

export const HumanResources = tenantModel("HumanResources", HumanResourcesSchema)