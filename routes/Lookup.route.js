import express from "express"
import {
    HandleCreateLookup,
    HandleListLookups,
    HandleListDomains,
    HandleUpdateLookup,
    HandleDeleteLookup,
    HandleGetEmployeeDateFields,
    HandleGetEmployeeFieldSchema
} from "../controllers/Lookup.controller.js"
import { VerifyHRorAdminToken, VerifyAnyAuthenticatedUser } from "../middlewares/Auth.middleware.js"
import { authorizeOrRole } from "../middlewares/authorizePermission.js"

const router = express.Router()

// Read-side — any authenticated user can read lookups they need (e.g. forms populating dropdowns)
router.get("/list", VerifyAnyAuthenticatedUser, HandleListLookups)
router.get("/domains", VerifyHRorAdminToken, authorizeOrRole("LOOKUP_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleListDomains)
router.get("/employee-date-fields", VerifyHRorAdminToken, authorizeOrRole("LEAVE_PLAN_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleGetEmployeeDateFields)
router.get("/employee-field-schema", VerifyHRorAdminToken, authorizeOrRole("LEAVE_PLAN_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleGetEmployeeFieldSchema)

// Write-side — HR/Admin only
router.post("/create", VerifyHRorAdminToken, authorizeOrRole("LOOKUP_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleCreateLookup)
router.patch("/:lookupID", VerifyHRorAdminToken, authorizeOrRole("LOOKUP_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleUpdateLookup)
router.delete("/:lookupID", VerifyHRorAdminToken, authorizeOrRole("LOOKUP_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleDeleteLookup)

export default router
