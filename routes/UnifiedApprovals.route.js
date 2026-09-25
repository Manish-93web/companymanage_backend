import express from "express";
import { HandleGetApprovalInbox, HandleGetApprovalCounts, HandleGetSidebarCounts } from "../controllers/UnifiedApprovals.controller.js";
import { VerifyAnyAuthenticatedUser } from "../middlewares/Auth.middleware.js";

const router = express.Router();

// Single cross-module "pending approvals" surface for Managers, HR, Admin, and Owner —
// read-only aggregation over each module's own collection; every write still goes
// through that module's existing approve/reject endpoint (see UnifiedApprovalInbox.jsx).
router.get("/inbox", VerifyAnyAuthenticatedUser, HandleGetApprovalInbox);
router.get("/counts", VerifyAnyAuthenticatedUser, HandleGetApprovalCounts);
// Flat sidebar-key -> pending count map, for the Team-X/My-X badge on the Employee and
// Manager sidebars (both web and mobile — see Docs/SIDEBAR_HOW_IT_WORKS.md).
router.get("/sidebar-counts", VerifyAnyAuthenticatedUser, HandleGetSidebarCounts);

export default router;
