import express from 'express';
import {
    HandleInitiateProbation,
    HandleGetAllProbations,
    HandleGetProbation,
    HandleGetEmployeePolicy,
    HandleConfirmEmployee,
    HandleExtendProbation,
    HandleTerminateDuringProbation,
    HandleBulkProbationAction,
    HandleUpdateNoticePeriod,
    HandleGetDueSoon,
    HandleEmployeeGetMyProbation,
    HandleGetManagerReviewReport,
    HandleGetProbationSummary,
    HandleGetProbationRegister,
    HandleGetProbationExtensionLog,
    HandleGetEmployeeProbationHistory,
} from '../controllers/Probation.controller.js';
import {
    VerifyHRorAdminToken,
    VerifyEmployeeToken,
} from '../middlewares/Auth.middleware.js';
import { authorizeOrRole } from '../middlewares/authorizePermission.js';

const router = express.Router();

// Every HR/Admin/Owner route in this module carries the same gate.
const canManage = [
    VerifyHRorAdminToken,
    authorizeOrRole('PROBATION_MANAGE', 'HR-HR', 'HR-Admin', 'Admin'),
];

// ── Employee self-service ─────────────────────────────────────────────────────
router.get('/my', VerifyEmployeeToken, HandleEmployeeGetMyProbation);

// ── HR / Admin / Owner management ─────────────────────────────────────────────
// Static paths MUST stay above '/:id' — '/policy/x' would otherwise be swallowed.
router.get('/all',       ...canManage, HandleGetAllProbations);
router.get('/due-soon',  ...canManage, HandleGetDueSoon);
router.get('/policy/:employeeId', ...canManage, HandleGetEmployeePolicy);

// ── Reports ───────────────────────────────────────────────────────────────────
// Same gate as the list: these read exactly the data /all already exposes, just
// sliced for reporting, so a separate permission would only add a way to get the
// two out of step.
router.get('/reports/manager-review',      ...canManage, HandleGetManagerReviewReport);
router.get('/reports/summary',             ...canManage, HandleGetProbationSummary);
router.get('/reports/register',            ...canManage, HandleGetProbationRegister);
router.get('/reports/extensions',          ...canManage, HandleGetProbationExtensionLog);
router.get('/reports/history/:employeeId', ...canManage, HandleGetEmployeeProbationHistory);

router.post('/initiate', ...canManage, HandleInitiateProbation);
router.post('/bulk',     ...canManage, HandleBulkProbationAction);

router.patch('/confirm/:id',   ...canManage, HandleConfirmEmployee);
router.patch('/extend/:id',    ...canManage, HandleExtendProbation);
router.patch('/terminate/:id', ...canManage, HandleTerminateDuringProbation);
router.patch('/notice-period/:employeeId', ...canManage, HandleUpdateNoticePeriod);

// Catch-all last: accepts a Probation _id or the derived "emp:<employeeId>" handle.
router.get('/:id', ...canManage, HandleGetProbation);

export default router;
