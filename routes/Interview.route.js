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

router.get('/',                          authorize('RECRUIT_VIEW'),            HandleListInterviews);
router.get('/application/:applicationId', authorize('RECRUIT_VIEW'),           HandleGetInterviewsForApplication);
router.post('/',                         authorize('RECRUIT_PIPELINE_MANAGE'), HandleScheduleInterview);
router.patch('/:id',                     authorize('RECRUIT_PIPELINE_MANAGE'), HandleUpdateInterview);
router.post('/:id/feedback',             authorize('RECRUIT_PIPELINE_MANAGE'), HandleSubmitFeedback);

export default router;
