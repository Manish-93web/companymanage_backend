import express from 'express';
import {
    HandleScheduleInterview,
    HandleGetInterviewsForApplication,
    HandleListInterviews,
    HandleUpdateInterview,
    HandleSubmitFeedback,
} from '../controllers/Interview.controller.js';
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js';
import { authorize } from '../middlewares/authorizePermission.js';
import { requirePlanFeature } from '../middlewares/requirePlanFeature.js';

const router = express.Router();

router.use(VerifyHRorAdminToken, requirePlanFeature('recruitmentEnabled'));

router.get('/',                          authorize('RECRUIT_VIEW', { allowHRLegacyFallback: false }),            HandleListInterviews);
router.get('/application/:applicationId', authorize('RECRUIT_VIEW', { allowHRLegacyFallback: false }),           HandleGetInterviewsForApplication);
router.post('/',                         authorize('RECRUIT_PIPELINE_MANAGE', { allowHRLegacyFallback: false }), HandleScheduleInterview);
router.patch('/:id',                     authorize('RECRUIT_PIPELINE_MANAGE', { allowHRLegacyFallback: false }), HandleUpdateInterview);
router.post('/:id/feedback',             authorize('RECRUIT_PIPELINE_MANAGE', { allowHRLegacyFallback: false }), HandleSubmitFeedback);

export default router;
