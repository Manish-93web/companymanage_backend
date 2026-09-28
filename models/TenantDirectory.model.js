import mongoose from 'mongoose'
import { Schema } from "mongoose"

/**
 * TenantDirectory — control-plane "login identifier → which dedicated tenant" index.
 *
 * Lives in the shared control-plane DB (ems_saint). It exists ONLY to answer the
 * login-time question on a single public domain (e.g. a DigitalBrandAI-hosted domain):
 *   "this person typed an email or mobile number — whose dedicated database should
 *    I route them to?"
 *
 * Why it's needed: dedicated tenants each have their OWN database, but the user
 * only types an identifier + password. The login request must be routed to the
 * right instance BEFORE the password can be verified (chicken-and-egg). This index
 * lets the control plane resolve identifier → tenantCode without touching any
 * tenant DB. This is the standard "home-realm discovery / tenant catalog" pattern.
 *
 * Scope: ONLY dedicated-tenant users are indexed. Shared (pooled) users are NOT
 * here — an identifier that isn't found simply falls through to the shared control
 * plane, which already handles multi-org within one DB.
 *
 * Identifier-based (not email-only): we index BOTH email and contact number, each
 * as its own normalized row, so a user can log in with either. `identifier` holds
 * the normalized value (email → lowercased; phone → digits only).
 *
 * Consistency: this is a CACHE, kept fresh by reconcileTenantDirectory() (on
 * provision/migration + a periodic/manual job). It may lag a freshly-added employee
 * by one reconcile window — that's fine, because the login flow always falls back
 * to an explicit "Company Code" entry when the identifier isn't (yet) indexed or is
 * ambiguous. So correctness never depends on the cache being perfectly current.
 *
 * One document per (identifier, tenantCode) pair, so the same identifier existing
 * in two dedicated tenants is representable → the resolver returns "ambiguous, ask
 * for the company code" instead of guessing.
 */
const TenantDirectorySchema = new Schema({
    // Normalized login identifier: email lowercased, OR contact number digits-only.
    identifier: {
        type: String,
        required: true,
        trim: true,
        index: true,
    },
    // What kind of identifier this row holds (informational; lookup ignores type).
    type: {
        type: String,
        enum: ['email', 'phone'],
        required: true,
    },
    tenantCode: {
        type: String,
        required: true,
        uppercase: true,
        trim: true,
    },
    // Optional, for a nicer ambiguity picker ("Acme Corp (ACME)").
    displayName: {
        type: String,
        default: "",
        trim: true,
    },
}, {
    timestamps: true,
})

// Same identifier may legitimately exist across two dedicated tenants — uniqueness
// is per (identifier, tenant), not per identifier. Reconcile upserts on this key.
TenantDirectorySchema.index({ identifier: 1, tenantCode: 1 }, { unique: true })

export const TenantDirectory = mongoose.model('TenantDirectory', TenantDirectorySchema)
