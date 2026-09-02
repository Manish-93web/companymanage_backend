import express from 'express';
import { HandleCreateShift, HandleGetAllShifts, HandleGetActiveShifts, HandleGetShiftById, HandleUpdateShift, HandleDeleteShift, HandleGetShiftStatistics } from '../controllers/Shift.controller.js';
import { VerifyHRorAdminToken, VerifyEmployeeToken } from '../middlewares/Auth.middleware.js';
// authorizeOrRole keeps every legacy role working AND admits any RBAC role holding the
// key — a permitted EMPLOYEE has req.Role = their EMrole ("Employee"/custom), which never
// matches the fixed HR-* strings. See docs/ORG_SCOPE.md §7 rule 5.
import { authorizeOrRole } from '../middlewares/authorizePermission.js';
import { requireOrgFeature } from '../middlewares/requireOrgFeature.js';

const router = express.Router();

// Only the write endpoints are gated on shiftsEnabled — GETs stay open so
// already-assigned shift data keeps reading correctly for attendance/payroll
// even after an org turns the module off (never break an in-flight record).
const shiftsGate = requireOrgFeature('shiftsEnabled');

// Create shift
router.post('/', VerifyHRorAdminToken, authorizeOrRole("SHIFT_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), shiftsGate, HandleCreateShift);

// Get all shifts
router.get('/', VerifyHRorAdminToken, authorizeOrRole("SHIFT_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager", "Employee", "HR"), HandleGetAllShifts);

// Get active shifts
router.get('/active', VerifyHRorAdminToken, HandleGetActiveShifts);

// Get shift statistics
router.get('/statistics/:id', VerifyHRorAdminToken, authorizeOrRole("SHIFT_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleGetShiftStatistics);

// Get shift by ID
router.get('/:id', VerifyHRorAdminToken, authorizeOrRole("SHIFT_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager", "Employee", "HR"), HandleGetShiftById);

// Update shift
router.put('/:id', VerifyHRorAdminToken, authorizeOrRole("SHIFT_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), shiftsGate, HandleUpdateShift);

// Delete shift
router.delete('/:id', VerifyHRorAdminToken, authorizeOrRole("SHIFT_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), shiftsGate, HandleDeleteShift);

export default router;
