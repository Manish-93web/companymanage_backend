import express from 'express';
import {
    HandleListCandidates,
    HandleGetCandidate,
    HandleUpdateCandidate,
} from '../controllers/Candidate.controller.js';
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js';
import { authorize } from '../middlewares/authorizePermission.js';
import { requirePlanFeature } from '../middlewares/requirePlanFeature.js';

const router = express.Router();

router.use(VerifyHRorAdminToken, requirePlanFeature('recruitmentEnabled'));

router.get('/',    authorize('RECRUIT_VIEW'),             HandleListCandidates);
router.get('/:id', authorize('RECRUIT_VIEW'),              HandleGetCandidate);
router.patch('/:id', authorize('RECRUIT_PIPELINE_MANAGE'), HandleUpdateCandidate);

export default router;
