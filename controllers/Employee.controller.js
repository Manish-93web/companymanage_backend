import mongoose from "mongoose"
import { Department } from "../models/Department.model.js"
import { Designation } from "../models/Designation.model.js"
import { Employee } from "../models/Employee.model.js"
import { Organization } from "../models/Organization.model.js"
import { Admin } from "../models/Admin.model.js"
import { HumanResources } from "../models/HR.model.js"
import { CrossOrgApproval } from "../models/CrossOrgApproval.model.js"
import { fetchDescendantOrganizationIds, fetchAncestorOrganizationIds, fetchEntireTreeIds, resolveInheritedOrgFlag } from "../utils/hierarchy.js"
import { validateReportingManagers, validateMatrixManagers, requiresCrossOrgApproval } from "../utils/reportingManagerValidator.js"
import { notifyCrossOrgManagerAssigned } from "../utils/crossOrgManagerNotify.js"
import { applyEmployeeListFilters } from "../utils/employeeListFilters.js"
import { validateWeeklyOffRules, buildWeeklyOffVersionUpdate } from "../utils/weeklyOffs.js"
import { Notice } from "../models/Notice.model.js"
import { LeaveType } from "../models/LeaveType.model.js"
import { calculateLeaveDays } from "../utils/leaveCalculations.js"
import { getEffectiveGrant } from "../utils/leaveProRata.js"
import { WorkingHours } from "../models/WorkingHours.model.js"
import { EmploymentSpell } from "../models/EmploymentSpell.model.js"
import { exitDateOf } from "../utils/statutoryReportUtils.js"
import { SalaryCalculation } from "../models/SalaryCalculation.model.js"
import { ON_LEAVE_STATUSES, buildOnLeaveStatusResolverForEmployees, getOnLeaveStatusesForEmployee } from "../utils/leaveStatus.js"
import bcrypt from 'bcrypt'
import { logAction } from "../utils/logger.js"
import { maskResponseData, resolveMaskingContext, resolveMaskedFieldsForEmployee } from "../utils/authUtils.js"
import { SendResetPasswordConfimation } from "../mailtrap/emails.js"
import { applyAssignmentRulesToUser } from "../utils/authUtils.js"
import { syncLinkedHRFromEmployee } from "../utils/hrEmployeeLinkSync.js"
import { resolveScopedOrgIds, isOrgInScope, guardOrgScope, resolveListOrgIds } from "../utils/orgScopeGuard.js"
import { memoryCache } from "../utils/cache.js"
import { resolveManagedEmployeeIDs } from "../utils/managerTeamScope.js"
import { buildPatternPassword, MIN_PASSWORD_LENGTH } from "../utils/passwordPattern.js"
import { PermissionAssignment } from "../models/PermissionAssignment.model.js"
import { Role } from "../models/Role.model.js"
import { storeImageIfInline } from "../utils/mediaUpload.js"
import { saveFile } from "../utils/fileStore.js"
import { deputedInEmployeeIDs, resolveAssignmentsBulk, resolveAssignment } from "../utils/assignmentResolver.js"
import { fillDeputedHostFields, annotateDeputationBadges, applyDeputationVisibility } from "../utils/deputationVisibility.js"
import { resolveAttendancePolicy, isAppPunchAllowed } from "../utils/attendancePolicy.js"
import { PUNCH_MODES, PUNCH_MODE_INHERIT, EMPLOYMENT_TYPES, DEFAULT_EMPLOYMENT_TYPE } from "../config/enums.js"
import { LeaveBalanceAdjustmentRequest } from "../models/LeaveBalanceAdjustmentRequest.model.js"
import { buildPiiEncMirror, buildDependentsPiiEncMirror } from "../utils/piiCrypto.js"
import { checkEmployeeDuplicates, buildEmployeeDoc, normalizeExtendedProfile } from "../utils/employeeFactory.js"
import { generateEmployeeCode } from "../utils/empCodeGenerator.js"
import { GenerateVerificationToken } from "../utils/generateverificationtoken.js"
import { resolveLeavePlanForEmployee } from "../utils/leavePlanResolver.js"
import { computeModel2Available } from "../utils/leaveBalanceCore.js"
import { computeTenureDays } from "../utils/employmentSpellResolver.js"
import { assignPoliciesForNewEmployee } from "../utils/policyUtils.js"
import { buildEmployeesWorkbook } from "../utils/employeesExportExcel.js"
import { checkEmployeeLimit } from "./Admin.controller.js"

/**
 * Separation/offboarding fields, appended to the MANAGEMENT-facing employee projections.
 *
 * ⚠️ These were written by the separation flow but returned by NOTHING. Every read path in
 * this file uses an explicit `.select(...)` allow-list, so a field added to the schema is
 * invisible until it is named here too — `rehireEligible` in particular exists precisely to
 * be "surfaced during future candidate screening", which no API could do. Same trap as the
 * new-employee-field checklist: schema + writer is only two thirds of adding a field.
 *
 * Kept as ONE constant so the next field lands in every projection at once, instead of three
 * of the four.
 */
const SEPARATION_READ_FIELDS =
    "separationStatus lastWorkingDay relievingDate exitReason exitReasonCategory rehireEligible noticePeriodShortfallDays"

/**
 * The subset an employee may see about THEIR OWN separation: the neutral facts of when they
 * leave. `exitReason`, `exitReasonCategory`, `rehireEligible` and `noticePeriodShortfallDays`
 * are deliberately excluded — ProfileUpdateRequest.controller.js already documents these as
 * "the company's" judgement, and showing someone their own `rehireEligible: 'NotEligible'`
 * is not a disclosure HR has agreed to make.
 */
const SEPARATION_SELF_READ_FIELDS = "separationStatus lastWorkingDay relievingDate"

// aadharNumber is unique only among Active employees (see the partial index in
// Employee.model.js) — used both by the single-employee edit (HandleEmployeeUpdate) and
// the bulk field-update path (HandleBulkUpdateEmployeeFields) so the rule can't drift
// between the two entry points.
const findActiveAadharDuplicate = (employeeId, aadharNumber) =>
    Employee.findOne({
        _id: { $ne: employeeId },
        aadharNumber,
        status: "Active"
    }).populate("organizationID", "name")

// biometricId's partial-unique index is scoped to {organizationID, biometricId}
// (Employee.model.js) regardless of status — no Active-only filter, unlike aadharNumber above.
const findBiometricIdDuplicate = (employeeId, organizationID, biometricId) =>
    Employee.findOne({
        _id: { $ne: employeeId },
        organizationID,
        biometricId,
    })

// Get All Employees with filters
// Shared org-scope + filter query builder for the employee list. Used by BOTH
// HandleGetAllEmployees (paginated JSON list) and HandleExportEmployees (full-set
// server-side export, see Docs/EXCEL_EXPORT_HOW_IT_WORKS.md §3) so the two can never
// silently diverge on who is in scope. Deliberately extracted as a PURE query-builder
// only (no fetch/populate/pagination/masking) — that keeps each handler free to shape
// its own response, while the genuinely delicate, easy-to-get-wrong-by-hand part (org
// scope, deputation union, ancestor/descendant rollup) is shared instead of duplicated.
const buildEmployeeListQuery = async (req) => {
    const { organizationID, hrID, employeeID, status, search = "", department } = req.query
    // When set, scope strictly to the selected org (no ancestor/descendant rollup).
    // Used by screens that operate on a single org's own staff, e.g. Assign Managers.
    const exactOrg = req.query.exactOrg === "true" || req.query.exactOrg === true;

    let query = {}
    let targetOrgID = organizationID;
    const hrForced = !req.AdminId && !!req.ORGID;

    // req.ORGID is the caller's HOME org from the JWT and never updates for the life of
    // a deputation — so an Employee/Manager caller who is currently deputed to a host org
    // would otherwise never see that host org's people here, only their home org's (same
    // gap fixed in Employee.controller.js's HandleAllEmployeesIDS). Resolved once and
    // folded into both scope branches below. No-op for HR/Admin (no req.EMid) and for a
    // non-deputed caller (workingOrgID === their own org, already in scope).
    let callerWorkingOrgID = null;
    if (req.EMid) {
        const assignment = await resolveAssignment(req.EMid);
        if (assignment?.workingOrgID) callerWorkingOrgID = String(assignment.workingOrgID);
    }

    // If Not Admin, default to their own organization.
    // Exception: with exactOrg a specific org may be requested (e.g. the Assign
    // Managers screen's org picker); honour it below, but only after verifying it
    // sits inside the HR's permitted subtree — this only ever narrows what the HR
    // could already see via the rollup, so it exposes no new data.
    if (hrForced && !(exactOrg && organizationID && organizationID !== "all")) {
        targetOrgID = req.ORGID;
    }

    // Only add organization filter if targetOrgID is a valid ObjectId and not 'all'
    if (targetOrgID && targetOrgID !== "all" && mongoose.Types.ObjectId.isValid(targetOrgID)) {
        if (exactOrg) {
            // Strict single-org scope — only this org's own employees.
            if (hrForced) {
                const hrOrgID = req.ORGID.toString();
                // Descendants + explicit grant only — no ancestor reach for HR here
                // either, same fix as the default branch above (project_employee_list_api_unification).
                const descendantIds = await fetchDescendantOrganizationIds(hrOrgID);
                const permitted = new Set([hrOrgID, ...descendantIds.map(String)]);
                // An explicit multi-org grant names sibling companies no tree walk from
                // the HR's own org can reach — without this, selecting a granted sibling
                // silently falls back to their own org.
                for (const id of await resolveScopedOrgIds(req)) permitted.add(id);
                if (callerWorkingOrgID) permitted.add(callerWorkingOrgID);
                // Out-of-scope request → fall back to the HR's own org.
                if (!permitted.has(targetOrgID.toString())) targetOrgID = hrOrgID;
            }
            // The picked org may itself be a Group org with no employees of its own —
            // its headcount sits under its child orgs — so include descendants too,
            // same as every other org-filtered list in this codebase (e.g.
            // HandleAllEmployeesIDS, HandleGetOrgChartNode).
            const targetDescendantIds = await fetchDescendantOrganizationIds(targetOrgID);
            query.organizationID = { $in: [targetOrgID.toString(), ...targetDescendantIds.map(String)] };
        } else if (hrForced) {
            // Non-Admin, no exactOrg: resolveListOrgIds narrows resolveScopedOrgIds(req)
            // (own org + descendants, UNLESS excludeOwnOrgFromScope is set on their
            // PermissionAssignment, unioned with any explicit scopeOrganizationIDs grant)
            // down to the requested organizationID's own subtree, when the caller picked
            // one in the Organization filter. Previously this ignored the filter entirely
            // and always returned the caller's WHOLE tree, so picking a specific child org
            // had no effect — every sibling org's employees still came back too. See
            // project_rbac_scope_cannot_exclude_own_org for why the union can't just ADD
            // targetOrgID on top instead of narrowing through resolveListOrgIds.
            const requestedOrgID = organizationID && mongoose.Types.ObjectId.isValid(organizationID) ? organizationID : null;
            const scopedOrgIds = new Set(await resolveListOrgIds(req, requestedOrgID));
            if (callerWorkingOrgID) scopedOrgIds.add(callerWorkingOrgID);
            query.organizationID = { $in: [...scopedOrgIds] };
        } else {
            // Ancestor (parent-org) rollup is Admin/Owner-only. An HR homed to (or
            // filtered to) a child org must never automatically gain visibility into
            // that org's PARENT just from the tree walk — only an explicit
            // scopeOrganizationIDs grant should ever add an org outside their own
            // subtree. See project_employee_list_api_unification: this was a real
            // scope-widening bug caught after unifying with the HR twin, which never
            // included ancestors, and was reverted here to match.
            const descendantIds = await fetchDescendantOrganizationIds(targetOrgID);
            const ancestorIds = await fetchAncestorOrganizationIds(targetOrgID);
            // Include selected org + its descendants (children) + ancestors (parents)
            const orgSet = new Set([targetOrgID.toString(), ...descendantIds.map(String), ...ancestorIds.map(String)]);
            query.organizationID = { $in: [...orgSet] };
        }
    }

    if (hrID && mongoose.Types.ObjectId.isValid(hrID)) {
        // Get the HR's organization and scope to its full tree
        const hr = await HumanResources.findById(hrID).select("organizationID")
        if (hr && hr.organizationID) {
            const hrOrgID = hr.organizationID.toString();
            const [descendantIds, ancestorIds] = await Promise.all([
                fetchDescendantOrganizationIds(hrOrgID),
                fetchAncestorOrganizationIds(hrOrgID),
            ]);
            query.organizationID = { $in: [hrOrgID, ...descendantIds, ...ancestorIds] };
        } else if (!hr) {
            // Signalled back rather than responding here — this builder is shared by two
            // handlers whose response shapes differ, so only the caller may write to `res`.
            return { hrNotFound: true }
        }
    }

    // Phase 2 (§3, DEPUTATION.md): deputed-in employees, unioned in before `_id` is
    // applied — this handler doubles as the detail endpoint (below), so a host HR
    // opening a deputed-in employee's detail dialog must not be blocked by a hard AND
    // between `_id` and a home-org-only `organizationID` filter.
    //
    // `callerOrgSet` is kept for the badge/redaction pass after the fetch — only when a
    // home-org scope was actually built above (skipped for Admin's unscoped case and an
    // unfiltered "all orgs" request, where there is no "caller org" to badge against).
    let callerOrgSet = null;
    if (query.organizationID) {
        callerOrgSet = typeof query.organizationID === "object" && query.organizationID.$in
            ? query.organizationID.$in
            : [query.organizationID];
        const candidateIDs = await deputedInEmployeeIDs(callerOrgSet);
        if (candidateIDs.length > 0) {
            query.$or = [
                { organizationID: query.organizationID },
                { _id: { $in: candidateIDs } },
            ];
            delete query.organizationID;
        }
    }

    if (employeeID) {
        query._id = employeeID
    }

    if (status && status !== "all") {
        query.status = status
    }

    // Per-field filters (name / email / contactno / empCode / departments /
    // designations) — shared with the HR list endpoint so the one Employees page
    // gets identical results whichever portal it runs in. `department` is passed
    // through for the legacy single-department callers.
    await applyEmployeeListFilters(query, { ...req.query, department })

    // Search logic
    if (search) {
        const escapedSearch = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const searchRegex = new RegExp(escapedSearch, "i");
        const searchOr = [
            { firstname: searchRegex },
            { lastname: searchRegex },
            { email: searchRegex },
            { empCode: searchRegex },
            { contactnumber: searchRegex },
            { aadharNumber: searchRegex },
            { panNumber: searchRegex },
            { uanNumber: searchRegex },
            {
                $expr: {
                    $regexMatch: {
                        input: { $concat: [{ $ifNull: ["$firstname", ""] }, " ", { $ifNull: ["$lastname", ""] }] },
                        regex: escapedSearch,
                        options: "i"
                    }
                }
            }
        ];
        // The deputation union above may already occupy `query.$or` (org-scope OR
        // deputed-in) — a bare overwrite here would silently drop it and hide every
        // deputed-in employee the moment a search term is typed. Combine via $and,
        // APPENDING to any $and applyEmployeeListFilters already built (department/
        // designation/name filters) rather than replacing it.
        if (query.$or) {
            query.$and = [...(query.$and || []), { $or: query.$or }, { $or: searchOr }];
            delete query.$or;
        } else {
            query.$or = searchOr;
        }
    }

    return { query, callerOrgSet }
}

// HandleAllEmployees used to be a second, independently-maintained implementation of
// this exact query (same scope/search/deputation logic, different field-select and no
// ancestor-org rollup — see Docs/API_DEDUPLICATION_PLAN.md §3b). This is now the single
// source of truth (ancestor+descendant rollup, hrID/employeeID/exactOrg support, the N+1
// shift-name fix, and a field-select that is a superset of what HandleAllEmployees used
// to select) — relocated verbatim from Admin.controller.js 2026-09-19
// (ADMIN_CONTROLLER_MODULARIZATION_PLAN.md Phase 6) and re-exported under the alias below
// so every existing caller of GET /api/v1/employee/all keeps working unchanged. Mirrors
// the same pattern already used for GetTeamAttendanceHeatmap in Manager.controller.js.
export const HandleGetAllEmployees = async (req, res) => {
    try {
        // Paginate when the caller asks for it — by page, by limit, or both. Same rule as
        // the HR list endpoint (Employee.controller HandleAllEmployees) so a caller can
        // switch between the two without the result set changing shape underneath it.
        const wantsPagination = !!(req.query.page || req.query.limit);
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 100;

        const { query, callerOrgSet, hrNotFound } = await buildEmployeeListQuery(req);
        if (hrNotFound) return res.status(404).json({ success: false, message: "HR not found" })

        const totalEmployees = await Employee.countDocuments(query);

        let employeeQuery = Employee.find(query)
            .populate("department", "name parentDepartment")
            .populate("designation", "name parentDesignation")
            .populate("jobGrade", "name level code")
            .populate("leavePlanID", "name isDefault isActive")
            .populate("organizationID", "name OrganizationURL")
            .populate({
                path: "reportingManagerIDs",
                select: "firstname lastname empCode organizationID",
                populate: { path: "organizationID", select: "name" }
            })
            .populate({
                path: "matrixManagerIDs",
                select: "firstname lastname empCode organizationID",
                populate: { path: "organizationID", select: "name" }
            })
            // currentShiftID was SELECTED but never POPULATED, so the list returned a bare
            // ObjectId with no shift name. The Shift Assignment page therefore fell back to
            // one GET /employee-shifts/current/:id PER ROW — 109 employees = 109 requests
            // (an N+1 that also produced 109 error toasts when any of them 403'd). Populating
            // it here lets that page read the shift straight off the row it already has.
            .populate("currentShiftID", "shiftName startTime endTime")
            .populate("linkedHRID", "email")
            .select("firstname lastname email contactnumber profilePhoto department designation jobGrade attendance notice salary leaverequest generaterequest isverified empCode joiningDate createdAt organizationID salaryOrganizationID gender maritalStatus resignationDate status role linkedHRID currentShiftID shiftAssignmentType bankAccountNumber bankName panNumber uanNumber epfNumber esiNumber aadharNumber biometricId reportingManagerIDs matrixManagerIDs teamIDs weeklyOffs weeklyOffVersions weeklyOffWorkPolicy holidayWorkPolicy weeklyOffEligibility attendanceTracking attendanceExemptionReason attendanceTrackingVersions payrollApplicable attendanceModeOverride punchModeOverride compOffBalance ot_enabled device leavePlanID confirmationDate probationStatus dateOfBirth bloodGroup nationality fatherName spouseName emergencyContactName emergencyContactPhone emergencyContactRelation currentAddress permanentAddress passportNumber passportExpiry drivingLicenseNumber highestQualification university yearOfPassing previousEmployment noticePeriodDays probationPeriodDays ifscCode bankBranch pfOptOut pfContributionBasis pfEmployerContributionBasis esiManualExempt tdsManualExempt taxRegimePreference employmentType salutation middleName displayName personalEmail alternateContactNumber placeOfBirth religion casteCategory motherName marriageDate physicallyChallenged disabilityType disabilityPercentage internationalWorker covidVaccination voterIDNumber nameAsPerAadhaar nameAsPerPAN accountType paymentMode workLocation costCenter businessUnit dependents separationStatus lastWorkingDay relievingDate exitReason exitReasonCategory rehireEligible noticePeriodShortfallDays")
            .sort({ createdAt: -1 });

        let employees;
        let paginationObj = {
            total: totalEmployees,
            page: 1,
            limit: totalEmployees || 1,
            pages: 1
        };

        if (wantsPagination) {
            const skip = (page - 1) * limit;
            employees = await employeeQuery.skip(skip).limit(limit);
            paginationObj = {
                total: totalEmployees,
                page,
                limit,
                pages: Math.ceil(totalEmployees / limit)
            };
        } else {
            employees = await employeeQuery;
        }

        // Phase 2 (§3, §7.1): badge rows pulled in only via deputation, and redact
        // SENSITIVE_EMPLOYEE_FIELDS from them unless showDeputedSalaryToHost allows it.
        // Converted to plain objects first — `delete doc[field]` on a hydrated Mongoose
        // document does not reliably survive JSON serialization; a plain object does.
        //
        // Found 2026-08-06: a root Admin with NO org filter ("All Organizations") left
        // `callerOrgSet` null, so this whole pass was skipped — a deputed employee still
        // appeared in the list (nothing had filtered them out) but with no "Deputed In/Out"
        // badge at all, on the one view that has literally every employee in it. Fixed by
        // deriving a fallback set from the orgs actually present on THIS PAGE instead of
        // skipping: every row's own `organizationID` is trivially a member of a set built
        // from those same rows, so `legalOrgID` always matches for every row and
        // `canSeeDeputedSalary` (utils/deputationVisibility.js) short-circuits true on that
        // first check — i.e. Admin still sees pay/PII completely unredacted here, exactly
        // as everywhere else in the codebase (`guardOrgScope` bypasses Admin
        // unconditionally), while the badge still resolves correctly per row.
        employees = employees.map(e => e.toObject());
        const visibilityOrgSet = callerOrgSet
            || [...new Set(employees.map(e => e.organizationID?._id || e.organizationID).filter(Boolean).map(String))];
        if (visibilityOrgSet.length) {
            await applyDeputationVisibility(employees, visibilityOrgSet);
        }

        // PII_SECURITY_HARDENING_PLAN.md Workstream A Phase 2 — this list can include the
        // caller's own row incidentally (an Employee/Manager-token caller browsing their scope),
        // but that's not a designed "view yourself" feature here the way Manager.controller.js's
        // includeSelf is, so no self-exemption is applied. Masking is resolved the same way for
        // every caller including Admin — the deputation-visibility comment above documents that
        // Admin bypasses ORG-SCOPE restrictions (which orgs/employees are visible at all), a
        // separate axis from field-level masking; resolveMaskedFields has no Admin special-case,
        // so it responds correctly if an org ever configures maskedFields on an Admin-tier Role
        // (e.g. a support/junior-admin account) instead of silently never applying to Admin.
        const maskingContext = await resolveMaskingContext(req);
        const maskedEmployees = employees.map(emp =>
            maskResponseData(emp, resolveMaskedFieldsForEmployee(maskingContext, emp))
        );

        return res.status(200).json({
            success: true,
            data: maskedEmployees,
            // Flat mirror of paginationObj — this handler also backs GET /employee/all
            // (re-exported under the alias below), whose existing consumers (HR async
            // reducer) read total/page/limit/totalPages flat.
            // Additive only: `pagination` stays for existing Admin-side consumers.
            total: paginationObj.total,
            page: paginationObj.page,
            limit: paginationObj.limit,
            totalPages: paginationObj.pages,
            type: "AllEmployees",
            pagination: paginationObj
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

export { HandleGetAllEmployees as HandleAllEmployees };

// Server-side Employees export (Docs/EXCEL_EXPORT_HOW_IT_WORKS.md) — ONE shared endpoint AND
// ONE file shape for every caller (Admin/HR/Owner/any other role holding EMPLOYEE_VIEW). The
// frontend's client-side handleExport already produced an identical shape for both portals
// (only the branding header's org name ever differed) — unlike Salaries (§8), there was no
// per-portal format split to reconcile here. Shares `buildEmployeeListQuery` with
// HandleGetAllEmployees above so the export can never silently show a different employee set
// than the list (§3) — the org-scope/deputation-union logic is exactly the delicate,
// easy-to-get-wrong-by-hand part that must not be duplicated. Gated by EMPLOYEE_VIEW: the
// Export button itself carries no separate PermissionGate today (grepped, confirmed absent),
// so this mirrors the permission that already gates the whole Employees page route rather than
// inventing a narrower one. Relocated verbatim from Admin.controller.js 2026-09-19 (Phase 6).
export const HandleExportEmployees = async (req, res) => {
    try {
        const { organizationID } = req.query;
        const { query, callerOrgSet, hrNotFound } = await buildEmployeeListQuery(req);
        if (hrNotFound) return res.status(404).json({ success: false, message: "HR not found" })

        let employees = await Employee.find(query)
            .populate("department", "name")
            .populate("designation", "name")
            .populate("organizationID", "name")
            .populate("jobGrade", "level")
            .select("firstname lastname email contactnumber department designation organizationID jobGrade costCenter empCode joiningDate status employmentType payrollApplicable bankName bankAccountNumber panNumber uanNumber")
            .lean();

        if (!employees.length) {
            return res.status(404).json({ success: false, message: "There are no employees to export" });
        }

        // Same badge/redact/host-fallback pass HandleGetAllEmployees runs on the list — the
        // export selects the exact SENSITIVE_EMPLOYEE_FIELDS the list does (bank/PAN/UAN), so a
        // row the caller sees only BECAUSE of a deputation must come out redacted here exactly
        // as it would on screen, not unmasked just because this is a bulk download.
        const visibilityOrgSet = callerOrgSet
            || [...new Set(employees.map(e => e.organizationID?._id || e.organizationID).filter(Boolean).map(String))];
        if (visibilityOrgSet.length) {
            await applyDeputationVisibility(employees, visibilityOrgSet);
        }

        const maskingContext = await resolveMaskingContext(req);
        employees = employees.map(emp => maskResponseData(emp, resolveMaskedFieldsForEmployee(maskingContext, emp)));

        // Requested org's name wins, looked up directly — a requested org can have zero DIRECT
        // rows (every match belongs to a descendant), which would otherwise fall through to
        // whichever row happens to sort first and put the wrong org's name in the filename.
        // Falls back to the caller's own home org (HR/Owner with no filter), then "All
        // Organizations" (Admin, unfiltered) — same precedence the frontend's own orgName
        // fallback used client-side.
        let orgName = "All Organizations";
        if (organizationID && organizationID !== "all") {
            orgName = (await Organization.findById(organizationID).select("name").lean())?.name || "Organization";
        } else if (req.ORGID && req.ORGID !== "all") {
            orgName = (await Organization.findById(req.ORGID).select("name").lean())?.name || "Organization";
        }

        // PII_SECURITY_HARDENING_PLAN.md — a bulk export of bank/PAN/UAN data is at least as
        // sensitive as a single-record read; log it the same way HandleExportSalaries does.
        logAction(req, "READ", "Employee", null, "Employee",
            { organizationID: (organizationID && organizationID !== "all") ? organizationID : null },
            { organizationID: (organizationID && organizationID !== "all") ? organizationID : null, exportedCount: employees.length },
            `Exported Employee Directory — ${orgName} (${employees.length} records)`)

        const workbook = buildEmployeesWorkbook({ employees, orgName });
        const fileName = `Employees_Export_${orgName.replace(/\s+/g, '_')}_${new Date().toLocaleDateString('en-GB').replace(/\//g, '-')}.xlsx`;

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
        await workbook.xlsx.write(res);
        return res.end();
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Create Employee for Admin — relocated verbatim from Admin.controller.js 2026-09-19 (Phase 6).
// Shared Create-Employee endpoint used by BOTH the Admin and HR create dialogs (registered
// above the admin-only wall in Admin.route.js, with its own VerifyHRorAdminToken — this
// handler scopes to req.HRid + req.ORGID via guardOrgScope below).
export const HandleCreateEmployeeForAdmin = async (req, res) => {
    const {
        firstname, lastname, email, password, contactnumber,
        departmentID, designationID, jobGradeID, joiningDate, gender, maritalStatus,
        organizationID, bankAccountNumber, bankName, panNumber, aadharNumber, uanNumber,
        epfNumber, esiNumber, role, reportingManagerID, biometricId,
        dateOfBirth, bloodGroup, nationality, fatherName, spouseName,
        emergencyContactName, emergencyContactPhone, emergencyContactRelation,
        currentAddress, permanentAddress,
        passportNumber, passportExpiry, drivingLicenseNumber,
        highestQualification, university, yearOfPassing,
        previousEmployment, noticePeriodDays, probationPeriodDays,
        ifscCode, bankBranch, empCode: providedEmpCode,
        permissionRoleIds, scopeOrganizationIDs, previousSpellEmployeeID, rejoinPolicy, rejoinNotes
    } = req.body
    try {
        if (!firstname) return res.status(400).json({ success: false, message: "First Name is required" })
        // if (!email) return res.status(400).json({ success: false, message: "Email is required" }) // Made Optional
        if (!password) return res.status(400).json({ success: false, message: "Password is required" })
        if (!contactnumber) return res.status(400).json({ success: false, message: "Contact Number is required" })
        if (!aadharNumber) return res.status(400).json({ success: false, message: "Aadhar Number is required" })
        if (!organizationID) return res.status(400).json({ success: false, message: "Organization is required" })
        if (!departmentID) return res.status(400).json({ success: false, message: "Department is required" })
        if (!designationID) return res.status(400).json({ success: false, message: "Designation is required" })

        // Active-uniqueness checks (email / contact / aadhar) — shared with bulk + import.
        const dupe = await checkEmployeeDuplicates({ email, contactnumber, aadharNumber }, { requireAadharLength: false });
        if (!dupe.ok) {
            return res.status(400).json({ success: false, message: dupe.message });
        }

        // Rejoin linkage — never trust the client's claim; the prior record must actually
        // exist and be Inactive (an Active employee can't have a "prior spell" already).
        // Full doc (not just _id) fetched here since the EmploymentSpell snapshot below needs
        // its joiningDate/exit fields — one query, reused, instead of re-fetching later.
        let priorSpellEmployee = null
        if (previousSpellEmployeeID) {
            // leaveBalance.leaveType is deliberately left UNPOPULATED — computeModel2Available
            // (below, at rejoin-time balance restoration) compares `entry.leaveType.toString()`
            // against a plain leaveTypeId string, which breaks if leaveType is a populated
            // subdocument instead of a raw ObjectId.
            priorSpellEmployee = await Employee.findOne({ _id: previousSpellEmployeeID, status: "Inactive" })
                .select("joiningDate relievingDate lastWorkingDay resignationDate exitReason organizationID leaveBalance leavePlanID")
            if (!priorSpellEmployee) {
                return res.status(400).json({ success: false, message: "Selected prior employee record was not found or is not Inactive" })
            }
        }

        const organization = await Organization.findById(organizationID)
        if (!organization) {
            return res.status(404).json({ success: false, message: "Organization not found" })
        }
        // Was missing entirely — organizationID came straight from the request body with
        // no check the caller may actually write there. Admin bypasses by design; an HR
        // (or Manager/permitted Employee holding EMPLOYEE_CREATE) is confined to their own
        // org tree ∪ any explicit scopeOrganizationIDs grant, same as every other write in
        // this file. See project_employee_create_org_scope_idor_fix.
        if (!(await guardOrgScope(req, res, organizationID))) return

        // Additional org scope (permission scope beyond the employee's own org) is validated
        // UP FRONT, before anything is created — never silently dropped or partially applied
        // after the fact. Every submitted org must be in the SAME group tree as
        // `organizationID` (fetchEntireTreeIds — root + all descendants; a scope grant
        // spanning an unrelated tenant/group makes no sense and would be exactly the
        // cross-tenant leak this codebase's org-scope audit exists to prevent), and — for a
        // non-Admin caller — must also be within their own resolvable scope.
        if (Array.isArray(scopeOrganizationIDs) && scopeOrganizationIDs.length > 0) {
            const groupTreeIds = new Set(await fetchEntireTreeIds(organizationID))
            const outOfGroup = [...new Set(scopeOrganizationIDs.map(String))].filter(id => !groupTreeIds.has(id))
            if (outOfGroup.length > 0) {
                return res.status(400).json({ success: false, message: `Additional organization scope must be within the same group as the employee's organization. Not in that group: ${outOfGroup.join(", ")}` })
            }
            if (!req.AdminId) {
                const callerAllowed = new Set([...(await resolveScopedOrgIds(req))])
                const outOfCallerScope = [...new Set(scopeOrganizationIDs.map(String))].filter(id => !callerAllowed.has(id))
                if (outOfCallerScope.length > 0) {
                    return res.status(403).json({ success: false, message: `You are not authorized to grant scope over: ${outOfCallerScope.join(", ")}` })
                }
            }
        }

        // maxEmployees seat limit check
        const limitCheck = await checkEmployeeLimit(organizationID, 1)
        if (!limitCheck.allowed) {
            return res.status(400).json({
                success: false,
                code: 'SEAT_LIMIT_EXCEEDED',
                message: `Employee seat limit reached. Your plan allows ${limitCheck.limit} active employee(s). Currently ${limitCheck.current} active. Contact your DigitalBrandAI administrator to increase the limit.`,
                limit: limitCheck.limit,
                current: limitCheck.current,
                available: limitCheck.available
            })
        }

        // (Per-org active-email check removed — the global active check above already covers same-org actives.)

        const trimmedPassword = String(password).trim()
        if (trimmedPassword.length < 6) {
            return res.status(400).json({ success: false, message: "Password must be at least 6 characters long" })
        }

        const hashedPassword = await bcrypt.hash(trimmedPassword, 10)
        const verificationcode = GenerateVerificationToken(6)

        // Manual empCode is optional — leave blank to auto-generate from the org's format.
        // A hand-typed code must be pre-checked against the same scope the generator itself
        // uses (group-wide when enforceGroupUniqueEmpCodes is on, else just this org), since
        // the DB index is only {organizationID, empCode} and wouldn't catch a group-scoped
        // clash. Mirrors the bulk-import path's customEmpCode check.
        const customEmpCode = providedEmpCode && String(providedEmpCode).trim() ? String(providedEmpCode).trim() : null
        let empCode
        if (customEmpCode) {
            const groupUnique = await resolveInheritedOrgFlag(organizationID, 'enforceGroupUniqueEmpCodes', false)
            const codeScope = groupUnique ? await fetchEntireTreeIds(organizationID) : [organizationID]
            const taken = await Employee.findOne({ organizationID: { $in: codeScope }, empCode: customEmpCode }).select('_id').lean()
            if (taken) {
                return res.status(400).json({ success: false, message: `Employee code '${customEmpCode}' is already in use${groupUnique ? ' within this organization group' : ' in this organization'}` })
            }
            empCode = customEmpCode
        } else {
            empCode = await generateEmployeeCode(organizationID, { departmentId: departmentID, designationId: designationID })
        }

        let managerIDs = []
        if (req.body.reportingManagerIDs) {
            managerIDs = Array.isArray(req.body.reportingManagerIDs) ? req.body.reportingManagerIDs : [req.body.reportingManagerIDs]
        } else if (req.body.reportingManagerID) {
            managerIDs = [req.body.reportingManagerID]
        }

        // Filter out empty strings, null, "none"
        managerIDs = managerIDs.filter(id => id && id !== "none" && id !== "")

        // Cross-org policy validation (HR role gets tree-wide; others follow resolved flag)
        const effectiveRole = role || "Employee"
        const mgrCheck = await validateReportingManagers({
            managerIds: managerIDs,
            employeeOrgId: organizationID,
            employeeRole: effectiveRole,
        })
        if (!mgrCheck.valid) {
            return res.status(400).json({ success: false, message: mgrCheck.errors.join(" ") })
        }

        // Parent-HR sign-off gate: if org requires approval for cross-org assignments,
        // queue those managers as Pending CrossOrgApproval and exclude from initial write.
        let pendingCrossOrgApprovals = []
        let immediateManagerIDs = [...managerIDs]
        const createGateOn = mgrCheck.crossOrgAssignments.length > 0
            ? await requiresCrossOrgApproval(organizationID)
            : false
        if (createGateOn && mgrCheck.crossOrgAssignments.length > 0) {
            const crossOrgIds = mgrCheck.crossOrgAssignments.map(a => a.managerId)
            immediateManagerIDs = managerIDs.filter(id => !crossOrgIds.includes(id.toString()))
            pendingCrossOrgApprovals = mgrCheck.crossOrgAssignments
        }

        // Matrix managers (optional, dotted-line) — tree-wide, no org flag gate
        let matrixIDs = []
        if (req.body.matrixManagerIDs) {
            matrixIDs = Array.isArray(req.body.matrixManagerIDs) ? req.body.matrixManagerIDs : [req.body.matrixManagerIDs]
        }
        matrixIDs = matrixIDs.filter(id => id && id !== "none" && id !== "")
        if (matrixIDs.length) {
            const matrixCheck = await validateMatrixManagers({ managerIds: matrixIDs, employeeOrgId: organizationID })
            if (!matrixCheck.valid) {
                return res.status(400).json({ success: false, message: matrixCheck.errors.join(" ") })
            }
        }

        // Shared field map (single source of truth for fields + defaults) — same buildEmployeeDoc used by bulk + import.
        const employeeData = buildEmployeeDoc(
            {
                firstname,
                lastname,
                email: (email && String(email).trim() !== "") ? String(email).trim().toLowerCase() : undefined,
                contactnumber,
                organizationID: organization._id,
                joiningDate: (joiningDate && (typeof joiningDate === 'string' ? joiningDate.trim() !== "" : true)) ? new Date(joiningDate) : null,
                gender, maritalStatus,
                bankAccountNumber, bankName, panNumber, uanNumber, epfNumber, esiNumber,
                aadharNumber, biometricId,
                dateOfBirth: dateOfBirth || null,
                bloodGroup, nationality, fatherName, spouseName,
                emergencyContactName, emergencyContactPhone, emergencyContactRelation,
                currentAddress, permanentAddress,
                passportNumber, passportExpiry: passportExpiry || null, drivingLicenseNumber,
                highestQualification, university, yearOfPassing: yearOfPassing || null,
                previousEmployment, noticePeriodDays, probationPeriodDays,
                ifscCode, bankBranch,
                previousSpellEmployeeID: previousSpellEmployeeID || undefined,
                // Extended greytHR/Keka + policy fields (salutation, covid, dependents, pfOptOut, …)
                ...normalizeExtendedProfile(req.body),
            },
            { department: departmentID, designation: designationID, jobGrade: jobGradeID || null },
            {
                passwordHash: hashedPassword,
                role: effectiveRole,
                empCode,
                reportingManagerIDs: immediateManagerIDs,
                matrixManagerIDs: matrixIDs,
                verificationtoken: verificationcode,
                verificationtokenexpires: Date.now() + 5 * 60 * 1000,
                createdByType: "Admin",
                createdById: req.AdminId,
            }
        )

        const newEmployee = await Employee.create(employeeData)

        // Resolve leave plan via assignment rules. Silent no-op if org has no plans.
        try {
            const empForResolve = await Employee.findById(newEmployee._id)
                .populate("designation", "name")
                .populate("jobGrade", "name")
                .populate("department", "name")
            const resolvedPlan = await resolveLeavePlanForEmployee(empForResolve, organizationID)
            if (resolvedPlan) {
                newEmployee.leavePlanID = resolvedPlan._id
                await newEmployee.save()
            }
        } catch (planErr) {
            // Plan resolution must never block employee creation
            console.error("[LeavePlan] resolution failed for new employee", newEmployee._id, planErr.message)
        }

        // Rejoin: create the EmploymentSpell audit record (policy decision + frozen snapshot
        // of the prior spell), and optionally restore leave balances. Non-fatal — a failure
        // here must never undo the employee creation that already succeeded above, same
        // pattern as leave-plan resolution just above.
        if (priorSpellEmployee) {
            try {
                const priorSpellStartDate = priorSpellEmployee.joiningDate || null
                const priorSpellEndDate = exitDateOf(priorSpellEmployee)
                const priorTenureDays = computeTenureDays(priorSpellStartDate, priorSpellEndDate)

                const policy = {
                    restoreTenure: rejoinPolicy?.restoreTenure === true,
                    restoreBalances: rejoinPolicy?.restoreBalances === true,
                    resetEligibility: rejoinPolicy?.resetEligibility !== false, // default true
                }

                const balancesRestoredSnapshot = []
                if (policy.restoreBalances && Array.isArray(priorSpellEmployee.leaveBalance) && priorSpellEmployee.leaveBalance.length) {
                    // Resolve the NEW org's leave types once, matched BY NAME to the OLD
                    // balance entries — exact-org > ancestor > system-default, same 3-tier
                    // resolver the leave-type bulk imports already use (see
                    // [[feedback_org_hierarchy_leavetype_resolution]]) — a same-named type at
                    // a different org level is a DIFFERENT document, must resolve to the
                    // employee's own org first or the seeded balance silently targets the
                    // wrong row.
                    const newOrgAncestorIds = (await fetchAncestorOrganizationIds(organizationID)).map(id => id.toString())
                    const newOrgScopeIds = [organizationID.toString(), ...newOrgAncestorIds]
                    const newOrgLeaveTypes = await LeaveType.find({
                        $or: [{ organizationID: { $in: newOrgScopeIds } }, { isSystemDefault: true }],
                        isActive: true,
                        isCompOff: { $ne: true },
                    })
                    const resolveNewType = (name) => {
                        const lname = (name || "").trim().toLowerCase()
                        if (!lname) return null
                        const exact = newOrgLeaveTypes.find(lt => !lt.isSystemDefault && lt.organizationID?.toString() === organizationID.toString() && lt.name.trim().toLowerCase() === lname)
                        if (exact) return exact
                        const ancestor = newOrgLeaveTypes.find(lt => !lt.isSystemDefault && newOrgScopeIds.includes(lt.organizationID?.toString()) && lt.name.trim().toLowerCase() === lname)
                        if (ancestor) return ancestor
                        return newOrgLeaveTypes.find(lt => lt.isSystemDefault && lt.name.trim().toLowerCase() === lname) || null
                    }

                    // Old employee's own leave types, fetched separately (NOT via populate —
                    // see the comment on priorSpellEmployee's query above).
                    const oldTypeIds = [...new Set(priorSpellEmployee.leaveBalance.map(e => e.leaveType?.toString()).filter(Boolean))]
                    const oldLeaveTypesById = new Map(
                        (await LeaveType.find({ _id: { $in: oldTypeIds } })).map(lt => [lt._id.toString(), lt])
                    )

                    const restoredBalanceEntries = []
                    for (const entry of priorSpellEmployee.leaveBalance) {
                        const oldType = oldLeaveTypesById.get(entry.leaveType?.toString())
                        if (!oldType || oldType.isCompOff) continue
                        const newType = resolveNewType(oldType.name)
                        if (!newType) continue
                        // Reuses the SAME Model-2 formula every other balance surface in this
                        // codebase agrees on (utils/leaveBalanceCore.js) — deliberately NOT
                        // utils/leaveBalanceList.js's getEmployeeLeaveBalanceList, which
                        // early-returns empty for any non-Active employee (the old record is
                        // Inactive by definition here).
                        const { available } = await computeModel2Available(priorSpellEmployee, oldType, oldType._id, null)
                        if (available <= 0) continue
                        restoredBalanceEntries.push({ leaveType: newType._id, openingBalance: available, balance: available, taken: 0, encashedDays: 0 })
                        balancesRestoredSnapshot.push({ leaveTypeName: newType.name, days: available })
                    }
                    if (restoredBalanceEntries.length) {
                        newEmployee.leaveBalance = restoredBalanceEntries
                        await newEmployee.save()
                    }
                }

                await EmploymentSpell.create({
                    employeeID: newEmployee._id,
                    previousSpellEmployeeID,
                    organizationID,
                    priorSpellStartDate,
                    priorSpellEndDate,
                    priorTenureDays,
                    exitReason: priorSpellEmployee.exitReason || null,
                    rejoinDate: newEmployee.joiningDate || new Date(),
                    rejoinPolicy: policy,
                    balancesRestoredSnapshot,
                    notes: rejoinNotes || "",
                    createdBy: req.AdminId || req.HRid || null,
                    createdByType: req.AdminId ? "Admin" : (req.HRid ? "HumanResources" : null),
                })
            } catch (spellErr) {
                console.error("[EmploymentSpell] creation failed for rejoin", newEmployee._id, spellErr.message)
            }
        }

        logAction(req, "CREATE", "Employee", newEmployee._id, "Employee", null, newEmployee.toObject(), `New Employee Created by Admin: ${newEmployee.firstname} ${newEmployee.lastname}`);

        // Create CrossOrgApproval records for any cross-org managers that were gated
        if (pendingCrossOrgApprovals.length > 0) {
            const _createRequesterUser = req.AdminId
                ? await Admin.findById(req.AdminId).select('firstname lastname').lean()
                : (req.HRid ? await HumanResources.findById(req.HRid).select('firstname lastname').lean() : null);
            const _createRequesterName = _createRequesterUser
                ? `${_createRequesterUser.firstname || ''} ${_createRequesterUser.lastname || ''}`.trim() || req.Role
                : req.Role || "";
            for (const a of pendingCrossOrgApprovals) {
                await CrossOrgApproval.create({
                    employee: newEmployee._id,
                    employeeOrgID: organizationID,
                    manager: a.managerId,
                    managerOrgID: a.managerOrgId,
                    mode: "primary",
                    action: "add",
                    status: "Pending",
                    requestedBy: req.AdminId || req.HRid || req.EMid,
                    requestedByType: req.AdminId ? "Admin" : (req.HRid ? "HumanResources" : "Employee"),
                    requestedByName: _createRequesterName,
                    reason: req.body.reason || "",
                    priorManagerIDs: [],
                })
                logAction(req, "CROSS_ORG_MANAGER_ASSIGN", "Employee", newEmployee._id, "Employee", null,
                    { managerId: a.managerId, managerName: a.managerName, managerOrgId: a.managerOrgId, employeeOrgId: organizationID.toString(), role: effectiveRole, pendingApproval: true },
                    `Cross-org reporting manager queued for approval on create: ${a.managerName}`);
                notifyCrossOrgManagerAssigned({
                    orgID: organizationID,
                    orgName: organization.name || "",
                    employeeID: newEmployee._id,
                    employeeName: `${newEmployee.firstname || ''} ${newEmployee.lastname || ''}`.trim(),
                    managerID: a.managerId,
                    managerName: a.managerName,
                    pendingApproval: true,
                }).catch(() => {});
            }
        } else if (mgrCheck.crossOrgAssignments.length > 0) {
            // Gate not required — log direct cross-org assignments
            for (const a of mgrCheck.crossOrgAssignments) {
                logAction(req, "CROSS_ORG_MANAGER_ASSIGN", "Employee", newEmployee._id, "Employee", null,
                    { managerId: a.managerId, managerName: a.managerName, managerOrgId: a.managerOrgId, employeeOrgId: organizationID.toString(), role: effectiveRole },
                    `Cross-org reporting manager assigned on create: ${a.managerName}`);
                notifyCrossOrgManagerAssigned({
                    orgID: organizationID,
                    orgName: organization.name || "",
                    employeeID: newEmployee._id,
                    employeeName: `${newEmployee.firstname || ''} ${newEmployee.lastname || ''}`.trim(),
                    managerID: a.managerId,
                    managerName: a.managerName,
                }).catch(() => {});
            }
        }

        // Assign all applicable active policies to this new joiner (fire-and-forget)
        assignPoliciesForNewEmployee(newEmployee)

        // Auto-apply assignment rules for role/dept-based permissions (fire-and-forget)
        applyAssignmentRulesToUser(newEmployee._id.toString(), 'Employee').catch(err =>
            console.error('[AUTO-RULES] Failed on employee create', newEmployee._id, err.message)
        );

        // Assign permission roles if provided
        let permissionRolesAssigned = 0
        if (permissionRoleIds && Array.isArray(permissionRoleIds) && permissionRoleIds.length > 0) {
            try {
                const validRoles = await Role.find({ _id: { $in: permissionRoleIds }, isActive: true }).select('_id permissions')
                const validRoleIds = validRoles.map(r => r._id)
                if (validRoleIds.length > 0) {
                    // Collect and deduplicate all permissions from the assigned roles
                    const allPermissions = validRoles.flatMap(r => r.permissions || [])
                    const flattenedPermissions = [...new Set(allPermissions)]

                    // Additional org scope (beyond the employee's own org) — already validated
                    // up front (same-group + caller-scope check, right after guardOrgScope), so
                    // this just merges what was confirmed valid. No re-filtering here: silently
                    // dropping an invalid id at this stage is exactly what the up-front check
                    // exists to avoid.
                    const grantedScopeOrgIds = Array.isArray(scopeOrganizationIDs) && scopeOrganizationIDs.length > 0
                        ? [...new Set([organizationID.toString(), ...scopeOrganizationIDs.map(String)])]
                        : [organizationID.toString()]

                    await PermissionAssignment.findOneAndUpdate(
                        { user: newEmployee._id, userModel: 'Employee' },
                        {
                            $set: {
                                roles: validRoleIds,
                                flattenedPermissions,
                                scopeOrganizationIDs: grantedScopeOrgIds,
                                isActive: true,
                                lastUpdatedBy: req.AdminId || req.HRid,
                                lastUpdatedByModel: req.AdminId ? 'Admin' : 'HumanResources'
                            }
                        },
                        { upsert: true, new: true }
                    )
                    permissionRolesAssigned = validRoleIds.length
                }
            } catch (permErr) {
                console.error('[PERMISSION-ASSIGN] Failed to assign permission roles on employee create', newEmployee._id, permErr.message)
            }
        }

        organization.employees.push(newEmployee._id)
        await organization.save()

        if (departmentID) {
            const department = await Department.findOne({ _id: departmentID, organizationID: organizationID })
            if (department && !department.employees.includes(newEmployee._id)) {
                department.employees.push(newEmployee._id)
                await department.save()
            }
        }

        // ── Auto-issue the appointment letter, if this org has one bound (non-fatal) ──
        // `proposed_joining` is a REQUIRED prompt on the shipped appointment letter, so it
        // is supplied from the employee's own joining date. Without it the letter would be
        // refused at validation and the auto-issue would silently never work — the exact
        // failure this feature is meant to remove.
        try {
            const { runTrigger } = await import("../services/LetterTrigger.service.js");
            await runTrigger({
                event: "employee.hire",
                employeeID: newEmployee._id,
                organizationID: newEmployee.organizationID || organizationID,
                sourceID: newEmployee._id,
                promptValues: {
                    proposed_joining: newEmployee.joiningDate,
                    actual_joining_date: newEmployee.joiningDate,
                    effective_date: newEmployee.joiningDate,
                },
                actorId: req.AdminId || req.HRid,
                actorType: req.AdminId ? "Admin" : "HR",
                role: req.Role,
            });
        } catch (_) { /* non-fatal — a letter must never fail employee creation */ }

        const createResponse = { success: true, message: "Employee Created Successfully", data: newEmployee, permissionRolesAssigned }
        if (pendingCrossOrgApprovals.length > 0) {
            createResponse.pendingApprovalNote = `${pendingCrossOrgApprovals.length} cross-org reporting manager assignment(s) are pending parent-HR approval before they take effect.`
            createResponse.pendingApprovalCount = pendingCrossOrgApprovals.length
        }
        return res.status(201).json(createResponse)

    } catch (error) {
        // console.error(error)
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

export const HandleAllEmployeesIDS = async (req, res) => {
    try {
        // Own org + descendants UNIONED with any explicit multi-org grant
        // (PermissionAssignment.scopeOrganizationIDs) + those orgs' descendants — an HR
        // employed by one child company may be granted an arbitrary subset of siblings,
        // which a tree walk from req.ORGID alone can never express. Still fails closed:
        // a non-Admin with no org context resolves to [] → `$in: []` → matches nothing.
        const allowedOrgIDs = new Set(await resolveScopedOrgIds(req));

        // resolveScopedOrgIds only reads req.ORGID — the HOME org baked into the JWT at
        // login, which never changes for the life of a deputation. A deputed-out employee
        // (working at a host org, home org elsewhere) would therefore only ever see their
        // home-org colleagues here, never the host-org people they actually sit with day to
        // day (e.g. picking a colleague to swap a shift with). Resolve the CALLER's own live
        // assignment and fold their current workingOrgID in — same deputation-aware pattern
        // already used for the LISTED employees below (deputedInEmployeeIDs), just applied to
        // the caller instead. HR/Admin callers have no req.EMid, so this is a no-op for them.
        if (req.EMid) {
            const assignment = await resolveAssignment(req.EMid);
            if (assignment?.workingOrgID) allowedOrgIDs.add(String(assignment.workingOrgID));
        }

        // Default to Active for IDs fetch unless otherwise specified (usually used for picker lists)
        let query
        if (req.Role === "Admin") {
            query = { status: "Active" }
            if (req.query.organizationID) {
                const scopeDescendants = await fetchDescendantOrganizationIds(req.query.organizationID)
                query.organizationID = { $in: [req.query.organizationID, ...scopeDescendants] }
            }
        } else {
            // An explicit ?organizationID NARROWS within the caller's own scope. It can never
            // widen it: the requested org (and its descendants) is INTERSECTED with what the
            // caller may already see, so an org outside that scope resolves to [] and matches
            // nothing, exactly as before.
            //
            // IGNORING IT WAS A REAL BUG, not a simplification. The Admin branch above has
            // always honoured this parameter, so every picker built on this endpoint narrowed
            // correctly for a platform Admin and silently did not for an HR or a group Owner —
            // who are the people who actually run a multi-company group. Choosing one child
            // company on the Issue / Bulk Issue letter screens still listed its SIBLING's
            // employees, which is how a letter gets issued to the wrong company's person.
            let orgIDs = [...allowedOrgIDs]
            if (req.query.organizationID) {
                const requested = [
                    String(req.query.organizationID),
                    ...(await fetchDescendantOrganizationIds(req.query.organizationID)).map(String),
                ]
                orgIDs = requested.filter(id => allowedOrgIDs.has(id))
            }
            query = { organizationID: { $in: orgIDs }, status: "Active" }
        }

        // Phase 2 (§3, DEPUTATION.md): union in employees deputed INTO this org scope. Same
        // pattern as HandleAllEmployees/HandleGetAllEmployees — pickers built on this endpoint
        // (e.g. Notice's "Specific Employee(s)" audience, which advertises "cross-org allowed")
        // must be able to target a deputed-in employee too, not just this org's own headcount.
        if (query.organizationID) {
            const callerOrgSet = query.organizationID.$in || [query.organizationID];
            const candidateIDs = await deputedInEmployeeIDs(callerOrgSet);
            if (candidateIDs.length > 0) {
                query.$or = [
                    { organizationID: query.organizationID },
                    { _id: { $in: candidateIDs } },
                ];
                delete query.organizationID;
            }
        }

        // ?unlinkedOnly=true — exclude employees already linked to an HR login. Used by the
        // "Link Existing Employee" picker (AdminUpdateHRDialogBox): linking an already-linked
        // employee is rejected server-side anyway, so offering them just produces an avoidable
        // error toast. Opt-in so every other picker is unaffected.
        if (req.query.unlinkedOnly === "true") {
            const unlinkedOr = [{ linkedHRID: null }, { linkedHRID: { $exists: false } }]
            // The deputation union above may already occupy `query.$or` — a bare overwrite
            // here would silently drop it and hide every deputed-in employee. Combine via $and.
            if (query.$or) {
                query.$and = [...(query.$and || []), { $or: query.$or }, { $or: unlinkedOr }]
                delete query.$or
            } else {
                query.$or = unlinkedOr
            }
        }

        // This backs ~15 picker dialogs across the app, each of which opens it fresh and
        // expects the FULL matching roster back (client-side type-ahead search), so real
        // pagination isn't a fit here without reworking every one of those pickers into a
        // server-search combobox. A short-TTL cache keyed by the exact resolved `query`
        // (which already encodes the caller's own scope) means opening two pickers on the
        // same page, or reopening one, reuses one fetch instead of rebuilding the roster
        // from scratch each time. 60s: this list only changes when someone joins/exits.
        const idsCacheKey = `allEmployeesIDs:${JSON.stringify(query)}`;
        let employees = memoryCache.get(idsCacheKey);
        if (!employees) {
            employees = await Employee.find(query)
                .populate("department", "name parentDepartment")
                .populate("designation", "name parentDesignation")
                .populate("jobGrade", "name level code")
                .populate("organizationID", "name")
                // `email` is here because pickers built on this endpoint label and search by it —
                // the Reset Password picker in particular, where "which Ravi Kumar?" is only
                // answerable from the login e-mail. Without it the label fell back to empCode
                // alone and searching an e-mail matched nothing.
                .select("firstname lastname email department designation empCode organizationID status contactnumber")
                .sort({ createdAt: -1 })
            await fillDeputedHostFields(employees)
            memoryCache.set(idsCacheKey, employees, 1);
        }
        return res.status(200).json({ success: true, data: employees, type: "AllEmployeesIDS" })
    } catch (error) {
        return res.status(500).json({ success: false, error: error, message: "Internal Server Error" })
    }
}

// Workday-style Org Chart, node-centered: given an employeeID (or the caller's own
// record, or the top of their accessible tree when neither is available), returns that
// person plus one level up (primary manager) and one level down (direct reports), with
// their manager's other direct reports as "peers" for lateral navigation. One endpoint
// for every role — Admin/Owner/HR/Manager/Employee all call this same URL; the token
// decides what comes back, same scoping convention as HandleAllEmployeesIDS above.
export const HandleGetOrgChartNode = async (req, res) => {
    try {
        const isAdmin = req.Role === "Admin"
        const { employeeID, organizationID, department } = req.query

        if (employeeID && !mongoose.Types.ObjectId.isValid(employeeID)) {
            return res.status(400).json({ success: false, message: "Invalid employeeID" })
        }

        const allowedOrgIDs = new Set(await resolveScopedOrgIds(req))
        if (req.EMid) {
            const callerAssignment = await resolveAssignment(req.EMid)
            if (callerAssignment?.workingOrgID) allowedOrgIDs.add(String(callerAssignment.workingOrgID))
        }
        const inScope = (orgId) => isAdmin || allowedOrgIDs.has(orgId?.toString())

        // organizationID/department are picker filters, not a document lookup — an
        // out-of-scope pick is silently dropped (never widens access) rather than 403ing,
        // same "a filter must only narrow" convention as resolveListOrgIds.
        const scopedOrgFilter = organizationID && mongoose.Types.ObjectId.isValid(organizationID) && inScope(organizationID)
            ? organizationID
            : null
        const scopedDeptFilter = department && mongoose.Types.ObjectId.isValid(department) ? department : null

        const NODE_SELECT = "firstname lastname empCode profilePhoto status organizationID reportingManagerIDs department designation"
        const populateNode = (query) => query
            .populate("department", "name")
            .populate("designation", "name")
            .populate("organizationID", "name")

        let self = null
        let rootPeers = null // only set when we fell back to "top of the tree/scope" and found siblings
        // True only when `self` is the caller's OWN Employee record (the req.EMid branch below)
        // — never for an explicit employeeID lookup or a scope/tenant-wide "top of tree"
        // fallback pick. The frontend uses this (not "was an org/department filter picked?",
        // which can't tell "All Organizations" apart from "nothing picked yet") to decide
        // whether resolving `self` is worth deep-linking into the URL.
        let isOwnIdentity = false

        if (employeeID) {
            self = await populateNode(Employee.findById(employeeID).select(NODE_SELECT))
            if (!self) return res.status(404).json({ success: false, message: "Employee not found" })
            // Dual-visibility check (docs/DEPUTATION.md §3, "both orgs read"): a deputed-in
            // employee's home org (`organizationID`) can sit outside the caller's scope even
            // though they're actively working in — and reporting into a manager inside — an
            // org the caller CAN see. Checking only the static home-org field would 403 a
            // legitimately visible deputed-in employee.
            const selfAssignment = (await resolveAssignmentsBulk([self], new Date())).get(self._id.toString())
            const selfVisible = selfAssignment
                ? inScope(selfAssignment.legalOrgID) || inScope(selfAssignment.workingOrgID)
                : inScope(self.organizationID?._id || self.organizationID)
            if (!selfVisible) {
                return res.status(403).json({ success: false, message: "You are not authorized to view this employee's org chart." })
            }
        } else if (!scopedOrgFilter && !scopedDeptFilter && req.EMid) {
            // Default to the caller's own record — but only when they didn't explicitly pick
            // an org/department scope. An explicit filter pick always wins over "my own chart".
            self = await populateNode(Employee.findById(req.EMid).select(NODE_SELECT))
            if (self) isOwnIdentity = true
        }

        if (!self) {
            // No employeeID and no self identity (Admin/Owner, or an HR token with no linked
            // Employee record) — either because an explicit org/department was picked, or
            // because nothing was picked at all ("All Organizations"). Either way, start at
            // the top of whatever scope applies instead of showing a blank screen: an explicit
            // org always narrows to that subtree; with no pick at all, Admin (who already
            // bypasses org scoping everywhere else) sees the whole tenant, while a non-Admin
            // is still confined to their own accessible orgs — never wider than what
            // resolveScopedOrgIds already grants them.
            const rootQuery = { status: "Active" }
            if (scopedOrgFilter) {
                // A picked org can be a parent/group company with no employees of its own —
                // its headcount sits under its child orgs. Expand to the subtree, same as
                // every other org-filtered list in this codebase (e.g. HandleAllEmployeesIDS),
                // instead of an exact-match that silently returns nothing for a holding org.
                const scopeDescendants = (await fetchDescendantOrganizationIds(scopedOrgFilter)).map(String)
                rootQuery.organizationID = { $in: [scopedOrgFilter, ...scopeDescendants] }
            } else if (!isAdmin) {
                rootQuery.organizationID = { $in: [...allowedOrgIDs] }
            }
            if (scopedDeptFilter) rootQuery.department = scopedDeptFilter

            let roots = await populateNode(Employee.find({
                ...rootQuery,
                $or: [{ reportingManagerIDs: { $exists: false } }, { reportingManagerIDs: { $size: 0 } }],
            }).select(NODE_SELECT)).sort({ firstname: 1 }).limit(25)

            // A picked scope rarely contains a literal "no manager" employee (that person
            // usually sits above/outside it) — rather than come back empty, fall back to any
            // active employee in scope so there's always something to navigate from.
            if (!roots.length) {
                roots = await populateNode(Employee.find(rootQuery).select(NODE_SELECT)).sort({ firstname: 1 }).limit(25)
            }

            if (!roots.length) {
                return res.status(200).json({ success: true, data: { self: null, manager: null, peers: [], directReports: [] } })
            }
            self = roots[0]
            if (roots.length > 1) rootPeers = roots.slice(1)
        }

        const managerID = self.reportingManagerIDs?.[0] || null
        const [manager, peersRaw, directReportsRaw] = await Promise.all([
            managerID ? populateNode(Employee.findById(managerID).select(NODE_SELECT)) : null,
            managerID
                ? populateNode(Employee.find({ reportingManagerIDs: managerID, status: "Active", _id: { $ne: self._id } }).select(NODE_SELECT))
                : (rootPeers || []),
            populateNode(Employee.find({ reportingManagerIDs: self._id, status: "Active" }).select(NODE_SELECT)),
        ])

        // Manager/peers can sit outside the caller's accessible orgs (e.g. a cross-org
        // reporting line into a company the caller has no grant for) — drop rather than
        // leak, same fail-closed convention as every other guarded read in this codebase.
        // But that check must be dual-org aware (docs/DEPUTATION.md §3): a deputed-in direct
        // report's home org (`organizationID`) can be outside the caller's scope even though
        // they're actively working in — and reporting into a manager inside — an org the
        // caller CAN see. `resolveAssignmentsBulk` (one query for the whole page, §5.3) gives
        // each candidate's real legal AND working org; either one being in scope is enough.
        const scopeCandidates = [manager, ...peersRaw, ...directReportsRaw].filter(Boolean)
        const assignments = await resolveAssignmentsBulk(scopeCandidates, new Date())
        const nodeInScope = (emp) => {
            const a = assignments.get(emp._id.toString())
            if (!a) return inScope(emp.organizationID?._id || emp.organizationID)
            return inScope(a.legalOrgID) || inScope(a.workingOrgID)
        }
        const visibleManager = manager && nodeInScope(manager) ? manager : null
        const visiblePeers = peersRaw.filter(nodeInScope)
        const visibleDirectReports = directReportsRaw.filter(nodeInScope)

        // Same host-side department/designation fallback as the Employees List, Attendance
        // list and self-dashboard (HandleEmployeeByHR above): a deputed-in card's home-side
        // department/designation is often deliberately blank (their real job lives at the
        // host, not the home org), and the card must show the host-side one instead of "—".
        // Mutates in place, so this must run before `shapeNode` reads these fields below.
        await fillDeputedHostFields([self, ...scopeCandidates])

        // One aggregate for every returned card's own direct-report COUNT (the
        // expand-affordance badge) instead of a per-card count query.
        const countTargets = [
            self._id,
            ...(visibleManager ? [visibleManager._id] : []),
            ...visiblePeers.map(p => p._id),
            ...visibleDirectReports.map(d => d._id),
        ]
        const counts = await Employee.aggregate([
            { $match: { status: "Active", reportingManagerIDs: { $in: countTargets } } },
            { $unwind: "$reportingManagerIDs" },
            { $match: { reportingManagerIDs: { $in: countTargets } } },
            { $group: { _id: "$reportingManagerIDs", count: { $sum: 1 } } },
        ])
        const countMap = new Map(counts.map(c => [c._id.toString(), c.count]))

        const selfOrgID = (self.organizationID?._id || self.organizationID)?.toString()
        const shapeNode = (emp) => !emp ? null : {
            _id: emp._id,
            firstname: emp.firstname,
            lastname: emp.lastname,
            empCode: emp.empCode,
            profilePhoto: emp.profilePhoto,
            status: emp.status,
            organizationID: emp.organizationID,
            department: emp.department,
            designation: emp.designation,
            directReportsCount: countMap.get(emp._id.toString()) || 0,
            isCrossOrg: selfOrgID ? (emp.organizationID?._id || emp.organizationID)?.toString() !== selfOrgID : false,
        }

        return res.status(200).json({
            success: true,
            data: {
                self: shapeNode(self),
                manager: shapeNode(visibleManager),
                peers: visiblePeers.map(shapeNode),
                directReports: visibleDirectReports.map(shapeNode),
                isOwnIdentity,
            },
        })
    } catch (error) {
        return res.status(500).json({ success: false, error: error.message, message: "Internal Server Error" })
    }
}

export const HandleEmployeeByHR = async (req, res) => {
    try {
        const { employeeId } = req.params
        // Was `organizationID: req.ORGID` — exact-org only, so a parent-org HR could see an
        // employee in the LIST but got 404 opening their detail, and a granted sibling org was
        // unreachable entirely. Scope check moved below to the shared isOrgInScope guard.
        const employee = await Employee.findOne({ _id: employeeId })
            .select("firstname lastname email contactnumber department designation attendance notice salary leaverequest generaterequest empCode joiningDate gender maritalStatus employmentType bankAccountNumber bankName panNumber aadharNumber biometricId uanNumber epfNumber esiNumber role linkedHRID attendanceModeOverride punchModeOverride reportingManagerIDs weeklyOffs ot_enabled device leavePlanID confirmationDate organizationID costCenter " + SEPARATION_READ_FIELDS)
            .populate("reportingManagerIDs", "firstname lastname empCode")
            .populate("leavePlanID", "name isDefault isActive organizationID")
            .populate("linkedHRID", "email")

        if (!employee) {
            return res.status(404).json({ success: false, message: "employee not found" })
        }
        // organizationID added to the select above specifically so this guard can run —
        // without it the field is undefined and isOrgInScope would fail closed for everyone.
        if (!(await isOrgInScope(req, employee.organizationID))) {
            return res.status(404).json({ success: false, message: "employee not found" })
        }

        // PII_SECURITY_HARDENING_PLAN.md Workstream A Phase 2 — this is HR/Admin looking up
        // SOMEONE ELSE via :employeeId (the self-view twin, HandleEmployeeByEmployee below, uses
        // req.EMid and is never masked). ABAC (department/cost-center) layered on top of the
        // role-based masking — resolveMaskedFieldsForEmployee is a no-op beyond the base list
        // for any caller with no scopeDepartmentIDs/scopeCostCenters grant configured.
        const maskingContext = await resolveMaskingContext(req)
        const maskedFields = resolveMaskedFieldsForEmployee(maskingContext, employee)
        const data = maskResponseData(employee, maskedFields)

        return res.status(200).json({ success: true, data, type: "GetEmployee" })
    }
    catch (error) {
        return res.status(404).json({ success: false, error: error, message: "employee not found" })
    }
}

// PII_SECURITY_HARDENING_PLAN.md Workstream A Phase 2/3 — the reveal counterpart to masking.
// A masked response (maskResponseData, above) simply omits the field; this is the one explicit,
// re-authenticated action that gets the real value back, and the one call site where the
// Phase 3 "who viewed this" audit log actually belongs.
const REVEALABLE_PII_FIELDS = new Set(["panNumber", "aadharNumber", "bankAccountNumber", "ifscCode"])

export const HandleRevealPii = async (req, res) => {
    try {
        const { employeeId } = req.params
        const { field, password } = req.body

        if (!REVEALABLE_PII_FIELDS.has(field)) {
            return res.status(400).json({ success: false, message: "Invalid field" })
        }
        if (!password || typeof password !== "string") {
            return res.status(400).json({ success: false, message: "Password is required" })
        }
        // Self never needs this — a person already gets their own real values.
        if (req.EMid && employeeId === req.EMid) {
            return res.status(400).json({ success: false, message: "Not applicable to your own profile" })
        }

        const employee = await Employee.findById(employeeId)
            .select(`organizationID firstname lastname empCode ${field}`)
            .lean()
        if (!employee) {
            return res.status(404).json({ success: false, message: "employee not found" })
        }
        // Same fail-closed org-scope guard HandleEmployeeByHR uses above — 404 rather than 403
        // so the endpoint does not confirm the id exists to a caller outside its scope.
        if (!(await isOrgInScope(req, employee.organizationID))) {
            return res.status(404).json({ success: false, message: "employee not found" })
        }

        // Re-authenticate the CALLER (not the target) against whichever of Employee/HR/Admin
        // they're signed in as — identical bcrypt.compare shape to
        // GenerateRequest.controller.js's HandleRequestDeviceChange.
        const callerId = req.EMid || req.HRid || req.AdminId
        const CallerModel = req.EMid ? Employee : req.HRid ? HumanResources : Admin
        const caller = callerId ? await CallerModel.findById(callerId).select("password").lean() : null
        if (!caller || !caller.password) {
            return res.status(401).json({ success: false, message: "Unable to verify identity" })
        }
        const isMatch = await bcrypt.compare(password.trim(), caller.password)
        if (!isMatch) {
            return res.status(401).json({ success: false, message: "Incorrect password" })
        }

        const employeeName = `${employee.firstname || ""} ${employee.lastname || ""}`.trim() || employee.empCode || employeeId
        // { organizationID } passed via oldData/newData (not just relying on req.ORGID) because
        // Admin callers carry no req.ORGID at all (feedback_admin_no_orgid) — logAction silently
        // drops non-Authentication entries with no resolvable organizationID, which would make
        // this exact audit log vanish for the Admin-tier caller. Same pattern Admin.controller.js
        // already uses for its own Admin-initiated logAction calls (e.g. HandleResetEmployeePassword).
        logAction(req, "READ", "Employee", employeeId, "Employee",
            { organizationID: employee.organizationID }, { organizationID: employee.organizationID },
            `Viewed ${field} for ${employeeName}`)

        return res.status(200).json({ success: true, field, value: employee[field] || "" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

export const HandleEmployeeByEmployee = async (req, res) => {
    try {
        // Mock data for Admin or HR previewing the Employee dashboard
        if (!req.EMid && (req.Role === "Admin" || (req.Role && req.Role.startsWith("HR-")))) {
            const previewMock = {
                _id: req.userId || req.AdminId || req.HRid || Math.random().toString(),
                firstname: req.Role === "Admin" ? "System" : "HR",
                lastname: req.Role === "Admin" ? "Administrator" : "Representative",
                empCode: req.Role === "Admin" ? "ADMIN-001" : "HR-001",
                email: "preview@digitalbrandai.com",
                contactnumber: "0000000000",
                role: "Employee",     // Must be "Employee" for the dashboard to render correctly
                department: { _id: "000000000000000000000001", name: "Administration", description: "Admin Preview Department" },
                designation: { _id: "000000000000000000000002", name: req.Role === "Admin" ? "Super Admin" : "HR Manager" },
                organizationID: { _id: "000000000000000000000003", name: "System Administrator", orgType: { slug: "headoffice" } },
                attendance: null,
                notice: [],
                leaverequest: [],
                generaterequest: [],
                leaveBalance: []
            }
            return res.status(200).json({ success: true, message: "Preview Data", data: previewMock })
        }

        let employee = await Employee.findOne({ _id: req.EMid })
            .select("firstname lastname email contactnumber profilePhoto department designation attendance notice salary leaverequest generaterequest empCode joiningDate gender maritalStatus employmentType bankAccountNumber bankName ifscCode bankBranch panNumber aadharNumber biometricId uanNumber epfNumber esiNumber pfOptOut role attendanceModeOverride punchModeOverride shiftAssignmentType defaultWorkingHours reportingManagerIDs weeklyOffs ot_enabled device liveTrackingEnabled status dateOfBirth bloodGroup nationality fatherName spouseName personalEmail emergencyContactName emergencyContactPhone emergencyContactRelation currentAddress permanentAddress passportNumber passportExpiry drivingLicenseNumber highestQualification university yearOfPassing previousEmployment " + SEPARATION_SELF_READ_FIELDS)
            .populate("reportingManagerIDs", "firstname lastname empCode")
            .populate("department", "name description parentDepartment")
            .populate({
                path: "organizationID",
                select: "name description Address gstNo OrganizationURL OrganizationMail orgType",
                populate: {
                    path: "orgType",
                    select: "name slug"
                }
            })
            .populate("designation", "name description parentDesignation")
            .populate("jobGrade", "name level code description")
            .populate("attendance", "status attendancelog updatedAt createdAt")
            .populate("generaterequest", "requesttitle requestconent status createdAt remark")
            .populate({
                path: "notice",
                select: "title audience content createdAt",
                populate: {
                    path: "department",
                    select: "name description"
                }
            })
            .populate({
                path: "leaverequest",
                select: "title reason startdate enddate status createdAt remark",
                options: { sort: { createdAt: -1 } }
            })

        if (!employee) {
            return res.status(404).json({ success: false, message: "employee not found" })
        }

        // Same host-side department/designation fallback as the Employees List and
        // Attendance list — this is a deputed employee's own self-service dashboard, so a
        // blank home-side department/designation must not show as blank here either.
        await fillDeputedHostFields([employee])

        // Deputation summary for the self-dashboard — the same `deputationBadge` the
        // Employees List already shows ('out' here, since she's viewing her own home-org
        // record), plus a lightweight `currentDeputation` block (host org, dates) so the
        // dashboard can say where she's actually working. Resolved via
        // resolveAssignmentsBulk, never a direct Deputation query (§15.3 — one choke point).
        const homeOrgID = employee.organizationID?._id || employee.organizationID
        if (homeOrgID) await annotateDeputationBadges([employee], [homeOrgID])
        const assignmentMap = await resolveAssignmentsBulk([employee], new Date())
        const assignment = assignmentMap.get(employee._id.toString())
        if (assignment?.isDeputed && assignment.deputation) {
            const dep = assignment.deputation
            const hostOrg = await Organization.findById(dep.hostOrganizationID).select("name").lean()
            employee.currentDeputation = {
                deputationID: dep._id,
                hostOrganizationID: dep.hostOrganizationID,
                hostOrganizationName: hostOrg?.name || null,
                startDate: dep.startDate,
                endDate: dep.endDate,
                status: dep.status,
            }
        }

        // Resolved attendance policy. The client must NOT re-derive this from the populated
        // `department` above — that projection deliberately omits attendanceMode/punchMode,
        // which is exactly why the dashboard's old client-side guess silently defaulted
        // everyone to "Office". Both axes are independent; see utils/attendancePolicy.js.
        const { attendanceMode, punchMode } = await resolveAttendancePolicy(employee)
        const attendancePolicyFields = {
            attendanceMode,
            punchMode,
            canPunchFromApp: isAppPunchAllowed(punchMode)
        }

        // Also include department-specific notices (sub-dept employees also see parent-dept notices)
        const deptId = employee.department?._id || employee.department
        if (deptId) {
            const parentDeptId = employee.department?.parentDepartment || null
            const deptIds = parentDeptId ? [deptId, parentDeptId] : [deptId]
            const deptNotices = await Notice.find({ department: { $in: deptIds }, organizationID: req.ORGID })
                .select("title audience content createdAt")
                .populate("department", "name description")
                .sort({ createdAt: -1 })
                .limit(10)
                .lean()
            const empObj = { ...employee.toObject(), ...attendancePolicyFields }
            empObj.empCode = employee.empCode
            empObj.notice = Array.isArray(empObj.notice) ? [...empObj.notice, ...deptNotices] : deptNotices
            return res.status(200).json({ success: true, message: "Employee Data Fetched Successfully", data: empObj })
        }

        return res.status(200).json({
            success: true,
            message: "Employee Data Fetched Successfully",
            data: { ...employee.toObject(), ...attendancePolicyFields }
        })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error })
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// PROFILE PHOTO UPLOAD — POST /api/v1/employee/photo  (multipart, field "file")
// Binary upload straight to blob (utils/fileStore.saveFile, category "profile-photos")
// — NO base64. Same efficient path documents use, just image-scoped.
//
// Unlike other profile fields (which route through createProfileUpdateRequest for
// HR approval), a photo is low-risk and writes directly. Target resolution:
//   • Employee (req.EMid), no employeeId in body → always their OWN record.
//   • Employee (req.EMid) with role Manager, employeeId = a direct report → that report
//     (a plain Employee supplying someone else's id is rejected — see primarySet check).
//   • HR (req.ORGID)      → any employee in their org tree (body employeeId).
//   • Admin               → any employee (body employeeId).
// ─────────────────────────────────────────────────────────────────────────────
export const HandleUpdateEmployeePhoto = async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: "No image uploaded (field 'file')" })
        }

        // Resolve + authorize the target employee.
        let targetId
        if (req.EMid) {
            targetId = req.body.employeeId || req.EMid // default to self when no id supplied
            if (targetId !== req.EMid.toString()) {
                // Acting on someone else — only a Manager acting on their own PRIMARY
                // subordinate is allowed (matches the rule EmployeeShift assignment uses;
                // matrix/dotted-line reports are read-only). Anyone else is rejected outright
                // rather than silently falling back to self.
                if (req.Role !== "Manager") {
                    return res.status(403).json({ success: false, message: "Not authorized for this employee" })
                }
                const { primarySet } = await resolveManagedEmployeeIDs(req.EMid)
                if (!primarySet.has(targetId.toString())) {
                    return res.status(403).json({ success: false, message: "You can only update the photo of your direct reports." })
                }
            }
        } else {
            targetId = req.body.employeeId
            if (!targetId) return res.status(400).json({ success: false, message: "employeeId is required" })
            const target = await Employee.findById(targetId).select("organizationID").lean()
            if (!target) return res.status(404).json({ success: false, message: "Employee not found" })
            // HR is scoped to their org tree PLUS any explicit multi-org grant; Admin
            // (no req.ORGID) may act on anyone. isOrgInScope is the shared choke point —
            // a hand-rolled tree walk here would ignore scopeOrganizationIDs.
            if (!(await isOrgInScope(req, target.organizationID?._id ?? target.organizationID))) {
                return res.status(403).json({ success: false, message: "Not authorized for this employee" })
            }
        }

        const { ref } = await saveFile({
            buffer: req.file.buffer,
            category: "profile-photos",
            subpath: String(targetId),
            originalname: req.file.originalname,
            contentType: req.file.mimetype,
        })

        const employee = await Employee.findByIdAndUpdate(targetId, { $set: { profilePhoto: ref } }, { new: true })
            .select("firstname lastname empCode profilePhoto")

        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" })
        }

        logAction(req, "UPDATE", "Employee", employee._id, "Employee", null, null,
            req.EMid && targetId === req.EMid.toString() ? "Employee updated own profile photo" : "Profile photo updated")

        return res.status(200).json({ success: true, message: "Profile photo updated", data: employee })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// Also backs PATCH /admin/employee/update (Admin.route.js, VerifyAdminToken-only) — that
// route used to call its own near-duplicate copy in Admin.controller.js. Per
// Docs/API_DEDUPLICATION_PLAN.md §3c this handler was already made a strict superset of that
// copy in an earlier session (organizationID mutability gated to req.AdminId, active-duplicate
// checks, cross-org approval gating, manager-orphan cleanup — all ported in); the only thing
// left undone was actually retiring the duplicate BODY, done 2026-09-19 (Phase 6) once a fresh
// read confirmed every remaining difference (IMMUTABLE_FIELDS coverage, flat-body-shape
// support via the `rawUpdate` fallback below) was already reconciled.
export const HandleEmployeeUpdate = async (req, res) => {
    try {
        // Support both payload shapes:
        //  1. Original: { employeeId, updatedEmployee: { ... } }
        //  2. Flat:     { employeeID, weeklyOffs, ... }  (used by Weekly Offs dialog)
        const employeeId = req.body.employeeId || req.body.employeeID
        const permissionRoleIds = Array.isArray(req.body.permissionRoleIds) ? req.body.permissionRoleIds : undefined
        const rawUpdate = req.body.updatedEmployee || (() => {
            const { employeeId: _a, employeeID: _b, permissionRoleIds: _c, ...rest } = req.body
            return rest
        })()

        // Strip fields that must never be changed via this endpoint
        const IMMUTABLE_FIELDS = [
            'password', '_id',
            'isverified', 'verificationtoken', 'verificationtokenexpires',
            'resetpasswordtoken', 'resetpasswordexpires',
            'resetPasswordOTP', 'resetPasswordOTPExpires',
            // System-set cross-reference to a linked HR login (Admin create-flow / the Phase 2
            // link action) — never settable through this generic edit endpoint.
            'linkedHRID',
            // Rejoin linkage — set once at create time (HandleCreateEmployeeForAdmin validates
            // it points to a real Inactive record before writing it). This generic edit endpoint
            // has no equivalent validation, so leaving it mutable here would let an arbitrary
            // ObjectId — active employee or nonexistent — overwrite a validated link.
            'previousSpellEmployeeID',
            // PII_SECURITY_HARDENING_PLAN.md Workstream A — server-computed ciphertext mirrors.
            // Only buildPiiEncMirror(), derived from the plaintext field in the SAME payload,
            // may set these; a client-supplied value here would be unvalidated garbage (or
            // worse, a value crafted to decrypt to something the plaintext field disagrees with).
            'panNumberEnc', 'aadharNumberEnc', 'bankAccountNumberEnc', 'ifscCodeEnc',
        ]
        // organizationID is immutable for HR/Employee callers (moving an employee is its own
        // dedicated Transfer flow with its own approvals) but stays writable for Admin, matching
        // this endpoint's twin (Admin.controller.js HandleUpdateEmployee) — see API_DEDUPLICATION_PLAN.md §3c.
        if (!req.AdminId) IMMUTABLE_FIELDS.push('organizationID')
        const updatedEmployee = Object.fromEntries(
            Object.entries(rawUpdate).filter(([key]) => !IMMUTABLE_FIELDS.includes(key))
        )

        // Uniquely-indexed fields: convert empty string → undefined so the sparse/partial
        // unique index skips the document (sparse only ignores null/undefined, NOT "")
        const UNIQUE_INDEXED_FIELDS = ['email', 'contactnumber']
        UNIQUE_INDEXED_FIELDS.forEach(field => {
            if (field in updatedEmployee && (updatedEmployee[field] === '' || updatedEmployee[field] === null)) {
                updatedEmployee[field] = undefined
            }
        })

        // biometricId's partial-unique index matches ANY string (incl. ""), so a blank value
        // would collide across employees — normalize blank → null (which the index skips).
        if ('biometricId' in updatedEmployee) {
            const v = updatedEmployee.biometricId
            updatedEmployee.biometricId = (v === '' || v === null || v === undefined) ? null : String(v).trim()
        }

        const checkeemployee = await Employee.findById(employeeId)

        if (!checkeemployee) {
            return res.status(404).json({ success: false, message: "employee not found" })
        }
        if (!(await isOrgInScope(req, checkeemployee.organizationID))) {
            return res.status(403).json({ success: false, message: "You are not authorized to edit an employee outside your organization." })
        }

        if (updatedEmployee.aadharNumber) {
            const existingAadharUser = await findActiveAadharDuplicate(employeeId, updatedEmployee.aadharNumber)

            if (existingAadharUser) {
                return res.status(400).json({
                    success: false,
                    message: `Employee with this Aadhar Number is already active in organization: ${existingAadharUser.organizationID?.name || 'Unknown'}.`
                });
            }
        }

        // Active-duplicate checks on email/contactnumber — ported from this endpoint's twin,
        // Admin.controller.js's HandleUpdateEmployee, which had these but this endpoint didn't
        // (only aadharNumber). See API_DEDUPLICATION_PLAN.md §3c.
        if (updatedEmployee.email) {
            const activeByEmail = await Employee.findOne({
                _id: { $ne: employeeId },
                email: updatedEmployee.email.toLowerCase(),
                status: "Active"
            }).populate("organizationID", "name");
            if (activeByEmail) {
                return res.status(400).json({
                    success: false,
                    message: `Employee with this email is already active in organization: ${activeByEmail.organizationID?.name || 'Unknown'}.`
                });
            }
        }
        if (updatedEmployee.contactnumber) {
            const activeByContact = await Employee.findOne({
                _id: { $ne: employeeId },
                contactnumber: updatedEmployee.contactnumber,
                status: "Active"
            }).populate("organizationID", "name");
            if (activeByContact) {
                return res.status(400).json({
                    success: false,
                    message: `Employee with this contact number is already active in organization: ${activeByContact.organizationID?.name || 'Unknown'}.`
                });
            }
        }

        // Handle joiningDate conversion if provided (optional field)
        const updateData = { ...updatedEmployee }
        if (typeof updateData.ot_enabled !== 'undefined') {
            updateData.ot_enabled = !!updateData.ot_enabled;
        }

        // effectiveOrg/effectiveRole: organizationID is only ever in updateData for an Admin
        // caller (IMMUTABLE_FIELDS above strips it for everyone else), so for HR/Employee
        // callers this is always just the employee's current org/role, same as before this
        // endpoint could change org at all. Mirrors Admin.controller.js's HandleUpdateEmployee.
        const effectiveRole = updateData.role || checkeemployee.role
        const effectiveOrg = updateData.organizationID || checkeemployee.organizationID

        // Profile photo: client may send an inline base64 data-URI — convert to a
        // blob ref (category "profile-photos") before persisting, same pattern as
        // selfies/org logos. Already-a-ref / http(s) / empty values pass through.
        if (typeof updateData.profilePhoto !== 'undefined') {
            updateData.profilePhoto = await storeImageIfInline(updateData.profilePhoto, { category: 'profile-photos', subpath: employeeId })
        }

        // ObjectId-ref fields: coerce empty string / "none" → null to avoid Mongoose
        // CastError when the frontend clears a dropdown. Empty/null/undefined all map to null.
        const OBJECTID_REF_FIELDS = ['jobGrade', 'department', 'designation', 'currentShiftID', 'salaryOrganizationID']
        OBJECTID_REF_FIELDS.forEach(field => {
            if (field in updateData) {
                const v = updateData[field]
                if (v === '' || v === 'none' || v === null || v === undefined) {
                    updateData[field] = null
                }
            }
        })
        if (updateData.joiningDate && (typeof updateData.joiningDate === 'string' ? updateData.joiningDate.trim() !== "" : true)) {
            updateData.joiningDate = new Date(updateData.joiningDate)
        } else if (updateData.joiningDate === "" || updateData.joiningDate === null || updateData.joiningDate === undefined) {
            updateData.joiningDate = null
        }

        // Handle resignationDate conversion
        if (updateData.resignationDate && (typeof updateData.resignationDate === 'string' ? updateData.resignationDate.trim() !== "" : true)) {
            updateData.resignationDate = new Date(updateData.resignationDate)
        } else if (updateData.resignationDate === "" || updateData.resignationDate === null) {
            updateData.resignationDate = null
        }

        // Handle dateOfBirth conversion
        if (updateData.dateOfBirth && (typeof updateData.dateOfBirth === 'string' ? updateData.dateOfBirth.trim() !== "" : true)) {
            updateData.dateOfBirth = new Date(updateData.dateOfBirth)
        } else if (updateData.dateOfBirth === "" || updateData.dateOfBirth === null) {
            updateData.dateOfBirth = null
        }

        // Handle passportExpiry conversion
        if (updateData.passportExpiry && (typeof updateData.passportExpiry === 'string' ? updateData.passportExpiry.trim() !== "" : true)) {
            updateData.passportExpiry = new Date(updateData.passportExpiry)
        } else if (updateData.passportExpiry === "" || updateData.passportExpiry === null) {
            updateData.passportExpiry = null
        }

        // Handle marriageDate conversion (greytHR/Keka extended field)
        if (updateData.marriageDate && (typeof updateData.marriageDate === 'string' ? updateData.marriageDate.trim() !== "" : true)) {
            updateData.marriageDate = new Date(updateData.marriageDate)
        } else if (updateData.marriageDate === "" || updateData.marriageDate === null) {
            updateData.marriageDate = null
        }

        // Handle reporting manager update - convert to IDs array if needed
        if (updateData.reportingManagerID !== undefined) {
            const managerID = updateData.reportingManagerID;
            updateData.reportingManagerIDs = (managerID === "" || managerID === "none" || managerID === null) ? [] : [managerID];
            delete updateData.reportingManagerID;
        }

        if (updateData.reportingManagerIDs !== undefined && !Array.isArray(updateData.reportingManagerIDs)) {
            const managerID = updateData.reportingManagerIDs;
            updateData.reportingManagerIDs = (managerID === "" || managerID === "none" || managerID === null) ? [] : [managerID];
        }

        // Matrix managers normalisation
        if (updateData.matrixManagerIDs !== undefined && !Array.isArray(updateData.matrixManagerIDs)) {
            const mid = updateData.matrixManagerIDs
            updateData.matrixManagerIDs = (mid === "" || mid === "none" || mid === null) ? [] : [mid]
        }

        // Department/Designation must belong to the effective org's own tree (self +
        // ancestors — Group Org Shared Masters may legitimately live on a parent). Uses
        // effectiveOrg (not checkeemployee.organizationID) so an Admin changing org in this
        // same request is validated against the NEW org, not the old one. Mirrors the cross-org
        // guard already applied to reportingManagerIDs/matrixManagerIDs just below — those
        // two were checked, these two were not, which is exactly what would let a value
        // silently sourced from a stale/mismatched origin (e.g. a deputation host-org
        // display fallback baked into the same row object the Edit Employee form seeds
        // itself from) get written straight through with no validation at all. Twin of the
        // identical guard in Admin.controller.js's HandleUpdateEmployee — keep both in sync.
        if (updateData.department || updateData.designation) {
            const orgTreeIds = new Set([
                String(effectiveOrg),
                ...(await fetchAncestorOrganizationIds(effectiveOrg)).map(String),
            ])
            if (updateData.department) {
                const dept = await Department.findById(updateData.department).select('organizationID')
                if (!dept || !orgTreeIds.has(String(dept.organizationID))) {
                    return res.status(400).json({ success: false, message: "Selected Department does not belong to this employee's organization." })
                }
            }
            if (updateData.designation) {
                const desig = await Designation.findById(updateData.designation).select('organizationID')
                if (!desig || !orgTreeIds.has(String(desig.organizationID))) {
                    return res.status(400).json({ success: false, message: "Selected Designation does not belong to this employee's organization." })
                }
            }
        }

        // Cross-org policy validation — prevents tampering via direct API calls. `mgrCheck` is
        // kept in outer scope (not just inside the `if`) because the cross-org-assignment log/
        // notification block after the DB write below needs to see it either way.
        let mgrCheck = { valid: true, errors: [], managers: [], crossOrgAssignments: [] }
        if (updateData.reportingManagerIDs !== undefined) {
            mgrCheck = await validateReportingManagers({
                managerIds: updateData.reportingManagerIDs,
                employeeOrgId: effectiveOrg,
                employeeRole: effectiveRole,
                selfEmployeeId: employeeId,
            })
            if (!mgrCheck.valid) {
                return res.status(400).json({ success: false, message: mgrCheck.errors.join(" ") })
            }

            // Parent-HR sign-off gate: if org requires approval for cross-org assignments AND
            // the update introduces NEW cross-org managers, queue them and strip from write.
            // Ported from Admin.controller.js's HandleUpdateEmployee — see API_DEDUPLICATION_PLAN.md §3c.
            const gateOn = await requiresCrossOrgApproval(effectiveOrg)
            if (gateOn && mgrCheck.crossOrgAssignments.length > 0) {
                const priorIds = (checkeemployee.reportingManagerIDs || []).map(String)
                const newCrossOrgIds = mgrCheck.crossOrgAssignments
                    .map(a => a.managerId)
                    .filter(id => !priorIds.includes(id))
                const _requesterUser = req.AdminId
                    ? await Admin.findById(req.AdminId).select('firstname lastname').lean()
                    : (req.HRid ? await HumanResources.findById(req.HRid).select('firstname lastname').lean() : null);
                const _requesterName = _requesterUser
                    ? `${_requesterUser.firstname || ''} ${_requesterUser.lastname || ''}`.trim() || req.Role
                    : req.Role || "";
                // Queue each NEW cross-org assignment for parent-HR review
                for (const a of mgrCheck.crossOrgAssignments) {
                    if (!newCrossOrgIds.includes(a.managerId)) continue
                    await CrossOrgApproval.create({
                        employee: employeeId,
                        employeeOrgID: effectiveOrg,
                        manager: a.managerId,
                        managerOrgID: a.managerOrgId,
                        mode: "primary",
                        action: "add",
                        status: "Pending",
                        requestedBy: req.AdminId || req.HRid || req.EMid,
                        requestedByType: req.AdminId ? "Admin" : (req.HRid ? "HumanResources" : "Employee"),
                        requestedByName: _requesterName,
                        reason: updateData.reason || "",
                        priorManagerIDs: priorIds,
                    })
                }
                // Strip new cross-org managers from the write — they'll be added on approval
                if (newCrossOrgIds.length) {
                    updateData.reportingManagerIDs = updateData.reportingManagerIDs.filter(id => !newCrossOrgIds.includes(id.toString()))
                }
            }
        }
        if (updateData.matrixManagerIDs !== undefined) {
            const matrixCheck = await validateMatrixManagers({
                managerIds: updateData.matrixManagerIDs,
                employeeOrgId: effectiveOrg,
                selfEmployeeId: employeeId,
            })
            if (!matrixCheck.valid) {
                return res.status(400).json({ success: false, message: matrixCheck.errors.join(" ") })
            }
        }

        // If role or org changed but existing managers were not provided, re-validate saved ones —
        // prevents orphaned cross-org assignments after a policy-relevant change. Only reachable
        // for an Admin caller today (organizationID stays immutable for everyone else), but role
        // changes are possible for any caller. Ported from Admin.controller.js's HandleUpdateEmployee.
        if ((updateData.role && updateData.role !== checkeemployee.role) || (updateData.organizationID && updateData.organizationID !== checkeemployee.organizationID?.toString())) {
            if (updateData.reportingManagerIDs === undefined && checkeemployee.reportingManagerIDs?.length) {
                const recheck = await validateReportingManagers({
                    managerIds: checkeemployee.reportingManagerIDs.map(String),
                    employeeOrgId: effectiveOrg,
                    employeeRole: effectiveRole,
                    selfEmployeeId: employeeId,
                })
                if (!recheck.valid) {
                    return res.status(400).json({
                        success: false,
                        message: `Role/org change would orphan existing reporting managers: ${recheck.errors.join(" ")} Please clear or reassign them explicitly.`
                    })
                }
            }
        }

        // ── Attendance / payroll applicability guards ─────────────────────────
        // Keep the reason tied to the state it explains, server-side too — the UI
        // clears it, but a direct API call could leave a stale reason behind.
        if (updateData.attendanceTracking !== undefined && updateData.attendanceTracking !== 'Exempt') {
            updateData.attendanceExemptionReason = ""
        }

        // Punch-channel override. "" / "Inherit" from a client both mean "no override" —
        // normalise to null, because the schema enum accepts null but not "". Validated
        // explicitly since the update below skips schema validators, and a junk value
        // here would silently break the punch-channel cascade.
        if (updateData.punchModeOverride !== undefined) {
            const v = updateData.punchModeOverride
            if (v === "" || v === null || v === PUNCH_MODE_INHERIT) {
                updateData.punchModeOverride = null
            } else if (!PUNCH_MODES.includes(v)) {
                return res.status(400).json({
                    success: false,
                    message: `Invalid punchModeOverride. Allowed: ${PUNCH_MODES.join(', ')} (or empty to inherit).`
                })
            }
        }

        // Effective-dated exemption history (mirrors WorkingHours.weeklyOffVersions).
        // The flat field always holds the CURRENT value so every existing reader keeps
        // working; a dated change additionally appends a version, which is what lets a
        // mid-month promotion apply from its date instead of rewriting days already
        // worked under the old rule. No date supplied = "from now", which for payroll
        // purposes means the start of the current month.
        let trackingVersionToAppend = null
        if (updateData.attendanceTracking !== undefined
            && updateData.attendanceTracking !== checkeemployee.attendanceTracking) {
            const raw = req.body.attendanceTrackingEffectiveFrom || rawUpdate.attendanceTrackingEffectiveFrom
            const eff = raw ? new Date(raw) : new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1))
            if (isNaN(eff.getTime())) {
                return res.status(400).json({ success: false, message: "Invalid 'effective from' date for the attendance tracking change." })
            }
            trackingVersionToAppend = {
                effectiveFrom: new Date(Date.UTC(eff.getUTCFullYear(), eff.getUTCMonth(), eff.getUTCDate())),
                attendanceTracking: updateData.attendanceTracking,
                reason: updateData.attendanceExemptionReason || "",
                changedBy: req.HRID || req.AdminId || req.EMid || null,
                changedAt: new Date(),
            }
        }
        // Never a settable field — it is derived from the change above.
        delete updateData.attendanceTrackingEffectiveFrom
        delete updateData.attendanceTrackingVersions

        // Effective-dated weekly-off history (mirrors the attendanceTracking pattern
        // directly above, and WorkingHours.weeklyOffVersions on the org side). Optional
        // `weeklyOffsEffectiveFrom` — no date supplied = immediate change, as before.
        delete updateData.weeklyOffVersions // never a settable field directly — derived only
        let weeklyOffVersionsToSet = null
        if (updateData.weeklyOffs !== undefined) {
            const woError = validateWeeklyOffRules(updateData.weeklyOffs)
            if (woError) {
                return res.status(400).json({ success: false, message: woError })
            }
            const rawWOEff = req.body.weeklyOffsEffectiveFrom || rawUpdate.weeklyOffsEffectiveFrom
            const woResult = buildWeeklyOffVersionUpdate(checkeemployee, updateData.weeklyOffs, rawWOEff, {
                changedBy: req.HRID || req.AdminId || req.EMid || null,
            })
            if (!woResult.ok) {
                return res.status(400).json({ success: false, message: woResult.error })
            }
            if (woResult.weeklyOffs) updateData.weeklyOffs = woResult.weeklyOffs
            else delete updateData.weeklyOffs // future-dated: leave the flat field untouched
            if (woResult.weeklyOffVersions) weeklyOffVersionsToSet = woResult.weeklyOffVersions
        }
        delete updateData.weeklyOffsEffectiveFrom

        // Turning payroll off does NOT delete records already generated. An unlocked
        // calculation for a month still in progress would simply stop being
        // regenerated while remaining payable — a silent leftover nobody sees.
        // Block it and let HR delete the record first, which is the auditable order.
        if (updateData.payrollApplicable === false && checkeemployee.payrollApplicable !== false) {
            const now = new Date()
            const existing = await SalaryCalculation.findOne({
                employee: employeeId,
                year: now.getFullYear(),
                month: now.getMonth() + 1,
                isLocked: { $ne: true },
            }).select('_id month year')
            if (existing) {
                return res.status(400).json({
                    success: false,
                    message: `${checkeemployee.firstname} already has an unlocked salary calculation for ${existing.month}/${existing.year}. Delete that record first, then mark them as not applicable for payroll — otherwise it stays payable but stops being recalculated.`
                })
            }
        }

        // Build $set / $unset for indexed fields to avoid duplicate-key errors.
        // Fields explicitly cleared (set to undefined above) must be $unset'd from the
        // document; otherwise a stored "" would keep conflicting with the sparse index.
        const setPayload = {}
        const unsetPayload = {}

        for (const [key, val] of Object.entries(updateData)) {
            if (val === undefined) {
                unsetPayload[key] = ""
            } else {
                setPayload[key] = val
            }
        }

        if (weeklyOffVersionsToSet) setPayload.weeklyOffVersions = weeklyOffVersionsToSet

        // Staged migration to field-level encryption (Docs/PII_SECURITY_HARDENING_PLAN.md,
        // Workstream A) — dual-write the ciphertext siblings whenever this edit touches
        // panNumber/aadharNumber/bankAccountNumber. The plaintext fields in setPayload above
        // are untouched.
        Object.assign(setPayload, buildPiiEncMirror(setPayload))
        // Workstream A step 7 — dependents[].aadhaarNumber is a different shape (per-element,
        // not a flat field), its own helper. $set replaces the WHOLE dependents array, so every
        // element's aadhaarNumberEnc is recomputed from that same element's aadhaarNumber.
        if (Array.isArray(setPayload.dependents)) setPayload.dependents = buildDependentsPiiEncMirror(setPayload.dependents)

        const mongoUpdate = { $set: setPayload }
        if (Object.keys(unsetPayload).length > 0) mongoUpdate.$unset = unsetPayload
        if (trackingVersionToAppend) mongoUpdate.$push = { attendanceTrackingVersions: trackingVersionToAppend }

        const employee = await Employee.findByIdAndUpdate(employeeId, mongoUpdate, { new: true })
            .select("firstname lastname email contactnumber profilePhoto department empCode joiningDate bankAccountNumber bankName panNumber aadharNumber biometricId uanNumber epfNumber esiNumber role status organizationID salaryOrganizationID attendanceModeOverride punchModeOverride reportingManagerIDs currentShiftID compOffBalance device dateOfBirth bloodGroup nationality fatherName spouseName emergencyContactName emergencyContactPhone emergencyContactRelation currentAddress permanentAddress passportNumber passportExpiry drivingLicenseNumber highestQualification university yearOfPassing previousEmployment noticePeriodDays probationPeriodDays probationStatus ifscCode bankBranch pfOptOut pfContributionBasis pfEmployerContributionBasis esiManualExempt tdsManualExempt taxRegimePreference employmentType attendanceTracking attendanceExemptionReason attendanceTrackingVersions payrollApplicable weeklyOffs weeklyOffVersions weeklyOffEligibility salutation middleName displayName personalEmail alternateContactNumber placeOfBirth religion casteCategory motherName marriageDate physicallyChallenged disabilityType disabilityPercentage internationalWorker covidVaccination voterIDNumber nameAsPerAadhaar nameAsPerPAN accountType paymentMode workLocation costCenter businessUnit dependents " + SEPARATION_READ_FIELDS)
            .populate("department designation jobGrade organizationID reportingManagerIDs")

        // LOGGING
        // Diff against a same-shape "after" object built from the pre-update doc + the
        // actual $set/$unset payload — NOT the `employee` response above, which is both
        // narrowly-selected (untouched fields would look deleted) and populated (ref
        // fields like department would always appear "changed" since populated-object
        // !== raw ObjectId even when nothing changed). This keeps oldData/newData the
        // same shape so logAction's diff only reports fields that actually changed.
        const newPlainForLog = { ...checkeemployee.toObject(), ...setPayload }
        Object.keys(unsetPayload).forEach(k => { delete newPlainForLog[k] })
        logAction(req, "UPDATE", "Employee", employee._id, "Employee", checkeemployee.toObject(), newPlainForLog, `Employee Profile Updated`);

        // Phase 3 of the HR<->Employee link — keep the linked HR's identity fields in sync
        // when this update touched them. No-op when there is no link. Uses `checkeemployee`
        // (the pre-update fetch) for linkedHRID since that field is immutable via this
        // endpoint (IMMUTABLE_FIELDS above), and `setPayload` for the actual values written.
        await syncLinkedHRFromEmployee(checkeemployee, setPayload)

        // Cross-org manager assignment: log + notify. Ported from Admin.controller.js's
        // HandleUpdateEmployee — see API_DEDUPLICATION_PLAN.md §3c.
        if (mgrCheck.crossOrgAssignments.length > 0) {
            const _updateOrgDoc = effectiveOrg ? await Organization.findById(effectiveOrg).select('name').lean() : null;
            const _updateOrgName = _updateOrgDoc?.name || "";
            for (const a of mgrCheck.crossOrgAssignments) {
                logAction(req, "CROSS_ORG_MANAGER_ASSIGN", "Employee", employee._id, "Employee", null,
                    { managerId: a.managerId, managerName: a.managerName, managerOrgId: a.managerOrgId, employeeOrgId: effectiveOrg?.toString(), role: effectiveRole },
                    `Cross-org reporting manager assigned on update: ${a.managerName}`)
                notifyCrossOrgManagerAssigned({
                    orgID: effectiveOrg,
                    orgName: _updateOrgName,
                    employeeID: employee._id,
                    employeeName: `${employee.firstname || ''} ${employee.lastname || ''}`.trim(),
                    managerID: a.managerId,
                    managerName: a.managerName,
                }).catch(() => {});
            }
        }

        // Lifecycle hook: if this employee was a manager and just became non-Active, unlink
        // them from every subordinate whose policy scope now breaks. Ported from
        // Admin.controller.js's HandleUpdateEmployee (matches the Transfer-controller cleanup
        // pattern for consistency).
        if (checkeemployee.status === "Active" && employee.status && employee.status !== "Active") {
            try {
                const stale = await Employee.find({
                    $or: [
                        { reportingManagerIDs: employee._id },
                        { matrixManagerIDs: employee._id }
                    ],
                    status: "Active"
                }).select("_id firstname lastname empCode organizationID role reportingManagerIDs matrixManagerIDs").lean();

                for (const sub of stale) {
                    const newPrimary = (sub.reportingManagerIDs || []).filter(id => id.toString() !== employee._id.toString());
                    const newMatrix = (sub.matrixManagerIDs || []).filter(id => id.toString() !== employee._id.toString());
                    await Employee.findByIdAndUpdate(sub._id, { $set: { reportingManagerIDs: newPrimary, matrixManagerIDs: newMatrix } });
                    logAction(req, "CROSS_ORG_MANAGER_ORPHAN", "Employee", sub._id, "Employee",
                        { reportingManagerIDs: (sub.reportingManagerIDs || []).map(String), matrixManagerIDs: (sub.matrixManagerIDs || []).map(String) },
                        { reportingManagerIDs: newPrimary.map(String), matrixManagerIDs: newMatrix.map(String), unlinkedManager: employee._id.toString(), reason: `manager status changed to ${employee.status}` },
                        `Reporting/matrix manager ${employee.firstname} ${employee.lastname || ""} unlinked from subordinate ${sub.firstname} (${sub.empCode}) after manager became ${employee.status}`);
                }
            } catch (_) { /* non-fatal */ }
        }

        // Auto-apply assignment rules if role-determining fields changed (fire-and-forget)
        const roleFields = ['department', 'designation', 'jobGrade', 'role', 'employmentType', 'status'];
        const changed = roleFields.some(f => updateData[f] !== undefined);
        if (changed) {
            applyAssignmentRulesToUser(employeeId, 'Employee').catch(err =>
                console.error('[AUTO-RULES] Failed for employee', employeeId, err.message)
            );
        }

        // Update PermissionAssignment if permissionRoleIds provided
        if (permissionRoleIds !== undefined) {
            try {
                const updatedBy = req.HRid || req.AdminId
                const updatedByModel = req.HRid ? 'HumanResources' : 'Admin'
                if (permissionRoleIds.length > 0) {
                    const validRoles = await Role.find({ _id: { $in: permissionRoleIds }, isActive: true }).select('_id permissions').lean()
                    const flattenedPermissions = [...new Set(validRoles.flatMap(r => r.permissions || []))]
                    await PermissionAssignment.findOneAndUpdate(
                        { user: employee._id, userModel: 'Employee' },
                        { $set: { roles: validRoles.map(r => r._id), flattenedPermissions, isActive: true, lastUpdatedBy: updatedBy, lastUpdatedByModel: updatedByModel } },
                        { upsert: true, new: true }
                    )
                } else {
                    // An EMPTY array reaching here is far more often "the form never loaded/
                    // showed the roles picker" than a deliberate "remove every role" — that
                    // exact bug wiped a live user's HR Executive role (EmployeesPage hid the
                    // picker for role:'Employee' yet still posted []). Deliberate removal is
                    // done in Access Control Hub, which posts to /assign-permissions with an
                    // explicit list. So this path now DEACTIVATES nothing and leaves roles
                    // alone; callers that mean it should use the permissions screen.
                    // no-op
                }
            } catch (permErr) {
                console.error('[UpdateEmployee] permissionRoleIds update failed:', permErr.message)
            }
        }

        // PII_SECURITY_HARDENING_PLAN.md Workstream A Phase 2 — this endpoint is reachable only
        // via VerifyHRorAdminToken (routes/Employee.route.js), never a plain Employee token, so
        // there is no self-edit path here to exempt — always someone else's record.
        const maskingContext = await resolveMaskingContext(req)
        const data = maskResponseData(employee, resolveMaskedFieldsForEmployee(maskingContext, employee))

        return res.status(200).json({ success: true, data })

    } catch (error) {
        return res.status(500).json({ success: false, error: error, message: "Internal Server Error" })
    }
}

// Fields eligible for BULK correction via HandleBulkUpdateEmployeeFields — deliberately
// narrower than HandleEmployeeUpdate's blocklist: only plain-String profile/statutory/bank
// fields that have no dedicated flow of their own. Excludes anything structural
// (organizationID, department, designation, empCode, role) — those already have Transfer,
// the empCode renumber tool, and the RBAC screens — and login-identity fields
// (email, contactnumber, password), which carry their own uniqueness/verification rules.
const BULK_UPDATE_ELIGIBLE_FIELDS = [
    // Statutory
    'panNumber', 'uanNumber', 'epfNumber', 'esiNumber', 'aadharNumber', 'voterIDNumber',
    // Banking
    'bankAccountNumber', 'bankName', 'ifscCode', 'bankBranch', 'accountType', 'paymentMode',
    // Identity name-match (helps EPFO/UAN/PAN validation — see Employee.model.js)
    'nameAsPerAadhaar', 'nameAsPerPAN',
    // Personal / Emergency
    'personalEmail', 'alternateContactNumber', 'bloodGroup', 'religion', 'casteCategory',
    'fatherName', 'motherName', 'spouseName',
    'emergencyContactName', 'emergencyContactPhone', 'emergencyContactRelation',
    // Education
    'highestQualification', 'university', 'yearOfPassing',
    // Identity documents
    'passportNumber', 'passportExpiry', 'drivingLicenseNumber',
    // Statutory opt-outs / tax
    'pfOptOut', 'esiManualExempt', 'tdsManualExempt', 'taxRegimePreference',
    'pfContributionBasis', 'pfEmployerContributionBasis',
    // Employment / work
    'employmentType', 'costCenter', 'businessUnit', 'workLocation', 'noticePeriodDays', 'probationPeriodDays',
    'weeklyOffWorkPolicy', 'holidayWorkPolicy',
    // Device
    'biometricId',
    // Personal details
    'salutation', 'middleName', 'displayName', 'gender', 'maritalStatus', 'dateOfBirth',
    'placeOfBirth', 'nationality', 'marriageDate', 'physicallyChallenged', 'disabilityType',
    'disabilityPercentage', 'internationalWorker',
    // COVID vaccination — flat keys, mapped to the nested Employee.covidVaccination subdoc
    // server-side only, same reasoning as the address fields below.
    'covidVaccinated', 'covidVaccineName', 'covidDoses', 'covidFirstDoseDate', 'covidSecondDoseDate', 'covidBoosterDate',
    // Address — exposed as flat (non-dotted) keys: express-mongo-sanitize strips any request-body
    // key containing a literal "." (see feedback_no_dotted_keys_in_request_body), so these are
    // mapped to the real nested Employee.currentAddress/permanentAddress path server-side only,
    // via NESTED_FIELD_PATH_MAP below — never as a dotted key on the wire.
    'currentAddressStreet', 'currentAddressCity', 'currentAddressState', 'currentAddressPincode', 'currentAddressCountry',
    'permanentAddressStreet', 'permanentAddressCity', 'permanentAddressState', 'permanentAddressPincode', 'permanentAddressCountry',
]

// Boolean fields arrive from the Excel sheet as "Yes"/"No" strings (SELECT_FIELDS on the
// frontend) — same Yes/No convention and same permissive parsing as employeeFactory.js's
// normalizeExtendedProfile toBool (an unrecognized value silently becomes false, matching
// every other Yes/No field in this app).
const BULK_UPDATE_BOOLEAN_FIELDS = ['pfOptOut', 'esiManualExempt', 'tdsManualExempt', 'physicallyChallenged', 'internationalWorker', 'covidVaccinated']
const toBool = (v) => v === true || v === "true" || v === "TRUE" || v === "Yes" || v === "yes" || v === 1 || v === "1"

// Date fields that arrive as "" for "clear this date" rather than a real value — see the
// blank-handling branch in the sanitize loop below, and the matching FORMAT_RULES entries.
const BULK_UPDATE_DATE_FIELDS = ['passportExpiry', 'dateOfBirth', 'marriageDate', 'covidFirstDoseDate', 'covidSecondDoseDate', 'covidBoosterDate']

// Enum fields whose Employee.model.js `enum` has no '' member — unlike accountType/
// bloodGroup/casteCategory, which do, and so can take a blank cell as-is. A blank here must
// resolve to the schema's own default (same idiom as employmentType/DEFAULT_EMPLOYMENT_TYPE
// below) rather than bulkWrite silently writing an enum value its skipped validators would
// otherwise reject.
const BULK_UPDATE_ENUM_DEFAULTS = {
    paymentMode: 'Bank',
    pfContributionBasis: 'Default',
    pfEmployerContributionBasis: 'Default',
    weeklyOffWorkPolicy: 'Default',
    holidayWorkPolicy: 'Default',
}

// See the comment on BULK_UPDATE_ELIGIBLE_FIELDS above — these flat keys are only ever
// resolved to a dotted Mongo path here, in server code, never sent as a dotted key in req.body.
const NESTED_FIELD_PATH_MAP = {
    currentAddressStreet: 'currentAddress.street',
    currentAddressCity: 'currentAddress.city',
    currentAddressState: 'currentAddress.state',
    currentAddressPincode: 'currentAddress.pincode',
    currentAddressCountry: 'currentAddress.country',
    permanentAddressStreet: 'permanentAddress.street',
    permanentAddressCity: 'permanentAddress.city',
    permanentAddressState: 'permanentAddress.state',
    permanentAddressPincode: 'permanentAddress.pincode',
    permanentAddressCountry: 'permanentAddress.country',
    covidVaccinated: 'covidVaccination.vaccinated',
    covidVaccineName: 'covidVaccination.vaccineName',
    covidDoses: 'covidVaccination.doses',
    covidFirstDoseDate: 'covidVaccination.firstDoseDate',
    covidSecondDoseDate: 'covidVaccination.secondDoseDate',
    covidBoosterDate: 'covidVaccination.boosterDate',
}

// bulkWrite() applies schema-based casting but not `enum`/`min` validators (those only run
// with `runValidators: true`, which this handler doesn't set) — so enum/numeric fields need
// an explicit rule here or an invalid value would write straight through uncaught.
// Mirrors importValidation.js's FORMAT_RULES on the frontend — kept in sync by hand, the
// same relationship that file documents for its own aadharNumber/email/contactnumber rules.
const BULK_UPDATE_FORMAT_RULES = {
    panNumber: (v) => (/^[A-Z]{5}\d{4}[A-Z]$/i.test(v) ? null : "Must be a valid PAN (e.g. ABCDE1234F)"),
    uanNumber: (v) => (/^\d{12}$/.test(v) ? null : "Must be exactly 12 digits"),
    aadharNumber: (v) => (/^\d{12}$/.test(v) ? null : "Must be exactly 12 digits"),
    ifscCode: (v) => (/^[A-Z]{4}0[A-Z0-9]{6}$/i.test(v) ? null : "Must be a valid IFSC (e.g. HDFC0001234)"),
    employmentType: (v) => (EMPLOYMENT_TYPES.includes(v) ? null : `Must be one of: ${EMPLOYMENT_TYPES.join(', ')}`),
    taxRegimePreference: (v) => (['New', 'Old'].includes(v) ? null : "Must be 'New' or 'Old'"),
    noticePeriodDays: (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? null : "Must be a non-negative number"),
    probationPeriodDays: (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? null : "Must be a non-negative number"),
    // Every BULK_UPDATE_DATE_FIELDS entry gets the same "is this parseable" check.
    ...Object.fromEntries(BULK_UPDATE_DATE_FIELDS.map((f) => [f, (v) => (!isNaN(new Date(v).getTime()) ? null : "Not a valid date")])),
    // These mirror importValidation.js's SELECT_FIELDS options on the frontend — same
    // "bulkWrite skips enum validators" reasoning as employmentType/taxRegimePreference above.
    gender: (v) => (['Male', 'Female', 'Other'].includes(v) ? null : "Must be one of: Male, Female, Other"),
    maritalStatus: (v) => (['Single', 'Married', 'Divorced', 'Widowed'].includes(v) ? null : "Must be one of: Single, Married, Divorced, Widowed"),
    salutation: (v) => (['Mr', 'Ms', 'Mrs', 'Dr', 'Prof'].includes(v) ? null : "Must be one of: Mr, Ms, Mrs, Dr, Prof"),
    pfContributionBasis: (v) => (['Default', 'Ceiling', 'Actual', 'Flat'].includes(v) ? null : "Must be one of: Default, Ceiling, Actual, Flat"),
    pfEmployerContributionBasis: (v) => (['Default', 'Ceiling', 'Actual', 'Flat'].includes(v) ? null : "Must be one of: Default, Ceiling, Actual, Flat"),
    weeklyOffWorkPolicy: (v) => (['Pay', 'Comp-Off', 'Default'].includes(v) ? null : "Must be one of: Pay, Comp-Off, Default"),
    holidayWorkPolicy: (v) => (['Pay', 'Comp-Off', 'Default'].includes(v) ? null : "Must be one of: Pay, Comp-Off, Default"),
    disabilityPercentage: (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 100 ? null : "Must be a number between 0 and 100"),
    covidDoses: (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? null : "Must be a non-negative number"),
}

/**
 * POST /employee/bulk-update-fields — corrects one or a handful of fields (UAN, PAN, bank
 * details, ...) across many employees in one go, instead of opening each profile
 * individually. All-or-none (feedback_bulk_import_all_or_none): every row in the batch is
 * validated first; if anything fails, nothing is written and every failure is reported back.
 * Body: { organizationID, updates: [{ employeeID, changes: { <field>: value, ... } }] }
 */
export const HandleBulkUpdateEmployeeFields = async (req, res) => {
    try {
        const { organizationID, updates } = req.body

        if (!organizationID) {
            return res.status(400).json({ success: false, message: "organizationID is required" })
        }
        if (!Array.isArray(updates) || updates.length === 0) {
            return res.status(400).json({ success: false, message: "updates array is required" })
        }

        // HR's own authorized org tree — resolved once, checked per-employee below
        // (not as a single up-front gate) so a deputed-in employee's HOST-side HR can
        // still be authorized even though the batch's own `organizationID` is that
        // employee's HOME org (see the deputation comment below). Admin is unrestricted.
        const hrAllowed = req.HRid ? await resolveScopedOrgIds(req) : null

        // Every targeted employee must actually belong to this org (or a descendant) —
        // re-verified here rather than trusted from the client payload.
        const scopeOrgIds = new Set([
            String(organizationID),
            ...(await fetchDescendantOrganizationIds(organizationID)).map(String),
        ])

        const employeeIds = updates.map(u => u.employeeID).filter(Boolean)
        const employees = await Employee.find({ _id: { $in: employeeIds } }).select('organizationID salaryOrganizationID')
        const employeeById = new Map(employees.map(e => [String(e._id), e]))

        // Deputation-aware scope: a deputed-in employee's home organizationID sits
        // outside the host's tree by design, but the host HR who manages them day to day
        // must still be able to bulk-correct their record (explicit product decision — the
        // alternative, home-org-only, is what the deputation model's own `statutoryOrgID`
        // comment would otherwise suggest for the Statutory fields in this same list; the
        // user asked for host access across every eligible field, not just non-statutory
        // ones). `workingOrgID` is `hostOrganizationID` while an in-force deputation exists,
        // else the employee's own organizationID — resolved in ONE bulk call (§5.3 of
        // DEPUTATION.md bans resolving this per-employee in a loop).
        const resolvedAssignments = await resolveAssignmentsBulk(employees, new Date())

        // ── Pass 1: validate the WHOLE batch before writing anything ──────────────
        const failures = []
        const sanitizedByEmployee = new Map()

        for (const { employeeID, changes } of updates) {
            const emp = employeeById.get(String(employeeID))
            if (!emp) {
                failures.push({ employeeID, reason: "Employee not found" })
                continue
            }
            const workingOrgID = resolvedAssignments.get(String(employeeID))?.workingOrgID
            const empOrgID = String(emp.organizationID)
            if (!scopeOrgIds.has(empOrgID) && !(workingOrgID && scopeOrgIds.has(String(workingOrgID)))) {
                failures.push({ employeeID, reason: "Employee is outside this organization's scope" })
                continue
            }
            // HR must be authorized for the employee's HOME org OR their current
            // deputation-host org — not necessarily the batch's own `organizationID`
            // value, which the client sets from the employee's home org regardless of
            // which org the caller actually manages them from.
            if (hrAllowed && !hrAllowed.has(empOrgID) && !(workingOrgID && hrAllowed.has(String(workingOrgID)))) {
                failures.push({ employeeID, reason: "Unauthorized access to this employee's data" })
                continue
            }
            if (!changes || typeof changes !== 'object' || Object.keys(changes).length === 0) {
                failures.push({ employeeID, reason: "No changes provided" })
                continue
            }

            const sanitized = {}
            let rowFailed = false
            for (const [field, rawValue] of Object.entries(changes)) {
                if (!BULK_UPDATE_ELIGIBLE_FIELDS.includes(field)) {
                    failures.push({ employeeID, reason: `"${field}" is not an eligible bulk-update field` })
                    rowFailed = true
                    break
                }
                let value = typeof rawValue === 'string' ? rawValue.trim() : rawValue
                const formatRule = BULK_UPDATE_FORMAT_RULES[field]
                if (value !== '' && value !== null && value !== undefined && formatRule) {
                    const err = formatRule(String(value))
                    if (err) {
                        failures.push({ employeeID, reason: `${field}: ${err}` })
                        rowFailed = true
                        break
                    }
                }
                if (BULK_UPDATE_BOOLEAN_FIELDS.includes(field)) {
                    value = toBool(value)
                } else if (field === 'noticePeriodDays' || field === 'probationPeriodDays' || field === 'covidDoses') {
                    // A blank cell resets to the schema default (0) rather than sending an
                    // empty string, which Mongoose's Number caster would reject with a
                    // CastError that aborts the whole bulkWrite.
                    value = value === '' ? 0 : Number(value)
                } else if (field === 'disabilityPercentage') {
                    // Model default is null (not 0) — a blank cell clears it, same idiom as
                    // the zero-default numeric fields above but with the field's own default.
                    value = value === '' ? null : Number(value)
                } else if (BULK_UPDATE_DATE_FIELDS.includes(field) && value === '') {
                    value = null
                } else if (field === 'employmentType' && value === '') {
                    // Employee.model.js's enum has no '' member (unlike taxRegimePreference) —
                    // blank resolves to the same default the create/import path uses
                    // (employeeFactory.js resolveEmploymentType).
                    value = DEFAULT_EMPLOYMENT_TYPE
                } else if (field in BULK_UPDATE_ENUM_DEFAULTS && value === '') {
                    value = BULK_UPDATE_ENUM_DEFAULTS[field]
                } else if (field === 'biometricId') {
                    // The partial-unique index matches ANY string incl. "" — normalize blank to
                    // null like the single-employee edit path does (HandleEmployeeUpdate above).
                    value = (value === '' || value === null || value === undefined) ? null : String(value).trim()
                }
                sanitized[field] = value
            }
            if (rowFailed) continue

            if (sanitized.aadharNumber) {
                const dup = await findActiveAadharDuplicate(employeeID, sanitized.aadharNumber)
                if (dup) {
                    failures.push({ employeeID, reason: `Aadhar Number already active on another employee (${dup.organizationID?.name || 'Unknown org'})` })
                    continue
                }
            }

            if (sanitized.biometricId) {
                const dup = await findBiometricIdDuplicate(employeeID, emp.organizationID, sanitized.biometricId)
                if (dup) {
                    failures.push({ employeeID, reason: `Biometric ID "${sanitized.biometricId}" is already assigned to another employee in this organization` })
                    continue
                }
            }

            sanitizedByEmployee.set(employeeID, sanitized)
        }

        if (failures.length > 0) {
            return res.status(400).json({
                success: false,
                message: `${failures.length} row(s) failed validation — nothing was saved.`,
                data: { failed: failures }
            })
        }

        // ── Pass 2: whole batch is clean — commit as one bulkWrite ────────────────
        // Staged migration to field-level encryption (Docs/PII_SECURITY_HARDENING_PLAN.md,
        // Workstream A) — dual-write the ciphertext siblings for any row whose changes touch
        // panNumber/aadharNumber/bankAccountNumber. bulkWrite fires no Mongoose middleware at
        // all, so this has to happen explicitly here rather than relying on a schema hook.
        // Address sub-fields resolve through NESTED_FIELD_PATH_MAP to their real dotted Mongo
        // path here (not before — buildPiiEncMirror/aadhar-dup checks above key off the flat
        // names), so only the touched sub-field is $set and siblings (e.g. city when only
        // street changed) are left untouched.
        const ops = [...sanitizedByEmployee.entries()].map(([employeeID, changes]) => {
            const mongoSet = {}
            for (const [field, value] of Object.entries(changes)) {
                mongoSet[NESTED_FIELD_PATH_MAP[field] || field] = value
            }
            return {
                updateOne: { filter: { _id: employeeID }, update: { $set: { ...mongoSet, ...buildPiiEncMirror(changes) } } }
            }
        })

        if (ops.length === 0) {
            return res.status(400).json({ success: false, message: "Nothing to update — every row was unchanged" })
        }

        await Employee.bulkWrite(ops)

        // Excludes the *Enc mirror keys — the audit log should name what HR actually changed
        // (panNumber), not the internal ciphertext sibling dual-written alongside it.
        const fieldsTouched = [...new Set(
            ops.flatMap(o => Object.keys(o.updateOne.update.$set))
                .filter(f => !f.endsWith('Enc'))
        )]
        const perRow = [...sanitizedByEmployee.entries()].map(([employeeID, changes]) => ({ employeeID, changes }))
        logAction(
            req, "BULK_UPDATE", "Employee", null, "Employee",
            null,
            { fields: fieldsTouched, rowCount: ops.length, perRow },
            `Bulk-updated ${fieldsTouched.join(', ')} for ${ops.length} employee(s)`
        )

        return res.status(200).json({
            success: true,
            message: `${ops.length} employee(s) updated successfully`,
            data: {
                success: perRow.map(r => ({ employeeID: r.employeeID })),
                failed: []
            }
        })
    } catch (error) {
        return res.status(500).json({ success: false, error: error.message, message: "Internal server error" })
    }
}

// Also backs POST /admin/employee/reset-password (Admin.route.js, VerifyAdminToken-only) —
// that route used to call its own near-duplicate copy in Admin.controller.js; merged into this
// one 2026-09-19 (Phase 6) since the differences didn't justify keeping two bodies:
// isOrgInScope below bypasses unconditionally for req.AdminId (utils/orgScopeGuard.js), so the
// Admin route loses nothing by going through the org-scope check, and this handler's targeted
// $set/$unset write is strictly safer than the old copy's employee.save() (which could 500 a
// legacy doc missing a since-required field for a reason that had nothing to do with the
// password — project_save_revalidates_whole_document).
export const HandleResetEmployeePassword = async (req, res) => {
    try {
        // Accept both body spellings — the Admin route above used {employeeID, newPassword};
        // this endpoint has always used {employeeId, password}. Taking either keeps both
        // routes (and older mobile builds pointed at either) working — same both-shapes
        // pattern HandleEmployeeUpdate already uses for employeeId.
        const employeeId = req.body.employeeId || req.body.employeeID
        const password = req.body.password || req.body.newPassword

        if (!employeeId || !password) {
            return res.status(400).json({ success: false, message: "Employee ID and password are required" })
        }

        // Trim password to remove accidental whitespace
        const trimmedPassword = password.trim()

        if (trimmedPassword.length < 6) {
            return res.status(400).json({ success: false, message: "Password must be at least 6 characters long" })
        }

        // Not filtered by organizationID in the query itself, so a transferred employee is
        // still reachable by id. Scope is enforced below instead.
        const employee = await Employee.findById(employeeId)

        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" })
        }

        // Setting someone's password is the single most privileged write in this file, and it
        // ran on a bare findById: any authenticated HR could take over an account in ANY org
        // by posting that employee's id. Same fail-closed guard the other by-id handlers use;
        // 404 rather than 403 so the endpoint does not confirm that the id exists.
        if (!(await isOrgInScope(req, employee.organizationID))) {
            return res.status(404).json({ success: false, message: "Employee not found" })
        }

        // Hash the new password
        const hashedPassword = await bcrypt.hash(trimmedPassword, 10)

        // Targeted $set, NOT employee.save(). save() revalidates the WHOLE document, so a
        // legacy record missing a since-required field (empCode, a leaveBalance row's
        // `balance`) threw a ValidationError and the password reset 500'd for a reason that
        // has nothing to do with the password. Matches how HandleEmployeeUpdate and the bulk
        // twin below write, and clears any half-finished self-service reset token in the same
        // operation — leaving it live would let an old e-mail link overwrite what was just set.
        await Employee.updateOne(
            { _id: employee._id },
            {
                $set: { password: hashedPassword },
                $unset: { resetpasswordtoken: "", resetpasswordexpires: "" },
            }
        )

        logAction(req, "RESET_PASSWORD", "Employee", employee._id, "Employee", { organizationID: employee.organizationID }, { organizationID: employee.organizationID }, `Employee Password Reset: ${employee.firstname} ${employee.lastname}`);

        // Deliberately NO orgID: sendBrevoEmail only meters against the org's plan quota when
        // a caller threads one, and password-reset confirmations are transactional auth mail
        // — every auth caller here omits it on purpose. Threading it would let an exhausted
        // quota or a plan feature gate silently swallow a security notification.
        await SendResetPasswordConfimation(employee.email)

        return res.status(200).json({
            success: true,
            message: "Employee password reset successfully",
            type: "EmployeePasswordReset"
        })
    } catch (error) {
        return res.status(500).json({ success: false, error: error, message: "Internal server error" })
    }
}

/**
 * ── Bulk password reset ──────────────────────────────────────────────────────
 *
 * Generates each employee's new password from a TEMPLATE ("{firstName}@123") rather than
 * making the admin type N passwords, or applies one fixed password to everyone.
 *
 * The same generator serves the preview and the real write (`dryRun`), so what the admin
 * approves on screen is byte-for-byte what gets hashed — a preview computed separately on
 * the client would drift the moment either side changed a trim/strip rule.
 */
const MAX_BULK_PASSWORD_RESET = 500

export const HandleBulkResetEmployeePassword = async (req, res) => {
    try {
        const {
            organizationID,
            employeeIDs,
            mode = "pattern",
            pattern = "",
            password = "",
            notifyEmployees = false,
            dryRun = false,
        } = req.body

        if (!organizationID) {
            return res.status(400).json({ success: false, message: "organizationID is required" })
        }
        if (!Array.isArray(employeeIDs) || employeeIDs.length === 0) {
            return res.status(400).json({ success: false, message: "Select at least one employee" })
        }
        if (employeeIDs.length > MAX_BULK_PASSWORD_RESET) {
            return res.status(400).json({
                success: false,
                message: `Too many employees in one batch (${employeeIDs.length}). Maximum is ${MAX_BULK_PASSWORD_RESET} — split the selection.`,
            })
        }
        if (mode !== "pattern" && mode !== "fixed") {
            return res.status(400).json({ success: false, message: 'mode must be "pattern" or "fixed"' })
        }
        if (mode === "pattern" && !String(pattern).trim()) {
            return res.status(400).json({ success: false, message: "Password pattern is required" })
        }
        if (mode === "fixed" && String(password).trim().length < MIN_PASSWORD_LENGTH) {
            return res.status(400).json({ success: false, message: `Password must be at least ${MIN_PASSWORD_LENGTH} characters long` })
        }

        // HR must hold the target org itself; Admin is unrestricted. Same gate as
        // HandleBulkUpdateEmployeeFields so the two bulk writes cannot drift apart.
        if (req.HRid) {
            const hrAllowed = await resolveScopedOrgIds(req)
            if (!hrAllowed.has(String(organizationID))) {
                return res.status(403).json({ success: false, message: "Unauthorized access to this organization's data" })
            }
        }

        // Group-org support: picking the PARENT org must reach every child company's
        // employees, so scope is the org PLUS its descendants — never a flat equality check.
        const scopeOrgIds = new Set([
            String(organizationID),
            ...(await fetchDescendantOrganizationIds(organizationID)).map(String),
        ])

        // De-duplicate before anything counts rows: the same id twice produced two identical
        // updateOne ops and a success message claiming more employees than were touched.
        const uniqueEmployeeIDs = [...new Set(employeeIDs.map(String))]
        // Filter to castable ids: one malformed string inside $in makes Mongoose throw a
        // CastError for the WHOLE query, so a single bad id would 500 the batch instead of
        // reporting itself as one failed row. Iteration below still walks the unfiltered
        // list, so a bad id surfaces as "Employee not found" rather than vanishing.
        const validIDs = uniqueEmployeeIDs.filter(id => mongoose.Types.ObjectId.isValid(id))
        const employees = await Employee.find({ _id: { $in: validIDs } })
            .populate("organizationID", "name")
            .select("firstname lastname email empCode contactnumber dateOfBirth status organizationID")
        const employeeById = new Map(employees.map(e => [String(e._id), e]))

        // ── Pass 1: resolve + validate the WHOLE batch before hashing anything ─────
        const rows = []
        const failures = []
        const trimmedFixed = String(password).trim()

        for (const employeeID of uniqueEmployeeIDs) {
            const emp = employeeById.get(String(employeeID))
            const label = emp ? `${emp.firstname || ""} ${emp.lastname || ""}`.trim() : String(employeeID)

            if (!emp) {
                failures.push({ employeeID, name: label, reason: "Employee not found" })
                continue
            }
            const empOrgID = emp.organizationID?._id || emp.organizationID
            if (!scopeOrgIds.has(String(empOrgID))) {
                failures.push({ employeeID, name: label, reason: "Employee is outside this organization's scope" })
                continue
            }
            // The picker only offers Active employees; enforce that here too rather than
            // trusting the client, so a hand-crafted payload cannot hand a working login back
            // to someone who was suspended or blocked.
            if (emp.status !== "Active") {
                failures.push({ employeeID, name: label, empCode: emp.empCode || "", reason: `Employee is ${emp.status || "not Active"} — only Active employees can be reset` })
                continue
            }
            // Resetting your OWN login in a 200-row batch logs you out mid-operation with no
            // way to see the result. Refuse rather than silently skipping it.
            if (req.EMid && String(req.EMid) === String(emp._id)) {
                failures.push({ employeeID, name: label, reason: "You cannot reset your own password here — use the single Reset Password dialog" })
                continue
            }

            let generated
            if (mode === "fixed") {
                generated = trimmedFixed
            } else {
                const { password: built, missing } = buildPatternPassword(pattern, emp)
                if (missing.length) {
                    failures.push({ employeeID, name: label, empCode: emp.empCode || "", reason: missing.join("; ") })
                    continue
                }
                generated = built.trim()
            }

            if (generated.length < MIN_PASSWORD_LENGTH) {
                failures.push({
                    employeeID, name: label, empCode: emp.empCode || "",
                    reason: `Generated password is only ${generated.length} character(s) — minimum is ${MIN_PASSWORD_LENGTH}`,
                })
                continue
            }

            rows.push({
                employeeID: String(emp._id),
                name: label,
                empCode: emp.empCode || "",
                email: emp.email || "",
                status: emp.status || "",
                organizationID: String(empOrgID),
                organizationName: emp.organizationID?.name || "",
                password: generated,
            })
        }

        // ── Preview: report exactly what a real run would do, write nothing ────────
        if (dryRun) {
            return res.status(200).json({
                success: true,
                message: `${rows.length} employee(s) ready, ${failures.length} blocked`,
                data: { dryRun: true, preview: rows, failed: failures },
            })
        }

        // All-or-none — a partial bulk password reset is the worst outcome: some people are
        // locked out on a password nobody wrote down. Fix the flagged rows (or deselect
        // them) and resubmit.
        if (failures.length > 0) {
            return res.status(400).json({
                success: false,
                message: `${failures.length} employee(s) failed validation — no password was changed.`,
                data: { failed: failures },
            })
        }
        if (rows.length === 0) {
            return res.status(400).json({ success: false, message: "Nothing to reset" })
        }

        // bcrypt is the expensive part (~80ms each). "Same password for everyone" is the
        // common case and collapses to ONE hash; patterns that repeat (same first name)
        // dedupe too, so a 500-row batch costs as many hashes as it has DISTINCT passwords.
        const uniquePasswords = [...new Set(rows.map(r => r.password))]
        const hashByPassword = new Map()
        for (let i = 0; i < uniquePasswords.length; i += 20) {
            const chunk = uniquePasswords.slice(i, i + 20)
            const hashes = await Promise.all(chunk.map(pw => bcrypt.hash(pw, 10)))
            chunk.forEach((pw, idx) => hashByPassword.set(pw, hashes[idx]))
        }

        await Employee.bulkWrite(rows.map(r => ({
            updateOne: {
                filter: { _id: r.employeeID },
                update: {
                    $set: { password: hashByPassword.get(r.password) },
                    // Any half-finished self-service reset is void now that an admin has set
                    // the password — leaving the token live would let an old e-mail link
                    // overwrite what the admin just handed out.
                    $unset: { resetpasswordtoken: "", resetpasswordexpires: "" },
                },
            },
        })))

        // NEVER the generated passwords — only who was touched. logAction strips a key
        // literally named "password", but the safe thing is not to hand it any.
        logAction(
            req, "RESET_PASSWORD", "Employee", null, "Employee",
            null,
            {
                organizationID,
                mode,
                ...(mode === "pattern" ? { pattern: String(pattern) } : {}),
                rowCount: rows.length,
                employees: rows.map(r => ({ employeeID: r.employeeID, name: r.name, empCode: r.empCode })),
            },
            `Bulk password reset for ${rows.length} employee(s)`
        )

        // Detached on purpose: one Brevo call per employee would add minutes to a 500-row
        // batch, and the reset itself has already succeeded — a bounced confirmation must
        // not fail the request. SendResetPasswordConfimation swallows its own errors.
        if (notifyEmployees) {
            // Unmetered, same as the single-reset twin above — a partially-notified batch
            // (quota runs out at employee 300 of 500) is worse than an unmetered one, because
            // nothing tells the admin which 200 never heard about it.
            const recipients = rows.map(r => r.email).filter(Boolean)
            setImmediate(async () => {
                for (const email of recipients) {
                    try { await SendResetPasswordConfimation(email) } catch { /* already logged inside */ }
                }
            })
        }

        return res.status(200).json({
            success: true,
            message: `Password reset for ${rows.length} employee(s)`
                + (notifyEmployees ? " — confirmation e-mails are being sent." : ""),
            data: {
                updated: rows.map(r => ({ employeeID: r.employeeID, name: r.name, empCode: r.empCode })),
                failed: [],
            },
        })
    } catch (error) {
        return res.status(500).json({ success: false, error: error.message, message: "Internal server error" })
    }
}

export const HandleGetEmployeeLeaveBalances = async (req, res) => {
    try {
        // Admins and HR previewing the Employee dashboard won't have req.EMid
        if (!req.EMid && (req.Role === "Admin" || String(req.Role).startsWith("HR-"))) {
            return res.status(200).json({ success: true, message: "Leave balances retrieved (Preview)", data: [] });
        }

        // Which statuses count as "taken" is org-configurable (WorkingHours.leaveApprovalMode).
        // Resolved from the EMPLOYEE (their `leavePolicyOrgID`), not `req.ORGID`: a deputed
        // employee's token carries their home org while their leave policy sits with the host.
        const onLeaveStatuses = await getOnLeaveStatusesForEmployee(req.EMid);

        const employee = await Employee.findOne({ _id: req.EMid })
            .populate({
                path: "leaveBalance.leaveType",
                select: "name description maxDays isPaid allocationMode accrualFrequency carryForwardPeriod encashmentEnabled maxEncashableDays"
            })
            .populate({
                path: "leaverequest",
                select: "leaveType startdate enddate status isHalfDay",
                match: { status: { $in: onLeaveStatuses } }
            })
            .select("gender maritalStatus joiningDate leaveBalance leaverequest compOffBalance")

        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" })
        }

        const employeeGender = employee?.gender || null
        const employeeMaritalStatus = employee?.maritalStatus || null

        // Get all active leave types for the organization
        const allLeaveTypes = await LeaveType.find({
            organizationID: req.ORGID,
            isActive: true
        }).select("name description maxDays isPaid isHalfDay leaveFor allocationMode accrualFrequency carryForwardPeriod encashmentEnabled maxEncashableDays").lean()

        // Filter leave types based on employee's gender and marital status
        const filteredLeaveTypes = allLeaveTypes.filter(leaveType => {
            const leaveTypeName = (leaveType.name || "").toLowerCase()
            const isMaternity = leaveTypeName.includes("maternity")
            const isPaternity = leaveTypeName.includes("paternity")

            // Check if leaveFor matches employee's gender or is "All"
            const leaveForMatch = leaveType.leaveFor === "All" ||
                leaveType.leaveFor === employeeGender ||
                (!employeeGender && leaveType.leaveFor === "All")

            // For Maternity leave: only show if employee is Female AND Married
            if (isMaternity) {
                return leaveForMatch && employeeGender === "Female" && employeeMaritalStatus === "Married"
            }

            // For Paternity leave: only show if employee is Male AND Married
            if (isPaternity) {
                return leaveForMatch && employeeGender === "Male" && employeeMaritalStatus === "Married"
            }

            // For other leave types: show if leaveFor matches
            return leaveForMatch
        })

        // Calculate leave balances with taken days
        const leaveBalances = filteredLeaveTypes.map(leaveType => {
            // Find balance entry for this leave type
            const balanceEntry = employee.leaveBalance.find(
                entry => entry.leaveType?._id?.toString() === leaveType._id.toString() ||
                    entry.leaveType?.toString() === leaveType._id.toString()
            )

            // Calculate taken days (approved leaves for this leave type)
            const approvedLeaves = (employee.leaverequest || []).filter(leave => {
                if (!leave) return false // null entries from populate match filtering
                const leaveTypeId = leave.leaveType?._id?.toString() || leave.leaveType?.toString()
                return leaveTypeId === leaveType._id.toString() && onLeaveStatuses.includes(leave.status)
            })

            // Calculate total days taken using shared utility function
            // This ensures isHalfDay leaves count as 0.5 days consistently
            let takenDays = 0
            approvedLeaves.forEach(leave => {
                const days = calculateLeaveDays(leave.startdate, leave.enddate, leave.isHalfDay)
                takenDays += days
            })

            const baseTaken = balanceEntry ? (balanceEntry.taken || 0) : 0
            const openingBalance = balanceEntry ? (balanceEntry.openingBalance || 0) : 0
            const encashedDays = balanceEntry ? (balanceEntry.encashedDays || 0) : 0
            const totalTaken = baseTaken + takenDays
            const allocated = getEffectiveGrant(leaveType, balanceEntry, employee)
            const totalAllocation = openingBalance + allocated

            return {
                leaveType: {
                    _id: leaveType._id,
                    name: leaveType.name,
                    description: leaveType.description,
                    maxDays: leaveType.maxDays,
                    isPaid: leaveType.isPaid,
                    allocationMode: leaveType.allocationMode || "lump-sum",
                    isHalfDay: leaveType.isHalfDay || false
                },
                openingBalance,
                taken: totalTaken,
                encashedDays,
                balance: Math.max(0, totalAllocation - totalTaken - encashedDays),
                total: totalAllocation
            }
        })

        // Append comp-off balance as a synthetic entry if employee has any earned
        const compOffBalance = employee.compOffBalance || 0;
        if (compOffBalance > 0) {
            leaveBalances.push({
                leaveType: {
                    _id: 'comp-off',
                    name: 'Comp-Off',
                    description: 'Compensatory off earned by working on weekly-offs or holidays',
                    maxDays: null,
                    isHalfDay: true,
                    isCompOff: true
                },
                taken: 0,
                balance: compOffBalance,
                total: compOffBalance
            });
        }

        return res.status(200).json({
            success: true,
            message: "Leave balances retrieved successfully",
            data: leaveBalances
        })
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "Internal server error",
            error: error.message
        })
    }
}

export const HandleBulkUpdateWeeklyOffs = async (req, res) => {
    try {
        const { employeeIDs, weeklyOffs, weeklyOffsEffectiveFrom } = req.body

        if (!Array.isArray(employeeIDs) || employeeIDs.length === 0) {
            return res.status(400).json({ success: false, message: "employeeIDs array is required" })
        }

        const woError = validateWeeklyOffRules(weeklyOffs)
        if (woError) {
            return res.status(400).json({ success: false, message: woError })
        }

        let query = { _id: { $in: employeeIDs } }

        // Role-based restrictions for HR (Admin can update all). Own tree UNIONED with any
        // explicit multi-org grant — see resolveScopedOrgIds.
        if (req.Role && req.Role.startsWith("HR")) {
            query.organizationID = { $in: [...(await resolveScopedOrgIds(req))] }
        }

        // Per-employee, not a flat updateMany: each employee's OWN current weeklyOffs
        // becomes their OWN epoch-baseline version before the bulk value is recorded, so
        // an employee already on a different personal schedule keeps resolving to it for
        // dates before weeklyOffsEffectiveFrom. See buildWeeklyOffVersionUpdate.
        const employees = await Employee.find(query).select('_id weeklyOffs weeklyOffVersions createdAt')
        const changedBy = req.HRID || req.AdminId || req.EMid || null
        const ops = []
        for (const emp of employees) {
            const woResult = buildWeeklyOffVersionUpdate(emp, weeklyOffs || [], weeklyOffsEffectiveFrom, { changedBy })
            if (!woResult.ok) {
                return res.status(400).json({ success: false, message: `${emp._id}: ${woResult.error}` })
            }
            const $set = {}
            if (woResult.weeklyOffs) $set.weeklyOffs = woResult.weeklyOffs
            if (woResult.weeklyOffVersions) $set.weeklyOffVersions = woResult.weeklyOffVersions
            ops.push({ updateOne: { filter: { _id: emp._id }, update: { $set } } })
        }
        const result = ops.length ? await Employee.bulkWrite(ops) : { modifiedCount: 0 }

        logAction(req, "BULK_UPDATE", "Employee", null, "Employee", { employeeIDs }, { weeklyOffs }, `Bulk Weekly Offs Updated for ${result.modifiedCount} employees`);

        return res.status(200).json({
            success: true,
            message: `Weekly offs updated successfully for ${result.modifiedCount} employees`,
            modifiedCount: result.modifiedCount
        })
    } catch (error) {
        return res.status(500).json({ success: false, error: error.message, message: "Internal server error" })
    }
}

export const HandleGetAllEmployeesLeaveBalances = async (req, res) => {
    try {
        // Own tree UNIONED with any explicit multi-org grant — see resolveScopedOrgIds.
        const allowedOrgIDs = [...(await resolveScopedOrgIds(req))];

        // Optional ?organizationID= filter (that org + its descendants), mirroring the
        // retired HandleGetAllEmployeesLeaveBalancesForAdmin. EmployeeLeaveBalancesPage
        // sends this on EVERY admin fetch — it defaults the picker to the caller's own
        // company — so without this branch the org filter was a silent no-op for Admin.
        // For a scoped caller it can only NARROW what they can already see: an
        // out-of-scope pick fails closed to an empty result rather than widening access,
        // the same treatment HandleAllSalary gives its own organizationID param.
        // null here means "no org filter at all" (Admin, unfiltered) — the same
        // convention utils/orgScopeGuard.js documents.
        const requestedOrgID = req.query.organizationID;
        let scopeOrgIDs = null;
        if (requestedOrgID && requestedOrgID !== "all") {
            const descendantIds = await fetchDescendantOrganizationIds(requestedOrgID);
            const requested = [requestedOrgID, ...descendantIds].map(String);
            scopeOrgIDs = req.Role === "Admin"
                ? requested
                : requested.filter(id => allowedOrgIDs.map(String).includes(id));
        } else if (req.Role !== "Admin") {
            scopeOrgIDs = allowedOrgIDs;
        }

        // Build query - Admin bypass. Only Active employees, matching the
        // Admin Leave Balances endpoint — leavers/resigned must not show up
        // with their old allocations.
        const query = scopeOrgIDs ? { organizationID: { $in: scopeOrgIDs } } : {};
        query.status = "Active";

        // Per-org leave-year window — Indian default is April-Mar but tenants
        // can configure leaveYearStart per Organization. Pulling it from the
        // model keeps this report aligned with the Admin Leaves Balances page.
        const { getLeaveYearWindow } = await import("../utils/fiscalYear.js");
        const { Organization }       = await import("../models/Organization.model.js");
        const now = new Date();
        const orgQuery = scopeOrgIDs ? { _id: { $in: scopeOrgIDs } } : {};
        const orgDocs = await Organization.find(orgQuery).select("leaveYearStart").lean();
        const orgWindowMap = new Map();
        for (const o of orgDocs) orgWindowMap.set(o._id.toString(), getLeaveYearWindow(o.leaveYearStart, now));

        // populate.match is one Mongo filter — must cover the widest window.
        // Per-org trimming happens during the in-memory per-employee loop below.
        let widestStart = null, widestEnd = null;
        for (const w of orgWindowMap.values()) {
            if (!widestStart || w.start < widestStart) widestStart = w.start;
            if (!widestEnd   || w.end   > widestEnd)   widestEnd   = w.end;
        }
        if (!widestStart) {
            const w = getLeaveYearWindow(null, now);
            widestStart = w.start; widestEnd = w.end;
        }

        // Paginate when the caller asks for it — same convention as HandleGetAllEmployees
        // (Admin.controller.js): by page, by limit, or both; unpaginated when neither is
        // sent, so existing callers keep getting the full set. At 3000+ employees this was
        // the worst-scaling endpoint in the app — every call built full leave-balance rows
        // for the WHOLE org, unbounded.
        const wantsPagination = !!(req.query.page || req.query.limit);
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 100;
        const totalEmployees = await Employee.countDocuments(query);

        // Get all employees for the organization hierarchy
        let employeesQuery = Employee.find(query)
            .populate({
                path: "leaveBalance.leaveType",
                select: "name description maxDays isPaid allocationMode accrualFrequency encashmentEnabled maxEncashableDays carryForwardPeriod"
            })
            .populate({
                path: "leaverequest",
                select: "leaveType startdate enddate status isHalfDay",
                // Superset at DB; re-filtered per employee's org (leaveApprovalMode) in memory below.
                match: { status: { $in: ON_LEAVE_STATUSES }, startdate: { $gte: widestStart, $lte: widestEnd } }
            })
            .populate("department", "name parentDepartment")
            .populate("designation", "name parentDesignation")
            .populate("jobGrade", "name level")
            // Needed for the page's "Organization" column — see the `organization` field
            // built into each row below. Without this, organizationID stays a raw ObjectId.
            .populate("organizationID", "name")
            .select("firstname lastname empCode email contactnumber department designation gender maritalStatus leaveBalance leaverequest compOffBalance organizationID leavePlanID joiningDate confirmationDate")
            .sort({ createdAt: -1 })
            .lean()

        let paginationObj = {
            total: totalEmployees,
            page: 1,
            limit: totalEmployees || 1,
            pages: 1
        };
        if (wantsPagination) {
            const skip = (page - 1) * limit;
            employeesQuery = employeesQuery.skip(skip).limit(limit);
            paginationObj = { total: totalEmployees, page, limit, pages: Math.ceil(totalEmployees / limit) };
        }
        const employees = await employeesQuery;
        await fillDeputedHostFields(employees)

        // Get all active leave types for ALL orgs in scope (parent + descendants)
        const leaveTypeQuery = scopeOrgIDs ? { organizationID: { $in: scopeOrgIDs }, isActive: true } : { isActive: true };
        const allLeaveTypes = await LeaveType.find(leaveTypeQuery).select("name description maxDays isPaid isHalfDay isCompOff leaveFor organizationID allocationMode accrualFrequency encashmentEnabled maxEncashableDays carryForwardPeriod eligibilityRule").lean()

        // Pre-fetch referenced LeavePlans so we can apply plan-membership filtering
        // and per-cohort maxDays overrides — mirrors the Admin Leaves Balances
        // endpoint so both pages agree on what each employee is entitled to.
        const referencedPlanIDs = [...new Set(employees.filter(e => e.leavePlanID).map(e => e.leavePlanID.toString()))]
        const planById = new Map()
        if (referencedPlanIDs.length > 0) {
            const { LeavePlan } = await import("../models/LeavePlan.model.js")
            const plans = await LeavePlan.find({ _id: { $in: referencedPlanIDs }, isActive: true }).lean()
            for (const p of plans) planById.set(p._id.toString(), p)
        }
        const { isEligibleAsOf } = await import("../utils/eligibilityResolver.js")

        // Pre-aggregate manual adjustments for visible employee × leaveType pairs
        const { sumAdjustmentsBulk: _sumAdjBulk, getAdjustmentsForPair: _getAdjPair } = await import("../utils/leaveAdjustmentEngine.js")
        const _adjMap = await _sumAdjBulk(
            employees.map(e => e._id),
            allLeaveTypes.map(lt => lt._id),
            new Date()
        )

        // Group leave types by org for per-employee lookup
        const leaveTypesByOrg = {};
        allLeaveTypes.forEach(lt => {
            const orgId = lt.organizationID?.toString();
            if (orgId) {
                if (!leaveTypesByOrg[orgId]) leaveTypesByOrg[orgId] = [];
                leaveTypesByOrg[orgId].push(lt);
            }
        });


        // Hierarchy-aware per-EMPLOYEE leaveApprovalMode resolver (group config cascades to
        // children). Derived from the employees actually in the result set, not from the
        // caller's scope — `allowedOrgIDs` is EMPTY for an Admin token, so keying off it meant
        // every employee silently fell back to the default approval mode on the Admin path.
        // Per-employee rather than per-org so a deputed employee is judged by the org that owns
        // their leave policy (`leavePolicyOrgID`), not by their home org.
        const onLeaveStatusesFor = await buildOnLeaveStatusResolverForEmployees(employees);

        // Process each employee's leave balances
        const employeesLeaveBalances = employees.map(employee => {
            const employeeGender = employee?.gender || null
            const employeeMaritalStatus = employee?.maritalStatus || null
            const empOrgId = employee.organizationID?._id?.toString() || employee.organizationID?.toString();
            const orgLeaveTypes = leaveTypesByOrg[empOrgId] || [];

            // Resolve this employee's plan-membership allow-list + per-type overrides
            const empPlan = employee.leavePlanID ? planById.get(employee.leavePlanID.toString()) : null
            const planAllowedIDs = empPlan
                ? new Set((empPlan.leaveTypes || []).map(e => e.leaveTypeID?.toString()).filter(Boolean))
                : null
            const empPlanOverrides = new Map()
            if (empPlan) {
                for (const e of (empPlan.leaveTypes || [])) {
                    if (e.leaveTypeID) empPlanOverrides.set(e.leaveTypeID.toString(), e)
                }
            }

            // Filter leave types based on plan membership, eligibility rules,
            // gender and marital status
            const filteredLeaveTypes = orgLeaveTypes.filter(leaveType => {
                // Plan-membership gate
                if (planAllowedIDs && !planAllowedIDs.has(leaveType._id?.toString())) return false

                // Eligibility-rule gate (waiting period / joining-date dependent)
                const planOverride = empPlanOverrides.get(leaveType._id?.toString()) || null
                if (!isEligibleAsOf(leaveType, employee, now, planOverride)) return false

                const leaveTypeName = (leaveType.name || "").toLowerCase()
                const isMaternity = leaveTypeName.includes("maternity")
                const isPaternity = leaveTypeName.includes("paternity")

                // Check if leaveFor matches employee's gender or is "All"
                const leaveForMatch = leaveType.leaveFor === "All" ||
                    leaveType.leaveFor === employeeGender ||
                    (!employeeGender && leaveType.leaveFor === "All")

                // For Maternity leave: only show if employee is Female AND Married
                if (isMaternity) {
                    return leaveForMatch && employeeGender === "Female" && employeeMaritalStatus === "Married"
                }

                // For Paternity leave: only show if employee is Male AND Married
                if (isPaternity) {
                    return leaveForMatch && employeeGender === "Male" && employeeMaritalStatus === "Married"
                }

                // For other leave types: show if leaveFor matches
                return leaveForMatch
            })

            // Calculate leave balances for each leave type
            const leaveBalances = filteredLeaveTypes.map(leaveType => {
                // Find balance entry for this leave type
                const balanceEntry = employee.leaveBalance?.find(
                    entry => entry.leaveType?._id?.toString() === leaveType._id.toString() ||
                        entry.leaveType?.toString() === leaveType._id.toString()
                )

                // Per-employee leave-year window — respects this org's leaveYearStart
                const empWindow = orgWindowMap.get(empOrgId) || getLeaveYearWindow(null, now)

                // Calculate taken days (approved leaves for this leave type, scoped to org's leave year)
                const approvedLeaves = (employee.leaverequest || []).filter(leave => {
                    if (!leave) return false // null entries from populate match filtering
                    const leaveTypeId = leave.leaveType?._id?.toString() || leave.leaveType?.toString()
                    if (leaveTypeId !== leaveType._id.toString() || !onLeaveStatusesFor(employee._id).includes(leave.status)) return false
                    const sd = new Date(leave.startdate)
                    return sd >= empWindow.start && sd <= empWindow.end
                })

                // Calculate total days taken using shared utility function
                // This ensures isHalfDay leaves count as 0.5 days consistently
                let takenDays = 0
                approvedLeaves.forEach(leave => {
                    const days = calculateLeaveDays(leave.startdate, leave.enddate, leave.isHalfDay)
                    takenDays += days
                })

                const baseTaken = balanceEntry ? (balanceEntry.taken || 0) : 0
                const openingBalance = balanceEntry ? (balanceEntry.openingBalance || 0) : 0
                const encashedDays = balanceEntry ? (balanceEntry.encashedDays || 0) : 0
                const totalTaken = baseTaken + takenDays
                // Apply plan override (per-cohort maxDays cap) if present
                const planOverride = empPlanOverrides.get(leaveType._id?.toString()) || null
                const ltForCalc = planOverride && planOverride.maxDaysOverride != null
                    ? { ...leaveType, maxDays: planOverride.maxDaysOverride }
                    : leaveType
                const allocated = getEffectiveGrant(ltForCalc, balanceEntry, employee, { planOverride })
                const adjustmentDays = _getAdjPair(_adjMap, employee._id, leaveType._id)
                const totalAllocation = openingBalance + allocated + adjustmentDays

                // Comp-Off types don't earn balance through the annual grant formula
                // above — they draw from Employee.compOffBalance, a separate scalar
                // credited by approved CompOffRequest submissions (extra days worked),
                // same as the self-service leaveBalanceList.js util. Without this
                // override, a Comp-Off row here always showed balance 0 (maxDays is 0
                // for these types), hiding a real, spendable balance from HR/Admin.
                const balance = leaveType.isCompOff
                    ? (employee.compOffBalance || 0)
                    : Math.max(0, totalAllocation - totalTaken - encashedDays)

                return {
                    leaveType: {
                        _id: leaveType._id,
                        name: leaveType.name,
                        description: leaveType.description,
                        maxDays: ltForCalc.maxDays,
                        isPaid: leaveType.isPaid,
                        isCompOff: !!leaveType.isCompOff,
                        allocationMode: leaveType.allocationMode || "lump-sum",
                        isHalfDay: leaveType.isHalfDay || false,
                        encashmentEnabled: leaveType.encashmentEnabled || false,
                        maxEncashableDays: leaveType.maxEncashableDays || 0
                    },
                    openingBalance,
                    manualTaken: baseTaken,
                    systemTaken: takenDays,
                    taken: totalTaken,
                    encashedDays,
                    adjustmentDays,
                    balance,
                    total: totalAllocation,
                    planOverrideApplied: !!planOverride
                }
            })

            return {
                employee: {
                    _id: employee._id,
                    firstname: employee.firstname,
                    lastname: employee.lastname,
                    empCode: employee.empCode,
                    email: employee.email,
                    contactnumber: employee.contactnumber || null,
                    department: employee.department?.name || employee.department?.toString() || "Not Specified",
                    designation: employee.designation?.name || employee.designation?.toString() || "Not Specified",
                    // EmployeeLeaveBalancesPage renders an "Organization" column off this
                    // exact key. It was missing here, so HR mode has been showing "N/A" in
                    // that column all along; adding it fixes HR and unblocks Admin folding.
                    organization: employee.organizationID?.name || "N/A",
                    compOffBalance: employee.compOffBalance || 0
                },
                leaveBalances: leaveBalances
            }
        })

        return res.status(200).json({
            success: true,
            message: "All employees leave balances retrieved successfully",
            data: employeesLeaveBalances,
            total: paginationObj.total,
            page: paginationObj.page,
            limit: paginationObj.limit,
            totalPages: paginationObj.pages,
            pagination: paginationObj
        })
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "Internal server error",
            error: error.message
        })
    }
}

/**
 * DELETE /api/v1/employee/leave-balances/reset
 * 
 * Resets (clears) leave balance entries from employees.
 * 
 * Query params (all optional):
 *   - organizationID : limit to a specific org (plus its descendants)
 *   - employeeID     : limit to a single employee (within the accessible org hierarchy)
 * 
 * If neither is supplied, resets all employees in the caller's org hierarchy.
 * HR/Admin only.
 */
export const HandleDeleteLeaveBalance = async (req, res) => {
    try {
        const { organizationID, employeeID } = req.query

        // --- Build allowed org list (caller's hierarchy + any explicit multi-org grant) ---
        const callerHierarchy = [...(await resolveScopedOrgIds(req))]

        // If a specific org is requested, verify it is accessible
        let targetOrgIDs = callerHierarchy
        if (organizationID) {
            if (req.Role !== "Admin" && !callerHierarchy.includes(organizationID.toString())) {
                return res.status(403).json({
                    success: false,
                    message: "You are not authorized to reset leave balances for the specified organization"
                })
            }
            // Also include descendants of the requested org
            const subDescendants = await fetchDescendantOrganizationIds(organizationID)
            targetOrgIDs = [organizationID.toString(), ...subDescendants]
        }

        // --- Build query ---
        const filter = (req.Role === "Admin" && !organizationID) ? {} : { organizationID: { $in: targetOrgIDs } }

        if (employeeID) {
            // Verify the employee belongs to an accessible org
            const emp = await Employee.findOne({ _id: employeeID }).select("organizationID").lean()
            if (!emp) {
                return res.status(404).json({ success: false, message: "Employee not found" })
            }
            if (req.Role !== "Admin" && !targetOrgIDs.includes(emp.organizationID.toString())) {
                return res.status(403).json({
                    success: false,
                    message: "You are not authorized to reset leave balance for this employee"
                })
            }
            filter._id = employeeID
        }

        // --- Reset leaveBalance array to empty ---
        const result = await Employee.updateMany(filter, { $set: { leaveBalance: [] } })

        logAction(
            req,
            "DELETE",
            "Employee",
            employeeID || req.ORGID,
            "Employee",
            { filter },
            { leaveBalance: [] },
            `Leave balances reset for ${result.modifiedCount} employee(s)` +
                (organizationID ? ` in org ${organizationID}` : "") +
                (employeeID ? ` (employee ${employeeID})` : "")
        )

        return res.status(200).json({
            success: true,
            message: `Leave balances reset successfully for ${result.modifiedCount} employee(s)`,
            modifiedCount: result.modifiedCount
        })
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "Internal server error",
            error: error.message
        })
    }
}

/**
 * PUT /api/v1/employee/:employeeID/leave-balance
 *
 * Allows HR to correct individual employee leave balance entries on-screen
 * (opening/adjustment values) without re-uploading a full Excel file.
 *
 * Body: { leaveAdjustments: [{ leaveTypeID, openingBalance, taken }], compOffBalance? }
 *   - openingBalance: days carried forward from previous year (or set at onboarding)
 *   - taken: manually-adjusted taken days (legacy/import adjustment, separate from system-tracked leaves)
 * HR/Admin only.
 */
export const HandleUpdateEmployeeLeaveBalance = async (req, res) => {
    try {
        const { employeeID } = req.params
        const { leaveAdjustments, compOffBalance, compOffReason } = req.body

        if (!employeeID || !mongoose.Types.ObjectId.isValid(employeeID)) {
            return res.status(400).json({ success: false, message: "Invalid employee ID" })
        }

        const employee = await Employee.findById(employeeID)
        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" })
        }

        // Org-scope check — HR is limited to their own org tree plus any explicit
        // multi-org grant. isOrgInScope is the shared choke point (Admin bypasses inside).
        if (!(await isOrgInScope(req, employee.organizationID))) {
            return res.status(403).json({ success: false, message: "Access denied" })
        }

        // Comp-Off balance can ALSO be credited automatically by payroll (see
        // utils/salaryEngine.js's Comp-Off auto-credit path) — this endpoint is the
        // OTHER way it moves: a raw manual override with no tie to actual worked days.
        // A reason is required whenever the number is genuinely changing, so a manual
        // override is never indistinguishable from a legitimate system credit after
        // the fact (see project_auto_leave_adjustment_balance_gap memory for why this
        // mattered on a real record).
        const oldCompOff = employee.compOffBalance || 0
        const newCompOffVal = (compOffBalance !== undefined && compOffBalance !== null)
            ? Math.max(0, Number(compOffBalance) || 0)
            : oldCompOff
        const compOffIsChanging = (compOffBalance !== undefined && compOffBalance !== null) && newCompOffVal !== oldCompOff
        if (compOffIsChanging && !String(compOffReason || "").trim()) {
            return res.status(400).json({ success: false, message: "A reason is required when manually changing Comp-Off Balance." })
        }

        // ── Approval gate ────────────────────────────────────────────────────
        // A literal system Admin is the top of the hierarchy — nobody to route an
        // approval to — so Admin edits always apply immediately. Every other editor
        // (any HR sub-role, or an Employee/Manager holding LEAVE_BALANCE_EDIT) is
        // gated IF the org has actually configured a LEAVE_BALANCE_ADJUSTMENT
        // workflow — same opt-in, zero-blast-radius convention as LEAVE_REQUEST.
        // See project_leave_balance_override_approval_PLANNED memory for why this
        // exists (an HR-Admin's unsupervised Comp-Off override with no oversight).
        if (!req.AdminId) {
            const { findActiveWorkflow, initiateWorkflow } = await import("../utils/workflowEngine.js")
            const activeWorkflow = await findActiveWorkflow(employee.organizationID, 'LEAVE_BALANCE_ADJUSTMENT')

            if (activeWorkflow) {
                const requesterModel = req.HRid ? 'HumanResources' : 'Employee'
                const requesterID = req.HRid || req.EMid

                const normalizedAdjustments = Array.isArray(leaveAdjustments)
                    ? leaveAdjustments
                        .filter(adj => adj.leaveTypeID && mongoose.Types.ObjectId.isValid(adj.leaveTypeID))
                        .map(adj => ({
                            leaveTypeID: adj.leaveTypeID,
                            openingBalance: Math.max(0, Number(adj.openingBalance) || 0),
                            taken: Math.max(0, Number(adj.taken) || 0)
                        }))
                    : []

                const request = await LeaveBalanceAdjustmentRequest.create({
                    employeeID: employee._id,
                    organizationID: employee.organizationID,
                    requestedByID: requesterID,
                    requestedByModel: requesterModel,
                    leaveAdjustments: normalizedAdjustments,
                    previousLeaveAdjustments: employee.leaveBalance.map(lb => ({
                        leaveTypeID: lb.leaveType, openingBalance: lb.openingBalance, taken: lb.taken
                    })),
                    compOffBalance: (compOffBalance !== undefined && compOffBalance !== null) ? newCompOffVal : null,
                    previousCompOffBalance: oldCompOff,
                    compOffReason: compOffReason?.trim() || '',
                })

                const workflowInstance = await initiateWorkflow({
                    event: 'LEAVE_BALANCE_ADJUSTMENT',
                    orgId: employee.organizationID,
                    targetId: request._id,
                    targetModel: 'LeaveBalanceAdjustmentRequest',
                    requesterId: requesterID,
                    requesterModel
                })

                if (workflowInstance) {
                    request.workflowInstanceID = workflowInstance._id
                    await request.save()

                    logAction(
                        req,
                        "UPDATE",
                        "Employee",
                        employee._id,
                        "Employee",
                        {},
                        {},
                        `Leave balance adjustment for employee ${employee.empCode || employee._id} submitted for approval (pending) — request ${request._id}`
                    )

                    return res.status(200).json({
                        success: true,
                        pending: true,
                        message: "Change submitted for approval. It will apply once approved.",
                        workflowInstanceID: workflowInstance._id
                    })
                }

                // Extremely rare race — the workflow was deactivated between the check
                // above and initiateWorkflow's own lookup. Don't leave an orphaned,
                // un-routed Pending request sitting in nobody's inbox; drop it and fall
                // through to the immediate-apply path below, same as "no workflow configured".
                await LeaveBalanceAdjustmentRequest.deleteOne({ _id: request._id })
            }
        }

        // Apply leave type adjustments
        // Only `taken` is updated — this is the manual/opening portion of taken days.
        // `balance` in DB is an allocation snapshot (set by bulk import); we leave it untouched
        // so we don't corrupt existing import data. The view always recomputes available
        // balance as: maxDays - (taken_in_DB + systemTakenFromLeaveRequests).
        if (Array.isArray(leaveAdjustments)) {
            for (const adj of leaveAdjustments) {
                if (!adj.leaveTypeID || !mongoose.Types.ObjectId.isValid(adj.leaveTypeID)) continue
                const taken = Math.max(0, Number(adj.taken) || 0)
                const openingBal = Math.max(0, Number(adj.openingBalance) || 0)
                const existing = employee.leaveBalance.find(
                    lb => lb.leaveType?.toString() === adj.leaveTypeID
                )
                if (existing) {
                    existing.taken = taken
                    existing.openingBalance = openingBal
                    // Do NOT touch existing.balance — it's the allocation snapshot from import
                } else {
                    employee.leaveBalance.push({ leaveType: adj.leaveTypeID, openingBalance: openingBal, taken, balance: 0 })
                }
            }
        }

        // Apply comp-off balance if provided
        if (compOffBalance !== undefined && compOffBalance !== null) {
            employee.compOffBalance = newCompOffVal
        }

        await employee.save()

        logAction(
            req,
            "UPDATE",
            "Employee",
            employee._id,
            "Employee",
            { compOffBalance: oldCompOff },
            { compOffBalance: newCompOffVal, leaveAdjustments },
            compOffIsChanging
                ? `Leave balances manually adjusted for employee ${employee.empCode || employee._id} — Comp-Off ${oldCompOff} -> ${newCompOffVal}, reason: ${compOffReason.trim()}`
                : `Leave balances manually adjusted for employee ${employee.empCode || employee._id}`
        )

        return res.status(200).json({
            success: true,
            message: "Leave balances updated successfully"
        })
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "Internal server error",
            error: error.message
        })
    }
}

// ---------------------------------------------------------------------------
// Employment History (Rejoin lifecycle) — walks the previousSpellEmployeeID chain
// backward from the given employee, returning each prior spell's org/designation/
// joined-left dates. A rejoin links forward (new doc -> old doc); no chain exists for
// an employee who has never rejoined, so an empty array is the normal/common response.
// Bounded to 10 hops as a defensive safety cap against a circular/corrupted chain, not
// a business rule — no real rejoin history should ever be that deep.
// ---------------------------------------------------------------------------
export const HandleGetEmploymentHistory = async (req, res) => {
    try {
        const { employeeId } = req.params
        if (!mongoose.Types.ObjectId.isValid(employeeId)) {
            return res.status(400).json({ success: false, message: "Invalid employee ID" })
        }

        const startEmp = await Employee.findById(employeeId).select("organizationID").lean()
        if (!startEmp) return res.status(404).json({ success: false, message: "Employee not found" })
        if (!(await isOrgInScope(req, startEmp.organizationID))) {
            return res.status(403).json({ success: false, message: "You are not authorized to view this employee's history." })
        }

        const spells = []
        // The EmploymentSpell record for a given prior spell is keyed on the NEWER employee
        // (the one whose previousSpellEmployeeID points AT that prior spell) — never on the
        // prior spell's own _id. Tracked alongside the walk so each spells[] entry can be
        // paired with the right EmploymentSpell doc in one bulk fetch after the loop.
        const spellKeysNeeded = []
        let currentId = employeeId
        let newerHopId = employeeId
        const seen = new Set()
        for (let hop = 0; hop < 10 && currentId; hop++) {
            const idKey = currentId.toString()
            if (seen.has(idKey)) break // circular chain guard
            seen.add(idKey)

            const emp = await Employee.findById(currentId)
                .select("firstname lastname empCode organizationID designation joiningDate lastWorkingDay relievingDate resignationDate exitReason previousSpellEmployeeID status")
                .populate("organizationID", "name")
                .populate("designation", "name")

            if (!emp) break
            if (idKey !== employeeId.toString()) {
                spells.push({
                    employeeID: emp._id,
                    empCode: emp.empCode,
                    organization: emp.organizationID ? { _id: emp.organizationID._id, name: emp.organizationID.name } : null,
                    designation: emp.designation ? { _id: emp.designation._id, name: emp.designation.name } : null,
                    joiningDate: emp.joiningDate,
                    leftOn: exitDateOf(emp),
                    exitReason: emp.exitReason || null,
                    rejoinPolicy: null,   // filled in below if an EmploymentSpell record exists
                    priorTenureDays: null,
                })
                spellKeysNeeded.push(newerHopId)
            }
            newerHopId = emp._id
            currentId = emp.previousSpellEmployeeID || null
        }

        if (spellKeysNeeded.length) {
            const spellDocs = await EmploymentSpell.find({ employeeID: { $in: spellKeysNeeded } })
                .select("employeeID rejoinPolicy priorTenureDays")
                .lean()
            const byNewerEmployeeId = new Map(spellDocs.map(s => [s.employeeID.toString(), s]))
            spells.forEach((spell, i) => {
                const rec = byNewerEmployeeId.get(spellKeysNeeded[i].toString())
                if (rec) {
                    spell.rejoinPolicy = rec.rejoinPolicy
                    spell.priorTenureDays = rec.priorTenureDays
                }
            })
        }

        return res.status(200).json({ success: true, data: spells })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}