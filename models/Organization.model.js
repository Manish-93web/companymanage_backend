import mongoose from "mongoose";
import { Schema } from "mongoose";
import { memoryCache } from "../utils/cache.js";
import { tenantModel } from "../utils/modelRegistry.js";
import {
    PUNCH_MODES,
    DEFAULT_PUNCH_MODE,
    ORG_STATUS,
    ORG_SUSPENSION_POLICY,
    ORG_SIZE,
    ORG_INDUSTRY,
    ORG_BUSINESS_TYPE,
    ORG_TIMEZONES,
    SUPPORTED_CURRENCIES,
    LETTER_SIGNATORY_SLOTS,
    DEPUTATION_APPROVAL_MODES
} from "../config/enums.js";

const OrganizationSchema = new Schema({
    name: {
        type: String,
        required: true,
    },
    // Short display name — used in breadcrumbs, org tree, reports, email headers.
    // If not set, falls back to full name wherever used.
    shortName: {
        type: String,
        default: "",
        trim: true,
        maxlength: [30, "Short name cannot exceed 30 characters"]
    },
    description: {
        type: String,
        required: true,
    },
    employees: [
        {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Employee"
        }
    ],
    HRs: [
        {
            type: mongoose.Schema.Types.ObjectId,
            ref: "HumanResources"
        }
    ],
    OrganizationURL: {
        type: String,
        required: true,
    },
    OrganizationMail: {
        type: String,
        required: true,
    },
    gstNo: {
        type: String,
        default: ""
    },
    Address: {
        type: String,
        default: ""
    },
    createdByType: {
        type: String,
        enum: ["Admin", "HumanResources"],
        default: "HumanResources"
    },
    createdById: {
        type: mongoose.Schema.Types.ObjectId,
        refPath: "createdByType" // Will reference "Admin" or "HumanResources" model
    },
    workingHoursConfigID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "WorkingHours",
        default: null
    },
    orgType: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "OrganizationType",
        required: true
    },
    parentOrganization: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        default: null
    },
    location: {
        lat: { type: String, default: null },
        lng: { type: String, default: null },
        address: { type: String, default: null }
    },
    attendanceConfig: {
        maxDistanceMeters: { type: Number, default: 500 },
        allowRemote: { type: Boolean, default: true },
        // Org-wide DEFAULT punch channel — the terminal fallback of the cascade
        // Employee.punchModeOverride → Designation.punchMode → Department.punchMode → here.
        // "Both" preserves existing behaviour for every org that never configures it.
        // Resolved by utils/attendancePolicy.js and returned to clients on login.
        punchMode: {
            type: String,
            enum: PUNCH_MODES,
            default: DEFAULT_PUNCH_MODE,
            comment: "Default capture channel: Biometric (device only) | App (app/web only) | Both."
        },
        // Photo/Selfie config — org level default
        photoRequired: { type: Boolean, default: false },
        // Capture policy for ALL selfies (attendance check-in/out + visit reports).
        // "camera" = live camera capture only, gallery/file upload disabled (anti-spoof);
        // "any"    = allow picking an existing image from the device too.
        // NOTE: enforced by the CLIENT (native app / web getUserMedia). The server cannot
        // tell a camera frame from a gallery pick — both arrive as base64 — so this is a
        // UI directive the client must honour, exposed via login + /attendance/selfie-policy.
        selfieSource: { type: String, enum: ['camera', 'any'], default: 'camera' },
        photoRequiredFor: {
            type: String,
            enum: ['Always', 'FieldOnly', 'Never'],
            default: 'FieldOnly'
        },
        // Independent of photoRequiredFor (which governs check-in only) — some orgs want a
        // closing selfie too (buddy-punching prevention on both ends of the shift).
        requirePhotoOnCheckout: {
            type: Boolean,
            default: false,
            comment: "Require a selfie/photo at check-out too, same photoRequiredFor mode (Always/FieldOnly) as check-in."
        },
        // Geofence-based auto attendance — entering/exiting an assigned ClientLocation zone
        // during working hours auto-creates a check-in/check-out. Purely additive: manual
        // self check-in/out (employeedashboard.jsx) always keeps working regardless of this flag.
        geoAutoAttendanceEnabled: {
            type: Boolean,
            default: false,
            comment: "Auto check-in/out Field employees when they enter/exit an assigned geo-fence zone during working hours."
        },
        geoAutoAttendanceMode: {
            type: String,
            enum: ['CheckInOnly', 'CheckInAndOut'],
            default: 'CheckInAndOut',
            comment: "CheckInOnly = only auto check-in on zone entry (employee must manually check out); CheckInAndOut = both directions automatic."
        }
    },
    // Biometric machine integration (fingerprint/face — ZKTeco/eSSL etc). A punch on a physical
    // device auto-creates an attendance check-in/out, reusing the same core as geo-auto attendance
    // (checkInSource:'Biometric'). Purely additive — manual/app/geo attendance keep working. Devices
    // reach the server either via a generic JSON webhook (POST /api/v1/biometric/ingest, authed by
    // deviceKey) or the native ZKTeco/eSSL ADMS push protocol (/iclock/cdata, identified by serial).
    biometricConfig: {
        enabled: {
            type: Boolean,
            default: false,
            comment: "Master switch for biometric-device attendance for this org."
        },
        // Which ingest channel(s) are accepted for this org's devices.
        protocol: {
            type: String,
            enum: ['Webhook', 'ADMS', 'Both'],
            default: 'Webhook',
            comment: "Webhook = generic JSON POST; ADMS = native ZKTeco/eSSL /iclock push; Both = accept either."
        },
        // Mirrors geoAutoAttendanceMode: CheckInOnly ignores OUT punches (employee checks out elsewhere).
        punchMode: {
            type: String,
            enum: ['CheckInOnly', 'CheckInAndOut'],
            default: 'CheckInAndOut'
        },
        // When true, drop punches that fall outside the employee's shift/working-hours window
        // (same isWithinWorkingHours gate as geo-auto). Off by default — most biometric setups
        // want to record every punch, including early/late.
        enforceWorkingHours: {
            type: Boolean,
            default: false
        },
        // Ignore a repeat punch of the same direction within this many seconds (device debounce /
        // double-tap). 0 disables de-duplication.
        dedupeSeconds: {
            type: Number,
            default: 60
        },
        // Per-org shared secret for the JSON webhook (sent as X-Device-Key). Generated when the
        // integration is first enabled; regenerable from the org form. Null until enabled.
        deviceKey: {
            type: String,
            default: null
        },
        // Accept punches from employees whose home org is a DIFFERENT company in the same group
        // (traveling staff who punch at a sibling branch's machine). Resolved across the group
        // hierarchy; requires biometricId to be unique within the group. Off by default.
        allowGroupPunch: {
            type: Boolean,
            default: false
        },
        // Whether the device sends a face image with each punch and what to do with it.
        // off = ignore any image; optional = store if present (Auto-Verified either way);
        // required = if no image arrives, land the log as Pending-Manual for review.
        faceCapture: {
            type: String,
            enum: ['off', 'optional', 'required'],
            default: 'optional'
        },
        // Registered physical machines. Serial identifies the device for ADMS + tags the log's
        // `device` field; lat/lng give the fixed punch location recorded on the attendance log.
        devices: [{
            serial: { type: String, trim: true },
            name: { type: String, trim: true },
            location: { type: String, trim: true },
            lat: { type: String, default: null },
            lng: { type: String, default: null },
            lastSeenAt: { type: Date, default: null }
        }]
    },
    // Governs employee-initiated ("New Report") field visit reports. Per-client
    // visitConfig.photoRequired still overrides selfieRequired for a selected zone.
    visitReportConfig: {
        // Org-wide default for whether a selfie is required when filing a self-initiated report.
        // A selected client zone's own visitConfig.photoRequired can override this to mandatory.
        selfieRequired: {
            type: String,
            enum: ['optional', 'mandatory'],
            default: 'optional'
        },
        // Who approves self-initiated reports (frozen onto each report at submit time).
        approverMode: {
            type: String,
            enum: ['Manager', 'HR', 'SpecificHR'],
            default: 'Manager'
        },
        // When approverMode === 'SpecificHR', route every report to this one approver.
        approverHRId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Employee',
            default: null
        }
    },
    featuresConfig: {
        // Generic bucket for simple on/off module switches, keyed by FEATURE_REGISTRY
        // `key` (see config/planRegistry.js). This is the write target for ALL new
        // saves of the toggles below (and any future module, e.g. `lettersModuleEnabled`,
        // which lives ONLY here — it never had its own schema field). The named boolean
        // fields below this point stay in the schema, UNWRITTEN from now on, purely as a
        // read-fallback for tenants not yet re-saved since this migration. Always read
        // through getModuleToggle() (utils/orgFeatureToggles.js), never these fields
        // directly — it checks moduleToggles first, then falls back to the legacy field.
        moduleToggles: {
            type: mongoose.Schema.Types.Mixed,
            default: {},
            comment: "Generic per-org module on/off bucket, keyed by FEATURE_REGISTRY key. Supersedes visitTrackingEnabled/liveTrackingModuleEnabled/autoTravelClaimEnabled/idleTrackingAlertsEnabled/auditEnabled/recruitmentEnabled below as the write target; read via getModuleToggle()."
        },
        // (legacy, read-fallback only — see featuresConfig.moduleToggles above)
        visitTrackingEnabled: {
            type: Boolean,
            default: false,
            comment: "Global toggle for Client Visit Tracking availability"
        },
        // (legacy, read-fallback only — see featuresConfig.moduleToggles above)
        // Live Tracking (the map of moving field employees) shipped with NO org-level
        // gate at all — it was always available. When a gate was added (2026-07-27) it
        // had to default true and be read with `!== false` (see FEATURE_REGISTRY's
        // `defaultOn` flag + GetSidebarConfig), same reasoning as auditEnabled below:
        // existing orgs (field absent) must keep working; only an explicit opt-out
        // disables it. Independent of Employee.liveTrackingEnabled, which is the
        // PER-EMPLOYEE switch for whether that specific employee is tracked at all.
        liveTrackingModuleEnabled: {
            type: Boolean,
            default: true,
            comment: "Org-level Live Tracking module switch. false = hide the module entirely for this org, regardless of any employee's own liveTrackingEnabled flag."
        },
        // (legacy, read-fallback only — see featuresConfig.moduleToggles above)
        autoTravelClaimEnabled: {
            type: Boolean,
            default: false,
            comment: "Monthly auto-generate a Draft Travel reimbursement claim per field employee from GPS mileage."
        },
        // (legacy, read-fallback only — see featuresConfig.moduleToggles above)
        idleTrackingAlertsEnabled: {
            type: Boolean,
            default: false,
            comment: "Notify managers when a tracked field employee appears stationary too long during working hours."
        },
        // (legacy, read-fallback only — see featuresConfig.moduleToggles above)
        // Per-org Audit Log toggle. Real entitlement gate: when false, logAction()
        // skips writing the general Log entry for this org (see utils/logger.js).
        // Per-ORG (not per-tenant) so an Owner can keep audit ON for one child company
        // and OFF for another within the same group/plan. Seeded from the org's
        // Plan at onboard; editable per-org afterward.
        // NOTE: default true + the gate checks `=== false`, so existing orgs (field
        // absent) keep auditing — only an explicit opt-out disables it.
        auditEnabled: {
            type: Boolean,
            default: true,
            comment: "Per-org audit logging switch. false = skip writing general Log entries for this org."
        },
        // (legacy, read-fallback only — see featuresConfig.moduleToggles above)
        // Recruitment / Career Portal. Master toggle seeded from the org's Plan
        // (planRegistry feature `recruitmentEnabled`). When false, recruitment routes
        // are gated (requirePlanFeature) and the sidebar group is hidden.
        recruitmentEnabled: {
            type: Boolean,
            default: false,
            comment: "Recruitment / Career Portal feature toggle for this org (seeded from Plan)."
        },
        recruitmentConfig: {
            // Hire-bridge: on JobApplication → 'hired', auto-create an Employee + onboarding.
            // Only fires when the tenant is ALSO entitled to the `hrmsEnabled` plan feature.
            autoConvertHiredToEmployee: {
                type: Boolean,
                default: false,
                comment: "Auto-convert a hired candidate into an Employee (gated on hrmsEnabled)."
            },
            kickoffProbation: {
                type: Boolean,
                default: true,
                comment: "On hire-bridge conversion, start the probation workflow."
            },
            defaultOfferValidityDays: {
                type: Number,
                default: 7,
                min: 1
            },
            // Auto-assigned as assignedRecruiterIDs on every new job posted for this org
            // (recruiter can still add/remove per-job). Managed via RECRUIT_MANAGE_TEAM.
            defaultRecruiterIDs: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Employee' }],
            // Notify every default recruiter (+ the job owner) when a new application lands.
            notifyOnNewApplication: {
                type: Boolean,
                default: false,
                comment: "Notify default recruiters when a new application is submitted for their org's jobs."
            }
        }
    },
    // (legacy, read-fallback only — see featuresConfig.moduleToggles; new saves write
    // to featuresConfig.moduleToggles.shiftsEnabled instead, via getModuleToggle())
    shiftsEnabled: {
        type: Boolean,
        default: false,
        comment: "Whether organization uses shift management system"
    },
    allowCrossOrgManagers: {
        type: Boolean,
        default: null,
        comment: "Cross-company reporting manager policy. true = enabled, false = disabled, null = inherit from nearest ancestor (falls back to false at root). Lets group-level admins cascade policy to children."
    },
    deputationApprovalMode: {
        type: String,
        enum: [...DEPUTATION_APPROVAL_MODES, null],
        default: null,
        comment: "Deputation approval workflow (docs/DEPUTATION.md §6). 'direct' = HR writes it and it is Active immediately (today's behaviour). 'release' = home org approval only, then Active. 'both' = home releases, host accepts, then Active — the correct default for group companies. null = inherit from nearest ancestor, falls back to 'direct' at root (the default for single-company tenants). Resolved via resolveInheritedOrgFlag(), same tri-state pattern as allowCrossOrgManagers.",
    },
    showDeputedSalaryToHost: {
        type: Boolean,
        default: null,
        comment: "Deputed-employee salary/PII visibility for a HOST org that does NOT own the payroll axis. true = visible, false = hidden, null = inherit from nearest ancestor (falls back to FALSE at root — an unset privacy flag closes rather than opens). The payroll owner and the legal employer always see the data regardless of this flag; this only governs a host org looking at someone another org pays. Resolved via resolveInheritedOrgFlag(). Gates both pay figures and the SENSITIVE_EMPLOYEE_FIELDS list (bank/PAN/UAN/Aadhaar/etc). See docs/DEPUTATION.md §7.1. NOTE: this is an ORG setting, never a role check — a Payroll Admin in an enabled org sees it, an Owner in a disabled org does not.",
    },
    requireCrossOrgApproval: {
        type: Boolean,
        default: false,
        comment: "When true, any cross-org manager assignment for employees in this org (and its descendants) must be approved by a parent/group HR before taking effect. Assignment creates a CrossOrgApproval record with status 'Pending' and the manager link is NOT written until approved."
    },
    whatsappEnabled: {
        type: Boolean,
        default: false,
        comment: "WhatsApp notifications master switch for this org (paid channel). OFF by default — set via Organization create/update form. Gates all WhatsApp dispatch; per-event toggles live in NotificationConfig.whatsapp.*"
    },
    enforceGroupUniqueEmpCodes: {
        type: Boolean,
        default: null,
        comment: "Group-wide employee-code uniqueness policy. true = codes must be unique across the ENTIRE group (root + all descendants); false = per-org only (legacy); null = inherit from nearest ancestor (falls back to false at root). Set on the root org. When true, generation widens its collision check to the whole tree and the config dialog requires a company-distinguishing (orgCode) segment."
    },
    empCodeConfig: {
        // Array of segments defining how the employee code is built.
        // Each segment is rendered in order and joined by `separator`.
        // Supported segmentType values:
        //   "static"     → literal text from `value` (e.g. "EMP", "ACME")
        //   "orgCode"    → first 4 uppercase alphanumeric chars of org name
        //   "deptCode"   → Department.code (or first 3 chars of dept name)
        //   "designCode" → Designation.code (or first 3 chars of desig name)
        //   "year"       → 2-digit current year (e.g. "26")
        //   "month"      → 2-digit current month (e.g. "04")
        //   "sequence"   → auto-incrementing padded number (required, exactly once)
        segments: {
            type: [{
                segmentType: {
                    type: String,
                    enum: ['static', 'orgCode', 'deptCode', 'designCode', 'year', 'month', 'sequence']
                },
                value: { type: String, default: '' }
            }],
            default: [
                { segmentType: 'static', value: 'EMP' },
                { segmentType: 'sequence', value: '' }
            ]
        },
        // String placed between each segment (e.g. "" → "EMP0001", "-" → "EMP-DEV-0001")
        separator: { type: String, default: '' },
        // How many digits to pad the sequence number (default 4 → "0001")
        sequencePadLength: { type: Number, default: 4 },
        // Starting number for the sequence counter (default 1)
        sequenceStartFrom: { type: Number, default: 1 },
        // Whether the sequence resets per-org, per-department, or per-designation
        sequenceScope: {
            type: String,
            enum: ['organization', 'department', 'designation'],
            default: 'organization'
        }
    },

    // Same shape/semantics as empCodeConfig above, applied to Job.jobCode instead of Employee.empCode.
    // Defaults to a plain "JOB0001" org-wide sequence when unset.
    jobCodeConfig: {
        segments: {
            type: [{
                segmentType: {
                    type: String,
                    enum: ['static', 'orgCode', 'deptCode', 'designCode', 'year', 'month', 'sequence']
                },
                value: { type: String, default: '' }
            }],
            default: [
                { segmentType: 'static', value: 'JOB' },
                { segmentType: 'sequence', value: '' }
            ]
        },
        separator: { type: String, default: '' },
        sequencePadLength: { type: Number, default: 4 },
        sequenceStartFrom: { type: Number, default: 1 },
        sequenceScope: {
            type: String,
            enum: ['organization', 'department', 'designation'],
            default: 'organization'
        }
    },

    // ── Group A: Multi-Tenant Identity ────────────────────────────────────
    // tenantCode: short unique code for this client — used as mobile "Company Code"
    // and as subdomain slug (e.g. "ACME" → acme.digitalbrandaihrms.com).
    // Auto-generated from org name on creation; admin can override.
    // Uniqueness enforced via partial index below (only when value is a string).
    tenantCode: {
        type: String,
        default: null,
        uppercase: true,
        trim: true
    },
    isRootOrg: {
        type: Boolean,
        default: false
    },
    status: {
        type: String,
        enum: ORG_STATUS,
        default: 'Active'
    },

    // ── Group B: Indian Legal / Compliance ────────────────────────────────
    PAN: {
        type: String,
        default: "",
        trim: true,
        uppercase: true
    },
    TAN: {
        type: String,
        default: "",
        trim: true,
        uppercase: true
    },
    CIN: {
        type: String,
        default: "",
        trim: true,
        uppercase: true
    },
    // Legal constitution of the company (LLP / Private Limited / Public Limited / …).
    // null = not configured. Free-typed custom values are NOT allowed — this drives
    // downstream compliance logic (e.g. CIN requirement), so it stays a closed list.
    businessType: {
        type: String,
        enum: { values: ORG_BUSINESS_TYPE, message: '{VALUE} is not a valid business type' },
        default: null
    },

    // ── Group C: Fiscal & Payroll Config ─────────────────────────────────
    fiscalYearStart: {
        type: Number,
        min: 1,
        max: 12,
        default: 4  // April — Indian standard
    },
    leaveYearStart: {
        type: Number,
        min: 1,
        max: 12,
        default: 4
    },
    // Max 28 to be safe across all months including February
    payrollCycleDate: {
        type: Number,
        min: 1,
        max: 28,
        default: 1
    },
    // A calc locked before its month fully elapsed leaves some days "assumed paid"
    // (see SalaryCalculation.notYetElapsedDays). Once those days actually pass, should
    // the nightly sweep (services/payrollTrueUpScheduler.js) auto-post a correction
    // Arrear for any real discrepancy, or leave it for HR to trigger via Recalculate?
    payrollAutoTrueUp: {
        type: Boolean,
        default: false
    },
    currency: {
        type: String,
        enum: SUPPORTED_CURRENCIES,
        default: 'INR'
    },
    timezone: {
        type: String,
        enum: ORG_TIMEZONES,
        default: 'Asia/Kolkata'
    },

    // ── Group D: Branding & Contact ───────────────────────────────────────
    logo: {
        type: String,
        default: ""
    },
    website: {
        type: String,
        default: "",
        trim: true
    },
    phone: {
        type: String,
        default: "",
        trim: true
    },

    // Per-org UI branding overrides. Empty string = inherit from parent org;
    // if no ancestor sets it either, frontend falls back to app default.
    // brandLogo: URL/data-URI shown in Topbar instead of "HRMS by DigitalBrandAI" text.
    brandLogo: {
        type: String,
        default: "",
        trim: true
    },
    // brandPrimary: hex like "#3b82f6" or empty. Frontend converts to HSL and
    // overrides --primary + --ring CSS variables, layered on top of the active theme.
    brandPrimary: {
        type: String,
        default: "",
        trim: true
    },
    // defaultTheme: one of the 6 theme ids (light/sepia/dark/midnight/forest/mocha).
    // Applied on login only when the user has not personally picked a theme.
    defaultTheme: {
        type: String,
        enum: ["", "light", "sepia", "dark", "midnight", "forest", "mocha"],
        default: ""
    },
    // Per-status hex overrides for attendance calendar/heatmap cell colours
    // (e.g. { P: "#22c55e", A: "#ef4444" }). Unset codes inherit per-status from
    // the parent org chain, then the frontend's system defaults. Explicit keys
    // (not a Map) so toObject()/lean()/JSON all serialize plainly; the code
    // whitelist + hex validation live in Admin.controller. LATE is heatmap-only.
    attendanceStatusColors: {
        type: {
            P: String, A: String, H: String, OH: String, WO: String, L: String,
            HD: String, WFH: String, OD: String, CW: String, CO: String, MI: String,
            LATE: String,
        },
        _id: false,
        default: undefined
    },

    // ── Group D2: Payslip / Tax-slip presentation ────────────────────────
    // Per-company payslip & tax-slip presentation config, consumed by the
    // salary-slip data API (built-in layout) and the Template Library resolver
    // (Handlebars templates). All fields have safe STRUCTURAL defaults — never
    // business data — so an org that configures nothing still gets the built-in
    // layout with its brand logo and the system-generated note. See
    // Docs/PAYSLIP_TEMPLATE_ENGINE_PLAN.md.
    payslipConfig: {
        // Which stored image drives the payslip letterhead logo:
        //   'brandLogo' → Organization.brandLogo (topbar logo, inherits up the tree)
        //   'logo'      → Organization.logo (dedicated Branding & Contact logo)
        //   'none'      → no logo (company-name text only)
        logoSource: {
            type: String,
            enum: ['brandLogo', 'logo', 'none'],
            default: 'brandLogo'
        },
        // Authorized signatory printed on the slip. Blank name → the slip relies
        // on the system-generated note instead of a signatory block.
        signatory: {
            name:           { type: String, default: "", trim: true },
            designation:    { type: String, default: "", trim: true },
            // data-URI (≤200KB) or URL of a signature image; "" = none.
            signatureImage: { type: String, default: "" }
        },
        // Show the "This is a system generated payslip…" note.
        showSystemGeneratedNote: { type: Boolean, default: true },
        // Override text; "" = use the app default string.
        systemGeneratedNoteText: { type: String, default: "", trim: true },
        // Per-block visibility toggles. Default all true (show everything).
        show: {
            leaveBalance:   { type: Boolean, default: true },
            uan:            { type: Boolean, default: true },
            pfNumber:       { type: Boolean, default: true },
            esiNumber:      { type: Boolean, default: true },
            bankAccount:    { type: Boolean, default: true },
            ytdBlock:       { type: Boolean, default: true },
            taxComputation: { type: Boolean, default: true },
            loanDetails:    { type: Boolean, default: true }
        },
        // Org's chosen default Salary Slip template (category 'Salary Slip').
        // null = use the built-in React default layout.
        defaultTemplateId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Template',
            default: null
        },
        // Org's chosen default Tax Slip template (category 'Tax Slip'). null = none.
        defaultTaxTemplateId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'Template',
            default: null
        },
        // Per-org overrides for footer labels the built-in layout otherwise hardcodes
        // (e.g. a client wants "Total Monthly CTC" printed instead of "Total Salary").
        // "" = use the app default text.
        labels: {
            totalSalary: { type: String, default: "", trim: true }
        }
    },

    // ── Group D3: Letter & document issuance config ──────────────────────
    // Per-company settings for the letter engine (offer / appointment / relieving /
    // experience / …). Deliberately separate from payslipConfig: letters vary along
    // more axes (many signatories, per-type policy) and are issued by a different
    // module. All defaults are STRUCTURAL — never business data.
    // See Docs/LETTER_TEMPLATE_ENGINE_PLAN.md §4.3.
    letterConfig: {
        // Letterhead used when a letter type / template names none.
        defaultBrandProfileId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'DocumentBrandProfile',
            default: null
        },
        // Authorised signatories available to letter templates. Templates reference a
        // SLOT ('primary' / 'secondary' / 'witness' / 'employee'), never a person, so
        // replacing the signing authority is a config edit and touches no template.
        // A letter type with no matching entry simply renders no block for that slot.
        signatories: {
            type: [new mongoose.Schema({
                slot:        {
                    type: String,
                    enum: LETTER_SIGNATORY_SLOTS,
                    default: 'primary'
                },
                name:        { type: String, default: "", trim: true },
                designation: { type: String, default: "", trim: true },
                // data-URI (≤200KB) or URL — same upload path as payslip signatures.
                signatureImage: { type: String, default: "" },
                // Empty = applies to every letter type; otherwise restricted to these.
                appliesToLetterTypes: [{
                    type: mongoose.Schema.Types.ObjectId,
                    ref: 'LetterType'
                }],
                order:       { type: Number, default: 0 }
            }, { _id: false })],
            default: []
        },
        // Appended to every letter unless the template opts out. "" = none.
        defaultFooterNote: { type: String, default: "", trim: true },
        // Whether employees can see/download their own issued letters in the ESS portal.
        allowEmployeeDownload: { type: Boolean, default: true },
        // Fallback prefix for reference numbers when a LetterType.numbering.prefix is
        // blank. "" = fall back to the org's shortName at issue time.
        referencePrefix: { type: String, default: "", trim: true },

        /**
         * TIME-BASED AUTOMATION (services/letterScheduler.js).
         *
         * The lifecycle triggers all fire because a person did something. These four fire
         * because a DATE ARRIVED, and every one of them is only useful BEFORE the date:
         * a confirmation letter after probation ends, or a retirement letter on the day,
         * is late. So each carries its own notice period rather than sharing one — thirty
         * days is right for a contract renewal and far too short for a retirement.
         *
         * Defaults are the common Indian practice and are deliberately usable with no
         * configuration at all: a company that never opens these settings still gets
         * sensible automation instead of nothing.
         */
        automation: {
            // The master switch for every scheduled letter job in this org. Lifecycle
            // triggers are unaffected — those are per letter type.
            enabled:                  { type: Boolean, default: true },
            // Days BEFORE probation ends to fire `probation.due`.
            probationDueDays:         { type: Number, default: 14, min: 1, max: 180 },
            // Days before a fixed-term contract's end date to fire `contract.expiring`.
            // The end date is read from the issued Fixed-Term Contract letter itself —
            // see letterScheduler.js, there is no contract-end field on Employee.
            contractExpiryDays:       { type: Number, default: 30, min: 1, max: 365 },
            // Days before superannuation to fire `retirement.due`.
            retirementNoticeDays:     { type: Number, default: 60, min: 1, max: 365 },
            // Superannuation age. 58 matches the `retirement_age` prompt field's default,
            // so the scheduler and the letter agree unless the company changes both.
            retirementAge:            { type: Number, default: 58, min: 40, max: 75 },
            // Chase an unacknowledged letter every N days, at most M times. A reminder
            // with no ceiling is harassment, and it is the recipient's employer sending it.
            acknowledgementChaseDays: { type: Number, default: 7, min: 1, max: 90 },
            acknowledgementChaseMax:  { type: Number, default: 3, min: 0, max: 10 },
        },
    },

    // ── Group E: Organization Profile ────────────────────────────────────
    // industry stores the final value — either a value from ORG_INDUSTRY enum
    // or a custom free-text string when user selects "Other" on the frontend.
    industry: {
        type: String,
        default: ""
    },
    foundedYear: {
        type: Number,
        default: null,
        min: 1800,
        max: new Date().getFullYear()
    },
    orgSize: {
        type: String,
        enum: { values: ORG_SIZE, message: '{VALUE} is not a valid organization size' },
        default: null
    },

    // ── Group F: HR Defaults ──────────────────────────────────────────────
    // null means "not configured" — admin must fill when creating employee
    defaultProbationDays: {
        type: Number,
        default: null,
        min: 0
    },
    defaultNoticePeriodDays: {
        type: Number,
        default: null,
        min: 0
    },

    // ── Group G: SaaS / Subscription ─────────────────────────────────────
    // Plan is now a DYNAMIC, admin-managed catalog (models/Plan.model.js), not a
    // fixed enum. This stores the Plan `code`; validity is checked against the Plan
    // collection at write time (see HandleUpdateOrgSubscription), not by schema enum.
    plan: {
        type: String,
        default: 'Trial'
    },
    maxEmployees: {
        type: Number,
        default: null,  // null = unlimited
        min: 1
    },
    trialEndsAt: {
        type: Date,
        default: null
    },
    subscriptionExpiresAt: {
        type: Date,
        default: null
    },

    // ── Suspension Policy ─────────────────────────────────────────────────
    // Configured by DigitalBrandAI super-admin per client.
    // BlockAll      → all APIs blocked when org is Suspended/Expired
    // BlockHRAdmin  → only HR/Admin APIs blocked; employees can view own data
    // WarnOnly      → APIs pass but response includes orgWarning flag
    suspensionPolicy: {
        type: String,
        enum: ORG_SUSPENSION_POLICY,
        default: 'BlockAll'
    },

    // ── Hierarchy Depth Limit ─────────────────────────────────────────────
    // Set on the root org — defines how many levels of child orgs are allowed.
    // null = unlimited. Example: 3 means root(0) → child(1) → grandchild(2) → great-grandchild(3) only.
    // DigitalBrandAI super-admin can increase this via the subscription update endpoint.
    maxHierarchyDepth: {
        type: Number,
        default: null,
        min: 1
    },

    // ── Group Company Count Limit ─────────────────────────────────────────
    // Set on the root org — caps the TOTAL number of companies (child orgs) allowed
    // in the group, regardless of depth. null = unlimited.
    // Example: 5 means the root + at most 5 descendant orgs may exist under this tenant.
    // DigitalBrandAI super-admin sets this via the subscription update endpoint.
    maxGroupCompanies: {
        type: Number,
        default: null,
        min: 1
    }
},
    {
        timestamps: true,
    })

// Unique index on tenantCode — partial filter so it only applies when value is a
// string. (sparse:true would NOT work here because the schema writes `null` explicitly
// via `default: null`, and sparse only excludes docs where the field is missing.)
OrganizationSchema.index(
    { tenantCode: 1 },
    { unique: true, partialFilterExpression: { tenantCode: { $type: "string" } } }
);

// Static method to get organization with memory caching
OrganizationSchema.statics.getCachedById = async function (orgId) {
    if (!orgId) return null;
    const cacheKey = `Organization:${orgId.toString()}`;
    const cachedOrg = memoryCache.get(cacheKey);
    if (cachedOrg) return cachedOrg;

    const org = await this.findById(orgId);
    if (org) {
        memoryCache.set(cacheKey, org, 60); // Cache for 60 minutes
    }
    return org;
};

// Static method to clear cached org — call after any update/delete
OrganizationSchema.statics.clearCache = function (orgId) {
    if (!orgId) return;
    memoryCache.delete(`Organization:${orgId.toString()}`);
};

export const Organization = tenantModel("Organization", OrganizationSchema);