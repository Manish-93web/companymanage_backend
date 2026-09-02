import express from "express";
import {
    HandleLopWaiverAudit,
    HandleLopWaiverMoM,
    HandleWaiverByActor,
    HandleLopCostImpact,
    HandleHoldRegister,
    HandleComponentSummary,
    HandleCostByDimension,
    HandleArrearsAdjustments,
    HandlePayrollExceptions,
    HandleDeputationRechargeReport,
    HandleReportFilters,
} from "../controllers/SalaryReports.controller.js";
import { VerifyHRorAdminToken } from "../middlewares/Auth.middleware.js";
import { authorizeOrRole } from "../middlewares/authorizePermission.js";

const router = express.Router();

/**
 * These reports expose individual salary figures and the identity of whoever
 * authorised payroll relief, so the gate is deliberately tighter than the HR
 * Reports suite: REPORTS_VIEW alone is not enough — the caller must also be able
 * to see payroll. Manager is excluded for the same reason; a line manager has no
 * business reading a colleague's net pay or the company's waiver concentration.
 */
const allowed = authorizeOrRole("PAYROLL_VIEW", "HR-Admin", "Admin");

router.get("/filters",             VerifyHRorAdminToken, allowed, HandleReportFilters);

// ── LOP & Waiver family ───────────────────────────────────────────────────────
router.get("/lop-waiver-audit",    VerifyHRorAdminToken, allowed, HandleLopWaiverAudit);
router.get("/lop-waiver-mom",      VerifyHRorAdminToken, allowed, HandleLopWaiverMoM);
router.get("/waiver-by-actor",     VerifyHRorAdminToken, allowed, HandleWaiverByActor);
router.get("/lop-cost-impact",     VerifyHRorAdminToken, allowed, HandleLopCostImpact);
router.get("/hold-register",       VerifyHRorAdminToken, allowed, HandleHoldRegister);

// ── Payroll analysis ──────────────────────────────────────────────────────────
router.get("/component-summary",   VerifyHRorAdminToken, allowed, HandleComponentSummary);
router.get("/cost-by-dimension",   VerifyHRorAdminToken, allowed, HandleCostByDimension);
router.get("/arrears-adjustments", VerifyHRorAdminToken, allowed, HandleArrearsAdjustments);
router.get("/payroll-exceptions",  VerifyHRorAdminToken, allowed, HandlePayrollExceptions);

// ── Deputation cost recharge (docs/DEPUTATION.md §8, §10.1) ──────────────────
// Deliberately its OWN gate, not `allowed` above — DEPUTATION_COST_MANAGE exists
// precisely so Accounts can see this schedule without the rest of PAYROLL_VIEW's
// salary reports, and so a plain HR-Admin without it does not see deputation
// cost data by riding in on the broader payroll gate. No legacy-role bridge —
// this report did not exist before Phase 5, so there is no prior behaviour to
// preserve; Admin still short-circuits inside authorize().
router.get("/deputation-recharge", VerifyHRorAdminToken, authorizeOrRole("DEPUTATION_COST_MANAGE"), HandleDeputationRechargeReport);

export default router;
