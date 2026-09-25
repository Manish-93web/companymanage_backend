import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";

const PermissionAssignmentSchema = new mongoose.Schema({
    user: {
        type: mongoose.Schema.Types.ObjectId,
        required: true,
        refPath: 'userModel'
    },
    userModel: {
        type: String,
        required: true,
        enum: ['Admin', 'HumanResources', 'Employee']
    },
    // Multiple roles can be assigned to one user (e.g., 'Finance Exec' + 'Branch Lead')
    roles: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Role'
    }],
    // The Organization trees this user can manage.
    // We store as an array to allow multi-center access for a single manager.
    scopeOrganizationIDs: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization'
    }],
    // When true, org-scope resolution (resolveScopedOrgIds) returns ONLY
    // scopeOrganizationIDs (+ descendants) — the user's own employment org is NOT
    // auto-unioned in. Lets a user be granted access to another org's data while their
    // own org's data stays hidden from org-wide list/report screens. Does not affect
    // their own self-service data (own payslip, own attendance, etc.) — those are
    // reached via a separate self-access check, not org scope.
    excludeOwnOrgFromScope: {
        type: Boolean,
        default: false
    },
    // ABAC (Docs/PII_SECURITY_HARDENING_PLAN.md) — explicit admin-configured grant, separate
    // from org scope above. Empty/unset = no department/cost-center restriction on PII masking
    // (the pre-ABAC default — a role's maskedFields applies uniformly regardless of the target
    // employee's department/cost-center, same as before this field existed). When non-empty,
    // resolveMaskingContext/resolveMaskedFieldsForEmployee (utils/authUtils.js) force-mask the
    // PII fields for any target employee OUTSIDE the granted set, even if the role's own
    // maskedFields wouldn't otherwise hide them for that caller.
    scopeDepartmentIDs: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Department'
    }],
    // Employee.costCenter is a free-text String field (not a ref to a separate model), so this
    // grant is a plain string list, matched against the target employee's own costCenter value.
    scopeCostCenters: [{
        type: String,
        trim: true
    }],
    // Direct permission overrides (rare, but useful for one-off access)
    customPermissions: [{
        type: String,
        uppercase: true
    }],
    // Explicitly deny these, even if a role grants them (highest priority)
    deniedPermissions: [{
        type: String,
        uppercase: true
    }],
    isActive: {
        type: Boolean,
        default: true
    },
    // PERFOMANCE CACHE: All effective permissions after merging roles + custom - denied
    // This allows O(1) permission checking in middleware.
    flattenedPermissions: [{
        type: String,
        uppercase: true
    }],
    // ── ELITE FEATURES: DURATION & CONDITIONS ──
    validFrom: { type: Date, default: null },
    validUntil: { type: Date, default: null },
    
    // ABAC (Attribute Based Access Control)
    // Example: { "maxAmount": 50000, "allowedDepartments": ["IT"] }
    conditions: {
        type: Map,
        of: mongoose.Schema.Types.Mixed,
        default: {}
    },

    // Security constraints
    constraints: {
        allowedIpRanges: [String],
        requiresMFA: { type: Boolean, default: false }
    },

    lastUpdatedBy: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: 'lastUpdatedByModel'
    },
    lastUpdatedByModel: {
        type: String,
        enum: ['Admin', 'HumanResources']
    },
}, { timestamps: true });

// Ensure one assignment record per user
PermissionAssignmentSchema.index({ user: 1, userModel: 1 }, { unique: true });

export const PermissionAssignment = tenantModel('PermissionAssignment', PermissionAssignmentSchema);
