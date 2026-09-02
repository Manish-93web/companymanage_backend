import express from 'express'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { HandleHRSignup, HandleHRVerifyEmail, HandleHRResetverifyEmail, HandleHRLogin, HandleHRCheck, HandleHRLogout, HandleHRForgotPassword, HandleHRResetPassword, HandleHRcheckVerifyEmail } from '../controllers/HRAuth.controller.js'
import { VerifyHRorAdminToken, RoleAuthorization } from '../middlewares/Auth.middleware.js'

const router = express.Router()

const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    keyGenerator: (req) => (req.body?.identifier || req.body?.email) ? (req.body.identifier || req.body.email).toString().toLowerCase().trim() : ipKeyGenerator(req),
    message: { success: false, message: 'Too many login attempts. Please try again after 15 minutes.' },
    standardHeaders: true,
    legacyHeaders: false,
})

const forgotPasswordLimiter = rateLimit({
    windowMs: 60 * 60 * 1000, // 1 hour
    max: 5,
    message: { success: false, message: 'Too many password reset requests. Please try again after 1 hour.' },
    standardHeaders: true,
    legacyHeaders: false,
})

// HR Signup disabled - Only Admin can create Organizations and HRs
// router.post("/signup", HandleHRSignup)

router.post("/verify-email", VerifyHRorAdminToken, RoleAuthorization("HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleHRVerifyEmail)

router.post("/resend-verify-email", VerifyHRorAdminToken, RoleAuthorization("HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleHRResetverifyEmail)

router.post("/login", loginLimiter, HandleHRLogin)

router.get("/check-login", VerifyHRorAdminToken, RoleAuthorization("HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleHRCheck)

router.get("/check-verify-email", VerifyHRorAdminToken, RoleAuthorization("HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleHRcheckVerifyEmail)

router.post("/logout", HandleHRLogout)

router.post("/forgot-password", forgotPasswordLimiter, HandleHRForgotPassword)

router.post("/reset-password/:token", HandleHRResetPassword)


export default router
