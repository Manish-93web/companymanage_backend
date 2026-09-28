import { ClientLocation } from "../models/ClientLocation.model.js";
import { Organization } from "../models/Organization.model.js";
import { Employee } from "../models/Employee.model.js";
import { VisitSchedule } from "../models/VisitSchedule.model.js";
import { logAction } from "../utils/logger.js";
import { fetchAncestorOrganizationIds } from "../utils/hierarchy.js";
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js";
import { detectZones } from "../utils/geocoding.js";
import { fillDeputedHostFields } from "../utils/deputationVisibility.js";

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Shared by the Suggested Zones endpoints below — Admin unrestricted, HR/Manager
// limited to their own org tree (same pattern as VisitSchedule.controller.js's scope filter).
const resolveVisitScopeFilter = async (req) => {
    if (req.AdminId) return { employeeFilter: {}, orgScope: null };
    const orgScope = [...(await resolveScopedOrgIds(req))];
    const emps = await Employee.find({ organizationID: { $in: orgScope } }, "_id");
    return { employeeFilter: { employeeID: { $in: emps.map(e => e._id) } }, orgScope };
};

// Backfills clients[].clientLocationID on every historical visit that typed `name`
// (case-insensitive, exact match) so past visits retroactively point at the new zone.
const linkVisitsByName = async (zoneId, name, employeeFilter) => {
    const nameRx = new RegExp(`^${escapeRegex(name.trim())}$`, "i");
    const result = await VisitSchedule.updateMany(
        { ...employeeFilter, clients: { $elemMatch: { clientLocationID: null, name: nameRx } } },
        { $set: { "clients.$[elem].clientLocationID": zoneId } },
        { arrayFilters: [{ "elem.clientLocationID": null, "elem.name": nameRx }] }
    );
    return result.modifiedCount;
};

// ─── CRUD ──────────────────────────────────────────────────────────────────────

export const CreateClientLocation = async (req, res) => {
    try {
        const { name, address, location, radiusMeters, contactPerson, contactNumber, radiusOverrideByDesignation, radiusOverrideByDepartment } = req.body;
        const organizationID = req.ORGID;

        if (!name || !address || !location || !location.lat || !location.lng) {
            return res.status(400).json({ success: false, message: "Missing required fields." });
        }

        const newLocation = new ClientLocation({
            name, address, location, radiusMeters, contactPerson, contactNumber, organizationID,
            radiusOverrideByDesignation: radiusOverrideByDesignation || [],
            radiusOverrideByDepartment: radiusOverrideByDepartment || []
        });

        await newLocation.save();

        logAction(req, "CREATE", "ClientLocation", newLocation._id, "ClientLocation", {}, newLocation.toObject(),
            `Client location "${name}" created`);

        res.status(201).json({ success: true, message: "Client Location created successfully", data: newLocation });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Unified location listing — ?scope=employee returns employee-facing filtered list,
// default (admin) returns full management view with overrides populated.
// Keeps backward compat: old /get and /list routes still work.
export const GetClientLocations = async (req, res) => {
    try {
        const scope = req.query.scope || 'admin';

        if (scope === 'employee') {
            // Employee-facing: org + ancestors, respect allowedLocationIDs
            if (!req.ORGID) {
                return res.status(400).json({ success: false, message: "Organization context missing." });
            }
            const ancestorIDs = await fetchAncestorOrganizationIds(req.ORGID);
            const orgScope = [req.ORGID, ...ancestorIDs];
            let query = { organizationID: { $in: orgScope }, isActive: true };

            const empID = req.EMid || req.userId;
            if (empID && req.userType === 'Employee') {
                const emp = await Employee.findOne({ _id: empID }, 'allowedLocationIDs');
                if (emp?.allowedLocationIDs?.length > 0) {
                    query._id = { $in: emp.allowedLocationIDs };
                }
            }

            // Optional server-side narrow for the mobile "New Visit Report" client
            // picker — matches on name OR address. Most orgs have few enough zones
            // that the app fetches once and filters locally (see
            // Docs/MOBILE_VISIT_REPORT_API.md), but this is available for an org
            // with a large zone list, or a client that would rather not hold the
            // whole list in memory.
            const search = (req.query.search || "").trim();
            if (search) {
                const rx = new RegExp(escapeRegex(search), "i");
                query.$or = [{ name: rx }, { address: rx }];
            }

            const locations = await ClientLocation.find(query, 'name address location radiusMeters contactPerson contactNumber');
            return res.status(200).json({ success: true, data: locations });
        }

        // Admin/HR management view
        let orgQuery;
        if (req.AdminId) {
            orgQuery = {};
        } else {
            orgQuery = { organizationID: { $in: [...(await resolveScopedOrgIds(req))] } };  // own tree ∪ grant — docs/ORG_SCOPE.md
        }

        const locations = await ClientLocation.find({ ...orgQuery, isActive: true })
            .populate('radiusOverrideByDesignation.designationID', 'name')
            .populate('radiusOverrideByDepartment.departmentID', 'name');
        res.status(200).json({ success: true, data: locations });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Backward compat alias — old /list route calls this
export const GetClientLocationsForEmployee = async (req, res) => {
    req.query.scope = 'employee';
    return GetClientLocations(req, res);
};

export const UpdateClientLocation = async (req, res) => {
    try {
        const { id } = req.params;
        const updates = req.body;

        const location = await ClientLocation.findOneAndUpdate(
            // Own tree ∪ explicit grant (docs/ORG_SCOPE.md). Was exact-org only, which both
            // blocked a parent-org HR from editing a child location they can already SEE in the
            // list, and broke Admin entirely (Admin has no req.ORGID → matched nothing).
            { _id: id, ...(req.AdminId ? {} : { organizationID: { $in: [...(await resolveScopedOrgIds(req))] } }) },
            updates,
            { new: true }
        );

        if (!location) {
            return res.status(404).json({ success: false, message: "Client Location not found" });
        }

        logAction(req, "UPDATE", "ClientLocation", id, "ClientLocation", {}, updates, `Client location updated`);
        res.status(200).json({ success: true, message: "Client Location updated", data: location });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Soft delete + clean up Employee.allowedLocationIDs references
export const DeleteClientLocation = async (req, res) => {
    try {
        const { id } = req.params;
        const location = await ClientLocation.findOneAndUpdate(
            // Own tree ∪ explicit grant (docs/ORG_SCOPE.md). Was exact-org only, which both
            // blocked a parent-org HR from editing a child location they can already SEE in the
            // list, and broke Admin entirely (Admin has no req.ORGID → matched nothing).
            { _id: id, ...(req.AdminId ? {} : { organizationID: { $in: [...(await resolveScopedOrgIds(req))] } }) },
            { isActive: false },
            { new: true }
        );

        if (!location) {
            return res.status(404).json({ success: false, message: "Client Location not found" });
        }

        // Remove this locationID from all employees who had it in their allowed list
        await Employee.updateMany(
            { allowedLocationIDs: location._id },
            { $pull: { allowedLocationIDs: location._id } }
        );

        logAction(req, "DELETE", "ClientLocation", id, "ClientLocation", {}, {}, `Client location "${location.name}" deleted`);
        res.status(200).json({ success: true, message: "Client Location deleted" });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// ─── Employee Assignment ───────────────────────────────────────────────────────

// Assign one or more locations to an employee (replaces full list)
export const AssignLocationsToEmployee = async (req, res) => {
    try {
        const { employeeID } = req.params;
        const { locationIDs } = req.body; // array

        if (!Array.isArray(locationIDs)) {
            return res.status(400).json({ success: false, message: "locationIDs must be an array." });
        }

        // Validate all locations exist and are active (include ancestor + descendant orgs)
        let orgScope = null;
        if (req.AdminId) {
            // System admin — no org restriction
        } else if (req.ORGID) {
            const [ancestorIDs, scopedIDs] = await Promise.all([
                fetchAncestorOrganizationIds(req.ORGID),
                resolveScopedOrgIds(req),
            ]);
            orgScope = [...new Set([...scopedIDs, ...ancestorIDs.map(String)])];  // own tree ∪ grant — docs/ORG_SCOPE.md
        }

        const locQuery = { _id: { $in: locationIDs }, isActive: true };
        if (orgScope) locQuery.organizationID = { $in: orgScope };

        if (locationIDs.length > 0) {
            const count = await ClientLocation.countDocuments(locQuery);
            if (count !== locationIDs.length) {
                return res.status(400).json({ success: false, message: "One or more locations are invalid or inactive." });
            }
        }

        const empQuery = { _id: employeeID };
        if (orgScope) empQuery.organizationID = { $in: orgScope };

        const employee = await Employee.findOneAndUpdate(
            empQuery,
            { allowedLocationIDs: locationIDs },
            { new: true }
        ).select('firstname lastname empCode allowedLocationIDs');

        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found." });
        }

        logAction(req, "UPDATE", "Employee", employeeID, "Employee", {}, { allowedLocationIDs: locationIDs },
            `Geo-fence locations updated for ${employee.firstname} ${employee.lastname}`);

        res.status(200).json({ success: true, message: "Allowed locations updated.", data: employee });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// PATCH /employee-config/:employeeID — unified endpoint for zone assignment + live tracking toggle
// Accepts: { locationIDs?: string[], liveTrackingEnabled?: boolean }
export const UpdateEmployeeGeoConfig = async (req, res) => {
    try {
        const { employeeID } = req.params;
        const { locationIDs, liveTrackingEnabled } = req.body;

        if (locationIDs !== undefined && !Array.isArray(locationIDs)) {
            return res.status(400).json({ success: false, message: "locationIDs must be an array." });
        }
        if (liveTrackingEnabled !== undefined && typeof liveTrackingEnabled !== 'boolean') {
            return res.status(400).json({ success: false, message: "liveTrackingEnabled must be a boolean." });
        }

        let orgScope = null;
        if (req.AdminId) {
            // System admin — no org restriction
        } else if (req.ORGID) {
            const [ancestorIDs, scopedIDs] = await Promise.all([
                fetchAncestorOrganizationIds(req.ORGID),
                resolveScopedOrgIds(req),
            ]);
            orgScope = [...new Set([...scopedIDs, ...ancestorIDs.map(String)])];  // own tree ∪ grant — docs/ORG_SCOPE.md
        }

        // Validate locations if being set
        if (locationIDs !== undefined && locationIDs.length > 0) {
            const locQuery = { _id: { $in: locationIDs }, isActive: true };
            if (orgScope) locQuery.organizationID = { $in: orgScope };
            const count = await ClientLocation.countDocuments(locQuery);
            if (count !== locationIDs.length) {
                return res.status(400).json({ success: false, message: "One or more locations are invalid or inactive." });
            }
        }

        const empQuery = { _id: employeeID };
        if (orgScope) empQuery.organizationID = { $in: orgScope };

        const updateFields = {};
        if (locationIDs !== undefined) updateFields.allowedLocationIDs = locationIDs;
        if (liveTrackingEnabled !== undefined) updateFields.liveTrackingEnabled = liveTrackingEnabled;

        if (Object.keys(updateFields).length === 0) {
            return res.status(400).json({ success: false, message: "Nothing to update." });
        }

        const employee = await Employee.findOneAndUpdate(empQuery, updateFields, { new: true })
            .select('firstname lastname empCode allowedLocationIDs liveTrackingEnabled')
            .populate('allowedLocationIDs', 'name address location radiusMeters isActive');

        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found." });
        }

        const changes = [];
        if (locationIDs !== undefined) changes.push(`zones=${locationIDs.length}`);
        if (liveTrackingEnabled !== undefined) changes.push(`tracking=${liveTrackingEnabled ? 'on' : 'off'}`);

        logAction(req, "UPDATE", "Employee", employeeID, "Employee", {}, updateFields,
            `Geo config updated for ${employee.firstname} ${employee.lastname} (${changes.join(', ')})`);

        res.status(200).json({ success: true, message: "Employee geo config updated.", data: employee });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Get allowed locations for an employee (Management view)
export const GetEmployeeLocations = async (req, res) => {
    try {
        const { employeeID } = req.params;

        let orgScope = null;
        if (req.AdminId) {
            // System admin — no org restriction
        } else if (req.ORGID) {
            const [ancestorIDs, scopedIDs] = await Promise.all([
                fetchAncestorOrganizationIds(req.ORGID),
                resolveScopedOrgIds(req),
            ]);
            orgScope = [...new Set([...scopedIDs, ...ancestorIDs.map(String)])];  // own tree ∪ grant — docs/ORG_SCOPE.md
        }

        const empQuery = { _id: employeeID };
        if (orgScope) empQuery.organizationID = { $in: orgScope };

        const employee = await Employee.findOne(empQuery, 'firstname lastname empCode allowedLocationIDs liveTrackingEnabled')
            .populate('allowedLocationIDs', 'name address location radiusMeters isActive');

        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found." });
        }

        res.status(200).json({ success: true, data: employee });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Toggle live location tracking for an employee (Admin/HR only)
export const ToggleLiveTracking = async (req, res) => {
    try {
        const { employeeID } = req.params;
        const { enabled } = req.body; // boolean

        if (typeof enabled !== 'boolean') {
            return res.status(400).json({ success: false, message: "enabled must be a boolean." });
        }

        let orgScope = null;
        if (req.AdminId) {
            // System admin — no org restriction
        } else if (req.ORGID) {
            const [ancestorIDs, scopedIDs] = await Promise.all([
                fetchAncestorOrganizationIds(req.ORGID),
                resolveScopedOrgIds(req),
            ]);
            orgScope = [...new Set([...scopedIDs, ...ancestorIDs.map(String)])];  // own tree ∪ grant — docs/ORG_SCOPE.md
        }
        const empQuery = { _id: employeeID };
        if (orgScope) empQuery.organizationID = { $in: orgScope };

        const employee = await Employee.findOneAndUpdate(
            empQuery,
            { liveTrackingEnabled: enabled },
            { new: true }
        ).select('firstname lastname empCode liveTrackingEnabled');

        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found." });
        }

        logAction(req, "UPDATE", "Employee", employeeID, "Employee", {}, { liveTrackingEnabled: enabled },
            `Live tracking ${enabled ? 'enabled' : 'disabled'} for ${employee.firstname} ${employee.lastname}`);

        res.status(200).json({ success: true, message: `Live tracking ${enabled ? 'enabled' : 'disabled'}.`, data: employee });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// ─── Employees by Location ────────────────────────────────────────────────────

// GET /employees-by-location/:locationID — returns employees assigned to a specific zone
export const GetEmployeesByLocation = async (req, res) => {
    try {
        const { locationID } = req.params;

        let orgScope = null;
        if (req.AdminId) {
            // System admin — no org restriction
        } else if (req.ORGID) {
            const [ancestorIDs, scopedIDs] = await Promise.all([
                fetchAncestorOrganizationIds(req.ORGID),
                resolveScopedOrgIds(req),
            ]);
            orgScope = [...new Set([...scopedIDs, ...ancestorIDs.map(String)])];  // own tree ∪ grant — docs/ORG_SCOPE.md
        }

        const empQuery = { allowedLocationIDs: locationID, status: 'Active' };
        if (orgScope) empQuery.organizationID = { $in: orgScope };

        const employees = await Employee.find(empQuery, 'firstname lastname empCode liveTrackingEnabled department designation')
            .populate('department', 'name')
            .populate('designation', 'name');
        await fillDeputedHostFields(employees);

        res.status(200).json({ success: true, data: employees });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// ─── Employee Geo Listing + Bulk Config ──────────────────────────────────────

// GET /employees-geo — all active employees with their geo config (for Employees tab)
export const GetEmployeesGeoConfig = async (req, res) => {
    try {
        let orgScope = null;
        if (req.AdminId) {
            // System admin — no org restriction
        } else if (req.ORGID) {
            orgScope = [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md
        }

        const empQuery = { status: 'Active' };
        if (orgScope) empQuery.organizationID = { $in: orgScope };

        const employees = await Employee.find(empQuery, 'firstname lastname empCode department designation liveTrackingEnabled allowedLocationIDs attendanceModeOverride')
            .populate('department', 'name')
            .populate('designation', 'name')
            .populate('allowedLocationIDs', 'name address radiusMeters')
            .lean();
        await fillDeputedHostFields(employees);

        res.status(200).json({ success: true, data: employees });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// PATCH /bulk-employee-config — update zones + tracking for multiple employees at once
export const BulkUpdateEmployeeGeoConfig = async (req, res) => {
    try {
        const { employeeIDs, locationIDs, liveTrackingEnabled } = req.body;

        if (!Array.isArray(employeeIDs) || employeeIDs.length === 0) {
            return res.status(400).json({ success: false, message: "employeeIDs must be a non-empty array." });
        }
        if (locationIDs !== undefined && !Array.isArray(locationIDs)) {
            return res.status(400).json({ success: false, message: "locationIDs must be an array." });
        }
        if (liveTrackingEnabled !== undefined && typeof liveTrackingEnabled !== 'boolean') {
            return res.status(400).json({ success: false, message: "liveTrackingEnabled must be a boolean." });
        }

        let orgScope = null;
        if (req.AdminId) {
            // no restriction
        } else if (req.ORGID) {
            const [ancestorIDs, scopedIDs] = await Promise.all([
                fetchAncestorOrganizationIds(req.ORGID),
                resolveScopedOrgIds(req),
            ]);
            orgScope = [...new Set([...scopedIDs, ...ancestorIDs.map(String)])];  // own tree ∪ grant — docs/ORG_SCOPE.md
        }

        // Validate locations if being set
        if (locationIDs !== undefined && locationIDs.length > 0) {
            const locQuery = { _id: { $in: locationIDs }, isActive: true };
            if (orgScope) locQuery.organizationID = { $in: orgScope };
            const count = await ClientLocation.countDocuments(locQuery);
            if (count !== locationIDs.length) {
                return res.status(400).json({ success: false, message: "One or more locations are invalid or inactive." });
            }
        }

        const updateFields = {};
        if (locationIDs !== undefined) updateFields.allowedLocationIDs = locationIDs;
        if (liveTrackingEnabled !== undefined) updateFields.liveTrackingEnabled = liveTrackingEnabled;

        if (Object.keys(updateFields).length === 0) {
            return res.status(400).json({ success: false, message: "Nothing to update." });
        }

        const empQuery = { _id: { $in: employeeIDs }, status: 'Active' };
        if (orgScope) empQuery.organizationID = { $in: orgScope };

        const result = await Employee.updateMany(empQuery, updateFields);

        const changes = [];
        if (locationIDs !== undefined) changes.push(`zones=${locationIDs.length}`);
        if (liveTrackingEnabled !== undefined) changes.push(`tracking=${liveTrackingEnabled ? 'on' : 'off'}`);

        logAction(req, "UPDATE", "Employee", null, "Employee", {}, updateFields,
            `Bulk geo config updated for ${result.modifiedCount} employees (${changes.join(', ')})`);

        res.status(200).json({
            success: true,
            message: `Updated ${result.modifiedCount} employee(s).`,
            modifiedCount: result.modifiedCount
        });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// ─── Auto Zone Detection ───────────────────────────────────────────────────────

// Given lat/lng, returns which active geo-fence zones the caller is within.
// Respects employee's allowedLocationIDs if set.
// Admin must pass employeeID or orgID in query to provide org context.
export const AutoDetectZone = async (req, res) => {
    try {
        const { lat, lng, employeeID, orgID } = req.query;

        if (!lat || !lng) {
            return res.status(400).json({ success: false, message: "lat and lng are required." });
        }

        const userLat = parseFloat(lat);
        const userLng = parseFloat(lng);
        if (isNaN(userLat) || isNaN(userLng)) {
            return res.status(400).json({ success: false, message: "Invalid lat/lng values." });
        }

        // Resolve org context — token ORGID or fallback to query orgID (Admin case)
        const baseOrgID = req.ORGID || orgID;
        if (!baseOrgID) {
            return res.status(400).json({ success: false, message: "orgID is required for Admin context." });
        }

        const ancestorIDs = await fetchAncestorOrganizationIds(baseOrgID);
        const orgScope = [baseOrgID, ...ancestorIDs];
        let locationQuery = { organizationID: { $in: orgScope }, isActive: true };

        // Resolve employee for allowedLocationIDs + designation + department
        let emp = null;
        const empID = employeeID || (req.userType === 'Employee' ? (req.EMid || req.userId) : null);
        if (empID) {
            emp = await Employee.findOne({ _id: empID }, 'allowedLocationIDs designation department');
            if (emp?.allowedLocationIDs?.length > 0) {
                locationQuery._id = { $in: emp.allowedLocationIDs };
            }
        }

        const locations = await ClientLocation.find(locationQuery);

        const matches = detectZones(
            userLat, userLng, locations,
            emp?.designation?.toString() || null,
            emp?.department?.toString() || null
        );

        res.status(200).json({
            success: true,
            data: matches,
            detected: matches.length > 0 ? matches[0] : null
        });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// ─── Suggested Zones ────────────────────────────────────────────────────────────
// Employees typing a "walk-in"/ad-hoc client on a self-initiated visit report never
// creates a ClientLocation — it's just a free-text name on that one visit
// (clients[].clientLocationID stays null). If the same name recurs across enough
// visits, it's probably worth HR promoting it into a real geofenced zone instead of
// every visit re-typing it forever. This surfaces those candidates; the actual
// "create the zone" step reuses the existing CreateClientLocation form/endpoint
// unchanged (frontend pre-fills it from the suggestion) — this endpoint only
// produces the suggestion list itself.
//
// GET /client-location/suggested?minOccurrences=2
export const HandleGetSuggestedZones = async (req, res) => {
    try {
        const minOccurrences = Math.max(1, parseInt(req.query.minOccurrences) || 2);
        const { employeeFilter, orgScope } = await resolveVisitScopeFilter(req);

        const suggestions = await VisitSchedule.aggregate([
            { $match: employeeFilter },
            { $unwind: "$clients" },
            { $match: { "clients.clientLocationID": null, "clients.name": { $ne: "" } } },
            // Sorted before grouping so $first below reliably grabs the MOST RECENT
            // sample coordinates/address for that name, not an arbitrary one.
            { $sort: { "checkIn.time": -1 } },
            { $group: {
                _id: { $toLower: "$clients.name" },
                displayName: { $first: "$clients.name" },
                count: { $sum: 1 },
                lastSeenAt: { $max: "$checkIn.time" },
                sampleLat: { $first: "$checkIn.lat" },
                sampleLng: { $first: "$checkIn.lng" },
                sampleAddress: { $first: "$checkIn.address" },
            } },
            { $match: { count: { $gte: minOccurrences } } },
            { $sort: { count: -1 } },
            { $limit: 100 },
        ]);

        // Drop anything that already matches an existing zone name — HR may have
        // already created it manually without the historical visits being linked
        // back, in which case it's not a NEW suggestion, just an unlinked one (a
        // separate, smaller problem than "no zone exists at all").
        const zoneQuery = orgScope ? { organizationID: { $in: orgScope } } : {};
        const existingZones = await ClientLocation.find(zoneQuery, "name").lean();
        const existingNames = new Set(existingZones.map(z => z.name.trim().toLowerCase()));
        const filtered = suggestions.filter(s => !existingNames.has(s._id));

        res.status(200).json({
            success: true,
            data: filtered.map(s => ({
                name: s.displayName,
                count: s.count,
                lastSeenAt: s.lastSeenAt,
                lat: s.sampleLat,
                lng: s.sampleLng,
                address: s.sampleAddress,
            })),
        });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// POST /client-location/:id/link-visits — after HR promotes a suggestion into a real
// zone (via the normal CreateClientLocation call), this backfills every historical
// visit that typed the same name so they retroactively point at the new zone —
// otherwise those past visits stay orphaned as typed-only entries forever, and
// zone-based reporting undercounts a client's actual visit history.
// Body: { name }
export const HandleLinkVisitsToClientLocation = async (req, res) => {
    try {
        const { id } = req.params;
        const { name } = req.body;
        if (!name || !name.trim()) {
            return res.status(400).json({ success: false, message: "name is required." });
        }

        // Org-scoped lookup — without this, a caller could link their own org's visit
        // history to a zone belonging to a DIFFERENT org by passing an out-of-scope id
        // directly (the real UI only ever offers ids from the caller's own scoped list).
        const zone = await ClientLocation.findOne({
            _id: id,
            ...(req.AdminId ? {} : { organizationID: { $in: [...(await resolveScopedOrgIds(req))] } }),
        });
        if (!zone) return res.status(404).json({ success: false, message: "Client Location not found." });

        const { employeeFilter } = await resolveVisitScopeFilter(req);
        const linkedCount = await linkVisitsByName(zone._id, name, employeeFilter);

        logAction(req, "UPDATE", "ClientLocation", zone._id, "ClientLocation", {},
            { linkedCount },
            `Linked ${linkedCount} historical visit(s) with typed client "${name}" to new zone "${zone.name}"`);

        res.status(200).json({ success: true, message: `${linkedCount} visit(s) linked`, data: { linkedCount } });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// POST /client-location/bulk-create-from-suggestions — promote many Suggested Zones
// in one action instead of one form submission per name. Same defaults as
// CreateClientLocation (no contact info, no radius overrides, given radiusMeters or
// 200m), each new zone's historical visits are linked in the same pass. Per-item
// results (not all-or-none) since one bad row shouldn't block the rest of the batch.
// Body: { suggestions: [{name, address?, lat, lng}], radiusMeters? }
export const HandleBulkCreateZonesFromSuggestions = async (req, res) => {
    try {
        const { suggestions, radiusMeters } = req.body;
        if (!Array.isArray(suggestions) || suggestions.length === 0) {
            return res.status(400).json({ success: false, message: "suggestions array is required." });
        }

        const organizationID = req.ORGID;
        const defaultRadius = Number(radiusMeters) > 0 ? Number(radiusMeters) : 200;
        const { employeeFilter } = await resolveVisitScopeFilter(req);

        const results = [];
        for (const s of suggestions) {
            const name = String(s?.name || "").trim();
            const lat = s?.lat, lng = s?.lng;
            if (!name || lat == null || lng == null) {
                results.push({ name: name || "(unnamed)", status: "failed", reason: "Missing name or coordinates." });
                continue;
            }
            try {
                const zone = await ClientLocation.create({
                    name, address: s.address || "", location: { lat: String(lat), lng: String(lng) },
                    radiusMeters: defaultRadius, organizationID,
                    radiusOverrideByDesignation: [], radiusOverrideByDepartment: [],
                });
                const linkedCount = await linkVisitsByName(zone._id, name, employeeFilter);
                results.push({ name, status: "created", zoneID: zone._id, linkedCount });
            } catch (err) {
                results.push({ name, status: "failed", reason: err.message });
            }
        }

        const createdCount = results.filter(r => r.status === "created").length;
        logAction(req, "CREATE", "ClientLocation", null, "ClientLocation", {}, { count: createdCount },
            `Bulk-created ${createdCount} zone(s) from Suggested Zones`);

        res.status(200).json({ success: true, message: `${createdCount} zone(s) created`, data: results });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};
