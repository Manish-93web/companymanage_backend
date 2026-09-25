import mongoose from 'mongoose'
import { Schema } from "mongoose";
import { tenantModel } from "../utils/modelRegistry.js";
import { getTenantCode } from "../utils/tenantContext.js";
import {
    EXIT_REASON_CATEGORIES,
    REHIRE_ELIGIBILITY,
    PUNCH_MODE_OVERRIDE_VALUES,
    WORK_LOCATION_MODE_OVERRIDE_VALUES,
    EMPLOYMENT_TYPES,
    DEFAULT_EMPLOYMENT_TYPE
} from "../config/enums.js";


const EmployeeSchema = new Schema({
    firstname: {
        type: String,
        required: true
    },
    lastname: {
        type: String,
        required: false
    },
    email: {
        type: String,
        required: false,
        validate: {
            validator: function (value) {
                // Allow empty/null/undefined
                if (!value) return true;
                return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
            },
            message: 'Invalid email address format, please enter a valid email address',
        }
    },

        ot_enabled: {
            type: Boolean,
            default: false
        },
    password: {
        type: String,
        required: true,
    },
    contactnumber: {
        type: String,
        required: true,
    },
    // WhatsApp notifications opt-in. Implicit consent via employment contract; an
    // employee can be opted out (e.g. on request) to suppress WhatsApp dispatch.
    // contactnumber is used as the WhatsApp destination.
    whatsappOptIn: {
        type: Boolean,
        default: true,
    },
    role: {
        type: String,
        enum: ["HR", "Employee", "Manager", "Admin"],
        required: true,
    },
    lastlogin: {
        type: Date,
        default: Date.now
    },
    isverified: {
        type: Boolean,
        default: false
    },
    verificationtoken: {
        type: String
    },
    verificationtokenexpires: {
        type: Date
    },
    resetpasswordtoken: {
        type: String
    },
    resetpasswordexpires: {
        type: Date
    },
    resetPasswordOTP: {
        type: String
    },
    resetPasswordOTPExpires: {
        type: Date
    },
    department: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Department"
    },
    designation: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Designation"
    },
    jobGrade: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "JobGrade",
        default: null
    },
    attendance: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Attendance"
    },
    notice: [
        {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Notice"
        }
    ],
    salary: [
        {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Salary"
        }
    ],
    leaverequest: [
        {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Leave"
        }
    ],
    generaterequest: [
        {
            type: mongoose.Schema.Types.ObjectId,
            ref: "GenerateRequest"
        }
    ],
    empCode: {
        type: String,
        required: true
    },
    // Enrollment ID on a physical biometric machine (ZKTeco/eSSL etc.). Punches from a device
    // carry this user-id; it maps back to this employee. Optional — when unset, biometric ingest
    // falls back to matching on empCode. See controllers/Biometric.controller.js.
    biometricId: {
        type: String,
        default: null,
        trim: true
    },
    joiningDate: {
        type: Date,
        default: null
    },
    gender: {
        type: String,
        required: false,
        default: ""
    },
    maritalStatus: {
        type: String,
        required: false,
        default: ""
    },
    dateOfBirth: {
        type: Date,
        default: null
    },
    bloodGroup: {
        type: String,
        enum: ['', 'A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'],
        default: ""
    },
    nationality: {
        type: String,
        default: "Indian"
    },
    fatherName: {
        type: String,
        default: ""
    },
    spouseName: {
        type: String,
        default: ""
    },
    // Emergency Contact
    emergencyContactName: {
        type: String,
        default: ""
    },
    emergencyContactPhone: {
        type: String,
        default: ""
    },
    emergencyContactRelation: {
        type: String,
        default: ""
    },
    // Address — Current
    currentAddress: {
        street: { type: String, default: "" },
        city: { type: String, default: "" },
        state: { type: String, default: "" },
        pincode: { type: String, default: "" },
        country: { type: String, default: "India" }
    },
    // Address — Permanent
    permanentAddress: {
        street: { type: String, default: "" },
        city: { type: String, default: "" },
        state: { type: String, default: "" },
        pincode: { type: String, default: "" },
        country: { type: String, default: "India" }
    },
    // Identity Documents
    passportNumber: {
        type: String,
        default: ""
    },
    passportExpiry: {
        type: Date,
        default: null
    },
    drivingLicenseNumber: {
        type: String,
        default: ""
    },
    // Education
    highestQualification: {
        type: String,
        default: ""
    },
    university: {
        type: String,
        default: ""
    },
    yearOfPassing: {
        type: Number,
        default: null
    },
    // Previous Employment
    previousEmployment: [{
        companyName: { type: String },
        designation: { type: String },
        fromDate: { type: Date },
        toDate: { type: Date },
        lastDrawnSalary: { type: Number, default: 0 }
    }],

    // ─────────────────────────────────────────────────────────────────────────
    //  Extended profile fields — greytHR / Keka employee-master parity.
    //  Uploaded documents (Aadhaar/PAN/Passport scans, marksheets, prev payslips,
    //  experience letters, vaccination certificate, etc.) live in the separate
    //  EmployeeDocument collection — NOT here. These are the structured fields.
    // ─────────────────────────────────────────────────────────────────────────
    // Profile picture — stored ref (azure:<key> or legacy /uploads/...), category
    // "profile-photos" (public-signed via utils/mediaUrl.js, same pattern as selfies/
    // org logos). Client may send an inline base64 data-URI; storeImageIfInline()
    // (called from the update controllers) converts it to a blob ref on write.
    profilePhoto: { type: String, default: "" },
    // Basic / personal
    salutation: { type: String, default: "" },          // Mr / Ms / Mrs / Dr / Prof
    middleName: { type: String, default: "" },
    displayName: { type: String, default: "" },         // preferred/known-as name
    personalEmail: {
        type: String,
        default: "",
        validate: {
            validator: (value) => !value || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value),
            message: 'Invalid personal email address',
        }
    },
    alternateContactNumber: { type: String, default: "" },
    placeOfBirth: { type: String, default: "" },
    religion: { type: String, default: "" },
    // Statutory/diversity category (India)
    casteCategory: {
        type: String,
        enum: ['', 'General', 'OBC', 'SC', 'ST', 'EWS', 'Other'],
        default: ""
    },
    motherName: { type: String, default: "" },
    marriageDate: { type: Date, default: null },

    // Diversity & compliance
    physicallyChallenged: { type: Boolean, default: false },
    disabilityType: { type: String, default: "" },       // e.g. Visual, Hearing, Locomotor
    disabilityPercentage: { type: Number, default: null, min: 0, max: 100 },
    // International Worker flag — relevant to PF (Para 83) for foreign nationals / cross-border.
    internationalWorker: { type: Boolean, default: false },
    covidVaccination: {
        vaccinated: { type: Boolean, default: false },
        vaccineName: { type: String, default: "" },      // Covishield / Covaxin / etc.
        doses: { type: Number, default: 0, min: 0 },
        firstDoseDate: { type: Date, default: null },
        secondDoseDate: { type: Date, default: null },
        boosterDate: { type: Date, default: null }
    },

    // Identity (extras — name-match fields help EPFO/UAN & PAN validation)
    voterIDNumber: { type: String, default: "" },
    nameAsPerAadhaar: { type: String, default: "" },
    nameAsPerPAN: { type: String, default: "" },

    // Bank (extras)
    accountType: {
        type: String,
        enum: ['', 'Savings', 'Current'],
        default: ""
    },
    paymentMode: {
        type: String,
        enum: ['Bank', 'Cash', 'Cheque', 'UPI'],
        default: "Bank"
    },

    // Employment (extras — org-master style groupings used for reporting/costing)
    workLocation: { type: String, default: "" },         // branch / office / site
    costCenter: { type: String, default: "" },
    businessUnit: { type: String, default: "" },

    // Family / dependents & nominees (PF / gratuity / insurance nomination)
    dependents: [{
        name: { type: String, default: "" },
        relationship: { type: String, default: "" },     // Spouse / Child / Parent / etc.
        dateOfBirth: { type: Date, default: null },
        gender: { type: String, default: "" },
        aadhaarNumber: { type: String, default: "" },
        // Staged migration to field-level encryption (Docs/PII_SECURITY_HARDENING_PLAN.md,
        // Workstream A step 7) — same pattern as the top-level *Enc fields below: aadhaarNumber
        // stays the live source of truth, this ciphertext sibling is dual-written alongside it
        // and not yet read anywhere.
        aadhaarNumberEnc: { type: String, default: "" },
        isNominee: { type: Boolean, default: false },
        nominationPercentage: { type: Number, default: 0, min: 0, max: 100 },
        isDependent: { type: Boolean, default: true }
    }],

    // Employment Terms
    noticePeriodDays: {
        type: Number,
        default: 0,
        min: 0
    },
    probationPeriodDays: {
        type: Number,
        default: 0,
        min: 0
    },
    bankAccountNumber: {
        type: String,
        required: false,
        default: ""
    },
    // Staged migration to field-level encryption (Docs/PII_SECURITY_HARDENING_PLAN.md,
    // Workstream A). `bankAccountNumber` above is the CURRENT source of truth, untouched —
    // this ciphertext sibling is dual-written at the same choke points and not yet read
    // anywhere. Format: "iv:authTag:ciphertext" (all hex) — see utils/piiCrypto.js.
    bankAccountNumberEnc: {
        type: String,
        required: false,
        default: ""
    },
    bankName: {
        type: String,
        required: false,
        default: ""
    },
    ifscCode: {
        type: String,
        required: false,
        default: ""
    },
    // See bankAccountNumberEnc's comment above — same staged-migration pattern.
    ifscCodeEnc: {
        type: String,
        required: false,
        default: ""
    },
    bankBranch: {
        type: String,
        required: false,
        default: ""
    },
    panNumber: {
        type: String,
        required: false,
        default: ""
    },
    // See bankAccountNumberEnc's comment above — same staged-migration pattern.
    panNumberEnc: {
        type: String,
        required: false,
        default: ""
    },
    uanNumber: {
        type: String,
        required: false,
        default: ""
    },
    epfNumber: {
        type: String,
        required: false,
        default: ""
    },
    esiNumber: {
        type: String,
        required: false,
        default: ""
    },
    pfOptOut: {
        type: Boolean,
        default: false,   // true = employee opted out of PF (pre-existing member exemption)
    },
    // Per-employee override of StatutoryConfig.pfRestrictToCeiling / pfFlatAtCeiling.
    //   'Default' → follow the org setting
    //   'Ceiling' → 12% of min(PF wages, ₹15,000)  → ₹1,800 for anyone at/above the ceiling
    //   'Actual'  → 12% of FULL PF wages, uncapped (EPS still capped at its own ceiling)
    //   'Flat'    → always 12% of ₹15,000 (₹1,800) even if actual PF wages are below the
    //               ceiling — not standard EPFO practice, use only when explicitly required
    pfContributionBasis: {
        type: String,
        enum: ['Default', 'Ceiling', 'Actual', 'Flat'],
        default: 'Default',
    },
    // Employer-side mirror of pfContributionBasis, decoupled from the employee share so a
    // "full employee deduction, employer capped" arrangement is possible (or the reverse).
    //   'Default' → follow the org's employer-side setting (StatutoryConfig.pfEmployerRestrictToCeiling
    //               / pfEmployerFlatAtCeiling, which itself falls back to the employee-side org
    //               config when unset — so leaving this alone reproduces today's symmetric behaviour)
    //   'Ceiling'/'Actual'/'Flat' → same meaning as pfContributionBasis, applied to the employer share only
    pfEmployerContributionBasis: {
        type: String,
        enum: ['Default', 'Ceiling', 'Actual', 'Flat'],
        default: 'Default',
    },
    esiManualExempt: {
        type: Boolean,
        default: false,   // true = manually exempt from ESI (e.g. contract worker, already covered elsewhere)
    },
    tdsManualExempt: {
        type: Boolean,
        default: false,   // true = manually exempt from TDS (e.g. income below taxable limit, tax handled outside payroll)
    },
    // Per-employee override for tax regime. When null/empty, calc falls back to the org's StatutoryConfig.taxRegime.
    // Indian employees can elect between Old (with 80C etc.) and New (lower slabs, minimal deductions) every FY.
    taxRegimePreference: {
        type: String,
        enum: ['New', 'Old', ''],
        default: '',
    },
    // ── Mid-year TDS reconciliation (WS2) ─────────────────────────────────────
    // Set when a tax declaration is approved/rejected: the corrected remaining
    // annual liability is spread over the FY's remaining months. When present and
    // matching the month being computed, the payroll engine uses `monthlyTDS`
    // instead of the naive slab ÷12, so the year-end total lands correctly and
    // past over/under-deduction is recovered forward. Only valid for `financialYear`.
    tdsReconciliation: {
        financialYear:      { type: String,  default: '' },   // 'YYYY-YY' this override applies to
        monthlyTDS:         { type: Number,  default: 0 },     // flat monthly TDS for remaining months
        reconciledAt:       { type: Date,    default: null },
        reason:             { type: String,  default: '' },    // human-readable trigger (shown to employee)
        projectedAnnualTax: { type: Number,  default: 0 },     // corrected full-year liability (audit)
        tdsDeductedYTD:     { type: Number,  default: 0 },     // TDS already deducted when reconciled (audit)
        remainingMonths:    { type: Number,  default: 0 },     // months the liability was spread over (audit)
    },
    aadharNumber: {
        type: String,
        required: false,
        default: ""
    },
    // See bankAccountNumberEnc's comment above — same staged-migration pattern. No blind-index
    // hash field yet: the plaintext aadharNumber index below stays the uniqueness source of
    // truth until this field is actually cut over to being read from.
    aadharNumberEnc: {
        type: String,
        required: false,
        default: ""
    },
    leaveBalance: [{
        leaveType: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "LeaveType",
            required: true
        },
        // openingBalance — days carried forward from the previous year (or set at onboarding).
        // This is separate from the annual grant (maxDays on LeaveType).
        // Total allocation = openingBalance + maxDays.
        openingBalance: {
            type: Number,
            default: 0,
            min: 0
        },
        // balance — allocation snapshot stored by bulk import (legacy field, kept for import compatibility).
        // Not used in balance calculations; view always recomputes from openingBalance + maxDays - taken.
        balance: {
            type: Number,
            required: true,
            default: 0,
            min: 0
        },
        // taken — manually set days (opening import / legacy adjustment).
        // Does NOT include days from leave requests tracked in this system.
        taken: {
            type: Number,
            required: true,
            default: 0,
            min: 0
        },
        // encashedDays — total leave days encashed for this type in the current period.
        encashedDays: {
            type: Number,
            default: 0,
            min: 0
        }
    }],
    // Leave Plan assignment (resolved at create/transfer/promotion via LeavePlanAssignmentRule).
    // null = use legacy "all active leave types" behavior — backward compatible.
    leavePlanID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "LeavePlan",
        default: null
    },
    status: {
        type: String,
        enum: ["Active", "Inactive", "Suspend", "Block"],
        default: "Active"
    },
    // Bumped whenever every previously-issued session for this employee must stop working
    // immediately — right now only on exit (utils/separationEffects.js). Signed into the JWT
    // at login; VerifyEmployeeToken rejects any token whose value doesn't match the current
    // one, so a relieved employee's already-issued token (up to 7 days old) stops working the
    // moment they're relieved instead of drifting on until it naturally expires.
    tokenVersion: {
        type: Number,
        default: 0
    },
    _transferInProgress: {
        type: Boolean,
        default: false
    },
    // Separation lifecycle — updated as resignation progresses
    separationStatus: {
        type: String,
        enum: ["Active", "Resigned", "Serving-Notice", "Relieved", "Settled", "Terminated", "Absconding"],
        default: "Active"
    },
    resignationDate: {
        type: Date,
        default: null
    },
    lastWorkingDay: {
        type: Date,
        default: null
    },
    relievingDate: {
        type: Date,
        default: null
    },
    // Why the employment ended — drives attrition reporting and rehire screening.
    // Written by the separation flow (Resignation.controller.js); null for anyone
    // who has not left. `exitReasonCategory` defaults from the reason itself
    // (EXIT_REASON_CATEGORY_BY_REASON) so HR never restates what the reason implies.
    exitReason: {
        type: String,
        default: null
    },
    exitReasonCategory: {
        type: String,
        enum: [...EXIT_REASON_CATEGORIES, null],
        default: null
    },
    rehireEligible: {
        type: String,
        enum: [...REHIRE_ELIGIBILITY, null],
        default: null
    },
    // Notice days owed but not served. Feeds the F&F recovery line; 0 = served in full
    // or waived. Stored rather than derived because the policy that produced it can change.
    noticePeriodShortfallDays: {
        type: Number,
        default: null
    },
    // Probation lifecycle — updated by Probation controller
    probationStatus: {
        type: String,
        enum: ['On-Probation', 'Extended', 'Confirmed', 'Terminated', null],
        default: null
    },
    confirmationDate: {
        type: Date,
        default: null
    },
    // ── Recruitment linkage (hire-bridge) ──────────────────────────────────────
    // When an employee is onboarded from the recruitment module, these tie the HRMS
    // employee record back to the originating application/candidate so the two stay
    // mapped both ways (JobApplication.convertedEmployeeID is the reverse pointer).
    hiredFromApplicationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "JobApplication",
        default: null
    },
    sourceCandidateID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Candidate",
        default: null
    },
    organizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization"
    },
    // Permanent salary billing org override (null = use home org)
    salaryOrganizationID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Organization",
        default: null
    },
    // Reverse link for a person who ALSO has an HR login (created via "Create Associated
    // Employee Profile" or a later retrofit link) — null for every ordinary employee and
    // for every pre-existing record, so no migration is needed. Never required, never
    // read by auth; purely an optional cross-reference for admin UI + future sync.
    linkedHRID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "HumanResources",
        default: null
    },
    // `deputations[]` (Phase 1-deprecated embedded array, superseded by the `Deputation`
    // collection) DROPPED here in Phase 5, docs/DEPUTATION.md §13/§14. Its data is not
    // deleted — Mongo keeps whatever's already on existing documents, and
    // `migrations/migrate-embedded-deputations.js` / `scripts/auditDeputationOverlaps.js`
    // still read it via `.lean()`, which does not depend on a schema declaration. This just
    // stops any future code from being ABLE to read or write it through the model.
    // prevOrgs field removed — transfer history now tracked in TransferHistory model
    // IDs of old employee records from pre-refactor clone-based transfers (legacy only, never populated by new transfers)
    legacyEmployeeIDs: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee"
    }],
    // Set when this employee record is a REJOIN — points to their prior (Inactive) Employee
    // document. HR picks this explicitly at create time (never inferred/auto-matched — see
    // [[feedback_no_hardcoding]]). Walked backward by GET /employee/:id/employment-history
    // to show prior spells; does NOT affect eligibility/tenure math, which stays anchored on
    // THIS document's own joiningDate (a rejoin is treated as a fresh hire by design).
    previousSpellEmployeeID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
        default: null
    },
    reportingManagerIDs: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
        default: null
    }],
    matrixManagerIDs: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: "Employee",
        default: null
    }],
    teamIDs: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: "Team"
    }],
    primaryTeamID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Team",
        default: null
    },
    currentShiftID: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Shift",
        default: null
    },
    shiftAssignmentType: {
        type: String,
        enum: ["Fixed", "Rotating", "Flexible", "Permanent", "Temporary"],
        default: "Fixed"
    },
    defaultWorkingHours: {
        type: Number,
        default: null,
        min: 1,
        max: 24,
        comment: "Override organization default working hours if needed"
    },
    attendanceModeOverride: {
        type: String,
        enum: WORK_LOCATION_MODE_OVERRIDE_VALUES,
        default: null,
        comment: "Override department default attendance mode (WHERE: Office/Field/Flexible)"
    },
    // Per-employee punch-channel override (HOW the punch is captured). null = inherit
    // Designation → Department → org default. Set this for the individual exception,
    // e.g. one field rep in an otherwise Biometric-only Sales department.
    punchModeOverride: {
        type: String,
        enum: PUNCH_MODE_OVERRIDE_VALUES,
        default: null,
        comment: "Override the resolved punch channel: Biometric | App | Both"
    },
    weeklyOffs: [{
        day: {
            type: String,
            enum: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
            required: true
        },
        frequency: {
            type: String,
            default: "All",
            comment: "e.g., 'All', '1st, 3rd', '2nd, 4th, Last'"
        },
        offType: {
            type: String,
            enum: ["Full", "Half"],
            default: "Full",
            comment: "Full: whole day off. Half: half-working day — expected for half the standard hours."
        }
    }],
    // ── Effective-dated weekly-off history ───────────────────────────────────
    // Mirrors WorkingHours.weeklyOffVersions / attendanceTrackingVersions exactly:
    // `weeklyOffs` above ALWAYS mirrors the currently-effective personal override so
    // every existing "today" reader keeps working; a dated change additionally
    // appends a version here. Date-iterating engines resolve the set for any
    // past/future date via utils/weeklyOffs.js resolveWeeklyOffsForDate() — the SAME
    // resolver already used for WorkingHours, since the shape is identical.
    // Empty array = legacy/unversioned employee (flat weeklyOffs applies to all dates).
    weeklyOffVersions: [{
        effectiveFrom: { type: Date, required: true, comment: "UTC-midnight calendar date this rule set takes effect" },
        weeklyOffs: [{
            day: { type: String, enum: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"], required: true },
            frequency: { type: String, default: "All" },
            offType: { type: String, enum: ["Full", "Half"], default: "Full" }
        }],
        changedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
        changedAt: { type: Date, default: Date.now }
    }],
    compOffBalance: {
        type: Number,
        default: 0,
        min: 0
    },
    weeklyOffWorkPolicy: {
        type: String,
        enum: ["Pay", "Comp-Off", "Default"],
        default: "Default"
    },
    holidayWorkPolicy: {
        type: String,
        enum: ["Pay", "Comp-Off", "Default"],
        default: "Default"
    },
    // ── New-Joiner Weekly-Off Eligibility Waiting Period — per-employee override ─
    // Org sets the policy (WorkingHours.weeklyOffEligibilityEnabled/WaitingDays/
    // Treatment); this is the per-employee exception to it, same idiom as
    // attendanceTracking below. "Default": follow the org's on/off setting.
    // "Exempt": this employee is NEVER gated, even if the org has the gate on
    // (e.g. a senior lateral hire the client wants to exempt individually).
    // "Gated": force-gate this employee even if the org's gate is off (e.g. enable
    // it for just one new joiner without flipping the org-wide toggle). In every
    // gated case the WAITING DAYS and TREATMENT still come from the org config —
    // only whether the gate applies at all is per-employee.
    // See Docs/WEEKLY_OFF_ELIGIBILITY_WAITING_PERIOD_PLAN.md.
    weeklyOffEligibility: {
        type: String,
        enum: ["Default", "Exempt", "Gated"],
        default: "Default"
    },
    // ── Attendance applicability (the "exempt employee" model) ────────────────
    // Owners, directors and senior management draw a fixed salary and do not
    // punch attendance. "Exempt" makes attendance stop driving pay: LOP, absent
    // days and late penalties are all forced to zero and the month pays in full.
    // It does NOT fabricate attendance records — the day simply reports as
    // "Exempt" instead of "Absent" (see utils/attendanceExemption.js).
    // "Default" falls back to WorkingHours.attendanceTrackingDefault, matching
    // the weeklyOffWorkPolicy/holidayWorkPolicy idiom above.
    attendanceTracking: {
        type: String,
        enum: ["Default", "Tracked", "Exempt"],
        default: "Default"
    },
    attendanceExemptionReason: {
        type: String,
        default: "",
        trim: true
    },
    // ── Effective-dated attendance-tracking history ──────────────────────────
    // Mirrors the WorkingHours.weeklyOffVersions idiom exactly: `attendanceTracking`
    // above ALWAYS holds the currently-effective value (every legacy reader keeps
    // working), while each dated change appends a version here. Day-iterating engines
    // resolve the value for any past/future date via
    // utils/attendanceExemption.js resolveAttendanceTrackingForDate().
    //
    // This is what makes a mid-month change correct rather than retroactive: promote
    // someone to management on the 15th and days 1-14 still evaluate against
    // attendance while 15-31 are exempt, in the same payroll run.
    // Empty array = the flat value applies to every date (pre-versioning employees).
    attendanceTrackingVersions: [{
        effectiveFrom: { type: Date, required: true, comment: "UTC-midnight calendar date this value takes effect" },
        attendanceTracking: { type: String, enum: ["Default", "Tracked", "Exempt"], required: true },
        reason: { type: String, default: "" },
        changedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
        changedAt: { type: Date, default: Date.now }
    }],
    // Whether this person runs through payroll AT ALL. Owners/directors who draw
    // no salary stay in the employee master (login, org chart, approvals) but
    // must NOT get a ₹0 salary record — a zero payslip pollutes PF/ESI/PT
    // registers, ECR returns and Form 16/24Q. Their remuneration, if any, is
    // director's remuneration (TDS u/s 194J), not salary u/s 192.
    payrollApplicable: {
        type: Boolean,
        default: true
    },
    device: {
        deviceId: { type: String },
        model: { type: String },
        name: { type: String },
        osVersion: { type: String },
        // FCM push notification fields — captured during Device Change Request and
        // copied here on HR approval. PushDispatcher reads these. Empty fcmToken =
        // employee receives no mobile push (in-app notifications still work).
        fcmToken: { type: String, default: "" },
        fcmPlatform: { type: String, enum: ["ios", "android", "web", ""], default: "" },
        fcmLastSeenAt: { type: Date },
        appVersion: { type: String, default: "" },
        pushEnabled: { type: Boolean, default: true },
        quietHoursStart: { type: String, default: "" }, // "HH:mm" 24h IST, empty = disabled
        quietHoursEnd: { type: String, default: "" },
        approvedAt: { type: Date },
        approvedBy: {
            type: mongoose.Schema.Types.ObjectId,
            refPath: 'device.approvedByType'
        },
        approvedByType: {
            type: String,
            enum: ['Admin', 'HumanResources', 'Employee'],
            default: 'Admin'
        }
    },
    // Geo-fencing: restrict employee to specific client locations (null = all org locations allowed)
    allowedLocationIDs: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'ClientLocation'
    }],
    // Live location tracking opt-in (for field employees)
    liveTrackingEnabled: {
        type: Boolean,
        default: false
    },
    // Employment type — the contractual basis someone is engaged on (Intern/Contract/…).
    // Values + the "not the same thing as status/probationStatus/payrollApplicable" warning
    // live in config/enums.js; consumed by policy scoping, assignment rules, letter triggers
    // and as a Report Builder dimension (Employee Facts).
    employmentType: {
        type: String,
        enum: EMPLOYMENT_TYPES,
        default: DEFAULT_EMPLOYMENT_TYPE
    },
    // Manager-submitted probation review input (pre-HR/Admin confirmation).
    // This is the LATEST review only — it is overwritten on every submission.
    // `probationManagerReviews` below is the durable trail; read that whenever
    // the question is "what did the manager say before the extension".
    // reviewerName/reviewerEmpCode are snapshots so a report can name the
    // reviewer years later without a populate, and after they have left.
    probationManagerReview: {
        recommendation: { type: String, enum: ['CONFIRM', 'EXTEND', 'TERMINATE'], default: null },
        reviewNotes: { type: String, default: '' },
        reviewDate: { type: Date, default: null },
        reviewerID: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', default: null },
        reviewerName: { type: String, default: '' },
        reviewerEmpCode: { type: String, default: '' },
        submittedAt: { type: Date, default: null }
    },
    // Append-only history of every manager probation review, never mutated.
    // One entry per submission — a probation that is reviewed, extended and then
    // reviewed again produces two, and the per-employee probation history report
    // reads this rather than the single-value mirror above.
    probationManagerReviews: [{
        recommendation: { type: String, enum: ['CONFIRM', 'EXTEND', 'TERMINATE'] },
        reviewNotes: { type: String, default: '' },
        reviewDate: { type: Date, default: null },
        reviewerID: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', default: null },
        reviewerName: { type: String, default: '' },
        reviewerEmpCode: { type: String, default: '' },
        // The probation cycle this review was written against, when one exists as
        // a stored document. Null for a policy-derived probation that HR has not
        // touched yet — the review still belongs to that employee's first cycle.
        probationCycleID: { type: mongoose.Schema.Types.ObjectId, ref: 'Probation', default: null },
        probationEndDateAtReview: { type: Date, default: null },
        submittedAt: { type: Date, default: Date.now }
    }],
    // Separation initiated by manager (before HR processes it)
    separationInitiated: { type: Boolean, default: false },
    separationInitiatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', default: null },
    separationInitiatedAt: { type: Date, default: null }
},
    { timestamps: true }
);

// Compound unique index: empCode should be unique per organization
EmployeeSchema.index({ organizationID: 1, empCode: 1 }, { unique: true });

// Biometric enrollment id — unique per org, only enforced where a biometricId is actually set
// (partial index, so the many employees without a device id don't collide on null).
EmployeeSchema.index({ organizationID: 1, biometricId: 1 }, {
    unique: true,
    partialFilterExpression: { biometricId: { $type: "string" } }
});

// Covers the most common HR query: all active employees in an org (or set of orgs)
// Used by attendance reports, salary calc, shift assignment, etc.
EmployeeSchema.index({ organizationID: 1, status: 1 });
// Dept-scoped active employee queries
EmployeeSchema.index({ organizationID: 1, status: 1, department: 1 });
EmployeeSchema.index({ organizationID: 1, leavePlanID: 1 });  // Plan-cohort lookups (F2 preview, ledger reports)

// Partial unique indexes: email and contactnumber must be unique ONLY among Active employees.
// Mongo rejects combining `sparse` with `partialFilterExpression` on the same index, so the
// "skip docs without this field" behaviour sparse would have given us is folded into the
// filter itself via an $type check (same pattern as the biometricId index below).
EmployeeSchema.index({ email: 1 }, {
    unique: true,
    partialFilterExpression: { status: "Active", email: { $type: "string", $gt: "" } }
});

EmployeeSchema.index({ contactnumber: 1 }, { 
    unique: true, 
    partialFilterExpression: { status: "Active" } 
});

EmployeeSchema.index({ aadharNumber: 1 }, {
    unique: true,
    partialFilterExpression: { status: "Active", aadharNumber: { $type: "string", $gt: "" } }
});

// Strip sensitive fields from every serialized output (res.json / toObject / spread).
// bcrypt.compare reads `password` off the in-memory doc directly, so it is unaffected.
const stripSensitiveEmployee = (doc, ret) => {
    delete ret.password
    delete ret.resetpasswordtoken
    delete ret.resetpasswordexpires
    delete ret.verificationtoken
    delete ret.verificationtokenexpires
    // PII_SECURITY_HARDENING_PLAN.md Workstream A — these ciphertext mirrors have no
    // legitimate reason to ever reach a client response; only server-side code (payslip/
    // Form16/bank-export generators, later) should call decryptPii() on them directly off
    // the DB document, never off a res.json()'d payload. Defense-in-depth: strips them even
    // if some future .select() accidentally includes one.
    delete ret.panNumberEnc
    delete ret.aadharNumberEnc
    delete ret.bankAccountNumberEnc
    delete ret.ifscCodeEnc
    // dependents[].aadhaarNumberEnc — nested array elements need their own strip loop, the
    // top-level deletes above only reach ret's own keys.
    ret.dependents?.forEach(d => delete d.aadhaarNumberEnc)
    return ret
}
EmployeeSchema.set('toJSON', { transform: stripSensitiveEmployee })
EmployeeSchema.set('toObject', { transform: stripSensitiveEmployee })

// A newly-created employee under a dedicated tenant must be registered in the
// single-domain login directory (TenantDirectory), or the login page can never
// route their identifier to this tenant's DB — see utils/tenantDirectory.js.
// Best-effort: never block employee creation on this.
EmployeeSchema.pre('save', function (next) {
    this.$locals.wasNew = this.isNew
    next()
})
EmployeeSchema.post('save', function (doc) {
    if (!doc.$locals.wasNew) return
    const tenantCode = getTenantCode()
    if (!tenantCode) return
    import("../utils/tenantDirectory.js")
        .then(({ addDirectoryEntries }) => addDirectoryEntries(tenantCode, [{ email: doc.email, contactnumber: doc.contactnumber }]))
        .catch(() => {})
})

export const Employee = tenantModel('Employee', EmployeeSchema)
