import express from "express"
import {
    HandleHRDashboard, HandleSubscriptionStatus,
    HandleGetDashboardViews, HandleCreateDashboardView, HandleUpdateDashboardView,
    HandleActivateDashboardView, HandleDeactivateDashboardView, HandleDeleteDashboardView,
    HandlePublishDashboardTemplate, HandleUnpublishDashboardTemplate
} from "../controllers/Dashboard.controller.js"
import { VerifyHRorAdminToken, VerifyAnyAuthenticatedUser } from "../middlewares/Auth.middleware.js"
// Permission bridge: a permitted EMPLOYEE arrives with req.Role = their EMrole value
// ("Employee", a custom designation, ...), which NEVER matches the fixed "HR-*" strings.
// authorizeOrRole keeps every legacy role working AND admits any RBAC role holding the key.
import { authorizeOrRole } from "../middlewares/authorizePermission.js";

const router = express.Router()

router.get("/HR-dashboard", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleHRDashboard)

// Subscription status for the Topbar plan chip + expiry warning banner — any logged-in user.
router.get("/subscription-status", VerifyAnyAuthenticatedUser, HandleSubscriptionStatus)

// Dashboard customization (My Default / Saved Views / Org Template) — see
// Docs/DASHBOARD_HOW_IT_WORKS.md. Personal, self-scoped by req.userId+req.userType, so
// one route set serves Admin, HR, and Manager dashboards alike; no role check needed
// beyond "is logged in" — org template publish is further self-scoped by req.ORGID.
router.get("/views/:dashboardKey", VerifyAnyAuthenticatedUser, HandleGetDashboardViews)
router.post("/views/:dashboardKey", VerifyAnyAuthenticatedUser, HandleCreateDashboardView)
router.put("/views/:dashboardKey/:viewId", VerifyAnyAuthenticatedUser, HandleUpdateDashboardView)
router.post("/views/:dashboardKey/deactivate", VerifyAnyAuthenticatedUser, HandleDeactivateDashboardView)
router.post("/views/:dashboardKey/:viewId/activate", VerifyAnyAuthenticatedUser, HandleActivateDashboardView)
router.delete("/views/:dashboardKey/:viewId", VerifyAnyAuthenticatedUser, HandleDeleteDashboardView)

router.put("/template/:dashboardKey", VerifyAnyAuthenticatedUser, HandlePublishDashboardTemplate)
router.delete("/template/:dashboardKey", VerifyAnyAuthenticatedUser, HandleUnpublishDashboardTemplate)

export default router