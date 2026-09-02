import express from "express";
import {
    HandleLeaveBalanceReport,
    HandleSalaryRegister,
    HandleHeadcountReport,
    HandleJoinersExitsReport,
    HandleWFHODSummaryReport,
    HandleOvertimeReport,
    HandleEarlyGoingReport,
    HandleHolidayUtilization,
    HandleWFHOfficeRatio,
    HandleRegularizationReport,
    HandleCompOffReport,
    HandleLeaveUtilizationReport,
    HandleLeaveTrend,
    HandleLOPAnalysis,
    HandlePendingLeaveAging,
    HandleLeaveEncashmentReport,
    HandlePayrollMoMReport,
    HandleSalaryRevisionsReport,
    HandleLatestPayrollPeriod,
    HandleLeaveLedgerReport,
} from "../controllers/HRReports.controller.js";
import { VerifyHRorAdminToken } from "../middlewares/Auth.middleware.js";
import { authorizeOrRole } from "../middlewares/authorizePermission.js";

const router = express.Router();

// Keeps every prior role (incl. "Manager", so manager access is NOT regressed) and additionally
// admits anyone holding REPORTS_VIEW — e.g. an elevated employee in the Employee portal.
const allowedRoles = authorizeOrRole("REPORTS_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager");

// ── Original 5 ────────────────────────────────────────────────────────────────
router.get("/leave-balance",         VerifyHRorAdminToken, allowedRoles, HandleLeaveBalanceReport);
router.get("/salary-register",       VerifyHRorAdminToken, allowedRoles, HandleSalaryRegister);
router.get("/headcount",             VerifyHRorAdminToken, allowedRoles, HandleHeadcountReport);
router.get("/joiners-exits",         VerifyHRorAdminToken, allowedRoles, HandleJoinersExitsReport);
router.get("/wfh-od-summary",        VerifyHRorAdminToken, allowedRoles, HandleWFHODSummaryReport);

// ── Attendance & OT ───────────────────────────────────────────────────────────
router.get("/overtime-report",       VerifyHRorAdminToken, allowedRoles, HandleOvertimeReport);
router.get("/early-going",           VerifyHRorAdminToken, allowedRoles, HandleEarlyGoingReport);
router.get("/holiday-utilization",   VerifyHRorAdminToken, allowedRoles, HandleHolidayUtilization);
router.get("/wfh-office-ratio",      VerifyHRorAdminToken, allowedRoles, HandleWFHOfficeRatio);
router.get("/regularization-report", VerifyHRorAdminToken, allowedRoles, HandleRegularizationReport);
router.get("/compoff-report",        VerifyHRorAdminToken, allowedRoles, HandleCompOffReport);

// ── Leave Analytics ───────────────────────────────────────────────────────────
router.get("/leave-utilization",     VerifyHRorAdminToken, allowedRoles, HandleLeaveUtilizationReport);
router.get("/leave-trend",           VerifyHRorAdminToken, allowedRoles, HandleLeaveTrend);
router.get("/lop-analysis",          VerifyHRorAdminToken, allowedRoles, HandleLOPAnalysis);
router.get("/pending-leave-aging",   VerifyHRorAdminToken, allowedRoles, HandlePendingLeaveAging);
router.get("/leave-encashment",      VerifyHRorAdminToken, allowedRoles, HandleLeaveEncashmentReport);
router.get("/leave-ledger",          VerifyHRorAdminToken, allowedRoles, HandleLeaveLedgerReport);

// ── Payroll ───────────────────────────────────────────────────────────────────
router.get("/payroll-mom",           VerifyHRorAdminToken, allowedRoles, HandlePayrollMoMReport);
router.get("/salary-revisions",      VerifyHRorAdminToken, allowedRoles, HandleSalaryRevisionsReport);
router.get("/latest-payroll-period", VerifyHRorAdminToken, allowedRoles, HandleLatestPayrollPeriod);

export default router;
