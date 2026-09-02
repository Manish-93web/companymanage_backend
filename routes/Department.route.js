import express from "express"
import { HandleCreateDepartment, HandleAllDepartments, HandleDepartment, HandleUpdateDepartment, HandleDeleteDepartment, HandleDepartmentTree, HandleDepartmentDescendants } from "../controllers/Department.controller.js"
import { VerifyHRorAdminToken, VerifyAnyAuthenticatedUser } from "../middlewares/Auth.middleware.js"
import { authorizeOrRole } from "../middlewares/authorizePermission.js"

const router = express.Router()

// Write gates mirror the UI's PermissionGate keys (ORG_CREATE/ORG_EDIT/ORG_DELETE).
router.post("/create-department", VerifyHRorAdminToken, authorizeOrRole("ORG_CREATE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleCreateDepartment)

router.get("/all", VerifyAnyAuthenticatedUser, authorizeOrRole("EMPLOYEE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager", "Employee", "HR"), HandleAllDepartments)

router.get("/tree", VerifyAnyAuthenticatedUser, authorizeOrRole("EMPLOYEE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager", "Employee", "HR"), HandleDepartmentTree)

router.get("/descendants/:departmentID", VerifyAnyAuthenticatedUser, authorizeOrRole("EMPLOYEE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager", "Employee", "HR"), HandleDepartmentDescendants)

router.get("/:departmentID", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager", "Employee", "HR"), HandleDepartment)

router.patch("/update-department", VerifyHRorAdminToken, authorizeOrRole("ORG_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleUpdateDepartment)

router.delete("/delete-department", VerifyHRorAdminToken, authorizeOrRole("ORG_DELETE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleDeleteDepartment)


export default router