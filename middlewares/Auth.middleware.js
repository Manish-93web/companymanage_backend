import jwt from 'jsonwebtoken'

// Fetches scopeOrganizationIDs from PermissionAssignment and attaches to req.
// Never throws — silently falls back to [] so auth is never blocked by a missing assignment.
const attachScope = async (req, userId, userModel) => {
    try {
        const { PermissionAssignment } = await import('../models/PermissionAssignment.model.js');
        const assignment = await PermissionAssignment.findOne({
            user: userId,
            userModel,
            isActive: true,
            $or: [{ validUntil: null }, { validUntil: { $gte: new Date() } }]
        }).select('scopeOrganizationIDs excludeOwnOrgFromScope').lean();
        req.scopeOrganizationIDs = assignment?.scopeOrganizationIDs ?? [];
        req.excludeOwnOrgFromScope = assignment?.excludeOwnOrgFromScope ?? false;
    } catch {
        req.scopeOrganizationIDs = [];
        req.excludeOwnOrgFromScope = false;
    }
};

// Session revocation on exit (Docs/PII_SECURITY_HARDENING_PLAN.md, Workstream B) — shared by
// EVERY entry point below that accepts an Employee token, not just VerifyEmployeeToken.
// VerifyHRorAdminToken / VerifyEmployeeOrHRToken / VerifyAnyAuthenticatedUser / VerifyToken each
// independently decode EMtoken and grant access on their own — a check added to only one of them
// would leave the other four wide open, and VerifyHRorAdminToken alone gates ~340 routes. The JWT
// alone can't know an employee was relieved after it was issued — tokens live up to 7 days.
// tokenVersion is bumped once, in one place (the relieve cascade — utils/separationEffects.js),
// so any token signed before that moment now carries a stale value and fails this check instead
// of quietly working until it expires. `?? 0` on both sides: a lean query returns the field
// literally undefined for any employee document that predates this field, which must compare
// equal to the schema default (0) a non-lean read (e.g. at login) would have applied.
const isEmployeeSessionValid = async (decoded) => {
    const { Employee } = await import('../models/Employee.model.js')
    const employee = await Employee.findById(decoded.EMid).select('status tokenVersion').lean()
    return !!employee && employee.status === 'Active' && (employee.tokenVersion ?? 0) === (decoded.tokenVersion ?? 0)
}

export const VerifyEmployeeToken = async (req, res, next) => {
    // Check for token in Authorization header first, then cookies (for backward compatibility)
    const authHeader = req.headers.authorization
    const token = authHeader && authHeader.startsWith('Bearer ')
        ? authHeader.substring(7)
        : req.cookies.EMtoken

    if (!token) {
        return res.status(401).json({ success: false, message: "Unauthorized access", gologin: true })
    }
    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET)
        if (!decoded) {
            res.clearCookie("EMtoken")
            return res.status(403).json({ success: false, message: "unauthenticated employee", gologin: true })
        }

        if (!(await isEmployeeSessionValid(decoded))) {
            res.clearCookie("EMtoken")
            return res.status(401).json({ success: false, message: "Session expired. Please log in again.", gologin: true })
        }

        req.EMid = decoded.EMid
        req.EMrole = decoded.EMrole
        req.Role = decoded.EMrole || decoded.AdminRole || (decoded.HRrole ? `HR-${decoded.HRrole}` : null)
        req.userId = decoded.EMid || decoded.AdminId || decoded.HRid
        req.userType = decoded.EMid ? "Employee" : (decoded.AdminId ? "Admin" : "HR")
        req.ORGID = decoded.ORGID
        await attachScope(req, decoded.EMid, 'Employee')
        next()
    } catch (error) {
        res.clearCookie("EMtoken")
        if (error.name === 'TokenExpiredError') {
            return res.status(401).json({ success: false, message: "Token expired", gologin: true })
        }
        if (error.name === 'JsonWebTokenError') {
            return res.status(401).json({ success: false, message: "Invalid token", gologin: true })
        }
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// Self-service attendance (check-in/out, today, my-attendance, selfie-policy) for BOTH an
// Employee session and an HR session. Attendance always belongs to an Employee record, so an
// HR token is resolved to that HR's OWN Employee profile (findHREmployeeProfile — the linked
// one, or the Active employee in their org with the same email/phone) and the request then
// runs exactly as that employee's self-service call: same geofence, selfie, shift and punch-
// channel rules, and req.HRid is deliberately NOT set, so the handlers treat it as a self
// punch rather than an HR manual entry for someone else.
export const VerifyEmployeeOrHRSelfToken = async (req, res, next) => {
    const authHeader = req.headers.authorization
    const token = authHeader && authHeader.startsWith('Bearer ')
        ? authHeader.substring(7)
        : (req.cookies.EMtoken || req.cookies.HRtoken)

    let decoded = null
    try {
        decoded = token ? jwt.verify(token, process.env.JWT_SECRET) : null
    } catch {
        decoded = null
    }

    // Anything that is not a valid HR token keeps the exact Employee-token behaviour
    // (including its error responses).
    if (!decoded?.HRid || decoded.EMid) return VerifyEmployeeToken(req, res, next)

    try {
        const { HumanResources } = await import('../models/HR.model.js')
        const { findHREmployeeProfile } = await import('../utils/deviceBinding.js')

        const hr = await HumanResources.findById(decoded.HRid)
            .select('email contactnumber organizationID linkedEmployeeID status')
        if (!hr || hr.status === 'Inactive') {
            return res.status(401).json({ success: false, message: "Session expired. Please log in again.", gologin: true })
        }

        const profile = await findHREmployeeProfile(hr)
        if (!profile) {
            return res.status(404).json({
                success: false,
                code: "NO_EMPLOYEE_PROFILE",
                message: "Your HR account has no employee profile, so self-service features (attendance, letters, assets, …) aren't available. Ask an Admin to create or link your employee profile."
            })
        }

        const selfID = String(profile._id)
        // Self-service only — an HR token must never use these routes to read someone else.
        if (req.query?.employeeID && String(req.query.employeeID) !== selfID) {
            return res.status(403).json({ success: false, message: "You can only view your own records here." })
        }

        req.EMid = selfID
        req.EMrole = "Employee"
        req.Role = "Employee"
        req.userId = selfID
        req.userType = "Employee"
        req.ORGID = String(profile.organizationID?._id || profile.organizationID)
        req.hrSelfServiceHRid = decoded.HRid
        await attachScope(req, profile._id, 'Employee')
        next()
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

export const VerifyHRToken = async (req, res, next) => {
    // Check for token in Authorization header first, then cookies (for backward compatibility)
    const authHeader = req.headers.authorization
    const token = authHeader && authHeader.startsWith('Bearer ')
        ? authHeader.substring(7)
        : req.cookies.HRtoken

    if (!token) {
        return res.status(401).json({ success: false, message: "Unauthorized access", gologin: true })
    }
    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET)
        if (!decoded) {
            res.clearCookie("HRtoken")
            return res.status(403).json({ success: false, message: "unauthenticated employee", gologin: true })
        }
        req.HRid = decoded.HRid
        req.ORGID = decoded.ORGID
        req.Role = `HR-${decoded.HRrole}`
        await attachScope(req, decoded.HRid, 'HumanResources')
        next()
    } catch (error) {
        res.clearCookie("HRtoken")
        if (error.name === 'TokenExpiredError') {
            return res.status(401).json({ success: false, message: "Token expired", gologin: true })
        }
        if (error.name === 'JsonWebTokenError') {
            return res.status(401).json({ success: false, message: "Invalid token", gologin: true })
        }
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

export const VerifyAdminToken = (req, res, next) => {
    // Check for token in Authorization header first, then cookies (for backward compatibility)
    const authHeader = req.headers.authorization
    const token = authHeader && authHeader.startsWith('Bearer ')
        ? authHeader.substring(7)
        : req.cookies.AdminToken

    if (!token) {
        return res.status(401).json({ success: false, message: "Unauthorized access", gologin: true })
    }
    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET)
        // A valid signature is not enough — HR/Employee tokens are signed with the same
        // secret. Only tokens carrying an AdminId are real admin tokens; reject the rest
        // so this guard actually restricts admin-only routes.
        //
        // IMPORTANT: a valid HR/Employee token hitting an admin-only route is an
        // AUTHORIZATION failure, NOT an authentication one. Do NOT send gologin:true here
        // (it would make the frontend clear the session and redirect to login). Return a
        // plain 403 so the user stays signed in and just sees "access denied".
        if (!decoded || !decoded.AdminId) {
            return res.status(403).json({ success: false, message: "Admin access required for this action" })
        }
        req.AdminId = decoded.AdminId
        req.AdminRole = decoded.AdminRole
        req.Role = "Admin"
        next()
    } catch (error) {
        res.clearCookie("AdminToken")
        if (error.name === 'TokenExpiredError') {
            return res.status(401).json({ success: false, message: "Token expired", gologin: true })
        }
        if (error.name === 'JsonWebTokenError') {
            return res.status(401).json({ success: false, message: "Invalid token", gologin: true })
        }
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const VerifyEmployeeOrHRToken = async (req, res, next) => {
    // ... existing implementation ...
    // Check for token in Authorization header first, then cookies (for backward compatibility)
    const authHeader = req.headers.authorization
    let headerToken = null
    let hrToken = null
    let emToken = null
    let adminToken = null

    if (authHeader && authHeader.startsWith('Bearer ')) {
        const token = authHeader.substring(7)
        headerToken = token
        try {
            const decoded = jwt.verify(token, process.env.JWT_SECRET)
            // Determine token type based on decoded payload
            if (decoded.HRid) {
                hrToken = token
            } else if (decoded.EMid) {
                emToken = token
            } else if (decoded.AdminId) {
                adminToken = token
            }
        } catch (error) {
            // Token invalid, will fall back to cookies
        }
    }

    // Fallback to cookies if no token in header
    if (!hrToken && !emToken && !adminToken) {
        hrToken = req.cookies.HRtoken
        emToken = req.cookies.EMtoken
        adminToken = req.cookies.AdminToken
    }

    if (!hrToken && !emToken && !adminToken) {
        return res.status(401).json({ success: false, message: "Unauthorized access", gologin: true })
    }
    try {
        const tokens = [
            { token: headerToken, name: 'Header' },
            { token: req.cookies.AdminToken, name: 'Admin' },
            { token: req.cookies.HRtoken, name: 'HR' },
            { token: req.cookies.EMtoken, name: 'Employee' }
        ].filter(t => t.token);

        for (const item of tokens) {
            try {
                const decoded = jwt.verify(item.token, process.env.JWT_SECRET);
                if (decoded.AdminId) {
                    req.AdminId = decoded.AdminId;
                    req.Role = "Admin";
                    return next();
                }
                if (decoded.HRid) {
                    req.HRid = decoded.HRid;
                    req.ORGID = decoded.ORGID;
                    req.Role = `HR-${decoded.HRrole}`;
                    return next();
                }
                if (decoded.EMid) {
                    // A relieved employee's still-unexpired token must not pass here either —
                    // see isEmployeeSessionValid's comment above. Falls through to the next
                    // candidate token (harmless — no other cookie is normally set at the same
                    // time) rather than failing the whole request immediately.
                    if (!(await isEmployeeSessionValid(decoded))) continue;
                    req.EMid = decoded.EMid;
                    req.EMrole = decoded.EMrole;
                    req.Role = decoded.EMrole;
                    req.ORGID = decoded.ORGID;
                    return next();
                }
            } catch (err) {
                // Token invalid, skip to next
                continue;
            }
        }
        return res.status(401).json({ success: false, message: "Unauthorized access", gologin: true });
    } catch (error) {
        res.clearCookie("HRtoken")
        res.clearCookie("EMtoken")
        if (error.name === 'TokenExpiredError') {
            return res.status(401).json({ success: false, message: "Token expired", gologin: true })
        }
        if (error.name === 'JsonWebTokenError') {
            return res.status(401).json({ success: false, message: "Invalid token", gologin: true })
        }
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

export const VerifyHRorAdminToken = async (req, res, next) => {
    // Check for token in Authorization header first
    const authHeader = req.headers.authorization
    let headerToken = null
    if (authHeader && authHeader.startsWith('Bearer ')) {
        headerToken = authHeader.substring(7)
    }

    // Prioritize header token, then fall back to specific cookies
    const token = headerToken || req.cookies.AdminToken || req.cookies.HRtoken || req.cookies.EMtoken

    if (!token) {
        return res.status(401).json({ success: false, message: "Unauthorized access", gologin: true })
    }

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET)

        if (decoded.AdminId) {
            req.AdminId = decoded.AdminId
            req.userId = decoded.AdminId
            req.userType = "Admin"
            req.Role = "Admin"
            req.scopeOrganizationIDs = null // Admin = unrestricted
            return next()
        } else if (decoded.HRid) {
            req.HRid = decoded.HRid
            req.userId = decoded.HRid
            req.userType = "HumanResources"
            req.ORGID = decoded.ORGID
            req.Role = `HR-${decoded.HRrole}`
            await attachScope(req, decoded.HRid, 'HumanResources')
            return next()
        } else if (decoded.EMid) {
            // See isEmployeeSessionValid's comment above VerifyEmployeeToken — this function
            // has no fallback token to try, so an invalid session fails the request directly.
            if (!(await isEmployeeSessionValid(decoded))) {
                res.clearCookie("EMtoken")
                return res.status(401).json({ success: false, message: "Session expired. Please log in again.", gologin: true })
            }
            req.EMid = decoded.EMid
            req.userId = decoded.EMid
            req.userType = "Employee"
            req.ORGID = decoded.ORGID
            req.Role = decoded.EMrole || "Employee"
            await attachScope(req, decoded.EMid, 'Employee')
            return next()
        }

        return res.status(403).json({ success: false, message: "Unauthorized role", gologin: true })

    } catch (error) {
        if (error.name === 'TokenExpiredError') {
            return res.status(401).json({ success: false, message: "Token expired", gologin: true })
        }
        if (error.name === 'JsonWebTokenError') {
            return res.status(401).json({ success: false, message: "Invalid token", gologin: true })
        }
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// Verify Employee, HR, or Admin Token - allows any authenticated user
export const VerifyAnyAuthenticatedUser = async (req, res, next) => {
    const authHeader = req.headers.authorization
    let token = null

    if (authHeader && authHeader.startsWith('Bearer ')) {
        token = authHeader.substring(7)
    }

    // Check for any token
    const employeeToken = token || req.cookies.EMtoken
    const hrToken = token || req.cookies.HRtoken
    const adminToken = token || req.cookies.AdminToken

    if (!token && !employeeToken && !hrToken && !adminToken) {
        return res.status(401).json({ success: false, message: "Unauthorized access", gologin: true })
    }

    try {
        if (token) {
            // Try to decode and determine type
            const decoded = jwt.verify(token, process.env.JWT_SECRET)

            if (decoded.AdminId) {
                req.AdminId = decoded.AdminId
                req.userId = decoded.AdminId
                req.userType = "Admin"
                req.Role = "Admin"
                return next()
            } else if (decoded.HRid) {
                req.HRid = decoded.HRid
                req.userId = decoded.HRid
                req.userType = "HumanResources"
                req.ORGID = decoded.ORGID
                req.Role = `HR-${decoded.HRrole}`
                return next()
            } else if (decoded.EMid) {
                // See isEmployeeSessionValid's comment above VerifyEmployeeToken.
                if (!(await isEmployeeSessionValid(decoded))) {
                    return res.status(401).json({ success: false, message: "Session expired. Please log in again.", gologin: true })
                }
                req.EMid = decoded.EMid
                req.userId = decoded.EMid
                req.userType = "Employee"
                req.ORGID = decoded.ORGID
                req.Role = decoded.EMrole || decoded.role || "Employee"
                return next()
            }
        } else {
            // Try cookies in order: Admin, HR, Employee
            if (adminToken) {
                try {
                    const decoded = jwt.verify(adminToken, process.env.JWT_SECRET)
                    if (decoded.AdminId) {
                        req.AdminId = decoded.AdminId
                        req.userId = decoded.AdminId
                        req.userType = "Admin"
                        req.Role = "Admin"
                        return next()
                    }
                } catch (e) { /* try next */ }
            }

            if (hrToken) {
                try {
                    const decoded = jwt.verify(hrToken, process.env.JWT_SECRET)
                    if (decoded.HRid) {
                        req.HRid = decoded.HRid
                        req.userId = decoded.HRid
                        req.userType = "HumanResources"
                        req.ORGID = decoded.ORGID
                        req.Role = `HR-${decoded.HRrole}`
                        return next()
                    }
                } catch (e) { /* try next */ }
            }

            if (employeeToken) {
                try {
                    const decoded = jwt.verify(employeeToken, process.env.JWT_SECRET)
                    // See isEmployeeSessionValid's comment above VerifyEmployeeToken — this is
                    // the last candidate in the chain, so an invalid session falls through to
                    // the function's final 403 exactly like a token that failed to decode at
                    // all would (no `return`, just don't enter the `if`).
                    if (decoded.EMid && await isEmployeeSessionValid(decoded)) {
                        req.EMid = decoded.EMid
                        req.userId = decoded.EMid
                        req.userType = "Employee"
                        req.ORGID = decoded.ORGID
                        req.Role = decoded.EMrole || decoded.role || "Employee"
                        return next()
                    }
                } catch (e) { /* ignore */ }
            }
        }

        return res.status(403).json({ success: false, message: "Unauthorized role", gologin: true })

    } catch (error) {
        if (error.name === 'TokenExpiredError') {
            return res.status(401).json({ success: false, message: "Token expired", gologin: true })
        }
        if (error.name === 'JsonWebTokenError') {
            return res.status(401).json({ success: false, message: "Invalid token", gologin: true })
        }
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}

// Verify Token for Salary Slip Downloads - Sets req.user with role and _id
export const VerifyToken = async (req, res, next) => {
    const authHeader = req.headers.authorization
    let token = null

    if (authHeader && authHeader.startsWith('Bearer ')) {
        token = authHeader.substring(7)
    }

    // Check for any token
    const employeeToken = token || req.cookies.EMtoken
    const hrToken = token || req.cookies.HRtoken
    const adminToken = token || req.cookies.AdminToken

    if (!token && !employeeToken && !hrToken && !adminToken) {
        return res.status(401).json({ success: false, message: "Unauthorized access", gologin: true })
    }

    try {
        if (token) {
            // Try to decode and determine type
            const decoded = jwt.verify(token, process.env.JWT_SECRET)

            if (decoded.AdminId) {
                req.user = {
                    _id: decoded.AdminId,
                    role: "Admin"
                }
                req.AdminId = decoded.AdminId
                req.userId = decoded.AdminId
                req.userType = "Admin"
                req.Role = "Admin"
                return next()
            } else if (decoded.HRid) {
                // For HR, we need to fetch the employee record to get the actual _id
                const { Employee } = await import('../models/Employee.model.js')
                const hrEmployee = await Employee.findById(decoded.HRid)

                req.user = {
                    _id: decoded.HRid,
                    role: "HR"
                }
                req.HRid = decoded.HRid
                req.userId = decoded.HRid
                req.userType = "HR"
                req.ORGID = decoded.ORGID
                req.Role = `HR-${decoded.HRrole || 'HR'}`
                return next()
            } else if (decoded.EMid) {
                // See isEmployeeSessionValid's comment above VerifyEmployeeToken — payslip
                // downloads are exactly the kind of access exit must actually cut off.
                if (!(await isEmployeeSessionValid(decoded))) {
                    return res.status(401).json({ success: false, message: "Session expired. Please log in again.", gologin: true })
                }
                req.user = {
                    _id: decoded.EMid,
                    role: "Employee"
                }
                req.EMid = decoded.EMid
                req.userId = decoded.EMid
                req.userType = "Employee"
                req.ORGID = decoded.ORGID
                req.Role = "Employee"
                return next()
            }
        } else {
            // Try cookies in order: Admin, HR, Employee
            if (adminToken) {
                try {
                    const decoded = jwt.verify(adminToken, process.env.JWT_SECRET)
                    if (decoded.AdminId) {
                        req.user = {
                            _id: decoded.AdminId,
                            role: "Admin"
                        }
                        req.AdminId = decoded.AdminId
                        req.userId = decoded.AdminId
                        req.userType = "Admin"
                        req.Role = "Admin"
                        return next()
                    }
                } catch (e) { /* try next */ }
            }

            if (hrToken) {
                try {
                    const decoded = jwt.verify(hrToken, process.env.JWT_SECRET)
                    if (decoded.HRid) {
                        req.user = {
                            _id: decoded.HRid,
                            role: "HR"
                        }
                        req.HRid = decoded.HRid
                        req.userId = decoded.HRid
                        req.userType = "HR"
                        req.ORGID = decoded.ORGID
                        req.Role = `HR-${decoded.HRrole || 'HR'}`
                        return next()
                    }
                } catch (e) { /* try next */ }
            }

            if (employeeToken) {
                try {
                    const decoded = jwt.verify(employeeToken, process.env.JWT_SECRET)
                    // See isEmployeeSessionValid's comment above VerifyEmployeeToken — last
                    // candidate in the chain, so an invalid session falls through to the
                    // function's final 403 exactly like a token that failed to decode would.
                    if (decoded.EMid && await isEmployeeSessionValid(decoded)) {
                        req.user = {
                            _id: decoded.EMid,
                            role: "Employee"
                        }
                        req.EMid = decoded.EMid
                        req.userId = decoded.EMid
                        req.userType = "Employee"
                        req.ORGID = decoded.ORGID
                        req.Role = "Employee"
                        return next()
                    }
                } catch (e) { /* ignore */ }
            }
        }

        return res.status(403).json({ success: false, message: "Unauthorized role", gologin: true })

    } catch (error) {
        if (error.name === 'TokenExpiredError') {
            return res.status(401).json({ success: false, message: "Token expired", gologin: true })
        }
        if (error.name === 'JsonWebTokenError') {
            return res.status(401).json({ success: false, message: "Invalid token", gologin: true })
        }
        return res.status(500).json({ success: false, message: "Internal server error", error: error.message })
    }
}
// Verify roles for access control
export const RoleAuthorization = (...AuthRoles) => {
    return (req, res, next) => {
        if (!AuthRoles.includes(req.Role)) {
            return res.status(403).json({ success: false, message: "You are not authorized to access this route" });
        }
        next();
    }
}
