import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose';

// Immutable snapshot of a template at a specific version.
// Created on every save (draft save or publish). Never mutated after creation.
const TemplateVersionSchema = new Schema({
    templateID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Template',
        required: true,
    },
    versionNumber: {
        type: Number,
        required: true,
        min: 1,
    },
    content: {
        type: String,
        required: true,
    },
    subject: {
        type: String,
        default: '',
    },
    // Status at the time this version was saved
    status: {
        type: String,
        enum: ['draft', 'published', 'archived'],
        default: 'draft',
    },
    changedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'HumanResources',
        default: null,
    },
    // Human-readable note describing what changed in this version
    changeNote: {
        type: String,
        default: '',
    },
}, { timestamps: true });

TemplateVersionSchema.index({ templateID: 1, versionNumber: -1 });

export const TemplateVersion = tenantModel('TemplateVersion', TemplateVersionSchema);
