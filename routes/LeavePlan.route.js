import express from "express"
import {
    HandleCreateLeavePlan,
    HandleListLeavePlans,
    HandleGetLeavePlan,
    HandleUpdateLeavePlan,
    HandleDeleteLeavePlan,
    HandleCreateAssignmentRule,
    HandleListAssignmentRules,
    HandleUpdateAssignmentRule,
    HandleDeleteAssignmentRule,
    HandlePreviewAssignments,
    HandleApplyAssignments,
    HandleAssignPlanToEmployee,
    HandleResolveForEmployee
} from "../controllers/LeavePlan.controller.js"
import { VerifyHRorAdminToken } from "../middlewares/Auth.middleware.js"
import { authorizeOrRole } from "../middlewares/authorizePermission.js"

const router = express.Router()

// Plan CRUD
router.post("/create", VerifyHRorAdminToken, authorizeOrRole("LEAVE_PLAN_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleCreateLeavePlan)
router.get("/list", VerifyHRorAdminToken, authorizeOrRole("LEAVE_PLAN_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleListLeavePlans)

// Assignment Rule CRUD — declare BEFORE /:planID to avoid wildcard match
router.post("/rule/create", VerifyHRorAdminToken, authorizeOrRole("LEAVE_PLAN_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleCreateAssignmentRule)
router.get("/rule/list", VerifyHRorAdminToken, authorizeOrRole("LEAVE_PLAN_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleListAssignmentRules)
router.patch("/rule/:ruleID", VerifyHRorAdminToken, authorizeOrRole("LEAVE_PLAN_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleUpdateAssignmentRule)
router.delete("/rule/:ruleID", VerifyHRorAdminToken, authorizeOrRole("LEAVE_PLAN_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleDeleteAssignmentRule)

// Preview & Apply
router.get("/preview-assignments", VerifyHRorAdminToken, authorizeOrRole("LEAVE_PLAN_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandlePreviewAssignments)
router.post("/apply-assignments", VerifyHRorAdminToken, authorizeOrRole("LEAVE_PLAN_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleApplyAssignments)

// Resolve plan for an employee (debug/introspection)
router.get("/resolve/:employeeID", VerifyHRorAdminToken, authorizeOrRole("LEAVE_PLAN_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleResolveForEmployee)

// Manually set/clear a single employee's plan (one-off override)
router.patch("/assign/:employeeID", VerifyHRorAdminToken, authorizeOrRole("LEAVE_PLAN_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleAssignPlanToEmployee)

// Plan single CRUD by ID
router.get("/:planID", VerifyHRorAdminToken, authorizeOrRole("LEAVE_PLAN_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleGetLeavePlan)
router.patch("/:planID", VerifyHRorAdminToken, authorizeOrRole("LEAVE_PLAN_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleUpdateLeavePlan)
router.delete("/:planID", VerifyHRorAdminToken, authorizeOrRole("LEAVE_PLAN_MANAGE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleDeleteLeavePlan)

export default router
