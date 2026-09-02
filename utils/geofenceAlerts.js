// Shared geofence-exit alerting — used by both the REST ping path
// (LocationTracking.controller.js) and the socket path (sockets/liveLocation.js)
// so the alert logic + debounce state lives in exactly one place.
import NotificationService from "./NotificationService.js";
import { resolveEmployeeManagers } from "./managerTeamScope.js";
import { HumanResources } from "../models/HR.model.js";
import { Organization } from "../models/Organization.model.js";

// In-memory debounce: fire one alert per employee per exit, reset once they
// re-enter any zone. Resets on server restart — acceptable, matches the same
// "in-memory, DB is source of truth" tradeoff already used in liveLocation.js.
const alertedExit = new Set();

// Call after computing an employee's new clientLocationID for a ping.
// previousZoneId/newZoneId are ClientLocation _id strings (or null).
export const checkGeofenceExit = async ({ employeeId, employeeName, organizationID, previousZoneId, previousZoneName, newZoneId }) => {
    const key = String(employeeId);

    if (newZoneId) {
        alertedExit.delete(key);
        return;
    }
    if (!previousZoneId) return; // wasn't in a zone before — nothing to exit
    if (alertedExit.has(key)) return; // already alerted for this exit
    alertedExit.add(key);

    try {
        const [{ primaryIds, matrixIds }, hrs] = await Promise.all([
            resolveEmployeeManagers(employeeId),
            HumanResources.find({ organizationID }).select("_id").lean(),
        ]);
        const recipientIds = new Set([...primaryIds, ...matrixIds, ...hrs.map(h => h._id.toString())]);
        if (!recipientIds.size) return;

        await NotificationService.emit({
            type: "geofenceExit",
            orgID: organizationID,
            title: "Geofence Exit",
            body: `${employeeName || "An employee"} left ${previousZoneName || "an assigned zone"}`,
            recipients: [...recipientIds].map(id => ({ user: id })),
            link: "/geo-management?tab=live",
            relatedModel: "Employee",
            relatedId: employeeId,
            priority: "normal",
        });
    } catch (err) {
        console.error("[geofenceAlerts] exit alert error:", err.message);
    }
};

// ─── Geofence-triggered auto attendance (dwell-time debounced) ────────────────
//
// Unlike checkGeofenceExit above (a single-transition-edge event, fine for a one-time
// alert), auto-attendance must NOT act on the first ping that shows a new zone — GPS
// drift right at a zone boundary would otherwise flap check-in/check-out repeatedly.
// Call this on EVERY ping (regardless of whether the zone changed); it only acts once
// the same candidate zone has held steady across this dwell window.
const pendingZone = new Map();    // employeeId -> { zoneId: string|null, since: ms }
const confirmedZone = new Map();  // employeeId -> zoneId string|null — last zone actually acted on
const AUTO_ATTENDANCE_DWELL_MS = 3 * 60 * 1000; // 3 minutes

export const evaluateGeoAutoAttendance = async ({ employeeId, organizationID, zoneId, zoneName, lat, lng }) => {
    try {
        // Cheap early-exit: skip all per-ping bookkeeping for orgs that don't use this feature.
        const org = await Organization.getCachedById(organizationID);
        if (!org?.attendanceConfig?.geoAutoAttendanceEnabled) return;

        const key = String(employeeId);
        const candidateZone = zoneId ? String(zoneId) : null;
        const now = Date.now();

        const pending = pendingZone.get(key);
        if (!pending || pending.zoneId !== candidateZone) {
            pendingZone.set(key, { zoneId: candidateZone, since: now });
            return; // new candidate — reset the dwell timer, don't act yet
        }
        if (now - pending.since < AUTO_ATTENDANCE_DWELL_MS) return; // not held long enough yet

        const alreadyActedOn = confirmedZone.has(key) ? confirmedZone.get(key) : null;
        if (alreadyActedOn === candidateZone) return; // nothing changed since we last acted

        confirmedZone.set(key, candidateZone);

        const { HandleGeoAutoAttendance } = await import("../controllers/Attendance.controller.js");
        if (candidateZone) {
            await HandleGeoAutoAttendance({ employeeID: employeeId, clientLocationID: candidateZone, clientLocationName: zoneName, lat, lng, action: 'check-in' });
        } else {
            await HandleGeoAutoAttendance({ employeeID: employeeId, lat, lng, action: 'check-out' });
        }
    } catch (err) {
        console.error("[geofenceAlerts] auto-attendance error:", err.message);
    }
};
