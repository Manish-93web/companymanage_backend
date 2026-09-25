import express from 'express'
import {
    VerifyHRorAdminToken,
    VerifyEmployeeToken,
    VerifyAnyAuthenticatedUser
} from '../middlewares/Auth.middleware.js'
import { authorizeOrRole } from '../middlewares/authorizePermission.js'
import { requireOrgFeature } from '../middlewares/requireOrgFeature.js'
import {
    HandleNominateReviewers,
    HandleDeletePeerReview,
    HandleGetMyPendingReviews,
    HandleGetPeerReviewById,
    HandleSubmitPeerReview,
    HandleDeclinePeerReview,
    HandleGetPeerReviewsForAppraisal,
    HandleGetAllPeerReviews,
} from '../controllers/PeerReview.controller.js'

const router = express.Router()

// 360° review is part of the Performance module, so it reuses APPRAISAL_VIEW /
// APPRAISAL_MANAGE rather than introducing a parallel key pair — same reasoning as Goals.
const appraisalView = authorizeOrRole('APPRAISAL_VIEW', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin')

// Mixed-audience guards. Manager passes on their ROLE and is then narrowed to their own
// team by canManageReviewersFor() in the handler, while HR and Admin must actually hold
// the permission. Without these, any HR in org scope could nominate and remove reviewers
// holding only APPRAISAL_VIEW — the §5b-i finding #13 trap, which this module must not
// reintroduce (ROLES_AND_PERMISSIONS.md §9.2).
const teamOrView   = authorizeOrRole('APPRAISAL_VIEW',   'Manager', 'Employee')
const teamOrManage = authorizeOrRole('APPRAISAL_MANAGE', 'Manager')

// ─── The reviewer's own queue ─────────────────────────────────────────────────
// Deliberately gated on VerifyEmployeeToken ALONE, with no appraisal permission: ANY
// employee can be asked to review a colleague, and requiring a Performance-module
// permission to answer an invitation you were sent would make 360° unusable. Each handler
// hard-scopes to `reviewerID === req.EMid`, so the reach is one person's own invitations.
// GET  /api/v1/peer-review/my-pending   → invitations addressed to me
// GET  /api/v1/peer-review/one/:id      → one review form (mine only)
// POST /api/v1/peer-review/submit       → submit / re-edit my review
// POST /api/v1/peer-review/decline      → decline an invitation
router.get('/my-pending', VerifyEmployeeToken, HandleGetMyPendingReviews)
router.get('/one/:id',    VerifyEmployeeToken, HandleGetPeerReviewById)
router.post('/submit',    VerifyEmployeeToken, HandleSubmitPeerReview)
router.post('/decline',   VerifyEmployeeToken, HandleDeclinePeerReview)

// ─── HR / Admin ───────────────────────────────────────────────────────────────
// GET /api/v1/peer-review/all → every 360° review in org scope (paginated + search)
router.get('/all', VerifyHRorAdminToken, appraisalView, HandleGetAllPeerReviews)

// ─── Mixed audience (subject / their manager / HR all legitimately act here) ──
// The tier check lives in the handler (canViewReviewsFor / canManageReviewersFor) because
// no single middleware expresses "me OR my team OR my org".
// Only /nominate is org-feature gated: it is the create entry point, and turning the module
// off must not strand reviews already in flight (API_ARCHITECTURE.md §7).
router.get('/for-appraisal',  VerifyAnyAuthenticatedUser, teamOrView,   HandleGetPeerReviewsForAppraisal)
router.post('/nominate',      VerifyAnyAuthenticatedUser, teamOrManage, requireOrgFeature('appraisalModuleEnabled'), HandleNominateReviewers)
router.delete('/delete/:id',  VerifyAnyAuthenticatedUser, teamOrManage, HandleDeletePeerReview)

export default router
