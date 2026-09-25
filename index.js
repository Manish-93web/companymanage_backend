import express from 'express';
import multer from 'multer';   // for `instanceof multer.MulterError` in the error handler
import http from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { registerLiveLocationHandlers } from './sockets/liveLocation.js';
import jwt from 'jsonwebtoken';
import { globalTenantGuard } from './middlewares/tenantStatus.middleware.js';
import { resolveTenantDb } from './middlewares/tenantDb.middleware.js';
import { tenantTokenGuard } from './middlewares/tenantTokenGuard.middleware.js';
import { mediaResponseRewrite } from './middlewares/mediaResponse.middleware.js';
import { blockSensitiveUploads } from './middlewares/protectedUploads.middleware.js';
import bodyParser from 'body-parser';
import dotenv from 'dotenv'
import EmployeeAuthRouter from './routes/EmployeeAuth.route.js'
import HRAuthrouter from './routes/HRAuth.route.js'
import AdminAuthRouter from './routes/AdminAuth.route.js'
import UnifiedAuthRouter from './routes/UnifiedAuth.route.js'
import AdminRouter from './routes/Admin.route.js'
import TenantRouter from './routes/Tenant.route.js'
import PlanRouter from './routes/Plan.route.js'
import DashboardRouter from './routes/Dashbaord.route.js'
import EmployeeRouter from './routes/Employee.route.js'
import HRRouter from './routes/HR.route.js'
import DepartmentRouter from './routes/Department.route.js'
import SalaryRouter from './routes/Salary.route.js'
import NoticeRouter from "./routes/Notice.route.js"
import LeaveRouter from './routes/Leave.route.js'
import AttendanceRouter from './routes/Attendance.route.js'
import GenerateRequestRouter from './routes/GenerateRequest.route.js'
import DesignationRouter from './routes/Designation.route.js'
import JobGradeRouter from './routes/JobGrade.route.js'
import SalarySetRouter from './routes/SalarySet.route.js'
import ImportRouter from './routes/Import.route.js'
import LeaveTypeRouter from './routes/LeaveType.route.js'
import LeavePlanRouter from './routes/LeavePlan.route.js'
import LookupRouter from './routes/Lookup.route.js'
import LeaveAdjustmentRouter from './routes/LeaveAdjustment.route.js'
import HolidayRouter from './routes/Holiday.route.js'
import HolidayCalendarRouter from './routes/HolidayCalendar.route.js'
import SalaryCalculationRouter from './routes/SalaryCalculation.route.js'
import OrganizationTypeRouter from './routes/OrganizationType.route.js'
import OrganizationType from './models/OrganizationType.model.js'
import WorkingHoursRouter from './routes/WorkingHours.route.js'
import ShiftRouter from './routes/Shift.route.js'
import EmployeeShiftRouter from './routes/EmployeeShift.route.js'
import ShiftScheduleRouter from './routes/ShiftSchedule.route.js'
import ShiftSwapRequestRouter from './routes/ShiftSwapRequest.route.js'
import ShiftSwapGroupRouter from './routes/ShiftSwapGroup.route.js'
import ShiftPreferenceRouter from './routes/ShiftPreference.route.js'
import ShiftRosterPublicationRouter from './routes/ShiftRosterPublication.route.js'
import ShiftForecastRouter from './routes/ShiftForecast.route.js'
import LogRouter from './routes/Log.routes.js'
import BrandingRouter from './routes/Branding.route.js'
import ManagerRouter from './routes/Manager.route.js'
import LoanRouter from './routes/Loan.route.js'
import CompOffRequestRouter from './routes/CompOffRequest.route.js'
import WFHODRequestRouter from './routes/WFHODRequest.route.js'
import RegularizationRequestRouter from './routes/RegularizationRequest.route.js'
import ProfileUpdateRequestRouter from './routes/ProfileUpdateRequest.route.js'
import AppraisalTemplateRouter from './routes/AppraisalTemplate.route.js'
import AppraisalCycleRouter from './routes/AppraisalCycle.route.js'
import AppraisalRouter from './routes/Appraisal.route.js'
import GoalRouter from './routes/Goal.route.js'
import ContinuousFeedbackRouter from './routes/ContinuousFeedback.route.js'
import PeerReviewRouter from './routes/PeerReview.route.js'
import PIPRouter from './routes/PIP.route.js'
import KudosRouter from './routes/Kudos.route.js'
import PulseSurveyRouter from './routes/PulseSurvey.route.js'
import GrievanceRouter from './routes/Grievance.route.js'
import AssetRouter from './routes/Asset.route.js'
import PolicyRouter from './routes/Policy.route.js'
import SystemSettingsRouter from './routes/SystemSettings.route.js'
import { startPolicyScheduler } from './services/policyScheduler.js'
import { startNotificationScheduler } from './services/notificationScheduler.js'
import { startLetterScheduler } from './services/letterScheduler.js'
import { startSeparationScheduler } from './services/separationScheduler.js'
import { startShiftRotationScheduler } from './services/shiftRotationScheduler.js'
import { startPayrollTrueUpScheduler } from './services/payrollTrueUpScheduler.js'
import { startGrievanceEscalationScheduler } from './services/grievanceEscalationScheduler.js'
import { startReportBuilderScheduler } from './services/reportBuilderScheduler.js'
import { initializeFirebase } from './config/firebase.js'
import { ConnectDB } from './config/connectDB.js'
// ... existing imports

// ... existing middleware setup

// ... existing routes

import cookieParser from 'cookie-parser';
import cors from "cors"
import helmet from "helmet"
import mongoSanitize from "express-mongo-sanitize"
import swaggerUi from 'swagger-ui-express'
import { employeeSwaggerSpec } from './swagger-employee.js'


dotenv.config()
const app = express();
// Required so express-rate-limit reads real client IP from X-Forwarded-For (nginx/proxy in production)
app.set('trust proxy', 1);

// Security headers. CSP is disabled because this is a JSON API (the only HTML it serves
// is the Swagger UI page, which CSP would break). crossOriginResourcePolicy is set to
// cross-origin so the separate-origin frontend/mobile app can still load /uploads assets (org logos).
app.use(helmet({
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
}))

// Native biometric ADMS push (/iclock) is mounted BEFORE the JSON/urlencoded body parsers so a
// device's raw tab-delimited text body reaches the router's own express.text() parser intact —
// some ZKTeco/eSSL units POST as application/x-www-form-urlencoded, which the global parser would
// otherwise consume and mangle. Public (device authed by serial); resolves its own tenant from the
// URL path. (Router imported below, near the /api/v1/biometric webhook mount — ESM hoists it.)
app.use("/iclock", BiometricAdmsRouter)

// Native biometric EBKN "FkWeb" push (/fkweb — RealTime RS-9W and similar Indian OEM units) —
// same reasoning as /iclock above: mounted before the global body parsers because its body is a
// proprietary binary-prefixed JSON parsed as a raw Buffer (see routes/Biometric.route.js), not
// JSON/urlencoded. Public (device authed by dev_id/serial).
app.use("/fkweb", BiometricFkWebRouter)

// Body parsers with an explicit size cap (was the 100kb default) to bound payload-DoS.
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(cookieParser())

// Strip MongoDB operator keys ($...) from req.body/query/params — blocks NoSQL operator
// injection (e.g. {"identifier":{"$ne":null}}) reaching findOne() filters.
// allowDots:true — dotted keys are NOT stripped. Many PATCH endpoints legitimately send
// dot-notation $set paths ("whatsapp.attendanceDigest.enabled", "checkinReminder.minutesBefore",
// …); the default (allowDots:false) DELETED those keys before the controller saw them, so the
// update silently became a no-op and the API echoed back schema defaults. The injection vector
// is the $-prefix, which is still stripped.
app.use(mongoSanitize({ allowDots: true }))

// Serve uploaded assets (push notification icons, org logos, etc.)
// Files in /public/uploads/ are publicly accessible at /uploads/<filename> — EXCEPT
// sensitive folders (tax-proofs, form16), which are 403'd here and served only via the
// authenticated GET /api/v1/secure-file route.
app.use('/uploads', blockSensitiveUploads, express.static('public/uploads'))

const PORT = process.env.PORT || 4000;
// const allowedOrigins = [
//   process.env.CLIENT_LOCAL_URL,
//   process.env.CLIENT_LIVE_URL,
//   process.env.API_LIVE_URL,
// ];
const allowedOrigins = [
  process.env.CLIENT_LOCAL_URL,
  process.env.CLIENT_LIVE_URL,
  process.env.API_LIVE_URL,
  "https://hrms.kuexa.com",
  "https://sainthrmsapi.kuexa.com"
].filter(Boolean).map(url => url.trim().replace(/\/$/, ""));

app.use(
  cors({
    origin: function (origin, callback) {
      if (!origin) return callback(null, true);

      // Normalize origin: remove trailing slash and port 443/80
      const normalizedOrigin = origin.trim().replace(/\/$/, "").replace(/:(443|80)$/, "");

      if (allowedOrigins.includes(normalizedOrigin)) {
        callback(null, true);
      } else {
        console.error(`CORS Blocked for origin: ${origin}`);
        callback(new Error(`CORS Error: Origin [${normalizedOrigin}] not found in Allowed List: [${allowedOrigins.join(", ")}]`));
      }
    },
    credentials: true, // allow cookies / auth headers
  })
);

// Handle CORS preflight requests for all routes
app.options('*', cors())

// Block write operations when request carries an impersonation token
app.use((req, res, next) => {
    const authHeader = req.headers.authorization
    if (authHeader && authHeader.startsWith('Bearer ')) {
        try {
            const decoded = jwt.verify(authHeader.substring(7), process.env.JWT_SECRET)
            if (decoded?.isImpersonation && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
                return res.status(403).json({
                    success: false,
                    message: "Actions are disabled in preview mode. Exit preview to make changes.",
                })
            }
        } catch (_) { /* invalid token — let route auth handle it */ }
    }
    next()
})

// Per-request tenant DB switch (Strategy A, single-process multi-tenant): if the
// request carries a valid X-Tenant-Code for a dedicated tenant, everything
// downstream (incl. login) runs against that tenant's database. No code → control
// plane (pooled/shared) as before. Must run before auth so logins hit the right DB.
app.use(resolveTenantDb)

// Fail loudly if a bearer token minted for a dedicated tenant arrives without the
// matching X-Tenant-Code header (prevents silent wrong-DB queries, esp. from mobile).
app.use(tenantTokenGuard)

// Rewrite public-media blob refs (selfies, logos) → signed /api/v1/media URLs on the
// way out, so <img> tags can load them. Sensitive refs pass through untouched.
app.use(mediaResponseRewrite)

// Unified login — single endpoint for all roles (Admin, HR, Employee)
app.use("/api/auth", UnifiedAuthRouter)

app.use("/api/auth/employee", EmployeeAuthRouter)

app.use("/api/auth/HR", HRAuthrouter)

app.use("/api/auth/admin", AdminAuthRouter)

// Tenant status guard — runs after login routes (so auth still works when suspended)
// and before all /api/v1 data routers. Blocks Suspended/Expired orgs per suspensionPolicy.
// Admin tokens (no ORGID) and unauthenticated requests pass straight through.
app.use(globalTenantGuard)

app.use("/api/v1/admin", AdminRouter)
app.use("/api/v1/tenant", TenantRouter)

// Subscription plans — dynamic plan catalog: features, quotas, onboard defaults (DigitalBrandAI super-admin only)
app.use("/api/v1/plan", PlanRouter)

app.use("/api/v1/dashboard", DashboardRouter)

app.use("/api/v1/employee", EmployeeRouter)

app.use("/api/v1/HR", HRRouter)

app.use("/api/v1/department", DepartmentRouter)

app.use("/api/v1/salary", SalaryRouter)

app.use("/api/v1/salary-set", SalarySetRouter)

app.use("/api/v1/notice", NoticeRouter)

app.use("/api/v1/leave", LeaveRouter)

app.use("/api/v1/attendance", AttendanceRouter)

app.use("/api/v1/generate-request", GenerateRequestRouter)

app.use("/api/v1/designation", DesignationRouter)

app.use("/api/v1/job-grade", JobGradeRouter)

app.use("/api/v1/import", ImportRouter)

app.use("/api/v1/leavetype", LeaveTypeRouter)

app.use("/api/v1/leave-plan", LeavePlanRouter)

app.use("/api/v1/lookup", LookupRouter)

app.use("/api/v1/leave-adjustment", LeaveAdjustmentRouter)

app.use("/api/v1/holiday", HolidayRouter)

app.use("/api/v1/holiday-calendar", HolidayCalendarRouter)

app.use("/api/v1/organization-type", OrganizationTypeRouter)

app.use("/api/v1/salary-calculation", SalaryCalculationRouter)

// Shift Management Routes
app.use("/api/v1/working-hours", WorkingHoursRouter)

app.use("/api/v1/shifts", ShiftRouter)

app.use("/api/v1/employee-shifts", EmployeeShiftRouter)

app.use("/api/v1/shift-schedule", ShiftScheduleRouter)

app.use("/api/v1/shift-swap", ShiftSwapRequestRouter)

app.use("/api/v1/shift-group-swap", ShiftSwapGroupRouter)

app.use("/api/v1/shift-preferences", ShiftPreferenceRouter)

app.use("/api/v1/shift-roster", ShiftRosterPublicationRouter)

app.use("/api/v1/shift-forecast", ShiftForecastRouter)

// Log Routes (Admin/HR Only)
app.use("/api/v1/logs", LogRouter)

// Branding Routes (any logged-in user)
app.use("/api/v1/branding", BrandingRouter)

// Manager Routes
// Manager Routes
app.use("/api/v1/manager", ManagerRouter)

// Loan Management Routes
app.use("/api/v1/loan", LoanRouter)

// Comp-Off Request Routes
app.use("/api/v1/comp-off-request", CompOffRequestRouter)

// WFH / OD Request Routes
app.use("/api/v1/wfh-od-request", WFHODRequestRouter)

// Regularization Request Routes
app.use("/api/v1/regularization-request", RegularizationRequestRouter)

// Profile Update Request Routes
app.use("/api/v1/profile-update-request", ProfileUpdateRequestRouter)

// Appraisal Routes
app.use("/api/v1/appraisal-template", AppraisalTemplateRouter)
app.use("/api/v1/appraisal-cycle", AppraisalCycleRouter)
app.use("/api/v1/appraisal", AppraisalRouter)
// Performance module, Phase B (Docs/APPRAISAL_MODULE_ROADMAP.md §5b): per-employee goals
// and continuous feedback / 1:1s. Separate resources, so separate routers — both reuse the
// APPRAISAL_* permission keys and the appraisalModuleEnabled org toggle.
app.use("/api/v1/goal", GoalRouter)
app.use("/api/v1/continuous-feedback", ContinuousFeedbackRouter)
app.use("/api/v1/peer-review", PeerReviewRouter)
app.use("/api/v1/pip", PIPRouter)
app.use("/api/v1/kudos", KudosRouter)
app.use("/api/v1/pulse-survey", PulseSurveyRouter)
app.use("/api/v1/grievance", GrievanceRouter)
app.use("/api/v1/asset", AssetRouter)

// Company Policy Routes
app.use("/api/v1/policy", PolicyRouter)

// Visit Tracking Routes
import ClientLocationRouter from './routes/ClientLocation.route.js'
import VisitScheduleRouter from './routes/VisitSchedule.route.js'

app.use("/api/v1/client-location", ClientLocationRouter)
app.use("/api/v1/visit-schedule", VisitScheduleRouter)

// Location Tracking Routes (Live GPS pings for field employees)
import LocationTrackingRouter from './routes/LocationTracking.route.js'
app.use("/api/v1/location-tracking", LocationTrackingRouter)

// Deputation Routes
import DeputationRouter from './routes/Deputation.route.js'
app.use("/api/v1/deputation", DeputationRouter)

// Attendance Reports Routes
import AttendanceReportsRouter from './routes/AttendanceReports.route.js'
app.use("/api/v1/attendance-reports", AttendanceReportsRouter)

// HR Reports Routes (Leave Balance, Salary Register, Headcount, Joiners/Exits, WFH/OD)
import HRReportsRouter from './routes/HRReports.route.js'
app.use("/api/v1/hr-reports", HRReportsRouter)

// Salary Reports — LOP & waiver audit trail plus the payroll-cost views. Gated on
// PAYROLL_VIEW, not REPORTS_VIEW: these surface individual net pay and name the
// people who authorised payroll relief.
import SalaryReportsRouter from './routes/SalaryReports.route.js'
app.use("/api/v1/salary-reports", SalaryReportsRouter)

// App Notification Routes (Announcements, What's New, System Notifications)
import AppNotificationRouter from './routes/AppNotification.route.js'
app.use("/api/v1/notifications", AppNotificationRouter)

// WhatsApp Routes (Pinnacle delivery webhook + admin message logs/analytics)
import WhatsAppRouter from './routes/WhatsApp.route.js'
app.use("/api/v1/whatsapp", WhatsAppRouter)

// Biometric device integration — JSON webhook + admin mgmt (/api/v1/biometric) and the native
// ZKTeco/eSSL ADMS push protocol (/iclock). Device endpoints are public (auth by device key /
// serial); they inherit tenant-DB routing from resolveTenantDb (mounted earlier).
import BiometricRouter, { admsRouter as BiometricAdmsRouter, fkwebRouter as BiometricFkWebRouter } from './routes/Biometric.route.js'
app.use("/api/v1/biometric", BiometricRouter)
// NOTE: the ADMS `/iclock` mount lives up near the body parsers (needs raw text before express.json).

// Kiosk Routes (public — no auth)
import KioskRouter from './routes/Kiosk.route.js'
app.use("/api/v1/kiosk", KioskRouter)

// Public Career Portal (public — no auth; org-scoped, plan-gated in controller)
import CareersRouter from './routes/Careers.route.js'
app.use("/api/v1/careers", CareersRouter)

// Resignation & Separation Routes
import ResignationRouter from './routes/Resignation.route.js'
import ExitChecklistRouter from './routes/ExitChecklist.route.js'
import FullFinalSettlementRouter from './routes/FullFinalSettlement.route.js'
app.use("/api/v1/resignation", ResignationRouter)
app.use("/api/v1/exit-checklist", ExitChecklistRouter)
app.use("/api/v1/full-final", FullFinalSettlementRouter)

// Statutory Payroll Configuration (PF / ESI / PT / TDS)
import StatutoryConfigRouter from './routes/StatutoryConfig.route.js'
app.use("/api/v1/statutory-config", StatutoryConfigRouter)

// Employee Statutory Calculator (real-employee-seeded, editable PF/ESI/TDS/Gratuity preview)
import StatutoryCalculatorRouter from './routes/StatutoryCalculator.route.js'
app.use("/api/v1/statutory-calculator", StatutoryCalculatorRouter)

// Probation Management
import ProbationRouter from './routes/Probation.route.js'
app.use("/api/v1/probation", ProbationRouter)

// Recruitment / ATS
import JobRouter from './routes/Job.route.js'
app.use("/api/v1/job", JobRouter)
import JobApplicationRouter from './routes/JobApplication.route.js'
app.use("/api/v1/job-application", JobApplicationRouter)
import InterviewRouter from './routes/Interview.route.js'
app.use("/api/v1/interview", InterviewRouter)
import CandidateRouter from './routes/Candidate.route.js'
app.use("/api/v1/candidate", CandidateRouter)
import ReferralRouter from './routes/Referral.route.js'
app.use("/api/v1/referral", ReferralRouter)

// Team Management
import TeamRouter from './routes/Team.route.js'
app.use("/api/v1/team", TeamRouter)

// Template Management (CRUD, versioning, variable registry)
import TemplateRouter from './routes/Template.route.js'
import TemplateGenerateRouter from './routes/TemplateGenerate.route.js'
app.use("/api/v1/template", TemplateRouter)
app.use("/api/v1/template/generate", TemplateGenerateRouter)

// Letter Template Engine — letter types (data, not enums), letterhead brand profiles,
// and the per-org letter config. See Docs/LETTER_TEMPLATE_ENGINE_PLAN.md.
import LetterTypeRouter from './routes/LetterType.route.js'
import DocumentBrandProfileRouter from './routes/DocumentBrandProfile.route.js'
import LetterConfigRouter from './routes/LetterConfig.route.js'
import IssuedLetterRouter from './routes/IssuedLetter.route.js'
import LetterAutomationRouter from './routes/LetterAutomation.route.js'
app.use("/api/v1/letter-type", LetterTypeRouter)
app.use("/api/v1/brand-profile", DocumentBrandProfileRouter)
app.use("/api/v1/letter-config", LetterConfigRouter)
// Which letters send themselves, and whether that is actually working (plan §2 A4).
app.use("/api/v1/letter-automation", LetterAutomationRouter)
// See every letter as it prints, and put a customised one back to the standard (T2/T3).
app.use("/api/v1/letter", IssuedLetterRouter)

// Arrear Management (auto-generated + manual salary arrears)
import ArrearRouter from './routes/Arrear.route.js'
app.use("/api/v1/arrears", ArrearRouter)

// Tax Declaration & Investment Proofs
import TaxDeclarationRouter from './routes/TaxDeclaration.route.js'
app.use("/api/v1/tax-declaration", TaxDeclarationRouter)

import SecureFileRouter from './routes/SecureFile.route.js'
app.use("/api/v1/secure-file", SecureFileRouter)

import MediaRouter from './routes/Media.route.js'
app.use("/api/v1/media", MediaRouter)

// TDS Deposit Challans (Form 24Q filing)
import TDSChallanRouter from './routes/TDSChallan.route.js'
app.use("/api/v1/tds-challan", TDSChallanRouter)

// Tax Configuration — Admin-managed slabs, surcharge bands, cess, §206AA (per FY)
import TaxConfigRouter from './routes/TaxConfig.route.js'
app.use("/api/v1/tax-config", TaxConfigRouter)

// Payslip / Tax-slip presentation config (logo, signatory, show-hide, default template)
import PayslipConfigRouter from './routes/PayslipConfig.route.js'
app.use("/api/v1/payslip-config", PayslipConfigRouter)

// Reimbursement Workflow
import ReimbursementRouter from './routes/Reimbursement.route.js'
app.use("/api/v1/reimbursement", ReimbursementRouter)

import ReimbursementCategoryRouter from './routes/ReimbursementCategory.route.js'
app.use("/api/v1/reimbursement-category", ReimbursementCategoryRouter)

import IncentiveTypeRouter from './routes/IncentiveType.route.js'
app.use("/api/v1/incentive-type", IncentiveTypeRouter)

import IncentiveRouter from './routes/Incentive.route.js'
app.use("/api/v1/incentive", IncentiveRouter)

import SalaryBulkOnboardRouter from './routes/SalaryBulkOnboard.route.js'
app.use("/api/v1/salary-bulk-onboard", SalaryBulkOnboardRouter)

// Per-Employee 360° Report
import EmployeeReportRouter from './routes/EmployeeReport.route.js'
app.use("/api/v1/employee-report", EmployeeReportRouter)

// Employee Documents (KYC / education / experience — Employee Master Report §G)
import EmployeeDocumentRouter from './routes/EmployeeDocument.route.js'
app.use("/api/v1/employee-document", EmployeeDocumentRouter)

// Income Tax Reports (TDS, Form 24Q, Investment Declaration, Regime Comparison, HRA, YoY, PAN compliance)
import IncomeTaxReportRouter from './routes/IncomeTaxReport.route.js'
app.use("/api/v1/income-tax-report", IncomeTaxReportRouter)

// Statutory Reports (PF ECR / register, ESI MC, PT / LWF returns) — reads persisted statutory figures
import StatutoryReportsRouter from './routes/StatutoryReports.route.js'
app.use("/api/v1/statutory-reports", StatutoryReportsRouter)

// Executive Insights — Owner/Top-Management-only dashboards, separate from Reports.
// Gated by EXEC_INSIGHTS_VIEW (Owner-only permission) + org's executiveInsightsEnabled
// toggle. See Docs/EXECUTIVE_INSIGHTS_MODULE_PLAN.md.
import ExecutiveInsightsRouter from './routes/ExecutiveInsights.route.js'
app.use("/api/v1/executive-insights", ExecutiveInsightsRouter)

import SalaryRevisionRouter from './routes/SalaryRevision.route.js'
app.use("/api/v1/salary-revision", SalaryRevisionRouter)

// Shared enum values for frontend dropdowns (single source of truth)
import ConfigRouter from './routes/Config.route.js'
app.use("/api/v1/config", ConfigRouter)

// Dynamic Approval Workflows
import ApprovalWorkflowRouter from './routes/ApprovalWorkflow.route.js'
app.use("/api/v1/workflow", ApprovalWorkflowRouter)

// Unified Approval Center — read-aggregator over Leave/Reimbursement/Regularization/
// Visit Reports/General Requests/Profile Update/Loan/Resignation/Workflow tasks
import UnifiedApprovalsRouter from './routes/UnifiedApprovals.route.js'
app.use("/api/v1/approvals", UnifiedApprovalsRouter)

// Dynamic Permission and Role Management
app.use("/api/v1/system-settings", SystemSettingsRouter)

// Payroll Bank File Export
import BankFileExportRouter from './routes/BankFileExport.route.js'
app.use("/api/v1/bank-file-export", BankFileExportRouter)

// Payroll Bank File Export — employer debit account / corporate ID config
import BankExportConfigRouter from './routes/BankExportConfig.route.js'
app.use("/api/v1/bank-export-config", BankExportConfigRouter)

// Attendance Heatmap (HR/Admin scope — manager scope is on /api/v1/manager/team/attendance-heatmap)
import AttendanceHeatmapRouter from './routes/AttendanceHeatmap.route.js'
app.use("/api/v1/attendance-heatmap", AttendanceHeatmapRouter)

// Employee Swagger docs
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(employeeSwaggerSpec))

app.get("/", (req, res) => {
  res.send("✅ DigitalBrandAI HRMS API is LIVE!");
});
// Multer rejections are CLIENT errors, but they reach here as plain errors with no
// `status`, so `err.status || 500` reported every one of them as an Internal Server Error —
// including an oversized letter PDF, which surfaced as a bare 500 on
// POST /api/v1/letter/:id/attach with the body "File too large" in dev and nothing at all
// in production. Translated here rather than per-route so every upload endpoint
// (letters, resumes, employee docs, profile photos, imports) is fixed in one place.
const MULTER_STATUS = {
  LIMIT_FILE_SIZE: 413,        // Payload Too Large
  LIMIT_FILE_COUNT: 400,
  LIMIT_FIELD_KEY: 400,
  LIMIT_FIELD_VALUE: 413,
  LIMIT_FIELD_COUNT: 400,
  LIMIT_PART_COUNT: 400,
  LIMIT_UNEXPECTED_FILE: 400,
};
const MULTER_MESSAGE = {
  // Actionable, and safe to show in production: it names the limit, not the internals.
  LIMIT_FILE_SIZE: 'The uploaded file is too large.',
  LIMIT_UNEXPECTED_FILE: 'Unexpected file field in the upload.',
  LIMIT_FILE_COUNT: 'Too many files in the upload.',
};

app.use((err, req, res, next) => {
  console.error("🔥 ERROR:", err);

  const isMulter = err instanceof multer.MulterError;
  const status = isMulter ? (MULTER_STATUS[err.code] || 400) : (err.status || 500);

  // Never leak internal error details (DB/stack) to clients in production — but a 4xx the
  // caller can act on is not an internal detail, so those messages are always sent.
  const isProd = process.env.NODE_ENV === 'production';
  const clientSafe = isMulter
    ? (MULTER_MESSAGE[err.code] || err.message || 'Upload rejected.')
    : (status < 500 ? (err.message || 'Request rejected.') : null);

  res.status(status).json({
    success: false,
    message: clientSafe || (isProd ? "Internal Server Error" : (err.message || "Internal Server Error")),
  });
});
// Wrap Express in an HTTP server so Socket.IO can share the same port.
const httpServer = http.createServer(app);

// Socket.IO — used for Live Location tracking (see sockets/liveLocation.js).
// CORS mirrors the REST whitelist + allows the native mobile app (no Origin header).
const io = new SocketIOServer(httpServer, {
  cors: {
    origin: (origin, callback) => {
      // Native mobile apps send no Origin header — always allow.
      if (!origin) return callback(null, true);
      const normalizedOrigin = origin.replace(/\/+$/, '');
      if (allowedOrigins.includes(normalizedOrigin)) return callback(null, true);
      return callback(new Error(`Socket.IO CORS rejected: ${normalizedOrigin}`));
    },
    credentials: true
  },
  pingTimeout: 60000,     // drop dead clients after 60s of silence
  pingInterval: 25000,
});
registerLiveLocationHandlers(io);

httpServer.listen(PORT, async () => {
  await ConnectDB()

  // Seed default Organization Types
  const seedOrganizationTypes = async () => {
    try {
      const defaultTypes = [
        { name: "Standalone", description: "Independent organization with no hierarchy" },
        { name: "HeadOffice", description: "Main headquarters or group level" },
        { name: "Vertical", description: "Business vertical or division" },
        { name: "SubVertical", description: "Sub-division under a vertical" },
        { name: "Center", description: "Branch or center location" }
      ];

      for (const type of defaultTypes) {
        const exists = await OrganizationType.findOne({ name: type.name });
        if (!exists) {
          await OrganizationType.create(type);
          console.log(`✅ Seeded Organization Type: ${type.name}`);
        }
      }
    } catch (error) {
      console.error("❌ Error seeding Organization Types:", error.message);
    }
  };

  await seedOrganizationTypes()

  // Seed "What's New" release announcements (idempotent — only upserts missing ones)
  try {
    const { seedWhatsNew } = await import('./seed/seedWhatsNew.js')
    await seedWhatsNew()
  } catch (e) {
    console.error("❌ Error seeding What's New:", e.message)
  }

  // Seed system-default document templates (payslip / tax slip) — idempotent
  try {
    const { seedSystemTemplates } = await import('./seed/seedSystemTemplates.js')
    await seedSystemTemplates()
  } catch (e) {
    console.error("❌ Error seeding System Templates:", e.message)
  }

  // Seed the system LETTERHEAD — idempotent.
  //
  // NO LETTER TYPES ARE SEEDED. The shipped catalog of 41 standard Indian HR letter types
  // (and their designs) was removed on 2026-08-18 at the product owner's decision: every
  // company saw the same 41 letters whether it issued them or not, which is not what any
  // of these companies actually send. Each company now authors the letter types it really
  // uses, under Letters → Letter Types. See scripts/deleteSystemLetterTypes.js.
  //
  // The letterhead is a DIFFERENT layer and stays: it is what a letter prints on, it is in
  // active use, and companies have cloned and customised it.
  try {
    const { seedLetterBrandProfile } = await import('./seed/seedLetterBrandProfile.js')
    await seedLetterBrandProfile()
  } catch (e) {
    console.error("❌ Error seeding System Letterhead:", e.message)
  }

  // ── Re-assert the removal of the shipped letter catalog ──
  //
  // Not a one-off cleanup: MORE THAN ONE DEPLOYMENT WRITES TO THIS DATABASE. A stale
  // instance still carrying seedLetterTypes() re-created all 41 rows three hours after the
  // seeder was removed from this repo — deleting code in one checkout cannot stop another
  // checkout from writing. So the removal is a standing state that every boot re-asserts,
  // rather than an event that happened once.
  //
  // Touches nothing a company owns: org-authored letter types, issued letters, numbering
  // counters, letterheads and payslip templates are all explicitly excluded. See
  // utils/purgeRetiredLetterCatalog.js.
  try {
    const { purgeRetiredLetterCatalog } = await import('./utils/purgeRetiredLetterCatalog.js')
    await purgeRetiredLetterCatalog({ quiet: true })
  } catch (e) {
    console.error("❌ Error purging retired letter catalog:", e.message)
  }

  // Seed Permissions Registry (idempotent)
  try {
    const { seedPermissionsRegistry } = await import('./utils/seedPermissions.js')
    await seedPermissionsRegistry()
  } catch (e) {
    console.error("❌ Error seeding Permissions:", e.message)
  }

  // Seed default global Roles incl. the "Owner" super-role (all permissions) —
  // idempotent. Runs AFTER the permission registry so Owner can pull every key.
  try {
    const { seedDefaultRoles } = await import('./utils/seedDefaultRoles.js')
    await seedDefaultRoles()
  } catch (e) {
    console.error("❌ Error seeding default Roles:", e.message)
  }

  // Seed Lookup defaults (operators + units used by Leave Plan + Eligibility engines)
  try {
    const { seedLookups } = await import('./utils/seedLookups.js')
    await seedLookups()
  } catch (e) {
    console.error("❌ Error seeding Lookups:", e.message)
  }

  // Seed default subscription Plans (catalog + onboard defaults) — idempotent, insert-only
  try {
    const { seedDefaultPlans } = await import('./utils/planDefaults.js')
    await seedDefaultPlans()
  } catch (e) {
    console.error("❌ Error seeding Plans:", e.message)
  }

  // Dedicated-DB tenants only: promote the provisioned owner HR to the Owner super-role.
  // Gated by TENANT_OWNER_EMAIL (set only on dedicated instances by the orchestrator), so
  // this is a no-op on the shared control-plane (ems_saint). Runs AFTER roles are seeded.
  if (process.env.TENANT_OWNER_EMAIL) {
    try {
      const { bootstrapDedicatedOwner } = await import('./utils/tenantOwnerBootstrap.js')
      await bootstrapDedicatedOwner(process.env.TENANT_OWNER_EMAIL)
    } catch (e) {
      console.error("❌ Error bootstrapping dedicated tenant owner:", e.message)
    }
  }

  // Start background policy scheduler (overdue marking, review date warnings, re-ack cycles)
  startPolicyScheduler()

  // Start grievance escalation scheduler — the automatic half of GRIEVANCE_MODULE_PLAN.md §4.2:
  // sweeps resolution-SLA-breached cases daily and escalates one level, same shared
  // `applyEscalation` logic the manual PATCH /:id/escalate endpoint uses.
  startGrievanceEscalationScheduler()

  // Start notification scheduler (attendance missing, probation alert, birthday, stale token prune)
  startNotificationScheduler()

  // Start letter scheduler — the letters that go out because a DATE arrived rather than
  // because someone did something: probation due, fixed-term contract expiry, retirement,
  // and chasing letters nobody has acknowledged. See services/letterScheduler.js.
  startLetterScheduler()

  // Start separation scheduler — marks employees Inactive once their last working day
  // has passed. Without it an exited employee keeps login, attendance and payroll
  // access until an HR remembers to press Relieve. See services/separationScheduler.js.
  startSeparationScheduler()

  // Start shift rotation scheduler — auto-generates ShiftSchedule (rotation-aware) for
  // every org with Shifts enabled, so a Rotating employee's schedule/coverage view stays
  // correct without HR manually pressing "Generate Schedule" each month. See
  // Docs/SHIFT_HOW_IT_WORKS.md §7 and services/shiftRotationScheduler.js.
  startShiftRotationScheduler()

  // Start payroll true-up scheduler — reconciles a locked calc's "assumed paid"
  // days (SalaryCalculation.notYetElapsedDays) once they actually elapse, for
  // orgs opted into Organization.payrollAutoTrueUp. See utils/payrollTrueUp.js.
  startPayrollTrueUpScheduler()

  // Start Report Builder scheduler — emails a saved Report Builder view's report to its
  // configured recipients on its scheduled weekly day. Off by default per view; see
  // services/reportBuilderScheduler.js and Docs/CUSTOM_REPORT_BUILDER_HOW_IT_WORKS.md §5 Phase 3.
  startReportBuilderScheduler()

  // Initialize Firebase Admin SDK for mobile push notifications (FCM)
  initializeFirebase()

  const baseUrl = (process.env.API_LIVE_URL && process.env.API_LIVE_URL.trim().length > 0)
    ? process.env.API_LIVE_URL.replace(/\/$/, "")
    : `http://localhost:${PORT}`

  console.log(`Server running on ${PORT}`)
  console.log(`Swagger docs available at ${baseUrl}/api-docs`)
})

// Restart trigger comment
