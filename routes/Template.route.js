import express from 'express';
import {
    HandleCreateTemplate,
    HandleAllTemplates,
    HandleGetTemplate,
    HandleUpdateTemplate,
    HandlePublishTemplate,
    HandleArchiveTemplate,
    HandleDeleteTemplate,
    HandleGetVersionHistory,
    HandleRollbackTemplate,
    HandleGetVariableRegistry,
    HandleGetBlockCatalog,
    HandlePreviewBlocks,
    HandleGetPayslipBlockCatalog,
    HandlePreviewPayslipBlocks,
} from '../controllers/Template.controller.js';
import {
    VerifyHRorAdminToken,
    VerifyAnyAuthenticatedUser,
    RoleAuthorization,
} from '../middlewares/Auth.middleware.js';
// Permission bridge: a permitted EMPLOYEE arrives with req.Role = their EMrole value,
// which NEVER matches the fixed "HR-*" strings. Legacy roles kept verbatim.
import { authorizeOrRole } from "../middlewares/authorizePermission.js";

const router = express.Router();

// ─── Variable Registry ────────────────────────────────────────────────────────
// Public to all authenticated users (employees can browse variables for context)
router.get(
    '/variables/registry',
    VerifyHRorAdminToken,
    HandleGetVariableRegistry,
);

// ─── Letter block builder (Phase 2) ───────────────────────────────────────────
// MUST be declared before '/:templateID', or Express matches "blocks" as an id.
router.get(
    '/blocks/catalog',
    VerifyHRorAdminToken,
    HandleGetBlockCatalog,
);

// Renders unsaved blocks for the builder's live preview. Persists nothing, but it does
// resolve real employee data when asked, so it is restricted to the same roles that may
// author templates.
router.post(
    '/blocks/preview',
    VerifyHRorAdminToken,
    authorizeOrRole("DOCUMENT_MANAGE", 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin'),
    HandlePreviewBlocks,
);

// ─── Payslip/Tax-Slip block builder ───────────────────────────────────────────
// MUST be declared before '/:templateID', same reason as the letter blocks routes.
router.get(
    '/payslip-blocks/catalog',
    VerifyHRorAdminToken,
    HandleGetPayslipBlockCatalog,
);

router.post(
    '/payslip-blocks/preview',
    VerifyHRorAdminToken,
    authorizeOrRole("DOCUMENT_MANAGE", 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin'),
    HandlePreviewPayslipBlocks,
);

// ─── CRUD ─────────────────────────────────────────────────────────────────────
router.post(
    '/create',
    VerifyHRorAdminToken,
    authorizeOrRole("DOCUMENT_MANAGE", 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin'),
    HandleCreateTemplate,
);

router.get(
    '/all',
    VerifyHRorAdminToken,
    HandleAllTemplates,
);

router.get(
    '/:templateID',
    VerifyHRorAdminToken,
    HandleGetTemplate,
);

router.patch(
    '/update/:templateID',
    VerifyHRorAdminToken,
    authorizeOrRole("DOCUMENT_MANAGE", 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin'),
    HandleUpdateTemplate,
);

// ─── Lifecycle ────────────────────────────────────────────────────────────────
router.patch(
    '/publish/:templateID',
    VerifyHRorAdminToken,
    authorizeOrRole("DOCUMENT_MANAGE", 'HR-Admin', 'Admin'),
    HandlePublishTemplate,
);

router.patch(
    '/archive/:templateID',
    VerifyHRorAdminToken,
    authorizeOrRole("DOCUMENT_MANAGE", 'HR-Admin', 'Admin'),
    HandleArchiveTemplate,
);

router.delete(
    '/delete/:templateID',
    VerifyHRorAdminToken,
    authorizeOrRole("DOCUMENT_MANAGE", 'HR-Admin', 'Admin'),
    HandleDeleteTemplate,
);

// ─── Version Management ───────────────────────────────────────────────────────
router.get(
    '/:templateID/versions',
    VerifyHRorAdminToken,
    HandleGetVersionHistory,
);

router.post(
    '/:templateID/rollback/:versionNumber',
    VerifyHRorAdminToken,
    authorizeOrRole("DOCUMENT_MANAGE", 'HR-Admin', 'Admin'),
    HandleRollbackTemplate,
);

export default router;
