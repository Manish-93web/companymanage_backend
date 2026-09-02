import { ShiftSchedule } from "../models/ShiftSchedule.model.js";
import { isOrgInScope } from "../utils/orgScopeGuard.js";
import { Employee } from "../models/Employee.model.js";
import { Shift } from "../models/Shift.model.js";
import { EmployeeShift } from "../models/EmployeeShift.model.js";
import { WorkingHours } from "../models/WorkingHours.model.js";
import { logAction } from "../utils/logger.js";
import { isFullWeeklyOffForEmployee } from "../utils/weeklyOffs.js";
import { generateShiftSchedules, resolveAssignmentShiftId } from "../utils/shiftScheduleGenerator.js";
import { isRosterLocked, getLockedMonthSet } from "../utils/shiftRosterLock.js";

// Create schedule entry
export const HandleCreateSchedule = async (req, res) => {
    try {
        const { employeeID, date, shiftID, isOverride, overrideReason, notes } = req.body;

        // Get organization ID and user info
        const orgID = req.ORGID || req.body.organizationID;
        const createdBy = req.userId;
        const createdByType = req.userType;

        // Validate required fields
        if (!employeeID || !date || !shiftID) {
            return res.status(400).json({
                success: false,
                message: "Employee ID, date, and shift ID are required"
            });
        }

        if (!orgID) {
            return res.status(400).json({
                success: false,
                message: "Organization ID is required"
            });
        }

        // Validate date
        const scheduleDate = new Date(date);
        scheduleDate.setUTCHours(0, 0, 0, 0);
        if (isNaN(scheduleDate.getTime())) {
            return res.status(400).json({
                success: false,
                message: "Invalid date format"
            });
        }

        // Roster lock — a Locked month is frozen until HR/Admin explicitly unlocks it.
        if (await isRosterLocked(orgID, scheduleDate)) {
            return res.status(423).json({
                success: false,
                message: "The shift roster for this month is locked. Unlock it before making changes."
            });
        }

        // Verify employee exists and belongs to organization
        const employee = await Employee.findOne({ _id: employeeID, organizationID: orgID });
        if (!employee || employee.status !== 'Active') {
            return res.status(403).json({
                success: false,
                message: "Schedule creation denied: Employee is not active or doesn't belong to this organization"
            });
        }

        // Verify shift exists and belongs to organization
        const shift = await Shift.findOne({ _id: shiftID, organizationID: orgID, isActive: true });
        if (!shift) {
            return res.status(404).json({
                success: false,
                message: "Shift not found or is inactive"
            });
        }

        // Check if schedule already exists for this employee and date
        const existingSchedule = await ShiftSchedule.findOne({
            employeeID,
            date: scheduleDate
        });

        if (existingSchedule) {
            return res.status(400).json({
                success: false,
                message: "Schedule already exists for this employee on this date. Use update instead."
            });
        }

        // If not an override, verify employee has a shift assignment
        if (!isOverride) {
            const assignment = await EmployeeShift.getCurrentAssignment(employeeID, scheduleDate);
            if (!assignment) {
                return res.status(400).json({
                    success: false,
                    message: "Employee has no active shift assignment for this date. Use override if needed."
                });
            }
        }

        // Create schedule
        const schedule = await ShiftSchedule.create({
            employeeID,
            organizationID: orgID,
            date: scheduleDate,
            shiftID,
            isOverride: isOverride || false,
            overrideReason: overrideReason || "",
            status: "Scheduled",
            createdBy,
            createdByType,
            notes: notes || ""
        });

        // Populate and return
        const populatedSchedule = await ShiftSchedule.findById(schedule._id)
            .populate('employeeID', 'firstname lastname empCode email')
            .populate('shiftID')
            .populate('createdBy', 'firstname lastname email');

        logAction(req, "CREATE", "ShiftSchedule", schedule._id, "ShiftSchedule", {}, {
            employeeID, date: scheduleDate, shiftID, isOverride: isOverride || false
        }, `Shift schedule created for employee ${employeeID} on ${date}`);

        return res.status(201).json({
            success: true,
            message: "Schedule created successfully",
            data: populatedSchedule
        });

    } catch (error) {
        console.error("Error creating schedule:", error);

        // Handle duplicate key error
        if (error.code === 11000) {
            return res.status(400).json({
                success: false,
                message: "Schedule already exists for this employee on this date"
            });
        }

        return res.status(500).json({
            success: false,
            message: error.message || "Failed to create schedule"
        });
    }
};

// Get employee's schedule
export const HandleGetEmployeeSchedule = async (req, res) => {
    try {
        const { startDate, endDate, date } = req.query;
        const orgID = req.ORGID;
        const employeeID = req.params.employeeID || req.EMid; // From param or Token

        if (!employeeID) {
            return res.status(400).json({
                success: false,
                message: "Employee ID not found in token"
            });
        }

        // Verify employee exists
        const employee = await Employee.findById(employeeID);
        if (!employee || employee.status !== 'Active') {
            return res.status(403).json({
                success: false,
                message: "Access denied: Employee is not active"
            });
        }
        // Debug: Check total schedules count
        const totalSchedules = await ShiftSchedule.countDocuments({ employeeID });
        console.log(`DEBUG: Total schedules for ${employeeID}: ${totalSchedules}`);

        // Verify organization ownership.
        //
        // Two fixes here (2026-08-11):
        //  1. Was EXACT-org (`employee.organizationID !== orgID`), so even a parent-org HR was
        //     refused for a child-org employee they can already see in every list. isOrgInScope
        //     is the shared guard: own tree ∪ explicit multi-org grant.
        //  2. The `else if (userType === "Employee" && userId !== employeeID)` branch blanket-
        //     403'd a PERMITTED employee (RBAC role holder) on every colleague — the same
        //     role-string-vs-permission conflation that broke /working-hours/weekly-offs and
        //     /employee-shifts/current. The route now gates this with
        //     authorize("SHIFT_MANAGE", { allowSelf: true }), so reaching here means the caller
        //     is either the subject themselves or holds the key; org scope is the remaining
        //     question and applies uniformly to every caller type.
        const isSelf = String(req.userId) === String(employeeID);
        if (!isSelf && !(await isOrgInScope(req, employee.organizationID))) {
            return res.status(403).json({
                success: false,
                message: "You don't have permission to access this employee's schedule"
            });
        }

        let schedule;

        if (date) {
            // Get schedule for specific date
            schedule = await ShiftSchedule.getScheduleForDate(employeeID, new Date(date));
        } else if (startDate && endDate) {
            // Get schedule for date range
            schedule = await ShiftSchedule.getScheduleRange(
                employeeID,
                new Date(startDate),
                new Date(endDate)
            );
        } else if (req.query.month && req.query.year) {
            // Get schedule for specific month (New)
            const month = parseInt(req.query.month);
            const year = parseInt(req.query.year);
            const start = new Date(year, month - 1, 1); // First day of month
            const end = new Date(year, month, 0); // Last day of month

            schedule = await ShiftSchedule.getScheduleRange(
                employeeID,
                start,
                end
            );
        } else {
            return res.status(400).json({
                success: false,
                message: "Either 'date', 'startDate'/'endDate', or 'month'/'year' are required"
            });
        }

        return res.status(200).json({
            success: true,
            message: "Employee schedule retrieved successfully",
            data: schedule
        });

    } catch (error) {
        console.error("Error fetching employee schedule:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to fetch employee schedule"
        });
    }
};

// Get all schedules for a specific date
export const HandleGetScheduleByDate = async (req, res) => {
    try {
        const { date } = req.query;
        const orgID = req.ORGID || req.query.organizationID;

        if (!date) {
            return res.status(400).json({
                success: false,
                message: "Date is required"
            });
        }

        if (!orgID && orgID !== "All") {
            return res.status(400).json({
                success: false,
                message: "Organization ID is required"
            });
        }

        const scheduleDate = new Date(date);
        scheduleDate.setUTCHours(0, 0, 0, 0);
        if (isNaN(scheduleDate.getTime())) {
            return res.status(400).json({
                success: false,
                message: "Invalid date format"
            });
        }

        const schedules = await ShiftSchedule.getSchedulesForDate(orgID, scheduleDate);

        // Group by shift
        const groupedByShift = {};
        schedules.forEach(schedule => {
            const shiftId = schedule.shiftID._id.toString();
            if (!groupedByShift[shiftId]) {
                groupedByShift[shiftId] = {
                    shift: schedule.shiftID,
                    employees: [],
                    count: 0
                };
            }
            groupedByShift[shiftId].employees.push(schedule.employeeID);
            groupedByShift[shiftId].count++;
        });

        return res.status(200).json({
            success: true,
            message: "Schedules retrieved successfully",
            data: {
                date: scheduleDate,
                totalSchedules: schedules.length,
                schedules,
                groupedByShift: Object.values(groupedByShift)
            }
        });

    } catch (error) {
        console.error("Error fetching schedules by date:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to fetch schedules"
        });
    }
};

// Get month schedule
export const HandleGetMonthSchedule = async (req, res) => {
    try {
        const { year, month } = req.query;
        let orgID = req.ORGID || req.query.organizationID;

        if (!year || !month) {
            return res.status(400).json({
                success: false,
                message: "Year and month are required"
            });
        }

        // Admin with no org selected or "all" → show all orgs
        if (req.AdminId && (!orgID || orgID === "all" || orgID === "All")) {
            orgID = "All";
        }

        if (!orgID && orgID !== "All") {
            return res.status(400).json({
                success: false,
                message: "Organization ID is required"
            });
        }

        const yearNum = parseInt(year);
        const monthNum = parseInt(month);

        // console.log(`[DEBUG] GetMonthSchedule: Year=${yearNum}, Month=${monthNum}, OrgID=${orgID}`);

        if (monthNum < 1 || monthNum > 12) {
            return res.status(400).json({
                success: false,
                message: "Month must be between 1 and 12"
            });
        }

        // 1. Get Explicit Schedules (Overrides/Manual)
        const specificSchedules = await ShiftSchedule.getMonthSchedule(orgID, yearNum, monthNum);
        // console.log(`[DEBUG] Specific Schedules Found: ${specificSchedules.length}`);

        // 2. Get Assignments (Automatic) to fill in gaps
        const startDate = new Date(Date.UTC(yearNum, monthNum - 1, 1, 0, 0, 0, 0));

        const endDate = new Date(Date.UTC(yearNum, monthNum, 0, 23, 59, 59, 999));

        // console.log(`[DEBUG] Date Range: ${startDate.toISOString()} to ${endDate.toISOString()}`);

        const assignmentQuery = {
            isActive: true,
            effectiveFrom: { $lte: endDate },
            $or: [
                { effectiveTo: null },
                { effectiveTo: { $gte: startDate } }
            ]
        };

        if (orgID && orgID !== "All") {
            assignmentQuery.organizationID = orgID;
        }

        const assignments = await EmployeeShift.find(assignmentQuery)
            .populate('employeeID', 'firstname lastname empCode email weeklyOffs weeklyOffVersions organizationID')
            .populate('shiftID')
            .populate('rotationPattern.shiftID')
            .lean();

        // Pre-fetch WorkingHours for all relevant Orgs
        const distinctOrgIDs = [...new Set(assignments.map(a => a.organizationID?.toString()).filter(Boolean))];
        const orgWorkingHoursMap = new Map();
        
        if (distinctOrgIDs.length > 0) {
            const configs = await WorkingHours.find({ 
                organizationID: { $in: distinctOrgIDs },
                isActive: true 
            });
            configs.forEach(conf => {
                orgWorkingHoursMap.set(conf.organizationID.toString(), conf);
            });
        }

        // 3. Merge: specificSchedules take precedence
        const scheduleMap = new Map();
        // Key: `${empId}_${dateStr}`

        // Add specific schedules to map
        specificSchedules.forEach(sch => {
            if (sch.employeeID && sch.date) {
                const key = `${sch.employeeID._id}_${sch.date.toISOString().split('T')[0]}`;
                scheduleMap.set(key, sch);
            }
        });

        const combinedSchedules = [...specificSchedules];

        // Process assignments
        for (const assignment of assignments) {
            if (!assignment.employeeID || !assignment.shiftID) continue;

            // Determine overlap range
            let iterDate = new Date(Math.max(startDate, assignment.effectiveFrom));
            iterDate.setUTCHours(0, 0, 0, 0);

            const limitDate = assignment.effectiveTo ? new Date(Math.min(endDate, assignment.effectiveTo)) : endDate;
            limitDate.setUTCHours(0, 0, 0, 0);

            while (iterDate <= limitDate) {
                const dateStr = iterDate.toISOString().split('T')[0];
                const key = `${assignment.employeeID._id}_${dateStr}`;

                if (!scheduleMap.has(key)) {
                    // Check for Weekly Off — effective-dated on both the employee and org
                    // sides via isFullWeeklyOffForEmployee (canonical precedence: personal
                    // override exclusive when set, else org config).
                    const employee = assignment.employeeID;
                    const orgId = assignment.organizationID?.toString();
                    const isWeeklyOff = isFullWeeklyOffForEmployee(iterDate, employee, orgWorkingHoursMap.get(orgId));

                    const syntheticSchedule = {
                        _id: `virtual_${assignment._id}_${iterDate.getTime()}`,
                        employeeID: assignment.employeeID,
                        organizationID: assignment.organizationID,
                        date: new Date(iterDate),
                        shiftID: isWeeklyOff ? null : resolveAssignmentShiftId(assignment, iterDate),
                        status: "Scheduled",
                        isOverride: false,
                        type: isWeeklyOff ? "WeeklyOff" : "Shift",
                        notes: isWeeklyOff ? "Weekly Off" : "Assigned Shift",
                        __isVirtual: true
                    };

                    combinedSchedules.push(syntheticSchedule);
                    scheduleMap.set(key, syntheticSchedule); // Mark as filled
                }

                // Next day
                iterDate.setUTCDate(iterDate.getUTCDate() + 1);
            }
        }

        // Sort entire list by Date then StartTime
        combinedSchedules.sort((a, b) => {
            const dateDiff = new Date(a.date) - new Date(b.date);
            if (dateDiff !== 0) return dateDiff;
            // Secondary sort by start time if available
            const startA = a.shiftID?.startTime || "";
            const startB = b.shiftID?.startTime || "";
            return startA.localeCompare(startB);
        });

        return res.status(200).json({
            success: true,
            message: "Month schedule retrieved successfully",
            data: {
                year: yearNum,
                month: monthNum,
                totalSchedules: combinedSchedules.length,
                schedules: combinedSchedules
            }
        });

    } catch (error) {
        console.error("Error fetching month schedule:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to fetch month schedule"
        });
    }
};

// Update schedule
export const HandleUpdateSchedule = async (req, res) => {
    try {
        const { id } = req.params;
        const updateData = req.body;
        const orgID = req.ORGID;

        if (!id) {
            return res.status(400).json({
                success: false,
                message: "Schedule ID is required"
            });
        }

        // Find existing schedule
        const existingSchedule = await ShiftSchedule.findById(id);

        if (!existingSchedule) {
            return res.status(404).json({
                success: false,
                message: "Schedule not found"
            });
        }

        // Verify organization ownership
        if ((req.userType === "Admin" || req.userType === "HumanResources" || req.userType === "Manager") && orgID) {
            if (existingSchedule.organizationID.toString() !== orgID.toString()) {
                return res.status(403).json({
                    success: false,
                    message: "You don't have permission to update this schedule"
                });
            }
        }

        // Roster lock — a Locked month is frozen until HR/Admin explicitly unlocks it.
        if (await isRosterLocked(existingSchedule.organizationID, existingSchedule.date)) {
            return res.status(423).json({
                success: false,
                message: "The shift roster for this month is locked. Unlock it before making changes."
            });
        }

        // Validate shift if being updated
        if (updateData.shiftID) {
            const shift = await Shift.findOne({
                _id: updateData.shiftID,
                organizationID: existingSchedule.organizationID,
                isActive: true
            });
            if (!shift) {
                return res.status(404).json({
                    success: false,
                    message: "Shift not found or is inactive"
                });
            }
        }

        // Validate status if being updated
        if (updateData.status) {
            const validStatuses = ["Scheduled", "Confirmed", "Cancelled", "Completed"];
            if (!validStatuses.includes(updateData.status)) {
                return res.status(400).json({
                    success: false,
                    message: `Invalid status. Must be one of: ${validStatuses.join(", ")}`
                });
            }
        }

        // Update schedule
        const updatedSchedule = await ShiftSchedule.findByIdAndUpdate(
            id,
            updateData,
            { new: true, runValidators: true }
        )
            .populate('employeeID', 'firstname lastname empCode email')
            .populate('shiftID')
            .populate('createdBy', 'firstname lastname email');

        logAction(req, "UPDATE", "ShiftSchedule", id, "ShiftSchedule", existingSchedule.toObject(), updateData,
            `Shift schedule updated`);

        return res.status(200).json({
            success: true,
            message: "Schedule updated successfully",
            data: updatedSchedule
        });

    } catch (error) {
        console.error("Error updating schedule:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to update schedule"
        });
    }
};

// Delete schedule
export const HandleDeleteSchedule = async (req, res) => {
    try {
        const { id } = req.params;
        const orgID = req.ORGID;

        if (!id) {
            return res.status(400).json({
                success: false,
                message: "Schedule ID is required"
            });
        }

        // Find existing schedule
        const existingSchedule = await ShiftSchedule.findById(id);

        if (!existingSchedule) {
            return res.status(404).json({
                success: false,
                message: "Schedule not found"
            });
        }

        // Verify organization ownership
        if ((req.userType === "Admin" || req.userType === "HumanResources"  || req.userType === "Manager") && orgID) {
             if (existingSchedule.organizationID.toString() !== orgID.toString()) {
                return res.status(403).json({
                    success: false,
                    message: "You don't have permission to delete this schedule"
                });
            }
        }

        // Roster lock — a Locked month is frozen until HR/Admin explicitly unlocks it.
        if (await isRosterLocked(existingSchedule.organizationID, existingSchedule.date)) {
            return res.status(423).json({
                success: false,
                message: "The shift roster for this month is locked. Unlock it before making changes."
            });
        }

        // Delete schedule
        await ShiftSchedule.findByIdAndDelete(id);

        logAction(req, "DELETE", "ShiftSchedule", id, "ShiftSchedule", existingSchedule.toObject(), {},
            `Shift schedule deleted`);

        return res.status(200).json({
            success: true,
            message: "Schedule deleted successfully"
        });

    } catch (error) {
        console.error("Error deleting schedule:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to delete schedule"
        });
    }
};

// Bulk create schedules
export const HandleBulkCreateSchedules = async (req, res) => {
    try {
        const { schedules } = req.body;

        // Get organization ID and user info
        const orgID = req.ORGID || req.body.organizationID;
        const createdBy = req.userId;
        const createdByType = req.userType;

        if (!schedules || !Array.isArray(schedules) || schedules.length === 0) {
            return res.status(400).json({
                success: false,
                message: "Schedules array is required and must not be empty"
            });
        }

        if (!orgID) {
            return res.status(400).json({
                success: false,
                message: "Organization ID is required"
            });
        }

        // Validate and prepare schedules
        const preparedSchedules = [];
        const validationErrors = [];

        for (let i = 0; i < schedules.length; i++) {
            const schedule = schedules[i];

            // Validate required fields
            if (!schedule.employeeID || !schedule.date || !schedule.shiftID) {
                validationErrors.push({
                    index: i,
                    error: "Missing required fields (employeeID, date, shiftID)"
                });
                continue;
            }

            // Validate date
            const scheduleDate = new Date(schedule.date);
            scheduleDate.setUTCHours(0, 0, 0, 0);
            if (isNaN(scheduleDate.getTime())) {
                validationErrors.push({
                    index: i,
                    error: "Invalid date format"
                });
                continue;
            }

            preparedSchedules.push({
                employeeID: schedule.employeeID,
                organizationID: orgID,
                date: scheduleDate,
                shiftID: schedule.shiftID,
                isOverride: schedule.isOverride || false,
                overrideReason: schedule.overrideReason || "",
                status: schedule.status || "Scheduled",
                createdBy,
                createdByType,
                notes: schedule.notes || ""
            });
        }

        if (validationErrors.length > 0) {
            return res.status(400).json({
                success: false,
                message: "Validation errors found",
                errors: validationErrors
            });
        }

        // Roster lock — all-or-none: if ANY entry falls in a Locked month, reject the
        // whole batch rather than partially applying it.
        const dates = preparedSchedules.map(s => s.date);
        const rangeStart = new Date(Math.min(...dates));
        const rangeEnd = new Date(Math.max(...dates));
        const lockedMonthSet = await getLockedMonthSet(orgID, rangeStart, rangeEnd);
        if (lockedMonthSet.size) {
            const lockedEntry = preparedSchedules.find(s => lockedMonthSet.has(`${s.date.getUTCFullYear()}-${s.date.getUTCMonth() + 1}`));
            if (lockedEntry) {
                return res.status(423).json({
                    success: false,
                    message: `The shift roster for ${lockedEntry.date.getUTCMonth() + 1}/${lockedEntry.date.getUTCFullYear()} is locked. Unlock it before making changes.`
                });
            }
        }

        // Bulk create
        const result = await ShiftSchedule.bulkCreateSchedules(preparedSchedules);

        logAction(req, "BULK_CREATE", "ShiftSchedule", null, "ShiftSchedule", {},
            { count: schedules.length }, `Bulk schedule creation: ${schedules.length} entries`);

        return res.status(201).json({
            success: true,
            message: "Bulk schedule creation completed",
            data: result
        });

    } catch (error) {
        console.error("Error in bulk schedule creation:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to create schedules in bulk"
        });
    }
};

// Get shift coverage for a date
export const HandleGetShiftCoverage = async (req, res) => {
    try {
        const { date } = req.query;
        const orgID = req.ORGID || req.query.organizationID;

        if (!date) {
            return res.status(400).json({
                success: false,
                message: "Date is required"
            });
        }

        if (!orgID && orgID !== "All") {
            return res.status(400).json({
                success: false,
                message: "Organization ID is required"
            });
        }

        const scheduleDate = new Date(date);
        scheduleDate.setUTCHours(0, 0, 0, 0);
        if (isNaN(scheduleDate.getTime())) {
            return res.status(400).json({
                success: false,
                message: "Invalid date format"
            });
        }

        const coverage = await ShiftSchedule.getShiftCoverage(orgID, scheduleDate);

        return res.status(200).json({
            success: true,
            message: "Shift coverage retrieved successfully",
            data: {
                date: scheduleDate,
                coverage
            }
        });

    } catch (error) {
        console.error("Error fetching shift coverage:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to fetch shift coverage"
        });
    }
};
// Generate schedules from assignments for a specific month
export const HandleGenerateSchedule = async (req, res) => {
    try {
        const { year, month } = req.body;
        const orgID = req.ORGID || req.body.organizationID;

        // console.log(`[DEBUG] HandleGenerateSchedule: Year=${year}, Month=${month}, OrgID=${orgID}`);

        if (!year) {
            return res.status(400).json({
                success: false,
                message: "Year is required"
            });
        }

        if (!orgID && orgID !== "All") {
            return res.status(400).json({
                success: false,
                message: "Organization ID is required"
            });
        }

        const yearNum = parseInt(year);
        let startDate, endDate;

        if (month) {
            const monthNum = parseInt(month);
            startDate = new Date(Date.UTC(yearNum, monthNum - 1, 1, 0, 0, 0, 0));
            endDate = new Date(Date.UTC(yearNum, monthNum, 0, 23, 59, 59, 999));
        } else {
            // Full year generation
            startDate = new Date(Date.UTC(yearNum, 0, 1, 0, 0, 0, 0)); // Jan 1st
            endDate = new Date(Date.UTC(yearNum, 11, 31, 23, 59, 59, 999)); // Dec 31st
        }

        // Rotation-aware: resolves each day's shift via the assignment's rotation
        // pattern instead of always writing the static base shift — see
        // Docs/SHIFT_HOW_IT_WORKS.md §4 for why that used to silently corrupt
        // attendance/payroll for Rotating employees.
        const { generated: generatedCount, totalProcessed } = await generateShiftSchedules(
            orgID, startDate, endDate, { createdBy: req.userId, createdByType: req.userType }
        );

        logAction(req, "BULK_CREATE", "ShiftSchedule", null, "ShiftSchedule", {},
            { year, month: month || "full year", generated: generatedCount },
            `Schedule auto-generated: ${generatedCount} entries for ${month ? `month ${month}/` : "year "}${year}`);

        return res.status(200).json({
            success: true,
            message: "Schedule generation completed",
            data: {
                generated: generatedCount,
                totalProcessed
            }
        });

    } catch (error) {
        // console.error("Error generating schedule:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to generate schedule"
        });
    }
};
