import express from 'express';
import {
    HandleEmployeeSubmitResignation,
    HandleEmployeeGetMyResignation,
    HandleEmployeeWithdrawResignation,
    HandleHRInitiateResignation,
    HandleGetAllResignations,
    HandleGetResignation,
    HandleAcknowledgeResignation,
    HandleAcceptResignation,
    HandleRejectResignation,
    HandleRelieveEmployee,
    HandleUpdateExitInterview,
} from '../controllers/Resignation.controller.js';
import {
    VerifyHRorAdminToken,
    VerifyEmployeeToken,
    RoleAuthorization,
} from '../middlewares/Auth.middleware.js';
// Permission bridge: a permitted EMPLOYEE arrives with req.Role = their EMrole value,
// which NEVER matches the fixed "HR-*" strings. Legacy roles kept verbatim.
import { authorizeOrRole } from "../middlewares/authorizePermission.js";

const router = express.Router();

// ── Employee self-service ─────────────────────────────────────────────────────
router.post('/submit',
    VerifyEmployeeToken,
    HandleEmployeeSubmitResignation
);

router.get('/my',
    VerifyEmployeeToken,
    HandleEmployeeGetMyResignation
);

router.patch('/withdraw/:id',
    VerifyEmployeeToken,
    HandleEmployeeWithdrawResignation
);

// ── HR / Admin / Manager: initiate separation on behalf of employee ───────────
router.post('/initiate',
    VerifyHRorAdminToken,
    authorizeOrRole("RESIGNATION_APPROVE", 'HR-HR', 'HR-Admin', 'Admin', 'Manager'),
    HandleHRInitiateResignation
);

// ── HR / Admin / Manager management ──────────────────────────────────────────
router.get('/all',
    VerifyHRorAdminToken,
    authorizeOrRole("RESIGNATION_APPROVE", 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin', 'Manager'),
    HandleGetAllResignations
);

router.get('/:id',
    VerifyHRorAdminToken,
    authorizeOrRole("RESIGNATION_APPROVE", 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin', 'Manager'),
    HandleGetResignation
);

router.patch('/acknowledge/:id',
    VerifyHRorAdminToken,
    authorizeOrRole("RESIGNATION_APPROVE", 'HR-HR', 'HR-Admin', 'Admin', 'Manager'),
    HandleAcknowledgeResignation
);

router.patch('/accept/:id',
    VerifyHRorAdminToken,
    authorizeOrRole("RESIGNATION_APPROVE", 'HR-HR', 'HR-Admin', 'Admin', 'Manager'),
    HandleAcceptResignation
);

router.patch('/reject/:id',
    VerifyHRorAdminToken,
    authorizeOrRole("RESIGNATION_APPROVE", 'HR-HR', 'HR-Admin', 'Admin', 'Manager'),
    HandleRejectResignation
);

router.patch('/relieve/:id',
    VerifyHRorAdminToken,
    authorizeOrRole("RESIGNATION_APPROVE", 'HR-HR', 'HR-Admin', 'Admin'),
    HandleRelieveEmployee
);

router.patch('/exit-interview/:id',
    VerifyHRorAdminToken,
    authorizeOrRole("RESIGNATION_APPROVE", 'HR-HR', 'HR-Admin', 'Admin'),
    HandleUpdateExitInterview
);

export default router;
