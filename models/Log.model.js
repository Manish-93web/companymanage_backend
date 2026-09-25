import mongoose from "mongoose";
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from "mongoose";

const LogSchema = new Schema({
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        required: false, // Optional — Admin-level auth events have no org context
        index: true
    },
    timestamp: {
        type: Date,
        default: Date.now
        // Indexed by the TTL index defined at the bottom of this schema.
    },
    action: {
        type: String,
        enum: [
            "CREATE", "UPDATE", "DELETE",
            "READ",
            "MANUAL_ENTRY", "APPROVE", "REJECT",
            "BULK_CREATE", "BULK_UPDATE",
            "RESET_PASSWORD", "TRANSFER",
            "LOGIN", "LOGOUT", "LOGIN_FAILED",
            "FORGOT_PASSWORD",
            "OVERRIDE",
            "ADMIN_CREATE", "ADMIN_CREATE_RANGE",
            "CREATE_RANGE",
            "APPLY", "CANCEL",
            "DISBURSE", "FORECLOSE",
            // Audited 2026-08-13 against every logAction() call site in controllers/ —
            // these were already in use and silently failing Log validation.
            // See feedback_log_module_enum_sync memory: enum must track every caller.
            "CROSS_ORG_ACTION",
            "CROSS_ORG_MANAGER_ASSIGN", "CROSS_ORG_MANAGER_ORPHAN",
            "CROSS_ORG_MANAGER_APPROVE", "CROSS_ORG_MANAGER_REJECT",
            "REVERSE_TRANSFER",
            "WORKFLOW_ACTION",
            "UPLOAD", "EXPORT",
            "BULK_CREATE_REJECTED", "BULK_DELETE",
            "REPAIR", "ARCHIVE", "VERIFY",
            "CHECK_IN", "CHECK_OUT",
            "IMPERSONATION_START",
            // Added 2026-08-19 — HandleBulkImportVisitReports (VisitSchedule.controller.js)
            // was calling logAction with this action string and silently failing Log
            // validation on every real call (caught during the actual BiggPocket import run).
            "BULK_IMPORT",
        ],
        required: true
    },
    module: {
        type: String,
        enum: [
            "Attendance", "Salary", "Leave",
            "Employee", "HumanResources",
            "Organization", "Department", "Designation",
            "Holiday", "Loan", "Notice", "Shift",
            "Import", "Authentication",
            "WorkingHours", "CompOffRequest", "Request",
            "ClientLocation", "VisitSchedule", "ShiftSchedule", "EmployeeShift",
            "Appraisal", "AppraisalTemplate", "AppraisalCycle", "Incentive",
            "Regularization", "WFHODRequest",
            // Modules added after initial release
            "LeaveBalance",
            "Policy", "PolicyAcknowledgment",
            "Probation",
            "StatutoryConfig",
            "Report",
            "Template",
            "IncomeTaxReport",
            "EmployeeReport", "EmployeeDocument",
            // Letter Template Engine (Docs/LETTER_TEMPLATE_ENGINE_PLAN.md)
            "LetterType", "DocumentBrandProfile", "LetterConfig", "IssuedLetter",
            // Audited 2026-08-13 against every logAction() call site in controllers/ —
            // these were already in use and silently failing Log validation.
            // See feedback_log_module_enum_sync memory: enum must track every caller.
            "Admin", "Resignation", "Candidate", "ApprovalWorkflow", "WorkflowInstance",
            "Arrear", "FullFinalSettlement", "ExitChecklist",
            "HolidayCalendar", "HolidayCalendarAssignment", "RestrictedHolidayOptIn",
            "Interview", "JobApplication", "Job", "JobGrade",
            "Form16Record", "TDSChallan", "LeaveEncashment", "SidebarConfig",
            "Lookup", "ProfileUpdate", "Reimbursement", "ReimbursementCategory",
            "SalaryRevision", "BulkSalaryOnboard", "SalaryCalculation",
            "ShiftSwapGroup", "ShiftSwapRequest", "TaxConfig", "Team", "Tenant",
            "IncentiveType",
            // Performance module Phase B (Docs/APPRAISAL_MODULE_ROADMAP.md §5b) —
            // per-employee goals + continuous feedback / 1:1s.
            "Goal", "ContinuousFeedback",
            // Performance module §5c/§5d/§5e — 360° peer review and improvement plans.
            "PeerReview", "PIP",
            // Engagement layer §5f/§5g — peer recognition and pulse surveys.
            "Kudos", "PulseSurvey",
            // Tier C module 1 — Grievance / Case Management (Docs/GRIEVANCE_MODULE_PLAN.md).
            "Grievance",
            // Tier C module 2 — Asset Management + Helpdesk (Docs/ASSETS_HELPDESK_MODULE_PLAN.md).
            "Asset", "Helpdesk",
            // Biometric device admin actions (Biometric.controller.js) — the config itself
            // (enable/protocol/devices) logs under "Organization" via HandleUpdateOrganization;
            // this covers the dedicated admin endpoints (regenerate key, sync users).
            "Biometric",
        ],
        required: true,
        index: true
    },
    targetId: {
        type: mongoose.Schema.Types.ObjectId,
        required: false // Optional — bulk/auth events may have no single target
    },
    targetModel: {
        type: String,
        required: true
    },
    performedBy: {
        type: mongoose.Schema.Types.ObjectId,
        required: false
    },
    role: {
        type: String,
        enum: ["Admin", "HR", "Owner", "Employee", "Manager", "HR-Admin", "HR-Manager", "HR-HR", "System"],
        required: true
    },
    performedByName: {
        type: String // snapshot of actor name at the time of the action
    },
    performedByEmail: {
        type: String // snapshot of actor email — survives user deletion/rename
    },
    targetName: {
        type: String // snapshot of target's human-readable label — survives target deletion
    },
    ipAddress: {
        type: String
    },
    userAgent: {
        type: String
    },
    outcome: {
        type: String,
        enum: ["success", "failure", "partial"],
        default: "success"
    },
    changes: [{
        field: String,
        oldVal: mongoose.Schema.Types.Mixed,
        newVal: mongoose.Schema.Types.Mixed
    }],
    changesTruncated: {
        type: Boolean,
        default: false // true if `changes` was capped to prevent oversized docs
    },
    description: {
        type: String
    }
}, {
    timestamps: true
});

// Compound indexes for common queries
LogSchema.index({ organizationID: 1, timestamp: -1 });
LogSchema.index({ organizationID: 1, module: 1, timestamp: -1 });
LogSchema.index({ organizationID: 1, action: 1, timestamp: -1 });
LogSchema.index({ module: 1, action: 1, timestamp: -1 }); // for admin global queries

// TTL — drop logs after 2 years. Adjust per compliance needs.
// NOTE: if a non-TTL index on { timestamp } already exists in the live DB
// (from earlier `index: true` on the field), drop it once via
// `db.logs.dropIndex("timestamp_1")` so this TTL index can take over.
LogSchema.index({ timestamp: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 365 * 2 });

export const Log = tenantModel("Log", LogSchema);
