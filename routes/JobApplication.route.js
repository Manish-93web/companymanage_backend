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

router.patch('/bulk/status', authorize('RECRUIT_PIPELINE_MANAGE'), HandleBulkApplicationStatus);
router.post('/bulk-add',     authorize('RECRUIT_PIPELINE_MANAGE'), HandleBulkAddCandidates);

router.post('/',            authorize('RECRUIT_PIPELINE_MANAGE'), HandleAddCandidate);
router.get('/',             authorize('RECRUIT_VIEW'), HandleListApplications);
router.get('/job/:jobId',   authorize('RECRUIT_VIEW'), HandleGetApplicationsForJob);
router.get('/:id',          authorize('RECRUIT_VIEW'), HandleGetApplication);

router.patch('/:id/status', authorize('RECRUIT_PIPELINE_MANAGE'), HandleUpdateApplicationStatus);
router.post('/:id/notes',   authorize('RECRUIT_PIPELINE_MANAGE'), HandleAddInternalNote);
router.post('/:id/offer',   authorize('RECRUIT_PIPELINE_MANAGE'), HandleSendOffer);

export default router;
