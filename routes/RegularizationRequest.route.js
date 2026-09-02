import express from 'express';
import {
    CreateRegularizationRequest,
    GetMyRegularizationRequests,
    GetAllRegularizationRequests,
    GetTeamRegularizationRequests,
    UpdateRegularizationStatus,
    CancelRegularizationRequest,
} from '../controllers/RegularizationRequest.controller.js';
import {
    VerifyEmployeeToken,
    VerifyHRorAdminToken,
    VerifyAnyAuthenticatedUser,
    RoleAuthorization,
} from '../middlewares/Auth.middleware.js';
import { authorizeOrRole } from '../middlewares/authorizePermission.js';

const router = express.Router();

// Employee: submit request
router.post('/create', VerifyEmployeeToken, CreateRegularizationRequest);

// Employee: view own requests
router.get('/my-requests', VerifyEmployeeToken, GetMyRegularizationRequests);

// Employee: cancel own pending request
router.patch('/cancel/:id', VerifyEmployeeToken, CancelRegularizationRequest);

// HR / Admin: get all requests for org
router.get('/all', VerifyHRorAdminToken, authorizeOrRole('ATTENDANCE_REGULARIZE', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin'), GetAllRegularizationRequests);

// Manager: get team requests
router.get('/team', VerifyEmployeeToken, RoleAuthorization('Manager'), GetTeamRegularizationRequests);

// HR / Admin: approve or reject
router.patch('/update-status/:id', VerifyHRorAdminToken, authorizeOrRole('ATTENDANCE_REGULARIZE', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin'), UpdateRegularizationStatus);

// Manager: approve or reject team requests
router.patch('/manager-update-status/:id', VerifyEmployeeToken, RoleAuthorization('Manager'), UpdateRegularizationStatus);

export default router;
