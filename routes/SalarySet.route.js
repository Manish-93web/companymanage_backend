import express from 'express'
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js'
import { authorize } from '../middlewares/authorizePermission.js'
import { HandleActiveSalarySets, HandleAllSalarySets, HandleCreateSalarySet, HandleDeleteSalarySet, HandleUpdateSalarySet, HandleUpdateStatutoryBase } from '../controllers/SalarySet.controller.js'

const router = express.Router()

// RBAC-gated (was RoleAuthorization HR-list): reads need PAYROLL_VIEW, writes PAYROLL_EDIT,
// so a permitted Employee (e.g. Accounts Executive) can drive the salaries page.
router.post('/create', VerifyHRorAdminToken, authorize('PAYROLL_EDIT'), HandleCreateSalarySet)
router.get('/all', VerifyHRorAdminToken, authorize('PAYROLL_VIEW'), HandleAllSalarySets)
router.get('/active', VerifyHRorAdminToken, authorize('PAYROLL_VIEW'), HandleActiveSalarySets)
router.patch('/update', VerifyHRorAdminToken, authorize('PAYROLL_EDIT'), HandleUpdateSalarySet)
// Bulk PF/ESI wage-base picker (Statutory Config page)
router.patch('/statutory-base', VerifyHRorAdminToken, authorize('PAYROLL_EDIT'), HandleUpdateStatutoryBase)
router.delete('/delete/:id', VerifyHRorAdminToken, authorize('PAYROLL_EDIT'), HandleDeleteSalarySet)

export default router
