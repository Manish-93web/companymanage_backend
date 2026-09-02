import express from 'express';
import {
    HandlePreviewDocument,
    HandleGenerateDocument,
    HandleGetEmployeeDocuments,
    HandleGetGeneratedDocument,
    HandleResolveVariables,
} from '../controllers/TemplateGenerate.controller.js';
import {
    VerifyHRorAdminToken,
    VerifyAnyAuthenticatedUser,
    RoleAuthorization,
} from '../middlewares/Auth.middleware.js';
// Permission bridge: a permitted EMPLOYEE arrives with req.Role = their EMrole value,
// which NEVER matches the fixed "HR-*" strings. Legacy roles kept verbatim.
import { authorizeOrRole } from "../middlewares/authorizePermission.js";

const router = express.Router();

// ─── Preview (no DB write, any HR/Admin) ─────────────────────────────────────
router.post(
    '/preview',
    VerifyHRorAdminToken,
    HandlePreviewDocument,
);

// ─── Full generation ──────────────────────────────────────────────────────────
router.post(
    '/generate',
    VerifyHRorAdminToken,
    authorizeOrRole("DOCUMENT_MANAGE", 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin'),
    HandleGenerateDocument,
);

// ─── Variable resolution (for preview/debug) ──────────────────────────────────
router.post(
    '/resolve-variables',
    VerifyHRorAdminToken,
    HandleResolveVariables,
);

// ─── Document history ─────────────────────────────────────────────────────────
router.get(
    '/documents/employee/:employeeID',
    VerifyAnyAuthenticatedUser,
    HandleGetEmployeeDocuments,
);

router.get(
    '/documents/:documentID',
    VerifyAnyAuthenticatedUser,
    HandleGetGeneratedDocument,
);

export default router;
