import mongoose from "mongoose"
import { Employee } from "../models/Employee.model.js"
import { Department } from "../models/Department.model.js"
import { Leave } from "../models/Leave.model.js"
import { Notice } from "../models/Notice.model.js"
import { GenerateRequest, DEVICE_REQUEST_TITLES } from "../models/GenerateRequest.model.js"
import { Organization } from "../models/Organization.model.js"
import { WorkingHours } from "../models/WorkingHours.model.js"
import { ShiftSchedule } from "../models/ShiftSchedule.model.js"
import { buildHolidayIndex } from "../utils/holidayResolver.js"
import { fetchAncestorOrganizationIds } from "../utils/hierarchy.js"
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js"
import { getWeeklyOffTypeForEmployee } from "../utils/weeklyOffs.js"
import { fillDeputedHostFields } from "../utils/deputationVisibility.js"
import { tenantModel } from "../utils/modelRegistry.js"

// Days before expiry at which the warning banner starts showing (≤3 = critical/red).
const SUBSCRIPTION_WARN_DAYS = 7

/**
 * GET subscription status for the logged-in user's org (any authenticated role).
 * Resolves the root org (which anchors plan/limits/expiry) and returns a compact
 * payload the frontend uses to render the Topbar plan chip + an expiry warning banner.
 * Admin tokens (no ORGID) get { isAdmin: true, show: false }.
 */
export const HandleSubscriptionStatus = async (req, res) => {
    try {
        // DigitalBrandAI super-admin has no single org context — nothing to warn about.
        if (req.AdminId || !req.ORGID) {
            return res.status(200).json({ success: true, data: { isAdmin: true, show: false } })
        }

        // Resolve the root org (holds the subscription). Walk up if this org isn't root.
        let rootOrg = await Organization.getCachedById(req.ORGID)
        if (rootOrg && !rootOrg.isRootOrg) {
            const ancestorIds = await fetchAncestorOrganizationIds(req.ORGID)
            for (const aid of ancestorIds) {
                const a = await Organization.getCachedById(aid)
                if (a?.isRootOrg) { rootOrg = a; break }
            }
        }
        if (!rootOrg) {
            return res.status(200).json({ success: true, data: { show: false } })
        }

        const plan = rootOrg.plan || null
        const status = rootOrg.status || 'Active'
        const now = new Date()

        // Effective expiry: trial date while on Trial, else the paid-subscription date.
        const expiryRaw = status === 'Trial' ? rootOrg.trialEndsAt
            : status === 'Active' ? rootOrg.subscriptionExpiresAt
                : (rootOrg.subscriptionExpiresAt || rootOrg.trialEndsAt)
        const expiresAt = expiryRaw ? new Date(expiryRaw) : null
        const daysRemaining = expiresAt
            ? Math.ceil((expiresAt.getTime() - now.getTime()) / 86400000)
            : null

        let show = false
        let severity = 'info'        // info | warning | critical | suspended | expired
        let message = ''

        if (status === 'Suspended') {
            show = true; severity = 'suspended'
            message = 'Your organization account is suspended. Please contact support.'
        } else if (status === 'Expired') {
            show = true; severity = 'expired'
            message = `Your ${plan === 'Trial' ? 'trial' : 'subscription'} has expired. Please renew to avoid losing access.`
        } else if (daysRemaining !== null && daysRemaining <= SUBSCRIPTION_WARN_DAYS) {
            show = true
            severity = daysRemaining <= 3 ? 'critical' : 'warning'
            const label = status === 'Trial' ? 'Trial' : 'Subscription'
            message = daysRemaining <= 0
                ? `${label} expires today. Renew now to keep access.`
                : daysRemaining === 1
                    ? `${label} ends tomorrow. Renew to keep access.`
                    : `${label} ends in ${daysRemaining} days. Renew to keep access.`
        }

        return res.status(200).json({
            success: true,
            data: {
                plan,
                status,
                expiresAt,
                daysRemaining,
                show,
                severity,
                message,
                suspensionPolicy: rootOrg.suspensionPolicy || 'BlockAll'
            }
        })
    } catch (error) {
        // Never break the topbar on a status error — just say "nothing to show".
        return res.status(200).json({ success: true, data: { show: false } })
    }
}

export const HandleHRDashboard = async (req, res) => {
    try {
        // 1. Collect ancestor organization IDs
        const ancestorOrgIDs = [req.ORGID];
        let currentOrg = await Organization.findById(req.ORGID);
        
        while (currentOrg && currentOrg.parentOrganization) {
            ancestorOrgIDs.push(currentOrg.parentOrganization);
            currentOrg = await Organization.findById(currentOrg.parentOrganization);
        }
        
        // 2. Collect descendant organization IDs
        const allowedOrgIDs = [...(await resolveScopedOrgIds(req))]  // own tree ∪ grant — docs/ORG_SCOPE.md
        
        console.log(`[Dashboard] HR ORGID: ${req.ORGID}`);
        console.log(`[Dashboard] Ancestors: ${ancestorOrgIDs}`);
        console.log(`[Dashboard] Allowed Org IDs for Employees: ${allowedOrgIDs}`);

        // Employees: Current + Descendants only (downwards visibility)
        const employeesNum = await Employee.countDocuments({ 
            organizationID: { $in: allowedOrgIDs },
            status: "Active"
        })
        
        // Departments: Ancestors + Current + Descendants (full hierarchy visibility)
        const departments = await Department.countDocuments({ 
            $or: [
                // allowedOrgIDs already covers own org + descendants + any explicitly granted
                // org; ancestors are unioned on top for full-hierarchy department visibility.
                { organizationID: { $in: [...ancestorOrgIDs, ...allowedOrgIDs] } },
                { isSystemDefault: true }
            ]
        })
        
        // Leaves: Current + Descendants only
        const leaves = await Leave.countDocuments({ organizationID: { $in: allowedOrgIDs } })
        
        // Requests: Current + Descendants only (excludes device registry requests, which have their own page)
        const requestes = await GenerateRequest.countDocuments({
            organizationID: { $in: allowedOrgIDs },
            category: { $ne: "Device" },
            requesttitle: { $nin: DEVICE_REQUEST_TITLES }
        })
        
        // Notices: Current + Descendants only
        const notices = await Notice.find({ organizationID: { $in: allowedOrgIDs } }).sort({ createdAt: -1 }).limit(10).populate("createdby", "firstname lastname")

        // Calculate organization count (excluding self)
        // `descendants` no longer exists (Phase 2D replaced the req.ORGID walk with
        // resolveScopedOrgIds). allowedOrgIDs includes the caller's OWN org, so subtract it to
        // keep the original "excluding self" meaning.
        const organizationsCount = Math.max(0, allowedOrgIDs.length - 1);

        // --- Weekly Offs Calculation ---
        const today = new Date();
        
        // Define today's range for shift schedule checks
        const todayStart = new Date(today);
        todayStart.setHours(0, 0, 0, 0);
        const todayEnd = new Date(today);
        todayEnd.setHours(23, 59, 59, 999);

        // Fetch all active employees in allowed organizations
        const allEmployees = await Employee.find({
            organizationID: { $in: allowedOrgIDs },
            status: "Active"
        })
        .select("_id firstname lastname empCode organizationID weeklyOffs weeklyOffVersions department designation workLocation contactnumber")
        .populate("department", "name")
        .populate("designation", "name")
        .populate("organizationID", "name");
        await fillDeputedHostFields(allEmployees);

        // Fetch WorkingHours configs for these organizations
        const workingHoursConfigs = await WorkingHours.find({ 
            organizationID: { $in: [...allowedOrgIDs, ...ancestorOrgIDs] },
            isActive: true 
        });

        // Fetch Today's ShiftSchedules for these employees to check for overrides
        const shiftSchedules = await ShiftSchedule.find({
            employeeID: { $in: allEmployees.map(e => e._id) },
            date: { $gte: todayStart, $lte: todayEnd }
        });

        // Today's holidays — resolved per EMPLOYEE (department/designation/location
        // calendars), not per org.
        const holidayIndex = await buildHolidayIndex(allEmployees, todayStart, todayEnd);
        const shiftScheduleMap = new Map(shiftSchedules.map(s => [s.employeeID.toString(), s]));

        const weeklyOffEmployeesList = [];

        for (const emp of allEmployees) {
            const empIDStr = emp._id.toString();
            const orgIDStr = emp.organizationID?._id?.toString() || emp.organizationID?.toString();

            // 1. Check ShiftSchedule Override (Highest Priority)
            const schedule = shiftScheduleMap.get(empIDStr);
            if (schedule) {
                if (schedule.type === "WeeklyOff") {
                    weeklyOffEmployeesList.push(emp);
                    continue;
                } else if (schedule.type === "Shift" || schedule.type === "Holiday" || schedule.type === "Leave") {
                    // If it's explicitly a shift, leave, or holiday, it's NOT a weekly off even if it matches the day
                    continue;
                }
            }

            // Skip if today is a holiday for THIS employee (holidays take precedence over weekly off)
            if (holidayIndex.holidayOn(emp._id, today)) continue;

            // Find closest org config (self then ancestors)
            let config = workingHoursConfigs.find(c => c.organizationID.toString() === orgIDStr);
            if (!config) {
                // Hierarchical fallback search
                for (const ancestorID of ancestorOrgIDs) {
                    config = workingHoursConfigs.find(c => c.organizationID.toString() === ancestorID.toString());
                    if (config) break;
                }
            }

            // Employee-specific rules (effective-dated) exclusive when set, else org config.
            if (getWeeklyOffTypeForEmployee(today, emp, config) === "Full") {
                weeklyOffEmployeesList.push(emp);
            }
        }

        return res.status(200).json({ 
            success: true, 
            data: { 
                employees: employeesNum, 
                departments: departments, 
                leaves: leaves, 
                requestes: requestes, 
                notices: notices, 
                organizations: organizationsCount,
                weeklyOffsCount: weeklyOffEmployeesList.length,
                weeklyOffEmployees: weeklyOffEmployeesList
            } 
        })
    }
    catch (error) {
        return res.status(500).json({ success: false, error: error, message: "Internal server error" })
    }
}

// ── Dashboard Customization (My Default / Saved Views / Org Template) ──
// See Docs/DASHBOARD_HOW_IT_WORKS.md. Inline schemas — same lightweight pattern as
// TourCompletion in AppNotification.controller.js. tenantModel keeps a dedicated
// tenant's data in its own DB.
const DashboardWidgetConfigSchema = new mongoose.Schema({
    id: { type: String, required: true },
    visible: { type: Boolean, default: true },
    order: { type: Number, default: 0 },
    size: { type: String, enum: ['sm', 'md', 'lg'], default: 'sm' }
}, { _id: false })

// A user's personal saved view — they can have several (named), one active at a time.
// No saved view active for a dashboardKey === "My Default" (nothing stored, not a row
// with mode:'default' — that ambiguity was the old design's weak point).
const DashboardViewSchema = new mongoose.Schema({
    user: { type: mongoose.Schema.Types.ObjectId, required: true },
    userType: { type: String, required: true },
    dashboardKey: { type: String, required: true }, // 'admin' | 'hr' | 'manager'
    name: { type: String, required: true, trim: true, maxlength: 40 },
    mode: { type: String, enum: ['lightweight', 'heavy'], required: true },
    widgets: [DashboardWidgetConfigSchema],
    isActive: { type: Boolean, default: false }
}, { timestamps: true })
DashboardViewSchema.index({ user: 1, userType: 1, dashboardKey: 1 })
const DashboardView = tenantModel("DashboardView", DashboardViewSchema)

// An org-wide default an Owner/HR (or a Manager, for the manager dashboard) publishes
// for everyone else in that exact organizationID who hasn't personally customized.
// Admin dashboard has no org context, so templates only apply to 'hr' and 'manager'.
const DashboardTemplateSchema = new mongoose.Schema({
    organizationID: { type: mongoose.Schema.Types.ObjectId, required: true },
    dashboardKey: { type: String, required: true },
    mode: { type: String, enum: ['lightweight', 'heavy'], required: true },
    widgets: [DashboardWidgetConfigSchema],
    publishedBy: { type: mongoose.Schema.Types.ObjectId },
    publishedByType: { type: String }
}, { timestamps: true })
DashboardTemplateSchema.index({ organizationID: 1, dashboardKey: 1 }, { unique: true })
const DashboardTemplate = tenantModel("DashboardTemplate", DashboardTemplateSchema)

// Supports both VerifyHRorAdminToken (req.AdminId/HRid/EMid) and VerifyToken (req.userId/userType) shapes.
const getUserFromReq = (req) => {
    if (req.AdminId) return { userId: req.AdminId, userType: "Admin" }
    if (req.HRid) return { userId: req.HRid, userType: "HumanResources" }
    if (req.EMid) return { userId: req.EMid, userType: "Employee" }
    if (req.userId && req.userType) {
        const typeMap = { Admin: "Admin", HR: "HumanResources", HumanResources: "HumanResources", Employee: "Employee" }
        return { userId: req.userId, userType: typeMap[req.userType] || req.userType }
    }
    return null
}

const asLayout = (doc) => doc ? { mode: doc.mode, widgets: doc.widgets } : null

// GET /api/v1/dashboard/views/:dashboardKey — this user's saved views + the org
// template (if any) + the effective layout to actually render (active view, else the
// org template, else null meaning "render My Default").
export const HandleGetDashboardViews = async (req, res) => {
    try {
        const user = getUserFromReq(req)
        if (!user) return res.status(401).json({ success: false, message: "Unauthorized" })

        const { dashboardKey } = req.params
        const views = await DashboardView.find({ user: user.userId, userType: user.userType, dashboardKey })
            .sort({ createdAt: 1 }).lean()

        const activeView = views.find(v => v.isActive) || null

        let orgTemplate = null
        if (req.ORGID && dashboardKey !== "admin") {
            orgTemplate = await DashboardTemplate.findOne({ organizationID: req.ORGID, dashboardKey }).lean()
        }

        const effectiveLayout = asLayout(activeView) || asLayout(orgTemplate)

        return res.status(200).json({
            success: true,
            data: {
                views: views.map(v => ({ _id: v._id, name: v.name, mode: v.mode, isActive: v.isActive })),
                activeViewId: activeView?._id || null,
                effectiveLayout,
                orgTemplate: orgTemplate ? { mode: orgTemplate.mode, widgets: orgTemplate.widgets, publishedBy: orgTemplate.publishedBy } : null
            }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// POST /api/v1/dashboard/views/:dashboardKey — save the current draft as a NEW named
// view and make it active.
export const HandleCreateDashboardView = async (req, res) => {
    try {
        const user = getUserFromReq(req)
        if (!user) return res.status(401).json({ success: false, message: "Unauthorized" })

        const { dashboardKey } = req.params
        const { name, mode, widgets } = req.body
        if (!name?.trim()) return res.status(400).json({ success: false, message: "A view name is required" })
        if (!['lightweight', 'heavy'].includes(mode)) return res.status(400).json({ success: false, message: "Invalid mode" })

        await DashboardView.updateMany({ user: user.userId, userType: user.userType, dashboardKey }, { isActive: false })
        const created = await DashboardView.create({
            user: user.userId, userType: user.userType, dashboardKey,
            name: name.trim(), mode, widgets: Array.isArray(widgets) ? widgets : [], isActive: true
        })

        return res.status(200).json({ success: true, message: `View "${created.name}" saved`, data: { _id: created._id, name: created.name, mode: created.mode } })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// PUT /api/v1/dashboard/views/:dashboardKey/:viewId — update an existing view in place
// (re-save the currently active view, or rename it).
export const HandleUpdateDashboardView = async (req, res) => {
    try {
        const user = getUserFromReq(req)
        if (!user) return res.status(401).json({ success: false, message: "Unauthorized" })

        const { dashboardKey, viewId } = req.params
        const { name, mode, widgets } = req.body
        const update = {}
        if (name?.trim()) update.name = name.trim()
        if (mode) {
            if (!['lightweight', 'heavy'].includes(mode)) return res.status(400).json({ success: false, message: "Invalid mode" })
            update.mode = mode
        }
        if (Array.isArray(widgets)) update.widgets = widgets

        const updated = await DashboardView.findOneAndUpdate(
            { _id: viewId, user: user.userId, userType: user.userType, dashboardKey },
            update,
            { new: true }
        )
        if (!updated) return res.status(404).json({ success: false, message: "View not found" })

        return res.status(200).json({ success: true, message: "View saved", data: { _id: updated._id, name: updated.name, mode: updated.mode } })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// POST /api/v1/dashboard/views/:dashboardKey/:viewId/activate — switch which saved view is active.
export const HandleActivateDashboardView = async (req, res) => {
    try {
        const user = getUserFromReq(req)
        if (!user) return res.status(401).json({ success: false, message: "Unauthorized" })

        const { dashboardKey, viewId } = req.params
        const target = await DashboardView.findOne({ _id: viewId, user: user.userId, userType: user.userType, dashboardKey })
        if (!target) return res.status(404).json({ success: false, message: "View not found" })

        await DashboardView.updateMany({ user: user.userId, userType: user.userType, dashboardKey }, { isActive: false })
        target.isActive = true
        await target.save()

        return res.status(200).json({ success: true, message: `Switched to "${target.name}"`, data: asLayout(target) })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// POST /api/v1/dashboard/views/:dashboardKey/deactivate — "Reset to My Default" without
// deleting any saved view; just marks all inactive.
export const HandleDeactivateDashboardView = async (req, res) => {
    try {
        const user = getUserFromReq(req)
        if (!user) return res.status(401).json({ success: false, message: "Unauthorized" })

        const { dashboardKey } = req.params
        await DashboardView.updateMany({ user: user.userId, userType: user.userType, dashboardKey }, { isActive: false })
        return res.status(200).json({ success: true, message: "Reverted to My Default" })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// DELETE /api/v1/dashboard/views/:dashboardKey/:viewId — delete a saved view.
export const HandleDeleteDashboardView = async (req, res) => {
    try {
        const user = getUserFromReq(req)
        if (!user) return res.status(401).json({ success: false, message: "Unauthorized" })

        const { dashboardKey, viewId } = req.params
        await DashboardView.deleteOne({ _id: viewId, user: user.userId, userType: user.userType, dashboardKey })
        return res.status(200).json({ success: true, message: "View deleted" })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// PUT /api/v1/dashboard/template/:dashboardKey — publish this user's current draft as
// the org-wide default for their own organizationID (self-scoped by req.ORGID — Admin
// has none, so this 400s for the 'admin' dashboard, which has no org template concept).
export const HandlePublishDashboardTemplate = async (req, res) => {
    try {
        const user = getUserFromReq(req)
        if (!user) return res.status(401).json({ success: false, message: "Unauthorized" })
        if (!req.ORGID) return res.status(400).json({ success: false, message: "No organization context to publish a template for" })

        const { dashboardKey } = req.params
        const { mode, widgets } = req.body
        if (!['lightweight', 'heavy'].includes(mode)) return res.status(400).json({ success: false, message: "Invalid mode" })

        await DashboardTemplate.findOneAndUpdate(
            { organizationID: req.ORGID, dashboardKey },
            { mode, widgets: Array.isArray(widgets) ? widgets : [], publishedBy: user.userId, publishedByType: user.userType },
            { upsert: true }
        )
        return res.status(200).json({ success: true, message: "Published as the organization default" })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// DELETE /api/v1/dashboard/template/:dashboardKey — unpublish the org default. Anyone
// in that org without a personal active view falls back to the hardcoded My Default.
export const HandleUnpublishDashboardTemplate = async (req, res) => {
    try {
        const user = getUserFromReq(req)
        if (!user) return res.status(401).json({ success: false, message: "Unauthorized" })
        if (!req.ORGID) return res.status(400).json({ success: false, message: "No organization context" })

        const { dashboardKey } = req.params
        await DashboardTemplate.deleteOne({ organizationID: req.ORGID, dashboardKey })
        return res.status(200).json({ success: true, message: "Organization default removed" })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}