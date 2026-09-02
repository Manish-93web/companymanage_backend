import express from 'express';
import {
    HandleCreateWFHODRequest,
    HandleCreateWFHODRangeRequest,
    HandleGetMyWFHODRequests,
    HandleGetAllWFHODRequests,
    HandleUpdateWFHODStatus,
    HandleBulkUpdateWFHODStatus,
    HandleDeleteWFHODRequest,
    HandleDeleteMyWFHODRequest,
    HandleAdminCreateWFHOD,
    HandleAdminCreateWFHODRange
} from '../controllers/WFHODRequest.controller.js';
import { VerifyEmployeeToken, VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js';
// Permission bridge: a permitted EMPLOYEE has req.Role = their EMrole, which never matches
// the fixed HR-* strings. Legacy roles kept verbatim so nothing regresses.
import { authorizeOrRole } from '../middlewares/authorizePermission.js';

const router = express.Router();

// ── Employee routes ──────────────────────────────────────────────────────────

// Employee submits a WFH or OD request (single day — mobile safe, unchanged)
router.post('/', VerifyEmployeeToken, HandleCreateWFHODRequest);

// Employee submits a WFH or OD request for a date range (web only)
router.post('/range', VerifyEmployeeToken, HandleCreateWFHODRangeRequest);

// Employee views their own requests (with optional filters: status, requestType, startDate, endDate)
router.get('/my-requests', VerifyEmployeeToken, HandleGetMyWFHODRequests);

// Employee cancels their own pending request
router.delete('/my/:id', VerifyEmployeeToken, HandleDeleteMyWFHODRequest);

// ── HR / Admin routes ─────────────────────────────────────────────────────────

// Admin / HR creates a WFH or OD entry for any employee (single day, auto-approved — mobile safe, unchanged)
router.post('/admin-create', VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_REGULARIZE", "Admin", "HR-Admin"), HandleAdminCreateWFHOD);

// Admin / HR marks WFH or OD for an employee across a date range (web only, auto-approved)
router.post('/admin-create-range', VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_REGULARIZE", "Admin", "HR-Admin"), HandleAdminCreateWFHODRange);

// Get all requests across the org hierarchy (with optional filters)
router.get('/all', VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_REGULARIZE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleGetAllWFHODRequests);

// Approve or Reject a request (single)
router.patch('/update-status', VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_REGULARIZE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleUpdateWFHODStatus);

// Bulk approve or reject requests
router.patch('/bulk-update-status', VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_REGULARIZE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleBulkUpdateWFHODStatus);

// Delete a request (also clears linked attendance override)
router.delete('/:id', VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_REGULARIZE", "HR-HR", "HR-Admin", "Admin"), HandleDeleteWFHODRequest);

export default router;
