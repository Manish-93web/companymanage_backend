import express from 'express';
import {
    HandleGetPayslipConfig,
    HandleUpdatePayslipConfig,
} from '../controllers/PayslipConfig.controller.js';
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js';
import { authorize } from '../middlewares/authorizePermission.js';

const router = express.Router();

// Gating is registry-driven: whoever holds the PAYSLIP_CONFIG permission key
// (Owner super-role, or any role an Admin grants it to) can manage payslip/tax-slip
// presentation. Admin bypasses via the legacy fallback in authorize(). The controller
// additionally enforces org-hierarchy scope (guardOrgScope).

// Get payslip config for an org (own org by default; a child org within scope if passed)
router.get('/',
    VerifyHRorAdminToken,
    authorize('PAYSLIP_CONFIG', { allowHRLegacyFallback: false }),
    HandleGetPayslipConfig
);

// Update payslip config (dot-notation, whitelisted fields)
router.put('/',
    VerifyHRorAdminToken,
    authorize('PAYSLIP_CONFIG', { allowHRLegacyFallback: false }),
    HandleUpdatePayslipConfig
);

export default router;
