import express from "express";
import { VerifyAdminToken, VerifyHRorAdminToken } from "../middlewares/Auth.middleware.js";
// Permission bridge: a permitted EMPLOYEE arrives with req.Role = their EMrole value
// ("Employee", a custom designation, ...), which NEVER matches the fixed "HR-*" strings.
// authorizeOrRole keeps every legacy role working AND admits any RBAC role holding the key.
import { authorizeOrRole } from "../middlewares/authorizePermission.js";
import {
    HandleCreateOrganizationType,
    HandleGetAllOrganizationTypes,
    HandleUpdateOrganizationType,
    HandleDeleteOrganizationType
} from "../controllers/OrganizationType.controller.js";

const router = express.Router();

// Read: the (HR-shared) Organizations page needs the type list to render Levels and the
// edit dialog dropdown, so allow any HR/Manager/Admin to GET. Mutations stay Admin-only.
router.get("/all", VerifyHRorAdminToken, authorizeOrRole("ORG_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleGetAllOrganizationTypes);

// Mutations — Admin only
router.use(VerifyAdminToken);
router.post("/create", HandleCreateOrganizationType);
router.patch("/update/:id", HandleUpdateOrganizationType);
router.delete("/delete/:id", HandleDeleteOrganizationType);

export default router;
