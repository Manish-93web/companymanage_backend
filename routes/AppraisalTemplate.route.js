import express from 'express'
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js'
import { authorizeOrRole } from '../middlewares/authorizePermission.js'
import {
    HandleCreateAppraisalTemplate,
    HandleGetAllAppraisalTemplates,
    HandleGetAppraisalTemplateById,
    HandleUpdateAppraisalTemplate,
    HandleDeleteAppraisalTemplate
} from '../controllers/AppraisalTemplate.controller.js'

const router = express.Router()

// HR-Admin, HR-HR, HR-Manager, and system Admin can manage templates
const hrOrAdmin = VerifyHRorAdminToken
const roles = authorizeOrRole('APPRAISAL_MANAGE', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin')

router.post('/create',      hrOrAdmin, roles, HandleCreateAppraisalTemplate)
router.get('/all',          hrOrAdmin, roles, HandleGetAllAppraisalTemplates)
router.get('/one/:id',      hrOrAdmin, roles, HandleGetAppraisalTemplateById)
router.patch('/update/:id', hrOrAdmin, roles, HandleUpdateAppraisalTemplate)
router.delete('/delete/:id',hrOrAdmin, roles, HandleDeleteAppraisalTemplate)

export default router
