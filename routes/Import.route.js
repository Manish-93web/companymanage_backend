import express from "express";
import { VerifyHRorAdminToken } from "../middlewares/Auth.middleware.js";
import { authorizeOrRole } from "../middlewares/authorizePermission.js";
import { upload } from "../middlewares/upload.middleware.js";
import {
    HandleImportDepartments,
    HandleImportDesignations,
    HandleImportEmployees
} from "../controllers/Import.controller.js";
// Reused as-is (same createOrgEntity-based logic, all-or-none rollback, per-row org-scope
// check via isOrgInScope) — HR's editable-preview import posts already-parsed JSON rows
// here instead of a raw file, so no new bulk-create logic is written for HR.
import {
    HandleBulkCreateDepartmentsForAdmin,
    HandleBulkCreateDesignationsForAdmin
} from "../controllers/Admin.controller.js";

const router = express.Router();

router.post("/departments", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), upload.single('file'), HandleImportDepartments);
router.post("/designations", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), upload.single('file'), HandleImportDesignations);
router.post("/employees", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_CREATE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), upload.single('file'), HandleImportEmployees);
router.post("/departments/bulk", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleBulkCreateDepartmentsForAdmin);
router.post("/designations/bulk", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleBulkCreateDesignationsForAdmin);

export default router;
