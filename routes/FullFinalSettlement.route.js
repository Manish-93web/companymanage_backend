import express from 'express';
import {
    HandleCalculateFFS,
    HandleGetFFSByResignation,
    HandleGetAllFFS,
    HandleUpdateFFS,
    HandleSubmitFFSForApproval,
    HandleApproveFFS,
    HandleMarkFFSPaid,
    HandleHoldFFS,
    HandleEmployeeGetMyFFS,
    HandleAcknowledgeFFS,
} from '../controllers/FullFinalSettlement.controller.js';
import {
    VerifyHRorAdminToken,
    VerifyEmployeeToken,
    RoleAuthorization,
} from '../middlewares/Auth.middleware.js';
// Permission bridge: a permitted EMPLOYEE arrives with req.Role = their EMrole value,
// which NEVER matches the fixed "HR-*" strings. Legacy roles kept verbatim.
import { authorizeOrRole } from "../middlewares/authorizePermission.js";

const router = express.Router();

// ── Employee ──────────────────────────────────────────────────────────────────
router.get('/my',
    VerifyEmployeeToken,
    HandleEmployeeGetMyFFS
);

router.patch('/acknowledge/:id',
    VerifyEmployeeToken,
    HandleAcknowledgeFFS
);

// ── HR / Admin ────────────────────────────────────────────────────────────────
router.get('/all',
    VerifyHRorAdminToken,
    authorizeOrRole("FFS_APPROVE", 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin'),
    HandleGetAllFFS
);

router.get('/by-resignation/:resignationId',
    VerifyHRorAdminToken,
    authorizeOrRole("FFS_APPROVE", 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin'),
    HandleGetFFSByResignation
);

router.post('/calculate/:resignationId',
    VerifyHRorAdminToken,
    authorizeOrRole("FFS_APPROVE", 'HR-HR', 'HR-Admin', 'Admin'),
    HandleCalculateFFS
);

router.patch('/update/:id',
    VerifyHRorAdminToken,
    authorizeOrRole("FFS_APPROVE", 'HR-HR', 'HR-Admin', 'Admin'),
    HandleUpdateFFS
);

router.patch('/submit/:id',
    VerifyHRorAdminToken,
    authorizeOrRole("FFS_APPROVE", 'HR-HR', 'HR-Admin', 'Admin'),
    HandleSubmitFFSForApproval
);

router.patch('/approve/:id',
    VerifyHRorAdminToken,
    authorizeOrRole("FFS_APPROVE", 'HR-HR', 'HR-Admin', 'Admin'),
    HandleApproveFFS
);

router.patch('/mark-paid/:id',
    VerifyHRorAdminToken,
    authorizeOrRole("FFS_APPROVE", 'HR-HR', 'HR-Admin', 'Admin'),
    HandleMarkFFSPaid
);

router.patch('/hold/:id',
    VerifyHRorAdminToken,
    authorizeOrRole("FFS_APPROVE", 'HR-HR', 'HR-Admin', 'Admin'),
    HandleHoldFFS
);

export default router;
