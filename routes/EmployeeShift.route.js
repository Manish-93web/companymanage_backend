import express from 'express';
import { HandleAssignShift, HandleBulkAssignShifts, HandleRemoveAssignment, HandleGetCurrentShift, HandleGetEmployeeShiftHistory, HandleGetEmployeesOnShift } from '../controllers/EmployeeShift.controller.js';
import { VerifyHRorAdminToken, VerifyAnyAuthenticatedUser } from '../middlewares/Auth.middleware.js';
// Permission bridge: a permitted EMPLOYEE arrives with req.Role = their EMrole value
// ("Employee", a custom designation, ...), which NEVER matches the fixed "HR-*" strings.
// authorizeOrRole keeps every legacy role working AND admits any RBAC role holding the key.
import { authorizeOrRole } from "../middlewares/authorizePermission.js";
import { requireOrgFeature } from '../middlewares/requireOrgFeature.js';

const router = express.Router();

// Only new assignments are gated — reading an employee's CURRENT/past shift stays
// open so attendance/payroll keep resolving correctly even after the module is
// turned off (never strand data that already exists).
const shiftsGate = requireOrgFeature('shiftsEnabled');

// Assign shift to employee
router.post('/assign', VerifyAnyAuthenticatedUser, authorizeOrRole("SHIFT_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), shiftsGate, HandleAssignShift);

// Bulk assign shifts
router.post('/bulk-assign', VerifyAnyAuthenticatedUser, authorizeOrRole("SHIFT_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), shiftsGate, HandleBulkAssignShifts);

// Remove shift assignment
router.delete('/remove/:id', VerifyAnyAuthenticatedUser, authorizeOrRole("SHIFT_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), shiftsGate, HandleRemoveAssignment);

// Get current shift for self (New)
router.get('/current', VerifyAnyAuthenticatedUser, HandleGetCurrentShift);

// Get current shift for specific employee (Old)
router.get('/current/:employeeID', VerifyAnyAuthenticatedUser, HandleGetCurrentShift);

// Get shift history for employee - accessible by Employee, HR, and Admin
router.get('/history/:employeeID', VerifyAnyAuthenticatedUser, HandleGetEmployeeShiftHistory);

// Get all employees on a specific shift
router.get('/employees/:shiftID', VerifyAnyAuthenticatedUser, authorizeOrRole("SHIFT_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleGetEmployeesOnShift);

export default router;
