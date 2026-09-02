import express from 'express';
import { HandleSetMyPreference, HandleGetMyPreference, HandleGetAllPreferences } from '../controllers/ShiftPreference.controller.js';
import { VerifyAnyAuthenticatedUser } from '../middlewares/Auth.middleware.js';
import { authorizeOrRole } from '../middlewares/authorizePermission.js';
import { requireOrgFeature } from '../middlewares/requireOrgFeature.js';

const router = express.Router();
const shiftsGate = requireOrgFeature('shiftsEnabled');

// Self-service — one upsert endpoint, no separate create/update pair (one preference
// document per employee). Reads stay open even if the module is later disabled, same
// convention as the rest of the Shift module.
router.put('/', VerifyAnyAuthenticatedUser, shiftsGate, HandleSetMyPreference);
router.get('/me', VerifyAnyAuthenticatedUser, HandleGetMyPreference);

// HR/Admin/Manager — view preferences in scope (management aid, never auto-assigns).
router.get('/', VerifyAnyAuthenticatedUser, authorizeOrRole("SHIFT_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleGetAllPreferences);

export default router;
