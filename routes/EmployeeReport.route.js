import express from "express";
import {
    HandleEmployeeReportProfile,
    HandleEmployeeReportSalary,
    HandleEmployeeReportAttendance,
    HandleEmployeeReportLeaves,
    HandleEmployeeReportShifts,
    HandleEmployeeReportJourney,
    HandleEmployeeReportDailyLog,
    HandleEmployeeReportStatutory,
    HandleEmployeeReportBulkSummary,
    HandleEmployeeMasterReport,
} from "../controllers/EmployeeReport.controller.js";
import { VerifyHRorAdminToken } from "../middlewares/Auth.middleware.js";
// Permission bridge: a permitted EMPLOYEE arrives with req.Role = their EMrole value
// ("Employee", a custom designation, ...), which NEVER matches the fixed "HR-*" strings.
// authorizeOrRole keeps every legacy role working AND admits any RBAC role holding the key.
import { authorizeOrRole } from "../middlewares/authorizePermission.js";

const router = express.Router();

const allowedRoles = authorizeOrRole("REPORTS_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager");
// The master report is a whole-subtree PII dump (PAN/Aadhaar/bank/salary of every employee) —
// exclude plain "Manager" (org-scope, not team-scope) so a team lead can't pull the full org.
const masterRoles = authorizeOrRole("REPORTS_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin");

router.get("/master",                 VerifyHRorAdminToken, masterRoles, HandleEmployeeMasterReport);
router.get("/bulk-summary",           VerifyHRorAdminToken, allowedRoles, HandleEmployeeReportBulkSummary);
router.get("/profile/:employeeId",    VerifyHRorAdminToken, allowedRoles, HandleEmployeeReportProfile);
router.get("/salary/:employeeId",     VerifyHRorAdminToken, allowedRoles, HandleEmployeeReportSalary);
router.get("/attendance/:employeeId", VerifyHRorAdminToken, allowedRoles, HandleEmployeeReportAttendance);
router.get("/leaves/:employeeId",     VerifyHRorAdminToken, allowedRoles, HandleEmployeeReportLeaves);
router.get("/shifts/:employeeId",     VerifyHRorAdminToken, allowedRoles, HandleEmployeeReportShifts);
router.get("/journey/:employeeId",    VerifyHRorAdminToken, allowedRoles, HandleEmployeeReportJourney);
router.get("/daily-log/:employeeId",  VerifyHRorAdminToken, allowedRoles, HandleEmployeeReportDailyLog);
router.get("/statutory/:employeeId",  VerifyHRorAdminToken, allowedRoles, HandleEmployeeReportStatutory);

export default router;
