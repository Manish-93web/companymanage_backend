import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose';

const SalaryJobSchema = new Schema({
    // Who triggered the job
    triggeredBy: {
        type: String, // HR ID or Admin ID
        required: true
    },
    triggerRole: {
        type: String, // 'HR' | 'Admin'
        default: 'HR'
    },

    // What kind of bulk run this is. 'Calculate' generates salaries from attendance;
    // 'Revise' applies HR overrides (LOP days / late-penalty waivers) to salaries that
    // are ALREADY calculated. Both share this record so the progress UI and the
    // /bulk-job-status poller stay one implementation.
    jobType: {
        type: String,
        enum: ['Calculate', 'Revise'],
        default: 'Calculate'
    },

    // Job scope
    month: { type: Number, required: true },
    year: { type: Number, required: true },
    organizationIDs: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Organization' }],

    // Progress tracking
    status: {
        type: String,
        enum: ['Queued', 'Processing', 'Completed', 'Failed', 'PartialSuccess'],
        default: 'Queued'
    },
    totalEmployees: { type: Number, default: 0 },
    processed: { type: Number, default: 0 },   // successful count
    failed: { type: Number, default: 0 },       // failed count
    // Deliberately-untouched rows (Revise jobs only): locked payroll months, which must
    // go through Arrears instead. Not a failure — separated so the UI can say so.
    skipped: { type: Number, default: 0 },

    // Error log for failed employees. Named errorLog, not errors — `errors` is a
    // reserved Mongoose document pathname and collides with its internal validation state.
    errorLog: [{
        employeeID: mongoose.Schema.Types.ObjectId,
        employeeName: String,
        reason: String
    }],

    // Timing
    startedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },

}, { timestamps: true });

// Auto-expire jobs older than 24 hours (keeps DB clean)
SalaryJobSchema.index({ createdAt: 1 }, { expireAfterSeconds: 86400 });

export const SalaryJob = tenantModel('SalaryJob', SalaryJobSchema);
