import express from 'express';
import {
    HandleGetChecklistByResignation,
    HandleGetAllChecklists,
    HandleUpdateChecklistItem,
    HandleAddChecklistItem,
    HandleRemoveChecklistItem,
} from '../controllers/ExitChecklist.controller.js';
import { VerifyHRorAdminToken, RoleAuthorization } from '../middlewares/Auth.middleware.js';
// Permission bridge: a permitted EMPLOYEE arrives with req.Role = their EMrole value,
// which NEVER matches the fixed "HR-*" strings. Legacy roles kept verbatim.
import { authorizeOrRole } from "../middlewares/authorizePermission.js";

const router = express.Router();

router.get('/all',
    VerifyHRorAdminToken,
    authorizeOrRole("RESIGNATION_APPROVE", 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin'),
    HandleGetAllChecklists
);

router.get('/by-resignation/:resignationId',
    VerifyHRorAdminToken,
    authorizeOrRole("RESIGNATION_APPROVE", 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin'),
    HandleGetChecklistByResignation
);

router.patch('/update-item/:checklistId/:itemId',
    VerifyHRorAdminToken,
    authorizeOrRole("RESIGNATION_APPROVE", 'HR-HR', 'HR-Admin', 'Admin'),
    HandleUpdateChecklistItem
);

router.post('/add-item/:checklistId',
    VerifyHRorAdminToken,
    authorizeOrRole("RESIGNATION_APPROVE", 'HR-HR', 'HR-Admin', 'Admin'),
    HandleAddChecklistItem
);

router.delete('/remove-item/:checklistId/:itemId',
    VerifyHRorAdminToken,
    authorizeOrRole("RESIGNATION_APPROVE", 'HR-HR', 'HR-Admin', 'Admin'),
    HandleRemoveChecklistItem
);

export default router;
