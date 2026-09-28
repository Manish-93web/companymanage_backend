import express from "express";
import {
    CreateClientLocation,
    GetClientLocations,
    GetClientLocationsForEmployee,
    UpdateClientLocation,
    DeleteClientLocation,
    AssignLocationsToEmployee,
    GetEmployeeLocations,
    ToggleLiveTracking,
    AutoDetectZone,
    UpdateEmployeeGeoConfig,
    GetEmployeesByLocation,
    GetEmployeesGeoConfig,
    BulkUpdateEmployeeGeoConfig,
    HandleGetSuggestedZones,
    HandleLinkVisitsToClientLocation,
    HandleBulkCreateZonesFromSuggestions
} from "../controllers/ClientLocation.controller.js";
import { VerifyHRorAdminToken, RoleAuthorization, VerifyAnyAuthenticatedUser } from "../middlewares/Auth.middleware.js";
// Permission bridge: a permitted EMPLOYEE arrives with req.Role = their EMrole value,
// which NEVER matches the fixed "HR-*" strings. Legacy roles kept verbatim.
import { authorizeOrRole, authorize } from "../middlewares/authorizePermission.js";

const router = express.Router();

// Admin / HR only (no Manager for create/update/delete)
const AdminHRAuth = [VerifyHRorAdminToken, authorizeOrRole("GEO_ZONE_MANAGE", "Admin", "HR-Admin", "HR-Manager", "HR-HR")];

// Admin / HR / Manager (for assignment and viewing employee zones)
const ManagementAuth = [VerifyHRorAdminToken, authorizeOrRole("GEO_ZONE_MANAGE", "Admin", "HR-Admin", "HR-Manager", "HR-HR", "Manager")];

// New routes, brand new — plain authorize(), no hardcoded legacy role list (see
// feedback_authorize_vs_authorizeorrole memory: authorizeOrRole is only for
// preserving a route's PRE-EXISTING role list during an RBAC migration).
// allowHRLegacyFallback:false — matches AdminHRAuth/ManagementAuth above, which already gate
// the identical GEO_ZONE_MANAGE key via authorizeOrRole (safe by construction); this block
// was the one outlier still using authorize()'s permissive default.
const SuggestedZonesAuth = [VerifyHRorAdminToken, authorize("GEO_ZONE_MANAGE", { allowHRLegacyFallback: false })];

// Location CRUD (Admin/HR only)
router.post("/create", ...AdminHRAuth, CreateClientLocation);
router.get("/get", ...ManagementAuth, GetClientLocations);       // Manager read-only; Admin/HR can also create/edit
router.put("/update/:id", ...AdminHRAuth, UpdateClientLocation);
router.delete("/delete/:id", ...AdminHRAuth, DeleteClientLocation);

// Recurring typed/walk-in clients from visit reports that don't have a saved zone yet —
// surfaced so HR can promote one into a real geofenced zone instead of every visit
// re-typing the same name forever. Static path before "/:id" — see the equivalent
// bulk-verify ordering note in VisitSchedule.route.js.
router.get("/suggested", ...SuggestedZonesAuth, HandleGetSuggestedZones);
router.post("/bulk-create-from-suggestions", ...SuggestedZonesAuth, HandleBulkCreateZonesFromSuggestions);
router.post("/:id/link-visits", ...SuggestedZonesAuth, HandleLinkVisitsToClientLocation);

// ─── NEW unified employee geo config (zones + tracking in one call) ───────────
router.patch("/employee-config/:employeeID", ...ManagementAuth, UpdateEmployeeGeoConfig);

// All employees with their geo config (for Employees tab)
router.get("/employees-geo", ...ManagementAuth, GetEmployeesGeoConfig);

// Bulk update geo config for multiple employees
router.patch("/bulk-employee-config", ...ManagementAuth, BulkUpdateEmployeeGeoConfig);

// Employees assigned to a specific zone (for zone side panel)
router.get("/employees-by-location/:locationID", ...ManagementAuth, GetEmployeesByLocation);

// ─── Backward-compatible routes (still work, delegate internally) ─────────────
router.put("/assign/:employeeID", ...ManagementAuth, AssignLocationsToEmployee);
router.get("/employee/:employeeID", ...ManagementAuth, GetEmployeeLocations);
router.put("/toggle-tracking/:employeeID", ...AdminHRAuth, ToggleLiveTracking);
router.get("/list", VerifyAnyAuthenticatedUser, GetClientLocationsForEmployee);

// Auto zone detection
router.get("/auto-detect", VerifyAnyAuthenticatedUser, AutoDetectZone);

export default router;
