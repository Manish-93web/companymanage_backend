/**
 * Shared enum values — single source of truth for cross-module constants.
 *
 * Imported by:
 *  - Mongoose models (for schema `enum:` validation)
 *  - Controllers (for payload validation)
 *  - The /api/v1/config/enums endpoint (so the frontend consumes the same values)
 *
 * To add a value: change it ONLY here. Everything else propagates.
 */

// ─── SalarySet ────────────────────────────────────────────────────────────
export const SALARY_SET_TYPES = ['Earning', 'Deduction']
export const SALARY_SET_CALC_TYPES = ['Flat', 'Percentage', 'Formula']
export const SALARY_SET_TAXABILITY = ['Taxable', 'NonTaxable', 'PartiallyTaxable']
export const SALARY_SET_CATEGORIES = [
    'Basic', 'Allowance', 'Reimbursement',
    'StatutoryDeduction', 'OtherDeduction',
    'Bonus', 'Perquisite', 'Other'
]
// What a Percentage component's percentage is a percentage OF.
//   Components   — of the summed Flat earnings (or the explicit baseComponents). Today's
//                  behaviour, and the default, so every existing component keeps working.
//   TotalSalary  — of the Total Salary entered on the employee's salary record. This is the
//                  client's "enter the total, say which set is what %, it auto-calculates".
export const SALARY_SET_BASE_TYPES = ['Components', 'TotalSalary']
export const BASE_TYPE_LABELS = {
    Components: '% of Components',
    TotalSalary: '% of Total Salary'
}

// Human-readable labels for UI dropdowns (map enum → display text)
export const TAXABILITY_LABELS = {
    Taxable: 'Fully Taxable',
    NonTaxable: 'Non-Taxable',
    PartiallyTaxable: 'Partially Taxable'
}
export const CATEGORY_LABELS = {
    Basic: 'Basic',
    Allowance: 'Allowance',
    Reimbursement: 'Reimbursement',
    StatutoryDeduction: 'Statutory Deduction',
    OtherDeduction: 'Other Deduction',
    Bonus: 'Bonus',
    Perquisite: 'Perquisite (§17(2))',
    Other: 'Other'
}

// ─── Salary ───────────────────────────────────────────────────────────────
export const SALARY_STATUSES = ['Pending', 'Paid', 'Delayed']

// ─── Currency ─────────────────────────────────────────────────────────────
// Keep as a permissive list — orgs in multiple markets may need more.
// Expand here; backend validation + frontend dropdown auto-update.
export const SUPPORTED_CURRENCIES = ['INR', 'USD', 'EUR', 'GBP', 'AED']

// ─── Bulk-onboard action token ────────────────────────────────────────────
export const BULK_ACTION_DELETE = 'DELETE'

// ─── Letter signatory slots ───────────────────────────────────────────────
// Letter templates address a SLOT, never a person, so replacing a signing
// authority is a config edit that touches no template. Single-sourced here
// because the Organization schema, the letter-config controller and the
// variable resolver all validate against the same list.
//   primary/secondary → company-side signatories
//   witness           → optional third column
//   employee          → the counter-signature block the recipient signs
export const LETTER_SIGNATORY_SLOTS = ['primary', 'secondary', 'witness', 'employee']

// ─── Organization Status ──────────────────────────────────────────────────
export const ORG_STATUS = ['Active', 'Trial', 'Suspended', 'Expired']

// ─── Organization Suspension Policy ──────────────────────────────────────
// BlockAll   → every API blocked (HR + Employee + Admin)
// BlockHRAdmin → only HR/Admin APIs blocked, employees can view own data
// WarnOnly   → APIs pass but response includes { orgWarning: true, warningMessage }
export const ORG_SUSPENSION_POLICY = ['BlockAll', 'BlockHRAdmin', 'WarnOnly']

// ─── Organization Plan (SaaS Subscription Tier) ───────────────────────────
export const ORG_PLAN = ['Trial', 'Starter', 'Pro', 'Enterprise']

// ─── Organization Size ────────────────────────────────────────────────────
export const ORG_SIZE = ['1-50', '51-200', '201-1000', '1001+']

// ─── Organization Business Type (legal constitution, Indian company law) ─
// Alphabetized ('Other' last) — keep in sync with frontend OrganizationsPage ORG_BUSINESS_TYPE.
export const ORG_BUSINESS_TYPE = [
    'Branch/Liaison Office (Foreign Entity)',
    'Government / PSU',
    'Hindu Undivided Family (HUF)',
    'Limited Liability Partnership (LLP)',
    'One Person Company (OPC)',
    'Partnership Firm',
    'Private Limited Company',
    'Public Limited Company',
    'Section 8 Company (Non-Profit)',
    'Society',
    'Sole Proprietorship',
    'Trust',
    'Other'
]

// ─── Organization Industry ────────────────────────────────────────────────
// 'Other' → frontend opens a free-text field; user-entered value saved as industry string
// Alphabetized ('Other' last) — keep in sync with frontend OrganizationsPage ORG_INDUSTRY.
export const ORG_INDUSTRY = [
    'Aerospace & Defence',
    'Agriculture',
    'Agritech',
    'Architecture & Interior Design',
    'Automobile',
    'Aviation & Airlines',
    'Beauty & Wellness',
    'Biotechnology',
    'BPO & KPO',
    'Chemicals & Fertilizers',
    'Construction & Real Estate',
    'Consulting & Advisory',
    'Education & Training',
    'Electronics & Hardware',
    'Energy & Utilities',
    'Event Management',
    'Facilities Management',
    'Finance & Banking',
    'Fintech',
    'FMCG',
    'Food & Beverages',
    'Gaming & Sports',
    'Gems & Jewellery',
    'Government & Public Sector',
    'Healthcare & Pharma',
    'Hospitality & Tourism',
    'HR & Staffing',
    'Import Export & Trading',
    'Insurance',
    'IT & Software',
    'Legal & Law Firms',
    'Logistics & Transport',
    'Manufacturing',
    'Marine & Shipping',
    'Marketing & Advertising',
    'Media & Entertainment',
    'Mining & Metals',
    'NGO & Non-Profit',
    'Oil & Gas',
    'Packaging & Printing',
    'Plastics & Rubber',
    'Retail & E-Commerce',
    'Security Services',
    'Telecom',
    'Textile & Apparel',
    'Waste Management & Recycling',
    'Wholesale & Distribution',
    'Other'
]

// ─── Organization Timezones (curated — IANA format) ───────────────────────
export const ORG_TIMEZONES = [
    'Asia/Kolkata',       // India
    'Asia/Dubai',         // UAE
    'Asia/Karachi',       // Pakistan
    'Asia/Dhaka',         // Bangladesh
    'Asia/Colombo',       // Sri Lanka
    'Asia/Kathmandu',     // Nepal
    'Asia/Singapore',     // Singapore / Malaysia
    'Asia/Bangkok',       // Thailand
    'Asia/Shanghai',      // China
    'Asia/Tokyo',         // Japan
    'Asia/Seoul',         // South Korea
    'Asia/Riyadh',        // Saudi Arabia
    'Africa/Nairobi',     // Kenya / East Africa
    'Europe/London',      // UK
    'Europe/Paris',       // France / Central Europe
    'Europe/Berlin',      // Germany
    'America/New_York',   // US East
    'America/Chicago',    // US Central
    'America/Los_Angeles',// US West
    'America/Toronto',    // Canada
    'Australia/Sydney',   // Australia East
    'Pacific/Auckland',   // New Zealand
    'UTC'
]

// ─── Employee movements: deputation & transfer ────────────────────────────
// docs/DEPUTATION.md §3 (ownership matrix), §4 (data model), §6 (lifecycle).
// These live here rather than in the models so the UI can read them from
// /config/enums — §10.4.7: no hardcoded enums in JSX.

// Ownership axes are a two-way choice: only the employer and the host have anyone
// who could perform the action.
export const DEPUTATION_OWNER_AXES = ['home', 'host']
// Payroll is the documented exception (§3.1) — paying needs no presence, so a group
// paymaster or third-party cost centre is a real arrangement. 'other' names the org
// in `payrollOrganizationID`.
export const DEPUTATION_PAYROLL_OWNERS = ['home', 'host', 'other']
// 'both' = the request lands in both queues and either side may approve it.
export const DEPUTATION_LEAVE_APPROVAL_OWNERS = ['home', 'host', 'both']

// Draft/Pending*/Rejected are written by the Phase 3 approval workflow; Phase 1
// writes only Active, Completed and Cancelled — the states the embedded array had.
export const DEPUTATION_STATUSES = [
    'Draft', 'PendingRelease', 'PendingAcceptance', 'Active', 'Completed', 'Cancelled', 'Rejected'
]
// Statuses that resolve an organization (§5.2). Only these two mean the assignment
// actually happened. Draft and the Pending* states are not yet agreed; Cancelled and
// Rejected mean it never took effect. Note this is NOT "everything but Cancelled" —
// on the pre-Phase-1 embedded array those were the same set, and they stop being the
// same set the moment Phase 3 writes an approval state.
export const DEPUTATION_RESOLVING_STATUSES = ['Active', 'Completed']

export const DEPUTATION_RECHARGE_MODES = ['none', 'actual', 'actual_plus_margin', 'fixed']
export const DEPUTATION_ACTOR_TYPES = ['Admin', 'HumanResources', 'Employee']

// Organization.deputationApprovalMode (§6, Phase 3) — 'direct' is today's behaviour and
// the default for single-company tenants; 'both' is "the correct default for group
// companies." Not itself tri-state — null (inherit) lives on the Organization field, not
// in this list, same separation DEPUTATION_OWNER_AXES keeps from the field's own default.
export const DEPUTATION_APPROVAL_MODES = ['direct', 'release', 'both']

// One ledger row per movement of any type (§4.2). Transfer/Promotion/Demotion replace
// the primary assignment; Deputation/Secondment add a secondary one; Repatriation
// removes it.
export const MOVEMENT_TYPES = [
    'Transfer', 'Promotion', 'Demotion', 'Deputation', 'Secondment', 'Repatriation'
]
export const MOVEMENT_DETAIL_MODELS = ['TransferHistory', 'Deputation']

/**
 * Employee fields that must never cross an organization boundary without an explicit
 * decision. docs/DEPUTATION.md §7.1.
 *
 * WHY THIS LIST EXISTS AS A CONSTANT: the employee-list endpoint's `.select(...)` returns
 * all of these in its DEFAULT projection. The moment a host org can see a deputed-in
 * employee at all (Phase 2's dual visibility), every one of these rides along unless
 * something strips it — a worse exposure than the salary figure the setting is nominally
 * about. Re-typing the list at each call site guarantees they drift apart and one of them
 * silently keeps leaking, so every consumer reads THIS array.
 *
 * Gated by `Organization.showDeputedSalaryToHost` (tri-state, default hidden) — with the
 * payroll owner and legal employer always exempt, since it is their own data.
 */
export const SENSITIVE_EMPLOYEE_FIELDS = [
    // Banking
    'bankAccountNumber', 'bankName', 'ifscCode', 'bankBranch', 'accountType', 'paymentMode',
    // Statutory / government identifiers
    'panNumber', 'uanNumber', 'epfNumber', 'esiNumber', 'aadharNumber',
    'nameAsPerAadhaar', 'nameAsPerPAN', 'voterIDNumber',
    'passportNumber', 'passportExpiry', 'drivingLicenseNumber',
    // Compensation
    'salary',
]

// ─── Employee employment type ─────────────────────────────────────────────
/**
 * Employee.employmentType — the CONTRACTUAL basis someone is engaged on.
 *
 * Deliberately NOT the same axis as any of these, which are frequently confused with it:
 *   - Employee.status ............ Active/Inactive — whether they are here at all.
 *   - Employee.probationStatus ... the Probation MODULE's own lifecycle, which has its
 *                                  own model, dates and confirmation flow. The 'Probation'
 *                                  value below predates that module and means only "hired
 *                                  on a probationary contract"; it is NOT kept in sync with
 *                                  Probation.model.js and must never be read as if it were.
 *   - payrollApplicable .......... whether payroll runs for them (an Intern can be either).
 *
 * Drives policy scoping (Policy.applicableTo.employmentTypes), assignment rules
 * (AssignmentRule.criteria.employmentType) and letter-trigger conditions.
 */
export const EMPLOYMENT_TYPES = ['Full-time', 'Part-time', 'Contract', 'Intern', 'Probation']
export const DEFAULT_EMPLOYMENT_TYPE = 'Full-time'

// ─── Employee separation / offboarding ────────────────────────────────────
// Employee.separationStatus. 'Relieved' is what the LWD sweep writes
// (services/separationScheduler.js); 'Settled' follows once F&F closes.
export const SEPARATION_STATUSES = [
    'Active', 'Resigned', 'Serving-Notice', 'Relieved', 'Settled', 'Terminated', 'Absconding'
]

/**
 * Separation states that mean "an exit is under way but not finished" — the set the
 * LWD sweep is allowed to relieve.
 *
 * ⚠️ 'Absconded' is DELIBERATELY included and is NOT in SEPARATION_STATUSES above.
 * HandleHRInitiateResignation used to write the past-tense 'Absconded', which the
 * schema enum never allowed; `findByIdAndUpdate` skips validators by default, so it
 * was written to the database anyway and never rejected. The write is fixed, but live
 * rows still carry the bad value — omitting it here would leave exactly those employees
 * permanently Active, which is the bug this sweep exists to close.
 */
export const SEPARATION_IN_PROGRESS_STATUSES = [
    'Resigned', 'Serving-Notice', 'Terminated', 'Absconding', 'Absconded'
]

// Why the employment ended. Category drives attrition reporting (voluntary vs not);
// the reason itself is the detail. Previously inline in Resignation.controller.js.
export const EXIT_REASON_CATEGORIES = ['Voluntary', 'Involuntary']

export const EXIT_REASONS_VOLUNTARY = [
    'Better Opportunity', 'Personal', 'Health Issues', 'Relocation',
    'Higher Studies', 'Family Reasons', 'Career Change',
    'Salary Dissatisfaction', 'Work-Life Balance', 'Retirement'
]
export const EXIT_REASONS_INVOLUNTARY = ['Termination', 'Absconding', 'Contract End']
export const EXIT_REASONS = [...EXIT_REASONS_INVOLUNTARY, ...EXIT_REASONS_VOLUNTARY, 'Other']

// Default category for a reason, so HR does not have to restate what the reason implies.
export const EXIT_REASON_CATEGORY_BY_REASON = EXIT_REASONS.reduce((acc, r) => {
    acc[r] = EXIT_REASONS_INVOLUNTARY.includes(r) ? 'Involuntary' : 'Voluntary'
    return acc
}, {})

// Surfaced during future candidate screening; drives rehire/attrition analytics.
export const REHIRE_ELIGIBILITY = ['Eligible', 'NotEligible', 'Conditional']

// ─── Attendance: the two orthogonal mode axes ─────────────────────────────
/**
 * Attendance is governed by TWO INDEPENDENT axes. They are frequently confused
 * because both were once called "attendance mode" — a Sales rep is very commonly
 * Field + Biometric, so neither implies the other.
 *
 *   attendanceMode — WHERE the work happens (Office/Field/Flexible). Drives
 *                    geo-fence checks, client-visit selection, the Remote-distance
 *                    gate and photoRequiredFor:'FieldOnly'. Pre-existing.
 *
 *   punchMode      — HOW the punch is captured (Biometric/App/Both). Drives which
 *                    channels may create a check-in at all.
 *
 * Resolution for both lives in utils/attendancePolicy.js — never re-implement the
 * cascade at a call site.
 */

// HOW the punch is captured.
export const PUNCH_MODE_BIOMETRIC = 'Biometric'  // physical device only; app check-in 403s
export const PUNCH_MODE_APP = 'App'              // app/web check-in only
export const PUNCH_MODE_BOTH = 'Both'            // either channel accepted
export const PUNCH_MODES = [PUNCH_MODE_BIOMETRIC, PUNCH_MODE_APP, PUNCH_MODE_BOTH]

// 'Inherit' defers to the next level up the cascade:
//   Employee.punchModeOverride → Designation.punchMode → Department.punchMode
//   → Organization.attendanceConfig.punchMode → DEFAULT_PUNCH_MODE
export const PUNCH_MODE_INHERIT = 'Inherit'
export const PUNCH_MODE_INHERIT_VALUES = [PUNCH_MODE_INHERIT, ...PUNCH_MODES]
// Employee level — null means "no override".
export const PUNCH_MODE_OVERRIDE_VALUES = [...PUNCH_MODES, null]
// 'Both' preserves the behaviour of every org that never configures this.
export const DEFAULT_PUNCH_MODE = PUNCH_MODE_BOTH

export const PUNCH_MODE_LABELS = {
    Biometric: 'Biometric Device Only',
    App: 'App / Web Check-In Only',
    Both: 'Both (Device or App)'
}

// WHERE the work happens.
export const WORK_LOCATION_MODE_OFFICE = 'Office'
export const WORK_LOCATION_MODE_FIELD = 'Field'
export const WORK_LOCATION_MODE_FLEXIBLE = 'Flexible'
export const WORK_LOCATION_MODES = [
    WORK_LOCATION_MODE_OFFICE, WORK_LOCATION_MODE_FIELD, WORK_LOCATION_MODE_FLEXIBLE
]
export const WORK_LOCATION_MODE_OVERRIDE_VALUES = [...WORK_LOCATION_MODES, null]
export const DEFAULT_WORK_LOCATION_MODE = WORK_LOCATION_MODE_OFFICE

// ─── Notices ──────────────────────────────────────────────────────────────
/**
 * Who a notice targets. The FIRST four have existed since the module shipped;
 * 'Designation-Specific' is Phase 2 of the four-module parity build.
 *
 * ⚠️ Two places must agree on this list and they read it in OPPOSITE directions:
 * the fan-out (notice → employees) and the read-time visibility filter
 * (employee → notices). Both live in utils/noticeAudienceResolver.js precisely so
 * adding a value here forces one edit, not two. Adding an audience anywhere else
 * gives you a notice that pushes to people who cannot then see it, or vice versa.
 */
export const NOTICE_AUDIENCES = [
    'Organization', 'Department-Specific', 'Designation-Specific',
    'Employee-Specific', 'Team-Specific'
]

// Filing category — drives the list filter and the notice board grouping.
export const NOTICE_CATEGORIES = [
    'General', 'Policy', 'Holiday', 'Event', 'Payroll',
    'Compliance', 'IT', 'Safety', 'Emergency', 'Other'
]

// 'Urgent' is the only value that lifts the push to FCM high-priority — see
// publishNotice() in controllers/Notice.controller.js.
export const NOTICE_PRIORITIES = ['Low', 'Normal', 'High', 'Urgent']

/**
 * Notice lifecycle.
 *   Draft      — visible to its author only; never delivered.
 *   Scheduled  — publishAt is in the future; the notice cron publishes it.
 *   Published  — delivered; visible to its audience.
 *   Expired    — expiresAt has passed; hidden from employees, kept for HR/audit.
 * Delivery happens EXACTLY ONCE, on the Draft/Scheduled → Published transition,
 * guarded by `publishedAt`. Editing a published notice never re-notifies.
 */
export const NOTICE_STATUSES = ['Draft', 'Scheduled', 'Published', 'Expired']

// Channels a notice may fan out on. inApp is not optional — it is the record of the
// notice itself, so turning it "off" would mean publishing to nobody.
export const NOTICE_CHANNELS = ['inApp', 'push', 'whatsapp']

// ─── Holiday calendars ────────────────────────────────────────────────────
/**
 * What a HolidayCalendarAssignment targets. An employee resolves to exactly ONE
 * calendar: the assignments are ranked, the first match wins, and nothing merges.
 *
 * ⚠️ The ORDER of this array IS the precedence — most specific first. It is read as
 * the rank in utils/holidayResolver.js (via HOLIDAY_SCOPE_RANK) rather than being
 * re-declared there, so reordering here reorders resolution, and adding a value
 * without teaching the resolver to match it fails closed (never matches) instead of
 * silently assigning the wrong calendar.
 */
export const HOLIDAY_SCOPE_TYPES = ['Employee', 'Department', 'Designation', 'Location']

// scopeType → numeric rank (1 = most specific). Derived, never hand-maintained.
export const HOLIDAY_SCOPE_RANK = HOLIDAY_SCOPE_TYPES.reduce((acc, t, i) => {
    acc[t] = i + 1
    return acc
}, {})

export const HOLIDAY_SCOPE_LABELS = {
    Employee: 'Specific Employees',
    Department: 'Department',
    Designation: 'Designation',
    Location: 'Work Location'
}

// The array field on HolidayCalendarAssignment that each scope type reads. Single
// source of truth for the model, the controller's validation and the resolver.
export const HOLIDAY_SCOPE_FIELD = {
    Employee: 'employeeIDs',
    Department: 'departmentIDs',
    Designation: 'designationIDs',
    Location: 'locations'
}

// Which half of the day a half-day holiday covers. null/absent = full day.
export const HOLIDAY_HALF_DAY_SESSIONS = ['AM', 'PM']

// ─── Grouped export for /config/enums endpoint ────────────────────────────
export const ALL_ENUMS = {
    holiday: {
        scopeTypes: HOLIDAY_SCOPE_TYPES,
        scopeRank: HOLIDAY_SCOPE_RANK,
        scopeLabels: HOLIDAY_SCOPE_LABELS,
        scopeField: HOLIDAY_SCOPE_FIELD,
        halfDaySessions: HOLIDAY_HALF_DAY_SESSIONS
    },
    notice: {
        audiences: NOTICE_AUDIENCES,
        categories: NOTICE_CATEGORIES,
        priorities: NOTICE_PRIORITIES,
        statuses: NOTICE_STATUSES,
        channels: NOTICE_CHANNELS
    },
    deputation: {
        statuses: DEPUTATION_STATUSES,
        ownerAxes: DEPUTATION_OWNER_AXES,
        payrollOwners: DEPUTATION_PAYROLL_OWNERS,
        leaveApprovalOwners: DEPUTATION_LEAVE_APPROVAL_OWNERS,
        rechargeModes: DEPUTATION_RECHARGE_MODES,
        approvalModes: DEPUTATION_APPROVAL_MODES
    },
    movement: {
        types: MOVEMENT_TYPES,
        detailModels: MOVEMENT_DETAIL_MODELS
    },
    salarySet: {
        types: SALARY_SET_TYPES,
        calcTypes: SALARY_SET_CALC_TYPES,
        taxability: SALARY_SET_TAXABILITY,
        taxabilityLabels: TAXABILITY_LABELS,
        categories: SALARY_SET_CATEGORIES,
        categoryLabels: CATEGORY_LABELS,
        baseTypes: SALARY_SET_BASE_TYPES,
        baseTypeLabels: BASE_TYPE_LABELS
    },
    salary: {
        statuses: SALARY_STATUSES
    },
    currency: {
        supported: SUPPORTED_CURRENCIES
    },
    bulkOnboard: {
        deleteToken: BULK_ACTION_DELETE
    },
    organization: {
        statuses: ORG_STATUS,
        suspensionPolicies: ORG_SUSPENSION_POLICY,
        plans: ORG_PLAN,
        sizes: ORG_SIZE,
        industries: ORG_INDUSTRY,
        businessTypes: ORG_BUSINESS_TYPE,
        timezones: ORG_TIMEZONES
    },
    letters: {
        signatorySlots: LETTER_SIGNATORY_SLOTS
    },
    attendance: {
        punchModes: PUNCH_MODES,
        punchModeLabels: PUNCH_MODE_LABELS,
        punchModeInheritValues: PUNCH_MODE_INHERIT_VALUES,
        punchModeInherit: PUNCH_MODE_INHERIT,
        defaultPunchMode: DEFAULT_PUNCH_MODE,
        workLocationModes: WORK_LOCATION_MODES,
        defaultWorkLocationMode: DEFAULT_WORK_LOCATION_MODE
    },
    employee: {
        employmentTypes: EMPLOYMENT_TYPES,
        defaultEmploymentType: DEFAULT_EMPLOYMENT_TYPE
    },
    separation: {
        statuses: SEPARATION_STATUSES,
        reasons: EXIT_REASONS,
        reasonsVoluntary: EXIT_REASONS_VOLUNTARY,
        reasonsInvoluntary: EXIT_REASONS_INVOLUNTARY,
        reasonCategories: EXIT_REASON_CATEGORIES,
        reasonCategoryByReason: EXIT_REASON_CATEGORY_BY_REASON,
        rehireEligibility: REHIRE_ELIGIBILITY
    }
}
