import express from "express";
import {
    HandleCalculateMonthlySalary,
    HandleBulkCalculateSalary,
    HandleGetBulkJobStatus,
    HandleDownloadSalarySlip,
    HandleDownloadFinancialYearSlips,
    HandleDownloadCustomRangeSlips,
    HandleReviseSalary,
    HandlePreviewRevisedSalary,
    HandleBulkSetManualLop,
    HandleBulkApplyAdjustment,
    HandleBulkReviseSalary,
    HandleGetAllCalculations,
    HandleExportRegisterOfPayment,
    HandleToggleSalaryHold,
    HandleHoldSalary,
    HandleReleaseSalary,
    HandleBulkHoldSalary,
    HandleLockSalary,
    HandleBulkSendPayslip,
    HandleGetLockedSlipPeriods
} from "../controllers/SalaryCalculation.controller.js";
import { HandleGetSalarySlipData, HandleRenderSalarySlipTemplate, HandleGetSalarySlipTemplates } from "../controllers/SalarySlipData.controller.js";
import { VerifyHRorAdminToken, VerifyToken } from "../middlewares/Auth.middleware.js";
import { authorize, authorizeOrRole } from "../middlewares/authorizePermission.js";

const router = express.Router();

// Salary calculation routes — RBAC-gated (was broad RoleAuthorization HR-list) so a permitted
// Employee (e.g. Accounts Executive) can run payroll calc. Admin/HR keep access via authorize()
// legacy fallback. Lock needs PAYROLL_LOCK; unlock stays Admin/HR-Admin only (privileged).
router.post("/calculate", VerifyHRorAdminToken, authorize("PAYROLL_CALCULATE", { allowHRLegacyFallback: false }), HandleCalculateMonthlySalary);
router.post("/bulk-calculate", VerifyHRorAdminToken, authorize("PAYROLL_CALCULATE", { allowHRLegacyFallback: false }), HandleBulkCalculateSalary);
router.get("/bulk-job-status/:jobId", VerifyHRorAdminToken, authorize("PAYROLL_CALCULATE", { allowHRLegacyFallback: false }), HandleGetBulkJobStatus);
router.post("/revise", VerifyHRorAdminToken, authorize("PAYROLL_CALCULATE", { allowHRLegacyFallback: false }), HandleReviseSalary);
// Read-only twin of /revise — same code path, nothing written. Declared next to it so the two
// cannot drift into answering different questions.
router.post("/revise/preview", VerifyHRorAdminToken, authorize("PAYROLL_CALCULATE", { allowHRLegacyFallback: false }), HandlePreviewRevisedSalary);
router.post("/bulk-lop", VerifyHRorAdminToken, authorize("PAYROLL_CALCULATE", { allowHRLegacyFallback: false }), HandleBulkSetManualLop);
router.post("/bulk-adjustment", VerifyHRorAdminToken, authorize("PAYROLL_CALCULATE", { allowHRLegacyFallback: false }), HandleBulkApplyAdjustment);
// Bulk Revise = LOP days + late-coming penalty across many employees; async, poll /bulk-job-status
router.post("/bulk-revise", VerifyHRorAdminToken, authorize("PAYROLL_CALCULATE", { allowHRLegacyFallback: false }), HandleBulkReviseSalary);
router.get("/all", VerifyHRorAdminToken, authorize("PAYROLL_CALCULATE", { allowHRLegacyFallback: false }), HandleGetAllCalculations);
router.get("/export-register-of-payment", VerifyHRorAdminToken, authorize("PAYROLL_CALCULATE", { allowHRLegacyFallback: false }), HandleExportRegisterOfPayment);
router.post("/toggle-hold", VerifyHRorAdminToken, authorize("PAYROLL_CALCULATE", { allowHRLegacyFallback: false }), HandleToggleSalaryHold);
router.post("/hold",      VerifyHRorAdminToken, authorize("PAYROLL_CALCULATE", { allowHRLegacyFallback: false }), HandleHoldSalary);
router.post("/release",   VerifyHRorAdminToken, authorize("PAYROLL_CALCULATE", { allowHRLegacyFallback: false }), HandleReleaseSalary);
router.post("/bulk-hold", VerifyHRorAdminToken, authorize("PAYROLL_CALCULATE", { allowHRLegacyFallback: false }), HandleBulkHoldSalary);
// Lock/Unlock are both PAYROLL_LOCK-gated. Unlock additionally keeps its legacy Admin/HR-Admin
// role access (was hardcoded to those two); PAYROLL_LOCK holders can now unlock as well.
router.patch("/lock", VerifyHRorAdminToken, authorize("PAYROLL_LOCK", { allowHRLegacyFallback: false }), HandleLockSalary);
router.patch("/unlock", VerifyHRorAdminToken, authorizeOrRole("PAYROLL_LOCK", "Admin", "HR-Admin"), HandleLockSalary);
// Bulk Send Salary Slips (Email/Notification) — manual broadcast to a chosen scope, only
// reaches already-locked payslips. See HandleBulkSendPayslip for the skip/audit contract.
router.post("/send-payslips", VerifyHRorAdminToken, authorize("PAYROLL_PAYSLIP_SEND", { allowHRLegacyFallback: false }), HandleBulkSendPayslip);
// Bulk Download Payslips (HR, client-side PDF combine) — resolves which employee×month
// combinations are actually locked before the browser renders anything. Same permission as
// this file's other bulk salary-calc reads (Register of Payment export, /all list).
router.post("/locked-slip-periods", VerifyHRorAdminToken, authorize("PAYROLL_CALCULATE", { allowHRLegacyFallback: false }), HandleGetLockedSlipPeriods);

// Salary slip download routes
router.get("/download-slip/:employeeId/:month/:year", VerifyToken, HandleDownloadSalarySlip);
router.get("/download-financial-year/:employeeId/:financialYear", VerifyToken, HandleDownloadFinancialYearSlips);
router.get("/download-range/:employeeId/:startMonth/:startYear/:endMonth/:endYear", VerifyToken, HandleDownloadCustomRangeSlips);

// Salary slip data route (for HTML preview)
// Salary slip data route (New - Token based)
router.get("/salary-slip-data/:month/:year", VerifyToken, HandleGetSalarySlipData);

// Salary slip data route (Old - ID based)
router.get("/salary-slip-data/:employeeId/:month/:year", VerifyToken, HandleGetSalarySlipData);

// Template-based salary slip
router.get("/salary-slip-templates", VerifyToken, HandleGetSalarySlipTemplates);
router.post("/render-salary-slip-template", VerifyToken, HandleRenderSalarySlipTemplate);

export default router;
