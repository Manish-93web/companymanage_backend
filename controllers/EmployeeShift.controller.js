import { EmployeeShift } from "../models/EmployeeShift.model.js";
import { Employee } from "../models/Employee.model.js";
import { Shift } from "../models/Shift.model.js";
import { Organization } from "../models/Organization.model.js";
import { WorkingHours } from "../models/WorkingHours.model.js";
import { ShiftSchedule } from "../models/ShiftSchedule.model.js";
import { fetchDescendantOrganizationIds, fetchAncestorOrganizationIds } from "../utils/hierarchy.js";
import { resolveScopedOrgIds, isOrgInScope } from "../utils/orgScopeGuard.js";
import { resolveManagedEmployeeIDs } from "../utils/managerTeamScope.js";
import { logAction } from "../utils/logger.js";
import { isFullWeeklyOffForEmployee } from "../utils/weeklyOffs.js";
import { getModuleToggle } from "../utils/orgFeatureToggles.js";

// Per-employee shift-assignment core shared by HandleAssignShift + HandleBulkAssignShifts.
// Ends any overlapping active assignment (history-preserving two-case logic), creates the new
// EmployeeShift, and syncs Employee.currentShiftID. Caller does shift/date/permission validation
// first and passes the resolved `fromDate` (start-of-day) + the `effectiveTo` value to store.
const assignShiftToEmployee = async (employeeID, { orgID, shiftID, assignmentType, fromDate, effectiveTo, rotationPattern = [], rotationCycleWeeks, notes, assignedBy, assignedByType }) => {
    const existingAssignment = await EmployeeShift.findOne({
        employeeID,
        isActive: true,
        $or: [{ effectiveTo: null }, { effectiveTo: { $gte: fromDate } }]
    });

    if (existingAssignment) {
        if (existingAssignment.effectiveFrom >= fromDate) {
            // Existing hasn't started yet (or starts same day) — just deactivate it.
            existingAssignment.isActive = false;
        } else {
            // End the existing assignment one day before the new one starts; keep active for history.
            const endDate = new Date(fromDate);
            endDate.setUTCDate(endDate.getUTCDate() - 1);
            endDate.setUTCHours(23, 59, 59, 999);
            existingAssignment.effectiveTo = endDate;
            existingAssignment.isActive = true;
        }
        await existingAssignment.save();
    }

    const assignment = await EmployeeShift.create({
        employeeID,
        organizationID: orgID,
        shiftID,
        assignmentType: assignmentType || "Permanent",
        effectiveFrom: fromDate,
        effectiveTo: effectiveTo,
        rotationPattern: assignmentType === "Rotating" ? rotationPattern : [],
        rotationCycleWeeks: rotationCycleWeeks || 4,
        isActive: true,
        assignedBy,
        assignedByType,
        notes: notes || ""
    });

    await Employee.findByIdAndUpdate(employeeID, {
        currentShiftID: shiftID,
        shiftAssignmentType: assignmentType || "Fixed"
    });

    return assignment;
};

// Assign shift to employee
export const HandleAssignShift = async (req, res) => {
    try {
        const {
            employeeID,
            shiftID,
            assignmentType,
            effectiveFrom,
            effectiveTo,
            rotationPattern,
            rotationCycleWeeks,
            notes
        } = req.body;

        // Get organization ID and user info
        const orgID = req.ORGID || req.body.organizationID;
        const assignedBy = req.userId; // From auth middleware
        const assignedByType = req.userType; // "Admin", "HumanResources", or "Employee" (Managers are Employees)

        // Validate required fields
        if (!employeeID || !shiftID || !effectiveFrom) {
            return res.status(400).json({
                success: false,
                message: "Employee ID, Shift ID, and effective from date are required"
            });
        }

        if (!orgID) {
            return res.status(400).json({
                success: false,
                message: "Organization ID is required"
            });
        }

        // Shift module must be ON for the org — frontend already hides this action when it's
        // off, but the backend is the actual authority (a raw API call could bypass the UI gate).
        const org = await Organization.findById(orgID).select("shiftsEnabled featuresConfig.moduleToggles").lean();
        if (!getModuleToggle(org, 'shiftsEnabled', { legacyPath: 'shiftsEnabled' })) {
            return res.status(403).json({
                success: false,
                message: "The Shift module is not enabled for this organization."
            });
        }

        // Verify employee exists and belongs to organization (Hierarchy aware)
        const employee = await Employee.findById(employeeID);
        if (!employee) {
            return res.status(404).json({
                success: false,
                message: "Employee not found"
            });
        }

        // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
        const allowedOrgIds = [...(await resolveScopedOrgIds(req))];

        if (req.Role === "Manager") {
            // Manager can only assign shifts to their PRIMARY subordinates (cross-org allowed).
            // Matrix is read-only.
            const isPrimary = await Employee.exists({ _id: employeeID, reportingManagerIDs: req.EMid });
            if (!isPrimary) {
                const isMatrix = await Employee.exists({ _id: employeeID, matrixManagerIDs: req.EMid });
                return res.status(403).json({
                    success: false,
                    message: isMatrix
                        ? "Matrix (dotted-line) managers cannot assign shifts. Primary manager must act."
                        : "You can only assign shifts to your direct reports."
                });
            }
        } else if (req.userType !== "Admin" && allowedOrgIds.length > 0) {
            if (!allowedOrgIds.includes(employee.organizationID.toString())) {
                return res.status(403).json({
                    success: false,
                    message: "You don't have permission to assign shifts to this employee"
                });
            }
        }

        // Verify shift exists and belongs to organization — a shift may live on this org or be
        // inherited from a Group-org shift shared down the hierarchy (project_group_org_shared_masters).
        const shiftOrgAncestors = await fetchAncestorOrganizationIds(orgID);
        const allowedShiftOrgIds = [orgID, ...shiftOrgAncestors];
        const shift = await Shift.findOne({ _id: shiftID, organizationID: { $in: allowedShiftOrgIds }, isActive: true });
        if (!shift) {
            return res.status(404).json({
                success: false,
                message: "Shift not found or is inactive"
            });
        }

        // Validate assignment type
        const validTypes = ["Permanent", "Temporary", "Rotating"];
        if (assignmentType && !validTypes.includes(assignmentType)) {
            return res.status(400).json({
                success: false,
                message: `Invalid assignment type. Must be one of: ${validTypes.join(", ")}`
            });
        }

        // Validate dates
        const fromDate = new Date(effectiveFrom);
        fromDate.setUTCHours(0, 0, 0, 0);
        if (isNaN(fromDate.getTime())) {
            return res.status(400).json({
                success: false,
                message: "Invalid effective from date"
            });
        }

        if (effectiveTo) {
            const toDate = new Date(effectiveTo);
            toDate.setUTCHours(23, 59, 59, 999);
            if (isNaN(toDate.getTime())) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid effective to date"
                });
            }
            if (toDate <= fromDate) {
                return res.status(400).json({
                    success: false,
                    message: "Effective to date must be after effective from date"
                });
            }
        }

        // Validate rotation pattern for rotating shifts
        if (assignmentType === "Rotating") {
            if (!rotationPattern || rotationPattern.length === 0) {
                return res.status(400).json({
                    success: false,
                    message: "Rotation pattern is required for rotating shift assignments"
                });
            }

            // Validate each rotation pattern entry
            for (const pattern of rotationPattern) {
                if (!pattern.shiftID || !pattern.weekNumber) {
                    return res.status(400).json({
                        success: false,
                        message: "Each rotation pattern must have shiftID and weekNumber"
                    });
                }

                // Verify shift exists
                const patternShift = await Shift.findOne({
                    _id: pattern.shiftID,
                    organizationID: { $in: allowedShiftOrgIds },
                    isActive: true
                });
                if (!patternShift) {
                    return res.status(400).json({
                        success: false,
                        message: `Shift ${pattern.shiftID} in rotation pattern not found or inactive`
                    });
                }

                // Validate week number
                if (pattern.weekNumber < 1 || pattern.weekNumber > (rotationCycleWeeks || 4)) {
                    return res.status(400).json({
                        success: false,
                        message: `Week number must be between 1 and ${rotationCycleWeeks || 4}`
                    });
                }

                // Validate days of week
                if (pattern.daysOfWeek && pattern.daysOfWeek.length > 0) {
                    const invalidDays = pattern.daysOfWeek.filter(day => day < 0 || day > 6);
                    if (invalidDays.length > 0) {
                        return res.status(400).json({
                            success: false,
                            message: "Days of week in rotation pattern must be between 0 and 6"
                        });
                    }
                }
            }
        }

        // End any overlapping assignment + create new + sync employee — shared core.
        const assignment = await assignShiftToEmployee(employeeID, {
            orgID, shiftID, assignmentType, fromDate,
            effectiveTo: effectiveTo ? new Date(effectiveTo) : null,
            rotationPattern, rotationCycleWeeks, notes, assignedBy, assignedByType
        });

        logAction(req, "CREATE", "EmployeeShift", assignment._id, "EmployeeShift", {}, {
            employeeID, shiftID, assignmentType: assignmentType || "Permanent", effectiveFrom: fromDate
        }, `Shift assigned to employee ${employeeID}`);

        // Populate and return
        const populatedAssignment = await EmployeeShift.findById(assignment._id)
            .populate('employeeID', 'firstname lastname empCode email')
            .populate('shiftID')
            .populate('assignedBy', 'firstname lastname email');

        return res.status(201).json({
            success: true,
            message: "Shift assigned successfully",
            data: populatedAssignment
        });

    } catch (error) {
        // console.error("Error assigning shift:", error);

        // Handle duplicate/overlap error from model validation
        if (error.message.includes('already has an active shift assignment')) {
            return res.status(400).json({
                success: false,
                message: error.message
            });
        }

        return res.status(500).json({
            success: false,
            message: error.message || "Failed to assign shift"
        });
    }
};

// Get employee's shift assignment history
export const HandleGetEmployeeShiftHistory = async (req, res) => {
    try {
        // SECURITY — the org-scope check below only ever ran for Admin/HR/Manager callers
        // (the exact same role disjunction is mirrored here, inverted). A plain Employee —
        // the fall-through case matching none of those — hit no check at all, so any
        // employee token could read ANY other employee's full cross-org shift history by
        // passing an arbitrary id in the URL. Self-pin that caller to their own record
        // first, before the org-scope branch below even runs.
        const isPrivilegedCaller = req.userType === "Admin" || req.userType === "HumanResources" || req.userType === "Manager" || req.Role === "Manager";
        const employeeID = (!isPrivilegedCaller && req.EMid) ? req.EMid : req.params.employeeID;
        const orgID = req.ORGID;

        if (!employeeID) {
            return res.status(400).json({
                success: false,
                message: "Employee ID is required"
            });
        }

        // Verify employee exists
        const employee = await Employee.findById(employeeID);
        if (!employee) {
            return res.status(404).json({
                success: false,
                message: "Employee not found"
            });
        }

        // Verify organization ownership (Hierarchy aware)
        if ((req.userType === "Admin" || req.userType === "HumanResources" || req.userType === "Manager" || req.Role === "Manager") && orgID) {
            const allowedOrgIds = [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md

            if (!allowedOrgIds.includes(employee.organizationID.toString())) {
                return res.status(403).json({
                    success: false,
                    message: "You don't have permission to access this employee's data"
                });
            }
        }

        const history = await EmployeeShift.getEmployeeHistory(employeeID);

        return res.status(200).json({
            success: true,
            message: "Employee shift history retrieved successfully",
            data: history
        });

    } catch (error) {
        // console.error("Error fetching shift history:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to fetch shift history"
        });
    }
};

// Get employee's current shift assignment
export const HandleGetCurrentShift = async (req, res) => {
    try {
        const { date } = req.query;
        const orgID = req.ORGID;
        const employeeID = req.params.employeeID || req.userId;

        if (!employeeID) {
            return res.status(400).json({
                success: false,
                message: "Employee ID not found in token"
            });
        }

        // Verify employee exists
        const employee = await Employee.findById(employeeID);
        if (!employee) {
            return res.status(404).json({
                success: false,
                message: "Employee not found"
            });
        }

        // Verify permission.
        //
        // Managers are often userType "Employee" but req.Role "Manager".
        //
        // A PERMITTED employee (RBAC role such as "HR Executive"/"Accounts Executive") is ALSO
        // userType "Employee" with req.Role "Employee" — the old check 403'd them on every
        // colleague, which is the same role-string-vs-permission conflation that broke
        // /working-hours/weekly-offs. Their real authority is org scope: isOrgInScope covers
        // own tree ∪ explicit grant and returns false for a plain employee looking outside it.
        // Self-access is always allowed and is checked first, so a plain employee reading THEIR
        // OWN shift never depends on scope at all.
        const isSelf = String(req.userId) === String(employeeID);
        if (!isSelf && req.userType === "Employee" && req.Role !== "Manager") {
            if (!(await isOrgInScope(req, employee.organizationID))) {
                return res.status(403).json({
                    success: false,
                    message: "You don't have permission to access this employee's data"
                });
            }
        }

        if ((req.userType === "Admin" || req.userType === "HumanResources" || req.userType === "Manager" || req.Role === "Manager") && orgID) {
            const allowedOrgIds = [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md

            if (!allowedOrgIds.includes(employee.organizationID.toString())) {
                return res.status(403).json({
                    success: false,
                    message: "You don't have permission to access this employee's data"
                });
            }
        }

        const targetDate = date ? new Date(date) : new Date();
        targetDate.setUTCHours(0, 0, 0, 0);
        
        // 1. Check ShiftSchedule for Overrides (Highest Priority)
        // We look for a schedule for this specific employee and date
        const scheduleOverride = await ShiftSchedule.findOne({
            employeeID: employeeID,
            date: {
                $gte: targetDate,
                $lt: new Date(targetDate.getTime() + 24 * 60 * 60 * 1000)
            },
            status: { $ne: "Cancelled" }
        }).populate('shiftID');

        let currentShift = null;
        let isWeeklyOff = false;
        let isHoliday = false;
        let overrideType = null;
        let currentAssignment = null; // hoisted so it's available in the response

        if (scheduleOverride) {
            if (scheduleOverride.type === "WeeklyOff") {
                isWeeklyOff = true;
                overrideType = "WeeklyOff";
            } else if (scheduleOverride.type === "Shift" && scheduleOverride.shiftID) {
                currentShift = scheduleOverride.shiftID;
                overrideType = "Shift";
            }
            // Add Holiday logic if extended later
        }

        // 2. If no override, proceed with normal Shift/WeeklyOff logic
        if (!overrideType) {
            // Determine Weekly Off based on Employee (effective-dated) or Org settings
            const workingHours = await WorkingHours.findOne({
                organizationID: employee.organizationID,
                isActive: true
            });
            if (isFullWeeklyOffForEmployee(targetDate, employee, workingHours)) {
                isWeeklyOff = true;
            }

            currentAssignment = await EmployeeShift.getCurrentAssignment(employeeID, targetDate);

            // If no current assignment, check for upcoming
            if (!currentAssignment) {
                currentAssignment = await EmployeeShift.findOne({
                    employeeID,
                    isActive: true,
                    effectiveFrom: { $gt: targetDate }
                })
                    .populate('shiftID')
                    .sort({ effectiveFrom: 1 });
            }

            if (currentAssignment && currentAssignment.shiftID) {
                currentShift = currentAssignment.shiftID;
            }
        }

        // For schedule overrides, still fetch the regular assignment for metadata (type, effectiveFrom, etc.)
        if (overrideType && !currentAssignment) {
            currentAssignment = await EmployeeShift.getCurrentAssignment(employeeID, targetDate);
        }

        return res.status(200).json({
            success: true,
            message: "Current shift details retrieved successfully",
            data: {
                shiftID: currentShift,
                weeklyOffs: employee.weeklyOffs || [],
                assignmentType: currentAssignment?.assignmentType || null,
                effectiveFrom: currentAssignment?.effectiveFrom || null,
                effectiveTo: currentAssignment?.effectiveTo || null,
                isWeeklyOff: isWeeklyOff,
                isHoliday: isHoliday,
                scheduleSource: overrideType ? "ScheduleOverride" : "RegularAssignment",
                date: targetDate,
            }
        });


    } catch (error) {
        // console.error("Error fetching current shift:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to fetch current shift"
        });
    }
};

// Update shift assignment
export const HandleUpdateAssignment = async (req, res) => {
    try {
        const { id } = req.params;
        const updateData = req.body;
        const orgID = req.ORGID;

        if (!id) {
            return res.status(400).json({
                success: false,
                message: "Assignment ID is required"
            });
        }

        // Find existing assignment
        const existingAssignment = await EmployeeShift.findById(id);

        if (!existingAssignment) {
            return res.status(404).json({
                success: false,
                message: "Shift assignment not found"
            });
        }

        // Authorization (Hierarchy aware). Manager → only their PRIMARY subordinates'
        // assignments (matrix/team = read-only, same rule as assign); HR → own org + descendants.
        if (req.Role === "Manager" || req.userType === "Manager") {
            const { primarySet } = await resolveManagedEmployeeIDs(req.EMid);
            if (!primarySet.has(existingAssignment.employeeID.toString())) {
                return res.status(403).json({
                    success: false,
                    message: "You can only manage shift assignments for your direct reports."
                });
            }
        } else if ((req.userType === "Admin" || req.userType === "HumanResources") && orgID) {
            const allowedOrgIds = [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md

            if (!allowedOrgIds.includes(existingAssignment.organizationID.toString())) {
                return res.status(403).json({
                    success: false,
                    message: "You don't have permission to update this assignment"
                });
            }
        }

        // Validate dates if being updated
        if (updateData.effectiveFrom) {
            const fromDate = new Date(updateData.effectiveFrom);
            fromDate.setUTCHours(0, 0, 0, 0);
            if (isNaN(fromDate.getTime())) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid effective from date"
                });
            }
        }

        if (updateData.effectiveTo) {
            const toDate = new Date(updateData.effectiveTo);
            toDate.setUTCHours(23, 59, 59, 999);
            if (isNaN(toDate.getTime())) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid effective to date"
                });
            }

            const fromDate = updateData.effectiveFrom ?
                new Date(updateData.effectiveFrom) :
                existingAssignment.effectiveFrom;

            if (toDate <= fromDate) {
                return res.status(400).json({
                    success: false,
                    message: "Effective to date must be after effective from date"
                });
            }
        }

        // Validate shift if being updated — shift may live on the assignment's org or be
        // inherited from a Group-org shift shared down the hierarchy (project_group_org_shared_masters).
        if (updateData.shiftID) {
            const assignmentOrgAncestors = await fetchAncestorOrganizationIds(existingAssignment.organizationID);
            const shift = await Shift.findOne({
                _id: updateData.shiftID,
                organizationID: { $in: [existingAssignment.organizationID, ...assignmentOrgAncestors] },
                isActive: true
            });
            if (!shift) {
                return res.status(404).json({
                    success: false,
                    message: "Shift not found or is inactive"
                });
            }
        }

        // Update assignment
        const updatedAssignment = await EmployeeShift.findByIdAndUpdate(
            id,
            updateData,
            { new: true, runValidators: true }
        )
            .populate('employeeID', 'firstname lastname empCode email')
            .populate('shiftID')
            .populate('assignedBy', 'firstname lastname email');

        // Update employee's current shift if this is the active assignment
        if (updatedAssignment.isActive && updatedAssignment.isCurrentlyActive) {
            await Employee.findByIdAndUpdate(updatedAssignment.employeeID._id, {
                currentShiftID: updatedAssignment.shiftID._id,
                shiftAssignmentType: updatedAssignment.assignmentType
            });
        }

        logAction(req, "UPDATE", "EmployeeShift", id, "EmployeeShift", existingAssignment.toObject(), updateData,
            `Shift assignment updated for employee ${existingAssignment.employeeID}`);

        return res.status(200).json({
            success: true,
            message: "Shift assignment updated successfully",
            data: updatedAssignment
        });

    } catch (error) {
        // console.error("Error updating assignment:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to update shift assignment"
        });
    }
};

// Remove/deactivate shift assignment
export const HandleRemoveAssignment = async (req, res) => {
    try {
        const { id } = req.params;
        const orgID = req.ORGID;

        if (!id) {
            return res.status(400).json({
                success: false,
                message: "Assignment ID is required"
            });
        }

        // Find existing assignment
        const existingAssignment = await EmployeeShift.findById(id);

        if (!existingAssignment) {
            return res.status(404).json({
                success: false,
                message: "Shift assignment not found"
            });
        }

        // Authorization (Hierarchy aware). Manager → only their PRIMARY subordinates'
        // assignments (matrix/team = read-only, same rule as assign); HR → own org + descendants.
        if (req.Role === "Manager" || req.userType === "Manager") {
            const { primarySet } = await resolveManagedEmployeeIDs(req.EMid);
            if (!primarySet.has(existingAssignment.employeeID.toString())) {
                return res.status(403).json({
                    success: false,
                    message: "You can only manage shift assignments for your direct reports."
                });
            }
        } else if ((req.userType === "Admin" || req.userType === "HumanResources") && orgID) {
            const allowedOrgIds = [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md

            if (!allowedOrgIds.includes(existingAssignment.organizationID.toString())) {
                return res.status(403).json({
                    success: false,
                    message: "You don't have permission to remove this assignment"
                });
            }
        }

        // Soft delete by setting isActive to false and effectiveTo to now
        const now = new Date();
        now.setUTCHours(23, 59, 59, 999);
        await EmployeeShift.findByIdAndUpdate(id, {
            isActive: false,
            effectiveTo: now
        });

        // Clear employee's current shift if this was the active assignment
        if (existingAssignment.isActive) {
            await Employee.findByIdAndUpdate(existingAssignment.employeeID, {
                currentShiftID: null
            });
        }

        logAction(req, "DELETE", "EmployeeShift", id, "EmployeeShift", existingAssignment.toObject(), {},
            `Shift assignment removed for employee ${existingAssignment.employeeID}`);

        return res.status(200).json({
            success: true,
            message: "Shift assignment removed successfully"
        });

    } catch (error) {
        // console.error("Error removing assignment:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to remove shift assignment"
        });
    }
};

// Bulk assign shifts to multiple employees
export const HandleBulkAssignShifts = async (req, res) => {
    try {
        const { employeeIDs, shiftID, assignmentType, effectiveFrom, effectiveTo, notes } = req.body;

        // Get organization ID and user info
        const orgID = req.ORGID || req.body.organizationID;
        const assignedBy = req.userId;
        const assignedByType = req.userType; // "Admin", "HumanResources", or "Employee" (Managers are Employees)

        // Validate required fields
        if (!employeeIDs || !Array.isArray(employeeIDs) || employeeIDs.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Employee IDs array is required and must not be empty"
            });
        }

        if (!shiftID || !effectiveFrom) {
            return res.status(400).json({
                success: false,
                message: "Shift ID and effective from date are required"
            });
        }

        if (!orgID) {
            return res.status(400).json({
                success: false,
                message: "Organization ID is required"
            });
        }

        // Shift module must be ON for the org — see the same check in HandleAssignShift.
        const bulkOrg = await Organization.findById(orgID).select("shiftsEnabled featuresConfig.moduleToggles").lean();
        if (!getModuleToggle(bulkOrg, 'shiftsEnabled', { legacyPath: 'shiftsEnabled' })) {
            return res.status(403).json({
                success: false,
                message: "The Shift module is not enabled for this organization."
            });
        }

        // Verify shift exists — a shift may live on this org or be inherited from a Group-org
        // shift shared down the hierarchy (project_group_org_shared_masters).
        const bulkOrgAncestors = await fetchAncestorOrganizationIds(orgID);
        const shift = await Shift.findOne({ _id: shiftID, organizationID: { $in: [orgID, ...bulkOrgAncestors] }, isActive: true });
        if (!shift) {
            return res.status(404).json({
                success: false,
                message: "Shift not found or is inactive"
            });
        }

        // Validate dates
        const fromDate = new Date(effectiveFrom);
        fromDate.setUTCHours(0, 0, 0, 0);
        if (isNaN(fromDate.getTime())) {
            return res.status(400).json({
                success: false,
                message: "Invalid effective from date"
            });
        }

        let toDate = null;
        if (effectiveTo) {
            toDate = new Date(effectiveTo);
            toDate.setUTCHours(23, 59, 59, 999);
            if (isNaN(toDate.getTime())) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid effective to date"
                });
            }
            if (toDate <= fromDate) {
                return res.status(400).json({
                    success: false,
                    message: "Effective to date must be after effective from date"
                });
            }
        }

        const results = {
            successful: [],
            failed: []
        };

        // Permission scope, computed ONCE before the loop:
        //   - Manager → may assign ONLY to PRIMARY subordinates (matrix/team-only = read-only),
        //     the same rule HandleAssignShift enforces. Uses the shared team-aware resolver.
        //   - HR/others → limited to own org + descendants.  Admin → unrestricted.
        const allowedOrgIds = [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md
        let managerPrimarySet = null;
        if (req.Role === "Manager") {
            const { primarySet } = await resolveManagedEmployeeIDs(req.EMid);
            managerPrimarySet = primarySet;
        }

        // Process each employee
        for (const employeeID of employeeIDs) {
            try {
                // Verify employee exists and belongs to organization (Hierarchy aware)
                const employee = await Employee.findById(employeeID);
                if (!employee || employee.status !== 'Active') {
                    results.failed.push({
                        employeeID,
                        reason: "Employee not found or not active"
                    });
                    continue;
                }

                // Authorization — Manager: primary subordinate only; HR: org scope; Admin: all.
                if (req.Role === "Manager") {
                    if (!managerPrimarySet || !managerPrimarySet.has(employeeID.toString())) {
                        results.failed.push({
                            employeeID,
                            reason: "You can only assign shifts to your direct reports."
                        });
                        continue;
                    }
                } else if (req.userType !== "Admin" && allowedOrgIds.length > 0) {
                    if (!allowedOrgIds.includes(employee.organizationID.toString())) {
                        results.failed.push({
                            employeeID,
                            reason: "You don't have permission to assign shifts to this employee"
                        });
                        continue;
                    }
                }

                // End any overlapping assignment + create new + sync employee — shared core.
                const assignment = await assignShiftToEmployee(employeeID, {
                    orgID, shiftID, assignmentType, fromDate, effectiveTo: toDate,
                    notes, assignedBy, assignedByType
                });

                results.successful.push({
                    employeeID,
                    employeeName: `${employee.firstname} ${employee.lastname}`,
                    assignmentID: assignment._id
                });

            } catch (error) {
                results.failed.push({
                    employeeID,
                    reason: error.message
                });
            }
        }

        logAction(req, "BULK_CREATE", "EmployeeShift", null, "EmployeeShift", {}, {
            shiftID, employeeCount: results.successful.length, successfulIDs: results.successful.map(r => r.employeeID)
        }, `Bulk shift assignment: ${results.successful.length}/${employeeIDs.length} succeeded`);

        return res.status(200).json({
            success: true,
            message: `Bulk assignment completed. ${results.successful.length} successful, ${results.failed.length} failed.`,
            data: {
                total: employeeIDs.length,
                successful: results.successful.length,
                failed: results.failed.length,
                results
            }
        });

    } catch (error) {
        // console.error("Error in bulk assignment:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to perform bulk assignment"
        });
    }
};

// Get all employees on a specific shift
export const HandleGetEmployeesOnShift = async (req, res) => {
    try {
        const { shiftID } = req.params;
        const { date } = req.query;
        const orgID = req.ORGID;

        if (!shiftID || shiftID === 'undefined') {
            return res.status(400).json({
                success: false,
                message: "Valid Shift ID is required"
            });
        }

        // Verify shift exists
        const shift = await Shift.findById(shiftID);
        if (!shift) {
            return res.status(404).json({
                success: false,
                message: "Shift not found"
            });
        }

        // Verify organization ownership (Hierarchy aware)
        if ((req.userType === "Admin" || req.userType === "HumanResources" || req.userType === "Manager" || req.Role === "Manager") && orgID) {
            const allowedOrgIds = [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md

            if (!allowedOrgIds.includes(shift.organizationID.toString())) {
                return res.status(403).json({
                    success: false,
                    message: "You don't have permission to access this shift"
                });
            }
        }

        const targetDate = date ? new Date(date) : new Date();
        targetDate.setUTCHours(0, 0, 0, 0);
        const employees = await EmployeeShift.getEmployeesOnShift(shiftID, targetDate);

        return res.status(200).json({
            success: true,
            message: "Employees on shift retrieved successfully",
            data: {
                shift,
                employeeCount: employees.length,
                employees
            }
        });

    } catch (error) {
        // console.error("Error fetching employees on shift:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to fetch employees on shift"
        });
    }
};
