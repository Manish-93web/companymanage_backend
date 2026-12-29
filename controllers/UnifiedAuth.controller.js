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
import { checkOrIssueDeviceOtp, verifyDeviceOtp, checkDeviceApproval, findHREmployeeProfile } from "../utils/deviceBinding.js"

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

        // For non-web requests, full device info is mandatory (parity with /employee/login)
        if (!isWebRequest && (!device.deviceModel || !device.deviceName || !device.osVersion)) {
            return res.status(400).json({
                success: false,
                message: "Device information is required (deviceId, deviceModel, deviceName, osVersion)",
                type: "UnifiedLogin"
            })
        }

        const loginIdentifier = identifier.trim()
        const escapedIdentifier = loginIdentifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        const emailRegex = new RegExp(`^${escapedIdentifier}$`, "i")
        // Dedicated-DB tenant this login is running against (from X-Tenant-Code). Baked into
        // the minted token so every later request is validated against the same header.
        const loginTenantCode = (req.headers['x-tenant-code'] || '').toString().toUpperCase().trim() || null
        const foundRoles = []
        const responseTokens = {}
        const responseData = {}
        // Set when the HR / Employee lookups below find a DIRECT password match, so the
        // cross-link step after them (§ near foundRoles.length checks) knows which side,
        // if either, still needs its linked counterpart resolved.
        let matchedHR = null
        let matchedEmployee = null

        // Mints an HR session (token + cookie + response data) — shared by a direct HR
        // password match below and by the cross-link step, which resolves an Employee's
        // linkedHRID into a real HR session without a second password check (the person
        // already proved their identity via the Employee credentials).
        const attachHRSession = async (hr) => {
            const token = GenerateJwtTokenAndSetCookiesHR(res, hr._id, hr.role, hr.organizationID._id, loginTenantCode)
            hr.lastlogin = new Date()
            hr.save().catch(() => {})

            const hasChildren = await OrganizationHierarchy.exists({
                parentOrganizationID: hr.organizationID._id
            })

            // HR staff check in/out through their own Employee profile (the attendance
            // self-service routes accept the HR token — VerifyEmployeeOrHRSelfToken). Send that
            // profile's geofence anchor + punch policy so clients can run the same pre-checks
            // an employee login gets via EMData. Absent when the HR has no Employee profile.
            let selfAttendance = null
            try {
                const profile = await findHREmployeeProfile(hr)
                if (profile) {
                    const { attendanceMode, punchMode } = await resolveAttendancePolicy(profile)
                    const geo = await resolveAttendanceGeoContext(profile)
                    selfAttendance = {
                        employeeID: profile._id,
                        location: geo.location,
                        attendanceConfig: geo.attendanceConfig,
                        attendanceOrganizationID: geo.organizationID,
                        attendanceOrganizationName: geo.organizationName,
                        isDeputed: geo.isDeputed,
                        attendanceMode,
                        punchMode,
                        canPunchFromApp: isAppPunchAllowed(punchMode)
                    }
                }
            } catch (err) {
                console.error("[UnifiedLogin] HR self-attendance context failed:", err?.message || err)
            }

            foundRoles.push("HR")
            responseTokens.HRtoken = token
            responseData.HRData = {
                ...hr.toObject(),
                hasChildren: !!hasChildren,
                type: "HRLogin",
                canSelfCheckIn: !!selfAttendance,
                selfAttendance,
                // Top-level copies of the geofence anchor: LoginScreen in the mobile app
                // already falls back to HRData.location / HRData.attendanceConfig.
                ...(selfAttendance ? { location: selfAttendance.location, attendanceConfig: selfAttendance.attendanceConfig } : {})
            }
        }

        // Mints an Employee/Manager session — shared by a direct Employee password match
        // below and by the cross-link step, which resolves an HR's linkedEmployeeID the
        // same way. Device-binding is intentionally NOT replicated here: it only applies
        // to the direct mobile Employee login (below), and a cross-link attach only ever
        // runs when !isMobileClient (see the cross-link step), where device binding never
        // applied in the first place.
        const attachEmployeeSession = async (employee) => {
            // Employee.role can be "Employee", "Manager", "HR", "Admin" — "HR"/"Admin"
            // values here are display-only job titles; only "Employee"/"Manager" are
            // valid auth roles from this collection.
            const empAuthRole = (employee.role === "HR" || employee.role === "Admin")
                ? "Employee"
                : employee.role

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
                loginTenantCode,
                employee.tokenVersion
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
        }

        // Mints an Admin session (token + cookie + response data) — shared by a direct
        // password match below and by the post-OTP-verification path in
        // HandleVerifyDeviceOtp further down.
        const attachAdminSession = async (admin) => {
            const token = GenerateJwtTokenAndSetCookiesAdmin(res, admin._id, admin.role, loginTenantCode)
            admin.lastlogin = new Date()
            admin.save().catch(() => {})

            foundRoles.push("Admin")
            responseTokens.AdminToken = token
            responseData.AdminData = {
                firstname: admin.firstname,
                lastname: admin.lastname,
                email: admin.email,
                role: "Admin"
            }

            logAction(req, "LOGIN", "Authentication", admin._id, "Admin", {}, {},
                `Unified login — Admin matched: ${admin.email}`,
                { performedBy: admin._id, performedByName: `${admin.firstname} ${admin.lastname}`.trim(), role: "Admin", outcome: "success" }
            )
        }

        // ─── 1. Search Admin collection (email only) ──────────────────────────
        try {
            const admin = await Admin.findOne({ email: emailRegex })
            if (admin) {
                const isMatch = await bcrypt.compare(password, admin.password)
                if (isMatch) {
                    // Admin has no superior to approve a mismatched/unregistered mobile
                    // device the way Employee/Manager's GenerateRequest queue does — a
                    // self-service OTP emailed to the account's own address verifies it
                    // instead (see utils/deviceBinding.js). Returns null once this exact
                    // device is already on file, in which case login proceeds normally.
                    if (isMobileClient) {
                        const challenge = await checkOrIssueDeviceOtp({ userType: "Admin", userDoc: admin, device, email: admin.email })
                        if (challenge) return res.status(challenge.status).json(challenge.body)
                    }
                    await attachAdminSession(admin)
                }
            }
        } catch (err) {
            console.error("[UnifiedLogin] Admin lookup/session failed:", err?.message || err)
        }

        // ─── 2. Search HumanResources collection (email or contactnumber) ─────
        try {
            // status: {$ne:"Inactive"} rather than {status:"Active"} — `status` is a brand
            // new field with no migration, so every HR record created before this change has
            // no `status` key stored at all. A strict {status:"Active"} match would exclude
            // (and silently lock out) every one of those existing accounts; $ne:"Inactive"
            // still matches "field absent" and only blocks someone explicitly deactivated.
            const hr = await HumanResources.findOne({
                $or: [
                    { email: emailRegex },
                    { contactnumber: loginIdentifier }
                ],
                status: { $ne: "Inactive" }
            }).populate({ path: "organizationID", populate: { path: "orgType" } })

            if (hr) {
                const isMatch = await bcrypt.compare(password, hr.password)
                if (isMatch) {
                    // Mobile device gate for HR. An HR with an Employee profile (linked, or
                    // the same email/phone in their org) goes through the same Device
                    // Request approval queue as every employee: the request is raised on
                    // that profile and an Admin/Owner/other HR approves it on the Device
                    // Requests page (an HR cannot approve their own — see
                    // isOwnEmployeeProfile in HandleUpdateRequestByHR). An HR with no
                    // Employee profile has nothing for that queue to attach to, so they
                    // keep the self-service emailed OTP.
                    if (isMobileClient) {
                        const profile = await findHREmployeeProfile(hr)
                        const challenge = profile
                            ? await checkDeviceApproval({ employee: profile, device })
                            : await checkOrIssueDeviceOtp({ userType: "HumanResources", userDoc: hr, device, email: hr.email })
                        if (challenge) return res.status(challenge.status).json(challenge.body)
                    }
                    matchedHR = hr
                    await attachHRSession(hr)

                    logAction(req, "LOGIN", "Authentication", hr._id, "HumanResources", {}, {},
                        `Unified login — HR matched: ${hr.email}`,
                        { organizationID: hr.organizationID?._id, performedBy: hr._id, performedByName: `${hr.firstname} ${hr.lastname}`.trim(), role: `HR-${hr.role}`, outcome: "success" }
                    )
                }
            }
        } catch (err) {
            console.error("[UnifiedLogin] HR lookup/session failed:", err?.message || err)
        }

        // ─── 3. Search Employee collection (email or contactnumber, Active) ───
        try {
            const queryConditions = []
            if (loginIdentifier.includes("@")) {
                queryConditions.push({ email: emailRegex })
            } else {
                queryConditions.push({ contactnumber: loginIdentifier })
                queryConditions.push({ email: emailRegex })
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
                        const { deviceId, deviceModel, deviceName, osVersion } = device
                        const { GenerateRequest, DEVICE_REQUEST_TITLES } = await import("../models/GenerateRequest.model.js")
                        if (employee.device && employee.device.deviceId) {
                            if (employee.device.deviceId !== deviceId) {
                                const pendingRequest = await GenerateRequest.findOne({
                                    requesttitle: { $in: DEVICE_REQUEST_TITLES },
                                    employee: employee._id,
                                    status: "Pending"
                                })
                                return res.status(403).json({
                                    success: false,
                                    type: "UnifiedLogin",
                                    isDifferentDevice: true,
                                    isDeviceChangePending: !!pendingRequest,
                                    message: pendingRequest
                                        ? "Device change request already pending. Please wait for approval."
                                        : "A different device was detected. Please request access for this new device."
                                })
                            }
                        } else {
                            // No device registered — auto-create approval request (existing flow).
                            // Checked against BOTH device-request titles (not just "Device Approval")
                            // so a retry can never stack a second pending row alongside one already
                            // created via the self-service "Device Change Request" flow.
                            const existingRequest = await GenerateRequest.findOne({
                                requesttitle: { $in: DEVICE_REQUEST_TITLES },
                                employee: employee._id,
                                status: "Pending"
                            })
                            if (!existingRequest) {
                                await GenerateRequest.create({
                                    requesttitle: "Device Approval",
                                    requestconent: `DeviceId: ${deviceId}, Model: ${deviceModel}, Name: ${deviceName}, OS: ${osVersion}`,
                                    employee: employee._id,
                                    department: employee.department,
                                    organizationID: employee.organizationID?._id || employee.organizationID,
                                    category: "Device"
                                })
                            }
                            return res.status(403).json({
                                success: false,
                                type: "UnifiedLogin",
                                message: "Device not registered. Approval request sent to Admin/Manager/HR. Please wait for approval."
                            })
                        }
                    }

                    matchedEmployee = employee
                    await attachEmployeeSession(employee)

                    logAction(req, "LOGIN", "Authentication", employee._id, "Employee", {}, {},
                        `Unified login — Employee matched: ${employee.email || employee.empCode} (role: ${employee.role})`,
                        { organizationID: employee.organizationID?._id || employee.organizationID, performedBy: employee._id, performedByName: `${employee.firstname} ${employee.lastname || ""}`.trim(), role: employee.role, outcome: "success" }
                    )
                }
            }
        } catch (err) {
            console.error("[UnifiedLogin] Employee lookup/session failed:", err?.message || err)
        }

        // ─── Cross-link: same person, two separate login records ──────────────
        // The three lookups above are fully independent per-collection password
        // checks, so logging in with only one linked account's credentials never
        // surfaced the other — even though HumanResources.linkedEmployeeID /
        // Employee.linkedHRID exist precisely to record that an HR/Owner and an
        // Employee/Manager record are the same person. Still skipped on mobile — even
        // though mobile now has its own HR/Admin surface (see checkOrIssueDeviceOtp
        // above), multi-role switching between two linked sessions from one login is a
        // separate feature the mobile app's navigator doesn't build for; a Manager whose
        // linked HR account exists still only ever gets Manager/Employee here, same as
        // logging in with the Employee credentials directly.
        if (!isMobileClient) {
            try {
                if (matchedHR && matchedHR.linkedEmployeeID && !matchedEmployee) {
                    const linkedEmployee = await Employee.findOne({
                        _id: matchedHR.linkedEmployeeID,
                        status: "Active"
                    }).populate("organizationID", "location attendanceConfig name")
                    if (linkedEmployee) {
                        matchedEmployee = linkedEmployee
                        await attachEmployeeSession(linkedEmployee)
                    }
                } else if (matchedEmployee && matchedEmployee.linkedHRID && !matchedHR) {
                    const linkedHR = await HumanResources.findOne({
                        _id: matchedEmployee.linkedHRID,
                        status: { $ne: "Inactive" }
                    }).populate({ path: "organizationID", populate: { path: "orgType" } })
                    if (linkedHR) {
                        matchedHR = linkedHR
                        await attachHRSession(linkedHR)
                    }
                }
            } catch (_) { /* cross-link resolution failed — the primary match above still succeeds */ }
        }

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
// Completes the Admin/HR self-service device-verification challenge that
// HandleUnifiedLogin issues via checkOrIssueDeviceOtp (see utils/deviceBinding.js).
// Mints the same token/response shape a normal login would once the OTP is confirmed.
export const HandleVerifyDeviceOtp = async (req, res) => {
    const { identifier, otp, device } = req.body

    if (!identifier || !otp || !device?.deviceId) {
        return res.status(400).json({ success: false, message: "identifier, otp, and device are required" })
    }

    const loginIdentifier = identifier.trim()
    const loginTenantCode = (req.headers['x-tenant-code'] || '').toString().toUpperCase().trim() || null

    try {
        // Same collection precedence as HandleUnifiedLogin — Admin, then HumanResources
        // (this endpoint only ever serves those two; Employee/Manager use the
        // GenerateRequest approval queue instead, never this OTP path).
        let userType = null
        let userDoc = await Admin.findOne({ email: loginIdentifier })
        if (userDoc) {
            userType = "Admin"
        } else {
            userDoc = await HumanResources.findOne({
                $or: [{ email: loginIdentifier }, { contactnumber: loginIdentifier }],
                status: { $ne: "Inactive" }
            }).populate({ path: "organizationID", populate: { path: "orgType" } })
            if (userDoc) userType = "HumanResources"
        }

        if (!userDoc) {
            return res.status(400).json({ success: false, message: "No pending verification for this account. Please log in again." })
        }

        const result = await verifyDeviceOtp({ userType, userDoc, otp, device })
        if (!result.ok) return res.status(result.status).json(result.body)

        if (userType === "Admin") {
            const token = GenerateJwtTokenAndSetCookiesAdmin(res, userDoc._id, userDoc.role, loginTenantCode)
            userDoc.lastlogin = new Date()
            userDoc.save().catch(() => {})

            logAction(req, "LOGIN", "Authentication", userDoc._id, "Admin", {}, {},
                `Unified login — Admin device verified: ${userDoc.email}`,
                { performedBy: userDoc._id, performedByName: `${userDoc.firstname} ${userDoc.lastname}`.trim(), role: "Admin", outcome: "success" }
            )

            return res.status(200).json({
                success: true,
                type: "UnifiedLogin",
                primaryRole: "Admin",
                availableRoles: ["Admin", "HR", "Manager", "Employee"],
                tenantCode: loginTenantCode,
                AdminToken: token,
                AdminData: { firstname: userDoc.firstname, lastname: userDoc.lastname, email: userDoc.email, role: "Admin" }
            })
        }

        // HumanResources
        const hasChildren = await OrganizationHierarchy.exists({ parentOrganizationID: userDoc.organizationID._id })
        const token = GenerateJwtTokenAndSetCookiesHR(res, userDoc._id, userDoc.role, userDoc.organizationID._id, loginTenantCode)
        userDoc.lastlogin = new Date()
        userDoc.save().catch(() => {})

        logAction(req, "LOGIN", "Authentication", userDoc._id, "HumanResources", {}, {},
            `Unified login — HR device verified: ${userDoc.email}`,
            { organizationID: userDoc.organizationID?._id, performedBy: userDoc._id, performedByName: `${userDoc.firstname} ${userDoc.lastname}`.trim(), role: `HR-${userDoc.role}`, outcome: "success" }
        )

        return res.status(200).json({
            success: true,
            type: "UnifiedLogin",
            primaryRole: "HR",
            availableRoles: ["HR"],
            tenantCode: loginTenantCode,
            HRtoken: token,
            HRData: { ...userDoc.toObject(), hasChildren: !!hasChildren, type: "HRLogin" }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Could not verify device. Please try again.", error: error.message })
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
