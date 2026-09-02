import express from "express"
import {
    HandleAllCategories,
    HandleActiveCategories,
    HandleCreateCategory,
    HandleUpdateCategory,
    HandleDeleteCategory
} from "../controllers/ReimbursementCategory.controller.js"
import { VerifyHRorAdminToken, VerifyAnyAuthenticatedUser } from "../middlewares/Auth.middleware.js"
// Permission bridge: a permitted EMPLOYEE arrives with req.Role = their EMrole value
// ("Employee", a custom designation, ...), which NEVER matches the fixed "HR-*" strings.
// authorizeOrRole keeps every legacy role working AND admits any RBAC role holding the key.
import { authorizeOrRole } from "../middlewares/authorizePermission.js";

const router = express.Router()

// Admin/HR list — includes inactive, scoped by org hierarchy
router.get("/all", VerifyHRorAdminToken, authorizeOrRole("STATUTORY_CONFIG", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleAllCategories)

// Employee-facing list — active only; used by the new-claim form
router.get("/active", VerifyAnyAuthenticatedUser, authorizeOrRole("STATUTORY_CONFIG", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager", "Employee", "HR"), HandleActiveCategories)

router.post("/create", VerifyHRorAdminToken, authorizeOrRole("STATUTORY_CONFIG", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleCreateCategory)
router.patch("/update", VerifyHRorAdminToken, authorizeOrRole("STATUTORY_CONFIG", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleUpdateCategory)
router.delete("/delete", VerifyHRorAdminToken, authorizeOrRole("STATUTORY_CONFIG", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleDeleteCategory)

export default router
