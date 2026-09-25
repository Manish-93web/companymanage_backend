import express from 'express';
import {
    HandleAllCompOffRequests,
    HandleUpdateCompOffStatus,
    HandleCreateCompOffRequest,
    HandleUpdateCompOffRequestDetails,
    HandleProcessCompOffExpiry,
    HandleEmployeeGetMyCompOffRequests,
    HandleEmployeeCreateCompOffRequest,
    HandleEmployeeCancelCompOffRequest,
    HandleScanAttendanceForCompOff,
    HandleConvertOvertimeToCompOff,
} from '../controllers/CompOffRequest.controller.js';
import { VerifyHRorAdminToken, RoleAuthorization } from '../middlewares/Auth.middleware.js';
// Permission bridge: a permitted EMPLOYEE has req.Role = their EMrole, which never matches
// the fixed HR-* strings. Legacy roles kept verbatim so nothing regresses.
import { authorizeOrRole } from '../middlewares/authorizePermission.js';

const router = express.Router();

// Employee self-service: get own requests
router.get('/my-requests', VerifyHRorAdminToken, RoleAuthorization("Employee", "Manager"), HandleEmployeeGetMyCompOffRequests);

// Employee self-service: submit a request
router.post('/employee-submit', VerifyHRorAdminToken, RoleAuthorization("Employee", "Manager"), HandleEmployeeCreateCompOffRequest);

// Employee self-service: cancel own pending (or auto-approved) request
router.patch('/cancel/:id', VerifyHRorAdminToken, RoleAuthorization("Employee", "Manager"), HandleEmployeeCancelCompOffRequest);

// Get all requests (HR/Admin/Manager)
router.get('/', VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_REGULARIZE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Employee", "Manager", "HR"), HandleAllCompOffRequests);

// Create request manually (HR/Admin/Manager — Manager restricted to primary subordinates)
router.post('/', VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_REGULARIZE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleCreateCompOffRequest);

// Update status (Approve/Reject)
router.put('/update-status', VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_REGULARIZE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Employee", "Manager", "HR"), HandleUpdateCompOffStatus);

// Edit a Pending request's details (HR/Admin/Manager — same scope as create)
router.put('/:id', VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_REGULARIZE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleUpdateCompOffRequestDetails);

// HR/Admin: process expiry — lapse all overdue approved comp-off entries
router.post('/process-expiry', VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_REGULARIZE", "HR-HR", "HR-Admin", "Admin"), HandleProcessCompOffExpiry);

// HR/Admin: scan attendance records and auto-create CompOffRequests for worked holidays/weekly-offs
router.post('/scan-attendance', VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_REGULARIZE", "HR-HR", "HR-Admin", "Admin"), HandleScanAttendanceForCompOff);

// HR/Admin: convert overtime hours on regular workdays into Comp-Off credits
router.post('/convert-overtime', VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_REGULARIZE", "HR-HR", "HR-Admin", "Admin"), HandleConvertOvertimeToCompOff);

export default router;
