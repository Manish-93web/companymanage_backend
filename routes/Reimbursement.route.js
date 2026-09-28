import express from 'express';
import { HandleCreateReimbursement, HandleUpdateReimbursement, HandleSubmitReimbursement, HandleGetMyReimbursements, HandleDeleteReimbursement, HandleManagerApproveReject, HandleGetTeamReimbursements, HandleHRApproveReject, HandleGetAllReimbursements, HandleCreateReimbursementForEmployee, HandleBulkCreateReimbursements, HandleBulkApproveReject } from '../controllers/Reimbursement.controller.js';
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

// Bulk twin of create-for-employee (Excel-import bridge) — same auth stack, same caller-role branching.
router.post("/bulk", VerifyHRorAdminToken, authorizeOrRole("REIMBURSEMENT_APPROVE", "Manager", "HR-Manager", "HR-HR", "HR-Admin", "Admin"), HandleBulkCreateReimbursements);

// Bulk twin of manager-action/hr-action ABOVE — ONE route for every caller type (scope is
// resolved from the token inside the handler), not a separate endpoint per role.
router.patch("/bulk-action", VerifyHRorAdminToken, authorizeOrRole("REIMBURSEMENT_APPROVE", "Manager", "HR-Manager", "HR-HR", "HR-Admin", "Admin"), HandleBulkApproveReject);

// HR/Admin routes — RBAC-gated on REIMBURSEMENT_APPROVE so a permitted Employee (e.g. Accounts
// Executive) can approve/list. allowHRLegacyFallback:false — matches the sibling routes above
// (create-for-employee, /bulk, /bulk-action) which already disable the fallback; a zero-
// PermissionAssignment HR account must not be waved through onto approving any claim org-wide.
router.patch("/hr-action/:id", VerifyHRorAdminToken, authorize("REIMBURSEMENT_APPROVE", { allowHRLegacyFallback: false }), HandleHRApproveReject);
router.get("/all", VerifyHRorAdminToken, authorize("REIMBURSEMENT_APPROVE", { allowHRLegacyFallback: false }), HandleGetAllReimbursements);

export default router;
