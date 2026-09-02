import express from 'express';
import { HandleCreateWorkingHours, HandleGetWorkingHours, HandleGetAllWorkingHours, HandleGetWorkingHoursById, HandleUpdateWorkingHours, HandleMoveWorkingHoursOrganization, HandleDeleteWorkingHours, HandleGetWeeklyOffs } from '../controllers/WorkingHours.controller.js';
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js';
import { authorizeOrRole } from '../middlewares/authorizePermission.js';

const router = express.Router();

// NOTE on role strings: a permitted EMPLOYEE (e.g. an "Accounts Executive", or an employee
// whose Employee.role is literally "HR") arrives with req.Role set to their EMrole value —
// "HR", "Employee", a custom designation — which NEVER matches the fixed "HR-*" strings.
// Lines 11/14 below were previously patched by appending more literal role strings; the
// correct fix is authorizeOrRole(KEY, ...legacyRoles), which keeps every existing role
// working AND lets any RBAC role holding the key through. See routes/Employee.route.js's
// same note and docs/ORG_SCOPE.md §7 rule 5.

// Create working hours configuration
router.post('/', VerifyHRorAdminToken, authorizeOrRole("ORG_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleCreateWorkingHours);

// Get working hours by organization
router.get('/organization/:organizationID', VerifyHRorAdminToken, authorizeOrRole("ORG_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Employee", "Manager", "HR"), HandleGetWorkingHours);

// Get all working hours
router.get('/', VerifyHRorAdminToken, authorizeOrRole("ORG_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Employee", "Manager", "HR"), HandleGetAllWorkingHours);

// Get weekly offs for org hierarchy — read, used by the Attendance Scheduler page.
router.get('/weekly-offs', VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleGetWeeklyOffs);

// Get working hours by ID — read; same bridge so a permitted employee isn't 403'd.
router.get('/:id', VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleGetWorkingHoursById);

// Update working hours
router.put('/:id', VerifyHRorAdminToken, authorizeOrRole("ORG_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleUpdateWorkingHours);

// Move working hours to a different organization
router.patch('/:id/organization', VerifyHRorAdminToken, authorizeOrRole("ORG_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleMoveWorkingHoursOrganization);

// Delete working hours
router.delete('/:id', VerifyHRorAdminToken, authorizeOrRole("ORG_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleDeleteWorkingHours);

export default router;

