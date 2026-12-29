import express from 'express'
import {
    VerifyHRorAdminToken,
    VerifyEmployeeOrHRSelfToken,
    VerifyAnyAuthenticatedUser,
} from '../middlewares/Auth.middleware.js'
import { authorize } from '../middlewares/authorizePermission.js'
import { requireOrgFeature } from '../middlewares/requireOrgFeature.js'
import {
    HandleGetAssetCategories,
    HandleUpsertAssetCategory,
    HandleSaveAsset,
    HandleRetireAsset,
    HandleListAssets,
    HandleGetAssetSummary,
    HandleGetAsset,
    HandleAssignAsset,
    HandleReturnAsset,
    HandleTransferAsset,
    HandleExchangeAsset,
    HandleListAssetAssignments,
    HandleUpdateAssetRecovery,
    HandleMyAssets,
    HandleAcknowledgeAssignment,
} from '../controllers/Asset.controller.js'

const router = express.Router()

// A brand-new module — go straight to authorize('<KEY>'), no authorizeOrRole role-list bridge
// (same reasoning as Grievance.route.js — no existing roles to preserve on a new route).
const assetView = authorize('ASSET_VIEW', { allowHRLegacyFallback: false })
const assetManage = authorize('ASSET_MANAGE', { allowHRLegacyFallback: false })

// ─── Employee (self-service) ───────────────────────────────────────────────────
router.get('/my', VerifyEmployeeOrHRSelfToken, HandleMyAssets)
router.post('/my/:assignmentID/acknowledge', VerifyEmployeeOrHRSelfToken, HandleAcknowledgeAssignment)

// ─── Config — read: any authenticated caller; write: ASSET_MANAGE ─────────────
router.get('/config/categories', VerifyAnyAuthenticatedUser, HandleGetAssetCategories)
router.put('/config/categories/:code', VerifyHRorAdminToken, assetManage, HandleUpsertAssetCategory)

// ─── Handler-facing (HR / Admin / a permitted Employee) ────────────────────────
// Registered BEFORE the generic '/:id' routes below — Express matches by registration order.
router.get('/list', VerifyHRorAdminToken, assetView, HandleListAssets)
router.get('/summary', VerifyHRorAdminToken, assetView, HandleGetAssetSummary)
router.get('/assignments', VerifyHRorAdminToken, assetView, HandleListAssetAssignments)
router.patch('/assignments/:id/recovery', VerifyHRorAdminToken, assetManage, HandleUpdateAssetRecovery)
// Single Create/Update API (feedback_single_upsert_api_not_separate_create_update) — `id` in
// the body decides create vs update inside HandleSaveAsset itself, never two separate routes.
router.post('/save', VerifyHRorAdminToken, assetManage, requireOrgFeature('assetModuleEnabled'), HandleSaveAsset)
router.get('/:id', VerifyHRorAdminToken, assetView, HandleGetAsset)
router.patch('/:id/retire', VerifyHRorAdminToken, assetManage, HandleRetireAsset)
router.post('/:id/assign', VerifyHRorAdminToken, assetManage, HandleAssignAsset)
router.post('/:id/return', VerifyHRorAdminToken, assetManage, HandleReturnAsset)
router.post('/:id/transfer', VerifyHRorAdminToken, assetManage, HandleTransferAsset)
router.post('/:id/exchange', VerifyHRorAdminToken, assetManage, HandleExchangeAsset)

export default router
