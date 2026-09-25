import mongoose from 'mongoose';
import { tenantModel } from "../utils/modelRegistry.js";
import { Schema } from 'mongoose';

const SidebarItemSchema = new Schema({
    key: { type: String, required: true },
    label: { type: String, required: true },       // custom display label
    visible: { type: Boolean, default: true },       // show/hide
    pinned: { type: Boolean, default: false },       // quick access pin
    order: { type: Number, default: 0 },             // sort order
    platforms: { type: String, enum: ['web', 'mobile', 'both'], default: 'both' } // platform visibility
}, { _id: false });

const SidebarGroupSchema = new Schema({
    key: { type: String, required: true },
    label: { type: String, required: true },         // custom group label (rename)
    visible: { type: Boolean, default: true },        // hide entire group
    order: { type: Number, default: 0 },             // group order
    isCustom: { type: Boolean, default: false },     // user-created custom group
    items: [SidebarItemSchema]
}, { _id: false });

// Generic recursive node — replaces the old 2-level group/item split with a tree of
// arbitrary depth. A node with a non-empty `children` array is a folder (renders as
// an accordion); a node with none is a leaf (renders as a nav link). Self-referencing
// schemas can't inline `children: [SidebarNodeSchema]` in the initial literal (the
// name doesn't exist yet), so it's added via `.add()` after declaration — Mongoose's
// documented pattern for recursive subdocuments.
const SidebarNodeSchema = new Schema({
    key: { type: String, required: true },
    label: { type: String, required: true },
    visible: { type: Boolean, default: true },
    pinned: { type: Boolean, default: false },
    order: { type: Number, default: 0 },
    isCustom: { type: Boolean, default: false },
    platforms: { type: String, enum: ['web', 'mobile', 'both'], default: 'both' }
}, { _id: false });
SidebarNodeSchema.add({ children: { type: [SidebarNodeSchema], default: undefined } });

const CustomLinkSchema = new Schema({
    label: { type: String, required: true },
    url: { type: String, required: true },
    icon: { type: String, default: 'Link' },         // lucide icon name
    openInNewTab: { type: Boolean, default: true },
    order: { type: Number, default: 0 }
}, { _id: false });

const SidebarConfigSchema = new Schema({
    role: {
        type: String,
        enum: ['Admin', 'HR', 'Employee', 'Manager'],
        required: true
    },
    // null = the global/platform-wide template (edited by real Admin, and the
    // fallback for any org tree that hasn't saved its own override). Non-null =
    // the ROOT organization id of an Owner's org tree, letting each tenant tree
    // customize its own sidebar without touching every other tenant sharing
    // this DB (see resolveSidebarOrgScope in Admin.controller.js).
    organizationID: {
        type: Schema.Types.ObjectId,
        ref: 'Organization',
        default: null
    },

    // Personal (per-employee) override identity — both null = the shared org/role
    // default described above; exactly one set = that ONE person's own customized
    // copy of this role's sidebar, layered on top of the same merge-with-defaults
    // pipeline (self-service "Customize My Sidebar", see
    // Docs/SIDEBAR_HOW_IT_WORKS.md §4a). employeeID is a Manager/Employee's own
    // override; hrID is an HR/Owner's. Never both set on the same document.
    employeeID: {
        type: Schema.Types.ObjectId,
        ref: 'Employee',
        default: null
    },
    hrID: {
        type: Schema.Types.ObjectId,
        ref: 'HumanResources',
        default: null
    },
    // Feature 6: Default landing page after login
    defaultPage: { type: String, default: 'dashboard-data' },

    // Feature 9: Default sidebar mode
    defaultSidebarMode: {
        type: String,
        enum: ['expanded', 'collapsed'],
        default: 'expanded'
    },

    // Features 1-7: Groups + items — LEGACY, superseded by `sidebarTree` below. Left
    // declared, read-only: a doc saved before the tree migration still has real data
    // here, and GetSidebarConfig reads it once (if `sidebarTree` is empty) to migrate
    // it forward. Nothing writes to this field anymore.
    groups: [SidebarGroupSchema],

    // Recursive category → group → item tree (or deeper, nothing assumes a fixed
    // depth). Populated from `groups` on first read after this field shipped; saved
    // for real the next time the org uses the Sidebar Config editor.
    sidebarTree: [SidebarNodeSchema],

    // Feature 10: Custom external links
    customLinks: [CustomLinkSchema]
}, {
    timestamps: true
});

// Widened from {role, organizationID} to also include the personal-override identity
// fields — a document with both employeeID and hrID null is still the one shared
// org/role default (unique per role+org, exactly as before); a document with one of
// them set is that one person's own override (unique per role+org+person). See §4a.
SidebarConfigSchema.index({ role: 1, organizationID: 1, employeeID: 1, hrID: 1 }, { unique: true });

export const SidebarConfig = tenantModel('SidebarConfig', SidebarConfigSchema);
