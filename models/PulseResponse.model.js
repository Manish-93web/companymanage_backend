import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose'

/**
 * PulseResponse — one employee's answers to one PulseSurvey.
 *
 * `employeeID` is ALWAYS recorded, even on an anonymous survey. That is not a hole in the
 * anonymity contract, it is what makes the survey trustworthy in the other direction: it
 * is the only thing preventing one person answering fifty times and moving the score.
 *
 * The contract is enforced on the READ side instead — for an anonymous survey no endpoint
 * projects employeeID, the results pipeline groups without it, and per-response rows are
 * never returned. Exactly the shape used for 360° review anonymity (PeerReview), and for
 * the same reason: a guarantee enforced at one read boundary is auditable, one spread
 * across a dozen writes is not.
 *
 * Docs/APPRAISAL_MODULE_ROADMAP.md §5g.
 */
const PulseResponseSchema = new Schema({

    surveyID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'PulseSurvey',
        required: true
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true
    },
    /** See the note above — recorded for de-duplication, never projected when anonymous. */
    employeeID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Employee',
        required: true
    },

    answers: [{
        questionIndex: { type: Number, required: true },
        /** Rating (1–5) or Scale (0–10). Null for YesNo/Text questions. */
        value: { type: Number, default: null },
        /** YesNo answers. Null for the others. */
        boolValue: { type: Boolean, default: null },
        /** Free-text answers, and optional comments on a rated question. */
        text: { type: String, default: "" }
    }],

    submittedAt: { type: Date, default: Date.now }

}, { timestamps: true })

// One response per person per survey — the de-duplication this collection exists to enforce.
PulseResponseSchema.index({ surveyID: 1, employeeID: 1 }, { unique: true })
PulseResponseSchema.index({ organizationID: 1, surveyID: 1 })

export const PulseResponse = tenantModel('PulseResponse', PulseResponseSchema)
