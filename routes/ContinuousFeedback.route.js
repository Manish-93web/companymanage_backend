import express from 'express'
import {
    VerifyHRorAdminToken,
    VerifyEmployeeToken,
    VerifyEmployeeOrHRSelfToken,
    VerifyAnyAuthenticatedUser,
    RoleAuthorization
} from '../middlewares/Auth.middleware.js'
import { authorizeOrRole } from '../middlewares/authorizePermission.js'
import { requireOrgFeature } from '../middlewares/requireOrgFeature.js'
import {
    HandleGetMyFeedback,
    HandleGetGivenFeedback,
    HandleGetMyTeamFeedback,
    HandleGetAllFeedback,
    HandleGetFeedbackForAppraisal,
    HandleGetFeedbackById,
    HandleSaveFeedback,
    HandleToggleActionItem,
    HandleDeleteFeedback,
} from '../controllers/ContinuousFeedback.controller.js'

const router = express.Router()

// Same reasoning as Goal.route.js: continuous feedback is part of the Performance module,
// so it reuses APPRAISAL_VIEW rather than adding a parallel permission key.
const appraisalView = authorizeOrRole('APPRAISAL_VIEW', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin')

// Same reasoning as Goal.route.js: Manager/Employee pass on role and are narrowed by
// canWriteAbout() in the handler; HR/Admin must hold the permission.
const selfTeamOrView   = authorizeOrRole('APPRAISAL_VIEW',   'Manager', 'Employee')
const selfTeamOrManage = authorizeOrRole('APPRAISAL_MANAGE', 'Manager', 'Employee')

// ─── Employee ─────────────────────────────────────────────────────────────────
// GET /api/v1/continuous-feedback/my     → Shared notes about me (+ anything I wrote)
router.get('/my',        VerifyEmployeeOrHRSelfToken, HandleGetMyFeedback)

// ─── Manager ──────────────────────────────────────────────────────────────────
// GET /api/v1/continuous-feedback/my-team → Shared notes about my resolved team
router.get('/my-team',   VerifyEmployeeToken, RoleAuthorization('Manager'), HandleGetMyTeamFeedback)

// ─── HR / Admin ───────────────────────────────────────────────────────────────
// GET /api/v1/continuous-feedback/all    → Shared notes across org scope
router.get('/all',       VerifyHRorAdminToken, appraisalView, HandleGetAllFeedback)

// ─── Mixed-audience ───────────────────────────────────────────────────────────
// Author / subject / manager / HR all legitimately reach these; the visibility contract
// is enforced per-row in the handler (see the header comment in the controller).
// Only /save is org-feature gated — it is the create entry point (API_ARCHITECTURE.md §7).
router.get('/given',              VerifyAnyAuthenticatedUser, selfTeamOrView,   HandleGetGivenFeedback)
router.get('/for-appraisal',      VerifyAnyAuthenticatedUser, selfTeamOrView,   HandleGetFeedbackForAppraisal)
router.get('/one/:id',            VerifyAnyAuthenticatedUser, selfTeamOrView,   HandleGetFeedbackById)
router.post('/save',              VerifyAnyAuthenticatedUser, selfTeamOrManage, requireOrgFeature('appraisalModuleEnabled'), HandleSaveFeedback)
// Ticking an action item is the EMPLOYEE closing their own follow-up, so it stays on the
// view-tier key — requiring APPRAISAL_MANAGE here would put the box behind a permission the
// person it belongs to will never have.
router.post('/toggle-action-item', VerifyAnyAuthenticatedUser, selfTeamOrView, HandleToggleActionItem)
router.delete('/delete/:id',      VerifyAnyAuthenticatedUser, selfTeamOrManage, HandleDeleteFeedback)

export default router
