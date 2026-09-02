import express from 'express';
import {
    HandleListChallans,
    HandleCreateChallan,
    HandleUpdateChallan,
    HandleDeleteChallan,
} from '../controllers/TDSChallan.controller.js';
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js';
import { authorizeOrRole } from '../middlewares/authorizePermission.js';

const router = express.Router();
// Keeps every prior HR/Admin role by role-match; additionally admits TDS_FILING_MANAGE holders
// (e.g. an elevated employee such as an Accounts Executive).
const allowed = authorizeOrRole('TDS_FILING_MANAGE', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin');

router.get('/',       VerifyHRorAdminToken, allowed, HandleListChallans);
router.post('/',      VerifyHRorAdminToken, allowed, HandleCreateChallan);
router.put('/:id',    VerifyHRorAdminToken, allowed, HandleUpdateChallan);
router.delete('/:id', VerifyHRorAdminToken, allowed, HandleDeleteChallan);

export default router;
