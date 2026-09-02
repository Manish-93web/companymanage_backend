import express from "express"
import { HandleCreateDesignation, HandleAllDesignations, HandleDesignation, HandleUpdateDesignation, HandleDeleteDesignation, HandleDesignationTree, HandleDesignationDescendants } from "../controllers/Designation.controller.js"
import { VerifyHRToken, VerifyHRorAdminToken, VerifyAnyAuthenticatedUser } from "../middlewares/Auth.middleware.js"
import { authorizeOrRole } from "../middlewares/authorizePermission.js"

const router = express.Router()

// Write gates mirror the UI's PermissionGate keys (ORG_CREATE/ORG_EDIT/ORG_DELETE).
router.post("/create-designation", VerifyHRorAdminToken, authorizeOrRole("ORG_CREATE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleCreateDesignation)
router.get("/all", VerifyAnyAuthenticatedUser, authorizeOrRole("EMPLOYEE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager", "Employee", "HR"), HandleAllDesignations)
router.get("/tree", VerifyAnyAuthenticatedUser, authorizeOrRole("EMPLOYEE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager", "Employee", "HR"), HandleDesignationTree)
router.get("/descendants/:designationID", VerifyAnyAuthenticatedUser, authorizeOrRole("EMPLOYEE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager", "Employee", "HR"), HandleDesignationDescendants)
router.get("/:designationID", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager", "Employee", "HR"), HandleDesignation)
router.patch("/update-designation", VerifyHRorAdminToken, authorizeOrRole("ORG_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleUpdateDesignation)
router.delete("/delete-designation", VerifyHRorAdminToken, authorizeOrRole("ORG_DELETE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleDeleteDesignation)

export default router


