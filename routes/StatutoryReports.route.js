import express from "express";
import {
    HandlePFECR,
    HandlePFRegister,
    HandlePFForm12A,
    HandlePFForm5,
    HandlePFForm10,
    HandlePFForm3A,
    HandlePFForm6A,
    HandlePFKYC,
    HandleESIMonthlyContribution,
    HandleESIStatement,
    HandleESIReturnOfContributions,
    HandlePTStatement,
    HandlePTRegister,
    HandlePTChallan,
    HandleLWFStatement,
    HandleLWFChallan,
    HandleESISummary,
    HandleESIChallan,
    HandleBonusRegister,
    HandleBonusFormC,
    HandleGratuityRegister,
    HandleGratuityReport,
    HandleListChallans,
    HandleSaveChallan,
    HandlePreFilingValidation,
    HandleComplianceCalendar,
} from "../controllers/StatutoryReports.controller.js";
import { VerifyHRorAdminToken } from "../middlewares/Auth.middleware.js";
import { authorize } from "../middlewares/authorizePermission.js";

const router = express.Router();

// RBAC-gated on REPORTS_VIEW (was HR-tier RoleAuthorization) so a permitted Employee (e.g.
// Accounts Executive) can view statutory reports; Admin/HR keep access via authorize() fallback.
const allowedRoles = authorize("REPORTS_VIEW", { allowHRLegacyFallback: false });

// ── PF / EPF ────────────────────────────────────────────────────────────────
router.get("/pf/ecr",      VerifyHRorAdminToken, allowedRoles, HandlePFECR);
router.get("/pf/register", VerifyHRorAdminToken, allowedRoles, HandlePFRegister);
router.get("/pf/form-12a", VerifyHRorAdminToken, allowedRoles, HandlePFForm12A);
router.get("/pf/form-5",   VerifyHRorAdminToken, allowedRoles, HandlePFForm5);
router.get("/pf/form-10",  VerifyHRorAdminToken, allowedRoles, HandlePFForm10);
router.get("/pf/form-3a",  VerifyHRorAdminToken, allowedRoles, HandlePFForm3A);
router.get("/pf/form-6a",  VerifyHRorAdminToken, allowedRoles, HandlePFForm6A);
router.get("/pf/kyc",      VerifyHRorAdminToken, allowedRoles, HandlePFKYC);

// ── ESI ───────────────────────────────────────────────────────────────────────
router.get("/esi/monthly-contribution",     VerifyHRorAdminToken, allowedRoles, HandleESIMonthlyContribution);
router.get("/esi/statement",                VerifyHRorAdminToken, allowedRoles, HandleESIStatement);
router.get("/esi/summary",                  VerifyHRorAdminToken, allowedRoles, HandleESISummary);
router.get("/esi/challan",                  VerifyHRorAdminToken, allowedRoles, HandleESIChallan);
router.get("/esi/return-of-contributions",  VerifyHRorAdminToken, allowedRoles, HandleESIReturnOfContributions);

// ── Bonus / Gratuity (F5) ─────────────────────────────────────────────────────
router.get("/bonus/register",    VerifyHRorAdminToken, allowedRoles, HandleBonusRegister);
router.get("/bonus/form-c",      VerifyHRorAdminToken, allowedRoles, HandleBonusFormC);
router.get("/gratuity/register", VerifyHRorAdminToken, allowedRoles, HandleGratuityRegister);
router.get("/gratuity/report",   VerifyHRorAdminToken, allowedRoles, HandleGratuityReport);

// ── Professional Tax ──────────────────────────────────────────────────────────
router.get("/pt/statement", VerifyHRorAdminToken, allowedRoles, HandlePTStatement);
router.get("/pt/register",  VerifyHRorAdminToken, allowedRoles, HandlePTRegister);
router.get("/pt/challan",   VerifyHRorAdminToken, allowedRoles, HandlePTChallan);

// ── Labour Welfare Fund ───────────────────────────────────────────────────────
router.get("/lwf/statement", VerifyHRorAdminToken, allowedRoles, HandleLWFStatement);
router.get("/lwf/challan",   VerifyHRorAdminToken, allowedRoles, HandleLWFChallan);

// ── Differentiators ───────────────────────────────────────────────────────────
router.get("/validation",  VerifyHRorAdminToken, allowedRoles, HandlePreFilingValidation);
router.get("/calendar",    VerifyHRorAdminToken, allowedRoles, HandleComplianceCalendar);
router.get("/challans",    VerifyHRorAdminToken, allowedRoles, HandleListChallans);
router.post("/challans",   VerifyHRorAdminToken, allowedRoles, HandleSaveChallan);

export default router;
