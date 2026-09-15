import express from "express"
import {
    HandleProvisionDedicatedTenant,
    HandleListTenantRegistry,
    HandleUpdateTenantStatus,
    HandleMigrateOrgToDedicated,
    HandleResolveTenant,
    HandleResolveTenantByIdentifier,
    HandleReconcileDirectory,
    HandleDeprovisionTenant,
    HandleResetTenantOwnerPassword,
    HandleGetTenantOwner,
    HandleUpdateTenantOwner,
} from "../controllers/Tenant.controller.js"
import { VerifyAdminToken } from "../middlewares/Auth.middleware.js"

const router = express.Router()

// ── PUBLIC ──────────────────────────────────────────────────────────────────
// Frontend calls this once at boot to learn its tenant marker (host/companyCode →
// tenantCode). Unknown → shared default. Never exposes instance addresses.
router.post("/resolve", HandleResolveTenant)

// Home-realm discovery for single-domain login: identifier (email/mobile) → tenant.
// Called by the login form BEFORE submitting credentials. Falls back to shared.
router.post("/resolve-by-identifier", HandleResolveTenantByIdentifier)

// ── ADMIN (Digital BrandAI super-admin only) ────────────────────────────────────────────
router.use(VerifyAdminToken)
router.post("/directory/reconcile", HandleReconcileDirectory)
router.post("/provision", HandleProvisionDedicatedTenant)
router.get("/registry", HandleListTenantRegistry)
router.patch("/:tenantCode/status", HandleUpdateTenantStatus)
router.get("/:tenantCode/owner", HandleGetTenantOwner)
router.patch("/:tenantCode/owner", HandleUpdateTenantOwner)
router.post("/:tenantCode/reset-owner-password", HandleResetTenantOwnerPassword)
router.delete("/:tenantCode", HandleDeprovisionTenant)
router.post("/migrate", HandleMigrateOrgToDedicated)

export default router
