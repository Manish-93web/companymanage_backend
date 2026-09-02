import mongoose from "mongoose";
import { tenantModel } from "../utils/modelRegistry.js";

const organizationTypeSchema = new mongoose.Schema({
    name: {
        type: String,
        required: true,
        unique: true,
        trim: true
    },
    description: {
        type: String,
        default: ""
    },
    slug: {
        type: String, // standardized key for logic checks (e.g., "standalone", "head-office")
        unique: true
    }
}, { timestamps: true });

// Pre-save hook to generate slug from name if not provided
organizationTypeSchema.pre('save', function (next) {
    if (this.isModified('name') || this.isNew) {
        this.slug = this.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)+/g, '');
    }
    next();
});

const OrganizationType = tenantModel("OrganizationType", organizationTypeSchema);
export default OrganizationType;
