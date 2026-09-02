import express from 'express';
import {
    HandleAutomationMap,
    HandleUpdateBinding,
    HandleDryRun,
    HandleAutomationRuns,
} from '../controllers/LetterAutomation.controller.js';
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js';
import { authorizeOrRole } from '../middlewares/authorizePermission.js';

const router = express.Router();

/**
 * Automation console — which letters send themselves, and whether that is working.
 *
 * Guarded with LETTER_TEMPLATE_MANAGE, the same key as configuring a letter type, because
 * that is exactly what this page does: it edits `policy.autoTriggerEvent` and
 * `policy.autoTriggerEnabled`, just from a map instead of thirteen separate dialogs.
 * Giving it a weaker read permission would let someone who cannot configure automation see
 * every employee name that has had a letter auto-issued, which the run history carries.
 *
 * VerifyHRorAdminToken (not VerifyAnyAuthenticatedUser): only an HR user or the platform
 * Admin can ever act here, and `req.ORGID` from the HR token is what pins the console to
 * one company. `authorizeOrRole` keeps the legacy HR/Admin roles working alongside RBAC,
 * matching routes/LetterType.route.js.
 */
const manageAuth = [
    VerifyHRorAdminToken,
    authorizeOrRole('LETTER_TEMPLATE_MANAGE', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin'),
];

// The whole map: every event × the letters bound to it, with health and last-fired.
router.get('/map', ...manageAuth, HandleAutomationMap);

// What actually happened. Dry runs excluded unless asked for.
router.get('/runs', ...manageAuth, HandleAutomationRuns);

// "What would happen if this fired right now?" — evaluates everything, issues nothing.
router.post('/dry-run', ...manageAuth, HandleDryRun);

// Pause / resume a binding, or bind a letter to a different event.
router.patch('/binding/:letterTypeID', ...manageAuth, HandleUpdateBinding);

export default router;
