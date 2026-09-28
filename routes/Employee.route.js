import express from "express"
import { HandleAllEmployees, HandleEmployeeUpdate, HandleEmployeeByHR, HandleEmployeeByEmployee, HandleAllEmployeesIDS, HandleResetEmployeePassword, HandleBulkResetEmployeePassword, HandleGetEmployeeLeaveBalances, HandleGetAllEmployeesLeaveBalances, HandleBulkUpdateWeeklyOffs, HandleBulkUpdateEmployeeFields, HandleDeleteLeaveBalance, HandleUpdateEmployeeLeaveBalance, HandleUpdateEmployeePhoto, HandleGetEmploymentHistory, HandleGetOrgChartNode, HandleRevealPii, HandleExportEmployees } from "../controllers/Employee.controller.js"
import { VerifyHRToken, VerifyHRorAdminToken, VerifyEmployeeToken, VerifyAnyAuthenticatedUser } from "../middlewares/Auth.middleware.js"
import { authorizeOrRole, authorize } from "../middlewares/authorizePermission.js"
import { imageUpload } from "../middlewares/upload.middleware.js"
import { withTenantAcrossUpload } from "../middlewares/tenantUpload.middleware.js"

const router = express.Router()


// Core employee list. Keeps every prior role (incl. Manager) AND adds employees who hold
// EMPLOYEE_VIEW (e.g. an Accounts Executive) so elevated payroll pages can load the picker.
router.get("/all", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleAllEmployees)

// Server-side Employees export (Docs/EXCEL_EXPORT_HOW_IT_WORKS.md) — a brand-new route, so
// plain `authorize()` (no hardcoded role list): the frontend Export button carries no
// PermissionGate of its own, so this mirrors EMPLOYEE_VIEW, the permission that already gates
// the whole Employees page route (DashboardRoutes.jsx).
router.get("/export", VerifyHRorAdminToken, authorize("EMPLOYEE_VIEW", { allowHRLegacyFallback: false }), HandleExportEmployees)

// Picker list for elevated payroll pages too — an Employee-type user holding
// EMPLOYEE_VIEW (e.g. HR staff logged in via the Employee portal, or an Accounts
// Executive) has req.Role equal to their EMrole/Employee.role value ("HR", custom
// designation, etc.), which never matches the fixed HR-* strings below. Mirror the
// authorizeOrRole bridge used by GET /all just above so that case isn't 403'd.
router.get("/all-employees-ids", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager", "Employee"), HandleAllEmployeesIDS)

router.patch("/update-employee", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleEmployeeUpdate)

router.patch("/bulk-weekly-off", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleBulkUpdateWeeklyOffs)

// Pure permission-based (no hardcoded role-name fallback) — EMPLOYEE_EDIT decides access
// for any role, custom roles included, not just the legacy HR-*/Admin set above.
router.post("/bulk-update-fields", VerifyHRorAdminToken, authorize("EMPLOYEE_EDIT", { allowHRLegacyFallback: false }), HandleBulkUpdateEmployeeFields)

router.get("/by-HR/:employeeId", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleEmployeeByHR)

// Reveal a single masked PII field for one employee, re-authenticated with the caller's own
// password (Docs/PII_SECURITY_HARDENING_PLAN.md, sequencing step 4). VerifyHRorAdminToken, NOT
// VerifyAnyAuthenticatedUser — the first pass used VerifyAnyAuthenticatedUser reasoning that it
// covers Admin/HR/Employee alike, but that middleware never calls attachScope() (only
// VerifyEmployeeToken/VerifyHRToken/VerifyHRorAdminToken do), so req.scopeOrganizationIDs was
// never populated and isOrgInScope() silently ignored a caller's explicit multi-org grant —
// confirmed via a real re-audit (a granted HR got a false-negative 404). VerifyHRorAdminToken
// still accepts an Employee/Manager token (its EMid branch also calls attachScope), so no
// caller population is lost — it just also fixes the scope-attachment gap.
router.post("/:employeeId/reveal-pii", VerifyHRorAdminToken, HandleRevealPii)

// Rejoin lifecycle — prior-spell chain for the employee profile's Employment History card
router.get("/:employeeId/employment-history", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleGetEmploymentHistory)

router.get("/by-employee", VerifyAnyAuthenticatedUser, HandleEmployeeByEmployee)

// Org Chart (People View) — one endpoint for every role (Admin/Owner/HR/Manager/Employee).
// Authenticated-only, no permission key: same "read-only reference data everybody needs"
// bucket as GET /department/tree and GET /designation/tree, deliberately not gated on
// EMPLOYEE_VIEW (a rank-and-file Employee holds no PermissionAssignment by default and
// would otherwise be locked out of a feature meant for them too). Scope is resolved from
// the token inside the handler, same as every other endpoint here.
router.get("/org-chart", VerifyAnyAuthenticatedUser, HandleGetOrgChartNode)

// Profile photo upload — binary multipart (field "file") straight to blob, NO base64.
// No HR approval needed (unlike other profile fields, which go through the
// ProfileUpdateRequest flow). Employees hit their own record; HR/Admin pass employeeId.
router.post("/photo", VerifyAnyAuthenticatedUser, withTenantAcrossUpload(imageUpload.single("file")), HandleUpdateEmployeePhoto)

router.get("/leave-balances", VerifyEmployeeToken, HandleGetEmployeeLeaveBalances)

router.get("/all-leave-balances", VerifyHRorAdminToken, authorizeOrRole("LEAVE_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleGetAllEmployeesLeaveBalances)

router.post("/reset-password", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleResetEmployeePassword)

// Bulk twin. Pure permission-based (no hardcoded role-name fallback), matching
// /bulk-update-fields — EMPLOYEE_EDIT decides access for any role, custom roles included.
// Serves the PREVIEW too: the same handler with `dryRun: true` computes and validates every
// row and writes nothing, so what the admin approves is what gets written.
router.post("/bulk-reset-password", VerifyHRorAdminToken, authorize("EMPLOYEE_EDIT", { allowHRLegacyFallback: false }), HandleBulkResetEmployeePassword)

// Delete (reset) leave balances — org-wide, or scoped to a specific org or employee
router.delete("/leave-balances/reset", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_VIEW", "HR-Admin", "Admin"), HandleDeleteLeaveBalance)

// Per-employee leave balance correction (opening/adjustment values)
router.put("/:employeeID/leave-balance", VerifyHRorAdminToken, authorizeOrRole("LEAVE_BALANCE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleUpdateEmployeeLeaveBalance)



export default router