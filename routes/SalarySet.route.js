import express from 'express'
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js'
import { authorize } from '../middlewares/authorizePermission.js'
import { HandleActiveSalarySets, HandleAllSalarySets, HandleCreateSalarySet, HandleDeleteSalarySet, HandleExportSalarySets, HandleUpdateSalarySet, HandleUpdateStatutoryBase } from '../controllers/SalarySet.controller.js'

const router = express.Router()

// RBAC-gated (was RoleAuthorization HR-list): reads need PAYROLL_VIEW, writes PAYROLL_EDIT,
// so a permitted Employee (e.g. Accounts Executive) can drive the salaries page.
router.post('/create', VerifyHRorAdminToken, authorize('PAYROLL_EDIT', { allowHRLegacyFallback: false }), HandleCreateSalarySet)
router.get('/all', VerifyHRorAdminToken, authorize('PAYROLL_VIEW', { allowHRLegacyFallback: false }), HandleAllSalarySets)
router.get('/active', VerifyHRorAdminToken, authorize('PAYROLL_VIEW', { allowHRLegacyFallback: false }), HandleActiveSalarySets)
// Server-side export (Docs/EXCEL_EXPORT_HOW_IT_WORKS.md) — same permission key the frontend's
// export button PermissionGate checks. Registered before no other route shares this prefix, so
// there's no /:id-style collision to worry about.
router.get('/export', VerifyHRorAdminToken, authorize('PAYROLL_EXPORT', { allowHRLegacyFallback: false }), HandleExportSalarySets)
router.patch('/update', VerifyHRorAdminToken, authorize('PAYROLL_EDIT', { allowHRLegacyFallback: false }), HandleUpdateSalarySet)
// Bulk PF/ESI wage-base picker (Statutory Config page)
router.patch('/statutory-base', VerifyHRorAdminToken, authorize('PAYROLL_EDIT', { allowHRLegacyFallback: false }), HandleUpdateStatutoryBase)
router.delete('/delete/:id', VerifyHRorAdminToken, authorize('PAYROLL_EDIT', { allowHRLegacyFallback: false }), HandleDeleteSalarySet)

export default router
