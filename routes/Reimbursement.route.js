import express from 'express';
import { HandleCreateReimbursement, HandleUpdateReimbursement, HandleSubmitReimbursement, HandleGetMyReimbursements, HandleDeleteReimbursement, HandleManagerApproveReject, HandleGetTeamReimbursements, HandleHRApproveReject, HandleGetAllReimbursements, HandleCreateReimbursementForEmployee } from '../controllers/Reimbursement.controller.js';
import { VerifyAnyAuthenticatedUser, VerifyHRorAdminToken, RoleAuthorization } from '../middlewares/Auth.middleware.js';
import { authorize, authorizeOrRole } from '../middlewares/authorizePermission.js';

const router = express.Router();

// Employee routes
router.post("/create", VerifyAnyAuthenticatedUser, HandleCreateReimbursement);
router.patch("/update/:id", VerifyAnyAuthenticatedUser, HandleUpdateReimbursement);
router.patch("/submit/:id", VerifyAnyAuthenticatedUser, HandleSubmitReimbursement);
router.get("/my", VerifyAnyAuthenticatedUser, HandleGetMyReimbursements);
router.delete("/:id", VerifyAnyAuthenticatedUser, HandleDeleteReimbursement);

// Manager routes
router.patch("/manager-action/:id", VerifyAnyAuthenticatedUser, RoleAuthorization("Manager", "HR-Manager"), HandleManagerApproveReject);
router.get("/team", VerifyAnyAuthenticatedUser, RoleAuthorization("Manager", "HR-Manager"), HandleGetTeamReimbursements);

// Manager/HR/Admin — create reimbursement on behalf of an employee (skips creator's approval tier)
// Manager keeps access by role; REIMBURSEMENT_APPROVE holders (incl. elevated employees) added.
router.post("/create-for-employee", VerifyHRorAdminToken, authorizeOrRole("REIMBURSEMENT_APPROVE", "Manager", "HR-Manager", "HR-HR", "HR-Admin", "Admin"), HandleCreateReimbursementForEmployee);

// HR/Admin routes — RBAC-gated on REIMBURSEMENT_APPROVE so a permitted Employee (e.g. Accounts
// Executive) can approve/list; Admin/HR keep access via authorize() legacy fallback.
router.patch("/hr-action/:id", VerifyHRorAdminToken, authorize("REIMBURSEMENT_APPROVE"), HandleHRApproveReject);
router.get("/all", VerifyHRorAdminToken, authorize("REIMBURSEMENT_APPROVE"), HandleGetAllReimbursements);

export default router;
