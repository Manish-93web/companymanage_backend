import express from 'express';
import { HandleGetRosterStatus, HandleUpdateRosterStatus } from '../controllers/ShiftRosterPublication.controller.js';
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js';
import { authorizeOrRole } from '../middlewares/authorizePermission.js';
import { requireOrgFeature } from '../middlewares/requireOrgFeature.js';

const router = express.Router();
const shiftsGate = requireOrgFeature('shiftsEnabled');

// One action endpoint for every state transition (publish/lock/unlock/unpublish) —
// see Docs/SHIFT_HOW_IT_WORKS.md §10. No separate route per action.
router.get('/status', VerifyHRorAdminToken, authorizeOrRole("SHIFT_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleGetRosterStatus);
router.post('/status', VerifyHRorAdminToken, authorizeOrRole("SHIFT_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), shiftsGate, HandleUpdateRosterStatus);

export default router;
