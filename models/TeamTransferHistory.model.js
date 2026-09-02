import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";

const TeamTransferHistorySchema = new mongoose.Schema({
    // ── Who moved ─────────────────────────────────────────────────────────────
    employee: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Employee',
        required: true
    },

    // ── Movement ──────────────────────────────────────────────────────────────
    fromTeam: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Team',
        default: null      // null on first-time assignment
    },
    toTeam: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Team',
        default: null      // null on removal/unassignment
    },

    // ── Context ───────────────────────────────────────────────────────────────
    action: {
        type: String,
        enum: ['Assigned', 'Moved', 'Removed', 'BulkAssigned', 'BulkMoved', 'TeamTransfer'],
        required: true
    },
    reason: { type: String, default: '' },

    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true
    },

    // ── Who did it ────────────────────────────────────────────────────────────
    changedBy:     { type: mongoose.Schema.Types.ObjectId, refPath: 'changedByType', default: null },
    changedByType: { type: String, enum: ['HumanResources', 'Admin', 'Employee'], default: null },
    changedByName: { type: String, default: '' },
}, { timestamps: true });

TeamTransferHistorySchema.index({ employee: 1, createdAt: -1 });
TeamTransferHistorySchema.index({ fromTeam: 1 });
TeamTransferHistorySchema.index({ toTeam: 1 });
TeamTransferHistorySchema.index({ organizationID: 1, createdAt: -1 });

export const TeamTransferHistory = tenantModel('TeamTransferHistory', TeamTransferHistorySchema);
