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
    HandleGetMyGoals,
    HandleGetMyGoalsForCycle,
    HandleGetMyTeamGoals,
    HandleGetAllGoals,
    HandleGetGoalById,
    HandleSaveGoal,
    HandleAddGoalCheckIn,
    HandleScoreGoal,
    HandleDeleteGoal,
    HandleGoalProgressSummary,
} from '../controllers/Goal.controller.js'

const router = express.Router()

// Goals are part of the Performance module, so they reuse APPRAISAL_VIEW / APPRAISAL_MANAGE
// rather than introducing a parallel GOAL_* key pair — an org that granted someone the
// appraisal module already meant to grant them its goals.
const appraisalView = authorizeOrRole('APPRAISAL_VIEW', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin')

// Guards for the mixed-audience routes below. Manager/Employee pass on their ROLE — their
// reach is then narrowed to their team / themselves by canManageGoalsFor() in the handler —
// while HR and Admin must actually hold the permission. Without these, any HR in org scope
// could write goals for anyone regardless of what they were granted.
const selfTeamOrView   = authorizeOrRole('APPRAISAL_VIEW',   'Manager', 'Employee')
const selfTeamOrManage = authorizeOrRole('APPRAISAL_MANAGE', 'Manager', 'Employee')

// ─── Employee (self-service) ──────────────────────────────────────────────────
// GET /api/v1/goal/my                    → own goals
// GET /api/v1/goal/for-cycle/:cycleId    → own goals scored under one appraisal cycle
router.get('/my',                   VerifyEmployeeOrHRSelfToken, HandleGetMyGoals)
router.get('/for-cycle/:cycleId',   VerifyEmployeeOrHRSelfToken, HandleGetMyGoalsForCycle)

// ─── Manager ──────────────────────────────────────────────────────────────────
// GET /api/v1/goal/my-team               → resolved team's goals
router.get('/my-team',              VerifyEmployeeToken, RoleAuthorization('Manager'), HandleGetMyTeamGoals)

// ─── HR / Admin ───────────────────────────────────────────────────────────────
// GET /api/v1/goal/all                   → every goal in org scope (paginated + search)
// GET /api/v1/goal/reports/progress-summary
router.get('/all',                        VerifyHRorAdminToken, appraisalView, HandleGetAllGoals)
router.get('/reports/progress-summary',   VerifyHRorAdminToken, appraisalView, HandleGoalProgressSummary)

// ─── Mixed-audience (self / manager / HR all legitimately act here) ───────────
// The three-tier check lives in the handler (canManageGoalsFor) rather than as route
// middleware, because no single middleware expresses "self OR my team OR my org" — the
// same shape the Appraisal module already uses for /reports/employee-history.
// Only /save is org-feature gated: it is the create entry point. Turning the module off
// must not strand goals already in flight (API_ARCHITECTURE.md §7).
router.get('/one/:id',        VerifyAnyAuthenticatedUser, selfTeamOrView,   HandleGetGoalById)
router.post('/save',          VerifyAnyAuthenticatedUser, selfTeamOrManage, requireOrgFeature('appraisalModuleEnabled'), HandleSaveGoal)
router.post('/check-in',      VerifyAnyAuthenticatedUser, selfTeamOrManage, HandleAddGoalCheckIn)
router.post('/score',         VerifyAnyAuthenticatedUser, selfTeamOrManage, HandleScoreGoal)
router.delete('/delete/:id',  VerifyAnyAuthenticatedUser, selfTeamOrManage, HandleDeleteGoal)

export default router
