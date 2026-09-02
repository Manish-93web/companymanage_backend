import { AppNotification } from "../models/AppNotification.model.js"

// Release notes we want visible in the "What's New" dialog (notification bell → What's New).
// Upserts by `aggregationKey` so re-running on boot is safe and idempotent.
const RELEASES = [
    {
        aggregationKey: "whatsnew-v2.5-dept-hierarchy",
        version: "2.5",
        title: "Sub-Departments, Sub-Designations & Job Grades",
        body: [
            "You can now organize departments and designations in a 2-level hierarchy.",
            "Example: Product & Development → Software Development → Product Engineer.",
            "Also new: Job Grades (L1–L10 bands) as an orthogonal seniority axis,",
            "visible on every employee row and transfer record.",
            "Tip: on the Departments page, click '+ Sub' on any root department to add a child."
        ].join(" "),
        category: "whats_new",
        type: "feature",
        priority: "high",
        targetType: "role",
        targetRoles: ["Admin", "HR", "HR-HR", "HR-Admin", "HR-Manager"],
        link: "/hr/dashboard/departments",
        isActive: true
    },
    {
        aggregationKey: "whatsnew-v2.6-bulk-salary-onboarding",
        version: "2.6",
        title: "Bulk Salary Onboarding + Dynamic Incentive Types",
        body: [
            "Onboard an entire org's salary structure in one Excel upload —",
            "SalarySets + per-employee Salaries + Incentives, all in 3 sheets.",
            "Download a pre-filled template, edit amounts, upload, validate, apply.",
            "Incentive types are now admin-configurable (Performance, Festival, Attendance, etc.),",
            "each with its own Taxable / Non-Taxable flag and tax section.",
            "SalarySets also gained Tax + Statutory classification (includeInPFBase, includeInESIBase, etc.)",
            "so payroll PF/ESI/Gratuity calculations are now flag-driven, not keyword-guessed."
        ].join(" "),
        category: "whats_new",
        type: "feature",
        priority: "high",
        targetType: "role",
        targetRoles: ["Admin", "HR", "HR-HR", "HR-Admin", "HR-Manager"],
        link: "/hr/dashboard/salaries",
        isActive: true
    },
    {
        aggregationKey: "whatsnew-v2.7-variable-pay",
        version: "2.7",
        title: "Variable Pay — Credits AND Debits, Single + Bulk",
        body: [
            "Incentive Types now have a Direction — Credit (adds to pay) or Debit (subtracts).",
            "Debits cover Mess Fee, Uniform Recovery, Fine, Advance Recovery — 6 new defaults seeded.",
            "New Bulk Variable Pay dialog on the Salary Calc page: pick a type, fill amounts in a grid,",
            "apply to many employees in one shot. Shortcuts: '/' focus search, Enter to next row,",
            "Ctrl+Enter submits. After success click 'Add Another Type' to stay in flow.",
            "Per-row ⚡ Variable Pay button pinned to each employee on the Salary Calc table."
        ].join(" "),
        category: "whats_new",
        type: "feature",
        priority: "high",
        targetType: "role",
        targetRoles: ["Admin", "HR", "HR-HR", "HR-Admin", "HR-Manager"],
        link: "/hr/dashboard/salary-calculation",
        isActive: true
    },
    {
        aggregationKey: "whatsnew-v2.8-statutory-engine",
        version: "2.8",
        title: "Statutory Payroll Live — PF / ESI / PT / TDS wired",
        body: [
            "Monthly salary calc now actually deducts Provident Fund, ESI, Professional Tax and TDS",
            "based on each org's StatutoryConfig. Payslip gets a new Statutory Breakdown block",
            "showing employee-side (deducted) and employer-side (CTC cost) contributions.",
            "Per-employee overrides added on the profile: PF Opt-Out, ESI Manual Exempt,",
            "and Tax Regime Preference (Old / New / Org Default). Investment declarations already",
            "feed into TDS — employees on the Old regime see full 80C benefit."
        ].join(" "),
        category: "whats_new",
        type: "feature",
        priority: "high",
        targetType: "role",
        targetRoles: ["Admin", "HR", "HR-HR", "HR-Admin", "HR-Manager"],
        link: "/hr/dashboard/statutory-config",
        isActive: true
    },
    {
        aggregationKey: "whatsnew-v2.9-revision-hold-skip",
        version: "2.9",
        title: "Salary Revisions, Hold Workflow & Inline Skip-EMI",
        body: [
            "Revise CTC from any employee profile — tracks old CTC, new CTC, effective date, approver.",
            "Mid-month hikes auto-prorate: X days at old CTC + Y days at new CTC.",
            "New Salary Revisions page tracks Pending / Approved / Applied / Rejected.",
            "Salary Hold: dedicated Hold / Release endpoints with mandatory reason and full audit trail.",
            "Multi-select rows on Salary Calc + 'Hold Selected' sticky bar for KYC-pending cohorts.",
            "Inline Skip EMI: click the Loan EMI amount itself to open the confirm dialog.",
            "Pro-rata for mid-month joiners/leavers now respects Last Working Day as stop-pay bound."
        ].join(" "),
        category: "whats_new",
        type: "feature",
        priority: "high",
        targetType: "role",
        targetRoles: ["Admin", "HR", "HR-HR", "HR-Admin", "HR-Manager"],
        link: "/hr/dashboard/salary-revisions",
        isActive: true
    },
    {
        aggregationKey: "whatsnew-v3.0-roles-permissions",
        version: "3.0",
        title: "Roles & Permissions — Enterprise Access Control",
        body: [
            "Full role-based access control is now live. Create custom roles (e.g. 'Payroll Auditor', 'Leave Admin'),",
            "toggle granular permissions per module in a real-time matrix, and assign roles to any HR or Employee.",
            "Permissions cascade via inheritance — child roles automatically inherit from parents.",
            "Field-level privacy masking: hide Salary, PAN, Aadhaar from specific roles.",
            "Automation rules: auto-assign roles when an employee joins a department.",
            "Operational scopes: limit a user's power to specific org branches or teams.",
            "Click 'Take Tour' on the Roles & Permissions page for a guided walkthrough."
        ].join(" "),
        category: "whats_new",
        type: "feature",
        priority: "high",
        targetType: "role",
        targetRoles: ["Admin", "HR-Admin"],
        link: "/admin/dashboard/role-manager",
        isActive: true
    },
    {
        aggregationKey: "whatsnew-v3.0-manager-dashboard",
        version: "3.0",
        title: "Manager Dashboard — Your Team at a Glance",
        body: [
            "Managers now land on a dedicated dashboard instead of jumping straight to My Team.",
            "See live team attendance (present / on leave / absent) with a progress bar,",
            "6 KPI cards, all pending approval counts (Leave, WFH/OD, Regularization, Comp-Off, Resignations),",
            "recent leave activity feed, and probation-due alerts — all in one screen.",
            "Every card and pending badge is clickable — zero extra navigation.",
            "Click 'Take Tour' in the top-right corner for a step-by-step walkthrough."
        ].join(" "),
        category: "whats_new",
        type: "feature",
        priority: "high",
        targetType: "role",
        targetRoles: ["Manager"],
        link: "/manager/dashboard",
        isActive: true
    },
    {
        aggregationKey: "whatsnew-v3.0-cross-org-managers",
        version: "3.0",
        title: "Cross-Org Managers — Manage Across Branches",
        body: [
            "Organizations can now enable 'Allow Cross-Org Managers' to let managers from any branch",
            "report into employees of another branch — breaking the old hard org-boundary restriction.",
            "Each manager in the dropdown is tagged with 'Cross-Org' when they belong to a different org.",
            "Approval workflows automatically detect cross-org relationships and notify both sides.",
            "Configure this per-organization from Admin → Organization Settings → Advanced.",
            "Cross-org KPIs are visible on the Admin dashboard to track inter-branch reporting health."
        ].join(" "),
        category: "whats_new",
        type: "feature",
        priority: "high",
        targetType: "role",
        targetRoles: ["Admin", "HR-Admin"],
        link: "/admin/dashboard/organizations",
        isActive: true
    },
    {
        aggregationKey: "whatsnew-v3.0-attendance-heatmap",
        version: "3.0",
        title: "Attendance Heatmap — Visual Monthly Overview",
        body: [
            "New heatmap view shows every employee's daily attendance status for the full month in a grid.",
            "Color-coded cells: green (Present), yellow (Half-day/Leave), red (Absent), grey (Weekly Off/Holiday).",
            "The date header row stays sticky as you scroll through large teams.",
            "Available for HR, Admin, and Managers (team-scoped). Filter by department or search by name.",
            "Click any cell to drill into that employee's attendance calendar for the selected day.",
            "Access it from: HR Dashboard → Attendance Heatmap, or Manager → Attendance Heatmap."
        ].join(" "),
        category: "whats_new",
        type: "feature",
        priority: "high",
        targetType: "role",
        targetRoles: ["Admin", "HR", "HR-HR", "HR-Admin", "HR-Manager", "Manager"],
        link: "/hr/dashboard/attendance-heatmap",
        isActive: true
    },
    {
        aggregationKey: "whatsnew-v3.0-deputation-integration",
        version: "3.0",
        title: "Deputation — Attendance & Leave Now Org-Aware",
        body: [
            "Deputed employees now automatically follow the working org's geo-fence zones, shift policies,",
            "and working hours config during check-in and check-out — not their home org's.",
            "Leave requests use the working org's holiday calendar and available leave types.",
            "Date validation prevents end date before start date.",
            "Overlap detection blocks two concurrent Active deputations on the same employee.",
            "All deputation changes (add, update, end, permanent salary org) are now fully audit-logged."
        ].join(" "),
        category: "whats_new",
        type: "update",
        priority: "normal",
        targetType: "role",
        targetRoles: ["Admin", "HR", "HR-HR", "HR-Admin", "HR-Manager"],
        link: "/hr/dashboard/deputation",
        isActive: true
    },
    {
        aggregationKey: "whatsnew-v3.0-permission-gates",
        version: "3.0",
        title: "Granular Permission Gates on All Action Buttons",
        body: [
            "Every sensitive action button is now guarded by a specific permission key —",
            "Approve WFH/OD (WFHOD_APPROVE), Approve Attendance (ATTENDANCE_APPROVAL),",
            "Manage Geo-Fence (LOCATION_TRACKING_VIEW), Transfer Employees (EMPLOYEE_TRANSFER),",
            "Manage Deputation (DEPUTATION_MANAGE), Approve Profile Updates (PROFILE_UPDATE_APPROVE),",
            "Approve Full & Final Settlement (FFS_APPROVE), Manage Arrears (ARREAR_MANAGE), and more.",
            "Assign these via Roles & Permissions to give teams exactly the access they need."
        ].join(" "),
        category: "whats_new",
        type: "update",
        priority: "normal",
        targetType: "role",
        targetRoles: ["Admin", "HR-Admin"],
        link: "/admin/dashboard/role-manager",
        isActive: true
    }
]

export const seedWhatsNew = async () => {
    let created = 0, updated = 0
    for (const r of RELEASES) {
        const result = await AppNotification.updateOne(
            { aggregationKey: r.aggregationKey },
            { $set: r, $setOnInsert: { createdByType: "System" } },
            { upsert: true }
        ).catch(e => {
            // Tolerate race condition on concurrent boots — unique index catches it
            if (e?.code !== 11000) throw e
            return null
        })
        if (!result) continue
        if (result.upsertedCount) created++
        else if (result.modifiedCount) updated++
    }
    if (created || updated) {
        console.log(`[Seed] What's New: ${created} created, ${updated} updated`)
    }
}
