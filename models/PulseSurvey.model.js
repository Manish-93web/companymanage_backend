import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose'

/**
 * PulseSurvey — short, recurring engagement surveys and eNPS (roadmap gap #8).
 *
 * Kept deliberately small: a pulse survey is a handful of questions asked often, not a
 * full survey-builder product. Branching logic, question banks and scheduled recurrence are
 * NOT here — they are what turns a pulse into an annual engagement survey nobody fills in.
 *
 * Responses live in PulseResponse, one document per respondent, never embedded here: a
 * survey document that grows with every response would blow past the BSON limit on a large
 * org, and anonymity is far easier to reason about when identity lives on a separate
 * document the results pipeline simply never projects.
 *
 * Docs/APPRAISAL_MODULE_ROADMAP.md §5g.
 */
const PulseSurveySchema = new Schema({

    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true
    },

    title:       { type: String, required: true, trim: true },
    description: { type: String, default: "" },

    /**
     * eNPS mode. When true the survey opens with the standard 0–10 "how likely are you to
     * recommend working here" question, and the results carry a real eNPS score
     * (%promoters − %detractors). The question is PREPENDED at activation rather than
     * stored by the author, so every eNPS survey in the system asks it identically —
     * a comparable score is the only reason the metric is worth anything.
     */
    isENPS: { type: Boolean, default: false },

    questions: [{
        text: { type: String, required: true, trim: true },
        type: {
            type: String,
            enum: ["Rating", "Scale", "YesNo", "Text"],
            default: "Rating"
        },
        /** Rating = 1–5, Scale = 0–10 (the eNPS shape). Ignored for YesNo/Text. */
        required: { type: Boolean, default: true },
        /** Marks the auto-inserted eNPS question so results can find it without guessing. */
        isENPSQuestion: { type: Boolean, default: false }
    }],

    // ─── Audience ───────────────────────────────────────────────────────────
    /**
     * Empty arrays mean "everyone in the organization" — the common case, and the one a
     * pulse survey is for. Narrowing is available but not the default.
     */
    departments:  [{ type: mongoose.Schema.Types.ObjectId, ref: 'Department' }],
    designations: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Designation' }],

    /**
     * Anonymous by default, and the default matters: a pulse survey people believe is
     * attributable measures how safe they feel, not what they think.
     *
     * Anonymity here means the RESULTS never expose identity. PulseResponse still records
     * employeeID — that is what stops one person answering fifty times — but the results
     * pipeline never projects it, and there is no endpoint that returns it for an anonymous
     * survey. Same contract shape as 360° review anonymity.
     */
    anonymous: { type: Boolean, default: true },

    status: {
        type: String,
        enum: ["Draft", "Active", "Closed"],
        default: "Draft"
    },
    startDate: { type: Date, default: null },
    endDate:   { type: Date, default: null },

    // Snapshot counters, updated as responses arrive — so the list does not need a
    // per-row count query.
    responseCount: { type: Number, default: 0 },
    /** Audience size frozen at activation, so the response rate has a stable denominator. */
    audienceCount: { type: Number, default: 0 },

    activatedAt: { type: Date, default: null },
    closedAt:    { type: Date, default: null },

    createdBy:     { type: mongoose.Schema.Types.ObjectId, default: null },
    createdByName: { type: String, default: "" },
    createdByRole: { type: String, default: "" },
    createdByModel: {
        type: String,
        enum: ['Employee', 'HumanResources'],
        default: 'HumanResources'
    }

}, { timestamps: true })

PulseSurveySchema.index({ organizationID: 1, status: 1, createdAt: -1 })

export const PulseSurvey = tenantModel('PulseSurvey', PulseSurveySchema)
