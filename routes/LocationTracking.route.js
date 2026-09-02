import express from "express";
import {
    HandleSubmitLocationPing,
    HandleGetLivePositions,
    HandleGetEmployeeRoute,
    HandleGetMileageReport
} from "../controllers/LocationTracking.controller.js";
import { VerifyHRorAdminToken, RoleAuthorization, VerifyEmployeeToken } from "../middlewares/Auth.middleware.js";
// Permission bridge: a permitted EMPLOYEE arrives with req.Role = their EMrole value,
// which NEVER matches the fixed "HR-*" strings. Legacy roles kept verbatim.
import { authorizeOrRole } from "../middlewares/authorizePermission.js";
import { requireOrgFeature } from "../middlewares/requireOrgFeature.js";

const router = express.Router();

const ManagementAuth = [VerifyHRorAdminToken, authorizeOrRole("LOCATION_TRACKING_VIEW", "Admin", "HR-Admin", "HR-Manager", "HR-HR", "Manager")];

// Employee submits a live location ping — employee token only (HR/Admin don't ping).
// Gated: this is the only WRITE route (creates new LocationTracking rows) — turning the
// module off should stop new pings, same rule as Shifts/Visit Tracking. The 3 GET routes
// below stay ungated (reads of already-collected data).
router.post("/ping", VerifyEmployeeToken, requireOrgFeature('liveTrackingModuleEnabled'), HandleSubmitLocationPing);

// HR/Admin/Manager — latest position of all live-tracking field employees
router.get("/live", ...ManagementAuth, HandleGetLivePositions);

// HR/Admin/Manager — route replay for an employee on a given date
router.get("/route", ...ManagementAuth, HandleGetEmployeeRoute);

// HR/Admin/Manager — daily mileage + tracking coverage report
router.get("/mileage-report", ...ManagementAuth, HandleGetMileageReport);

export default router;
