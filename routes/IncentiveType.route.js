import express from "express"
import {
    HandleAllIncentiveTypes,
    HandleActiveIncentiveTypes,
    HandleCreateIncentiveType,
    HandleUpdateIncentiveType,
    HandleDeleteIncentiveType
} from "../controllers/IncentiveType.controller.js"
import { VerifyHRorAdminToken, VerifyAnyAuthenticatedUser } from "../middlewares/Auth.middleware.js"
// Permission bridge: a permitted EMPLOYEE arrives with req.Role = their EMrole value
// ("Employee", a custom designation, ...), which NEVER matches the fixed "HR-*" strings.
// authorizeOrRole keeps every legacy role working AND admits any RBAC role holding the key.
import { authorizeOrRole } from "../middlewares/authorizePermission.js";

const router = express.Router()

router.get("/all", VerifyHRorAdminToken, authorizeOrRole("STATUTORY_CONFIG", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleAllIncentiveTypes)
router.get("/active", VerifyAnyAuthenticatedUser, authorizeOrRole("STATUTORY_CONFIG", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager", "Employee", "HR"), HandleActiveIncentiveTypes)
router.post("/create", VerifyHRorAdminToken, authorizeOrRole("STATUTORY_CONFIG", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleCreateIncentiveType)
router.patch("/update", VerifyHRorAdminToken, authorizeOrRole("STATUTORY_CONFIG", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleUpdateIncentiveType)
router.delete("/delete", VerifyHRorAdminToken, authorizeOrRole("STATUTORY_CONFIG", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleDeleteIncentiveType)

export default router
