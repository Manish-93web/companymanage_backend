import express from 'express';
import {
    HandleCreateSwapRequest,
    HandleGetMySwapRequests,
    HandlePeerRespondToSwap,
    HandleCancelSwapRequest,
    HandleGetAllSwapRequests,
    HandleHRApproveSwap,
    HandleAdminCreateSwap,
} from '../controllers/ShiftSwapRequest.controller.js';
import { VerifyHRorAdminToken, VerifyAnyAuthenticatedUser, RoleAuthorization } from '../middlewares/Auth.middleware.js';
// Permission bridge: a permitted EMPLOYEE arrives with req.Role = their EMrole value,
// which NEVER matches the fixed "HR-*" strings. Legacy roles kept verbatim.
import { authorizeOrRole } from "../middlewares/authorizePermission.js";
import { requireOrgFeature } from '../middlewares/requireOrgFeature.js';

const router = express.Router();
// Only NEW swaps are gated — responding to / cancelling / approving a request
// already in flight stays open so nothing gets stuck if the module is turned
// off mid-flight.
const shiftsGate = requireOrgFeature('shiftsEnabled');

// ── Employee self-service ─────────────────────────────────────────────────────
// Create swap request
router.post('/', VerifyHRorAdminToken, RoleAuthorization('Employee', 'Manager'), shiftsGate, HandleCreateSwapRequest);
// Get my sent + received requests
router.get('/my-requests', VerifyHRorAdminToken, RoleAuthorization('Employee', 'Manager'), HandleGetMySwapRequests);
// Peer (target) approves/rejects
router.patch('/peer-respond/:id', VerifyHRorAdminToken, RoleAuthorization('Employee', 'Manager'), HandlePeerRespondToSwap);
// Cancel own pending request
router.patch('/cancel/:id', VerifyHRorAdminToken, RoleAuthorization('Employee', 'Manager'), HandleCancelSwapRequest);

// ── HR / Admin / Manager ──────────────────────────────────────────────────────────
// Get all swap requests (org hierarchy or team for manager)
router.get('/', VerifyAnyAuthenticatedUser, authorizeOrRole("SHIFT_MANAGE", 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin', 'Manager'), HandleGetAllSwapRequests);
// Approve / reject a PeerApproved request
router.put('/approve/:id', VerifyAnyAuthenticatedUser, authorizeOrRole("SHIFT_MANAGE", 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin', 'Manager'), HandleHRApproveSwap);
// Direct admin/HR/Manager swap (bypasses peer approval)
router.post('/admin-create', VerifyAnyAuthenticatedUser, authorizeOrRole("SHIFT_MANAGE", 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin', 'Manager'), shiftsGate, HandleAdminCreateSwap);

export default router;
