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
    HandleGetMyPIPs,
    HandleAcknowledgePIP,
    HandleGetTeamPIPs,
    HandleGetAllPIPs,
    HandleGetPIPById,
    HandleSavePIP,
    HandleAddPIPCheckIn,
    HandleUpdatePIPObjective,
    HandleClosePIP,
    HandleDeletePIP,
    HandlePIPSummary,
} from '../controllers/PIP.controller.js'

const router = express.Router()

// PIP is part of the Performance module, so it reuses APPRAISAL_VIEW / APPRAISAL_MANAGE
// rather than introducing a parallel key pair — same reasoning as Goals and 360°.
const appraisalView = authorizeOrRole('APPRAISAL_VIEW', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin')

// Mixed-audience guards. Manager passes on their ROLE and is narrowed to their own team by
// canManagePIPFor() in the handler; HR and Admin must actually hold the permission. Without
// these, any HR in org scope could open and close improvement plans holding only
// APPRAISAL_VIEW — the §5b-i finding #13 trap (ROLES_AND_PERMISSIONS.md §9.2).
const teamOrView   = authorizeOrRole('APPRAISAL_VIEW',   'Manager', 'Employee')
const teamOrManage = authorizeOrRole('APPRAISAL_MANAGE', 'Manager')

// ─── Employee (self-service) ──────────────────────────────────────────────────
// GET  /api/v1/pip/my           → own plans (Draft plans are never returned)
// POST /api/v1/pip/acknowledge  → confirm the plan was discussed with them
// Gated on VerifyEmployeeToken ALONE: acknowledging your own plan cannot require a
// Performance-module permission you will never be granted. Both handlers hard-scope to
// req.EMid.
router.get('/my',          VerifyEmployeeOrHRSelfToken, HandleGetMyPIPs)
router.post('/acknowledge', VerifyEmployeeOrHRSelfToken, HandleAcknowledgePIP)

// ─── Manager ──────────────────────────────────────────────────────────────────
router.get('/my-team',     VerifyEmployeeToken, RoleAuthorization('Manager'), HandleGetTeamPIPs)

// ─── HR / Admin ───────────────────────────────────────────────────────────────
router.get('/all',              VerifyHRorAdminToken, appraisalView, HandleGetAllPIPs)
router.get('/reports/summary',  VerifyHRorAdminToken, appraisalView, HandlePIPSummary)

// ─── Mixed audience (subject reads / their manager and HR write) ─────────────
// Only /save is org-feature gated: it is the create entry point, and turning the module off
// must not strand plans already running (API_ARCHITECTURE.md §7).
router.get('/one/:id',          VerifyAnyAuthenticatedUser, teamOrView,   HandleGetPIPById)
router.post('/save',            VerifyAnyAuthenticatedUser, teamOrManage, requireOrgFeature('appraisalModuleEnabled'), HandleSavePIP)
router.post('/check-in',        VerifyAnyAuthenticatedUser, teamOrManage, HandleAddPIPCheckIn)
router.post('/update-objective', VerifyAnyAuthenticatedUser, teamOrManage, HandleUpdatePIPObjective)
router.post('/close',           VerifyAnyAuthenticatedUser, teamOrManage, HandleClosePIP)
router.delete('/delete/:id',    VerifyAnyAuthenticatedUser, teamOrManage, HandleDeletePIP)

export default router
