import express from 'express'
import {
    VerifyHRorAdminToken,
    VerifyEmployeeToken
} from '../middlewares/Auth.middleware.js'
import { authorizeOrRole } from '../middlewares/authorizePermission.js'
import { requireOrgFeature } from '../middlewares/requireOrgFeature.js'
import {
    HandleGetKudosWall,
    HandleGetMyKudos,
    HandleGetGivenKudos,
    HandleGetKudosValues,
    HandleGetAllKudos,
    HandleKudosSummary,
    HandleSaveKudos,
    HandleReactToKudos,
    HandleDeleteKudos,
    HandleModerateKudos,
} from '../controllers/Kudos.controller.js'

const router = express.Router()

// HR-tier moderation and reporting reuse APPRAISAL_VIEW / APPRAISAL_MANAGE rather than
// introducing a new key pair — the same call Phase B made for Goals, and it means zero
// permission-registry migration. Consequence worth knowing: an org that has not granted
// anyone the Performance module has no one who can moderate the wall. Employees are
// unaffected: the wall itself needs no permission at all.
const kudosView   = authorizeOrRole('APPRAISAL_VIEW',   'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin')
const kudosManage = authorizeOrRole('APPRAISAL_MANAGE', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin')

// ─── Everyone (employee-facing wall) ──────────────────────────────────────────
// Gated on VerifyEmployeeToken ALONE, with no permission: recognition that only some
// employees may give is not recognition. Every handler is hard-scoped to req.ORGID or
// req.EMid, so the reach is the caller's own organization / own posts.
// GET  /api/v1/kudos/wall     → the organization's feed
// GET  /api/v1/kudos/my       → kudos I received
// GET  /api/v1/kudos/given    → kudos I gave (includes my own hidden posts + the reason)
// GET  /api/v1/kudos/values   → values already used in this org, for the picker
router.get('/wall',   VerifyEmployeeToken, HandleGetKudosWall)
router.get('/my',     VerifyEmployeeToken, HandleGetMyKudos)
router.get('/given',  VerifyEmployeeToken, HandleGetGivenKudos)
router.get('/values', VerifyEmployeeToken, HandleGetKudosValues)

// Only /save is org-feature gated: it is the create entry point, and turning the module off
// must not hide recognition people already gave (API_ARCHITECTURE.md §7).
router.post('/save',         VerifyEmployeeToken, requireOrgFeature('appraisalModuleEnabled'), HandleSaveKudos)
router.post('/react',        VerifyEmployeeToken, HandleReactToKudos)
router.delete('/delete/:id', VerifyEmployeeToken, HandleDeleteKudos)

// ─── HR / Admin (moderation + reporting) ──────────────────────────────────────
router.get('/all',             VerifyHRorAdminToken, kudosView,   HandleGetAllKudos)
router.get('/reports/summary', VerifyHRorAdminToken, kudosView,   HandleKudosSummary)
router.post('/moderate',       VerifyHRorAdminToken, kudosManage, HandleModerateKudos)

export default router
