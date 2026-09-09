import express from "express"
import rateLimit, { ipKeyGenerator } from "express-rate-limit"
import { HandleUnifiedLogin, HandleVerifyDeviceOtp, HandleImpersonate, GetImpersonationCandidates } from "../controllers/UnifiedAuth.controller.js"
import { VerifyAdminToken } from "../middlewares/Auth.middleware.js"

const UnifiedAuthRouter = express.Router()

const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10,
    // Key by identifier (phone/email) so different users don't share a bucket behind NAT/proxy
    keyGenerator: (req) => req.body?.identifier ? req.body.identifier.toString().toLowerCase().trim() : ipKeyGenerator(req),
    message: { success: false, message: 'Too many login attempts. Please try again after 15 minutes.' },
    standardHeaders: true,
    legacyHeaders: false,
})

// POST /api/auth/login  — single entry point for all roles
UnifiedAuthRouter.post("/login", loginLimiter, HandleUnifiedLogin)

// POST /api/auth/verify-device-otp — completes Admin/HR mobile device verification
// after /login responds with requiresDeviceVerification (see utils/deviceBinding.js)
UnifiedAuthRouter.post("/verify-device-otp", loginLimiter, HandleVerifyDeviceOtp)

// Admin-only: fetch users available for impersonation by role
UnifiedAuthRouter.get("/impersonate/candidates", VerifyAdminToken, GetImpersonationCandidates)

// Admin-only: issue a short-lived impersonation token for a specific user
UnifiedAuthRouter.post("/impersonate", VerifyAdminToken, HandleImpersonate)

export default UnifiedAuthRouter
