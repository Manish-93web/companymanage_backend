import express from 'express';
import {
    HandleAllLetterTypes,
    HandleGetLetterType,
    HandleCreateLetterType,
    HandleUpdateLetterType,
    HandleDeleteLetterType,
    HandleCloneLetterType,
    HandleGetLetterTypeOptions,
    HandleGetApproverCandidates,
    HandleGetPromptAutoValues,
    HandleLetterTypeCoverage,
} from '../controllers/LetterType.controller.js';
import { VerifyHRorAdminToken, VerifyAnyAuthenticatedUser } from '../middlewares/Auth.middleware.js';
import { authorizeOrRole } from '../middlewares/authorizePermission.js';

const router = express.Router();

// Guard style copied from routes/JobGrade.route.js + routes/EmployeeDocument.route.js:
// authorizeOrRole() keeps the legacy HR/Admin roles working while also admitting a
// permitted employee who holds the RBAC key. Reads use LETTER_VIEW, writes use
// LETTER_TEMPLATE_MANAGE (both registered in config/permissions_registry.json).
const readAuth = [VerifyAnyAuthenticatedUser, authorizeOrRole('LETTER_VIEW', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin')];
const writeAuth = [VerifyHRorAdminToken, authorizeOrRole('LETTER_TEMPLATE_MANAGE', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin')];

// ─── Enum registry (frontend must never hardcode these) ───────────────────────
router.get('/meta/options', ...readAuth, HandleGetLetterTypeOptions);
// Who can approve a given org's letters (that org + its ANCESTORS — see the handler for
// why descendants are excluded). Behind writeAuth: it is only ever used while CONFIGURING
// a letter type, and it discloses the names of the group's HR users.
router.get('/meta/approver-candidates', ...writeAuth, HandleGetApproverCandidates);

// What the issue form fills in by itself for a company — the prompt answers read from
// configuration it already maintains (Working Hours), rather than typed. readAuth, same
// gate as the letter-type list it pairs with: one company's working-hours policy, and
// nothing about any person.
router.get('/meta/auto-values', ...readAuth, HandleGetPromptAutoValues);

// Which company has which letter types, for the caller's whole org scope, in ONE request.
// readAuth: it lists the NAMES of the letters each company in the caller's own tree issues,
// which is exactly what the per-company list endpoint already discloses one org at a time.
router.get('/meta/coverage', ...readAuth, HandleLetterTypeCoverage);

// ─── Read ─────────────────────────────────────────────────────────────────────
router.get('/all', ...readAuth, HandleAllLetterTypes);

// ─── Write ────────────────────────────────────────────────────────────────────
router.post('/create', ...writeAuth, HandleCreateLetterType);
// Clone a system default (or duplicate an org type) into the caller's organization.
// This is the ONLY sanctioned way to "edit" a system default — see the controller header.
router.post('/clone/:letterTypeID', ...writeAuth, HandleCloneLetterType);
router.patch('/update/:letterTypeID', ...writeAuth, HandleUpdateLetterType);
router.delete('/delete/:letterTypeID', ...writeAuth, HandleDeleteLetterType);

// Param route LAST so it cannot swallow /all, /create, /clone/... etc.
router.get('/:letterTypeID', ...readAuth, HandleGetLetterType);

export default router;
