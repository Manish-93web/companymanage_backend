import express from 'express';
import { HandleGetBankExportConfig, HandleUpdateBankExportConfig } from '../controllers/BankExportConfig.controller.js';
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js';
import { authorize } from '../middlewares/authorizePermission.js';

const router = express.Router();

// Reuses PAYROLL_EXPORT — this config lives on the Bank File Export page and is only
// ever touched by whoever already has export access, so a dedicated permission key
// would just be an extra registry entry with no distinct audience.
router.get('/', VerifyHRorAdminToken, authorize('PAYROLL_EXPORT', { allowHRLegacyFallback: false }), HandleGetBankExportConfig);
router.put('/', VerifyHRorAdminToken, authorize('PAYROLL_EXPORT', { allowHRLegacyFallback: false }), HandleUpdateBankExportConfig);

export default router;
