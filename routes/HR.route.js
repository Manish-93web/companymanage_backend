import express from 'express'
import { HandleAllHR, HandleDeleteHR, HandleHR, HandleUpdateHR, HandleFixEmployeeCodes } from '../controllers/HR.controller.js'
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js'
import { authorizeOrRole } from '../middlewares/authorizePermission.js'

const router = express.Router()


// HR staff list — used as a supporting lookup by several shared pages (Salaries, Notices…).
// Keep HR/Admin by role; add EMPLOYEE_VIEW holders so those pages don't 403 for an elevated employee.
router.get("/all", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleAllHR)

router.get("/:HRID", VerifyHRorAdminToken, authorizeOrRole("ORG_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleHR)

router.patch("/update-HR", VerifyHRorAdminToken, authorizeOrRole("ORG_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleUpdateHR)

router.delete("/delete-HR/:HRID", VerifyHRorAdminToken, authorizeOrRole("ORG_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleDeleteHR)

router.post("/fix-employee-codes", VerifyHRorAdminToken, authorizeOrRole("ORG_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleFixEmployeeCodes) 


export default router