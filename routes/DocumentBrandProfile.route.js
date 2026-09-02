import express from 'express';
import {
    HandleAllBrandProfiles,
    HandleGetBrandProfile,
    HandleCreateBrandProfile,
    HandleUpdateBrandProfile,
    HandleSetDefaultBrandProfile,
    HandleCloneBrandProfile,
    HandleDeleteBrandProfile,
    HandleGetBrandProfileOptions,
    HandlePreviewBrandProfile,
} from '../controllers/DocumentBrandProfile.controller.js';
import { VerifyHRorAdminToken, VerifyAnyAuthenticatedUser } from '../middlewares/Auth.middleware.js';
import { authorizeOrRole } from '../middlewares/authorizePermission.js';

const router = express.Router();

// Same guard style as routes/LetterType.route.js — a brand profile IS letter configuration.
const readAuth = [VerifyAnyAuthenticatedUser, authorizeOrRole('LETTER_VIEW', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin')];
const writeAuth = [VerifyHRorAdminToken, authorizeOrRole('LETTER_TEMPLATE_MANAGE', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin')];

// ─── Enum registry ────────────────────────────────────────────────────────────
router.get('/meta/options', ...readAuth, HandleGetBrandProfileOptions);

// ─── Read ─────────────────────────────────────────────────────────────────────
router.get('/all', ...readAuth, HandleAllBrandProfiles);

// What this letterhead actually prints, as HTML + a real PDF. readAuth: it renders one
// company's own branding with sample person data and reads nobody's record.
router.get('/:profileID/preview', ...readAuth, HandlePreviewBrandProfile);

// ─── Write ────────────────────────────────────────────────────────────────────
router.post('/create', ...writeAuth, HandleCreateBrandProfile);
router.post('/clone/:profileID', ...writeAuth, HandleCloneBrandProfile);
router.patch('/update/:profileID', ...writeAuth, HandleUpdateBrandProfile);
router.patch('/:profileID/default', ...writeAuth, HandleSetDefaultBrandProfile);
router.delete('/delete/:profileID', ...writeAuth, HandleDeleteBrandProfile);

// Param route LAST.
router.get('/:profileID', ...readAuth, HandleGetBrandProfile);

export default router;
