import express from 'express';
import {
    HandlePreviewShiftGroupSwap,
    HandleCreateShiftGroupSwap,
    HandleGetShiftGroupSwaps,
} from '../controllers/ShiftSwapGroup.controller.js';
import { VerifyAnyAuthenticatedUser, RoleAuthorization } from '../middlewares/Auth.middleware.js';
// Permission bridge: a permitted EMPLOYEE arrives with req.Role = their EMrole value,
// which NEVER matches the fixed "HR-*" strings. Legacy roles kept verbatim.
import { authorizeOrRole } from "../middlewares/authorizePermission.js";
import { requireOrgFeature } from '../middlewares/requireOrgFeature.js';

const router = express.Router();

// Preview employees that would be swapped (before submitting)
router.get('/preview', VerifyAnyAuthenticatedUser, authorizeOrRole("SHIFT_MANAGE", 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin', 'Manager'), HandlePreviewShiftGroupSwap);

// Create and immediately apply a shift group swap
router.post('/', VerifyAnyAuthenticatedUser, authorizeOrRole("SHIFT_MANAGE", 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin', 'Manager'), requireOrgFeature('shiftsEnabled'), HandleCreateShiftGroupSwap);

// Get all shift group swap history
router.get('/', VerifyAnyAuthenticatedUser, authorizeOrRole("SHIFT_MANAGE", 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin', 'Manager'), HandleGetShiftGroupSwaps);

export default router;
