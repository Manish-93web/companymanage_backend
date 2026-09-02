import mongoose from 'mongoose'
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose'

const JobGradeSchema = new Schema({
    name: { type: String, required: true },
    code: { type: String, default: '' },
    level: { type: Number, required: true },
    description: { type: String, default: '' },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        default: null
    },
    isSystemDefault: { type: Boolean, default: false }
}, { timestamps: true })

JobGradeSchema.index({ organizationID: 1, level: 1 })

export const JobGrade = tenantModel('JobGrade', JobGradeSchema)
