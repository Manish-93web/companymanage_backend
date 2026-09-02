import express from 'express';
import {
    HandleGetCompany,
    HandleGetPublicJobs,
    HandleGetPublicJob,
    HandleRequestOtp,
    HandleVerifyOtp,
    HandleApply,
    HandleTrack,
    HandleGetOffer,
    HandleRespondOffer,
} from '../controllers/Careers.controller.js';
import { resumeUpload } from '../middlewares/upload.middleware.js';
import { withTenantAcrossUpload } from '../middlewares/tenantUpload.middleware.js';

// PUBLIC — no auth. Tenant DB resolved from X-Tenant-Code (resolveTenantDb).
// Every endpoint is scoped by :orgId so jobs never leak across orgs/tenants.
const router = express.Router();

router.get('/:orgId/company',         HandleGetCompany);
router.get('/:orgId/jobs',            HandleGetPublicJobs);
router.get('/:orgId/jobs/:jobId',     HandleGetPublicJob);
router.post('/:orgId/otp/request',    HandleRequestOtp);
router.post('/:orgId/otp/verify',     HandleVerifyOtp);
router.post('/:orgId/apply',          withTenantAcrossUpload(resumeUpload.single('resume')), HandleApply);
router.get('/:orgId/track',           HandleTrack);
router.get('/:orgId/offer/:applicationId',          HandleGetOffer);
router.post('/:orgId/offer/:applicationId/respond', HandleRespondOffer);

export default router;
