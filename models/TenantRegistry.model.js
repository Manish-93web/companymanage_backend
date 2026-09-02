import mongoose from 'mongoose'
import { Schema } from "mongoose"

/**
 * TenantRegistry — the control-plane routing catalog for dedicated-database tenants.
 *
 * Lives in the shared control-plane DB (ems_saint). Shared (pooled) tenants need NO
 * row here — they fall through to the default backend/DB. Only tenants that get their
 * OWN database (Strategy B: instance-per-tenant) are registered, so the gateway can
 * route `X-Tenant-Code` → the correct instance + database.
 *
 * Data isolation: a dedicated client runs the SAME codebase as a separate process
 * pointed at `dbName` via its own MONGODB_URI and JWT_SECRET. `organizationID` still
 * exists on every doc inside the dedicated DB → single codebase, no fork.
 */
const TenantRegistrySchema = new Schema({
    // Stable tenant marker the frontend sends as the `X-Tenant-Code` header and the
    // gateway routes on. Uppercased to match Organization.tenantCode.
    tenantCode: {
        type: String,
        required: true,
        unique: true,
        uppercase: true,
        trim: true,
    },
    // The root (tenant-anchor) Organization this DB belongs to. Note: for a dedicated
    // tenant the authoritative Organization document lives in the dedicated DB; this id
    // is the control-plane reference used for admin listing/auditing.
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
    },
    displayName: {
        type: String,
        default: "",
        trim: true,
    },
    // Owner HR email inside the dedicated DB — lets the control plane reset the owner's
    // password without logging into the tenant. Null for migrated tenants (no single owner).
    ownerEmail: {
        type: String,
        default: "",
        lowercase: true,
        trim: true,
    },
    isolation: {
        type: String,
        enum: ['shared', 'dedicated'],
        default: 'dedicated',
    },
    // Physical database name inside the cluster (e.g. "ems_tenant_acme").
    dbName: {
        type: String,
        required: true,
        trim: true,
    },
    // Connection string for the cluster hosting this DB. Defaults (at create time) to
    // the same cluster as process.env.MONGODB_URI; an explicit value allows a future
    // fully-separate cluster (Silo) without schema changes.
    clusterUri: {
        type: String,
        default: "",
    },
    // Frontend host that maps to this tenant (e.g. "acme.hrms.com"). Used by the public
    // /tenant/resolve endpoint and the gateway's Host-based fallback.
    host: {
        type: String,
        default: "",
        lowercase: true,
        trim: true,
    },
    // Where the dedicated backend process is reachable (e.g. "http://127.0.0.1:4101").
    instanceBaseURL: {
        type: String,
        default: "",
        trim: true,
    },
    instancePort: {
        type: Number,
        default: null,
    },
    // NAME of the env var / secret that holds this instance's JWT secret — never the
    // secret value itself.
    jwtSecretRef: {
        type: String,
        default: "",
    },
    status: {
        type: String,
        enum: ['provisioning', 'active', 'suspended', 'failed', 'migrating'],
        default: 'provisioning',
    },
    lastError: {
        type: String,
        default: "",
    },
    provisionedAt: {
        type: Date,
        default: null,
    },
    notes: {
        type: String,
        default: "",
    },
}, {
    timestamps: true,
})

TenantRegistrySchema.index({ host: 1 })
TenantRegistrySchema.index({ status: 1 })

export const TenantRegistry = mongoose.model('TenantRegistry', TenantRegistrySchema)
