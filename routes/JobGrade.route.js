import express from "express"
import {
    HandleCreateJobGrade,
    HandleAllJobGrades,
    HandleGetJobGrade,
    HandleUpdateJobGrade,
    HandleDeleteJobGrade
} from "../controllers/JobGrade.controller.js"
import { VerifyHRorAdminToken, VerifyAnyAuthenticatedUser } from "../middlewares/Auth.middleware.js"
import { authorizeOrRole } from "../middlewares/authorizePermission.js"

const router = express.Router()

// Write gates mirror the UI's PermissionGate keys (ORG_CREATE/ORG_EDIT/ORG_DELETE).
router.post("/create", VerifyHRorAdminToken, authorizeOrRole("ORG_CREATE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleCreateJobGrade)
router.get("/all", VerifyAnyAuthenticatedUser, authorizeOrRole("EMPLOYEE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager", "Employee", "HR"), HandleAllJobGrades)
router.get("/:jobGradeID", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager", "Employee", "HR"), HandleGetJobGrade)
router.patch("/update", VerifyHRorAdminToken, authorizeOrRole("ORG_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleUpdateJobGrade)
router.delete("/delete", VerifyHRorAdminToken, authorizeOrRole("ORG_DELETE", "HR-HR", "HR-Manager", "HR-Admin", "Admin"), HandleDeleteJobGrade)

export default router
