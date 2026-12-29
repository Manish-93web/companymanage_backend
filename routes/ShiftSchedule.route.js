import express from 'express';
import { HandleCreateSchedule, HandleBulkCreateSchedules, HandleGetScheduleByDate, HandleGetEmployeeSchedule, HandleGetMonthSchedule, HandleUpdateSchedule, HandleDeleteSchedule, HandleGetShiftCoverage, HandleGenerateSchedule } from '../controllers/ShiftSchedule.controller.js';
import { VerifyHRorAdminToken, VerifyEmployeeToken, VerifyEmployeeOrHRSelfToken } from '../middlewares/Auth.middleware.js';
// authorizeOrRole keeps every legacy role working AND admits any RBAC role holding the
// key — a permitted EMPLOYEE has req.Role = their EMrole ("Employee"/custom), which never
// matches the fixed HR-* strings. See docs/ORG_SCOPE.md §7 rule 5.
import { authorize, authorizeOrRole } from '../middlewares/authorizePermission.js';
import { requireOrgFeature } from '../middlewares/requireOrgFeature.js';

const router = express.Router();
const shiftsGate = requireOrgFeature('shiftsEnabled');

// Create schedule
router.post('/', VerifyHRorAdminToken, authorizeOrRole("SHIFT_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), shiftsGate, HandleCreateSchedule);

// Bulk create schedules
router.post('/bulk', VerifyHRorAdminToken, authorizeOrRole("SHIFT_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), shiftsGate, HandleBulkCreateSchedules);

// Generate schedule from assignments
router.post('/generate', VerifyHRorAdminToken, authorizeOrRole("SHIFT_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), shiftsGate, HandleGenerateSchedule);

// Get schedules by date
router.get('/date', VerifyHRorAdminToken, authorizeOrRole("SHIFT_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager", "Employee", "HR"), HandleGetScheduleByDate);

// Get employee schedule (New - Token based)
router.get('/employee', VerifyEmployeeOrHRSelfToken, HandleGetEmployeeSchedule);

// Get employee schedule (Old - ID based).
//
// `authorize` with allowSelf is the right guard here, NOT authorizeOrRole: this one route
// serves two very different callers — an ordinary employee reading THEIR OWN schedule (no
// permission required, matched on the route param) and a permitted user reading someone
// else's (must hold SHIFT_MANAGE). allowSelf is read-only and route-params-only, which is
// exactly this shape. Without it, a permitted employee was 403'd on every colleague while a
// plain employee could only ever be served by the handler's own self-check.
router.get('/employee/:employeeID', VerifyEmployeeToken,
    authorize("SHIFT_MANAGE", { allowSelf: true, selfParams: ['employeeID'], allowHRLegacyFallback: false }),
    HandleGetEmployeeSchedule);

// Get month schedule
router.get('/month', VerifyHRorAdminToken, authorizeOrRole("SHIFT_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager", "Employee", "HR"), HandleGetMonthSchedule);

// Get shift coverage
router.get('/coverage', VerifyHRorAdminToken, authorizeOrRole("SHIFT_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager", "Employee", "HR"), HandleGetShiftCoverage);

// Update schedule
router.put('/:id', VerifyHRorAdminToken, authorizeOrRole("SHIFT_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), shiftsGate, HandleUpdateSchedule);

// Delete schedule
router.delete('/:id', VerifyHRorAdminToken, authorizeOrRole("SHIFT_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), shiftsGate, HandleDeleteSchedule);

export default router;
