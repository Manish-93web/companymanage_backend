import express from "express";
import {
    HandleGetDeputations,
    HandleAddDeputation,
    HandleUpdateDeputation,
    HandleEndDeputation,
    HandleSetPermanentSalaryOrg,
    HandleSubmitDeputation,
    HandleReleaseDeputation,
    HandleAcceptDeputation,
    HandleRejectDeputation,
    HandleExtendDeputation,
    HandleRepatriateDeputation,
    HandleConvertDeputationToTransfer,
    HandleImportDeputations,
} from "../controllers/Deputation.controller.js";
import { VerifyHRorAdminToken } from "../middlewares/Auth.middleware.js";
import { authorizeOrRole } from "../middlewares/authorizePermission.js";

const router = express.Router();

/**
 * §12.5 — these routes were gated on `RoleAuthorization(...)` alone, the pre-RBAC pattern.
 * `DEPUTATION_MANAGE` existed in the registry and gated the sidebar link, but no route ever
 * checked it: grant it to an Accounts Executive in the Roles UI and the menu item appeared
 * while every API call 403'd, because they hold no HR/Admin role. `VerifyHRorAdminToken`
 * deliberately accepts Employee tokens precisely so a permitted employee can reach these
 * screens — the route guard was what blocked them.
 *
 * `authorizeOrRole` keeps the legacy role list as a non-regression bridge (nobody loses
 * access) while making the permission key the thing that actually grants it (§10.4.1).
 *
 * The read route accepts EITHER key: `DEPUTATION_VIEW` is new, so existing assignments that
 * were granted `DEPUTATION_MANAGE` have not had it flattened into their permission cache yet
 * and would otherwise lose the register the moment this shipped.
 *
 * Org scoping is enforced inside the handlers via `guardDeputationWrite` (§12.2) — the
 * subject is an employee loaded by _id, not an organizationID on the request, so it cannot
 * be decided by middleware.
 */
const LEGACY_ROLES = ["HR-HR", "HR-Admin", "HR-Manager", "Admin"];

router.get("/", VerifyHRorAdminToken, authorizeOrRole(["DEPUTATION_VIEW", "DEPUTATION_MANAGE"], ...LEGACY_ROLES), HandleGetDeputations);
router.post("/add", VerifyHRorAdminToken, authorizeOrRole("DEPUTATION_MANAGE", ...LEGACY_ROLES), HandleAddDeputation);
router.patch("/update", VerifyHRorAdminToken, authorizeOrRole("DEPUTATION_MANAGE", ...LEGACY_ROLES), HandleUpdateDeputation);
router.patch("/end", VerifyHRorAdminToken, authorizeOrRole("DEPUTATION_MANAGE", ...LEGACY_ROLES), HandleEndDeputation);
router.patch("/set-permanent-salary-org", VerifyHRorAdminToken, authorizeOrRole("DEPUTATION_MANAGE", ...LEGACY_ROLES), HandleSetPermanentSalaryOrg);

/**
 * Phase 3 workflow (docs/DEPUTATION.md §6, §10.2). `DEPUTATION_APPROVE` is one key
 * checked against TWO org scopes inside the handler — release/reject-before-release
 * against the home org, accept/reject-on-arrival against the host org — so the route
 * layer cannot express the difference; both live on the same key here and the handler
 * decides which org actually gates the call. Submit/extend/repatriate/convert stay on
 * `DEPUTATION_MANAGE`, matching create/edit's scope in §10.1's grants table.
 *
 * No LEGACY_ROLES bridge on these five — they did not exist before Phase 3, so there is
 * no pre-RBAC behaviour to preserve. Admin still short-circuits inside `authorize()`.
 */
router.post("/submit", VerifyHRorAdminToken, authorizeOrRole("DEPUTATION_MANAGE", ...LEGACY_ROLES), HandleSubmitDeputation);
router.patch("/release", VerifyHRorAdminToken, authorizeOrRole("DEPUTATION_APPROVE"), HandleReleaseDeputation);
router.patch("/accept", VerifyHRorAdminToken, authorizeOrRole("DEPUTATION_APPROVE"), HandleAcceptDeputation);
router.patch("/reject", VerifyHRorAdminToken, authorizeOrRole("DEPUTATION_APPROVE"), HandleRejectDeputation);
router.patch("/extend", VerifyHRorAdminToken, authorizeOrRole("DEPUTATION_MANAGE", ...LEGACY_ROLES), HandleExtendDeputation);
router.patch("/repatriate", VerifyHRorAdminToken, authorizeOrRole("DEPUTATION_MANAGE", ...LEGACY_ROLES), HandleRepatriateDeputation);
router.post("/convert-to-transfer", VerifyHRorAdminToken, authorizeOrRole("DEPUTATION_MANAGE", ...LEGACY_ROLES), HandleConvertDeputationToTransfer);

// Excel import (Phase 4, added at the user's request) — same scope as /add, since a row
// creates exactly what /add creates.
router.post("/import", VerifyHRorAdminToken, authorizeOrRole("DEPUTATION_MANAGE", ...LEGACY_ROLES), HandleImportDeputations);

export default router;
