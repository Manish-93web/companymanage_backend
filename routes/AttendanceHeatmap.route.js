import express from 'express';
import { GetAttendanceHeatmap } from '../controllers/AttendanceHeatmap.controller.js';
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js';

const router = express.Router();

// HR and Admin access — orgID query param scopes the result
router.get('/', VerifyHRorAdminToken, GetAttendanceHeatmap);

export default router;
