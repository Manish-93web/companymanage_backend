import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";

const TeamSchema = new mongoose.Schema({
    // ── Identity ──────────────────────────────────────────────────────────────
    name:        { type: String, required: true, trim: true, maxlength: 100 },
    description: { type: String, default: '', maxlength: 1000 },

    // ── Ownership ─────────────────────────────────────────────────────────────
    manager: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Employee',
        required: true
    },
    teamLead: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Employee',
        default: null
    },

    // ── Members ───────────────────────────────────────────────────────────────
    members: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Employee'
    }],

    // ── Org scope ─────────────────────────────────────────────────────────────
    // Org of the team itself (usually the manager's org — for cross-org teams,
    // members may belong to descendant orgs; rollup via utils/hierarchy.js).
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true
    },

    // ── Hierarchy (sub-teams) ─────────────────────────────────────────────────
    parentTeam: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Team',
        default: null
    },

    // ── Visual tag ────────────────────────────────────────────────────────────
    color: { type: String, default: '#3b82f6' },   // hex; sensible default blue
    icon:  { type: String, default: '' },          // emoji or icon key

    // ── Capacity (optional) ───────────────────────────────────────────────────
    capacity: { type: Number, default: null, min: 1 },

    // ── Status ────────────────────────────────────────────────────────────────
    isActive:   { type: Boolean, default: true },
    archivedAt: { type: Date, default: null },
    archivedBy: { type: mongoose.Schema.Types.ObjectId, refPath: 'archivedByType', default: null },
    archivedByType: { type: String, enum: ['HumanResources', 'Admin', 'Employee'], default: null },

    // ── Audit ─────────────────────────────────────────────────────────────────
    createdBy:     { type: mongoose.Schema.Types.ObjectId, refPath: 'createdByType', default: null },
    createdByType: { type: String, enum: ['HumanResources', 'Admin', 'Employee'], default: null },
    updatedBy:     { type: mongoose.Schema.Types.ObjectId, refPath: 'updatedByType', default: null },
    updatedByType: { type: String, enum: ['HumanResources', 'Admin', 'Employee'], default: null },
}, { timestamps: true });

// One team name per org should be unique (case-insensitive via collation in queries if needed)
TeamSchema.index({ organizationID: 1, name: 1 }, { unique: true });
TeamSchema.index({ manager: 1, isActive: 1 });
TeamSchema.index({ members: 1 });
TeamSchema.index({ parentTeam: 1 });

export const Team = tenantModel('Team', TeamSchema);
