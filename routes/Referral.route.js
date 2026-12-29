import express from 'express';
import {
    HandleListReferralJobs,
    HandleReferCandidate,
    HandleGetMyReferrals,
} from '../controllers/Referral.controller.js';
import { VerifyEmployeeOrHRSelfToken } from '../middlewares/Auth.middleware.js';
import { requirePlanFeature } from '../middlewares/requirePlanFeature.js';
import { resumeUpload } from '../middlewares/upload.middleware.js';
import { withTenantAcrossUpload } from '../middlewares/tenantUpload.middleware.js';

const router = express.Router();

// Employee self-service — any logged-in employee, no RECRUIT_* permission needed.
router.use(VerifyEmployeeOrHRSelfToken, requirePlanFeature('recruitmentEnabled'));

router.get('/jobs', HandleListReferralJobs);
router.get('/my',   HandleGetMyReferrals);
router.post('/',    withTenantAcrossUpload(resumeUpload.single('resume')), HandleReferCandidate);

export default router;
