import express from 'express';
import { GetAttendanceHeatmap } from '../controllers/AttendanceHeatmap.controller.js';
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js';
import { authorizeOrRole } from '../middlewares/authorizePermission.js';

const router = express.Router();

// HR and Admin access — orgID query param scopes the result. Previously had no
// authorize()/authorizeOrRole() at all — any HR/Manager/Admin token could reach this
// regardless of granted permissions. Same ATTENDANCE_VIEW gate + role list already used by
// the sibling Attendance.route.js endpoints (GET /all, GET /employee/:id/attendance).
router.get('/', VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), GetAttendanceHeatmap);

export default router;
