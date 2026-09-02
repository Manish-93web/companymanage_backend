import { WorkingHours } from "../models/WorkingHours.model.js";
import { Organization } from "../models/Organization.model.js";
import { fetchDescendantOrganizationIds, fetchAncestorOrganizationIds } from "../utils/hierarchy.js";
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js";
import { logAction } from "../utils/logger.js";
import { validateWeeklyOffRules } from "../utils/weeklyOffs.js";

// Normalize an incoming effective-from value ("YYYY-MM-DD" or Date) to UTC midnight.
const toUtcMidnight = (v) => {
    const d = new Date(v);
    if (isNaN(d.getTime())) return null;
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
};

// Create working hours configuration
export const HandleCreateWorkingHours = async (req, res) => {
    try {
        const {
            standardWorkingHours,
            workingDaysPerWeek,
            dayStartTime,
            dayEndTime,
            weeklyOffs,
            overtimeEnabled,
            overtimeMultiplier,
            graceMinutes,
            digestDelayMinutes,
            checkOutGraceMinutes,
            missingCheckoutPolicy,
            overtimeGraceMinutes,
            sandwichRuleEnabled,
            weeklyOffEligibilityEnabled,
            weeklyOffEligibilityWaitingDays,
            weeklyOffEligibilityTreatment,
            lwpDeductionBaseType,
            lwpDeductionCustomSets,
            overtimeCalculationBaseType,
            overtimeCalculationCustomSets,
            weeklyOffWorkPolicy,
            holidayWorkPolicy,
            weeklyOffWorkMultiplier,
            holidayWorkMultiplier,
            lateDaysAllowed,
            latePenaltyType,
            latePenaltyDeductionDays,
            latePenaltyFrequency,
            lateComingMode,
            graceBands,
            lateCycle,
            ignoreIfEffectiveHoursMet,
            compOffApprovalMode,
            leaveApprovalMode,
            attendanceApprovalEnabled,
            attendanceApprovalType,
            attendanceTrackingDefault,
            thresholdPresentPct,
            thresholdHalfDayPct,
            maxRegularizationsPerMonth,
            // Comp-off + OT-comp-off + leave-priority settings. Present in the form and persisted
            // on UPDATE (body spread), but were missing here — so a freshly CREATED config silently
            // dropped them until the next edit. Whitelisted now so create + edit stay in parity.
            compOffValidityDays,
            compOffAutoCreationMode,
            compOffYearEndLapse,
            overtimeCompOffEnabled,
            overtimeCompOffThresholdHours,
            overtimeCompOffCreditDays,
            leavePriorityOrder
        } = req.body;

        // Get organization ID
        const orgID = req.ORGID || req.body.organizationID;

        if (!orgID) {
            return res.status(400).json({
                success: false,
                message: "Organization ID is required"
            });
        }

        // Validate required fields
        if (!standardWorkingHours) {
            return res.status(400).json({
                success: false,
                message: "Standard working hours is required"
            });
        }

        // Check if organization exists
        const organization = await Organization.findById(orgID);
        if (!organization) {
            return res.status(404).json({
                success: false,
                message: "Organization not found"
            });
        }

        // Check if active working hours config already exists
        const existingConfig = await WorkingHours.findOne({
            organizationID: orgID,
            isActive: true
        });

        if (existingConfig) {
            return res.status(400).json({
                success: false,
                message: "Active working hours configuration already exists. Please update the existing configuration or deactivate it first."
            });
        }

        // Validate weekly offs (day + frequency + offType Full/Half) — shared validator
        const woValidationError = validateWeeklyOffRules(weeklyOffs);
        if (woValidationError) {
            return res.status(400).json({ success: false, message: woValidationError });
        }

        // An enabled eligibility gate with 0/blank waiting days is a silent no-op
        // (isWithinWeeklyOffWaitingPeriod guards on waitDays <= 0) — reject rather than
        // persist a toggle that looks configured but never actually gates anything.
        if (weeklyOffEligibilityEnabled && !(Number(weeklyOffEligibilityWaitingDays) > 0)) {
            return res.status(400).json({ success: false, message: "Weekly-off eligibility waiting days must be greater than 0 when the gate is enabled." });
        }

        // Create working hours configuration
        const workingHoursConfig = await WorkingHours.create({
            organizationID: orgID,
            standardWorkingHours,
            workingDaysPerWeek: workingDaysPerWeek || 5,
            dayStartTime: dayStartTime || "",
            dayEndTime: dayEndTime || "",
            weeklyOffs: weeklyOffs || [],
            overtimeEnabled: overtimeEnabled || false,
            overtimeMultiplier: overtimeMultiplier || 1.5,
            graceMinutes: graceMinutes ?? 15,
            digestDelayMinutes: digestDelayMinutes ?? 0,
            checkOutGraceMinutes: checkOutGraceMinutes ?? 0,
            missingCheckoutPolicy: missingCheckoutPolicy || 'MarkAbsent',
            overtimeGraceMinutes: overtimeGraceMinutes || 0,
            sandwichRuleEnabled: sandwichRuleEnabled || false,
            weeklyOffEligibilityEnabled: weeklyOffEligibilityEnabled || false,
            weeklyOffEligibilityWaitingDays: weeklyOffEligibilityWaitingDays ?? 30,
            weeklyOffEligibilityTreatment: weeklyOffEligibilityTreatment || 'FullyProtected',
            lwpDeductionBaseType: lwpDeductionBaseType || 'Full Pay',
            lwpDeductionCustomSets: lwpDeductionCustomSets || [],
            overtimeCalculationBaseType: overtimeCalculationBaseType || 'Basic Pay',
            overtimeCalculationCustomSets: overtimeCalculationCustomSets || [],
            weeklyOffWorkPolicy: weeklyOffWorkPolicy || 'None',
            holidayWorkPolicy: holidayWorkPolicy || 'None',
            weeklyOffWorkMultiplier: weeklyOffWorkMultiplier || 1.0,
            holidayWorkMultiplier: holidayWorkMultiplier || 1.0,
            lateDaysAllowed: lateDaysAllowed ?? 3,
            latePenaltyType: latePenaltyType || 'None',
            latePenaltyDeductionDays: latePenaltyDeductionDays || 0.5,
            latePenaltyFrequency: latePenaltyFrequency || 3,
            lateComingMode: lateComingMode || 'Simple',
            graceBands: Array.isArray(graceBands) ? graceBands : [],
            lateCycle: lateCycle || 'Monthly',
            ignoreIfEffectiveHoursMet: ignoreIfEffectiveHoursMet || false,
            compOffApprovalMode: compOffApprovalMode || 'Auto',
            leaveApprovalMode: leaveApprovalMode || 'FinalApproval',
            attendanceApprovalEnabled: attendanceApprovalEnabled || false,
            attendanceApprovalType: attendanceApprovalType || 'Anyone',
            attendanceTrackingDefault: attendanceTrackingDefault === 'Exempt' ? 'Exempt' : 'Tracked',
            thresholdPresentPct: thresholdPresentPct ?? 85,
            thresholdHalfDayPct: thresholdHalfDayPct ?? 50,
            maxRegularizationsPerMonth: maxRegularizationsPerMonth ?? 2,
            compOffValidityDays: compOffValidityDays ?? 90,
            compOffAutoCreationMode: compOffAutoCreationMode || 'Manual',
            compOffYearEndLapse: compOffYearEndLapse || false,
            overtimeCompOffEnabled: overtimeCompOffEnabled || false,
            overtimeCompOffThresholdHours: overtimeCompOffThresholdHours ?? 2,
            overtimeCompOffCreditDays: overtimeCompOffCreditDays ?? 0.5,
            leavePriorityOrder: Array.isArray(leavePriorityOrder) && leavePriorityOrder.length ? leavePriorityOrder : ['CL', 'SL', 'EL'],
            isActive: true
        });

        // Update organization with working hours config ID
        await Organization.findByIdAndUpdate(orgID, {
            workingHoursConfigID: workingHoursConfig._id
        });

        logAction(req, "CREATE", "WorkingHours", workingHoursConfig._id, "WorkingHours", {}, workingHoursConfig.toObject(), `Working hours config created for org ${orgID}`);
        return res.status(201).json({
            success: true,
            message: "Working hours configuration created successfully",
            data: workingHoursConfig
        });

    } catch (error) {
        // console.error("Error creating working hours:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to create working hours configuration"
        });
    }
};

// Get working hours configuration
export const HandleGetWorkingHours = async (req, res) => {
    try {
        const orgID = req.ORGID || req.params.orgID || req.params.organizationID || req.query.organizationID;

        if (!orgID) {
            return res.status(400).json({
                success: false,
                message: "Organization ID is required"
            });
        }

        let workingHours = await WorkingHours.getActiveConfig(orgID);

        // Admins and HR previewing the Employee dashboard might use a dummy Org ID
        if (!workingHours && (req.Role === "Admin" || String(req.Role).startsWith("HR-"))) {
            return res.status(200).json({
                success: true,
                message: "Working hours configuration retrieved successfully (Preview Default)",
                data: {
                    organizationID: orgID,
                    standardWorkingHours: 9,
                    workingDaysPerWeek: 5,
                    weeklyOffs: [{ day: "Sunday", frequency: "All" }],
                    attendanceApprovalEnabled: false,
                    isActive: true
                }
            });
        }

        if (!workingHours) {
            return res.status(404).json({
                success: false,
                message: "Working hours configuration not found"
            });
        }

        // If this org's own config has attendanceApprovalEnabled: false, check if any
        // ancestor org has it enabled — inherit the most-permissive ancestor's setting.
        // This lets enabling the feature at a parent org propagate to child orgs that
        // have their own (otherwise independent) working-hours configs.
        if (!workingHours.attendanceApprovalEnabled) {
            try {
                const ancestorIDs = await fetchAncestorOrganizationIds(orgID);
                for (const ancestorID of ancestorIDs) {
                    const ancestorConfig = await WorkingHours.findOne({ organizationID: ancestorID, isActive: true }).lean();
                    if (ancestorConfig?.attendanceApprovalEnabled) {
                        workingHours = { ...workingHours.toObject?.() ?? workingHours, attendanceApprovalEnabled: true };
                        break;
                    }
                }
            } catch (_) { /* non-fatal: fall back to child-org value */ }
        }

        return res.status(200).json({
            success: true,
            message: "Working hours configuration retrieved successfully",
            data: workingHours
        });

    } catch (error) {
        // console.error("Error fetching working hours:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to fetch working hours configuration"
        });
    }
};

// Get working hours configuration by ID
export const HandleGetWorkingHoursById = async (req, res) => {
    try {
        const { id } = req.params;

        if (!id) {
            return res.status(400).json({
                success: false,
                message: "Working hours ID is required"
            });
        }

        const workingHours = await WorkingHours.findById(id).populate('organizationID', 'name');

        if (!workingHours) {
            return res.status(404).json({
                success: false,
                message: "Working hours configuration not found"
            });
        }

        return res.status(200).json({
            success: true,
            message: "Working hours configuration retrieved successfully",
            data: workingHours
        });

    } catch (error) {
        // console.error("Error fetching working hours by ID:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to fetch working hours configuration"
        });
    }
};


// Update working hours configuration
export const HandleUpdateWorkingHours = async (req, res) => {
    try {
        const { id } = req.params;
        const updateData = req.body;

        if (!id) {
            return res.status(400).json({
                success: false,
                message: "Working hours configuration ID is required"
            });
        }

        // Get organization ID for authorization
        const orgID = req.ORGID;

        // Find existing configuration
        const existingConfig = await WorkingHours.findById(id);

        if (!existingConfig) {
            return res.status(404).json({
                success: false,
                message: "Working hours configuration not found"
            });
        }

        // Verify organization ownership
        if (orgID && existingConfig.organizationID.toString() !== orgID.toString()) {
            return res.status(403).json({
                success: false,
                message: "You don't have permission to update this configuration"
            });
        }

        // Cross-org write guard (defense-in-depth). Admins have no req.ORGID, so the check above
        // is skipped for them — that let a stale config id from another org be overwritten with the
        // wrong org's settings. Reject when the payload's organizationID contradicts the target
        // doc, and never let organizationID change on update (a config is immutable to its org).
        if (updateData.organizationID &&
            updateData.organizationID.toString() !== existingConfig.organizationID.toString()) {
            return res.status(400).json({
                success: false,
                message: "This working-hours configuration belongs to a different organization. Please refresh and try again."
            });
        }
        delete updateData.organizationID;

        // Validate weekly offs if provided (day + frequency + offType Full/Half)
        if (updateData.weeklyOffs) {
            const woValidationError = validateWeeklyOffRules(updateData.weeklyOffs);
            if (woValidationError) {
                return res.status(400).json({ success: false, message: woValidationError });
            }
        }

        // Same eligibility-gate guard as create — resolve against the existing doc for
        // whichever field this partial update doesn't include, so a request that only
        // flips `weeklyOffEligibilityEnabled` is still checked against the real waiting-days value.
        {
            const enabledAfter = updateData.weeklyOffEligibilityEnabled ?? existingConfig.weeklyOffEligibilityEnabled;
            const waitingDaysAfter = updateData.weeklyOffEligibilityWaitingDays ?? existingConfig.weeklyOffEligibilityWaitingDays;
            if (enabledAfter && !(Number(waitingDaysAfter) > 0)) {
                return res.status(400).json({ success: false, message: "Weekly-off eligibility waiting days must be greater than 0 when the gate is enabled." });
            }
        }

        // ── Effective-dated weekly-off change ─────────────────────────────────
        // `weeklyOffsEffectiveFrom` (optional, "YYYY-MM-DD") makes the new weekly-off
        // set take effect ON that date instead of retroactively:
        //   • a version {effectiveFrom, weeklyOffs} is recorded (past months keep the
        //     rule set that was active then — engines resolve per date),
        //   • if the date is in the future, the flat `weeklyOffs` field is left
        //     untouched now; getActiveConfig() syncs it automatically once due.
        // Without the field, behaviour is unchanged (immediate change), except that
        // orgs already using versions get today's change recorded as a version too.
        const rawEffectiveFrom = updateData.weeklyOffsEffectiveFrom;
        delete updateData.weeklyOffsEffectiveFrom;
        // Never accept a client-supplied version array — it is derived server-side only.
        delete updateData.weeklyOffVersions;
        if (updateData.weeklyOffs) {
            const todayUtc = toUtcMidnight(new Date());
            const effDate = rawEffectiveFrom ? toUtcMidnight(rawEffectiveFrom) : null;
            if (rawEffectiveFrom && !effDate) {
                return res.status(400).json({ success: false, message: "Invalid weeklyOffsEffectiveFrom date" });
            }
            const useVersioning = !!effDate || (existingConfig.weeklyOffVersions?.length > 0);
            if (useVersioning) {
                const versionDate = effDate || todayUtc;
                const versions = (existingConfig.weeklyOffVersions || []).map(v => ({
                    effectiveFrom: v.effectiveFrom,
                    weeklyOffs: (v.weeklyOffs || []).map(w => ({ day: w.day, frequency: w.frequency || "All", offType: w.offType || "Full" }))
                }));
                // First versioned save: snapshot the CURRENT set as the pre-change baseline
                // so every date before `versionDate` still resolves to the old rules.
                if (versions.length === 0) {
                    versions.push({
                        effectiveFrom: new Date(0),
                        weeklyOffs: (existingConfig.weeklyOffs || []).map(w => ({ day: w.day, frequency: w.frequency || "All", offType: w.offType || "Full" }))
                    });
                }
                // Same-day resave replaces that version (edit of a scheduled change).
                const filtered = versions.filter(v => toUtcMidnight(v.effectiveFrom).getTime() !== versionDate.getTime());
                filtered.push({ effectiveFrom: versionDate, weeklyOffs: updateData.weeklyOffs });
                filtered.sort((a, b) => new Date(a.effectiveFrom) - new Date(b.effectiveFrom));
                updateData.weeklyOffVersions = filtered;
                if (effDate && effDate.getTime() > todayUtc.getTime()) {
                    // Future-dated: current rules stay in force until the date arrives.
                    delete updateData.weeklyOffs;
                }
            }
        }

        // Update configuration
        const updatedConfig = await WorkingHours.findByIdAndUpdate(
            id,
            updateData,
            { new: true, runValidators: true }
        );

        // Clear memory cache for this org AND all descendant orgs (they may have cached
        // a fallback reference to this config via hierarchy walk)
        const { memoryCache } = await import("../utils/cache.js");
        const orgIdForCache = updatedConfig.organizationID?.toString() || existingConfig.organizationID?.toString();
        if (orgIdForCache) {
            memoryCache.delete(`WorkingHours:${orgIdForCache}`);
            try {
                const descendantIds = await fetchDescendantOrganizationIds(orgIdForCache);
                for (const descId of descendantIds) {
                    memoryCache.delete(`WorkingHours:${descId}`);
                }
            } catch (_) {}
        }

        logAction(req, "UPDATE", "WorkingHours", id, "WorkingHours", existingConfig.toObject(), updateData, `Working hours config updated`);
        return res.status(200).json({
            success: true,
            message: "Working hours configuration updated successfully",
            data: updatedConfig
        });

    } catch (error) {
        // console.error("Error updating working hours:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to update working hours configuration"
        });
    }
};

// Move a working hours configuration onto a different organization. Deliberately a
// SEPARATE endpoint from HandleUpdateWorkingHours, which intentionally blocks
// organizationID changes (see the cross-org write guard there) — that guard exists to
// stop an accidental/malicious overwrite via the generic update path; this endpoint is
// the explicit, guarded action for an admin who really does want to reassign a config
// (e.g. lifting it from a child org onto a shared Group parent so siblings inherit it
// via WorkingHours.getActiveConfig's ancestor fallback).
export const HandleMoveWorkingHoursOrganization = async (req, res) => {
    try {
        const { id } = req.params;
        const { organizationID } = req.body;

        if (!organizationID) {
            return res.status(400).json({ success: false, message: "Destination organization is required" });
        }

        const existingConfig = await WorkingHours.findById(id);
        if (!existingConfig) {
            return res.status(404).json({ success: false, message: "Working hours configuration not found" });
        }

        // Same ownership rule as update: HR roles (which carry req.ORGID) may only move a
        // config that belongs to their own org. Admin (no req.ORGID) is unrestricted.
        const orgID = req.ORGID;
        if (orgID && existingConfig.organizationID.toString() !== orgID.toString()) {
            return res.status(403).json({ success: false, message: "You don't have permission to move this configuration" });
        }

        if (existingConfig.organizationID.toString() === organizationID.toString()) {
            return res.status(400).json({ success: false, message: "Configuration is already on that organization" });
        }

        const destinationOrg = await Organization.findById(organizationID).select("name");
        if (!destinationOrg) {
            return res.status(404).json({ success: false, message: "Destination organization not found" });
        }

        // The source-org check above only confirmed the caller owns the config being
        // moved — the destination was never validated, letting any HR move their config
        // into an arbitrary, unrelated tenant. Destination must be within own tree ∪ grant.
        if (orgID) {
            const allowedOrgIDs = [...(await resolveScopedOrgIds(req))];
            if (!allowedOrgIDs.includes(organizationID.toString())) {
                return res.status(403).json({ success: false, message: "You don't have permission to move this configuration to that organization" });
            }
        }

        // getActiveConfig takes the newest active config per org — a second active config
        // on the destination would silently shadow (or be shadowed by) this one depending
        // on createdAt, the exact duplicate-config bug scripts/fixDuplicateWorkingHours.js
        // exists to clean up. Block the move instead of creating that anomaly.
        const clash = await WorkingHours.findOne({ organizationID, isActive: true }).select("_id");
        if (clash) {
            return res.status(409).json({
                success: false,
                message: `"${destinationOrg.name}" already has an active Working Hours configuration. Delete or deactivate it first, then retry the move.`,
            });
        }

        const sourceOrgID = existingConfig.organizationID.toString();
        existingConfig.organizationID = organizationID;
        await existingConfig.save();

        // Invalidate cache for both sides of the move — every org that could have been
        // resolving to this config via ancestor fallback (old org + its descendants) and
        // every org that will start resolving to it now (new org + its descendants).
        const { memoryCache } = await import("../utils/cache.js");
        try {
            memoryCache.delete(`WorkingHours:${sourceOrgID}`);
            memoryCache.delete(`WorkingHours:${organizationID}`);
            const [sourceDescendants, destDescendants] = await Promise.all([
                fetchDescendantOrganizationIds(sourceOrgID),
                fetchDescendantOrganizationIds(organizationID),
            ]);
            for (const descId of [...sourceDescendants, ...destDescendants]) {
                memoryCache.delete(`WorkingHours:${descId}`);
            }
        } catch (_) { }

        logAction(req, "UPDATE", "WorkingHours", id, "WorkingHours",
            { organizationID: sourceOrgID }, { organizationID },
            `Working hours config moved from org ${sourceOrgID} to "${destinationOrg.name}"`);

        return res.status(200).json({
            success: true,
            message: `Configuration moved to "${destinationOrg.name}"`,
            data: existingConfig,
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message || "Failed to move working hours configuration" });
    }
};

// Delete working hours configuration
export const HandleDeleteWorkingHours = async (req, res) => {
    try {
        const { id } = req.params;
        const orgID = req.ORGID;

        if (!id) {
            return res.status(400).json({
                success: false,
                message: "Working hours configuration ID is required"
            });
        }

        // Find existing configuration
        const existingConfig = await WorkingHours.findById(id);

        if (!existingConfig) {
            return res.status(404).json({
                success: false,
                message: "Working hours configuration not found"
            });
        }

        // Verify organization ownership
        if (orgID && existingConfig.organizationID.toString() !== orgID.toString()) {
            return res.status(403).json({
                success: false,
                message: "You don't have permission to delete this configuration"
            });
        }

        // Soft delete by setting isActive to false
        await WorkingHours.findByIdAndUpdate(id, { isActive: false });

        // Update organization to remove reference
        await Organization.findByIdAndUpdate(existingConfig.organizationID, {
            workingHoursConfigID: null
        });

        // Clear memory cache for this org AND descendants — without this, the deleted
        // config kept being served for up to 15 minutes (getActiveConfig TTL).
        const { memoryCache } = await import("../utils/cache.js");
        const orgIdForCache = existingConfig.organizationID?.toString();
        if (orgIdForCache) {
            memoryCache.delete(`WorkingHours:${orgIdForCache}`);
            try {
                const descendantIds = await fetchDescendantOrganizationIds(orgIdForCache);
                for (const descId of descendantIds) {
                    memoryCache.delete(`WorkingHours:${descId}`);
                }
            } catch (_) {}
        }

        logAction(req, "DELETE", "WorkingHours", id, "WorkingHours", existingConfig.toObject(), {}, `Working hours config deleted`);
        return res.status(200).json({
            success: true,
            message: "Working hours configuration deleted successfully"
        });

    } catch (error) {
        // console.error("Error deleting working hours:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to delete working hours configuration"
        });
    }
};

// Get all working hours configurations (for admin)
export const HandleGetAllWorkingHours = async (req, res) => {
    try {
        const orgID = req.ORGID || req.query.organizationID;

        const query = { isActive: true };
        if (orgID) {
            query.organizationID = orgID;
        }

        const workingHours = await WorkingHours.find(query)
            .populate('organizationID', 'name')
            .sort({ createdAt: -1 });

        // Post-process to handle null organizationID (System Defaults) and
        // dedupe by organization (most-recent wins) since legacy data may
        // contain multiple active configs per org from race conditions / seeding
        const seenOrgKeys = new Set();
        const processedWorkingHours = [];
        for (const config of workingHours) {
            const configObj = config.toObject();
            if (!configObj.organizationID) {
                configObj.organizationID = {
                    _id: null,
                    name: "System Default"
                };
            }
            const orgKey = String(configObj.organizationID?._id ?? "system_default");
            if (seenOrgKeys.has(orgKey)) continue;
            seenOrgKeys.add(orgKey);
            processedWorkingHours.push(configObj);
        }

        return res.status(200).json({
            success: true,
            message: "Working hours configurations retrieved successfully",
            data: processedWorkingHours
        });

    } catch (error) {
        // console.error("Error fetching all working hours:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to fetch working hours configurations"
        });
    }
};

// Get Weekly Offs summary across org hierarchy
export const HandleGetWeeklyOffs = async (req, res) => {
    try {
        const orgID = req.ORGID || req.query.organizationID;

        let allOrgIDs = [];
        if (!orgID) {
            // Root admin, no org filter: the page's own title says "across your
            // organization hierarchy" — that means every org, not just roots. Fetching
            // only root orgs here silently hid every child org's own configuration
            // (a Group parent with no config of its own showed "No Config" even when
            // its children each had a real one — the overview never mentioned them at
            // all, since there was no per-org drill-down call for them either).
            const allOrgs = await Organization.find({}, '_id');
            allOrgIDs = allOrgs.map(o => o._id.toString());
        } else if (req.ORGID) {
            // Org-scoped caller: own org + descendants UNIONED with any explicit multi-org
            // grant (docs/ORG_SCOPE.md). Walking descendants from req.ORGID alone breaks the
            // case this exists for — an HR employed by a LEAF company (no descendants) who is
            // granted their whole group would have seen only their own company's weekly offs.
            allOrgIDs = [...(await resolveScopedOrgIds(req))];
        } else {
            // Admin naming a specific org: that org + its descendants.
            const descendants = await fetchDescendantOrganizationIds(orgID);
            allOrgIDs = [orgID, ...descendants];
        }

        if (allOrgIDs.length === 0) {
            return res.status(200).json({
                success: true,
                message: "No organizations found",
                data: []
            });
        }

        // Fetch org names
        const orgs = await Organization.find({ _id: { $in: allOrgIDs } }, 'name parentOrganization');
        const orgMap = new Map(orgs.map(o => [o._id.toString(), o]));

        // Fetch active working hours for all orgs in hierarchy
        const configs = await WorkingHours.find({
            organizationID: { $in: allOrgIDs },
            isActive: true
        }).lean();
        const configMap = new Map(configs.map(c => [c.organizationID.toString(), c]));

        // Build response — one entry per org
        const filter = req.query.organizationID;
        const targetOrgIDs = filter ? [filter] : allOrgIDs;

        const result = targetOrgIDs
            .filter(id => orgMap.has(id.toString()))
            .map(id => {
                const idStr = id.toString();
                const org = orgMap.get(idStr);
                const config = configMap.get(idStr);
                const isParent = orgID ? idStr === orgID.toString() : !org.parentOrganization;

                // Scheduled (future-dated) weekly-off change, if any — for UI badges.
                const now = Date.now();
                const pendingVersion = (config?.weeklyOffVersions || [])
                    .filter(v => new Date(v.effectiveFrom).getTime() > now)
                    .sort((a, b) => new Date(a.effectiveFrom) - new Date(b.effectiveFrom))[0] || null;

                return {
                    organizationID: idStr,
                    organizationName: org.name,
                    isParent,
                    parentOrganizationID: org.parentOrganization || null,
                    hasConfig: !!config,
                    workingHoursConfigID: config?._id || null,
                    weeklyOffs: config?.weeklyOffs || [],
                    weeklyOffVersions: config?.weeklyOffVersions || [],
                    weeklyOffCount: config?.weeklyOffs?.length || 0,
                    pendingWeeklyOffChange: pendingVersion,
                    standardWorkingHours: config?.standardWorkingHours || null,
                    workingDaysPerWeek: config?.workingDaysPerWeek || null,
                };
            });

        return res.status(200).json({
            success: true,
            message: "Weekly offs retrieved successfully",
            data: result
        });

    } catch (error) {
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to fetch weekly offs"
        });
    }
};
