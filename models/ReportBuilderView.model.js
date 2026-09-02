import mongoose from "mongoose";
import { tenantModel } from "../utils/modelRegistry.js";

/**
 * A named, server-side "saved view" for the Executive Insights Report Builder
 * (Docs/CUSTOM_REPORT_BUILDER_HOW_IT_WORKS.md). Mirrors EXACTLY what SmartTable already
 * persists to localStorage per browser (SmartTable.jsx:1482-1490) — deliberately the same
 * shape so loading a saved view into SmartTable needs no translation layer, just seeding
 * localStorage under a per-view persistKey before mount.
 *
 * Deliberately NOT stored here: month/year/period. A view is a *shape* (source + columns +
 * grouping), not a frozen period — it reads whatever period the page's own header filter is
 * set to, same as every other Executive Insights tab.
 */
const ReportBuilderViewSchema = new mongoose.Schema({
    organizationID: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    source: { type: String, required: true }, // one of the Report Builder's source keys (§5)
    // Row-level filters, added after the original plan doc (department/designation filters
    // weren't part of it) — null means "no filter", not "not yet decided". Saved so a named
    // view genuinely reproduces what it showed when saved, e.g. "Late Marks — Sales" doesn't
    // silently forget "Sales" the next time someone opens it.
    departmentID: { type: mongoose.Schema.Types.ObjectId, ref: "Department", default: null },
    designationID: { type: mongoose.Schema.Types.ObjectId, ref: "Designation", default: null },
    columnVisibility: { type: mongoose.Schema.Types.Mixed, default: {} },
    columnOrder: { type: [String], default: [] },
    columnSizing: { type: mongoose.Schema.Types.Mixed, default: {} },
    columnPinning: { type: mongoose.Schema.Types.Mixed, default: { left: [], right: [] } },
    grouping: { type: [String], default: [] },
    sorting: { type: mongoose.Schema.Types.Mixed, default: [] },
    // "Attach fields" (Docs/CUSTOM_REPORT_BUILDER_HOW_IT_WORKS.md §0h) — fields pulled in from
    // one of the OTHER 5 per-employee sources onto this view's own table, merged by employeeID.
    // `fromSource` is one of REPORT_BUILDER_SOURCES; `accessorKey` is that source's own column
    // key (its column def, cell renderer etc. are read live off that source, never duplicated
    // here). Empty for a view that never used this — default, no migration needed.
    attachedFields: {
        type: [{ accessorKey: { type: String, required: true }, fromSource: { type: String, required: true }, _id: false }],
        default: [],
    },
    createdBy: { type: mongoose.Schema.Types.ObjectId, required: true }, // req.userId
    // Phase 3 — scheduled weekly email delivery (Docs/CUSTOM_REPORT_BUILDER_HOW_IT_WORKS.md §5
    // Phase 3). Off by default — nothing sends unless a user explicitly turns this on and adds
    // at least one recipient. `scheduleLastSentAt` is informational only (shown in the UI), the
    // cron's own due-check is scheduleEnabled + scheduleDayOfWeek, not this field.
    scheduleEnabled: { type: Boolean, default: false },
    scheduleDayOfWeek: { type: Number, min: 0, max: 6, default: 1 }, // 0=Sunday..6=Saturday, default Monday
    scheduleRecipients: { type: [String], default: [] },
    scheduleLastSentAt: { type: Date, default: null },
}, { timestamps: true });

export const ReportBuilderView = tenantModel("ReportBuilderView", ReportBuilderViewSchema);
