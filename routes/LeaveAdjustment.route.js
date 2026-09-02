import express from "express"
import {
    HandleCreateAdjustment,
    HandleListAdjustments,
    HandleUpdateAdjustment,
    HandleBulkUpdateAdjustments,
    HandleReverseAdjustment,
    HandleBulkImportAdjustments,
    HandleRollbackImport,
    HandleBulkMarkUsed,
    HandleRollbackMarkUsed,
    HandleListHistoricalUsage,
    HandleUpdateHistoricalUsage,
    HandleBulkUpdateHistoricalUsage,
    HandleDeleteHistoricalUsage,
    HandleBulkDeleteHistoricalUsage,
    HandleRepairHistoricalLinks,
    HandleRepairBatchLeaveTypes,
} from "../controllers/LeaveAdjustment.controller.js"
import { VerifyHRorAdminToken } from "../middlewares/Auth.middleware.js"
import { authorizeOrRole } from "../middlewares/authorizePermission.js"

const router = express.Router()

router.post("/create", VerifyHRorAdminToken, authorizeOrRole("LEAVE_ADJUST", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleCreateAdjustment)
router.get("/list", VerifyHRorAdminToken, authorizeOrRole("LEAVE_ADJUST", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleListAdjustments)
router.patch("/update/:id", VerifyHRorAdminToken, authorizeOrRole("LEAVE_ADJUST_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleUpdateAdjustment)
router.patch("/bulk-update", VerifyHRorAdminToken, authorizeOrRole("LEAVE_ADJUST_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleBulkUpdateAdjustments)
router.patch("/reverse/:id", VerifyHRorAdminToken, authorizeOrRole("LEAVE_ADJUST_REVERSE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleReverseAdjustment)

// Bulk import (F4)
router.post("/bulk-import", VerifyHRorAdminToken, authorizeOrRole("LEAVE_BALANCE_IMPORT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleBulkImportAdjustments)
router.delete("/bulk-import/:importBatchID", VerifyHRorAdminToken, authorizeOrRole("LEAVE_BALANCE_IMPORT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleRollbackImport)

// Bulk Mark Used (historical usage) — creates back-dated approved Leave rows
router.post("/bulk-mark-used", VerifyHRorAdminToken, authorizeOrRole("LEAVE_BALANCE_IMPORT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleBulkMarkUsed)
router.delete("/bulk-mark-used/:importBatchID", VerifyHRorAdminToken, authorizeOrRole("LEAVE_BALANCE_IMPORT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleRollbackMarkUsed)

// Historical usage CRUD (manage individual back-dated Leave rows)
router.get("/historical-usage/list", VerifyHRorAdminToken, authorizeOrRole("LEAVE_ADJUST", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleListHistoricalUsage)
router.patch("/historical-usage/update/:id", VerifyHRorAdminToken, authorizeOrRole("LEAVE_ADJUST_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleUpdateHistoricalUsage)
router.patch("/historical-usage/bulk-update", VerifyHRorAdminToken, authorizeOrRole("LEAVE_ADJUST_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleBulkUpdateHistoricalUsage)
router.delete("/historical-usage/delete/:id", VerifyHRorAdminToken, authorizeOrRole("LEAVE_ADJUST_REVERSE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleDeleteHistoricalUsage)
router.post("/historical-usage/bulk-delete", VerifyHRorAdminToken, authorizeOrRole("LEAVE_ADJUST_REVERSE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleBulkDeleteHistoricalUsage)
router.post("/historical-usage/repair-links", VerifyHRorAdminToken, authorizeOrRole("LEAVE_ADJUST_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleRepairHistoricalLinks)
router.post("/historical-usage/repair-leave-types", VerifyHRorAdminToken, authorizeOrRole("LEAVE_ADJUST_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleRepairBatchLeaveTypes)

export default router
