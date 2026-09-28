import express from 'express';
import { HandleGenerateBankFile, HandlePreviewBankFile } from '../controllers/BankFileExport.controller.js';
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js';
import { authorize } from '../middlewares/authorizePermission.js';

const router = express.Router();

// RBAC-gated on PAYROLL_EXPORT (was HR-tier RoleAuthorization) so a permitted Employee can
// export bank files; Admin/HR keep access via authorize() legacy fallback.
router.post("/preview", VerifyHRorAdminToken, authorize("PAYROLL_EXPORT", { allowHRLegacyFallback: false }), HandlePreviewBankFile);
router.post("/generate", VerifyHRorAdminToken, authorize("PAYROLL_EXPORT", { allowHRLegacyFallback: false }), HandleGenerateBankFile);

export default router;
