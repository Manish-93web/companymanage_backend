import express from 'express';
import {
    HandleGetPlans, HandleGetPlanRegistry, HandleCreatePlan,
    HandleUpdatePlan, HandleDeletePlan, HandleGetOrgUsage
} from '../controllers/Plan.controller.js';
import { VerifyAdminToken } from '../middlewares/Auth.middleware.js';

const router = express.Router();

// Digital BrandAI super-admin only — the subscription plan catalog (features, quotas, tiers).
router.use(VerifyAdminToken);

router.get('/registry', HandleGetPlanRegistry);
router.get('/usage/:organizationID', HandleGetOrgUsage);
router.get('/', HandleGetPlans);
router.post('/', HandleCreatePlan);
router.patch('/:id', HandleUpdatePlan);
router.delete('/:id', HandleDeletePlan);

export default router;
