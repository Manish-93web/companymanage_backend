import express from "express";
import { VerifyHRorAdminToken } from "../middlewares/Auth.middleware.js";
import { authorizeOrRole } from "../middlewares/authorizePermission.js";
import { upload } from "../middlewares/upload.middleware.js";
import {
    HandleImportDepartments,
    HandleImportDesignations,
    HandleImportEmployees
} from "../controllers/Import.controller.js";

const router = express.Router();

router.post("/departments", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), upload.single('file'), HandleImportDepartments);
router.post("/designations", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), upload.single('file'), HandleImportDesignations);
router.post("/employees", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_CREATE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), upload.single('file'), HandleImportEmployees);

export default router;
