import express from 'express';
import {
    HandleCreateJob,
    HandleGetJobs,
    HandleGetJob,
    HandleUpdateJob,
    HandleChangeJobStatus,
    HandleDeleteJob,
    HandleGetDashboardSummary,
    HandleGetRecruitmentAnalytics,
    HandleGetRecruitmentSettings,
    HandleUpdateRecruitmentSettings,
    HandleSubmitForApproval,
    HandleApproveJob,
    HandleRejectJob,
    HandleImportJobs,
    HandleBulkJobAction,
    HandleBulkDeleteJobs,
} from '../controllers/Job.controller.js';
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js';
import { authorize } from '../middlewares/authorizePermission.js';
import { requirePlanFeature } from '../middlewares/requirePlanFeature.js';

const router = express.Router();

// Gate the whole recruitment module by the tenant's plan entitlement.
router.use(VerifyHRorAdminToken, requirePlanFeature('recruitmentEnabled'));

// Auth + plan-gate already applied via router.use above.
// Static paths before /:id
router.get('/dashboard/summary',   authorize('RECRUIT_VIEW', { allowHRLegacyFallback: false }), HandleGetDashboardSummary);
router.get('/dashboard/analytics', authorize('RECRUIT_VIEW', { allowHRLegacyFallback: false }), HandleGetRecruitmentAnalytics);

// Recruitment settings (job code format, default recruiters, notifications)
router.get('/recruitment-settings', authorize('RECRUIT_MANAGE_TEAM', { allowHRLegacyFallback: false }), HandleGetRecruitmentSettings);
router.put('/recruitment-settings', authorize('RECRUIT_MANAGE_TEAM', { allowHRLegacyFallback: false }), HandleUpdateRecruitmentSettings);

// Bulk + import (static paths — must precede /:id)
router.post('/import',        authorize('RECRUIT_CREATE', { allowHRLegacyFallback: false }), HandleImportJobs);
router.patch('/bulk/status',  authorize('RECRUIT_EDIT', { allowHRLegacyFallback: false }),   HandleBulkJobAction);
router.delete('/bulk',        authorize('RECRUIT_DELETE', { allowHRLegacyFallback: false }), HandleBulkDeleteJobs);

router.get('/',             authorize('RECRUIT_VIEW', { allowHRLegacyFallback: false }),   HandleGetJobs);
router.post('/',            authorize('RECRUIT_CREATE', { allowHRLegacyFallback: false }), HandleCreateJob);

router.get('/:id',          authorize('RECRUIT_VIEW', { allowHRLegacyFallback: false }),   HandleGetJob);
router.put('/:id',          authorize('RECRUIT_EDIT', { allowHRLegacyFallback: false }),   HandleUpdateJob);
router.patch('/:id/status', authorize('RECRUIT_EDIT', { allowHRLegacyFallback: false }),   HandleChangeJobStatus);
router.delete('/:id',       authorize('RECRUIT_DELETE', { allowHRLegacyFallback: false }), HandleDeleteJob);

// Requisition approval workflow
router.patch('/:id/submit',  authorize('RECRUIT_EDIT', { allowHRLegacyFallback: false }),    HandleSubmitForApproval);
router.patch('/:id/approve', authorize('RECRUIT_APPROVE', { allowHRLegacyFallback: false }), HandleApproveJob);
router.patch('/:id/reject',  authorize('RECRUIT_APPROVE', { allowHRLegacyFallback: false }), HandleRejectJob);

export default router;
