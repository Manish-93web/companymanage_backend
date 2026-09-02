import express from "express";
import { VerifyHRorAdminToken } from "../middlewares/Auth.middleware.js";
import { authorizeOrRole } from "../middlewares/authorizePermission.js"
import { HandleGetLogs } from "../controllers/Log.controller.js";

const router = express.Router();

// Only Admins (or HRs with 'Admin' role) should see sensitive logs. 
router.get("/", VerifyHRorAdminToken, authorizeOrRole("AUDIT_LOG_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleGetLogs);

export default router;
