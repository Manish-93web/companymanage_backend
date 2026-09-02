import express from 'express';
import { VerifyAdminToken, VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js';
import { authorize } from '../middlewares/authorizePermission.js';
import {
    HandleListTaxConfigs,
    HandleGetTaxConfig,
    HandleSaveTaxConfig,
    HandleDeleteTaxConfig,
} from '../controllers/TaxConfig.controller.js';

const router = express.Router();

// ── READ: Admin + any principal granted TAX_CONFIG_VIEW (Owner/HR) ──────────────
// Income-tax slabs/surcharge/cess are legally uniform across the whole group, so
// this config is global (one doc per FY). Owner/HR get read-only visibility; only
// Admin can edit (below), since a group cannot legally apply different slabs per company.
router.get('/',    VerifyHRorAdminToken, authorize('TAX_CONFIG_VIEW'), HandleListTaxConfigs);
router.get('/:fy', VerifyHRorAdminToken, authorize('TAX_CONFIG_VIEW'), HandleGetTaxConfig);

// ── WRITE: Admin only (Finance-Bill rates are uniform; not per-org editable) ────
router.put('/:fy',    VerifyAdminToken, HandleSaveTaxConfig);
router.delete('/:fy', VerifyAdminToken, HandleDeleteTaxConfig);

export default router;
