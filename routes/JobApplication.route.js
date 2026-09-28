import express from 'express';
import {
    HandleListApplications,
    HandleGetApplicationsForJob,
    HandleGetApplication,
    HandleUpdateApplicationStatus,
    HandleAddInternalNote,
    HandleSendOffer,
    HandleBulkApplicationStatus,
    HandleAddCandidate,
    HandleBulkAddCandidates,
} from '../controllers/JobApplication.controller.js';
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js';
import { authorize } from '../middlewares/authorizePermission.js';
import { requirePlanFeature } from '../middlewares/requirePlanFeature.js';

const router = express.Router();

// Gate the whole recruitment module by the tenant's plan entitlement.
router.use(VerifyHRorAdminToken, requirePlanFeature('recruitmentEnabled'));

router.patch('/bulk/status', authorize('RECRUIT_PIPELINE_MANAGE', { allowHRLegacyFallback: false }), HandleBulkApplicationStatus);
router.post('/bulk-add',     authorize('RECRUIT_PIPELINE_MANAGE', { allowHRLegacyFallback: false }), HandleBulkAddCandidates);

router.post('/',            authorize('RECRUIT_PIPELINE_MANAGE', { allowHRLegacyFallback: false }), HandleAddCandidate);
router.get('/',             authorize('RECRUIT_VIEW', { allowHRLegacyFallback: false }), HandleListApplications);
router.get('/job/:jobId',   authorize('RECRUIT_VIEW', { allowHRLegacyFallback: false }), HandleGetApplicationsForJob);
router.get('/:id',          authorize('RECRUIT_VIEW', { allowHRLegacyFallback: false }), HandleGetApplication);

router.patch('/:id/status', authorize('RECRUIT_PIPELINE_MANAGE', { allowHRLegacyFallback: false }), HandleUpdateApplicationStatus);
router.post('/:id/notes',   authorize('RECRUIT_PIPELINE_MANAGE', { allowHRLegacyFallback: false }), HandleAddInternalNote);
router.post('/:id/offer',   authorize('RECRUIT_PIPELINE_MANAGE', { allowHRLegacyFallback: false }), HandleSendOffer);

export default router;
