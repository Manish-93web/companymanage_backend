import express from 'express'
import { HandleKioskGetEmployees, HandleKioskMarkAttendance, HandleKioskUpdateTimestamps } from '../controllers/Kiosk.controller.js'

const router = express.Router()

// Public routes — no auth required (kiosk terminal use)
router.get('/employees', HandleKioskGetEmployees)
router.post('/mark-attendance', HandleKioskMarkAttendance)
router.post('/update-timestamps', HandleKioskUpdateTimestamps)

export default router
