import { Shift } from "../models/Shift.model.js";
import { Organization } from "../models/Organization.model.js";
import { EmployeeShift } from "../models/EmployeeShift.model.js";
import { fetchDescendantOrganizationIds, fetchAncestorOrganizationIds } from "../utils/hierarchy.js";
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js";
import { logAction } from "../utils/logger.js";

// Create shift
export const HandleCreateShift = async (req, res) => {
    try {
        const {
            shiftName,
            shiftCode,
            startTime,
            endTime,
            breakDuration,
            daysOfWeek,
            graceMinutes,
            color,
            description,
            lateComingMode,
            graceBands,
            lateCycle,
            ignoreIfEffectiveHoursMet,
            digestDelayMinutes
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
        if (!shiftName || !shiftCode || !startTime || !endTime) {
            return res.status(400).json({
                success: false,
                message: "Shift name, code, start time, and end time are required"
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

        // Check if shift code already exists for this organization
        const existingShift = await Shift.findOne({
            organizationID: orgID,
            shiftCode: shiftCode.toUpperCase()
        });

        if (existingShift) {
            return res.status(400).json({
                success: false,
                message: `Shift code '${shiftCode}' already exists in this organization`
            });
        }

        // Validate time format
        const timeRegex = /^([01]\d|2[0-3]):([0-5]\d)$/;
        if (!timeRegex.test(startTime)) {
            return res.status(400).json({
                success: false,
                message: "Start time must be in HH:MM format (24-hour), e.g., 09:00"
            });
        }
        if (!timeRegex.test(endTime)) {
            return res.status(400).json({
                success: false,
                message: "End time must be in HH:MM format (24-hour), e.g., 18:00"
            });
        }

        // Validate days of week
        if (daysOfWeek && daysOfWeek.length > 0) {
            const invalidDays = daysOfWeek.filter(day => day < 0 || day > 6);
            if (invalidDays.length > 0) {
                return res.status(400).json({
                    success: false,
                    message: "Days of week must be between 0 (Sunday) and 6 (Saturday)"
                });
            }
        }

        // Validate color format if provided
        if (color && !/^#[0-9A-F]{6}$/i.test(color)) {
            return res.status(400).json({
                success: false,
                message: "Color must be a valid hex color code (e.g., #4CAF50)"
            });
        }

        // Create shift (working hours will be auto-calculated by pre-save hook)
        const shift = await Shift.create({
            organizationID: orgID,
            shiftName,
            shiftCode: shiftCode.toUpperCase(),
            startTime,
            endTime,
            breakDuration: breakDuration || 0,
            daysOfWeek: daysOfWeek || [1, 2, 3, 4, 5, 6], // Default Mon-Sat
            graceMinutes: graceMinutes || 15,
            color: color || "#4CAF50",
            description: description || "",
            lateComingMode: lateComingMode || 'Simple',
            graceBands: Array.isArray(graceBands) ? graceBands : [],
            lateCycle: lateCycle || 'Monthly',
            ignoreIfEffectiveHoursMet: ignoreIfEffectiveHoursMet || false,
            // null (not 0) when unset — 0 is a real choice meaning "send at the cutoff", so it
            // must stay distinct from "inherit the org default".
            digestDelayMinutes: digestDelayMinutes === undefined || digestDelayMinutes === "" || digestDelayMinutes === null
                ? null
                : Number(digestDelayMinutes),
            isActive: true
        });

        logAction(req, "CREATE", "Shift", shift._id, "Shift", {}, shift.toObject(), `Shift "${shiftName}" (${shiftCode}) created`);
        return res.status(201).json({
            success: true,
            message: "Shift created successfully",
            data: shift
        });

    } catch (error) {
        // console.error("Error creating shift:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to create shift"
        });
    }
};

// Get all shifts
export const HandleGetAllShifts = async (req, res) => {
    try {
        const pickedOrgID = req.query.organizationID;     // user's dropdown choice (or "All")
        const tokenOrgID  = req.ORGID;                     // HR / Manager scope from token (Admin = null)
        const { isActive, includeAncestors } = req.query;
        const isAdmin = req.Role === "Admin";

        // Security boundary:
        //   - Admin + "All"/empty   → no filter (global)
        //   - Admin + specific org  → that org + its descendants
        //   - HR/Manager + "All"    → still scoped to OWN org + descendants (never global)
        //   - HR/Manager + specific → only if that org is within own hierarchy
        const query = {};
        let scopeOrgID = null;
        if (pickedOrgID && pickedOrgID !== "All") {
            scopeOrgID = pickedOrgID;
        } else if (!isAdmin && tokenOrgID) {
            scopeOrgID = tokenOrgID;
        }

        if (scopeOrgID) {
            const descendants = await fetchDescendantOrganizationIds(scopeOrgID);
            // Shifts, like Department/Designation, commonly live on a shared parent/group org
            // rather than every child company defining its own (project_group_org_shared_masters).
            // Department/Designation's own `GET /all` already supports this rollup
            // (Admin.controller.js's HandleGetAllDepartmentsForAdmin/HandleGetAllDesignationsForAdmin);
            // this endpoint never gained it, so a picker scoped to a child org with no shifts of
            // its own came back empty even when the parent org had shifts to inherit. Opt-in
            // (`includeAncestors=true`) so every existing caller's result set is unchanged.
            const ancestors = includeAncestors === 'true' ? await fetchAncestorOrganizationIds(scopeOrgID) : [];
            const allowedOrgs = [scopeOrgID, ...descendants.map(d => d.toString()), ...ancestors.map(a => a.toString())];

            // If HR picked a specific org outside their hierarchy, reject (don't silently widen).
            if (!isAdmin && tokenOrgID && pickedOrgID && pickedOrgID !== "All") {
                const tokenDescendants = await fetchDescendantOrganizationIds(tokenOrgID);
                const tokenAllowed = new Set([tokenOrgID.toString(), ...tokenDescendants.map(d => d.toString())]);
                if (!tokenAllowed.has(pickedOrgID.toString())) {
                    return res.status(403).json({ success: false, message: "Picked org is outside your hierarchy" });
                }
            }

            query.organizationID = { $in: allowedOrgs };
        }

        if (isActive !== undefined) {
            query.isActive = isActive === 'true';
        }

        const shifts = await Shift.find(query)
            .populate('organizationID', 'name')
            .populate('employeeCount')
            .sort({ shiftName: 1 });

        return res.status(200).json({
            success: true,
            message: "Shifts retrieved successfully",
            data: shifts
        });

    } catch (error) {
        // console.error("Error fetching shifts:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to fetch shifts"
        });
    }
};

// Get shift by ID
export const HandleGetShiftById = async (req, res) => {
    try {
        const { id } = req.params;
        const orgID = req.ORGID;

        if (!id) {
            return res.status(400).json({
                success: false,
                message: "Shift ID is required"
            });
        }

        const shift = await Shift.findById(id).populate('employeeCount');

        if (!shift) {
            return res.status(404).json({
                success: false,
                message: "Shift not found"
            });
        }

        // Verify organization ownership
        if (orgID && shift.organizationID.toString() !== orgID.toString()) {
            return res.status(403).json({
                success: false,
                message: "You don't have permission to access this shift"
            });
        }

        return res.status(200).json({
            success: true,
            message: "Shift retrieved successfully",
            data: shift
        });

    } catch (error) {
        // console.error("Error fetching shift:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to fetch shift"
        });
    }
};

// Update shift
export const HandleUpdateShift = async (req, res) => {
    try {
        const { id } = req.params;
        const updateData = req.body;
        const orgID = req.ORGID;

        if (!id) {
            return res.status(400).json({
                success: false,
                message: "Shift ID is required"
            });
        }

        // Find existing shift
        const existingShift = await Shift.findById(id);

        if (!existingShift) {
            return res.status(404).json({
                success: false,
                message: "Shift not found"
            });
        }

        // Verify organization ownership
        if (orgID && existingShift.organizationID.toString() !== orgID.toString()) {
            return res.status(403).json({
                success: false,
                message: "You don't have permission to update this shift"
            });
        }

        // Validate shift code uniqueness if being updated
        if (updateData.shiftCode && updateData.shiftCode !== existingShift.shiftCode) {
            const duplicateShift = await Shift.findOne({
                _id: { $ne: id },
                organizationID: existingShift.organizationID,
                shiftCode: updateData.shiftCode.toUpperCase()
            });

            if (duplicateShift) {
                return res.status(400).json({
                    success: false,
                    message: `Shift code '${updateData.shiftCode}' already exists in this organization`
                });
            }
        }

        // Validate time format if provided
        const timeRegex = /^([01]\d|2[0-3]):([0-5]\d)$/;
        if (updateData.startTime && !timeRegex.test(updateData.startTime)) {
            return res.status(400).json({
                success: false,
                message: "Start time must be in HH:MM format (24-hour)"
            });
        }
        if (updateData.endTime && !timeRegex.test(updateData.endTime)) {
            return res.status(400).json({
                success: false,
                message: "End time must be in HH:MM format (24-hour)"
            });
        }

        // Validate days of week if provided
        if (updateData.daysOfWeek && updateData.daysOfWeek.length > 0) {
            const invalidDays = updateData.daysOfWeek.filter(day => day < 0 || day > 6);
            if (invalidDays.length > 0) {
                return res.status(400).json({
                    success: false,
                    message: "Days of week must be between 0 (Sunday) and 6 (Saturday)"
                });
            }
        }

        // Validate color format if provided
        if (updateData.color && !/^#[0-9A-F]{6}$/i.test(updateData.color)) {
            return res.status(400).json({
                success: false,
                message: "Color must be a valid hex color code"
            });
        }

        // Uppercase shift code if provided
        if (updateData.shiftCode) {
            updateData.shiftCode = updateData.shiftCode.toUpperCase();
        }

        // Update shift (working hours will be recalculated by pre-save hook)
        const updatedShift = await Shift.findByIdAndUpdate(
            id,
            updateData,
            { new: true, runValidators: true }
        );

        logAction(req, "UPDATE", "Shift", id, "Shift", existingShift.toObject(), updateData, `Shift "${existingShift.shiftName}" updated`);
        return res.status(200).json({
            success: true,
            message: "Shift updated successfully",
            data: updatedShift
        });

    } catch (error) {
        // console.error("Error updating shift:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to update shift"
        });
    }
};

// Delete shift
export const HandleDeleteShift = async (req, res) => {
    try {
        const { id } = req.params;
        const orgID = req.ORGID;

        if (!id) {
            return res.status(400).json({
                success: false,
                message: "Shift ID is required"
            });
        }

        // Find existing shift
        const existingShift = await Shift.findById(id);

        if (!existingShift) {
            return res.status(404).json({
                success: false,
                message: "Shift not found"
            });
        }

        // Verify organization ownership
        if (orgID && existingShift.organizationID.toString() !== orgID.toString()) {
            return res.status(403).json({
                success: false,
                message: "You don't have permission to delete this shift"
            });
        }

        // Check if shift has active assignments
        const activeAssignments = await EmployeeShift.countDocuments({
            shiftID: id,
            isActive: true
        });

        if (activeAssignments > 0) {
            return res.status(400).json({
                success: false,
                message: `Cannot delete shift. ${activeAssignments} employee(s) are currently assigned to this shift. Please reassign them first.`
            });
        }

        // Soft delete by setting isActive to false
        await Shift.findByIdAndUpdate(id, { isActive: false });
        logAction(req, "DELETE", "Shift", id, "Shift", existingShift.toObject(), {}, `Shift "${existingShift.shiftName}" deleted`);

        return res.status(200).json({
            success: true,
            message: "Shift deleted successfully"
        });

    } catch (error) {
        // console.error("Error deleting shift:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to delete shift"
        });
    }
};

// Get active shifts
export const HandleGetActiveShifts = async (req, res) => {
    try {
        const orgID = req.ORGID || req.query.organizationID;

        // If not an Admin and no orgID, then it's a bad request
        if (!req.AdminId && !orgID) {
            return res.status(400).json({
                success: false,
                message: "Organization ID is required"
            });
        }

        let query = { isActive: true };

        // If orgID is provided, fetch for that org, its descendants, AND its ancestors —
        // multi-entity groups keep shared masters (Salary Sets, Leave Types, and Shifts
        // follow the same pattern) on the PARENT org while employees stay on their own
        // child org (see docs/Docs/GROUP_ORG_SHARED_MASTERS equivalent memory). Descendants-
        // only left a child-org employee with "No active shifts found" whenever the shift
        // was actually defined at the Group level above them.
        if (req.ORGID) {
            // Org-scoped caller: own tree ∪ explicit grant (docs/ORG_SCOPE.md). Walking from
            // req.ORGID alone hid granted sibling companies' shifts from a leaf-org HR.
            const scopedIds = await resolveScopedOrgIds(req);
            const ancestors = await fetchAncestorOrganizationIds(req.ORGID);
            query.organizationID = { $in: [...new Set([...scopedIds, ...ancestors])] };
        } else if (orgID) {
            const descendants = await fetchDescendantOrganizationIds(orgID);
            const ancestors = await fetchAncestorOrganizationIds(orgID);
            query.organizationID = { $in: [...new Set([orgID, ...descendants, ...ancestors])] };
        }
        // If no orgID and it's an Admin, they get all active shifts (query stays as { isActive: true })

        const shifts = await Shift.find(query)
            .populate("organizationID", "name")
            .sort({ shiftName: 1 });

        return res.status(200).json({
            success: true,
            message: "Active shifts retrieved successfully",
            data: shifts
        });

    } catch (error) {
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to fetch active shifts"
        });
    }
};

// Get shift statistics
export const HandleGetShiftStatistics = async (req, res) => {
    try {
        const { id } = req.params;
        const orgID = req.ORGID;

        if (!id) {
            return res.status(400).json({
                success: false,
                message: "Shift ID is required"
            });
        }

        const shift = await Shift.findById(id);

        if (!shift) {
            return res.status(404).json({
                success: false,
                message: "Shift not found"
            });
        }

        // Verify organization ownership
        if (orgID && shift.organizationID.toString() !== orgID.toString()) {
            return res.status(403).json({
                success: false,
                message: "You don't have permission to access this shift"
            });
        }

        // Get employee count
        const totalAssignments = await EmployeeShift.countDocuments({ shiftID: id });
        const activeAssignments = await EmployeeShift.countDocuments({
            shiftID: id,
            isActive: true
        });

        // Get current employees
        const currentEmployees = await EmployeeShift.getEmployeesOnShift(id);

        return res.status(200).json({
            success: true,
            message: "Shift statistics retrieved successfully",
            data: {
                shift,
                statistics: {
                    totalAssignments,
                    activeAssignments,
                    currentEmployeeCount: currentEmployees.length
                },
                currentEmployees
            }
        });

    } catch (error) {
        // console.error("Error fetching shift statistics:", error);
        return res.status(500).json({
            success: false,
            message: error.message || "Failed to fetch shift statistics"
        });
    }
};
