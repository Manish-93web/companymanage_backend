import express from "express";
import {
    HandleCreateLoan,
    HandleApproveLoan,
    HandleRejectLoan,
    HandleGetAllLoans,
    HandleDeleteLoan,
    HandleGetMyLoans,
    HandleGetTeamLoans,
    HandleSkipEMI,
    HandleUpdateLoan,
    HandleMarkEMIPaid,
    HandleRevertEMIPaid,
    HandleToggleLoanPause,
    HandleApplyLoan,
    HandleExtraRecovery,
    HandlePartialEMI,
    HandleDisburseLoan,
    HandleCancelLoan,
    HandleForecloseLoan,
    HandleCheckEligibility,
    HandleGetLoanStatement
} from "../controllers/Loan.controller.js";
import { VerifyHRorAdminToken, RoleAuthorization, VerifyEmployeeToken } from "../middlewares/Auth.middleware.js";
import { authorizeOrRole } from "../middlewares/authorizePermission.js";
import { requireOrgFeature } from "../middlewares/requireOrgFeature.js";

const router = express.Router();

// Gated: these are the only two "create a new Loan" entry points — same rule as
// Shifts/Letters (gate CREATE, never read/act-on-existing). Every other route below
// (approve/reject/disburse/foreclose/skip-emi/mark-paid/extra-recovery/partial-emi/
// update/cancel/delete/list/statement/eligibility) acts on an already-existing record
// or is read-only, so it stays ungated.
// HR/Admin loan routes
router.post("/create", VerifyHRorAdminToken, authorizeOrRole("LOAN_CREATE", "HR-Admin", "HR-Manager", "Admin", "HR-HR"), requireOrgFeature('loansModuleEnabled'), HandleCreateLoan);
router.get("/all", VerifyHRorAdminToken, authorizeOrRole("LOAN_CREATE", "HR-Admin", "HR-Manager", "Admin", "HR-HR"), HandleGetAllLoans);
router.patch("/approve/:id", VerifyHRorAdminToken, authorizeOrRole("LOAN_APPROVE", "Admin", "HR-Admin"), HandleApproveLoan);
router.patch("/reject/:id", VerifyHRorAdminToken, authorizeOrRole("LOAN_APPROVE", "Admin", "HR-Admin"), HandleRejectLoan);
router.delete("/delete/:id", VerifyHRorAdminToken, authorizeOrRole("LOAN_CREATE", "HR-Admin", "HR-Manager", "Admin", "HR-HR"), HandleDeleteLoan);
router.patch("/update/:id", VerifyHRorAdminToken, authorizeOrRole("LOAN_APPROVE", "Admin", "HR-Admin"), HandleUpdateLoan);
router.patch("/skip-emi/:id", VerifyHRorAdminToken, authorizeOrRole("LOAN_APPROVE", "Admin", "HR-Admin"), HandleSkipEMI);
router.patch("/mark-paid/:id", VerifyHRorAdminToken, authorizeOrRole("LOAN_APPROVE", "Admin", "HR-Admin"), HandleMarkEMIPaid);
router.patch("/revert-paid/:id", VerifyHRorAdminToken, authorizeOrRole("LOAN_APPROVE", "Admin", "HR-Admin"), HandleRevertEMIPaid);
router.patch("/toggle-pause/:id", VerifyHRorAdminToken, authorizeOrRole("LOAN_APPROVE", "Admin", "HR-Admin"), HandleToggleLoanPause);
router.patch("/extra-recovery/:id", VerifyHRorAdminToken, authorizeOrRole("LOAN_APPROVE", "Admin", "HR-Admin"), HandleExtraRecovery);
router.patch("/partial-emi/:id", VerifyHRorAdminToken, authorizeOrRole("LOAN_APPROVE", "Admin", "HR-Admin"), HandlePartialEMI);
router.patch("/disburse/:id", VerifyHRorAdminToken, authorizeOrRole("LOAN_APPROVE", "Admin", "HR-Admin"), HandleDisburseLoan);

router.patch("/foreclose/:id", VerifyHRorAdminToken, authorizeOrRole("LOAN_APPROVE", "Admin", "HR-Admin"), HandleForecloseLoan);
router.get("/eligibility/:employeeId", VerifyHRorAdminToken, authorizeOrRole("LOAN_CREATE", "HR-Admin", "HR-Manager", "Admin", "HR-HR"), HandleCheckEligibility);
router.get("/statement/:id", VerifyHRorAdminToken, authorizeOrRole("LOAN_CREATE", "HR-Admin", "HR-Manager", "Admin", "HR-HR"), HandleGetLoanStatement);

// Employee-facing routes (uses employee JWT)
router.get("/my-loans", VerifyEmployeeToken, HandleGetMyLoans);
router.post("/apply", VerifyEmployeeToken, requireOrgFeature('loansModuleEnabled'), HandleApplyLoan);
router.patch("/cancel/:id", VerifyEmployeeToken, HandleCancelLoan);
router.get("/team-loans", VerifyEmployeeToken, RoleAuthorization("Manager"), HandleGetTeamLoans);
router.patch("/team-loan/approve/:id", VerifyEmployeeToken, RoleAuthorization("Manager"), HandleApproveLoan);
router.patch("/team-loan/reject/:id", VerifyEmployeeToken, RoleAuthorization("Manager"), HandleRejectLoan);

export default router;

