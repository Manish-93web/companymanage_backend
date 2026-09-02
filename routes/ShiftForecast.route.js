import express from 'express';
import { HandleGetShiftForecast } from '../controllers/ShiftForecast.controller.js';
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js';
import { authorizeOrRole } from '../middlewares/authorizePermission.js';

const router = express.Router();

// Read-only report — gated the same way HRShiftReports is (REPORTS_VIEW), plus
// SHIFT_MANAGE so anyone who can manage shifts can also see the cost picture.
router.get('/', VerifyHRorAdminToken, authorizeOrRole("REPORTS_VIEW", "SHIFT_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleGetShiftForecast);

export default router;
