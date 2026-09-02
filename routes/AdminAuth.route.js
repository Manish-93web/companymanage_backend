import express from 'express'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { HandleAdminLogin, HandleAdminLogout, HandleAdminCheck } from '../controllers/AdminAuth.controller.js'
import { VerifyAdminToken } from '../middlewares/Auth.middleware.js'

const router = express.Router()

const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    keyGenerator: (req) => req.body?.email ? req.body.email.toString().toLowerCase().trim() : ipKeyGenerator(req),
    message: { success: false, message: 'Too many login attempts. Please try again after 15 minutes.' },
    standardHeaders: true,
    legacyHeaders: false,
})

router.post("/login", loginLimiter, HandleAdminLogin)

router.get("/check-login", VerifyAdminToken, HandleAdminCheck)

router.post("/logout", VerifyAdminToken, HandleAdminLogout)

export default router

