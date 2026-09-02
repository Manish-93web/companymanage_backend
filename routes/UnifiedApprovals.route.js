import express from "express";
import { HandleGetApprovalInbox, HandleGetApprovalCounts } from "../controllers/UnifiedApprovals.controller.js";
import { VerifyAnyAuthenticatedUser } from "../middlewares/Auth.middleware.js";

const router = express.Router();

// Single cross-module "pending approvals" surface for Managers, HR, Admin, and Owner —
// read-only aggregation over each module's own collection; every write still goes
// through that module's existing approve/reject endpoint (see UnifiedApprovalInbox.jsx).
router.get("/inbox", VerifyAnyAuthenticatedUser, HandleGetApprovalInbox);
router.get("/counts", VerifyAnyAuthenticatedUser, HandleGetApprovalCounts);

export default router;
