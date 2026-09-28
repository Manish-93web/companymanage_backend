import express from 'express'
import {
    HandleBulkCreateOrganizations,
    HandleBulkCreateDepartmentsForAdmin,
    HandleBulkCreateDesignationsForAdmin,
    HandleBulkCreateEmployeesForAdmin,
    HandleTransferEmployee,
    HandleReverseTransfer,
    HandleGetTransferHistory,
    HandleGetTransferPreview,
    HandleGetTransferableOrgs,
    HandleGetEligibleManagers,
    HandleGetMatrixManagerCandidates,
    HandleGetCrossOrgKPIs,
    HandleBulkAssignManagers,
    HandleGetReportingGraph,
    HandleGetSubordinateCount,
    HandleOrganizationOnboarding,
    HandleBulkCreateSalarySetsForAdmin,
    HandleBulkCreateLeaveTypesForAdmin,
    HandleBulkImportAttendance,
    HandleBulkImportLeaveBalances,
    HandleBulkImportSalaries,
    HandleBulkImportIncentives,
    HandleGetEmpCodeConfig,
    HandleUpdateEmpCodeConfig,
    HandlePreviewEmpCode,
    HandleRenumberEmpCodePreview,
    HandleRenumberEmpCodeApply,
    HandleGroupEmpCodeCollisionCheck,
    HandleEmpCodeAudit,
    HandleGetDashboardStats
} from '../controllers/Admin.controller.js'

import {
    HandleCreateOrgOwner,
    HandleGetOrgOwners,
    HandleGetAllOwners,
    HandleResetOwnerPassword,
    HandleUpdateOrgOwner,
    HandleGetOwnerCandidates,
    HandleAddExistingOwner,
    HandleLinkOwnerEmployee,
    HandleCreateEmployeeForHR,
    HandleSyncOwnerPasswords,
} from '../controllers/Owner.controller.js'

import {
    HandleGetAllEmployees,
    HandleResetEmployeePassword,
    HandleEmployeeUpdate,
    HandleCreateEmployeeForAdmin,
} from '../controllers/Employee.controller.js'

import {
    HandleCreateOrganization,
    HandleGetAllOrganizations,
    HandleSyncHierarchy,
    HandleDeleteOrganization,
    HandleUpdateOrganization,
    HandleLinkHRToOrganization,
    HandleUnlinkHRFromOrganization,
    HandleForwardGeocode,
    HandleReverseGeocode,
    HandleGetOrgByTenantCode,
    HandleUpdateOrgSubscription,
} from '../controllers/Organization.controller.js'

import {
    HandleCreateHR,
    HandleGetAllHR,
    HandleExportHRUsers,
    HandleVerifyHR,
    HandleUpdateHRByAdmin,
    HandleResetHRPassword,
    HandleLinkHREmployee,
    HandleUnlinkHREmployee,
} from '../controllers/HR.controller.js'

import {
    HandleGetAllAttendanceForAdmin,
    HandleGetAllSalariesForAdmin,
    HandleGetAllSalarySetsForAdmin,
    HandleGetAllRequestsForAdmin,
    HandleGetAllLeavesForAdmin,
    HandleGetAllLeaveTypesForAdmin,
    HandleGetAllNoticesForAdmin,
    HandleGetAllEmployeesLeaveBalancesForAdmin,
    HandleGetAllDepartmentsForAdmin,
    HandleCreateDepartmentForAdmin,
    HandleUpdateDepartmentForAdmin,
    HandleDeleteDepartmentForAdmin,
    HandleGetAllDesignationsForAdmin,
    HandleCreateDesignationForAdmin,
    HandleUpdateDesignationForAdmin,
    HandleDeleteDesignationForAdmin,
} from '../controllers/LegacyAdminReads.controller.js'

import { GetSidebarConfig, UpdateSidebarConfig, restrictSidebarConfigRoleAccess } from '../controllers/SidebarConfig.controller.js'
import { HandleListCrossOrgApprovals, HandleReviewCrossOrgApproval } from '../controllers/CrossOrgApproval.controller.js'
import { HandleManagerDashboard } from '../controllers/Manager.controller.js'
import { VerifyAdminToken, VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js'
import { authorize, authorizeOrRole } from '../middlewares/authorizePermission.js'
import { upload } from '../middlewares/upload.middleware.js'

const router = express.Router()

// Public route — no auth — mobile app uses this to resolve Company Code on login screen
router.get("/organization/tenant/:tenantCode", HandleGetOrgByTenantCode)

// Shared routes (HR & Admin)
// Shared picker lists (org/dept/designation): keep all prior roles AND add EMPLOYEE_VIEW
// holders so elevated employees can use org/department/designation dropdowns on reused pages.
router.get("/organization/all", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleGetAllOrganizations)
// Manager pickers — feed the reporting-manager dropdowns on Employees / Teams / Assign-Managers.
// Keep all prior roles; add employees holding any perm that legitimately opens those dialogs.
router.get("/employee/eligible-managers", VerifyHRorAdminToken, authorizeOrRole(["EMPLOYEE_EDIT", "TEAM_MANAGE", "EMPLOYEE_VIEW"], "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleGetEligibleManagers)
router.get("/employee/matrix-manager-candidates", VerifyHRorAdminToken, authorizeOrRole(["EMPLOYEE_EDIT", "TEAM_MANAGE", "EMPLOYEE_VIEW"], "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleGetMatrixManagerCandidates)
router.get("/cross-org-kpis", VerifyHRorAdminToken, authorizeOrRole("ORG_MANAGE", "HR-HR", "HR-Admin", "Admin"), HandleGetCrossOrgKPIs)
router.post("/employee/bulk-assign-managers", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_EDIT", "HR-HR", "HR-Admin", "Admin"), HandleBulkAssignManagers)
router.get("/cross-org-approvals", VerifyHRorAdminToken, authorizeOrRole("ORG_MANAGE", "HR-HR", "HR-Admin", "Admin"), HandleListCrossOrgApprovals)
router.patch("/cross-org-approvals/:id", VerifyHRorAdminToken, authorizeOrRole("ORG_MANAGE", "HR-HR", "HR-Admin", "Admin"), HandleReviewCrossOrgApproval)
// Widened to Manager/Employee too (previously HR/Admin-only) — HandleGetReportingGraph
// already scopes correctly for any non-Admin caller with req.ORGID via resolveScopedOrgIds,
// so this adds no new data exposure, only new callers who were being wrongly excluded.
router.get("/reporting-graph", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_VIEW", "HR-HR", "HR-Admin", "Admin", "Manager", "Employee"), HandleGetReportingGraph)
router.get("/manager-dashboard", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_VIEW", "HR-HR", "HR-Admin", "Admin"), HandleManagerDashboard)
router.get("/employee/:employeeID/subordinates-count", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleGetSubordinateCount)
router.get("/employee/all", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleGetAllEmployees)
router.post("/organization/reverse-geocode", VerifyHRorAdminToken, authorizeOrRole("ORG_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleReverseGeocode)
// Org edit/delete: permission-gated (ORG_EDIT / ORG_DELETE) and hierarchy-scoped.
// HR may only mutate their own org + descendants; controller enforces scope, Admin is unrestricted.
// allowHRLegacyFallback:false — a zero-PermissionAssignment HR account (the default state for
// every freshly-created HR login) must NOT be waved through onto organization mutation or the
// entire Owner-management surface below, including password reset/sync — see round-7 audit finding.
router.patch("/organization/update/:organizationID", VerifyHRorAdminToken, authorize('ORG_EDIT', { allowHRLegacyFallback: false }), HandleUpdateOrganization)
router.delete("/organization/delete/:id", VerifyHRorAdminToken, authorize('ORG_DELETE', { allowHRLegacyFallback: false }), HandleDeleteOrganization)
// Owners panel on the org edit screen. Registered ABOVE the admin-only wall with the same
// gate as org-edit: a bare VerifyAdminToken would 401 the Owner/HR who edit their own org
// from this very page. authorize('ORG_EDIT') auto-scopes on the :organizationID param.
router.get("/organization/:organizationID/owners", VerifyHRorAdminToken, authorize('ORG_EDIT', { allowHRLegacyFallback: false }), HandleGetOrgOwners)
// "All Organizations" aggregate view on the Owners screen — one request across every org the
// caller may see (see HandleGetAllOwners), instead of the frontend firing the route above
// once per org. No :organizationID param, so authorize('ORG_EDIT')'s hierarchy check is a
// no-op here (nothing to scope to) — the controller does its own scoping via resolveListOrgIds.
router.get("/organizations/owners", VerifyHRorAdminToken, authorize('ORG_EDIT', { allowHRLegacyFallback: false }), HandleGetAllOwners)
router.post("/organization/:organizationID/owners/reset-password", VerifyHRorAdminToken, authorize('ORG_EDIT', { allowHRLegacyFallback: false }), HandleResetOwnerPassword)
router.patch("/organization/:organizationID/owners", VerifyHRorAdminToken, authorize('ORG_EDIT', { allowHRLegacyFallback: false }), HandleUpdateOrgOwner)
router.get("/organization/:organizationID/owner-candidates", VerifyHRorAdminToken, authorize('ORG_EDIT', { allowHRLegacyFallback: false }), HandleGetOwnerCandidates)
router.post("/organization/:organizationID/owners/add-existing", VerifyHRorAdminToken, authorize('ORG_EDIT', { allowHRLegacyFallback: false }), HandleAddExistingOwner)
router.post("/organization/:organizationID/owners/link-employee", VerifyHRorAdminToken, authorize('ORG_EDIT', { allowHRLegacyFallback: false }), HandleLinkOwnerEmployee)
router.post("/organization/:organizationID/owners/sync-passwords", VerifyHRorAdminToken, authorize('ORG_EDIT', { allowHRLegacyFallback: false }), HandleSyncOwnerPasswords)
// Employee Code Configuration + Code Health — HR/Owner-reachable (own org tree only).
// authorize() checks EMPCODE_MANAGE or ORG_EDIT AND auto-scopes on the :organizationID param
// (target must be within the user's hierarchy scope); platform Admin is unrestricted.
const empCodeGuard = [VerifyHRorAdminToken, authorize(['EMPCODE_MANAGE', 'ORG_EDIT'], { allowHRLegacyFallback: false })]
router.get("/emp-code-config/:organizationID", ...empCodeGuard, HandleGetEmpCodeConfig)
router.put("/emp-code-config/:organizationID", ...empCodeGuard, HandleUpdateEmpCodeConfig)
router.get("/emp-code-config/:organizationID/preview", ...empCodeGuard, HandlePreviewEmpCode)
router.post("/emp-code-config/:organizationID/renumber-preview", ...empCodeGuard, HandleRenumberEmpCodePreview)
router.post("/emp-code-config/:organizationID/renumber-apply", ...empCodeGuard, HandleRenumberEmpCodeApply)
router.post("/emp-code-config/:organizationID/group-collision-check", ...empCodeGuard, HandleGroupEmpCodeCollisionCheck)
router.get("/emp-code-audit/:organizationID", ...empCodeGuard, HandleEmpCodeAudit)
// Forward geocode (address → coords) backs the "Fetch Coords" button in the HR-reachable
// edit dialog — keep it alongside reverse-geocode above the admin wall.
router.post("/organization/geocode", VerifyHRorAdminToken, authorizeOrRole("ORG_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleForwardGeocode)
router.post("/employee/transfer", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_TRANSFER", "HR-Admin", "Admin"), HandleTransferEmployee)
router.post("/employee/transfer/reverse", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_TRANSFER", "HR-Admin", "Admin"), HandleReverseTransfer)
router.get("/employee/transfer-history", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_TRANSFER", "HR-HR", "HR-Admin", "Admin"), HandleGetTransferHistory)
router.get("/employee/transfer-preview", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_TRANSFER", "HR-Admin", "Admin"), HandleGetTransferPreview)
router.get("/employee/transferable-orgs", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_TRANSFER", "HR-Admin", "Admin"), HandleGetTransferableOrgs)
router.get("/department/all", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleGetAllDepartmentsForAdmin)
router.get("/designation/all", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_VIEW", "HR-HR", "HR-Admin", "HR-Manager", "Admin", "Manager"), HandleGetAllDesignationsForAdmin)
router.post("/organization/onboard", VerifyHRorAdminToken, authorizeOrRole("ORG_CREATE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), upload.single('file'), HandleOrganizationOnboarding)
router.post("/employee/bulk-create", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleBulkCreateEmployeesForAdmin)
router.post("/salary-set/bulk-create", VerifyHRorAdminToken, authorizeOrRole("PAYROLL_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleBulkCreateSalarySetsForAdmin)
router.post("/leavetype/bulk-create", VerifyHRorAdminToken, authorizeOrRole("LEAVE_CONFIG", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleBulkCreateLeaveTypesForAdmin)
router.post("/attendance/bulk-import", VerifyHRorAdminToken, authorizeOrRole("ATTENDANCE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), upload.single('file'), HandleBulkImportAttendance)
router.post("/employee/leave-balances/bulk-import", VerifyHRorAdminToken, authorizeOrRole("LEAVE_BALANCE_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), upload.single('file'), HandleBulkImportLeaveBalances)
router.post("/salary/bulk-import", VerifyHRorAdminToken, authorizeOrRole("PAYROLL_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), upload.single('file'), HandleBulkImportSalaries)
router.post("/incentive/bulk-import", VerifyHRorAdminToken, authorizeOrRole("PAYROLL_EDIT", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), upload.single('file'), HandleBulkImportIncentives)

// HR Management routes for HR-Admins and Admins
router.post("/hr/create", VerifyHRorAdminToken, authorizeOrRole("ORG_MANAGE", "HR-Admin", "Admin"), HandleCreateHR)
router.get("/hr/all", VerifyHRorAdminToken, authorizeOrRole("ORG_MANAGE", "HR-Admin", "Admin"), HandleGetAllHR)
router.get("/hr/export", VerifyHRorAdminToken, authorizeOrRole("ORG_MANAGE", "HR-Admin", "Admin"), HandleExportHRUsers)
router.patch("/hr/:id/verify", VerifyHRorAdminToken, authorizeOrRole("ORG_MANAGE", "HR-Admin", "Admin"), HandleVerifyHR)
router.patch("/hr/update", VerifyHRorAdminToken, authorizeOrRole("ORG_MANAGE", "HR-Admin", "Admin"), HandleUpdateHRByAdmin)
router.post("/hr/reset-password", VerifyHRorAdminToken, authorizeOrRole("ORG_MANAGE", "HR-Admin", "Admin"), HandleResetHRPassword)
router.post("/hr/link-employee", VerifyHRorAdminToken, authorizeOrRole("ORG_MANAGE", "HR-Admin", "Admin"), HandleLinkHREmployee)
// Create a NEW Employee profile for an existing HR and link them (generalises the
// Owner-only /owners/link-employee flow to any HR inside the caller's scope).
router.post("/hr/create-employee", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_CREATE", "HR-Admin", "Admin"), HandleCreateEmployeeForHR)
router.post("/hr/unlink-employee", VerifyHRorAdminToken, authorizeOrRole("ORG_MANAGE", "HR-Admin", "Admin"), HandleUnlinkHREmployee)

// Dashboard stats — lightweight employee list (no populates) for dashboard attendance/device counts
router.get("/dashboard-stats", VerifyHRorAdminToken, HandleGetDashboardStats)

// Sidebar config GET — readable by any logged-in user (Admin/HR/Employee/Manager).
// PUT is ALSO above the admin wall now — does NOT require the ROLE_MANAGE permission;
// restrictSidebarConfigRoleAccess instead only lets a caller save a :role tab that is
// actually among their own available roles (same computation as login's availableRoles,
// including the HR<->Employee cross-link) — e.g. a Manager may save Manager, an Owner
// may save HR (+ Employee/Manager if cross-linked), a real platform Admin may save any
// role (the global template). Both GET and PUT are org-scoped inside their handlers.
router.get("/sidebar-config/:role", VerifyHRorAdminToken, GetSidebarConfig)
router.put("/sidebar-config/:role", VerifyHRorAdminToken, restrictSidebarConfigRoleAccess, UpdateSidebarConfig)

// Shared Create-Employee endpoint (used by BOTH the Admin and HR create dialogs).
// Registered ABOVE the admin-only wall below, with its OWN VerifyHRorAdminToken so
// HR is authorized here (HandleCreateEmployeeForAdmin scopes to req.HRid + req.ORGID).
router.post("/employee/create", VerifyHRorAdminToken, authorizeOrRole("EMPLOYEE_CREATE", "HR-HR", "HR-Admin", "HR-Manager", "Admin"), HandleCreateEmployeeForAdmin)

// All other routes require admin authentication
router.use(VerifyAdminToken)

// Organization routes
router.post("/organization/create", HandleCreateOrganization)
router.post("/organization/create-owner", HandleCreateOrgOwner)
router.post("/organization/bulk-create", HandleBulkCreateOrganizations)
// router.get("/organization/all", HandleGetAllOrganizations) // Moved to shared routes
// update + delete moved above the admin wall (permission-gated + hierarchy-scoped for HR)
router.patch("/organization/:organizationID/subscription", HandleUpdateOrgSubscription)
// geocode moved above the admin wall (HR edit dialog uses it)
router.post("/organization/sync-hierarchy", HandleSyncHierarchy)

// HR routes (Additional admin-only HR routes if any)
router.post("/hr/link-organization", HandleLinkHRToOrganization)
router.post("/hr/unlink-organization", HandleUnlinkHRFromOrganization)

// Employee routes
// router.get("/employee/all", HandleGetAllEmployees) // Moved to shared routes
// /employee/create is registered ABOVE the admin wall (shared with HR) — see earlier.
router.patch("/employee/update", HandleEmployeeUpdate)
router.post("/employee/reset-password", HandleResetEmployeePassword)

// Attendance routes
router.get("/attendance/all", HandleGetAllAttendanceForAdmin)

// Salary routes
router.get("/salary/all", HandleGetAllSalariesForAdmin)
router.get("/salary-set/all", HandleGetAllSalarySetsForAdmin)


// Request routes
router.get("/request/all", HandleGetAllRequestsForAdmin)

// Leave routes
router.get("/leave/all", HandleGetAllLeavesForAdmin)
router.get("/leavetype/all", HandleGetAllLeaveTypesForAdmin)

router.get("/employee/leave-balances/all", HandleGetAllEmployeesLeaveBalancesForAdmin)

// Notice routes
router.get("/notice/all", HandleGetAllNoticesForAdmin)

// Department routes
router.post("/department/create", HandleCreateDepartmentForAdmin)
router.post("/department/bulk-create", HandleBulkCreateDepartmentsForAdmin)
router.patch("/department/update", HandleUpdateDepartmentForAdmin)
router.delete("/department/delete", HandleDeleteDepartmentForAdmin)

// Designation routes
router.post("/designation/create", HandleCreateDesignationForAdmin)
router.post("/designation/bulk-create", HandleBulkCreateDesignationsForAdmin)
router.patch("/designation/update", HandleUpdateDesignationForAdmin)
router.delete("/designation/delete", HandleDeleteDesignationForAdmin)

export default router

