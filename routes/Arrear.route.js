import express from 'express';
import {
    HandleGetArrears,
    HandleGetPendingArrearCount,
    HandleCreateManualArrear,
    HandleBulkCreateArrears,
    HandleDismissArrear
} from '../controllers/Arrear.controller.js';
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js';
import { authorize } from '../middlewares/authorizePermission.js';

const router = express.Router();

// RBAC-gated on ARREAR_MANAGE (was HR-tier RoleAuthorization) so a permitted Employee
// (e.g. Accounts Executive) can manage arrears; Admin/HR keep access via authorize() fallback.
// List arrears with filters (month, year, status, employee)
router.get("/", VerifyHRorAdminToken, authorize("ARREAR_MANAGE", { allowHRLegacyFallback: false }), HandleGetArrears);

// Lightweight pending count for badge
router.get("/pending-count", VerifyHRorAdminToken, authorize("ARREAR_MANAGE", { allowHRLegacyFallback: false }), HandleGetPendingArrearCount);

// Create manual arrear
router.post("/manual", VerifyHRorAdminToken, authorize("ARREAR_MANAGE", { allowHRLegacyFallback: false }), HandleCreateManualArrear);

// Bulk-create manual arrears for many employees
router.post("/bulk", VerifyHRorAdminToken, authorize("ARREAR_MANAGE", { allowHRLegacyFallback: false }), HandleBulkCreateArrears);

// Dismiss an arrear (soft-delete)
router.delete("/:id", VerifyHRorAdminToken, authorize("ARREAR_MANAGE", { allowHRLegacyFallback: false }), HandleDismissArrear);

export default router;
