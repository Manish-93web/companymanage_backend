import crypto from "crypto";
import mongoose from "mongoose";
import XLSX from "xlsx";
import { Admin } from "../models/Admin.model.js";
import { Organization } from "../models/Organization.model.js"
import NotificationService from "../utils/NotificationService.js";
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
import { ON_LEAVE_STATUSES, buildOnLeaveStatusResolverForEmployees } from "../utils/leaveStatus.js"
import { resolveGraceBandConfig, resolveDayBandStatus, bandCycleFloor } from "../utils/graceBands.js"

import { checkEmployeeDuplicates, resolveRefByName, buildEmployeeDoc, DEFAULT_TEMP_PASSWORD, normalizeExtendedProfile, findIgnoredImportColumns, findUnknownColumns, findMissingEmployeeFields, resolveEmploymentType, ORGANIZATION_IMPORT_KNOWN_COLUMNS, SALARYSET_IMPORT_KNOWN_COLUMNS, LEAVETYPE_IMPORT_KNOWN_COLUMNS } from "../utils/employeeFactory.js"
import { createOrgEntity, normalizeKey, normalizeName } from "../utils/orgEntityFactory.js"
import { buildOrgDefaultsFromPlan, resolveRootOrgForPlan } from "../utils/planDefaults.js"
import { generateTenantCode } from "../utils/tenantCode.js"
import { WorkingHours } from "../models/WorkingHours.model.js"
import { ShiftSchedule } from "../models/ShiftSchedule.model.js"
import { EmployeeShift } from "../models/EmployeeShift.model.js"
import { assignPoliciesForNewEmployee } from "../utils/policyUtils.js"
import bcrypt from 'bcrypt'
import { GenerateVerificationToken } from "../utils/generateverificationtoken.js"
import { calculateSalaryStructure } from "../utils/salaryEngine.js"
import { calculateLeaveDays } from "../utils/leaveCalculations.js"
import { resolveLeavePlanForEmployee } from "../utils/leavePlanResolver.js"
import { getEffectiveGrant } from "../utils/leaveProRata.js"
import { fetchDescendantOrganizationIds, fetchAncestorOrganizationIds, fetchEntireTreeIds, resolveInheritedOrgFlag, clearHierarchyCache } from "../utils/hierarchy.js"
import { resolveScopedOrgIds, guardOrgScope, isOrgInScope } from "../utils/orgScopeGuard.js"
import { computeSalaryListMeta, SALARY_LINE_DISPLAY_FIELDS } from "../utils/salaryListMeta.js"
import { validateReportingManagers, validateMatrixManagers, requiresCrossOrgApproval } from "../utils/reportingManagerValidator.js"
import { notifyCrossOrgManagerAssigned } from "../utils/crossOrgManagerNotify.js"
import { CrossOrgApproval } from "../models/CrossOrgApproval.model.js"
import { validateParentEntity, buildDepartmentPath, buildDesignationPath } from "../utils/hierarchyHelpers.js"
import { validateOrgMove } from "../utils/orgEntityMove.js"
import { JobGrade } from "../models/JobGrade.model.js"
import { logAction } from "../utils/logger.js"
import { generateEmployeeCode, renumberOrganizationEmployees, buildSampleCode } from "../utils/empCodeGenerator.js"
import { EMPLOYMENT_TYPES } from "../config/enums.js"
import { normalizePunchModeCell } from "../utils/attendancePolicy.js"
import { Plan } from "../models/Plan.model.js"
import { memoryCache } from "../utils/cache.js"
import { PermissionAssignment } from "../models/PermissionAssignment.model.js"
import { Role } from "../models/Role.model.js"
import { FEATURE_REGISTRY } from "../config/planRegistry.js"
import { resolvePlanForOrg, planFeature, planFeatureDefault } from "../utils/planDefaults.js"
import { getModuleToggle, getByPath } from "../utils/orgFeatureToggles.js"
import { resolveAssignmentsBulk } from "../utils/assignmentResolver.js"
import { fillDeputedHostFields } from "../utils/deputationVisibility.js"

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
 * Exported: also used by controllers/HR.controller.js's HandleCreateHR.
 */
export const checkEmployeeLimit = async (organizationID, addingCount = 1) => {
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

// Helper function to normalize date to UTC Noon to avoid timezone shifts
// Exported: also used by controllers/LegacyAdminReads.controller.js
export const normalizeDate = (date) => {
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
            message: `Employee seat limit reached. Your plan allows ${limitCheck.limit} active employee(s). Currently ${limitCheck.current} active, ${limitCheck.available} seat(s) available. You are trying to add ${employees.length}. Contact your DigitalBrandAI administrator to increase the limit.`,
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

                // Contractual basis (Intern/Contract/…). A non-blank unrecognised value fails
                // the row with a stated reason instead of quietly becoming Full-time — see
                // resolveEmploymentType's own comment; a typo'd cell landing on the default
                // would misreport an intern as a permanent employee in every headcount view.
                if (resolveEmploymentType(empData.employmentType ?? empData['Employment Type']) === null) {
                    results.failed.push({
                        identifier: email,
                        reason: `Employment Type '${empData.employmentType ?? empData['Employment Type']}' is not recognized. Use one of: ${EMPLOYMENT_TYPES.join(', ')}`
                    })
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
                notifyCrossOrgManagerAssigned({
                    orgID: targetOrganizationID,
                    orgName: targetOrg.name || "",
                    employeeID: employee._id,
                    employeeName: `${employee.firstname || ''} ${employee.lastname || ''}`.trim(),
                    managerID: a.managerId,
                    managerName: a.managerName,
                    pendingApproval: true,
                }).catch(() => {});
            }
        }

        // Audit: cross-org assignments directly applied on this transfer (no gate)
        for (const a of transferMgrCheck.crossOrgAssignments || []) {
            if (transferPendingCrossOrgApprovals.some(p => p.managerId === a.managerId)) continue
            logAction(req, "CROSS_ORG_MANAGER_ASSIGN", "Employee", employee._id, "Employee", null,
                { managerId: a.managerId, managerName: a.managerName, managerOrgId: a.managerOrgId, employeeOrgId: targetOrganizationID.toString(), role: employee.role, via: "transfer" },
                `Cross-org reporting manager assigned on transfer: ${a.managerName}`);
            notifyCrossOrgManagerAssigned({
                orgID: targetOrganizationID,
                orgName: targetOrg.name || "",
                employeeID: employee._id,
                employeeName: `${employee.firstname || ''} ${employee.lastname || ''}`.trim(),
                managerID: a.managerId,
                managerName: a.managerName,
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
        // SECURITY — this read had no org-scope check at all (the actual transfer WRITE
        // endpoint below is properly scoped); any HR/Admin token could pass an arbitrary
        // employeeID and read pending-request counts, salary snapshot, and active shift for
        // an employee outside their org.
        if (!(await guardOrgScope(req, res, employee.organizationID))) return;
        await fillDeputedHostFields([employee]);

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
        // SECURITY — same missing-scope gap as HandleGetTransferPreview above: any HR/Admin
        // token could pass an arbitrary employeeID and read that employee's full cross-tenant
        // org tree with no check they're actually within the caller's own scope.
        if (!(await guardOrgScope(req, res, employee.organizationID))) return;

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

        // A picked org may be a Group org with no employees of its own — its people sit in
        // descendant orgs — so descendants are always included in the query scope, independent
        // of the allowCrossOrgManagers policy (which only governs reaching across to siblings/
        // the whole tree). They still count as isCrossOrg below so the UI tags their org name.
        const descendantIds = await fetchDescendantOrganizationIds(organizationID);
        const queryOrgIdsStrings = crossOrgEnabled
            ? await fetchEntireTreeIds(organizationID)
            : [...new Set([...defaultScopeIds, ...descendantIds.map(String)])];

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
                                notifyCrossOrgManagerAssigned({
                                    orgID: emp.organizationID,
                                    orgName: _bulkEmpOrgName,
                                    employeeID: emp._id,
                                    employeeName: `${emp.firstname || ''} ${emp.lastname || ''}`.trim(),
                                    managerID: a.managerId,
                                    managerName: a.managerName,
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

                // empCode: honor an explicit code (migration column) with a pre-check against
                // the same scope the generator itself uses, else auto-generate — mirrors the
                // standalone bulk-import path. Without this, `row.empCode` was passed straight
                // through and every row that left it blank failed Employee.model.js's
                // required-field validator on Employee.create() below, silently defeating the
                // whole point of the org's Employee Code format.
                const customEmpCode = row.empCode && String(row.empCode).trim() ? String(row.empCode).trim() : null
                let resolvedEmpCode
                if (customEmpCode) {
                    const groupUnique = await resolveInheritedOrgFlag(organizationID, 'enforceGroupUniqueEmpCodes', false)
                    const codeScope = groupUnique ? await fetchEntireTreeIds(organizationID) : [organizationID]
                    const taken = await Employee.findOne({ organizationID: { $in: codeScope }, empCode: customEmpCode }).select('_id').lean()
                    if (taken) {
                        resultReport.employees.failed++;
                        resultReport.employees.errors.push({ email: row.email, error: `Employee code '${customEmpCode}' is already in use${groupUnique ? ' within this organization group' : ' in this organization'}` });
                        continue;
                    }
                    resolvedEmpCode = customEmpCode
                } else {
                    resolvedEmpCode = await generateEmployeeCode(organizationID, { departmentId: deptID, designationId: desigID })
                }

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
                        empCode: resolvedEmpCode,
                        reportingManagerIDs: managerIDs,
                        status: "Active",
                        createdByType,
                        createdById,
                    }
                ));

                resultReport.employees.created++;

                // Leave balance columns in the import sheet are not applied — leave balances
                // are computed (via LeaveType policy + LeaveAdjustment), not stored as a
                // directly-settable field on the employee.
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

