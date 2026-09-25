import express from "express"
import {
    HandleBulkOnboardSalaries,
    HandleDownloadOnboardTemplate
} from "../controllers/SalaryBulkOnboard.controller.js"
import { VerifyHRorAdminToken } from "../middlewares/Auth.middleware.js"
import { authorizeOrRole } from "../middlewares/authorizePermission.js"

const router = express.Router()

router.get("/template", VerifyHRorAdminToken, authorizeOrRole("PAYROLL_EDIT", "HR-Admin", "HR-Manager", "Admin"), HandleDownloadOnboardTemplate)
router.post("/", VerifyHRorAdminToken, authorizeOrRole("PAYROLL_EDIT", "HR-Admin", "HR-Manager", "Admin"), HandleBulkOnboardSalaries)

export default router
