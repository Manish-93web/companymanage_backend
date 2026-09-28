import express from 'express';
import {
    HandleGetStatutoryConfig,
    HandleUpdateStatutoryConfig,
    HandleGetDefaultPTSlabs,
    HandleGetDefaultLWF,
} from '../controllers/StatutoryConfig.controller.js';
import {
    VerifyHRorAdminToken,
} from '../middlewares/Auth.middleware.js';
import { authorize } from '../middlewares/authorizePermission.js';

const router = express.Router();

// Gating is registry-driven: whoever holds the STATUTORY_CONFIG permission key
// (Owner super-role, Payroll Admin, or any custom role an Admin grants it to) can
// manage PF/ESI/PT/LWF/TDS. Admin bypasses via the legacy fallback in authorize().
// The controller additionally enforces org-hierarchy scope (guardOrgScope) so a
// scoped principal can only touch their own org subtree.

// Get statutory config for an org (own org by default; a child org within scope if passed)
router.get('/',
    VerifyHRorAdminToken,
    authorize('STATUTORY_CONFIG', { allowHRLegacyFallback: false }),
    HandleGetStatutoryConfig
);

// Upsert statutory config
router.put('/',
    VerifyHRorAdminToken,
    authorize('STATUTORY_CONFIG', { allowHRLegacyFallback: false }),
    HandleUpdateStatutoryConfig
);

// Get built-in PT slabs for a state
router.get('/pt-slabs/:state',
    VerifyHRorAdminToken,
    authorize('STATUTORY_CONFIG', { allowHRLegacyFallback: false }),
    HandleGetDefaultPTSlabs
);

// Get built-in LWF amounts/frequency for a state
router.get('/lwf/:state',
    VerifyHRorAdminToken,
    authorize('STATUTORY_CONFIG', { allowHRLegacyFallback: false }),
    HandleGetDefaultLWF
);

export default router;
