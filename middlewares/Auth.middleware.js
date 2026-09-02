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

export const VerifyEmployeeOrHRToken = (req, res, next) => {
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
export const VerifyAnyAuthenticatedUser = (req, res, next) => {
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
                    if (decoded.EMid) {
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
                    if (decoded.EMid) {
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
