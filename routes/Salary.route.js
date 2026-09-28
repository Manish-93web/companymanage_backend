import express from 'express'
import { HandleCreateSalary, HandleAllSalary, HandleSalary, HandleUpdateSalary, HandleDeleteSalary, HandleSalaryCtcPreview, HandleSalaryCtcForRecord, HandleSalaryBreakupPreview, HandleQuickAssignSalary, HandleExportSalaries } from '../controllers/Salary.controller.js'
import { VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js'
import { authorize } from '../middlewares/authorizePermission.js'
const router = express.Router()

// RBAC-gated (was RoleAuthorization HR-list): admits Admin/HR by legacy fallback AND
// any Employee holding the payroll permission (e.g. an "Accounts Executive" employee).
router.post("/create-salary", VerifyHRorAdminToken, authorize("PAYROLL_EDIT", { allowHRLegacyFallback: false }), HandleCreateSalary)

// Live CTC pricing while the Create/Update Salary dialog is being filled in — read-only.
router.post("/ctc-preview", VerifyHRorAdminToken, authorize("PAYROLL_EDIT", { allowHRLegacyFallback: false }), HandleSalaryCtcPreview)

// Resolves the structure to rupees and reconciles it against the entered Total Salary, using
// the very engine that will run on save. Read-only. Declared before the "/:salaryID" GET for
// the same reason /notice/channels is — a literal path segment must not be reachable as an id.
router.post("/preview-breakup", VerifyHRorAdminToken, authorize("PAYROLL_EDIT", { allowHRLegacyFallback: false }), HandleSalaryBreakupPreview)

router.get("/all", VerifyHRorAdminToken, authorize("PAYROLL_VIEW", { allowHRLegacyFallback: false }), HandleAllSalary)

// Server-side export (Docs/EXCEL_EXPORT_HOW_IT_WORKS.md) — same PAYROLL_EXPORT permission the
// frontend's export button PermissionGate checks, so anyone granted it (not just "Admin") can
// use it. Declared before "/:salaryID" so the literal segment is never read as an id.
router.get("/export", VerifyHRorAdminToken, authorize("PAYROLL_EXPORT", { allowHRLegacyFallback: false }), HandleExportSalaries)

// Set a structure for employees who have none — the Salaries page's "Salary Not Set" filter,
// one employee (inline cell) or many (selected rows) through the same call. Declared before
// the "/:salaryID" GET below so the literal segment is never read as an id.
router.post("/quick-assign", VerifyHRorAdminToken, authorize("PAYROLL_EDIT", { allowHRLegacyFallback: false }), HandleQuickAssignSalary)

// CTC for one record — serves the stored value, or lazily prices + backfills it for
// records saved before CTC pricing existed (Bulk Onboard / bulk-import / pre-feature).
router.get("/:salaryID/ctc", VerifyHRorAdminToken, authorize("PAYROLL_VIEW", { allowHRLegacyFallback: false }), HandleSalaryCtcForRecord)

router.get("/:salaryID", VerifyHRorAdminToken, authorize("PAYROLL_VIEW", { allowHRLegacyFallback: false }), HandleSalary)

router.patch("/update-salary", VerifyHRorAdminToken, authorize("PAYROLL_EDIT", { allowHRLegacyFallback: false }), HandleUpdateSalary)

router.delete("/delete-salary/:salaryID", VerifyHRorAdminToken, authorize("PAYROLL_EDIT", { allowHRLegacyFallback: false }), HandleDeleteSalary)

export default router