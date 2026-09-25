import mongoose from 'mongoose'
import { Schema } from 'mongoose'
import { tenantModel } from '../utils/modelRegistry.js'
import CaseTimelineEntrySchema from './shared/caseTimeline.schema.js'

/**
 * Grievance.model.js — employee-raised grievances and HR/manager-raised cases about an
 * employee. See Docs/GRIEVANCE_MODULE_PLAN.md §2 for the full design rationale.
 *
 * Deliberately its OWN model, not a polymorphic Case shared with Helpdesk tickets — see
 * §4.4 of that doc. Only the timeline subdocument (models/shared/caseTimeline.schema.js) and
 * the SLA util (utils/caseSla.js) are shared.
 */
const AttachmentSchema = new Schema({
    fileUrl: { type: String, required: true },
    fileName: { type: String, default: "" },
    uploadedAt: { type: Date, default: Date.now },
    uploadedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
}, { _id: false })

const GrievanceSchema = new Schema({
    grievanceNo: { type: String, required: true, trim: true },
    organizationID: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true, index: true },

    // ── Who ──────────────────────────────────────────────────────────────────
    raisedBy: { type: mongoose.Schema.Types.ObjectId, required: true, refPath: 'raisedByModel' },
    raisedByModel: { type: String, enum: ['Employee', 'HumanResources', 'Admin'], required: true },
    // Usually === raisedBy; differs when HR/a manager opens a case ABOUT someone.
    raisedForEmployee: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", required: true },
    // The subject of the complaint, if any — nullable (a facilities complaint has no subject).
    // ⚠️ THE field Conflict Probability (Executive Insights Tier D) is built on.
    againstEmployee: { type: mongoose.Schema.Types.ObjectId, ref: "Employee", default: null },
    againstNote: { type: String, default: "" },

    // ── What ─────────────────────────────────────────────────────────────────
    // Lookup domain 'grievance.category', NOT a schema enum — an org renames/adds categories
    // without a code change (feedback_no_hardcoding).
    categoryCode: { type: String, required: true, trim: true },
    subject: { type: String, required: true, trim: true },
    description: { type: String, required: true },
    attachments: { type: [AttachmentSchema], default: [] },
    // A state-machine input (escalation path resolution reads it), so this one IS an enum.
    priority: { type: String, enum: ['Low', 'Medium', 'High', 'Critical'], default: 'Medium' },
    // Defaults from the category's Lookup metadata at creation. Enforced in the controller:
    // may be raised, never lowered (GRIEVANCE_MODULE_PLAN.md §4.3).
    isConfidential: { type: Boolean, default: false },

    // ── Anonymity (§4.3 "true anonymity", revisited 2026-09-11 at explicit user request) ────
    // Deliberately "anonymous FROM THE ORG", not "no identity stored": `raisedBy`/
    // `raisedForEmployee` above are STILL the real employee — every handler that already
    // depends on them (assign/escalate/`/my`/Conflict Probability's team-attribution) keeps
    // working unchanged. What changes is the OUTPUT boundary: `redactAnonymousIdentity()` in
    // Grievance.controller.js strips identity from every response when this is true, for
    // EVERY viewer — Admin and GRIEVANCE_CONFIDENTIAL holders included, which is stricter than
    // `isConfidential`'s own entitled-holder exception. Enforced in the controller: may be
    // raised, never lowered (same rule `isConfidential` already follows), for the same reason —
    // a case handled anonymously cannot retroactively de-anonymize.
    isAnonymous: { type: Boolean, default: false },
    // SHA-256 of the raiser's one-time access code — NOT bcrypt: the code itself is a
    // high-entropy random token (not a low-entropy human password), so a fast, deterministic,
    // INDEXED hash is both sufficient and necessary (the code must be looked UP by unauthenticated
    // callers who have no other way to identify which case is theirs; bcrypt's per-call random
    // salt makes it a verify-only primitive, not a lookup key). `select: false` — never returned
    // by an ordinary query, only by the one lookup path that explicitly asks for it.
    anonymousAccessCodeHash: { type: String, default: null, select: false, index: true, sparse: true },

    // ── Lifecycle ────────────────────────────────────────────────────────────
    status: {
        type: String,
        enum: ['open', 'acknowledged', 'in_progress', 'awaiting_requester', 'escalated', 'resolved', 'closed', 'withdrawn'],
        default: 'open',
        index: true,
    },
    assignedTo: { type: mongoose.Schema.Types.ObjectId, refPath: 'assignedToModel', default: null },
    assignedToModel: { type: String, enum: ['HumanResources', 'Admin', 'Employee'], default: null },
    assignedAt: { type: Date, default: null },
    escalationLevel: { type: Number, default: 0, min: 0 },
    escalatedAt: { type: Date, default: null },
    escalationReason: { type: String, default: "" },
    // Set true by the escalation cron/manual escalate when no further `escalationPath` stage
    // is configured — the case stays put rather than silently no-op'ing (§4.2).
    escalationExhausted: { type: Boolean, default: false },

    // ── SLA (computed by utils/caseSla.js, stored so it is queryable/indexable) ─
    respondDueAt: { type: Date, default: null },
    resolveDueAt: { type: Date, default: null },
    firstRespondedAt: { type: Date, default: null },
    // Cumulative time spent in 'awaiting_requester' — the SLA clock stops there.
    pausedMs: { type: Number, default: 0, min: 0 },
    lastPausedAt: { type: Date, default: null },

    // ── Outcome ──────────────────────────────────────────────────────────────
    resolutionCode: { type: String, default: null },   // Lookup domain 'grievance.resolution'
    resolutionNote: { type: String, default: "" },
    resolvedAt: { type: Date, default: null },
    resolvedBy: { type: mongoose.Schema.Types.ObjectId, refPath: 'resolvedByModel', default: null },
    resolvedByModel: { type: String, enum: ['HumanResources', 'Admin', 'Employee'], default: null },
    closedAt: { type: Date, default: null },
    satisfactionRating: { type: Number, min: 1, max: 5, default: null },
    satisfactionComment: { type: String, default: "" },
    reopenCount: { type: Number, default: 0, min: 0 },

    timeline: { type: [CaseTimelineEntrySchema], default: [] },

    // ── Denormalised for list queries — snapshot at creation, deliberately never kept in sync.
    // A grievance is never hard-deleted with an employee; it outlives them.
    raisedByNameSnapshot: { type: String, default: "" },
    departmentIDSnapshot: { type: mongoose.Schema.Types.ObjectId, ref: "Department", default: null },
    againstEmployeeNameSnapshot: { type: String, default: "" },
}, { timestamps: true })

GrievanceSchema.index({ organizationID: 1, status: 1, createdAt: -1 })
GrievanceSchema.index({ organizationID: 1, assignedTo: 1, status: 1 })
GrievanceSchema.index({ organizationID: 1, againstEmployee: 1, createdAt: -1 })
GrievanceSchema.index({ organizationID: 1, categoryCode: 1, createdAt: -1 })
GrievanceSchema.index({ organizationID: 1, resolveDueAt: 1, status: 1 })
GrievanceSchema.index({ grievanceNo: 1, organizationID: 1 }, { unique: true })
GrievanceSchema.index({ organizationID: 1, raisedBy: 1, createdAt: -1 })

/**
 * Anonymity (§4.3, revisited 2026-09-11 at explicit user request) — "anonymous FROM THE ORG",
 * not "no identity stored": `raisedBy`/`raisedForEmployee` above stay the real employee, so
 * every existing handler that already depends on them (assign/escalate/`/my`/Executive
 * Insights' team-attribution) keeps working unchanged. What changes is the OUTPUT boundary —
 * this function strips identity from an already-fetched document, for EVERY viewer, Admin and
 * GRIEVANCE_CONFIDENTIAL holders included (stricter than `isConfidential`'s own entitled-holder
 * exception, which still lets someone see who raised it).
 *
 * Wired into the schema's own `toJSON`/`toObject` transforms below so EVERY response built
 * from a hydrated document — `res.json({ data: doc })` at any write-handler call site, present
 * or future — is safe automatically, with no per-handler call to remember. The two structural
 * exceptions that bypass Mongoose document methods entirely — `.lean()` queries and
 * `Grievance.aggregate()` (both return plain objects with no `toJSON`) — call this exported
 * function explicitly instead; see `HandleListGrievances` in Grievance.controller.js.
 *
 * `raisedByNameSnapshot` needs no change here — `HandleRaiseGrievance` already writes
 * `'Anonymous'` into it AT CREATION TIME, so every render path already displaying that field
 * is correct for free. This only redacts the fields that are not already a display string,
 * plus the raiser's own timeline entries (each entry's own name snapshot is written fresh per
 * entry, not reused from the document field, so it needs its own pass).
 */
export const redactAnonymousIdentity = (obj) => {
    if (!obj?.isAnonymous) return obj
    const raiserIdStr = obj.raisedBy ? String(obj.raisedBy) : null
    obj.raisedBy = null
    obj.raisedForEmployee = null
    if (Array.isArray(obj.timeline)) {
        for (const entry of obj.timeline) {
            if (raiserIdStr && entry.actorModel === 'Employee' && String(entry.actorID) === raiserIdStr) {
                entry.actorID = null
                entry.actorNameSnapshot = 'Anonymous'
            }
        }
    }
    return obj
}

const grievanceSerializeTransform = (doc, ret) => redactAnonymousIdentity(ret)
GrievanceSchema.set('toJSON', { transform: grievanceSerializeTransform })
GrievanceSchema.set('toObject', { transform: grievanceSerializeTransform })

export const Grievance = tenantModel("Grievance", GrievanceSchema)
