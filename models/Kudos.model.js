import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose'

/**
 * Kudos — peer recognition (roadmap gap #7).
 *
 * §6's open question 5 asked whether this could extend the existing Notice model. It
 * cannot, and the answer is worth recording: a Notice is an HR→organization announcement
 * with a required title, audience targeting, priority, pinning and a publish lifecycle. A
 * kudos is employee→employee, has recipients rather than an audience, carries reactions,
 * and has no lifecycle at all. Reusing Notice would mean making `title` and `audience`
 * optional and then filtering kudos out of every existing notice query — strictly more work
 * than a separate collection, and one missed filter puts kudos on the announcements board.
 *
 * Docs/APPRAISAL_MODULE_ROADMAP.md §5f.
 */
const KudosSchema = new Schema({

    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Organization',
        required: true
    },

    // ─── Who gave it ────────────────────────────────────────────────────────
    fromID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Employee',
        required: true
    },
    fromName: { type: String, default: "" },

    /**
     * Recipients. An ARRAY because a win is usually shared — forcing one kudos per person
     * turns "great job on the launch, all four of you" into four near-identical posts.
     */
    toIDs: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Employee'
    }],
    /** Name snapshot, so an old post still reads correctly after someone leaves. */
    toNames: [{ type: String }],

    message: {
        type: String,
        required: true,
        trim: true
    },

    /**
     * The company value being recognised, as FREE TEXT rather than an enum.
     *
     * Company values differ per organization, so a hardcoded list would be wrong for
     * everyone (feedback_no_hardcoding), and a per-org configuration screen is a lot of
     * machinery for one string. Instead the wall offers whatever values that org has
     * already used (GET /kudos/values), so the vocabulary self-organizes without an admin
     * ever setting one up.
     */
    value: { type: String, default: "", trim: true },

    /**
     * Reactions from anyone else in the org. A fixed set on purpose — unlike company
     * values, "clap" and "celebrate" mean the same thing everywhere, and an open set of
     * reactions is a moderation problem with no upside.
     */
    reactions: [{
        employeeID: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
        type: {
            type: String,
            enum: ["clap", "celebrate", "heart", "strong", "star"],
            default: "clap"
        },
        at: { type: Date, default: Date.now }
    }],

    /** Soft moderation: HR hides a post rather than deleting someone's words outright. */
    hidden:       { type: Boolean, default: false },
    hiddenReason: { type: String, default: "" },
    hiddenBy:     { type: mongoose.Schema.Types.ObjectId, default: null },
    hiddenByName: { type: String, default: "" },
    hiddenAt:     { type: Date, default: null }

}, { timestamps: true })

// ─── Indexes ──────────────────────────────────────────────────────────────────
KudosSchema.index({ organizationID: 1, createdAt: -1 })   // the wall
KudosSchema.index({ organizationID: 1, toIDs: 1, createdAt: -1 })
KudosSchema.index({ organizationID: 1, fromID: 1, createdAt: -1 })
KudosSchema.index({ organizationID: 1, value: 1 })

export const Kudos = tenantModel('Kudos', KudosSchema)
