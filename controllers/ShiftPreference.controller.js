import { ShiftPreference } from "../models/ShiftPreference.model.js";
import { Employee } from "../models/Employee.model.js";
import { Shift } from "../models/Shift.model.js";
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js";
import { resolveManagedEmployeeIDs } from "../utils/managerTeamScope.js";
import { logAction } from "../utils/logger.js";

// Employee: set/update MY OWN standing shift preference — one upsert endpoint,
// no separate create/update pair (there is exactly one preference doc per employee,
// keyed by employeeID, never by a client-supplied id).
export const HandleSetMyPreference = async (req, res) => {
    try {
        const employeeID = req.EMid || req.userId;
        const { preferredShiftIDs, notes } = req.body;

        if (!employeeID) {
            return res.status(400).json({ success: false, message: "Employee ID not found in token" });
        }

        const employee = await Employee.findById(employeeID).select("organizationID status");
        if (!employee || employee.status !== "Active") {
            return res.status(403).json({ success: false, message: "Access denied: Employee is not active" });
        }

        const shiftIDs = Array.isArray(preferredShiftIDs) ? [...new Set(preferredShiftIDs.filter(Boolean))] : [];

        if (shiftIDs.length) {
            const validShifts = await Shift.find({
                _id: { $in: shiftIDs },
                organizationID: employee.organizationID,
                isActive: true
            }).select("_id");
            if (validShifts.length !== shiftIDs.length) {
                return res.status(400).json({
                    success: false,
                    message: "One or more selected shifts are invalid or don't belong to your organization"
                });
            }
        }

        const before = await ShiftPreference.findOne({ employeeID }).lean();

        const preference = await ShiftPreference.findOneAndUpdate(
            { employeeID },
            {
                $set: {
                    employeeID,
                    organizationID: employee.organizationID,
                    preferredShiftIDs: shiftIDs,
                    notes: notes || ""
                }
            },
            { upsert: true, new: true, runValidators: true }
        ).populate("preferredShiftIDs", "shiftName shiftCode startTime endTime color");

        logAction(req, before ? "UPDATE" : "CREATE", "ShiftPreference", preference._id, "ShiftPreference",
            before || {}, { preferredShiftIDs: shiftIDs, notes }, `Shift preference set by employee ${employeeID}`);

        return res.status(200).json({
            success: true,
            message: "Shift preference saved successfully",
            data: preference
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message || "Failed to save shift preference" });
    }
};

// Employee: read MY OWN preference.
export const HandleGetMyPreference = async (req, res) => {
    try {
        const employeeID = req.EMid || req.userId;
        if (!employeeID) {
            return res.status(400).json({ success: false, message: "Employee ID not found in token" });
        }

        const preference = await ShiftPreference.findOne({ employeeID })
            .populate("preferredShiftIDs", "shiftName shiftCode startTime endTime color");

        return res.status(200).json({
            success: true,
            message: "Shift preference retrieved successfully",
            data: preference || null
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message || "Failed to fetch shift preference" });
    }
};

// HR/Admin/Manager (SHIFT_MANAGE): list preferences in scope, server-side paginated —
// filterable by org, shift ("who wants shift X"), and a name/code search. Never fetched
// wholesale (see [[feedback_server_side_pagination_always]]).
export const HandleGetAllPreferences = async (req, res) => {
    try {
        const { shiftID, organizationID, search } = req.query;
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));

        const query = {};

        // Org selection — explicit organizationID always validated against scope; with
        // none given, defaults to the caller's whole scope.
        if (req.Role !== "Admin" && req.Role !== "Manager") {
            const scopedOrgIds = [...(await resolveScopedOrgIds(req))];
            if (organizationID) {
                if (!scopedOrgIds.includes(organizationID.toString())) {
                    return res.status(403).json({ success: false, message: "You don't have permission to view this organization's preferences" });
                }
                query.organizationID = organizationID;
            } else {
                query.organizationID = { $in: scopedOrgIds };
            }
        } else if (organizationID) {
            query.organizationID = organizationID;
        }

        if (shiftID) {
            query.preferredShiftIDs = shiftID;
        }

        // Employee-level restrictions (manager team scope, search) — intersected, not
        // overwritten, so both can narrow the result together.
        let allowedEmployeeIds = null;
        const intersect = (ids) => {
            const idSet = new Set(ids.map(String));
            allowedEmployeeIds = allowedEmployeeIds === null
                ? idSet
                : new Set([...allowedEmployeeIds].filter(id => idSet.has(id)));
        };

        if (req.Role === "Manager") {
            // Read-only for a manager: full team (primary ∪ matrix), same "matrix can view,
            // not act" rule as the rest of the Shift module.
            const { allIDs } = await resolveManagedEmployeeIDs(req.EMid);
            intersect(allIDs);
        }

        if (search) {
            const matched = await Employee.find({
                $or: [
                    { firstname: { $regex: search, $options: "i" } },
                    { lastname: { $regex: search, $options: "i" } },
                    { empCode: { $regex: search, $options: "i" } }
                ]
            }).select("_id");
            intersect(matched.map(e => e._id));
        }

        if (allowedEmployeeIds !== null) {
            if (!allowedEmployeeIds.size) {
                return res.status(200).json({ success: true, message: "No preferences found", data: [], pagination: { total: 0, page, limit, pages: 0 } });
            }
            query.employeeID = { $in: [...allowedEmployeeIds] };
        }

        const [preferences, total] = await Promise.all([
            ShiftPreference.find(query)
                .populate("employeeID", "firstname lastname empCode email department organizationID")
                .populate("preferredShiftIDs", "shiftName shiftCode startTime endTime color")
                .sort({ updatedAt: -1 })
                .skip((page - 1) * limit)
                .limit(limit),
            ShiftPreference.countDocuments(query)
        ]);

        return res.status(200).json({
            success: true,
            message: "Shift preferences retrieved successfully",
            data: preferences,
            pagination: { total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message || "Failed to fetch shift preferences" });
    }
};
