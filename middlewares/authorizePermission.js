import { PermissionAssignment } from "../models/PermissionAssignment.model.js";
import { Role } from "../models/Role.model.js";
import { fetchDescendantOrganizationIds } from "../utils/hierarchy.js";

/**
 * Enterprise Authorization Middleware
 * Checks for:
 * 1. Permission Key (via Role inheritance or Custom override)
 * 2. Hierarchy Scope (Is the target org within user's allowed scope?)
 * 3. Temporal Validity (validFrom/validUntil)
 * 4. IP/Security constraints (if any)
 */
// Methods for which an opt-in self-access grant may be honoured. Self-access is a
// "you may look at your own record" concession; it must never authorise a mutation.
const SELF_ACCESS_SAFE_METHODS = new Set(['GET', 'HEAD']);

export const authorize = (permissionKey, options = {}) => {
    // Accept a single key (string) or a list of keys (OR semantics — user needs ANY of them).
    const permissionKeys = Array.isArray(permissionKey) ? permissionKey : [permissionKey];
    // allowHRLegacyFallback: when false, an HR user with NO PermissionAssignment is NOT waved
    // through — they must actually hold the key. Used by authorizeOrRole(), where the legacy
    // roles are already listed explicitly, so the fallback would only ever over-grant.
    //
    // allowSelf: OPT-IN self-access for a route whose subject is identified by a ROUTE
    // PARAM (see the security note below). Off by default, and honoured only for
    // read-only methods. `selfParams` names the route params that identify the subject.
    const {
        allowHRLegacyFallback = true,
        allowSelf = false,
        selfParams = ['userId', 'employeeID'],
    } = options;
    return async (req, res, next) => {
        try {
            const userId = req.userId; // Set by Auth.middleware (Admin/HR/Employee)
            const userModel = req.AdminId ? 'Admin' : req.HRid ? 'HumanResources' : 'Employee';
            const userOrgId = req.ORGID;

            // ── 1. SELF-ACCESS (opt-in, read-only, route-params only) ──────────────
            //
            // SECURITY — this block used to be an unconditional bypass:
            //
            //     const targetUserId = req.params.userId || req.query.userId || req.body.userId
            //                       || req.params.employeeID || req.query.employeeID || req.body.employeeID;
            //     if (targetUserId && userId && targetUserId.toString() === userId.toString()) return next();
            //
            // It ran on EVERY route using authorize(), read the target id from the QUERY
            // STRING and BODY, and returned next() — skipping the permission check, the
            // ABAC conditions and the hierarchy scope check. Since `VerifyHRorAdminToken`
            // deliberately accepts Employee tokens (that is how a permitted employee, e.g.
            // an Accounts Executive, reaches payroll screens via RBAC), any authenticated
            // employee holding NO permissions could append `?userId=<their own id>` and
            // pass ~104 guarded routes, including DELETE /admin/organization/delete/:id.
            // `?userId=` is not a legitimate parameter of any of those routes.
            //
            // Three changes make it safe:
            //   • OPT-IN — a route must ask for it (`{ allowSelf: true }`), so adding a
            //     new guarded route can never silently inherit a bypass.
            //   • READ-ONLY — never honoured for a mutating method.
            //   • ROUTE PARAMS ONLY — `req.params` is part of the route's own contract;
            //     query/body are attacker-chosen and were the whole exploit surface.
            //
            // Audited before removal: no frontend call relies on the old behaviour
            // (`?userId=` has zero occurrences; every `?employeeID=` call is HR acting on
            // ANOTHER employee, so the ids differ and it never fired). Employee
            // self-service resolves the subject from `req.EMid`, not from a passed id.
            const selfTarget = selfParams.map(p => req.params?.[p]).find(Boolean);
            const isSelfRequest = !!(selfTarget && userId && String(selfTarget) === String(userId));

            if (isSelfRequest && allowSelf && SELF_ACCESS_SAFE_METHODS.has(req.method)) {
                req.selfAccessGranted = true;
                return next();
            }

            // Denials are logged with `isSelfRequest` so that if some caller DID depend on
            // the old bypass, it surfaces as an actionable log line rather than a silent
            // 403 that gets misdiagnosed as a permissions-config problem.
            const deny = (message) => {
                if (isSelfRequest) {
                    console.warn(
                        `[authorize] self-access denied (bypass removed): ${req.method} ${req.originalUrl} ` +
                        `user=${userId} keys=${permissionKeys.join(',')} — ` +
                        `if this route is legitimate self-service, add { allowSelf: true } to its authorize() call.`
                    );
                }
                return res.status(403).json({ success: false, message });
            };

            // 2. Fetch the Permission Assignment for this user
            const assignment = await PermissionAssignment.findOne({
                user: userId,
                userModel: userModel,
                isActive: true
            }).populate('roles');

            if (!assignment) {
                // ── LEGACY FALLBACK ────────────────────────────────────────
                // If no dynamic assignment exists, we fall back to fixed roles to prevent breaking system.
                // Mark `req.userPermissions = []` so downstream elevated-permission checks fail-closed
                // for HR; Admin keeps the override via the `req.AdminId` short-circuit in controllers.
                if (req.AdminId) { req.userPermissions = []; return next(); }
                if (req.HRid && allowHRLegacyFallback) { req.userPermissions = []; return next(); }

                return deny("Access Denied: Permission configuration pending.");
            }

            // 3. Check Temporal Validity
            const now = new Date();
            if (assignment.validFrom && now < assignment.validFrom) {
                return res.status(403).json({ success: false, message: "Access Denied: Permission not yet active." });
            }
            if (assignment.validUntil && now > assignment.validUntil) {
                return res.status(403).json({ success: false, message: "Access Denied: Permission expired." });
            }

            // 4. Check for Permission Key in the Flattened Cache (ANY of the accepted keys)
            let hasPerm = permissionKeys.some(k => assignment.flattenedPermissions?.includes(k));

            if (!hasPerm) {
                // Double check roles directly if cache was somehow missed
                const allRolePerms = assignment.roles.flatMap(r => r.permissions || []);
                const allPerms = [...allRolePerms, ...assignment.customPermissions];
                hasPerm = permissionKeys.some(k => allPerms.includes(k) && !assignment.deniedPermissions.includes(k));
            }

            if (!hasPerm) {
                return deny(`Access Denied: Missing ${permissionKeys.join(' or ')} permission.`);
            }

            // ── ABAC CONDITION CHECK ──────────────────────────────────────
            if (assignment.conditions && assignment.conditions.size > 0) {
                const requestData = { ...req.body, ...req.query, ...req.params };
                
                for (const [key, value] of assignment.conditions) {
                    const incomingValue = requestData[key];
                    if (incomingValue !== undefined) {
                        // Numeric Limit Check (e.g. { amountMax: 50000 })
                        if (typeof value === 'number' && incomingValue > value) {
                            return res.status(403).json({ success: false, message: `Access Denied: Limit exceeded for ${key}.` });
                        }
                        // Equality Check (e.g. { department: "IT" })
                        if (typeof value === 'string' && incomingValue.toString() !== value.toString()) {
                            return res.status(403).json({ success: false, message: `Access Denied: Attribute mismatch for ${key}.` });
                        }
                    }
                }
            }

            // 5. HIERARCHY SCOPE CHECK (The "Where" part)
            const targetOrgId = req.params.organizationID || req.query.organizationID || req.body.organizationID;
            
            if (targetOrgId) {
                const scopeOrgIds = assignment.scopeOrganizationIDs || [];
                let isAuthorizedScope = false;

                for (const scopeOrgId of scopeOrgIds) {
                    if (targetOrgId.toString() === scopeOrgId.toString()) {
                        isAuthorizedScope = true;
                        break;
                    }
                    const allowedDescendants = await fetchDescendantOrganizationIds(scopeOrgId);
                    if (allowedDescendants.includes(targetOrgId.toString())) {
                        isAuthorizedScope = true;
                        break;
                    }
                }

                if (!isAuthorizedScope && scopeOrgIds.length > 0) {
                    return res.status(403).json({ success: false, message: "Access Denied: Organization out of authorized hierarchy scope." });
                }
            }

            // 6. Attach Masked Fields to request
            const allMaskedFields = assignment.roles.flatMap(r => r.maskedFields || []);
            req.maskedFields = [...new Set(allMaskedFields)];

            // 7. Attach the full effective permission set so downstream controllers
            // can do status-dependent elevated-permission checks (e.g. an Edit
            // endpoint that requires the base perm to enter but an override perm
            // to modify already-Approved rows). DRY — avoids per-controller DB re-queries.
            const flattened = assignment.flattenedPermissions
                || [...new Set([...assignment.roles.flatMap(r => r.permissions || []), ...(assignment.customPermissions || [])]
                    .filter(p => !(assignment.deniedPermissions || []).includes(p)))];
            req.userPermissions = flattened;

            next();
        } catch (error) {
            console.error("Authorization Middleware Error:", error);
            return res.status(500).json({ success: false, message: "Authorization failed internally." });
        }
    };
};

/**
 * authorizeOrRole — non-regressive bridge between legacy RoleAuthorization and RBAC.
 *
 * Passes if EITHER:
 *   1. the caller's fixed Role is in `allowedRoles` (exactly preserves the previous
 *      RoleAuthorization behaviour — HR / Manager / Admin keep their access), OR
 *   2. the caller holds `permissionKey` via their PermissionAssignment (adds permitted
 *      employees, e.g. an "Accounts Executive" employee, without an HR/Admin identity).
 *
 * Use this — instead of a plain authorize() swap — on any route whose RoleAuthorization
 * list includes "Manager" or is a shared/core endpoint, so no existing role loses access
 * and there is no reliance on authorize()'s HR/Admin fail-open fallback.
 */
export const authorizeOrRole = (permissionKey, ...allowedRoles) => {
    // Strict permission branch: the legacy roles are already honoured by the role check below,
    // so the HR legacy fallback would only over-grant (e.g. let a plain HR-HR through a guard
    // that was previously restricted to HR-Admin/Admin). Admin still short-circuits inside.
    const permMiddleware = authorize(permissionKey, { allowHRLegacyFallback: false });
    return (req, res, next) => {
        if (req.Role && allowedRoles.includes(req.Role)) return next();
        return permMiddleware(req, res, next);
    };
};
