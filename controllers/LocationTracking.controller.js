import { LocationTracking } from "../models/LocationTracking.model.js";
import { Employee } from "../models/Employee.model.js";
import { ClientLocation } from "../models/ClientLocation.model.js";
import { fetchAncestorOrganizationIds } from "../utils/hierarchy.js";
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js";
import { detectZones } from "../utils/geocoding.js";
import { checkGeofenceExit, evaluateGeoAutoAttendance } from "../utils/geofenceAlerts.js";
import { computeMileageForEmployees } from "../utils/mileageCalculator.js";

const getOrgAuthQuery = async (req) => {
    if (req.AdminId) return {};
    return { organizationID: { $in: [...(await resolveScopedOrgIds(req))] } };  // own tree ∪ grant — docs/ORG_SCOPE.md
};

// Normalize to date-only (midnight UTC)
const toDateOnly = (d) => {
    const date = new Date(d);
    date.setHours(0, 0, 0, 0);
    return date;
};

// POST /location-tracking/ping
// Employee submits a location ping during field work
// (Socket.IO is the preferred real-time channel; this REST endpoint remains as a fallback
//  for offline queue flush and for clients without a WebSocket.)
export const HandleSubmitLocationPing = async (req, res) => {
    try {
        const employeeID = req.EMid;
        const { lat, lng, accuracy, speed, heading } = req.body;

        if (!lat || !lng) {
            return res.status(400).json({ success: false, message: "lat and lng are required." });
        }

        const employee = await Employee.findOne(
            { _id: employeeID },
            'firstname lastname organizationID liveTrackingEnabled attendanceModeOverride status allowedLocationIDs designation department'
        );

        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found." });
        }

        if (employee.status === 'Inactive') {
            return res.status(403).json({ success: false, message: "Inactive employee." });
        }

        // Only allow employees with live tracking enabled
        if (!employee.liveTrackingEnabled) {
            return res.status(403).json({ success: false, message: "Live location tracking is not enabled for your account." });
        }

        // Auto-detect nearest client location (respects allowedLocationIDs + radius overrides)
        let clientLocationID = null;
        const ancestorIDs = await fetchAncestorOrganizationIds(employee.organizationID);
        const orgScope = [employee.organizationID, ...ancestorIDs];
        let locationQuery = { organizationID: { $in: orgScope }, isActive: true };
        if (employee.allowedLocationIDs?.length > 0) {
            locationQuery._id = { $in: employee.allowedLocationIDs };
        }
        const locations = await ClientLocation.find(locationQuery);
        const matches = detectZones(
            parseFloat(lat), parseFloat(lng), locations,
            employee.designation?.toString() || null,
            employee.department?.toString() || null
        );
        if (matches.length > 0) {
            clientLocationID = matches[0]._id;
        }

        // Compare against the employee's most recent prior ping to detect a zone exit.
        const previousPing = await LocationTracking.findOne({ employeeID }).sort({ timestamp: -1 }).select('clientLocationID').lean();
        if (String(previousPing?.clientLocationID || '') !== String(clientLocationID || '')) {
            const previousZone = previousPing?.clientLocationID ? locations.find(l => String(l._id) === String(previousPing.clientLocationID)) : null;
            checkGeofenceExit({
                employeeId: employeeID,
                employeeName: `${employee.firstname || ''} ${employee.lastname || ''}`.trim(),
                organizationID: employee.organizationID,
                previousZoneId: previousPing?.clientLocationID || null,
                previousZoneName: previousZone?.name,
                newZoneId: clientLocationID,
            }).catch(err => console.error('[LocationTracking] geofence alert error:', err.message));
        }

        // Dwell-time-debounced auto-attendance evaluator — called every ping (not just on
        // zone change) since it needs to observe the candidate zone holding steady over time.
        evaluateGeoAutoAttendance({
            employeeId: employeeID,
            organizationID: employee.organizationID,
            zoneId: clientLocationID,
            zoneName: matches[0]?.name,
            lat, lng,
        }).catch(err => console.error('[LocationTracking] auto-attendance error:', err.message));

        const ping = await LocationTracking.create({
            employeeID,
            organizationID: employee.organizationID,
            lat: parseFloat(lat),
            lng: parseFloat(lng),
            accuracy: accuracy !== undefined && accuracy !== null ? parseFloat(accuracy) : null,
            speed: speed !== undefined && speed !== null ? parseFloat(speed) : null,
            heading: heading !== undefined && heading !== null ? parseFloat(heading) : null,
            clientLocationID,
            source: 'rest',
            sessionDate: toDateOnly(new Date()),
            timestamp: new Date()
        });

        res.status(201).json({ success: true, data: ping });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// GET /location-tracking/live?historicalDate=YYYY-MM-DD&startDate=&endDate=
// HR/Manager — latest ping per active field employee, per day.
//   - no params           → today (live mode)
//   - historicalDate      → last ping per employee on that single date
//   - startDate+endDate   → last ping per employee for EACH day in range (one row per employee per day)
export const HandleGetLivePositions = async (req, res) => {
    try {
        const orgAuthQuery = await getOrgAuthQuery(req);
        const { historicalDate, startDate, endDate } = req.query;

        // Get all field employees (mode override = Field, or tracking enabled)
        const fieldEmployees = await Employee.find({
            ...orgAuthQuery,
            status: 'Active',
            liveTrackingEnabled: true
        }, '_id firstname lastname empCode department designation organizationID')
            .populate('organizationID', 'name');

        if (!fieldEmployees.length) {
            return res.status(200).json({ success: true, data: [] });
        }

        const empIDs = fieldEmployees.map(e => e._id);

        // Build sessionDate filter based on params
        let sessionDateFilter;
        if (startDate && endDate) {
            sessionDateFilter = { $gte: toDateOnly(startDate), $lte: toDateOnly(endDate) };
        } else if (historicalDate) {
            sessionDateFilter = toDateOnly(historicalDate);
        } else {
            sessionDateFilter = toDateOnly(new Date());
        }

        // Get the latest ping per employee PER DAY within the filter, so a multi-day
        // range returns one row per employee per day instead of collapsing the whole
        // range down to a single latest ping.
        const latestPings = await LocationTracking.aggregate([
            {
                $match: {
                    employeeID: { $in: empIDs },
                    sessionDate: sessionDateFilter
                }
            },
            { $sort: { timestamp: -1 } },
            {
                $group: {
                    _id: { employeeID: "$employeeID", sessionDate: "$sessionDate" },
                    lat: { $first: "$lat" },
                    lng: { $first: "$lng" },
                    accuracy: { $first: "$accuracy" },
                    speed: { $first: "$speed" },
                    clientLocationID: { $first: "$clientLocationID" },
                    timestamp: { $first: "$timestamp" },
                    firstTimestamp: { $min: "$timestamp" },
                    pingCount: { $sum: 1 }
                }
            },
            // Ascending so the map marker layer (which keys one marker per employeeID and
            // overwrites its position on each row) ends up on each employee's latest day.
            { $sort: { "_id.sessionDate": 1, timestamp: 1 } }
        ]);

        // Resolve zone names for pings that have a clientLocationID
        const zoneIDs = latestPings.map(p => p.clientLocationID).filter(Boolean);
        const zones = zoneIDs.length > 0
            ? await ClientLocation.find({ _id: { $in: zoneIDs } }, 'name').lean()
            : [];
        const zoneMap = new Map(zones.map(z => [z._id.toString(), z.name]));

        // Map employee info + zone name onto pings
        const empMap = new Map(fieldEmployees.map(e => [e._id.toString(), e]));
        const result = latestPings.map(ping => ({
            ...ping,
            employeeID: ping._id.employeeID,
            sessionDate: ping._id.sessionDate,
            employee: empMap.get(ping._id.employeeID.toString()) || null,
            clientLocationName: ping.clientLocationID ? (zoneMap.get(ping.clientLocationID.toString()) || null) : null,
        }));

        res.status(200).json({ success: true, data: result });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// GET /location-tracking/route?employeeID=&date=YYYY-MM-DD
//                            ?employeeID=&startDate=YYYY-MM-DD&endDate=YYYY-MM-DD
// HR/Manager — pings for an employee on a single date OR within a date range.
// Single-date form kept for backward compat. Range form returns pings sorted by
// timestamp; frontend can group by sessionDate for multi-day visualization.
export const HandleGetEmployeeRoute = async (req, res) => {
    try {
        const { employeeID, date, startDate, endDate } = req.query;

        if (!employeeID) {
            return res.status(400).json({ success: false, message: "employeeID is required." });
        }
        if (!date && !(startDate && endDate)) {
            return res.status(400).json({ success: false, message: "Provide either 'date' or 'startDate'+'endDate'." });
        }

        const orgAuthQuery = await getOrgAuthQuery(req);
        const employee = await Employee.findOne(
            { _id: employeeID, ...orgAuthQuery },
            'firstname lastname empCode'
        );

        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found." });
        }

        const query = { employeeID };
        if (startDate && endDate) {
            query.sessionDate = { $gte: toDateOnly(startDate), $lte: toDateOnly(endDate) };
        } else {
            query.sessionDate = toDateOnly(date);
        }

        const pings = await LocationTracking.find(query)
            .sort({ timestamp: 1 })
            .populate('clientLocationID', 'name address');

        res.status(200).json({ success: true, employee, data: pings });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// GET /location-tracking/mileage-report?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD&employeeID=
// HR/Manager/Admin — per-employee, per-day distance traveled (Haversine over consecutive
// pings) plus tracking coverage (which days in range have zero pings at all).
// Note: coverage is purely "did any ping arrive that day" — it does not account for leave/
// holidays/off days, keeping this a simple gap-surfacing tool rather than an attendance report.
export const HandleGetMileageReport = async (req, res) => {
    try {
        const { startDate, endDate, employeeID } = req.query;
        if (!startDate || !endDate) {
            return res.status(400).json({ success: false, message: "startDate and endDate are required." });
        }

        const orgAuthQuery = await getOrgAuthQuery(req);
        const employeeQuery = { ...orgAuthQuery, status: 'Active', liveTrackingEnabled: true };
        if (employeeID) employeeQuery._id = employeeID;

        const employees = await Employee.find(employeeQuery, '_id firstname lastname empCode');
        const result = await computeMileageForEmployees(employees, startDate, endDate);

        res.status(200).json({ success: true, data: result });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};
