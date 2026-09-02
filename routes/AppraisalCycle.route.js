import express from 'express'
import { VerifyHRorAdminToken, VerifyAnyAuthenticatedUser } from '../middlewares/Auth.middleware.js'
import { authorizeOrRole } from '../middlewares/authorizePermission.js'
import {
    HandleCreateAppraisalCycle,
    HandleGetAllAppraisalCycles,
    HandleGetAppraisalCycleById,
    HandleUpdateAppraisalCycle,
    HandleActivateAppraisalCycle,
    HandleCloseAppraisalCycle,
    HandleDeleteAppraisalCycle,
    HandleGetAppraisalCycleStats,
    HandleRunNormalization,
    HandleGetCalibrationData,
    HandleSaveCalibration,
    HandleGetActiveCyclesForEmployee,
} from '../controllers/AppraisalCycle.controller.js'
import { requireOrgFeature } from '../middlewares/requireOrgFeature.js'

const router = express.Router()

const hrOrAdmin = VerifyHRorAdminToken
const roles     = authorizeOrRole('APPRAISAL_MANAGE', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin')
// Read routes (list/detail/stats — e.g. the cycle-filter dropdown on Appraisals/Reports pages)
// need only APPRAISAL_VIEW, so a view-only role isn't blocked. Mutations stay APPRAISAL_MANAGE.
const viewRoles = authorizeOrRole('APPRAISAL_VIEW', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin')

// Employee / Manager: get active cycles for their org (used in cycle picker dropdowns)
router.get('/active',            VerifyAnyAuthenticatedUser, HandleGetActiveCyclesForEmployee)

// Gated: /create makes a Draft-status cycle shell; /activate is the REAL creation moment —
// it bulk-creates every eligible employee's Appraisal record (Appraisal.insertMany), the
// structural analog of Letters' issueOneLetter. Every other route here (update/close/delete/
// stats/normalize/calibration, and all GETs) acts on an already-existing cycle/appraisal or
// is read-only, so it stays ungated — same rule as Shifts/Letters/Loans.
router.post('/create',           hrOrAdmin, roles, requireOrgFeature('appraisalModuleEnabled'), HandleCreateAppraisalCycle)
router.get('/all',               hrOrAdmin, viewRoles, HandleGetAllAppraisalCycles)
router.get('/one/:id',           hrOrAdmin, viewRoles, HandleGetAppraisalCycleById)
router.patch('/update/:id',      hrOrAdmin, roles, HandleUpdateAppraisalCycle)
router.patch('/activate/:id',    hrOrAdmin, roles, requireOrgFeature('appraisalModuleEnabled'), HandleActivateAppraisalCycle)
router.patch('/close/:id',       hrOrAdmin, roles, HandleCloseAppraisalCycle)
router.delete('/delete/:id',     hrOrAdmin, roles, HandleDeleteAppraisalCycle)
router.get('/stats/:id',         hrOrAdmin, viewRoles, HandleGetAppraisalCycleStats)

// Bell curve normalization routes
router.post('/normalize/:id',    hrOrAdmin, roles, HandleRunNormalization)
router.get('/calibration/:id',   hrOrAdmin, roles, HandleGetCalibrationData)
router.post('/calibration/:id',  hrOrAdmin, roles, HandleSaveCalibration)

export default router
