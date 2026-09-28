import express from "express"
import {
    HandleRequestSalaryRevision,
    HandleBulkRequestSalaryRevision,
    HandleApproveSalaryRevision,
    HandleBulkApproveSalaryRevisions,
    HandleRejectSalaryRevision,
    HandleListSalaryRevisions,
    HandleListRevisableEmployees,
    HandleDeleteSalaryRevision,
    HandleUpdateSalaryRevision
} from "../controllers/SalaryRevision.controller.js"
import { VerifyHRorAdminToken } from "../middlewares/Auth.middleware.js"
import { authorize } from "../middlewares/authorizePermission.js"

const router = express.Router()

// Permission keys are defined in config/permissions_registry.json:
//   PAYROLL_REVISE          → view list + request new revisions (single and bulk)
//   PAYROLL_REVISE_APPROVE  → approve / reject pending revisions (single and bulk)
//   PAYROLL_REVISE_OVERRIDE → edit / delete Approved or Rejected revisions
//                             (Pending edit/delete only needs PAYROLL_REVISE)
// The controller cross-checks PAYROLL_REVISE_OVERRIDE for status-elevated mutations
// against `req.userPermissions` (attached by authorize middleware).
//
// Bulk endpoints intentionally sit on the SAME permission as their single-row counterparts:
// doing a thing to 60 employees is the same authority as doing it to one, 60 times. Gating
// bulk higher would only push HR back to the slow path they already have.

router.get("/",                 VerifyHRorAdminToken, authorize("PAYROLL_REVISE", { allowHRLegacyFallback: false }),         HandleListSalaryRevisions)

// Literal path segments are declared first — an employee roster must not be reachable
// as though it were a revision id.
router.get("/eligible",         VerifyHRorAdminToken, authorize("PAYROLL_REVISE", { allowHRLegacyFallback: false }),         HandleListRevisableEmployees)

router.post("/request",         VerifyHRorAdminToken, authorize("PAYROLL_REVISE", { allowHRLegacyFallback: false }),         HandleRequestSalaryRevision)
// Same endpoint serves the dialog's live preview (`dryRun: true`, writes nothing) and the
// submit, so the grid HR approves is priced by the very code that creates the rows.
router.post("/bulk-request",    VerifyHRorAdminToken, authorize("PAYROLL_REVISE", { allowHRLegacyFallback: false }),         HandleBulkRequestSalaryRevision)

router.patch("/bulk-approve",   VerifyHRorAdminToken, authorize("PAYROLL_REVISE_APPROVE", { allowHRLegacyFallback: false }), HandleBulkApproveSalaryRevisions)
router.patch("/approve/:id",    VerifyHRorAdminToken, authorize("PAYROLL_REVISE_APPROVE", { allowHRLegacyFallback: false }), HandleApproveSalaryRevision)
router.patch("/reject/:id",     VerifyHRorAdminToken, authorize("PAYROLL_REVISE_APPROVE", { allowHRLegacyFallback: false }), HandleRejectSalaryRevision)
router.patch("/:id",            VerifyHRorAdminToken, authorize("PAYROLL_REVISE", { allowHRLegacyFallback: false }),         HandleUpdateSalaryRevision)
router.delete("/:id",           VerifyHRorAdminToken, authorize("PAYROLL_REVISE", { allowHRLegacyFallback: false }),         HandleDeleteSalaryRevision)

export default router
