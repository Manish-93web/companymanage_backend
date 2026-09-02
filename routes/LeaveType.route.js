import express from "express"
import { HandleCreateLeaveType, HandleAllLeaveTypes, HandleLeaveType, HandleUpdateLeaveType, HandleDeleteLeaveType, HandleActiveLeaveTypes } from "../controllers/LeaveType.controller.js"
import { VerifyHRToken, VerifyEmployeeToken, VerifyHRorAdminToken } from "../middlewares/Auth.middleware.js"
import { authorizeOrRole } from "../middlewares/authorizePermission.js"

const router = express.Router()

router.post("/create-leavetype", VerifyHRorAdminToken, authorizeOrRole("LEAVE_CONFIG", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleCreateLeaveType)

// Read by the Leave Types, Leave Plans AND Leave Adjustments pages — admit any of those perms.
router.get("/all", VerifyHRorAdminToken, authorizeOrRole(["LEAVE_CONFIG", "LEAVE_PLAN_MANAGE", "LEAVE_ADJUST", "LEAVE_VIEW"], "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleAllLeaveTypes)

// Employee accessible route - get only active leave types
router.get("/active", VerifyEmployeeToken, HandleActiveLeaveTypes)

router.get("/:leaveTypeID", VerifyHRorAdminToken, authorizeOrRole("LEAVE_CONFIG", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleLeaveType)

router.patch("/update-leavetype", VerifyHRorAdminToken, authorizeOrRole("LEAVE_CONFIG", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleUpdateLeaveType)

router.delete("/delete-leavetype", VerifyHRorAdminToken, authorizeOrRole("LEAVE_CONFIG", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleDeleteLeaveType)

export default router
