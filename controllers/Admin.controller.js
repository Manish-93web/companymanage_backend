import crypto from "crypto";
import mongoose from "mongoose";
import XLSX from "xlsx";
import { Admin } from "../models/Admin.model.js";
import { Organization } from "../models/Organization.model.js"
import NotificationService from "../utils/NotificationService.js";
import { storeImageIfInline } from "../utils/mediaUpload.js";
import { OrganizationHierarchy } from "../models/OrganizationHierarchy.model.js"
import OrganizationType from "../models/OrganizationType.model.js"
import { HumanResources } from "../models/HR.model.js"
import { Employee } from "../models/Employee.model.js"
import { Attendance } from "../models/Attendance.model.js"
import { Salary } from "../models/Salary.model.js"
import { SalarySet } from "../models/SalarySet.model.js"
import { GenerateRequest, DEVICE_REQUEST_TITLES } from "../models/GenerateRequest.model.js"
import { Leave } from "../models/Leave.model.js"
import { LeaveType } from "../models/LeaveType.model.js"
import { Holiday } from "../models/Holiday.model.js"
import { Notice } from "../models/Notice.model.js"
import { Department } from "../models/Department.model.js"
import { Designation } from "../models/Designation.model.js"
import { Incentive } from "../models/Incentive.model.js"
import { createIncentivesForType } from "./Incentive.controller.js"
import { ON_LEAVE_STATUSES, buildOnLeaveStatusResolver } from "../utils/leaveStatus.js"
import { resolveGraceBandConfig, resolveDayBandStatus, bandCycleFloor } from "../utils/graceBands.js"
import { validateWeeklyOffRules, buildWeeklyOffVersionUpdate } from "../utils/weeklyOffs.js"

// Merge a grace-band statusMark ('Half-Day'/'Absent') into a grid status
// ('Half Day' with a space vocabulary). More-severe wins; leaves overrides alone.
const applyBandStatusMark = (currentStatus, statusMark) => {
    if (!statusMark) return currentStatus;
    if (!['Present', 'Half Day', 'Absent'].includes(currentStatus)) return currentStatus;
    const sev = { 'Present': 0, 'Half Day': 1, 'Absent': 2 };
    const markLocal = statusMark === 'Half-Day' ? 'Half Day' : 'Absent';
    return sev[markLocal] > sev[currentStatus] ? markLocal : currentStatus;
};
import { checkEmployeeDuplicates, resolveRefByName, buildEmployeeDoc, DEFAULT_TEMP_PASSWORD, normalizeExtendedProfile, findIgnoredImportColumns, findUnknownColumns, findMissingEmployeeFields, ORGANIZATION_IMPORT_KNOWN_COLUMNS, SALARYSET_IMPORT_KNOWN_COLUMNS, LEAVETYPE_IMPORT_KNOWN_COLUMNS } from "../utils/employeeFactory.js"
import { createOrgEntity, normalizeKey, normalizeName } from "../utils/orgEntityFactory.js"
import { buildOrgDefaultsFromPlan, resolveRootOrgForPlan } from "../utils/planDefaults.js"
import { generateTenantCode } from "../utils/tenantCode.js"
import { WorkingHours } from "../models/WorkingHours.model.js"
import { ShiftSchedule } from "../models/ShiftSchedule.model.js"
import { EmployeeShift } from "../models/EmployeeShift.model.js"
import { assignPoliciesForNewEmployee } from "../utils/policyUtils.js"
import bcrypt from 'bcrypt'
import { SendResetPasswordConfimation } from "../mailtrap/emails.js"
import { GenerateVerificationToken } from "../utils/generateverificationtoken.js"
import { calculateSalaryStructure } from "../utils/salaryEngine.js"
import { SendVerificationEmail } from "../mailtrap/emails.js"
import { calculateLeaveDays } from "../utils/leaveCalculations.js"
import { resolveLeavePlanForEmployee } from "../utils/leavePlanResolver.js"
import { computeModel2Available } from "../utils/leaveBalanceCore.js"
import { EmploymentSpell } from "../models/EmploymentSpell.model.js"
import { computeTenureDays } from "../utils/employmentSpellResolver.js"
import { exitDateOf } from "../utils/statutoryReportUtils.js"
import { getEffectiveGrant } from "../utils/leaveProRata.js"
import { fetchLocationName, forwardGeocode } from "../utils/geocoding.js"
import { assignOwnerRole, findOwnerRole } from "../utils/ownerAssignment.js"
import { getModel } from "../utils/modelRegistry.js"
import { fetchDescendantOrganizationIds, fetchAncestorOrganizationIds, fetchEntireTreeIds, resolveInheritedOrgFlag, clearHierarchyCache } from "../utils/hierarchy.js"
import { resolveScopedOrgIds, resolveListOrgIds, guardOrgScope, isOrgInScope } from "../utils/orgScopeGuard.js"
import { syncLinkedEmployeeFromHR, syncLinkedHRFromEmployee } from "../utils/hrEmployeeLinkSync.js"
import { computeSalaryListMeta, SALARY_LINE_DISPLAY_FIELDS } from "../utils/salaryListMeta.js"
import { validateReportingManagers, validateMatrixManagers, requiresCrossOrgApproval, clearCrossOrgApprovalCache } from "../utils/reportingManagerValidator.js"
import { CrossOrgApproval } from "../models/CrossOrgApproval.model.js"
import { validateParentEntity, buildDepartmentPath, buildDesignationPath } from "../utils/hierarchyHelpers.js"
import { validateOrgMove } from "../utils/orgEntityMove.js"
import { JobGrade } from "../models/JobGrade.model.js"
import { logAction } from "../utils/logger.js"
import { SidebarConfig } from "../models/SidebarConfig.model.js"
import { generateEmployeeCode, renumberOrganizationEmployees, buildSampleCode } from "../utils/empCodeGenerator.js"
import { applyAssignmentRulesToUser, recalculateFlattenedPermissions } from "../utils/authUtils.js"
import { ORG_STATUS, ORG_SUSPENSION_POLICY, DEPUTATION_APPROVAL_MODES, PUNCH_MODE_INHERIT, DEFAULT_PUNCH_MODE } from "../config/enums.js"
import { normalizePunchModeCell } from "../utils/attendancePolicy.js"
import { Plan } from "../models/Plan.model.js"
import { memoryCache } from "../utils/cache.js"
import { PermissionAssignment } from "../models/PermissionAssignment.model.js"
import { Role } from "../models/Role.model.js"
import { FEATURE_REGISTRY } from "../config/planRegistry.js"
import { resolvePlanForOrg, planFeature, planFeatureDefault } from "../utils/planDefaults.js"
import { getModuleToggle, getByPath } from "../utils/orgFeatureToggles.js"
import { applyEmployeeListFilters } from "../utils/employeeListFilters.js"
import { deputedInEmployeeIDs, resolveAssignmentsBulk, resolveAssignment } from "../utils/assignmentResolver.js"
import { applyDeputationVisibility, fillDeputedHostFields } from "../utils/deputationVisibility.js"

/**
 * Generates a tenantCode from the org name.
 * Takes the first letter of each word (up to 4 words), uppercased, max 8 chars.
 * e.g. "Tata Motors Limited" → "TML", "Acme Corp" → "AC"
 * If the generated code is taken, appends a numeric suffix.
 * Throws if name has no alphanumeric characters.
 */
/**
 * Checks maxEmployees limit for an org's root tenant.
 * Returns { allowed: true } or { allowed: false, limit, current, available }
 * addingCount = how many employees are about to be added (default 1)
 */
const checkEmployeeLimit = async (organizationID, addingCount = 1) => {
    // Walk up to find root org (which holds the seat limit)
    const ancestorIds = await fetchAncestorOrganizationIds(organizationID)
    let rootOrg = null

    const self = await Organization.getCachedById(organizationID)
    if (self?.isRootOrg) {
        rootOrg = self
    } else {
        for (const aid of ancestorIds) {
            const a = await Organization.getCachedById(aid)
            if (a?.isRootOrg) { rootOrg = a; break }
        }
    }

    // No root found or no limit set — unlimited
    const limit = rootOrg?.maxEmployees ?? null
    if (limit === null) return { allowed: true }

    // Count all active employees across the entire org tree under root
    const rootId = rootOrg._id
    const rootDescendants = await fetchDescendantOrganizationIds(rootId)
    const allOrgIds = [rootId, ...rootDescendants]

    const current = await Employee.countDocuments({
        organizationID: { $in: allOrgIds },
        status: 'Active'
    })

    if (current + addingCount > limit) {
        return { allowed: false, limit, current, available: Math.max(0, limit - current) }
    }
    return { allowed: true }
}

// Helper function to calculate total working hours from logs
const calculateTotalWorkingHours = (logs) => {
    if (!logs || logs.length === 0) return 0;

    let totalMinutes = 0;
    logs.forEach(log => {
        if (log.checkIn && log.checkOut) {
            const diff = new Date(log.checkOut) - new Date(log.checkIn);
            totalMinutes += diff / (1000 * 60); // Convert to minutes
        }
    });

    return Math.round(totalMinutes / 60 * 100) / 100; // Round to 2 decimal places
};

// Helper function to get FILO (First In Last Out) times from logs
const getFILOTimes = (logs) => {
    if (!logs || logs.length === 0) {
        return {
            firstCheckIn: null,
            lastCheckOut: null,
            hasActiveSession: false
        };
    }

    // Sort logs by check-in time to get first and last
    const sortedLogs = [...logs].sort((a, b) => new Date(a.checkIn) - new Date(b.checkIn));
    
    // First check-in is the earliest check-in time
    const firstCheckIn = sortedLogs[0]?.checkIn || null;
    
    // Check if there's any active session (log without check-out)
    const hasActiveSession = logs.some(log => !log.checkOut);
    
    // Last check-out is the latest check-in time (only if all sessions are closed)
    let lastCheckOut = null;
    if (!hasActiveSession) {
        const logsWithCheckOut = logs.filter(log => log.checkOut);
        if (logsWithCheckOut.length > 0) {
            lastCheckOut = logsWithCheckOut.reduce((latest, log) => {
                return new Date(log.checkOut) > new Date(latest) ? log.checkOut : latest;
            }, logsWithCheckOut[0].checkOut);
        }
    }

    return {
        firstCheckIn,
        lastCheckOut,
        hasActiveSession
    };
};

// Helper function to normalize date to UTC Noon to avoid timezone shifts
const normalizeDate = (date) => {
    const d = new Date(date);
    // Create UTC date at 12:00:00 to be safe from any TZ shifts
    // Use the LOCAL Y/M/D from the input (assuming input was meant for that local day)
    return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0));
};

// Lenient date coercion for import rows: empty → null, invalid → null (so a bad
// cell never throws a Mongoose CastError and silently fails the whole employee row).
const parseDateValueLoose = (v) => {
    if (v === undefined || v === null || String(v).trim() === "") return null;
    const d = new Date(v);
    return isNaN(d.getTime()) ? null : d;
};

const parseImportBool = (v) => {
    if (typeof v === "boolean") return v;
    if (typeof v === "number") return v === 1;
    if (typeof v === "string") { const s = v.trim().toLowerCase(); return s === "true" || s === "yes" || s === "1"; }
    return !!v;
};

// Extra SalarySet fields an import row MAY carry (tax / statutory-base / category).
// Only sets a field when its column is present — rows without them behave as before.
// Shared by the bulk salary-set import and the master-onboarding SalarySets sheet.
const salarySetImportExtras = (row = {}) => {
    const out = {};
    if (row.taxability && ["Taxable", "NonTaxable", "PartiallyTaxable"].includes(row.taxability)) out.taxability = row.taxability;
    if (row.taxSection) out.taxSection = String(row.taxSection).trim();
    if (row.taxExemptionLimit !== undefined && row.taxExemptionLimit !== "") out.taxExemptionLimit = Number(row.taxExemptionLimit) || null;
    if (row.includeInPFBase !== undefined && row.includeInPFBase !== "") out.includeInPFBase = parseImportBool(row.includeInPFBase);
    if (row.includeInESIBase !== undefined && row.includeInESIBase !== "") out.includeInESIBase = parseImportBool(row.includeInESIBase);
    if (row.includeInGratuityBase !== undefined && row.includeInGratuityBase !== "") out.includeInGratuityBase = parseImportBool(row.includeInGratuityBase);
    if (row.includeInBonusBase !== undefined && row.includeInBonusBase !== "") out.includeInBonusBase = parseImportBool(row.includeInBonusBase);
    if (row.category && ["Basic", "Allowance", "Reimbursement", "StatutoryDeduction", "OtherDeduction", "Bonus", "Perquisite", "Other"].includes(row.category)) out.category = row.category;
    return out;
};

// Extra LeaveType fields an import row MAY carry (carry-forward / accrual / encashment /
// comp-off / eligibility). Shared by the bulk leave-type import and master onboarding.
// `isPaid` is the CALLER's already-resolved boolean (both call sites compute it identically
// right before calling this) — re-deriving it here from row.isPaid with a second parser risked
// disagreeing with the caller's own value on an edge-case input (e.g. "yes"/"1").
const leaveTypeImportExtras = (row = {}, isPaid = true) => {
    const out = {};
    if (row.maxCarryForward !== undefined && row.maxCarryForward !== "") out.maxCarryForward = Number(row.maxCarryForward) || 0;
    if (row.carryForwardPeriod && ["January-December", "April-March", "July-June", "October-September"].includes(row.carryForwardPeriod)) out.carryForwardPeriod = row.carryForwardPeriod;
    if (row.isCompOff !== undefined && row.isCompOff !== "") out.isCompOff = parseImportBool(row.isCompOff);
    if (row.allocationMode && ["lump-sum", "pro-rata", "accrual"].includes(row.allocationMode)) out.allocationMode = row.allocationMode;
    if (row.accrualFrequency && ["monthly", "quarterly"].includes(row.accrualFrequency)) out.accrualFrequency = row.accrualFrequency;
    // Can't encash days from an unpaid (uncapped) leave type — mirrors the manual LeaveType
    // form's guard (LeaveType.controller.js). Forced false regardless of the sheet's own
    // column when the row is unpaid.
    if (isPaid && row.encashmentEnabled !== undefined && row.encashmentEnabled !== "") out.encashmentEnabled = parseImportBool(row.encashmentEnabled);
    else if (!isPaid) out.encashmentEnabled = false;
    if (row.maxEncashableDays !== undefined && row.maxEncashableDays !== "") out.maxEncashableDays = Number(row.maxEncashableDays) || 0;
    const er = {};
    if (row.eligibilityEnabled !== undefined && row.eligibilityEnabled !== "") er.enabled = parseImportBool(row.eligibilityEnabled);
    if (row.eligibilityAnchorField) er.anchorField = String(row.eligibilityAnchorField).trim();
    if (row.eligibilityOffsetValue !== undefined && row.eligibilityOffsetValue !== "") er.offsetValue = Number(row.eligibilityOffsetValue) || 0;
    if (row.eligibilityOffsetUnit) er.offsetUnit = String(row.eligibilityOffsetUnit).trim();
    if (Object.keys(er).length) out.eligibilityRule = er;
    return out;
};

// Create Organization
// Normalize + validate an incoming biometricConfig payload for an org. On first-enable it
// generates the per-org webhook deviceKey; on update `existing` (the stored config) preserves
// the previously-generated key and any values the caller omitted.
const sanitizeBiometricConfig = (input = {}, existing = {}) => {
    const cfg = {
        enabled: !!input.enabled,
        protocol: ['Webhook', 'ADMS', 'Both'].includes(input.protocol) ? input.protocol : (existing.protocol || 'Webhook'),
        punchMode: ['CheckInOnly', 'CheckInAndOut'].includes(input.punchMode) ? input.punchMode : (existing.punchMode || 'CheckInAndOut'),
        enforceWorkingHours: input.enforceWorkingHours !== undefined ? !!input.enforceWorkingHours : !!existing.enforceWorkingHours,
        dedupeSeconds: Number.isFinite(+input.dedupeSeconds) ? Math.max(0, +input.dedupeSeconds) : (existing.dedupeSeconds ?? 60),
        allowGroupPunch: input.allowGroupPunch !== undefined ? !!input.allowGroupPunch : !!existing.allowGroupPunch,
        faceCapture: ['off', 'optional', 'required'].includes(input.faceCapture) ? input.faceCapture : (existing.faceCapture || 'optional'),
        deviceKey: existing.deviceKey || input.deviceKey || null,
        // Match incoming rows to existing ones by serial to preserve their _id and lastSeenAt —
        // both are server-managed (set only by the device ingest path, never by this admin form),
        // so the client's copy is just a stale snapshot from whenever the edit dialog was opened
        // and must never overwrite live tracking state on an unrelated save.
        devices: Array.isArray(input.devices)
            ? input.devices.map(d => {
                const serial = (d.serial || '').trim()
                const prev = (existing.devices || []).find(e => e.serial === serial)
                return {
                    ...(prev?._id && { _id: prev._id }),
                    serial,
                    name: (d.name || '').trim(),
                    location: (d.location || '').trim(),
                    lat: d.lat || null,
                    lng: d.lng || null,
                    lastSeenAt: prev?.lastSeenAt || null,
                }
            }).filter(d => d.serial)
            : (existing.devices || []),
    }
    // Generate a webhook secret the first time the integration is turned on.
    if (cfg.enabled && !cfg.deviceKey) cfg.deviceKey = crypto.randomUUID()
    return cfg
}

// Attendance status colour overrides — whitelist of scheduler/heatmap codes.
// Keep in sync with frontend src/utils/attendanceHelper.js DEFAULT_ATTENDANCE_STATUS_HEX.
const ATTENDANCE_COLOR_CODES = ['P', 'A', 'H', 'OH', 'WO', 'HWO', 'L', 'HD', 'WFH', 'OD', 'CW', 'CO', 'MI', 'LATE', 'EX', 'NE']
// Validates + normalizes the attendanceStatusColors payload (nested object, never
// dotted keys — express-mongo-sanitize strips those). Returns:
//   undefined → field not sent, leave the org untouched
//   object    → validated map to store wholesale (empty {} clears all overrides)
//   null      → invalid payload, caller responds 400
const sanitizeAttendanceStatusColors = (input) => {
    if (input === undefined) return undefined
    if (input === null) return {}
    if (typeof input !== 'object' || Array.isArray(input)) return null
    const out = {}
    for (const code of ATTENDANCE_COLOR_CODES) {
        const v = input[code]
        if (v === undefined || v === null || v === '') continue // unset → inherit from parent chain
        if (typeof v !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(v.trim())) return null
        out[code] = v.trim().toLowerCase()
    }
    return out
}

export const HandleCreateOrganization = async (req, res) => {
    try {
        const {
            name, shortName, description, OrganizationURL, OrganizationMail, gstNo, Address,
            orgType, parentOrganizationID, location, attendanceConfig, visitReportConfig,
            allowCrossOrgManagers, requireCrossOrgApproval,
            // Group-wide employee-code uniqueness (tri-state: true/false/null=inherit)
            enforceGroupUniqueEmpCodes,
            // Deputed-employee salary/PII visibility for a host org (tri-state, DEPUTATION.md §7.1)
            showDeputedSalaryToHost,
            // Deputation approval workflow (tri-state, DEPUTATION.md §6, Phase 3)
            deputationApprovalMode,
            // WhatsApp channel master toggle (gates all WhatsApp notifications for this org)
            whatsappEnabled,
            // Biometric-machine attendance integration (nested config object)
            biometricConfig,
            // Per-org feature toggles (also seeded from the org's Plan at onboard).
            // All of these now live in featuresConfig.moduleToggles — see utils/orgFeatureToggles.js.
            auditEnabled, visitTrackingEnabled,
            autoTravelClaimEnabled, idleTrackingAlertsEnabled, liveTrackingModuleEnabled,
            recruitmentEnabled, autoConvertHiredToEmployee, kickoffProbation,
            // Shift Management module master switch
            shiftsEnabled,
            // Letters & Documents, Reports, Loans & Advance, Appraisal & KPI, Executive
            // Insights module master switches (all bucket-only, no legacy field)
            lettersModuleEnabled, reportsModuleEnabled, loansModuleEnabled, appraisalModuleEnabled,
            executiveInsightsEnabled,
            // Group A — Multi-tenant
            tenantCode, isRootOrg,
            // Group B — Legal
            PAN, TAN, CIN, businessType,
            // Group C — Fiscal
            fiscalYearStart, leaveYearStart, payrollCycleDate, payrollAutoTrueUp, currency, timezone,
            // Group D — Branding
            logo, website, phone, brandLogo, brandPrimary, defaultTheme,
            attendanceStatusColors,
            // Group E — Profile
            industry, foundedYear, orgSize,
            // Group F — HR Defaults
            defaultProbationDays, defaultNoticePeriodDays,
            // Group G — Subscription
            plan, status, maxEmployees, trialEndsAt, subscriptionExpiresAt,
            maxHierarchyDepth, maxGroupCompanies,
            // Suspension
            suspensionPolicy
        } = req.body

        // Brand fields validation (mirror HandleUpdateOrganization so a fresh org keeps its
        // logo/colour on the FIRST save — previously these were silently dropped on create).
        if (brandLogo !== undefined) {
            if (typeof brandLogo !== "string") {
                return res.status(400).json({ success: false, message: "brandLogo must be a string (URL or data-URI)." })
            }
            if (brandLogo.length > 300 * 1024) {
                return res.status(413).json({ success: false, message: "Brand logo too large. Use an image under 200KB or paste an external URL." })
            }
            const looksValid = brandLogo === ""
                || /^https?:\/\//i.test(brandLogo)
                || /^data:image\/(png|jpe?g|svg\+xml|webp|gif);base64,/i.test(brandLogo)
                || brandLogo.startsWith("/uploads/")
                || brandLogo.includes("/api/v1/media?")
            if (!looksValid) {
                return res.status(400).json({ success: false, message: "brandLogo must be empty, an http(s) URL, or a data:image/* URI." })
            }
        }
        if (brandPrimary !== undefined && brandPrimary !== "" && !/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(String(brandPrimary).trim())) {
            return res.status(400).json({ success: false, message: "brandPrimary must be a hex color (e.g. #3b82f6) or empty." })
        }
        const statusColorsDoc = sanitizeAttendanceStatusColors(attendanceStatusColors)
        if (statusColorsDoc === null) {
            return res.status(400).json({ success: false, message: "attendanceStatusColors must map status codes (P, A, MI, …) to 6-digit hex colors like #22c55e." })
        }

        if (!name || !description || !OrganizationURL || !OrganizationMail) {
            return res.status(400).json({ success: false, message: "Name, description, OrganizationURL, and OrganizationMail are required" })
        }

        // Check if organization already exists (Only check name)
        const existingOrg = await Organization.findOne({ name: name })
        if (existingOrg) {
            return res.status(400).json({ success: false, message: "Organization with this name already exists" })
        }

        // tenantCode: use provided value or auto-generate; validate uniqueness if manually provided
        let resolvedTenantCode = null
        const isRoot = isRootOrg === true || isRootOrg === 'true'
        if (isRoot || tenantCode) {
            if (tenantCode) {
                const normalized = tenantCode.toUpperCase().trim()
                const taken = await Organization.findOne({ tenantCode: normalized })
                if (taken) {
                    return res.status(400).json({ success: false, message: `Tenant code '${normalized}' is already in use.` })
                }
                resolvedTenantCode = normalized
            } else {
                resolvedTenantCode = await generateTenantCode(name)
            }
        }

        // Hierarchy depth limit check
        if (parentOrganizationID) {
            const parentOrg = await Organization.findById(parentOrganizationID).select("_id isRootOrg parentOrganization maxHierarchyDepth")
            if (parentOrg) {
                // Walk up to root to find maxHierarchyDepth and current depth
                const ancestorIds = await fetchAncestorOrganizationIds(parentOrganizationID)
                // depth of new org = ancestors of parent + 1 (parent itself) + 1 (new org)
                const newOrgDepth = ancestorIds.length + 1

                // Find root org to check its limit
                let rootOrg = parentOrg.isRootOrg ? parentOrg : null
                if (!rootOrg && ancestorIds.length > 0) {
                    for (const aid of ancestorIds) {
                        const a = await Organization.findById(aid).select("isRootOrg maxHierarchyDepth")
                        if (a && a.isRootOrg) { rootOrg = a; break; }
                    }
                }
                const depthLimit = rootOrg?.maxHierarchyDepth ?? null
                if (depthLimit !== null && newOrgDepth > depthLimit) {
                    return res.status(400).json({
                        success: false,
                        code: 'HIERARCHY_DEPTH_EXCEEDED',
                        message: `Hierarchy depth limit of ${depthLimit} level(s) exceeded. This organization would be at depth ${newOrgDepth}. Ask your SAINT administrator to increase the limit.`,
                        currentLimit: depthLimit,
                        newOrgDepth
                    })
                }

                // Group-company COUNT limit check (held on the root org).
                // Counts how many companies already exist under the root tree; the new
                // child must not push the total past root.maxGroupCompanies.
                const groupLimit = rootOrg?.maxGroupCompanies ?? null
                if (groupLimit !== null && rootOrg?._id) {
                    const existingDescendants = await fetchDescendantOrganizationIds(rootOrg._id)
                    // currentChildCount = all orgs under root EXCLUDING the root itself
                    const currentChildCount = existingDescendants.length
                    if (currentChildCount + 1 > groupLimit) {
                        return res.status(400).json({
                            success: false,
                            code: 'GROUP_COMPANY_LIMIT_EXCEEDED',
                            message: `Group company limit of ${groupLimit} reached. This group already has ${currentChildCount} company(ies). Ask your SAINT administrator to increase the limit.`,
                            currentLimit: groupLimit,
                            currentChildCount
                        })
                    }
                }
            }
        }

        // Handle orgType - if not provided, find Standalone type
        let orgTypeId = orgType;
        if (!orgTypeId) {
            const standaloneType = await OrganizationType.findOne({ slug: "standalone" });
            if (standaloneType) {
                orgTypeId = standaloneType._id;
            } else {
                return res.status(400).json({ success: false, message: "Default Standalone organization type not found. Please contact administrator." });
            }
        }

        // Plan is a TENANT-level entitlement on the root org. A child with no explicit
        // plan inherits the head-office's plan (so it's "automatically Pro" under a Pro group).
        let effectivePlan = plan
        if (!effectivePlan && parentOrganizationID) {
            const root = await resolveRootOrgForPlan(parentOrganizationID)
            effectivePlan = root?.plan
        }
        // Seed plan defaults (features/limits/trial/suspension) from the resolved Plan.
        // Spread FIRST so any explicit value from the request body overrides the plan default.
        const templateDefaults = await buildOrgDefaultsFromPlan(effectivePlan)

        // Build attendanceConfig field-by-field (mirror HandleUpdateOrganization) instead of taking
        // the payload wholesale — so a partial payload from any caller can't wipe sub-fields to
        // schema defaults. Core two fields keep their historical create defaults; the rest are only
        // set when provided (omitted → mongoose applies the model's schema defaults).
        const acInput = attendanceConfig || {}
        const attendanceConfigDoc = {
            maxDistanceMeters: acInput.maxDistanceMeters !== undefined ? Number(acInput.maxDistanceMeters) : 500,
            allowRemote: acInput.allowRemote !== undefined ? acInput.allowRemote : true,
            ...(acInput.photoRequired !== undefined && { photoRequired: !!acInput.photoRequired }),
            ...(acInput.selfieSource !== undefined && { selfieSource: acInput.selfieSource }),
            ...(acInput.photoRequiredFor !== undefined && { photoRequiredFor: acInput.photoRequiredFor }),
            ...(acInput.requirePhotoOnCheckout !== undefined && { requirePhotoOnCheckout: !!acInput.requirePhotoOnCheckout }),
            ...(acInput.geoAutoAttendanceEnabled !== undefined && { geoAutoAttendanceEnabled: !!acInput.geoAutoAttendanceEnabled }),
            ...(acInput.geoAutoAttendanceMode !== undefined && { geoAutoAttendanceMode: acInput.geoAutoAttendanceMode }),
            ...(acInput.punchMode !== undefined && { punchMode: acInput.punchMode }),
        }

        const newOrganization = await Organization.create({
            name,
            shortName: shortName || "",
            description,
            OrganizationURL,
            OrganizationMail,
            gstNo: gstNo || "",
            Address: Address || "",
            createdByType: "Admin",
            createdById: req.AdminId,
            orgType: orgTypeId,
            parentOrganization: parentOrganizationID || null,
            location: location || { lat: null, lng: null, address: "" },
            attendanceConfig: attendanceConfigDoc,
            // Persist visit-report config on create too (UPDATE already handles it). Only keep
            // approverHRId when SpecificHR is chosen; schema defaults fill the rest if omitted.
            ...(visitReportConfig && {
                visitReportConfig: {
                    selfieRequired: visitReportConfig.selfieRequired || 'optional',
                    approverMode: visitReportConfig.approverMode || 'Manager',
                    approverHRId: visitReportConfig.approverMode === 'SpecificHR' ? (visitReportConfig.approverHRId || null) : null,
                }
            }),
            allowCrossOrgManagers: allowCrossOrgManagers === true || allowCrossOrgManagers === false ? allowCrossOrgManagers : null,
            requireCrossOrgApproval: !!requireCrossOrgApproval,
            enforceGroupUniqueEmpCodes: enforceGroupUniqueEmpCodes === true || enforceGroupUniqueEmpCodes === false ? enforceGroupUniqueEmpCodes : null,
            // Tri-state like the two above: only an explicit boolean is stored; anything else
            // (undefined, "", "inherit") becomes null = inherit from the nearest ancestor.
            showDeputedSalaryToHost: showDeputedSalaryToHost === true || showDeputedSalaryToHost === false ? showDeputedSalaryToHost : null,
            // Tri-state STRING, same inherit convention: only a value from the enum is
            // stored, anything else (undefined, "", "inherit", a typo) becomes null.
            deputationApprovalMode: DEPUTATION_APPROVAL_MODES.includes(deputationApprovalMode) ? deputationApprovalMode : null,
            // ── Plan template defaults (features/limits/trial/suspension) ──
            ...templateDefaults,
            // whatsappEnabled: template default unless the body explicitly sets it
            // (Channels toggle, out of scope for the moduleToggles migration — stays a
            // dedicated top-level field, same as biometricConfig/attendanceConfig below.)
            ...(whatsappEnabled !== undefined && { whatsappEnabled: !!whatsappEnabled }),
            // Biometric integration config (generates a deviceKey on first enable)
            ...(biometricConfig !== undefined && { biometricConfig: sanitizeBiometricConfig(biometricConfig) }),
            // featuresConfig: start from template, let body override individual per-org toggles
            // (mirror HandleUpdateOrganization so create-dialog choices aren't lost to the template).
            // Simple on/off module switches live in moduleToggles (see utils/orgFeatureToggles.js) —
            // shiftsEnabled/visitTrackingEnabled/auditEnabled/autoTravelClaimEnabled/
            // idleTrackingAlertsEnabled/liveTrackingModuleEnabled/recruitmentEnabled/
            // lettersModuleEnabled are ALL bucket entries now, not their own named fields.
            featuresConfig: {
                ...(templateDefaults.featuresConfig || {}),
                moduleToggles: {
                    ...(templateDefaults.featuresConfig?.moduleToggles || {}),
                    ...(shiftsEnabled !== undefined && { shiftsEnabled: !!shiftsEnabled }),
                    ...(visitTrackingEnabled !== undefined && { visitTrackingEnabled: !!visitTrackingEnabled }),
                    ...(auditEnabled !== undefined && { auditEnabled: !!auditEnabled }),
                    ...(autoTravelClaimEnabled !== undefined && { autoTravelClaimEnabled: !!autoTravelClaimEnabled }),
                    ...(idleTrackingAlertsEnabled !== undefined && { idleTrackingAlertsEnabled: !!idleTrackingAlertsEnabled }),
                    ...(liveTrackingModuleEnabled !== undefined && { liveTrackingModuleEnabled: !!liveTrackingModuleEnabled }),
                    ...(recruitmentEnabled !== undefined && { recruitmentEnabled: !!recruitmentEnabled }),
                    ...(lettersModuleEnabled !== undefined && { lettersModuleEnabled: !!lettersModuleEnabled }),
                    ...(reportsModuleEnabled !== undefined && { reportsModuleEnabled: !!reportsModuleEnabled }),
                    ...(loansModuleEnabled !== undefined && { loansModuleEnabled: !!loansModuleEnabled }),
                    ...(appraisalModuleEnabled !== undefined && { appraisalModuleEnabled: !!appraisalModuleEnabled }),
                    ...(executiveInsightsEnabled !== undefined && { executiveInsightsEnabled: !!executiveInsightsEnabled }),
                },
                ...((autoConvertHiredToEmployee !== undefined || kickoffProbation !== undefined) && {
                    recruitmentConfig: {
                        ...(templateDefaults.featuresConfig?.recruitmentConfig || {}),
                        ...(autoConvertHiredToEmployee !== undefined && { autoConvertHiredToEmployee: !!autoConvertHiredToEmployee }),
                        ...(kickoffProbation !== undefined && { kickoffProbation: !!kickoffProbation }),
                    }
                }),
            },
            // Group A
            tenantCode: resolvedTenantCode,
            isRootOrg: isRoot,
            // Group B
            PAN: PAN || "",
            TAN: TAN || "",
            CIN: CIN || "",
            ...(businessType && { businessType }),
            // Group C
            ...(fiscalYearStart !== undefined && { fiscalYearStart }),
            ...(leaveYearStart !== undefined && { leaveYearStart }),
            ...(payrollCycleDate !== undefined && { payrollCycleDate }),
            ...(payrollAutoTrueUp !== undefined && { payrollAutoTrueUp }),
            ...(currency && { currency }),
            ...(timezone && { timezone }),
            // Group D — inline data-URI logo → disk storage (keep only the ref)
            logo: await storeImageIfInline(logo || "", { category: 'org-branding' }),
            brandLogo: await storeImageIfInline(brandLogo || "", { category: 'org-branding' }),
            ...(brandPrimary !== undefined && { brandPrimary }),
            ...(defaultTheme !== undefined && { defaultTheme }),
            ...(statusColorsDoc !== undefined && Object.keys(statusColorsDoc).length > 0 && { attendanceStatusColors: statusColorsDoc }),
            website: website || "",
            phone: phone || "",
            // Group E
            ...(industry !== undefined && { industry }),
            ...(foundedYear !== undefined && { foundedYear }),
            ...(orgSize && { orgSize }),
            // Group F
            ...(defaultProbationDays !== undefined && { defaultProbationDays }),
            ...(defaultNoticePeriodDays !== undefined && { defaultNoticePeriodDays }),
            // Group G
            ...(plan && { plan }),
            ...(status && { status }),
            ...(maxEmployees !== undefined && { maxEmployees }),
            ...(trialEndsAt && { trialEndsAt }),
            ...(subscriptionExpiresAt && { subscriptionExpiresAt }),
            ...(maxHierarchyDepth !== undefined && { maxHierarchyDepth }),
            ...(maxGroupCompanies !== undefined && { maxGroupCompanies }),
            // Suspension
            ...(suspensionPolicy && { suspensionPolicy })
        })

        // Handle Hierarchy if parent is provided
        if (parentOrganizationID) {
            // Validate parent exists
            const parentOrg = await Organization.findById(parentOrganizationID);
            if (!parentOrg) {
                // Should ideally rollback creation, but keeping simple for now or could check before create
            } else {
                // Get the orgType name for levelName
                const typeDoc = await OrganizationType.findById(orgTypeId);
                await OrganizationHierarchy.create({
                    parentOrganizationID: parentOrganizationID,
                    childOrganizationID: newOrganization._id,
                    levelName: typeDoc ? typeDoc.name : "Unknown", // Using orgType name as level name
                    depth: 1 // Simplified depth logic, real depth calculation would need parent's depth + 1
                })
            }
        }

        // New child org invalidates parent's descendant cache
        if (parentOrganizationID) clearHierarchyCache(parentOrganizationID)

        logAction(req, "CREATE", "Organization", newOrganization._id, "Organization", null, newOrganization.toObject(), `New Organization Created: ${newOrganization.name}`);

        return res.status(201).json({ success: true, message: "Organization Created Successfully", data: newOrganization })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Get All Organizations
export const HandleGetAllOrganizations = async (req, res) => {
    try {
        let query = {};

        // If Not Admin, restrict to their own organization tree ∪ any explicit
        // scopeOrganizationIDs grant. Used to also broaden to parent+siblings "for
        // cross-company context" whenever an HR had no explicit grant — removed
        // (project_employee_list_api_unification): visibility must come from Role,
        // Permission, or an explicit Scope grant, never bare proximity in the org tree.
        // canEdit below already only ever reflected the narrow set, so this only ever
        // widened what an HR could SEE, not what they could act on.
        if (!req.AdminId && req.ORGID) {
            const allowedIds = await resolveScopedOrgIds(req); // own tree ∪ each explicit scope org's tree
            query._id = { $in: [...allowedIds] };
        }

        // Lightweight typeahead mode for the Universal Search command palette — a name/
        // shortName match on top of the scope filter above (so Admin matches across every
        // org, Owner/HR only within their own tree), returning a lean shape instead of the
        // heavy populated response below. Early-returns so existing callers (no `search`
        // param, e.g. OrganizationsPage) are completely unaffected.
        if (req.query.search) {
            const rx = new RegExp(req.query.search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
            query.$or = [{ name: rx }, { shortName: rx }];
            const lean = await Organization.find(query).select('name shortName plan employees').limit(8).lean();
            return res.status(200).json({
                success: true,
                data: lean.map(o => ({ _id: o._id, name: o.name, shortName: o.shortName, plan: o.plan, employeeCount: (o.employees || []).length }))
            });
        }

        // Add explicit parentOrganizationID filter if provided in query
        if (req.query.parentOrganizationID && mongoose.Types.ObjectId.isValid(req.query.parentOrganizationID)) {
            query.parentOrganization = req.query.parentOrganizationID;
        }



        const organizations = await Organization.find(query)
            .populate("HRs", "firstname lastname email")
            .populate("employees", "firstname lastname empCode email contactnumber department designation bankAccountNumber bankName panNumber uanNumber epfNumber esiNumber")
            .populate("createdById", "firstname lastname email")
            .populate("orgType", "name description slug")
            .select("-__v")
            .sort({ createdAt: -1 })

        const hierarchy = await OrganizationHierarchy.find();

        // Write-scope set: which of the listed orgs the caller may edit/delete.
        // Admin = unrestricted; HR/Manager = own org + descendants + any explicit scope
        // grant's trees (stricter than the read filter above, which also exposes
        // parent/siblings for context only when there is no explicit scope grant).
        let writeScopeIds = null; // null = unrestricted
        if (!req.AdminId && req.ORGID) {
            writeScopeIds = await resolveScopedOrgIds(req);
        }

        // Attach hierarchy info
        const orgsWithHierarchy = organizations.map(org => {
            const hierarchyNode = hierarchy.find(h => h.childOrganizationID.toString() === org._id.toString());
            const children = hierarchy.filter(h => h.parentOrganizationID.toString() === org._id.toString()).map(h => h.childOrganizationID);

            return {
                ...org.toObject(),
                parentOrganizationID: hierarchyNode ? hierarchyNode.parentOrganizationID : null,
                childrenIDs: children || [],
                canEdit: writeScopeIds === null ? true : writeScopeIds.has(org._id.toString())
            };
        });

        return res.status(200).json({ success: true, data: orgsWithHierarchy })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// Sync Hierarchy
export const HandleSyncHierarchy = async (req, res) => {
    try {
        // 1. Clear existing hierarchy
        await OrganizationHierarchy.deleteMany({});

        // 2. Fetch all organizations with a parent
        const orgsWithParent = await Organization.find({ parentOrganization: { $ne: null } }).populate("orgType");

        const hierarchyRecords = [];
        for (const org of orgsWithParent) {
            hierarchyRecords.push({
                parentOrganizationID: org.parentOrganization,
                childOrganizationID: org._id,
                levelName: org.orgType ? org.orgType.name : "Unknown",
                depth: 1
            });
        }

        if (hierarchyRecords.length > 0) {
            await OrganizationHierarchy.insertMany(hierarchyRecords);
        }

        return res.status(200).json({
            success: true,
            message: `Hierarchy synced successfully. ${hierarchyRecords.length} records created.`,
            count: hierarchyRecords.length
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Hierarchy sync failed", error: error.message });
    }
}

// Returns true if the caller may write to targetOrgId. Admin (req.AdminId) is unrestricted;
// HR/Manager are limited to their own org (req.ORGID) + descendants, unioned with any
// explicit scope grant (req.scopeOrganizationIDs) + its descendants. Mirrors the hierarchy
// scope used by HandleGetAllOrganizations so reads and writes stay consistent.
const isOrgInWriteScope = async (req, targetOrgId) => {
    if (req.AdminId) return true;
    if (!targetOrgId) return false;
    const allowed = await resolveScopedOrgIds(req);
    return allowed.has(targetOrgId.toString());
};

// Delete Organization
export const HandleDeleteOrganization = async (req, res) => {
    try {
        const { id } = req.params;

        // 1. Check if organization exists
        const organization = await Organization.findById(id);
        if (!organization) {
            return res.status(404).json({ success: false, message: "Organization not found" });
        }

        // 1b. Hierarchy scope: HR may only delete orgs within their own tree
        if (!(await isOrgInWriteScope(req, id))) {
            return res.status(403).json({ success: false, message: "Access Denied: You can only delete organizations within your own hierarchy." });
        }

        // 2. Check for Linked Employees
        const employeeCount = await Employee.countDocuments({ organizationID: id });
        if (employeeCount > 0) {
            return res.status(400).json({
                success: false,
                message: `Cannot delete organization. It has ${employeeCount} active linked employees.`
            });
        }

        // 3. Check for Linked HRs
        const hrCount = await HumanResources.countDocuments({ organizationID: id });
        if (hrCount > 0) {
            return res.status(400).json({
                success: false,
                message: `Cannot delete organization. It has ${hrCount} linked HR accounts.`
            });
        }

        // 4. Check for Child Organizations (Hierarchy)
        const childCount = await OrganizationHierarchy.countDocuments({ parentOrganizationID: id });
        if (childCount > 0) {
            return res.status(400).json({
                success: false,
                message: `Cannot delete organization. It has ${childCount} child organizations. Please delete them first.`
            });
        }

        // 4b. Check for cross-org reporting lines that would break if this org vanishes.
        // An employee outside this org with a primary/matrix manager IN this org, OR an
        // employee in another org who IS a manager for this org's people (covered by
        // employee-count check above), both block deletion.
        const managersInOrg = await Employee.find({ organizationID: id }).select("_id").lean();
        const managerIds = managersInOrg.map(m => m._id);
        if (managerIds.length > 0) {
            const externalSubordinates = await Employee.countDocuments({
                organizationID: { $ne: id },
                $or: [
                    { reportingManagerIDs: { $in: managerIds } },
                    { matrixManagerIDs: { $in: managerIds } }
                ]
            });
            if (externalSubordinates > 0) {
                return res.status(400).json({
                    success: false,
                    message: `Cannot delete organization. ${externalSubordinates} employee(s) in other orgs still report (primary or matrix) to someone in this org. Reassign them before deleting.`
                });
            }
        }

        // 5. Proceed with Delete
        await Organization.findByIdAndDelete(id);

        // Cleanup Hierarchy entries where this org is a child
        await OrganizationHierarchy.deleteMany({ childOrganizationID: id });

        logAction(req, "DELETE", "Organization", organization._id, "Organization", organization.toObject(), null, `Organization Deleted: ${organization.name}`);

        return res.status(200).json({ success: true, message: "Organization deleted successfully" });

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

export const HandleCreateHR = async (req, res) => {
    try {
        const { firstname, lastname, email, password, contactnumber, organizationID, role, createEmployeeProfile, employeeRole, joiningDate, department, designation, aadharNumber, employeeOrganizationID } = req.body

        if (!firstname || !lastname || !email || !password || !contactnumber || !organizationID) {
            return res.status(400).json({ success: false, message: "All fields are required" })
        }
        // A linked Employee record must clear the SAME bar as one created from the Employees
        // page. Aadhaar feeds PF/ESI/Form-16 and department+designation drive employee-code
        // generation — a record missing them silently breaks payroll and statutory reports later.
        if (createEmployeeProfile) {
            if (!department) return res.status(400).json({ success: false, message: "Department is required to create the associated Employee profile" })
            if (!designation) return res.status(400).json({ success: false, message: "Designation is required to create the associated Employee profile" })
            if (!aadharNumber) return res.status(400).json({ success: false, message: "Aadhaar number is required to create the associated Employee profile" })
        }

        // Check if organization exists
        const organization = await Organization.findById(organizationID)
        if (!organization) {
            return res.status(404).json({ success: false, message: "Organization not found" })
        }
        // Was missing entirely — an out-of-scope HR-Admin could plant a new HR account (with
        // whatever `role` they name) into ANY tenant. Admin bypasses by design.
        if (!(await guardOrgScope(req, res, organizationID))) return

        // Check if HR already exists
        const existingHR = await HumanResources.findOne({ email: email })
        if (existingHR) {
            return res.status(400).json({ success: false, message: "HR with this email already exists" })
        }

        // Which org EMPLOYS them — defaults to the HR's own org, but an HR who manages the
        // whole group is usually on a child company's payroll (and that child is where the
        // dept/designation masters live). Clamped to the HR's own subtree, same rule
        // HandleCreateOrgOwner already applies, so this can't plant an employee elsewhere.
        let employeeOrg = organization
        if (createEmployeeProfile && employeeOrganizationID && employeeOrganizationID.toString() !== organizationID.toString()) {
            const descendants = await fetchDescendantOrganizationIds(organizationID)
            if (!descendants.map(String).includes(employeeOrganizationID.toString())) {
                return res.status(403).json({ success: false, message: "The employee's organization must be the HR's own organization or one of its child companies" })
            }
            employeeOrg = await Organization.findById(employeeOrganizationID)
            if (!employeeOrg) {
                return res.status(404).json({ success: false, message: "Employee organization not found" })
            }
        }

        const hashedpassword = await bcrypt.hash(password, 10)
        const verificationcode = GenerateVerificationToken(6)

        const newHR = await HumanResources.create({
            firstname,
            lastname,
            email,
            password: hashedpassword,
            contactnumber,
            role: role || "HR",
            organizationID: organization._id,
            verificationtoken: verificationcode,
            verificationtokenexpires: Date.now() + 5 * 60 * 1000,
            createdByType: "Admin",
            createdById: req.AdminId
        })

        logAction(req, "CREATE", "HumanResources", newHR._id, "HumanResources", null, newHR.toObject(), `New HR User Created by Admin: ${newHR.firstname} ${newHR.lastname}`);

        organization.HRs.push(newHR._id)

        let newEmployee = null;
        if (createEmployeeProfile) {
            // Active-uniqueness (email / contact / aadhar) — the same shared check the normal
            // employee-create path uses, so a linked profile can't slip past the partial-unique
            // indexes and blow up with a raw E11000 after the HR row is already committed.
            const dupe = await checkEmployeeDuplicates({ email, contactnumber, aadharNumber }, { requireAadharLength: true });
            if (!dupe.ok) {
                await HumanResources.findByIdAndDelete(newHR._id);
                return res.status(400).json({ success: false, message: `${dupe.message} HR creation aborted.` })
            }

            // maxEmployees seat limit check — counted against the org that EMPLOYS them
            const limitCheck = await checkEmployeeLimit(employeeOrg._id, 1)
            if (!limitCheck.allowed) {
                await HumanResources.findByIdAndDelete(newHR._id);
                return res.status(400).json({
                    success: false,
                    code: 'SEAT_LIMIT_EXCEEDED',
                    message: `Employee seat limit reached. Your plan allows ${limitCheck.limit} active employee(s). Currently ${limitCheck.current} active. Contact your SAINT administrator to increase the limit.`,
                    limit: limitCheck.limit,
                    current: limitCheck.current,
                    available: limitCheck.available
                })
            }

            const newEmpCode = await generateEmployeeCode(employeeOrg._id, { departmentId: department, designationId: designation });

            const employeeData = buildEmployeeDoc(
                {
                    firstname,
                    lastname,
                    email,
                    contactnumber,
                    aadharNumber,
                    organizationID: employeeOrg._id,
                    joiningDate: joiningDate || null,
                    ...normalizeExtendedProfile(req.body),
                },
                { department: department || undefined, designation: designation || undefined, jobGrade: null },
                {
                    passwordHash: hashedpassword,
                    role: ["Employee", "Manager"].includes(employeeRole) ? employeeRole : "Employee",
                    empCode: newEmpCode,
                    verificationtoken: verificationcode,
                    verificationtokenexpires: Date.now() + 5 * 60 * 1000,
                    createdByType: "Admin",
                    createdById: req.AdminId,
                }
            )
            // Roll the HR row back if the Employee insert fails — otherwise the caller sees an
            // error but is left with a half-created HR that blocks retrying the same email.
            try {
                // linkedHRID/linkedEmployeeID are optional cross-references (added 2026-08-11,
                // null on every pre-existing record) — nothing else reads them, so this cannot
                // change behaviour for any account created before this field existed.
                newEmployee = await Employee.create({ ...employeeData, linkedHRID: newHR._id })
            } catch (empError) {
                await HumanResources.findByIdAndDelete(newHR._id);
                return res.status(400).json({ success: false, message: `Employee profile could not be created: ${empError.message}. HR creation aborted.` })
            }
            newHR.linkedEmployeeID = newEmployee._id
            await newHR.save()

            employeeOrg.employees.push(newEmployee._id);
            if (employeeOrg._id.toString() !== organization._id.toString()) await employeeOrg.save();
            logAction(req, "CREATE", "Employee", newEmployee._id, "Employee", null, newEmployee.toObject(), `New Employee Created alongside HR by Admin (employed by ${employeeOrg.name}): ${newEmployee.firstname}`);
        }

        await organization.save()

        const VerificationEmailStatus = await SendVerificationEmail(email, verificationcode)

        return res.status(201).json({
            success: true,
            message: newEmployee ? "HR and Employee Profile Created Successfully" : "HR Created Successfully",
            data: { hr: newHR, employee: newEmployee },
            VerificationEmailStatus: VerificationEmailStatus
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Create an Owner account for a SHARED-DB organization.
// The shared-DB parallel of the dedicated-tenant owner bootstrap: creates the HR login
// (email + password) and grants the seeded "Owner" super-role scoped to THIS org — so a
// newly-created shared org gets its owner in one step, without hand-picking permission roles.
export const HandleCreateOrgOwner = async (req, res) => {
    try {
        const { organizationID, firstname, lastname, email, password, contactnumber, role, createEmployeeProfile, employeeRole, department, designation, aadharNumber, joiningDate, employeeOrganizationID } = req.body

        if (!organizationID || !firstname || !email || !password) {
            return res.status(400).json({ success: false, message: "Organization, first name, email and password are required" })
        }
        if (password.length < 6) {
            return res.status(400).json({ success: false, message: "Password must be at least 6 characters" })
        }
        // A linked Employee record must clear the SAME bar as one created from the Employees
        // page — see the matching block in HandleCreateHR for why these three are mandatory.
        if (createEmployeeProfile) {
            if (!contactnumber) return res.status(400).json({ success: false, message: "Contact number is required to also create an Employee profile for the Owner" })
            if (!department) return res.status(400).json({ success: false, message: "Department is required to also create an Employee profile for the Owner" })
            if (!designation) return res.status(400).json({ success: false, message: "Designation is required to also create an Employee profile for the Owner" })
            if (!aadharNumber) return res.status(400).json({ success: false, message: "Aadhaar number is required to also create an Employee profile for the Owner" })
        }

        const organization = await Organization.findById(organizationID)
        if (!organization) {
            return res.status(404).json({ success: false, message: "Organization not found" })
        }

        const existingHR = await HumanResources.findOne({ email })
        if (existingHR) {
            return res.status(400).json({ success: false, message: "A user with this email already exists" })
        }

        // Which org EMPLOYS them — defaults to the org they own, but a group owner is usually
        // on a child company's payroll (and that child is where the dept/designation masters
        // live). Clamped to the owned subtree so this can't plant an employee elsewhere.
        let employeeOrg = organization
        if (createEmployeeProfile && employeeOrganizationID && employeeOrganizationID.toString() !== organizationID.toString()) {
            const descendants = await fetchDescendantOrganizationIds(organizationID)
            if (!descendants.map(String).includes(employeeOrganizationID.toString())) {
                return res.status(403).json({ success: false, message: "The employee's organization must be the owned organization or one of its child companies" })
            }
            employeeOrg = await Organization.findById(employeeOrganizationID)
            if (!employeeOrg) {
                return res.status(404).json({ success: false, message: "Employee organization not found" })
            }
        }

        let limitCheck = null
        if (createEmployeeProfile) {
            // Active-uniqueness (email / contact / aadhar) — same shared check the normal
            // employee-create path uses. Runs BEFORE the HR row is written so nothing needs
            // rolling back in the common "this person already exists" case.
            const dupe = await checkEmployeeDuplicates({ email, contactnumber, aadharNumber }, { requireAadharLength: true })
            if (!dupe.ok) {
                return res.status(400).json({ success: false, message: `${dupe.message} Owner creation aborted.` })
            }
            // maxEmployees seat limit check — counted against the org that EMPLOYS them
            limitCheck = await checkEmployeeLimit(employeeOrg._id, 1)
            if (!limitCheck.allowed) {
                return res.status(400).json({
                    success: false,
                    code: 'SEAT_LIMIT_EXCEEDED',
                    message: `Employee seat limit reached. Your plan allows ${limitCheck.limit} active employee(s). Currently ${limitCheck.current} active. Contact your SAINT administrator to increase the limit.`,
                    limit: limitCheck.limit,
                    current: limitCheck.current,
                    available: limitCheck.available
                })
            }
        }

        const hashedpassword = await bcrypt.hash(password, 10)
        const verificationcode = GenerateVerificationToken(6)

        const newHR = await HumanResources.create({
            firstname,
            lastname: lastname || "",
            email,
            password: hashedpassword,
            contactnumber: contactnumber || "",
            role: role || "Admin",              // legacy HR base role (HR-Admin rights); Owner power comes from the RBAC assignment below
            organizationID: organization._id,
            verificationtoken: verificationcode,
            verificationtokenexpires: Date.now() + 5 * 60 * 1000,
            createdByType: "Admin",
            createdById: req.AdminId
        })

        organization.HRs.push(newHR._id)

        // Optionally also create a linked Employee record (same email) so the Owner can
        // log in as an Employee too (marks own attendance, appears in payroll/org chart).
        // Mirrors HandleCreateHR's "Create Associated Employee Profile?" flow. The Owner
        // super-role (assignOwnerRole below) stays scoped to the HumanResources doc only —
        // this Employee doc is an ordinary employee-portal login, no elevated permissions.
        let newEmployee = null
        if (createEmployeeProfile) {
            const newEmpCode = await generateEmployeeCode(employeeOrg._id, { departmentId: department, designationId: designation })

            const employeeData = buildEmployeeDoc(
                {
                    firstname,
                    lastname: lastname || "",
                    email,
                    contactnumber,
                    aadharNumber,
                    organizationID: employeeOrg._id,
                    joiningDate: joiningDate || null,
                    ...normalizeExtendedProfile(req.body),
                },
                { department, designation, jobGrade: null },
                {
                    passwordHash: hashedpassword,
                    role: ["Employee", "Manager"].includes(employeeRole) ? employeeRole : "Employee",
                    empCode: newEmpCode,
                    verificationtoken: verificationcode,
                    verificationtokenexpires: Date.now() + 5 * 60 * 1000,
                    createdByType: "Admin",
                    createdById: req.AdminId,
                }
            )
            // Roll the Owner's HR row back if the Employee insert fails — otherwise the caller
            // sees an error but is left with a half-created Owner that blocks retrying.
            try {
                // linkedHRID/linkedEmployeeID are optional cross-references (added 2026-08-11,
                // null on every pre-existing record) — nothing else reads them, so this cannot
                // change behaviour for any account created before this field existed.
                newEmployee = await Employee.create({ ...employeeData, linkedHRID: newHR._id })
            } catch (empError) {
                await HumanResources.findByIdAndDelete(newHR._id)
                return res.status(400).json({ success: false, message: `Employee profile could not be created: ${empError.message}. Owner creation aborted.` })
            }
            newHR.linkedEmployeeID = newEmployee._id
            await newHR.save()
            // Belongs to the employing company's roster, which may be a child of the owned org.
            employeeOrg.employees.push(newEmployee._id)
            if (employeeOrg._id.toString() !== organization._id.toString()) await employeeOrg.save()
            logAction(req, "CREATE", "Employee", newEmployee._id, "Employee", null, newEmployee.toObject(), `New Employee Created alongside Owner (employed by ${employeeOrg.name}): ${newEmployee.firstname} ${newEmployee.lastname}`)
        }

        await organization.save()

        // Grant the Owner super-role scoped to THIS org.
        await assignOwnerRole({
            userId: newHR._id,
            userModel: 'HumanResources',
            orgIds: [organization._id],
            actor: { id: req.AdminId, model: 'Admin' },
        })

        logAction(req, "CREATE", "HumanResources", newHR._id, "HumanResources", null, newHR.toObject(), `Owner account created for ${organization.name}: ${newHR.firstname} ${newHR.lastname}`)

        const VerificationEmailStatus = await SendVerificationEmail(email, verificationcode)

        return res.status(201).json({
            success: true,
            message: newEmployee ? "Owner and Employee Profile Created Successfully" : "Owner Account Created Successfully",
            data: { hr: newHR, employee: newEmployee },
            VerificationEmailStatus
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Phase 2 of the HR<->Employee link (see memory project_hr_employee_link) — retrofits
// linkedEmployeeID/linkedHRID onto a pair that already existed before the link fields did.
// Deliberately no bulk migration: an admin links the specific people who need it, whenever
// they notice the need, instead of a forced pass over every existing HR/Employee.
export const HandleLinkHREmployee = async (req, res) => {
    try {
        // syncPassword: 'hr' | 'employee' | undefined — see the password block below.
        const { hrID, employeeID, syncPassword } = req.body
        if (!hrID || !employeeID) {
            return res.status(400).json({ success: false, message: "hrID and employeeID are required" })
        }
        if (syncPassword && !['hr', 'employee'].includes(syncPassword)) {
            return res.status(400).json({ success: false, message: "syncPassword must be 'hr' or 'employee'" })
        }

        const hr = await HumanResources.findById(hrID)
        if (!hr) return res.status(404).json({ success: false, message: "HR not found" })

        const employee = await Employee.findById(employeeID)
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" })

        // Tenant isolation: an in-tenant HR-Admin may only link records within their own
        // scope (own org + descendants + any explicit multi-org grant); the SAINT Admin
        // bypasses this by design, same as every other guardOrgScope call in this file.
        if (!(await guardOrgScope(req, res, hr.organizationID))) return
        if (!(await guardOrgScope(req, res, employee.organizationID))) return

        if (hr.linkedEmployeeID && hr.linkedEmployeeID.toString() !== employeeID.toString()) {
            return res.status(400).json({ success: false, message: "This HR is already linked to a different Employee. Unlink first." })
        }
        if (employee.linkedHRID && employee.linkedHRID.toString() !== hrID.toString()) {
            return res.status(400).json({ success: false, message: "This Employee is already linked to a different HR. Unlink first." })
        }

        hr.linkedEmployeeID = employee._id
        employee.linkedHRID = hr._id

        // ── Password parity ──────────────────────────────────────────────────────────
        // Linking is a bookkeeping change; it does NOT by itself give the person one
        // login. UnifiedAuth derives `availableRoles` by trying ONE identifier+password
        // against each collection, so the HR and Employee records must share a password
        // hash or the role-switcher silently won't offer the second surface.
        //
        // The create-flows copy the hash automatically, so pairs born together are fine.
        // Two INDEPENDENTLY-created records (exactly what this retrofit endpoint links)
        // will usually differ.
        //
        // Deliberately NOT auto-synced: silently overwriting someone's password is a
        // credential change they never consented to and can't see. Instead we report the
        // mismatch and require an explicit `syncPassword` naming which side wins — the
        // same shape as scripts/linkOwnerEmployeeAccounts.js's `--source=hr|employee`.
        const passwordInSync = hr.password === employee.password
        let passwordSynced = false
        if (!passwordInSync && syncPassword) {
            if (syncPassword === 'hr') employee.password = hr.password
            else hr.password = employee.password
            passwordSynced = true
        }

        await Promise.all([hr.save(), employee.save()])

        logAction(req, "UPDATE", "HumanResources", hr._id, "HumanResources", null, { linkedEmployeeID: employee._id },
            `Linked HR ${hr.firstname} ${hr.lastname} to Employee ${employee.firstname} ${employee.lastname} (${employee.empCode || employee._id})`)
        logAction(req, "UPDATE", "Employee", employee._id, "Employee", null, { linkedHRID: hr._id },
            `Employee ${employee.firstname} ${employee.lastname} linked to HR login ${hr.firstname} ${hr.lastname}`)
        if (passwordSynced) {
            // Credential changes are always audited, naming the direction explicitly.
            logAction(req, "UPDATE", "Authentication", hr._id, "HumanResources", null, { passwordSyncedFrom: syncPassword },
                `Password synced (${syncPassword} → other) so one login opens both surfaces for ${hr.email}`)
        }

        return res.status(200).json({
            success: true,
            message: "Linked successfully",
            // The UI uses these to warn that linking alone did not produce one login.
            passwordInSync: passwordInSync || passwordSynced,
            passwordSynced,
            data: { hr, employee },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Reverses HandleLinkHREmployee. Clears both sides even if only one still points at the
// other (defensive — a link should never be able to get stuck half-broken).
export const HandleUnlinkHREmployee = async (req, res) => {
    try {
        const { hrID } = req.body
        if (!hrID) return res.status(400).json({ success: false, message: "hrID is required" })

        const hr = await HumanResources.findById(hrID)
        if (!hr) return res.status(404).json({ success: false, message: "HR not found" })
        if (!(await guardOrgScope(req, res, hr.organizationID))) return

        if (!hr.linkedEmployeeID) {
            return res.status(400).json({ success: false, message: "This HR is not linked to any Employee" })
        }

        const linkedEmployeeID = hr.linkedEmployeeID
        hr.linkedEmployeeID = null
        await hr.save()

        await Employee.updateOne({ _id: linkedEmployeeID, linkedHRID: hrID }, { $set: { linkedHRID: null } })

        logAction(req, "UPDATE", "HumanResources", hr._id, "HumanResources", null, { linkedEmployeeID: null },
            `Unlinked HR ${hr.firstname} ${hr.lastname} from their Employee profile`)
        logAction(req, "UPDATE", "Employee", linkedEmployeeID, "Employee", null, { linkedHRID: null },
            `Employee unlinked from HR login ${hr.firstname} ${hr.lastname}`)

        return res.status(200).json({ success: true, message: "Unlinked successfully", data: { hr } })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// List every user holding the Owner role over an organization, so the org edit screen can
// show who already owns it before offering to add another. Covers Owners minted by ANY path
// (org-create form, "Make this User Owner" on HR create/update) and from ANY collection.
//
// Unlike findOwnersForOrg (which flattens everything for notification fan-out), this tags each
// owner with HOW they own the org, because the two are very different things to a human:
//   scope 'org'    — assignment explicitly lists THIS org. "The owner of this company."
//   scope 'global' — assignment has an EMPTY scopeOrganizationIDs, which assignOwnerRole treats
//                    as group-wide, so they own EVERY org. Showing these unlabelled makes an
//                    org look like it has owners nobody created for it.
export const HandleGetOrgOwners = async (req, res) => {
    try {
        const { organizationID } = req.params
        // includeGlobal=0 → ONLY owners whose assignment explicitly names this org. The Owners
        // screen uses this so "who owns BiggPocket" answers with the person actually appointed
        // to it, not every group-wide owner in the system.
        const includeGlobal = !["0", "false", "no"].includes(String(req.query.includeGlobal ?? "1").toLowerCase())

        if (!organizationID) {
            return res.status(400).json({ success: false, message: "Organization is required" })
        }

        const organization = await Organization.findById(organizationID).select("name")
        if (!organization) {
            return res.status(404).json({ success: false, message: "Organization not found" })
        }

        const ownerRole = await findOwnerRole()
        if (!ownerRole) return res.status(200).json({ success: true, data: [] })

        const orgId = new mongoose.Types.ObjectId(organizationID.toString())
        const scopeMatch = includeGlobal
            ? { $or: [{ scopeOrganizationIDs: orgId }, { scopeOrganizationIDs: { $size: 0 } }] }
            : { scopeOrganizationIDs: orgId }
        const assignments = await PermissionAssignment.find({
            roles: ownerRole._id,
            isActive: true,
            ...scopeMatch,
        }).select("user userModel scopeOrganizationIDs").lean()

        // Resolve the names of every org each owner covers, so the UI can show WHY someone
        // is listed (and make a mis-scoped assignment obvious at a glance).
        const allScopeIds = [...new Set(assignments.flatMap(a => (a.scopeOrganizationIDs || []).map(String)))]
        const scopeOrgDocs = allScopeIds.length
            ? await Organization.find({ _id: { $in: allScopeIds } }).select("name").lean()
            : []
        const orgNameById = new Map(scopeOrgDocs.map(o => [o._id.toString(), o.name]))

        // Group ids per collection so each is one query rather than one per assignment.
        const byModel = new Map()
        const metaByUser = new Map()
        for (const a of assignments) {
            if (!a.user) continue
            const m = a.userModel || "HumanResources"
            if (!byModel.has(m)) byModel.set(m, [])
            byModel.get(m).push(a.user)
            const ids = (a.scopeOrganizationIDs || []).map(String)
            metaByUser.set(a.user.toString(), {
                scope: ids.length === 0 ? "global" : "org",
                scopedOrganizations: ids.map(id => ({ _id: id, name: orgNameById.get(id) || "Unknown org" })),
            })
        }

        const out = []
        const seen = new Set()
        for (const [modelName, ids] of byModel) {
            let Model
            try {
                Model = getModel(modelName)   // resolves on the ACTIVE tenant connection
            } catch {
                continue
            }
            const docs = await Model.find({ _id: { $in: ids } })
                .select("firstname lastname contactnumber email")
                .lean()
            for (const d of docs) {
                const key = d._id.toString()
                if (seen.has(key)) continue
                seen.add(key)
                const meta = metaByUser.get(key) || { scope: "org", scopedOrganizations: [] }
                out.push({
                    _id: d._id,
                    name: [d.firstname, d.lastname].filter(Boolean).join(" ") || "Owner",
                    email: d.email || "",
                    contactnumber: d.contactnumber || "",
                    userModel: modelName,
                    scope: meta.scope,
                    scopedOrganizations: meta.scopedOrganizations,
                })
            }
        }

        // Which login surfaces each owner actually has.
        //
        // `availableRoles` on the unified login response is NOT stored anywhere — UnifiedAuth
        // derives it by trying the same identifier+password against the Admin, HR and Employee
        // collections. So an owner can only switch to "Employee" if an Employee record exists
        // on the same email AND carries the same password hash. Report both facts, because a
        // record that exists with a different password looks assigned but silently won't show
        // up in availableRoles at login.
        const emails = out.map(o => o.email).filter(Boolean)
        if (emails.length) {
            const [hrDocs, empDocs] = await Promise.all([
                HumanResources.find({ email: { $in: emails } }).select("email password linkedEmployeeID").lean(),
                Employee.find({ email: { $in: emails } }).select("email password role status").lean(),
            ])
            const hrByEmail = new Map(hrDocs.map(d => [d.email.toLowerCase(), d]))
            const empByEmail = new Map(empDocs.map(d => [d.email.toLowerCase(), d]))

            // An explicit link (2026-08-11 Phase 2 retrofit, project_hr_employee_link) is
            // authoritative over the email-match heuristic below — it can point at an Employee
            // record under a DIFFERENT email, which the email map above would miss entirely.
            const linkedIds = [...new Set(hrDocs.map(d => d.linkedEmployeeID).filter(Boolean).map(String))]
            const empById = linkedIds.length
                ? new Map((await Employee.find({ _id: { $in: linkedIds } }).select("email password role status").lean())
                    .map(d => [d._id.toString(), d]))
                : new Map()

            for (const o of out) {
                const key = (o.email || "").toLowerCase()
                const hr = hrByEmail.get(key)
                const emp = (hr?.linkedEmployeeID && empById.get(hr.linkedEmployeeID.toString())) || empByEmail.get(key)
                const loginRoles = []
                if (hr) loginRoles.push("HR")
                if (emp) loginRoles.push(emp.role === "Manager" ? "Manager" : "Employee")

                o.loginRoles = loginRoles
                o.hasEmployeeProfile = !!emp
                o.employeeStatus = emp?.status || null
                // Both records exist but different hashes → one password won't open both, so
                // login reports only the surface whose password was typed.
                o.passwordInSync = !!(hr && emp) ? hr.password === emp.password : null
            }
        }

        // Org-specific owners first — they're the ones this screen is actually about.
        out.sort((a, b) => (a.scope === b.scope ? 0 : a.scope === "org" ? -1 : 1))
        return res.status(200).json({ success: true, data: out })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Give an existing HR-based Owner an Employee profile, so they can also use the employee
// surface (own attendance, payslips, org chart) and appear in payroll.
//
// The password hash is COPIED from the HR record rather than asked for again. That is the
// whole point: UnifiedAuth derives `availableRoles` by trying one password against every
// collection, so a fresh password here would mean the Owner could reach only one surface per
// login and the role switcher would never offer the other.
/**
 * Shared "create an Employee record for an existing HR login and link the two" flow.
 *
 * Extracted from HandleLinkOwnerEmployee so the SAME logic serves both:
 *   • HandleLinkOwnerEmployee   — Owner-gated, reached from the Organization → Owners screen
 *   • HandleCreateEmployeeForHR — any HR inside the caller's org scope (the generalisation)
 *
 * Extracted rather than copied: this carries the password-hash copy that makes one login open
 * both surfaces, the seat-limit check, empCode generation and the duplicate guard. A second
 * hand-written copy is exactly how those silently drift apart.
 *
 * Returns { ok: false, status, message } for the caller to relay, or { ok: true, employee }.
 */
const createAndLinkEmployeeForHR = async (req, { hr, baseOrg, employeeOrganizationID, body }) => {
    const { employeeRole, department, designation, aadharNumber, joiningDate,
        attendanceTracking, attendanceExemptionReason, payrollApplicable } = body

    if (!department) return { ok: false, status: 400, message: "Department is required" }
    if (!designation) return { ok: false, status: 400, message: "Designation is required" }
    if (!aadharNumber) return { ok: false, status: 400, message: "Aadhaar number is required" }
    if (!hr.contactnumber) {
        return { ok: false, status: 400, message: "This user has no contact number — add one before creating their Employee profile" }
    }
    if (hr.linkedEmployeeID) {
        return { ok: false, status: 400, message: "This HR is already linked to an Employee profile" }
    }
    if (await Employee.findOne({ email: hr.email })) {
        return { ok: false, status: 400, message: "An Employee profile already exists for this email" }
    }

    // Which org EMPLOYS them — defaults to baseOrg, may be any descendant of it (a group-level
    // HR is usually on a child company's payroll). Clamped to that subtree so this can never
    // plant an employee into an organization the caller does not control.
    let employeeOrg = baseOrg
    if (employeeOrganizationID && employeeOrganizationID.toString() !== baseOrg._id.toString()) {
        const descendants = await fetchDescendantOrganizationIds(baseOrg._id)
        if (!descendants.map(String).includes(employeeOrganizationID.toString())) {
            return { ok: false, status: 403, message: "The employee's organization must be that organization or one of its child companies" }
        }
        employeeOrg = await Organization.findById(employeeOrganizationID).select("name employees")
        if (!employeeOrg) return { ok: false, status: 404, message: "Employee organization not found" }
    }

    const dupe = await checkEmployeeDuplicates(
        { email: hr.email, contactnumber: hr.contactnumber, aadharNumber },
        { requireAadharLength: true }
    )
    if (!dupe.ok) return { ok: false, status: 400, message: dupe.message }

    const limitCheck = await checkEmployeeLimit(employeeOrg._id, 1)
    if (!limitCheck.allowed) {
        return {
            ok: false, status: 400, code: 'SEAT_LIMIT_EXCEEDED',
            message: `Employee seat limit reached. Your plan allows ${limitCheck.limit} active employee(s). Currently ${limitCheck.current} active.`,
        }
    }

    const empCode = await generateEmployeeCode(employeeOrg._id, { departmentId: department, designationId: designation })
    const employeeData = buildEmployeeDoc(
        {
            firstname: hr.firstname,
            lastname: hr.lastname || "",
            email: hr.email,
            contactnumber: hr.contactnumber,
            aadharNumber,
            organizationID: employeeOrg._id,
            joiningDate: joiningDate || null,
            ...normalizeExtendedProfile(body),
        },
        { department, designation, jobGrade: null },
        {
            // Copied, NOT re-hashed — one password has to open both surfaces, which is what
            // UnifiedAuth's availableRoles derivation depends on.
            passwordHash: hr.password,
            role: ["Employee", "Manager"].includes(employeeRole) ? employeeRole : "Employee",
            empCode,
            createdByType: req.AdminId ? "Admin" : "HumanResources",
            createdById: req.AdminId || req.HRid,
        }
    )
    if (["Default", "Tracked", "Exempt"].includes(attendanceTracking)) {
        employeeData.attendanceTracking = attendanceTracking
        employeeData.attendanceExemptionReason = attendanceTracking === "Exempt" ? (attendanceExemptionReason || "") : ""
    }
    if (typeof payrollApplicable === "boolean") employeeData.payrollApplicable = payrollApplicable

    const newEmployee = await Employee.create({ ...employeeData, linkedHRID: hr._id })
    hr.linkedEmployeeID = newEmployee._id
    await hr.save()
    employeeOrg.employees.push(newEmployee._id)
    await employeeOrg.save()

    logAction(req, "CREATE", "Employee", newEmployee._id, "Employee", null, newEmployee.toObject(),
        `Employee profile created and linked to HR ${hr.firstname} ${hr.lastname || ""} (employed by ${employeeOrg.name})`.trim())

    return { ok: true, employee: newEmployee, employeeOrg }
}

/**
 * Create + link an Employee profile for ANY HR the caller may act on — the generalisation of
 * HandleLinkOwnerEmployee, which only ever worked for Owners. Scope-guarded on the HR's own
 * organization, so an HR-Admin can only do this for HRs inside their own tree/grant.
 */
export const HandleCreateEmployeeForHR = async (req, res) => {
    try {
        const { hrID, employeeOrganizationID } = req.body
        if (!hrID) return res.status(400).json({ success: false, message: "hrID is required" })

        const hr = await HumanResources.findById(hrID)
        if (!hr) return res.status(404).json({ success: false, message: "HR not found" })
        if (!(await guardOrgScope(req, res, hr.organizationID))) return

        const baseOrg = await Organization.findById(hr.organizationID).select("name employees")
        if (!baseOrg) return res.status(404).json({ success: false, message: "That HR has no organization" })

        const r = await createAndLinkEmployeeForHR(req, { hr, baseOrg, employeeOrganizationID, body: req.body })
        if (!r.ok) return res.status(r.status).json({ success: false, message: r.message, ...(r.code ? { code: r.code } : {}) })

        return res.status(200).json({
            success: true,
            message: `${hr.firstname} can now sign in as an Employee too — the same password opens both.`,
            data: { employee: r.employee },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

export const HandleLinkOwnerEmployee = async (req, res) => {
    try {
        const { organizationID } = req.params
        // employeeOrganizationID lets the Employee record sit in a DIFFERENT org from the one
        // they own — the group-owner case: owns "X Group", but is on the payroll of a child
        // company. Deliberately NOT modelled as a deputation: he is not on loan from anywhere,
        // so tagging him "Deputed from …" would be plainly wrong. Ownership and employment are
        // two independent facts, so they live in two independent fields.
        const { userId, employeeRole, department, designation, aadharNumber, joiningDate,
            employeeOrganizationID, attendanceTracking, attendanceExemptionReason, payrollApplicable } = req.body

        if (!userId) {
            return res.status(400).json({ success: false, message: "Owner is required" })
        }
        // Same bar as the Employees page — see HandleCreateHR for why these are mandatory.
        if (!department) return res.status(400).json({ success: false, message: "Department is required" })
        if (!designation) return res.status(400).json({ success: false, message: "Designation is required" })
        if (!aadharNumber) return res.status(400).json({ success: false, message: "Aadhaar number is required" })

        const organization = await Organization.findById(organizationID).select("name employees")
        if (!organization) {
            return res.status(404).json({ success: false, message: "Organization not found" })
        }
        // Was relying entirely on the route's authorize('ORG_EDIT') to have already scoped
        // :organizationID — bare authorize() no-ops for any account with no PermissionAssignment
        // row, so an out-of-scope HR-Admin could link an Employee profile into ANY tenant.
        if (!(await guardOrgScope(req, res, organizationID))) return

        const ownerRole = await findOwnerRole()
        if (!ownerRole) {
            return res.status(400).json({ success: false, message: "Owner role is not configured" })
        }

        const orgId = new mongoose.Types.ObjectId(organizationID.toString())
        const assignment = await PermissionAssignment.findOne({
            user: userId,
            roles: ownerRole._id,
            isActive: true,
            $or: [{ scopeOrganizationIDs: orgId }, { scopeOrganizationIDs: { $size: 0 } }],
        }).select("userModel").lean()
        if (!assignment) {
            return res.status(404).json({ success: false, message: "That user is not an Owner of this organization" })
        }
        if ((assignment.userModel || "HumanResources") !== "HumanResources") {
            return res.status(400).json({ success: false, message: "This owner is not an HR-based account, so there is nothing to link an Employee profile to" })
        }

        // Owner authorisation is done above; everything from here (employee org resolution,
        // duplicate + seat-limit checks, empCode, password-hash copy, the link write and the
        // audit log) is the SHARED flow — see createAndLinkEmployeeForHR.
        const hr = await HumanResources.findById(userId)
        if (!hr) {
            return res.status(404).json({ success: false, message: "Owner account not found" })
        }

        const r = await createAndLinkEmployeeForHR(req, {
            hr, baseOrg: organization, employeeOrganizationID, body: req.body,
        })
        if (!r.ok) {
            return res.status(r.status).json({ success: false, message: r.message, ...(r.code ? { code: r.code } : {}) })
        }

        return res.status(200).json({
            success: true,
            message: `${hr.firstname} can now sign in as an Employee too — the same password opens both.`,
            data: { employee: r.employee },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Candidates for "make an existing user an Owner of this org": the org's HR users and active
// employees who don't already own it. Excludes current owners so the picker can't be used to
// re-grant something already granted.
export const HandleGetOwnerCandidates = async (req, res) => {
    try {
        const { organizationID } = req.params
        const organization = await Organization.findById(organizationID).select("name")
        if (!organization) {
            return res.status(404).json({ success: false, message: "Organization not found" })
        }

        const orgId = new mongoose.Types.ObjectId(organizationID.toString())

        // Who already owns this org (explicitly or group-wide)? They aren't candidates.
        const ownerRole = await findOwnerRole()
        let existingOwnerIds = new Set()
        let existingOwnerEmails = new Set()
        if (ownerRole) {
            const assigned = await PermissionAssignment.find({
                roles: ownerRole._id,
                isActive: true,
                $or: [{ scopeOrganizationIDs: orgId }, { scopeOrganizationIDs: { $size: 0 } }],
            }).select("user userModel").lean()
            existingOwnerIds = new Set(assigned.map(a => a.user?.toString()).filter(Boolean))

            // Also exclude by EMAIL. "Also create as Employee" gives one person an HR record AND
            // an Employee record with different _ids, so an id-only filter would offer the
            // existing owner back as a candidate under their other account.
            for (const a of assigned) {
                if (!a.user) continue
                try {
                    const doc = await getModel(a.userModel || "HumanResources").findById(a.user).select("email").lean()
                    if (doc?.email) existingOwnerEmails.add(doc.email.toLowerCase())
                } catch { /* model not on this connection — skip */ }
            }
        }

        const [hrs, employees] = await Promise.all([
            HumanResources.find({ organizationID: orgId }).select("firstname lastname email contactnumber").lean(),
            Employee.find({ organizationID: orgId, status: "Active" }).select("firstname lastname email contactnumber empCode").lean(),
        ])

        const shape = (d, userModel) => ({
            _id: d._id,
            userModel,
            name: [d.firstname, d.lastname].filter(Boolean).join(" ") || "(no name)",
            email: d.email || "",
            contactnumber: d.contactnumber || "",
            empCode: d.empCode || "",
        })

        const candidates = [
            ...hrs.map(d => shape(d, "HumanResources")),
            ...employees.map(d => shape(d, "Employee")),
        ].filter(c => !existingOwnerIds.has(c._id.toString())
            && !(c.email && existingOwnerEmails.has(c.email.toLowerCase())))

        return res.status(200).json({ success: true, data: candidates })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Grant the Owner role over THIS org to an already-existing HR/Employee account.
//
// Full access goes through assignOwnerRole (the single place Owner is minted) with merge:true —
// without merging, adding someone to a second org would silently strip the organizations they
// already own and any non-Owner roles they hold. Custom access assigns the picked roles instead.
export const HandleAddExistingOwner = async (req, res) => {
    try {
        const { organizationID } = req.params
        // accessMode 'full'   → the Owner super-role (every permission)
        //            'custom' → only the picked permission roles, so a "part owner" can be
        //                       given view-only or view+edit access without full control.
        // attendanceTracking / payrollApplicable apply only when the promoted account IS an
        // Employee: someone being made an Owner usually stops punching and may stop drawing a
        // salary, and making them fix that on a second screen is how ₹0 payslips get generated.
        const { userId, userModel, accessMode = "full", roleIds = [], attendanceTracking, attendanceExemptionReason, payrollApplicable, weeklyOffEligibility } = req.body

        if (!userId || !userModel) {
            return res.status(400).json({ success: false, message: "User and user type are required" })
        }
        if (!["HumanResources", "Employee", "Admin"].includes(userModel)) {
            return res.status(400).json({ success: false, message: `Unsupported user type: ${userModel}` })
        }
        if (accessMode === "custom" && (!Array.isArray(roleIds) || roleIds.length === 0)) {
            return res.status(400).json({ success: false, message: "Select at least one permission role for custom access" })
        }

        const organization = await Organization.findById(organizationID).select("name")
        if (!organization) {
            return res.status(404).json({ success: false, message: "Organization not found" })
        }
        // Was relying entirely on the route's authorize('ORG_EDIT') to have already scoped
        // :organizationID — bare authorize() no-ops for any account with no PermissionAssignment
        // row, so an out-of-scope HR-Admin could grant Owner (every permission) over ANY tenant.
        if (!(await guardOrgScope(req, res, organizationID))) return

        const ownerRole = await findOwnerRole()
        if (!ownerRole) {
            return res.status(400).json({ success: false, message: "Owner role is not seeded in this database" })
        }

        let Model
        try {
            Model = getModel(userModel)
        } catch {
            return res.status(400).json({ success: false, message: `Unsupported user type: ${userModel}` })
        }
        const user = await Model.findById(userId).select("firstname lastname email")
        if (!user) {
            return res.status(404).json({ success: false, message: "User not found" })
        }

        const orgId = new mongoose.Types.ObjectId(organizationID.toString())
        const existing = await PermissionAssignment.findOne({ user: userId, userModel })

        // A group-wide owner (empty scope) already owns every org. Adding this org would
        // NARROW them to just it — never do that silently as a side effect of "add owner".
        if (existing
            && (existing.roles || []).some(r => r.toString() === ownerRole._id.toString())
            && (existing.scopeOrganizationIDs || []).length === 0) {
            return res.status(400).json({
                success: false,
                message: `${user.firstname} is already a group-wide Owner, so they already own this organization.`,
            })
        }

        if (accessMode === "custom") {
            // Custom access deliberately does NOT include the Owner role — that role carries
            // every permission, so mixing it in would make the picked roles meaningless.
            const grantedRoleIds = roleIds.map(String)
            const found = await Role.find({ _id: { $in: grantedRoleIds } }).select("_id").lean()
            if (found.length !== grantedRoleIds.length) {
                return res.status(400).json({ success: false, message: "One or more selected roles no longer exist" })
            }

            const nextRoles = [...new Set([...(existing?.roles || []).map(String), ...grantedRoleIds])]
            const nextScope = [...new Set([...(existing?.scopeOrganizationIDs || []).map(String), orgId.toString()])]
            // Same dependency-aware flattening the Roles & Permissions screen uses, so an
            // "Edit" role automatically carries the "View" it depends on.
            const flattenedPermissions = await recalculateFlattenedPermissions(
                nextRoles,
                existing?.customPermissions || [],
                existing?.deniedPermissions || []
            )

            await PermissionAssignment.findOneAndUpdate(
                { user: userId, userModel },
                {
                    $set: {
                        roles: nextRoles,
                        scopeOrganizationIDs: nextScope,
                        flattenedPermissions,
                        isActive: true,
                        lastUpdatedBy: req.AdminId || req.HRid,
                        lastUpdatedByModel: req.AdminId ? "Admin" : "HumanResources",
                    },
                },
                { upsert: true, new: true }
            )
        } else {
            // Full Owner — the one place Owner is minted, shared with org-create and the
            // dedicated-tenant bootstrap. merge:true so adding this org can't strip the
            // organizations they already own.
            await assignOwnerRole({
                userId,
                userModel,
                orgIds: [orgId],
                actor: { id: req.AdminId || req.HRid, model: req.AdminId ? "Admin" : "HumanResources" },
                merge: true,
            })
        }

        // Apply the attendance/payroll choices to the Employee record itself. Only the fields
        // that were actually sent are touched, so an untouched dialog can't silently reset
        // someone's existing exemption.
        if (userModel === "Employee" && (attendanceTracking !== undefined || payrollApplicable !== undefined || weeklyOffEligibility !== undefined)) {
            const empUpdate = {}
            if (["Default", "Tracked", "Exempt"].includes(attendanceTracking)) {
                empUpdate.attendanceTracking = attendanceTracking
                empUpdate.attendanceExemptionReason = attendanceTracking === "Exempt"
                    ? (attendanceExemptionReason || "")
                    : ""
            }
            if (typeof payrollApplicable === "boolean") empUpdate.payrollApplicable = payrollApplicable
            if (["Default", "Exempt", "Gated"].includes(weeklyOffEligibility)) empUpdate.weeklyOffEligibility = weeklyOffEligibility
            if (Object.keys(empUpdate).length) {
                await Employee.updateOne({ _id: userId }, { $set: empUpdate })
            }
        }

        const accessLabel = accessMode === "custom" ? "custom access" : "Owner role"
        logAction(req, "UPDATE", userModel, user._id, userModel, null, null,
            `${accessLabel} granted over ${organization.name}: ${user.firstname} ${user.lastname || ""}`.trim())

        return res.status(200).json({
            success: true,
            message: accessMode === "custom"
                ? `${user.firstname} has been given access to ${organization.name}`
                : `${user.firstname} is now an Owner of ${organization.name}`,
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Update an Owner's own details (name / email / contact) from the Owners screen.
// Owners live in different collections, so this dispatches on userModel just like the reset
// above, and re-checks Owner-of-this-org before writing. Only identity fields are editable
// here — role, permissions and org scope stay with Roles & Permissions, which is where the
// consequences of changing them are actually explained.
export const HandleUpdateOrgOwner = async (req, res) => {
    try {
        const { organizationID } = req.params
        const { userId, userModel, firstname, lastname, email, contactnumber } = req.body

        if (!userId) {
            return res.status(400).json({ success: false, message: "Owner is required" })
        }
        if (!firstname || !String(firstname).trim()) {
            return res.status(400).json({ success: false, message: "First name is required" })
        }
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ success: false, message: "Please provide a valid email address" })
        }
        if (contactnumber && !/^\d{10}$/.test(String(contactnumber))) {
            return res.status(400).json({ success: false, message: "Contact number must be exactly 10 digits" })
        }
        // Was relying entirely on the route's authorize('ORG_EDIT') to have already scoped
        // :organizationID — bare authorize() no-ops for any account with no PermissionAssignment
        // row, so an out-of-scope HR-Admin could rewrite ANY tenant's Owner identity fields.
        if (!(await guardOrgScope(req, res, organizationID))) return

        const ownerRole = await findOwnerRole()
        if (!ownerRole) {
            return res.status(400).json({ success: false, message: "Owner role is not configured" })
        }

        const orgId = new mongoose.Types.ObjectId(organizationID.toString())
        const assignment = await PermissionAssignment.findOne({
            user: userId,
            roles: ownerRole._id,
            isActive: true,
            $or: [{ scopeOrganizationIDs: orgId }, { scopeOrganizationIDs: { $size: 0 } }],
        }).select("userModel").lean()
        if (!assignment) {
            return res.status(404).json({ success: false, message: "That user is not an Owner of this organization" })
        }

        const modelName = userModel || assignment.userModel || "HumanResources"
        let Model
        try {
            Model = getModel(modelName)
        } catch {
            return res.status(400).json({ success: false, message: `Unsupported owner type: ${modelName}` })
        }

        const user = await Model.findById(userId)
        if (!user) {
            return res.status(404).json({ success: false, message: "Owner account not found" })
        }

        // Email/contact are login identifiers — don't let an edit collide with another account
        // in the SAME collection and silently break one of the two logins.
        if (email && email !== user.email) {
            const clash = await Model.findOne({ email, _id: { $ne: user._id } }).select("_id").lean()
            if (clash) {
                return res.status(400).json({ success: false, message: "Another account in this collection already uses that email" })
            }
        }
        if (contactnumber && contactnumber !== user.contactnumber) {
            const clash = await Model.findOne({ contactnumber, _id: { $ne: user._id } }).select("_id").lean()
            if (clash) {
                return res.status(400).json({ success: false, message: "Another account in this collection already uses that contact number" })
            }
        }

        const before = { firstname: user.firstname, lastname: user.lastname, email: user.email, contactnumber: user.contactnumber }

        user.firstname = String(firstname).trim()
        user.lastname = lastname != null ? String(lastname).trim() : user.lastname
        if (email) user.email = email
        if (contactnumber) user.contactnumber = contactnumber
        await user.save()

        logAction(req, "UPDATE", modelName, user._id, modelName, before,
            { firstname: user.firstname, lastname: user.lastname, email: user.email, contactnumber: user.contactnumber },
            `Owner details updated: ${user.firstname} ${user.lastname || ""}`.trim())

        return res.status(200).json({
            success: true,
            message: "Owner updated successfully",
            data: { _id: user._id, firstname: user.firstname, lastname: user.lastname, email: user.email, contactnumber: user.contactnumber },
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Bring an Owner's HR and Employee logins back onto ONE password, without choosing a new one.
//
// This is the UI equivalent of scripts/linkOwnerEmployeeAccounts.js. It exists because the
// symptom is invisible otherwise: the person genuinely holds HR + Manager + Owner, but since
// UnifiedAuth tries a single password against every collection, whichever record does not
// match is simply never reported — so the role switcher shows nothing to switch to.
//
// `source` decides which existing password survives; nothing is re-hashed, the hash is copied.
export const HandleSyncOwnerPasswords = async (req, res) => {
    try {
        const { organizationID } = req.params
        const { userId, source = "hr" } = req.body

        if (!userId) {
            return res.status(400).json({ success: false, message: "Owner is required" })
        }
        if (!["hr", "employee"].includes(source)) {
            return res.status(400).json({ success: false, message: 'source must be "hr" or "employee"' })
        }
        // Was relying entirely on the route's authorize('ORG_EDIT') to have already scoped
        // :organizationID — bare authorize() no-ops for any account with no PermissionAssignment
        // row, so an out-of-scope HR-Admin could overwrite ANY tenant's Owner credentials.
        if (!(await guardOrgScope(req, res, organizationID))) return

        const ownerRole = await findOwnerRole()
        if (!ownerRole) {
            return res.status(400).json({ success: false, message: "Owner role is not configured" })
        }

        const orgId = new mongoose.Types.ObjectId(organizationID.toString())
        const assignment = await PermissionAssignment.findOne({
            user: userId,
            roles: ownerRole._id,
            isActive: true,
            $or: [{ scopeOrganizationIDs: orgId }, { scopeOrganizationIDs: { $size: 0 } }],
        }).select("userModel").lean()
        if (!assignment) {
            return res.status(404).json({ success: false, message: "That user is not an Owner of this organization" })
        }

        // Resolve the pair by email, whichever side was clicked.
        const clickedModel = assignment.userModel || "HumanResources"
        let ClickedModel
        try { ClickedModel = getModel(clickedModel) } catch {
            return res.status(400).json({ success: false, message: `Unsupported owner type: ${clickedModel}` })
        }
        const clicked = await ClickedModel.findById(userId).select("email firstname lastname")
        if (!clicked?.email) {
            return res.status(400).json({ success: false, message: "This owner has no email, so their logins cannot be matched up" })
        }

        const hr = await HumanResources.findOne({ email: clicked.email }).select("password firstname")
        const emp = await Employee.findOne({ email: clicked.email }).select("password")
        if (!hr || !emp) {
            return res.status(400).json({ success: false, message: "This owner does not have both an HR and an Employee login, so there is nothing to sync" })
        }
        if (hr.password === emp.password) {
            return res.status(200).json({ success: true, message: "Already in sync — one password already opens both." })
        }

        if (source === "hr") {
            await Employee.updateOne({ _id: emp._id }, { $set: { password: hr.password } })
        } else {
            await HumanResources.updateOne({ _id: hr._id }, { $set: { password: emp.password } })
        }

        logAction(req, "UPDATE", clickedModel, clicked._id, clickedModel, null, null,
            `Owner logins re-synced onto the ${source.toUpperCase()} password: ${clicked.firstname} ${clicked.lastname || ""}`.trim())

        return res.status(200).json({
            success: true,
            message: `Done — their ${source === "hr" ? "HR" : "Employee"} password now opens both logins, so every role shows up at sign-in.`,
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Reset an Owner's password from the org edit screen's Owners panel.
// Owners live in different collections (HR / Employee / Admin), so this dispatches on the
// userModel the list returned instead of making the caller pick the right reset endpoint.
// Gated identically to the owners list (ORG_EDIT, org-scoped) — and it verifies the target
// really is an Owner of THIS org, so the route can't be used to reset arbitrary accounts.
export const HandleResetOwnerPassword = async (req, res) => {
    try {
        const { organizationID } = req.params
        const { userId, userModel, newPassword } = req.body

        if (!userId || !newPassword) {
            return res.status(400).json({ success: false, message: "Owner and new password are required" })
        }
        if (newPassword.length < 6) {
            return res.status(400).json({ success: false, message: "Password must be at least 6 characters long" })
        }
        // Was relying entirely on the route's authorize('ORG_EDIT') to have already scoped
        // :organizationID to the caller — but bare authorize() is a no-op for any account
        // with no PermissionAssignment row (the common case for a plain HR account), so an
        // out-of-scope HR-Admin could reset ANY tenant's Owner password. Explicit check here
        // as the real boundary, not a route-middleware assumption.
        if (!(await guardOrgScope(req, res, organizationID))) return

        const ownerRole = await findOwnerRole()
        if (!ownerRole) {
            return res.status(400).json({ success: false, message: "Owner role is not configured" })
        }

        // Confirm this user actually owns this org before touching their credentials.
        const orgId = new mongoose.Types.ObjectId(organizationID.toString())
        const assignment = await PermissionAssignment.findOne({
            user: userId,
            roles: ownerRole._id,
            isActive: true,
            $or: [{ scopeOrganizationIDs: orgId }, { scopeOrganizationIDs: { $size: 0 } }],
        }).select("userModel").lean()
        if (!assignment) {
            return res.status(404).json({ success: false, message: "That user is not an Owner of this organization" })
        }

        const modelName = userModel || assignment.userModel || "HumanResources"
        let Model
        try {
            Model = getModel(modelName)
        } catch {
            return res.status(400).json({ success: false, message: `Unsupported owner type: ${modelName}` })
        }

        const user = await Model.findById(userId)
        if (!user) {
            return res.status(404).json({ success: false, message: "Owner account not found" })
        }

        const hashed = await bcrypt.hash(newPassword, 10)
        user.password = hashed
        await user.save()

        // Apply the SAME hash to their counterpart record on the same email.
        //
        // UnifiedAuth derives availableRoles by trying one password against every collection,
        // so letting the two drift is what silently reduces a multi-role person to a single
        // role at login. Resetting only the record you clicked is how they drifted in the
        // first place, so a reset here always re-syncs both.
        const counterparts = []
        if (user.email) {
            if (modelName !== "Employee") {
                const emp = await Employee.findOne({ email: user.email }).select("_id")
                if (emp) { await Employee.updateOne({ _id: emp._id }, { $set: { password: hashed } }); counterparts.push("Employee") }
            }
            if (modelName !== "HumanResources") {
                const hr = await HumanResources.findOne({ email: user.email }).select("_id")
                if (hr) { await HumanResources.updateOne({ _id: hr._id }, { $set: { password: hashed } }); counterparts.push("HR") }
            }
        }

        logAction(req, "RESET_PASSWORD", modelName, user._id, modelName, null, null,
            `Owner password reset: ${user.firstname} ${user.lastname || ""}`.trim())

        return res.status(200).json({
            success: true,
            message: counterparts.length
                ? `Password reset — their ${counterparts.join(" and ")} login now uses the same password, so all their roles appear at sign-in.`
                : "Owner password reset successfully",
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Get All HR Users
export const HandleGetAllHR = async (req, res) => {
    try {
        const { organizationID } = req.query

        let targetOrgID = organizationID;
        // If HR user, force their organization
        if (req.HRid && req.ORGID) {
            targetOrgID = req.ORGID;
        }

        let query = {}
        if (targetOrgID) {
            const [descendantIds, ancestorIds] = await Promise.all([
                fetchDescendantOrganizationIds(targetOrgID),
                fetchAncestorOrganizationIds(targetOrgID),
            ]);
            const orgSet = new Set([targetOrgID.toString(), ...descendantIds.map(String), ...ancestorIds.map(String)]);
            // A scoped caller must also see HR users of any explicitly granted sibling company
            // — no tree walk from their own org reaches those (docs/ORG_SCOPE.md).
            if (req.HRid && req.ORGID) {
                for (const id of await resolveScopedOrgIds(req)) orgSet.add(id);
            }
            query.organizationID = { $in: [...orgSet] };
        }

        const HRs = await HumanResources.find(query)
            .populate("organizationID", "name OrganizationURL OrganizationMail")
            .populate("department", "name")
            .populate("createdById", "firstname lastname email")
            .populate("linkedEmployeeID", "firstname lastname empCode organizationID")
            .select("-password -verificationtoken -resetpasswordtoken")
            .sort({ createdAt: -1 })

        const hrIds = HRs.map(h => h._id)
        const assignments = await PermissionAssignment.find({
            user: { $in: hrIds }, userModel: "HumanResources", isActive: true
        }).populate("roles", "name")
        const permMap = {}
        const scopeMap = {}
        for (const a of assignments) {
            permMap[a.user.toString()] = (a.roles || []).map(r => r.name).filter(Boolean)
            scopeMap[a.user.toString()] = (a.scopeOrganizationIDs || []).map(String)
        }

        // Resolve granted-org NAMES so the list can show a multi-org grant instead of leaving
        // it invisible (docs/ORG_SCOPE.md). One extra query for the whole page, not per row.
        const allScopeIds = [...new Set(Object.values(scopeMap).flat())]
        const scopeOrgNameById = new Map(
            allScopeIds.length
                ? (await Organization.find({ _id: { $in: allScopeIds } }).select("name").lean())
                    .map(o => [o._id.toString(), o.name])
                : []
        )

        const data = HRs.map(h => ({
            ...h.toObject(),
            permissionRoles: permMap[h._id.toString()] || [],
            scopeOrganizationNames: (scopeMap[h._id.toString()] || [])
                .map(id => scopeOrgNameById.get(id))
                .filter(Boolean)
        }))

        return res.status(200).json({ success: true, data })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// Mark HR as Verified (admin override — skips email flow)
export const HandleVerifyHR = async (req, res) => {
    try {
        const { id } = req.params
        const hr = await HumanResources.findByIdAndUpdate(
            id,
            { isverified: true, verificationtoken: null },
            { new: true }
        ).select("-password -verificationtoken -resetpasswordtoken")
        if (!hr) return res.status(404).json({ success: false, message: "HR user not found" })
        logAction(req, "UPDATE", "HumanResources", id, "HumanResources", { isverified: false }, { isverified: true }, `HR ${hr.email} manually verified`)
        return res.status(200).json({ success: true, message: "HR user verified successfully", data: hr })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// Update Organization
export const HandleUpdateOrganization = async (req, res) => {
    try {
        const { organizationID } = req.params
        const {
            name, shortName, description, OrganizationURL, OrganizationMail, gstNo, Address,
            orgType, parentOrganizationID, location, attendanceConfig, visitReportConfig,
            allowCrossOrgManagers, requireCrossOrgApproval,
            enforceGroupUniqueEmpCodes,
            showDeputedSalaryToHost,
            deputationApprovalMode,
            PAN, TAN, CIN, businessType,
            fiscalYearStart, leaveYearStart, payrollCycleDate, payrollAutoTrueUp, currency, timezone,
            logo, website, phone,
            brandLogo, brandPrimary, defaultTheme,
            attendanceStatusColors,
            industry, foundedYear, orgSize,
            defaultProbationDays, defaultNoticePeriodDays,
            tenantCode, whatsappEnabled,
            // Per-child WhatsApp editor from the org form (group parents only):
            //   whatsappChildScopeIDs   — every active child shown in the editor (the universe)
            //   whatsappApplyToChildIDs — the subset that should end up ON; the rest of the scope
            //                             is turned OFF. Both are intersected with real descendants.
            whatsappApplyToChildIDs, whatsappChildScopeIDs,
            // Biometric-machine attendance integration (nested config object)
            biometricConfig,
            // Per-org feature toggles (e.g. Owner enabling Audit Log for one child org but not another).
            // All of these now live in featuresConfig.moduleToggles — see utils/orgFeatureToggles.js.
            auditEnabled, visitTrackingEnabled, autoTravelClaimEnabled, idleTrackingAlertsEnabled,
            liveTrackingModuleEnabled,
            // Recruitment module per-org toggles
            recruitmentEnabled, autoConvertHiredToEmployee, kickoffProbation,
            // Shift Management module master switch
            shiftsEnabled,
            // Letters & Documents, Reports, Loans & Advance, Appraisal & KPI, Executive
            // Insights module master switches (all bucket-only, no legacy field)
            lettersModuleEnabled, reportsModuleEnabled, loansModuleEnabled, appraisalModuleEnabled,
            executiveInsightsEnabled
        } = req.body

        const organization = await Organization.findById(organizationID)
        if (!organization) {
            return res.status(404).json({ success: false, message: "Organization not found" })
        }

        // Hierarchy scope: HR may only edit orgs within their own tree (Admin unrestricted)
        if (!(await isOrgInWriteScope(req, organizationID))) {
            return res.status(403).json({ success: false, message: "Access Denied: You can only edit organizations within your own hierarchy." })
        }

        const oldOrganization = organization.toObject();

        // Check if updated name conflicts with existing organizations
        if (name && name !== organization.name) {
            const existingOrg = await Organization.findOne({
                _id: { $ne: new mongoose.Types.ObjectId(organizationID) },
                name: name
            })

            if (existingOrg) {
                return res.status(400).json({ success: false, message: "Organization with this name already exists" })
            }
        }

        // Update fields
        if (name) organization.name = name
        if (shortName !== undefined) organization.shortName = shortName
        if (description) organization.description = description
        if (OrganizationURL) organization.OrganizationURL = OrganizationURL
        if (OrganizationMail) organization.OrganizationMail = OrganizationMail
        if (gstNo !== undefined) organization.gstNo = gstNo
        if (Address !== undefined) organization.Address = Address
        if (orgType) organization.orgType = orgType
        if (parentOrganizationID !== undefined) organization.parentOrganization = parentOrganizationID || null
        if (whatsappEnabled !== undefined) organization.whatsappEnabled = !!whatsappEnabled
        // shiftsEnabled is written into featuresConfig.moduleToggles below now, not this
        // legacy top-level field — see the "Per-org feature toggles" merge block.

        // Per-child WhatsApp editor. The admin sees every active child with a checkbox reflecting
        // its current setting; on save we drive each shown child to its checked state — ticked → ON,
        // unticked → OFF. Explicit per-company control rather than silent inheritance (WhatsApp is
        // billable, so every company keeps a real switch of its own).
        // SECURITY: both lists are intersected with this org's ACTUAL descendants, so a crafted
        // request can't flip — or read the scope of — a company outside this group. Applied after
        // the parent's own save so a failure here can't leave the parent unsaved.
        let whatsappChildOps = null;
        if (Array.isArray(whatsappChildScopeIDs) && whatsappChildScopeIDs.length) {
            const descendants = await fetchDescendantOrganizationIds(organization._id);
            const allowed = new Set(descendants.map(id => id.toString()));
            const scope = [...new Set(whatsappChildScopeIDs.map(id => id?.toString()).filter(Boolean))]
                .filter(id => allowed.has(id));
            const onSet = new Set((whatsappApplyToChildIDs || [])
                .map(id => id?.toString()).filter(Boolean).filter(id => allowed.has(id)));
            const turnOn = scope.filter(id => onSet.has(id));
            const turnOff = scope.filter(id => !onSet.has(id));
            if (turnOn.length || turnOff.length) whatsappChildOps = { turnOn, turnOff };
        }

        // Per-org feature toggles. Merge into featuresConfig (preserve ALL siblings,
        // incl. recruitmentConfig — never clobber). Simple on/off switches go into
        // featuresConfig.moduleToggles (see utils/orgFeatureToggles.js) — this is the
        // ONLY place new saves write shiftsEnabled/visitTrackingEnabled/auditEnabled/
        // autoTravelClaimEnabled/idleTrackingAlertsEnabled/liveTrackingModuleEnabled/
        // recruitmentEnabled/lettersModuleEnabled; the old named fields are read-only
        // legacy fallbacks now (getModuleToggle checks moduleToggles first).
        if (shiftsEnabled !== undefined || auditEnabled !== undefined || visitTrackingEnabled !== undefined ||
            autoTravelClaimEnabled !== undefined || idleTrackingAlertsEnabled !== undefined ||
            liveTrackingModuleEnabled !== undefined || lettersModuleEnabled !== undefined ||
            reportsModuleEnabled !== undefined || loansModuleEnabled !== undefined || appraisalModuleEnabled !== undefined ||
            executiveInsightsEnabled !== undefined ||
            recruitmentEnabled !== undefined || autoConvertHiredToEmployee !== undefined || kickoffProbation !== undefined) {
            const existing = organization.featuresConfig
                ? (organization.featuresConfig.toObject ? organization.featuresConfig.toObject() : { ...organization.featuresConfig })
                : {};
            existing.moduleToggles = { ...(existing.moduleToggles || {}) };
            if (shiftsEnabled !== undefined) existing.moduleToggles.shiftsEnabled = !!shiftsEnabled;
            if (visitTrackingEnabled !== undefined) existing.moduleToggles.visitTrackingEnabled = !!visitTrackingEnabled;
            if (auditEnabled !== undefined) existing.moduleToggles.auditEnabled = !!auditEnabled;
            if (autoTravelClaimEnabled !== undefined) existing.moduleToggles.autoTravelClaimEnabled = !!autoTravelClaimEnabled;
            if (idleTrackingAlertsEnabled !== undefined) existing.moduleToggles.idleTrackingAlertsEnabled = !!idleTrackingAlertsEnabled;
            if (liveTrackingModuleEnabled !== undefined) existing.moduleToggles.liveTrackingModuleEnabled = !!liveTrackingModuleEnabled;
            if (recruitmentEnabled !== undefined) existing.moduleToggles.recruitmentEnabled = !!recruitmentEnabled;
            if (lettersModuleEnabled !== undefined) existing.moduleToggles.lettersModuleEnabled = !!lettersModuleEnabled;
            if (reportsModuleEnabled !== undefined) existing.moduleToggles.reportsModuleEnabled = !!reportsModuleEnabled;
            if (loansModuleEnabled !== undefined) existing.moduleToggles.loansModuleEnabled = !!loansModuleEnabled;
            if (appraisalModuleEnabled !== undefined) existing.moduleToggles.appraisalModuleEnabled = !!appraisalModuleEnabled;
            if (executiveInsightsEnabled !== undefined) existing.moduleToggles.executiveInsightsEnabled = !!executiveInsightsEnabled;
            if (autoConvertHiredToEmployee !== undefined || kickoffProbation !== undefined) {
                existing.recruitmentConfig = {
                    ...(existing.recruitmentConfig || {}),
                    ...(autoConvertHiredToEmployee !== undefined && { autoConvertHiredToEmployee: !!autoConvertHiredToEmployee }),
                    ...(kickoffProbation !== undefined && { kickoffProbation: !!kickoffProbation }),
                };
            }
            organization.featuresConfig = existing;
            organization.markModified('featuresConfig');
        }

        // Update location and attendance config
        if (location) {
            organization.location = {
                lat: location.lat || organization.location?.lat,
                lng: location.lng || organization.location?.lng,
                address: location.address || organization.location?.address
            }
        }

        if (attendanceConfig) {
            organization.attendanceConfig = {
                maxDistanceMeters: attendanceConfig.maxDistanceMeters !== undefined
                    ? Number(attendanceConfig.maxDistanceMeters)
                    : organization.attendanceConfig?.maxDistanceMeters,
                allowRemote: attendanceConfig.allowRemote !== undefined
                    ? attendanceConfig.allowRemote
                    : organization.attendanceConfig?.allowRemote,
                photoRequired: attendanceConfig.photoRequired !== undefined
                    ? attendanceConfig.photoRequired
                    : organization.attendanceConfig?.photoRequired,
                selfieSource: attendanceConfig.selfieSource !== undefined
                    ? attendanceConfig.selfieSource
                    : (organization.attendanceConfig?.selfieSource || 'camera'),
                photoRequiredFor: attendanceConfig.photoRequiredFor !== undefined
                    ? attendanceConfig.photoRequiredFor
                    : organization.attendanceConfig?.photoRequiredFor,
                requirePhotoOnCheckout: attendanceConfig.requirePhotoOnCheckout !== undefined
                    ? !!attendanceConfig.requirePhotoOnCheckout
                    : organization.attendanceConfig?.requirePhotoOnCheckout,
                punchMode: attendanceConfig.punchMode !== undefined
                    ? attendanceConfig.punchMode
                    : (organization.attendanceConfig?.punchMode || DEFAULT_PUNCH_MODE),
                geoAutoAttendanceEnabled: attendanceConfig.geoAutoAttendanceEnabled !== undefined
                    ? !!attendanceConfig.geoAutoAttendanceEnabled
                    : organization.attendanceConfig?.geoAutoAttendanceEnabled,
                geoAutoAttendanceMode: attendanceConfig.geoAutoAttendanceMode !== undefined
                    ? attendanceConfig.geoAutoAttendanceMode
                    : organization.attendanceConfig?.geoAutoAttendanceMode
            }
        }

        if (visitReportConfig) {
            organization.visitReportConfig = {
                selfieRequired: visitReportConfig.selfieRequired !== undefined
                    ? visitReportConfig.selfieRequired
                    : organization.visitReportConfig?.selfieRequired,
                approverMode: visitReportConfig.approverMode !== undefined
                    ? visitReportConfig.approverMode
                    : organization.visitReportConfig?.approverMode,
                // Only meaningful when approverMode === 'SpecificHR'; store null otherwise.
                approverHRId: visitReportConfig.approverMode === 'SpecificHR'
                    ? (visitReportConfig.approverHRId || null)
                    : null
            }
        }

        if (allowCrossOrgManagers !== undefined) {
            const newValue = allowCrossOrgManagers === true || allowCrossOrgManagers === false
                ? allowCrossOrgManagers
                : null;

            // Flip-to-disabled guard: if the resolved policy was effectively ON and the new explicit
            // value would make it OFF, warn if employees already have cross-org assignments. The caller
            // must pass `force: true` to proceed — giving Admin a chance to audit first.
            const oldResolved = await resolveInheritedOrgFlag(organization._id, "allowCrossOrgManagers", false);
            const tempNew = newValue === null ? await resolveInheritedOrgFlag(organization.parentOrganization, "allowCrossOrgManagers", false) : newValue;
            const flippingToOff = oldResolved === true && tempNew === false;
            if (flippingToOff && !req.body.forceDisableCrossOrg) {
                const descendantIds = await fetchDescendantOrganizationIds(organization._id);
                const affectedOrgIds = [organization._id, ...descendantIds];
                const ancestorIdsOfOrg = await fetchAncestorOrganizationIds(organization._id);
                const defaultScope = new Set([organization._id.toString(), ...ancestorIdsOfOrg.map(String)]);
                // Count employees in affected orgs whose primary manager sits outside their default scope
                const affected = await Employee.aggregate([
                    { $match: { organizationID: { $in: affectedOrgIds.map(i => new mongoose.Types.ObjectId(i)) }, status: "Active", reportingManagerIDs: { $ne: [] } } },
                    { $lookup: { from: "employees", localField: "reportingManagerIDs", foreignField: "_id", as: "managers" } },
                    { $project: { managers: { $map: { input: "$managers", as: "m", in: "$$m.organizationID" } } } }
                ]);
                const wouldBreak = affected.filter(e => (e.managers || []).some(oid => !defaultScope.has(oid?.toString()))).length;
                if (wouldBreak > 0) {
                    return res.status(409).json({
                        success: false,
                        requiresForce: true,
                        affectedCount: wouldBreak,
                        message: `Disabling cross-org managers would orphan ${wouldBreak} existing cross-org assignment(s) under this org tree. Run the audit script or pass forceDisableCrossOrg=true to proceed (stale assignments will be silently grandfathered until the next save of each employee).`
                    });
                }
            }

            organization.allowCrossOrgManagers = newValue;
        }

        if (requireCrossOrgApproval !== undefined) {
            organization.requireCrossOrgApproval = !!requireCrossOrgApproval;
        }

        if (enforceGroupUniqueEmpCodes !== undefined) {
            organization.enforceGroupUniqueEmpCodes =
                enforceGroupUniqueEmpCodes === true || enforceGroupUniqueEmpCodes === false ? enforceGroupUniqueEmpCodes : null;
        }

        // DEPUTATION.md §7.1. No flip-guard needed (unlike allowCrossOrgManagers, which can
        // orphan live manager assignments when disabled) — this only gates what a host org
        // is shown, so turning it off breaks no stored relationship. The hierarchy cache is
        // cleared unconditionally further down, which already covers this field.
        if (showDeputedSalaryToHost !== undefined) {
            organization.showDeputedSalaryToHost =
                showDeputedSalaryToHost === true || showDeputedSalaryToHost === false ? showDeputedSalaryToHost : null;
        }

        // Deputation approval workflow (DEPUTATION.md §6, Phase 3) — same tri-state
        // pattern as showDeputedSalaryToHost just above, string instead of boolean. No
        // flip-guard needed here either: switching modes only changes where the NEXT
        // deputation's create/release call lands (§13's HandleAddDeputation/
        // HandleReleaseDeputation both resolve the mode fresh on every call), it cannot
        // orphan an in-flight one. The hierarchy cache clear further down covers this too.
        if (deputationApprovalMode !== undefined) {
            organization.deputationApprovalMode = DEPUTATION_APPROVAL_MODES.includes(deputationApprovalMode)
                ? deputationApprovalMode : null;
        }

        // New fields — Group A (isRootOrg/status/plan via subscription endpoint only)
        if (tenantCode !== undefined) {
            const normalized = tenantCode ? tenantCode.toUpperCase().trim() : null
            if (normalized && normalized !== organization.tenantCode) {
                const taken = await Organization.findOne({ tenantCode: normalized, _id: { $ne: organization._id } })
                if (taken) return res.status(400).json({ success: false, message: `Tenant code '${normalized}' is already in use.` })
            }
            organization.tenantCode = normalized
        }
        if (PAN !== undefined) organization.PAN = PAN
        if (TAN !== undefined) organization.TAN = TAN
        if (CIN !== undefined) organization.CIN = CIN
        if (businessType !== undefined) organization.businessType = businessType || null
        if (fiscalYearStart !== undefined) organization.fiscalYearStart = fiscalYearStart
        if (leaveYearStart !== undefined) organization.leaveYearStart = leaveYearStart
        if (payrollCycleDate !== undefined) organization.payrollCycleDate = payrollCycleDate
        if (payrollAutoTrueUp !== undefined) organization.payrollAutoTrueUp = payrollAutoTrueUp
        if (currency !== undefined) organization.currency = currency
        if (timezone !== undefined) organization.timezone = timezone
        // Inline data-URIs → disk storage (keep only the ref); http URLs / existing refs /
        // re-submitted signed media URLs are normalised by storeImageIfInline.
        if (logo !== undefined) organization.logo = await storeImageIfInline(logo, { category: 'org-branding', subpath: String(organization._id) })
        if (website !== undefined) organization.website = website
        if (phone !== undefined) organization.phone = phone
        if (brandLogo !== undefined) {
            // Allow http(s) URLs, data:image/* URIs, existing refs / signed media URLs,
            // or empty. Cap raw inline uploads at 300KB before we write them to disk.
            if (typeof brandLogo !== "string") {
                return res.status(400).json({ success: false, message: "brandLogo must be a string (URL or data-URI)." })
            }
            if (brandLogo.length > 300 * 1024) {
                return res.status(413).json({ success: false, message: "Brand logo too large. Use an image under 200KB or paste an external URL." })
            }
            const looksValid = brandLogo === ""
                || /^https?:\/\//i.test(brandLogo)
                || /^data:image\/(png|jpe?g|svg\+xml|webp|gif);base64,/i.test(brandLogo)
                || brandLogo.startsWith("/uploads/")
                || brandLogo.includes("/api/v1/media?")
            if (!looksValid) {
                return res.status(400).json({ success: false, message: "brandLogo must be empty, an http(s) URL, or a data:image/* URI." })
            }
            organization.brandLogo = await storeImageIfInline(brandLogo, { category: 'org-branding', subpath: String(organization._id) })
        }
        if (brandPrimary !== undefined) {
            if (typeof brandPrimary !== "string") {
                return res.status(400).json({ success: false, message: "brandPrimary must be a hex color string or empty." })
            }
            if (brandPrimary !== "" && !/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(brandPrimary.trim())) {
                return res.status(400).json({ success: false, message: "brandPrimary must be a hex color (e.g. #3b82f6) or empty." })
            }
            organization.brandPrimary = brandPrimary
        }
        if (defaultTheme !== undefined) organization.defaultTheme = defaultTheme
        if (attendanceStatusColors !== undefined) {
            // Dialog always sends the FULL current override map → replace wholesale.
            // {} (or all-empty values) clears every override → org inherits again.
            const statusColorsDoc = sanitizeAttendanceStatusColors(attendanceStatusColors)
            if (statusColorsDoc === null) {
                return res.status(400).json({ success: false, message: "attendanceStatusColors must map status codes (P, A, MI, …) to 6-digit hex colors like #22c55e." })
            }
            organization.attendanceStatusColors = Object.keys(statusColorsDoc).length > 0 ? statusColorsDoc : undefined
        }
        if (industry !== undefined) organization.industry = industry
        if (foundedYear !== undefined) organization.foundedYear = foundedYear
        if (orgSize) organization.orgSize = orgSize
        if (defaultProbationDays !== undefined) organization.defaultProbationDays = defaultProbationDays
        if (defaultNoticePeriodDays !== undefined) organization.defaultNoticePeriodDays = defaultNoticePeriodDays

        // Biometric integration config — rebuild from the incoming payload, preserving the stored
        // deviceKey and any omitted values. markModified since it's a nested/subdoc object.
        if (biometricConfig !== undefined) {
            const existingBio = organization.biometricConfig
                ? (organization.biometricConfig.toObject ? organization.biometricConfig.toObject() : { ...organization.biometricConfig })
                : {}
            organization.biometricConfig = sanitizeBiometricConfig(biometricConfig, existingBio)
            organization.markModified('biometricConfig')
        }

        await organization.save()
        Organization.clearCache(organization._id)
        // Hierarchy/flag cache for this org and its children is stale after ANY update —
        // not just parentOrganizationID changes (e.g. allowCrossOrgManagers, requireCrossOrgApproval,
        // enforceGroupUniqueEmpCodes all inherit down the tree and are cached in utils/hierarchy.js).
        {
            const descendants = await fetchDescendantOrganizationIds(organization._id)
            clearHierarchyCache(organization._id, descendants)
            clearCrossOrgApprovalCache(organization._id)
        }

        logAction(req, "UPDATE", "Organization", organization._id, "Organization", oldOrganization, organization.toObject(), `Organization Updated: ${organization.name}`);

        // Drive each shown child to its checked state (already intersected with real descendants).
        // Two targeted updateMany calls rather than a per-doc loop. Each child's own switch is
        // written, so it stays visible and independently editable on that company's form.
        if (whatsappChildOps) {
            const { turnOn, turnOff } = whatsappChildOps;
            if (turnOn.length) await Organization.updateMany({ _id: { $in: turnOn } }, { $set: { whatsappEnabled: true } });
            if (turnOff.length) await Organization.updateMany({ _id: { $in: turnOff } }, { $set: { whatsappEnabled: false } });
            for (const childId of [...turnOn, ...turnOff]) Organization.clearCache(childId);
            logAction(
                req, "UPDATE", "Organization", organization._id, "Organization", {}, {},
                `WhatsApp updated on child companies of ${organization.name}: ${turnOn.length} on, ${turnOff.length} off`
            );
        }

        // Handle hierarchy changes if parentOrganizationID is provided
        if (parentOrganizationID !== undefined) {
            // Remove existing hierarchy entry for this org as a child
            await OrganizationHierarchy.deleteMany({ childOrganizationID: organizationID })

            // If new parent is provided (not empty string), create new hierarchy
            if (parentOrganizationID) {
                const typeDoc = await OrganizationType.findById(orgType || organization.orgType)
                await OrganizationHierarchy.create({
                    parentOrganizationID: parentOrganizationID,
                    childOrganizationID: organizationID,
                    levelName: typeDoc ? typeDoc.name : "Unknown",
                    depth: 1
                })
            }
        }

        return res.status(200).json({ success: true, message: "Organization Updated Successfully", data: organization })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Link HR to Organization
export const HandleLinkHRToOrganization = async (req, res) => {
    try {
        const { hrID, organizationID } = req.body

        if (!hrID || !organizationID) {
            return res.status(400).json({ success: false, message: "HR ID and Organization ID are required" })
        }

        const hr = await HumanResources.findById(hrID)
        if (!hr) {
            return res.status(404).json({ success: false, message: "HR not found" })
        }

        const organization = await Organization.findById(organizationID)
        if (!organization) {
            return res.status(404).json({ success: false, message: "Organization not found" })
        }

        // If HR already has an organization, remove from old organization
        if (hr.organizationID) {
            const oldOrg = await Organization.findById(hr.organizationID)
            if (oldOrg) {
                oldOrg.HRs = oldOrg.HRs.filter(id => id.toString() !== hrID)
                await oldOrg.save()
            }
        }

        // Update HR's organization
        hr.organizationID = organization._id
        await hr.save()

        // Add HR to new organization if not already present
        const isAlreadyLinked = organization.HRs.some(id => id.toString() === hrID)
        if (!isAlreadyLinked) {
            organization.HRs.push(hr._id)
            await organization.save()
        }

        logAction(req, "UPDATE", "HumanResources", hr._id, "HumanResources", { organizationID: hr.organizationID }, { organizationID: organization._id }, `HR Linked to Organization: ${hr.firstname} ${hr.lastname} -> ${organization.name}`);

        return res.status(200).json({
            success: true,
            message: "HR linked to Organization successfully",
            data: {
                hr: await HumanResources.findById(hrID).populate("organizationID", "name"),
                organization: await Organization.findById(organizationID).populate("HRs", "firstname lastname email")
            }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Unlink HR from Organization
export const HandleUnlinkHRFromOrganization = async (req, res) => {
    try {
        const { hrID } = req.body

        if (!hrID) {
            return res.status(400).json({ success: false, message: "HR ID is required" })
        }

        const hr = await HumanResources.findById(hrID)
        if (!hr) {
            return res.status(404).json({ success: false, message: "HR not found" })
        }

        if (!hr.organizationID) {
            return res.status(400).json({ success: false, message: "HR is not linked to any organization" })
        }

        const organization = await Organization.findById(hr.organizationID)
        if (organization) {
            organization.HRs = organization.HRs.filter(id => id.toString() !== hrID)
            await organization.save()
        }

        hr.organizationID = null
        await hr.save()

        return res.status(200).json({
            success: true,
            message: "HR unlinked from Organization successfully",
            data: hr
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Update HR User
export const HandleUpdateHR = async (req, res) => {
    try {
        const { hrID, firstname, lastname, email, contactnumber, organizationID, role, permissionRoleIds, status } = req.body

        if (!hrID) {
            return res.status(400).json({ success: false, message: "HR ID is required" })
        }

        const hr = await HumanResources.findById(hrID)
        if (!hr) {
            return res.status(404).json({ success: false, message: "HR not found" })
        }
        // Was missing entirely — an out-of-scope HR-Admin could retarget ANY HR's org, grant
        // them RBAC roles via permissionRoleIds, or change their identity fields. Checked
        // against the HR's CURRENT org before any reassignment below.
        if (!(await guardOrgScope(req, res, hr.organizationID))) return

        const oldHR = hr.toObject();

        // Check if email is being changed and if it already exists
        if (email && email !== hr.email) {
            const existingHR = await HumanResources.findOne({ email: email })
            if (existingHR) {
                return res.status(400).json({ success: false, message: "HR with this email already exists" })
            }
        }

        // Update fields
        if (firstname) hr.firstname = firstname
        if (lastname) hr.lastname = lastname
        if (email) hr.email = email
        if (contactnumber) hr.contactnumber = contactnumber
        if (role) hr.role = role
        if (status) hr.status = status

        // Handle organization change
        if (organizationID !== undefined) {
            if (organizationID === null || organizationID === "") {
                // Unlink from organization
                if (hr.organizationID) {
                    const oldOrg = await Organization.findById(hr.organizationID)
                    if (oldOrg) {
                        oldOrg.HRs = oldOrg.HRs.filter(id => id.toString() !== hrID)
                        await oldOrg.save()
                    }
                }
                hr.organizationID = null
            } else {
                // Link to new organization
                const organization = await Organization.findById(organizationID)
                if (!organization) {
                    return res.status(404).json({ success: false, message: "Organization not found" })
                }

                // Remove from old organization
                if (hr.organizationID && hr.organizationID.toString() !== organizationID) {
                    const oldOrg = await Organization.findById(hr.organizationID)
                    if (oldOrg) {
                        oldOrg.HRs = oldOrg.HRs.filter(id => id.toString() !== hrID)
                        await oldOrg.save()
                    }
                }

                // Add to new organization
                hr.organizationID = organization._id
                const isAlreadyLinked = organization.HRs.some(id => id.toString() === hrID)
                if (!isAlreadyLinked) {
                    organization.HRs.push(hr._id)
                    await organization.save()
                }
            }
        }

        await hr.save()

        // Phase 3 of the HR<->Employee link — keep the linked Employee's identity fields in
        // sync when this update touched them. No-op when there is no link.
        await syncLinkedEmployeeFromHR(hr, { firstname, lastname, contactnumber })

        // Update PermissionAssignment if permissionRoleIds provided
        if (permissionRoleIds && Array.isArray(permissionRoleIds)) {
            try {
                if (permissionRoleIds.length > 0) {
                    const validRoles = await Role.find({ _id: { $in: permissionRoleIds }, isActive: true }).select('_id permissions').lean()
                    const flattenedPermissions = [...new Set(validRoles.flatMap(r => r.permissions || []))]
                    // Scope the assignment to the HR's org (so e.g. an Owner role actually
                    // reaches this org). Preserve any existing broader scope if already set.
                    const existingAssign = await PermissionAssignment.findOne({ user: hr._id, userModel: 'HumanResources' }).select('scopeOrganizationIDs').lean()
                    const scopeOrganizationIDs = (existingAssign?.scopeOrganizationIDs?.length)
                        ? existingAssign.scopeOrganizationIDs
                        : (hr.organizationID ? [hr.organizationID] : [])
                    await PermissionAssignment.findOneAndUpdate(
                        { user: hr._id, userModel: 'HumanResources' },
                        { $set: { roles: validRoles.map(r => r._id), flattenedPermissions, scopeOrganizationIDs, isActive: true, lastUpdatedBy: req.AdminId, lastUpdatedByModel: 'Admin' } },
                        { upsert: true, new: true }
                    )
                } else {
                    // Empty array = remove all permission roles
                    await PermissionAssignment.findOneAndUpdate(
                        { user: hr._id, userModel: 'HumanResources' },
                        { $set: { roles: [], flattenedPermissions: [], isActive: false } }
                    )
                }
            } catch (permErr) {
                console.error('[PERMISSION-UPDATE-HR]', permErr.message)
            }
        }

        const updatedHR = await HumanResources.findById(hrID)
            .populate("organizationID", "name OrganizationURL OrganizationMail")
            .select("-password -verificationtoken -resetpasswordtoken")

        logAction(req, "UPDATE", "HumanResources", hr._id, "HumanResources", oldHR, updatedHR.toObject(), `HR User Details Updated by Admin: ${updatedHR.firstname} ${updatedHR.lastname}`);

        return res.status(200).json({
            success: true,
            message: "HR Updated Successfully",
            data: updatedHR
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Reset HR Password
export const HandleResetHRPassword = async (req, res) => {
    try {
        const { hrID, newPassword } = req.body

        if (!hrID || !newPassword) {
            return res.status(400).json({ success: false, message: "HR ID and new password are required" })
        }

        if (newPassword.length < 6) {
            return res.status(400).json({ success: false, message: "Password must be at least 6 characters long" })
        }

        const hr = await HumanResources.findById(hrID)
        if (!hr) {
            return res.status(404).json({ success: false, message: "HR user not found" })
        }
        // Was missing entirely — an out-of-scope HR-Admin could reset ANY HR's password in
        // ANY tenant, full account takeover.
        if (!(await guardOrgScope(req, res, hr.organizationID))) return

        // Hash the new password
        const saltRounds = 10
        const hashedPassword = await bcrypt.hash(newPassword, saltRounds)

        // Update password
        hr.password = hashedPassword
        await hr.save()

        logAction(req, "RESET_PASSWORD", "HumanResources", hr._id, "HumanResources", { organizationID: hr.organizationID }, { organizationID: hr.organizationID }, `HR Password Reset by Admin: ${hr.firstname} ${hr.lastname}`);

        return res.status(200).json({ success: true, message: "HR password reset successfully" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// Reset Employee Password
export const HandleResetEmployeePassword = async (req, res) => {
    try {
        const { employeeID, newPassword } = req.body

        if (!employeeID || !newPassword) {
            return res.status(400).json({ success: false, message: "Employee ID and new password are required" })
        }

        if (newPassword.length < 6) {
            return res.status(400).json({ success: false, message: "Password must be at least 6 characters long" })
        }

        const employee = await Employee.findById(employeeID)
        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" })
        }

        // Hash the new password
        const saltRounds = 10
        const hashedPassword = await bcrypt.hash(newPassword, saltRounds)

        // Update password and clear reset tokens
        employee.password = hashedPassword
        employee.resetpasswordtoken = undefined
        employee.resetpasswordexpires = undefined
        await employee.save()

        logAction(req, "RESET_PASSWORD", "Employee", employee._id, "Employee", { organizationID: employee.organizationID }, { organizationID: employee.organizationID }, `Employee Password Reset by Admin: ${employee.firstname} ${employee.lastname}`);

        // Send confirmation email
        await SendResetPasswordConfimation(employee.email)

        return res.status(200).json({ success: true, message: "Employee password reset successfully" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// Update Employee
export const HandleUpdateEmployee = async (req, res) => {
    try {
        // previousSpellEmployeeID (rejoin linkage) is validated ONLY at create time
        // (HandleCreateEmployeeForAdmin checks it points to a real Inactive record) — this
        // generic edit endpoint has no equivalent check, so exclude it same as linkedHRID.
        // password/_id/verification-and-reset tokens were previously NOT excluded here —
        // unlike Employee.controller.js's HandleEmployeeUpdate (its IMMUTABLE_FIELDS), this
        // handler used findByIdAndUpdate with no pre('save') hashing hook on the schema, so a
        // client-supplied `password` would have been written to the DB completely unhashed.
        const {
            employeeID, permissionRoleIds,
            password: _ignoredPassword, _id: _ignoredId,
            isverified: _ignoredIsVerified,
            verificationtoken: _ignoredVerificationToken, verificationtokenexpires: _ignoredVerificationTokenExpires,
            resetpasswordtoken: _ignoredResetPasswordToken, resetpasswordexpires: _ignoredResetPasswordExpires,
            resetPasswordOTP: _ignoredResetPasswordOTP, resetPasswordOTPExpires: _ignoredResetPasswordOTPExpires,
            linkedHRID: _ignoredLinkedHRID, previousSpellEmployeeID: _ignoredPrevSpell,
            ...updateData
        } = req.body

        if (!employeeID) {
            return res.status(400).json({ success: false, message: "Employee ID is required" })
        }

        const employee = await Employee.findById(employeeID)
        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" })
        }

        // ObjectId-ref fields: empty string / "none" → null to avoid Mongoose CastError.
        const OBJECTID_REF_FIELDS = ['jobGrade', 'department', 'designation', 'currentShiftID', 'salaryOrganizationID']
        OBJECTID_REF_FIELDS.forEach(field => {
            if (field in updateData) {
                const v = updateData[field]
                if (v === '' || v === 'none' || v === null || v === undefined) {
                    updateData[field] = null
                }
            }
        })

        // Uniquely-indexed fields: empty string → undefined so the sparse/partial unique
        // index skips the document (sparse only ignores null/undefined, NOT "").
        const UNIQUE_INDEXED_FIELDS = ['email', 'contactnumber']
        UNIQUE_INDEXED_FIELDS.forEach(field => {
            if (field in updateData && (updateData[field] === '' || updateData[field] === null)) {
                updateData[field] = undefined
            }
        })

        // biometricId's partial-unique index matches ANY string (incl. ""), so a blank value
        // would collide across employees — normalize blank → null (which the index skips).
        // Mirrors the same fix in Employee.controller.js's HandleEmployeeUpdate.
        if ('biometricId' in updateData) {
            const v = updateData.biometricId
            updateData.biometricId = (v === '' || v === null || v === undefined) ? null : String(v).trim()
        }

        // Profile photo: client may send an inline base64 data-URI — convert to a
        // stored ref (category "profile-photos") before persisting, same pattern as
        // selfies/org logos. Already-a-ref / http(s) / empty values pass through.
        if (typeof updateData.profilePhoto !== 'undefined') {
            updateData.profilePhoto = await storeImageIfInline(updateData.profilePhoto, { category: 'profile-photos', subpath: employeeID })
        }

        if (updateData.aadharNumber) {
            const existingAadharUser = await Employee.findOne({
                _id: { $ne: employeeID },
                aadharNumber: updateData.aadharNumber,
                status: "Active"
            }).populate("organizationID", "name");

            if (existingAadharUser) {
                return res.status(400).json({
                    success: false,
                    message: `Employee with this Aadhar Number is already active in organization: ${existingAadharUser.organizationID?.name || 'Unknown'}.`
                });
            }
        }

        if (updateData.email) {
            const activeByEmail = await Employee.findOne({
                _id: { $ne: employeeID },
                email: updateData.email.toLowerCase(),
                status: "Active"
            }).populate("organizationID", "name");

            if (activeByEmail) {
                return res.status(400).json({
                    success: false,
                    message: `Employee with this email is already active in organization: ${activeByEmail.organizationID?.name || 'Unknown'}.`
                });
            }
        }

        if (updateData.contactnumber) {
            const activeByContact = await Employee.findOne({
                _id: { $ne: employeeID },
                contactnumber: updateData.contactnumber,
                status: "Active"
            }).populate("organizationID", "name");

            if (activeByContact) {
                return res.status(400).json({
                    success: false,
                    message: `Employee with this contact number is already active in organization: ${activeByContact.organizationID?.name || 'Unknown'}.`
                });
            }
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

        // Cross-org policy validation — use effective role (role may itself be in the update)
        const effectiveRole = updateData.role || employee.role
        const effectiveOrg = updateData.organizationID || employee.organizationID

        // Department/Designation must belong to the effective org's own tree (self + ancestors —
        // Group Org Shared Masters may legitimately live on a parent). Mirrors the cross-org
        // guard already applied to reportingManagerIDs/matrixManagerIDs just below — those two
        // fields were checked, these two were not, which is exactly what let a value silently
        // sourced from a stale/mismatched origin (e.g. a deputation host-org display fallback
        // baked into the same row object an Edit form seeds itself from) get written straight
        // through with $set and no validation at all.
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

        let mgrCheck = { valid: true, errors: [], managers: [], crossOrgAssignments: [] }
        if (updateData.reportingManagerIDs !== undefined) {
            mgrCheck = await validateReportingManagers({
                managerIds: updateData.reportingManagerIDs,
                employeeOrgId: effectiveOrg,
                employeeRole: effectiveRole,
                selfEmployeeId: employeeID,
            })
            if (!mgrCheck.valid) {
                return res.status(400).json({ success: false, message: mgrCheck.errors.join(" ") })
            }

            // Parent-HR sign-off gate: if org requires approval for cross-org assignments AND
            // the update introduces NEW cross-org managers, queue them and strip from write.
            const gateOn = await requiresCrossOrgApproval(effectiveOrg)
            if (gateOn && mgrCheck.crossOrgAssignments.length > 0) {
                const priorIds = (employee.reportingManagerIDs || []).map(String)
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
                        employee: employeeID,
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
        let matrixCheck = { valid: true, errors: [], crossOrgAssignments: [] }
        if (updateData.matrixManagerIDs !== undefined) {
            matrixCheck = await validateMatrixManagers({
                managerIds: updateData.matrixManagerIDs,
                employeeOrgId: effectiveOrg,
                selfEmployeeId: employeeID,
            })
            if (!matrixCheck.valid) {
                return res.status(400).json({ success: false, message: matrixCheck.errors.join(" ") })
            }
        }

        // If role or org changed but existing managers were not provided, re-validate saved ones —
        // prevents orphaned cross-org assignments after a policy-relevant change.
        if ((updateData.role && updateData.role !== employee.role) || (updateData.organizationID && updateData.organizationID !== employee.organizationID?.toString())) {
            if (updateData.reportingManagerIDs === undefined && employee.reportingManagerIDs?.length) {
                const recheck = await validateReportingManagers({
                    managerIds: employee.reportingManagerIDs.map(String),
                    employeeOrgId: effectiveOrg,
                    employeeRole: effectiveRole,
                    selfEmployeeId: employeeID,
                })
                if (!recheck.valid) {
                    return res.status(400).json({
                        success: false,
                        message: `Role/org change would orphan existing reporting managers: ${recheck.errors.join(" ")} Please clear or reassign them explicitly.`
                    })
                }
            }
        }

        // Effective-dated weekly-off history — mirrors the same block in
        // Employee.controller.js's HandleEmployeeUpdate (the HR-side twin of this
        // handler). Optional `weeklyOffsEffectiveFrom`; no date supplied = immediate,
        // same as before this feature existed.
        delete updateData.weeklyOffVersions // never settable directly — derived below, if at all
        if (updateData.weeklyOffs !== undefined) {
            const woError = validateWeeklyOffRules(updateData.weeklyOffs)
            if (woError) {
                return res.status(400).json({ success: false, message: woError })
            }
            const woResult = buildWeeklyOffVersionUpdate(employee, updateData.weeklyOffs, req.body.weeklyOffsEffectiveFrom, {
                changedBy: req.AdminId || req.HRid || req.EMid || null,
            })
            if (!woResult.ok) {
                return res.status(400).json({ success: false, message: woResult.error })
            }
            if (woResult.weeklyOffs) updateData.weeklyOffs = woResult.weeklyOffs
            else delete updateData.weeklyOffs // future-dated: leave the flat field untouched
            if (woResult.weeklyOffVersions) updateData.weeklyOffVersions = woResult.weeklyOffVersions
        }
        delete updateData.weeklyOffsEffectiveFrom

        // Update allowed fields (e.g., status, resignationDate)
        // We use $set to only update provided fields
        const updatedEmployee = await Employee.findByIdAndUpdate(
            employeeID,
            { $set: updateData },
            { new: true }
        ).select("-password")

        logAction(req, "UPDATE", "Employee", employee._id, "Employee", employee.toObject(), updatedEmployee.toObject(), `Employee Details Updated by Admin`);

        // Phase 3 of the HR<->Employee link — keep the linked HR's identity fields in sync
        // when this update touched them. No-op when there is no link.
        await syncLinkedHRFromEmployee(employee, updateData)

        if (mgrCheck.crossOrgAssignments.length > 0) {
            const _updateOrgDoc = effectiveOrg ? await Organization.findById(effectiveOrg).select('name').lean() : null;
            const _updateOrgName = _updateOrgDoc?.name || "";
            for (const a of mgrCheck.crossOrgAssignments) {
                logAction(req, "CROSS_ORG_MANAGER_ASSIGN", "Employee", updatedEmployee._id, "Employee", null,
                    { managerId: a.managerId, managerName: a.managerName, managerOrgId: a.managerOrgId, employeeOrgId: effectiveOrg?.toString(), role: effectiveRole },
                    `Cross-org reporting manager assigned on update: ${a.managerName}`)
                NotificationService.emit({
                    type: 'crossOrgManagerAssigned',
                    isCrossOrg: true,
                    crossOrgSourceOrgID: effectiveOrg,
                    recipients: [
                        { user: a.managerId, userModel: 'Employee' },
                        { user: updatedEmployee._id, userModel: 'Employee' }
                    ],
                    data: {
                        employeeName: `${updatedEmployee.firstname || ''} ${updatedEmployee.lastname || ''}`.trim(),
                        managerName: a.managerName,
                        orgName: _updateOrgName
                    }
                }).catch(() => {});
            }
        }

        // Lifecycle hook: if this employee was a manager and just became non-Active,
        // unlink them from every subordinate whose policy scope now breaks. Matches
        // the transfer-controller cleanup pattern for consistency.
        if (employee.status === "Active" && updatedEmployee.status && updatedEmployee.status !== "Active") {
            try {
                const stale = await Employee.find({
                    $or: [
                        { reportingManagerIDs: updatedEmployee._id },
                        { matrixManagerIDs: updatedEmployee._id }
                    ],
                    status: "Active"
                }).select("_id firstname lastname empCode organizationID role reportingManagerIDs matrixManagerIDs").lean();

                for (const sub of stale) {
                    const newPrimary = (sub.reportingManagerIDs || []).filter(id => id.toString() !== updatedEmployee._id.toString());
                    const newMatrix = (sub.matrixManagerIDs || []).filter(id => id.toString() !== updatedEmployee._id.toString());
                    await Employee.findByIdAndUpdate(sub._id, { $set: { reportingManagerIDs: newPrimary, matrixManagerIDs: newMatrix } });
                    logAction(req, "CROSS_ORG_MANAGER_ORPHAN", "Employee", sub._id, "Employee",
                        { reportingManagerIDs: (sub.reportingManagerIDs || []).map(String), matrixManagerIDs: (sub.matrixManagerIDs || []).map(String) },
                        { reportingManagerIDs: newPrimary.map(String), matrixManagerIDs: newMatrix.map(String), unlinkedManager: updatedEmployee._id.toString(), reason: `manager status changed to ${updatedEmployee.status}` },
                        `Reporting/matrix manager ${updatedEmployee.firstname} ${updatedEmployee.lastname || ""} unlinked from subordinate ${sub.firstname} (${sub.empCode}) after manager became ${updatedEmployee.status}`);
                }
            } catch (_) { /* non-fatal */ }
        }

        // Update PermissionAssignment if permissionRoleIds provided
        if (permissionRoleIds && Array.isArray(permissionRoleIds)) {
            try {
                if (permissionRoleIds.length > 0) {
                    const validRoles = await Role.find({ _id: { $in: permissionRoleIds }, isActive: true }).select('_id permissions').lean()
                    const flattenedPermissions = [...new Set(validRoles.flatMap(r => r.permissions || []))]
                    await PermissionAssignment.findOneAndUpdate(
                        { user: updatedEmployee._id, userModel: 'Employee' },
                        { $set: { roles: validRoles.map(r => r._id), flattenedPermissions, isActive: true, lastUpdatedBy: req.AdminId, lastUpdatedByModel: 'Admin' } },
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

        return res.status(200).json({ success: true, message: "Employee Updated Successfully", data: updatedEmployee })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// Get All Employees with filters
export const HandleGetAllEmployees = async (req, res) => {
    try {
        const { organizationID, hrID, employeeID, status, search = "", department } = req.query
        // Paginate when the caller asks for it — by page, by limit, or both. Same rule as
        // the HR list endpoint (Employee.controller HandleAllEmployees) so a caller can
        // switch between the two without the result set changing shape underneath it.
        const wantsPagination = !!(req.query.page || req.query.limit);
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 100;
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
                query.organizationID = targetOrgID;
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
                return res.status(404).json({ success: false, message: "HR not found" })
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

        return res.status(200).json({
            success: true,
            data: employees,
            // Flat mirror of paginationObj — this handler now also backs GET /employee/all
            // (Employee.controller.js re-exports HandleAllEmployees from here), whose
            // existing consumers (HR async reducer) read total/page/limit/totalPages flat.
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

// Get All Attendance for Admin
export const HandleGetAllAttendanceForAdmin = async (req, res) => {
    try {
        const { organizationID, hrID, employeeID, startDate, endDate, status } = req.query;

        // Compute descendant org IDs once — reused for attendance, employee, and leave queries
        const descendantIds = (organizationID && organizationID !== "all")
            ? await fetchDescendantOrganizationIds(organizationID)
            : [];
        const orgIdFilter = (organizationID && organizationID !== "all")
            ? { $in: [organizationID, ...descendantIds] }
            : null;

        let query = {};
        let scopedOrgIds = null;

        if (orgIdFilter) {
            query.organizationID = orgIdFilter;
            scopedOrgIds = orgIdFilter.$in;
        }

        if (hrID) {
            const hr = await HumanResources.findById(hrID).select("organizationID");
            if (hr && hr.organizationID) {
                query.organizationID = hr.organizationID;
                scopedOrgIds = [hr.organizationID];
            }
        }

        if (employeeID) {
            query.employee = employeeID;
        } else {
            // Default: Filter attendance only for Active employees
            const employeeFilter = { status: 'Active' };
            if (query.organizationID) {
                employeeFilter.organizationID = query.organizationID;
            }
            const activeEmployees = await Employee.find(employeeFilter).select('_id').lean();
            const activeIds = activeEmployees.map(e => e._id);

            // Deputation (docs/DEPUTATION.md §3): Attendance.organizationID is always
            // stamped with the employee's HOME org and never changes, so an employee
            // deputed IN to this org set (attendanceOwner resolving here) fails the plain
            // organizationID filter above no matter how it's built — same reasoning as
            // HandleGetAllEmployees' deputedInEmployeeIDs union earlier in this file, but
            // attendance additionally respects the per-employee attendanceOwner axis (a
            // deputed employee whose attendanceOwner is still 'home' should not show here
            // just because they're deputed in).
            if (scopedOrgIds) {
                const candidateIDs = await deputedInEmployeeIDs(scopedOrgIds);
                if (candidateIDs.length > 0) {
                    const resolved = await resolveAssignmentsBulk(candidateIDs, new Date());
                    const allowed = new Set(scopedOrgIds.map(o => o?.toString()));
                    for (const id of candidateIDs) {
                        const r = resolved.get(id.toString());
                        if (r?.isDeputed && allowed.has(r.attendanceOrgID?.toString())) {
                            activeIds.push(id);
                        }
                    }
                }
                // Their real Attendance rows live under their HOME org, not this filtered
                // set — the now-complete employee id list is what actually surfaces them,
                // so the organizationID filter itself must be dropped, not kept alongside it.
                delete query.organizationID;
            }
            query.employee = { $in: activeIds };
        }

        // Filter by date range
        if (startDate || endDate) {
            query.date = {};
            if (startDate) {
                query.date.$gte = normalizeDate(new Date(startDate));
            }
            if (endDate) {
                const end = normalizeDate(new Date(endDate));
                end.setHours(23, 59, 59, 999);
                query.date.$lte = end;
            }
        }

        const attendanceRecords = await Attendance.find(query)
            .populate({
                path: "employee",
                select: "firstname lastname email department designation status",
                populate: [
                    { path: "department", select: "name" },
                    { path: "designation", select: "name" }
                ]
            })
            .populate("organizationID", "name")
            .sort({ date: -1, createdAt: -1 });

        // Same host-side department/designation fallback as the Employees List — this
        // handler nest-populates employee.department independently, so that earlier fix
        // (applied to the top-level employees array elsewhere) never reached these rows.
        await fillDeputedHostFields(attendanceRecords.map(r => r.employee).filter(Boolean));

        // ── Fire-and-forget geocoding (does NOT block the response) ──────────────
        // Bulk backfill DISABLED — was calling Google Geocoding API for every attendance log
        // missing locationName, causing massive API bills (hundreds of calls per page load).
        // Location names should be resolved at check-in time by frontend/mobile, not retroactively.

        // ── Batch-preload shift assignments (replaces N+1 per-record DB calls) ──
        const allEmpIds = [...new Set(attendanceRecords.map(r =>
            (r.employee?._id || r.employee)?.toString()
        ).filter(Boolean))];

        const dateFrom = startDate ? new Date(startDate) : null;
        const dateTo   = endDate   ? new Date(endDate)   : null;

        // All shift overrides, assignments, WH configs and the org tree — fetched
        // in parallel (independent queries, one round-trip of wall-clock instead of four)
        const [scheduleOverrides, shiftAssignments, orgWHConfigs, allOrgs] = await Promise.all([
            // All schedule overrides in the date range for these employees
            ShiftSchedule.find({
                employeeID: { $in: allEmpIds },
                ...(dateFrom || dateTo ? { date: { ...(dateFrom && { $gte: dateFrom }), ...(dateTo && { $lte: dateTo }) } } : {})
            }).populate('shiftID').lean(),
            // All active shift assignments for these employees (date range overlap)
            EmployeeShift.find({
                employeeID: { $in: allEmpIds },
                isActive: true,
                ...(dateTo ? { effectiveFrom: { $lte: dateTo } } : {}),
                $or: [{ effectiveTo: null }, ...(dateFrom ? [{ effectiveTo: { $gte: dateFrom } }] : [{ effectiveTo: { $exists: false } }])]
            }).populate('shiftID').lean(),
            // WorkingHours per org (for fallback shift info)
            WorkingHours.find({ isActive: true }).lean(),
            // Org hierarchy for threshold resolution
            Organization.find({}).select('_id parentOrganization').lean(),
        ]);

        // Build map: empId:dateMs → shift
        const scheduleMap = new Map();
        for (const s of scheduleOverrides) {
            if (s.shiftID) {
                const key = `${s.employeeID.toString()}:${new Date(s.date).setHours(0,0,0,0)}`;
                scheduleMap.set(key, s.shiftID);
            }
        }

        // Build map: empId → sorted array of assignments (latest effectiveFrom first)
        const assignmentMap = new Map();
        for (const a of shiftAssignments) {
            const eid = a.employeeID.toString();
            if (!assignmentMap.has(eid)) assignmentMap.set(eid, []);
            assignmentMap.get(eid).push(a);
        }
        for (const [, arr] of assignmentMap) {
            arr.sort((a, b) => new Date(b.effectiveFrom) - new Date(a.effectiveFrom));
        }

        const orgWHMap = new Map(orgWHConfigs.map(c => [c.organizationID?.toString(), c]));

        // Inline shift resolver — no DB round-trip per record
        const resolveShiftInfo = (empId, date) => {
            const dateMs = new Date(date).setHours(0, 0, 0, 0);
            const schedKey = `${empId}:${dateMs}`;

            // 1. Schedule override (exact date match)
            const override = scheduleMap.get(schedKey);
            if (override) return {
                shiftStartTime: override.startTime,
                shiftEndTime:   override.endTime,
                shiftGraceMinutes: override.graceMinutes
            };

            // 2. Active shift assignment valid for this date
            const assignments = assignmentMap.get(empId) || [];
            for (const a of assignments) {
                const from = new Date(a.effectiveFrom).setHours(0,0,0,0);
                const to   = a.effectiveTo ? new Date(a.effectiveTo).setHours(23,59,59,999) : Infinity;
                if (dateMs >= from && dateMs <= to && a.shiftID) {
                    return {
                        shiftStartTime: a.shiftID.startTime,
                        shiftEndTime:   a.shiftID.endTime,
                        shiftGraceMinutes: a.shiftID.graceMinutes
                    };
                }
            }

            // 3. Fallback — org working hours config
            return null;
        };

        // Working Hours and org hierarchy for threshold resolution (allOrgs preloaded above).
        const orgMap = new Map(allOrgs.map(o => [o._id.toString(), o]));
        const whMap = orgWHMap; // already populated per unique org above

        // Resolve the effective (hierarchy-aware) WorkingHours config for an org.
        const resolveWHC = (orgID) => {
            let cfg = null, currentId = orgID?.toString(); const visited = new Set();
            while (currentId && !cfg && !visited.has(currentId)) {
                visited.add(currentId);
                cfg = whMap.get(currentId);
                if (!cfg) currentId = orgMap.get(currentId)?.parentOrganization?.toString();
            }
            return cfg || null;
        };

        // Build recordsWithShiftInfo without any await per record
        const recordsWithShiftInfo = attendanceRecords.map(record => {
            const empId = (record.employee?._id || record.employee)?.toString();
            const orgId = (record.organizationID?._id || record.organizationID)?.toString();
            const resolved = resolveShiftInfo(empId, record.date);
            let shiftInfo = {};
            if (resolved) {
                shiftInfo = resolved;
            } else {
                // No shift assigned (or Shift module disabled for this org) — fall back to
                // the org's configured default day-start/end time (WorkingHours.dayStartTime/
                // dayEndTime), hierarchy-aware. shiftStartTime is null (never "09:00") when
                // the org hasn't configured a default either — there is no real basis to judge
                // lateness against, so the client must show no Late/On-Time verdict rather than
                // assume 9 AM. Keep in sync with Attendance.controller.js's computeOrgFallbackLate
                // and monthlyAttendanceReportEngine.js.
                const whc = resolveWHC(orgId) || {};
                shiftInfo = {
                    shiftStartTime:            whc.dayStartTime || null,
                    shiftEndTime:              whc.dayEndTime || null,
                    shiftGraceMinutes:         whc.graceMinutes           ?? 15,
                    shiftCheckOutGraceMinutes: whc.checkOutGraceMinutes   ?? 0,
                    standardWorkingHours:      whc.standardWorkingHours   ?? 9,
                };
            }
            return { record, shiftInfo };
        });

        const getThresholds = (orgID) => {
            let config = null;
            let currentId = orgID?.toString();
            const visited = new Set();
            while (currentId && !config && !visited.has(currentId)) {
                visited.add(currentId);
                config = whMap.get(currentId);
                if (!config) {
                    currentId = orgMap.get(currentId)?.parentOrganization?.toString();
                }
            }
            if (!config) config = whMap.get(undefined) || whMap.get(null) || {};
            
            const std = config.standardWorkingHours || 9;
            const pPct = config.thresholdPresentPct ?? 85;
            const hPct = config.thresholdHalfDayPct ?? 50;
            const coGrace = (config.checkOutGraceMinutes ?? 0) / 60;
            return {
                present: std * (pPct / 100),
                halfDay: std * (hPct / 100),
                stdHours: std,
                checkOutGrace: coGrace
            };
        };

        // ── Grace-bands pre-pass (Scheduler): per-employee free-count, ascending ──
        // Uses the already-resolved inline shiftInfo (start time + firstCheckIn) to
        // derive raw minutes-late; no extra DB round-trip.
        const bandByRecordId = new Map();
        {
            const byEmp = new Map();
            for (const rw of recordsWithShiftInfo) {
                if (rw.record.overrideStatus) continue;
                const empId = (rw.record.employee?._id || rw.record.employee)?.toString();
                if (!empId) continue;
                if (!byEmp.has(empId)) byEmp.set(empId, []);
                byEmp.get(empId).push(rw);
            }
            // Prepend cycle-prefix days (before the display range) for free-count
            // accuracy on partial ranges. Prefix rows advance the counter only.
            if (startDate && byEmp.size) {
                const rs = normalizeDate(new Date(startDate));
                const floor = bandCycleFloor(rs);
                if (floor < rs) {
                    const prefix = await Attendance.find({
                        employee: { $in: [...byEmp.keys()] }, date: { $gte: floor, $lt: rs }
                    }).select('date logs overrideStatus employee organizationID').lean();
                    for (const record of prefix) {
                        if (record.overrideStatus) continue;
                        const empId = record.employee?.toString();
                        if (!byEmp.has(empId)) continue;
                        const orgId = record.organizationID?.toString();
                        const resolved = resolveShiftInfo(empId, record.date);
                        const shiftInfo = resolved || { shiftStartTime: resolveWHC(orgId)?.dayStartTime || null };
                        byEmp.get(empId).push({ record, shiftInfo });
                    }
                }
            }
            for (const rws of byEmp.values()) {
                rws.sort((a, b) => new Date(a.record.date) - new Date(b.record.date));
                const freeUsed = new Map();
                for (const { record, shiftInfo } of rws) {
                    const orgID = record.employee?.organizationID?._id || record.employee?.organizationID || record.organizationID;
                    const bandCfg = resolveGraceBandConfig(resolveWHC(orgID), null);
                    if (bandCfg.mode !== 'Bands') continue;
                    const filo = getFILOTimes(record.logs);
                    if (!filo.firstCheckIn || !shiftInfo?.shiftStartTime) continue;
                    const ci = new Date(filo.firstCheckIn);
                    const [sH, sM] = shiftInfo.shiftStartTime.split(':').map(Number);
                    const rawLateBy = (ci.getHours() * 60 + ci.getMinutes()) - (sH * 60 + sM);
                    const th = getThresholds(orgID);
                    let raw = (new Date(filo.lastCheckOut || filo.firstCheckIn) - ci) / 3600000; if (raw < 0) raw += 24;
                    const worked = Math.min(raw + th.checkOutGrace, th.stdHours);
                    const res = resolveDayBandStatus({
                        bandCfg, rawLateByMin: rawLateBy,
                        effectiveHoursMet: filo.lastCheckOut ? worked >= th.present : false,
                        date: record.date, freeUsed
                    });
                    if (res) bandByRecordId.set(record._id.toString(), res);
                }
            }
        }

        // Add calculated fields
        let attendanceWithCalculations = recordsWithShiftInfo.map(({ record, shiftInfo }) => {
            const orgID = record.employee?.organizationID?._id || record.employee?.organizationID || record.organizationID;
            const { present: thresholdPresent, halfDay: thresholdHalfDay, stdHours: thresholdStdHours, checkOutGrace: thresholdCoGrace } = getThresholds(orgID);

            const totalHours = calculateTotalWorkingHours(record.logs);
            const filoData = getFILOTimes(record.logs);

            let computedStatus = "No Check-In";
            if (filoData.hasActiveSession) {
                const recordDate = new Date(record.date);
                recordDate.setHours(0, 0, 0, 0);
                const todayMidnight = new Date();
                todayMidnight.setHours(0, 0, 0, 0);
                computedStatus = recordDate < todayMidnight ? "Incomplete" : "Check-In";
            } else if (filoData.firstCheckIn && filoData.lastCheckOut) {
                let rawHoursWorked = (new Date(filoData.lastCheckOut) - new Date(filoData.firstCheckIn)) / (1000 * 60 * 60);
                if (rawHoursWorked < 0) rawHoursWorked += 24;
                const hoursWorked = Math.min(rawHoursWorked + thresholdCoGrace, thresholdStdHours);

                if (hoursWorked >= thresholdPresent) {
                    computedStatus = "Present";
                } else if (hoursWorked >= thresholdHalfDay) {
                    computedStatus = "Half Day";
                } else {
                    computedStatus = "Absent";
                }
            } else if (totalHours > 0) {
                // Fallback for cases where totalHours is set but FILO is missing
                const adjustedTotalHours = Math.min(totalHours + thresholdCoGrace, thresholdStdHours);
                if (adjustedTotalHours >= thresholdPresent) {
                    computedStatus = "Present";
                } else if (adjustedTotalHours >= thresholdHalfDay) {
                    computedStatus = "Half Day";
                } else {
                    computedStatus = "Incomplete";
                }
            }

            let status = record.overrideStatus || computedStatus;

            // Tiered grace-bands: downgrade status + surface reason (from pre-pass).
            let lateBandApplied = null;
            const bandRes = bandByRecordId.get(record._id.toString());
            if (bandRes && !record.overrideStatus) {
                status = applyBandStatusMark(status, bandRes.statusMark);
                lateBandApplied = bandRes.lateBandApplied;
            }

            return {
                ...record.toObject ? record.toObject() : record,
                ...shiftInfo,
                totalWorkingHours: totalHours,
                checkInCount: record.logs.length,
                status: status,
                late: bandRes ? bandRes.isLate : undefined,
                minutesLate: bandRes ? bandRes.lateMinutes : undefined,
                lateBandApplied
            };
        });

        // Filter by status (client-side filtering after calculation)
        if (status) {
            attendanceWithCalculations = attendanceWithCalculations.filter(record =>
                record.status.toLowerCase() === status.toLowerCase()
            );
        }

        // Fetch Approved Leaves to merge into response for Scheduler
        // (incl. intermediate Manager/HR approvals → render as L, not A)
        let leaveQuery = { status: { $in: ON_LEAVE_STATUSES } };

        if (orgIdFilter) leaveQuery.organizationID = orgIdFilter;

        if (hrID) {
            const hr = await HumanResources.findById(hrID).select("organizationID");
            if (hr && hr.organizationID) leaveQuery.organizationID = hr.organizationID;
        }

        if (employeeID) {
            leaveQuery.employee = employeeID;
        }

        // Date Range for Leaves (Overlap)
        if (startDate || endDate) {
            // Leave Start <= Query End AND Leave End >= Query Start
            if (endDate) {
                const end = normalizeDate(new Date(endDate));
                end.setHours(23, 59, 59, 999);
                leaveQuery.startdate = { $lte: end };
            }
            if (startDate) {
                leaveQuery.enddate = { $gte: normalizeDate(new Date(startDate)) };
            }
        }

        const leaves = await Leave.find(leaveQuery)
            .populate("employee", "firstname lastname email department designation")
            .populate("leaveType")
            .lean();

        // Per-org leaveApprovalMode: query used the superset; drop leaves whose status
        // doesn't count for their own org (FinalApproval → only "Approved" renders as L).
        // Hierarchy-aware (group-company config cascades to child orgs).
        const leaveOrgIds = [...new Set(leaves.map(l => l.organizationID?.toString()).filter(Boolean))];
        const onLeaveStatusesFor = await buildOnLeaveStatusResolver(leaveOrgIds);

        const leaveRecords = [];
        for (const leave of leaves) {
            if (!onLeaveStatusesFor(leave.organizationID).includes(leave.status)) continue;
            const start = new Date(leave.startdate);
            const end = new Date(leave.enddate);

            // Iterate days
            for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
                // Filter strictly by query date range if it exists
                let inRange = true;
                if (startDate && d < new Date(startDate)) inRange = false;
                if (endDate && d > new Date(endDate)) inRange = false; // Assuming end of day

                if (inRange) {
                    const leaveStatus = (leave.durationType === "Half Day" || leave.isHalfDay) ? "Half Day" : "Leave";

                    leaveRecords.push({
                        _id: leave._id, // use leave ID for key uniqueness if possible
                        employee: leave.employee,
                        date: new Date(d),
                        status: leaveStatus,
                        logs: [],
                        organizationID: leave.organizationID,
                        checkInCount: 0,
                        totalWorkingHours: 0
                    });
                }
            }
        }

        // Merge Attendance and Leaves
        const finalData = [...attendanceWithCalculations, ...leaveRecords];

        // Final Status Filter (if applied to Leaves too)
        let filteredData = finalData;
        if (status) {
            filteredData = finalData.filter(record => record.status.toLowerCase() === status.toLowerCase());
        }

        return res.status(200).json({ success: true, data: filteredData });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Get All Salaries for Admin
export const HandleGetAllSalariesForAdmin = async (req, res) => {
    try {
        const { organizationID, hrID, employeeID, status, search = "" } = req.query;
        const { page, limit } = req.query;

        // Resolve the org scope once (selected org + descendants, or the HR's org).
        let orgScope = null;
        if (organizationID && organizationID !== "all") {
            const descendantIds = await fetchDescendantOrganizationIds(organizationID);
            orgScope = { $in: [organizationID, ...descendantIds] };
        } else if (hrID && hrID !== "all") {
            const hr = await HumanResources.findById(hrID).select("organizationID");
            if (hr?.organizationID) orgScope = hr.organizationID;
        }

        const displayPopulate = (q) => q
            .populate({
                path: "employee",
                select: "firstname lastname empCode department organizationID",
                populate: { path: "organizationID", select: "name" }
            })
            .populate({ path: 'salarySets.set', select: SALARY_LINE_DISPLAY_FIELDS })
            .populate("organizationID", "name")
            .sort({ createdAt: -1 });

        // ── Single-employee mode (Salary Revision dialogs) — no pagination / meta ──
        if (employeeID) {
            const query = { employee: employeeID };
            if (orgScope) query.organizationID = orgScope;
            const salaries = await displayPopulate(Salary.find(query));
            return res.status(200).json({ success: true, data: salaries });
        }

        // ── List mode: restrict to Active employees (+ optional name/code search) ──
        const empFilter = { status: 'Active' };
        if (orgScope) empFilter.organizationID = orgScope;
        if (search) {
            const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const rx = new RegExp(escaped, "i");
            empFilter.$or = [
                { firstname: rx }, { lastname: rx }, { empCode: rx },
                { $expr: { $regexMatch: { input: { $concat: [{ $ifNull: ["$firstname", ""] }, " ", { $ifNull: ["$lastname", ""] }] }, regex: escaped, options: "i" } } },
            ];
        }
        const activeEmployees = await Employee.find(empFilter).select('_id');
        const activeIds = activeEmployees.map(e => e._id);

        const baseQuery = { employee: { $in: activeIds } };
        if (orgScope) baseQuery.organizationID = orgScope;

        // Aggregates (status counts, footer totals, dynamic-column union) over the
        // whole org/search-filtered set — lean scan, no employee populate.
        const leanSalaries = await Salary.find(baseQuery)
            .select('status basicpay bonuses netpay totalSalary ctcMonthly ctcAnnual currency salarySets')
            .populate({ path: 'salarySets.set', select: 'name type' })
            .lean();
        const meta = computeSalaryListMeta(leanSalaries, status);

        const displayQuery = { ...baseQuery };
        if (status && status !== "all") displayQuery.status = status;
        const total = status && status !== "all" ? (meta.counts[status] || 0) : meta.counts.all;

        let salaryQuery = displayPopulate(Salary.find(displayQuery));
        let pagination = { total, page: 1, limit: total || 1, pages: 1 };
        if (page && limit) {
            const pageNum = Math.max(1, parseInt(page, 10) || 1);
            const limitNum = Math.min(500, Math.max(1, parseInt(limit, 10) || 50));
            salaryQuery = salaryQuery.skip((pageNum - 1) * limitNum).limit(limitNum);
            pagination = { total, page: pageNum, limit: limitNum, pages: Math.ceil(total / limitNum) || 1 };
        }
        const salaries = await salaryQuery;

        return res.status(200).json({
            success: true,
            data: salaries,
            pagination,
            counts: meta.counts,
            totals: meta.totals,
            components: meta.components,
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Get All Salary Sets for Admin
export const HandleGetAllSalarySetsForAdmin = async (req, res) => {
    try {
        const { organizationID, hrID } = req.query;
        let query = {};

        if (organizationID && organizationID !== "all") {
            const descendantIds = await fetchDescendantOrganizationIds(organizationID);
            query.organizationID = { $in: [organizationID, ...descendantIds] };
        }
        if (hrID && hrID !== "all") {
            const hr = await HumanResources.findById(hrID).select("organizationID");
            if (hr?.organizationID) query.organizationID = hr.organizationID;
        }

        const salarySets = await SalarySet.find(query)
            .populate("organizationID", "name")
            .sort({ createdAt: -1 });

        return res.status(200).json({ success: true, data: salarySets });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Get All Requests for Admin
export const HandleGetAllRequestsForAdmin = async (req, res) => {
    try {
        const { organizationID, hrID, employeeID, status, category } = req.query;
        let query = {};

        if (organizationID && organizationID !== "all") {
            const descendantIds = await fetchDescendantOrganizationIds(organizationID);
            query.organizationID = { $in: [organizationID, ...descendantIds] };
        }
        if (hrID && hrID !== "all") {
            const hr = await HumanResources.findById(hrID).select("organizationID");
            if (hr?.organizationID) query.organizationID = hr.organizationID;
        }
        if (employeeID) {
            query.employee = employeeID;
        } else {
            const activeEmployees = await Employee.find({ ...query, status: 'Active' }).select('_id');
            const activeIds = activeEmployees.map(e => e._id);
            query.employee = { $in: activeIds };
        }
        if (status && status !== "all") query.status = status;

        // Backend-enforced module split, mirrors HandleAllGenerateRequest — "General" excludes
        // device registry requests (matching legacy docs by title too, since `category` didn't
        // exist before this field was added) so they never leak into the admin Requests page.
        if (category === "Device") {
            query.$or = [{ category: "Device" }, { requesttitle: { $in: DEVICE_REQUEST_TITLES } }]
        } else if (category === "General") {
            query.category = { $ne: "Device" }
            query.requesttitle = { $nin: DEVICE_REQUEST_TITLES }
        }

        const requests = await GenerateRequest.find(query)
            .populate("employee", "firstname lastname empCode")
            .populate("department", "name")
            .populate("organizationID", "name")

        // Hierarchical Sort: Pending first, then Approved, then Rejected. Then by createdAt desc.
        const statusOrder = { "Pending": 1, "Approved": 2, "Rejected": 3 };
        const sortedRequests = requests.sort((a, b) => {
            const orderA = statusOrder[a.status] || 99;
            const orderB = statusOrder[b.status] || 99;
            if (orderA !== orderB) return orderA - orderB;
            return new Date(b.createdAt) - new Date(a.createdAt);
        });

        return res.status(200).json({ success: true, data: sortedRequests });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Get All Leaves for Admin
export const HandleGetAllLeavesForAdmin = async (req, res) => {
    try {
        const { organizationID, hrID, employeeID, status, startDate, endDate } = req.query;
        let query = {};

        if (organizationID && organizationID !== "all") {
            const descendantIds = await fetchDescendantOrganizationIds(organizationID);
            query.organizationID = { $in: [organizationID, ...descendantIds] };
        }
        if (hrID && hrID !== "all") {
            const hr = await HumanResources.findById(hrID).select("organizationID");
            if (hr?.organizationID) query.organizationID = hr.organizationID;
        }
        if (employeeID) {
            query.employee = employeeID;
        } else {
            const activeEmployees = await Employee.find({ ...query, status: 'Active' }).select('_id');
            const activeIds = activeEmployees.map(e => e._id);
            query.employee = { $in: activeIds };
        }

        if (status && status !== "all") query.status = status;

        // Filter by date range
        if (startDate || endDate) {
            query.startdate = {};
            if (startDate) query.startdate.$gte = normalizeDate(new Date(startDate));
            if (endDate) {
                const end = normalizeDate(new Date(endDate));
                end.setHours(23, 59, 59, 999);
                // Assuming we want leaves that start within range or overlap logic? 
                // For simplicity matching startdate within range as per common requirement
                query.startdate.$lte = end;
            }
        }

        const leaves = await Leave.find(query)
            .populate("employee", "firstname lastname empCode department")
            .populate("leaveType", "name description maxDays isHalfDay")
            .populate("originalLeaveTypeID", "name")
            .populate("organizationID", "name")
            .sort({ createdAt: -1 });

        return res.status(200).json({ success: true, data: leaves });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Get All Leave Types for Admin
export const HandleGetAllLeaveTypesForAdmin = async (req, res) => {
    try {
        const { organizationID } = req.query;
        let query = {};

        if (organizationID && organizationID !== "all") {
            const descendantIds = await fetchDescendantOrganizationIds(organizationID);
            query.organizationID = { $in: [organizationID, ...descendantIds] };
        }

        const leaveTypes = await LeaveType.find(query)
            .populate("organizationID", "name")
            .sort({ createdAt: -1 });

        return res.status(200).json({ success: true, data: leaveTypes });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Get All Notices for Admin
export const HandleGetAllNoticesForAdmin = async (req, res) => {
    try {
        const { organizationID } = req.query;
        let query = {};

        if (organizationID && organizationID !== "all") {
            const descendantIds = await fetchDescendantOrganizationIds(organizationID);
            query.organizationID = { $in: [organizationID, ...descendantIds] };
        }

        // ⚠️ Twin of HandleAllNotice in controllers/Notice.controller.js — keep the populate
        // list and the sort IN STEP with it. `designations` was added to the Notice model
        // without reaching this copy, so a designation-targeted notice came back with raw
        // ObjectIds and rendered its audience as empty; the pinned-first sort was missing for
        // the same reason. A field added to one twin and not the other is invisible until
        // someone looks at the screen.
        const notices = await Notice.find(query)
            .populate("employee employees", "firstname lastname empCode")
            .populate("department departments", "name")
            .populate("designations", "name")
            .populate("teams", "name color")
            .populate("createdby", "firstname lastname name")
            .populate("organizationID", "name")
            .sort({ isPinned: -1, createdAt: -1 });

        return res.status(200).json({ success: true, data: notices });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Get All Employees Leave Balances for Admin
export const HandleGetAllEmployeesLeaveBalancesForAdmin = async (req, res) => {
    try {
        const { organizationID } = req.query;
        let employeeQuery = {};
        let descendantIds = [];
        let scopedOrgIds = [];
        if (organizationID && organizationID !== "all") {
            descendantIds = await fetchDescendantOrganizationIds(organizationID);
            scopedOrgIds = [organizationID, ...descendantIds];
            employeeQuery.organizationID = { $in: scopedOrgIds };
        }

        // Per-org leave-year window — never assume April. Falls back to model
        // default (4 = April) inside getLeaveYearWindow when leaveYearStart is unset.
        const { getLeaveYearWindow } = await import("../utils/fiscalYear.js");
        const _now = new Date();
        const orgQuery = scopedOrgIds.length ? { _id: { $in: scopedOrgIds } } : {};
        const orgDocs  = await Organization.find(orgQuery).select("leaveYearStart").lean();
        const orgWindowMap = new Map();
        for (const o of orgDocs) orgWindowMap.set(o._id.toString(), getLeaveYearWindow(o.leaveYearStart, _now));

        // The populate.match is a single Mongo filter, so it must cover the
        // widest window across all orgs in scope. Per-org trimming happens
        // in-memory while computing each employee's `takenDays`.
        let widestStart = null, widestEnd = null;
        for (const w of orgWindowMap.values()) {
            if (!widestStart || w.start < widestStart) widestStart = w.start;
            if (!widestEnd   || w.end   > widestEnd)   widestEnd   = w.end;
        }
        if (!widestStart) { // No orgs in scope (e.g. "all" with no orgs) — fall back to default window
            const w = getLeaveYearWindow(null, _now);
            widestStart = w.start; widestEnd = w.end;
        }

        // Get all active employees for the organization(s)
        employeeQuery.status = "Active";
        const employees = await Employee.find(employeeQuery)
            .populate({
                path: "leaveBalance.leaveType",
                select: "name description maxDays isPaid"
            })
            .populate({
                path: "leaverequest",
                select: "leaveType startdate enddate status isHalfDay",
                // Superset at DB; re-filtered per employee's org (leaveApprovalMode) in memory below.
                match: { status: { $in: ON_LEAVE_STATUSES }, startdate: { $gte: widestStart, $lte: widestEnd } }
            })
            .populate("department", "name")
            .populate("designation", "name")
            .populate("organizationID", "name")
            .select("firstname lastname empCode email contactnumber department designation gender maritalStatus leaveBalance leaverequest organizationID compOffBalance leavePlanID joiningDate confirmationDate bankAccountNumber bankName panNumber uanNumber epfNumber esiNumber")
            .lean()

        // Get all active leave types for ALL orgs in scope (parent + descendants)
        let leaveTypeQuery = { isActive: true };
        if (organizationID && organizationID !== "all") {
            leaveTypeQuery.organizationID = { $in: [organizationID, ...descendantIds] };
        }
        const allLeaveTypes = await LeaveType.find(leaveTypeQuery).select("name description maxDays isPaid isHalfDay leaveFor organizationID allocationMode accrualFrequency carryForwardPeriod encashmentEnabled maxEncashableDays eligibilityRule").lean()

        // F2 — Pre-fetch all referenced LeavePlans so we can apply plan filtering + overrides per employee
        const referencedPlanIDs = [...new Set(employees.filter(e => e.leavePlanID).map(e => e.leavePlanID.toString()))]
        const planById = new Map()
        if (referencedPlanIDs.length > 0) {
            const { LeavePlan } = await import("../models/LeavePlan.model.js")
            const plans = await LeavePlan.find({ _id: { $in: referencedPlanIDs }, isActive: true }).lean()
            for (const p of plans) planById.set(p._id.toString(), p)
        }
        const { isEligibleAsOf } = await import("../utils/eligibilityResolver.js")

        // F3 — pre-aggregate ALL adjustments for visible employees × leave types in ONE query
        const { sumAdjustmentsBulk: _sumAdjBulk, getAdjustmentsForPair: _getAdjPair } = await import("../utils/leaveAdjustmentEngine.js")
        const _adjMap = await _sumAdjBulk(
            employees.map(e => e._id),
            allLeaveTypes.map(lt => lt._id),
            new Date()
        )

        // Group leave types by Org ID for faster lookup
        const leaveTypesByOrg = {};
        allLeaveTypes.forEach(lt => {
            const orgId = lt.organizationID?.toString();
            if (orgId) {
                if (!leaveTypesByOrg[orgId]) leaveTypesByOrg[orgId] = [];
                leaveTypesByOrg[orgId].push(lt);
            }
        });

        // Hierarchy-aware per-employee-org leaveApprovalMode resolver (group config cascades to children).
        // Built from the distinct orgs actually present (handles the admin "all orgs" case).
        const _resolverOrgIds = [...new Set(employees.map(e => e.organizationID?._id?.toString() || e.organizationID?.toString()).filter(Boolean))];
        const onLeaveStatusesFor = await buildOnLeaveStatusResolver(_resolverOrgIds);

        // Process each employee's leave balances
        const employeesLeaveBalances = employees.map(employee => {
            const employeeGender = employee?.gender || null
            const employeeMaritalStatus = employee?.maritalStatus || null
            const orgId = employee.organizationID?._id?.toString() || employee.organizationID?.toString();

            // Get leave types for this employee's organization
            const orgLeaveTypes = leaveTypesByOrg[orgId] || [];

            // F2 plan-membership: build allowed-IDs set + override map for THIS employee's plan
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
            const _now = new Date()

            // Filter leave types based on employee's gender, marital status, plan membership and eligibility
            const filteredLeaveTypes = orgLeaveTypes.filter(leaveType => {
                // Plan-membership gate
                if (planAllowedIDs && !planAllowedIDs.has(leaveType._id?.toString())) return false

                // Eligibility-rule gate (waiting period, F1)
                const planOverride = empPlanOverrides.get(leaveType._id?.toString()) || null
                if (!isEligibleAsOf(leaveType, employee, _now, planOverride)) return false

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
                // (different orgs in the same response may have different cycles).
                const empWindow = orgWindowMap.get(orgId) || getLeaveYearWindow(null, _now)

                // Calculate taken days (approved leaves for this leave type, scoped to org's leave year)
                const approvedLeaves = (employee.leaverequest || []).filter(leave => {
                    const leaveTypeId = leave.leaveType?._id?.toString() || leave.leaveType?.toString()
                    if (leaveTypeId !== leaveType._id.toString() || !onLeaveStatusesFor(orgId).includes(leave.status)) return false
                    const sd = new Date(leave.startdate)
                    return sd >= empWindow.start && sd <= empWindow.end
                })

                // Calculate total days taken using shared utility function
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
                // F3 — sum manual adjustments for this employee+leaveType
                const adjustmentDays = _getAdjPair(_adjMap, employee._id, leaveType._id)
                const totalAllocation = openingBalance + allocated + adjustmentDays

                return {
                    leaveType: {
                        _id: leaveType._id,
                        name: leaveType.name,
                        description: leaveType.description,
                        maxDays: ltForCalc.maxDays,
                        isPaid: leaveType.isPaid,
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
                    // Negative balance is real (employee over-utilized vs accrued — e.g. migration
                    // imports where past usage exceeded what's accrued so far). Don't clamp to 0,
                    // it would hide the deficit from HR.
                    balance: totalAllocation - totalTaken - encashedDays,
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
                    organization: employee.organizationID?.name || "N/A",
                    compOffBalance: employee.compOffBalance || 0
                },
                leaveBalances: leaveBalances
            }
        })

        return res.status(200).json({ success: true, data: employeesLeaveBalances });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}


// Get All Departments for Admin
export const HandleGetAllDepartmentsForAdmin = async (req, res) => {
    try {
        const { organizationID, includeAncestors } = req.query;
        let query = {};

        if (organizationID) {
            const descendantIds = await fetchDescendantOrganizationIds(organizationID);
            const ancestorIds = includeAncestors === 'true' ? await fetchAncestorOrganizationIds(organizationID) : [];
            query.organizationID = { $in: [organizationID, ...descendantIds, ...ancestorIds] };
        }

        const departments = await Department.find(query)
            .populate([
                {
                    path: "employees",
                    populate: [
                        { path: "designation", select: "name" },
                        { path: "organizationID", select: "name" },
                        { path: "reportingManagerIDs", select: "firstname lastname empCode" },
                        { path: "currentShiftID" }
                    ]
                },
                { path: "organizationID", select: "name" }
            ])
            // MUST stay in sync with HR's HandleGetDepartments projection. The Admin update
            // dialog seeds its form from THIS payload and then PATCHes the whole form back,
            // so any field missing here is silently reset to its default on the next save.
            // parentDepartment/code/attendanceMode/photoRequired/punchMode/leavePlanID were
            // all being wiped that way.
            .select("name description organizationID ot_enabled parentDepartment code attendanceMode photoRequired punchMode isSystemDefault leavePlanID")
            .sort({ createdAt: -1 });

        return res.status(200).json({ success: true, data: departments });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Get All Designations for Admin
export const HandleGetAllDesignationsForAdmin = async (req, res) => {
    try {
        const { organizationID, includeAncestors } = req.query;
        let query = {};

        if (organizationID) {
            const descendantIds = await fetchDescendantOrganizationIds(organizationID);
            const ancestorIds = includeAncestors === 'true' ? await fetchAncestorOrganizationIds(organizationID) : [];
            query.organizationID = { $in: [organizationID, ...descendantIds, ...ancestorIds] };
        }

        const designations = await Designation.find(query)
            .populate("organizationID", "name")
            // Same sync requirement as departments above — the Admin update dialog round-trips
            // this payload, so a field absent here is wiped on the next save.
            .select("name description organizationID ot_enabled parentDesignation code photoRequired punchMode isSystemDefault leavePlanID")
            .sort({ createdAt: -1 });

        return res.status(200).json({ success: true, data: designations });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Create Department for Admin
// Create Department for Admin
export const HandleCreateDepartmentForAdmin = async (req, res) => {
    try {
        const { name, description, organizationID, isSystemDefault, code, parentDepartment, attendanceMode, ot_enabled, leavePlanID, photoRequired, punchMode } = req.body;

        // Validation: Specific error messages
        if (!name) {
            return res.status(400).json({ success: false, message: "Department Name is required (Admin)" });
        }
        if (!description) {
            return res.status(400).json({ success: false, message: "Description is required (Admin)" });
        }

        // Normalize organizationID: treat empty string or "null" as null
        const normalizedOrgID = (organizationID === "" || organizationID === "null") ? null : organizationID;

        if (!isSystemDefault && !normalizedOrgID) {
            return res.status(400).json({ success: false, message: "Organization is required for non-system default departments" });
        }

        const result = await createOrgEntity(Department,
            {
                name, description, code, organizationID: normalizedOrgID, isSystemDefault, parent: parentDepartment,
                // Mirror HR's HandleCreateDepartment extraFields so the Admin form's
                // attendanceMode / ot_enabled / leavePlanID actually persist (were silently dropped).
                extraFields: {
                    attendanceMode: attendanceMode || "Office",
                    ot_enabled: typeof ot_enabled === 'boolean' ? ot_enabled : false,
                    leavePlanID: leavePlanID || null,
                    photoRequired: photoRequired || "Inherit",
                    punchMode: punchMode || PUNCH_MODE_INHERIT,
                },
            },
            { parentField: "parentDepartment", label: "Department" });
        if (!result.ok) return res.status(400).json({ success: false, message: result.message });

        logAction(req, "CREATE", "Department", result.entity._id, "Department", null, result.entity.toObject(), `New Department Created: ${result.entity.name}`);

        return res.status(200).json({ success: true, message: "Department created successfully", data: result.entity });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message });
    }
}

// Update Department for Admin
export const HandleUpdateDepartmentForAdmin = async (req, res) => {
    try {
        const { departmentID, UpdatedDepartment, employeeIDArray } = req.body;

        const SelectedDepartment = await Department.findById(departmentID);

        if (!SelectedDepartment) {
            return res.status(404).json({ success: false, message: "Department not found" });
        }

        if (employeeIDArray) {
            const employees = SelectedDepartment.employees
            const SelectedEmployees = []
            const RejectedEmployees = []

            for (let index = 0; index < employeeIDArray.length; index++) {
                if (!employees.includes(employeeIDArray[index])) {
                    SelectedEmployees.push(employeeIDArray[index]);
                }
                else {
                    RejectedEmployees.push(employeeIDArray[index]);
                }
            }

            if (RejectedEmployees.length > 0) {
                return res.status(400).json({ success: false, message: `Some Employees Already Belong To ${SelectedDepartment.name} Department`, EmployeeList: RejectedEmployees })
            }

            for (let index = 0; index < SelectedEmployees.length; index++) {
                employees.push(SelectedEmployees[index])
            }

            await Employee.updateMany({ _id: { $in: SelectedEmployees } }, { $set: { department: departmentID } })
            await SelectedDepartment.save()

            return res.status(200).json({ success: true, message: `Employees Added Successfully to ${SelectedDepartment.name} Department`, data: SelectedDepartment })
        }

        if (UpdatedDepartment && Object.prototype.hasOwnProperty.call(UpdatedDepartment, 'parentDepartment')) {
            const newParent = UpdatedDepartment.parentDepartment || null
            if (newParent) {
                const childCount = await Department.countDocuments({ parentDepartment: departmentID })
                if (childCount > 0) {
                    return res.status(400).json({ success: false, message: `Cannot make this department a sub-department — ${childCount} sub-department(s) already depend on it` })
                }
                const check = await validateParentEntity(Department, newParent, SelectedDepartment.organizationID, departmentID, "parentDepartment", "Department")
                if (!check.valid) return res.status(400).json({ success: false, message: check.message })
            }
        }

        // Org move — Admin has no org scope of its own, but the visibility rules still
        // apply (see utils/orgEntityMove.js): a department must stay reachable by every
        // org whose employees are already using it. Sub-departments follow their parent.
        let moveResult = { moved: false }
        if (UpdatedDepartment && Object.prototype.hasOwnProperty.call(UpdatedDepartment, "organizationID")) {
            moveResult = await validateOrgMove(Department, SelectedDepartment, UpdatedDepartment.organizationID, {
                parentField: "parentDepartment",
                employeeField: "department",
                label: "Department",
                allowedOrgs: null,
            })
            if (!moveResult.ok) return res.status(400).json({ success: false, message: moveResult.message })
            if (!moveResult.moved) delete UpdatedDepartment.organizationID
            else UpdatedDepartment.organizationID = moveResult.newOrgID
        }

        const department = await Department.findByIdAndUpdate(departmentID, UpdatedDepartment, { new: true });

        if (moveResult.moved && moveResult.childIDs?.length) {
            await Department.updateMany({ _id: { $in: moveResult.childIDs } }, { $set: { organizationID: moveResult.newOrgID } })
        }

        logAction(req, "UPDATE", "Department", department._id, "Department", SelectedDepartment.toObject(), department.toObject(), `Department Details Updated: ${department.name}`);

        return res.status(200).json({ success: true, message: "Department updated successfully", data: department });

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message });
    }
}

// Delete Department for Admin
export const HandleDeleteDepartmentForAdmin = async (req, res) => {
    try {
        const { departmentID, employeeIDArray, action } = req.body;

        if (action === "delete-department") {
            const department = await Department.findById(departmentID);
            if (!department) {
                return res.status(404).json({ success: false, message: "Department not found" });
            }

            const childCount = await Department.countDocuments({ parentDepartment: departmentID })
            if (childCount > 0) {
                return res.status(400).json({ success: false, message: `Cannot delete — ${childCount} sub-department(s) exist. Remove sub-departments first.` })
            }

            await Employee.updateMany({ _id: { $in: department.employees } }, { $set: { department: null } });
            await Department.findByIdAndDelete(departmentID);

            logAction(req, "DELETE", "Department", department._id, "Department", department.toObject(), null, `Department Deleted: ${department.name}`);

            return res.status(200).json({ success: true, message: "Department deleted successfully" });
        }

        if (action === "delete-employee") {
            const department = await Department.findById(departmentID);
            if (!department) {
                return res.status(404).json({ success: false, message: "Department not found" });
            }
            for (let index = 0; index < employeeIDArray.length; index++) {
                department.employees.splice(department.employees.indexOf(employeeIDArray[index]), 1);
            }
            await department.save();
            await Employee.updateMany({ _id: { $in: employeeIDArray } }, { $set: { department: null } });
            return res.status(200).json({ success: true, message: "Employee deleted successfully" });
        }
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message });
    }
}

// Create Designation for Admin
// Create Designation for Admin
export const HandleCreateDesignationForAdmin = async (req, res) => {
    try {
        const { name, description, organizationID, isSystemDefault, code, parentDesignation, ot_enabled, leavePlanID, photoRequired, punchMode } = req.body

        if (!name) {
            return res.status(400).json({ success: false, message: "Designation Name is required (Admin)" })
        }
        if (!description) {
            return res.status(400).json({ success: false, message: "Description is required (Admin)" })
        }

        // Normalize organizationID: treat empty string or "null" as null
        const normalizedOrgID = (organizationID === "" || organizationID === "null") ? null : organizationID;

        if (!isSystemDefault && !normalizedOrgID) {
            return res.status(400).json({ success: false, message: "Organization is required for non-system default designations" })
        }

        const result = await createOrgEntity(Designation,
            {
                name, description, code, organizationID: normalizedOrgID, isSystemDefault, parent: parentDesignation,
                // Mirror HR's HandleCreateDesignation extraFields so ot_enabled / leavePlanID / photoRequired persist.
                extraFields: {
                    ot_enabled: typeof ot_enabled === 'boolean' ? ot_enabled : false,
                    leavePlanID: leavePlanID || null,
                    photoRequired: photoRequired || "Inherit",
                    punchMode: punchMode || PUNCH_MODE_INHERIT,
                },
            },
            { parentField: "parentDesignation", label: "Designation" });
        if (!result.ok) return res.status(400).json({ success: false, message: result.message });

        logAction(req, "CREATE", "Designation", result.entity._id, "Designation", null, result.entity.toObject(), `New Designation Created: ${result.entity.name}`);

        return res.status(200).json({ success: true, message: "Designation created successfully", data: result.entity })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// Update Designation for Admin
export const HandleUpdateDesignationForAdmin = async (req, res) => {
    try {
        const { designationID, UpdatedDesignation } = req.body
        const oldDesignation = await Designation.findById(designationID);
        if (!oldDesignation) {
            return res.status(404).json({ success: false, message: "Designation not found" })
        }

        if (UpdatedDesignation && Object.prototype.hasOwnProperty.call(UpdatedDesignation, 'parentDesignation')) {
            const newParent = UpdatedDesignation.parentDesignation || null
            if (newParent) {
                const childCount = await Designation.countDocuments({ parentDesignation: designationID })
                if (childCount > 0) {
                    return res.status(400).json({ success: false, message: `Cannot make this designation a sub-designation — ${childCount} sub-designation(s) already depend on it` })
                }
                const check = await validateParentEntity(Designation, newParent, oldDesignation.organizationID, designationID, "parentDesignation", "Designation")
                if (!check.valid) return res.status(400).json({ success: false, message: check.message })
            }
        }

        // Org move — same guard as Department above.
        let moveResult = { moved: false }
        if (UpdatedDesignation && Object.prototype.hasOwnProperty.call(UpdatedDesignation, "organizationID")) {
            moveResult = await validateOrgMove(Designation, oldDesignation, UpdatedDesignation.organizationID, {
                parentField: "parentDesignation",
                employeeField: "designation",
                label: "Designation",
                allowedOrgs: null,
            })
            if (!moveResult.ok) return res.status(400).json({ success: false, message: moveResult.message })
            if (!moveResult.moved) delete UpdatedDesignation.organizationID
            else UpdatedDesignation.organizationID = moveResult.newOrgID
        }

        const updatedDesignation = await Designation.findByIdAndUpdate(designationID, UpdatedDesignation, { new: true })

        if (moveResult.moved && moveResult.childIDs?.length) {
            await Designation.updateMany({ _id: { $in: moveResult.childIDs } }, { $set: { organizationID: moveResult.newOrgID } })
        }

        logAction(req, "UPDATE", "Designation", updatedDesignation._id, "Designation", oldDesignation.toObject(), updatedDesignation.toObject(), `Designation Updated: ${updatedDesignation.name}`);

        return res.status(200).json({ success: true, message: "Designation updated successfully", data: updatedDesignation })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// Delete Designation for Admin
export const HandleDeleteDesignationForAdmin = async (req, res) => {
    try {
        const { designationID } = req.body
        const designation = await Designation.findById(designationID)
        if (!designation) {
            return res.status(404).json({ success: false, message: "Designation not found" })
        }

        const childCount = await Designation.countDocuments({ parentDesignation: designationID })
        if (childCount > 0) {
            return res.status(400).json({ success: false, message: `Cannot delete — ${childCount} sub-designation(s) exist. Remove sub-designations first.` })
        }

        await Designation.findByIdAndDelete(designationID)
        await Employee.updateMany({ designation: designationID }, { $unset: { designation: "" } })

        logAction(req, "DELETE", "Designation", designationID, "Designation", designation.toObject(), null, `Designation Deleted: ${designation.name}`);

        return res.status(200).json({ success: true, message: "Designation deleted successfully" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// Create Employee for Admin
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
        ifscCode, bankBranch,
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
                message: `Employee seat limit reached. Your plan allows ${limitCheck.limit} active employee(s). Currently ${limitCheck.current} active. Contact your SAINT administrator to increase the limit.`,
                limit: limitCheck.limit,
                current: limitCheck.current,
                available: limitCheck.available
            })
        }

        // (Per-org active-email check removed — the global active check above already covers same-org actives.)

        const hashedPassword = await bcrypt.hash(password, 10)
        const verificationcode = GenerateVerificationToken(6)
        const empCode = await generateEmployeeCode(organizationID, { departmentId: departmentID, designationId: designationID })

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
                email: email || undefined,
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
                NotificationService.emit({
                    type: 'crossOrgManagerAssigned',
                    isCrossOrg: true,
                    crossOrgSourceOrgID: organizationID,
                    recipients: [
                        { user: a.managerId, userModel: 'Employee' },
                        { user: newEmployee._id, userModel: 'Employee' }
                    ],
                    data: {
                        employeeName: `${newEmployee.firstname || ''} ${newEmployee.lastname || ''}`.trim(),
                        managerName: a.managerName,
                        orgName: organization.name || ""
                    }
                }).catch(() => {});
            }
        } else if (mgrCheck.crossOrgAssignments.length > 0) {
            // Gate not required — log direct cross-org assignments
            for (const a of mgrCheck.crossOrgAssignments) {
                logAction(req, "CROSS_ORG_MANAGER_ASSIGN", "Employee", newEmployee._id, "Employee", null,
                    { managerId: a.managerId, managerName: a.managerName, managerOrgId: a.managerOrgId, employeeOrgId: organizationID.toString(), role: effectiveRole },
                    `Cross-org reporting manager assigned on create: ${a.managerName}`);
                NotificationService.emit({
                    type: 'crossOrgManagerAssigned',
                    isCrossOrg: true,
                    crossOrgSourceOrgID: organizationID,
                    recipients: [
                        { user: a.managerId, userModel: 'Employee' },
                        { user: newEmployee._id, userModel: 'Employee' }
                    ],
                    data: {
                        employeeName: `${newEmployee.firstname || ''} ${newEmployee.lastname || ''}`.trim(),
                        managerName: a.managerName,
                        orgName: organization.name || ""
                    }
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

// Bulk Create Organizations
export const HandleBulkCreateOrganizations = async (req, res) => {
    try {
        const { organizations } = req.body // Array of organization objects
        if (!organizations || !Array.isArray(organizations) || organizations.length === 0) {
            return res.status(400).json({ success: false, message: "Invalid data format. Expected an array of organizations." })
        }

        const createdOrgs = []
        const errors = []

        // Fetch all OrgTypes for fast lookup
        const orgTypes = await OrganizationType.find({})

        for (const orgData of organizations) {
            const {
                name, description, OrganizationURL, OrganizationMail, gstNo, Address, orgType, lat, lng, maxDistanceMeters,
                // Richer onboarding fields — honored only when the row carries the column.
                shortName, phone, website, PAN, TAN, CIN, businessType, industry, foundedYear, orgSize,
                currency, timezone, fiscalYearStart, leaveYearStart, payrollCycleDate,
                defaultProbationDays, defaultNoticePeriodDays,
            } = orgData

            if (!name || !description || !OrganizationURL || !OrganizationMail) {
                errors.push({ name: name || "Unknown", message: "Missing required fields" })
                continue
            }

            try {
                // Check if exists
                const existingOrg = await Organization.findOne({
                    $or: [{ name }, { OrganizationURL }, { OrganizationMail }]
                })

                if (existingOrg) {
                    errors.push({ name, message: "Organization already exists" })
                    continue
                }

                // Resolve OrgType ID
                let orgTypeID = null;
                if (orgType) {
                    const foundType = orgTypes.find(t =>
                        t.name.toLowerCase() === orgType.toString().toLowerCase() ||
                        t.slug === orgType.toString().toLowerCase()
                    );
                    if (foundType) orgTypeID = foundType._id;
                }

                // Fallback to "standalone" if no type provided or found
                if (!orgTypeID) {
                    const standaloneType = orgTypes.find(t => t.slug === "standalone");
                    if (standaloneType) orgTypeID = standaloneType._id;
                }

                if (!orgTypeID) {
                    errors.push({ name, message: "Valid Organization Type is required" });
                    continue;
                }

                // Resolve Parent Org ID if provided
                let parentOrgID = null;
                const parentOrgName = orgData.parentOrganization || orgData.parent;
                if (parentOrgName) {
                    const parentOrg = await Organization.findOne({
                        $or: [
                            { name: parentOrgName },
                            { OrganizationURL: parentOrgName }
                        ]
                    });
                    if (parentOrg) {
                        parentOrgID = parentOrg._id;
                    } else {
                        // We continue but log it? Or fail? 
                        // Let's proceed without parent if not found, but maybe it should be a warning
                    }
                }

                // Enforce hierarchy depth + group-company count limits (held on the root org).
                // Mirrors single-create; on breach we skip this row and record an error.
                if (parentOrgID) {
                    const ancestorIds = await fetchAncestorOrganizationIds(parentOrgID)
                    const newOrgDepth = ancestorIds.length + 1
                    let rootOrg = null
                    const parentDoc = await Organization.findById(parentOrgID).select("isRootOrg maxHierarchyDepth maxGroupCompanies")
                    if (parentDoc?.isRootOrg) rootOrg = parentDoc
                    if (!rootOrg) {
                        for (const aid of ancestorIds) {
                            const a = await Organization.findById(aid).select("isRootOrg maxHierarchyDepth maxGroupCompanies")
                            if (a?.isRootOrg) { rootOrg = a; break }
                        }
                    }
                    if (rootOrg) {
                        const depthLimit = rootOrg.maxHierarchyDepth ?? null
                        if (depthLimit !== null && newOrgDepth > depthLimit) {
                            errors.push({ name, message: `Hierarchy depth limit of ${depthLimit} level(s) exceeded (would be depth ${newOrgDepth})` })
                            continue
                        }
                        const groupLimit = rootOrg.maxGroupCompanies ?? null
                        if (groupLimit !== null) {
                            const existingDescendants = await fetchDescendantOrganizationIds(rootOrg._id)
                            if (existingDescendants.length + 1 > groupLimit) {
                                errors.push({ name, message: `Group company limit of ${groupLimit} reached (${existingDescendants.length} already in group)` })
                                continue
                            }
                        }
                    }
                }

                // Children inherit the tenant plan from their root when no explicit plan is given
                let effPlan = orgData.plan
                if (!effPlan && parentOrgID) { const r = await resolveRootOrgForPlan(parentOrgID); effPlan = r?.plan }
                const tplDefaults = await buildOrgDefaultsFromPlan(effPlan)

                const newOrg = await Organization.create({
                    name,
                    description,
                    OrganizationURL,
                    OrganizationMail,
                    gstNo,
                    Address,
                    orgType: orgTypeID,
                    parentOrganization: parentOrgID,
                    location: {
                        lat: lat || null,
                        lng: lng || null,
                        address: Address || null
                    },
                    attendanceConfig: {
                        maxDistanceMeters: parseInt(maxDistanceMeters) || 500,
                        allowRemote: true
                    },
                    // Optional richer fields — set only when present in the row (mirrors master onboarding).
                    ...(shortName && { shortName }),
                    ...(phone && { phone }), ...(website && { website }),
                    ...(PAN && { PAN }), ...(TAN && { TAN }), ...(CIN && { CIN }),
                    ...(businessType && { businessType }),
                    ...(industry && { industry }),
                    ...(foundedYear && { foundedYear: Number(foundedYear) }),
                    ...(orgSize && { orgSize }),
                    ...(currency && { currency }),
                    ...(timezone && { timezone }),
                    ...(fiscalYearStart && { fiscalYearStart: Number(fiscalYearStart) }),
                    ...(leaveYearStart && { leaveYearStart: Number(leaveYearStart) }),
                    ...(payrollCycleDate && { payrollCycleDate: Number(payrollCycleDate) }),
                    ...(defaultProbationDays !== undefined && defaultProbationDays !== "" && { defaultProbationDays: Number(defaultProbationDays) }),
                    ...(defaultNoticePeriodDays !== undefined && defaultNoticePeriodDays !== "" && { defaultNoticePeriodDays: Number(defaultNoticePeriodDays) }),
                    createdByType: "Admin",
                    createdById: req.AdminId,
                    // Plan template defaults (no per-row overrides for these in bulk create)
                    ...tplDefaults
                })

                // Create Hierarchy Record
                if (parentOrgID) {
                    const typeDoc = await OrganizationType.findById(orgTypeID);
                    await OrganizationHierarchy.create({
                        parentOrganizationID: parentOrgID,
                        childOrganizationID: newOrg._id,
                        levelName: typeDoc ? typeDoc.name : "Unknown",
                        depth: 1
                    })
                }

                createdOrgs.push(newOrg)
            } catch (err) {
                errors.push({ name, message: err.message })
            }
        }

        const ignoredColumns = findUnknownColumns(organizations, ORGANIZATION_IMPORT_KNOWN_COLUMNS);
        return res.status(200).json({
            success: true,
            message: `Processed ${organizations.length} organizations. Created: ${createdOrgs.length}, Failed: ${errors.length}` +
                (ignoredColumns.length ? `. ${ignoredColumns.length} unrecognized column(s) ignored: ${ignoredColumns.join(", ")}` : ""),
            data: { created: createdOrgs, errors, ignoredColumns },
            details: { created: createdOrgs.length, failed: errors.length, errors, ignoredColumns }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// Bulk Create Departments
// All-or-none via compensating rollback: this deployment's MongoDB runs standalone (verified
// directly — "Transaction numbers are only allowed on a replica set member or mongos"), so a
// real multi-document ACID transaction isn't available here. Instead: run the batch exactly
// as before (each row created immediately), then if ANY row failed, delete every department
// THIS call just created before responding — so the end state is still all-or-none, just
// reached by cleanup-after-the-fact rather than a DB-level abort. There's a narrow window
// mid-batch where a concurrent request could see the not-yet-rolled-back rows; acceptable for
// an admin bulk-import action, not a hot concurrent path.
export const HandleBulkCreateDepartmentsForAdmin = async (req, res) => {
    // organizationID can be passed globally for all items OR per item if global is missing
    const { departments, organizationID } = req.body

    if (!departments || !Array.isArray(departments) || departments.length === 0) {
        return res.status(400).json({ success: false, message: "Invalid data format. Expected an array of departments." })
    }

    const createdDepts = []
    const errors = []

    // Per-org name→id cache for sub-department parent resolution (existing + created in loop).
    const orgDeptMaps = new Map()
    const getDeptMap = async (orgId) => {
        const key = String(orgId)
        if (!orgDeptMaps.has(key)) {
            const list = await Department.find({ organizationID: orgId }).select("name _id").lean()
            orgDeptMaps.set(key, new Map(list.map(d => [normalizeKey(d.name), d._id])))
        }
        return orgDeptMaps.get(key)
    }

    for (const deptData of departments) {
        const deptName = deptData.name
        const deptDesc = deptData.description
        const deptCode = typeof deptData.code === 'string' ? deptData.code.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) : ''
        // Parent may be an ObjectId (programmatic) OR a name (Excel import: parentDepartmentName).
        const parentRaw = deptData.parentDepartmentName || deptData['Parent Department'] || deptData.parentDepartment || deptData.Parent || ''
        // Use specific orgID from row, else fallback to global organizationID
        const targetOrgID = deptData.organizationID || organizationID

        if (!deptName || !deptDesc || !targetOrgID) {
            errors.push({ name: deptName || "Unknown", message: "Missing required fields (Name, Description, OrganizationID)" })
            continue
        }

        // Blank/absent = not budgeted (null); a non-blank value must be a real non-negative
        // number — same rule HandleCreateDepartment/HandleUpdateDepartment enforce.
        const sanctionedHeadcountRaw = deptData.sanctionedHeadcount ?? deptData['Sanctioned Headcount'] ?? ''
        let sanctionedHeadcount = null
        if (String(sanctionedHeadcountRaw).trim() !== '') {
            const n = Number(sanctionedHeadcountRaw)
            if (!Number.isFinite(n) || n < 0) {
                errors.push({ name: deptName, message: "Sanctioned Headcount must be a non-negative number" })
                continue
            }
            sanctionedHeadcount = n
        }
        // Per-row scope check — targetOrgID is caller-supplied per row, so each row needs its
        // own check (can't use guardOrgScope here, it writes straight to res and this loop must
        // keep going to collect every row's errors for the all-or-none response below).
        if (!(await isOrgInScope(req, targetOrgID))) {
            errors.push({ name: deptName, message: "You are not authorized to create a department in this organization." })
            continue
        }

        let parentDepartment = null
        if (parentRaw) {
            if (/^[a-f\d]{24}$/i.test(String(parentRaw))) {
                parentDepartment = parentRaw
            } else {
                const map = await getDeptMap(targetOrgID)
                parentDepartment = map.get(normalizeKey(parentRaw)) || null
                if (!parentDepartment) {
                    errors.push({ name: deptName, message: `Parent department '${parentRaw}' not found — list the parent earlier in the sheet or ensure it already exists` })
                    continue
                }
            }
        }

        try {
            const result = await createOrgEntity(Department,
                {
                    name: deptName, description: deptDesc, code: deptCode, organizationID: targetOrgID, isSystemDefault: false, parent: parentDepartment,
                    // Excel column `punchMode` (dropdown in the template). Blank/unrecognised → 'Inherit'.
                    extraFields: { punchMode: normalizePunchModeCell(deptData.punchMode ?? deptData['Punch Mode']), sanctionedHeadcount },
                },
                { parentField: "parentDepartment", label: "Department" })
            if (!result.ok) { errors.push({ name: deptName, message: result.message }); continue }
            createdDepts.push(result.entity)
            ;(await getDeptMap(targetOrgID)).set(normalizeKey(result.entity.name), result.entity._id) // register for child rows
        } catch (err) {
            errors.push({ name: deptName, message: err.message })
        }
    }

    if (errors.length > 0) {
        // Roll back everything THIS call created — no partial batch left behind.
        if (createdDepts.length > 0) {
            await Department.deleteMany({ _id: { $in: createdDepts.map(d => d._id) } })
        }
        return res.status(400).json({
            success: false,
            message: `Validation failed for ${errors.length} of ${departments.length} department(s) — nothing was created. Fix and re-upload the whole batch.`,
            data: { created: [], errors }
        })
    }

    return res.status(200).json({
        success: true,
        message: `Processed ${departments.length} departments. Created: ${createdDepts.length}, Failed: 0`,
        data: { created: createdDepts, errors: [] }
    })
}

// Bulk Create Designations — all-or-none via compensating rollback, same pattern as Departments above.
export const HandleBulkCreateDesignationsForAdmin = async (req, res) => {
    const { designations, organizationID } = req.body

    if (!designations || !Array.isArray(designations) || designations.length === 0) {
        return res.status(400).json({ success: false, message: "Invalid data format. Expected an array of designations." })
    }

    const createdDesigs = []
    const errors = []

    // Per-org name→id cache for sub-designation parent resolution (existing + created in loop).
    const orgDesigMaps = new Map()
    const getDesigMap = async (orgId) => {
        const key = String(orgId)
        if (!orgDesigMaps.has(key)) {
            const list = await Designation.find({ organizationID: orgId }).select("name _id").lean()
            orgDesigMaps.set(key, new Map(list.map(d => [normalizeKey(d.name), d._id])))
        }
        return orgDesigMaps.get(key)
    }

    for (const desigData of designations) {
        const desigName = desigData.name
        const desigDesc = desigData.description
        const desigCode = typeof desigData.code === 'string' ? desigData.code.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) : ''
        const parentRaw = desigData.parentDesignationName || desigData['Parent Designation'] || desigData.parentDesignation || desigData.Parent || ''
        const targetOrgID = desigData.organizationID || organizationID

        if (!desigName || !desigDesc || !targetOrgID) {
            errors.push({ name: desigName || "Unknown", message: "Missing required fields (Name, Description, OrganizationID)" })
            continue
        }
        // Per-row scope check — same reasoning as HandleBulkCreateDepartmentsForAdmin above
        // (can't use guardOrgScope here, this loop must keep going to collect every row's errors).
        if (!(await isOrgInScope(req, targetOrgID))) {
            errors.push({ name: desigName, message: "You are not authorized to create a designation in this organization." })
            continue
        }

        let parentDesignation = null
        if (parentRaw) {
            if (/^[a-f\d]{24}$/i.test(String(parentRaw))) {
                parentDesignation = parentRaw
            } else {
                const map = await getDesigMap(targetOrgID)
                parentDesignation = map.get(normalizeKey(parentRaw)) || null
                if (!parentDesignation) {
                    errors.push({ name: desigName, message: `Parent designation '${parentRaw}' not found — list the parent earlier in the sheet or ensure it already exists` })
                    continue
                }
            }
        }

        try {
            const result = await createOrgEntity(Designation,
                {
                    name: desigName, description: desigDesc, code: desigCode, organizationID: targetOrgID, isSystemDefault: false, parent: parentDesignation,
                    // Excel column `punchMode` (dropdown in the template). Blank/unrecognised → 'Inherit'.
                    extraFields: { punchMode: normalizePunchModeCell(desigData.punchMode ?? desigData['Punch Mode']) },
                },
                { parentField: "parentDesignation", label: "Designation" })
            if (!result.ok) { errors.push({ name: desigName, message: result.message }); continue }
            createdDesigs.push(result.entity)
            ;(await getDesigMap(targetOrgID)).set(normalizeKey(result.entity.name), result.entity._id) // register for child rows
        } catch (err) {
            errors.push({ name: desigName, message: err.message })
        }
    }

    if (errors.length > 0) {
        // Roll back everything THIS call created — no partial batch left behind.
        if (createdDesigs.length > 0) {
            await Designation.deleteMany({ _id: { $in: createdDesigs.map(d => d._id) } })
        }
        return res.status(400).json({
            success: false,
            message: `Validation failed for ${errors.length} of ${designations.length} designation(s) — nothing was created. Fix and re-upload the whole batch.`,
            data: { created: [], errors }
        })
    }

    return res.status(200).json({
        success: true,
        message: `Processed ${designations.length} designations. Created: ${createdDesigs.length}, Failed: 0`,
        data: { created: createdDesigs, errors: [] }
    })
}

// Bulk Create Employees — all-or-none via compensating rollback (this deployment's MongoDB
// runs standalone, confirmed directly against it — "Transaction numbers are only allowed on
// a replica set member or mongos" — so a real ACID transaction isn't available). The batch
// runs exactly as it always has (each row created immediately, so a manager/empCode-sequence
// created earlier in the SAME batch is visible to a later row exactly like today — no
// file-ordering requirement was ever needed for that part). If ANY row ends up failed or
// skipped, every employee THIS call created gets deleted (plus their Organization/Department/
// Designation back-references pulled and any PermissionAssignment removed) before responding,
// so the end state is still all-or-none. Fire-and-forget side effects with no rollback of
// their own (audit log, policy assignment) are deferred to fire only once we know the whole
// batch is being kept — never for a row that might still get rolled back by a later failure.
export const HandleBulkCreateEmployeesForAdmin = async (req, res) => {
    // autoGenerateEmpCodes: opt-in for clients with no existing employee codes.
    // Off by default so a forgotten empCode column can't silently renumber a workforce.
    const { employees, organizationID, autoGenerateEmpCodes = false } = req.body

    if (!employees || !Array.isArray(employees) || employees.length === 0) {
        return res.status(400).json({ success: false, message: "Invalid data format. Expected an array of employees." })
    }
    if (!organizationID) {
        return res.status(400).json({ success: false, message: "Organization ID is required for bulk employee creation" })
    }

    const organization = await Organization.findById(organizationID)
    if (!organization) {
        return res.status(404).json({ success: false, message: "Organization not found" })
    }
    if (!(await guardOrgScope(req, res, organizationID))) return

    // maxEmployees seat limit check — validate against total being added
    const limitCheck = await checkEmployeeLimit(organizationID, employees.length)
    if (!limitCheck.allowed) {
        return res.status(400).json({
            success: false,
            code: 'SEAT_LIMIT_EXCEEDED',
            message: `Employee seat limit reached. Your plan allows ${limitCheck.limit} active employee(s). Currently ${limitCheck.current} active, ${limitCheck.available} seat(s) available. You are trying to add ${employees.length}. Contact your SAINT administrator to increase the limit.`,
            limit: limitCheck.limit,
            current: limitCheck.current,
            available: limitCheck.available,
            attempting: employees.length
        })
    }

    // Build org scope: self + ancestors (for dept/desig lookup)
    const ancestorIds = await fetchAncestorOrganizationIds(organizationID)
    const orgScope = [organizationID.toString(), ...ancestorIds.map(id => id.toString())]

    // Pre-fetch departments, designations, job grades, and leave types across hierarchy for
    // faster lookup. Read-only against state from a prior request (Dept/Designation import
    // is a separate call) — these don't change mid-batch here.
    const orgDepartments = await Department.find({ organizationID: { $in: orgScope } }).lean()
    const orgDesignations = await Designation.find({ organizationID: { $in: orgScope } }).lean()
    const orgJobGrades = await JobGrade.find({ $or: [{ organizationID: { $in: orgScope } }, { isSystemDefault: true }] }).lean()
    // Leave types across the hierarchy + system defaults (resolution must be exact-org > ancestor > system-default)
    const orgLeaveTypes = await LeaveType.find({ $or: [{ organizationID: { $in: orgScope } }, { isSystemDefault: true }] }).lean()

    const results = { success: [], failed: [], skipped: [] }
    // Deferred non-transactional side effects (audit log, policy assignment) — fired only
    // once we know the whole batch is being kept, never for a row that might still roll back.
    const postCommitJobs = []

    for (const empData of employees) {
            const {
                firstname, lastname, email, password, contactnumber, empCode: providedEmpCode,
                departmentName, designationName, jobGradeName, joiningDate, gender, maritalStatus,
                role,
                bankAccountNumber, bankName, panNumber, uanNumber, epfNumber, esiNumber, aadharNumber,
                reportingManagerEmail,
                dateOfBirth, bloodGroup, nationality, fatherName, spouseName,
                emergencyContactName, emergencyContactPhone, emergencyContactRelation,
                currentAddress, permanentAddress,
                passportNumber, passportExpiry, drivingLicenseNumber,
                highestQualification, university, yearOfPassing,
                previousEmployment, noticePeriodDays, probationPeriodDays,
                ifscCode, bankBranch,
                permissionRoleName
            } = empData

            // Blank password → default temp password (matches the Excel-import & signup
            // paths), so a missing/empty password cell never fails an otherwise-valid row.
            const effectivePassword = (password && String(password).trim()) ? String(password).trim() : DEFAULT_TEMP_PASSWORD;

            // Required-field set is shared with the Excel import (utils/employeeFactory.js)
            // so the two paths can't drift. password/role are intentionally absent — they
            // default below; lastname too, as single-name employees are legitimate.
            const missingFields = findMissingEmployeeFields({
                firstname, empCode: providedEmpCode, contactnumber, email, aadharNumber,
                departmentName, designationName, joiningDate, dateOfBirth, gender,
                bankAccountNumber
            }, { autoGenerateEmpCodes });

            if (missingFields.length > 0) {
                results.failed.push({
                    identifier: email || firstname || "Unknown Row",
                    reason: `Missing required fields: ${missingFields.join(", ")}`
                });
                continue;
            }

            try {
                // Active-uniqueness (email / contact / aadhar) — shared with single + import.
                const dupe = await checkEmployeeDuplicates({ email, contactnumber, aadharNumber }, { requireAadharLength: true });
                if (!dupe.ok) {
                    if (dupe.field === 'aadharFormat') results.failed.push({ identifier: email, reason: dupe.message });
                    else results.skipped.push({ identifier: email, reason: dupe.message });
                    continue;
                }

                // An explicit empCode (migration from another system) must be pre-checked:
                // the DB index is {organizationID, empCode}, so a group-scoped clash would
                // slip through silently, and a same-org clash would surface as a raw E11000.
                // Match the generator's scope so both paths agree on what "taken" means.
                const customEmpCode = providedEmpCode && String(providedEmpCode).trim()
                    ? String(providedEmpCode).trim()
                    : null;
                if (customEmpCode) {
                    const groupUnique = await resolveInheritedOrgFlag(organizationID, 'enforceGroupUniqueEmpCodes', false);
                    const codeScope = groupUnique ? await fetchEntireTreeIds(organizationID) : [organizationID];
                    const taken = await Employee.findOne({
                        organizationID: { $in: codeScope },
                        empCode: customEmpCode
                    }).select('_id').lean();
                    if (taken) {
                        results.failed.push({
                            identifier: email,
                            reason: `Employee code '${customEmpCode}' is already in use${groupUnique ? ' within this organization group' : ' in this organization'}`
                        })
                        continue
                    }
                }

                // Resolve Department / Designation / JobGrade by name within the org hierarchy (shared resolver, nearest-org first)
                const dept = resolveRefByName(departmentName, orgDepartments, orgScope)
                if (!dept) {
                    results.failed.push({ identifier: email, reason: `Department '${departmentName}' not found in organization or its parent hierarchy` })
                    continue
                }

                const desig = resolveRefByName(designationName, orgDesignations, orgScope)
                if (!desig) {
                    results.failed.push({ identifier: email, reason: `Designation '${designationName}' not found in organization or its parent hierarchy` })
                    continue
                }

                let jobGradeId = null
                if (jobGradeName && jobGradeName.toString().trim()) {
                    const jg = resolveRefByName(jobGradeName, orgJobGrades, orgScope)
                    if (!jg) {
                        results.failed.push({ identifier: email, reason: `Job Grade '${jobGradeName}' not found in organization, its parent hierarchy, or system defaults` })
                        continue
                    }
                    jobGradeId = jg._id
                }

                // Resolve Reporting Manager — cross-org aware (search across the whole tree,
                // then let the validator enforce the policy-allowed scope for this employee).
                let managerIDs = [];
                if (reportingManagerEmail) {
                    const candidate = await Employee.findOne({ email: reportingManagerEmail.trim().toLowerCase(), status: "Active" }).select("_id").lean();
                    if (candidate) {
                        const check = await validateReportingManagers({
                            managerIds: [candidate._id.toString()],
                            employeeOrgId: organizationID,
                            employeeRole: "Employee",
                        });
                        if (check.valid) {
                            managerIDs = [candidate._id];
                        } else {
                            results.failed.push({ identifier: email, reason: `Reporting manager '${reportingManagerEmail}' invalid: ${check.errors.join(" ")}` });
                            continue;
                        }
                    } else {
                        results.failed.push({ identifier: email, reason: `Reporting manager '${reportingManagerEmail}' not found or inactive.` });
                        continue;
                    }
                }

                // Resolve Matrix Managers — semicolon-separated list of emails; tree-wide scope.
                let matrixIDs = [];
                const matrixEmailsRaw = empData.matrixManagerEmails || empData.matrixManagerEmail || "";
                if (matrixEmailsRaw && typeof matrixEmailsRaw === "string") {
                    const emails = matrixEmailsRaw.split(/[;,]/).map(e => e.trim().toLowerCase()).filter(Boolean);
                    if (emails.length) {
                        const candidates = await Employee.find({ email: { $in: emails }, status: "Active" }).select("_id email").lean();
                        const foundEmails = new Set(candidates.map(c => c.email));
                        const missing = emails.filter(e => !foundEmails.has(e));
                        if (missing.length) {
                            results.failed.push({ identifier: email, reason: `Matrix manager(s) not found or inactive: ${missing.join(", ")}` });
                            continue;
                        }
                        const candidateIds = candidates.map(c => c._id.toString());
                        const matrixCheck = await validateMatrixManagers({ managerIds: candidateIds, employeeOrgId: organizationID });
                        if (!matrixCheck.valid) {
                            results.failed.push({ identifier: email, reason: `Matrix manager(s) invalid: ${matrixCheck.errors.join(" ")}` });
                            continue;
                        }
                        matrixIDs = candidates.map(c => c._id);
                    }
                }

                // Resolve Leave Balances
                const leaveBalance = [];
                Object.keys(empData).forEach(key => {
                    if (key.toLowerCase().startsWith('leavebalance_')) {
                        const leaveName = key.substring('leavebalance_'.length).trim();
                        const val = parseFloat(empData[key]);
                        if (!isNaN(val)) {
                            // exact-org > ancestor > system-default precedence (shared resolver)
                            const lt = resolveRefByName(leaveName, orgLeaveTypes, orgScope);
                            if (lt) {
                                leaveBalance.push({ leaveType: lt._id, balance: val });
                            }
                        }
                    }
                });

                const hashedPassword = await bcrypt.hash(effectivePassword, 10)
                const verificationCode = GenerateVerificationToken(6)
                // Migration support: honour an explicit empCode so codes from the client's
                // previous system survive the move; auto-generate when the column is blank.
                // The generator max-scans existing codes, so a later joiner still continues
                // the imported series rather than restarting into a collision — each row
                // commits before the next row's generateEmployeeCode() call runs, so two
                // blank-empCode rows in one file still get distinct codes.
                const empCode = customEmpCode || await generateEmployeeCode(organizationID, { departmentId: dept._id, designationId: desig._id })

                // Shared field map (single source of truth) — same buildEmployeeDoc used by single + import.
                const newEmp = await Employee.create(buildEmployeeDoc(
                    {
                        firstname: firstname.trim(),
                        lastname: lastname?.trim(),
                        email: email.trim().toLowerCase(),
                        contactnumber: contactnumber.toString().trim(),
                        organizationID,
                        joiningDate: (joiningDate && (typeof joiningDate === 'string' ? joiningDate.trim() !== "" : true)) ? new Date(joiningDate) : null,
                        gender: gender?.trim(),
                        maritalStatus: maritalStatus?.trim(),
                        bankAccountNumber: bankAccountNumber?.toString().trim(),
                        bankName: bankName?.trim(),
                        panNumber: panNumber?.toString().trim(),
                        uanNumber: uanNumber?.toString().trim(),
                        epfNumber: epfNumber?.toString().trim(),
                        esiNumber: esiNumber?.toString().trim(),
                        aadharNumber: aadharNumber ? aadharNumber.toString().trim() : "",
                        biometricId: empData.biometricId || empData['Biometric ID'] || null,
                        dateOfBirth: dateOfBirth ? new Date(dateOfBirth) : null,
                        bloodGroup, nationality, fatherName, spouseName,
                        emergencyContactName, emergencyContactPhone, emergencyContactRelation,
                        currentAddress, permanentAddress,
                        passportNumber, passportExpiry: passportExpiry ? new Date(passportExpiry) : null,
                        drivingLicenseNumber, highestQualification, university,
                        yearOfPassing: yearOfPassing || null,
                        previousEmployment, noticePeriodDays, probationPeriodDays,
                        ifscCode, bankBranch,
                        ...normalizeExtendedProfile(empData),
                    },
                    { department: dept._id, designation: desig._id, jobGrade: jobGradeId },
                    {
                        passwordHash: hashedPassword,
                        role: (role && ["Employee", "Manager"].includes(role.trim())) ? role.trim() : "Employee",
                        empCode,
                        reportingManagerIDs: managerIDs,
                        matrixManagerIDs: matrixIDs,
                        leaveBalance,
                        verificationtoken: verificationCode,
                        verificationtokenexpires: Date.now() + 5 * 60 * 1000,
                        createdByType: req.AdminId ? "Admin" : (req.HRid ? "HR" : "Unknown"),
                        createdById: req.AdminId || req.HRid,
                        status: "Active",
                    }
                ))

                // Permission-role assignment is a real referential-integrity write (points at
                // newEmp._id), so if the batch later ends up rolled back, it's cleaned up
                // alongside the employee (see the rollback block below). logAction /
                // assignPoliciesForNewEmployee are pure fire-and-forget side effects with no
                // rollback of their own, so they're queued here and only actually fired once
                // we know the whole batch is being kept (see below).
                if (permissionRoleName && permissionRoleName.toString().trim()) {
                    try {
                        const matchedRole = await Role.findOne({
                            name: { $regex: new RegExp(`^${permissionRoleName.toString().trim()}$`, 'i') },
                            isActive: true
                        }).select('_id permissions').lean();
                        if (matchedRole) {
                            const flattenedPermissions = [...new Set(matchedRole.permissions || [])];
                            await PermissionAssignment.findOneAndUpdate(
                                { user: newEmp._id, userModel: 'Employee' },
                                { $set: { roles: [matchedRole._id], flattenedPermissions, isActive: true, lastUpdatedBy: req.AdminId || req.HRid, lastUpdatedByModel: req.AdminId ? 'Admin' : 'HumanResources' } },
                                { upsert: true, new: true }
                            );
                        }
                        // If role not found, silently skip — don't fail the row
                    } catch (permErr) {
                        // Don't fail the row for permission errors
                    }
                }

                // Efficiently push to organization and entities
                await Organization.updateOne({ _id: organizationID }, { $push: { employees: newEmp._id } });
                await Department.updateOne({ _id: dept._id }, { $addToSet: { employees: newEmp._id } });
                await Designation.updateOne({ _id: desig._id }, { $addToSet: { employees: newEmp._id } });

                postCommitJobs.push({ newEmp, deptId: dept._id, desigId: desig._id })

                results.success.push({
                    name: `${newEmp.firstname} ${newEmp.lastname}`,
                    email: newEmp.email,
                    empCode: newEmp.empCode
                })

            } catch (err) {
                results.failed.push({ identifier: email || firstname, reason: err.message })
            }
    }

    // All-or-none: any failed OR skipped row rolls back everything THIS call created.
    if (results.failed.length > 0 || results.skipped.length > 0) {
        if (postCommitJobs.length > 0) {
            const createdIds = postCommitJobs.map(j => j.newEmp._id)
            await Employee.deleteMany({ _id: { $in: createdIds } })
            await PermissionAssignment.deleteMany({ user: { $in: createdIds }, userModel: 'Employee' })
            await Organization.updateOne({ _id: organizationID }, { $pull: { employees: { $in: createdIds } } })
            for (const { newEmp, deptId, desigId } of postCommitJobs) {
                await Department.updateOne({ _id: deptId }, { $pull: { employees: newEmp._id } })
                await Designation.updateOne({ _id: desigId }, { $pull: { employees: newEmp._id } })
            }
        }
        return res.status(400).json({
            success: false,
            message: `Validation failed for ${results.failed.length + results.skipped.length} of ${employees.length} employee(s) — nothing was created. Fix and re-upload the whole batch.`,
            details: { success: [], failed: results.failed, skipped: results.skipped }
        })
    }

    // Whole batch is clean and kept — fire deferred, non-transactional side effects now that
    // every employee is confirmed durable (won't be rolled back by a later row's failure).
    for (const { newEmp } of postCommitJobs) {
        logAction(req, "BULK_CREATE", "Employee", newEmp._id, "Employee", null, newEmp.toObject(), `Bulk Employee Created by Admin: ${newEmp.firstname} ${newEmp.lastname}`);
        assignPoliciesForNewEmployee(newEmp)
    }

    // Surface any column in the sheet we didn't recognize, so data in a mis-named
    // or unsupported column is never silently dropped.
    const ignoredColumns = findIgnoredImportColumns(employees);
    results.ignoredColumns = ignoredColumns;

    let summary = `Import result: ${results.success.length} Success, 0 Skipped, 0 Failed`;
    if (ignoredColumns.length) summary += `. ${ignoredColumns.length} unrecognized column(s) ignored: ${ignoredColumns.join(", ")}`;

    return res.status(200).json({
        success: true,
        message: summary,
        details: results
    })
}
// Geocode an address
export const HandleForwardGeocode = async (req, res) => {
    const { address } = req.body;
    if (!address) {
        return res.status(400).json({ success: false, message: "Address is required" });
    }

    try {
        const result = await forwardGeocode(address);
        if (result) {
            return res.json({ success: true, data: result });
        } else {
            return res.status(404).json({ success: false, message: "Could not find coordinates for this address" });
        }
    } catch (error) {
        return res.status(500).json({ success: false, message: "Geocoding failed" });
    }
};

// Reverse Geocode coordinates to address string
export const HandleReverseGeocode = async (req, res) => {
    try {
        const { lat, lng } = req.body;

        if (!lat || !lng) {
            return res.status(400).json({ success: false, message: "Latitude and longitude are required" });
        }

        const address = await fetchLocationName(`${lat}, ${lng}`);

        if (address) {
            return res.status(200).json({ success: true, data: { address } });
        } else {
            return res.status(404).json({ success: false, message: "Could not resolve address for these coordinates" });
        }
    } catch (error) {
        return res.status(500).json({ success: false, message: "Reverse geocoding failed", error: error.message });
    }
};
// Transfer Employee between Organizations (In-Place Update approach)
export const HandleTransferEmployee = async (req, res) => {
    try {
        const {
            employeeID, targetOrganizationID, targetDepartmentID, targetDesignationID, targetJobGradeID,
            reason, remarks, effectiveDate,
            salaryAction, pendingLeaveAction, reportingManagerAction, newReportingManagerIDs,
            transferType = "Lateral"
        } = req.body;

        if (!employeeID || !targetOrganizationID) {
            return res.status(400).json({ success: false, message: "Employee ID and Target Organization ID are required" });
        }
        if (!salaryAction || !['clone', 'manual'].includes(salaryAction)) {
            return res.status(400).json({ success: false, message: "salaryAction is required ('clone' or 'manual')" });
        }
        if (!reportingManagerAction || !['keep', 'clear', 'set'].includes(reportingManagerAction)) {
            return res.status(400).json({ success: false, message: "reportingManagerAction is required ('keep', 'clear', or 'set')" });
        }
        if (reportingManagerAction === 'set' && (!newReportingManagerIDs || !newReportingManagerIDs.length)) {
            return res.status(400).json({ success: false, message: "newReportingManagerIDs required when reportingManagerAction is 'set'" });
        }

        // 1. Fetch Source Employee and Target Organization
        const employee = await Employee.findById(employeeID);
        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" });
        }
        if (employee.status !== "Active") {
            return res.status(400).json({ success: false, message: "Only active employees can be transferred" });
        }
        if (employee._transferInProgress) {
            return res.status(409).json({ success: false, message: "A transfer is already in progress for this employee. Please try again in a few moments." });
        }
        // Lock set just before employee.save() so early-return validations never need to clear it

        const targetOrg = await Organization.findById(targetOrganizationID);
        if (!targetOrg) {
            return res.status(404).json({ success: false, message: "Target organization not found" });
        }

        const sourceOrgId = employee.organizationID;
        if (!sourceOrgId) {
            return res.status(400).json({ success: false, message: "Employee has no organization assigned. Cannot transfer." });
        }

        // 2. Authorization — HR-Admin can only transfer within their own org tree ∪ any
        // explicit multi-org grant (resolveScopedOrgIds, the shared scope resolver — see
        // project_employee_list_api_unification). No automatic parent/sibling transfer
        // rights from bare tree proximity: this used to hand-roll its own descendant-only
        // walk plus an unconditional parent+all-siblings grant, which both bypassed any
        // explicit scopeOrganizationIDs grant AND gave every HR under a parent org
        // transfer rights into every sibling company regardless of what was actually
        // granted to them.
        if (req.HRid) {
            const allowedOrgIds = [...(await resolveScopedOrgIds(req))];
            if (!allowedOrgIds.includes(sourceOrgId.toString()) || !allowedOrgIds.includes(targetOrganizationID.toString())) {
                return res.status(403).json({
                    success: false,
                    message: "Access Denied: You can only transfer employees between organizations within your own scope."
                });
            }
        }

        if (sourceOrgId?.toString() === targetOrganizationID.toString()) {
            return res.status(400).json({ success: false, message: "Source and target organizations are the same" });
        }

        // 2b. Same-tree validation — source and target must be in the same org group/hierarchy
        const sourceTreeIds = await fetchEntireTreeIds(sourceOrgId);
        if (!sourceTreeIds.includes(targetOrganizationID.toString())) {
            return res.status(400).json({
                success: false,
                message: "Transfer not allowed: Source and target organizations are not in the same group. Transfers can only happen within the same organization hierarchy."
            });
        }

        // 3. Validate Department/Designation — allow items from ancestor orgs
        const ancestorOrgIds = (targetDepartmentID || targetDesignationID)
            ? await fetchAncestorOrganizationIds(targetOrganizationID)
            : [];
        const allowedTargetOrgIds = [targetOrganizationID.toString(), ...ancestorOrgIds.map(id => id.toString())];

        if (targetDepartmentID) {
            const valDept = await Department.findOne({ _id: targetDepartmentID });
            if (!valDept) return res.status(400).json({ success: false, message: "Selected department not found." });
            if (!allowedTargetOrgIds.includes(valDept.organizationID?.toString())) {
                return res.status(400).json({ success: false, message: "Selected department does not belong to the target organization or its parent organizations." });
            }
        }

        if (targetDesignationID) {
            const valDesig = await Designation.findOne({ _id: targetDesignationID });
            if (!valDesig) return res.status(400).json({ success: false, message: "Selected designation not found." });
            if (!allowedTargetOrgIds.includes(valDesig.organizationID?.toString())) {
                const sysDesig = await Designation.findOne({ _id: targetDesignationID, isSystemDefault: true });
                if (!sysDesig) return res.status(400).json({ success: false, message: "Selected designation does not belong to the target organization or its parent organizations." });
            }
        }

        // Validate reporting managers against cross-org policy resolved for TARGET org + employee role
        let transferMgrCheck = { valid: true, errors: [], crossOrgAssignments: [] }
        if (reportingManagerAction === 'set') {
            transferMgrCheck = await validateReportingManagers({
                managerIds: newReportingManagerIDs,
                employeeOrgId: targetOrganizationID,
                employeeRole: employee.role,
                selfEmployeeId: employee._id,
            });
            if (!transferMgrCheck.valid) {
                return res.status(400).json({ success: false, message: transferMgrCheck.errors.join(" ") });
            }
        } else if (reportingManagerAction === 'keep' && employee.reportingManagerIDs?.length) {
            // Stale-manager cleanup: if moving to a new org makes existing managers invalid,
            // reject the "keep" action and force the caller to clear or reassign.
            const keepCheck = await validateReportingManagers({
                managerIds: employee.reportingManagerIDs.map(String),
                employeeOrgId: targetOrganizationID,
                employeeRole: employee.role,
                selfEmployeeId: employee._id,
            });
            if (!keepCheck.valid) {
                return res.status(400).json({
                    success: false,
                    message: `Cannot keep existing reporting manager(s) after transfer: ${keepCheck.errors.join(" ")} Use 'clear' or 'set' action instead.`
                });
            }
        }

        // ── Snapshot old values for TransferHistory ──
        const oldOrg = employee.organizationID;
        const oldDept = employee.department;
        const oldDesig = employee.designation;
        const oldJobGrade = employee.jobGrade;
        const oldEmpCode = employee.empCode;
        const oldEmployeeSnapshot = employee.toObject();
        const transferNow = new Date();
        const effectiveDateParsed = effectiveDate ? new Date(effectiveDate) : transferNow;
        if (effectiveDate) {
            const _effToday = new Date(); _effToday.setHours(0, 0, 0, 0);
            const _effDay = new Date(effectiveDateParsed); _effDay.setHours(0, 0, 0, 0);
            if (_effDay < _effToday) {
                return res.status(400).json({ success: false, message: "Effective date cannot be in the past. Please select today or a future date." });
            }
        }

        // Validate target JobGrade if supplied
        if (targetJobGradeID) {
            const grade = await JobGrade.findById(targetJobGradeID).lean();
            if (!grade) return res.status(400).json({ success: false, message: "Selected job grade not found." });
            const allowedJGOrgs = [...allowedTargetOrgIds]
            if (!grade.isSystemDefault && !allowedJGOrgs.includes(grade.organizationID?.toString())) {
                return res.status(400).json({ success: false, message: "Selected job grade does not belong to the target organization or its parent organizations." });
            }
        }

        // 4. Auto-generate new empCode per target org config
        const newEmpCode = await generateEmployeeCode(targetOrganizationID, {
            departmentId: targetDepartmentID || employee.department,
            designationId: targetDesignationID || employee.designation
        });

        // 5. Update employee IN-PLACE
        employee.organizationID = targetOrganizationID;
        employee.empCode = newEmpCode;
        if (targetDepartmentID) employee.department = targetDepartmentID;
        if (targetDesignationID) employee.designation = targetDesignationID;
        if (typeof targetJobGradeID !== "undefined") employee.jobGrade = targetJobGradeID || null;

        // Reporting manager handling
        // Parent-HR sign-off gate for 'set' action: cross-org managers that need approval
        // are excluded from the immediate write and queued as CrossOrgApproval records.
        let transferPendingCrossOrgApprovals = []
        if (reportingManagerAction === 'clear') {
            employee.reportingManagerIDs = [];
        } else if (reportingManagerAction === 'set') {
            let immediateTransferManagerIDs = [...newReportingManagerIDs]
            if (transferMgrCheck.crossOrgAssignments.length > 0) {
                const transferGateOn = await requiresCrossOrgApproval(targetOrganizationID)
                if (transferGateOn) {
                    const crossOrgIds = transferMgrCheck.crossOrgAssignments.map(a => a.managerId)
                    immediateTransferManagerIDs = newReportingManagerIDs.filter(id => !crossOrgIds.includes(id.toString()))
                    transferPendingCrossOrgApprovals = transferMgrCheck.crossOrgAssignments
                }
            }
            employee.reportingManagerIDs = immediateTransferManagerIDs;
        }
        // 'keep' → no change (keepCheck already guaranteed validity above)

        await Employee.findByIdAndUpdate(employeeID, { $set: { _transferInProgress: true } });
        await employee.save();

        // Re-resolve leave plan in the new organization context. Designation/grade may
        // have changed too, so old plan may no longer apply. Silent no-op if target org
        // has no plans configured.
        try {
            const empForResolve = await Employee.findById(employee._id)
                .populate("designation", "name")
                .populate("jobGrade", "name")
                .populate("department", "name")
            const resolvedPlan = await resolveLeavePlanForEmployee(empForResolve, targetOrganizationID)
            const newPlanID = resolvedPlan?._id?.toString() || null
            const oldPlanID = employee.leavePlanID?.toString() || null
            if (newPlanID !== oldPlanID) {
                employee.leavePlanID = resolvedPlan?._id || null
                await employee.save()
            }
        } catch (planErr) {
            console.error("[LeavePlan] re-resolution failed on transfer for employee", employee._id, planErr.message)
        }

        // Subordinate stale-manager cleanup: if the transferred employee is themselves
        // a reporting manager for others, those subordinates' policy scope may no longer
        // include this employee's new org. Silently unlink them; HR sees it in audit.
        const subordinates = await Employee.find({ reportingManagerIDs: employee._id, status: "Active" })
            .select("_id firstname lastname empCode organizationID role reportingManagerIDs")
            .lean();
        const orphanedSubs = [];
        // Independent per-subordinate checks — run with bounded concurrency rather than
        // one-at-a-time (this loop was a big contributor to slow Transfer POSTs for
        // employees with many subordinates, before hierarchy walks in
        // validateReportingManagers were cached — see utils/hierarchy.js).
        const TRANSFER_SUBORDINATE_CONCURRENCY = 8;
        for (let i = 0; i < subordinates.length; i += TRANSFER_SUBORDINATE_CONCURRENCY) {
            const batch = subordinates.slice(i, i + TRANSFER_SUBORDINATE_CONCURRENCY);
            await Promise.all(batch.map(async (sub) => {
                const subCheck = await validateReportingManagers({
                    managerIds: sub.reportingManagerIDs.map(String),
                    employeeOrgId: sub.organizationID,
                    employeeRole: sub.role,
                    selfEmployeeId: sub._id,
                });
                if (!subCheck.valid) {
                    const keptIds = (sub.reportingManagerIDs || []).filter(id => id.toString() !== employee._id.toString());
                    await Employee.findByIdAndUpdate(sub._id, { $set: { reportingManagerIDs: keptIds } });
                    orphanedSubs.push(`${sub.firstname} ${sub.lastname || ""} (${sub.empCode})`);
                    logAction(req, "CROSS_ORG_MANAGER_ORPHAN", "Employee", sub._id, "Employee",
                        { reportingManagerIDs: sub.reportingManagerIDs.map(String) },
                        { reportingManagerIDs: keptIds.map(String), unlinkedManager: employee._id.toString() },
                        `Reporting manager ${employee.firstname} ${employee.lastname} unlinked from subordinate after transfer made them out-of-scope`);
                }
            }));
        }

        // Create CrossOrgApproval records for gated cross-org managers on transfer
        if (transferPendingCrossOrgApprovals.length > 0) {
            const _transferRequesterUser = req.AdminId
                ? await Admin.findById(req.AdminId).select('firstname lastname').lean()
                : (req.HRid ? await HumanResources.findById(req.HRid).select('firstname lastname').lean() : null);
            const _transferRequesterName = _transferRequesterUser
                ? `${_transferRequesterUser.firstname || ''} ${_transferRequesterUser.lastname || ''}`.trim() || req.Role
                : req.Role || "";
            const priorTransferIds = (oldEmployeeSnapshot.reportingManagerIDs || []).map(String)
            for (const a of transferPendingCrossOrgApprovals) {
                await CrossOrgApproval.create({
                    employee: employee._id,
                    employeeOrgID: targetOrganizationID,
                    manager: a.managerId,
                    managerOrgID: a.managerOrgId,
                    mode: "primary",
                    action: "add",
                    status: "Pending",
                    requestedBy: req.AdminId || req.HRid || req.EMid,
                    requestedByType: req.AdminId ? "Admin" : (req.HRid ? "HumanResources" : "Employee"),
                    requestedByName: _transferRequesterName,
                    reason: reason || "",
                    priorManagerIDs: priorTransferIds,
                })
                logAction(req, "CROSS_ORG_MANAGER_ASSIGN", "Employee", employee._id, "Employee", null,
                    { managerId: a.managerId, managerName: a.managerName, managerOrgId: a.managerOrgId, employeeOrgId: targetOrganizationID.toString(), role: employee.role, via: "transfer", pendingApproval: true },
                    `Cross-org reporting manager queued for approval on transfer: ${a.managerName}`);
                NotificationService.emit({
                    type: 'crossOrgManagerAssigned',
                    isCrossOrg: true,
                    crossOrgSourceOrgID: targetOrganizationID,
                    recipients: [
                        { user: a.managerId, userModel: 'Employee' },
                        { user: employee._id, userModel: 'Employee' }
                    ],
                    data: {
                        employeeName: `${employee.firstname || ''} ${employee.lastname || ''}`.trim(),
                        managerName: a.managerName,
                        orgName: targetOrg.name || ""
                    }
                }).catch(() => {});
            }
        }

        // Audit: cross-org assignments directly applied on this transfer (no gate)
        for (const a of transferMgrCheck.crossOrgAssignments || []) {
            if (transferPendingCrossOrgApprovals.some(p => p.managerId === a.managerId)) continue
            logAction(req, "CROSS_ORG_MANAGER_ASSIGN", "Employee", employee._id, "Employee", null,
                { managerId: a.managerId, managerName: a.managerName, managerOrgId: a.managerOrgId, employeeOrgId: targetOrganizationID.toString(), role: employee.role, via: "transfer" },
                `Cross-org reporting manager assigned on transfer: ${a.managerName}`);
            NotificationService.emit({
                type: 'crossOrgManagerAssigned',
                isCrossOrg: true,
                crossOrgSourceOrgID: targetOrganizationID,
                recipients: [
                    { user: a.managerId, userModel: 'Employee' },
                    { user: employee._id, userModel: 'Employee' }
                ],
                data: {
                    employeeName: `${employee.firstname || ''} ${employee.lastname || ''}`.trim(),
                    managerName: a.managerName,
                    orgName: targetOrg.name || ""
                }
            }).catch(() => {});
        }

        // 6. Resolve who performed the transfer (name + designation)
        let transferredByName = "";
        let transferredByDesignation = "";
        let transferredByType = "Admin";
        let transferredById = req.AdminId;

        if (req.AdminId) {
            const admin = await Admin.findById(req.AdminId).lean();
            if (admin) transferredByName = `${admin.firstname || ""} ${admin.lastname || ""}`.trim();
            transferredByDesignation = "System Administrator";
            transferredByType = "Admin";
            transferredById = req.AdminId;
        } else if (req.HRid) {
            const hr = await HumanResources.findById(req.HRid).lean();
            if (hr) {
                transferredByName = `${hr.firstname || ""} ${hr.lastname || ""}`.trim();
                // Try to get HR's designation from their employee record if linked
                if (hr.employeeID) {
                    const hrEmp = await Employee.findById(hr.employeeID).populate('designation').lean();
                    if (hrEmp?.designation?.name) transferredByDesignation = hrEmp.designation.name;
                }
                if (!transferredByDesignation) transferredByDesignation = req.Role || "HR";
            }
            transferredByType = "HumanResources";
            transferredById = req.HRid;
        }

        // 7. Create TransferHistory record
        const { TransferHistory } = await import("../models/TransferHistory.model.js");

        // Build denormalized path snapshots for audit-trail stability (survive rename/delete)
        const toDeptId = targetDepartmentID || employee.department || null;
        const toDesigId = targetDesignationID || employee.designation || null;
        const toJobGradeId = (typeof targetJobGradeID !== "undefined") ? (targetJobGradeID || null) : (employee.jobGrade || null);

        const [fromDepartmentPath, toDepartmentPath, fromDesignationPath, toDesignationPath] = await Promise.all([
            buildDepartmentPath(oldDept),
            buildDepartmentPath(toDeptId),
            buildDesignationPath(oldDesig),
            buildDesignationPath(toDesigId)
        ]);
        const [fromGrade, toGrade] = await Promise.all([
            oldJobGrade ? JobGrade.findById(oldJobGrade).select("name").lean() : null,
            toJobGradeId ? JobGrade.findById(toJobGradeId).select("name").lean() : null
        ]);

        // Compute cross-org audit fields: which of the final reporting managers (if any)
        // sit outside the target org's default scope (self + ancestors).
        const targetAncestors = await fetchAncestorOrganizationIds(targetOrganizationID);
        const targetDefaultScope = new Set([targetOrganizationID.toString(), ...targetAncestors.map(String)]);
        const finalManagerIds = (employee.reportingManagerIDs || []).map(id => id.toString());
        const crossOrgManagerIDs = [];
        if (finalManagerIds.length) {
            const mgrs = await Employee.find({ _id: { $in: finalManagerIds } }).select("organizationID").lean();
            for (const m of mgrs) {
                if (!targetDefaultScope.has(m.organizationID?.toString())) crossOrgManagerIDs.push(m._id);
            }
        }

        // Capture previous CTC snapshot for audit before recording the transfer
        const latestSalaryForSnapshot = await Salary.findOne({ employee: employee._id, organizationID: oldOrg }).sort({ createdAt: -1 }).lean();
        const previousSalarySnapshot = latestSalaryForSnapshot?.totalSalary || 0;

        const transferRecord = await TransferHistory.create({
            employee: employee._id,
            fromOrganizationID: oldOrg,
            toOrganizationID: targetOrganizationID,
            fromDepartment: oldDept || null,
            toDepartment: toDeptId,
            fromDesignation: oldDesig || null,
            toDesignation: toDesigId,
            fromJobGrade: oldJobGrade || null,
            toJobGrade: toJobGradeId,
            fromDepartmentPath,
            toDepartmentPath,
            fromDesignationPath,
            toDesignationPath,
            fromJobGradeName: fromGrade?.name || "",
            toJobGradeName: toGrade?.name || "",
            fromEmpCode: oldEmpCode,
            toEmpCode: newEmpCode,
            transferDate: transferNow,
            effectiveDate: effectiveDateParsed,
            transferredBy: transferredById,
            transferredByType,
            transferredByName,
            transferredByDesignation,
            salaryAction: salaryAction,
            pendingLeaveAction: pendingLeaveAction || "none",
            reportingManagerAction,
            crossOrgManagerKept: crossOrgManagerIDs.length > 0,
            crossOrgManagerIDs,
            reason: reason || "",
            remarks: remarks || "",
            transferType: transferType || "Lateral",
            previousSalarySnapshot
        });

        // 8. Update Organization employee arrays
        await Promise.all([
            Organization.updateOne({ _id: sourceOrgId }, { $pull: { employees: employee._id } }),
            Organization.updateOne({ _id: targetOrganizationID }, { $addToSet: { employees: employee._id } })
        ]);

        // 9. Update Department employee arrays (if changed)
        const deptChanged = targetDepartmentID && oldDept?.toString() !== targetDepartmentID.toString();
        if (deptChanged) {
            const deptOps = [];
            if (oldDept) deptOps.push(Department.updateOne({ _id: oldDept }, { $pull: { employees: employee._id } }));
            deptOps.push(Department.updateOne({ _id: targetDepartmentID }, { $addToSet: { employees: employee._id } }));
            await Promise.all(deptOps);
        }

        // 10. Update Designation employee arrays (if changed)
        const desigChanged = targetDesignationID && oldDesig?.toString() !== targetDesignationID.toString();
        if (desigChanged) {
            const desigOps = [];
            if (oldDesig) desigOps.push(Designation.updateOne({ _id: oldDesig }, { $pull: { employees: employee._id } }));
            desigOps.push(Designation.updateOne({ _id: targetDesignationID }, { $addToSet: { employees: employee._id } }));
            await Promise.all(desigOps);
        }

        // 11. Clone Salary master (if user chose "clone"); CTC snapshot already captured above
        let salaryCloned = false;
        if (salaryAction === 'clone' && latestSalaryForSnapshot) {
            const { _id, createdAt, updatedAt, ...salaryData } = latestSalaryForSnapshot;
            await Salary.create({ ...salaryData, organizationID: targetOrganizationID });
            salaryCloned = true;
        }

        // 12. End current EmployeeShift assignment
        await EmployeeShift.updateMany(
            { employeeID: employee._id, isActive: true },
            { $set: { effectiveTo: effectiveDateParsed, isActive: false } }
        );

        // 13. Update future ShiftSchedules
        await ShiftSchedule.updateMany(
            { employeeID: employee._id, date: { $gte: effectiveDateParsed } },
            { $set: { organizationID: targetOrganizationID } }
        );

        // 14. Handle pending records — update organizationID to new org
        const today = new Date(); today.setHours(0, 0, 0, 0);

        // Determine current financial year for tax declarations
        const fyMonth = today.getMonth(); // 0-indexed
        const fyYear = fyMonth >= 3 ? today.getFullYear() : today.getFullYear() - 1;
        const currentFY = `${fyYear}-${fyYear + 1}`;

        // Dynamic imports for models not already imported at top
        const [
            { Loan }, { Reimbursement }, { CompOffRequest },
            { RegularizationRequest }, { WFHODRequest },
            { TaxDeclaration }, { Arrear }, { Probation }, { Appraisal }
        ] = await Promise.all([
            import("../models/Loan.model.js"),
            import("../models/Reimbursement.model.js"),
            import("../models/CompOffRequest.model.js"),
            import("../models/RegularizationRequest.model.js"),
            import("../models/WFHODRequest.model.js"),
            import("../models/TaxDeclaration.model.js"),
            import("../models/Arrear.model.js"),
            import("../models/Probation.model.js"),
            import("../models/Appraisal.model.js")
        ]);

        const pendingOrgUpdate = { $set: { organizationID: targetOrganizationID } };

        await Promise.all([
            // Active loans → new org (so salary calc picks up EMI)
            Loan.updateMany(
                { employee: employee._id, status: { $in: ['Approved', 'Disbursed'] } },
                pendingOrgUpdate
            ),
            // Current/future incentives → new org
            Incentive.updateMany(
                { employee: employee._id, $or: [
                    { year: { $gt: today.getFullYear() } },
                    { year: today.getFullYear(), month: { $gte: today.getMonth() + 1 } }
                ]},
                pendingOrgUpdate
            ),
            // Pending reimbursements → new org
            Reimbursement.updateMany(
                { employee: employee._id, status: 'Pending' },
                pendingOrgUpdate
            ),
            // Pending comp-off requests → new org
            CompOffRequest.updateMany(
                { employee: employee._id, status: 'Pending' },
                pendingOrgUpdate
            ),
            // Pending regularization requests → new org
            RegularizationRequest.updateMany(
                { employeeID: employee._id, status: 'Pending' },
                pendingOrgUpdate
            ),
            // Pending/future WFH/OD requests → new org
            WFHODRequest.updateMany(
                { employee: employee._id, status: 'Pending', date: { $gte: today } },
                pendingOrgUpdate
            ),
            // Current FY tax declaration → new org
            TaxDeclaration.updateMany(
                { employee: employee._id, financialYear: currentFY },
                pendingOrgUpdate
            ),
            // Pending arrears → new org
            Arrear.updateMany(
                { employee: employee._id, status: 'Pending' },
                pendingOrgUpdate
            ),
            // Active probation → new org
            Probation.updateMany(
                { employee: employee._id, status: { $in: ['On-Probation', 'Extended'] } },
                pendingOrgUpdate
            ),
            // In-progress appraisals → new org
            Appraisal.updateMany(
                { employeeID: employee._id, status: { $nin: ['Completed', 'Cancelled'] } },
                pendingOrgUpdate
            )
        ]);

        // 15. Handle pending leave requests based on user choice
        if (pendingLeaveAction === 'move') {
            await Leave.updateMany(
                { employee: employee._id, status: 'Pending' },
                pendingOrgUpdate
            );
        } else if (pendingLeaveAction === 'reject') {
            await Leave.updateMany(
                { employee: employee._id, status: 'Pending' },
                { $set: { status: 'Rejected', remark: 'Auto-rejected due to employee transfer' } }
            );
            NotificationService.emit({
                type: 'leaveRejected',
                orgID: sourceOrgId,
                recipients: [{ user: employee._id, userModel: 'Employee' }],
                data: {
                    employeeName: `${employee.firstname || ''} ${employee.lastname || ''}`.trim(),
                    reason: 'Your pending leave request(s) were automatically rejected due to your transfer to a new organization.'
                }
            }).catch(() => {});
        }
        // 'keep' or 'none' → leave as-is in old org

        // 16. Audit log
        logAction(req, "TRANSFER", "Employee", employee._id, "Employee",
            oldEmployeeSnapshot, employee.toObject(),
            `Employee ${employee.firstname} ${employee.lastname || ""} transferred from ${sourceOrgId} to ${targetOrganizationID} (in-place). EmpCode: ${oldEmpCode} → ${newEmpCode}`
        );

        // 17. Populate and return
        const populatedEmployee = await Employee.findById(employee._id)
            .populate('organizationID', 'name')
            .populate('department', 'name')
            .populate('designation', 'name')
            .lean();

        const warnings = [];
        if (salaryAction === 'clone' && !salaryCloned) warnings.push("No salary record found to clone. Please set up salary manually for the employee.");
        if (orphanedSubs.length > 0) warnings.push(`${orphanedSubs.length} subordinate(s) had their reporting manager link removed: ${orphanedSubs.join(", ")}`);

        // ── Notify employee: you have been transferred (non-blocking) ──
        try {
            const targetOrgName = populatedEmployee?.organizationID?.name || "new organization";
            await NotificationService.emit({
                type: "transferCompleted", orgID: targetOrganizationID,
                title: "You have been transferred",
                body: `You have been transferred to ${targetOrgName}. Your new employee code is ${newEmpCode}.`,
                recipients: [{ user: employee._id }],
                link: "/my-organization", relatedModel: "Employee", relatedId: employee._id,
            });
        } catch (_) { /* non-fatal */ }

        if (transferPendingCrossOrgApprovals.length > 0) {
            warnings.push(`${transferPendingCrossOrgApprovals.length} cross-org reporting manager assignment(s) are pending parent-HR approval before they take effect.`)
        }

        await Employee.findByIdAndUpdate(employeeID, { $unset: { _transferInProgress: 1 } }).catch(() => {});

        // ── Auto-issue the transfer letter (non-fatal) ──
        // Placed AFTER the _transferInProgress lock is released: rendering a letter is the
        // slowest thing in this handler, and holding a pseudo-lock across it would block a
        // legitimate follow-up edit for no benefit.
        //
        // The org used is the TARGET org, deliberately. The letter belongs to the
        // employee's employer, and by this point that is where they work — so the
        // letterhead, the numbering series and the letter's ownership are all the
        // receiving company's, which is the whole hierarchy invariant this engine keeps.
        try {
            const { runTrigger } = await import("../services/LetterTrigger.service.js");
            await runTrigger({
                event: "employee.transferred",
                employeeID: employee._id,
                organizationID: targetOrganizationID,
                sourceID: transferRecord?._id,
                promptValues: {
                    effective_date: effectiveDateParsed,
                    transfer_to_location: targetOrg?.name || "",
                },
                actorId: transferredById,
                actorType: transferredByType === "Admin" ? "Admin" : "HR",
                role: req.Role,
            });
        } catch (_) { /* non-fatal — a letter must never fail the transfer */ }

        return res.status(200).json({
            success: true,
            message: "Employee transferred successfully.",
            data: populatedEmployee,
            transferHistory: transferRecord,
            ...(warnings.length > 0 && { warnings })
        });

    } catch (error) {
        if (req.body?.employeeID) {
            await Employee.findByIdAndUpdate(req.body.employeeID, { $unset: { _transferInProgress: 1 } }).catch(() => {});
        }
        if (error.code === 11000) {
            return res.status(400).json({
                success: false,
                message: "Conflict: Employee code or unique field already exists in target organization.",
                error: error.message
            });
        }
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};
export const HandleReverseTransfer = async (req, res) => {
    try {
        const { transferHistoryId, reversalReason } = req.body;
        if (!transferHistoryId) return res.status(400).json({ success: false, message: "Transfer history record ID is required." });

        const { TransferHistory } = await import("../models/TransferHistory.model.js");
        const record = await TransferHistory.findById(transferHistoryId).lean();
        if (!record) return res.status(404).json({ success: false, message: "Transfer record not found." });
        if (record.status === "Reversed") return res.status(400).json({ success: false, message: "This transfer has already been reversed." });

        const employee = await Employee.findById(record.employee);
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found." });

        // Both the org being reversed FROM (current) and TO (restored) must be in
        // caller's scope — mirrors HandleTransferEmployee's both-sides check.
        if (!(await guardOrgScope(req, res, record.toOrganizationID))) return
        if (!(await guardOrgScope(req, res, record.fromOrganizationID))) return

        employee.organizationID = record.fromOrganizationID;
        employee.empCode = record.fromEmpCode || employee.empCode;
        if (record.fromDepartment) employee.department = record.fromDepartment;
        if (record.fromDesignation) employee.designation = record.fromDesignation;
        if (record.fromJobGrade) employee.jobGrade = record.fromJobGrade;
        await employee.save();

        await Promise.all([
            Organization.updateOne({ _id: record.toOrganizationID }, { $pull: { employees: employee._id } }),
            Organization.updateOne({ _id: record.fromOrganizationID }, { $addToSet: { employees: employee._id } })
        ]);

        // Restore dept/desig arrays
        const revDeptOps = [];
        if (record.toDepartment) revDeptOps.push(Department.updateOne({ _id: record.toDepartment }, { $pull: { employees: employee._id } }));
        if (record.fromDepartment) revDeptOps.push(Department.updateOne({ _id: record.fromDepartment }, { $addToSet: { employees: employee._id } }));
        const revDesigOps = [];
        if (record.toDesignation) revDesigOps.push(Designation.updateOne({ _id: record.toDesignation }, { $pull: { employees: employee._id } }));
        if (record.fromDesignation) revDesigOps.push(Designation.updateOne({ _id: record.fromDesignation }, { $addToSet: { employees: employee._id } }));
        await Promise.all([...revDeptOps, ...revDesigOps]);

        const reversedById = req.AdminId || req.HRid;
        const reversedByType = req.AdminId ? "Admin" : "HumanResources";
        await TransferHistory.findByIdAndUpdate(transferHistoryId, {
            $set: { status: "Reversed", reversedBy: reversedById, reversedByType, reversedAt: new Date(), reversalReason: reversalReason || "" }
        });

        logAction(req, "REVERSE_TRANSFER", "Employee", employee._id, "TransferHistory",
            { organizationID: record.toOrganizationID.toString() },
            { organizationID: record.fromOrganizationID.toString(), reversalReason: reversalReason || "" },
            `Transfer reversed: ${employee.firstname} ${employee.lastname} restored to ${record.fromOrganizationID}`);

        res.status(200).json({ success: true, message: `Transfer reversed. ${employee.firstname} has been restored to their previous organization.` });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Get Transfer History for an employee or organization
export const HandleGetTransferHistory = async (req, res) => {
    try {
        const { employeeID, organizationID, page = 1, limit = 20 } = req.query;

        const { TransferHistory } = await import("../models/TransferHistory.model.js");

        const query = {};

        if (employeeID) {
            query.employee = employeeID;
        }

        if (organizationID) {
            query.$or = [
                { fromOrganizationID: organizationID },
                { toOrganizationID: organizationID }
            ];
        }

        // Authorization: HR can only see transfers within their hierarchy
        // If no employeeID/organizationID provided, auto-scope to requester's org hierarchy
        if (req.HRid && !req.AdminId) {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds. No parent/
            // sibling addition — visibility comes from Role/Permission/explicit Scope
            // only, never bare tree proximity (project_employee_list_api_unification).
            const visibleOrgIds = [...(await resolveScopedOrgIds(req))];

            const orgObjectIds = visibleOrgIds.map(id => new mongoose.Types.ObjectId(id));
            // Only show transfers where at least one side is in their visible orgs
            query.$and = [
                ...(query.$and || []),
                { $or: [
                    { fromOrganizationID: { $in: orgObjectIds } },
                    { toOrganizationID: { $in: orgObjectIds } }
                ]}
            ];
        }

        const skip = (parseInt(page) - 1) * parseInt(limit);
        const [data, total] = await Promise.all([
            TransferHistory.find(query)
                .populate('employee', 'firstname lastname empCode')
                .populate('fromOrganizationID', 'name')
                .populate('toOrganizationID', 'name')
                .populate('fromDepartment', 'name')
                .populate('toDepartment', 'name')
                .populate('fromDesignation', 'name')
                .populate('toDesignation', 'name')
                .sort({ transferDate: -1 })
                .skip(skip)
                .limit(parseInt(limit))
                .lean(),
            TransferHistory.countDocuments(query)
        ]);

        return res.status(200).json({
            success: true,
            data,
            pagination: { page: parseInt(page), limit: parseInt(limit), total }
        });

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Get pending transfer info for an employee (counts of pending items for transfer dialog)
export const HandleGetTransferPreview = async (req, res) => {
    try {
        const { employeeID } = req.query;
        if (!employeeID) return res.status(400).json({ success: false, message: "employeeID is required" });

        const employee = await Employee.findById(employeeID)
            .populate("department", "name parentDepartment")
            .populate("designation", "name parentDesignation")
            .populate("jobGrade", "name level code")
            .lean();
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });

        const [
            { Loan }, { Reimbursement }, { CompOffRequest },
            { RegularizationRequest }, { WFHODRequest },
            { Probation }, { Appraisal }
        ] = await Promise.all([
            import("../models/Loan.model.js"),
            import("../models/Reimbursement.model.js"),
            import("../models/CompOffRequest.model.js"),
            import("../models/RegularizationRequest.model.js"),
            import("../models/WFHODRequest.model.js"),
            import("../models/Probation.model.js"),
            import("../models/Appraisal.model.js")
        ]);

        const empId = employee._id;
        const [
            pendingLeaves, activeLoans, pendingReimbursements,
            pendingCompOffs, pendingRegularizations,
            activeProbation, activeAppraisals, latestSalary, activeShift
        ] = await Promise.all([
            Leave.countDocuments({ employee: empId, status: 'Pending' }),
            Loan.countDocuments({ employee: empId, status: { $in: ['Approved', 'Disbursed'] } }),
            Reimbursement.countDocuments({ employee: empId, status: 'Pending' }),
            CompOffRequest.countDocuments({ employee: empId, status: 'Pending' }),
            RegularizationRequest.countDocuments({ employeeID: empId, status: 'Pending' }),
            Probation.countDocuments({ employee: empId, status: { $in: ['On-Probation', 'Extended'] } }),
            Appraisal.countDocuments({ employeeID: empId, status: { $nin: ['Completed', 'Cancelled'] } }),
            Salary.findOne({ employee: empId, organizationID: employee.organizationID }).sort({ createdAt: -1 }).select('netpay totalSalary salarySets').lean(),
            EmployeeShift.findOne({ employeeID: empId, isActive: true }).populate('shiftID', 'name shiftCode').lean()
        ]);

        return res.status(200).json({
            success: true,
            data: {
                employee: {
                    _id: employee._id,
                    firstname: employee.firstname,
                    lastname: employee.lastname,
                    empCode: employee.empCode,
                    organizationID: employee.organizationID,
                    department: employee.department,
                    designation: employee.designation,
                    jobGrade: employee.jobGrade,
                    reportingManagerIDs: employee.reportingManagerIDs
                },
                pendingItems: {
                    pendingLeaves,
                    activeLoans,
                    pendingReimbursements,
                    pendingCompOffs,
                    pendingRegularizations,
                    activeProbation,
                    activeAppraisals
                },
                salary: latestSalary,
                activeShift
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Get transferable organizations for an employee (same group/tree only)
export const HandleGetTransferableOrgs = async (req, res) => {
    try {
        const { employeeID } = req.query;
        if (!employeeID) return res.status(400).json({ success: false, message: "employeeID is required" });

        const employee = await Employee.findById(employeeID).select("organizationID").lean();
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found" });

        const currentOrgId = employee.organizationID?.toString();

        // Get all orgs in the same tree
        const treeIds = await fetchEntireTreeIds(currentOrgId);

        // Fetch org details for all tree members (exclude employee's current org)
        const orgs = await Organization.find({
            _id: { $in: treeIds.filter(id => id !== currentOrgId) }
        }).select("name parentOrganization OrganizationURL").lean();

        // Also get the root org name for display
        // Walk up to root
        let rootId = currentOrgId;
        let visited = new Set([rootId]);
        while (true) {
            const org = await Organization.findById(rootId).select("parentOrganization").lean();
            if (!org?.parentOrganization) break;
            const pStr = org.parentOrganization.toString();
            if (visited.has(pStr)) break;
            visited.add(pStr);
            rootId = pStr;
        }
        const rootOrg = await Organization.findById(rootId).select("name").lean();

        // JobGrades visible to the org tree (system defaults + any tree-level org grades)
        const jobGrades = await JobGrade.find({
            $or: [
                { isSystemDefault: true },
                { organizationID: { $in: treeIds } }
            ]
        }).select("name level code organizationID isSystemDefault").sort({ level: 1, name: 1 }).lean();

        return res.status(200).json({
            success: true,
            data: orgs,
            group: { _id: rootId, name: rootOrg?.name || "Unknown Group" },
            currentOrgId,
            jobGrades
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Get Eligible Managers for an Organization
// Scope resolution:
//   - targetRole=HR → ALWAYS entire tree (Central HR model: HR reports to group-level HR chain)
//   - else → entire tree iff resolved allowCrossOrgManagers policy is true
//            (own value wins; if null, walks up ancestors; defaults to false at root)
// Each returned manager is tagged with `isCrossOrg` relative to the current org's default
// (self + ancestors) scope, so UI can show a warning on assignment.
export const HandleGetEligibleManagers = async (req, res) => {
    try {
        const { organizationID, targetRole, search = "", page = 1, limit = 50 } = req.query;

        if (!organizationID) {
            return res.status(400).json({ success: false, message: "Organization ID is required" });
        }

        const isHRTarget = targetRole === "HR";
        const crossOrgEnabled = isHRTarget
            ? true
            : await resolveInheritedOrgFlag(organizationID, "allowCrossOrgManagers", false);

        const ancestorIds = await fetchAncestorOrganizationIds(organizationID);
        const defaultScopeIds = new Set([organizationID.toString(), ...ancestorIds.map(String)]);

        const queryOrgIdsStrings = crossOrgEnabled
            ? await fetchEntireTreeIds(organizationID)
            : [...defaultScopeIds];

        const queryOrgIds = queryOrgIdsStrings.map(id => new mongoose.Types.ObjectId(id));
        const candidateRoles = isHRTarget ? ["HR", "Admin"] : ["Manager", "HR", "Admin"];

        const baseQuery = {
            organizationID: { $in: queryOrgIds },
            role: { $in: candidateRoles },
            status: "Active"
        };

        if (search && typeof search === "string" && search.trim()) {
            const regex = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
            baseQuery.$or = [
                { firstname: regex },
                { lastname: regex },
                { empCode: regex },
                { email: regex }
            ];
        }

        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.min(500, Math.max(1, parseInt(limit, 10) || 50));
        const skip = (pageNum - 1) * limitNum;

        const [total, managers] = await Promise.all([
            Employee.countDocuments(baseQuery),
            Employee.find(baseQuery)
                .select("firstname lastname email empCode organizationID designation role")
                .populate("organizationID", "name")
                .populate("designation", "name")
                .sort({ firstname: 1 })
                .skip(skip)
                .limit(limitNum)
                .lean()
        ]);

        const data = managers.map(m => ({
            ...m,
            isCrossOrg: !defaultScopeIds.has((m.organizationID?._id || m.organizationID)?.toString())
        }));

        return res.status(200).json({
            success: true,
            data,
            pagination: { total, page: pageNum, limit: limitNum, pages: Math.ceil(total / limitNum) },
            allowCrossOrgManagers: crossOrgEnabled,
            scopeReason: isHRTarget ? "hr-central" : (crossOrgEnabled ? "policy-enabled" : "default")
        });

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Reporting-graph snapshot for the whole tree (HR/Admin). Returns employees with
// their manager links (primary + matrix) and each party's org, so the UI can render
// cross-org reporting as dotted/colored edges.
export const HandleGetReportingGraph = async (req, res) => {
    try {
        let scopeOrgIds = null;
        if (!req.AdminId && req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            scopeOrgIds = [...(await resolveScopedOrgIds(req))];
        }
        const orgMatch = scopeOrgIds ? { organizationID: { $in: scopeOrgIds.map(id => new mongoose.Types.ObjectId(id)) } } : {};

        const employees = await Employee.find({ ...orgMatch, status: "Active" })
            .select("firstname lastname empCode role organizationID reportingManagerIDs matrixManagerIDs")
            .populate("organizationID", "name")
            .lean();

        const nodes = employees.map(e => ({
            id: e._id.toString(),
            name: `${e.firstname} ${e.lastname || ""}`.trim(),
            empCode: e.empCode,
            role: e.role,
            orgId: (e.organizationID?._id || e.organizationID)?.toString(),
            orgName: e.organizationID?.name || ""
        }));
        const nodeIds = new Set(nodes.map(n => n.id));

        const edges = [];
        for (const e of employees) {
            const from = e._id.toString();
            const fromOrgId = (e.organizationID?._id || e.organizationID)?.toString();
            for (const mid of (e.reportingManagerIDs || [])) {
                const to = mid.toString();
                if (!nodeIds.has(to)) continue;
                const toNode = nodes.find(n => n.id === to);
                edges.push({ from, to, kind: "primary", isCrossOrg: fromOrgId !== toNode?.orgId });
            }
            for (const mid of (e.matrixManagerIDs || [])) {
                const to = mid.toString();
                if (!nodeIds.has(to)) continue;
                const toNode = nodes.find(n => n.id === to);
                edges.push({ from, to, kind: "matrix", isCrossOrg: fromOrgId !== toNode?.orgId });
            }
        }

        return res.status(200).json({ success: true, data: { nodes, edges } });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Bulk-assign reporting or matrix managers to multiple employees in one call.
// Validates EACH employee separately via the shared validator (scope + role + circular).
// Body: { employeeIDs: [...], managerIDs: [...], mode: "primary" | "matrix", action: "replace" | "append" }
export const HandleBulkAssignManagers = async (req, res) => {
    try {
        const { employeeIDs = [], managerIDs = [], mode = "primary", action = "replace" } = req.body;

        if (!Array.isArray(employeeIDs) || employeeIDs.length === 0) {
            return res.status(400).json({ success: false, message: "employeeIDs (non-empty array) is required" });
        }
        if (!Array.isArray(managerIDs)) {
            return res.status(400).json({ success: false, message: "managerIDs must be an array (empty to clear)" });
        }
        if (!["primary", "matrix"].includes(mode)) {
            return res.status(400).json({ success: false, message: "mode must be 'primary' or 'matrix'" });
        }
        if (!["replace", "append"].includes(action)) {
            return res.status(400).json({ success: false, message: "action must be 'replace' or 'append'" });
        }

        const results = { successful: [], failed: [], pendingApproval: [] };

        const _bulkRequesterUser = req.AdminId
            ? await Admin.findById(req.AdminId).select('firstname lastname').lean()
            : (req.HRid ? await HumanResources.findById(req.HRid).select('firstname lastname').lean() : null);
        const _bulkRequesterName = _bulkRequesterUser
            ? `${_bulkRequesterUser.firstname || ''} ${_bulkRequesterUser.lastname || ''}`.trim() || req.Role
            : req.Role || "";

        // Each employee is processed independently (own DB doc, own validation) — run with
        // bounded concurrency instead of one-at-a-time. Combined with the caching added to
        // resolveInheritedOrgFlag/requiresCrossOrgApproval/fetchEntireTreeIds (utils/hierarchy.js,
        // utils/reportingManagerValidator.js), this is what took bulk-assign from ~100s+ for
        // large batches down to a few seconds — the old serial loop re-walked the org hierarchy
        // (several sequential round trips) from scratch for every single employee.
        const processEmployee = async (empId) => {
            try {
                const emp = await Employee.findById(empId).select("firstname lastname empCode organizationID role reportingManagerIDs matrixManagerIDs").lean();
                if (!emp) {
                    results.failed.push({ employeeID: empId, reason: "Employee not found" });
                    return;
                }
                // Per-item scope check (not guardOrgScope — this runs concurrently across
                // employeeIDs, and guardOrgScope writes directly to res).
                if (!(await isOrgInScope(req, emp.organizationID))) {
                    results.failed.push({ employeeID: empId, name: `${emp.firstname} ${emp.lastname || ""}`.trim(), reason: "Employee is outside your organization scope" });
                    return;
                }

                const currentPrimary = (emp.reportingManagerIDs || []).map(String);
                const currentMatrix = (emp.matrixManagerIDs || []).map(String);

                let newPrimary = currentPrimary;
                let newMatrix = currentMatrix;
                if (mode === "primary") {
                    newPrimary = action === "replace"
                        ? managerIDs.map(String)
                        : [...new Set([...currentPrimary, ...managerIDs.map(String)])];
                } else {
                    newMatrix = action === "replace"
                        ? managerIDs.map(String)
                        : [...new Set([...currentMatrix, ...managerIDs.map(String)])];
                }

                // Validate with shared validator
                if (mode === "primary") {
                    const check = await validateReportingManagers({
                        managerIds: newPrimary,
                        employeeOrgId: emp.organizationID,
                        employeeRole: emp.role,
                        selfEmployeeId: emp._id,
                    });
                    if (!check.valid) {
                        results.failed.push({ employeeID: empId, name: `${emp.firstname} ${emp.lastname || ""}`.trim(), reason: check.errors.join(" ") });
                        return;
                    }

                    // Parent-HR sign-off gate: queue cross-org assignments if required
                    let immediateNewPrimary = [...newPrimary];
                    let bulkPendingForEmp = [];
                    if (check.crossOrgAssignments.length > 0) {
                        const bulkGateOn = await requiresCrossOrgApproval(emp.organizationID);
                        if (bulkGateOn) {
                            const newCrossOrgIds = check.crossOrgAssignments
                                .map(a => a.managerId)
                                .filter(id => !currentPrimary.includes(id));
                            if (newCrossOrgIds.length > 0) {
                                immediateNewPrimary = newPrimary.filter(id => !newCrossOrgIds.includes(id));
                                bulkPendingForEmp = check.crossOrgAssignments.filter(a => newCrossOrgIds.includes(a.managerId));
                                for (const a of bulkPendingForEmp) {
                                    await CrossOrgApproval.create({
                                        employee: empId,
                                        employeeOrgID: emp.organizationID,
                                        manager: a.managerId,
                                        managerOrgID: a.managerOrgId,
                                        mode: "primary",
                                        action: "add",
                                        status: "Pending",
                                        requestedBy: req.AdminId || req.HRid || req.EMid,
                                        requestedByType: req.AdminId ? "Admin" : (req.HRid ? "HumanResources" : "Employee"),
                                        requestedByName: _bulkRequesterName,
                                        reason: req.body.reason || "",
                                        priorManagerIDs: currentPrimary,
                                    });
                                    logAction(req, "CROSS_ORG_MANAGER_ASSIGN", "Employee", emp._id, "Employee", null,
                                        { managerId: a.managerId, managerName: a.managerName, managerOrgId: a.managerOrgId, employeeOrgId: emp.organizationID?.toString(), role: emp.role, via: "bulk-assign", pendingApproval: true },
                                        `Cross-org primary manager queued for approval via bulk-assign: ${a.managerName}`);
                                }
                                results.pendingApproval.push({
                                    employeeID: empId,
                                    name: `${emp.firstname} ${emp.lastname || ""}`.trim(),
                                    pendingManagers: bulkPendingForEmp.map(a => a.managerName)
                                });
                            }
                        }
                        if (check.crossOrgAssignments.length > 0) {
                            const _bulkEmpOrgDoc = emp.organizationID ? await Organization.findById(emp.organizationID).select('name').lean() : null;
                            const _bulkEmpOrgName = _bulkEmpOrgDoc?.name || "";
                            for (const a of check.crossOrgAssignments) {
                                NotificationService.emit({
                                    type: 'crossOrgManagerAssigned',
                                    isCrossOrg: true,
                                    crossOrgSourceOrgID: emp.organizationID,
                                    recipients: [
                                        { user: a.managerId, userModel: 'Employee' },
                                        { user: emp._id, userModel: 'Employee' }
                                    ],
                                    data: {
                                        employeeName: `${emp.firstname || ''} ${emp.lastname || ''}`.trim(),
                                        managerName: a.managerName,
                                        orgName: _bulkEmpOrgName
                                    }
                                }).catch(() => {});
                            }
                        }
                    }

                    // Log non-gated cross-org assignments
                    for (const a of check.crossOrgAssignments) {
                        if (bulkPendingForEmp.some(p => p.managerId === a.managerId)) continue;
                        logAction(req, "CROSS_ORG_MANAGER_ASSIGN", "Employee", emp._id, "Employee", null,
                            { managerId: a.managerId, managerName: a.managerName, managerOrgId: a.managerOrgId, employeeOrgId: emp.organizationID?.toString(), role: emp.role, via: "bulk-assign" },
                            `Cross-org primary manager assigned via bulk-edit: ${a.managerName}`);
                    }

                    newPrimary = immediateNewPrimary;
                } else {
                    const check = await validateMatrixManagers({
                        managerIds: newMatrix,
                        employeeOrgId: emp.organizationID,
                        selfEmployeeId: emp._id,
                    });
                    if (!check.valid) {
                        results.failed.push({ employeeID: empId, name: `${emp.firstname} ${emp.lastname || ""}`.trim(), reason: check.errors.join(" ") });
                        return;
                    }
                }

                const updated = await Employee.findByIdAndUpdate(
                    empId,
                    { $set: mode === "primary" ? { reportingManagerIDs: newPrimary } : { matrixManagerIDs: newMatrix } },
                    { new: true }
                ).select("firstname lastname empCode reportingManagerIDs matrixManagerIDs").lean();

                logAction(req, "UPDATE", "Employee", emp._id, "Employee",
                    { reportingManagerIDs: currentPrimary, matrixManagerIDs: currentMatrix },
                    { reportingManagerIDs: updated.reportingManagerIDs?.map(String), matrixManagerIDs: updated.matrixManagerIDs?.map(String) },
                    `Bulk ${mode} manager ${action} via HR bulk-edit`);

                results.successful.push({ employeeID: empId, name: `${emp.firstname} ${emp.lastname || ""}`.trim() });
            } catch (err) {
                results.failed.push({ employeeID: empId, reason: err.message });
            }
        };

        const BULK_ASSIGN_CONCURRENCY = 8;
        for (let i = 0; i < employeeIDs.length; i += BULK_ASSIGN_CONCURRENCY) {
            await Promise.all(employeeIDs.slice(i, i + BULK_ASSIGN_CONCURRENCY).map(processEmployee));
        }

        return res.status(200).json({
            success: true,
            message: `Bulk assign complete: ${results.successful.length} updated, ${results.failed.length} failed, ${results.pendingApproval.length} pending approval`,
            data: { assigned: results.successful.length, failed: results.failed.length, pendingApproval: results.pendingApproval.length, details: results }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Count active subordinates (primary + matrix) of an employee. Used by the UI to
// preview how many people would be orphaned if this employee's status changes to
// Inactive / Suspend / Block, so Admin can confirm before saving.
export const HandleGetSubordinateCount = async (req, res) => {
    try {
        const { employeeID } = req.params;
        if (!employeeID) {
            return res.status(400).json({ success: false, message: "employeeID is required" });
        }
        const [primary, matrix, subs] = await Promise.all([
            Employee.countDocuments({ reportingManagerIDs: employeeID, status: "Active" }),
            Employee.countDocuments({ matrixManagerIDs: employeeID, status: "Active", reportingManagerIDs: { $ne: employeeID } }),
            Employee.find({
                $or: [
                    { reportingManagerIDs: employeeID },
                    { matrixManagerIDs: employeeID }
                ],
                status: "Active"
            }).select("firstname lastname empCode organizationID").populate("organizationID", "name").limit(10).lean()
        ]);
        return res.status(200).json({
            success: true,
            data: { primary, matrix, total: primary + matrix, sample: subs }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Cross-Org policy KPIs — counts for HR/Admin dashboards:
//   - orgsEnabled / orgsDisabled / orgsInheriting
//   - employeesWithCrossOrgPrimary (primary manager outside their self+ancestors scope)
//   - employeesWithMatrixManagers (any matrix manager set)
//   - crossOrgAssignmentsLast30d (audit count of CROSS_ORG_MANAGER_ASSIGN events)
// HR sees numbers scoped to their org + descendants. Admin sees global.
export const HandleGetCrossOrgKPIs = async (req, res) => {
    try {
        let orgScopeIds = null;
        if (!req.AdminId && req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            orgScopeIds = [...(await resolveScopedOrgIds(req))];
        }

        const orgMatch = orgScopeIds ? { _id: { $in: orgScopeIds.map(id => new mongoose.Types.ObjectId(id)) } } : {};
        const empOrgMatch = orgScopeIds ? { organizationID: { $in: orgScopeIds.map(id => new mongoose.Types.ObjectId(id)) } } : {};

        const orgs = await Organization.find(orgMatch).select("allowCrossOrgManagers").lean();
        const orgsEnabled = orgs.filter(o => o.allowCrossOrgManagers === true).length;
        const orgsDisabled = orgs.filter(o => o.allowCrossOrgManagers === false).length;
        const orgsInheriting = orgs.filter(o => o.allowCrossOrgManagers === null || o.allowCrossOrgManagers === undefined).length;

        // Count employees whose primary manager sits outside their self+ancestors scope.
        // We compute this server-side by joining employee → manager.organizationID + walking ancestors.
        const employees = await Employee.find({
            ...empOrgMatch,
            status: "Active",
            $or: [{ reportingManagerIDs: { $ne: [] } }, { matrixManagerIDs: { $ne: [] } }]
        })
            .select("_id organizationID reportingManagerIDs matrixManagerIDs")
            .lean();

        let employeesWithCrossOrgPrimary = 0;
        let employeesWithMatrixManagers = 0;
        const managerIdSet = new Set();
        for (const e of employees) {
            if (e.matrixManagerIDs?.length) employeesWithMatrixManagers++;
            (e.reportingManagerIDs || []).forEach(id => managerIdSet.add(id.toString()));
        }
        const managerOrgMap = new Map();
        if (managerIdSet.size) {
            const mgrs = await Employee.find({ _id: { $in: [...managerIdSet] } }).select("_id organizationID").lean();
            for (const m of mgrs) managerOrgMap.set(m._id.toString(), m.organizationID?.toString());
        }
        // Pre-fetch ancestor chains per unique employee org to avoid N*depth lookups
        const employeeOrgIds = [...new Set(employees.map(e => e.organizationID?.toString()).filter(Boolean))];
        const ancestorCache = new Map();
        for (const orgId of employeeOrgIds) {
            const ancestors = await fetchAncestorOrganizationIds(orgId);
            ancestorCache.set(orgId, new Set([orgId, ...ancestors.map(String)]));
        }
        for (const e of employees) {
            const eOrg = e.organizationID?.toString();
            const defaultScope = ancestorCache.get(eOrg);
            if (!defaultScope) continue;
            const hasCross = (e.reportingManagerIDs || []).some(mid => {
                const mOrg = managerOrgMap.get(mid.toString());
                return mOrg && !defaultScope.has(mOrg);
            });
            if (hasCross) employeesWithCrossOrgPrimary++;
        }

        // Activity counter — last 30 days of cross-org assignments (optional; depends on ActivityLog model availability)
        let crossOrgAssignmentsLast30d = null;
        try {
            const { ActivityLog } = await import("../models/ActivityLog.model.js");
            const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
            crossOrgAssignmentsLast30d = await ActivityLog.countDocuments({
                action: "CROSS_ORG_MANAGER_ASSIGN",
                createdAt: { $gte: since }
            });
        } catch (_) { /* ActivityLog not present — skip */ }

        return res.status(200).json({
            success: true,
            data: {
                orgsEnabled, orgsDisabled, orgsInheriting,
                totalOrgs: orgs.length,
                employeesWithCrossOrgPrimary,
                employeesWithMatrixManagers,
                crossOrgAssignmentsLast30d,
                scope: orgScopeIds ? "org-scoped" : "global"
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Get Matrix Manager candidates — dotted-line managers are ALWAYS tree-wide (any Manager/HR/Admin
// in the same org group). Ignores allowCrossOrgManagers policy because matrix relationships
// are functional (project lead, skip-level) not structural — they cross org boundaries by design.
export const HandleGetMatrixManagerCandidates = async (req, res) => {
    try {
        const { organizationID, search = "", page = 1, limit = 50 } = req.query;
        if (!organizationID) {
            return res.status(400).json({ success: false, message: "Organization ID is required" });
        }

        const ancestorIds = await fetchAncestorOrganizationIds(organizationID);
        const defaultScopeIds = new Set([organizationID.toString(), ...ancestorIds.map(String)]);
        const treeIds = await fetchEntireTreeIds(organizationID);
        const queryOrgIds = treeIds.map(id => new mongoose.Types.ObjectId(id));

        const baseQuery = {
            organizationID: { $in: queryOrgIds },
            role: { $in: ["Manager", "HR", "Admin"] },
            status: "Active"
        };

        if (search && typeof search === "string" && search.trim()) {
            const regex = new RegExp(search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
            baseQuery.$or = [
                { firstname: regex }, { lastname: regex }, { empCode: regex }, { email: regex }
            ];
        }

        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.min(500, Math.max(1, parseInt(limit, 10) || 50));
        const skip = (pageNum - 1) * limitNum;

        const [total, managers] = await Promise.all([
            Employee.countDocuments(baseQuery),
            Employee.find(baseQuery)
                .select("firstname lastname email empCode organizationID designation role")
                .populate("organizationID", "name")
                .populate("designation", "name")
                .sort({ firstname: 1 })
                .skip(skip)
                .limit(limitNum)
                .lean()
        ]);

        const data = managers.map(m => ({
            ...m,
            isCrossOrg: !defaultScopeIds.has((m.organizationID?._id || m.organizationID)?.toString())
        }));

        return res.status(200).json({
            success: true,
            data,
            pagination: { total, page: pageNum, limit: limitNum, pages: Math.ceil(total / limitNum) }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Master Organization Onboarding
export const HandleOrganizationOnboarding = async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: "No file uploaded" });
        }

        const buffer = req.file.buffer;
        const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true, cellFormula: false });

        const getSheetData = (sheetName) => {
            const sheet = workbook.Sheets[sheetName];
            if (!sheet) return [];
            return XLSX.utils.sheet_to_json(sheet, { raw: false });
        };

        const resultReport = {
            organization: { status: 'Skipped', message: 'No data' },
            departments: { created: 0, failed: 0, errors: [] },
            designations: { created: 0, failed: 0, errors: [] },
            leaveTypes: { created: 0, failed: 0, errors: [] },
            holidays: { created: 0, failed: 0, errors: [] },
            salarySets: { created: 0, failed: 0, errors: [] },
            employees: { created: 0, failed: 0, errors: [] },
            shifts: { created: 0, failed: 0, errors: [] },
            attendance: { created: 0, failed: 0, errors: [] },
            validation: { valid: true, errors: [] }
        };

        const createdById = req.AdminId || req.HRid;
        const createdByType = req.AdminId ? "Admin" : (req.HRid ? "HR" : "System");

        // Per-sheet all-or-none: any sheet that fails validation is skipped entirely in Phase 2,
        // while clean sheets still import. Populated at the end of Phase 1.
        let blockedSheets = new Set();

        // --- PHASE 1: VALIDATION ---
        {

            const errors = {}; // { SheetName: ["Row X: Error"] }
            const addError = (sheet, error) => {
                if (!errors[sheet]) errors[sheet] = [];
                errors[sheet].push(error);
            };

            // 1. Validate Organization (Should exist or be valid)
            const orgData = getSheetData("Organization");
            let orgRef = null;
            if (orgData.length > 0) {
                const orgRow = orgData[0];
                if (!orgRow.name) addError("Organization", "Row 1: Organization Name is missing");
                // Determine Org ID for context checks
                const existingOrg = await Organization.findOne({
                    $or: [
                        orgRow.OrganizationURL && { OrganizationURL: orgRow.OrganizationURL },
                        orgRow.OrganizationMail && { OrganizationMail: orgRow.OrganizationMail }
                    ].filter(Boolean)
                });
                orgRef = existingOrg ? existingOrg._id : (req.body.organizationID || null);
            } else if (req.body.organizationID) {
                orgRef = req.body.organizationID; // Appending mode
            } else {
                addError("Organization", "No Organization data and no organizationID provided.");
            }

            // orgRef is only ever set to an EXISTING organization's id here (matched by
            // URL/mail, or supplied directly in append mode) — a brand-new org being
            // created in Phase 2 below leaves orgRef null. Guard it like every other
            // org-scoped write: appending depts/designations/employees/etc. into someone
            // else's tenant must be blocked before Phase 2 writes anything.
            if (orgRef && !(await guardOrgScope(req, res, orgRef))) return;

            // Context Sets (Strings for easy lookup)
            const existingDepts = new Set();
            const existingDesigs = new Set();
            const existingEmails = new Set();

            if (orgRef) {
                const depts = await Department.find({ organizationID: orgRef }).select("name");
                depts.forEach(d => existingDepts.add(normalizeKey(d.name)));

                const desigs = await Designation.find({ organizationID: orgRef }).select("name");
                desigs.forEach(d => existingDesigs.add(normalizeKey(d.name)));

                const emps = await Employee.find({ organizationID: orgRef }).select("email");
                emps.forEach(e => existingEmails.add(e.email.toLowerCase()));
            }

            // 2. Validate Departments
            const deptData = getSheetData("Departments");
            const fileDepts = new Set();
            deptData.forEach((row, idx) => {
                const r = idx + 2;
                if (!row.name) addError("Departments", `Row ${r}: Name is missing`);
                else {
                    if (fileDepts.has(normalizeKey(row.name))) addError("Departments", `Row ${r}: Duplicate Department '${row.name}' in file`);
                    fileDepts.add(normalizeKey(row.name));
                }
            });

            // 3. Validate Designations
            const desigData = getSheetData("Designations");
            const fileDesigs = new Set();
            desigData.forEach((row, idx) => {
                const r = idx + 2;
                if (!row.name) addError("Designations", `Row ${r}: Name is missing`);
                else {
                    if (fileDesigs.has(normalizeKey(row.name))) addError("Designations", `Row ${r}: Duplicate Designation '${row.name}' in file`);
                    fileDesigs.add(normalizeKey(row.name));
                }
            });

            // 4. Validate Employees
            const empData = getSheetData("Employees");
            const fileEmails = new Set();
            const fileNames = new Map(); // FullName -> Row (for Attendance check)

            empData.forEach((row, idx) => {
                const r = idx + 2;
                // Required Fields
                if (!row.firstname) addError("Employees", `Row ${r}: First Name is missing`);
                if (!row.email) addError("Employees", `Row ${r}: Email is missing`);

                // Duplicates
                if (row.email) {
                    const emailLower = row.email.toLowerCase();
                    if (fileEmails.has(emailLower)) addError("Employees", `Row ${r}: Duplicate Email '${row.email}' in file`);
                    if (existingEmails.has(emailLower)) addError("Employees", `Row ${r}: Email '${row.email}' already exists in Organization`);
                    fileEmails.add(emailLower);
                }

                // Dependencies
                if (row.departmentName) {
                    const dName = normalizeKey(row.departmentName);
                    if (!fileDepts.has(dName) && !existingDepts.has(dName)) {
                        addError("Employees", `Row ${r}: Department '${row.departmentName}' not found in file or database`);
                    }
                } else {
                    addError("Employees", `Row ${r}: Department Name is missing`);
                }

                if (row.designationName) {
                    const dName = normalizeKey(row.designationName);
                    if (!fileDesigs.has(dName) && !existingDesigs.has(dName)) {
                        addError("Employees", `Row ${r}: Designation '${row.designationName}' not found in file or database`);
                    }
                } else {
                    addError("Employees", `Row ${r}: Designation Name is missing`);
                }

                if (row.firstname) {
                    const fullName = normalizeKey(`${row.firstname} ${row.lastname || ''}`);
                    fileNames.set(fullName, true);
                    fileNames.set(normalizeKey(row.firstname), true);
                    if (row.empCode) fileNames.set(normalizeKey(row.empCode), true);
                }
            });

            // 5. Validate Attendance
            const attendanceSheet = workbook.Sheets["Attendance"] || workbook.Sheets["Previous Attendance"] || workbook.Sheets["PreviousAttendance"];
            if (attendanceSheet) {
                const rawRows = XLSX.utils.sheet_to_json(attendanceSheet, { header: 1 });
                if (rawRows.length > 0) {
                    const nameRow = rawRows[0];
                    for (let c = 2; c < nameRow.length; c++) {
                        const cellVal = nameRow[c];
                        if (cellVal && typeof cellVal === 'string') {
                            const empName = normalizeKey(cellVal);
                            if (!fileNames.has(empName)) {
                                if (orgRef) {
                                    // Existing Org: Relaxed validation. 
                                    // Ideally we check DB, but names are not unique identifiers in DB reliable enough without fetching all.
                                    // So we strictly enforce only if it's NOT in File AND we can't be sure it's in DB.
                                    // For now, we allow if org exists (assuming it might reference existing emp).
                                } else {
                                    // New Org: Employee MUST be in the current file.
                                    addError("Attendance", `Column ${c + 1}: Employee '${cellVal}' not found in Employees sheet`);
                                }
                            }
                        }
                    }
                }
            }


            // PER-SHEET GATING: instead of aborting the whole upload on any error, flag each
            // sheet that has validation errors as "blocked". Phase 2 skips blocked sheets but
            // still imports the clean ones. Per-sheet errors are kept on resultReport for the report.
            resultReport.validation.errors = errors;
            resultReport.validation.valid = Object.keys(errors).length === 0;
            blockedSheets = new Set(Object.keys(errors));

            // Organization is the parent of everything. If its sheet is bad AND there is no
            // existing organization to attach to, nothing can be imported — abort with details.
            const hasOrgContext = !!orgRef || !!req.body.organizationID;
            if (blockedSheets.has("Organization") && !hasOrgContext) {
                const flatErrors = [];
                for (const [sheet, errs] of Object.entries(errors)) {
                    errs.forEach(e => flatErrors.push({ identifier: sheet, reason: e }));
                }
                return res.status(200).json({
                    success: false,
                    message: "Organization sheet has errors and there is no existing organization to attach to — nothing was imported. Fix the Organization sheet and re-upload.",
                    details: { failed: flatErrors, success: [] },
                    report: resultReport
                });
            }


        }
        // --- PHASE 2: EXECUTION ---

        // 1. Organization
        const orgData = getSheetData("Organization");

        let organizationID = null;

        if (orgData.length > 0 && blockedSheets.has("Organization")) {
            // Org sheet had validation errors — don't create from it. Attach to an existing org if one matches.
            const orgRow = orgData[0];
            const existing = await Organization.findOne({
                $or: [
                    orgRow.OrganizationURL && { OrganizationURL: orgRow.OrganizationURL },
                    orgRow.OrganizationMail && { OrganizationMail: orgRow.OrganizationMail }
                ].filter(Boolean)
            });
            if (existing) {
                organizationID = existing._id;
                resultReport.organization = { status: 'Exists', name: existing.name, id: existing._id };
            } else {
                resultReport.organization = { status: 'Skipped', message: 'Organization sheet has validation errors', errors: resultReport.validation.errors?.Organization || [] };
            }
        } else if (orgData.length > 0) {
            const orgRow = orgData[0]; // Assuming one org per file
            const {
                name, OrganizationURL, OrganizationMail, description, Address, gstNo,
                shortName, tenantCode, lat, lng, maxDistanceMeters,
                // Richer fields — honored only if the sheet carries the column
                PAN, TAN, CIN, businessType, industry, foundedYear, orgSize,
                fiscalYearStart, leaveYearStart, payrollCycleDate, currency, timezone,
                defaultProbationDays, defaultNoticePeriodDays, logo, website, phone
            } = orgRow;

            let org = await Organization.findOne({
                $or: [{ OrganizationURL }, { OrganizationMail }]
            });

            if (!org) {
                // Resolve orgType from the sheet (by name or slug); fall back to standalone.
                let resolvedType = null;
                if (orgRow.orgType) {
                    resolvedType = await OrganizationType.findOne({
                        $or: [
                            { name: { $regex: `^${orgRow.orgType.toString().trim()}$`, $options: 'i' } },
                            { slug: orgRow.orgType.toString().toLowerCase().trim() }
                        ]
                    });
                }
                if (!resolvedType) resolvedType = await OrganizationType.findOne({ slug: "standalone" });

                // Resolve parent org from the sheet (by name or URL), if provided.
                let parentOrgID = null;
                const parentRef = orgRow.parentOrganization || orgRow.parent;
                if (parentRef) {
                    const parent = await Organization.findOne({ $or: [{ name: parentRef }, { OrganizationURL: parentRef }] });
                    if (parent) parentOrgID = parent._id;
                }

                // Standalone / Head-Office orgs are tenant anchors → mark root so subscription &
                // seat limits actually enforce, and auto-generate a tenantCode (mobile login code).
                const isAnchor = !!resolvedType && ["standalone", "headoffice"].includes(resolvedType.slug);
                let resolvedTenantCode = tenantCode ? tenantCode.toString().toUpperCase().trim() : null;
                if (!resolvedTenantCode && isAnchor) {
                    try { resolvedTenantCode = await generateTenantCode(name); } catch { resolvedTenantCode = null; }
                }

                // Children inherit the tenant plan from their root when the sheet has no explicit plan.
                let effPlan = orgRow.plan
                if (!effPlan && parentOrgID) { const r = await resolveRootOrgForPlan(parentOrgID); effPlan = r?.plan }
                // Seed plan defaults (features/limits/trial/suspension) from the resolved Plan.
                // Spread before the explicit fields below so sheet values win where provided.
                const tplDefaults = await buildOrgDefaultsFromPlan(effPlan)

                org = await Organization.create({
                    ...tplDefaults,
                    name,
                    shortName: shortName || "",
                    description: description || name,
                    OrganizationURL,
                    OrganizationMail,
                    Address,
                    gstNo,
                    orgType: resolvedType?._id,
                    parentOrganization: parentOrgID,
                    isRootOrg: isAnchor,
                    tenantCode: resolvedTenantCode,
                    location: { lat: lat || null, lng: lng || null, address: Address || null },
                    attendanceConfig: { maxDistanceMeters: parseInt(maxDistanceMeters) || 500, allowRemote: true },
                    // Optional richer fields — set only when present in the sheet
                    ...(PAN && { PAN }), ...(TAN && { TAN }), ...(CIN && { CIN }),
                    ...(businessType && { businessType }),
                    ...(industry && { industry }),
                    ...(foundedYear && { foundedYear: Number(foundedYear) }),
                    ...(orgSize && { orgSize }),
                    ...(fiscalYearStart && { fiscalYearStart: Number(fiscalYearStart) }),
                    ...(leaveYearStart && { leaveYearStart: Number(leaveYearStart) }),
                    ...(payrollCycleDate && { payrollCycleDate: Number(payrollCycleDate) }),
                    ...(currency && { currency }),
                    ...(timezone && { timezone }),
                    ...(defaultProbationDays !== undefined && defaultProbationDays !== "" && { defaultProbationDays: Number(defaultProbationDays) }),
                    ...(defaultNoticePeriodDays !== undefined && defaultNoticePeriodDays !== "" && { defaultNoticePeriodDays: Number(defaultNoticePeriodDays) }),
                    ...(logo && { logo }), ...(website && { website }), ...(phone && { phone }),
                    createdByType: createdByType,
                    createdById: createdById
                });
                resultReport.organization = { status: 'Created', name: org.name, id: org._id };

                // Record the parent→child hierarchy node (mirrors single-org create) so the org
                // list shows the correct level/parent for master-onboarded child orgs.
                if (parentOrgID) {
                    await OrganizationHierarchy.create({
                        parentOrganizationID: parentOrgID,
                        childOrganizationID: org._id,
                        levelName: resolvedType ? resolvedType.name : "Unknown",
                        depth: 1
                    });
                    clearHierarchyCache(parentOrgID);
                }
            } else {
                resultReport.organization = { status: 'Exists', name: org.name, id: org._id };
            }
            organizationID = org._id;
        }

        if (!organizationID && req.body.organizationID) {
            organizationID = req.body.organizationID;
        }

        if (!organizationID) {
            return res.status(400).json({ success: false, message: "Organization not found or created. Ensure 'Organization' sheet has data or orgID is passed." });
        }

        // 2. Departments (parent rows MUST appear before children in the sheet)
        // Blocked sheets import nothing (empty data) and are reported as Skipped.
        const deptData = blockedSheets.has("Departments") ? [] : getSheetData("Departments");
        if (blockedSheets.has("Departments")) {
            resultReport.departments.status = 'Skipped';
            resultReport.departments.errors = resultReport.validation.errors?.Departments || [];
        }
        const deptMap = new Map();
        for (const row of deptData) {
            try {
                if (!row.name) continue;
                const cleanName = normalizeName(row.name);
                const deptCode = typeof row.code === 'string' ? row.code.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) : '';
                const parentDepartment = row.parentDepartmentName ? deptMap.get(normalizeKey(row.parentDepartmentName)) || null : null;
                let dept = await Department.findOne({ name: cleanName, organizationID });
                if (!dept) {
                    dept = await Department.create({
                        name: cleanName,
                        description: row.description || "",
                        code: deptCode || '',
                        organizationID,
                        parentDepartment,
                        createdByType: "Admin",
                        createdById: req.AdminId
                    });
                    resultReport.departments.created++;
                }
                deptMap.set(normalizeKey(dept.name), dept._id);
            } catch (err) {
                resultReport.departments.failed++;
                resultReport.departments.errors.push({ name: row.name, error: err.message });
            }
        }

        // 3. Designations (parent rows MUST appear before children in the sheet)
        const desigData = blockedSheets.has("Designations") ? [] : getSheetData("Designations");
        if (blockedSheets.has("Designations")) {
            resultReport.designations.status = 'Skipped';
            resultReport.designations.errors = resultReport.validation.errors?.Designations || [];
        }
        const desigMap = new Map();
        for (const row of desigData) {
            try {
                if (!row.name) continue;
                const cleanName = normalizeName(row.name);
                const desigCode = typeof row.code === 'string' ? row.code.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) : '';
                const parentDesignation = row.parentDesignationName ? desigMap.get(normalizeKey(row.parentDesignationName)) || null : null;
                let desig = await Designation.findOne({ name: cleanName, organizationID });
                if (!desig) {
                    desig = await Designation.create({
                        name: cleanName,
                        description: row.description || "",
                        code: desigCode || '',
                        organizationID,
                        parentDesignation,
                        createdByType: "Admin",
                        createdById: req.AdminId
                    });
                    resultReport.designations.created++;
                }
                desigMap.set(normalizeKey(desig.name), desig._id);
            } catch (err) {
                resultReport.designations.failed++;
                resultReport.designations.errors.push({ name: row.name, error: err.message });
            }
        }

        // 4. Leave Types
        const leaveTypeData = getSheetData("LeaveTypes");
        const leaveTypeMap = new Map();
        for (const row of leaveTypeData) {
            try {
                if (!row.leaveName) continue;
                const cleanLeaveName = normalizeName(row.leaveName);
                let lt = await LeaveType.findOne({ name: cleanLeaveName, organizationID });

                // Helper for boolean parsing
                const parseBool = (val) => {
                    if (typeof val === 'boolean') return val;
                    if (typeof val === 'string') return val.toLowerCase() === 'true';
                    return !!val;
                };

                if (!lt) {
                    const rowIsPaid = row.isPaid !== undefined ? parseBool(row.isPaid) : true;
                    lt = await LeaveType.create({
                        name: cleanLeaveName,
                        color: row.color || "#000000",
                        maxDays: row.maxDays || 12,
                        isPaid: rowIsPaid,
                        carryForward: parseBool(row.carryForward),
                        description: row.description || "",
                        isHalfDay: parseBool(row.isHalfDay),
                        leaveFor: ["Male", "Female", "Other", "All"].includes(row.leaveFor) ? row.leaveFor : "All",
                        organizationID,
                        createdBy: createdById,
                        ...leaveTypeImportExtras(row, rowIsPaid),
                    });
                    resultReport.leaveTypes.created++;
                }
                leaveTypeMap.set(normalizeKey(row.leaveName), lt._id);
            } catch (err) {
                resultReport.leaveTypes.failed++;
                resultReport.leaveTypes.errors.push({ name: row.leaveName, error: err.message });
            }
        }

        // 5. Holidays
        const holidayData = getSheetData("Holidays");
        for (const row of holidayData) {
            try {
                if (!row.name || !row.date) continue;

                // Date Parsing
                let dateValid = new Date(row.date);
                if (isNaN(dateValid.getTime())) {
                    // Try Excel serial date if needed, but assuming string 'YYYY-MM-DD' or JS date
                    // XLSX.utils.sheet_to_json usually handles dates if cell format is Date
                    dateValid = null;
                }

                if (!dateValid) {
                    resultReport.holidays.failed++;
                    resultReport.holidays.errors.push({ name: row.name, error: "Invalid Date" });
                    continue;
                }

                const existingHoliday = await Holiday.findOne({ name: row.name, date: dateValid, organizationID });
                if (!existingHoliday) {
                    await Holiday.create({
                        name: row.name,
                        date: dateValid,
                        isOptional: row.type?.toLowerCase() === 'optional',
                        description: row.description || "",
                        organizationID,
                        isSystemDefault: false
                    });
                    resultReport.holidays.created++;
                }
            } catch (err) {
                resultReport.holidays.failed++;
                resultReport.holidays.errors.push({ name: row.name, error: err.message });
            }
        }



        // 6. Salary Sets
        const salarySetData = getSheetData("SalarySets");
        for (const row of salarySetData) {
            try {
                if (!row.name) continue;

                // Validate Type
                const type = ["Earning", "Deduction"].includes(row.type) ? row.type : "Earning";
                // Validate CalcType
                const calcType = ["Percentage", "Flat", "Formula"].includes(row.calcType) ? row.calcType : "Flat";

                const cleanSetName = normalizeName(row.name);
                const existingSet = await SalarySet.findOne({ name: cleanSetName, organizationID });

                if (!existingSet) {
                    await SalarySet.create({
                        name: cleanSetName,
                        type,
                        calcType,
                        defaultValue: Number(row.defaultValue) || 0,
                        description: row.description || "",
                        organizationID,
                        isActive: true,
                        isSystemDefault: false,
                        ...salarySetImportExtras(row),
                    });
                    resultReport.salarySets.created++;
                }
            } catch (err) {
                resultReport.salarySets.failed++;
                resultReport.salarySets.errors.push({ name: row.name, error: err.message });
            }
        }



        // 7. Employees
        const empData = blockedSheets.has("Employees") ? [] : getSheetData("Employees");
        if (blockedSheets.has("Employees")) {
            resultReport.employees.status = 'Skipped';
            resultReport.employees.errors = resultReport.validation.errors?.Employees || [];
        }
        for (const row of empData) {
            try {
                if (!row.email || !row.firstname) {
                    resultReport.employees.failed++;
                    resultReport.employees.errors.push({ row, error: "Missing email or firstname" });
                    continue;
                }

                // Check existing by email
                const existingEmp = await Employee.findOne({ email: row.email });
                if (existingEmp) {
                    // Check if only linking needed? For now skip
                    resultReport.employees.failed++;
                    resultReport.employees.errors.push({ email: row.email, error: "Employee already exists" });
                    continue;
                }

                const deptID = row.departmentName ? deptMap.get(normalizeKey(row.departmentName)) : null;
                const desigID = row.designationName ? desigMap.get(normalizeKey(row.designationName)) : null;
                let jobGradeID = null;
                if (row.jobGradeName) {
                    const jgLower = normalizeKey(row.jobGradeName);
                    const jg = await JobGrade.findOne({
                        name: { $regex: new RegExp(`^${jgLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
                        $or: [{ organizationID }, { isSystemDefault: true }]
                    }).lean();
                    if (jg) jobGradeID = jg._id;
                }

                let managerIDs = [];
                if (row.reportingManagerEmail) {
                    const manager = await Employee.findOne({ email: row.reportingManagerEmail });
                    if (manager) managerIDs = [manager._id];
                }

                const hashedPassword = await bcrypt.hash(row.password || DEFAULT_TEMP_PASSWORD, 10);

                // Shared field map (single source of truth) — same buildEmployeeDoc used by admin create / bulk / import / signup.
                const newEmp = await Employee.create(buildEmployeeDoc(
                    {
                        firstname: row.firstname,
                        lastname: row.lastname || "",
                        email: row.email,
                        contactnumber: row.contactnumber || "",
                        organizationID,
                        joiningDate: row.joiningDate || new Date(),
                        gender: row.gender,
                        maritalStatus: row.maritalStatus,
                        bankAccountNumber: row.bankAccountNumber,
                        bankName: row.bankName,
                        ifscCode: row.ifscCode,
                        bankBranch: row.bankBranch,
                        panNumber: row.panNumber,
                        uanNumber: row.uanNumber,
                        epfNumber: row.epfNumber,
                        esiNumber: row.esiNumber,
                        aadharNumber: row.aadharNumber,
                        biometricId: row.biometricId,
                        // Fields the Employees sheet exposes but the onboarding loop used to ignore
                        // (silent-miss fix) — mirrors the standalone employee import.
                        dateOfBirth: parseDateValueLoose(row.dateOfBirth),
                        bloodGroup: row.bloodGroup,
                        nationality: row.nationality,
                        fatherName: row.fatherName,
                        spouseName: row.spouseName,
                        emergencyContactName: row.emergencyContactName,
                        emergencyContactPhone: row.emergencyContactPhone,
                        emergencyContactRelation: row.emergencyContactRelation,
                        passportNumber: row.passportNumber,
                        passportExpiry: parseDateValueLoose(row.passportExpiry),
                        drivingLicenseNumber: row.drivingLicenseNumber,
                        highestQualification: row.highestQualification,
                        university: row.university,
                        yearOfPassing: row.yearOfPassing ? Number(row.yearOfPassing) || null : null,
                        noticePeriodDays: row.noticePeriodDays ? Number(row.noticePeriodDays) || 0 : 0,
                        probationPeriodDays: row.probationPeriodDays ? Number(row.probationPeriodDays) || 0 : 0,
                        ...normalizeExtendedProfile(row),
                    },
                    { department: deptID, designation: desigID, jobGrade: jobGradeID },
                    {
                        passwordHash: hashedPassword,
                        role: "Employee",
                        empCode: row.empCode,
                        reportingManagerIDs: managerIDs,
                        status: "Active",
                        createdByType,
                        createdById,
                    }
                ));

                resultReport.employees.created++;

                // Handle Leave Balances
                // Assuming Backend Logic: If Admin imports balance, we might need to update a 'LeaveBalance' model or similar.
                // Currently system doesn't seem to have explicit 'LeaveBalance' model, just 'Leave' and 'LeaveType'. 
                // Balances are typically calculated. 
                // If user wants to set "Remaining", they might mean reducing from Total?
                // Or maybe the 'Leave' model supports 'Opening Balance'?
                // For now, I'll log that parsing occurred but action depends on Leave Balance Model structure which is not fully clear from this file.
                // But I'll loop through keys just in case we add logic later.
            } catch (err) {
                resultReport.employees.failed++;
                resultReport.employees.errors.push({ email: row.email, error: err.message });
            }
        }

        // 8. Previous Attendance (Moved to end to ensure Employees exist)
        const attendanceSheet = workbook.Sheets["Attendance"] || workbook.Sheets["Previous Attendance"] || workbook.Sheets["PreviousAttendance"];
        if (blockedSheets.has("Attendance")) {
            resultReport.attendance.status = 'Skipped';
            resultReport.attendance.errors = resultReport.validation.errors?.Attendance || [];
        } else if (attendanceSheet && organizationID) {
            const rawRows = XLSX.utils.sheet_to_json(attendanceSheet, { header: 1 });

            if (rawRows.length > 2) {
                // Fetch all employees for mapping
                const allEmployees = await Employee.find({ organizationID });
                const empMap = new Map(); // Identifier -> ID
                allEmployees.forEach(e => {
                    // Standard Name Mapping (Weak) — space-insensitive
                    if (e.firstname) empMap.set(normalizeKey(e.firstname), e._id);
                    const fullName = normalizeKey(`${e.firstname} ${e.lastname || ''}`);
                    empMap.set(fullName, e._id);

                    // Unique Identifier Mapping (Strong)
                    if (e.empCode) empMap.set(e.empCode.trim().toLowerCase(), e._id);
                    if (e.email) empMap.set(e.email.trim().toLowerCase(), e._id);
                    if (e.contactnumber) empMap.set(e.contactnumber.toString().trim(), e._id);
                    if (e.aadharNumber) empMap.set(e.aadharNumber.toString().trim(), e._id);
                });

                // Row 0: Employee Names
                // Row 1: Headers (Date, Days, Arrived, Dept)
                const nameRow = rawRows[0];

                // Identify Column Mappings
                // Structure: Date(0), Days(1), [EmpName(2), Empty(3)], [EmpName(4), Empty(5)]...
                // "Arrived Time" is at EmpIndex, "Dept Time" is at EmpIndex+1
                const employeeColumnMap = [];

                for (let c = 2; c < nameRow.length; c++) {
                    const cellVal = nameRow[c];
                    if (cellVal && typeof cellVal === 'string') {
                        const empName = cellVal.trim();
                        const empID = empMap.get(normalizeKey(empName));

                        if (empID) {
                            employeeColumnMap.push({
                                empID,
                                empName,
                                arrivedIndex: c,
                                deptIndex: c + 1
                            });
                        }
                    }
                }

                // Helper to parse Excel Date
                const parseExcelDate = (serial) => {
                    if (!serial) return null;
                    if (serial instanceof Date) return serial;
                    if (typeof serial === 'number') {
                        return new Date(Math.round((serial - 25569) * 86400 * 1000));
                    }

                    const dateStr = String(serial).trim();
                    // Prioritize DD-MM-YYYY or DD/MM/YYYY regex parsing
                    const parts = dateStr.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
                    if (parts) {
                        const day = parseInt(parts[1], 10);
                        const month = parseInt(parts[2], 10) - 1;
                        const year = parseInt(parts[3], 10);
                        return new Date(year, month, day);
                    }

                    const d = new Date(dateStr);
                    if (!isNaN(d.getTime())) return d;
                    return null;
                };

                // Helper to parse Time
                const parseTime = (val, baseDate, isCheckOut = false, relativeTo = null) => {
                    if (val === undefined || val === null || val === '') return null;

                    const resultDate = new Date(baseDate);

                    if (typeof val === 'number') {
                        const totalSeconds = Math.round(val * 86400);
                        const hours = Math.floor(totalSeconds / 3600);
                        const minutes = Math.floor((totalSeconds % 3600) / 60);
                        resultDate.setHours(hours, minutes, 0, 0);
                    } else if (typeof val === 'string') {
                        const parts = val.split(':');
                        if (parts.length >= 2) {
                            resultDate.setHours(parseInt(parts[0]), parseInt(parts[1]), 0, 0);
                        } else {
                            return null;
                        }
                    } else {
                        return null;
                    }

                    // Cross-midnight handling: 
                    // If this is a checkout and it's numerically earlier than check-in, 
                    // it likely belongs to the next day.
                    if (isCheckOut && relativeTo && resultDate < relativeTo) {
                        resultDate.setDate(resultDate.getDate() + 1);
                    }

                    return resultDate;
                };

                // Iterate Data Rows (from index 2)
                for (let r = 2; r < rawRows.length; r++) {
                    try {
                        const row = rawRows[r];
                        if (!row) continue;

                        const dateRaw = row[0];
                        if (!dateRaw) continue;

                        const date = parseExcelDate(dateRaw);
                        if (!date) continue;

                        for (const map of employeeColumnMap) {
                            try {
                                const arrivedRaw = row[map.arrivedIndex];
                                const deptRaw = row[map.deptIndex];

                                if (!arrivedRaw && !deptRaw) continue;

                                const checkInTime = parseTime(arrivedRaw, date);
                                const checkOutTime = parseTime(deptRaw, date, true, checkInTime);

                                const logs = [];
                                if (checkInTime) logs.push({ checkIn: checkInTime, checkOut: checkOutTime || null, status: "Present" });

                                if (logs.length > 0) {
                                    await Attendance.findOneAndUpdate(
                                        { employee: map.empID, date: date, organizationID },
                                        {
                                            $set: {
                                                overrideStatus: "Present",
                                                "approvalDetails.status": "Approved",
                                                logs: logs,
                                            }
                                        },
                                        { upsert: true, new: true }
                                    );
                                    resultReport.attendance.created++;
                                }
                            } catch (err) {
                                resultReport.attendance.failed++;
                                resultReport.attendance.errors.push({ name: map.empName, error: err.message });
                            }
                        }
                    } catch (rowErr) {
                        // Row level error
                    }
                }
            }
        }

        // ── Per-sheet summary: which sheets imported, which were skipped (and why) ──
        const sheetSummary = [];
        if (resultReport.organization?.status === 'Skipped') {
            sheetSummary.push({ sheet: 'Organization', status: 'Skipped', reason: resultReport.organization.message || 'Validation errors', errors: resultReport.organization.errors || [] });
        } else if (resultReport.organization?.status === 'Created' || resultReport.organization?.status === 'Exists') {
            sheetSummary.push({ sheet: 'Organization', status: 'Imported', detail: resultReport.organization.status });
        }
        const entitySheets = [
            ['Departments', resultReport.departments],
            ['Designations', resultReport.designations],
            ['LeaveTypes', resultReport.leaveTypes],
            ['Holidays', resultReport.holidays],
            ['SalarySets', resultReport.salarySets],
            ['Employees', resultReport.employees],
            ['Attendance', resultReport.attendance],
        ];
        for (const [label, rep] of entitySheets) {
            if (!rep) continue;
            if (rep.status === 'Skipped') {
                sheetSummary.push({ sheet: label, status: 'Skipped', reason: 'Sheet has validation errors', errors: rep.errors || [] });
            } else if ((rep.created || 0) > 0 || (rep.failed || 0) > 0 || (rep.errors || []).length > 0) {
                sheetSummary.push({ sheet: label, status: 'Imported', created: rep.created || 0, failed: rep.failed || 0, errors: rep.errors || [] });
            }
        }

        const skippedSheets = sheetSummary.filter(s => s.status === 'Skipped').map(s => s.sheet);
        const importedSheets = sheetSummary.filter(s => s.status === 'Imported').map(s => s.sheet);

        // No-silent-miss: report any sheet in the file with data that this importer does
        // NOT process, so it's never silently ignored. LeaveBalances gets a specific hint
        // (it must be imported through the dedicated Leave Balances import).
        const PROCESSED_SHEETS = new Set([
            "Organization", "Departments", "Designations", "LeaveTypes", "Holidays",
            "SalarySets", "Employees", "Attendance", "Previous Attendance", "PreviousAttendance",
        ]);
        const unprocessedSheets = (workbook.SheetNames || []).filter(s => {
            if (PROCESSED_SHEETS.has(s)) return false;
            try { return XLSX.utils.sheet_to_json(workbook.Sheets[s]).length > 0; } catch { return false; }
        });
        const unprocessedNote = unprocessedSheets.length
            ? ` Note: ${unprocessedSheets.length} sheet(s) with data were NOT processed by this importer: ${unprocessedSheets.join(', ')}.` +
              (unprocessedSheets.includes("LeaveBalances") ? ` Use the dedicated "Leave Balances" import for LeaveBalances.` : ``)
            : ``;

        return res.status(200).json({
            success: true,
            message: (skippedSheets.length
                ? `Imported: ${importedSheets.join(', ') || 'none'}. Skipped (had errors): ${skippedSheets.join(', ')}. See details for what went wrong in each.`
                : "Organization Onboarding Complete — all sheets imported.") + unprocessedNote,
            sheetSummary,
            skippedSheets,
            importedSheets,
            unprocessedSheets,
            report: resultReport
        });

    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
}

// Bulk Create Salary Sets
export const HandleBulkCreateSalarySetsForAdmin = async (req, res) => {
    try {
        const { salarySets } = req.body;

        if (!salarySets || !Array.isArray(salarySets) || salarySets.length === 0) {
            return res.status(400).json({ success: false, message: "Invalid data format. Expected an array of salarySets." });
        }

        const organizationID = req.body.organizationID || (req.Admin ? req.Admin.organizationID : req.HR.organizationID);

        if (!organizationID) {
            return res.status(400).json({ success: false, message: "Organization ID is required" });
        }
        if (!(await guardOrgScope(req, res, organizationID))) return

        const report = {
            salarySets: { created: 0, failed: 0, errors: [] },
            validation: { valid: true, errors: {} }
        };

        const errors = [];
        const fileNames = new Set();

        // Context: Existing Names
        const existingSets = await SalarySet.find({ organizationID }).select("name");
        const existingNames = new Set(existingSets.map(s => normalizeKey(s.name)));

        // PHASE 1: Validation
        salarySets.forEach((row, idx) => {
            const r = idx + 2;
            if (!row.name) {
                errors.push(`Row ${r}: Name is missing`);
            } else {
                const nameLower = normalizeKey(row.name);
                if (fileNames.has(nameLower)) {
                    errors.push(`Row ${r}: Duplicate Name '${row.name}' in file`);
                }
                if (existingNames.has(nameLower)) {
                    errors.push(`Row ${r}: Name '${row.name}' already exists in Organization`);
                }
                fileNames.add(nameLower);
            }

            if (row.type && !["Earning", "Deduction"].includes(row.type)) {
                errors.push(`Row ${r}: Invalid Type '${row.type}'. Must be Earning or Deduction.`);
            }
            if (row.calcType && !["Percentage", "Flat", "Formula"].includes(row.calcType)) {
                errors.push(`Row ${r}: Invalid CalcType '${row.calcType}'. Must be Percentage, Flat or Formula.`);
            }
        });

        if (errors.length > 0) {
            report.validation.valid = false;
            report.validation.errors = { "SalarySets": errors };
            return res.status(200).json({
                success: false,
                message: "Validation Failed",
                report
            });
        }

        // PHASE 2: Execution
        for (const row of salarySets) {
            try {
                await SalarySet.create({
                    name: normalizeName(row.name),
                    type: row.type || "Earning",
                    calcType: row.calcType || "Flat",
                    defaultValue: Number(row.defaultValue) || 0,
                    description: row.description || "",
                    organizationID,
                    isActive: row.isActive !== undefined && row.isActive !== "" ? parseImportBool(row.isActive) : true,
                    isSystemDefault: false,
                    ...salarySetImportExtras(row),
                });
                report.salarySets.created++;
            } catch (err) {
                report.salarySets.failed++;
                report.salarySets.errors.push({ name: row.name, error: err.message });
            }
        }

        report.ignoredColumns = findUnknownColumns(salarySets, SALARYSET_IMPORT_KNOWN_COLUMNS);
        return res.status(200).json({
            success: true,
            message: "Salary Sets Imported Successfully" + (report.ignoredColumns.length ? `. ${report.ignoredColumns.length} unrecognized column(s) ignored: ${report.ignoredColumns.join(", ")}` : ""),
            report,
        });

    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// Bulk Create Leave Types
export const HandleBulkCreateLeaveTypesForAdmin = async (req, res) => {
    try {
        const { leaveTypes } = req.body;

        if (!leaveTypes || !Array.isArray(leaveTypes) || leaveTypes.length === 0) {
            return res.status(400).json({ success: false, message: "Invalid data format. Expected an array of leaveTypes." });
        }

        const organizationID = req.body.organizationID || (req.Admin ? req.Admin.organizationID : req.HR.organizationID);
        const createdById = req.AdminId || req.HRid;

        if (!organizationID) {
            return res.status(400).json({ success: false, message: "Organization ID is required" });
        }
        if (!(await guardOrgScope(req, res, organizationID))) return

        const report = {
            leaveTypes: { created: 0, failed: 0, errors: [] },
            validation: { valid: true, errors: {} }
        };

        const errors = [];
        const fileNames = new Set();

        // Context: Existing Names
        const existingTypes = await LeaveType.find({ organizationID }).select("name");
        const existingNames = new Set(existingTypes.map(l => normalizeKey(l.name)));

        // PHASE 1: Validation
        leaveTypes.forEach((row, idx) => {
            const r = idx + 2;
            if (!row.leaveName) {
                errors.push(`Row ${r}: Leave Name is missing`);
            } else {
                const nameLower = normalizeKey(row.leaveName);
                if (fileNames.has(nameLower)) {
                    errors.push(`Row ${r}: Duplicate Leave Name '${row.leaveName}' in file`);
                }
                if (existingNames.has(nameLower)) {
                    errors.push(`Row ${r}: Leave Name '${row.leaveName}' already exists in Organization`);
                }
                fileNames.add(nameLower);
            }
        });

        if (errors.length > 0) {
            report.validation.valid = false;
            report.validation.errors = { "LeaveTypes": errors };
            return res.status(200).json({
                success: false,
                message: "Validation Failed",
                report
            });
        }

        // PHASE 2: Execution
        const parseBool = (val) => {
            if (typeof val === 'boolean') return val;
            if (typeof val === 'string') return val.toLowerCase() === 'true';
            return !!val;
        };

        for (const row of leaveTypes) {
            try {
                const rowIsPaid = row.isPaid !== undefined ? parseBool(row.isPaid) : true;
                await LeaveType.create({
                    name: normalizeName(row.leaveName),
                    color: row.color || "#000000",
                    maxDays: row.maxDays || 12,
                    isPaid: rowIsPaid,
                    carryForward: parseBool(row.carryForward),
                    description: row.description || "",
                    isHalfDay: parseBool(row.isHalfDay),
                    leaveFor: ["Male", "Female", "Other", "All"].includes(row.leaveFor) ? row.leaveFor : "All",
                    organizationID,
                    createdBy: createdById,
                    ...leaveTypeImportExtras(row, rowIsPaid),
                });
                report.leaveTypes.created++;
            } catch (err) {
                report.leaveTypes.failed++;
                report.leaveTypes.errors.push({ name: row.leaveName, error: err.message });
            }
        }

        report.ignoredColumns = findUnknownColumns(leaveTypes, LEAVETYPE_IMPORT_KNOWN_COLUMNS);
        return res.status(200).json({
            success: true,
            message: "Leave Types Imported Successfully" + (report.ignoredColumns.length ? `. ${report.ignoredColumns.length} unrecognized column(s) ignored: ${report.ignoredColumns.join(", ")}` : ""),
            report,
        });

    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// Bulk Import Attendance
export const HandleBulkImportAttendance = async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: "No file uploaded" });
        }

        const { organizationID } = req.body;
        if (!organizationID) {
            return res.status(400).json({ success: false, message: "Organization ID is required" });
        }

        // Security check: HR can only import for their org or its descendants
        if (req.HRid && req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            const authorizedOrgIds = [...(await resolveScopedOrgIds(req))];
            if (!authorizedOrgIds.includes(String(organizationID))) {
                return res.status(403).json({ success: false, message: "Unauthorized: You can only import for your organization or its descendants." });
            }
        }

        const buffer = req.file.buffer;
        const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true, cellFormula: false });

        // Expect "Attendance" sheet or just take the first one
        let sheet = workbook.Sheets["Attendance"];
        if (!sheet) {
            // Fallback to first sheet
            const firstSheetName = workbook.SheetNames[0];
            sheet = workbook.Sheets[firstSheetName];
        }

        if (!sheet) {
            return res.status(400).json({ success: false, message: "No valid sheet found in file." });
        }

        // Parse using header: 1 to get array of arrays
        const sheetData = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false });

        if (sheetData.length < 3) {
            return res.status(400).json({ success: false, message: "File is empty or missing headers/data rows." });
        }

        const errors = [];
        const attendanceRecords = [];

        // Row 1: Employee Identifiers (starting col index 2, i.e., C)
        const identifiers = sheetData[0];
        // Row 3: Data starts (after headers in Row 2)

        // Fetch all descendants if organizationID is provided
        const descendantIds = await fetchDescendantOrganizationIds(organizationID);
        const allOrgIds = [organizationID, ...descendantIds];

        // Map column index to Employee
        const colToEmployee = new Map(); // colIndex -> EmployeeID

        // Fetch all employees in parent and descendant orgs to match identifiers
        const orgEmployees = await Employee.find({ organizationID: { $in: allOrgIds } }).select("firstname lastname contactnumber email empCode organizationID");

        // Build efficient lookup maps
        const phoneMap = new Map();
        const emailMap = new Map();
        const codeMap = new Map();
        const employeeOrgMap = new Map(); // empId -> organizationID

        orgEmployees.forEach(e => {
            const empIdStr = e._id.toString();
            if (e.contactnumber) phoneMap.set(String(e.contactnumber).trim(), empIdStr);
            if (e.email) emailMap.set(e.email.toLowerCase().trim(), empIdStr);
            if (e.empCode) codeMap.set(e.empCode.toLowerCase().trim(), empIdStr);
            employeeOrgMap.set(empIdStr, e.organizationID);
        });

        // Resolve Employees from Header Row (Index 0)
        for (let i = 2; i < identifiers.length; i += 2) {
            const idVal = identifiers[i];
            if (idVal) {
                const valStr = String(idVal).trim();
                let empId = phoneMap.get(valStr) || emailMap.get(valStr.toLowerCase()) || codeMap.get(valStr.toLowerCase());

                if (empId) {
                    colToEmployee.set(i, empId);
                } else {
                    errors.push(`Column ${i + 1}: Employee with identifier '${valStr}' not found in this organization or its descendants.`);
                }
            }
        }

        if (colToEmployee.size === 0) {
            return res.status(400).json({ success: false, message: "No valid employees identified in the header row (Row 1). Please use Contact Number, Email, or Employee Code." });
        }

        // Iterate Data Rows (Starting Index 2)
        for (let rowIdx = 2; rowIdx < sheetData.length; rowIdx++) {
            const row = sheetData[rowIdx];
            if (!row || row.length === 0) continue;

            const dateVal = row[0];
            if (dateVal === undefined || dateVal === null || dateVal === "") continue; // Skip empty date rows

            // Parse Date
            let recordDate;
            console.log(`[DEBUG] Row ${rowIdx}: Raw DateVal:`, dateVal, "Type:", typeof dateVal);

            if (dateVal instanceof Date) {
                recordDate = dateVal;
                console.log(`[DEBUG] Row ${rowIdx}: Identified as Date Object:`, recordDate.toISOString());
            } else if (typeof dateVal === 'number') {
                // Excel serial date (fallback if cellDates missed it)
                recordDate = new Date(Math.round((dateVal - 25569) * 86400 * 1000));
                console.log(`[DEBUG] Row ${rowIdx}: Parsed from Serial Number:`, recordDate.toISOString());
            } else {
                const dateStr = String(dateVal).trim();

                // Prioritize DD-MM-YYYY or DD/MM/YYYY regex parsing to avoid MM-DD ambiguity
                const parts = dateStr.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);

                if (parts) {
                    // DD-MM-YYYY detected
                    const day = parseInt(parts[1], 10);
                    const month = parseInt(parts[2], 10) - 1; // Months are 0-indexed
                    const year = parseInt(parts[3], 10);
                    recordDate = new Date(year, month, day);
                    console.log(`[DEBUG] Row ${rowIdx}: Parsed from String (Strict DD-MM-YYYY):`, recordDate.toString());
                } else {
                    // Fallback to standard parsing if regex doesn't match
                    recordDate = new Date(dateStr);
                    console.log(`[DEBUG] Row ${rowIdx}: Parsed from String (Standard):`, recordDate.toString());
                }


            }

            if (isNaN(recordDate.getTime())) {
                // Try strict parsing for YYYY-MM-DD if needed, but new Date() covers it usually.
                // If used said "Any format", likely header/text issues. 
                // But let's log error.
                errors.push(`Row ${rowIdx + 1}: Invalid Date '${dateVal}'`);
                continue;
            }

            // Iterate columns for each employee
            colToEmployee.forEach((empId, colIdx) => {
                const arrived = row[colIdx];
                const dept = row[colIdx + 1];

                if (!arrived && !dept) return; // Absent/No Data

                // Calculate status
                let status = "Absent";
                let totalHours = 0;
                let logs = [];

                if (arrived) {
                    status = "Present";

                    // Parse Times
                    // Excel time fraction or string HH:MM
                    const parseTime = (val) => {
                        if (val === undefined || val === null || val === "") return null;
                        const d = new Date(recordDate);

                        // Handle Date objects (often resulting from Excel formulas)
                        if (val instanceof Date) {
                            d.setHours(val.getHours(), val.getMinutes(), val.getSeconds(), 0);
                        } else if (typeof val === 'number') {
                            // Fraction of day
                            const totalSeconds = Math.round(val * 86400);
                            const hours = Math.floor(totalSeconds / 3600);
                            const minutes = Math.floor((totalSeconds % 3600) / 60);
                            d.setHours(hours, minutes, 0, 0);
                        } else if (typeof val === 'string') {
                            // Handle "9:00 AM" or "09:00"
                            const timePart = val.split(" ")[0];
                            const parts = timePart.split(":");
                            if (parts.length >= 2) {
                                let hours = parseInt(parts[0]);
                                const minutes = parseInt(parts[1]);

                                if (val.toLowerCase().includes("pm") && hours < 12) hours += 12;
                                if (val.toLowerCase().includes("am") && hours === 12) hours = 0;

                                d.setHours(hours, minutes, 0, 0);
                            }
                        }
                        return d;
                    };

                    const checkInTime = parseTime(arrived);
                    const checkOutTime = dept ? parseTime(dept) : null;

                    // Normalize Date (Start of Day - NOW UTC NOON)
                    const originalRecordDate = new Date(recordDate);
                    // Ensure we extract the Year/Month/Day from the parsed date in Local Time (if string parsed) or UTC (if serial)
                    // But normalizeDate uses getFullYear/Month/Date which are local. 
                    // If recordDate is 2026-02-02T00:00:00Z (UTC Midnight), local might be Feb 2 05:30. GOOD.
                    // If recordDate is 2026-02-01T18:30:00Z (IST Midnight), local is Feb 2 00:00. GOOD.
                    recordDate = normalizeDate(recordDate);
                    console.log(`[DEBUG] Row ${rowIdx}: Normalized Date. Original:`, originalRecordDate.toString(), "Normalized:", recordDate.toISOString());

                    if (checkInTime && !isNaN(checkInTime.getTime())) {
                        const log = {
                            checkIn: checkInTime,
                            checkOut: (checkOutTime && !isNaN(checkOutTime.getTime())) ? checkOutTime : null,
                            status: (checkOutTime && !isNaN(checkOutTime.getTime())) ? "Completed" : "Active"
                        };

                        // Calculate hours
                        if (log.checkOut) {
                            const diff = log.checkOut - log.checkIn;
                            if (diff > 0) {
                                totalHours = Math.round((diff / (1000 * 60 * 60)) * 100) / 100;
                            }
                        }

                        logs.push(log);
                    }
                }

                if (logs.length > 0) {
                    attendanceRecords.push({
                        updateOne: {
                            filter: { date: normalizeDate(recordDate), employee: empId },
                            update: {
                                $set: {
                                    status: status,
                                    logs: logs,
                                    totalWorkingHours: totalHours,
                                    organizationID: employeeOrgMap.get(empId.toString()) || organizationID,
                                    createdByType: req.AdminId ? "Admin" : "HR",
                                    createdById: req.AdminId || req.HRid
                                }
                            },
                            upsert: true
                        }
                    });
                }
            });
        }

        if (errors.length > 0) {
            return res.status(400).json({
                success: false,
                message: "Validation Failed",
                details: { failed: errors.slice(0, 50).map(e => ({ identifier: "Row", reason: e })), success: [] }
            });
        }

        if (attendanceRecords.length === 0) {
            return res.status(400).json({ success: false, message: "No valid attendance data found to import." });
        }

        // Per-employee summary (name/empCode/dates) so the caller can see exactly who was
        // matched and which dates were touched — a bare row count gives no way to notice a
        // wrong-employee match or confirm the import actually landed.
        const employeeInfoMap = new Map();
        orgEmployees.forEach(e => {
            employeeInfoMap.set(e._id.toString(), {
                name: `${e.firstname || ""} ${e.lastname || ""}`.trim(),
                empCode: e.empCode || null
            });
        });

        const summaryByEmployee = new Map();
        attendanceRecords.forEach(({ updateOne }) => {
            const empId = updateOne.filter.employee.toString();
            const info = employeeInfoMap.get(empId) || { name: "Unknown", empCode: null };
            if (!summaryByEmployee.has(empId)) {
                summaryByEmployee.set(empId, { employeeID: empId, name: info.name, empCode: info.empCode, dates: [] });
            }
            summaryByEmployee.get(empId).dates.push(updateOne.filter.date.toISOString().slice(0, 10));
        });
        const summary = [...summaryByEmployee.values()];

        // Re-verify before overwriting: does any (employee, date) pair in this file already
        // have a saved attendance record? Upserting straight over it (e.g. a re-uploaded
        // file, or a day already covered by biometric sync) is a silent, unrecoverable
        // overwrite. Surface the conflicts and require an explicit confirmation instead —
        // unless the caller already confirmed (resubmission with confirmOverwrite=true).
        const confirmOverwrite = req.body.confirmOverwrite === "true" || req.body.confirmOverwrite === true;
        if (!confirmOverwrite) {
            const pairs = attendanceRecords.map(({ updateOne }) => ({ employee: updateOne.filter.employee, date: updateOne.filter.date }));
            const existing = await Attendance.find({ $or: pairs }).select("employee date logs").lean();
            if (existing.length > 0) {
                const conflicts = existing.map(r => {
                    const info = employeeInfoMap.get(r.employee.toString()) || { name: "Unknown", empCode: null };
                    return {
                        employeeID: r.employee.toString(),
                        name: info.name,
                        empCode: info.empCode,
                        date: r.date.toISOString().slice(0, 10),
                        existingCheckIn: r.logs?.[0]?.checkIn || null,
                        existingCheckOut: r.logs?.[0]?.checkOut || null
                    };
                });
                return res.status(200).json({
                    success: false,
                    requiresConfirmation: true,
                    message: `${conflicts.length} day(s) in this file already have attendance saved. Review before overwriting.`,
                    data: { conflicts, summary }
                });
            }
        }

        const result = await Attendance.bulkWrite(attendanceRecords);

        return res.status(200).json({
            success: true,
            message: `Imported ${result.upsertedCount} new and updated ${result.modifiedCount} existing attendance record(s).`,
            data: { created: result.upsertedCount, updated: result.modifiedCount, matched: result.matchedCount, failed: 0, summary }
        });

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Bulk Import Employee Leave Balances
export const HandleBulkImportLeaveBalances = async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: "No file uploaded" });
        }

        const { organizationID } = req.body;
        if (!organizationID) {
            return res.status(400).json({ success: false, message: "Organization ID is required" });
        }

        // Security check: HR can only import for their org or its descendants
        if (req.HRid && req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            const authorizedOrgIds = [...(await resolveScopedOrgIds(req))];
            if (!authorizedOrgIds.includes(String(organizationID))) {
                return res.status(403).json({ success: false, message: "Unauthorized: You can only import for your organization or its descendants." });
            }
        }

        const buffer = req.file.buffer;
        const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true, cellFormula: false });
        const sheetName = workbook.SheetNames[0];
        const sheet = workbook.Sheets[sheetName];

        if (!sheet) {
            return res.status(400).json({ success: false, message: "No valid sheet found in file." });
        }

        // Parse with header: 1 to get transpose-friendly format
        const sheetData = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false });

        if (sheetData.length < 2) {
            return res.status(400).json({ success: false, message: "File is empty or missing data." });
        }

        // Row 1: Employee Identifiers (Contact Numbers) starting from Column B (index 1)
        const identifiersRaw = sheetData[0] || [];
        const contactNumbers = identifiersRaw.slice(1).map(id => String(id).trim()).filter(id => id && id !== "null" && id !== "undefined");

        if (contactNumbers.length === 0) {
            return res.status(400).json({ success: false, message: "No employee contact numbers found in the first row." });
        }

        // Fetch all descendants if organizationID is provided
        const descendantIds = await fetchDescendantOrganizationIds(organizationID);
        const allOrgIds = [organizationID, ...descendantIds];

        // 1. Validate all employees exist (across hierarchy)
        const employees = await Employee.find({
            organizationID: { $in: allOrgIds },
            contactnumber: { $in: contactNumbers }
        }).select("contactnumber _id leaveBalance");

        const foundContacts = new Set(employees.map(e => String(e.contactnumber).trim()));
        const missingContacts = contactNumbers.filter(cn => !foundContacts.has(cn));

        if (missingContacts.length > 0) {
            return res.status(400).json({
                success: false,
                message: "Import Aborted: Some employees are not registered in the system or are outside your authorized organization hierarchy.",
                details: {
                    missingEmployees: missingContacts,
                    message: "All employees listed in the file must be registered before importing leave balances."
                }
            });
        }

        // 2. Fetch all leave types for this org, its descendants, ancestors, and system defaults
        const leaveAncestorIds = await fetchAncestorOrganizationIds(organizationID)
        const leaveTypeOrgScope = [...new Set([...allOrgIds.map(id => id.toString()), ...leaveAncestorIds.map(id => id.toString())])]

        const leaveTypes = await LeaveType.find({
            $or: [{ organizationID: { $in: leaveTypeOrgScope } }, { isSystemDefault: true }]
        }).select("name _id");

        const leaveTypeMap = new Map();
        leaveTypes.forEach(lt => leaveTypeMap.set(normalizeKey(lt.name), lt._id));

        // 3. Process Leave types from Row 2 onwards
        const updateOps = [];
        const skippedLeaveTypes = [];
        const colToEmployee = new Map(); // colIndex -> Employee Doc

        // Map Column Index to Employee ID
        identifiersRaw.forEach((id, idx) => {
            if (idx === 0) return; // Skip "Leave Type" column
            const cleanId = String(id).trim();
            const emp = employees.find(e => String(e.contactnumber).trim() === cleanId);
            if (emp) colToEmployee.set(idx, emp);
        });

        // Track changes per employee to perform grouped updates
        const employeeBalances = new Map(); // EmployeeID -> [{leaveType, balance}]

        for (let rowIdx = 1; rowIdx < sheetData.length; rowIdx++) {
            const row = sheetData[rowIdx];
            if (!row || row.length === 0) continue;

            let rowLabel = String(row[0]).trim();
            if (!rowLabel || rowLabel.toLowerCase().includes("total")) continue; // Skip empty or total rows

            let importType = "taken"; // Default
            if (rowLabel.toLowerCase().includes("(balance)")) {
                // "(Balance)" rows set openingBalance — the carry-forward / onboarding allocation.
                // The legacy `balance` field (import snapshot) is no longer used in calculations.
                importType = "openingBalance";
                rowLabel = rowLabel.replace(/\(balance\)/i, "").trim();
            } else if (rowLabel.toLowerCase().includes("(taken)")) {
                importType = "taken";
                rowLabel = rowLabel.replace(/\(taken\)/i, "").trim();
            } else if (rowLabel.toLowerCase().includes("(encashed)")) {
                // "(Encashed)" rows set encashedDays for this type/period.
                importType = "encashedDays";
                rowLabel = rowLabel.replace(/\(encashed\)/i, "").trim();
            }

            const leaveTypeId = leaveTypeMap.get(normalizeKey(rowLabel));
            if (!leaveTypeId) {
                skippedLeaveTypes.push(rowLabel);
                continue;
            }

            // Iterate through employee columns for this leave type
            for (let colIdx = 1; colIdx < row.length; colIdx++) {
                const emp = colToEmployee.get(colIdx);
                if (!emp) continue;

                let value = parseFloat(row[colIdx]);
                if (isNaN(value)) {
                    // Try handling '-' or empty as 0
                    const rawVal = String(row[colIdx]).trim();
                    if (rawVal === '-' || rawVal === '') value = 0;
                    else continue; // Skip invalid numbers
                }

                if (!employeeBalances.has(emp._id.toString())) {
                    employeeBalances.set(emp._id.toString(), [...(emp.leaveBalance || [])]);
                }

                const balances = employeeBalances.get(emp._id.toString());
                const existingIdx = balances.findIndex(b => b.leaveType.toString() === leaveTypeId.toString());

                if (existingIdx !== -1) {
                    balances[existingIdx][importType] = value;
                } else {
                    const newEntry = { leaveType: leaveTypeId, openingBalance: 0, balance: 0, taken: 0, encashedDays: 0 };
                    newEntry[importType] = value;
                    balances.push(newEntry);
                }
            }
        }

        // Prepare bulk write operations
        employeeBalances.forEach((balances, empId) => {
            updateOps.push({
                updateOne: {
                    filter: { _id: empId },
                    update: { $set: { leaveBalance: balances } }
                }
            });
        });

        if (updateOps.length === 0) {
            return res.status(400).json({ success: false, message: "No valid leave balance data found to import." });
        }

        await Employee.bulkWrite(updateOps);

        // This import writes straight into Employee.leaveBalance (openingBalance/taken/
        // encashedDays) with no LeaveAdjustment audit event — previously untraceable who
        // set a given employee's opening balance. organizationID is passed explicitly
        // since Admin callers have no req.ORGID (see feedback_admin_no_orgid).
        logAction(req, "BULK_IMPORT", "LeaveBalance", null, "Employee", {},
            { employeesAffected: updateOps.length, skippedLeaveTypes },
            `Bulk-imported leave balances for ${updateOps.length} employee(s)${skippedLeaveTypes.length > 0 ? `, ${skippedLeaveTypes.length} leave type(s) skipped` : ""}`,
            { organizationID });

        const responsePayload = {
            success: true,
            message: `Successfully updated leave balances for ${updateOps.length} employees.`,
            count: updateOps.length
        };

        if (skippedLeaveTypes.length > 0) {
            responsePayload.warnings = {
                skippedLeaveTypes,
                message: `${skippedLeaveTypes.length} leave type(s) in the file were not found in the system and were skipped.`
            };
        }

        return res.status(200).json(responsePayload);

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Bulk Import Salaries from Excel
export const HandleBulkImportSalaries = async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: "No file uploaded" });
        }

        const { organizationID } = req.body;
        if (!organizationID) {
            return res.status(400).json({ success: false, message: "Organization ID is required" });
        }

        // Security check: HR can only import for their org or its descendants
        if (req.HRid && req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            const authorizedOrgIds = [...(await resolveScopedOrgIds(req))];
            if (!authorizedOrgIds.includes(String(organizationID))) {
                return res.status(403).json({ success: false, message: "Unauthorized: You can only import for your organization or its descendants." });
            }
        }

        const buffer = req.file.buffer;
        const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true, cellFormula: false });

        // Use first sheet
        const sheetName = workbook.SheetNames[0];
        const sheet = workbook.Sheets[sheetName];
        if (!sheet) {
            return res.status(400).json({ success: false, message: "No valid sheet found in the uploaded file." });
        }

        // Parse as array of arrays (row-major)
        const sheetData = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false });

        // Strip empty rows
        const nonEmptyRows = sheetData.filter(r => Array.isArray(r) && r.some(c => c !== undefined && c !== null && String(c).trim() !== ''));

        if (!nonEmptyRows || nonEmptyRows.length < 2) {
            return res.status(400).json({ success: false, message: "File is empty or has no data rows (need at least a header + 1 employee row)." });
        }

        // ── Row 1: column headers ──────────────────────────────────────
        // Col 0 = "Employee" (identifier column)
        // Col 1..N = salary set names or special keys (currency, status, month, year)
        const headerRow = nonEmptyRows[0].map(h => (h !== undefined && h !== null) ? String(h).trim() : "");

        if (!headerRow[0]) {
            return res.status(400).json({ success: false, message: "Row 1, Column A must be 'Employee' (the identifier column header)." });
        }

        // ── Fetch org's salary sets (self + ancestors + system defaults) ──
        const salaryAncestorIds = await fetchAncestorOrganizationIds(organizationID)
        const salaryOrgScope = [organizationID.toString(), ...salaryAncestorIds.map(id => id.toString())]

        const orgSalarySets = await SalarySet.find({
            $or: [
                { organizationID: { $in: salaryOrgScope } },
                { isSystemDefault: true }
            ],
            isActive: true
        }).select("name type calcType defaultValue _id baseComponents formulaConfig");

        const salarySetNameMap = new Map(); // normalized name -> salarySet doc
        orgSalarySets.forEach(ss => {
            salarySetNameMap.set(normalizeKey(ss.name), ss);
        });

        const orgSalarySetNames = orgSalarySets.map(ss => ss.name);

        // ── Map each column index to its role ─────────────────────────
        const SPECIAL_KEYS = new Set(["month", "year", "currency", "status"]);
        const colMeta = []; // index -> { type: 'employee'|'salarySet'|'special'|'skip', ... }

        colMeta[0] = { type: 'employee' }; // col 0 always = employee identifier

        for (let ci = 1; ci < headerRow.length; ci++) {
            const hdr = headerRow[ci];
            if (!hdr) { colMeta[ci] = { type: 'skip' }; continue; }
            const hdrLower = normalizeKey(hdr);
            if (SPECIAL_KEYS.has(hdrLower)) {
                colMeta[ci] = { type: 'special', key: hdrLower };
            } else {
                const ssDoc = salarySetNameMap.get(hdrLower);
                if (ssDoc) {
                    colMeta[ci] = { type: 'salarySet', ssDoc };
                } else {
                    colMeta[ci] = { type: 'skip' }; // unknown column — skip gracefully
                }
            }
        }

        // Check that we have at least one salary set column
        const hasSalarySetCols = colMeta.some(c => c && c.type === 'salarySet');
        if (!hasSalarySetCols) {
            return res.status(400).json({
                success: false,
                message: "No recognized salary set columns found in Row 1.",
                details: {
                    orgSalarySets: orgSalarySetNames,
                    uploadedHeaders: headerRow.slice(1),
                    hint: `Column headers must exactly match one of: ${orgSalarySetNames.join(", ")}`
                }
            });
        }

        // ── Fetch descendant orgs to allow Parent-level imports ────────
        const descendantIds = await fetchDescendantOrganizationIds(organizationID);
        const allOrgIdsString = [organizationID.toString(), ...descendantIds.map(id => id.toString())];
        const allOrgIds = [...new Set(allOrgIdsString)].map(id => new mongoose.Types.ObjectId(id));

        // ── Fetch org employees ────────────────────────────────────────
        const orgEmployees = await Employee.find({ organizationID: { $in: allOrgIds } }).select("firstname lastname contactnumber email empCode _id organizationID");

        const phoneMap = new Map();
        const emailMap = new Map();
        const codeMap = new Map();
        orgEmployees.forEach(e => {
            if (e.contactnumber) phoneMap.set(String(e.contactnumber).trim(), e);
            if (e.email) emailMap.set(e.email.toLowerCase().trim(), e);
            if (e.empCode) codeMap.set(e.empCode.toLowerCase().trim(), e);
        });

        // ── Process each data row (index 1 onwards in nonEmptyRows) ───
        const employeeData = new Map(); // empId -> entry
        const unmatchedIdentifiers = [];

        for (let ri = 1; ri < nonEmptyRows.length; ri++) {
            const row = nonEmptyRows[ri];

            // Col 0 = employee identifier
            const identifierRaw = row[0] !== undefined && row[0] !== null ? String(row[0]).trim() : "";
            if (!identifierRaw) continue; // blank row — skip

            // Robustness: Ignore rows that are clearly instructions or notes
            const lowerIdentifier = identifierRaw.toLowerCase();
            if (lowerIdentifier.startsWith("note:") ||
                lowerIdentifier.startsWith("notes:") ||
                lowerIdentifier.startsWith("instruction:") ||
                lowerIdentifier.startsWith("instructions:") ||
                lowerIdentifier.startsWith("*") ||
                lowerIdentifier.includes("please do not")) {
                continue;
            }

            // Resolve employee
            const emp = phoneMap.get(identifierRaw)
                || emailMap.get(identifierRaw.toLowerCase())
                || codeMap.get(identifierRaw.toLowerCase());

            if (!emp) {
                // Final check: if it's very long or contains many spaces, it's likely a sentence/note, not an ID
                if (identifierRaw.length > 50 || identifierRaw.split(" ").length > 3) {
                    continue;
                }
                unmatchedIdentifiers.push(identifierRaw);
                continue;
            }

            const empKey = emp._id.toString();
            if (!employeeData.has(empKey)) {
                employeeData.set(empKey, {
                    employeeDoc: emp,
                    salarySets: [],
                    month: null,
                    year: null,
                    currency: "INR",
                    status: "Pending"
                });
            }

            const entry = employeeData.get(empKey);

            // Process remaining columns
            for (let ci = 1; ci < headerRow.length; ci++) {
                const meta = colMeta[ci];
                if (!meta || meta.type === 'skip') continue;

                const rawVal = row[ci];
                if (rawVal === undefined || rawVal === null || String(rawVal).trim() === '') continue;
                const valStr = String(rawVal).trim();

                if (meta.type === 'special') {
                    if (meta.key === 'month') entry.month = parseInt(valStr, 10) || entry.month;
                    else if (meta.key === 'year') entry.year = parseInt(valStr, 10) || entry.year;
                    else if (meta.key === 'currency') entry.currency = valStr;
                    else if (meta.key === 'status') entry.status = valStr;
                } else if (meta.type === 'salarySet') {
                    const amount = parseFloat(valStr);
                    if (!isNaN(amount)) {
                        entry.salarySets.push({
                            set: meta.ssDoc._id,
                            value: amount,
                            amount: amount,
                            _type: meta.ssDoc.type
                        });
                    }
                }
            }
        }

        if (unmatchedIdentifiers.length > 0) {
            return res.status(400).json({
                success: false,
                message: "Some employee identifiers in the file were not found in your organization.",
                details: {
                    unmatchedEmployees: unmatchedIdentifiers,
                    hint: "Use Contact Number, Email, or Employee Code exactly as registered."
                }
            });
        }

        if (employeeData.size === 0) {
            return res.status(400).json({ success: false, message: "No valid employee rows found in the file." });
        }

        // ── Build bulkWrite operations ─────────────────────────────────
        const bulkOps = [];

        for (const [, empEntry] of employeeData) {
            const { employeeDoc, salarySets, month, year, currency, status } = empEntry;

            if (salarySets.length === 0) continue; // Skip if no salary data

            // ── Formula Support: Merge all Formula-based components for this org ──
            const formulaSets = orgSalarySets.filter(ss => ss.calcType === 'Formula');
            const inputSetsForEngine = [...salarySets];

            // Add any formula sets that weren't in the Excel row
            for (const fSet of formulaSets) {
                if (!inputSetsForEngine.some(s => s.set.toString() === fSet._id.toString())) {
                    inputSetsForEngine.push({ set: fSet._id, value: 0 });
                }
            }

            // Run calculation engine
            const calculatedResult = calculateSalaryStructure(
                inputSetsForEngine,
                orgSalarySets,
                { treatAllAsAbsolute: true } // Since Excel provides the absolute amount for Master
            );

            const { basicpay, bonuses, deductions, netpay, usedSets } = calculatedResult;

            // Use the employee's exact organization ID, even if they belong to a descendant
            const targetOrgId = employeeDoc.organizationID || organizationID;

            const filter = {
                employee: employeeDoc._id,
                organizationID: targetOrgId
            };

            // If month and year are present, scope to that period
            if (month) filter.month = month;
            if (year) filter.year = year;

            bulkOps.push({
                updateOne: {
                    filter,
                    update: {
                        $set: {
                            basicpay,
                            bonuses,
                            deductions,
                            netpay,
                            currency: currency || "INR",
                            status: status || "Pending",
                            salarySets: usedSets,
                            organizationID: targetOrgId,
                            ...(month ? { month } : {}),
                            ...(year ? { year } : {})
                        }
                    },
                    upsert: true
                }
            });
        }

        if (bulkOps.length === 0) {
            return res.status(400).json({ success: false, message: "No valid salary data found in the file." });
        }

        await Salary.bulkWrite(bulkOps);

        return res.status(200).json({
            success: true,
            message: `Successfully imported salaries for ${bulkOps.length} employee(s).`,
            count: bulkOps.length
        });

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Bulk Import Incentives from Excel
export const HandleBulkImportIncentives = async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: "No file uploaded" });
        }

        const { organizationID, month, year } = req.body;
        if (!organizationID || !month || !year) {
            return res.status(400).json({ success: false, message: "OrganizationID, month, and year are required" });
        }

        // Security check: HR can only import for their org or its descendants
        if (req.HRid && req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see resolveScopedOrgIds.
            const authorizedOrgIds = [...(await resolveScopedOrgIds(req))];
            if (!authorizedOrgIds.includes(String(organizationID))) {
                return res.status(403).json({ success: false, message: "Unauthorized: You can only import for your organization or its descendants." });
            }
        }

        const buffer = req.file.buffer;
        const workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true, cellFormula: false });
        const sheetName = workbook.SheetNames[0];
        const sheet = workbook.Sheets[sheetName];

        if (!sheet) {
            return res.status(400).json({ success: false, message: "No valid sheet found" });
        }

        const sheetData = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: "" });
        if (sheetData.length < 2) {
            return res.status(400).json({ success: false, message: "Sheet is empty or missing headers" });
        }

        const headers = sheetData[0].map(h => String(h).trim().toLowerCase());
        const rows = sheetData.slice(1).filter(r => r && r.some(c => c !== undefined && c !== null && String(c).trim() !== ''));

        // Find index strictly for Contact (Employee Number/Contact) and Amount
        // Added 'identifier' to support the common template header
        const contactIdx = headers.findIndex(h => h.includes('contact') || h.includes('phone') || h.includes('number') || h.includes('identifier'));
        const amountIdx = headers.findIndex(h => h.includes('amount') || h.includes('incentive'));
        const remarkIdx = headers.findIndex(h => h.includes('remark') || h.includes('note'));
        // NEW: optional "type" column — if omitted, every row defaults to "Other" (seeded system default)
        const typeIdx = headers.findIndex(h => h === 'type' || h.endsWith(' type') || h.includes('category'));

        if (contactIdx === -1 || amountIdx === -1) {
            return res.status(400).json({
                success: false,
                message: "Required columns not found. Please ensure your sheet has 'Contact Number' and 'Amount' columns."
            });
        }

        // Pre-fetch active IncentiveTypes visible to this org (system defaults + org-scoped)
        const { IncentiveType } = await import("../models/IncentiveType.model.js");
        const activeTypes = await IncentiveType.find({
            isActive: true,
            $or: [{ organizationID }, { isSystemDefault: true }]
        }).select('name isTaxable').lean();
        const typeByName = new Map(activeTypes.map(t => [normalizeKey(t.name), t]));
        // Ensure "Other" exists as a safety net for rows with no explicit type
        if (!typeByName.has('other')) {
            const other = await IncentiveType.findOne({ name: 'Other', isSystemDefault: true }).lean();
            if (other) typeByName.set('other', other);
        }

        // ── Phase 1: Strict Validation (All-or-None) ──────────────
        const validatedRecords = [];
        const errors = [];

        // Fetch hierarchy coverage
        const descendantIds = (organizationID && organizationID !== "all") ? await fetchDescendantOrganizationIds(organizationID) : [];
        const allOrgIds = (organizationID && organizationID !== "all") ? [organizationID, ...descendantIds] : [];

        for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const rawContact = String(row[contactIdx] || "").trim();
            const rawAmount = String(row[amountIdx] || "").trim();
            const rowNum = i + 2;

            if (!rawContact) {
                errors.push(`Row ${rowNum}: Contact Number is missing`);
                continue;
            }

            // Normalize Contact (extract digits only)
            const cleanContact = rawContact.replace(/\D/g, "");

            // Clean Amount String (strip ₹, $, commas, spaces)
            const cleanAmountStr = rawAmount.replace(/[₹$,\s]/g, "");
            const amount = parseFloat(cleanAmountStr);

            if (isNaN(amount) || amount <= 0) {
                errors.push(`Row ${rowNum}: Amount must be a positive number, got "${rawAmount}"`);
                continue;
            }

            // Strict lookup by contact number across hierarchy
            const employee = await Employee.findOne({
                organizationID: { $in: allOrgIds },
                contactnumber: cleanContact
            }).select("_id firstname lastname organizationID");

            if (!employee) {
                errors.push(`Row ${rowNum}: Employee with contact "${rawContact}" not found in this organization or its descendants.`);
                continue;
            }

            // Resolve incentive type — default "Other" when column is absent/empty
            const rawType = typeIdx !== -1 ? String(row[typeIdx] || "").trim() : "";
            const typeName = rawType || "Other";
            const typeRecord = typeByName.get(normalizeKey(typeName));
            if (!typeRecord) {
                errors.push(`Row ${rowNum}: Unknown incentive type "${typeName}". Add it via Incentive Types page first, or leave the column empty to default to "Other".`);
                continue;
            }

            validatedRecords.push({
                employeeID: employee._id,
                amount,
                remarks: remarkIdx !== -1 ? String(row[remarkIdx] || "").trim() : "",
                incentiveTypeName: typeRecord.name
            });
        }

        // Abort if ANY errors found
        if (errors.length > 0) {
            return res.status(400).json({
                success: false,
                message: "Import Aborted: Validation failed for one or more rows.",
                details: {
                    failed: errors,
                    totalErrors: errors.length,
                    guidance: "Please fix all errors listed above and re-upload the file. No data has been imported."
                }
            });
        }

        if (validatedRecords.length === 0) {
            return res.status(400).json({ success: false, message: "No data rows found to import." });
        }

        // ── Phase 2: Execution ────────────
        // Delegate the actual write to the SAME core the bulk-grid endpoint (POST /incentive/bulk)
        // uses (createIncentivesForType, Incentive.controller.js) instead of hand-writing the
        // bulkWrite here — this used to be a separate implementation that silently dropped the
        // `direction` field (flipping debit-type incentives into credits) and skipped the
        // amount>0 check. Group by type since the shared core writes one type per call; a sheet
        // may legitimately mix types across rows.
        const byType = new Map();
        for (const rec of validatedRecords) {
            if (!byType.has(rec.incentiveTypeName)) byType.set(rec.incentiveTypeName, []);
            byType.get(rec.incentiveTypeName).push({ employeeID: rec.employeeID, amount: rec.amount, remarks: rec.remarks });
        }

        let importedCount = 0;
        const groupErrors = [];
        for (const [typeName, rows] of byType) {
            const { error, results } = await createIncentivesForType({ incentiveTypeName: typeName, month, year, rows, skipExisting: false, req });
            if (error) {
                groupErrors.push(`${typeName}: ${error}`);
                continue;
            }
            importedCount += results.created + results.updated;
        }

        if (groupErrors.length > 0 && importedCount === 0) {
            return res.status(400).json({ success: false, message: "Import failed", details: { failed: groupErrors, totalErrors: groupErrors.length } });
        }

        return res.status(200).json({
            success: true,
            message: `Successfully imported ${importedCount} incentive(s).`,
            data: { importedCount }
        });

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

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
                items: [{ key: 'dashboard', label: 'Dashboard', visible: true, pinned: false, order: 0 }]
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
            {
                key: 'core-hr', label: 'Core HR', visible: true, order: 1,
                children: [
                    {
                        key: 'employees', label: 'Employee Directory', visible: true, order: 0,
                        children: [
                            { key: 'employees', label: 'Employees', visible: true, pinned: false, order: 0 },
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
                            { key: 'appraisal-reports', label: 'Reports', visible: true, pinned: false, order: 3 },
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
                items: [{ key: 'dashboard', label: 'Dashboard', visible: true, pinned: false, order: 0 }]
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
            {
                key: 'core-hr', label: 'Core HR', visible: true, order: 1,
                children: [
                    {
                        key: 'employees', label: 'Employee Directory', visible: true, order: 0,
                        children: [
                            { key: 'employees', label: 'Employees', visible: true, pinned: false, order: 0 },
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
                            { key: 'appraisal-reports', label: 'Reports', visible: true, pinned: false, order: 3 },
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
                items: [{ key: 'dashboard', label: 'Dashboard', visible: true, pinned: false, order: 0 }]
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
            {
                key: 'core-hr', label: 'Core HR', visible: true, order: 1,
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
                            { key: 'team-reimbursements', label: 'Team Reimbursements', visible: true, pinned: false, order: 5 },
                            { key: 'team-resignations', label: 'Team Resignations', visible: true, pinned: false, order: 6 },
                        ]
                    },
                ]
            },
            {
                key: 'time-leave', label: 'Time & Leave', visible: true, order: 2,
                children: [
                    {
                        key: 'team-approvals', label: 'Approvals', visible: true, order: 0,
                        children: [
                            { key: 'team-leaves', label: 'Team Leaves', visible: true, pinned: false, order: 0 },
                            { key: 'attd-approvals', label: 'Attd Approvals', visible: true, pinned: false, order: 1 },
                            { key: 'team-comp-off', label: 'Team Comp-Off', visible: true, pinned: false, order: 2 },
                            { key: 'team-wfh-od', label: 'Team WFH / OD', visible: true, pinned: false, order: 3 },
                            { key: 'regularization-requests', label: 'Regularization', visible: true, pinned: false, order: 4 },
                            { key: 'approvals', label: 'Approval Inbox', visible: true, pinned: false, order: 5 },
                        ]
                    },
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
                            { key: 'sidebar-config', label: 'Sidebar Config', visible: true, pinned: false, order: 0 },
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
            return res.status(200).json({ success: true, data: defaultData, isDefault: true, reset: true })
        }

        // Own org tree's override first; fall back to the global/platform template.
        let config = await SidebarConfig.findOne({ role, organizationID: orgScopeId });
        if (!config && orgScopeId) {
            config = await SidebarConfig.findOne({ role, organizationID: null });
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
            return res.status(200).json({ success: true, data: defaultData, isDefault: true });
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
                toParent.children.push(node);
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

            return res.status(200).json({ success: true, data: mergedConfig, isDefault: false });
        }

        // Fallback: role has no default tree (shouldn't happen for known roles, but guard it)
        const platform = req.query.platform;
        let fallbackData = config.toObject ? config.toObject() : { ...config };
        fallbackData.sidebarTree = finalizeTree(fallbackData.sidebarTree || [], platform);
        return res.status(200).json({ success: true, data: fallbackData, isDefault: false });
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

        const updated = await SidebarConfig.findOneAndUpdate(
            { role, organizationID: orgScopeId },
            { $set: { role, organizationID: orgScopeId, defaultPage, defaultSidebarMode, sidebarTree, customLinks } },
            { new: true, upsert: true, runValidators: true }
        );

        logAction(req, 'UPDATE', 'SidebarConfig', updated._id, 'SidebarConfig', null, updated.toObject(), `Sidebar Config Updated for role: ${role}${orgScopeId ? ` (org tree: ${orgScopeId})` : ' (global template)'}`);

        return res.status(200).json({ success: true, message: `Sidebar config for ${role} saved successfully`, data: updated });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ─── Employee Code Configuration ────────────────────────────────────────────

export const HandleGetEmpCodeConfig = async (req, res) => {
    const { organizationID } = req.params;
    try {
        const org = await Organization.findById(organizationID).select('name empCodeConfig').lean();
        if (!org) return res.status(404).json({ success: false, message: "Organization not found" });
        return res.status(200).json({ success: true, empCodeConfig: org.empCodeConfig || null });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

export const HandleUpdateEmpCodeConfig = async (req, res) => {
    const { organizationID } = req.params;
    const { segments, separator, sequencePadLength, sequenceStartFrom, sequenceScope } = req.body;
    try {
        if (!segments || !Array.isArray(segments) || segments.length === 0) {
            return res.status(400).json({ success: false, message: "segments array is required" });
        }
        const seqCount = segments.filter(s => s.segmentType === 'sequence').length;
        if (seqCount !== 1) {
            return res.status(400).json({ success: false, message: "Exactly one 'sequence' segment is required" });
        }
        if (!(await guardOrgScope(req, res, organizationID))) return

        const org = await Organization.findByIdAndUpdate(
            organizationID,
            { empCodeConfig: { segments, separator, sequencePadLength, sequenceStartFrom, sequenceScope } },
            { new: true, runValidators: true }
        ).select('name empCodeConfig');

        if (!org) return res.status(404).json({ success: false, message: "Organization not found" });

        logAction(req, 'UPDATE', 'Organization', org._id, 'Organization', null, { empCodeConfig: org.empCodeConfig }, `EmpCode config updated for org: ${org.name}`);
        return res.status(200).json({ success: true, empCodeConfig: org.empCodeConfig });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

export const HandlePreviewEmpCode = async (req, res) => {
    const { organizationID } = req.params;
    const { departmentId, designationId } = req.query;
    try {
        const preview = await generateEmployeeCode(organizationID, { departmentId, designationId });
        return res.status(200).json({ success: true, preview });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// Dry-run: compute old→new codes for every existing employee under the posted (unsaved)
// config, WITHOUT writing anything. Powers the "review changes" confirm step.
export const HandleRenumberEmpCodePreview = async (req, res) => {
    const { organizationID } = req.params;
    const { segments, separator, sequencePadLength, sequenceStartFrom, sequenceScope } = req.body;
    try {
        const config = (Array.isArray(segments) && segments.length)
            ? { segments, separator, sequencePadLength, sequenceStartFrom, sequenceScope }
            : null;
        const result = await renumberOrganizationEmployees(organizationID, { config, dryRun: true });
        return res.status(200).json({ success: true, ...result });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// Group-wide format collision check. Given a candidate config for one or more target orgs,
// checks whether it would produce codes identical to any OTHER company in the same group
// (root + all descendants). Returns whether the group enforces uniqueness + any clashes.
export const HandleGroupEmpCodeCollisionCheck = async (req, res) => {
    const { organizationID } = req.params;
    const { segments, separator, sequencePadLength, sequenceStartFrom, sequenceScope, targetOrgIds } = req.body;
    try {
        const candidate = (Array.isArray(segments) && segments.length)
            ? { segments, separator, sequencePadLength, sequenceStartFrom, sequenceScope }
            : null;
        if (!candidate) {
            return res.status(400).json({ success: false, message: "segments array is required" });
        }

        const enforced = await resolveInheritedOrgFlag(organizationID, 'enforceGroupUniqueEmpCodes', false);
        const treeIds = (await fetchEntireTreeIds(organizationID)).map(String);

        // Standalone (no group) → nothing to clash with.
        if (treeIds.length <= 1) {
            return res.status(200).json({ success: true, enforced, isGroup: false, clashes: [] });
        }

        const targets = new Set((Array.isArray(targetOrgIds) && targetOrgIds.length ? targetOrgIds : [organizationID]).map(String));
        const orgs = await Organization.find({ _id: { $in: treeIds } }).select('name empCodeConfig').lean();

        // Sample code per org: candidate config for targets, saved config for the rest.
        const sampleToOrgs = new Map();
        for (const o of orgs) {
            const cfg = targets.has(String(o._id)) ? candidate : o.empCodeConfig;
            const sample = buildSampleCode(cfg, { orgName: o.name });
            if (!sampleToOrgs.has(sample)) sampleToOrgs.set(sample, []);
            sampleToOrgs.get(sample).push({ id: String(o._id), name: o.name });
        }

        const clashes = [...sampleToOrgs.entries()]
            .filter(([, list]) => list.length > 1)
            .map(([code, list]) => ({ code, orgs: list }));

        return res.status(200).json({ success: true, enforced, isGroup: true, clashes });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// Read-only audit: find employee codes shared across MORE THAN ONE company in the group
// (root + all descendants). Runs regardless of the enforcement flag — surfaces legacy dupes.
export const HandleEmpCodeAudit = async (req, res) => {
    const { organizationID } = req.params;
    try {
        const treeIds = (await fetchEntireTreeIds(organizationID)).map(String);
        const enforced = await resolveInheritedOrgFlag(organizationID, 'enforceGroupUniqueEmpCodes', false);

        if (treeIds.length <= 1) {
            return res.status(200).json({ success: true, isGroup: false, enforced, totalDuplicateCodes: 0, clusters: [] });
        }

        const emps = await Employee.find({
            organizationID: { $in: treeIds },
            empCode: { $exists: true, $nin: [null, ''] }
        }).select('firstname lastname empCode organizationID status').lean();

        const orgs = await Organization.find({ _id: { $in: treeIds } }).select('name').lean();
        const orgNameById = new Map(orgs.map(o => [String(o._id), o.name]));

        // Bucket by code; a code spanning >1 distinct org is a cross-company clash.
        // (Same-org duplicates can't exist — the {organizationID, empCode} unique index blocks them.)
        const byCode = new Map();
        for (const e of emps) {
            if (!byCode.has(e.empCode)) byCode.set(e.empCode, []);
            byCode.get(e.empCode).push(e);
        }

        const clusters = [];
        for (const [code, list] of byCode.entries()) {
            const orgIds = [...new Set(list.map(e => String(e.organizationID)))];
            if (orgIds.length < 2) continue;
            clusters.push({
                code,
                orgCount: orgIds.length,
                employeeCount: list.length,
                orgs: orgIds.map(oid => ({
                    id: oid,
                    name: orgNameById.get(oid) || 'Unknown',
                    employees: list
                        .filter(e => String(e.organizationID) === oid)
                        .map(e => ({ id: String(e._id), name: `${e.firstname || ''} ${e.lastname || ''}`.trim(), status: e.status }))
                }))
            });
        }
        clusters.sort((a, b) => b.employeeCount - a.employeeCount);

        return res.status(200).json({ success: true, isGroup: true, enforced, totalDuplicateCodes: clusters.length, clusters });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// Save the config AND renumber existing employees to match it (two-phase, collision-safe).
export const HandleRenumberEmpCodeApply = async (req, res) => {
    const { organizationID } = req.params;
    const { segments, separator, sequencePadLength, sequenceStartFrom, sequenceScope } = req.body;
    try {
        if (!Array.isArray(segments) || !segments.length) {
            return res.status(400).json({ success: false, message: "segments array is required" });
        }
        if (segments.filter(s => s.segmentType === 'sequence').length !== 1) {
            return res.status(400).json({ success: false, message: "Exactly one 'sequence' segment is required" });
        }
        if (!(await guardOrgScope(req, res, organizationID))) return
        const config = { segments, separator, sequencePadLength, sequenceStartFrom, sequenceScope };

        const org = await Organization.findByIdAndUpdate(
            organizationID,
            { empCodeConfig: config },
            { new: true, runValidators: true }
        ).select('name empCodeConfig');
        if (!org) return res.status(404).json({ success: false, message: "Organization not found" });

        const result = await renumberOrganizationEmployees(organizationID, { config, dryRun: false });

        logAction(req, 'UPDATE', 'Organization', org._id, 'Organization', null,
            { empCodeConfig: org.empCodeConfig, renumbered: result.changed },
            `EmpCode config saved + ${result.changed} of ${result.total} employees renumbered for org: ${org.name}`);

        return res.status(200).json({ success: true, empCodeConfig: org.empCodeConfig, ...result });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message });
    }
};

// ─── Tenant Resolution (Public — no auth) ────────────────────────────────────
// Used by mobile app login screen: user enters Company Code → app fetches org info
export const HandleGetOrgByTenantCode = async (req, res) => {
    try {
        const { tenantCode } = req.params
        if (!tenantCode) {
            return res.status(400).json({ success: false, message: "Tenant code is required" })
        }

        const org = await Organization.findOne({ tenantCode: tenantCode.toUpperCase().trim() })
            .select("_id name logo status plan isRootOrg OrganizationMail")

        if (!org) {
            return res.status(404).json({ success: false, message: "No organization found with this company code." })
        }

        if (org.status === 'Suspended') {
            return res.status(403).json({
                success: false,
                code: 'ORG_SUSPENDED',
                message: "This organization account is currently suspended. Please contact support."
            })
        }

        if (org.status === 'Expired') {
            return res.status(403).json({
                success: false,
                code: 'ORG_EXPIRED',
                message: "This organization's subscription has expired. Please contact your administrator."
            })
        }

        return res.status(200).json({
            success: true,
            data: {
                orgId: org._id,
                name: org.name,
                logo: org.logo,
                status: org.status,
                plan: org.plan
            }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// ─── Subscription / Status Update (Admin only) ────────────────────────────────
// SAINT super-admin uses this to change plan, status, seat limits, dates, and hierarchy depth per client
export const HandleUpdateOrgSubscription = async (req, res) => {
    try {
        const { organizationID } = req.params
        const {
            status, plan, maxEmployees,
            trialEndsAt, subscriptionExpiresAt,
            suspensionPolicy, maxHierarchyDepth, maxGroupCompanies, isRootOrg
        } = req.body

        const update = {}

        if (status !== undefined) {
            if (!ORG_STATUS.includes(status)) {
                return res.status(400).json({ success: false, message: `Invalid status. Allowed: ${ORG_STATUS.join(', ')}` })
            }
            update.status = status
        }
        if (plan !== undefined) {
            // Plan is now a dynamic catalog (Plan collection) — validate the code exists & is active.
            const planDoc = await Plan.findOne({ code: plan, isActive: true }).select("_id code").lean()
            if (!planDoc) {
                const valid = await Plan.find({ isActive: true }).select("code -_id").lean()
                return res.status(400).json({ success: false, message: `Invalid plan '${plan}'. Allowed: ${valid.map(p => p.code).join(', ')}` })
            }
            update.plan = plan
        }
        if (suspensionPolicy !== undefined) {
            if (!ORG_SUSPENSION_POLICY.includes(suspensionPolicy)) {
                return res.status(400).json({ success: false, message: `Invalid suspensionPolicy. Allowed: ${ORG_SUSPENSION_POLICY.join(', ')}` })
            }
            update.suspensionPolicy = suspensionPolicy
        }
        if (maxEmployees !== undefined) {
            if (maxEmployees !== null && (isNaN(Number(maxEmployees)) || Number(maxEmployees) < 1)) {
                return res.status(400).json({ success: false, message: "maxEmployees must be null (unlimited) or a positive integer" })
            }
            update.maxEmployees = maxEmployees === null ? null : Number(maxEmployees)
        }
        if (trialEndsAt !== undefined) {
            if (trialEndsAt && isNaN(new Date(trialEndsAt).getTime())) {
                return res.status(400).json({ success: false, message: "Invalid trialEndsAt date" })
            }
            update.trialEndsAt = trialEndsAt ? new Date(trialEndsAt) : null
        }
        if (subscriptionExpiresAt !== undefined) {
            if (subscriptionExpiresAt && isNaN(new Date(subscriptionExpiresAt).getTime())) {
                return res.status(400).json({ success: false, message: "Invalid subscriptionExpiresAt date" })
            }
            update.subscriptionExpiresAt = subscriptionExpiresAt ? new Date(subscriptionExpiresAt) : null
        }
        if (maxHierarchyDepth !== undefined) {
            if (maxHierarchyDepth !== null && (isNaN(Number(maxHierarchyDepth)) || Number(maxHierarchyDepth) < 1)) {
                return res.status(400).json({ success: false, message: "maxHierarchyDepth must be null (unlimited) or a positive integer" })
            }
            update.maxHierarchyDepth = maxHierarchyDepth === null ? null : Number(maxHierarchyDepth)
        }
        if (maxGroupCompanies !== undefined) {
            if (maxGroupCompanies !== null && (isNaN(Number(maxGroupCompanies)) || Number(maxGroupCompanies) < 1)) {
                return res.status(400).json({ success: false, message: "maxGroupCompanies must be null (unlimited) or a positive integer" })
            }
            update.maxGroupCompanies = maxGroupCompanies === null ? null : Number(maxGroupCompanies)
        }
        // Standalone/Head-Office orgs are auto-marked root by the frontend so their subscription
        // actually enforces. Persist the flag here (the org-update endpoint deliberately ignores it).
        if (isRootOrg !== undefined) {
            update.isRootOrg = !!isRootOrg
        }

        if (Object.keys(update).length === 0) {
            return res.status(400).json({ success: false, message: "No valid fields provided to update" })
        }

        const org = await Organization.findByIdAndUpdate(organizationID, update, { new: true, runValidators: true })
            .select("name status plan maxEmployees trialEndsAt subscriptionExpiresAt suspensionPolicy maxHierarchyDepth maxGroupCompanies isRootOrg")

        if (!org) return res.status(404).json({ success: false, message: "Organization not found" })

        Organization.clearCache(organizationID)

        logAction(req, 'UPDATE', 'Organization', org._id, 'Organization', null, update, `Subscription updated for org: ${org.name}`)

        return res.status(200).json({ success: true, message: "Subscription updated successfully", data: org })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message })
    }
}

// Lightweight employee list for dashboard stats — no populates, minimal fields
// Used by Admin and HR dashboards for attendance/device counts without the 20s full-populate overhead
export const HandleGetDashboardStats = async (req, res) => {
    try {
        const query = { status: "Active" }
        let targetOrgID = req.query.organizationID

        if (!req.AdminId && req.ORGID) {
            targetOrgID = req.ORGID
        }

        if (targetOrgID && targetOrgID !== "all" && mongoose.Types.ObjectId.isValid(targetOrgID)) {
            // Scoped caller: own tree ∪ grant. Admin naming an org: that org + descendants.
            query.organizationID = !req.AdminId && req.ORGID
                ? { $in: [...(await resolveScopedOrgIds(req))] }
                : { $in: [targetOrgID, ...(await fetchDescendantOrganizationIds(targetOrgID))] }
        }

        const employees = await Employee.find(query)
            .select("_id status weeklyOffs weeklyOffVersions organizationID device attendanceTracking attendanceTrackingVersions")
            .lean()

        return res.status(200).json({ success: true, count: employees.length, data: employees })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

