import express from "express";
import { 
    HandleCreateWorkflow, 
    HandleGetAllWorkflows, 
    HandleGetWorkflowById,
    HandleUpdateWorkflow, 
    HandleDeleteWorkflow,
    HandleGetMyPendingTasks,
    HandleProcessAction,
    HandleUndoWorkflowAction,
    HandleGetWorkflowInstanceById,
    HandleGetWorkflowInstanceByTarget
} from "../controllers/ApprovalWorkflow.controller.js";
import { VerifyToken, VerifyHRorAdminToken } from "../middlewares/Auth.middleware.js";
import { authorizeOrRole } from "../middlewares/authorizePermission.js";

const router = express.Router();

// Real Admin (any org) OR an Owner-tier HR user with ROLE_MANAGE (own org tree only,
// enforced inside the controllers via guardOrgScope) — approval flows are configured
// per-org, same as sidebar-config/notification-config (see project memory on this pattern).
router.post("/create", VerifyHRorAdminToken, authorizeOrRole("ROLE_MANAGE", "Admin"), HandleCreateWorkflow);
router.get("/all", VerifyToken, HandleGetAllWorkflows);
router.get("/get/:id", VerifyToken, HandleGetWorkflowById);
router.patch("/update/:id", VerifyHRorAdminToken, authorizeOrRole("ROLE_MANAGE", "Admin"), HandleUpdateWorkflow);
router.delete("/delete/:id", VerifyHRorAdminToken, authorizeOrRole("ROLE_MANAGE", "Admin"), HandleDeleteWorkflow);

// User-specific Inbox
router.get("/my-pending", VerifyToken, HandleGetMyPendingTasks);
router.post("/action/:instanceId", VerifyToken, HandleProcessAction);
router.post("/undo/:instanceId", VerifyToken, HandleUndoWorkflowAction);

// Instance Queries
router.get("/instance/:id", VerifyToken, HandleGetWorkflowInstanceById);
router.get("/instance-by-target", VerifyToken, HandleGetWorkflowInstanceByTarget);

export default router;
