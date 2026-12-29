import express from 'express'
import {
    HandleCheckIn,
    HandleCheckOut,
    HandleGetSelfiePolicy,
    HandleGetAttendanceByEmployee,
    HandleGetAllAttendance,
    HandleGetDayAttendanceStatus,
    HandleGetAttendance,
    HandleGetTodayAttendance,
    HandleDeleteAttendance,
    HandleBulkCheckIn,
    HandleBulkCheckOut,
    HandleBulkRangeCheckIn,
    HandleBulkRangeCheckOut,
    HandleBulkRegularizeMissingCheckout,
    HandleGetVisitReports,
    HandleVerifyVisit,
    HandleApproveAttendance,
    HandleOverrideAttendanceStatus,
    HandleBulkOverrideAttendanceStatus
} from '../controllers/Attendance.controller.js'
import { HandlePreviewRealtimeAttendance, HandleCommitRealtimeAttendance } from '../controllers/AttendanceRealtimeImport.controller.js'
import { VerifyHRToken, VerifyEmployeeOrHRToken, VerifyHRorAdminToken, VerifyEmployeeOrHRSelfToken } from '../middlewares/Auth.middleware.js'
import { authorizeOrRole, authorize } from '../middlewares/authorizePermission.js'
import { upload } from '../middlewares/upload.middleware.js'

const router = express.Router()

// Self-service routes - Check in/out and get own attendance (must come before /:attendanceID).
// Accept an Employee token, or an HR token resolved to that HR's own Employee profile, so HR
// staff check in/out exactly like everyone else (see VerifyEmployeeOrHRSelfToken).
router.post("/check-in", VerifyEmployeeOrHRSelfToken, HandleCheckIn)
router.post("/check-out", VerifyEmployeeOrHRSelfToken, HandleCheckOut)
// Resolved selfie policy for the logged-in employee (mobile/web pre-flight)
router.get("/selfie-policy", VerifyEmployeeOrHRSelfToken, HandleGetSelfiePolicy)
router.get("/today", VerifyEmployeeOrHRSelfToken, HandleGetTodayAttendance)
router.get("/my-attendance", VerifyEmployeeOrHRSelfToken, HandleGetAttendanceByEmployee)

// HR/Admin routes - Get all attendance with filters (must come before /:attendanceID)
router.get("/all", VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleGetAllAttendance)

// Server-side paginated day classification (Present/Absent/Weekly-Off "Today" dashboards) —
// plain authorize() rather than authorizeOrRole, with the HR-legacy-fallback explicitly
// disabled so a zero-PermissionAssignment HR account isn't waved through.
router.get("/day-status", VerifyHRorAdminToken, authorize("ATTENDANCE_VIEW", { allowHRLegacyFallback: false }), HandleGetDayAttendanceStatus)

// HR/Admin routes - Get attendance by employee (must come before /:attendanceID)
router.get("/employee/:employeeID/attendance", VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleGetAttendanceByEmployee)

// HR/Admin routes - Mark attendance for any employee
router.post("/admin/check-in", VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleCheckIn)
router.post("/admin/check-out", VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleCheckOut)

// Common routes - Get specific attendance record (must come last)
router.get("/:attendanceID", VerifyEmployeeOrHRToken, HandleGetAttendance)

// HR routes - Delete attendance (Maybe Admin too?)
router.delete("/:attendanceID", VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleDeleteAttendance)

// Realtime (biometric device monthly report) import — preview a diff against current
// records, then commit only the rows the reviewer confirmed/edited (see feature build
// 2026-09-05: "Import Realtime Attendance" on the Attendance Calendar page).
router.post("/import-realtime/preview", VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), upload.single('file'), HandlePreviewRealtimeAttendance)
router.post("/import-realtime/commit", VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleCommitRealtimeAttendance)

// Approvals (Manager, HR, Admin)
router.post("/approve", VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_APPROVAL", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleApproveAttendance)

// Override Status — manually mark Absent/Present/Half Day/Leave-Adjust for any employee
router.patch("/admin/override-status", VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleOverrideAttendanceStatus)

// Bulk Override Status
router.post("/admin/bulk-override-status", VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleBulkOverrideAttendanceStatus)

// Report Routes
router.get("/reports/visits", VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleGetVisitReports)
router.post("/reports/verify-visit", VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleVerifyVisit)

// Bulk Routes
router.post("/admin/bulk-check-in", VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleBulkCheckIn)
router.post("/admin/bulk-check-out", VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleBulkCheckOut)
router.post("/admin/bulk-check-in-range", VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleBulkRangeCheckIn)
router.post("/admin/bulk-check-out-range", VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleBulkRangeCheckOut)

// Bulk-fix Missing-Punch-Out (MI) records across mixed employees/dates in one shared
// check-out time — see the controller's doc comment for why this differs from bulk-check-out.
router.post("/admin/bulk-regularize-mi", VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleBulkRegularizeMissingCheckout)

export default router
