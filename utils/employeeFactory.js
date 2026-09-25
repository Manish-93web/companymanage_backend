// Shared employee-creation primitives.
//
// Three entrypoints create employees and used to duplicate ~250 lines each:
//   - Admin.controller.js   HandleCreateEmployeeForAdmin       (single, IDs)
//   - Admin.controller.js   HandleBulkCreateEmployeesForAdmin  (bulk JSON, names)
//   - Import.controller.js  HandleImportEmployees              (Excel, names)
//
// They diverge in orchestration (cross-org gating, leave-plan resolution, permission
// assignment, seat-limit, manager resolution) — that stays in each handler. What was
// genuinely duplicated, and now lives here once, is: active-uniqueness validation,
// name→doc resolution within the org hierarchy, and the ~40-field employee document.

import { Employee } from "../models/Employee.model.js"
import { normalizeKey } from "./orgEntityFactory.js"
import { PUNCH_MODES, EMPLOYMENT_TYPES, DEFAULT_EMPLOYMENT_TYPE } from "../config/enums.js"
import { buildPiiEncMirror, buildDependentsPiiEncMirror } from "./piiCrypto.js"

// Default temporary password applied when an auto-create path (Excel import / org onboarding)
// receives a row with no password. Single source of truth so the bulk paths stay consistent.
export const DEFAULT_TEMP_PASSWORD = "Pass@123"

// Names arrive in every casing a keyboard can produce (ARVIND KUMAR, arvind kumar, ArViNd) —
// normalized to Title Case here so every create path stores the same look, regardless of how
// the person doing data entry typed it. Word boundary = space/hyphen/apostrophe, so "d'souza"
// -> "D'Souza" and "mary-jane" -> "Mary-Jane" come out right too.
export const normalizePersonName = (name) =>
    String(name || "").trim().replace(/\s+/g, " ").toLowerCase()
        .replace(/(^|[\s'-])([a-z])/g, (_, sep, ch) => sep + ch.toUpperCase())

// ── Required fields for the import paths ─────────────────────────────────────
// Shared by bulk-create and the Excel import so the two can't drift apart.
//
// Deliberately NOT required, despite being required on the model:
//   password — blank becomes DEFAULT_TEMP_PASSWORD, which the employee resets on first
//              login. Requiring it would force plaintext passwords into the import sheet.
//   role     — the handlers default it to "Employee".
// Deliberately NOT required, despite being collected:
//   lastname — single-name employees are common; requiring it produces junk surnames
//              that then fail to match PAN on Form 16.
export const EMPLOYEE_REQUIRED_IMPORT_FIELDS = [
    "firstname", "empCode", "contactnumber", "email", "aadharNumber",
    "departmentName", "designationName", "joiningDate", "dateOfBirth",
    "gender", "bankAccountNumber"
]

// Returns the subset of EMPLOYEE_REQUIRED_IMPORT_FIELDS missing from `vals`, in list order.
// Treats whitespace-only as missing. Callers pass already-resolved values, so each import
// path keeps its own column-aliasing while sharing one definition of "required".
//
// autoGenerateEmpCodes: when the importer opts in (client has no existing codes), empCode
// stops being required and blank ones are generated from the org's format. It stays required
// by default so a forgotten column can't silently renumber a client's whole workforce.
export const findMissingEmployeeFields = (vals = {}, { autoGenerateEmpCodes = false } = {}) =>
    EMPLOYEE_REQUIRED_IMPORT_FIELDS
        .filter(f => !(autoGenerateEmpCodes && f === "empCode"))
        .filter(f => {
            const v = vals[f]
            return v === undefined || v === null || String(v).trim() === ""
        })

// ── Active-uniqueness checks (email / contactnumber / aadhar) ────────────────
// Mirrors the partial-unique indexes on the model (unique among status:"Active").
// Returns { ok:true } or { ok:false, field, orgName?, message }. The CALLER decides
// whether a given field means "skip" or "fail" (the three handlers differ on that).
//   field: 'aadharFormat' | 'email' | 'contact' | 'aadhar'
// requireAadharLength: enforce the 12-digit rule (bulk + Excel import do; single does not).
// session: pass for all-or-none bulk imports, so a duplicate created earlier in the SAME
// uncommitted batch is caught here too (not just duplicates already committed in the DB).
export const checkEmployeeDuplicates = async ({ email, contactnumber, aadharNumber }, { requireAadharLength = false, session = null } = {}) => {
    const aadharStr = aadharNumber ? String(aadharNumber).trim() : "";

    if (requireAadharLength && aadharStr && aadharStr.length !== 12) {
        return { ok: false, field: 'aadharFormat', message: `Aadhar Number must be exactly 12 digits (received: '${aadharStr}')` };
    }

    if (email) {
        const byEmail = await Employee.findOne({ email: String(email).trim().toLowerCase(), status: "Active" }).session(session).populate("organizationID", "name");
        if (byEmail) {
            const orgName = byEmail.organizationID?.name || 'Unknown';
            return { ok: false, field: 'email', orgName, message: `Employee with this email is already active in organization: ${orgName}. Please ensure they are deactivated there first.` };
        }
    }

    if (contactnumber) {
        const byContact = await Employee.findOne({ contactnumber: String(contactnumber).trim(), status: "Active" }).session(session).populate("organizationID", "name");
        if (byContact) {
            const orgName = byContact.organizationID?.name || 'Unknown';
            return { ok: false, field: 'contact', orgName, message: `Employee with this contact number is already active in organization: ${orgName}. Please ensure they are deactivated there first.` };
        }
    }

    if (aadharStr) {
        const byAadhar = await Employee.findOne({ aadharNumber: aadharStr, status: "Active" }).session(session).populate("organizationID", "name");
        if (byAadhar) {
            const orgName = byAadhar.organizationID?.name || 'Unknown';
            return { ok: false, field: 'aadhar', orgName, message: `Employee with this Aadhar Number is already active in organization: ${orgName}. Please ensure they are deactivated there first.` };
        }
    }

    return { ok: true };
};

// ── Hierarchy-scoped name→doc resolution (Department / Designation / JobGrade) ──
// `list` is a pre-fetched array of candidate docs (self org + ancestors [+ system
// defaults for job grades]). `orgScope` is the ORDERED hierarchy [selfOrgId, ...ancestors]
// (a single id is also accepted). Resolves to the nearest org in scope order (self first,
// then ancestor-by-ancestor), then any hierarchy/system-default match. Single source of
// truth for the resolver the bulk + Excel-import paths both need.
export const resolveRefByName = (name, list, orgScope) => {
    if (!name || !normalizeKey(name) || !Array.isArray(list)) return null;
    // Space-insensitive, case-insensitive match on BOTH sides (import cells often have
    // stray/duplicate spaces). normalizeKey = trim + collapse-internal-spaces + lowercase.
    const key = normalizeKey(name);
    const scope = (Array.isArray(orgScope) ? orgScope : [orgScope]).map(o => o?.toString());
    for (const orgId of scope) {
        const hit = list.find(d => normalizeKey(d.name) === key && d.organizationID?.toString() === orgId);
        if (hit) return hit;
    }
    return list.find(d => normalizeKey(d.name) === key) || null;
};

// ── employmentType: import cell → canonical enum value ───────────────────────
// Import sheets carry "intern", "INTERN", "Full Time", "full-time" for what the enum
// spells "Intern"/"Full-time". Matching case- and separator-insensitively means HR does
// not have to reproduce the exact casing, while still refusing anything unrecognised.
//
// Returns null for an unrecognised NON-BLANK value on purpose — callers must treat that
// as a row error, never as "use the default". Silently defaulting a typo'd "Intrn" to
// Full-time would put an intern into headcount reports as a permanent employee, which is
// precisely the number this field exists to get right.
const EMPLOYMENT_TYPE_BY_KEY = new Map(
    EMPLOYMENT_TYPES.map(t => [t.toLowerCase().replace(/[\s._-]+/g, ""), t])
);
export const resolveEmploymentType = (value) => {
    const key = String(value ?? "").trim().toLowerCase().replace(/[\s._-]+/g, "");
    if (!key) return DEFAULT_EMPLOYMENT_TYPE;
    return EMPLOYMENT_TYPE_BY_KEY.get(key) || null;
};

// Every column name the employee import/bulk paths recognize. Used to flag
// UNRECOGNIZED columns back to the user so nothing is silently dropped.
// (LeaveBalance_<type> columns are handled separately by prefix.)
export const EMPLOYEE_IMPORT_KNOWN_COLUMNS = new Set([
    // core
    "firstname", "lastname", "email", "password", "contactnumber", "empCode",
    "departmentName", "designationName", "jobGradeName", "role", "permissionRoleName",
    "reportingManagerEmail", "matrixManagerEmails",
    "joiningDate", "gender", "maritalStatus",
    "bankAccountNumber", "bankName", "ifscCode", "bankBranch",
    "panNumber", "uanNumber", "epfNumber", "esiNumber", "aadharNumber", "biometricId",
    "dateOfBirth", "bloodGroup", "nationality", "fatherName", "spouseName",
    "emergencyContactName", "emergencyContactPhone", "emergencyContactRelation",
    "currentAddress", "permanentAddress",
    "passportNumber", "passportExpiry", "drivingLicenseNumber",
    "highestQualification", "university", "yearOfPassing",
    "previousEmployment", "noticePeriodDays", "probationPeriodDays",
    // extended greytHR/Keka + policy
    "salutation", "middleName", "displayName", "personalEmail", "alternateContactNumber",
    "placeOfBirth", "religion", "casteCategory", "motherName", "marriageDate",
    "physicallyChallenged", "disabilityType", "disabilityPercentage", "internationalWorker",
    "voterIDNumber", "nameAsPerAadhaar", "nameAsPerPAN",
    "accountType", "paymentMode", "workLocation", "costCenter", "businessUnit",
    "taxRegimePreference", "pfOptOut", "pfContributionBasis", "pfEmployerContributionBasis", "esiManualExempt", "tdsManualExempt",
    "weeklyOffs", "weeklyOffWorkPolicy", "holidayWorkPolicy", "ot_enabled", "weeklyOffEligibility",
    "attendanceTracking", "attendanceExemptionReason", "payrollApplicable", "punchModeOverride",
    "employmentType",
    "covidVaccination", "covidVaccinated", "covidVaccineName", "covidDoses",
    "covidFirstDoseDate", "covidSecondDoseDate", "covidBoosterDate", "dependents",
]);

// Generic: given import rows and a Set of recognized column names, return the column
// names present in the rows that are NOT recognized — so no column is silently dropped.
export const findUnknownColumns = (rows = [], knownSet) => {
    const seen = new Set();
    for (const r of rows) {
        if (r && typeof r === "object") for (const k of Object.keys(r)) seen.add(k);
    }
    return [...seen].filter(k => k && !knownSet.has(k));
};

// Known columns for the Organization / SalarySet / LeaveType bulk imports — used to
// report unrecognized columns back to the user (no silent miss).
export const ORGANIZATION_IMPORT_KNOWN_COLUMNS = new Set([
    "name", "shortName", "description", "OrganizationURL", "OrganizationMail", "phone", "website",
    "gstNo", "PAN", "TAN", "CIN", "Address", "orgType", "parentOrganization", "parent",
    "lat", "lng", "maxDistanceMeters", "industry", "foundedYear", "orgSize", "currency", "timezone",
    "fiscalYearStart", "leaveYearStart", "payrollCycleDate", "defaultProbationDays", "defaultNoticePeriodDays",
    "plan", "logo", "tenantCode",
]);
export const SALARYSET_IMPORT_KNOWN_COLUMNS = new Set([
    "name", "type", "calcType", "defaultValue", "description", "category", "taxability", "taxSection",
    "taxExemptionLimit", "includeInPFBase", "includeInESIBase", "includeInGratuityBase", "includeInBonusBase", "isActive",
]);
export const LEAVETYPE_IMPORT_KNOWN_COLUMNS = new Set([
    "leaveName", "color", "maxDays", "isPaid", "carryForward", "description", "isHalfDay", "leaveFor",
    "isCompOff", "allocationMode", "accrualFrequency", "maxCarryForward", "carryForwardPeriod",
    "encashmentEnabled", "maxEncashableDays", "eligibilityEnabled", "eligibilityAnchorField",
    "eligibilityOffsetValue", "eligibilityOffsetUnit",
]);

// Given the incoming import rows, return the list of column names NOT recognized by
// any create path — so callers can report them instead of silently ignoring them.
export const findIgnoredImportColumns = (rows = []) =>
    findUnknownColumns(rows, EMPLOYEE_IMPORT_KNOWN_COLUMNS).filter(k => !/^leavebalance/i.test(k.replace(/\s+/g, "")));

// ── Extended greytHR/Keka profile fields (single normalizer) ─────────────────
// Extracts + normalizes the extended-profile + policy fields from a source object
// (req.body for create/signup/bulk, or a parsed Excel row for import). Spread the
// result into buildEmployeeDoc's `input` so every create path persists them uniformly.
// Handles date strings → Date|null, numbers, booleans, and the covidVaccination subdoc.
export const normalizeExtendedProfile = (src = {}) => {
    const toDate = (v) => (v && String(v).trim() !== "" ? new Date(v) : null);
    const toBool = (v) => v === true || v === "true" || v === "TRUE" || v === "Yes" || v === "yes" || v === 1 || v === "1";
    // covidVaccination may arrive nested (create dialog / API) OR as flat columns
    // (covidVaccinated, covidVaccineName, …) from an Excel/bulk row — accept both.
    const cvNested = src.covidVaccination && typeof src.covidVaccination === "object" ? src.covidVaccination : null;
    const hasFlatCovid = src.covidVaccinated != null || src.covidVaccineName || src.covidDoses || src.covidFirstDoseDate;
    const cv = cvNested || (hasFlatCovid ? {
        vaccinated: src.covidVaccinated,
        vaccineName: src.covidVaccineName,
        doses: src.covidDoses,
        firstDoseDate: src.covidFirstDoseDate,
        secondDoseDate: src.covidSecondDoseDate,
        boosterDate: src.covidBoosterDate,
    } : null);
    return {
        salutation: src.salutation || "",
        middleName: src.middleName || "",
        displayName: src.displayName || "",
        personalEmail: src.personalEmail || "",
        alternateContactNumber: src.alternateContactNumber || "",
        placeOfBirth: src.placeOfBirth || "",
        religion: src.religion || "",
        casteCategory: src.casteCategory || "",
        motherName: src.motherName || "",
        marriageDate: toDate(src.marriageDate),
        physicallyChallenged: toBool(src.physicallyChallenged),
        disabilityType: src.disabilityType || "",
        disabilityPercentage: (src.disabilityPercentage === "" || src.disabilityPercentage == null) ? null : Number(src.disabilityPercentage),
        internationalWorker: toBool(src.internationalWorker),
        covidVaccination: cv ? {
            vaccinated: toBool(cv.vaccinated),
            vaccineName: cv.vaccineName || "",
            doses: Number(cv.doses) || 0,
            firstDoseDate: toDate(cv.firstDoseDate),
            secondDoseDate: toDate(cv.secondDoseDate),
            boosterDate: toDate(cv.boosterDate),
        } : undefined,
        voterIDNumber: src.voterIDNumber || "",
        nameAsPerAadhaar: src.nameAsPerAadhaar || "",
        nameAsPerPAN: src.nameAsPerPAN || "",
        accountType: src.accountType || "",
        paymentMode: src.paymentMode || "Bank",
        workLocation: src.workLocation || "",
        costCenter: src.costCenter || "",
        businessUnit: src.businessUnit || "",
        dependents: Array.isArray(src.dependents) ? src.dependents : [],
        // Policy/statutory fields the create forms collect but that used to be dropped.
        taxRegimePreference: src.taxRegimePreference || "",
        pfOptOut: toBool(src.pfOptOut),
        pfContributionBasis: ["Ceiling", "Actual", "Flat"].includes(src.pfContributionBasis) ? src.pfContributionBasis : "Default",
        pfEmployerContributionBasis: ["Ceiling", "Actual", "Flat"].includes(src.pfEmployerContributionBasis) ? src.pfEmployerContributionBasis : "Default",
        esiManualExempt: toBool(src.esiManualExempt),
        tdsManualExempt: toBool(src.tdsManualExempt),
        weeklyOffs: Array.isArray(src.weeklyOffs) ? src.weeklyOffs : [],
        weeklyOffWorkPolicy: src.weeklyOffWorkPolicy || "Default",
        holidayWorkPolicy: src.holidayWorkPolicy || "Default",
        ot_enabled: toBool(src.ot_enabled),
        // Per-employee override of WorkingHours.weeklyOffEligibilityEnabled — whitelisted like
        // attendanceTracking above; an unrecognised value falls back to "Default" (follow org).
        weeklyOffEligibility: ["Exempt", "Gated"].includes(src.weeklyOffEligibility) ? src.weeklyOffEligibility : "Default",
        // Attendance/payroll applicability — settable at creation so an owner or
        // director can be onboarded correctly in one step instead of create-then-edit.
        attendanceTracking: ["Tracked", "Exempt"].includes(src.attendanceTracking) ? src.attendanceTracking : "Default",
        attendanceExemptionReason: src.attendanceExemptionReason || "",
        // Punch-channel override — settable at creation so a Biometric-only Sales team can be
        // onboarded in one step. MUST be normalized here rather than left to the callers:
        // every create path passes an explicit field list plus this spread, so a field absent
        // from both is silently dropped (which is exactly what happened to the policy fields
        // above before they were moved here).
        // Whitelisted rather than passed through — a typo landing on "Biometric" would leave
        // that employee with no way to punch at all. Anything unrecognised = null = inherit.
        punchModeOverride: PUNCH_MODES.includes(src.punchModeOverride) ? src.punchModeOverride : null,
        // Deliberately NOT toBool: this field defaults to TRUE, so it only honours an
        // explicit, recognised negative. With toBool a typo ("Yess", "Ya") would read as
        // false and silently drop a real employee out of payroll entirely — far worse
        // than the reverse, which merely produces a payslip someone will notice.
        payrollApplicable: !(src.payrollApplicable === false
            || ["no", "n", "false", "0"].includes(String(src.payrollApplicable ?? "").trim().toLowerCase())),
        // Contractual basis (Intern/Contract/…). Falls back to the default rather than
        // throwing, because every pre-existing caller omits it entirely; the import paths
        // validate with resolveEmploymentType FIRST and reject a typo as a row error, so a
        // bad value never silently reaches this fallback from a sheet.
        employmentType: resolveEmploymentType(src.employmentType) || DEFAULT_EMPLOYMENT_TYPE,
    };
};

// ── The employee document (single source of truth for fields + defaults) ──────
// `input`  : raw-ish per-employee values (caller normalizes dates / numbers / case).
// `refs`   : { department, designation, jobGrade } resolved ObjectIds.
// `opts`   : caller-specific extras, each applied only when provided:
//            passwordHash (required), role, empCode, status, leaveBalance,
//            reportingManagerIDs, matrixManagerIDs, verificationtoken(+expires),
//            createdByType, createdById.
// Defaults mirror the Employee model exactly (all optional string fields default "").
export const buildEmployeeDoc = (input, refs, opts = {}) => {
    const doc = {
        firstname: normalizePersonName(input.firstname),
        lastname: input.lastname ? normalizePersonName(input.lastname) : "",
        email: input.email || undefined, // avoid storing "" in the sparse-unique email index
        password: opts.passwordHash,
        contactnumber: input.contactnumber,
        role: opts.role || "Employee",
        empCode: opts.empCode,
        organizationID: input.organizationID,
        department: refs.department,
        designation: refs.designation,
        jobGrade: refs.jobGrade || null,
        joiningDate: input.joiningDate ?? null,
        gender: input.gender || "",
        maritalStatus: input.maritalStatus || "",
        bankAccountNumber: input.bankAccountNumber || "",
        bankName: input.bankName || "",
        panNumber: input.panNumber || "",
        uanNumber: input.uanNumber || "",
        epfNumber: input.epfNumber || "",
        esiNumber: input.esiNumber || "",
        aadharNumber: input.aadharNumber || "",
        biometricId: input.biometricId ? String(input.biometricId).trim() : null,
        dateOfBirth: input.dateOfBirth ?? null,
        bloodGroup: input.bloodGroup || "",
        nationality: input.nationality || "Indian",
        fatherName: input.fatherName || "",
        spouseName: input.spouseName || "",
        emergencyContactName: input.emergencyContactName || "",
        emergencyContactPhone: input.emergencyContactPhone || "",
        emergencyContactRelation: input.emergencyContactRelation || "",
        currentAddress: input.currentAddress || {},
        permanentAddress: input.permanentAddress || {},
        passportNumber: input.passportNumber || "",
        passportExpiry: input.passportExpiry ?? null,
        drivingLicenseNumber: input.drivingLicenseNumber || "",
        highestQualification: input.highestQualification || "",
        university: input.university || "",
        yearOfPassing: input.yearOfPassing ?? null,
        previousEmployment: input.previousEmployment || [],
        noticePeriodDays: input.noticePeriodDays || 0,
        probationPeriodDays: input.probationPeriodDays || 0,
        ifscCode: input.ifscCode || "",
        bankBranch: input.bankBranch || "",
        // Staged migration to field-level encryption (Docs/PII_SECURITY_HARDENING_PLAN.md,
        // Workstream A) — dual-write the ciphertext siblings alongside the plaintext fields
        // above, which stay exactly as they were. No-op (returns {}) if PII_ENCRYPTION_KEY
        // isn't configured yet, or if none of the four fields were supplied.
        ...buildPiiEncMirror({
            panNumber: input.panNumber || "",
            aadharNumber: input.aadharNumber || "",
            bankAccountNumber: input.bankAccountNumber || "",
            ifscCode: input.ifscCode || "",
        }),
        // Extended greytHR/Keka profile + policy fields (see normalizeExtendedProfile).
        // All optional; default to the model's defaults so callers that don't supply
        // them behave exactly as before.
        salutation: input.salutation || "",
        middleName: input.middleName || "",
        displayName: input.displayName || "",
        personalEmail: input.personalEmail || "",
        alternateContactNumber: input.alternateContactNumber || "",
        placeOfBirth: input.placeOfBirth || "",
        religion: input.religion || "",
        casteCategory: input.casteCategory || "",
        motherName: input.motherName || "",
        marriageDate: input.marriageDate ?? null,
        physicallyChallenged: !!input.physicallyChallenged,
        disabilityType: input.disabilityType || "",
        disabilityPercentage: input.disabilityPercentage ?? null,
        internationalWorker: !!input.internationalWorker,
        voterIDNumber: input.voterIDNumber || "",
        nameAsPerAadhaar: input.nameAsPerAadhaar || "",
        nameAsPerPAN: input.nameAsPerPAN || "",
        accountType: input.accountType || "",
        paymentMode: input.paymentMode || "Bank",
        workLocation: input.workLocation || "",
        costCenter: input.costCenter || "",
        businessUnit: input.businessUnit || "",
        taxRegimePreference: input.taxRegimePreference || "",
        pfOptOut: !!input.pfOptOut,
        pfContributionBasis: input.pfContributionBasis || "Default",
        pfEmployerContributionBasis: input.pfEmployerContributionBasis || "Default",
        esiManualExempt: !!input.esiManualExempt,
        tdsManualExempt: !!input.tdsManualExempt,
        weeklyOffWorkPolicy: input.weeklyOffWorkPolicy || "Default",
        holidayWorkPolicy: input.holidayWorkPolicy || "Default",
        ot_enabled: !!input.ot_enabled,
        weeklyOffEligibility: input.weeklyOffEligibility || "Default",
        attendanceTracking: input.attendanceTracking || "Default",
        attendanceExemptionReason: input.attendanceExemptionReason || "",
        payrollApplicable: input.payrollApplicable !== false,
        // null = inherit Designation → Department → org default (utils/attendancePolicy.js).
        // Validated against the enum here because bulk-import rows are untrusted input and
        // an out-of-enum value would silently break the punch-channel cascade.
        punchModeOverride: PUNCH_MODES.includes(input.punchModeOverride) ? input.punchModeOverride : null,
        employmentType: EMPLOYMENT_TYPES.includes(input.employmentType) ? input.employmentType : DEFAULT_EMPLOYMENT_TYPE,
    };

    // Object/array fields: only set when provided, so the model's defaults apply otherwise.
    if (input.covidVaccination) doc.covidVaccination = input.covidVaccination;
    if (Array.isArray(input.dependents) && input.dependents.length) doc.dependents = buildDependentsPiiEncMirror(input.dependents);
    if (Array.isArray(input.weeklyOffs) && input.weeklyOffs.length) doc.weeklyOffs = input.weeklyOffs;
    // Rejoin linkage — the CALLER must validate this references an Inactive Employee before
    // passing it here (this factory only assembles the doc, it does no DB lookups).
    if (input.previousSpellEmployeeID) doc.previousSpellEmployeeID = input.previousSpellEmployeeID;

    if (opts.verificationtoken) {
        doc.verificationtoken = opts.verificationtoken;
        doc.verificationtokenexpires = opts.verificationtokenexpires ?? (Date.now() + 5 * 60 * 1000);
    }
    if (opts.reportingManagerIDs) doc.reportingManagerIDs = opts.reportingManagerIDs;
    if (opts.matrixManagerIDs) doc.matrixManagerIDs = opts.matrixManagerIDs;
    if (opts.leaveBalance) doc.leaveBalance = opts.leaveBalance;
    if (opts.createdByType) doc.createdByType = opts.createdByType;
    if (opts.createdById) doc.createdById = opts.createdById;
    if (opts.status) doc.status = opts.status;

    return doc;
};
