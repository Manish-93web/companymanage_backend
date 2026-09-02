import { LeaveType } from "../models/LeaveType.model.js"
import { Leave } from "../models/Leave.model.js"
import { logAction } from "../utils/logger.js"
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js"

// Returns the set of org IDs the current user is allowed to act on.
// Admin → null (no scope filter — full access).
// HR/Mgr → own ORGID + all descendant orgs. Mirrors Department/Designation's identically-named
// helper — lets a parent-org HR create a leave type for a child org without dropping security.
const getAccessibleOrgIDSet = async (req) => {
    if (req.Role === "Admin") return null
    if (!req.ORGID && !(req.scopeOrganizationIDs?.length)) return new Set()
    return await resolveScopedOrgIds(req)
}

export const HandleCreateLeaveType = async (req, res) => {
    try {
        const { name, description, maxDays, isHalfDay, leaveFor, isSystemDefault, organizationID, carryForward, isPaid, isCompOff, maxCarryForward, carryForwardPeriod, setoffLeaveTypeID, eligibilityRule, allocationMode, accrualFrequency, encashmentEnabled, maxEncashableDays, negativeBalancePolicy } = req.body

        if (!name) {
            return res.status(400).json({ success: false, message: "Leave Type Name is required" })
        }

        // maxDays is a meaningful cap only for paid leave types — Unpaid (LWP) types have
        // no quota/balance concept, so the cap is optional and never enforced (an org may
        // still type a value for their own reference; it just isn't required, and isn't
        // used by the balance engine — see utils/leaveProRata.js).
        const resolvedIsPaid = isPaid !== undefined ? isPaid : true
        if (resolvedIsPaid === false) {
            if (maxDays !== undefined && maxDays !== null && maxDays < 0) {
                return res.status(400).json({ success: false, message: "maxDays must be a positive number" })
            }
        } else {
            if (maxDays === undefined) {
                return res.status(400).json({ success: false, message: "Maximum Days is required" })
            }
            if (maxDays < 0) {
                return res.status(400).json({ success: false, message: "maxDays must be a positive number" })
            }
        }

        // Only Admin can create system defaults
        const isSystem = (isSystemDefault === true || isSystemDefault === "true") && req.Role === "Admin";

        // Org resolution + scope check:
        //   - System default → org is null (Admin only)
        //   - Body org provided → must be within the caller's hierarchy (own + descendants +
        //     any explicit multi-org grant) — lets a parent-org HR create a leave type for a
        //     child org without dropping security (mirrors Department/Designation's
        //     getAccessibleOrgIDSet). Admin has no req.ORGID, so its body org always wins.
        //   - No body org → fall back to the caller's own org (HR/Manager back-compat)
        let normalizedOrgID = null
        if (!isSystem) {
            const allowedOrgs = await getAccessibleOrgIDSet(req)
            const requestedOrgID = organizationID || req.ORGID
            if (!requestedOrgID) {
                return res.status(400).json({ success: false, message: "Organization ID is required" })
            }
            if (allowedOrgs && !allowedOrgs.has(requestedOrgID.toString())) {
                return res.status(403).json({ success: false, message: "Picked organization is outside your scope" })
            }
            normalizedOrgID = requestedOrgID
        }

        const query = { name: name };
        if (isSystem) {
            query.isSystemDefault = true;
        } else {
            query.organizationID = normalizedOrgID;
        }

        const leaveType = await LeaveType.findOne(query)

        if (leaveType) {
            return res.status(400).json({ success: false, message: "Leave type with this name already exists" })
        }

        const newLeaveType = await LeaveType.create({
            name,
            description: description || "",
            // Explicit null (no cap, unpaid types) must not hit the schema's `required`
            // validator on maxDays — normalize to undefined so the schema default (0) applies.
            maxDays: maxDays === null ? undefined : maxDays,
            isHalfDay: isHalfDay || false,
            leaveFor: leaveFor || "All",
            organizationID: isSystem ? null : normalizedOrgID,
            isSystemDefault: isSystem,
            carryForward: carryForward || false,
            maxCarryForward: maxCarryForward || 0,
            carryForwardPeriod: carryForwardPeriod || "April-March",
            isPaid: resolvedIsPaid,
            isCompOff: isCompOff || false,
            setoffLeaveTypeID: setoffLeaveTypeID || null,
            allocationMode: allocationMode || "lump-sum",
            accrualFrequency: accrualFrequency || "monthly",
            // An unpaid leave type has no accrued entitlement to encash.
            encashmentEnabled: resolvedIsPaid === false ? false : (encashmentEnabled || false),
            maxEncashableDays: maxEncashableDays || 0,
            eligibilityRule: eligibilityRule || undefined,
            // Auto-LOP is meaningless for comp-off (separate token pool, not a balance).
            negativeBalancePolicy: isCompOff ? undefined : (negativeBalancePolicy || undefined),
            createdBy: req.HRid || null
        })

        logAction(req, "CREATE", "Leave", newLeaveType._id, "LeaveType", null, newLeaveType.toObject(), `New Leave Type Created: ${newLeaveType.name}`);

        return res.status(200).json({ success: true, message: "Leave type created successfully", data: newLeaveType, type: "CreateLeaveType" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const HandleAllLeaveTypes = async (req, res) => {
    try {
        let query = {};

        if (req.query.type === 'system') {
            query = { isSystemDefault: true };
        } else if (req.Role === "Admin") {
            // Admin can see everything
            query = {};
        } else {
            // HR / Manager / Employee / Admin (with target organizationID)
            const targetOrgID = req.query.organizationID || req.ORGID;

            if (!targetOrgID) {
                if (req.Role === "Admin") {
                    query = {};
                } else {
                    return res.status(400).json({ success: false, message: "Organization ID is required" });
                }
            } else {
                const { Organization } = await import("../models/Organization.model.js")
                const ancestorOrgIDs = [targetOrgID];
                let currentOrg = await Organization.findById(targetOrgID);

                while (currentOrg && currentOrg.parentOrganization) {
                    ancestorOrgIDs.push(currentOrg.parentOrganization);
                    currentOrg = await Organization.findById(currentOrg.parentOrganization.toString());
                }

                // Org-scoped only (ancestors). System defaults are NOT auto-included — a fresh
                // org starts empty and pulls them in explicitly via "Import From Admin" (which
                // creates org-owned copies). The ?type=system branch above still feeds that picker.
                query = {
                    organizationID: { $in: ancestorOrgIDs.map(id => id.toString()) }
                };
            }
        }

        const rawLeaveTypes = await LeaveType.find(query)
            .populate("createdBy", "firstname lastname email role")
            .populate("updatedBy", "firstname lastname email role")
            .populate("organizationID", "name")
            .sort({ createdAt: -1 })

        // Hide same-name ancestor-org leaves (and system defaults) when this user's
        // own org has an override with the same name.
        let leaveTypes = rawLeaveTypes;
        if (req.Role !== "Admin" && req.query.type !== 'system' && req.ORGID) {
            const ownOrgID = req.ORGID.toString();
            const ownOrgNames = new Set(
                rawLeaveTypes
                    .filter(lt => !lt.isSystemDefault && lt.organizationID && lt.organizationID._id?.toString() === ownOrgID)
                    .map(lt => lt.name.toLowerCase())
            );

            leaveTypes = rawLeaveTypes.filter(lt => {
                const ltOrgID = lt.organizationID?._id?.toString();
                const isOwnOrg = !lt.isSystemDefault && ltOrgID === ownOrgID;
                if (isOwnOrg) return true;
                // Hide ancestor-org or system-default copies that have an own-org override
                return !ownOrgNames.has(lt.name.toLowerCase());
            });
        }

        return res.status(200).json({ success: true, message: "All leave types retrieved successfully", data: leaveTypes, type: "AllLeaveTypes" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const HandleActiveLeaveTypes = async (req, res) => {
    try {
        // Admins and HR previewing the Employee dashboard won't have req.EMid
        if (!req.EMid && (req.Role === "Admin" || String(req.Role).startsWith("HR-"))) {
            return res.status(200).json({ success: true, message: "Active leave types retrieved (Preview)", data: [], type: "ActiveLeaveTypes" });
        }

        // Get employee details to filter leave types
        const { Employee } = await import("../models/Employee.model.js")
        const employee = await Employee.findOne({ _id: req.EMid })
            .select("gender maritalStatus compOffBalance leavePlanID joiningDate confirmationDate")
            .lean()

        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" })
        }

        const employeeGender = employee.gender || null
        const employeeMaritalStatus = employee.maritalStatus || null

        // F2 plan-membership: if employee has a leave plan, only types in the plan apply.
        // null plan = legacy behavior (all leave types).
        let planLeaveTypeIDs = null
        let planOverrideMap = new Map()
        if (employee.leavePlanID) {
            const { LeavePlan } = await import("../models/LeavePlan.model.js")
            const plan = await LeavePlan.findById(employee.leavePlanID).lean()
            if (plan && plan.isActive) {
                planLeaveTypeIDs = new Set((plan.leaveTypes || []).map(e => e.leaveTypeID?.toString()).filter(Boolean))
                for (const e of (plan.leaveTypes || [])) {
                    if (e.leaveTypeID) planOverrideMap.set(e.leaveTypeID.toString(), e)
                }
            }
        }

        // Get all active leave types
        // Include system defaults and hierarchy
        const { Organization } = await import("../models/Organization.model.js")
        const targetOrgID = req.query.organizationID || req.ORGID || employee.organizationID;
        const ancestorOrgIDs = [targetOrgID.toString()];
        let currentOrg = await Organization.findById(targetOrgID);

        while (currentOrg && currentOrg.parentOrganization) {
            ancestorOrgIDs.push(currentOrg.parentOrganization.toString());
            currentOrg = await Organization.findById(currentOrg.parentOrganization);
        }

        // Hide system defaults ONLY when the caller is an employee (req.EMid set + Employee role).
        // Admin/HR previewing this endpoint still see system defaults for visibility/debugging.
        const isEmployeeToken = !!req.EMid && req.Role === "Employee"
        const ltQuery = isEmployeeToken
            ? { organizationID: { $in: ancestorOrgIDs }, isSystemDefault: { $ne: true } }
            : { $or: [{ organizationID: { $in: ancestorOrgIDs } }, { isSystemDefault: true }] }

        const allLeaveTypes = await LeaveType.find(ltQuery).sort({ createdAt: -1 }).lean()

        // Same-name override rule still applies for Admin/HR view (hide system default
        // when an org-specific same-named one exists). Employees skip this branch since
        // their query already excluded system defaults.
        const orgSpecificNames = new Set(
            allLeaveTypes.filter(lt => !lt.isSystemDefault).map(lt => (lt.name || "").toLowerCase())
        )
        const activeLeaveTypesFilteredOverrides = allLeaveTypes.filter(lt => {
            if (!isEmployeeToken && lt.isSystemDefault && orgSpecificNames.has((lt.name || "").toLowerCase())) {
                return false
            }
            return lt.isActive !== false
        })

        // Filter leave types based on employee's gender and marital status,
        // and F2 plan membership if the employee has a plan assigned.
        const { isEligibleAsOf } = await import("../utils/eligibilityResolver.js")
        const now = new Date()
        const filteredLeaveTypes = activeLeaveTypesFilteredOverrides.filter(leaveType => {
            // Plan-membership gate (F2): if a plan is assigned, only its leave types apply.
            if (planLeaveTypeIDs && !planLeaveTypeIDs.has(leaveType._id?.toString())) {
                return false
            }

            // Eligibility-rule gate (F1): hide leave types the employee isn't yet eligible for.
            const planOverride = planOverrideMap.get(leaveType._id?.toString()) || null
            if (!isEligibleAsOf(leaveType, employee, now, planOverride)) {
                return false
            }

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

        // If employee has comp-off balance and no comp-off leave type exists, auto-create one for the org
        const compOffBalance = employee.compOffBalance || 0;
        const hasCompOffType = filteredLeaveTypes.some(lt => lt.isCompOff);
        if (compOffBalance > 0 && !hasCompOffType) {
            const compOffType = await LeaveType.findOneAndUpdate(
                { organizationID: req.ORGID, isCompOff: true },
                {
                    $setOnInsert: {
                        name: 'Comp-Off',
                        description: 'Compensatory off earned by working on weekly-offs or holidays',
                        maxDays: 365,
                        isHalfDay: true,
                        isCompOff: true,
                        isPaid: true,
                        isActive: true,
                        leaveFor: 'All',
                        organizationID: req.ORGID,
                    }
                },
                { upsert: true, new: true }
            );
            if (compOffType) filteredLeaveTypes.push(compOffType.toObject ? compOffType.toObject() : compOffType);
        }

        return res.status(200).json({
            success: true,
            message: "Active leave types retrieved successfully",
            data: filteredLeaveTypes,
            type: "ActiveLeaveTypes"
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const HandleLeaveType = async (req, res) => {
    try {
        const { leaveTypeID } = req.params
        const query = req.Role === "Admin" ? { _id: leaveTypeID } : { 
            _id: leaveTypeID,
            $or: [
                { organizationID: req.ORGID },
                { isSystemDefault: true }
            ]
        }
        const leaveType = await LeaveType.findOne(query)
            .populate("createdBy", "firstname lastname email role")
            .populate("updatedBy", "firstname lastname email role")

        if (!leaveType) {
            return res.status(404).json({ success: false, message: "Leave type not found" })
        }

        return res.status(200).json({
            success: true, message: "Leave type retrieved successfully", data: leaveType, type: "GetLeaveType"
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const HandleUpdateLeaveType = async (req, res) => {
    try {
        const { leaveTypeID, UpdatedLeaveType } = req.body

        if (!leaveTypeID || !UpdatedLeaveType) {
            return res.status(400).json({ success: false, message: "Leave type ID and updated data are required" })
        }

        if (UpdatedLeaveType.setoffLeaveTypeID === "") {
            UpdatedLeaveType.setoffLeaveTypeID = null
        }

        // An unpaid (LWP) leave type has no accrued entitlement to encash — enforce that
        // invariant on whichever payload/base-document this update ends up writing to,
        // regardless of which field (isPaid or encashmentEnabled) the caller is touching.
        const enforceUnpaidNoEncashment = (payload, baseIsPaid) => {
            const nextIsPaid = payload.isPaid !== undefined ? payload.isPaid : baseIsPaid
            if (nextIsPaid === false) payload.encashmentEnabled = false
        }

        // Resolve the org scope HR can read from (own org + ancestor orgs + system defaults).
        // Mirrors the list logic so HR can update any leave type they can see.
        let visibleOrgIDs = []
        if (req.Role !== "Admin" && req.ORGID) {
            const { Organization } = await import("../models/Organization.model.js")
            visibleOrgIDs = [req.ORGID.toString()]
            let currentOrg = await Organization.findById(req.ORGID)
            while (currentOrg && currentOrg.parentOrganization) {
                visibleOrgIDs.push(currentOrg.parentOrganization.toString())
                currentOrg = await Organization.findById(currentOrg.parentOrganization.toString())
            }
        }

        const query = req.Role === "Admin" ? { _id: leaveTypeID } : {
            _id: leaveTypeID,
            $or: [
                { organizationID: { $in: visibleOrgIDs } },
                { isSystemDefault: true }
            ]
        }

        const leaveType = await LeaveType.findOne(query)

        if (!leaveType) {
            return res.status(404).json({ success: false, message: "Leave type not found" })
        }

        // For non-Admin: if the leave type belongs to an ancestor org or is a system default
        // (i.e. not owned by this user's org), create/update an override scoped to req.ORGID
        // instead of mutating the shared parent row.
        const isAncestorOrgLeave = !leaveType.isSystemDefault &&
            leaveType.organizationID &&
            leaveType.organizationID.toString() !== req.ORGID?.toString()
        const needsOverride = req.Role !== "Admin" && (leaveType.isSystemDefault || isAncestorOrgLeave)

        if (needsOverride) {
            // Check if an override already exists for this org
            const existingOverride = await LeaveType.findOne({
                name: leaveType.name,
                organizationID: req.ORGID,
                isSystemDefault: false
            });

            if (existingOverride) {
                 // Technically shouldn't happen if frontend is passing the right ID,
                 // but if they passed the system ID and an override exists, update the override
                 enforceUnpaidNoEncashment(UpdatedLeaveType, existingOverride.isPaid)
                 const updatedOverride = await LeaveType.findByIdAndUpdate(
                    existingOverride._id,
                    { ...UpdatedLeaveType, updatedBy: req.HRid || null },
                    { new: true }
                 )
                 logAction(req, "UPDATE", "Leave", updatedOverride._id, "LeaveType", existingOverride.toObject(), updatedOverride.toObject(), `Leave Type Override Updated: ${updatedOverride.name}`);
                 return res.status(200).json({ success: true, message: "Leave type updated successfully", data: updatedOverride, type: "UpdateLeaveType" })
            }

            // Create new override — preserve original creator, mark current user as updater
            const pick = (key) => UpdatedLeaveType[key] !== undefined ? UpdatedLeaveType[key] : leaveType[key];
            const overrideData = {
                name: pick("name"),
                description: pick("description"),
                maxDays: pick("maxDays"),
                isHalfDay: pick("isHalfDay"),
                leaveFor: pick("leaveFor"),
                organizationID: req.ORGID,
                isSystemDefault: false,
                isActive: pick("isActive"),
                carryForward: pick("carryForward"),
                maxCarryForward: pick("maxCarryForward"),
                carryForwardPeriod: pick("carryForwardPeriod"),
                isPaid: pick("isPaid"),
                isCompOff: pick("isCompOff"),
                allocationMode: pick("allocationMode"),
                accrualFrequency: pick("accrualFrequency"),
                encashmentEnabled: pick("encashmentEnabled"),
                maxEncashableDays: pick("maxEncashableDays"),
                setoffLeaveTypeID: pick("setoffLeaveTypeID") || null,
                eligibilityRule: pick("eligibilityRule"),
                negativeBalancePolicy: pick("negativeBalancePolicy"),
                createdBy: leaveType.createdBy || null,
                updatedBy: req.HRid || null
            };
            // Explicit null (no cap, unpaid types) must not hit the schema's `required`
            // validator on maxDays — normalize to undefined so the schema default (0)
            // applies. An unpaid leave type also has no accrued entitlement to encash.
            if (overrideData.maxDays === null) overrideData.maxDays = undefined
            if (overrideData.isPaid === false) overrideData.encashmentEnabled = false

            const newOverride = await LeaveType.create(overrideData);
            logAction(req, "CREATE", "Leave", newOverride._id, "LeaveType", null, newOverride.toObject(), `Leave Type Override Created: ${newOverride.name}`);
            return res.status(200).json({ success: true, message: "Leave type override created successfully", data: newOverride, type: "UpdateLeaveType" })
        }

        // If name is being updated, check for duplicates
        if (UpdatedLeaveType.name && UpdatedLeaveType.name !== leaveType.name) {
            const dupQuery = { name: UpdatedLeaveType.name, _id: { $ne: leaveTypeID } };
            if (leaveType.isSystemDefault) {
                dupQuery.isSystemDefault = true;
            } else {
                dupQuery.organizationID = req.ORGID;
            }
            const duplicate = await LeaveType.findOne(dupQuery)
            if (duplicate) {
                return res.status(400).json({ success: false, message: "Leave type with this name already exists" })
            }
        }

        // Validate maxDays if provided (null — "no cap" for an unpaid type — passes through)
        if (UpdatedLeaveType.maxDays !== undefined && UpdatedLeaveType.maxDays !== null && UpdatedLeaveType.maxDays < 0) {
            return res.status(400).json({ success: false, message: "maxDays must be a positive number" })
        }

        enforceUnpaidNoEncashment(UpdatedLeaveType, leaveType.isPaid)

        const updatedLeaveType = await LeaveType.findByIdAndUpdate(
            leaveTypeID,
            { ...UpdatedLeaveType, updatedBy: req.HRid || null },
            { new: true }
        )

        logAction(req, "UPDATE", "Leave", updatedLeaveType._id, "LeaveType", leaveType.toObject(), updatedLeaveType.toObject(), `Leave Type Updated: ${updatedLeaveType.name}`);

        return res.status(200).json({ success: true, message: "Leave type updated successfully", data: updatedLeaveType, type: "UpdateLeaveType" })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const HandleDeleteLeaveType = async (req, res) => {
    try {
        const { leaveTypeID } = req.body

        if (!leaveTypeID) {
            return res.status(400).json({ success: false, message: "Leave type ID is required" })
        }

        const query = req.Role === "Admin" ? { _id: leaveTypeID } : { _id: leaveTypeID, organizationID: req.ORGID }
        const leaveType = await LeaveType.findOne(query)

        if (!leaveType) {
            return res.status(404).json({ success: false, message: "Leave type not found" })
        }

        // Check if any leaves are using this leave type
        const leavesUsingType = await Leave.findOne({ leaveType: leaveTypeID })

        if (leavesUsingType) {
            return res.status(400).json({ success: false, message: "Cannot delete leave type. It is being used by existing leave requests." })
        }

        // F2 cascade protection: refuse delete if any LeavePlan references this LeaveType.
        const { LeavePlan } = await import("../models/LeavePlan.model.js")
        const planUsingType = await LeavePlan.findOne({ "leaveTypes.leaveTypeID": leaveTypeID }).select("name")
        if (planUsingType) {
            return res.status(400).json({
                success: false,
                message: `Cannot delete leave type. It is included in leave plan "${planUsingType.name}". Remove it from the plan first.`
            })
        }

        await LeaveType.findByIdAndDelete(leaveTypeID)

        logAction(req, "DELETE", "Leave", leaveTypeID, "LeaveType", leaveType.toObject(), null, `Leave Type Deleted: ${leaveType.name}`);

        return res.status(200).json({ success: true, message: "Leave type deleted successfully" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

