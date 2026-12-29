import express from "express";
import {
    HandleITRProfile,
    HandleTDSSummary,
    HandleAnnualTaxComputation,
    HandleForm24Q,
    HandleForm24QExport,
    HandleInvestmentDeclaration,
    HandleRegimeComparison,
    HandleHRAExemption,
    HandleYearOnYear,
    HandlePANCompliance,
    HandleITRBulkSummary,
    HandleGenerateForm16PartB,
    HandleBulkGenerateForm16,
    HandleGetForm16Records,
    HandleUploadTracesPartA,
    HandleGetMyForm16,
    HandleFinalizeForm16,
    HandleBulkFinalizeForm16,
    HandleBulkUploadTracesPartAZip,
    HandleGetMyTaxProfile,
    HandleGetMyTDSSummary,
    HandleGetMyAnnualComputation,
    HandleGetMyRegimeComparison,
    HandleGetMyHRAExemption,
    HandleForm12BA,
    HandleForm24QAnnexureII,
    HandleTDSRegister,
    HandleGetMyForm12BA,
} from "../controllers/IncomeTaxReport.controller.js";
import { VerifyHRorAdminToken, VerifyEmployeeOrHRSelfToken } from "../middlewares/Auth.middleware.js";
import { authorize } from "../middlewares/authorizePermission.js";
import { form16Upload, form16ZipUpload } from "../middlewares/upload.middleware.js";
import { withTenantAcrossUpload } from "../middlewares/tenantUpload.middleware.js";

const router = express.Router();

// RBAC-gated (was HR-tier RoleAuthorization) so a permitted Employee (e.g. Accounts Executive)
// can run income-tax reports / manage Form 16; Admin/HR keep access via authorize() fallback.
// Reports read → REPORTS_VIEW; Form 16 reads → FORM16_VIEW; Form 16 writes → FORM16_GENERATE.
const allowedRoles = authorize("REPORTS_VIEW", { allowHRLegacyFallback: false });
const form16View = authorize("FORM16_VIEW", { allowHRLegacyFallback: false });
// allowHRLegacyFallback:false — finalizing a Form 16 is explicitly irreversible (no
// unfinalize route exists) and emails the employee an official tax certificate; unlike the
// two reads above, a zero-PermissionAssignment HR account must not be waved through onto it.
const form16Generate = authorize("FORM16_GENERATE", { allowHRLegacyFallback: false });

// ── Existing reports ──────────────────────────────────────────────────────────
router.get("/bulk-summary",                       VerifyHRorAdminToken, allowedRoles, HandleITRBulkSummary);
router.get("/form-24q-export",                    VerifyHRorAdminToken, allowedRoles, HandleForm24QExport);
router.get("/form-24q-annexure-ii",               VerifyHRorAdminToken, allowedRoles, HandleForm24QAnnexureII);
router.get("/tds-register",                       VerifyHRorAdminToken, allowedRoles, HandleTDSRegister);
router.get("/pan-compliance",                     VerifyHRorAdminToken, allowedRoles, HandlePANCompliance);
router.get("/profile/:employeeId",                VerifyHRorAdminToken, allowedRoles, HandleITRProfile);
router.get("/tds-summary/:employeeId",            VerifyHRorAdminToken, allowedRoles, HandleTDSSummary);
router.get("/annual-computation/:employeeId",     VerifyHRorAdminToken, allowedRoles, HandleAnnualTaxComputation);
router.get("/form-24q/:employeeId",               VerifyHRorAdminToken, allowedRoles, HandleForm24Q);
router.get("/investment-declaration/:employeeId", VerifyHRorAdminToken, allowedRoles, HandleInvestmentDeclaration);
router.get("/regime-comparison/:employeeId",      VerifyHRorAdminToken, allowedRoles, HandleRegimeComparison);
router.get("/hra-exemption/:employeeId",          VerifyHRorAdminToken, allowedRoles, HandleHRAExemption);
router.get("/year-on-year/:employeeId",           VerifyHRorAdminToken, allowedRoles, HandleYearOnYear);
router.get("/form-12ba/:employeeId",              VerifyHRorAdminToken, allowedRoles, HandleForm12BA);

// ── Employee self-service tax portal (/me routes — BEFORE /:employeeId wildcard) ──
router.get("/me/profile",            VerifyEmployeeOrHRSelfToken, HandleGetMyTaxProfile);
router.get("/me/tds-summary",        VerifyEmployeeOrHRSelfToken, HandleGetMyTDSSummary);
router.get("/me/annual-computation", VerifyEmployeeOrHRSelfToken, HandleGetMyAnnualComputation);
router.get("/me/regime-comparison",  VerifyEmployeeOrHRSelfToken, HandleGetMyRegimeComparison);
router.get("/me/hra-exemption",      VerifyEmployeeOrHRSelfToken, HandleGetMyHRAExemption);
router.get("/me/form-12ba",          VerifyEmployeeOrHRSelfToken, HandleGetMyForm12BA);

// ── Form 16 (Employee self-service — must be BEFORE /:employeeId wildcard) ────
router.get("/form16/my/:fy",         VerifyEmployeeOrHRSelfToken, HandleGetMyForm16);

// ── Form 16 (HR / Admin) ──────────────────────────────────────────────────────
router.get("/form16",                                        VerifyHRorAdminToken, form16View, HandleGetForm16Records);
router.post("/form16/bulk-generate",                         VerifyHRorAdminToken, form16Generate, HandleBulkGenerateForm16);
router.post("/form16/finalize-bulk",                         VerifyHRorAdminToken, form16Generate, HandleBulkFinalizeForm16);
router.post("/form16/bulk-upload-part-a",                    VerifyHRorAdminToken, form16Generate, withTenantAcrossUpload(form16ZipUpload.single("file")), HandleBulkUploadTracesPartAZip);
router.post("/form16/upload-part-a/:employeeId",             VerifyHRorAdminToken, form16Generate, withTenantAcrossUpload(form16Upload.single("file")), HandleUploadTracesPartA);
router.post("/form16/finalize/:employeeId",                  VerifyHRorAdminToken, form16Generate, HandleFinalizeForm16);
router.get("/form16/:employeeId",                            VerifyHRorAdminToken, form16View, HandleGenerateForm16PartB);

export default router;
