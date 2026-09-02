import express from 'express';
import {
    HandleCreateHoliday,
    HandleGetAllHolidays,
    HandleGetHoliday,
    HandleUpdateHoliday,
    HandleDeleteHoliday
} from '../controllers/Holiday.controller.js';
import { VerifyHRorAdminToken, VerifyEmployeeToken } from '../middlewares/Auth.middleware.js';
// authorizeOrRole keeps every legacy role working AND admits any RBAC role holding the
// key — a permitted EMPLOYEE has req.Role = their EMrole ("Employee"/custom), which never
// matches the fixed HR-* strings. See docs/ORG_SCOPE.md §7 rule 5.
import { authorizeOrRole } from '../middlewares/authorizePermission.js';


const router = express.Router();

// Admin and HR can manage holidays
router.post('/create', VerifyHRorAdminToken, authorizeOrRole("HOLIDAY_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleCreateHoliday);
router.get('/all', VerifyHRorAdminToken, authorizeOrRole("HOLIDAY_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Employee", "Manager", "HR"), HandleGetAllHolidays);
router.get('/:holidayID', VerifyHRorAdminToken, authorizeOrRole("HOLIDAY_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager", "HR"), HandleGetHoliday);
router.put('/:holidayID', VerifyHRorAdminToken, authorizeOrRole("HOLIDAY_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleUpdateHoliday);
router.delete('/:holidayID', VerifyHRorAdminToken, authorizeOrRole("HOLIDAY_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleDeleteHoliday);

export default router;
