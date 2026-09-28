import express from 'express';
import { HandleEstimate } from '../controllers/StatutoryCalculator.controller.js';
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js';
import { authorize } from '../middlewares/authorizePermission.js';

const router = express.Router();

// Read-only preview — reuses the STATUTORY_CONFIG permission since it's the same
// PF/ESI/TDS/Gratuity domain and never writes anything.
router.post('/estimate',
    VerifyHRorAdminToken,
    authorize('STATUTORY_CONFIG', { allowHRLegacyFallback: false }),
    HandleEstimate
);

export default router;
