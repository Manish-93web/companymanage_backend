import express from 'express';
import {
    HandleCreateOrUpdateDeclaration, HandleSubmitDeclaration, HandleGetMyDeclaration,
    HandleSubmitProofs, HandleUploadProofDoc,
    HandleTDSPreview, HandleGetDeclarationWindow,
    HandleUpsertPreviousEmployer, HandleRemovePreviousEmployer,
    HandleGetAllDeclarations, HandleReviewDeclaration, HandleVerifyProofs,
    HandleRecalculateTDS, HandleVerifyPreviousEmployer,
} from '../controllers/TaxDeclaration.controller.js';
import { VerifyAnyAuthenticatedUser, VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js';
import { authorize } from '../middlewares/authorizePermission.js';
import { proofDocUpload } from '../middlewares/upload.middleware.js';
import { withTenantAcrossUpload } from '../middlewares/tenantUpload.middleware.js';

const router = express.Router();

// ── Employee routes ──────────────────────────────────────────────────────────
router.post("/save", VerifyAnyAuthenticatedUser, HandleCreateOrUpdateDeclaration);
router.patch("/submit", VerifyAnyAuthenticatedUser, HandleSubmitDeclaration);
router.get("/my/:financialYear", VerifyAnyAuthenticatedUser, HandleGetMyDeclaration);
router.patch("/submit-proofs", VerifyAnyAuthenticatedUser, HandleSubmitProofs);
router.post("/upload-proof/:declarationId", VerifyAnyAuthenticatedUser, withTenantAcrossUpload(proofDocUpload.single('file')), HandleUploadProofDoc);
router.post("/tds-preview", VerifyAnyAuthenticatedUser, HandleTDSPreview);
router.get("/window", VerifyAnyAuthenticatedUser, HandleGetDeclarationWindow);
router.patch("/prev-employer", VerifyAnyAuthenticatedUser, HandleUpsertPreviousEmployer);
router.delete("/prev-employer", VerifyAnyAuthenticatedUser, HandleRemovePreviousEmployer);

// ── HR/Admin routes ──────────────────────────────────────────────────────────
// RBAC-gated on TAX_DECLARATION_REVIEW (was HR-tier RoleAuthorization) so a permitted Employee
// (e.g. Accounts Executive) can review declarations; Admin/HR keep access via authorize() fallback.
const hrAdminAuth = [VerifyHRorAdminToken, authorize("TAX_DECLARATION_REVIEW", { allowHRLegacyFallback: false })];
router.get("/all", ...hrAdminAuth, HandleGetAllDeclarations);
router.patch("/review", ...hrAdminAuth, HandleReviewDeclaration);
router.patch("/verify-proofs", ...hrAdminAuth, HandleVerifyProofs);
router.post("/recalculate-tds", ...hrAdminAuth, HandleRecalculateTDS);
router.patch("/verify-prev-employer", ...hrAdminAuth, HandleVerifyPreviousEmployer);

// ── HR/Owner/Admin: enter a declaration on an employee's behalf ─────────────
// Same 3 handlers as the employee self-service routes above — `allowOnBehalf`
// is only ever true here, never on the open `/save` / `/my` / `/upload-proof`
// routes, so a caller can't smuggle someone else's employeeId through the
// unpermissioned self-service path. guardOrgScope inside each handler (not
// this middleware chain) is the real tenant boundary — see
// docs/ORG_SCOPE_AUDIT_2026_08_22.md §1 on why authorize()'s legacy-HR
// fallback alone must never be trusted as an org-scope check.
router.get("/enter/:employeeId/:financialYear", ...hrAdminAuth, (req, res) => HandleGetMyDeclaration(req, res, { allowOnBehalf: true }));
router.post("/enter/save", ...hrAdminAuth, (req, res) => HandleCreateOrUpdateDeclaration(req, res, { allowOnBehalf: true }));
router.post("/enter/upload-proof/:declarationId", ...hrAdminAuth, withTenantAcrossUpload(proofDocUpload.single('file')), (req, res) => HandleUploadProofDoc(req, res, { allowOnBehalf: true }));

export default router;
