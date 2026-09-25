/**
 * Plan registry — the SINGLE source of truth for which feature flags and quota
 * dimensions a Plan can define. Driven by code (not the DB) because every flag /
 * quota must ultimately be enforced by code; the registry keeps that enforcement
 * coupling honest and in one place.
 *
 * To add a feature or quota: add ONE row here. The Plan model stores values as
 * Mongoose Maps keyed by these `key`s (so no schema change), the Admin Plans
 * editor renders its toggles/inputs by iterating this registry (fetched via
 * GET /api/v1/plan/registry), and the quota helper reads `channel`/`metered` to
 * decide what to enforce. Nothing is hardcoded downstream.
 *
 * `sidebarGroups` (optional): the sidebar group key(s) this feature entitles.
 * `sidebarItemKeys` (optional): same idea, but hides individual item(s) inside
 * a group that otherwise stays visible (e.g. `biometric-devices` living inside
 * the always-visible `attendance` group).
 * GetSidebarConfig applies BOTH of these against TWO independent signals:
 *   1. Plan entitlement — `planFeature(plan, feat.key)` — is this org's SUBSCRIPTION
 *      allowed to use the feature at all?
 *   2. Org's own toggle — `feat.orgField` read off the live Organization document —
 *      has THIS org actually turned the feature on (independent of what the plan allows)?
 * Either being false hides the group/item. A new gated module (plan-only, org-toggle-only,
 * or both) just adds a registry row here, with ZERO changes to the sidebar controller.
 * Keep `sidebarGroups`/`sidebarItemKeys` keys in sync with the group/item `key`s in
 * DEFAULT_SIDEBAR_CONFIGS (Admin.controller.js).
 *
 * `orgField` vs `legacyOrgField`: rows that opt into the generic per-org module
 * bucket (Organization.featuresConfig.moduleToggles) set `orgField` to a
 * `featuresConfig.moduleToggles.<key>` path — this is where buildOrgDefaultsFromPlan
 * seeds new orgs AND where HandleCreateOrganization/HandleUpdateOrganization write
 * admin edits. `legacyOrgField` (present, possibly `null`) marks such a row and
 * gives the OLD dotted path some tenants may still have data at from before this
 * field existed as a bucket entry — reads always go through getModuleToggle()
 * (utils/orgFeatureToggles.js), which checks the bucket first and falls back to
 * `legacyOrgField` only if the bucket key is unset. Rows WITHOUT a `legacyOrgField`
 * property (e.g. `biometricEnabled`, `whatsappEnabled`) are NOT bucket-based — their
 * `orgField` is read directly, exactly as before.
 */

// ─── Feature flags ────────────────────────────────────────────────────────────
// Each flag maps onto a real Organization toggle that existing code already
// checks (so flipping it off genuinely gates the feature). `orgField` is the
// dotted path on Organization that buildOrgDefaultsFromPlan seeds at onboard.
export const FEATURE_REGISTRY = [
    { key: 'whatsappEnabled',      label: 'WhatsApp',        group: 'Channels', orgField: 'whatsappEnabled' },
    { key: 'emailEnabled',         label: 'Email',           group: 'Channels', orgField: null },  // gate is the quota; no per-org toggle today
    { key: 'smsEnabled',           label: 'SMS',             group: 'Channels', orgField: null },  // inert until an SMS sender exists
    { key: 'visitTrackingEnabled', label: 'Visit Tracking',  group: 'Modules',  orgField: 'featuresConfig.moduleToggles.visitTrackingEnabled', legacyOrgField: 'featuresConfig.visitTrackingEnabled',
      sidebarItemKeys: ['visit-reports', 'my-visit-reports'] },
    { key: 'shiftsEnabled',        label: 'Shifts',          group: 'Modules',  orgField: 'featuresConfig.moduleToggles.shiftsEnabled', legacyOrgField: 'shiftsEnabled',
      // sidebarGroups hides the whole 'shifts' group ONLY WHILE an item is still
      // inside it — an org that dragged a shift item into a different group via
      // the Sidebar Config editor (e.g. into 'employees' or 'organization') breaks
      // it out from under that gate entirely, since group-hide has nothing to do
      // with where the item currently lives. sidebarItemKeys is the belt-and-
      // suspenders fix: it matches on the ITEM's key regardless of which group
      // it's sitting in, so a relocated item is still caught. Lists every role's
      // key spelling for the same feature — Admin/HR use
      // shift-management/shift-assignment/shift-schedule/shift-swap/bulk-weekly-off,
      // Employee uses my-shift/my-schedule (+ shared shift-swap), Manager uses the
      // PLURAL shift-assignments/shift-swaps (different keys, not a typo).
      // 'shift-reports' (reports group) and 'hr-reports' (general HR reports hub,
      // NOT shift-specific — deliberately excluded) predate this list.
      sidebarGroups: ['shifts'],
      sidebarItemKeys: [
          'shift-reports',
          'shift-management', 'shift-assignment', 'shift-schedule', 'shift-swap', 'bulk-weekly-off',
          'my-shift', 'my-schedule', 'my-shift-preference',
          'shift-assignments', 'shift-swaps',
      ] },
    { key: 'auditEnabled',         label: 'Audit Logs',      group: 'Modules',  orgField: 'featuresConfig.moduleToggles.auditEnabled', legacyOrgField: 'featuresConfig.auditEnabled' },
    { key: 'biometricEnabled',        label: 'Biometric Integration',      group: 'Modules', orgField: 'biometricConfig.enabled',
      sidebarItemKeys: ['biometric-devices'] },
    { key: 'geoAutoAttendanceEnabled', label: 'Geo-fence Auto Attendance', group: 'Modules', orgField: 'attendanceConfig.geoAutoAttendanceEnabled',
      sidebarItemKeys: ['client-locations', 'geo-fence-zones'] },
    // Live Tracking shipped with NO gate at all (always visible). `defaultOn: true`
    // makes GetSidebarConfig read the org field as `!== false` instead of `=== true`,
    // and buildOrgDefaultsFromPlan fall back to true when a plan doesn't define this
    // key — so existing orgs (field absent) and existing plans (key absent) both keep
    // working; only an explicit opt-out (org OR plan) turns it off. See the 'letters'
    // note above — this is that exact pattern applied.
    { key: 'liveTrackingModuleEnabled', label: 'Live Tracking', group: 'Modules', orgField: 'featuresConfig.moduleToggles.liveTrackingModuleEnabled', legacyOrgField: 'featuresConfig.liveTrackingModuleEnabled',
      sidebarItemKeys: ['live-tracking'], defaultOn: true },
    // Letters & Documents shipped with NO gate at all (see the 'NOTE ON letters' block
    // below — deliberately ungated at the PLAN/SKU level, since both SKUs need it).
    // This is the org-level toggle only, same defaultOn pattern as Live Tracking above:
    // existing orgs (field absent) keep the module; only an explicit opt-out hides it.
    // sidebarGroups hides the whole Admin/HR 'letters' group; sidebarItemKeys additionally
    // covers Employee's 'my-letters', which lives inside the 'requests' group, not 'letters'.
    // No legacy field ever existed for this one (it shipped ungated) — legacyOrgField is
    // explicitly `null` (not omitted) to mark it as a moduleToggles-bucket row with no
    // fallback path, same convention as the 6 migrated rows above.
    { key: 'lettersModuleEnabled', label: 'Letters & Documents', group: 'Modules', orgField: 'featuresConfig.moduleToggles.lettersModuleEnabled', legacyOrgField: null,
      sidebarGroups: ['letters'], sidebarItemKeys: ['my-letters'], defaultOn: true },
    // Tenant-level entitlement (not an Organization toggle): gates dedicated-database
    // provisioning/migration. orgField:null → never seeded onto the org; checked via
    // planFeature(plan, 'dedicatedDbEnabled') in utils/tenantProvisioning.js.
    { key: 'dedicatedDbEnabled',   label: 'Dedicated Database', group: 'Modules', orgField: null },
    // ── Productization: the two module SKUs ───────────────────────────────────
    // recruitmentEnabled → the Recruitment/ATS + Career Portal module.
    // hrmsEnabled        → the core HRMS modules (payroll/attendance/leave …).
    // The 3 SKUs are combinations: HRMS+Recruitment (both), HRMS only (hrms),
    // Recruit only (recruitment). The hire-bridge requires BOTH.
    // `sidebarGroups` drives GetSidebarConfig's data-driven group hiding.
    // NOTE ON 'letters': it is gated by NEITHER SKU, deliberately.
    // The gating below is SUBTRACTIVE — for every feature the plan does NOT entitle,
    // that feature's sidebarGroups are hidden. So listing a group under two features
    // means "hidden unless the plan has BOTH", not "either". Letters is needed by both
    // SKUs (a Recruit-only tenant must still issue offer/appointment letters — the
    // offer letter is the central artifact of an ATS; an HRMS-only tenant must still
    // issue relieving/experience letters), and that OR cannot be expressed here. So the
    // group is left ungated rather than accidentally requiring both modules.
    // If letters ever needs its own entitlement, add a dedicated `lettersEnabled`
    // feature key AND seed it true in utils/planDefaults.js for existing plans first —
    // planFeature() on an absent key is falsy, which would hide it for every tenant.
    { key: 'recruitmentEnabled',   label: 'Recruitment / Career Portal', group: 'Modules', orgField: 'featuresConfig.moduleToggles.recruitmentEnabled', legacyOrgField: 'featuresConfig.recruitmentEnabled',
      sidebarGroups: ['recruitment'] },
    { key: 'hrmsEnabled',          label: 'HRMS (Payroll / Attendance / Leave)', group: 'Modules', orgField: null,
      sidebarGroups: ['employees', 'employee-lifecycle', 'payroll', 'payroll-settings', 'appraisal', 'attendance', 'attendance-tracking', 'workflow-engine', 'leaves', 'shifts', 'communication', 'policies', 'templates', 'reports'] },
    // ── Org-level toggles for previously plan-only-gated modules ──────────────
    // Reports/Loans/Appraisal were only ever covered by hrmsEnabled's blanket plan-SKU
    // gate above (orgField: null — no per-org control). These 3 rows add a REAL per-org
    // on/off switch on top of that, same defaultOn:true/legacyOrgField:null pattern as
    // liveTrackingModuleEnabled/lettersModuleEnabled (previously-ungated module getting
    // its first toggle — existing orgs must not lose access).
    //
    // Reports is deliberately SIDEBAR-ONLY (no requireOrgFeature route guard exists for
    // it) — it's ~100% GET (viewing/exporting already-computed data), so there's no
    // natural "create" action to gate the way Shifts/Letters/Loans have one, and gating
    // a GET route would violate this codebase's established "never gate reads" rule
    // (see Docs/SIDEBAR_HOW_IT_WORKS.md). Same category as whatsappEnabled/emailEnabled/
    // smsEnabled above — a real toggle, enforced by hiding the nav, not the API.
    { key: 'reportsModuleEnabled', label: 'Reports', group: 'Modules',
      orgField: 'featuresConfig.moduleToggles.reportsModuleEnabled', legacyOrgField: null, defaultOn: true,
      // Item-level, not group-level: Manager's 'reports' group is a mixed bag
      // (attendance-reports, visit-reports, live-tracking, geo-fence-zones) where 3 of 4
      // items are ALREADY independently gated by other rows — hiding the whole group would
      // wrongly double-hide those. Employee has no 'reports' group at all (its report-like
      // items — my-visit-reports, my-tax-report — are already gated by their own rows).
      sidebarItemKeys: ['shift-reports', 'hr-reports', 'attendance-reports', 'employee-report', 'employee-master', 'income-tax-report', 'statutory-reports', 'probation-reports', 'salary-reports'] },
    // Loans is never its own group in any role — always an item inside another group,
    // spelled differently per role (Admin/HR: 'loans' inside payroll; Employee: 'my-loans';
    // Manager: 'team-loans' inside team-req) — no sidebarGroups entry is meaningful here.
    // Route-enforced: requireOrgFeature('loansModuleEnabled') gates the only 2 real create
    // entry points (routes/Loan.route.js POST /create, POST /apply) — every other Loan
    // route acts on an already-existing record or is read-only, per the established rule.
    { key: 'loansModuleEnabled', label: 'Loans & Advance', group: 'Modules',
      orgField: 'featuresConfig.moduleToggles.loansModuleEnabled', legacyOrgField: null, defaultOn: true,
      sidebarItemKeys: ['loans', 'my-loans', 'team-loans'] },
    // sidebarGroups hides the whole Admin/HR/Employee 'appraisal' group; sidebarItemKeys
    // additionally covers Manager's 'team-appraisals', which lives inside 'team-req', not
    // its own 'appraisal' group — identical shape to Letters' sidebarGroups:['letters'] +
    // sidebarItemKeys:['my-letters']. Route-enforced: requireOrgFeature('appraisalModuleEnabled')
    // gates routes/AppraisalCycle.route.js PATCH /activate/:id (the REAL creation moment —
    // Appraisal.insertMany() bulk-creates every employee's record here, the structural
    // analog of Letters' issueOneLetter) and POST /create (the cycle-shell only). Does NOT
    // gate submit-self/submit-manager-review/approve/reject/bulk-approve/pay-bonus/reports
    // (act on an already-existing record) or AppraisalTemplate's create/update/delete
    // (config-level, same category as LetterType's ungated POST /create).
    { key: 'appraisalModuleEnabled', label: 'Appraisal & KPI', group: 'Modules',
      orgField: 'featuresConfig.moduleToggles.appraisalModuleEnabled', legacyOrgField: null, defaultOn: true,
      sidebarGroups: ['appraisal'], sidebarItemKeys: ['team-appraisals'] },
    // Executive Insights — Owner/Top-Management-only dashboards, deliberately SEPARATE
    // from the 'reports' group/reportsModuleEnabled above (different audience: gated by
    // EXEC_INSIGHTS_VIEW, bundled only into the Owner super-role, never the default HR/
    // Manager roles). Brand-new module, shipped OFF by default (unlike Reports/Loans/
    // Appraisal above, which needed defaultOn:true to avoid regressing existing orgs) —
    // there is no prior "always-on" behavior to preserve here, so the normal
    // `=== true` (absent = OFF) read is correct; org Owners opt in explicitly.
    //
    // Deliberately `sidebarItemKeys` ONLY, NEVER `sidebarGroups`, even though
    // 'executive-insights' IS its own standalone group (unlike Reports/Loans, which use
    // sidebarItemKeys because they're items inside OTHER groups). Reason: GetSidebarConfig's
    // plan-entitlement pass (`planLockedGroups`, ~line 9355) checks raw `planFeature(plan,
    // feat.key)` for every row that declares `sidebarGroups` — an absent key on every seeded
    // Plan doc (this key is in NO plan's `features` map, and $setOnInsert in seedDefaultPlans
    // never backfills existing live Plan documents) evaluates to `false`, which would mark
    // the group `locked`/`lockLabel` and show the Owner a permanent "upgrade your plan" tease
    // regardless of the org's own toggle — exactly the Admin-wall/paywall model the user
    // explicitly REJECTED in favor of a pure org self-toggle (see
    // Docs/EXECUTIVE_INSIGHTS_MODULE_PLAN.md "Decisions locked in"). Only the org-toggle pass
    // (~line 9376) reads `sidebarItemKeys`, and it already honors `defaultOn` correctly via
    // getModuleToggle() — so gating the single item inside the group (rather than the group
    // itself) achieves an identical visible result (group hidden when off) while completely
    // bypassing the plan-lock path. The frontend's "hide empty groups" filter
    // (ConfigurableHRSidebar.jsx / ConfigurableAdminSidebar.jsx, `.filter(g => g.items.length
    // > 0)`) then drops the now-empty 'executive-insights' group automatically — verified
    // both sidebars have this filter before relying on it.
    { key: 'executiveInsightsEnabled', label: 'Executive Insights', group: 'Modules',
      orgField: 'featuresConfig.moduleToggles.executiveInsightsEnabled', legacyOrgField: null,
      sidebarItemKeys: ['executive-insights'] },
    // Grievance / Case Management — Tier C module 1 (Docs/GRIEVANCE_MODULE_PLAN.md,
    // Docs/TIER_C_MODULES_OVERVIEW.md). Brand-new module, no prior "always-on" behavior to
    // preserve, so `defaultOn` is omitted (absent = OFF; an org opts in explicitly).
    // `sidebarItemKeys` ONLY, never `sidebarGroups` — same reasoning as `executiveInsightsEnabled`
    // above: 'grievances'/'grievance-config' sit inside their own new Admin/HR 'grievance' group,
    // but a `sidebarGroups` entry would hit GetSidebarConfig's plan-entitlement pass and show a
    // permanent "upgrade your plan" tease on every org (this key exists in no seeded Plan's
    // `features` map). Gating every item by key — including 'my-grievances' (lives inside
    // Employee's existing 'requests' group) and 'team-grievances' (Manager's 'team-req' group) —
    // and letting the frontend's "hide empty groups" filter drop the now-empty 'grievance' group
    // achieves the identical visible result without the plan-lock path.
    { key: 'grievanceModuleEnabled', label: 'Grievance / Case Management', group: 'Modules',
      orgField: 'featuresConfig.moduleToggles.grievanceModuleEnabled', legacyOrgField: null,
      sidebarItemKeys: ['grievances', 'grievance-config', 'grievance-reports', 'my-grievances', 'team-grievances'] },
    // Asset Management — Tier C module 2, Part A (Docs/ASSETS_HELPDESK_MODULE_PLAN.md §5).
    // Two SEPARATE feature keys for Assets vs Helpdesk, deliberately — a manufacturing client
    // may want the asset register with no helpdesk, an IT-services client the reverse. Same
    // sidebarItemKeys-only reasoning as grievanceModuleEnabled/executiveInsightsEnabled above:
    // 'assets'/'asset-assignments' sit inside a new 'workplace' Admin/HR group, but a
    // sidebarGroups entry would hit the plan-entitlement lock pass on a key no seeded Plan
    // declares. defaultOn omitted — brand-new module, absent = OFF, org opts in explicitly.
    { key: 'assetModuleEnabled', label: 'Asset Management', group: 'Modules',
      orgField: 'featuresConfig.moduleToggles.assetModuleEnabled', legacyOrgField: null,
      sidebarItemKeys: ['assets', 'asset-assignments', 'my-assets'] },
    // Helpdesk / Ticketing — Tier C module 2, Part B. Same doc, §5/§6 (ticket ≠ grievance).
    { key: 'helpdeskModuleEnabled', label: 'Helpdesk / Ticketing', group: 'Modules',
      orgField: 'featuresConfig.moduleToggles.helpdeskModuleEnabled', legacyOrgField: null,
      sidebarItemKeys: ['tickets', 'ticket-config', 'my-tickets', 'team-tickets'] },
]

// ─── Quota dimensions ─────────────────────────────────────────────────────────
// `kind`:
//   'metered' → consumed per send via utils/quota.js against a monthly OrgUsage
//               bucket (channel = the OrgUsage counter key). `live:false` means
//               the dimension is defined/editable but has no sender/store wired
//               yet (SMS, Storage) — it will start metering the day one is added.
//   'gauge'   → a point-in-time limit seeded onto the Organization and enforced
//               by the existing org-create guards (seats / companies / depth).
export const QUOTA_REGISTRY = [
    { key: 'whatsappPerMonth', label: 'WhatsApp / month', unit: 'msgs',  kind: 'metered', channel: 'whatsapp', featureKey: 'whatsappEnabled', live: true },
    { key: 'emailPerMonth',    label: 'Email / month',    unit: 'mails', kind: 'metered', channel: 'email',    featureKey: 'emailEnabled',    live: true },
    { key: 'smsPerMonth',      label: 'SMS / month',      unit: 'msgs',  kind: 'metered', channel: 'sms',      featureKey: 'smsEnabled',      live: false },
    { key: 'storageMB',        label: 'Storage',          unit: 'MB',    kind: 'metered', channel: 'storage',  featureKey: null,              live: false },
    { key: 'maxEmployees',     label: 'Employees',        unit: 'seats', kind: 'gauge',   orgField: 'maxEmployees' },
    { key: 'maxGroupCompanies',label: 'Group Companies',  unit: 'cos',   kind: 'gauge',   orgField: 'maxGroupCompanies' },
    { key: 'maxHierarchyDepth',label: 'Hierarchy Depth',  unit: 'levels',kind: 'gauge',   orgField: 'maxHierarchyDepth' },
]

// Fast lookups
export const FEATURE_KEYS = FEATURE_REGISTRY.map(f => f.key)
export const QUOTA_KEYS = QUOTA_REGISTRY.map(q => q.key)
export const METERED_QUOTAS = QUOTA_REGISTRY.filter(q => q.kind === 'metered')
export const GAUGE_QUOTAS = QUOTA_REGISTRY.filter(q => q.kind === 'gauge')

// channel (e.g. 'whatsapp') → quota registry row. Used by the quota helper to
// resolve a send into its plan-quota key + the feature flag that gates it.
export const QUOTA_BY_CHANNEL = METERED_QUOTAS.reduce((acc, q) => { acc[q.channel] = q; return acc }, {})
