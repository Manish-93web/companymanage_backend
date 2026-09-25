import express from 'express'
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js'
import { authorizeOrRole } from '../middlewares/authorizePermission.js'
import {
    HandleSaveAppraisalTemplate,
    HandleGetAllAppraisalTemplates,
    HandleGetAppraisalTemplateById,
    HandleDeleteAppraisalTemplate
} from '../controllers/AppraisalTemplate.controller.js'

const router = express.Router()

// HR-Admin, HR-HR, HR-Manager, and system Admin can manage templates
const hrOrAdmin = VerifyHRorAdminToken
const roles = authorizeOrRole('APPRAISAL_MANAGE', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin')

// Single upsert endpoint — body.id present updates, absent creates. Replaces the old
// POST /create + PATCH /update/:id pair.
router.post('/save',        hrOrAdmin, roles, HandleSaveAppraisalTemplate)
router.get('/all',          hrOrAdmin, roles, HandleGetAllAppraisalTemplates)
router.get('/one/:id',      hrOrAdmin, roles, HandleGetAppraisalTemplateById)
router.delete('/delete/:id',hrOrAdmin, roles, HandleDeleteAppraisalTemplate)

export default router
