import express from 'express';
import {
    CreateProfileUpdateRequest,
    GetMyProfileUpdateRequests,
    CancelProfileUpdateRequest,
    GetTeamProfileUpdateRequests,
    GetAllProfileUpdateRequests,
    UpdateProfileUpdateStatus,
} from '../controllers/ProfileUpdateRequest.controller.js';
import {
    VerifyEmployeeToken,
    VerifyHRorAdminToken,
    RoleAuthorization,
} from '../middlewares/Auth.middleware.js';
// Permission bridge: a permitted EMPLOYEE arrives with req.Role = their EMrole value,
// which NEVER matches the fixed "HR-*" strings. Legacy roles kept verbatim.
import { authorizeOrRole } from "../middlewares/authorizePermission.js";

const router = express.Router();

// Employee: submit request
router.post('/create', VerifyEmployeeToken, CreateProfileUpdateRequest);

// Employee: view own requests
router.get('/my-requests', VerifyEmployeeToken, GetMyProfileUpdateRequests);

// Employee: cancel own pending request
router.patch('/cancel/:id', VerifyEmployeeToken, CancelProfileUpdateRequest);

// Manager: get team requests
router.get('/team', VerifyEmployeeToken, RoleAuthorization('Manager'), GetTeamProfileUpdateRequests);

// HR / Admin: get all requests for org
router.get('/all', VerifyHRorAdminToken, authorizeOrRole("PROFILE_UPDATE_APPROVE", 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin'), GetAllProfileUpdateRequests);

// HR / Admin: approve or reject
router.patch('/update-status/:id', VerifyHRorAdminToken, authorizeOrRole("PROFILE_UPDATE_APPROVE", 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin'), UpdateProfileUpdateStatus);

// Manager: approve or reject team requests
router.patch('/manager-update-status/:id', VerifyEmployeeToken, RoleAuthorization('Manager'), UpdateProfileUpdateStatus);

export default router;
