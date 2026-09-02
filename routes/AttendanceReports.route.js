import express from 'express'
import { HandleGetMonthlyAttendanceReport } from '../controllers/AttendanceReports.controller.js'
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js'
import { authorizeOrRole } from '../middlewares/authorizePermission.js'

const router = express.Router()

// Monthly attendance report — feeds Summary, Late Coming, Absenteeism, Muster Roll tabs
router.get(
    "/monthly",
    VerifyHRorAdminToken,
    authorizeOrRole("REPORTS_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"),
    HandleGetMonthlyAttendanceReport
)

export default router
