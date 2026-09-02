import express from "express";
import {
    HandleUploadEmployeeDocument,
    HandleListEmployeeDocuments,
    HandleVerifyEmployeeDocument,
    HandleUpdateEmployeeDocument,
    HandleDeleteEmployeeDocument,
    HandleExpiringEmployeeDocuments,
} from "../controllers/EmployeeDocument.controller.js";
import { VerifyAnyAuthenticatedUser, VerifyHRorAdminToken } from "../middlewares/Auth.middleware.js";
// Permission bridge: a permitted EMPLOYEE arrives with req.Role = their EMrole value
// ("Employee", a custom designation, ...), which NEVER matches the fixed "HR-*" strings.
// authorizeOrRole keeps every legacy role working AND admits any RBAC role holding the key.
import { authorizeOrRole } from "../middlewares/authorizePermission.js";
import { employeeDocUpload } from "../middlewares/upload.middleware.js";
import { withTenantAcrossUpload } from "../middlewares/tenantUpload.middleware.js";

const router = express.Router();

// Document MANAGEMENT (verify/update/delete/expiring) is HR/Admin only. Plain "Manager"
// (a team-lead employee) is intentionally excluded — canAccessOrg gates on req.ORGID, which
// would grant a Manager the WHOLE org subtree's document PII rather than their team scope.
const hrAdminAuth = [VerifyHRorAdminToken, authorizeOrRole("DOCUMENT_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin")];

// ── Shared (employee self-service pinned to self; HR/Admin org-scoped) ─────────
router.post("/upload", VerifyAnyAuthenticatedUser, withTenantAcrossUpload(employeeDocUpload.single("file")), HandleUploadEmployeeDocument);
// Employee self-service: /my lists the caller's OWN documents (resolveEmployee pins to
// req.EMid, ignoring any id). This is the employee-portal entry point; HR/Admin use
// /employee/:employeeId instead.
router.get("/my", VerifyAnyAuthenticatedUser, HandleListEmployeeDocuments);
router.get("/employee/:employeeId", VerifyAnyAuthenticatedUser, HandleListEmployeeDocuments);

// ── HR/Admin management ───────────────────────────────────────────────────────
router.get("/expiring", ...hrAdminAuth, HandleExpiringEmployeeDocuments);
router.patch("/:docId/verify", ...hrAdminAuth, HandleVerifyEmployeeDocument);
router.patch("/:docId", ...hrAdminAuth, HandleUpdateEmployeeDocument);
router.delete("/:docId", ...hrAdminAuth, HandleDeleteEmployeeDocument);

export default router;
