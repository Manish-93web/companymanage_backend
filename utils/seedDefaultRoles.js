import { Role } from '../models/Role.model.js';
import { Permission } from '../models/Permission.model.js';

// The tenant super-role. Gets EVERY permission (fetched live from the registry,
// never hardcoded), so it stays complete as new permissions are added. Its org
// REACH (own company group + branches/descendants) is NOT on the role — it comes
// from the assigned user's PermissionAssignment.scopeOrganizationIDs + the
// hierarchy check in authorizePermission. So an Owner can do everything an admin
// can, but only inside their own organization tree — never globally.
const OWNER_ROLE_NAME = 'Owner';

/**
 * Default roles seeded for every new organization.
 * organizationID: null = global (available to all orgs).
 *
 * HOW TO USE:
 *   POST /api/v1/system-settings/seed-default-roles
 *   (Admin only — run once per setup, safe to re-run)
 *   Also runs automatically at server boot (after the permission registry seed).
 */
const DEFAULT_ROLES = [
    {
        name: 'Team Manager',
        description: 'Reporting manager — can approve leaves, attendance, reimbursements and appraisals for direct reports.',
        permissions: [
            'EMPLOYEE_VIEW',
            'LEAVE_VIEW',
            'LEAVE_APPROVE',
            'ATTENDANCE_VIEW',
            'ATTENDANCE_REGULARIZE',
            'SHIFT_MANAGE',
            'SHIFT_SWAP_APPROVE',
            'REIMBURSEMENT_APPROVE',
            'LOAN_APPROVE',
            'RESIGNATION_APPROVE',
            'APPRAISAL_VIEW',
            'APPRAISAL_MANAGE',
            'REPORTS_VIEW',
            // Tier C module 1 (Docs/GRIEVANCE_MODULE_PLAN.md §5). GRIEVANCE_CONFIDENTIAL is
            // deliberately NOT here — that one is granted per person (ICC membership), never
            // bundled into a default role.
            'GRIEVANCE_VIEW',
        ]
    },
    {
        name: 'HR Executive',
        description: 'Core HR — manages employees, leaves, attendance, policies and notices. Cannot manage payroll.',
        permissions: [
            'EMPLOYEE_VIEW',
            'EMPLOYEE_CREATE',
            'EMPLOYEE_EDIT',
            'EMPLOYEE_TRANSFER',
            'LEAVE_VIEW',
            'LEAVE_APPROVE',
            'LEAVE_CONFIG',
            'ATTENDANCE_VIEW',
            'ATTENDANCE_REGULARIZE',
            'SHIFT_MANAGE',
            'SHIFT_SWAP_APPROVE',
            'HOLIDAY_MANAGE',
            'WEEKLY_OFF_MANAGE',
            'GEO_ZONE_MANAGE',
            'PROBATION_MANAGE',
            'RESIGNATION_APPROVE',
            'DOCUMENT_MANAGE',
            // Letters & Documents. Core HR both reads and issues letters; designing
            // letter types/letterheads and editing the org's signatories are deliberately
            // NOT here — those are Owner/Admin-level configuration.
            'LETTER_VIEW',
            'LETTER_ISSUE',
            'NOTICE_MANAGE',
            'NOTICE_CREATE',
            'POLICY_MANAGE',
            'REPORTS_VIEW',
            'AUDIT_LOG_VIEW',
            // Deputation/movements (docs/DEPUTATION.md §10.3): core HR moves people but
            // does not hold the release/accept approval key, and does not touch cost.
            'DEPUTATION_VIEW',
            'DEPUTATION_MANAGE',
            'MOVEMENT_VIEW',
            // GRIEVANCE_CONFIDENTIAL deliberately NOT here — per-person only, see the
            // 'Team Manager' role's comment above.
            'GRIEVANCE_VIEW',
            'GRIEVANCE_MANAGE',
        ]
    },
    {
        name: 'Payroll Admin',
        description: 'Manages payroll, salary calculation, loans, reimbursements and statutory config. No employee edit access.',
        permissions: [
            'EMPLOYEE_VIEW',
            'PAYROLL_VIEW',
            'PAYROLL_CALCULATE',
            'PAYROLL_LOCK',
            'PAYROLL_PAYSLIP_SEND',
            'PAYROLL_REVISE',
            'LOAN_APPROVE',
            'REIMBURSEMENT_APPROVE',
            'TAX_DECLARATION_REVIEW',
            'STATUTORY_CONFIG',
            'TAX_CONFIG_VIEW',
            'REPORTS_VIEW',
            // §10.3: Payroll Admin owns the allowance/recharge side of a deputation
            // (DEPUTATION_COST_MANAGE) without holding DEPUTATION_MANAGE — it cannot
            // move people, only price what moving them costs.
            'DEPUTATION_VIEW',
            'DEPUTATION_COST_MANAGE',
            'MOVEMENT_VIEW',
        ]
    },
    {
        name: 'Department Head',
        description: 'Senior manager — full team management plus shift control and org view.',
        permissions: [
            'EMPLOYEE_VIEW',
            'LEAVE_VIEW',
            'LEAVE_APPROVE',
            'ATTENDANCE_VIEW',
            'ATTENDANCE_REGULARIZE',
            'SHIFT_MANAGE',
            'SHIFT_SWAP_APPROVE',
            'REIMBURSEMENT_APPROVE',
            'LOAN_APPROVE',
            'RESIGNATION_APPROVE',
            'PROBATION_MANAGE',
            'APPRAISAL_VIEW',
            'APPRAISAL_MANAGE',
            'REPORTS_VIEW',
            'NOTICE_MANAGE',
            'NOTICE_CREATE',
            // §10.3: the only non-Owner role that also holds DEPUTATION_APPROVE — a
            // senior manager both moves people and signs off the release/acceptance.
            'DEPUTATION_VIEW',
            'DEPUTATION_MANAGE',
            'DEPUTATION_APPROVE',
            'MOVEMENT_VIEW',
            // GRIEVANCE_CONFIDENTIAL deliberately NOT here — per-person only, see the
            // 'Team Manager' role's comment above.
            'GRIEVANCE_VIEW',
            'GRIEVANCE_MANAGE',
        ]
    },
    {
        name: 'Read-Only Auditor',
        description: 'View-only access to attendance, leaves, payroll and audit logs. Cannot approve or modify anything.',
        permissions: [
            'EMPLOYEE_VIEW',
            'LEAVE_VIEW',
            'ATTENDANCE_VIEW',
            'PAYROLL_VIEW',
            'TAX_CONFIG_VIEW',
            'APPRAISAL_VIEW',
            'REPORTS_VIEW',
            'AUDIT_LOG_VIEW',
            'DEPUTATION_VIEW',
            'MOVEMENT_VIEW',
            'GRIEVANCE_VIEW',
        ]
    }
];

export const seedDefaultRoles = async () => {
    try {
        let created = 0;
        let skipped = 0;

        let topped = 0;

        for (const roleData of DEFAULT_ROLES) {
            const existing = await Role.findOne({ name: roleData.name, organizationID: null });
            if (existing) {
                // Keep the SYSTEM roles matching their own definition as the product grows —
                // same principle as the Owner refresh below, and for the same reason: a role
                // that was created before a module existed silently locks every holder out
                // of it forever. Shipping "Letters & Documents" without this would have made
                // the module invisible to every existing HR Executive, with nothing in the
                // UI to explain why.
                //
                // ADDITIVE ONLY: permissions are never removed here, so an admin's own
                // additions survive. Scoped to global system roles (organizationID: null,
                // isSystemRole) — an org's custom roles are never touched.
                if (existing.isSystemRole) {
                    const cur = new Set(existing.permissions || []);
                    const missing = (roleData.permissions || []).filter(k => !cur.has(k));
                    if (missing.length) {
                        existing.permissions = [...(existing.permissions || []), ...missing];
                        await existing.save();
                        topped++;
                        console.log(`[SEED-ROLES] "${roleData.name}" += ${missing.join(', ')}`);
                        continue;
                    }
                }
                skipped++;
            } else {
                await Role.create({ ...roleData, organizationID: null, isSystemRole: true });
                created++;
            }
        }

        // ── Owner super-role — ALL permissions, fetched live from the registry ──
        // (requires the permission registry to be seeded first). Refreshed on every
        // run so newly-added permissions are always included.
        const allKeys = (await Permission.find().select('key -_id').lean()).map(p => p.key);
        let ownerStatus = 'skipped (no permissions seeded yet)';
        if (allKeys.length) {
            const owner = await Role.findOne({ name: OWNER_ROLE_NAME, organizationID: null });
            if (!owner) {
                await Role.create({
                    name: OWNER_ROLE_NAME,
                    description: "Tenant Owner — full access to every feature, scoped to the owner's own organization group and its branches. Cannot act outside their hierarchy.",
                    permissions: allKeys,
                    organizationID: null,
                    isSystemRole: true,
                });
                created++;
                ownerStatus = `created with all ${allKeys.length} permissions`;
            } else {
                // Keep Owner complete as the registry grows.
                const cur = new Set(owner.permissions || []);
                const missing = allKeys.filter(k => !cur.has(k));
                if (missing.length || owner.permissions.length !== allKeys.length) {
                    owner.permissions = allKeys;
                    await owner.save();
                    ownerStatus = `refreshed to all ${allKeys.length} permissions (+${missing.length} new)`;
                } else {
                    ownerStatus = `already complete (${allKeys.length} permissions)`;
                }
            }
        }

        console.log(`[SEED-ROLES] Done: ${created} created, ${topped} topped up, ${skipped} already complete; Owner ${ownerStatus}`);
        return { success: true, created, topped, skipped, ownerPermissions: allKeys.length };
    } catch (error) {
        console.error('[SEED-ROLES] Failed:', error.message);
        return { success: false, error: error.message };
    }
};
