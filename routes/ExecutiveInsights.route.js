import express from "express";
import {
    HandleModuleStatus,
    HandlePayrollCostByDepartment,
    HandleComplianceHealth,
    HandleDataQuality,
    HandleAttendancePatterns,
    HandleWorkforce,
    HandlePortfolioLiabilities,
    HandlePortfolioStatus,
    HandlePortfolioStatusDetail,
    HandleManagerBehaviour,
    HandleGrievanceAnalytics,
    HandleGetScoreConfig,
    HandleUpdateScoreConfig,
    HandleListReportViews,
    HandleGetReportView,
    HandleSaveReportView,
    HandleDeleteReportView,
    HandleEmployeeFacts,
    HandleSendReportViewNow,
} from "../controllers/ExecutiveInsights.controller.js";
import { VerifyHRorAdminToken } from "../middlewares/Auth.middleware.js";
import { authorize } from "../middlewares/authorizePermission.js";

const router = express.Router();

// EXEC_INSIGHTS_VIEW is bundled only into the Owner super-role (see utils/seedDefaultRoles.js
// — Owner pulls every registry key live; no other default role lists it) — so this gate alone
// keeps regular HR-Admin/HR-Manager/Manager logins out, independent of the sidebar's org toggle.
//
// { allowHRLegacyFallback: false } is REQUIRED here, unlike most authorize() call sites
// (e.g. StatutoryReports.route.js's REPORTS_VIEW gate leaves it at its true default). The
// default true is a "wave through" fallback for any HR-type login (HR-Admin/HR-Manager/
// HR-HR/Owner) that has NO PermissionAssignment document at all — fine for a widely-shared
// permission like REPORTS_VIEW, but it would silently defeat this route's entire purpose:
// an unconfigured HR login with zero assignment would reach an Owner-only endpoint without
// ever holding EXEC_INSIGHTS_VIEW. An actual Owner IS assigned via PermissionAssignment (see
// project_owner_rbac_enablement — the Owner role is granted through the same assignment
// mechanism), so this never blocks a real Owner; it only closes the leak for everyone else.
const allowedRoles = authorize("EXEC_INSIGHTS_VIEW", { allowHRLegacyFallback: false });

// Report Builder (Docs/CUSTOM_REPORT_BUILDER_HOW_IT_WORKS.md §0d) now also has its own
// standalone route + permission (REPORT_BUILDER_VIEW), independent of Executive
// Insights/Owner-only — an HR-Admin holding just this permission can use Report Builder
// without EXEC_INSIGHTS_VIEW. authorize() takes an array as OR semantics (either key
// unlocks it), so the routes Report Builder actually calls accept EITHER permission; every
// OTHER Executive Insights route below (status/workforce/portfolio-*/manager-behaviour/
// score-config/the plain Catalogue's own tab, etc.) stays EXEC_INSIGHTS_VIEW-only — widening
// those isn't part of this change, only what Report Builder itself reaches.
const allowedForReportBuilder = authorize(["EXEC_INSIGHTS_VIEW", "REPORT_BUILDER_VIEW"], { allowHRLegacyFallback: false });

router.get("/status", VerifyHRorAdminToken, allowedRoles, HandleModuleStatus);

// Tier A (Phase 2) — pure aggregation over existing payroll/statutory/employee data.
router.get("/payroll-cost-by-department", VerifyHRorAdminToken, allowedRoles, HandlePayrollCostByDepartment);
router.get("/compliance-health", VerifyHRorAdminToken, allowedRoles, HandleComplianceHealth);
// Also a Report Builder source (multiplexed via ?report= for attendance-patterns) — gate
// accepts REPORT_BUILDER_VIEW too, see the const's own comment above.
router.get("/data-quality", VerifyHRorAdminToken, allowedForReportBuilder, HandleDataQuality);

// Tier B (Phase 3) — Habitual Late Comers / Early Exit Pattern / Attendance Manipulation
// Suspicion, all from one multi-month attendance rollup. No schema change needed (see the
// handler's own doc comment for why Manipulation Suspicion was re-scoped to avoid one).
router.get("/attendance-patterns", VerifyHRorAdminToken, allowedForReportBuilder, HandleAttendancePatterns);

// Tier B (Phase 5) — Headcount Summary / Age Distribution / Attrition & Retention trend.
// Vacancy Count is deliberately absent: no sanctioned-headcount field exists to compute it
// from (the handler returns an explicit null + reason rather than a guessed number).
router.get("/workforce", VerifyHRorAdminToken, allowedRoles, HandleWorkforce);

// Owner Portfolio — statutory liability (computed vs challan-paid) rolled up across every
// organization in the caller's scope. No organizationID param: always the caller's whole
// scope, so a multi-org Owner sees every company with zero picking.
router.get("/portfolio-liabilities", VerifyHRorAdminToken, allowedRoles, HandlePortfolioLiabilities);

// Per-org payroll processing state (Not Started / Processing / Locked) + PF/ESI/PAN
// compliance %, bucketed per organization instead of blended — the "which of my companies
// needs attention right now" scan.
router.get("/portfolio-status", VerifyHRorAdminToken, allowedRoles, HandlePortfolioStatus);

// Employee-level detail behind one Payroll Status row — click-through target for "who
// exactly is behind this number" (processed list, or PF/ESI/PAN compliance misses).
router.get("/portfolio-status-detail", VerifyHRorAdminToken, allowedRoles, HandlePortfolioStatusDetail);

// Behaviour Analytics — per-approver leave-decision facts, the fairness comparison columns,
// and the Tier D Favouritism/Neglect scores computed from the org's own configurable weights.
router.get("/manager-behaviour", VerifyHRorAdminToken, allowedRoles, HandleManagerBehaviour);

// GRIEVANCE_MODULE_PLAN.md §7.1/§7.2 — per-manager grievance facts and the Conflict
// Probability score built from them. Same EXEC_INSIGHTS_VIEW gate as manager-behaviour, not
// GRIEVANCE_VIEW — this is a separate, Owner-only read of aggregated facts, never the
// underlying grievance documents themselves.
router.get("/grievance-analytics", VerifyHRorAdminToken, allowedRoles, HandleGrievanceAnalytics);

// Scoring weights, resolved exact-org → nearest ancestor → DigitalBrandAI defaults. Same
// EXEC_INSIGHTS_VIEW gate as everything else here: an Owner who can see the scores is the
// same person entitled to set what they mean for their own org tree.
router.get("/score-config", VerifyHRorAdminToken, allowedRoles, HandleGetScoreConfig);
router.put("/score-config", VerifyHRorAdminToken, allowedRoles, HandleUpdateScoreConfig);

// Report Builder (Phase 1, Docs/CUSTOM_REPORT_BUILDER_HOW_IT_WORKS.md) — named, shareable
// saved views over the 5 Catalogue reports above. Same EXEC_INSIGHTS_VIEW gate on every verb
// including writes, same reasoning score-config's PUT already uses: an Owner who can see the
// data is the same person entitled to save what they mean by "my view" of it.
router.get("/report-views", VerifyHRorAdminToken, allowedRoles, HandleListReportViews);
router.get("/report-views/:id", VerifyHRorAdminToken, allowedRoles, HandleGetReportView);
// ONE endpoint for both create and update — body.id present = update that view, absent =
// create a new one (see HandleSaveReportView's own doc comment).
router.post("/report-views", VerifyHRorAdminToken, allowedRoles, HandleSaveReportView);
router.delete("/report-views/:id", VerifyHRorAdminToken, allowedRoles, HandleDeleteReportView);
// Phase 3 — send a saved view's report by email right now (recipients from the body, or the
// view's own saved scheduleRecipients). Exists so a user can verify the compute → workbook →
// email pipeline works before trusting the unattended weekly cron (services/reportBuilderScheduler.js)
// with the exact same code path.
router.post("/report-views/:id/send-now", VerifyHRorAdminToken, allowedRoles, HandleSendReportViewNow);

// Report Builder (Phase 2) — the "Employee Facts" source, one row per active employee across
// every dimension/measure the builder can group/aggregate on (see HandleEmployeeFacts's own
// doc comment for the full reuse list). Same EXEC_INSIGHTS_VIEW gate as every other verb here.
router.get("/report-builder/employee-facts", VerifyHRorAdminToken, allowedRoles, HandleEmployeeFacts);

export default router;
