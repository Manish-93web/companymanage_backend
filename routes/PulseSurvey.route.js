import express from 'express'
import {
    VerifyHRorAdminToken,
    VerifyEmployeeToken
} from '../middlewares/Auth.middleware.js'
import { authorizeOrRole } from '../middlewares/authorizePermission.js'
import { requireOrgFeature } from '../middlewares/requireOrgFeature.js'
import {
    HandleGetAllSurveys,
    HandleSaveSurvey,
    HandleActivateSurvey,
    HandleCloseSurvey,
    HandleDeleteSurvey,
    HandleGetSurveyResults,
    HandleGetMySurveys,
    HandleSubmitResponse,
} from '../controllers/PulseSurvey.controller.js'

const router = express.Router()

// Reuses APPRAISAL_VIEW / APPRAISAL_MANAGE rather than a new key pair — same call Phase B
// made for Goals, and it means zero permission-registry migration.
const surveyView   = authorizeOrRole('APPRAISAL_VIEW',   'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin')
const surveyManage = authorizeOrRole('APPRAISAL_MANAGE', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin')

// ─── Employee ─────────────────────────────────────────────────────────────────
// Gated on VerifyEmployeeToken ALONE: a survey only some employees are permitted to answer
// measures the permission, not the engagement. Both handlers hard-scope to the caller and
// their audience match.
// GET  /api/v1/pulse-survey/my-pending → active surveys addressed to me
// POST /api/v1/pulse-survey/respond    → submit my answers (once)
router.get('/my-pending', VerifyEmployeeToken, HandleGetMySurveys)
router.post('/respond',   VerifyEmployeeToken, HandleSubmitResponse)

// ─── HR / Admin ───────────────────────────────────────────────────────────────
// Only /save is org-feature gated: it is the create entry point, and turning the module off
// must not orphan surveys already collecting responses (API_ARCHITECTURE.md §7).
router.get('/all',            VerifyHRorAdminToken, surveyView,   HandleGetAllSurveys)
router.get('/results/:id',    VerifyHRorAdminToken, surveyView,   HandleGetSurveyResults)
router.post('/save',          VerifyHRorAdminToken, surveyManage, requireOrgFeature('appraisalModuleEnabled'), HandleSaveSurvey)
router.post('/activate/:id',  VerifyHRorAdminToken, surveyManage, HandleActivateSurvey)
router.post('/close/:id',     VerifyHRorAdminToken, surveyManage, HandleCloseSurvey)
router.delete('/delete/:id',  VerifyHRorAdminToken, surveyManage, HandleDeleteSurvey)

export default router
