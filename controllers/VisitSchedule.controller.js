import mongoose from "mongoose";
import { VisitSchedule } from "../models/VisitSchedule.model.js";
import { Employee } from "../models/Employee.model.js";
import { ClientLocation } from "../models/ClientLocation.model.js";
import { Organization } from "../models/Organization.model.js";
import { calculateDistance, fetchLocationName } from "../utils/geocoding.js";
import { resolveScopedOrgIds, isOrgInScope } from "../utils/orgScopeGuard.js";
import { fetchDescendantOrganizationIds } from "../utils/hierarchy.js";
import { logAction } from "../utils/logger.js";
import { storeImageIfInline } from "../utils/mediaUpload.js";
import { buildVisitReportsWorkbook, fmtDateDDMMYYYY } from "../utils/visitReportsExportExcel.js";

// Device label for a check-in/check-out, resolved from the employee's own HR-approved
// registered device (Employee.device — see DeviceRequestsPage.jsx / EmplyoeeAuth.controller.js)
// rather than trusting a client-supplied string, which would be trivially spoofable.
// Device registration is a MOBILE-only concept (web logins skip it entirely — see
// `isWebRequest` in EmplyoeeAuth.controller.js), so this is deliberately "" for a
// web-only employee — that's an honest answer, not a bug.
const resolveDeviceLabel = (employee) => {
    const d = employee?.device;
    if (!d?.deviceId) return "";
    return d.name || d.model || "Registered device";
};

// Manager must have authority over this employee (primary or matrix) before scheduling
// their visits. Admin bypasses unconditionally; HR is confined to their own org tree ∪
// explicit grant (was an unconditional bypass for ANY HR — since this route's auth
// middleware never sets req.EMid, that meant any HR holding LOCATION_TRACKING_VIEW could
// schedule/update/verify visits for an employee in ANY tenant).
const ensureManagerCanScheduleFor = async (req, employeeID) => {
    if (req.AdminId) return true;
    if (req.HRid) {
        const emp = await Employee.findById(employeeID).select("organizationID").lean();
        return !!emp && (await isOrgInScope(req, emp.organizationID));
    }
    if (!req.EMid) return false;
    const match = await Employee.exists({
        _id: employeeID,
        $or: [{ reportingManagerIDs: req.EMid }, { matrixManagerIDs: req.EMid }]
    });
    return !!match;
};

// Reverse-geocode lat/lng → human-readable address and patch it onto the visit.
// NON-BLOCKING by design (mirrors the Attendance.locationName pattern): the reviewer
// needs the address, but the employee's submit must never wait on — or fail because
// of — a third-party geocoder. Skipped when the client already supplied an address.
// `field` is "checkIn" or "checkOut".
const resolveVisitAddress = (visitId, field, lat, lng) => {
    if (lat === undefined || lat === null || lng === undefined || lng === null) return;
    fetchLocationName(`${lat}, ${lng}`).then(name => {
        if (!name) {
            // fetchLocationName swallows its own errors and returns null — log here so a
            // silently-missing address is diagnosable instead of looking like a code bug.
            console.warn(`[VisitSchedule] reverse-geocode returned no address for ${lat},${lng} (visit ${visitId})`);
            return;
        }
        VisitSchedule.updateOne(
            { _id: visitId },
            { $set: { [`${field}.address`]: name } }
        ).catch(err => console.error('[VisitSchedule] address update failed:', err.message));
    }).catch(err => console.error('[VisitSchedule] reverse-geocode failed:', err.message));
};

// Create a new visit schedule (Single)
export const CreateVisitSchedule = async (req, res) => {
    try {
        const { employeeID, clientLocationID, scheduledDate, priority, visitNotes } = req.body;
        const assignedBy = req.EMid; // The manager creating it

        // clientLocationID / scheduledDate are optional at the schema level (to allow
        // self-initiated reports), so a scheduled visit must still validate them here.
        if (!employeeID || !clientLocationID || !scheduledDate) {
            return res.status(400).json({ success: false, message: "employeeID, clientLocationID and scheduledDate are required." });
        }

        if (!(await ensureManagerCanScheduleFor(req, employeeID))) {
            return res.status(403).json({ success: false, message: "You can only schedule visits for your subordinates (primary or matrix)." });
        }

        const visit = new VisitSchedule({
            employeeID,
            clientLocationID,
            scheduledDate: new Date(scheduledDate),
            priority,
            visitNotes,
            assignedBy
        });

        await visit.save();
        logAction(req, "CREATE", "VisitSchedule", visit._id, "VisitSchedule", {}, visit.toObject(),
            `Visit scheduled for employee ${employeeID} at location ${clientLocationID}`);
        res.status(201).json({ success: true, message: "Visit scheduled successfully", data: visit });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Bulk Create visits (e.g. for a week)
export const BulkCreateVisitSchedule = async (req, res) => {
    try {
        const { visits } = req.body; // Array of visit objects
        const assignedBy = req.EMid;

        // Authorise every target employee up-front; any failure rejects the whole batch.
        const uniqueEmployeeIds = [...new Set(visits.map(v => v.employeeID?.toString()).filter(Boolean))];
        for (const eid of uniqueEmployeeIds) {
            if (!(await ensureManagerCanScheduleFor(req, eid))) {
                return res.status(403).json({ success: false, message: `Employee ${eid} is not in your team (primary or matrix). Bulk visit aborted.` });
            }
        }

        const visitsToCreate = visits.map(v => ({
            ...v,
            assignedBy
        }));

        const createdVisits = await VisitSchedule.insertMany(visitsToCreate);
        logAction(req, "BULK_CREATE", "VisitSchedule", null, "VisitSchedule", {},
            { count: createdVisits.length }, `${createdVisits.length} visits bulk scheduled`);
        res.status(201).json({ success: true, message: `${createdVisits.length} visits scheduled`, data: createdVisits });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// POST /visit-schedule/bulk-import — gated on VISIT_SCHEDULE_MANAGE (route-level, no
// hardcoded role list — Admin/HR hold it by default, but so does anyone else it's granted to).
// Historical field-visit data from a client's previous system (e.g. greytHR), entered via
// the "Bulk Import" dialog on the Visit Reports page. Modeled directly on
// Incentive.controller.js's createIncentivesForType: the CLIENT has already resolved each
// row's employee identifier to a real employeeID (against its own fetched employee list)
// before this is ever called — this endpoint re-validates that employeeID as
// defense-in-depth (exists + in the requester's org scope) rather than doing identifier
// resolution itself, and returns a per-row result so the dialog can show exactly what
// happened to each row.
// Body: { rows: [{ employeeID, clientName, checkInDateTime, checkOutDateTime?, remark?, outcome?, checkInLat?, checkInLng?, checkOutLat?, checkOutLng? }] }
// lat/lng are optional and, when omitted, left unset (schema default null) rather than 0 —
// a real 0,0 coordinate would render in the detail view as a plausible location instead of
// "no location data".
// The dialog itself chunks a large historical file into 1000-row batches before ever
// calling this (AdminImportDialog.jsx's VisitReport submit branch) — this cap is a
// defensive per-request ceiling with headroom over that, not a number a normal caller is
// meant to approach directly.
const MAX_IMPORT_ROWS = 2000;
export const HandleBulkImportVisitReports = async (req, res) => {
    try {
        const { rows } = req.body;
        if (!Array.isArray(rows) || rows.length === 0) {
            return res.status(400).json({ success: false, message: "rows must be a non-empty array." });
        }
        if (rows.length > MAX_IMPORT_ROWS) {
            return res.status(400).json({ success: false, message: `Too many rows (${rows.length}) — split the file into batches of ${MAX_IMPORT_ROWS} or fewer.` });
        }

        // Resolve all referenced employees in one query.
        const empIds = [...new Set(rows.map(r => String(r.employeeID || "")).filter(Boolean))];
        const employees = await Employee.find({ _id: { $in: empIds } })
            .select("organizationID status").lean();
        const empMap = new Map(employees.map(e => [String(e._id), e]));

        // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md. Admin is unrestricted.
        let allowedOrgIds = null;
        if (req.HRid) {
            allowedOrgIds = await resolveScopedOrgIds(req);
        }

        const results = { created: 0, failed: 0, perRow: [] };
        const toCreate = [];
        const verifierID = req.HRid || req.AdminId || null;
        const now = new Date();

        for (const r of rows) {
            const empID = String(r.employeeID || "");
            const emp = empMap.get(empID);
            if (!emp) {
                results.failed++;
                results.perRow.push({ employeeID: empID, status: "failed", reason: "Employee not found" });
                continue;
            }
            if (allowedOrgIds && !allowedOrgIds.has(String(emp.organizationID))) {
                results.failed++;
                results.perRow.push({ employeeID: empID, status: "failed", reason: "Not authorized for this employee's organization" });
                continue;
            }
            const clientName = String(r.clientName || "").trim();
            if (!clientName) {
                results.failed++;
                results.perRow.push({ employeeID: empID, status: "failed", reason: "Client name is required" });
                continue;
            }
            const checkInDate = r.checkInDateTime ? new Date(r.checkInDateTime) : null;
            if (!checkInDate || isNaN(checkInDate.getTime())) {
                results.failed++;
                results.perRow.push({ employeeID: empID, status: "failed", reason: "Check-in date/time is missing or invalid" });
                continue;
            }
            let checkOutDate = null;
            if (r.checkOutDateTime) {
                checkOutDate = new Date(r.checkOutDateTime);
                if (isNaN(checkOutDate.getTime())) {
                    results.failed++;
                    results.perRow.push({ employeeID: empID, status: "failed", reason: "Check-out date/time is invalid" });
                    continue;
                }
                if (checkOutDate <= checkInDate) {
                    results.failed++;
                    results.perRow.push({ employeeID: empID, status: "failed", reason: "Check-out must be after check-in" });
                    continue;
                }
            }

            // Undefined stays undefined (schema default null) rather than becoming 0 —
            // Number(undefined) is NaN, not 0, so this can't silently coerce a missing
            // coordinate into a real-looking "0,0" location.
            const toCoord = (v) => {
                const n = Number(v);
                return Number.isFinite(n) ? n : undefined;
            };

            const remark = r.remark || "";
            const doc = {
                employeeID: empID,
                source: "Imported",
                clientLocationID: null,
                clients: [{ clientLocationID: null, name: clientName }],
                scheduledDate: checkInDate,
                status: "Completed",
                visitNotes: remark,
                checkIn: {
                    time: checkInDate, notes: remark,
                    lat: toCoord(r.checkInLat), lng: toCoord(r.checkInLng),
                    // Imported rows are insertMany'd directly — never through the live
                    // reverse-geocode-after-save path CreateVisitReport/CheckInVisit/
                    // CheckOutVisit use — so if the source already had an address, this
                    // is the ONLY chance to capture it; otherwise it stays "" forever.
                    address: String(r.checkInAddress || "").trim(),
                },
                verificationStatus: "Verified",
                verifiedBy: verifierID,
                verifiedAt: now,
                verifierComment: "Imported historical visit record"
            };
            if (checkOutDate) {
                doc.checkOut = {
                    time: checkOutDate, outcome: r.outcome || "",
                    lat: toCoord(r.checkOutLat), lng: toCoord(r.checkOutLng),
                    address: String(r.checkOutAddress || "").trim(),
                };
                doc.durationMinutes = Math.round((checkOutDate - checkInDate) / 60000);
            }
            toCreate.push(doc);
            results.perRow.push({ employeeID: empID, status: "success" });
        }

        let created = [];
        if (toCreate.length > 0) {
            created = await VisitSchedule.insertMany(toCreate);
            results.created = created.length;
        }

        logAction(req, "BULK_IMPORT", "VisitSchedule", null, "VisitSchedule", {},
            { summary: { created: results.created, failed: results.failed } },
            `Bulk-imported ${results.created} historical visit(s), ${results.failed} row(s) failed`);

        return res.status(201).json({
            success: true,
            message: `${results.created} imported · ${results.failed} failed`,
            data: results
        });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Get visits for an employee (My Visits)
export const GetEmployeeVisits = async (req, res) => {
    try {
        const employeeID = req.params.employeeID || req.EMid;
        const { date, startDate, endDate } = req.query;

        // A caller-supplied :employeeID param (the /employee/:employeeID route, open to
        // any authenticated user) must be authorized the same way scheduling/verifying is —
        // previously anyone could view any other employee's visit history/photos by
        // changing the URL param. /my-visits (no param) is always self and skips this.
        if (req.params.employeeID && String(req.params.employeeID) !== String(req.EMid || "")) {
            if (!(await ensureManagerCanScheduleFor(req, employeeID))) {
                return res.status(403).json({ success: false, message: "You are not authorized to view this employee's visits." });
            }
        }

        const query = { employeeID };

        if (date) {
            const start = new Date(date);
            start.setHours(0,0,0,0);
            const end = new Date(date);
            end.setHours(23,59,59,999);
            query.scheduledDate = { $gte: start, $lte: end };
        } else if (startDate && endDate) {
            query.scheduledDate = { $gte: new Date(startDate), $lte: new Date(endDate) };
        }

        const visits = await VisitSchedule.find(query)
            .populate("clientLocationID")
            .populate("clients.clientLocationID", "name address")
            .populate("assignedBy", "firstname lastname")
            .sort({ scheduledDate: 1 });

        res.status(200).json({ success: true, data: visits });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// ─── Self-Initiated Visit Report ─────────────────────────────────────────────
// Employee taps "New Report", fills details (one or more clients — existing zones
// and/or typed names), an optional remark, and a selfie, then submits. Unlike a
// scheduled visit there is no separate check-in/check-out — the whole report is a
// single submission that lands in the manager/HR approval queue (Pending-Manual).
//
// Selfie requirement resolves as: org.visitReportConfig.selfieRequired as the
// default, overridden to mandatory if any selected existing client's
// visitConfig.photoRequired === "mandatory". Geofence distance is computed against
// the first selected existing zone (the anchor); typed-only reports skip it.
//
// `mode` (optional, default "instant"): "instant" is the original one-shot behavior
// (status: "Completed", no checkout). "start" is for an ad-hoc visit the employee
// wants to close out later with a real check-out — same validation/geofence/selfie
// logic below, just saved with status: "Visit-Started" instead of "Completed".
// The caller later hits POST /:id/check-out (now null-zone-safe, see CheckOutVisit)
// to close it with a real durationMinutes. Callers that never send `mode` get
// byte-for-byte the old behavior.
// Body: { clients:[{clientLocationID?, name}], remark?, selfie?, lat?, lng?, mode? }
export const CreateVisitReport = async (req, res) => {
    try {
        const employeeID = req.EMid;
        if (!employeeID) {
            return res.status(403).json({ success: false, message: "Only employees can file a visit report." });
        }

        const { clients = [], remark = "", lat, lng, mode = "instant" } = req.body;
        const { selfie: rawSelfie = "" } = req.body;
        const isStart = mode === "start";

        // Normalise + validate clients: keep entries that have either a saved zone id or a typed name.
        const cleanClients = (Array.isArray(clients) ? clients : [])
            .map(c => ({
                clientLocationID: c.clientLocationID || null,
                name: (c.name || "").trim()
            }))
            .filter(c => c.clientLocationID || c.name);

        if (cleanClients.length === 0) {
            return res.status(400).json({ success: false, message: "Select or type at least one client." });
        }

        // Start the blob upload FIRST. It is a round-trip to Azure that depends on nothing
        // else in this handler, so kicking it off here overlaps it with the DB reads below
        // instead of serialising it after them — on a phone selfie that is the single
        // longest step. Safe to start before validation: the ONLY path that rejects a
        // submit (mandatory selfie MISSING) by definition has no image to upload, so this
        // can never orphan a blob. Rejection is captured, not thrown, so an Azure outage
        // surfaces at the await below rather than as an unhandled rejection.
        const zoneIds = cleanClients.map(c => c.clientLocationID).filter(Boolean);
        const selfiePromise = storeImageIfInline(rawSelfie, { category: 'visit-photos', subpath: String(employeeID) })
            .then(ref => ({ ref }), err => ({ err }));

        // The employee, their org config and the referenced zones are three independent
        // reads — issue them together. The org is fetched speculatively by req.ORGID (the
        // employee's own token) so it does not have to wait on the employee document;
        // it is re-read below only if the token turned out to be stale.
        const [employee, zones, orgByToken] = await Promise.all([
            Employee.findById(employeeID).select("organizationID reportingManagerIDs firstname lastname device").lean(),
            zoneIds.length
                ? ClientLocation.find({ _id: { $in: zoneIds } }).select("name location radiusMeters visitConfig").lean()
                : Promise.resolve([]),
            req.ORGID
                ? Organization.findById(req.ORGID).select("visitReportConfig").lean()
                : Promise.resolve(null),
        ]);
        if (!employee) return res.status(404).json({ success: false, message: "Employee not found." });

        // Stale token (employee transferred since login) → the speculative read was for the
        // wrong org, so pay for the correct one.
        const org = String(orgByToken?._id || "") === String(employee.organizationID || "")
            ? orgByToken
            : await Organization.findById(employee.organizationID).select("visitReportConfig").lean();
        const cfg = org?.visitReportConfig || {};

        const zoneMap = new Map(zones.map(z => [z._id.toString(), z]));

        // Denormalise a display name onto every client entry.
        const clientsToSave = cleanClients.map(c => {
            const zone = c.clientLocationID ? zoneMap.get(c.clientLocationID.toString()) : null;
            return {
                clientLocationID: c.clientLocationID || null,
                name: c.name || zone?.name || ""
            };
        });

        // Selfie requirement: org default, escalated to mandatory by any selected zone.
        const anyZoneMandatesPhoto = zones.some(z => z.visitConfig?.photoRequired === "mandatory");
        const selfieMandatory = cfg.selfieRequired === "mandatory" || anyZoneMandatesPhoto;
        if (selfieMandatory && !rawSelfie) {
            return res.status(400).json({ success: false, message: "A selfie is required to submit this visit report." });
        }
        // Collect the upload started above — usually already finished behind the DB reads.
        const stored = await selfiePromise;
        if (stored.err) throw stored.err;
        const selfie = stored.ref;

        // Geofence anchor = first selected existing zone. Compute distance only when we
        // have both a zone and the employee's coordinates.
        let clientLocationID = null;
        let distanceFromZone = null;
        let autoFlagged = false;
        let autoFlagReason = "";
        const anchorEntry = clientsToSave.find(c => c.clientLocationID);
        const anchorZone = anchorEntry ? zoneMap.get(anchorEntry.clientLocationID.toString()) : null;
        if (anchorZone) {
            clientLocationID = anchorZone._id;
            if (lat !== undefined && lng !== undefined && lat !== null && lng !== null) {
                const distance = calculateDistance(
                    parseFloat(lat), parseFloat(lng),
                    parseFloat(anchorZone.location.lat), parseFloat(anchorZone.location.lng)
                );
                distanceFromZone = Math.round(distance);
                const allowedRadius = anchorZone.radiusMeters || 200;
                if (distance > allowedRadius) {
                    autoFlagged = true;
                    autoFlagReason = `Out of zone (${distanceFromZone}m vs ${allowedRadius}m allowed)`;
                }
            }
        }

        // Frozen approver routing from org config.
        const approverMode = cfg.approverMode || "Manager";
        let assignedApproverID = null;
        if (approverMode === "Manager") {
            assignedApproverID = employee.reportingManagerIDs?.[0] || null;
        } else if (approverMode === "SpecificHR") {
            assignedApproverID = cfg.approverHRId || null;
        }

        const visit = new VisitSchedule({
            employeeID,
            source: "Self-Initiated",
            clientLocationID,
            clients: clientsToSave,
            scheduledDate: new Date(),
            status: isStart ? "Visit-Started" : "Completed",
            visitNotes: remark,
            checkIn: {
                time: new Date(),
                lat: lat !== undefined && lat !== null ? parseFloat(lat) : null,
                lng: lng !== undefined && lng !== null ? parseFloat(lng) : null,
                distanceFromZone,
                // address is resolved server-side post-save (see below) — clients only send lat/lng
                photoURL: selfie || "",
                notes: remark,
                device: resolveDeviceLabel(employee)
            },
            autoFlagged,
            autoFlagReason,
            // Self-initiated reports always await human approval, regardless of flags.
            verificationStatus: "Pending-Manual",
            approverMode,
            assignedApproverID
        });

        await visit.save();

        // Answer the employee the moment the report is durable. Everything below is a
        // side effect the submitter has no reason to wait on — it used to add several
        // round-trips (notification config, org logo, org branding, notification insert,
        // FCM fan-out) to a request the field app makes on a phone network.
        res.status(201).json({
            success: true,
            message: isStart ? "Visit started" : "Visit report submitted for approval",
            data: visit
        });

        // Reviewers need a readable address, not raw coordinates. Clients only ever send
        // lat/lng — the backend owns the reverse-geocode. Non-blocking: never delays or
        // fails the submit if the geocoder is slow/down.
        resolveVisitAddress(visit._id, "checkIn", lat, lng);
        logAction(req, "CREATE", "VisitSchedule", visit._id, "VisitSchedule", {}, visit.toObject(),
            `${isStart ? "Ad-hoc visit started" : "Self-initiated visit report"} by employee ${employeeID}${autoFlagged ? " (out of zone)" : ""}`);

        // Notify the approver(s): the routed approver if set (Manager/SpecificHR mode),
        // otherwise fall back to the employee's reporting manager(s). HR-mode reports
        // (no assignedApproverID, no manager) still surface in the HR pull queue.
        // Fire-and-forget — delivery is best-effort (docs/MOBILE_VISIT_REPORT_API.md §9)
        // and must never sit in front of the submitter's response.
        const empName = `${employee.firstname} ${employee.lastname || ""}`.trim();
        const recipientIds = assignedApproverID
            ? [assignedApproverID.toString()]
            : (employee.reportingManagerIDs || []).map(id => id.toString());
        const uniqueRecipients = [...new Set(recipientIds)].filter(Boolean);
        if (uniqueRecipients.length > 0) {
            setImmediate(async () => {
                try {
                    const { default: NotificationService } = await import("../utils/NotificationService.js");
                    await NotificationService.emit({
                        type: "visitReportSubmitted",
                        orgID: employee.organizationID,
                        title: "Visit Report Submitted",
                        body: `${empName} submitted a field visit report for your approval.`,
                        recipients: uniqueRecipients.map(id => ({ user: id })),
                        link: "/visit-reports",
                        relatedModel: "VisitSchedule",
                        relatedId: visit._id,
                    });
                } catch (e) {
                    console.error("[VisitSchedule] approver notification failed:", e.message);
                }
            });
        }
    } catch (error) {
        // The 201 is now sent before the post-save side effects, so a late throw must not
        // try to write a second response over an already-committed one.
        if (res.headersSent) {
            console.error("[VisitSchedule] post-response error in CreateVisitReport:", error.message);
            return;
        }
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// ─── Visit Tracker: Check-In ─────────────────────────────────────────────────
// Employee taps "Start Visit" (typically triggered by a geofence-enter push).
// Body: { lat, lng, photoURL?, notes? }
// Photo/notes required-ness is dictated by ClientLocation.visitConfig — DRY,
// so the same config drives mobile UI (which fields to show) and backend
// validation (which fields are mandatory).
export const CheckInVisit = async (req, res) => {
    try {
        const { id } = req.params;
        const { lat, lng, notes = "" } = req.body;
        let { photoURL = "" } = req.body;

        if (lat === undefined || lng === undefined) {
            return res.status(400).json({ success: false, message: "lat and lng are required." });
        }

        const visit = await VisitSchedule.findById(id).populate("clientLocationID");
        if (!visit) return res.status(404).json({ success: false, message: "Visit not found" });

        // Only the assigned employee can check in for their own visit
        if (!req.EMid || visit.employeeID.toString() !== req.EMid.toString()) {
            return res.status(403).json({ success: false, message: "You can only check in to your own visits." });
        }

        // Device label from the employee's own registered device — see resolveDeviceLabel.
        const employeeForDevice = await Employee.findById(req.EMid).select("device").lean();

        // Move an inline base64 photo into blob storage; keep only the ref.
        photoURL = await storeImageIfInline(photoURL, { category: 'visit-photos', subpath: String(req.EMid) });

        if (!["Scheduled", "Missed"].includes(visit.status)) {
            return res.status(400).json({ success: false, message: `Cannot check in — visit is already ${visit.status}.` });
        }

        const clientLocation = visit.clientLocationID;
        if (!clientLocation) {
            return res.status(400).json({ success: false, message: "Visit has no client location attached." });
        }

        // Validate against per-zone visitConfig
        const cfg = clientLocation.visitConfig || {};
        if (cfg.photoRequired === "mandatory" && !photoURL) {
            return res.status(400).json({ success: false, message: "A photo is required for check-in at this location." });
        }
        if (cfg.notesRequired === "mandatory" && !notes.trim()) {
            return res.status(400).json({ success: false, message: "Notes are required for check-in at this location." });
        }

        // Compute distance from zone center + auto-flag if outside radius
        const zoneLat = parseFloat(clientLocation.location.lat);
        const zoneLng = parseFloat(clientLocation.location.lng);
        const distance = calculateDistance(parseFloat(lat), parseFloat(lng), zoneLat, zoneLng);
        const allowedRadius = clientLocation.radiusMeters || 200;

        const wasOutOfZone = distance > allowedRadius;

        visit.checkIn = {
            time: new Date(),
            lat: parseFloat(lat),
            lng: parseFloat(lng),
            distanceFromZone: Math.round(distance),
            // address resolved server-side post-save — clients only send lat/lng
            photoURL: cfg.photoRequired === "disabled" ? "" : photoURL,
            notes: cfg.notesRequired === "disabled" ? "" : notes,
            device: resolveDeviceLabel(employeeForDevice)
        };
        visit.status = "Visit-Started";
        if (wasOutOfZone) {
            visit.autoFlagged = true;
            visit.autoFlagReason = `Out of zone (${Math.round(distance)}m vs ${allowedRadius}m allowed)`;
        }

        await visit.save();
        resolveVisitAddress(visit._id, "checkIn", lat, lng);
        logAction(req, "CHECK_IN", "VisitSchedule", visit._id, "VisitSchedule", {}, visit.checkIn,
            `Visit check-in by employee ${req.EMid}${wasOutOfZone ? " (out of zone)" : ""}`);
        res.status(200).json({ success: true, message: "Checked in", data: visit });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// ─── Visit Tracker: Check-Out ────────────────────────────────────────────────
// Body: { lat, lng, photoURL?, notes?, outcome? }
// On checkout we compute duration and apply minDurationMinutes — short visits
// get flagged but not blocked. If nothing was flagged, the visit is
// Auto-Verified; otherwise it lands in Pending-Manual for manager review.
export const CheckOutVisit = async (req, res) => {
    try {
        const { id } = req.params;
        const { lat, lng, notes = "", outcome = "" } = req.body;
        let { photoURL = "" } = req.body;

        if (lat === undefined || lng === undefined) {
            return res.status(400).json({ success: false, message: "lat and lng are required." });
        }

        const visit = await VisitSchedule.findById(id).populate("clientLocationID");
        if (!visit) return res.status(404).json({ success: false, message: "Visit not found" });

        if (!req.EMid || visit.employeeID.toString() !== req.EMid.toString()) {
            return res.status(403).json({ success: false, message: "You can only check out of your own visits." });
        }

        // Device label from the employee's own registered device — see resolveDeviceLabel.
        const employeeForDevice = await Employee.findById(req.EMid).select("device").lean();

        // Move an inline base64 photo into blob storage; keep only the ref.
        photoURL = await storeImageIfInline(photoURL, { category: 'visit-photos', subpath: String(req.EMid) });

        if (visit.status !== "Visit-Started") {
            return res.status(400).json({ success: false, message: `Cannot check out — visit status is ${visit.status}.` });
        }
        if (!visit.checkIn?.time) {
            return res.status(400).json({ success: false, message: "Visit has no check-in record." });
        }

        const clientLocation = visit.clientLocationID;
        const cfg = clientLocation?.visitConfig || {};

        if (cfg.photoRequired === "mandatory" && !photoURL) {
            return res.status(400).json({ success: false, message: "A photo is required for check-out at this location." });
        }
        if (cfg.notesRequired === "mandatory" && !notes.trim()) {
            return res.status(400).json({ success: false, message: "Notes are required for check-out at this location." });
        }
        if (cfg.outcomeRequired === "mandatory" && !outcome.trim()) {
            return res.status(400).json({ success: false, message: "Outcome is required for check-out at this location." });
        }

        // Ad-hoc visits (CreateVisitReport with mode:"start") have no clientLocationID —
        // there's no zone to measure against, so skip the geofence calc entirely rather
        // than dereferencing a null clientLocation.location. Mirrors how CreateVisitReport
        // already treats a missing anchor zone.
        let distanceFromZone = null;
        let wasOutOfZone = false;
        if (clientLocation) {
            const zoneLat = parseFloat(clientLocation.location.lat);
            const zoneLng = parseFloat(clientLocation.location.lng);
            const distance = calculateDistance(parseFloat(lat), parseFloat(lng), zoneLat, zoneLng);
            const allowedRadius = clientLocation.radiusMeters || 200;
            distanceFromZone = Math.round(distance);
            wasOutOfZone = distance > allowedRadius;
        }

        const now = new Date();
        const durationMinutes = Math.round((now - new Date(visit.checkIn.time)) / 60000);
        const minDuration = cfg.minDurationMinutes || 0;
        const tooBrief = minDuration > 0 && durationMinutes < minDuration;

        visit.checkOut = {
            time: now,
            lat: parseFloat(lat),
            lng: parseFloat(lng),
            distanceFromZone,
            // address resolved server-side post-save — clients only send lat/lng
            photoURL: cfg.photoRequired === "disabled" ? "" : photoURL,
            notes: cfg.notesRequired === "disabled" ? "" : notes,
            outcome: cfg.outcomeRequired === "disabled" ? "" : outcome,
            device: resolveDeviceLabel(employeeForDevice)
        };
        visit.durationMinutes = durationMinutes;
        visit.status = "Completed";

        // Build flag reason. Preserve any check-in flag and append new ones.
        const flagReasons = [];
        if (visit.autoFlagged && visit.autoFlagReason) flagReasons.push(visit.autoFlagReason);
        if (wasOutOfZone) flagReasons.push(`Check-out out of zone (${distanceFromZone}m)`);
        if (tooBrief) flagReasons.push(`Too brief (${durationMinutes}m vs ${minDuration}m required)`);

        if (flagReasons.length > 0) {
            visit.autoFlagged = true;
            visit.autoFlagReason = flagReasons.join("; ");
            visit.verificationStatus = "Pending-Manual";
        } else {
            visit.verificationStatus = "Auto-Verified";
        }

        await visit.save();
        resolveVisitAddress(visit._id, "checkOut", lat, lng);
        logAction(req, "CHECK_OUT", "VisitSchedule", visit._id, "VisitSchedule", {}, visit.checkOut,
            `Visit check-out (${durationMinutes}m) — ${visit.verificationStatus}`);
        res.status(200).json({ success: true, message: "Checked out", data: visit });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Escape user text before it becomes a regex so a stray "(" can't 500 the query.
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Resolve WHICH employees the requester may see. Shared by the report list and
// the bulk-verify endpoint so both agree on scope.
// Returns a mongo filter fragment, or null when the requester has no scope at all.
const buildVisitScopeFilter = async (req) => {
    if (req.AdminId) return {};                 // all
    if (req.HRid) {
        // HR sees their org tree — same pattern as live-tracking org scope
        const orgScope = [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md
        const hrEmps = await Employee.find({ organizationID: { $in: orgScope } }, "_id");
        return { employeeID: { $in: hrEmps.map(e => e._id) } };
    }
    if (req.EMid) {
        const reports = await Employee.find(
            { $or: [{ reportingManagerIDs: req.EMid }, { matrixManagerIDs: req.EMid }] },
            "_id"
        );
        const directIds = reports.map(e => e._id);

        // A permitted Employee (an RBAC role granted via Access Control Hub, e.g.
        // "HR Executive", carrying its own scopeOrganizationIDs) sees their whole granted
        // org tree too — same resolver the HR branch above uses. Without this, someone
        // with real HR-tier access but only an Employee login was silently limited to just
        // their direct reports, because this route's auth middleware (VerifyAnyAuthenticatedUser)
        // never attaches scope the way VerifyHRorAdminToken does — fetch it here directly.
        const { PermissionAssignment } = await import('../models/PermissionAssignment.model.js');
        const assignment = await PermissionAssignment.findOne({
            user: req.EMid, userModel: 'Employee', isActive: true,
            $or: [{ validUntil: null }, { validUntil: { $gte: new Date() } }]
        }).select('scopeOrganizationIDs').lean();

        let scopedIds = [];
        if (assignment?.scopeOrganizationIDs?.length) {
            req.scopeOrganizationIDs = assignment.scopeOrganizationIDs;
            const orgScope = [...(await resolveScopedOrgIds(req))];
            const scopedEmps = await Employee.find({ organizationID: { $in: orgScope } }, "_id");
            scopedIds = scopedEmps.map(e => e._id);
        }

        // A manager sees visits for their team AND any report explicitly routed to them
        // (SpecificHR/Manager approver routing may point outside their normal team scope).
        return {
            $or: [
                { employeeID: { $in: [...directIds, ...scopedIds] } },
                { assignedApproverID: req.EMid }
            ]
        };
    }
    return null;
};

// ─── Visit Tracker Reports (Manager / HR / Admin view) ──────────────────────
// GET /visit-schedule/reports?startDate=&endDate=&status=&search=
// Returns visits scoped to the requester:
//   - Admin/HR-* see all visits in their org scope (existing pattern)
//   - Manager sees visits for their primary or matrix reports
// Defaults to last 30 days when no dates supplied (UI overrides as needed).
// `search` narrows on the EMPLOYEE (name / employee code) server-side so the
// reviewer isn't limited to searching whatever rows happened to be loaded.
// Shared by GetVisitReports and HandleExportVisitReports (Docs/EXCEL_EXPORT_HOW_IT_WORKS.md
// §3) — both need the IDENTICAL scoped/filtered/sorted visit set, so the export can never
// silently show a different set of visits than the list view. Returns the populated visit
// array, or null when the requester has no scope at all (caller turns that into a 403).
const fetchVisitReportsForRequest = async (req) => {
    const { startDate, endDate, status } = req.query;
    const search = (req.query.search || "").trim();

    // Date filter (on the schedule date for missed visits; or fall back to checkIn.time for completed)
    const dateFilter = {};
    if (startDate) dateFilter.$gte = new Date(startDate);
    if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        dateFilter.$lte = end;
    }
    // Default to last 30 days if no range provided
    if (!startDate && !endDate) {
        const thirtyDaysAgo = new Date();
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
        dateFilter.$gte = thirtyDaysAgo;
    }

    // Scope: which employees can this requester see?
    const employeeFilter = await buildVisitScopeFilter(req);
    if (!employeeFilter) return null;

    const query = { ...employeeFilter };
    if (Object.keys(dateFilter).length > 0) query.scheduledDate = dateFilter;
    if (status && status !== "All") query.verificationStatus = status;

    // Optional org filter (the shared OrganizationDropdown) — an org node plus its
    // WHOLE descendant subtree, same expansion every other org-scoped list endpoint
    // uses (see fetchDescendantOrganizationIds callers). ANDed with the scope filter
    // above, never widens past what the requester is already allowed to see.
    const orgFilterID = (req.query.organizationID || "").trim();
    if (orgFilterID && orgFilterID !== "all") {
        const orgIds = [orgFilterID, ...(await fetchDescendantOrganizationIds(orgFilterID))];
        const orgEmps = await Employee.find({ organizationID: { $in: orgIds } }, "_id");
        query.$and = [...(query.$and || []), { employeeID: { $in: orgEmps.map(e => e._id) } }];
    }

    // Employee search — every token must hit one of name / code, so
    // "john d" narrows instead of widening. ANDed with the scope filter
    // above (never replaces it) so it can't leak outside the requester's tree.
    if (search) {
        const tokens = search.split(/\s+/).filter(Boolean).slice(0, 5);
        const matched = await Employee.find({
            $and: tokens.map((t) => {
                const rx = new RegExp(escapeRegex(t), "i");
                return { $or: [{ firstname: rx }, { lastname: rx }, { empCode: rx }] };
            }),
        }, "_id");
        query.$and = [...(query.$and || []), { employeeID: { $in: matched.map(e => e._id) } }];
    }

    return VisitSchedule.find(query)
        .populate("employeeID", "firstname lastname empCode department designation organizationID")
        .populate("clientLocationID", "name address location radiusMeters visitConfig")
        .populate("clients.clientLocationID", "name address")
        .populate("assignedApproverID", "firstname lastname")
        .populate("assignedBy", "firstname lastname")
        .sort({ scheduledDate: -1, "checkIn.time": -1 });
};

export const GetVisitReports = async (req, res) => {
    try {
        const visits = await fetchVisitReportsForRequest(req);
        if (visits === null) {
            return res.status(403).json({ success: false, message: "Not authorized." });
        }
        res.status(200).json({ success: true, data: visits });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// GET /visit-schedule/export?startDate=&endDate=&status=&search=&organizationID=
// Server-side counterpart to GetVisitReports (Docs/EXCEL_EXPORT_HOW_IT_WORKS.md) — same
// scoped/filtered visit set via fetchVisitReportsForRequest, streamed as a branded .xlsx
// instead of JSON. Gated by ATTENDANCE_VIEW, same as GetVisitReports/the page route: no
// dedicated export permission exists for this module, so this mirrors the permission that
// already gates everything the export could contain (same call the Employees export made).
export const HandleExportVisitReports = async (req, res) => {
    try {
        const visits = await fetchVisitReportsForRequest(req);
        if (visits === null) {
            return res.status(403).json({ success: false, message: "Not authorized." });
        }

        // employeeID.organizationID is populated as a raw id (not a name) — same shape
        // GetVisitReports returns to the frontend's own orgNameById lookup — so resolve
        // names once here instead, the same "map by id" the frontend already does.
        const orgIds = [...new Set(visits.map(v => v.employeeID?.organizationID).filter(Boolean).map(String))];
        const orgDocs = orgIds.length ? await Organization.find({ _id: { $in: orgIds } }).select("name").lean() : [];
        const orgNameById = {};
        orgDocs.forEach(o => { orgNameById[String(o._id)] = o.name || ""; });

        // Requested org's name wins, looked up directly (a requested org can have zero
        // DIRECT rows — every match belongs to a descendant — which would otherwise fall
        // through to whichever row happens to sort first). Falls back to the caller's own
        // org (HR/Employee token, req.ORGID), then "All Organizations" (Admin, unfiltered)
        // — same precedence the Employees export uses.
        const orgFilterID = (req.query.organizationID || "").trim();
        let orgName = "All Organizations";
        if (orgFilterID && orgFilterID !== "all") {
            orgName = (await Organization.findById(orgFilterID).select("name").lean())?.name || "Organization";
        } else if (req.ORGID) {
            orgName = (await Organization.findById(req.ORGID).select("name").lean())?.name || "Organization";
        }

        const { startDate, endDate } = req.query;
        const period = startDate && endDate ? `${fmtDateDDMMYYYY(startDate)} - ${fmtDateDDMMYYYY(endDate)}` : "";

        const workbook = buildVisitReportsWorkbook({ visits, orgNameById, orgName, period });
        const fileName = `Visit_Reports_${orgName.replace(/\s+/g, '_')}_${fmtDateDDMMYYYY(new Date()).replace(/\//g, '-')}.xlsx`;

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
        await workbook.xlsx.write(res);
        res.end();

        // A visit report carries the employee's location/selfie/remark — audit a bulk
        // download the same way HandleExportEmployees/HandleExportSalaries do. allowNoOrg
        // is needed here specifically: an Admin exporting with no org filter resolves NO
        // organizationID at all (Admin tokens carry no req.ORGID) — without it, logger.js's
        // own no-org guard would silently drop the single broadest export entirely.
        logAction(req, "READ", "VisitSchedule", null, "VisitSchedule",
            { organizationID: orgFilterID || null },
            { organizationID: orgFilterID || null, exportedCount: visits.length },
            `Exported Visit Reports — ${orgName} (${visits.length} records)`,
            { allowNoOrg: true });
    } catch (error) {
        // workbook.xlsx.write(res) may already have started streaming the response by the
        // time a failure surfaces — a late throw must not try to write a second response
        // over an already-committed one (same guard CreateVisitReport uses above).
        if (res.headersSent) {
            console.error("[VisitSchedule] post-response error in HandleExportVisitReports:", error.message);
            return;
        }
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// PATCH /visit-schedule/:id/verify
// Manager / HR / Admin overrides verificationStatus after reviewing a visit.
// Body: { verificationStatus: "Verified"|"Rejected", comment? }
export const VerifyVisitReport = async (req, res) => {
    try {
        const { id } = req.params;
        const { verificationStatus, comment = "" } = req.body;

        if (!["Verified", "Rejected"].includes(verificationStatus)) {
            return res.status(400).json({ success: false, message: "verificationStatus must be 'Verified' or 'Rejected'." });
        }

        const visit = await VisitSchedule.findById(id);
        if (!visit) return res.status(404).json({ success: false, message: "Visit not found." });

        // An ad-hoc visit (mode:"start") carries verificationStatus:"Pending-Manual" from the
        // moment it's created, before the employee has even ended it — block verifying it
        // until it's actually closed, same as the frontend already hides these controls for.
        if (visit.status === "Visit-Started") {
            return res.status(400).json({ success: false, message: "This visit is still in progress — nothing to review until the employee ends it." });
        }

        // Authorisation: HR/Admin pass. A manager may verify if they own the employee
        // OR the report was explicitly routed to them (assignedApproverID).
        const isRoutedApprover = req.EMid && visit.assignedApproverID
            && visit.assignedApproverID.toString() === req.EMid.toString();
        if (!isRoutedApprover && !(await ensureManagerCanScheduleFor(req, visit.employeeID))) {
            return res.status(403).json({ success: false, message: "You can only verify visits for your team or reports routed to you." });
        }

        const verifierID = req.EMid || req.HRid || req.AdminId || null;
        visit.verificationStatus = verificationStatus;
        visit.verifiedBy = verifierID;
        visit.verifiedAt = new Date();
        visit.verifierComment = comment;
        await visit.save();

        logAction(req, "VERIFY", "VisitSchedule", visit._id, "VisitSchedule", {},
            { verificationStatus, comment }, `Visit marked ${verificationStatus}`);
        res.status(200).json({ success: true, message: `Visit ${verificationStatus.toLowerCase()}`, data: visit });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Statuses that are still undecided — the only ones a reviewer may act on.
// Anything already Verified / Auto-Verified / Rejected is final, so bulk skips it
// rather than silently flipping a decision someone already made.
const ACTIONABLE_VERIFICATION_STATUSES = ["Pending-Manual", "Flagged"];

// PATCH /visit-schedule/bulk-verify
// Body: { ids: [visitId], verificationStatus: "Verified"|"Rejected", comment? }
// Approves/rejects many visits in one call. Each visit is authorised individually
// on the SAME rules as the single verify — a partial-permission selection updates
// what it may and reports the rest as skipped instead of failing the whole batch.
export const BulkVerifyVisitReports = async (req, res) => {
    try {
        const { ids, verificationStatus, comment = "" } = req.body;

        if (!["Verified", "Rejected"].includes(verificationStatus)) {
            return res.status(400).json({ success: false, message: "verificationStatus must be 'Verified' or 'Rejected'." });
        }
        if (!Array.isArray(ids) || ids.length === 0) {
            return res.status(400).json({ success: false, message: "ids must be a non-empty array." });
        }
        if (ids.length > 500) {
            return res.status(400).json({ success: false, message: "Cannot verify more than 500 visits at once." });
        }

        const scopeFilter = await buildVisitScopeFilter(req);
        if (!scopeFilter) return res.status(403).json({ success: false, message: "Not authorized." });

        // One malformed id must not cast-error the whole batch — it's reported as skipped
        // along with anything else the caller couldn't act on.
        const validIDs = ids.filter((id) => mongoose.Types.ObjectId.isValid(id));

        // Admin's scope filter is {} (sees everything) — keep it out of the query rather
        // than nesting an empty predicate inside $and.
        const scopeClauses = Object.keys(scopeFilter).length ? [scopeFilter] : [];
        const visits = validIDs.length
            ? await VisitSchedule.find({ $and: [{ _id: { $in: validIDs } }, ...scopeClauses] })
            : [];

        const verifierID = req.EMid || req.HRid || req.AdminId || null;
        const verifiedAt = new Date();
        const updatedIDs = [];
        const skipped = [];

        for (const visit of visits) {
            if (visit.status === "Visit-Started") {
                skipped.push({ id: visit._id, reason: "Still in progress" });
                continue;
            }
            if (!ACTIONABLE_VERIFICATION_STATUSES.includes(visit.verificationStatus)) {
                skipped.push({ id: visit._id, reason: `Already ${visit.verificationStatus}` });
                continue;
            }
            const isRoutedApprover = req.EMid && visit.assignedApproverID
                && visit.assignedApproverID.toString() === req.EMid.toString();
            if (!isRoutedApprover && !(await ensureManagerCanScheduleFor(req, visit.employeeID))) {
                skipped.push({ id: visit._id, reason: "Not authorized for this employee" });
                continue;
            }
            updatedIDs.push(visit._id);
        }

        if (updatedIDs.length > 0) {
            await VisitSchedule.updateMany(
                { _id: { $in: updatedIDs } },
                { $set: { verificationStatus, verifiedBy: verifierID, verifiedAt, verifierComment: comment } }
            );
            logAction(req, "VERIFY", "VisitSchedule", null, "VisitSchedule", {},
                { ids: updatedIDs, verificationStatus, comment },
                `Bulk ${verificationStatus.toLowerCase()} of ${updatedIDs.length} visit(s)`);
        }

        // Anything the caller asked for that we never loaded (bad id, or outside scope).
        const foundIDs = new Set(visits.map(v => v._id.toString()));
        for (const id of ids) {
            if (!foundIDs.has(String(id))) skipped.push({ id, reason: "Not found or out of scope" });
        }

        res.status(200).json({
            success: true,
            message: `${updatedIDs.length} visit(s) ${verificationStatus.toLowerCase()}${skipped.length ? `, ${skipped.length} skipped` : ""}`,
            data: { updated: updatedIDs.length, updatedIDs, skipped },
        });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};

// Update visit status (e.g., Cancellation or Re-scheduling)
export const UpdateVisit = async (req, res) => {
    try {
        const { id } = req.params;
        const updates = req.body;

        const visit = await VisitSchedule.findById(id);
        if (!visit) {
            return res.status(404).json({ success: false, message: "Visit not found" });
        }

        // Verify the requesting manager has authority over the visit's employee
        if (!(await ensureManagerCanScheduleFor(req, visit.employeeID))) {
            return res.status(403).json({ success: false, message: "You can only update visits for your subordinates (primary or matrix)." });
        }

        Object.assign(visit, updates);
        await visit.save();

        logAction(req, "UPDATE", "VisitSchedule", id, "VisitSchedule", {}, updates, `Visit updated`);
        res.status(200).json({ success: true, message: "Visit updated", data: visit });
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};
