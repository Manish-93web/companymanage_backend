import express from "express"
import multer from "multer"
import {
    HandleBulkOnboardSalaries,
    HandleDownloadOnboardTemplate
} from "../controllers/SalaryBulkOnboard.controller.js"
import { VerifyHRorAdminToken } from "../middlewares/Auth.middleware.js"
import { authorizeOrRole } from "../middlewares/authorizePermission.js"

const router = express.Router()
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } })

router.get("/template", VerifyHRorAdminToken, authorizeOrRole("PAYROLL_EDIT", "HR-Admin", "HR-Manager", "Admin"), HandleDownloadOnboardTemplate)
router.post("/", VerifyHRorAdminToken, authorizeOrRole("PAYROLL_EDIT", "HR-Admin", "HR-Manager", "Admin"), upload.single("file"), HandleBulkOnboardSalaries)

export default router
