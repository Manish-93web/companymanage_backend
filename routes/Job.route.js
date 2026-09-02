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
router.get('/dashboard/summary',   authorize('RECRUIT_VIEW'), HandleGetDashboardSummary);
router.get('/dashboard/analytics', authorize('RECRUIT_VIEW'), HandleGetRecruitmentAnalytics);

// Recruitment settings (job code format, default recruiters, notifications)
router.get('/recruitment-settings', authorize('RECRUIT_MANAGE_TEAM'), HandleGetRecruitmentSettings);
router.put('/recruitment-settings', authorize('RECRUIT_MANAGE_TEAM'), HandleUpdateRecruitmentSettings);

// Bulk + import (static paths — must precede /:id)
router.post('/import',        authorize('RECRUIT_CREATE'), HandleImportJobs);
router.patch('/bulk/status',  authorize('RECRUIT_EDIT'),   HandleBulkJobAction);
router.delete('/bulk',        authorize('RECRUIT_DELETE'), HandleBulkDeleteJobs);

router.get('/',             authorize('RECRUIT_VIEW'),   HandleGetJobs);
router.post('/',            authorize('RECRUIT_CREATE'), HandleCreateJob);

router.get('/:id',          authorize('RECRUIT_VIEW'),   HandleGetJob);
router.put('/:id',          authorize('RECRUIT_EDIT'),   HandleUpdateJob);
router.patch('/:id/status', authorize('RECRUIT_EDIT'),   HandleChangeJobStatus);
router.delete('/:id',       authorize('RECRUIT_DELETE'), HandleDeleteJob);

// Requisition approval workflow
router.patch('/:id/submit',  authorize('RECRUIT_EDIT'),    HandleSubmitForApproval);
router.patch('/:id/approve', authorize('RECRUIT_APPROVE'), HandleApproveJob);
router.patch('/:id/reject',  authorize('RECRUIT_APPROVE'), HandleRejectJob);

export default router;
