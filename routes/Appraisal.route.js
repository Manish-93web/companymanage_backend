import express from 'express'
import {
    VerifyHRorAdminToken,
    VerifyEmployeeToken,
    VerifyEmployeeOrHRSelfToken,
    VerifyAnyAuthenticatedUser,
    RoleAuthorization
} from '../middlewares/Auth.middleware.js'
import { authorizeOrRole } from '../middlewares/authorizePermission.js'
import {
    // Employee
    HandleGetMyAppraisal,
    HandleSubmitSelfAssessment,
    // Manager
    HandleGetMyTeamAppraisals,
    HandleSubmitManagerReview,
    HandleDeleteManagerReview,
    // HR / Admin
    HandleGetAllAppraisals,
    HandleGetAppraisalById,
    HandleApproveAppraisal,
    HandleRejectAppraisal,
    HandleBulkApproveAppraisals,
    // Reports
    ReportCycleSummary,
    ReportDepartmentWise,
    ReportRatingDistribution,
    ReportIncrementImpact,
    ReportManagerWise,
    ReportEmployeeHistory,
    ReportTopPerformers,
    ReportPendingOverdue,
    ReportSalaryRevision,
    ReportCycleComparison,
    ReportKpiAnalysis,
    ReportScoreVariance,
    ReportNineBox,
    ReportPeerReviewStatus,
    // Optional Additions
    HandlePayBonus,
    HandleGetSalaryRevisionHistory
} from '../controllers/Appraisal.controller.js'

const router = express.Router()

// ─── Role shorthand ───────────────────────────────────────────────────────────
const hrOrAdmin     = VerifyHRorAdminToken
// Non-regressive: HR/Admin keep access by role; permitted employees added via permission.
const hrAdminRoles  = authorizeOrRole('APPRAISAL_MANAGE', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin')
// Read-only listing/reports need only APPRAISAL_VIEW (not MANAGE), so a view-only role works.
const appraisalView = authorizeOrRole('APPRAISAL_VIEW', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin')
// Manager or HR/Admin (view detail) — add APPRAISAL_VIEW holders too
const managerOrHR   = VerifyAnyAuthenticatedUser
const managerRoles  = authorizeOrRole('APPRAISAL_VIEW', 'Manager', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin')
const anyEmployee   = VerifyEmployeeToken

// ─── Employee routes ──────────────────────────────────────────────────────────
// GET  /api/v1/appraisal/my                    → Employee views own appraisals
// POST /api/v1/appraisal/submit-self            → Employee submits self-assessment
router.get('/my',              VerifyEmployeeOrHRSelfToken, HandleGetMyAppraisal)
router.post('/submit-self',    VerifyEmployeeOrHRSelfToken, HandleSubmitSelfAssessment)

// ─── Manager routes ───────────────────────────────────────────────────────────
// GET  /api/v1/appraisal/my-team               → Manager views team appraisals
// POST /api/v1/appraisal/submit-manager-review → Manager submits review
router.get('/my-team',                       anyEmployee, RoleAuthorization('Manager'), HandleGetMyTeamAppraisals)
router.post('/submit-manager-review',        anyEmployee, RoleAuthorization('Manager'), HandleSubmitManagerReview)
router.delete('/delete-manager-review/:id',  anyEmployee, RoleAuthorization('Manager'), HandleDeleteManagerReview)

// ─── HR / Admin routes ────────────────────────────────────────────────────────
// GET  /api/v1/appraisal/all                   → All appraisals (with filters)
// GET  /api/v1/appraisal/one/:id               → Single appraisal detail
// POST /api/v1/appraisal/approve               → Approve + apply increment
// POST /api/v1/appraisal/reject                → Reject / send back
// POST /api/v1/appraisal/bulk-approve          → Bulk approve all HR-Pending in a cycle
router.get('/all',              hrOrAdmin, appraisalView, HandleGetAllAppraisals)
router.get('/one/:id',          managerOrHR, managerRoles, HandleGetAppraisalById)
router.post('/approve',         hrOrAdmin, hrAdminRoles, HandleApproveAppraisal)
router.post('/reject',          hrOrAdmin, hrAdminRoles, HandleRejectAppraisal)
router.post('/bulk-approve',    hrOrAdmin, hrAdminRoles, HandleBulkApproveAppraisals)

// ─── Reports (HR / Admin / Owner) ─────────────────────────────────────────────
// All report routes under /reports/*
router.get('/reports/cycle-summary',       hrOrAdmin, appraisalView, ReportCycleSummary)
router.get('/reports/department-wise',     hrOrAdmin, appraisalView, ReportDepartmentWise)
router.get('/reports/rating-distribution', hrOrAdmin, appraisalView, ReportRatingDistribution)
router.get('/reports/increment-impact',    hrOrAdmin, appraisalView, ReportIncrementImpact)
router.get('/reports/manager-wise',        hrOrAdmin, appraisalView, ReportManagerWise)
router.get('/reports/employee-history',    VerifyAnyAuthenticatedUser, ReportEmployeeHistory)
router.get('/reports/top-performers',      hrOrAdmin, appraisalView, ReportTopPerformers)
router.get('/reports/pending-overdue',     hrOrAdmin, appraisalView, ReportPendingOverdue)
router.get('/reports/salary-revision',     hrOrAdmin, appraisalView, ReportSalaryRevision)
router.get('/reports/cycle-comparison',    hrOrAdmin, appraisalView, ReportCycleComparison)
router.get('/reports/kpi-analysis',        hrOrAdmin, appraisalView, ReportKpiAnalysis)
router.get('/reports/score-variance',      hrOrAdmin, appraisalView, ReportScoreVariance)
// 9-box grid + 360 completion (Docs/APPRAISAL_MODULE_ROADMAP.md §5c/§5d)
router.get('/reports/nine-box',            hrOrAdmin, appraisalView, ReportNineBox)
router.get('/reports/peer-review-status',  hrOrAdmin, appraisalView, ReportPeerReviewStatus)

// ─── Increment Letter — REMOVED (Phase 5b) ────────────────────────────────────
// The hardcoded increment-letter generator was retired in favour of the Letter Engine.
// The letter is auto-issued by the `appraisal.completed` trigger, HR issues one by hand
// from /letters/issue, and the employee reads it under My Letters.
// See Docs/LETTER_TEMPLATE_ENGINE_PLAN.md Phase 5b.

// ─── Bonus Payout ─────────────────────────────────────────────────────────────
// POST /api/v1/appraisal/pay-bonus
// Body: { appraisalId, month, year, bonusAmountOverride? }
router.post('/pay-bonus', hrOrAdmin, hrAdminRoles, HandlePayBonus)

// ─── Salary Revision History ──────────────────────────────────────────────────
// GET /api/v1/appraisal/revision-history/:employeeId
// HR/Admin: any employee | Employee: own history only
router.get('/revision-history/:employeeId', VerifyAnyAuthenticatedUser, HandleGetSalaryRevisionHistory)

export default router
