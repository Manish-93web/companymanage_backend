import express from 'express'
import {
    HandleCreatePolicy,
    HandleAllPolicies,
    HandleGetPolicy,
    HandleUpdatePolicy,
    HandleArchivePolicy,
    HandleUnarchivePolicy,
    HandleSubmitForReview,
    HandleApprovePolicy,
    HandleRejectReview,
    HandlePublishPolicy,
    HandleMarkPolicyRead,
    HandleAcknowledgePolicy,
    HandlePolicyAcknowledgments,
    HandleMyPolicies,
    HandleMyAcknowledgments,
    HandleTriggerReAcknowledgmentCycle,
    HandleComplianceSummary,
    HandleBulkAssignPolicies
} from '../controllers/Policy.controller.js'
import { VerifyHRorAdminToken, RoleAuthorization } from '../middlewares/Auth.middleware.js'
import { authorizeOrRole } from '../middlewares/authorizePermission.js'

const router = express.Router()

// Policy MANAGEMENT routes were authorizeOrRole("POLICY_MANAGE", 'HR-HR','HR-Admin','HR-Manager','Admin').
// Swapped to authorizeOrRole('POLICY_MANAGE', ...same roles) below so a permitted employee can
// manage policies while HR/Admin keep access by role. Read (/all, /:id) already allow Employee;
// approve/reject/publish stay ('HR-Admin','Admin'); self-service stays ('Employee','Manager').

// ─── HR / Admin — Policy Management ──────────────────────────────────────────

// Bulk assign all applicable active policies to a cohort of employees
// Body: { employeeIds[] } OR { scope, scopeId } OR { scope: 'employment_type', employmentTypes[] }
router.post('/bulk-assign',
    VerifyHRorAdminToken,
    authorizeOrRole('POLICY_MANAGE', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin'),
    HandleBulkAssignPolicies
)

// Create new policy (saved as draft)
router.post('/create',
    VerifyHRorAdminToken,
    authorizeOrRole('POLICY_MANAGE', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin'),
    HandleCreatePolicy
)

// List all policies — supports ?status= ?category= ?isLegallyMandated= ?reviewDue=true
router.get('/all',
    VerifyHRorAdminToken,
    authorizeOrRole("POLICY_MANAGE", 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin', 'Employee', 'Manager'),
    HandleAllPolicies
)

// Org-wide acknowledgment compliance summary
router.get('/compliance/summary',
    VerifyHRorAdminToken,
    authorizeOrRole('POLICY_MANAGE', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin'),
    HandleComplianceSummary
)

// ─── Employee self-service ────────────────────────────────────────────────────

// Policies applicable to me with my acknowledgment status
router.get('/my/list',
    VerifyHRorAdminToken,
    RoleAuthorization('Employee', 'Manager'),
    HandleMyPolicies
)

// My full acknowledgment history across all policies
router.get('/my/acknowledgments',
    VerifyHRorAdminToken,
    RoleAuthorization('Employee', 'Manager'),
    HandleMyAcknowledgments
)

// ─── Single policy operations ─────────────────────────────────────────────────

// Get single policy (with acknowledgment status for employees)
router.get('/:policyID',
    VerifyHRorAdminToken,
    authorizeOrRole("POLICY_MANAGE", 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin', 'Employee', 'Manager'),
    HandleGetPolicy
)

// Update policy content / metadata
router.put('/:policyID',
    VerifyHRorAdminToken,
    authorizeOrRole('POLICY_MANAGE', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin'),
    HandleUpdatePolicy
)

// Soft archive (never hard delete)
router.delete('/:policyID',
    VerifyHRorAdminToken,
    authorizeOrRole('POLICY_MANAGE', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin'),
    HandleArchivePolicy
)

// Restore archived policy back to draft
router.patch('/:policyID/unarchive',
    VerifyHRorAdminToken,
    authorizeOrRole('POLICY_MANAGE', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin'),
    HandleUnarchivePolicy
)

// ─── Approval workflow ────────────────────────────────────────────────────────

// HR-HR / HR-Manager submits draft for review
router.post('/:policyID/submit-review',
    VerifyHRorAdminToken,
    authorizeOrRole('POLICY_MANAGE', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin'),
    HandleSubmitForReview
)

// HR-Admin / Admin approves under-review policy → publishes it
router.post('/:policyID/approve',
    VerifyHRorAdminToken,
    authorizeOrRole('POLICY_MANAGE', 'HR-Admin', 'Admin'),
    HandleApprovePolicy
)

// HR-Admin / Admin rejects under-review policy → returns to draft with note
router.post('/:policyID/reject-review',
    VerifyHRorAdminToken,
    authorizeOrRole('POLICY_MANAGE', 'HR-Admin', 'Admin'),
    HandleRejectReview
)

// Direct publish (HR-Admin / Admin bypass review)
router.post('/:policyID/publish',
    VerifyHRorAdminToken,
    authorizeOrRole('POLICY_MANAGE', 'HR-Admin', 'Admin'),
    HandlePublishPolicy
)

// ─── Acknowledgment flow ──────────────────────────────────────────────────────

// Employee marks policy as read (unlocks acknowledge button)
router.post('/:policyID/mark-read',
    VerifyHRorAdminToken,
    RoleAuthorization('Employee', 'Manager'),
    HandleMarkPolicyRead
)

// Employee acknowledges policy (requires hasBeenRead = true)
router.post('/:policyID/acknowledge',
    VerifyHRorAdminToken,
    RoleAuthorization('Employee', 'Manager'),
    HandleAcknowledgePolicy
)

// Compliance report — who acknowledged, who hasn't (HR/Admin)
router.get('/:policyID/acknowledgments',
    VerifyHRorAdminToken,
    authorizeOrRole('POLICY_MANAGE', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin'),
    HandlePolicyAcknowledgments
)

// Trigger annual / manual re-acknowledgment cycle (HR/Admin)
router.post('/:policyID/trigger-reacknowledgment',
    VerifyHRorAdminToken,
    authorizeOrRole('POLICY_MANAGE', 'HR-HR', 'HR-Admin', 'HR-Manager', 'Admin'),
    HandleTriggerReAcknowledgmentCycle
)

export default router
