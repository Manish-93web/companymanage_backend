import express from 'express'
import { HandleAllLeaves, HandleCreateLeave, HandleDeleteLeave, HandleLeave, HandleUpdateLeaveByEmployee, HandleUpdateLeavebyHR, HandleEditApprovedLeave, HandleChangeLeaveType, HandleGetEmployeeLeaves, HandleGetEmployeeLeaveBalance, HandleCheckHalfDayLeave, HandleYearEndCarryForward, HandleCarryForwardPreview, HandleBulkUpdateLeaves, HandlePreviewLeaveApplication } from '../controllers/Leave.controller.js'
import { HandleCreateEncashment, HandleGetEncashments, HandleGetEmployeeEncashments, HandleGetEncashmentEligibility } from '../controllers/LeaveEncashment.controller.js'
import { VerifyEmployeeToken, VerifyHRorAdminToken, VerifyAnyAuthenticatedUser, RoleAuthorization } from '../middlewares/Auth.middleware.js'
import { authorize, authorizeOrRole } from '../middlewares/authorizePermission.js'


const router = express.Router()

router.post("/create-leave", VerifyAnyAuthenticatedUser, HandleCreateLeave)

// Employee route - must come before /:leaveID
router.get("/my-leaves", VerifyEmployeeToken, HandleGetEmployeeLeaves)

router.get("/all", VerifyHRorAdminToken, authorizeOrRole("LEAVE_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleAllLeaves)
router.get("/team-leaves", VerifyEmployeeToken, RoleAuthorization("Manager"), HandleAllLeaves)

// Employee & HR: get leave types with remaining balance
router.get(["/employee-balance", "/employee-balance/:employeeId"], VerifyAnyAuthenticatedUser, HandleGetEmployeeLeaveBalance)
router.get("/check-half-day", VerifyHRorAdminToken, HandleCheckHalfDayLeave)
// Dry-run preview of the balance/auto-LOP decision — before create-leave is actually called
router.get("/preview", VerifyAnyAuthenticatedUser, HandlePreviewLeaveApplication)

// HR/Admin: year-end carry-forward — must be before /:leaveID to avoid wildcard match
router.get("/carry-forward-preview", VerifyHRorAdminToken, authorizeOrRole("LEAVE_BALANCE_EDIT", "HR-HR", "HR-Admin", "Admin"), HandleCarryForwardPreview)
router.post("/carry-forward", VerifyHRorAdminToken, authorizeOrRole("LEAVE_BALANCE_EDIT", "HR-HR", "HR-Admin", "Admin"), HandleYearEndCarryForward)

// Leave encashment — all before /:leaveID wildcard
router.post("/encashment", VerifyHRorAdminToken, authorizeOrRole("LEAVE_BALANCE_EDIT", "HR-HR", "HR-Admin", "Admin"), HandleCreateEncashment)
router.get("/encashment/my", VerifyEmployeeToken, HandleGetEmployeeEncashments)
router.get("/encashment/eligible/:employeeId", VerifyHRorAdminToken, authorizeOrRole("LEAVE_VIEW", "HR-HR", "HR-Admin", "Admin"), HandleGetEncashmentEligibility)
router.get("/encashment", VerifyHRorAdminToken, authorizeOrRole("LEAVE_VIEW", "HR-HR", "HR-Admin", "Admin"), HandleGetEncashments)

router.get("/:leaveID", VerifyHRorAdminToken, authorizeOrRole("LEAVE_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleLeave)

router.patch("/employee-update-leave", VerifyEmployeeToken, HandleUpdateLeaveByEmployee)

router.patch("/HR-update-leave", VerifyHRorAdminToken, authorizeOrRole("LEAVE_APPROVE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleUpdateLeavebyHR)
router.patch("/manager-update-leave", VerifyEmployeeToken, RoleAuthorization("Manager"), HandleUpdateLeavebyHR)
// Unified successor to the two routes above (Docs/API_ARCHITECTURE.md §1/§12): one URL,
// the token's req.Role decides HR vs Manager vs Admin instead of the path. The handler
// already branches on req.Role internally (see HandleUpdateLeavebyHR), so no change was
// needed there. The two legacy routes stay mounted — never delete a live endpoint a
// mobile build may still call directly (§10) — but new callers should use this one.
//
// Plain authorize() rather than authorizeOrRole(): §6 says authorizeOrRole is the bridge
// for a route whose RoleAuthorization list includes "Manager", specifically because
// authorize()'s HR/Admin legacy fallback (no PermissionAssignment → waved through) does
// NOT extend to Manager — a Manager with no PermissionAssignment gets a bare 403. Checked
// live: 13/27 managers had no assignment at all, so they were backfilled with a direct
// LEAVE_APPROVE customPermission (2026-08-21, see project_leave_approval_endpoint_unification
// memory) before switching this guard — otherwise this swap would have 403'd them.
// allowHRLegacyFallback:false added below — that fallback branch is gated strictly on
// req.HRid (confirmed in authorizePermission.js), so it has zero effect on Manager callers
// either way; it only ever waved through a zero-PermissionAssignment HR/Admin account, the
// same self-escalation-class gap fixed elsewhere in this codebase.
router.patch("/update-leave", VerifyHRorAdminToken, authorize("LEAVE_APPROVE", { allowHRLegacyFallback: false }), HandleUpdateLeavebyHR)
// "/edit-approved-leave" is already role-neutrally named (unlike the update-leave pair
// above), so unifying it just means widening its guard to accept Manager too — same
// handler, already branches on req.Role === "Manager" internally. The "/manager-*" twin
// stays mounted for any existing caller (mobile) hitting it directly (Docs/API_ARCHITECTURE.md §10).
router.patch("/edit-approved-leave", VerifyHRorAdminToken, authorize("LEAVE_APPROVE", { allowHRLegacyFallback: false }), HandleEditApprovedLeave)
router.patch("/manager-edit-approved-leave", VerifyEmployeeToken, RoleAuthorization("Manager"), HandleEditApprovedLeave)
// Employee self-service "returned early" case: shorten the end date of your OWN approved,
// multi-day leave. No LEAVE_APPROVE gate — HandleEditApprovedLeave locks this caller down to
// only that one operation (see isEmployeeSelfEdit inside the handler).
router.patch("/employee-edit-approved-leave", VerifyEmployeeToken, HandleEditApprovedLeave)

// Same as above — "/change-leave-type" widened to also accept Manager.
router.patch("/change-leave-type", VerifyHRorAdminToken, authorize("LEAVE_APPROVE", { allowHRLegacyFallback: false }), HandleChangeLeaveType)
router.patch("/manager-change-leave-type", VerifyEmployeeToken, RoleAuthorization("Manager"), HandleChangeLeaveType)

router.delete("/delete-leave/:leaveID", VerifyAnyAuthenticatedUser, HandleDeleteLeave)

// HR/Admin/Manager: bulk approve or reject multiple leaves.
// "/bulk-update" widened to also accept Manager (same unification as above); "/manager-bulk-update" stays mounted for mobile.
router.patch("/bulk-update", VerifyHRorAdminToken, authorize("LEAVE_APPROVE", { allowHRLegacyFallback: false }), HandleBulkUpdateLeaves)
router.patch("/manager-bulk-update", VerifyEmployeeToken, RoleAuthorization("Manager"), HandleBulkUpdateLeaves)

export default router
