// Organization.controller.js — Phase 3 of ADMIN_CONTROLLER_MODULARIZATION_PLAN.md.
// Organization.model.js has existed for a long time but never had a dedicated controller —
// this logic lived inside Admin.controller.js. Pure relocation, zero logic/route change;
// Admin.route.js still owns the routes, only the import source changed.
// NOT moved here (deliberately deferred to Phase 8 — Bulk import/onboarding): BulkCreateOrganizations.
// The plan doc lists it under both the Organization row and the Bulk-import row; Phase 8's own
// row claims it explicitly, so it stays in Admin.controller.js until that phase.

import crypto from "crypto";
import mongoose from "mongoose";
import { Organization } from "../models/Organization.model.js"
import { OrganizationHierarchy } from "../models/OrganizationHierarchy.model.js"
import OrganizationType from "../models/OrganizationType.model.js"
import { HumanResources } from "../models/HR.model.js"
import { Employee } from "../models/Employee.model.js"
import { Plan } from "../models/Plan.model.js"
import { storeImageIfInline } from "../utils/mediaUpload.js"
import { buildOrgDefaultsFromPlan, resolveRootOrgForPlan } from "../utils/planDefaults.js"
import { generateTenantCode } from "../utils/tenantCode.js"
import { fetchLocationName, forwardGeocode } from "../utils/geocoding.js"
import { fetchDescendantOrganizationIds, fetchAncestorOrganizationIds, resolveInheritedOrgFlag, clearHierarchyCache } from "../utils/hierarchy.js"
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js"
import { clearCrossOrgApprovalCache } from "../utils/reportingManagerValidator.js"
import { logAction } from "../utils/logger.js"
import { resolveMaskingContext, resolveMaskedFieldsForEmployee, maskResponseData } from "../utils/authUtils.js"
import { ORG_STATUS, ORG_SUSPENSION_POLICY, DEPUTATION_APPROVAL_MODES, DEFAULT_PUNCH_MODE } from "../config/enums.js"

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
            // Grievance / Case Management module master switch (Tier C module 1) — bucket-only,
            // no legacy field, same "brand-new, off by default" shape as executiveInsightsEnabled.
            grievanceModuleEnabled,
            // Asset Management + Helpdesk module master switches (Tier C module 2) — two
            // SEPARATE keys, same bucket-only "brand-new, off by default" shape.
            assetModuleEnabled, helpdeskModuleEnabled,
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
                || brandLogo.startsWith("azure:") || brandLogo.startsWith("/uploads/")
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
                        message: `Hierarchy depth limit of ${depthLimit} level(s) exceeded. This organization would be at depth ${newOrgDepth}. Ask your DigitalBrandAI administrator to increase the limit.`,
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
                            message: `Group company limit of ${groupLimit} reached. This group already has ${currentChildCount} company(ies). Ask your DigitalBrandAI administrator to increase the limit.`,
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
                    ...(grievanceModuleEnabled !== undefined && { grievanceModuleEnabled: !!grievanceModuleEnabled }),
                    ...(assetModuleEnabled !== undefined && { assetModuleEnabled: !!assetModuleEnabled }),
                    ...(helpdeskModuleEnabled !== undefined && { helpdeskModuleEnabled: !!helpdeskModuleEnabled }),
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
            // Group D — inline data-URI logo → blob storage (keep only the ref)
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
            .populate("employees", "firstname lastname empCode email contactnumber department designation costCenter bankAccountNumber bankName panNumber uanNumber epfNumber esiNumber")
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

        // PII_SECURITY_HARDENING_PLAN.md Workstream A Phase 2 — each org's populated `employees`
        // array can include PAN/Aadhaar/bank account for people other than the caller. No
        // self-exemption here (unlike Manager.controller.js's "my team"): this HR/Admin org
        // browser has no cheap way to know whether one of the listed employees happens to be the
        // caller's own linked Employee record, and that dual-identity case is rare enough not to
        // warrant an extra lookup per request.
        // ABAC (ADMIN_HR_REDUX_UNIFICATION_PLAN.md-adjacent — this list is shared HR/Admin, one
        // handler): each org's employees array is masked PER EMPLOYEE, not with one flat list for
        // the whole response, since department/cost-center scope differs employee by employee.
        const maskingContext = await resolveMaskingContext(req)
        const data = orgsWithHierarchy.map(org => ({
            ...org,
            employees: (org.employees || []).map(emp =>
                maskResponseData(emp, resolveMaskedFieldsForEmployee(maskingContext, emp))
            ),
        }))

        return res.status(200).json({ success: true, data })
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
            executiveInsightsEnabled,
            // Grievance / Case Management module master switch (Tier C module 1) — bucket-only,
            // no legacy field, same "brand-new, off by default" shape as executiveInsightsEnabled.
            grievanceModuleEnabled,
            // Asset Management + Helpdesk module master switches (Tier C module 2) — two
            // SEPARATE keys, same bucket-only "brand-new, off by default" shape.
            assetModuleEnabled, helpdeskModuleEnabled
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
            executiveInsightsEnabled !== undefined || grievanceModuleEnabled !== undefined ||
            assetModuleEnabled !== undefined || helpdeskModuleEnabled !== undefined ||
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
            if (grievanceModuleEnabled !== undefined) existing.moduleToggles.grievanceModuleEnabled = !!grievanceModuleEnabled;
            if (assetModuleEnabled !== undefined) existing.moduleToggles.assetModuleEnabled = !!assetModuleEnabled;
            if (helpdeskModuleEnabled !== undefined) existing.moduleToggles.helpdeskModuleEnabled = !!helpdeskModuleEnabled;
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
        // Inline data-URIs → blob storage (keep only the ref); http URLs / existing refs /
        // re-submitted signed media URLs are normalised by storeImageIfInline.
        if (logo !== undefined) organization.logo = await storeImageIfInline(logo, { category: 'org-branding', subpath: String(organization._id) })
        if (website !== undefined) organization.website = website
        if (phone !== undefined) organization.phone = phone
        if (brandLogo !== undefined) {
            // Allow http(s) URLs, data:image/* URIs, existing blob refs / signed media URLs,
            // or empty. Cap raw inline uploads at 300KB before we push them to blob.
            if (typeof brandLogo !== "string") {
                return res.status(400).json({ success: false, message: "brandLogo must be a string (URL or data-URI)." })
            }
            if (brandLogo.length > 300 * 1024) {
                return res.status(413).json({ success: false, message: "Brand logo too large. Use an image under 200KB or paste an external URL." })
            }
            const looksValid = brandLogo === ""
                || /^https?:\/\//i.test(brandLogo)
                || /^data:image\/(png|jpe?g|svg\+xml|webp|gif);base64,/i.test(brandLogo)
                || brandLogo.startsWith("azure:") || brandLogo.startsWith("/uploads/")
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
// DigitalBrandAI super-admin uses this to change plan, status, seat limits, dates, and hierarchy depth per client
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
