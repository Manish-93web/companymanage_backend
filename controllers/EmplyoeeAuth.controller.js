import { Employee } from "../models/Employee.model.js"
import { Department } from "../models/Department.model.js"
import bcrypt from 'bcrypt'
import { GenerateVerificationToken } from "../utils/generateverificationtoken.js"
import { SendVerificationEmail, SendWelcomeEmail, SendForgotPasswordEmail, SendResetPasswordConfimation } from "../mailtrap/emails.js"
import { GenerateJwtTokenAndSetCookiesEmployee } from "../utils/generatejwttokenandsetcookies.js"
import crypto from "crypto"
import { Organization } from "../models/Organization.model.js"
import { logAction } from "../utils/logger.js"
import { generateEmployeeCode } from "../utils/empCodeGenerator.js"
import { resolveLeavePlanForEmployee } from "../utils/leavePlanResolver.js"
import { checkEmployeeDuplicates, buildEmployeeDoc, normalizeExtendedProfile } from "../utils/employeeFactory.js"
import { resolveAttendancePolicy, isAppPunchAllowed, resolveAttendanceGeoContext } from "../utils/attendancePolicy.js"
import { guardOrgScope } from "../utils/orgScopeGuard.js"


export const HandleEmplyoeeSignup = async (req, res) => {
    const {
        firstname, lastname, email, password, contactnumber,
        departmentID, designationID, joiningDate, gender, maritalStatus,
        bankAccountNumber, bankName, panNumber, aadharNumber, uanNumber, epfNumber, esiNumber
    } = req.body
    try {

        if (!firstname || !password || !contactnumber || !departmentID || !designationID) {
            throw new Error("All Fields are required")
        }

        const { organizationID: explicitOrgID } = req.body
        const targetOrgID = explicitOrgID || req.ORGID

        if (!targetOrgID) {
            return res.status(400).json({ success: false, message: "Organization ID is required" })
        }
        if (!(await guardOrgScope(req, res, targetOrgID))) return

        const organization = await Organization.findOne({ _id: targetOrgID })

        if (!organization) {
            return res.status(404).json({ success: false, message: "Organization or Company not found" })
        }

        // Active-uniqueness (email / contact / aadhar) — shared with admin create / bulk / import.
        const dupe = await checkEmployeeDuplicates({ email, contactnumber, aadharNumber }, { requireAadharLength: false });
        if (!dupe.ok) {
            return res.status(400).json({ success: false, message: dupe.message });
        }

        try {
            const hashedPassword = await bcrypt.hash(password.trim(), 10)
            const verificationcode = GenerateVerificationToken(6)

            let newEmployee = null
            let lastError = null

            for (let attempt = 0; attempt < 5 && !newEmployee; attempt++) {
                const empCode = await generateEmployeeCode(organization._id, { departmentId: departmentID, designationId: designationID })
                try {
                    // Shared field map (single source of truth) — same buildEmployeeDoc used by admin create / bulk / import.
                    const employeeData = buildEmployeeDoc(
                        {
                            firstname,
                            lastname,
                            email: (email && email.trim() !== "") ? email.trim().toLowerCase() : undefined,
                            contactnumber,
                            organizationID: organization._id,
                            joiningDate: (joiningDate && (typeof joiningDate === 'string' ? joiningDate.trim() !== "" : true)) ? new Date(joiningDate) : null,
                            gender, maritalStatus,
                            bankAccountNumber, bankName, panNumber, uanNumber, epfNumber, esiNumber,
                            aadharNumber,
                            ...normalizeExtendedProfile(req.body),
                        },
                        { department: departmentID, designation: designationID, jobGrade: null },
                        {
                            passwordHash: hashedPassword,
                            role: "Employee",
                            empCode,
                            reportingManagerIDs: req.body.reportingManagerIDs || (req.body.reportingManagerID ? [req.body.reportingManagerID] : []),
                            verificationtoken: verificationcode,
                            verificationtokenexpires: Date.now() + 5 * 60 * 1000,
                        }
                    )

                    if (req.body.weeklyOffs) {
                        employeeData.weeklyOffs = req.body.weeklyOffs
                    }

                    newEmployee = await Employee.create(employeeData)
                    // console.log(`Employee created successfully with empCode: ${empCode} on attempt ${attempt + 1}`)
                } catch (error) {
                    lastError = error
                    // Handle duplicate key error (11000) for empCode or compound index
                    // Check for various possible error key patterns
                    const isDuplicateError = error.code === 11000 && (
                        error.keyPattern?.empCode ||
                        error.keyPattern?.['organizationID_1_empCode_1'] ||
                        error.keyPattern?.organizationID ||
                        (error.keyPattern && Object.keys(error.keyPattern).some(key => key.includes('empCode'))) ||
                        (error.message && error.message.includes('duplicate key'))
                    )

                    if (isDuplicateError) {
                        // If it's a duplicate empCode error, retry with a new code
                        // console.log(`Duplicate empCode "${empCode}" detected on attempt ${attempt + 1}, retrying with new code...`)
                        // Add small delay to avoid race conditions
                        await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)))
                        continue
                    }

                    // Check for email duplicate error
                    if (error.code === 11000 && (error.keyPattern?.email || error.message?.includes('email'))) {
                        return res.status(400).json({ success: false, message: "Employee with this email already exists" })
                    }

                    // Log other errors for debugging
                    // console.error(`Employee creation error on attempt ${attempt + 1}:`, {
                    //     code: error.code,
                    //     keyPattern: error.keyPattern,
                    //     message: error.message,
                    //     empCode: empCode
                    // })

                    // If it's not a duplicate error and not the last attempt, continue
                    if (attempt < 4) {
                        await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)))
                        continue
                    }

                    // On last attempt, throw the error
                    throw error
                }
            }

            if (!newEmployee) {
                // console.error("Failed to create employee after all attempts. Last error:", lastError)
                return res.status(500).json({
                    success: false,
                    message: "Unable to generate unique employee code after multiple attempts",
                    error: lastError?.message || "Unknown error"
                })
            }

            organization.employees.push(newEmployee._id)
            await organization.save()

            // If departmentID is provided, add employee to department
            if (departmentID) {
                const department = await Department.findOne({ _id: departmentID, organizationID: targetOrgID })
                if (department) {
                    if (!department.employees.includes(newEmployee._id)) {
                        department.employees.push(newEmployee._id)
                        await department.save()
                    }
                }
            }

            // Resolve leave plan via assignment rules — silent no-op if org has no plans.
            try {
                const empForResolve = await Employee.findById(newEmployee._id)
                    .populate("designation", "name")
                    .populate("jobGrade", "name")
                    .populate("department", "name")
                const resolvedPlan = await resolveLeavePlanForEmployee(empForResolve, targetOrgID)
                if (resolvedPlan) {
                    newEmployee.leavePlanID = resolvedPlan._id
                    await newEmployee.save()
                }
            } catch (planErr) {
                console.error("[LeavePlan] resolution failed for new HR-side employee", newEmployee._id, planErr.message)
            }

            // GenerateJwtTokenAndSetCookiesEmployee(res, newEmployee._id, newEmployee.role, organization._id)
            // const VerificationEmailStatus = await SendVerificationEmail(email, verificationcode)
            // SendVerificationEmailStatus: VerificationEmailStatus

            return res.status(201).json({ success: true, message: "Employee Registered Successfully", newEmployee: newEmployee.email, employeeID: newEmployee._id, empCode: newEmployee.empCode, type: "EmployeeCreate" })

        } catch (error) {
            res.status(400).json({ success: false, message: "Oops! Something went wrong", error: error });
        }

    } catch (error) {
        // console.log(error)
        res.status(400).json({ success: false, message: error.message || "All Fields are required" })
    }
}

export const HandleEmplyoeeVerifyEmail = async (req, res) => {
    const { verificationcode } = req.body

    try {
        const ValidateEmployee = await Employee.findOne({ verificationtoken: verificationcode, verificationtokenexpires: { $gt: Date.now() }, organizationID: req.ORGID })

        if (!ValidateEmployee) {
            return res.status(404).json({ success: false, message: "Invalid or Expired Verifiation Code" })
        }

        ValidateEmployee.isverified = true;
        ValidateEmployee.verificationtoken = undefined;
        ValidateEmployee.verificationtokenexpires = undefined;
        await ValidateEmployee.save()

        const SendWelcomeEmailStatus = await SendWelcomeEmail(ValidateEmployee.email, ValidateEmployee.firstname, ValidateEmployee.lastname)

        return res.status(200).json({ success: true, message: "Employee Email verified successfully", validatedEmployee: ValidateEmployee, SendWelcomeEmailStatus: SendWelcomeEmailStatus })

    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error })
    }
}

export const HandleResetEmplyoeeVerifyEmail = async (req, res) => {
    const { email } = req.body

    try {
        const employee = await Employee.findOne({ email: email })

        if (!employee.email) {
            return res.status(404).json({ success: false, message: "Employee Email Does Not Exist, Please Enter Valid Email Address" })
        }

        if (employee.isverified) {
            return res.status(404).json({ success: false, message: "Employee Email Already verified" })
        }

        const verificationcode = GenerateVerificationToken(6)
        employee.verificationtoken = verificationcode
        employee.verificationtokenexpires = Date.now() + 5 * 60 * 1000
        await employee.save()

        const SendVerificationEmailStatus = await SendVerificationEmail(email, verificationcode)
        return res.status(200).json({ success: true, message: "Verification email sent successfully", SendVerificationEmailStatus: SendVerificationEmailStatus })

    } catch (error) {
        res.status(500).json({ success: false, message: "internal error", error: error })
    }
}


export const HandleEmplyoeeLogin = async (req, res) => {
    let { email, password, device } = req.body;
    
    // Check if it's a web request (no device info provided)
    const isWebRequest = !device || !device.deviceId;

    try {
        if (!email || !password) {
            return res.status(400).json({ success: false, message: "Email and password are required" })
        }

        // For non-web requests, device info is mandatory
        if (!isWebRequest && (!device.deviceModel || !device.deviceName || !device.osVersion)) {
            return res.status(400).json({ success: false, message: "Device information is required (deviceId, deviceModel, deviceName, osVersion)" })
        }

        const loginIdentifier = email.trim()
        const queryConditions = []

        if (loginIdentifier.includes('@')) {
            queryConditions.push({ email: loginIdentifier })
        }
        // Emp-code login temporarily disabled
        // else if ((/^\d+$/.test(loginIdentifier) && loginIdentifier.length < 8) || /^EMP/i.test(loginIdentifier)) {
        //     const formattedEmpCode = await formatEmployeeCode(loginIdentifier)
        //     queryConditions.push({ empCode: { $regex: new RegExp(`^${formattedEmpCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') } })
        // }
        else {
            queryConditions.push({ contactnumber: loginIdentifier })
        }

        // PERF: Only select the org fields needed for the login response
        const employee = await Employee.findOne({
            $or: queryConditions,
            status: "Active"
        }).populate("organizationID", "location attendanceConfig name")

        if (!employee) {
            // Non-blocking — fire audit log after sending the response
            res.status(404).json({ success: false, message: "Invalid Credentials, Please Enter Correct One" })
            logAction(req, "LOGIN_FAILED", "Authentication", null, "Employee", {}, {},
                `Employee login failed — identifier not found: ${loginIdentifier}`,
                { role: "System", outcome: "failure" }
            )
            return
        }

        const isMatch = await bcrypt.compare(password.trim(), employee.password)

        if (!isMatch) {
            // Non-blocking — fire audit log after sending the response
            res.status(404).json({ success: false, message: "Invalid Credentials, Please Enter Correct One" })
            logAction(req, "LOGIN_FAILED", "Authentication", employee._id, "Employee", {}, {},
                `Employee login failed — wrong password: ${employee.email || employee.empCode}`,
                { organizationID: employee.organizationID?._id || employee.organizationID, performedBy: employee._id, performedByName: `${employee.firstname} ${employee.lastname || ""}`.trim(), role: employee.role || "Employee", outcome: "failure" }
            )
            return
        }

        // Device check — only after password is verified, mobile + Employee/Manager role.
        // employee.role can be the display-only "HR"/"Admin" job title even for a record
        // that only ever authenticates as Employee via this endpoint — gate on !isWebRequest
        // alone so an HR/Admin display role can never skip device verification on mobile.
        if (!isWebRequest) {
            const { deviceId, deviceModel, deviceName, osVersion } = device;
            if (employee.device && employee.device.deviceId) {
                if (employee.device.deviceId !== deviceId) {
                    const { GenerateRequest, DEVICE_REQUEST_TITLES } = await import("../models/GenerateRequest.model.js");
                    const pendingRequest = await GenerateRequest.findOne({
                        requesttitle: { $in: DEVICE_REQUEST_TITLES },
                        employee: employee._id,
                        status: "Pending"
                    });
                    return res.status(403).json({
                        success: false,
                        isDifferentDevice: true,
                        isDeviceChangePending: !!pendingRequest,
                        message: pendingRequest
                            ? "Device change request already pending. Please wait for approval."
                            : "A different device was detected. Please request access for this new device."
                    });
                }
            } else {
                // No device registered — auto-create approval request (existing flow).
                // Checked against BOTH device-request titles so a retry can never stack a
                // second pending row alongside one already created via the self-service
                // "Device Change Request" flow.
                const { GenerateRequest, DEVICE_REQUEST_TITLES } = await import("../models/GenerateRequest.model.js");
                const existingRequest = await GenerateRequest.findOne({
                    requesttitle: { $in: DEVICE_REQUEST_TITLES },
                    employee: employee._id,
                    status: "Pending"
                });
                if (!existingRequest) {
                    await GenerateRequest.create({
                        requesttitle: "Device Approval",
                        requestconent: `DeviceId: ${deviceId}, Model: ${deviceModel}, Name: ${deviceName}, OS: ${osVersion}`,
                        employee: employee._id,
                        department: employee.department,
                        organizationID: employee.organizationID?._id || employee.organizationID,
                        category: "Device"
                    });
                }
                return res.status(403).json({
                    success: false,
                    message: "Device not registered. Approval request sent to Admin/Manager/HR. Please wait for approval."
                });
            }
        }

        // employee.role can carry the display-only job title "HR"/"Admin" — on mobile that
        // must never surface as an auth role (no HR/Admin surface exists on the app, and it
        // must not grant elevated token scope there either), so it's normalized to Employee.
        const empAuthRole = (employee.role === "HR" || employee.role === "Admin")
            ? "Employee"
            : employee.role
        const reportedRole = isWebRequest ? employee.role : empAuthRole

        const accessToken = GenerateJwtTokenAndSetCookiesEmployee(res, employee._id, reportedRole, employee.organizationID?._id || employee.organizationID, null, employee.tokenVersion)

        // Resolved server-side so the client never guesses. Kept in parity with the
        // unified login payload (controllers/UnifiedAuth.controller.js) — the two axes
        // are independent: attendanceMode = WHERE work happens, punchMode = HOW the
        // punch is captured. See utils/attendancePolicy.js.
        const { attendanceMode, punchMode } = await resolveAttendancePolicy(employee)

        // The office the app measures "at office / away from office" against. NOT
        // employee.organizationID — a deputed employee works at the host's premises, so the
        // geofence has to be centred there (utils/attendancePolicy.js), matching what
        // HandleCheckIn already enforces server-side via `attendanceOrgID`.
        const geo = await resolveAttendanceGeoContext(employee)

        // PERF: Send the response immediately — then fire DB writes + logging non-blocking.
        // The client gets their token without waiting for lastlogin write or audit log.
        res.status(200).json({
            success: true,
            message: "Employee Login Successfull",
            token: accessToken,
            employeeID: employee._id,
            organizationID: employee.organizationID?._id || employee.organizationID,
            location: geo.location,
            attendanceConfig: geo.attendanceConfig,
            // Where `location`/the geofence radius came from. Equals organizationID unless the
            // employee is deputed with the attendance axis on the host.
            attendanceOrganizationID: geo.organizationID,
            attendanceOrganizationName: geo.organizationName,
            isDeputed: geo.isDeputed,
            attendanceMode,
            punchMode,
            canPunchFromApp: isAppPunchAllowed(punchMode),
            user: {
                firstname: employee.firstname,
                lastname: employee.lastname,
                empCode: employee.empCode,
                email: employee.email,
                contactNumber: employee.contactnumber,
                status: employee.status,
                role: reportedRole,
                device: employee.device
            }
        });

        // Non-blocking post-login side-effects (don't hold up the response)
        employee.lastlogin = new Date();
        // Update device info if not already set (for first login after approval)
        if (!isWebRequest && (!employee.device || !employee.device.deviceId)) {
            const { deviceId, deviceModel, deviceName, osVersion } = device;
            employee.device = { deviceId, model: deviceModel, name: deviceName, osVersion };
        }
        employee.save().catch(() => {}); // Fire and forget

        logAction(req, "LOGIN", "Authentication", employee._id, "Employee", {}, {},
            `Employee login successful: ${employee.email || employee.empCode}`,
            { organizationID: employee.organizationID?._id || employee.organizationID, performedBy: employee._id, performedByName: `${employee.firstname} ${employee.lastname || ""}`.trim(), role: employee.role || "Employee", outcome: "success" }
        );

    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error })
    }

}

export const HandleEmployeeCheck = async (req, res) => {
    try {
        const employee = await Employee.findOne({ _id: req.EMid, organizationID: req.ORGID })
        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found" })
        }
        return res.status(200).json({ success: true, message: "Employee Already Logged In" })
    } catch (error) {
        return res.status(500).json({ success: false, error: error, message: "internal error" })
    }
}

export const HandleEmplyoeeLogout = async (req, res) => {
    try {
        logAction(req, "LOGOUT", "Authentication", req.EMid || null, "Employee", {}, {},
            `Employee logged out`,
            { organizationID: req.ORGID, performedBy: req.EMid || undefined, role: req.EMrole || "Employee", outcome: "success" }
        )
        res.clearCookie("EMtoken")
        return res.status(200).json({ success: true, message: "Logged out successfully" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server Error" })
    }
}

export const HandleEmplyoeeForgotPassword = async (req, res) => {
    const { email } = req.body
    try {
        const employee = await Employee.findOne({ email: email })

        if (!employee) {
            return res.status(401).json({ success: false, message: "Employee Email Does Not Exist, Please Enter Correct One" })
        }

        const resetToken = crypto.randomBytes(25).toString('hex')
        const resetTokenExpires = Date.now() + 1000 * 60 * 60 // 1 hour

        employee.resetpasswordtoken = resetToken;
        employee.resetpasswordexpires = resetTokenExpires;

        const resetOTP = GenerateVerificationToken(6)
        employee.resetPasswordOTP = resetOTP
        employee.resetPasswordOTPExpires = Date.now() + 1000 * 60 * 60 // 1 hour

        await employee.save()

        const clientURL = process.env.NODE_ENV === "production" 
            ? process.env.CLIENT_LIVE_URL 
            : (process.env.CLIENT_LOCAL_URL || process.env.CLIENT_LIVE_URL)
        const URL = `${clientURL}/#/employee/auth/resetpassword/${resetToken}`
        const SendForgotPasswordEmailStatus = await SendForgotPasswordEmail(email, URL, resetOTP)
        
        if (!SendForgotPasswordEmailStatus) {
            return res.status(500).json({ success: false, message: "Failed to send reset email. Please check server logs." })
        }

        logAction(req, "FORGOT_PASSWORD", "Authentication", employee._id, "Employee", {}, {},
            `Employee password reset requested: ${employee.email}`,
            { organizationID: employee.organizationID, performedBy: employee._id, performedByName: `${employee.firstname} ${employee.lastname || ""}`.trim(), role: employee.role || "Employee", outcome: "success" }
        )

        return res.status(200).json({ success: true, message: "Reset Password Email Sent Successfully", SendForgotPasswordEmailStatus: true })

    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error })
    }
}

export const HandleEmplyoeeSetPassword = async (req, res) => {
    const { token } = req.params
    const { password } = req.body
    try {
        if (req.cookies.token) {
            res.clearCookie("EMtoken")
        }
        const employee = await Employee.findOne({ resetpasswordtoken: token, resetpasswordexpires: { $gt: Date.now() } })

        if (!employee) {
            return res.status(404).json({ success: false, message: "Invalid or Expired Reset Password Token", resetpassword: false })
        }
        const hashedPassword = await bcrypt.hash(password.trim(), 10)
        employee.password = hashedPassword
        employee.resetpasswordtoken = undefined
        employee.resetpasswordexpires = undefined
        await employee.save()

        const SendResetPasswordConfimationStatus = await SendResetPasswordConfimation(employee.email)
        return res.status(200).json({ success: true, message: "Password Reset Successful", SendResetPasswordConfimationStatus: SendResetPasswordConfimationStatus, resetpassword: true })
    } catch (error) {
        res.status(500).json({ success: false, message: "Internal Server Error", error: error })
    }
}

export const HandleEmployeeCheckVerifyEmail = async (req, res) => {
    try {
        const employee = await Employee.findOne({ _id: req.EMid, organizationID: req.ORGID })

        if (!employee) {
            return res.status(404).json({ success: false, message: "Employee not found", type: "Employeecodeavailable" })
        }

        if (employee.isverified) {
            return res.status(200).json({ success: false, message: "Employee Already Verified", type: "Employeecodeavailable" })
        }

        if ((employee.verificationtoken) && (employee.verificationtokenexpires > Date.now())) {
            return res.status(200).json({ success: true, message: "Verification Code is Still Valid", type: "Employeecodeavailable" })
        }

        return res.status(200).json({ success: false, message: "Invalid or Expired Verification Code", type: "Employeecodeavailable" })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error })
    }
}

export const HandleVerifyPasswordResetOTP = async (req, res) => {
    const { email, otp } = req.body
    try {
        const employee = await Employee.findOne({ 
            email: email, 
            resetPasswordOTP: otp, 
            resetPasswordOTPExpires: { $gt: Date.now() } 
        })

        if (!employee) {
            return res.status(400).json({ success: false, message: "Invalid or Expired Verification Code" })
        }

        return res.status(200).json({ success: true, message: "Verification Code Verified Successfully", token: employee.resetpasswordtoken })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}