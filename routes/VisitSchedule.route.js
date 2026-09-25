import express from "express";
import { CreateVisitSchedule, BulkCreateVisitSchedule, GetEmployeeVisits, UpdateVisit, CheckInVisit, CheckOutVisit, GetVisitReports, VerifyVisitReport, BulkVerifyVisitReports, CreateVisitReport, HandleBulkImportVisitReports, HandleExportVisitReports } from "../controllers/VisitSchedule.controller.js";
import { VerifyHRorAdminToken, RoleAuthorization, VerifyAnyAuthenticatedUser } from "../middlewares/Auth.middleware.js";
// Permission-only — no hardcoded legacy role strings (authorizeOrRole is reserved for
// non-regressive migration of a route that already had a fixed RoleAuthorization list to
// preserve; none of the routes in this file need that bridge). Admin always passes via the
// AdminId short-circuit inside authorize(); HR passes via its legacy no-PermissionAssignment
// fallback (keyed on req.HRid alone, not sub-role) exactly as before.
import { authorize } from "../middlewares/authorizePermission.js";
import { requireOrgFeature } from "../middlewares/requireOrgFeature.js";

const router = express.Router();

const ManagementAuth = [VerifyHRorAdminToken, authorize("LOCATION_TRACKING_VIEW")];
const ImportAuth = [VerifyHRorAdminToken, authorize("VISIT_SCHEDULE_MANAGE")];
// Only the entry points that CREATE a new schedule/report are gated — reading,
// checking in/out, or verifying an ALREADY-created visit stays open so nothing
// in-flight breaks when an org turns the module off later.
const visitTrackingGate = requireOrgFeature('visitTrackingEnabled');

router.post("/create", ...ManagementAuth, visitTrackingGate, CreateVisitSchedule);
router.post("/bulk-create", ...ManagementAuth, visitTrackingGate, BulkCreateVisitSchedule);
// Historical visit data import (e.g. a client's previous system's export, already reshaped
// into this app's own template) — "Bulk Import" button on the Visit Reports page.
router.post("/bulk-import", ...ImportAuth, visitTrackingGate, HandleBulkImportVisitReports);

// Get visits - Employee can see their own, Manager/HR/Admin can see others
// The controller will handle the logic of "who can see what" based on req.user/req.Role/req.params
router.get("/my-visits", VerifyAnyAuthenticatedUser, GetEmployeeVisits);
router.get("/employee/:employeeID", VerifyAnyAuthenticatedUser, GetEmployeeVisits);

// Employee-initiated ad-hoc visit report ("New Report" → fill details → selfie → submit)
router.post("/report", VerifyAnyAuthenticatedUser, visitTrackingGate, CreateVisitReport);

router.put("/update/:id", VerifyAnyAuthenticatedUser, UpdateVisit); // Employee checks in (updates status), Manager reschedules

// Visit tracker — employee-driven check-in/check-out at the client site
router.post("/:id/check-in", VerifyAnyAuthenticatedUser, CheckInVisit);
router.post("/:id/check-out", VerifyAnyAuthenticatedUser, CheckOutVisit);

// Manager-side reports — list + verify
router.get("/reports", VerifyAnyAuthenticatedUser, authorize("ATTENDANCE_VIEW"), GetVisitReports);
// Server-side export (Docs/EXCEL_EXPORT_HOW_IT_WORKS.md) — same scope/filters as /reports.
router.get("/export", VerifyAnyAuthenticatedUser, authorize("ATTENDANCE_VIEW"), HandleExportVisitReports);
// Static path declared before the :id form so "bulk-verify" is never read as an id.
router.patch("/bulk-verify", VerifyAnyAuthenticatedUser, BulkVerifyVisitReports);
router.patch("/:id/verify", VerifyAnyAuthenticatedUser, VerifyVisitReport);

export default router;
