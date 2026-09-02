import express from "express"
import {
    HandleCreateIncentive,
    HandleBulkCreateIncentives,
    HandleDeleteIncentive,
    HandleListIncentives,
    HandleCreateDailyLog
} from "../controllers/Incentive.controller.js"
import { VerifyHRorAdminToken } from "../middlewares/Auth.middleware.js"
import { authorizeOrRole } from "../middlewares/authorizePermission.js"

const router = express.Router()
const ROLES = ["HR-HR", "HR-Admin", "HR-Manager", "Admin"]

router.get("/", VerifyHRorAdminToken, authorizeOrRole("PAYROLL_VIEW", ...ROLES), HandleListIncentives)
router.post("/", VerifyHRorAdminToken, authorizeOrRole("PAYROLL_EDIT", ...ROLES), HandleCreateIncentive)
router.post("/bulk", VerifyHRorAdminToken, authorizeOrRole("PAYROLL_EDIT", ...ROLES), HandleBulkCreateIncentives)
router.post("/daily-log", VerifyHRorAdminToken, authorizeOrRole("PAYROLL_EDIT", ...ROLES), HandleCreateDailyLog)
router.delete("/:id", VerifyHRorAdminToken, authorizeOrRole("PAYROLL_EDIT", ...ROLES), HandleDeleteIncentive)

export default router
