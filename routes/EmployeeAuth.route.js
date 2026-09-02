import express from 'express'
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { HandleEmplyoeeSignup, HandleEmplyoeeVerifyEmail, HandleEmplyoeeLogout, HandleEmplyoeeLogin, HandleEmplyoeeForgotPassword, HandleEmplyoeeSetPassword, HandleResetEmplyoeeVerifyEmail, HandleEmployeeCheck, HandleEmployeeCheckVerifyEmail, HandleVerifyPasswordResetOTP } from '../controllers/EmplyoeeAuth.controller.js'
import { VerifyEmployeeToken, VerifyHRorAdminToken, RoleAuthorization } from '../middlewares/Auth.middleware.js'

const router = express.Router()

const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    // Key by email so different users don't share a bucket behind NAT/proxy
    keyGenerator: (req) => req.body?.email ? req.body.email.toString().toLowerCase().trim() : ipKeyGenerator(req),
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

router.post("/signup", VerifyHRorAdminToken, RoleAuthorization("HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleEmplyoeeSignup)

router.post("/verify-email", VerifyEmployeeToken, HandleEmplyoeeVerifyEmail)

router.post("/resend-verify-email", VerifyEmployeeToken, HandleResetEmplyoeeVerifyEmail)

router.post("/login", loginLimiter, HandleEmplyoeeLogin)

router.get("/check-login", VerifyEmployeeToken, HandleEmployeeCheck)

router.post("/logout", HandleEmplyoeeLogout)

router.post("/forgot-password", forgotPasswordLimiter, HandleEmplyoeeForgotPassword)

router.post("/reset-password/:token", HandleEmplyoeeSetPassword)

router.get("/check-verify-email", VerifyEmployeeToken, HandleEmployeeCheckVerifyEmail)

router.post("/verify-otp", forgotPasswordLimiter, HandleVerifyPasswordResetOTP)


export default router
