import { Admin } from "../models/Admin.model.js"
import { HumanResources } from "../models/HR.model.js"
import { Employee } from "../models/Employee.model.js"
import { OrganizationHierarchy } from "../models/OrganizationHierarchy.model.js"
import bcrypt from "bcrypt"
import jwt from "jsonwebtoken"
import { GenerateJwtTokenAndSetCookiesAdmin } from "../utils/generatejwttokenandsetcookies.js"
import { GenerateJwtTokenAndSetCookiesHR } from "../utils/generatejwttokenandsetcookies.js"
import { GenerateJwtTokenAndSetCookiesEmployee } from "../utils/generatejwttokenandsetcookies.js"
import { logAction } from "../utils/logger.js"
import { resolveAttendancePolicy, isAppPunchAllowed, resolveAttendanceGeoContext } from "../utils/attendancePolicy.js"
import { checkDeviceApproval, checkOrIssueDeviceOtp, verifyDeviceOtp } from "../utils/deviceBinding.js"

// Role priority for determining primaryRole when multiple matches found
const ROLE_PRIORITY = { Admin: 4, HR: 3, Manager: 2, Employee: 1 }

const getHighestRole = (roles) => {
    return roles.reduce((highest, role) => {
        const normalizedRole = role === "Manager" ? "Manager" : role
        return (ROLE_PRIORITY[normalizedRole] || 0) > (ROLE_PRIORITY[highest] || 0)
            ? normalizedRole
            : highest
    }, roles[0])
}

// Shared by HandleUnifiedLogin and HandleVerifyDeviceOtp — mints an Admin/HR session once
// the password (and, for mobile, device) checks have already passed.
const mintAdminSession = (req, res, admin, loginTenantCode) => {
    const token = GenerateJwtTokenAndSetCookiesAdmin(res, admin._id, admin.role, loginTenantCode)
    admin.lastlogin = new Date()
    admin.save().catch(() => {})
    logAction(req, "LOGIN", "Authentication", admin._id, "Admin", {}, {},
        `Unified login — Admin matched: ${admin.email}`,
        { performedBy: admin._id, performedByName: `${admin.firstname} ${admin.lastname}`.trim(), role: "Admin", outcome: "success" }
    )
    return {
        token,
        data: { firstname: admin.firstname, lastname: admin.lastname, email: admin.email, role: "Admin" }
    }
}

const mintHRSession = async (req, res, hr, loginTenantCode) => {
    const token = GenerateJwtTokenAndSetCookiesHR(res, hr._id, hr.role, hr.organizationID._id, loginTenantCode)
    hr.lastlogin = new Date()
    hr.save().catch(() => {})
    const hasChildren = await OrganizationHierarchy.exists({ parentOrganizationID: hr.organizationID._id })
    logAction(req, "LOGIN", "Authentication", hr._id, "HumanResources", {}, {},
        `Unified login — HR matched: ${hr.email}`,
        { organizationID: hr.organizationID?._id, performedBy: hr._id, performedByName: `${hr.firstname} ${hr.lastname}`.trim(), role: `HR-${hr.role}`, outcome: "success" }
    )
    return {
        token,
        data: { ...hr.toObject(), hasChildren: !!hasChildren, type: "HRLogin" }
    }
}

export const HandleUnifiedLogin = async (req, res) => {
    const { identifier, password, device, isMobile } = req.body

    // Web requests carry no device info; mobile requests carry { deviceId, deviceModel, deviceName, osVersion }
    const isWebRequest = !device || !device.deviceId

    // Clients declare their surface via isMobile (web sends false, mobile sends true).
    // Older mobile builds predate the flag — fall back to device presence so they stay gated.
    const isMobileClient = typeof isMobile === "boolean" ? isMobile : !isWebRequest

    try {
        if (!identifier || !password) {
            return res.status(400).json({
                success: false,
                message: "Email/Phone and password are required",
                type: "UnifiedLogin"
            })
        }

        // Full device info is mandatory whenever the client declares itself mobile OR sent
        // a partial device object (parity with /employee/login). Checking isMobileClient
        // too — not just isWebRequest/device-presence as before — closes a gap where
        // isMobile:true with NO device object at all would fall through as "web" here and
        // later crash the Admin/HR device-OTP check below on an undefined `device`.
        if ((isMobileClient || !isWebRequest) && (!device || !device.deviceId || !device.deviceModel || !device.deviceName || !device.osVersion)) {
            return res.status(400).json({
                success: false,
                message: "Device information is required (deviceId, deviceModel, deviceName, osVersion)",
                type: "UnifiedLogin"
            })
        }

        const loginIdentifier = identifier.trim()
        // Dedicated-DB tenant this login is running against (from X-Tenant-Code). Baked into
        // the minted token so every later request is validated against the same header.
        const loginTenantCode = (req.headers['x-tenant-code'] || '').toString().toUpperCase().trim() || null
        const foundRoles = []
        const responseTokens = {}
        const responseData = {}
        // ─── 1. Search Admin collection (email only) ──────────────────────────
        try {
            const admin = await Admin.findOne({ email: loginIdentifier })
            if (admin) {
                const isMatch = await bcrypt.compare(password, admin.password)
                if (isMatch) {
                    // Mobile: an unverified/new device gets an emailed OTP challenge
                    // instead of a token (see utils/deviceBinding.js) — Admin has no
                    // superior to approve it the way Employee/Manager devices are.
                    if (isMobileClient) {
                        const challenge = await checkOrIssueDeviceOtp({ userType: "Admin", userDoc: admin, device, email: admin.email })
                        if (challenge) return res.status(challenge.status).json(challenge.body)
                    }
                    const { token, data } = mintAdminSession(req, res, admin, loginTenantCode)
                    foundRoles.push("Admin")
                    responseTokens.AdminToken = token
                    responseData.AdminData = data
                }
            }
        } catch (_) { /* Admin search failed silently — continue */ }

        // ─── 2. Search HumanResources collection (email or contactnumber) ─────
        try {
            // status: {$ne:"Inactive"} rather than {status:"Active"} — `status` is a brand
            // new field with no migration, so every HR record created before this change has
            // no `status` key stored at all. A strict {status:"Active"} match would exclude
            // (and silently lock out) every one of those existing accounts; $ne:"Inactive"
            // still matches "field absent" and only blocks someone explicitly deactivated.
            const hr = await HumanResources.findOne({
                $or: [
                    { email: loginIdentifier },
                    { contactnumber: loginIdentifier }
                ],
                status: { $ne: "Inactive" }
            }).populate({ path: "organizationID", populate: { path: "orgType" } })

            if (hr) {
                const isMatch = await bcrypt.compare(password, hr.password)
                if (isMatch) {
                    // Mobile: same self-service OTP device flow as Admin (see
                    // utils/deviceBinding.js) — an HR who also has an Employee profile
                    // still falls through to the Employee branch below either way.
                    if (isMobileClient) {
                        const challenge = await checkOrIssueDeviceOtp({ userType: "HumanResources", userDoc: hr, device, email: hr.email })
                        if (challenge) return res.status(challenge.status).json(challenge.body)
                    }
                    const { token, data } = await mintHRSession(req, res, hr, loginTenantCode)
                    foundRoles.push("HR")
                    responseTokens.HRtoken = token
                    responseData.HRData = data
                }
            }
        } catch (_) { /* HR search failed silently — continue */ }

        // ─── 3. Search Employee collection (email or contactnumber, Active) ───
        try {
            const queryConditions = []
            if (loginIdentifier.includes("@")) {
                queryConditions.push({ email: loginIdentifier })
            } else {
                queryConditions.push({ contactnumber: loginIdentifier })
                queryConditions.push({ email: loginIdentifier })
            }

            const employee = await Employee.findOne({
                $or: queryConditions,
                status: "Active"
            }).populate("organizationID", "location attendanceConfig name")

            if (employee) {
                const isMatch = await bcrypt.compare(password, employee.password)
                if (isMatch) {
                    // Employee.role can be "Employee", "Manager", "HR", "Admin"
                    // "HR" and "Admin" values in this field are display-only — actual HR/Admin
                    // access requires a match in the HumanResources or Admin collection.
                    // Only "Employee" and "Manager" are valid auth roles from this collection.
                    const empAuthRole = (employee.role === "HR" || employee.role === "Admin")
                        ? "Employee"
                        : employee.role

                    // ─── Device binding check — mobile + "Employee"/"Manager" ─────
                    // Block login from an unregistered device. Managers are field staff
                    // too, so they are device-bound just like Employees. Gated on the
                    // resolved AUTH role (empAuthRole), not the raw employee.role field —
                    // an employee whose role is the display-only "HR"/"Admin" job title
                    // still authenticates as Employee on mobile and must not skip this
                    // check (that gap let unregistered devices log in as long as the
                    // employee's display role happened to be HR/Admin).
                    if (!isWebRequest && (empAuthRole === "Employee" || empAuthRole === "Manager")) {
                        const result = await checkDeviceApproval({ employee, device })
                        if (result) return res.status(result.status).json(result.body)
                    }

                    // On mobile the app only renders the Employee/Manager surface, so an
                    // Employee record carrying a display-only "HR"/"Admin" role reports as
                    // its auth role instead — otherwise the app would render an HR shell.
                    // This MUST also be what's signed into the JWT (not just the response
                    // body) — RoleAuthorization("Employee", "Manager") on protected mobile
                    // routes checks the token's EMrole claim, and a raw "HR"/"Admin" value
                    // there would fail those checks even though login itself succeeded.
                    const reportedRole = isMobileClient ? empAuthRole : employee.role

                    const token = GenerateJwtTokenAndSetCookiesEmployee(
                        res,
                        employee._id,
                        reportedRole,
                        employee.organizationID?._id || employee.organizationID,
                        loginTenantCode
                    )
                    employee.lastlogin = new Date()
                    employee.save().catch(() => {})

                    if (!foundRoles.includes(empAuthRole)) foundRoles.push(empAuthRole)
                    // A Manager is also an employee — add "Employee" so they can switch
                    // to self-service (leave, attendance, salary slips, etc.)
                    if (empAuthRole === "Manager" && !foundRoles.includes("Employee")) {
                        foundRoles.push("Employee")
                    }
                    responseTokens.EMtoken = token

                    // Resolve the attendance policy server-side so no client has to guess it.
                    // Both axes are returned because they are INDEPENDENT:
                    //   attendanceMode — WHERE work happens (Office/Field/Flexible)
                    //   punchMode      — HOW the punch is captured (Biometric/App/Both)
                    // The web dashboard previously derived attendanceMode from a
                    // department object that was often not populated, and silently fell
                    // back to "Office" — this replaces that guess with the real cascade.
                    const { attendanceMode, punchMode } = await resolveAttendancePolicy(employee)

                    // Geofence anchor — the HOST office for a deputed employee, kept in parity
                    // with controllers/EmployeeAuth.controller.js. See utils/attendancePolicy.js
                    // for why this is not employee.organizationID.
                    const geo = await resolveAttendanceGeoContext(employee)

                    responseData.EMData = {
                        employeeID: employee._id,
                        organizationID: employee.organizationID?._id || employee.organizationID,
                        location: geo.location,
                        attendanceConfig: geo.attendanceConfig,
                        // Where `location`/the geofence radius came from. Equals organizationID
                        // unless the employee is deputed with the attendance axis on the host.
                        attendanceOrganizationID: geo.organizationID,
                        attendanceOrganizationName: geo.organizationName,
                        isDeputed: geo.isDeputed,
                        attendanceMode,
                        punchMode,
                        // Convenience flag — clients MUST hide the Check-In/Check-Out button
                        // when false. The check-in endpoint enforces it regardless.
                        canPunchFromApp: isAppPunchAllowed(punchMode),
                        role: reportedRole,
                        user: {
                            firstname: employee.firstname,
                            lastname: employee.lastname,
                            empCode: employee.empCode,
                            email: employee.email,
                            contactNumber: employee.contactnumber,
                            status: employee.status,
                            role: reportedRole
                        }
                    }

                    logAction(req, "LOGIN", "Authentication", employee._id, "Employee", {}, {},
                        `Unified login — Employee matched: ${employee.email || employee.empCode} (role: ${employee.role})`,
                        { organizationID: employee.organizationID?._id || employee.organizationID, performedBy: employee._id, performedByName: `${employee.firstname} ${employee.lastname || ""}`.trim(), role: employee.role, outcome: "success" }
                    )
                }
            }
        } catch (_) { /* Employee search failed silently — continue */ }

        // ─── No match found in any collection ─────────────────────────────────
        if (foundRoles.length === 0) {
            logAction(req, "LOGIN_FAILED", "Authentication", null, "System", {}, {},
                `Unified login failed — no match for identifier: ${loginIdentifier}`,
                { role: "System", outcome: "failure" }
            )
            return res.status(400).json({
                success: false,
                message: "Invalid credentials. Please check your email/phone and password.",
                type: "UnifiedLogin"
            })
        }

        // ─── Determine primaryRole (highest privilege) ─────────────────────────
        const primaryRole = getHighestRole(foundRoles)

        // Give Admins access to preview all roles
        if (foundRoles.includes("Admin")) {
            const previewRoles = ["Admin", "HR", "Manager", "Employee"]
            previewRoles.forEach(r => {
                if (!foundRoles.includes(r)) foundRoles.push(r)
            })
        }

        // Echo back the dedicated-tenant marker this login was routed to (from the
        // X-Tenant-Code header). Clients store it and send it on every later request +
        // the live-location socket handshake. null/absent → shared control plane.
        const tenantCode = (req.headers['x-tenant-code'] || '').toString().toUpperCase().trim() || null

        return res.status(200).json({
            success: true,
            message: "Login Successful",
            type: "UnifiedLogin",
            primaryRole,
            availableRoles: foundRoles,
            tenantCode,
            ...responseTokens,
            ...responseData
        })

    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "Internal Server Error",
            error: error.message,
            type: "UnifiedLogin"
        })
    }
}

// ─── POST /api/auth/verify-device-otp ──────────────────────────────────────────
// Completes the Admin/HR mobile device-verification flow (see utils/deviceBinding.js —
// HandleUnifiedLogin issues the OTP challenge, this validates it). On success, mints the
// same token/response shape a normal login would.
export const HandleVerifyDeviceOtp = async (req, res) => {
    const { identifier, otp, device } = req.body
    if (!identifier || !otp || !device?.deviceId) {
        return res.status(400).json({ success: false, message: "identifier, otp, and device are required" })
    }

    const loginIdentifier = identifier.toString().trim()
    const loginTenantCode = (req.headers['x-tenant-code'] || '').toString().toUpperCase().trim() || null

    try {
        const admin = await Admin.findOne({ email: loginIdentifier })
        const userType = admin ? "Admin" : "HumanResources"
        const userDoc = admin || await HumanResources.findOne({
            $or: [{ email: loginIdentifier }, { contactnumber: loginIdentifier }],
            status: { $ne: "Inactive" }
        }).populate({ path: "organizationID", populate: { path: "orgType" } })

        if (!userDoc) {
            return res.status(400).json({ success: false, message: "Account not found." })
        }

        const result = await verifyDeviceOtp({ userType, userDoc, otp, device })
        if (!result.ok) return res.status(result.status).json(result.body)

        if (userType === "Admin") {
            const { token, data } = mintAdminSession(req, res, userDoc, loginTenantCode)
            return res.status(200).json({
                success: true,
                message: "Device verified. Login successful.",
                type: "UnifiedLogin",
                primaryRole: "Admin",
                availableRoles: ["Admin", "HR", "Manager", "Employee"],
                tenantCode: loginTenantCode,
                AdminToken: token,
                AdminData: data
            })
        }

        const { token, data } = await mintHRSession(req, res, userDoc, loginTenantCode)
        return res.status(200).json({
            success: true,
            message: "Device verified. Login successful.",
            type: "UnifiedLogin",
            primaryRole: "HR",
            availableRoles: ["HR"],
            tenantCode: loginTenantCode,
            HRtoken: token,
            HRData: data
        })
    } catch (error) {
        return res.status(500).json({
            success: false,
            message: "Internal Server Error",
            error: error.message,
            type: "UnifiedLogin"
        })
    }
}

// ─── GET /api/auth/impersonate/candidates?role=HR|Employee|Manager ────────────
// Returns list of users admin can impersonate for the given role
export const GetImpersonationCandidates = async (req, res) => {
    const { role } = req.query

    if (!["HR", "Employee", "Manager"].includes(role)) {
        return res.status(400).json({ success: false, message: "role must be HR, Employee, or Manager" })
    }

    try {
        if (role === "HR") {
            const hrs = await HumanResources.find(
                {},
                "firstname lastname email role organizationID"
            ).populate("organizationID", "name")

            return res.json({
                success: true,
                candidates: hrs.map(hr => ({
                    id:           hr._id,
                    name:         `${hr.firstname} ${hr.lastname || ""}`.trim(),
                    email:        hr.email,
                    role:         hr.role,
                    organization: hr.organizationID?.name || "",
                })),
            })
        }

        // Employee or Manager — query by role field on Employee collection
        const roleFilter = role === "Manager"
            ? { role: "Manager", status: "Active" }
            : { status: "Active" }

        const employees = await Employee.find(
            roleFilter,
            "firstname lastname email role empCode organizationID"
        ).populate("organizationID", "name")

        return res.json({
            success: true,
            candidates: employees.map(emp => ({
                id:           emp._id,
                name:         `${emp.firstname} ${emp.lastname || ""}`.trim(),
                email:        emp.email,
                role:         emp.role,
                empCode:      emp.empCode,
                organization: emp.organizationID?.name || "",
            })),
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// ─── POST /api/auth/impersonate ───────────────────────────────────────────────
// Issues a short-lived, read-only impersonation token for the given target
export const HandleImpersonate = async (req, res) => {
    const { targetId, targetRole } = req.body

    if (!targetId || !["HR", "Employee", "Manager"].includes(targetRole)) {
        return res.status(400).json({ success: false, message: "targetId and valid targetRole (HR, Employee, Manager) are required" })
    }

    try {
        let token, name

        if (targetRole === "HR") {
            const hr = await HumanResources.findById(targetId).populate("organizationID", "name _id")
            if (!hr) return res.status(404).json({ success: false, message: "HR user not found" })

            token = jwt.sign(
                {
                    HRid:            hr._id,
                    HRrole:          hr.role,
                    ORGID:           hr.organizationID?._id || hr.organizationID,
                    isImpersonation: true,
                    actorId:         req.AdminId,
                },
                process.env.JWT_SECRET,
                { expiresIn: "2h" }
            )
            name = `${hr.firstname} ${hr.lastname || ""}`.trim()
        } else {
            const employee = await Employee.findById(targetId).populate("organizationID", "name _id")
            if (!employee) return res.status(404).json({ success: false, message: "Employee not found" })
            if (employee.status !== "Active") return res.status(400).json({ success: false, message: "Employee is not active" })

            token = jwt.sign(
                {
                    EMid:            employee._id,
                    EMrole:          targetRole === "Manager" ? "Manager" : "Employee",
                    ORGID:           employee.organizationID?._id || employee.organizationID,
                    isImpersonation: true,
                    actorId:         req.AdminId,
                },
                process.env.JWT_SECRET,
                { expiresIn: "2h" }
            )
            name = `${employee.firstname} ${employee.lastname || ""}`.trim()
        }

        logAction(
            req, "IMPERSONATION_START", "Authentication", req.AdminId, "Admin", {}, {},
            `Admin started impersonation of ${targetRole}: ${name} (${targetId})`,
            { performedBy: req.AdminId, role: "Admin", outcome: "success", targetId, targetRole }
        )

        return res.json({ success: true, token, name, targetRole, targetId })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}
