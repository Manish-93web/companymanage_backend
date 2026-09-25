import mongoose from 'mongoose'

/**
 * caseTimeline.schema.js — the shared "raised → assigned → worked → escalated → closed"
 * history subdocument, per Docs/TIER_C_MODULES_OVERVIEW.md §2.2.
 *
 * Grievance and Helpdesk tickets are different domains with irreconcilable visibility rules
 * (see GRIEVANCE_MODULE_PLAN.md §4.4) — they do NOT share a model — but both need an identical
 * shape for "what happened to this item, in order". This is that one shared subdocument,
 * imported by each module's own model rather than re-declared per module.
 *
 * `isInternal` is the confidentiality boundary for a single timeline entry: true = staff-only,
 * stripped server-side before the raiser ever sees it (never filtered client-side).
 * `actorNameSnapshot` survives the actor being later deleted/renamed, same convention as every
 * other snapshot field in this codebase.
 */
const CaseTimelineEntrySchema = new mongoose.Schema({
    at: { type: Date, default: Date.now },
    // 'System' (no actorID — nothing to populate) is the escalation CRON's own actor, same
    // convention Probation.model.js/WorkflowInstance.model.js already use for an unattended job.
    actorID: { type: mongoose.Schema.Types.ObjectId, refPath: 'timeline.actorModel' },
    actorModel: { type: String, enum: ['Admin', 'HumanResources', 'Employee', 'System'] },
    actorNameSnapshot: { type: String, default: '' },
    action: {
        type: String,
        enum: [
            'raised', 'assigned', 'reassigned', 'comment', 'status_change', 'escalated', 'reopened', 'closed',
            // An escalation attempt that did NOT result in a new assignee — must still be
            // recorded (GRIEVANCE_MODULE_PLAN.md §4.2: "must not silently no-op"), so this is
            // a distinct action, not folded into 'escalated'.
            'escalation_exhausted', 'escalation_failed',
        ],
        required: true,
    },
    fromStatus: { type: String, default: null },
    toStatus: { type: String, default: null },
    note: { type: String, default: '' },
    isInternal: { type: Boolean, default: false },
}, { _id: true })

export default CaseTimelineEntrySchema
