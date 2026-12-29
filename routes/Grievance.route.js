import express from 'express'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import {
    VerifyHRorAdminToken,
    VerifyEmployeeOrHRSelfToken,
    VerifyAnyAuthenticatedUser,
} from '../middlewares/Auth.middleware.js'
import { authorize } from '../middlewares/authorizePermission.js'
import { requireOrgFeature } from '../middlewares/requireOrgFeature.js'
import {
    HandleRaiseGrievance,
    HandleMyGrievances,
    HandleMyGrievanceDetail,
    HandleMyGrievanceComment,
    HandleGetAnonymousGrievance,
    HandleAnonymousGrievanceComment,
    HandleWithdrawGrievance,
    HandleGrievanceFeedback,
    HandleEditGrievance,
    HandleListGrievances,
    HandleExportGrievances,
    HandleGetGrievanceSummary,
    HandleGetGrievance,
    HandleAssignGrievance,
    HandleUpdateGrievanceStatus,
    HandleEscalateGrievance,
    HandleReopenGrievance,
    HandleAddGrievanceComment,
    HandleGetGrievanceCategories,
    HandleUpsertGrievanceCategory,
    HandleImportGrievanceRecords,
} from '../controllers/Grievance.controller.js'

const router = express.Router()

// A brand-new module — go straight to authorize('<KEY>'), no authorizeOrRole role-list bridge
// (that bridge exists only to widen an EXISTING route without breaking current roles; there
// are no existing roles here to preserve). Every confidential-capable route (anything that can
// touch an isConfidential case) passes { allowHRLegacyFallback: false } — the default `true`
// would wave through any HR-type login with no PermissionAssignment at all, exactly the narrow
// gate case GRIEVANCE_MODULE_PLAN.md §5 calls out.
const grievanceView = authorize('GRIEVANCE_VIEW', { allowHRLegacyFallback: false })
const grievanceManage = authorize('GRIEVANCE_MANAGE', { allowHRLegacyFallback: false })

// §4.3 anonymity — the access code IS the authorization (a 160-bit random value, nothing to
// brute-force in practice), but these two routes are reachable with NO employee/HR/Admin token
// at all, so they get their own rate limit same as EmployeeAuth.route.js's loginLimiter — keyed
// by IP, since there is no email/identifier to key on for a genuinely anonymous caller.
const anonymousAccessLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    keyGenerator: ipKeyGenerator,
    message: { success: false, message: 'Too many requests. Please try again later.' },
    standardHeaders: true,
    legacyHeaders: false,
})

// ─── Employee (self-service) ───────────────────────────────────────────────────
router.post('/raise', VerifyEmployeeOrHRSelfToken, requireOrgFeature('grievanceModuleEnabled'), HandleRaiseGrievance)
router.get('/my', VerifyEmployeeOrHRSelfToken, HandleMyGrievances)
router.get('/my/:id', VerifyEmployeeOrHRSelfToken, HandleMyGrievanceDetail)
router.post('/my/:id/comment', VerifyEmployeeOrHRSelfToken, HandleMyGrievanceComment)
router.patch('/my/:id/withdraw', VerifyEmployeeOrHRSelfToken, HandleWithdrawGrievance)
router.post('/my/:id/feedback', VerifyEmployeeOrHRSelfToken, HandleGrievanceFeedback)
router.patch('/my/:id/edit', VerifyEmployeeOrHRSelfToken, HandleEditGrievance)

// ─── Anonymous self-service (§4.3) — deliberately NO auth middleware; the access code itself
// is the credential. Registered here, before /config and the handler-facing routes below, so
// Express's registration-order matching can never confuse '/anonymous/:accessCode' with the
// generic '/:id' shape further down.
router.get('/anonymous/:accessCode', anonymousAccessLimiter, HandleGetAnonymousGrievance)
router.post('/anonymous/:accessCode/comment', anonymousAccessLimiter, HandleAnonymousGrievanceComment)

// ─── Config ─────────────────────────────────────────────────────────────────────
// Read: any authenticated caller (an Employee needs this to see the SLA promise before
// submitting). Write: GRIEVANCE_CONFIG only, narrow gate per §5.
router.get('/config/categories', VerifyAnyAuthenticatedUser, HandleGetGrievanceCategories)
router.put('/config/categories/:code', VerifyHRorAdminToken, authorize('GRIEVANCE_CONFIG', { allowHRLegacyFallback: false }), HandleUpsertGrievanceCategory)

// ─── Handler-facing (HR / Admin / a permitted Employee) ────────────────────────
// Registered BEFORE the generic '/:id' routes below — Express matches by registration order,
// and '/list'/'/export'/'/summary' are the same single path-segment shape as '/:id'.
router.get('/list', VerifyHRorAdminToken, grievanceView, HandleListGrievances)
router.get('/export', VerifyHRorAdminToken, grievanceView, HandleExportGrievances)
// Historical/legacy case migration (GRIEVANCE_FRONTEND_API_BUILD_PLAN.md §6) — gated
// GRIEVANCE_MANAGE, same tier as assign/escalate/reopen, not GRIEVANCE_CONFIG (this creates
// case RECORDS, not category config).
router.post('/import', VerifyHRorAdminToken, grievanceManage, HandleImportGrievanceRecords)
router.get('/summary', VerifyHRorAdminToken, grievanceView, HandleGetGrievanceSummary)
router.get('/:id', VerifyHRorAdminToken, grievanceView, HandleGetGrievance)
router.patch('/:id/assign', VerifyHRorAdminToken, grievanceManage, HandleAssignGrievance)
router.patch('/:id/status', VerifyHRorAdminToken, grievanceManage, HandleUpdateGrievanceStatus)
router.patch('/:id/escalate', VerifyHRorAdminToken, grievanceManage, HandleEscalateGrievance)
router.patch('/:id/reopen', VerifyHRorAdminToken, grievanceManage, HandleReopenGrievance)
router.post('/:id/comment', VerifyHRorAdminToken, grievanceView, HandleAddGrievanceComment)

export default router
