import express from 'express'
import { HandleAllGenerateRequest, HandleBulkUpdateDeviceRequests, HandleCreateGenerateRequest, HandleDeleteRequest, HandleDeleteMyRequest, HandleManagerDeleteRequest, HandleGenerateRequest, HandleRequestDeviceChange, HandleUpdateRequestByEmployee, HandleUpdateRequestByHR } from '../controllers/GenerateRequest.controller.js'

import { VerifyEmployeeToken, VerifyHRToken, VerifyEmployeeOrHRToken, VerifyHRorAdminToken, RoleAuthorization } from '../middlewares/Auth.middleware.js'
// Permission bridge: a permitted EMPLOYEE arrives with req.Role = their EMrole value
// ("Employee", a custom designation, ...), which NEVER matches the fixed "HR-*" strings.
// authorizeOrRole keeps every legacy role working AND admits any RBAC role holding the key.
import { authorizeOrRole } from "../middlewares/authorizePermission.js";

const router = express.Router()

// Public — employee not logged in, credentials verified inside the handler
router.post("/request-device-change", HandleRequestDeviceChange)

router.post("/create-request", VerifyEmployeeToken, HandleCreateGenerateRequest)

router.get("/all", VerifyHRorAdminToken, authorizeOrRole("LEAVE_APPROVE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleAllGenerateRequest)
router.get("/team-requests", VerifyEmployeeToken, RoleAuthorization("Manager"), HandleAllGenerateRequest)

router.get("/:requestID", VerifyHRorAdminToken, authorizeOrRole("LEAVE_APPROVE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleGenerateRequest)

router.patch("/update-request-content", VerifyEmployeeOrHRToken, HandleUpdateRequestByEmployee)

router.patch("/update-request-status", VerifyHRorAdminToken, authorizeOrRole("LEAVE_APPROVE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleUpdateRequestByHR)
router.patch("/manager-update-request", VerifyEmployeeToken, RoleAuthorization("Manager"), HandleUpdateRequestByHR)

router.patch("/bulk-update-status", VerifyHRorAdminToken, authorizeOrRole("LEAVE_APPROVE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleBulkUpdateDeviceRequests)
router.patch("/manager-bulk-update-status", VerifyEmployeeToken, RoleAuthorization("Manager"), HandleBulkUpdateDeviceRequests)

router.delete("/delete-request/:requestID", VerifyHRorAdminToken, authorizeOrRole("LEAVE_APPROVE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleDeleteRequest)
router.delete("/my/:requestID", VerifyEmployeeToken, HandleDeleteMyRequest)
router.delete("/manager-delete-request/:requestID", VerifyEmployeeToken, RoleAuthorization("Manager"), HandleManagerDeleteRequest)

export default router



