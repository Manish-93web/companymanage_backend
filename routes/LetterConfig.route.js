import express from 'express';
import {
    HandleGetLetterConfig,
    HandleUpdateLetterConfig,
} from '../controllers/LetterConfig.controller.js';
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js';
import { authorize } from '../middlewares/authorizePermission.js';

const router = express.Router();

// Gating is registry-driven: whoever holds the LETTER_CONFIG permission key (Owner
// super-role, or any role an Admin grants it to) can manage letterheads, signatories
// and reference numbering. The controller additionally enforces org-hierarchy scope
// (guardOrgScope).
//
// `allowHRLegacyFallback: false` is deliberate. With the default (true), authorize()
// waves through ANY HR user who has no PermissionAssignment row at all — which would
// have made the comment above false: a plain HR without LETTER_CONFIG could rewrite the
// company letterhead and replace the authorised signatories on every legal letter it
// issues. Admin still short-circuits inside authorize() via req.AdminId.
const requireLetterConfig = authorize('LETTER_CONFIG', { allowHRLegacyFallback: false });

// Get letter config for an org (own org by default; a child org within scope if passed)
router.get('/',
    VerifyHRorAdminToken,
    requireLetterConfig,
    HandleGetLetterConfig
);

// Update letter config (whitelisted; dot-notation for scalars, validated replace for signatories)
router.put('/',
    VerifyHRorAdminToken,
    requireLetterConfig,
    HandleUpdateLetterConfig
);

export default router;
