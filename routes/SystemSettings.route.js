import express from 'express';
import {
    HandleSeedPermissions,
    HandleGetPermissions,
    HandleCreatePermission,
    HandleUpdatePermission,
    HandleDeletePermission,
    HandleCreateRole,
    HandleUpdateRole,
    HandleGetRolesByOrg,
    HandleAssignPermissions,
    HandleGetMyDynamicSidebar,
    HandleGetMyPermissions,
    HandleGetUserPermissions,
    HandleGetUserAssignment,
    HandleGetAuthAuditLogs,
    HandleDeleteRole,
    HandleApplyAutoRules
} from '../controllers/SystemSettings.controller.js';
import { VerifyAdminToken, VerifyHRorAdminToken } from '../middlewares/Auth.middleware.js';
import { authorize } from '../middlewares/authorizePermission.js';
import { seedDefaultRoles } from '../utils/seedDefaultRoles.js';

const router = express.Router();

// System initialization (Seed permissions) - Admin only
router.post('/permissions/seed', VerifyAdminToken, HandleSeedPermissions);
router.post('/roles/seed-defaults', VerifyAdminToken, async (req, res) => {
    const result = await seedDefaultRoles();
    res.status(result.success ? 200 : 500).json(result);
});
router.get('/permissions/all', VerifyHRorAdminToken, HandleGetPermissions);
router.post('/permissions/create', VerifyAdminToken, HandleCreatePermission);
router.patch('/permissions/update/:id', VerifyAdminToken, HandleUpdatePermission);
router.delete('/permissions/delete/:id', VerifyAdminToken, HandleDeletePermission);

// Role Management — gated by ROLE_MANAGE so only the Owner (not every HR) can manage roles.
// Handlers self-scope to the caller's org tree (Admin = unrestricted).
// allowHRLegacyFallback:false on every ROLE_MANAGE route below — this is the RBAC
// self-escalation gap: without it, a zero-PermissionAssignment HR account (the default
// state for every freshly-created HR login) is waved through with no check at all, and
// could create a Role carrying ROLE_MANAGE (or any other key) and assign it to themselves
// via /assign-permissions — full self-escalation. Same fix pattern already applied to
// Admin.route.js's Owner-management cluster and Team.route.js.
router.post('/roles/create', VerifyHRorAdminToken, authorize('ROLE_MANAGE', { allowHRLegacyFallback: false }), HandleCreateRole);
router.patch('/roles/update/:id', VerifyHRorAdminToken, authorize('ROLE_MANAGE', { allowHRLegacyFallback: false }), HandleUpdateRole);
router.delete('/roles/delete/:id', VerifyHRorAdminToken, authorize('ROLE_MANAGE', { allowHRLegacyFallback: false }), HandleDeleteRole);
router.get('/roles/all', VerifyHRorAdminToken, authorize('ROLE_MANAGE', { allowHRLegacyFallback: false }), HandleGetRolesByOrg);

// Assignment
router.post('/assign-permissions', VerifyHRorAdminToken, authorize('ROLE_MANAGE', { allowHRLegacyFallback: false }), HandleAssignPermissions);

// Dynamic UI Discovery & Audit (used by Frontend)
router.get('/my-sidebar', VerifyHRorAdminToken, HandleGetMyDynamicSidebar);
router.get('/my-permissions', VerifyHRorAdminToken, HandleGetMyPermissions);
router.get('/user-permissions/:userId', VerifyAdminToken, HandleGetUserPermissions);
router.get('/assignments/:userId', VerifyHRorAdminToken, authorize('ROLE_MANAGE', { allowHRLegacyFallback: false }), HandleGetUserAssignment);
router.post('/apply-auto-rules/:userId/:userModel?', VerifyAdminToken, HandleApplyAutoRules);

// Rule Management (Automation)
// GET was `AssignmentRule.find()` with no org filter at all — any HR could read every
// tenant's auto-role-assignment rules (which department/designation maps to which role).
router.get('/rules', VerifyHRorAdminToken, async (req, res) => {
    try {
        const { AssignmentRule } = await import('../models/AssignmentRule.model.js');
        const { resolveListOrgIds } = await import('../utils/orgScopeGuard.js');
        const orgIds = await resolveListOrgIds(req);
        const query = orgIds ? { organizationID: { $in: orgIds } } : {};
        const rules = await AssignmentRule.find(query).populate('criteria.departmentIDs criteria.designationIDs targetRoleID');
        res.status(200).json({ success: true, data: rules });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});
router.post('/rules', VerifyAdminToken, async (req, res) => {
    try {
        const { AssignmentRule } = await import('../models/AssignmentRule.model.js');
        const rule = await AssignmentRule.create(req.body);
        res.status(201).json({ success: true, data: rule });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});
router.delete('/rules/:id', VerifyAdminToken, async (req, res) => {
    try {
        const { AssignmentRule } = await import('../models/AssignmentRule.model.js');
        await AssignmentRule.findByIdAndDelete(req.params.id);
        res.status(200).json({ success: true, message: "Rule deleted" });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
});

router.get('/auth-logs', VerifyAdminToken, HandleGetAuthAuditLogs);

// Get all users (Employee + HR) assigned to a specific role
router.get('/assignments/by-role/:roleId', VerifyHRorAdminToken, authorize('ROLE_MANAGE', { allowHRLegacyFallback: false }), async (req, res) => {
    try {
        const { PermissionAssignment } = await import('../models/PermissionAssignment.model.js');
        const { HumanResources } = await import('../models/HR.model.js');
        const { Employee } = await import('../models/Employee.model.js');
        const { Admin } = await import('../models/Admin.model.js');

        const assignments = await PermissionAssignment.find({
            roles: req.params.roleId,
            isActive: true
        }).lean();

        // Map legacy userModel values to the registered Mongoose model name.
        // Old rows were saved with "HR" before the schema enum was tightened — the real model is "HumanResources".
        const MODEL_ALIASES = { HR: 'HumanResources' };
        const MODEL_MAP = { HumanResources, Employee, Admin };

        const populated = await Promise.all(assignments.map(async (a) => {
            const resolvedModel = MODEL_ALIASES[a.userModel] || a.userModel;
            const Model = MODEL_MAP[resolvedModel];
            if (!Model) return { ...a, userModel: resolvedModel, userInfo: null };

            // Employee has designation; HR has department; Admin has neither.
            const hasDesignation = resolvedModel === 'Employee';
            const hasDepartment = resolvedModel === 'HumanResources' || resolvedModel === 'Employee';
            const hasOrg = resolvedModel !== 'Admin';

            const selectFields = ['firstname', 'lastname', 'email'];
            if (resolvedModel === 'Employee') selectFields.push('empId');
            if (hasDesignation) selectFields.push('designation');
            if (hasDepartment) selectFields.push('department');
            if (hasOrg) selectFields.push('organizationID');

            let query = Model.findById(a.user).select(selectFields.join(' '));
            if (hasDesignation) query = query.populate('designation', 'name');
            if (hasDepartment) query = query.populate('department', 'name');
            if (hasOrg) query = query.populate('organizationID', 'name');

            const user = await query.lean();
            return { ...a, userModel: resolvedModel, userInfo: user };
        }));

        // Self-heal: rewrite ALL legacy "HR" rows in the collection to "HumanResources"
        if (assignments.some(a => MODEL_ALIASES[a.userModel])) {
            PermissionAssignment.updateMany(
                { userModel: 'HR' },
                { $set: { userModel: 'HumanResources' } }
            ).catch(() => {});
        }

        res.status(200).json({ success: true, data: populated });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

export default router;
