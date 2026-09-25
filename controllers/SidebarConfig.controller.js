/**
 * SidebarConfig.controller.js
 *
 * Extracted verbatim from Admin.controller.js (2026-09-10) — the sidebar-configuration
 * feature (per-role default trees, org/personal override resolution, and the self-heal
 * merge pipeline) had grown into a self-contained ~1,100-line section of that file.
 * Moved here as its own controller so it can be read/maintained without paging through
 * a 12,000+ line file. Pure move, no functional changes — done via a one-time script
 * (read-only on the source) so no code passed through manual retyping.
 *
 * A dormant, unwired copy of this same code is intentionally still left in place inside
 * Admin.controller.js's "SIDEBAR CONFIGURATION" section (kept as a legacy reference /
 * rollback point per explicit instruction, not because anything still calls it — the
 * live routes now import GetSidebarConfig / UpdateSidebarConfig /
 * restrictSidebarConfigRoleAccess from THIS file; see Admin.route.js). See
 * Docs/SIDEBAR_HOW_IT_WORKS.md.
 */
import { Organization } from "../models/Organization.model.js"
import { Employee } from "../models/Employee.model.js"
import { HumanResources } from "../models/HR.model.js"
import { WorkingHours } from "../models/WorkingHours.model.js"
import { SidebarConfig } from "../models/SidebarConfig.model.js"
import { fetchEntireTreeIds } from "../utils/hierarchy.js"
import { logAction } from "../utils/logger.js"
import { resolvePlanForOrg, planFeature, planFeatureDefault } from "../utils/planDefaults.js"
import { getModuleToggle, getByPath } from "../utils/orgFeatureToggles.js"
import { FEATURE_REGISTRY } from "../config/planRegistry.js"

// ─────────────────────────────────────────────
// SIDEBAR CONFIGURATION
// ─────────────────────────────────────────────

/** Default sidebar groups/items for each role */
// Product documentation link injected into every role's sidebar (under "Links").
// Editable per-org via the Sidebar Config UI; matched by URL so renames/reorders are preserved.
// Served in-app at /docs (same domain) — no separate docs subdomain.
const DEFAULT_DOCS_LINK = { label: 'Docs', url: '/docs', openInNewTab: true, order: 0 };
// Older docs URLs to migrate away from when merging existing org configs (avoids a duplicate Docs link).
const LEGACY_DOCS_URLS = ['https://document.hrms.kuexa.com'];

const DEFAULT_SIDEBAR_CONFIGS = {
    Admin: {
        defaultPage: 'dashboard-data',
        defaultSidebarMode: 'expanded',
        customLinks: [{ ...DEFAULT_DOCS_LINK }],
        groups: [
            {
                key: 'main', label: 'Main', visible: true, order: 0,
                items: [
                    { key: 'dashboard', label: 'Dashboard', visible: true, pinned: false, order: 0 },
                    // Every module's day-to-day action on one screen — pinned by default so it
                    // surfaces in the Quick Access strip immediately. Gated per-card inside the
                    // page itself, not here (see QuickActionsHubPage.jsx).
                    { key: 'quick-actions', label: 'Quick Actions', visible: true, pinned: false, order: 0.5 },
                ]
            },
            {
                key: 'organization', label: 'Organization', visible: true, order: 1,
                items: [
                    { key: 'organizations', label: 'Organizations', visible: true, pinned: false, order: 0 },
                    // Admin-only for now; the page itself is gated on ORG_MANAGE so it can be
                    // opened up to Owner accounts later without touching this default.
                    { key: 'owners', label: 'Owners', visible: true, pinned: false, order: 0.2 },
                    { key: 'company-profile', label: 'Organization', visible: true, pinned: false, order: 0.5 },
                    { key: 'organization-types', label: 'Org Types', visible: true, pinned: false, order: 1 },
                    { key: 'departments', label: 'Departments', visible: true, pinned: false, order: 2 },
                    { key: 'designations', label: 'Designations', visible: true, pinned: false, order: 3 },
                    { key: 'job-grades', label: 'Job Grades', visible: true, pinned: false, order: 4 },
                    { key: 'working-hours', label: 'Working Hours', visible: true, pinned: false, order: 5 },
                    { key: 'weekly-offs', label: 'Weekly Offs', visible: true, pinned: false, order: 6 },
                    { key: 'holidays', label: 'Holidays', visible: true, pinned: false, order: 7 },
                ]
            },
            {
                key: 'employees', label: 'Employees', visible: true, order: 2,
                items: [
                    { key: 'employees', label: 'Employees', visible: true, pinned: false, order: 0 },
                    { key: 'assign-managers', label: 'Assign Managers', visible: true, pinned: false, order: 1 },
                    { key: 'teams', label: 'Teams', visible: true, pinned: false, order: 2 },
                    { key: 'teams-import', label: 'Bulk Team Import', visible: true, pinned: false, order: 3 },
                    { key: 'hr-users', label: 'HR Users', visible: true, pinned: false, order: 4 },
                    { key: 'probation', label: 'Probation', visible: true, pinned: false, order: 5 },
                ]
            },
            {
                key: 'employee-lifecycle', label: 'Employee Lifecycle', visible: true, order: 2.2,
                items: [
                    { key: 'deputations', label: 'Deputations', visible: true, pinned: false, order: 0 },
                    { key: 'employee-transfer', label: 'Employee Transfer', visible: true, pinned: false, order: 1 },
                    { key: 'resignations', label: 'Resignations', visible: true, pinned: false, order: 2 },
                    { key: 'reporting-graph', label: 'Reporting Graph', visible: true, pinned: false, order: 3 },
                            { key: 'org-chart', label: 'Org Chart', visible: true, pinned: false, order: 3.5 },
                    { key: 'cross-org-approvals', label: 'Cross-Org Approvals', visible: true, pinned: false, order: 4 },
                    { key: 'profile-update-requests', label: 'Profile Update Requests', visible: true, pinned: false, order: 5 },
                ]
            },
            {
                key: 'recruitment', label: 'Recruitment', visible: true, order: 2.5,
                items: [
                    { key: 'recruitment-dashboard', label: 'Recruitment Dashboard', visible: true, pinned: false, order: 0 },
                    { key: 'recruitment-jobs', label: 'Job Postings', visible: true, pinned: false, order: 1 },
                    { key: 'recruitment-pipeline', label: 'Applicant Pipeline', visible: true, pinned: false, order: 2 },
                    { key: 'recruitment-talent-pool', label: 'Talent Pool', visible: true, pinned: false, order: 3 },
                ]
            },
            {
                key: 'payroll', label: 'Payroll', visible: true, order: 3,
                items: [
                    { key: 'salary-sets', label: 'Salary Sets', visible: true, pinned: false, order: 0 },
                    { key: 'salaries', label: 'Salaries', visible: true, pinned: false, order: 1 },
                    { key: 'salary-calculation', label: 'Salary Calc.', visible: true, pinned: false, order: 2 },
                    { key: 'send-payslips', label: 'Send Payslips', visible: true, pinned: false, order: 2.5 },
                    { key: 'salary-revisions', label: 'Salary Revisions', visible: true, pinned: false, order: 3 },
                    { key: 'arrears', label: 'Arrears', visible: true, pinned: false, order: 4 },
                    { key: 'loans', label: 'Loans', visible: true, pinned: false, order: 5 },
                    { key: 'reimbursements', label: 'Reimbursements', visible: true, pinned: false, order: 6 },
                    { key: 'daily-incentive-log', label: 'Daily Incentive Log', visible: true, pinned: false, order: 6.5 },
                    { key: 'bank-file-export', label: 'Bank File Export', visible: true, pinned: false, order: 7 },
                ]
            },
            {
                key: 'payroll-settings', label: 'Payroll Settings', visible: true, order: 3.2,
                items: [
                    { key: 'statutory-config', label: 'Statutory Config', visible: true, pinned: false, order: 0 },
                    { key: 'statutory-calculator', label: 'Statutory Calculator', visible: true, pinned: false, order: 0.5 },
                    { key: 'tax-config', label: 'Tax Configuration', visible: true, pinned: false, order: 1 },
                    { key: 'tax-declarations', label: 'Tax Declarations', visible: true, pinned: false, order: 2 },
                    { key: 'payslip-settings', label: 'Payslip Settings', visible: true, pinned: false, order: 3 },
                    // Moved out of the old standalone "Templates" group: it authors the
                    // payslip/tax-slip templates that `PayslipConfig` selects from, and it
                    // no longer lists letter designs at all (those are Letter Types →
                    // Design). Order 3.5, not 4, so the merge cannot collide with a stored
                    // 'reimbursement-categories'. See Docs/LETTERS_AUTOMATION_AND_TEMPLATES_PLAN.md §1.
                    { key: 'templates', label: 'Payslip Templates', visible: true, pinned: false, order: 3.5 },
                    { key: 'reimbursement-categories', label: 'Reim. Categories', visible: true, pinned: false, order: 4 },
                    { key: 'incentive-types', label: 'Incentive Types', visible: true, pinned: false, order: 5 },
                ]
            },
            {
                key: 'appraisal', label: 'Appraisal', visible: true, order: 4,
                items: [
                    { key: 'appraisal-templates', label: 'Templates', visible: true, pinned: false, order: 0 },
                    { key: 'appraisal-cycles', label: 'Cycles', visible: true, pinned: false, order: 1 },
                    { key: 'appraisals', label: 'Appraisals', visible: true, pinned: false, order: 2 },
                    { key: 'appraisal-reports', label: 'Reports', visible: true, pinned: false, order: 3 },
                ]
            },
            {
                key: 'attendance', label: 'Attendance', visible: true, order: 5,
                items: [
                    { key: 'attendances', label: 'Attendances', visible: true, pinned: false, order: 0 },
                    { key: 'attendance-approvals', label: 'Attd Approvals', visible: true, pinned: false, order: 1 },
                    { key: 'wfh-od-requests', label: 'WFH / OD Requests', visible: true, pinned: false, order: 2 },
                    { key: 'regularization-requests', label: 'Regularization', visible: true, pinned: false, order: 3 },
                    { key: 'attendance-scheduler', label: 'Attendance Calendar', visible: true, pinned: false, order: 4 },
                ]
            },
            {
                key: 'attendance-tracking', label: 'Attendance Tracking', visible: true, order: 5.2,
                items: [
                    { key: 'visit-reports', label: 'Visit Reports', visible: true, pinned: false, order: 0 },
                    { key: 'client-locations', label: 'Geo-fence Zones', visible: true, pinned: false, order: 1 },
                    { key: 'live-tracking', label: 'Live Tracking', visible: true, pinned: false, order: 2 },
                    { key: 'attendance-heatmap', label: 'Attendance Heatmap', visible: true, pinned: false, order: 3 },
                    { key: 'biometric-devices', label: 'Biometric Devices', visible: true, pinned: false, order: 4 },
                ]
            },
            {
                key: 'workflow-engine', label: 'Approvals', visible: true, order: 5.5,
                items: [
                    { key: 'approval-flows', label: 'Approval Flows', visible: true, pinned: false, order: 0 },
                ]
            },
            {
                key: 'leaves', label: 'Leaves', visible: true, order: 6,
                items: [
                    { key: 'leave-types', label: 'Leave Types', visible: true, pinned: false, order: 0 },
                    { key: 'leave-plans', label: 'Leave Plans', visible: true, pinned: false, order: 1 },
                    { key: 'leaves', label: 'Leaves', visible: true, pinned: false, order: 2 },
                    { key: 'leave-balances', label: 'Leave Balances', visible: true, pinned: false, order: 3 },
                    { key: 'leave-adjustments', label: 'Leave Adjustments', visible: true, pinned: false, order: 4 },
                    { key: 'leave-bulk-workspace', label: 'Leave Bulk Workspace', visible: true, pinned: false, order: 4.5 },
                    { key: 'lookups', label: 'Lookups', visible: true, pinned: false, order: 5 },
                ]
            },
            {
                key: 'shifts', label: 'Shifts', visible: true, order: 7,
                items: [
                    { key: 'shift-management', label: 'Shifts', visible: true, pinned: false, order: 0 },
                    { key: 'shift-assignment', label: 'Assign Shifts', visible: true, pinned: false, order: 1 },
                    { key: 'shift-schedule', label: 'Shift Schedule', visible: true, pinned: false, order: 2 },
                    { key: 'shift-swap', label: 'Shift Swaps', visible: true, pinned: false, order: 3 },
                    { key: 'bulk-weekly-off', label: 'Bulk Weekly Off', visible: true, pinned: false, order: 4 },
                ]
            },
            {
                key: 'communication', label: 'Communication', visible: true, order: 8,
                items: [
                    { key: 'requests', label: 'Requests', visible: true, pinned: false, order: 0 },
                    { key: 'comp-off-requests', label: 'Comp-Off Requests', visible: true, pinned: false, order: 1 },
                    { key: 'device-requests', label: 'Device Requests', visible: true, pinned: false, order: 2 },
                    { key: 'notices', label: 'Notices', visible: true, pinned: false, order: 3 },
                ]
            },
            {
                key: 'policies', label: 'Policies', visible: true, order: 9,
                items: [
                    { key: 'policies', label: 'Company Policies', visible: true, pinned: false, order: 0 },
                ]
            },
            {
                // PHASE-GATED: the Letters module's backend (types, letterheads, config,
                // issuance models) shipped in Phase 1, but its PAGES land in Phase 2/3.
                // There is no catch-all route in the frontend router, so a visible item
                // here renders the full-screen error page rather than a 404. An item is
                // therefore flipped visible ONLY once its route exists.
                // Phase 2 shipped types/letterheads/settings; Phase 3 shipped the issuing
                // pages, so every item here now has a route.
                // See Docs/LETTER_TEMPLATE_ENGINE_PLAN.md Phase 2/3.
                key: 'letters', label: 'Letters & Documents', visible: true, order: 10.5,
                items: [
                    // 'letters-gallery' ("Your Letters") was REMOVED on 2026-08-18. It listed
                    // the 41 shipped letter types as though the company had authored them,
                    // identically for every company — and those types are gone (see
                    // scripts/deleteSystemLetterTypes.js). Stored sidebars still holding the
                    // key are pruned by RETIRED_ITEM_KEYS in the merge below.
                    { key: 'letters-issued', label: 'Issued Letters', visible: true, pinned: false, order: 0 },
                    { key: 'letters-issue', label: 'Issue Letter', visible: true, pinned: false, order: 1 },
                    // Order 1.5, not 2: for a tenant with a SAVED sidebar the merge injects
                    // only this missing item and leaves the stored orders alone, so reusing
                    // 2 would collide with their stored 'letters-types'.
                    { key: 'letters-bulk', label: 'Bulk Issue', visible: true, pinned: false, order: 1.5 },
                    { key: 'letters-types', label: 'Letter Types', visible: true, pinned: false, order: 2 },
                    // Order 2.5 for the same reason as 'letters-bulk' above: a tenant with a
                    // SAVED sidebar receives only this injected item, so a whole number would
                    // collide with their stored 'letters-brand-profiles'.
                    { key: 'letters-automation', label: 'Automation', visible: true, pinned: false, order: 2.5 },
                    { key: 'letters-brand-profiles', label: 'Letterheads', visible: true, pinned: false, order: 3 },
                    { key: 'letters-settings', label: 'Letter Settings', visible: true, pinned: false, order: 4 },
                ]
            },
            {
                key: 'system', label: 'System', visible: true, order: 11,
                items: [
                    { key: 'logs', label: 'Audit Logs', visible: true, pinned: false, order: 0 },
                    { key: 'sidebar-config', label: 'Sidebar Config', visible: true, pinned: false, order: 1 },
                    { key: 'announcements', label: 'Announcements', visible: true, pinned: false, order: 2 },
                    { key: 'access-control', label: 'Access Control', visible: true, pinned: false, order: 3 },
                    { key: 'plans', label: 'Plans & Subscriptions', visible: true, pinned: false, order: 4 },
                ]
            },
            {
                key: 'reports', label: 'Reports', visible: true, order: 12,
                items: [
                    { key: 'shift-reports', label: 'Shift Reports', visible: true, pinned: false, order: 0 },
                    { key: 'hr-reports', label: 'HR Reports', visible: true, pinned: false, order: 1 },
                    { key: 'attendance-reports', label: 'Attendance Reports', visible: true, pinned: false, order: 2 },
                    { key: 'employee-report', label: 'Employee Report', visible: true, pinned: false, order: 3 },
                    { key: 'employee-master', label: 'Employee Master', visible: true, pinned: false, order: 4 },
                    { key: 'income-tax-report', label: 'Income Tax Reports', visible: true, pinned: false, order: 5 },
                    { key: 'statutory-reports', label: 'Statutory Reports', visible: true, pinned: false, order: 6 },
                    { key: 'probation-reports', label: 'Probation Reports', visible: true, pinned: false, order: 7 },
                    { key: 'salary-reports', label: 'Salary Reports', visible: true, pinned: false, order: 8 },
                ]
            },
            {
                // Owner/Top-Management-only dashboards — deliberately its own group,
                // never inside 'reports'. Gated by EXEC_INSIGHTS_VIEW (bundled only into
                // the Owner super-role) AND the org's own executiveInsightsEnabled toggle
                // (config/planRegistry.js). See Docs/EXECUTIVE_INSIGHTS_MODULE_PLAN.md.
                key: 'executive-insights', label: 'Executive Insights', visible: true, order: 13,
                items: [
                    { key: 'executive-insights', label: 'Executive Insights', visible: true, pinned: false, order: 0 },
                ]
            },
        ],
        // Recursive category → group → item tree (see Docs/SIDEBAR_HOW_IT_WORKS.md §2a).
        // Existing group keys/items above are reused unchanged, one level deeper under
        // 6 new category folders; `dashboard` is promoted to a bare top-level leaf.
        // GetSidebarConfig migrates a legacy stored `groups`-only doc into this shape
        // the first time it's read.
        sidebarTree: [
            { key: 'dashboard', label: 'Dashboard', visible: true, pinned: false, order: 0 },
            { key: 'quick-actions', label: 'Quick Actions', visible: true, pinned: false, order: 0.5 },
            {
                key: 'core-hr', label: 'Core HR', visible: true, order: 1,
                children: [
                    {
                        key: 'employees', label: 'Employee Directory', visible: true, order: 0,
                        children: [
                            { key: 'employees', label: 'Employees', visible: true, pinned: false, order: 0 },
                            { key: 'employee-bulk-workspace', label: 'Employee Bulk Workspace', visible: true, pinned: false, order: 0.5 },
                            { key: 'assign-managers', label: 'Assign Managers', visible: true, pinned: false, order: 1 },
                            { key: 'teams', label: 'Teams', visible: true, pinned: false, order: 2 },
                            { key: 'teams-import', label: 'Bulk Team Import', visible: true, pinned: false, order: 3 },
                            { key: 'hr-users', label: 'HR Users', visible: true, pinned: false, order: 4 },
                            { key: 'probation', label: 'Probation', visible: true, pinned: false, order: 5 },
                        ]
                    },
                    {
                        key: 'employee-lifecycle', label: 'Lifecycle', visible: true, order: 1,
                        children: [
                            { key: 'deputations', label: 'Deputations', visible: true, pinned: false, order: 0 },
                            { key: 'employee-transfer', label: 'Employee Transfer', visible: true, pinned: false, order: 1 },
                            { key: 'resignations', label: 'Resignations', visible: true, pinned: false, order: 2 },
                            { key: 'reporting-graph', label: 'Reporting Graph', visible: true, pinned: false, order: 3 },
                            { key: 'org-chart', label: 'Org Chart', visible: true, pinned: false, order: 3.5 },
                            { key: 'cross-org-approvals', label: 'Cross-Org Approvals', visible: true, pinned: false, order: 4 },
                            { key: 'profile-update-requests', label: 'Profile Update Requests', visible: true, pinned: false, order: 5 },
                        ]
                    },
                    {
                        key: 'recruitment', label: 'Recruitment & ATS', visible: true, order: 2,
                        children: [
                            { key: 'recruitment-dashboard', label: 'Recruitment Dashboard', visible: true, pinned: false, order: 0 },
                            { key: 'recruitment-jobs', label: 'Job Postings', visible: true, pinned: false, order: 1 },
                            { key: 'recruitment-pipeline', label: 'Applicant Pipeline', visible: true, pinned: false, order: 2 },
                            { key: 'recruitment-talent-pool', label: 'Talent Pool', visible: true, pinned: false, order: 3 },
                        ]
                    },
                    {
                        key: 'letters', label: 'Document & Letter Templates', visible: true, order: 3,
                        children: [
                            { key: 'letters-issued', label: 'Issued Letters', visible: true, pinned: false, order: 0 },
                            { key: 'letters-issue', label: 'Issue Letter', visible: true, pinned: false, order: 1 },
                            { key: 'letters-bulk', label: 'Bulk Issue', visible: true, pinned: false, order: 1.5 },
                            { key: 'letters-types', label: 'Letter Types', visible: true, pinned: false, order: 2 },
                            { key: 'letters-automation', label: 'Automation', visible: true, pinned: false, order: 2.5 },
                            { key: 'letters-brand-profiles', label: 'Letterheads', visible: true, pinned: false, order: 3 },
                            { key: 'letters-settings', label: 'Letter Settings', visible: true, pinned: false, order: 4 },
                        ]
                    },
                ]
            },
            {
                key: 'time-leave', label: 'Time & Leave', visible: true, order: 2,
                children: [
                    {
                        key: 'attendance', label: 'Attendance', visible: true, order: 0,
                        children: [
                            { key: 'attendances', label: 'Attendances', visible: true, pinned: false, order: 0 },
                            { key: 'attendance-approvals', label: 'Attd Approvals', visible: true, pinned: false, order: 1 },
                            { key: 'wfh-od-requests', label: 'WFH / OD Requests', visible: true, pinned: false, order: 2 },
                            { key: 'regularization-requests', label: 'Regularization', visible: true, pinned: false, order: 3 },
                            { key: 'attendance-scheduler', label: 'Attendance Calendar', visible: true, pinned: false, order: 4 },
                        ]
                    },
                    {
                        key: 'attendance-tracking', label: 'Attendance Tracking', visible: true, order: 1,
                        children: [
                            { key: 'visit-reports', label: 'Visit Reports', visible: true, pinned: false, order: 0 },
                            { key: 'client-locations', label: 'Geo-fence Zones', visible: true, pinned: false, order: 1 },
                            { key: 'live-tracking', label: 'Live Tracking', visible: true, pinned: false, order: 2 },
                            { key: 'attendance-heatmap', label: 'Attendance Heatmap', visible: true, pinned: false, order: 3 },
                            { key: 'biometric-devices', label: 'Biometric Devices', visible: true, pinned: false, order: 4 },
                        ]
                    },
                    {
                        key: 'leaves', label: 'Leave Management', visible: true, order: 2,
                        children: [
                            { key: 'leave-types', label: 'Leave Types', visible: true, pinned: false, order: 0 },
                            { key: 'leave-plans', label: 'Leave Plans', visible: true, pinned: false, order: 1 },
                            { key: 'leaves', label: 'Leaves', visible: true, pinned: false, order: 2 },
                            { key: 'leave-balances', label: 'Leave Balances', visible: true, pinned: false, order: 3 },
                            { key: 'leave-adjustments', label: 'Leave Adjustments', visible: true, pinned: false, order: 4 },
                            { key: 'leave-bulk-workspace', label: 'Leave Bulk Workspace', visible: true, pinned: false, order: 4.5 },
                            { key: 'lookups', label: 'Lookups', visible: true, pinned: false, order: 5 },
                        ]
                    },
                    {
                        key: 'shifts', label: 'Shift & Roster Management', visible: true, order: 3,
                        children: [
                            { key: 'shift-management', label: 'Shifts', visible: true, pinned: false, order: 0 },
                            { key: 'shift-assignment', label: 'Assign Shifts', visible: true, pinned: false, order: 1 },
                            { key: 'shift-schedule', label: 'Shift Schedule', visible: true, pinned: false, order: 2 },
                            { key: 'shift-swap', label: 'Shift Swaps', visible: true, pinned: false, order: 3 },
                            { key: 'bulk-weekly-off', label: 'Bulk Weekly Off', visible: true, pinned: false, order: 4 },
                        ]
                    },
                ]
            },
            {
                key: 'payroll-benefits', label: 'Payroll & Benefits', visible: true, order: 3,
                children: [
                    {
                        key: 'payroll', label: 'Payroll Processing & Payouts', visible: true, order: 0,
                        children: [
                            { key: 'salary-sets', label: 'Salary Sets', visible: true, pinned: false, order: 0 },
                            { key: 'salaries', label: 'Salaries', visible: true, pinned: false, order: 1 },
                            { key: 'salary-calculation', label: 'Salary Calc.', visible: true, pinned: false, order: 2 },
                            { key: 'send-payslips', label: 'Send Payslips', visible: true, pinned: false, order: 2.5 },
                            { key: 'salary-revisions', label: 'Salary Revisions', visible: true, pinned: false, order: 3 },
                            { key: 'arrears', label: 'Arrears', visible: true, pinned: false, order: 4 },
                            { key: 'loans', label: 'Loans', visible: true, pinned: false, order: 5 },
                            { key: 'reimbursements', label: 'Reimbursements', visible: true, pinned: false, order: 6 },
                            { key: 'daily-incentive-log', label: 'Daily Incentive Log', visible: true, pinned: false, order: 6.5 },
                            { key: 'salary-bulk-workspace', label: 'Salary Bulk Workspace', visible: true, pinned: false, order: 6.6 },
                            { key: 'bank-file-export', label: 'Bank File Export', visible: true, pinned: false, order: 7 },
                        ]
                    },
                    {
                        key: 'payroll-settings', label: 'Payroll Settings', visible: true, order: 1,
                        children: [
                            { key: 'statutory-config', label: 'Statutory Config', visible: true, pinned: false, order: 0 },
                            { key: 'statutory-calculator', label: 'Statutory Calculator', visible: true, pinned: false, order: 0.5 },
                            { key: 'tax-config', label: 'Tax Configuration', visible: true, pinned: false, order: 1 },
                            { key: 'tax-declarations', label: 'Tax Declarations', visible: true, pinned: false, order: 2 },
                            { key: 'payslip-settings', label: 'Payslip Settings', visible: true, pinned: false, order: 3 },
                            { key: 'templates', label: 'Payslip Templates', visible: true, pinned: false, order: 3.5 },
                            { key: 'reimbursement-categories', label: 'Reim. Categories', visible: true, pinned: false, order: 4 },
                            { key: 'incentive-types', label: 'Incentive Types', visible: true, pinned: false, order: 5 },
                        ]
                    },
                ]
            },
            {
                key: 'performance', label: 'Performance', visible: true, order: 4,
                children: [
                    {
                        key: 'appraisal', label: 'Appraisals & Reviews', visible: true, order: 0,
                        children: [
                            { key: 'appraisal-templates', label: 'Templates', visible: true, pinned: false, order: 0 },
                            { key: 'appraisal-cycles', label: 'Cycles', visible: true, pinned: false, order: 1 },
                            { key: 'appraisals', label: 'Appraisals', visible: true, pinned: false, order: 2 },
                            { key: 'performance-goals', label: 'Goals & Feedback', visible: true, pinned: false, order: 3 },
                            { key: 'performance-pip', label: 'Improvement Plans', visible: true, pinned: false, order: 4, platforms: 'web' },
                            { key: 'engagement', label: 'Engagement', visible: true, pinned: false, order: 5, platforms: 'web' },
                            { key: 'appraisal-reports', label: 'Reports', visible: true, pinned: false, order: 4 },
                        ]
                    },
                ]
            },
            {
                key: 'analytics-reports', label: 'Analytics & Reports', visible: true, order: 5,
                children: [
                    {
                        key: 'executive-insights', label: 'Executive Insights', visible: true, order: 0,
                        children: [
                            { key: 'executive-insights', label: 'Executive Insights', visible: true, pinned: false, order: 0 },
                            // REPORT_BUILDER_VIEW-gated, separate from EXEC_INSIGHTS_VIEW — an
                            // HR-Admin holding only this permission also sees it (not Owner-only
                            // any more). See Docs/CUSTOM_REPORT_BUILDER_HOW_IT_WORKS.md §0d.
                            { key: 'report-builder', label: 'Report Builder', visible: true, pinned: false, order: 1 },
                        ]
                    },
                    {
                        key: 'reports', label: 'Reports', visible: true, order: 1,
                        children: [
                            { key: 'shift-reports', label: 'Shift Reports', visible: true, pinned: false, order: 0 },
                            { key: 'hr-reports', label: 'HR Reports', visible: true, pinned: false, order: 1 },
                            { key: 'attendance-reports', label: 'Attendance Reports', visible: true, pinned: false, order: 2 },
                            { key: 'employee-report', label: 'Employee Report', visible: true, pinned: false, order: 3 },
                            { key: 'employee-master', label: 'Employee Master', visible: true, pinned: false, order: 4 },
                            { key: 'income-tax-report', label: 'Income Tax Reports', visible: true, pinned: false, order: 5 },
                            { key: 'statutory-reports', label: 'Statutory Reports', visible: true, pinned: false, order: 6 },
                            { key: 'probation-reports', label: 'Probation Reports', visible: true, pinned: false, order: 7 },
                            { key: 'salary-reports', label: 'Salary Reports', visible: true, pinned: false, order: 8 },
                            { key: 'grievance-reports', label: 'Grievance Reports', visible: true, pinned: false, order: 9 },
                        ]
                    },
                ]
            },
            {
                key: 'settings-admin', label: 'Settings & Administration', visible: true, order: 6,
                children: [
                    {
                        key: 'organization', label: 'Organization & Master Data', visible: true, order: 0,
                        children: [
                            { key: 'organizations', label: 'Organizations', visible: true, pinned: false, order: 0 },
                            { key: 'owners', label: 'Owners', visible: true, pinned: false, order: 0.2 },
                            { key: 'company-profile', label: 'Organization', visible: true, pinned: false, order: 0.5 },
                            { key: 'organization-types', label: 'Org Types', visible: true, pinned: false, order: 1 },
                            { key: 'departments', label: 'Departments', visible: true, pinned: false, order: 2 },
                            { key: 'designations', label: 'Designations', visible: true, pinned: false, order: 3 },
                            { key: 'job-grades', label: 'Job Grades', visible: true, pinned: false, order: 4 },
                            { key: 'working-hours', label: 'Working Hours', visible: true, pinned: false, order: 5 },
                            { key: 'weekly-offs', label: 'Weekly Offs', visible: true, pinned: false, order: 6 },
                            { key: 'holidays', label: 'Holidays', visible: true, pinned: false, order: 7 },
                        ]
                    },
                    {
                        key: 'workflow-engine', label: 'Approval Workflows', visible: true, order: 1,
                        children: [
                            { key: 'approval-flows', label: 'Approval Flows', visible: true, pinned: false, order: 0 },
                        ]
                    },
                    {
                        key: 'communication', label: 'Communication', visible: true, order: 2,
                        children: [
                            { key: 'requests', label: 'Requests', visible: true, pinned: false, order: 0 },
                            { key: 'comp-off-requests', label: 'Comp-Off Requests', visible: true, pinned: false, order: 1 },
                            { key: 'device-requests', label: 'Device Requests', visible: true, pinned: false, order: 2 },
                            { key: 'notices', label: 'Notices', visible: true, pinned: false, order: 3 },
                        ]
                    },
                    {
                        key: 'policies', label: 'Policies', visible: true, order: 3,
                        children: [
                            { key: 'policies', label: 'Company Policies', visible: true, pinned: false, order: 0 },
                        ]
                    },
                    {
                        // Tier C module 1 (Docs/GRIEVANCE_MODULE_PLAN.md). Gated by
                        // grievanceModuleEnabled — sidebarItemKeys ONLY (config/planRegistry.js),
                        // so an org with the toggle off sees this group auto-hidden once both
                        // items are filtered out, same mechanism as 'executive-insights'.
                        key: 'grievance', label: 'Grievance', visible: true, order: 3.5,
                        children: [
                            { key: 'grievances', label: 'Grievances', visible: true, pinned: false, order: 0 },
                            { key: 'grievance-config', label: 'Grievance Config', visible: true, pinned: false, order: 1 },
                        ]
                    },
                    {
                        // Tier C module 2 (Docs/ASSETS_HELPDESK_MODULE_PLAN.md §5). Two
                        // independent toggles (assetModuleEnabled/helpdeskModuleEnabled) gate
                        // the items inside this one group — sidebarItemKeys ONLY, same
                        // plan-lock-avoidance reasoning as 'grievance'/'executive-insights'.
                        // `visible: false` on the whole group until W1's routes/pages exist —
                        // per the Grievance module's own mistake #1 lesson: never ship a
                        // sidebar link before its route, flip to true once the page ships.
                        // W1 (Asset register + custody) shipped 2026-09-11 — 'assets'/
                        // 'asset-assignments' flipped visible. Tickets stay hidden until
                        // Ticket.model.js/its pages ship (W3/W4).
                        key: 'workplace', label: 'Assets & Support', visible: true, order: 3.6,
                        children: [
                            { key: 'assets', label: 'Asset Register', visible: true, pinned: false, order: 0 },
                            { key: 'asset-assignments', label: 'Asset Assignments', visible: true, pinned: false, order: 1 },
                            { key: 'asset-category-config', label: 'Asset Category Config', visible: true, pinned: false, order: 2 },
                            { key: 'tickets', label: 'Tickets', visible: false, pinned: false, order: 3 },
                            { key: 'ticket-config', label: 'Ticket Config', visible: false, pinned: false, order: 4 },
                        ]
                    },
                    {
                        key: 'system', label: 'System Settings & User Roles', visible: true, order: 4,
                        children: [
                            { key: 'logs', label: 'Audit Logs', visible: true, pinned: false, order: 0 },
                            { key: 'sidebar-config', label: 'Sidebar Config', visible: true, pinned: false, order: 1 },
                            { key: 'announcements', label: 'Announcements', visible: true, pinned: false, order: 2 },
                            { key: 'access-control', label: 'Access Control', visible: true, pinned: false, order: 3 },
                            { key: 'plans', label: 'Plans & Subscriptions', visible: true, pinned: false, order: 4 },
                        ]
                    },
                ]
            },
        ]
    },
    HR: {
        defaultPage: 'dashboard-data',
        defaultSidebarMode: 'expanded',
        customLinks: [{ ...DEFAULT_DOCS_LINK }],
        groups: [
            {
                key: 'main', label: 'Main', visible: true, order: 0,
                items: [
                    { key: 'dashboard', label: 'Dashboard', visible: true, pinned: false, order: 0 },
                    { key: 'quick-actions', label: 'Quick Actions', visible: true, pinned: false, order: 0.5 },
                ]
            },
            {
                key: 'organization', label: 'Organization', visible: true, order: 1,
                items: [
                    { key: 'organizations', label: 'Organizations', visible: true, pinned: false, order: 0 },
                    { key: 'company-profile', label: 'Organization', visible: true, pinned: false, order: 0.5 },
                    { key: 'departments', label: 'Departments', visible: true, pinned: false, order: 1 },
                    { key: 'designations', label: 'Designations', visible: true, pinned: false, order: 2 },
                    { key: 'job-grades', label: 'Job Grades', visible: true, pinned: false, order: 3 },
                    { key: 'working-hours', label: 'Working Hours', visible: true, pinned: false, order: 4 },
                    { key: 'holidays', label: 'Holidays', visible: true, pinned: false, order: 5 },
                    { key: 'weekly-offs', label: 'Weekly Offs', visible: true, pinned: false, order: 6 },
                ]
            },
            {
                key: 'employees', label: 'Employees', visible: true, order: 2,
                items: [
                    { key: 'employees', label: 'Employees', visible: true, pinned: false, order: 0 },
                    { key: 'assign-managers', label: 'Assign Managers', visible: true, pinned: false, order: 1 },
                    { key: 'teams', label: 'Teams', visible: true, pinned: false, order: 2 },
                    { key: 'teams-import', label: 'Bulk Team Import', visible: true, pinned: false, order: 3 },
                    // Access Control is rendered as a fixed footer link (next to Sidebar Config)
                    // in ConfigurableHRSidebar.jsx, not as an Employees-group item.
                    { key: 'hr-profiles', label: 'HR Users', visible: true, pinned: false, order: 4 },
                    { key: 'probation', label: 'Probation', visible: true, pinned: false, order: 5 },
                ]
            },
            {
                key: 'employee-lifecycle', label: 'Employee Lifecycle', visible: true, order: 2.2,
                items: [
                    { key: 'deputations', label: 'Deputations', visible: true, pinned: false, order: 0 },
                    { key: 'employee-transfer', label: 'Employee Transfer', visible: true, pinned: false, order: 1 },
                    { key: 'resignations', label: 'Resignations', visible: true, pinned: false, order: 2 },
                    { key: 'reporting-graph', label: 'Reporting Graph', visible: true, pinned: false, order: 3 },
                            { key: 'org-chart', label: 'Org Chart', visible: true, pinned: false, order: 3.5 },
                    { key: 'cross-org-approvals', label: 'Cross-Org Approvals', visible: true, pinned: false, order: 4 },
                    { key: 'profile-update-requests', label: 'Profile Update Requests', visible: true, pinned: false, order: 5 },
                ]
            },
            {
                key: 'recruitment', label: 'Recruitment', visible: true, order: 2.5,
                items: [
                    { key: 'recruitment-dashboard', label: 'Recruitment Dashboard', visible: true, pinned: false, order: 0 },
                    { key: 'recruitment-jobs', label: 'Job Postings', visible: true, pinned: false, order: 1 },
                    { key: 'recruitment-pipeline', label: 'Applicant Pipeline', visible: true, pinned: false, order: 2 },
                    { key: 'recruitment-talent-pool', label: 'Talent Pool', visible: true, pinned: false, order: 3 },
                ]
            },
            {
                key: 'payroll', label: 'Payroll', visible: true, order: 3,
                items: [
                    { key: 'salary-sets', label: 'Salary Sets', visible: true, pinned: false, order: 0 },
                    { key: 'salaries', label: 'Salaries', visible: true, pinned: false, order: 1 },
                    { key: 'salary-calculation', label: 'Salary Calc.', visible: true, pinned: false, order: 2 },
                    { key: 'send-payslips', label: 'Send Payslips', visible: true, pinned: false, order: 2.5 },
                    { key: 'salary-revisions', label: 'Salary Revisions', visible: true, pinned: false, order: 3 },
                    { key: 'arrears', label: 'Arrears', visible: true, pinned: false, order: 4 },
                    { key: 'loans', label: 'Loans', visible: true, pinned: false, order: 5 },
                    { key: 'reimbursements', label: 'Reimbursements', visible: true, pinned: false, order: 6 },
                    { key: 'daily-incentive-log', label: 'Daily Incentive Log', visible: true, pinned: false, order: 6.5 },
                    { key: 'bank-file-export', label: 'Bank File Export', visible: true, pinned: false, order: 7 },
                ]
            },
            {
                key: 'payroll-settings', label: 'Payroll Settings', visible: true, order: 3.2,
                items: [
                    { key: 'statutory-config', label: 'Statutory Config', visible: true, pinned: false, order: 0 },
                    { key: 'statutory-calculator', label: 'Statutory Calculator', visible: true, pinned: false, order: 0.5 },
                    { key: 'tax-config', label: 'Tax Configuration', visible: true, pinned: false, order: 1 },
                    { key: 'tax-declarations', label: 'Tax Declarations', visible: true, pinned: false, order: 2 },
                    { key: 'payslip-settings', label: 'Payslip Settings', visible: true, pinned: false, order: 3 },
                    // Moved out of the old standalone "Templates" group: it authors the
                    // payslip/tax-slip templates that `PayslipConfig` selects from, and it
                    // no longer lists letter designs at all (those are Letter Types →
                    // Design). Order 3.5, not 4, so the merge cannot collide with a stored
                    // 'reimbursement-categories'. See Docs/LETTERS_AUTOMATION_AND_TEMPLATES_PLAN.md §1.
                    { key: 'templates', label: 'Payslip Templates', visible: true, pinned: false, order: 3.5 },
                    { key: 'reimbursement-categories', label: 'Reim. Categories', visible: true, pinned: false, order: 4 },
                    { key: 'incentive-types', label: 'Incentive Types', visible: true, pinned: false, order: 5 },
                ]
            },
            {
                key: 'appraisal', label: 'Appraisal', visible: true, order: 4,
                items: [
                    { key: 'appraisal-templates', label: 'Templates', visible: true, pinned: false, order: 0 },
                    { key: 'appraisal-cycles', label: 'Cycles', visible: true, pinned: false, order: 1 },
                    { key: 'appraisals', label: 'Appraisals', visible: true, pinned: false, order: 2 },
                    { key: 'appraisal-reports', label: 'Reports', visible: true, pinned: false, order: 3 },
                ]
            },
            {
                key: 'attendance', label: 'Attendance', visible: true, order: 5,
                items: [
                    { key: 'attendances', label: 'Attendances', visible: true, pinned: false, order: 0 },
                    { key: 'attendance-approvals', label: 'Attd Approvals', visible: true, pinned: false, order: 1 },
                    { key: 'wfh-od-requests', label: 'WFH / OD Requests', visible: true, pinned: false, order: 2 },
                    { key: 'regularization-requests', label: 'Regularization', visible: true, pinned: false, order: 3 },
                    { key: 'attendance-scheduler', label: 'Attendance Calendar', visible: true, pinned: false, order: 4 },
                ]
            },
            {
                key: 'attendance-tracking', label: 'Attendance Tracking', visible: true, order: 5.2,
                items: [
                    { key: 'visit-reports', label: 'Visit Reports', visible: true, pinned: false, order: 0 },
                    { key: 'client-locations', label: 'Geo-fence Zones', visible: true, pinned: false, order: 1 },
                    { key: 'live-tracking', label: 'Live Tracking', visible: true, pinned: false, order: 2 },
                    { key: 'attendance-heatmap', label: 'Attendance Heatmap', visible: true, pinned: false, order: 3 },
                    { key: 'biometric-devices', label: 'Biometric Devices', visible: true, pinned: false, order: 4 },
                ]
            },
            {
                key: 'workflow-engine', label: 'Approvals', visible: true, order: 5.5,
                items: [
                    { key: 'approval-flows', label: 'Approval Flows', visible: true, pinned: false, order: 0 },
                ]
            },
            {
                key: 'leaves', label: 'Leaves', visible: true, order: 6,
                items: [
                    { key: 'leave-types', label: 'Leave Types', visible: true, pinned: false, order: 0 },
                    { key: 'leave-plans', label: 'Leave Plans', visible: true, pinned: false, order: 1 },
                    { key: 'leaves', label: 'Leaves', visible: true, pinned: false, order: 2 },
                    { key: 'leave-balances', label: 'Leave Balances', visible: true, pinned: false, order: 3 },
                    { key: 'leave-adjustments', label: 'Leave Adjustments', visible: true, pinned: false, order: 4 },
                    { key: 'leave-bulk-workspace', label: 'Leave Bulk Workspace', visible: true, pinned: false, order: 4.5 },
                    { key: 'lookups', label: 'Lookups', visible: true, pinned: false, order: 5 },
                ]
            },
            {
                key: 'shifts', label: 'Shifts', visible: true, order: 7,
                items: [
                    { key: 'shift-management', label: 'Shifts', visible: true, pinned: false, order: 0 },
                    { key: 'shift-assignment', label: 'Assign Shifts', visible: true, pinned: false, order: 1 },
                    { key: 'shift-schedule', label: 'Shift Schedule', visible: true, pinned: false, order: 2 },
                    { key: 'shift-swap', label: 'Shift Swaps', visible: true, pinned: false, order: 3 },
                    { key: 'bulk-weekly-off', label: 'Bulk Weekly Off', visible: true, pinned: false, order: 4 },
                ]
            },
            {
                key: 'communication', label: 'Communication', visible: true, order: 8,
                items: [
                    { key: 'requests', label: 'Requests', visible: true, pinned: false, order: 0 },
                    { key: 'comp-off-requests', label: 'Comp-Off Requests', visible: true, pinned: false, order: 1 },
                    { key: 'device-requests', label: 'Device Requests', visible: true, pinned: false, order: 2 },
                    { key: 'notices', label: 'Notices', visible: true, pinned: false, order: 3 },
                ]
            },
            {
                key: 'policies', label: 'Policies', visible: true, order: 9,
                items: [
                    { key: 'policies', label: 'Company Policies', visible: true, pinned: false, order: 0 },
                ]
            },
            {
                // PHASE-GATED: the Letters module's backend (types, letterheads, config,
                // issuance models) shipped in Phase 1, but its PAGES land in Phase 2/3.
                // There is no catch-all route in the frontend router, so a visible item
                // here renders the full-screen error page rather than a 404. An item is
                // therefore flipped visible ONLY once its route exists.
                // Phase 2 shipped types/letterheads/settings; Phase 3 shipped the issuing
                // pages, so every item here now has a route.
                // See Docs/LETTER_TEMPLATE_ENGINE_PLAN.md Phase 2/3.
                key: 'letters', label: 'Letters & Documents', visible: true, order: 10.5,
                items: [
                    // 'letters-gallery' ("Your Letters") was REMOVED on 2026-08-18. It listed
                    // the 41 shipped letter types as though the company had authored them,
                    // identically for every company — and those types are gone (see
                    // scripts/deleteSystemLetterTypes.js). Stored sidebars still holding the
                    // key are pruned by RETIRED_ITEM_KEYS in the merge below.
                    { key: 'letters-issued', label: 'Issued Letters', visible: true, pinned: false, order: 0 },
                    { key: 'letters-issue', label: 'Issue Letter', visible: true, pinned: false, order: 1 },
                    // Order 1.5, not 2: for a tenant with a SAVED sidebar the merge injects
                    // only this missing item and leaves the stored orders alone, so reusing
                    // 2 would collide with their stored 'letters-types'.
                    { key: 'letters-bulk', label: 'Bulk Issue', visible: true, pinned: false, order: 1.5 },
                    { key: 'letters-types', label: 'Letter Types', visible: true, pinned: false, order: 2 },
                    // Order 2.5 for the same reason as 'letters-bulk' above: a tenant with a
                    // SAVED sidebar receives only this injected item, so a whole number would
                    // collide with their stored 'letters-brand-profiles'.
                    { key: 'letters-automation', label: 'Automation', visible: true, pinned: false, order: 2.5 },
                    { key: 'letters-brand-profiles', label: 'Letterheads', visible: true, pinned: false, order: 3 },
                    { key: 'letters-settings', label: 'Letter Settings', visible: true, pinned: false, order: 4 },
                ]
            },
            {
                key: 'system', label: 'System', visible: true, order: 11,
                items: [
                    { key: 'logs', label: 'Audit Logs', visible: true, pinned: false, order: 0 },
                ]
            },
            {
                key: 'reports', label: 'Reports', visible: true, order: 12,
                items: [
                    { key: 'shift-reports', label: 'Shift Reports', visible: true, pinned: false, order: 0 },
                    { key: 'hr-reports', label: 'HR Reports', visible: true, pinned: false, order: 1 },
                    { key: 'attendance-reports', label: 'Attendance Reports', visible: true, pinned: false, order: 2 },
                    { key: 'employee-report', label: 'Employee Report', visible: true, pinned: false, order: 3 },
                    { key: 'employee-master', label: 'Employee Master', visible: true, pinned: false, order: 4 },
                    { key: 'income-tax-report', label: 'Income Tax Reports', visible: true, pinned: false, order: 5 },
                    { key: 'statutory-reports', label: 'Statutory Reports', visible: true, pinned: false, order: 6 },
                    { key: 'probation-reports', label: 'Probation Reports', visible: true, pinned: false, order: 7 },
                    { key: 'salary-reports', label: 'Salary Reports', visible: true, pinned: false, order: 8 },
                ]
            },
            {
                // Owner/Top-Management-only dashboards — deliberately its own group,
                // never inside 'reports'. Gated by EXEC_INSIGHTS_VIEW (bundled only into
                // the Owner super-role) AND the org's own executiveInsightsEnabled toggle
                // (config/planRegistry.js). See Docs/EXECUTIVE_INSIGHTS_MODULE_PLAN.md.
                key: 'executive-insights', label: 'Executive Insights', visible: true, order: 13,
                items: [
                    { key: 'executive-insights', label: 'Executive Insights', visible: true, pinned: false, order: 0 },
                ]
            },
        ],
        // See Admin's sidebarTree above for the shape/rationale — HR reuses the exact
        // same category structure; the differences below (hr-profiles vs hr-users, no
        // Owners/access-control/plans/sidebar-config/announcements) mirror the
        // existing differences already present in HR's `groups` above.
        sidebarTree: [
            { key: 'dashboard', label: 'Dashboard', visible: true, pinned: false, order: 0 },
            { key: 'quick-actions', label: 'Quick Actions', visible: true, pinned: false, order: 0.5 },
            {
                key: 'core-hr', label: 'Core HR', visible: true, order: 1,
                children: [
                    {
                        key: 'employees', label: 'Employee Directory', visible: true, order: 0,
                        children: [
                            { key: 'employees', label: 'Employees', visible: true, pinned: false, order: 0 },
                            { key: 'employee-bulk-workspace', label: 'Employee Bulk Workspace', visible: true, pinned: false, order: 0.5 },
                            { key: 'assign-managers', label: 'Assign Managers', visible: true, pinned: false, order: 1 },
                            { key: 'teams', label: 'Teams', visible: true, pinned: false, order: 2 },
                            { key: 'teams-import', label: 'Bulk Team Import', visible: true, pinned: false, order: 3 },
                            { key: 'hr-profiles', label: 'HR Users', visible: true, pinned: false, order: 4 },
                            { key: 'probation', label: 'Probation', visible: true, pinned: false, order: 5 },
                        ]
                    },
                    {
                        key: 'employee-lifecycle', label: 'Lifecycle', visible: true, order: 1,
                        children: [
                            { key: 'deputations', label: 'Deputations', visible: true, pinned: false, order: 0 },
                            { key: 'employee-transfer', label: 'Employee Transfer', visible: true, pinned: false, order: 1 },
                            { key: 'resignations', label: 'Resignations', visible: true, pinned: false, order: 2 },
                            { key: 'reporting-graph', label: 'Reporting Graph', visible: true, pinned: false, order: 3 },
                            { key: 'org-chart', label: 'Org Chart', visible: true, pinned: false, order: 3.5 },
                            { key: 'cross-org-approvals', label: 'Cross-Org Approvals', visible: true, pinned: false, order: 4 },
                            { key: 'profile-update-requests', label: 'Profile Update Requests', visible: true, pinned: false, order: 5 },
                        ]
                    },
                    {
                        key: 'recruitment', label: 'Recruitment & ATS', visible: true, order: 2,
                        children: [
                            { key: 'recruitment-dashboard', label: 'Recruitment Dashboard', visible: true, pinned: false, order: 0 },
                            { key: 'recruitment-jobs', label: 'Job Postings', visible: true, pinned: false, order: 1 },
                            { key: 'recruitment-pipeline', label: 'Applicant Pipeline', visible: true, pinned: false, order: 2 },
                            { key: 'recruitment-talent-pool', label: 'Talent Pool', visible: true, pinned: false, order: 3 },
                        ]
                    },
                    {
                        key: 'letters', label: 'Document & Letter Templates', visible: true, order: 3,
                        children: [
                            { key: 'letters-issued', label: 'Issued Letters', visible: true, pinned: false, order: 0 },
                            { key: 'letters-issue', label: 'Issue Letter', visible: true, pinned: false, order: 1 },
                            { key: 'letters-bulk', label: 'Bulk Issue', visible: true, pinned: false, order: 1.5 },
                            { key: 'letters-types', label: 'Letter Types', visible: true, pinned: false, order: 2 },
                            { key: 'letters-automation', label: 'Automation', visible: true, pinned: false, order: 2.5 },
                            { key: 'letters-brand-profiles', label: 'Letterheads', visible: true, pinned: false, order: 3 },
                            { key: 'letters-settings', label: 'Letter Settings', visible: true, pinned: false, order: 4 },
                        ]
                    },
                ]
            },
            {
                key: 'time-leave', label: 'Time & Leave', visible: true, order: 2,
                children: [
                    {
                        key: 'attendance', label: 'Attendance', visible: true, order: 0,
                        children: [
                            { key: 'attendances', label: 'Attendances', visible: true, pinned: false, order: 0 },
                            { key: 'attendance-approvals', label: 'Attd Approvals', visible: true, pinned: false, order: 1 },
                            { key: 'wfh-od-requests', label: 'WFH / OD Requests', visible: true, pinned: false, order: 2 },
                            { key: 'regularization-requests', label: 'Regularization', visible: true, pinned: false, order: 3 },
                            { key: 'attendance-scheduler', label: 'Attendance Calendar', visible: true, pinned: false, order: 4 },
                        ]
                    },
                    {
                        key: 'attendance-tracking', label: 'Attendance Tracking', visible: true, order: 1,
                        children: [
                            { key: 'visit-reports', label: 'Visit Reports', visible: true, pinned: false, order: 0 },
                            { key: 'client-locations', label: 'Geo-fence Zones', visible: true, pinned: false, order: 1 },
                            { key: 'live-tracking', label: 'Live Tracking', visible: true, pinned: false, order: 2 },
                            { key: 'attendance-heatmap', label: 'Attendance Heatmap', visible: true, pinned: false, order: 3 },
                            { key: 'biometric-devices', label: 'Biometric Devices', visible: true, pinned: false, order: 4 },
                        ]
                    },
                    {
                        key: 'leaves', label: 'Leave Management', visible: true, order: 2,
                        children: [
                            { key: 'leave-types', label: 'Leave Types', visible: true, pinned: false, order: 0 },
                            { key: 'leave-plans', label: 'Leave Plans', visible: true, pinned: false, order: 1 },
                            { key: 'leaves', label: 'Leaves', visible: true, pinned: false, order: 2 },
                            { key: 'leave-balances', label: 'Leave Balances', visible: true, pinned: false, order: 3 },
                            { key: 'leave-adjustments', label: 'Leave Adjustments', visible: true, pinned: false, order: 4 },
                            { key: 'leave-bulk-workspace', label: 'Leave Bulk Workspace', visible: true, pinned: false, order: 4.5 },
                            { key: 'lookups', label: 'Lookups', visible: true, pinned: false, order: 5 },
                        ]
                    },
                    {
                        key: 'shifts', label: 'Shift & Roster Management', visible: true, order: 3,
                        children: [
                            { key: 'shift-management', label: 'Shifts', visible: true, pinned: false, order: 0 },
                            { key: 'shift-assignment', label: 'Assign Shifts', visible: true, pinned: false, order: 1 },
                            { key: 'shift-schedule', label: 'Shift Schedule', visible: true, pinned: false, order: 2 },
                            { key: 'shift-swap', label: 'Shift Swaps', visible: true, pinned: false, order: 3 },
                            { key: 'bulk-weekly-off', label: 'Bulk Weekly Off', visible: true, pinned: false, order: 4 },
                        ]
                    },
                ]
            },
            {
                key: 'payroll-benefits', label: 'Payroll & Benefits', visible: true, order: 3,
                children: [
                    {
                        key: 'payroll', label: 'Payroll Processing & Payouts', visible: true, order: 0,
                        children: [
                            { key: 'salary-sets', label: 'Salary Sets', visible: true, pinned: false, order: 0 },
                            { key: 'salaries', label: 'Salaries', visible: true, pinned: false, order: 1 },
                            { key: 'salary-calculation', label: 'Salary Calc.', visible: true, pinned: false, order: 2 },
                            { key: 'send-payslips', label: 'Send Payslips', visible: true, pinned: false, order: 2.5 },
                            { key: 'salary-revisions', label: 'Salary Revisions', visible: true, pinned: false, order: 3 },
                            { key: 'arrears', label: 'Arrears', visible: true, pinned: false, order: 4 },
                            { key: 'loans', label: 'Loans', visible: true, pinned: false, order: 5 },
                            { key: 'reimbursements', label: 'Reimbursements', visible: true, pinned: false, order: 6 },
                            { key: 'daily-incentive-log', label: 'Daily Incentive Log', visible: true, pinned: false, order: 6.5 },
                            { key: 'salary-bulk-workspace', label: 'Salary Bulk Workspace', visible: true, pinned: false, order: 6.6 },
                            { key: 'bank-file-export', label: 'Bank File Export', visible: true, pinned: false, order: 7 },
                        ]
                    },
                    {
                        key: 'payroll-settings', label: 'Payroll Settings', visible: true, order: 1,
                        children: [
                            { key: 'statutory-config', label: 'Statutory Config', visible: true, pinned: false, order: 0 },
                            { key: 'statutory-calculator', label: 'Statutory Calculator', visible: true, pinned: false, order: 0.5 },
                            { key: 'tax-config', label: 'Tax Configuration', visible: true, pinned: false, order: 1 },
                            { key: 'tax-declarations', label: 'Tax Declarations', visible: true, pinned: false, order: 2 },
                            { key: 'payslip-settings', label: 'Payslip Settings', visible: true, pinned: false, order: 3 },
                            { key: 'templates', label: 'Payslip Templates', visible: true, pinned: false, order: 3.5 },
                            { key: 'reimbursement-categories', label: 'Reim. Categories', visible: true, pinned: false, order: 4 },
                            { key: 'incentive-types', label: 'Incentive Types', visible: true, pinned: false, order: 5 },
                        ]
                    },
                ]
            },
            {
                key: 'performance', label: 'Performance', visible: true, order: 4,
                children: [
                    {
                        key: 'appraisal', label: 'Appraisals & Reviews', visible: true, order: 0,
                        children: [
                            { key: 'appraisal-templates', label: 'Templates', visible: true, pinned: false, order: 0 },
                            { key: 'appraisal-cycles', label: 'Cycles', visible: true, pinned: false, order: 1 },
                            { key: 'appraisals', label: 'Appraisals', visible: true, pinned: false, order: 2 },
                            { key: 'performance-goals', label: 'Goals & Feedback', visible: true, pinned: false, order: 3 },
                            { key: 'performance-pip', label: 'Improvement Plans', visible: true, pinned: false, order: 4, platforms: 'web' },
                            { key: 'engagement', label: 'Engagement', visible: true, pinned: false, order: 5, platforms: 'web' },
                            { key: 'appraisal-reports', label: 'Reports', visible: true, pinned: false, order: 4 },
                        ]
                    },
                ]
            },
            {
                key: 'analytics-reports', label: 'Analytics & Reports', visible: true, order: 5,
                children: [
                    {
                        key: 'executive-insights', label: 'Executive Insights', visible: true, order: 0,
                        children: [
                            { key: 'executive-insights', label: 'Executive Insights', visible: true, pinned: false, order: 0 },
                            // REPORT_BUILDER_VIEW-gated, separate from EXEC_INSIGHTS_VIEW — an
                            // HR-Admin holding only this permission also sees it (not Owner-only
                            // any more). See Docs/CUSTOM_REPORT_BUILDER_HOW_IT_WORKS.md §0d.
                            { key: 'report-builder', label: 'Report Builder', visible: true, pinned: false, order: 1 },
                        ]
                    },
                    {
                        key: 'reports', label: 'Reports', visible: true, order: 1,
                        children: [
                            { key: 'shift-reports', label: 'Shift Reports', visible: true, pinned: false, order: 0 },
                            { key: 'hr-reports', label: 'HR Reports', visible: true, pinned: false, order: 1 },
                            { key: 'attendance-reports', label: 'Attendance Reports', visible: true, pinned: false, order: 2 },
                            { key: 'employee-report', label: 'Employee Report', visible: true, pinned: false, order: 3 },
                            { key: 'employee-master', label: 'Employee Master', visible: true, pinned: false, order: 4 },
                            { key: 'income-tax-report', label: 'Income Tax Reports', visible: true, pinned: false, order: 5 },
                            { key: 'statutory-reports', label: 'Statutory Reports', visible: true, pinned: false, order: 6 },
                            { key: 'probation-reports', label: 'Probation Reports', visible: true, pinned: false, order: 7 },
                            { key: 'salary-reports', label: 'Salary Reports', visible: true, pinned: false, order: 8 },
                            { key: 'grievance-reports', label: 'Grievance Reports', visible: true, pinned: false, order: 9 },
                        ]
                    },
                ]
            },
            {
                key: 'settings-admin', label: 'Settings & Administration', visible: true, order: 6,
                children: [
                    {
                        key: 'organization', label: 'Organization & Master Data', visible: true, order: 0,
                        children: [
                            { key: 'organizations', label: 'Organizations', visible: true, pinned: false, order: 0 },
                            { key: 'company-profile', label: 'Organization', visible: true, pinned: false, order: 0.5 },
                            { key: 'departments', label: 'Departments', visible: true, pinned: false, order: 1 },
                            { key: 'designations', label: 'Designations', visible: true, pinned: false, order: 2 },
                            { key: 'job-grades', label: 'Job Grades', visible: true, pinned: false, order: 3 },
                            { key: 'working-hours', label: 'Working Hours', visible: true, pinned: false, order: 4 },
                            { key: 'holidays', label: 'Holidays', visible: true, pinned: false, order: 5 },
                            { key: 'weekly-offs', label: 'Weekly Offs', visible: true, pinned: false, order: 6 },
                        ]
                    },
                    {
                        key: 'workflow-engine', label: 'Approval Workflows', visible: true, order: 1,
                        children: [
                            { key: 'approval-flows', label: 'Approval Flows', visible: true, pinned: false, order: 0 },
                        ]
                    },
                    {
                        key: 'communication', label: 'Communication', visible: true, order: 2,
                        children: [
                            { key: 'requests', label: 'Requests', visible: true, pinned: false, order: 0 },
                            { key: 'comp-off-requests', label: 'Comp-Off Requests', visible: true, pinned: false, order: 1 },
                            { key: 'device-requests', label: 'Device Requests', visible: true, pinned: false, order: 2 },
                            { key: 'notices', label: 'Notices', visible: true, pinned: false, order: 3 },
                        ]
                    },
                    {
                        key: 'policies', label: 'Policies', visible: true, order: 3,
                        children: [
                            { key: 'policies', label: 'Company Policies', visible: true, pinned: false, order: 0 },
                        ]
                    },
                    {
                        // Tier C module 1 (Docs/GRIEVANCE_MODULE_PLAN.md). Gated by
                        // grievanceModuleEnabled — sidebarItemKeys ONLY (config/planRegistry.js),
                        // so an org with the toggle off sees this group auto-hidden once both
                        // items are filtered out, same mechanism as 'executive-insights'.
                        key: 'grievance', label: 'Grievance', visible: true, order: 3.5,
                        children: [
                            { key: 'grievances', label: 'Grievances', visible: true, pinned: false, order: 0 },
                            { key: 'grievance-config', label: 'Grievance Config', visible: true, pinned: false, order: 1 },
                        ]
                    },
                    {
                        // Tier C module 2 (Docs/ASSETS_HELPDESK_MODULE_PLAN.md §5). Two
                        // independent toggles (assetModuleEnabled/helpdeskModuleEnabled) gate
                        // the items inside this one group — sidebarItemKeys ONLY, same
                        // plan-lock-avoidance reasoning as 'grievance'/'executive-insights'.
                        // `visible: false` on the whole group until W1's routes/pages exist —
                        // per the Grievance module's own mistake #1 lesson: never ship a
                        // sidebar link before its route, flip to true once the page ships.
                        // W1 (Asset register + custody) shipped 2026-09-11 — 'assets'/
                        // 'asset-assignments' flipped visible. Tickets stay hidden until
                        // Ticket.model.js/its pages ship (W3/W4).
                        key: 'workplace', label: 'Assets & Support', visible: true, order: 3.6,
                        children: [
                            { key: 'assets', label: 'Asset Register', visible: true, pinned: false, order: 0 },
                            { key: 'asset-assignments', label: 'Asset Assignments', visible: true, pinned: false, order: 1 },
                            { key: 'asset-category-config', label: 'Asset Category Config', visible: true, pinned: false, order: 2 },
                            { key: 'tickets', label: 'Tickets', visible: false, pinned: false, order: 3 },
                            { key: 'ticket-config', label: 'Ticket Config', visible: false, pinned: false, order: 4 },
                        ]
                    },
                    {
                        key: 'system', label: 'System Settings & User Roles', visible: true, order: 4,
                        children: [
                            { key: 'logs', label: 'Audit Logs', visible: true, pinned: false, order: 0 },
                        ]
                    },
                ]
            },
        ]
    },
    Employee: {
        defaultPage: 'employee-dashboard',
        defaultSidebarMode: 'expanded',
        customLinks: [{ ...DEFAULT_DOCS_LINK }],
        groups: [
            {
                key: 'main', label: 'Main', visible: true, order: 0,
                items: [
                    { key: 'dashboard', label: 'Dashboard', visible: true, pinned: false, order: 0 },
                    { key: 'quick-actions', label: 'Quick Actions', visible: true, pinned: false, order: 0.5 },
                ]
            },
            {
                key: 'leaves', label: 'Leaves', visible: true, order: 1,
                items: [
                    { key: 'my-leaves', label: 'My Leaves', visible: true, pinned: false, order: 0 },
                    { key: 'leave-balances', label: 'Leave Balances', visible: true, pinned: false, order: 1 },
                ]
            },
            {
                key: 'attendance', label: 'Attendance', visible: true, order: 2,
                items: [
                    { key: 'my-attendance', label: 'My Attendance', visible: true, pinned: false, order: 0 },
                    { key: 'att-calendar', label: 'Att. Calendar', visible: true, pinned: false, order: 1 },
                    { key: 'wfh-od-requests', label: 'WFH / OD', visible: true, pinned: false, order: 2 },
                    { key: 'regularization', label: 'Regularization', visible: true, pinned: false, order: 3 },
                    { key: 'my-comp-off', label: 'Comp-Off', visible: true, pinned: false, order: 4 },
                    { key: 'my-visit-reports', label: 'Visit Reports', visible: true, pinned: false, order: 5 },
                ]
            },
            {
                key: 'shifts', label: 'Shifts', visible: true, order: 3,
                items: [
                    { key: 'my-shift', label: 'My Shift', visible: true, pinned: false, order: 0 },
                    { key: 'my-schedule', label: 'My Schedule', visible: true, pinned: false, order: 1 },
                    { key: 'shift-swap', label: 'Shift Swaps', visible: true, pinned: false, order: 2 },
                    { key: 'my-shift-preference', label: 'Shift Preference', visible: true, pinned: false, order: 3 },
                ]
            },
            {
                key: 'payroll', label: 'Payroll', visible: true, order: 4,
                items: [
                    { key: 'salary-slips', label: 'Salary Slips', visible: true, pinned: false, order: 0 },
                    { key: 'my-loans', label: 'My Loans', visible: true, pinned: false, order: 1 },
                    { key: 'tax-declaration', label: 'Tax Declaration', visible: true, pinned: false, order: 2 },
                    { key: 'my-form16',     label: 'Form 16',       visible: true, pinned: false, order: 3 },
                    { key: 'my-tax-report', label: 'Tax Dashboard', visible: true, pinned: false, order: 4 },
                    { key: 'reimbursements', label: 'Reimbursements', visible: true, pinned: false, order: 5 },
                ]
            },
            {
                key: 'requests', label: 'Requests', visible: true, order: 5,
                items: [
                    { key: 'my-requests', label: 'My Requests', visible: true, pinned: false, order: 0 },
                    { key: 'my-organization', label: 'My Organization', visible: true, pinned: false, order: 1 },
                            { key: 'org-chart', label: 'Org Chart', visible: true, pinned: false, order: 1.3 },
                            { key: 'reporting-graph', label: 'Reporting Graph', visible: true, pinned: false, order: 1.6 },
                    { key: 'my-documents', label: 'My Documents', visible: true, pinned: false, order: 2 },
                    { key: 'my-letters', label: 'My Letters', visible: true, pinned: false, order: 2.5 },
                    { key: 'resignation', label: 'My Resignation', visible: true, pinned: false, order: 3 },
                ]
            },
            {
                key: 'recruitment', label: 'Recruitment', visible: true, order: 5.5,
                items: [
                    { key: 'refer-candidate', label: 'Refer a Candidate', visible: true, pinned: false, order: 0 },
                ]
            },
            {
                key: 'appraisal', label: 'Appraisal', visible: true, order: 6,
                items: [
                    { key: 'my-appraisal', label: 'My Appraisal', visible: true, pinned: false, order: 0 },
                ]
            },
            {
                key: 'communication', label: 'Communication', visible: true, order: 6.5,
                items: [
                    { key: 'notices', label: 'Notices', visible: true, pinned: false, order: 0 },
                ]
            },
            {
                key: 'policies', label: 'Policies', visible: true, order: 7,
                items: [
                    { key: 'my-policies', label: 'Company Policies', visible: true, pinned: false, order: 0 },
                ]
            },
            {
                key: 'approvals', label: 'My Approvals', visible: true, order: 8,
                items: [
                    { key: 'approvals', label: 'Approval Inbox', visible: true, pinned: false, order: 0 },
                ]
            },
        ],
        // See Admin's sidebarTree above for the shape/rationale.
        sidebarTree: [
            { key: 'dashboard', label: 'Dashboard', visible: true, pinned: false, order: 0 },
            { key: 'quick-actions', label: 'Quick Actions', visible: true, pinned: false, order: 0.5 },
            {
                key: 'core-hr', label: 'Core HR', visible: true, order: 1,
                children: [
                    {
                        key: 'requests', label: 'Requests & Documents', visible: true, order: 0,
                        children: [
                            { key: 'my-requests', label: 'My Requests', visible: true, pinned: false, order: 0 },
                            { key: 'my-organization', label: 'My Organization', visible: true, pinned: false, order: 1 },
                            { key: 'org-chart', label: 'Org Chart', visible: true, pinned: false, order: 1.3 },
                            { key: 'reporting-graph', label: 'Reporting Graph', visible: true, pinned: false, order: 1.6 },
                            { key: 'my-documents', label: 'My Documents', visible: true, pinned: false, order: 2 },
                            { key: 'my-letters', label: 'My Letters', visible: true, pinned: false, order: 2.5 },
                            { key: 'resignation', label: 'My Resignation', visible: true, pinned: false, order: 3 },
                            { key: 'my-grievances', label: 'My Grievances', visible: true, pinned: false, order: 3.5 },
                            { key: 'my-assets', label: 'My Assets', visible: true, pinned: false, order: 3.6 },
                            { key: 'my-tickets', label: 'My Tickets', visible: false, pinned: false, order: 3.7 },
                        ]
                    },
                    {
                        key: 'recruitment', label: 'Recruitment', visible: true, order: 1,
                        children: [
                            { key: 'refer-candidate', label: 'Refer a Candidate', visible: true, pinned: false, order: 0 },
                        ]
                    },
                ]
            },
            {
                key: 'time-leave', label: 'Time & Leave', visible: true, order: 2,
                children: [
                    {
                        key: 'leaves', label: 'Leave Management', visible: true, order: 0,
                        children: [
                            { key: 'my-leaves', label: 'My Leaves', visible: true, pinned: false, order: 0 },
                            { key: 'leave-balances', label: 'Leave Balances', visible: true, pinned: false, order: 1 },
                        ]
                    },
                    {
                        key: 'attendance', label: 'Attendance', visible: true, order: 1,
                        children: [
                            { key: 'my-attendance', label: 'My Attendance', visible: true, pinned: false, order: 0 },
                            { key: 'att-calendar', label: 'Att. Calendar', visible: true, pinned: false, order: 1 },
                            { key: 'wfh-od-requests', label: 'WFH / OD', visible: true, pinned: false, order: 2 },
                            { key: 'regularization', label: 'Regularization', visible: true, pinned: false, order: 3 },
                            { key: 'my-comp-off', label: 'Comp-Off', visible: true, pinned: false, order: 4 },
                            { key: 'my-visit-reports', label: 'Visit Reports', visible: true, pinned: false, order: 5 },
                        ]
                    },
                    {
                        key: 'shifts', label: 'Shift & Roster', visible: true, order: 2,
                        children: [
                            { key: 'my-shift', label: 'My Shift', visible: true, pinned: false, order: 0 },
                            { key: 'my-schedule', label: 'My Schedule', visible: true, pinned: false, order: 1 },
                            { key: 'shift-swap', label: 'Shift Swaps', visible: true, pinned: false, order: 2 },
                            { key: 'my-shift-preference', label: 'Shift Preference', visible: true, pinned: false, order: 3 },
                        ]
                    },
                ]
            },
            {
                key: 'payroll-benefits', label: 'Payroll & Benefits', visible: true, order: 3,
                children: [
                    {
                        key: 'payroll', label: 'Payroll', visible: true, order: 0,
                        children: [
                            { key: 'salary-slips', label: 'Salary Slips', visible: true, pinned: false, order: 0 },
                            { key: 'my-loans', label: 'My Loans', visible: true, pinned: false, order: 1 },
                            { key: 'tax-declaration', label: 'Tax Declaration', visible: true, pinned: false, order: 2 },
                            { key: 'my-form16', label: 'Form 16', visible: true, pinned: false, order: 3 },
                            { key: 'my-tax-report', label: 'Tax Dashboard', visible: true, pinned: false, order: 4 },
                            { key: 'reimbursements', label: 'Reimbursements', visible: true, pinned: false, order: 5 },
                        ]
                    },
                ]
            },
            {
                key: 'performance', label: 'Performance', visible: true, order: 4,
                children: [
                    {
                        key: 'appraisal', label: 'Appraisal', visible: true, order: 0,
                        children: [
                            { key: 'my-appraisal', label: 'My Appraisal', visible: true, pinned: false, order: 0 },
                            { key: 'my-goals', label: 'My Goals', visible: true, pinned: false, order: 1 },
                            { key: 'my-reviews', label: 'My 360° Reviews', visible: true, pinned: false, order: 2, platforms: 'web' },
                            { key: 'recognition', label: 'Recognition & Surveys', visible: true, pinned: false, order: 3, platforms: 'web' },
                        ]
                    },
                ]
            },
            {
                key: 'settings-admin', label: 'Settings & Administration', visible: true, order: 5,
                children: [
                    {
                        key: 'communication', label: 'Communication', visible: true, order: 0,
                        children: [
                            { key: 'notices', label: 'Notices', visible: true, pinned: false, order: 0 },
                        ]
                    },
                    {
                        key: 'policies', label: 'Policies', visible: true, order: 1,
                        children: [
                            { key: 'my-policies', label: 'Company Policies', visible: true, pinned: false, order: 0 },
                        ]
                    },
                    {
                        key: 'approvals', label: 'Approvals', visible: true, order: 2,
                        children: [
                            { key: 'approvals', label: 'Approval Inbox', visible: true, pinned: false, order: 0 },
                        ]
                    },
                ]
            },
        ]
    },
    Manager: {
        defaultPage: null,
        defaultSidebarMode: 'expanded',
        customLinks: [{ ...DEFAULT_DOCS_LINK }],
        groups: [
            {
                key: 'team', label: 'Team', visible: true, order: 0,
                items: [
                    { key: 'manager-dashboard', label: 'Dashboard', visible: true, pinned: false, order: 0 },
                    { key: 'quick-actions', label: 'Quick Actions', visible: true, pinned: false, order: 0.5 },
                    { key: 'my-team', label: 'My Team', visible: true, pinned: false, order: 1 },
                    { key: 'delegations', label: 'Approval Delegations', visible: true, pinned: false, order: 2 },
                ]
            },
            {
                key: 'team-approvals', label: 'Approvals', visible: true, order: 1,
                items: [
                    { key: 'team-leaves', label: 'Team Leaves', visible: true, pinned: false, order: 0 },
                    { key: 'attd-approvals', label: 'Attd Approvals', visible: true, pinned: false, order: 1 },
                    { key: 'team-comp-off', label: 'Team Comp-Off', visible: true, pinned: false, order: 2 },
                    { key: 'team-wfh-od', label: 'Team WFH / OD', visible: true, pinned: false, order: 3 },
                    { key: 'regularization-requests', label: 'Regularization', visible: true, pinned: false, order: 4 },
                    { key: 'approvals', label: 'Approval Inbox', visible: true, pinned: false, order: 5 },
                ]
            },
            {
                key: 'team-req', label: 'Team Requests', visible: true, order: 2,
                items: [
                    { key: 'team-requests', label: 'Team Requests', visible: true, pinned: false, order: 0 },
                    { key: 'team-device-requests', label: 'Team Device Requests', visible: true, pinned: false, order: 1 },
                    { key: 'team-loans', label: 'Team Loans', visible: true, pinned: false, order: 2 },
                    { key: 'profile-update-requests', label: 'Profile Update Requests', visible: true, pinned: false, order: 3 },
                    { key: 'team-appraisals', label: 'Team Appraisals', visible: true, pinned: false, order: 4 },
                    { key: 'team-reimbursements', label: 'Team Reimbursements', visible: true, pinned: false, order: 5 },
                    { key: 'team-resignations', label: 'Team Resignations', visible: true, pinned: false, order: 6 },
                ]
            },
            {
                key: 'attendance', label: 'Attendance', visible: true, order: 3,
                items: [
                    { key: 'attd-scheduler', label: 'Attendance Calendar', visible: true, pinned: false, order: 0 },
                    { key: 'detailed-report', label: 'Detailed Report', visible: true, pinned: false, order: 1 },
                    { key: 'attendance-heatmap', label: 'Attendance Heatmap', visible: true, pinned: false, order: 2 },
                ]
            },
            {
                key: 'shifts', label: 'Shifts', visible: true, order: 4,
                items: [
                    { key: 'shift-assignments', label: 'Shift Assignments', visible: true, pinned: false, order: 0 },
                    { key: 'shift-swaps', label: 'Shift Swaps', visible: true, pinned: false, order: 1 },
                ]
            },
            {
                key: 'leaves', label: 'Leaves', visible: true, order: 5,
                items: [
                    { key: 'team-leave-calendar', label: 'Team Leave Calendar', visible: true, pinned: false, order: 0 },
                    { key: 'team-leave-balances', label: 'Leave Balances', visible: true, pinned: false, order: 1 },
                ]
            },
            {
                key: 'communication', label: 'Communication', visible: true, order: 6,
                items: [
                    { key: 'notices', label: 'Notices', visible: true, pinned: false, order: 0 },
                ]
            },
            {
                key: 'reports', label: 'Reports', visible: true, order: 7,
                items: [
                    { key: 'attendance-reports', label: 'Attendance Reports', visible: true, pinned: false, order: 0 },
                    { key: 'visit-reports', label: 'Visit Reports', visible: true, pinned: false, order: 1 },
                    { key: 'live-tracking', label: 'Live Tracking', visible: true, pinned: false, order: 2 },
                    { key: 'geo-fence-zones', label: 'Geo-fence Zones', visible: true, pinned: false, order: 3 },
                ]
            },
            {
                key: 'policies', label: 'Policies', visible: true, order: 8,
                items: [
                    { key: 'my-policies', label: 'Company Policies', visible: true, pinned: false, order: 0 },
                ]
            },
            {
                key: 'system', label: 'System', visible: true, order: 9,
                items: [
                    { key: 'sidebar-config', label: 'Sidebar Config', visible: true, pinned: false, order: 0 },
                ]
            }
        ],
        // See Admin's sidebarTree above for the shape/rationale. `manager-dashboard`
        // (not a generic 'dashboard' key — Manager's own PATH_MAP/ICON_MAP entry) is
        // promoted to the bare top-level leaf here; a legacy stored config that still
        // has it nested inside the 'team' group is self-healed forward by the
        // PROMOTIONS pass in GetSidebarConfig.
        sidebarTree: [
            { key: 'manager-dashboard', label: 'Dashboard', visible: true, pinned: false, order: 0 },
            { key: 'quick-actions', label: 'Quick Actions', visible: true, pinned: false, order: 0.5 },
            // 'team-hub' groups every "about my team" item under ONE category — previously
            // 'team'/'team-req' sat under 'core-hr' and 'team-approvals' sat under 'time-leave'
            // (mirroring Admin/HR's HR-domain taxonomy), which read as 3 unrelated places for a
            // Manager even though they're all just "my team's stuff." A stored config that still
            // has these 3 groups in their old category is self-healed by the GROUP_REGROUPS pass
            // in GetSidebarConfig (folder-level relocation, not the usual leaf-only REGROUPS).
            {
                key: 'team-hub', label: 'Team', visible: true, order: 1,
                children: [
                    {
                        key: 'team', label: 'My Team', visible: true, order: 0,
                        children: [
                            { key: 'my-team', label: 'My Team', visible: true, pinned: false, order: 1 },
                            { key: 'delegations', label: 'Approval Delegations', visible: true, pinned: false, order: 2 },
                        ]
                    },
                    {
                        key: 'team-req', label: 'Team Requests', visible: true, order: 1,
                        children: [
                            { key: 'team-requests', label: 'Team Requests', visible: true, pinned: false, order: 0 },
                            { key: 'team-device-requests', label: 'Team Device Requests', visible: true, pinned: false, order: 1 },
                            { key: 'team-loans', label: 'Team Loans', visible: true, pinned: false, order: 2 },
                            { key: 'profile-update-requests', label: 'Profile Update Requests', visible: true, pinned: false, order: 3 },
                            { key: 'team-appraisals', label: 'Team Appraisals', visible: true, pinned: false, order: 4 },
                            { key: 'team-goals', label: 'Team Goals & 1:1s', visible: true, pinned: false, order: 5 },
                            { key: 'team-reimbursements', label: 'Team Reimbursements', visible: true, pinned: false, order: 6 },
                            { key: 'team-resignations', label: 'Team Resignations', visible: true, pinned: false, order: 7 },
                            { key: 'team-grievances', label: 'Team Grievances', visible: true, pinned: false, order: 8 },
                            { key: 'team-tickets', label: 'Team Tickets', visible: false, pinned: false, order: 9 },
                        ]
                    },
                    {
                        key: 'team-approvals', label: 'Approvals', visible: true, order: 2,
                        children: [
                            { key: 'team-leaves', label: 'Team Leaves', visible: true, pinned: false, order: 0 },
                            { key: 'attd-approvals', label: 'Attd Approvals', visible: true, pinned: false, order: 1 },
                            { key: 'team-comp-off', label: 'Team Comp-Off', visible: true, pinned: false, order: 2 },
                            { key: 'team-wfh-od', label: 'Team WFH / OD', visible: true, pinned: false, order: 3 },
                            { key: 'regularization-requests', label: 'Regularization', visible: true, pinned: false, order: 4 },
                            { key: 'approvals', label: 'Approval Inbox', visible: true, pinned: false, order: 5 },
                        ]
                    },
                ]
            },
            {
                key: 'time-leave', label: 'Time & Leave', visible: true, order: 2,
                children: [
                    {
                        key: 'attendance', label: 'Attendance', visible: true, order: 1,
                        children: [
                            { key: 'attd-scheduler', label: 'Attendance Calendar', visible: true, pinned: false, order: 0 },
                            { key: 'detailed-report', label: 'Detailed Report', visible: true, pinned: false, order: 1 },
                            { key: 'attendance-heatmap', label: 'Attendance Heatmap', visible: true, pinned: false, order: 2 },
                        ]
                    },
                    {
                        key: 'shifts', label: 'Shifts', visible: true, order: 2,
                        children: [
                            { key: 'shift-assignments', label: 'Shift Assignments', visible: true, pinned: false, order: 0 },
                            { key: 'shift-swaps', label: 'Shift Swaps', visible: true, pinned: false, order: 1 },
                        ]
                    },
                    {
                        key: 'leaves', label: 'Leaves', visible: true, order: 3,
                        children: [
                            { key: 'team-leave-calendar', label: 'Team Leave Calendar', visible: true, pinned: false, order: 0 },
                            { key: 'team-leave-balances', label: 'Leave Balances', visible: true, pinned: false, order: 1 },
                        ]
                    },
                ]
            },
            {
                key: 'analytics-reports', label: 'Analytics & Reports', visible: true, order: 3,
                children: [
                    {
                        key: 'reports', label: 'Reports', visible: true, order: 0,
                        children: [
                            { key: 'attendance-reports', label: 'Attendance Reports', visible: true, pinned: false, order: 0 },
                            { key: 'visit-reports', label: 'Visit Reports', visible: true, pinned: false, order: 1 },
                            { key: 'live-tracking', label: 'Live Tracking', visible: true, pinned: false, order: 2 },
                            { key: 'geo-fence-zones', label: 'Geo-fence Zones', visible: true, pinned: false, order: 3 },
                        ]
                    },
                ]
            },
            {
                key: 'settings-admin', label: 'Settings & Administration', visible: true, order: 4,
                children: [
                    {
                        key: 'communication', label: 'Communication', visible: true, order: 0,
                        children: [
                            { key: 'notices', label: 'Notices', visible: true, pinned: false, order: 0 },
                        ]
                    },
                    {
                        key: 'policies', label: 'Policies', visible: true, order: 1,
                        children: [
                            { key: 'my-policies', label: 'Company Policies', visible: true, pinned: false, order: 0 },
                        ]
                    },
                    {
                        key: 'system', label: 'System', visible: true, order: 2,
                        children: [
                            // Web-only — the app has no screen for it (see MOBILE_SIDEBAR_HOW_IT_WORKS.md).
                            // Without this tag it defaults to 'both' and leaks onto mobile for any org
                            // that hasn't separately customized its Manager sidebar.
                            { key: 'sidebar-config', label: 'Sidebar Config', visible: true, pinned: false, order: 0, platforms: 'web' },
                        ]
                    },
                ]
            },
        ]
    }
};

// Resolves which SidebarConfig document a caller reads/writes for a role:
//   - real platform Admin (no req.ORGID) → null → the global/platform template
//   - HR/Owner (req.ORGID set) → the ROOT org id of their tree, so one tenant's
//     save never touches another tenant's sidebar on a shared DB
const resolveSidebarOrgScope = async (req) => {
    if (!req.ORGID) return null;
    const [rootId] = await fetchEntireTreeIds(req.ORGID);
    return rootId || req.ORGID;
};

// ─── Sidebar tree helpers ───────────────────────────────────────────────────
// Generic recursive helpers over the {key,label,visible,order,children?} node shape
// that replaced the old fixed group/item split. A node with a `children` array is a
// folder (renders as an accordion, at any depth); a node without one is a leaf
// (renders as a nav link). Nothing below assumes a fixed depth — the
// category/group/item split in DEFAULT_SIDEBAR_CONFIGS is just how deep the current
// data happens to go.

const isFolderNode = (n) => Array.isArray(n.children);

// First node anywhere in the tree with this key (depth-first), or null.
const findNodeDeep = (tree, key) => {
    for (const n of tree) {
        if (n.key === key) return n;
        if (isFolderNode(n)) {
            const found = findNodeDeep(n.children, key);
            if (found) return found;
        }
    }
    return null;
};

// Same, but LEAF-only, and also returns the sibling array it lives in, its index
// there, and its immediate parent's key (null if top-level) — needed to splice a node
// out during a REGROUP/PROMOTION move. Leaf-only is deliberate: a REGROUP/PROMOTION
// entry's `key` always names an item being relocated, never a folder — but a folder
// and one of its own leaves can share a key today (e.g. group `templates` containing
// leaf `templates`, group `employees` containing leaf `employees`), and a folder is
// always reached before its children in this depth-first walk. Matching folders too
// would let the folder silently win the lookup and make the move a no-op for exactly
// those items — findNodeDeep (folder-intent lookups: fromGroup/toGroup/REVEALS'
// `group`) is unaffected, it's deliberately allowed to match either kind of node.
const findNodeWithParent = (tree, key, parentKey = null) => {
    for (let i = 0; i < tree.length; i++) {
        const n = tree[i];
        if (isFolderNode(n)) {
            const found = findNodeWithParent(n.children, key, n.key);
            if (found) return found;
            continue;
        }
        if (n.key === key) return { node: n, siblings: tree, index: i, parentKey };
    }
    return null;
};

// Every leaf in the tree, paired with its immediate parent's key.
const collectLeavesWithParent = (tree, parentKey = null, out = []) => {
    for (const n of tree) {
        if (isFolderNode(n)) collectLeavesWithParent(n.children, n.key, out);
        else out.push({ node: n, parentKey });
    }
    return out;
};

// groupKey → categoryKey, derived from the default tree's top two levels (never
// hand-maintained — a new category, or a group moving categories in
// DEFAULT_SIDEBAR_CONFIGS, is picked up automatically).
const buildGroupCategoryMap = (defaultTree) => {
    const map = {};
    for (const top of defaultTree) {
        if (!isFolderNode(top)) continue; // categories are folders; the bare 'dashboard' leaf isn't
        for (const child of top.children) {
            if (isFolderNode(child)) map[child.key] = top.key;
        }
    }
    return map;
};

// Find a folder by key anywhere in `tree`; if missing, create it (cloned from the
// default tree, attached under whichever ancestor the default tree puts it under,
// creating that ancestor too if it's ALSO missing) and return it. Used when a
// REGROUP's target doesn't exist in storage yet.
const ensureFolder = (tree, defaultTree, key) => {
    const existing = findNodeDeep(tree, key);
    if (existing) return existing;

    const defaultNode = findNodeDeep(defaultTree, key);
    const fresh = defaultNode
        ? { key: defaultNode.key, label: defaultNode.label, visible: true, order: defaultNode.order, children: [] }
        : { key, label: key, visible: true, order: 999, children: [] };

    const findParentInDefault = (nodes, target, parent = null) => {
        for (const n of nodes) {
            if (n === target) return parent;
            if (isFolderNode(n)) {
                const found = findParentInDefault(n.children, target, n);
                if (found !== undefined) return found;
            }
        }
        return undefined;
    };
    const parentDefaultNode = defaultNode ? findParentInDefault(defaultTree, defaultNode) : null;
    if (parentDefaultNode) {
        ensureFolder(tree, defaultTree, parentDefaultNode.key).children.push(fresh);
    } else {
        tree.push(fresh);
    }
    return fresh;
};

// One-time conversion of a legacy flat {groups:[{key,label,items:[...]}]} doc into
// the new tree — runs only when a stored doc has `groups` but no `sidebarTree` yet.
// `dashboard` is unwrapped out of the old `main` group into a bare top-level leaf
// (matching the mockup — Dashboard sits outside every category); every other group
// is nested under whichever category DEFAULT_SIDEBAR_CONFIGS says it belongs to.
// Unrecognized/custom groups fall into a catch-all 'more' category so nothing an
// admin already customized is ever silently dropped. Not persisted here — it's
// saved for real the next time the org uses the Sidebar Config editor (same lazy
// migration precedent as featuresConfig.moduleToggles, see
// Docs/SIDEBAR_HOW_IT_WORKS.md §5).
const migrateLegacyGroupsToTree = (groups, defaultTree) => {
    const groupCategoryMap = buildGroupCategoryMap(defaultTree);
    const categoryMeta = {};
    for (const top of defaultTree) {
        if (isFolderNode(top)) categoryMeta[top.key] = { label: top.label, order: top.order };
    }

    const tree = [];
    const categoriesByKey = {};
    const more = { key: 'more', label: 'More', visible: true, order: 999, children: [] };

    for (const g of (groups || [])) {
        if (g.key === 'main') {
            const dashItem = (g.items || [])[0];
            if (dashItem) tree.push({ ...dashItem });
            continue;
        }
        const folder = {
            key: g.key, label: g.label, visible: g.visible, order: g.order,
            isCustom: g.isCustom || false,
            children: (g.items || []).map(i => ({ ...i })),
        };
        const catKey = groupCategoryMap[g.key];
        if (catKey) {
            if (!categoriesByKey[catKey]) {
                categoriesByKey[catKey] = {
                    key: catKey, label: categoryMeta[catKey]?.label || catKey,
                    visible: true, order: categoryMeta[catKey]?.order ?? 999, children: [],
                };
            }
            categoriesByKey[catKey].children.push(folder);
        } else {
            more.children.push(folder);
        }
    }

    Object.values(categoriesByKey).sort((a, b) => a.order - b.order).forEach(c => tree.push(c));
    if (more.children.length) tree.push(more);
    return tree;
};

// GET /admin/sidebar-config/:role
export const GetSidebarConfig = async (req, res) => {
    try {
        const { role } = req.params;
        if (!['Admin', 'HR', 'Employee', 'Manager'].includes(role)) {
            return res.status(400).json({ success: false, message: 'Invalid role. Must be Admin, HR, Employee, or Manager.' });
        }

        const orgScopeId = await resolveSidebarOrgScope(req);

        // Escape hatch — if a deploy adds new sidebar items but the merge below isn't injecting
        // them (e.g. stored config has a stale snapshot), Admin can pass ?reset=true to wipe
        // the stored config and fall back to fresh defaults.
        if (req.query.reset === "true" && req.Role === "Admin") {
            await SidebarConfig.deleteOne({ role, organizationID: orgScopeId })
            const defaultData = { role, ...DEFAULT_SIDEBAR_CONFIGS[role] }
            return res.status(200).json({ success: true, data: defaultData, isDefault: true, isPersonal: false, reset: true })
        }

        // Self-reset — a Manager/Employee/HR can drop THEIR OWN personal override
        // (?personal=true&reset=true) and fall back to their org's shared default.
        // Unlike the Admin-only branch above, this never touches the shared doc.
        if (req.query.reset === "true" && req.query.personal === "true" && (req.EMid || req.HRid)) {
            const identity = req.EMid ? { employeeID: req.EMid } : { hrID: req.HRid };
            await SidebarConfig.deleteOne({ role, organizationID: orgScopeId, ...identity });
            // Fall through to the normal resolution below, which will now find no
            // personal doc and resolve the shared org/role default instead.
        }

        // Personal (per-employee) override — resolved BEFORE the shared org/role
        // default. Only an Employee/Manager (req.EMid) or HR (req.HRid) caller can
        // have one; a real platform Admin never does. See
        // Docs/SIDEBAR_HOW_IT_WORKS.md §4a.
        let config = null;
        if (req.EMid) {
            config = await SidebarConfig.findOne({ role, organizationID: orgScopeId, employeeID: req.EMid });
        } else if (req.HRid) {
            config = await SidebarConfig.findOne({ role, organizationID: orgScopeId, hrID: req.HRid });
        }
        // Captured before the shared-default fallback below can overwrite `config` —
        // tells the caller (and the "Customize My Sidebar" page) whether what's being
        // returned is their own saved personal override or just the shared default.
        const isPersonal = !!config;

        // Own org tree's shared default next; fall back to the global/platform
        // template. employeeID/hrID explicitly null here — without it, `findOne`
        // could match some OTHER person's personal override sitting in the same
        // (role, organizationID) bucket instead of the actual shared doc. Resolved
        // even when a personal override was already found — it's also the source
        // of truth for the label self-heal below (a personal doc's own labels are
        // synced from it, since it's an admin-owned rename, not the user's).
        let sharedConfig = await SidebarConfig.findOne({ role, organizationID: orgScopeId, employeeID: null, hrID: null });
        if (!sharedConfig && orgScopeId) {
            sharedConfig = await SidebarConfig.findOne({ role, organizationID: null, employeeID: null, hrID: null });
        }
        if (!config) {
            config = sharedConfig;
        }

        // Org-level feature gates: when a consumer (Manager/Employee/HR with req.ORGID)
        // requests their sidebar, strip items whose feature is disabled in their org's WorkingHours.
        // Admin has no ORGID → gets the full list (needed for editing the sidebar config).
        const orgGatedKeys = new Set();
        if (req.ORGID) {
            const wh = await WorkingHours.findOne({ organizationID: req.ORGID })
                .select('attendanceApprovalEnabled')
                .lean();
            if (wh?.attendanceApprovalEnabled !== true) {
                orgGatedKeys.add('attd-approvals');
            }
            // Standalone vs group: a lone-org tenant (whole tree == 1 org) has no
            // multi-org structure to manage, so it edits its own company via the
            // "Company Profile" self-editor and the multi-org "Organizations" screen
            // is hidden. Group tenants get the reverse. On any resolution error we
            // fall back to the group layout (show Organizations) — never strand a
            // multi-org tenant, and it matches the pre-existing behavior.
            let treeSize = 2;
            try { treeSize = (await fetchEntireTreeIds(req.ORGID)).length; } catch { /* keep group default */ }
            if (treeSize <= 1) {
                orgGatedKeys.add('organizations');
                // Cross-Org Manager Approvals only makes sense when there's an actual
                // group tree to have cross-org managers in — hide it for standalone tenants.
                orgGatedKeys.add('cross-org-approvals');
            } else {
                orgGatedKeys.add('company-profile');
            }
        } else {
            // Platform Admin (no ORGID) manages every tenant → multi-org screen only,
            // never the single-org self-editor.
            orgGatedKeys.add('company-profile');
        }
        const isItemAllowed = (i, platform) => {
            if (orgGatedKeys.has(i.key)) return false;
            if (platform === 'mobile' || platform === 'web') {
                const p = i.platforms || 'both';
                if (p !== 'both' && p !== platform) return false;
            }
            return true;
        };

        // Plan-feature group gating — data-driven, single source of truth.
        // For every feature in FEATURE_REGISTRY that declares `sidebarGroups`, if the
        // org's plan does NOT entitle it, that group is "plan-locked" (kept in the response
        // but tagged `locked`, so the Owner can see it exists and could be unlocked — an
        // upsell moment, unlike the org-toggle gate below which is the org's OWN choice).
        // This mirrors the API-level requirePlanFeature guard, so the sidebar and the APIs
        // always agree on entitlement (locking the sidebar item is cosmetic; the route guard
        // is the real enforcement). Adding a new gated module needs ZERO changes here — just
        // a registry row. Admin has no ORGID → always sees the full sidebar (needed to edit
        // the config), so `planLockedGroups` only ever gets populated for a real tenant.
        const planLockedGroups = new Map(); // groupKey → friendly feature label (for the lock tease)
        const hiddenGroupKeys = new Set();
        if (req.ORGID) {
            // Resolve the plan once, then check each gating feature against it.
            const plan = await resolvePlanForOrg(req.ORGID).catch(() => null);
            for (const feat of FEATURE_REGISTRY) {
                if (!feat.sidebarGroups?.length) continue;
                // defaultOn rows (lettersModuleEnabled, appraisalModuleEnabled, ...) were never
                // plan-gated — they ship ungated so existing tenants keep access. A plan that has
                // simply never defined the key must NOT read as "not entitled" here, same fallback
                // buildOrgDefaultsFromPlan already applies (see planDefaults.js). Using plain
                // planFeature() for these rows incorrectly tagged the group `locked` for every org,
                // regardless of its own org-toggle — see Docs/SIDEBAR_HOW_IT_WORKS.md.
                const entitled = feat.defaultOn ? planFeatureDefault(plan, feat.key) : planFeature(plan, feat.key);
                if (!entitled) {
                    feat.sidebarGroups.forEach(k => planLockedGroups.set(k, feat.label));
                }
            }
        }
        // Org-toggle gating — data-driven, second pass over the SAME registry used above, but keyed
        // off the live Organization document's own field (orgField) rather than the subscription plan.
        // A feature can be plan-entitled yet still OFF for this specific org (e.g. biometric hardware
        // not yet configured, geofencing not set up) — this hides the corresponding item/group
        // regardless of plan entitlement. Adding a new org-toggle gate needs ZERO changes below this
        // block — just a registry row with `orgField` + `sidebarGroups`/`sidebarItemKeys`.
        if (req.ORGID) {
            // Bucket-based rows (legacyOrgField present, even if null — see planRegistry.js
            // header comment) are read via getModuleToggle (bucket-first, legacy-fallback).
            // Rows WITHOUT legacyOrgField (biometricEnabled, geoAutoAttendanceEnabled, ...)
            // are NOT migrated — read their orgField directly, exactly as before.
            const org = await Organization.findOne({ _id: req.ORGID })
                .select('biometricConfig.enabled attendanceConfig.geoAutoAttendanceEnabled featuresConfig.moduleToggles featuresConfig.visitTrackingEnabled featuresConfig.liveTrackingModuleEnabled featuresConfig.recruitmentEnabled shiftsEnabled')
                .lean();
            for (const feat of FEATURE_REGISTRY) {
                if (!feat.orgField || (!feat.sidebarGroups?.length && !feat.sidebarItemKeys?.length)) continue;
                const isOn = feat.legacyOrgField !== undefined
                    ? getModuleToggle(org, feat.key, { legacyPath: feat.legacyOrgField, defaultOn: feat.defaultOn })
                    : (feat.defaultOn ? getByPath(org, feat.orgField) !== false : getByPath(org, feat.orgField) === true);
                if (!isOn) {
                    feat.sidebarGroups?.forEach(k => hiddenGroupKeys.add(k));
                    feat.sidebarItemKeys?.forEach(k => orgGatedKeys.add(k));
                }
            }
        }
        const isGroupAllowed = (g) => !hiddenGroupKeys.has(g.key);

        // Standalone tenants get the Company Profile self-editor instead of the
        // multi-org screen (orgGatedKeys carries 'organizations' only in that case).
        const isStandaloneTenant = orgGatedKeys.has('organizations');

        // Single place that turns raw groups into the served payload: applies the
        // org-toggle/topology gate (group, hard-hidden) + platform gate (item), then — for
        // standalone tenants — GUARANTEES the Company Profile self-edit path is never
        // stranded by a stored config that hid its group/item (force both visible). This is
        // the golden rule: hiding must never remove a standalone tenant's only way to edit
        // its own org. A group that's ONLY plan-locked (not also org/topology-hidden) is kept
        // in the array and tagged `locked`/`lockLabel` instead of being filtered out — each
        // frontend sidebar decides whether to actually tease it (Owner) or drop it client-side
        // exactly like a hidden group (everyone else); see Docs/SIDEBAR_HOW_IT_WORKS.md.
        // The Owner-only "locked, upgrade to unlock" tease is implemented ENTIRELY in the
        // three web ConfigurableXSidebar.jsx components (only they know to check `locked`
        // and hide it from non-Owner viewers). A mobile client is a different, unaudited
        // codebase — with no guarantee it strips an unrecognized `locked` field, sending one
        // would leak a real, populated, navigable-looking group to EVERY mobile viewer
        // regardless of role. So `platform=mobile` never receives a plan-locked group at
        // all: it's filtered out here, fully absent, exactly like an org-toggle-hidden one.
        // Recursive replacement for the old flat finalizeGroups: same responsibilities
        // (org-toggle/topology gate on folders, platform gate on leaves, the
        // standalone-tenant "never strand Company Profile" guarantee, plan-lock
        // tagging), generalized to any depth. A folder is dropped entirely (returns
        // null) if group-gated, mobile-plan-locked; a leaf is dropped if item-gated or
        // platform-mismatched. Empty-folder pruning stays a FRONTEND concern (same
        // division of responsibility as today — see the sidebar renderers' own
        // "drop empty group after filtering" step), so an emptied folder is still
        // returned here, just with an empty `children` array.
        const finalizeNode = (node, platform) => {
            if (!isFolderNode(node)) {
                return isItemAllowed(node, platform) ? node : null;
            }
            if (!isGroupAllowed(node)) return null;
            if (platform === 'mobile' && planLockedGroups.has(node.key)) return null;
            let children = node.children.map(c => finalizeNode(c, platform)).filter(Boolean);
            let visible = node.visible;
            if (isStandaloneTenant && children.some(c => c.key === 'company-profile')) {
                visible = true;
                // Clone only the forced item so we never mutate DEFAULT_SIDEBAR_CONFIGS.
                children = children.map(c => c.key === 'company-profile' ? { ...c, visible: true } : c);
            }
            const lockLabel = planLockedGroups.get(node.key);
            return lockLabel
                ? { ...node, visible, children, locked: true, lockLabel }
                : { ...node, visible, children };
        };
        const finalizeTree = (tree, platform) => (tree || []).map(n => finalizeNode(n, platform)).filter(Boolean);

        if (!config) {
            // Return default config without persisting
            let defaultData = { role, ...DEFAULT_SIDEBAR_CONFIGS[role] };
            const platform = req.query.platform;
            defaultData.sidebarTree = finalizeTree(defaultData.sidebarTree, platform);
            return res.status(200).json({ success: true, data: defaultData, isDefault: true, isPersonal: false });
        }

        // Merge: inject any default nodes that don't exist in the stored tree yet
        // (handles new features added after the org first saved their config)
        const defaults = DEFAULT_SIDEBAR_CONFIGS[role];
        if (defaults?.sidebarTree) {
            const configObj = config.toObject ? config.toObject() : { ...config };
            let storedTree = (configObj.sidebarTree && configObj.sidebarTree.length)
                ? JSON.parse(JSON.stringify(configObj.sidebarTree))
                : migrateLegacyGroupsToTree(configObj.groups, defaults.sidebarTree);

            // Backfill: nodes created via "New Group"/"New Category" always have a
            // custom_ prefix.
            const backfillCustom = (nodes) => {
                for (const n of nodes) {
                    if (n.key?.startsWith('custom_') && !n.isCustom) n.isCustom = true;
                    if (isFolderNode(n)) backfillCustom(n.children);
                }
            };
            backfillCustom(storedTree);

            // Self-heal: collapse duplicate sibling nodes that share a key. Every rule below
            // assumes key uniqueness among siblings, but a stored doc saved mid-migration
            // could have persisted a duplicate — concretely, an empty folder shell from a
            // past injectMissing pass sitting alongside the real folder GROUP_REGROUPS later
            // relocated in beside it (see Docs/SIDEBAR_HOW_IT_WORKS.md §9, Manager's
            // 'team-hub > team' group). A duplicate silently breaks the editor: it looks up a
            // group by key alone (first match) but applies edits to EVERY node with that key,
            // so an admin can edit an empty/hidden duplicate while a visible one somewhere
            // else changes along with it, or vice-versa. Runs before every other self-heal
            // pass so nothing downstream has to reason about duplicates. Merges by unioning
            // children (first occurrence wins on conflict) and keeping the FIRST node's own
            // fields, since that's the one findGroup/updateGroup in the editor actually
            // resolves to.
            const dedupeSiblingKeys = (nodes) => {
                const seen = new Map();
                const out = [];
                for (const n of nodes) {
                    const prior = seen.get(n.key);
                    if (!prior) { seen.set(n.key, n); out.push(n); continue; }
                    if (isFolderNode(prior) && isFolderNode(n)) {
                        const existingChildKeys = new Set(prior.children.map(c => c.key));
                        for (const c of n.children) {
                            if (!existingChildKeys.has(c.key)) prior.children.push(c);
                        }
                    }
                    // Non-folder duplicate, or a folder/leaf key clash — nothing sane to merge,
                    // just drop the extra copy.
                }
                for (const n of out) {
                    if (isFolderNode(n)) n.children = dedupeSiblingKeys(n.children);
                }
                return out;
            };
            storedTree = dedupeSiblingKeys(storedTree);

            // Self-heal: relocate a node whose default parent changed under a sidebar redesign (e.g. a
            // group split carving a new sub-group out of an existing one, or a group moving under a new
            // category). Only relocates a node when it is STILL sitting under its OLD default parent for
            // this stored tree — if the admin already moved it elsewhere (including under a custom
            // folder), it is left untouched. Must run BEFORE the "inject missing defaults" pass below so
            // a relocated node is never also re-injected into its old location.
            const REGROUPS = [
                // Admin/HR: employees → employee-lifecycle
                { key: 'deputations', fromGroup: 'employees', toGroup: 'employee-lifecycle' },
                { key: 'employee-transfer', fromGroup: 'employees', toGroup: 'employee-lifecycle' },
                { key: 'resignations', fromGroup: 'employees', toGroup: 'employee-lifecycle' },
                { key: 'reporting-graph', fromGroup: 'employees', toGroup: 'employee-lifecycle' },
                { key: 'cross-org-approvals', fromGroup: 'employees', toGroup: 'employee-lifecycle' },
                { key: 'profile-update-requests', fromGroup: 'employees', toGroup: 'employee-lifecycle' },
                // Admin/HR: payroll → payroll-settings
                { key: 'statutory-config', fromGroup: 'payroll', toGroup: 'payroll-settings' },
                { key: 'tax-config', fromGroup: 'payroll', toGroup: 'payroll-settings' },
                { key: 'tax-declarations', fromGroup: 'payroll', toGroup: 'payroll-settings' },
                { key: 'payslip-settings', fromGroup: 'payroll', toGroup: 'payroll-settings' },
                { key: 'reimbursement-categories', fromGroup: 'payroll', toGroup: 'payroll-settings' },
                { key: 'incentive-types', fromGroup: 'payroll', toGroup: 'payroll-settings' },
                // Admin/HR: the standalone "Templates" group is retired. Its one item now
                // lists ONLY payslip/tax-slip templates (letter designs moved to Letter
                // Types → Design), so it belongs with the other payroll settings. The now-
                // empty 'templates' group is left in the stored config and dropped at render
                // time by the sidebars' "hide empty groups" filter.
                { key: 'templates', fromGroup: 'templates', toGroup: 'payroll-settings' },
                // Admin/HR: attendance → attendance-tracking
                { key: 'visit-reports', fromGroup: 'attendance', toGroup: 'attendance-tracking' },
                { key: 'client-locations', fromGroup: 'attendance', toGroup: 'attendance-tracking' },
                { key: 'live-tracking', fromGroup: 'attendance', toGroup: 'attendance-tracking' },
                { key: 'attendance-heatmap', fromGroup: 'attendance', toGroup: 'attendance-tracking' },
                { key: 'biometric-devices', fromGroup: 'attendance', toGroup: 'attendance-tracking' },
                // Admin/HR: older tenants still have "Geo-fence Zones" sitting with unrelated
                // master-data items (Organizations/Departments/...) instead of next to Visit
                // Reports, so the two read as unrelated features in completely different parts
                // of the sidebar even though they're the same "attendance tracking" story.
                { key: 'client-locations', fromGroup: 'organization', toGroup: 'attendance-tracking' },
                // HR only: its "Visit Reports" landed in the Reports group instead of
                // attendance-tracking (Admin's did too, but from the 'attendance' group above,
                // already covered). Scoped to HR — Manager also has a group literally named
                // 'reports' holding its OWN already-correctly-colocated Visit Reports +
                // Geo-fence Zones, and Manager has no 'attendance-tracking' group in its
                // defaults, so this rule must never fire for Manager (see role-guard below).
                { key: 'visit-reports', fromGroup: 'reports', toGroup: 'attendance-tracking', role: 'HR' },
                // HR only: shifts → reports (fromGroup won't match on Admin docs, no-op there)
                { key: 'shift-reports', fromGroup: 'shifts', toGroup: 'reports' },
                { key: 'hr-reports', fromGroup: 'shifts', toGroup: 'reports' },
                // Manager: manager → { team, team-approvals, team-req, attendance, shifts, leaves, communication, reports }
                { key: 'manager-dashboard', fromGroup: 'manager', toGroup: 'team' },
                { key: 'my-team', fromGroup: 'manager', toGroup: 'team' },
                { key: 'delegations', fromGroup: 'manager', toGroup: 'team' },
                { key: 'team-leaves', fromGroup: 'manager', toGroup: 'team-approvals' },
                { key: 'attd-approvals', fromGroup: 'manager', toGroup: 'team-approvals' },
                { key: 'team-comp-off', fromGroup: 'manager', toGroup: 'team-approvals' },
                { key: 'team-wfh-od', fromGroup: 'manager', toGroup: 'team-approvals' },
                { key: 'regularization-requests', fromGroup: 'manager', toGroup: 'team-approvals' },
                { key: 'approvals', fromGroup: 'manager', toGroup: 'team-approvals' },
                { key: 'team-requests', fromGroup: 'manager', toGroup: 'team-req' },
                { key: 'team-device-requests', fromGroup: 'manager', toGroup: 'team-req' },
                { key: 'team-loans', fromGroup: 'manager', toGroup: 'team-req' },
                { key: 'profile-update-requests', fromGroup: 'manager', toGroup: 'team-req' },
                { key: 'team-appraisals', fromGroup: 'manager', toGroup: 'team-req' },
                { key: 'team-reimbursements', fromGroup: 'manager', toGroup: 'team-req' },
                { key: 'team-resignations', fromGroup: 'manager', toGroup: 'team-req' },
                { key: 'attd-scheduler', fromGroup: 'manager', toGroup: 'attendance' },
                { key: 'detailed-report', fromGroup: 'manager', toGroup: 'attendance' },
                { key: 'attendance-heatmap', fromGroup: 'manager', toGroup: 'attendance' },
                { key: 'shift-assignments', fromGroup: 'manager', toGroup: 'shifts' },
                { key: 'shift-swaps', fromGroup: 'manager', toGroup: 'shifts' },
                { key: 'geo-fence-zones', fromGroup: 'manager', toGroup: 'reports' },
                { key: 'team-leave-calendar', fromGroup: 'manager', toGroup: 'leaves' },
                { key: 'team-leave-balances', fromGroup: 'manager', toGroup: 'leaves' },
                { key: 'notices', fromGroup: 'manager', toGroup: 'communication' },
                // Discovered via live production inspection (2026-08-31): several tenants'
                // 'organization' ("Master Data") group still holds a handful of items whose
                // OWN group has existed for a while — pre-existing drift the merge never had
                // a rule to clean up, unrelated to the category restructure itself. Same
                // safety rule as every other REGROUP: only relocates an item that is STILL
                // sitting in 'organization' — an org that already moved one of these itself
                // (including into a custom group) is left alone. `holidays`/`working-hours`/
                // `weekly-offs`/`job-grades` are NOT included here — those are genuinely
                // still meant to live in 'organization'/Master Data by design, not drift.
                { key: 'leave-types', fromGroup: 'organization', toGroup: 'leaves' },
                { key: 'shift-management', fromGroup: 'organization', toGroup: 'shifts' },
                { key: 'salary-sets', fromGroup: 'organization', toGroup: 'payroll' },
                { key: 'salaries', fromGroup: 'organization', toGroup: 'payroll' },
                { key: 'biometric-devices', fromGroup: 'organization', toGroup: 'attendance-tracking' },
                { key: 'hr-users', fromGroup: 'organization', toGroup: 'employees', role: 'Admin' },
                { key: 'hr-profiles', fromGroup: 'organization', toGroup: 'employees', role: 'HR' },
            ];
            for (const rg of REGROUPS) {
                if (rg.role && rg.role !== role) continue;
                const found = findNodeWithParent(storedTree, rg.key);
                if (!found || found.parentKey !== rg.fromGroup) continue; // not sitting in its old default parent — already moved/customized, leave alone
                const fromParent = findNodeDeep(storedTree, rg.fromGroup);
                if (fromParent?.isCustom) continue;
                const [node] = found.siblings.splice(found.index, 1);
                const toParent = ensureFolder(storedTree, defaults.sidebarTree, rg.toGroup);
                // Guard against ever creating a second sibling with this key (see the
                // dedupeSiblingKeys pass above for why that's worth guarding against) —
                // the destination already having this leaf would mean it got there some
                // other way; drop this now-redundant copy rather than duplicate it.
                if (!toParent.children.some(c => c.key === node.key)) toParent.children.push(node);
            }

            // Self-heal: promote a node straight to the TOP LEVEL of the tree (not into
            // another folder) — currently just Manager's dashboard, which used to live
            // inside the 'team' group before Dashboard became a standalone top-level
            // entry for every role (Admin/HR/Employee already had it unwrapped via their
            // legacy 'main' group, which migrateLegacyGroupsToTree handles directly).
            // Same safety rule as REGROUPS: only fires if the node is STILL sitting in
            // its old parent.
            const PROMOTIONS = [
                { key: 'manager-dashboard', fromGroup: 'team' },
            ];
            for (const pr of PROMOTIONS) {
                const found = findNodeWithParent(storedTree, pr.key);
                if (!found || found.parentKey !== pr.fromGroup) continue;
                const fromParent = findNodeDeep(storedTree, pr.fromGroup);
                if (fromParent?.isCustom) continue;
                const [node] = found.siblings.splice(found.index, 1);
                storedTree.unshift(node);
            }

            // Self-heal: relocate a whole FOLDER (group) to a different parent category,
            // keeping its own children untouched. REGROUPS/PROMOTIONS above only ever move a
            // LEAF (by design — findNodeWithParent is leaf-only); this is the folder-level
            // counterpart, needed when a group's category changes but the group itself isn't
            // being split apart. Same safety rule: only fires if the group is STILL a direct
            // child of its old default parent category (an admin who already moved it — even
            // into a custom folder — is left alone), and skipped if that old parent was
            // custom-renamed/repurposed. Currently only Manager's 2026-09-03 "Team" consolidation
            // (see Docs/SIDEBAR_HOW_IT_WORKS.md §9): 'team' and 'team-req' used to sit under
            // 'core-hr', 'team-approvals' under 'time-leave' — all 3 moved under a new top-level
            // 'team-hub' category so a Manager's team-related items live in one place.
            const GROUP_REGROUPS = [
                { key: 'team', fromGroup: 'core-hr', toGroup: 'team-hub' },
                { key: 'team-req', fromGroup: 'core-hr', toGroup: 'team-hub' },
                { key: 'team-approvals', fromGroup: 'time-leave', toGroup: 'team-hub' },
            ];
            for (const gr of GROUP_REGROUPS) {
                const fromParent = findNodeDeep(storedTree, gr.fromGroup);
                if (!fromParent || !isFolderNode(fromParent) || fromParent.isCustom) continue;
                const idx = fromParent.children.findIndex(c => c.key === gr.key && isFolderNode(c));
                if (idx === -1) continue;
                const [node] = fromParent.children.splice(idx, 1);
                const toParent = ensureFolder(storedTree, defaults.sidebarTree, gr.toGroup);
                // The node's old `order` was only ever meaningful among its OLD siblings — it
                // never shared a parent with its new siblings, so there's no user ordering
                // decision to preserve here. Resync to the new default's order (same as
                // ensureFolder's own fresh-clone behavior) so it lands in the right slot.
                const defaultNode = findNodeDeep(defaults.sidebarTree, gr.key);
                if (defaultNode) node.order = defaultNode.order;
                // Guard against creating a second sibling with this key — e.g. an empty
                // shell injectMissing already cloned into the destination this same pass.
                // Merge the relocated node's real children into it instead of duplicating.
                const existing = toParent.children.find(c => c.key === node.key);
                if (!existing) {
                    toParent.children.push(node);
                } else if (isFolderNode(existing) && isFolderNode(node)) {
                    const existingChildKeys = new Set(existing.children.map(c => c.key));
                    for (const c of node.children) {
                        if (!existingChildKeys.has(c.key)) existing.children.push(c);
                    }
                }
            }

            // Retired items: keys the product no longer has a page for.
            //
            // The merge below only ever INJECTS missing defaults — it has no concept of an
            // item that was removed, so a stored sidebar keeps a retired key forever and
            // renders a link to a route that no longer exists. Nothing tells the user why
            // the page is blank. Listed explicitly rather than derived as "any stored key
            // not in defaults", because that rule would also delete every item an admin
            // added by hand.
            const RETIRED_ITEM_KEYS = new Set([
                // "Your Letters" — listed the 41 shipped letter types as though the company
                // had authored them, identically for every company. Removed 2026-08-18 with
                // the catalog itself (scripts/deleteSystemLetterTypes.js).
                'letters-gallery',
            ]);
            storedTree = storedTree.filter(n => !RETIRED_ITEM_KEYS.has(n.key));
            const stripRetired = (nodes) => {
                for (const n of nodes) {
                    if (!isFolderNode(n)) continue;
                    n.children = n.children.filter(c => !RETIRED_ITEM_KEYS.has(c.key));
                    stripRetired(n.children);
                }
            };
            stripRetired(storedTree);

            // Build a map of leafKey → correct immediate-parent key from defaults
            const defaultItemGroup = {};
            for (const { node, parentKey } of collectLeavesWithParent(defaults.sidebarTree)) {
                defaultItemGroup[node.key] = parentKey;
            }

            // Build a count of how many folders each leaf appears in anywhere in the
            // stored tree (to detect migration duplicates)
            const itemGroupCount = {};
            for (const { node } of collectLeavesWithParent(storedTree)) {
                itemGroupCount[node.key] = (itemGroupCount[node.key] || 0) + 1;
            }

            // Remove leaves from folders where they don't belong (prevents duplicates after config
            // migrations). Custom folders are exempt — the user deliberately moved items there.
            // Leaves that appear only once are kept regardless of folder — the user intentionally
            // moved them. Only true duplicates (same leaf under multiple folders) are stripped from
            // the non-default folder. Runs at every depth — a folder key never collides with its own
            // leaf's key in `defaultItemGroup` (that map only ever holds leaf keys), so this is safe
            // even where a folder and one of its leaves happen to share a key today (e.g. group
            // `employees` containing leaf `employees`).
            const pruneMisplacedLeaves = (nodes) => {
                for (const n of nodes) {
                    if (!isFolderNode(n)) continue;
                    if (!n.isCustom) {
                        n.children = n.children.filter(c => {
                            if (isFolderNode(c)) return true;
                            const correctParent = defaultItemGroup[c.key];
                            return !correctParent || correctParent === n.key || itemGroupCount[c.key] === 1;
                        });
                    }
                    pruneMisplacedLeaves(n.children);
                }
            };
            pruneMisplacedLeaves(storedTree);

            // Inject any default node missing from the stored tree — a whole missing
            // folder is cloned in full (skipping any of its leaves that already exist
            // elsewhere in storage); a missing leaf under an existing folder is added
            // on its own. Recurses to any depth, so a newly-added default sub-folder
            // inside an existing folder is picked up too.
            const allStoredLeafKeys = new Set(collectLeavesWithParent(storedTree).map(l => l.node.key));
            const cloneMissingSubtree = (defNode) => {
                if (!isFolderNode(defNode)) {
                    if (allStoredLeafKeys.has(defNode.key)) return null;
                    allStoredLeafKeys.add(defNode.key);
                    return { platforms: 'both', ...defNode };
                }
                const children = defNode.children.map(cloneMissingSubtree).filter(Boolean);
                return { ...defNode, children };
            };
            const injectMissing = (storedSiblings, defaultSiblings) => {
                for (const defNode of defaultSiblings) {
                    const storedNode = storedSiblings.find(n => n.key === defNode.key);
                    if (!storedNode) {
                        const cloned = cloneMissingSubtree(defNode);
                        if (cloned) storedSiblings.push(cloned);
                    } else if (isFolderNode(defNode)) {
                        if (!isFolderNode(storedNode)) storedNode.children = [];
                        injectMissing(storedNode.children, defNode.children);
                    }
                }
            };
            injectMissing(storedTree, defaults.sidebarTree);

            // Self-heal: rename items whose default label changed (e.g. "Reimbursement Categories" → "Reim. Categories")
            // Only overrides when the stored label still matches the OLD default text — preserves user's custom renames.
            const RENAMES = [
                { key: 'reimbursement-categories', oldLabel: 'Reimbursement Categories', newLabel: 'Reim. Categories' },
                { key: 'leave-adjustments', oldLabel: 'Adjustments', newLabel: 'Leave Adjustments' },
                // "Template Library" listed letter designs it could not correctly edit; it is
                // now payslip/tax-slip only, and the old name is what sent people looking for
                // letters here.
                { key: 'templates', oldLabel: 'Template Library', newLabel: 'Payslip Templates' },
                // Admin/HR called this page "Attd. Calendar", Manager called the SAME page
                // (same route, two different item keys) "Attd Scheduler" — same feature, two
                // different names depending on which role's sidebar you were looking at.
                // Unified on the page's own on-screen title ("Attendance Calendar").
                { key: 'attendance-scheduler', oldLabel: 'Attd. Calendar', newLabel: 'Attendance Calendar' },
                { key: 'attd-scheduler', oldLabel: 'Attd Scheduler', newLabel: 'Attendance Calendar' },
                // HR and Manager said "Issue Notices" while Admin and Employee said "Notices"
                // for the identical feature — unified on "Notices".
                { key: 'notices', oldLabel: 'Issue Notices', newLabel: 'Notices' },
                // Full audit (2026-08-19) of every item key against its resolved route found
                // these 3 more Admin/HR pairs that render the exact same org-wide page under
                // different text. Deliberately did NOT touch Manager's parallel "Team X" items
                // (Team Loans, Team Comp-Off, Team Reimbursements, ...) — that prefix is a
                // consistently-applied, intentional signal that the view is scoped to the
                // manager's own team, not a drift bug.
                { key: 'leaves', oldLabel: 'Leaves Requests', newLabel: 'Leaves' },
                // HR's own copy of the "manage HR user accounts" page — Admin calls the item
                // 'hr-users'/"HR Users", HR's stored config still has the older key/label pair.
                { key: 'hr-profiles', oldLabel: 'HR Profiles', newLabel: 'HR Users' },
                // Scoped to Admin only: Employee has its own, genuinely different 'wfh-od-requests'
                // item (personal WFH/OD request submission, a different route) that currently
                // happens to carry the identical old label text — an unscoped rule would relabel
                // that unrelated page too.
                { key: 'wfh-od-requests', oldLabel: 'WFH / OD', newLabel: 'WFH / OD Requests', role: 'Admin' },
            ];
            const applyRenames = (nodes) => {
                for (const n of nodes) {
                    if (isFolderNode(n)) { applyRenames(n.children); continue; }
                    const r = RENAMES.find(x => x.key === n.key && n.label === x.oldLabel && (!x.role || x.role === role));
                    if (r) n.label = r.newLabel;
                }
            };
            applyRenames(storedTree);

            // Self-heal: resync item/group labels from the org's CURRENT shared default
            // into a personal override. "Customize My Sidebar" (MySidebarConfigPage.jsx)
            // has no rename control — a personal doc's label is always just whatever the
            // shared default's label was at the time the user last saved, never the
            // user's own choice. So when an admin later renames something in the Sidebar
            // Config Editor, every existing personal override for that role/org is left
            // showing the stale label forever unless the user notices and hits "Reset".
            // Unlike the hardcoded RENAMES self-heal above (which must check the stored
            // label still matches an old default, since it can't tell a hand-customized
            // label from a stale one), this can safely overwrite unconditionally by key —
            // there's no such thing as a hand-customized label on a personal doc.
            if (isPersonal && sharedConfig) {
                const sharedLabelByKey = {};
                const collectLabels = (nodes) => {
                    for (const n of (nodes || [])) {
                        sharedLabelByKey[n.key] = n.label;
                        if (isFolderNode(n)) collectLabels(n.children);
                    }
                };
                collectLabels(sharedConfig.sidebarTree);
                const syncLabels = (nodes) => {
                    for (const n of nodes) {
                        if (sharedLabelByKey[n.key] !== undefined) n.label = sharedLabelByKey[n.key];
                        if (isFolderNode(n)) syncLabels(n.children);
                    }
                };
                syncLabels(storedTree);
            }

            // Self-heal: reveal items that SHIPPED hidden as placeholders and whose pages
            // now exist. The merge above only injects items that are MISSING, so a tenant
            // who saved a sidebar while a placeholder was present would keep it hidden
            // forever — the feature would silently never appear for them.
            //
            // This is safe to force only because these keys were never visible to anyone:
            // a stored `false` cannot be a user's decision to hide them, it is the
            // placeholder value. Do NOT add a key here that has ever shipped visible.
            const REVEALS = [
                // Letters & Documents — Phase 2 (authoring) pages now exist.
                // 'letters-issued' / 'letters-issue' stay hidden until Phase 3 ships their
                // routes; there is no catch-all route, so a visible item with no route
                // renders the full-screen error page.
                { group: 'letters', items: ['letters-issued', 'letters-issue', 'letters-types', 'letters-brand-profiles', 'letters-settings'] },
                // Employee self-service — Phase 5b shipped /employee/dashboard/my-letters,
                // so the placeholder can finally be revealed. It has never shipped visible,
                // which is the precondition for forcing it on here: a stored `false` cannot
                // be an employee's own decision to hide it.
                { group: 'requests', items: ['my-letters'] },
            ];
            for (const rv of REVEALS) {
                const folder = findNodeDeep(storedTree, rv.group);
                if (!folder || folder.isCustom) continue;
                if (folder.visible === false) folder.visible = true;
                for (const c of (folder.children || [])) {
                    if (rv.items.includes(c.key) && c.visible === false) c.visible = true;
                }
            }

            // Return merged config (not persisted — admin saves explicitly)
            let mergedConfig = { ...configObj, sidebarTree: storedTree };

            // Inject the default Docs link into existing org configs (matched by URL so a
            // renamed/reordered copy is left alone and never duplicated). First strip any
            // legacy docs link (old subdomain) so the in-app /docs link replaces it cleanly.
            mergedConfig.customLinks = (mergedConfig.customLinks || []).filter(l => !LEGACY_DOCS_URLS.includes(l?.url));
            if (!mergedConfig.customLinks.some(l => l?.url === DEFAULT_DOCS_LINK.url)) {
                mergedConfig.customLinks = [{ ...DEFAULT_DOCS_LINK }, ...mergedConfig.customLinks];
            }

            // Platform + org-gate filtering: mobile app sends ?platform=mobile, web sends nothing
            const platform = req.query.platform;
            mergedConfig.sidebarTree = finalizeTree(mergedConfig.sidebarTree, platform);

            return res.status(200).json({ success: true, data: mergedConfig, isDefault: false, isPersonal });
        }

        // Fallback: role has no default tree (shouldn't happen for known roles, but guard it)
        const platform = req.query.platform;
        let fallbackData = config.toObject ? config.toObject() : { ...config };
        fallbackData.sidebarTree = finalizeTree(fallbackData.sidebarTree || [], platform);
        return res.status(200).json({ success: true, data: fallbackData, isDefault: false, isPersonal });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// Which role-tab(s)' Sidebar Config a caller may save. Mirrors HandleUnifiedLogin's own
// availableRoles computation (UnifiedAuth.controller.js) — including its HR<->Employee
// cross-link resolution via linkedHRID/linkedEmployeeID — so "which sidebar tabs can I
// edit" always matches "which roles I can actually log in as", rather than a fixed
// role-vs-role hierarchy. Admin can log in as every role (see login's "Give Admins
// access to preview all roles"), so it short-circuits.
export const restrictSidebarConfigRoleAccess = async (req, res, next) => {
    if (req.userType === 'Admin') return next();

    try {
        const availableRoles = new Set();

        if (req.userType === 'HumanResources') {
            availableRoles.add('HR');
            const hr = await HumanResources.findById(req.HRid).select('linkedEmployeeID');
            if (hr?.linkedEmployeeID) {
                const linkedEmployee = await Employee.findOne({ _id: hr.linkedEmployeeID, status: 'Active' }).select('role');
                if (linkedEmployee) {
                    const empRole = (linkedEmployee.role === 'HR' || linkedEmployee.role === 'Admin') ? 'Employee' : linkedEmployee.role;
                    availableRoles.add(empRole);
                    if (empRole === 'Manager') availableRoles.add('Employee');
                }
            }
        } else if (req.userType === 'Employee') {
            const empRole = (req.Role === 'HR' || req.Role === 'Admin') ? 'Employee' : req.Role;
            availableRoles.add(empRole);
            if (empRole === 'Manager') availableRoles.add('Employee');

            const employee = await Employee.findById(req.EMid).select('linkedHRID');
            if (employee?.linkedHRID) {
                const linkedHR = await HumanResources.findOne({ _id: employee.linkedHRID, status: { $ne: 'Inactive' } }).select('_id');
                if (linkedHR) availableRoles.add('HR');
            }
        }

        if (!availableRoles.has(req.params.role)) {
            return res.status(403).json({
                success: false,
                message: `Access Denied: your account isn't available as ${req.params.role}, so you can't edit its sidebar configuration.`
            });
        }
        next();
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// PUT /admin/sidebar-config/:role
export const UpdateSidebarConfig = async (req, res) => {
    try {
        const { role } = req.params;
        if (!['Admin', 'HR', 'Employee', 'Manager'].includes(role)) {
            return res.status(400).json({ success: false, message: 'Invalid role. Must be Admin, HR, Employee, or Manager.' });
        }

        const orgScopeId = await resolveSidebarOrgScope(req);

        const { defaultPage, defaultSidebarMode, customLinks } = req.body;
        // Strip GetSidebarConfig's ephemeral, server-computed `locked`/`lockLabel` annotation
        // (see finalizeTree) before persisting, at every depth — the editor round-trips whatever
        // it fetched, so a plan-locked folder's tag would otherwise ride along in this save.
        // SidebarNodeSchema doesn't declare either field today, so Mongoose's default strict
        // casting already drops them; this is a defensive belt-and-suspenders so a future schema
        // change (e.g. a Mixed field) can't turn a transient plan-lock state into permanently
        // persisted stored data.
        const stripEphemeral = (nodes) => (nodes || []).map(({ locked, lockLabel, children, ...n }) => ({
            ...n,
            isCustom: n.key?.startsWith('custom_') ? true : (n.isCustom || false),
            ...(children ? { children: stripEphemeral(children) } : {}),
        }));
        const sidebarTree = stripEphemeral(req.body.sidebarTree);

        // ?personal=true saves to the CALLER'S OWN override doc instead of the shared
        // org/role default — only meaningful for an Employee/Manager (req.EMid) or HR
        // (req.HRid) caller; ignored (falls through to the normal shared save) for
        // anyone else, e.g. a real platform Admin, who has no personal identity to
        // scope to. See Docs/SIDEBAR_HOW_IT_WORKS.md §4a.
        const isPersonal = req.query.personal === 'true' && (!!req.EMid || !!req.HRid);
        const identity = isPersonal
            ? (req.EMid ? { employeeID: req.EMid, hrID: null } : { hrID: req.HRid, employeeID: null })
            : { employeeID: null, hrID: null };

        const updated = await SidebarConfig.findOneAndUpdate(
            { role, organizationID: orgScopeId, ...identity },
            { $set: { role, organizationID: orgScopeId, ...identity, defaultPage, defaultSidebarMode, sidebarTree, customLinks } },
            { new: true, upsert: true, runValidators: true }
        );

        logAction(req, 'UPDATE', 'SidebarConfig', updated._id, 'SidebarConfig', null, updated.toObject(), `Sidebar Config Updated for role: ${role}${isPersonal ? ' (personal override)' : orgScopeId ? ` (org tree: ${orgScopeId})` : ' (global template)'}`);

        return res.status(200).json({ success: true, message: `Sidebar config for ${role} saved successfully`, data: updated });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};
