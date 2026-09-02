import { HumanResources } from "../models/HR.model.js"
import bcrypt from 'bcrypt'
import crypto from 'crypto'
import { GenerateJwtTokenAndSetCookiesHR } from "../utils/generatejwttokenandsetcookies.js"
import { SendVerificationEmail, SendWelcomeEmail, SendForgotPasswordEmail, SendResetPasswordConfimation } from "../mailtrap/emails.js"
import { GenerateVerificationToken } from "../utils/generateverificationtoken.js"
import { Organization } from "../models/Organization.model.js"
import { OrganizationHierarchy } from "../models/OrganizationHierarchy.model.js"
import { logAction } from "../utils/logger.js"

export const HandleHRSignup = async (req, res) => {
    try {
        const { firstname, lastname, email, password, contactnumber, name, description, OrganizationURL, OrganizationMail } = req.body

        if (!name || !description || !OrganizationURL || !OrganizationMail) {
            throw new Error("All Fields are required")
        }

        if (!firstname || !lastname || !email || !password || !contactnumber) {
            throw new Error("All Fields are required")
        }

        const organization = await Organization.findOne({ name: name, OrganizationURL: OrganizationURL, OrganizationMail: OrganizationMail })

        const HR = await HumanResources.findOne({ email: email })

        if (HR) {
            return res.status(400).json({ success: false, message: "HR already exists, please go to the login page or create new HR", type: "signup" })
        }

        if (!organization && !HR) {

            const newOrganization = await Organization.create({
                name,
                description,
                OrganizationURL,
                OrganizationMail,
                createdByType: "HumanResources"
                // createdById will be set after HR is created
            })

            const hashedpassword = await bcrypt.hash(password, 10)
            const verificationcode = GenerateVerificationToken(6)

            const newHR = await HumanResources.create({
                firstname,
                lastname,
                email,
                password: hashedpassword,
                contactnumber,
                role: "HR",
                organizationID: newOrganization._id,
                verificationtoken: verificationcode,
                verificationtokenexpires: Date.now() + 5 * 60 * 1000,
                createdByType: "HR"
                // Self-created during signup, so no createdById
            })

            // Update organization's createdById with HR ID
            newOrganization.createdById = newHR._id
            newOrganization.HRs.push(newHR._id)
            await newOrganization.save()

            logAction(req, "CREATE", "HumanResources", newHR._id, "HumanResources", null, newHR.toObject(), `New HR Registered with New Organization: ${newHR.firstname} ${newHR.lastname}`);
            logAction(req, "CREATE", "Organization", newOrganization._id, "Organization", null, newOrganization.toObject(), `New Organization Created during HR Signup: ${newOrganization.name}`);

            const accessToken = GenerateJwtTokenAndSetCookiesHR(res, newHR._id, newHR.role, newOrganization._id)
            const VerificationEmailStatus = await SendVerificationEmail(email, verificationcode)
            // Return token in response for localStorage storage
            return res.status(201).json({ success: true, message: "Organization Created Successfully & HR Registered Successfully", VerificationEmailStatus: VerificationEmailStatus, type: "signup", HRid: newHR._id, token: accessToken })
        }

        if (organization && !HR) {

            const hashedpassword = await bcrypt.hash(password, 10)
            const verificationcode = GenerateVerificationToken(6)

            const newHR = await HumanResources.create({
                firstname,
                lastname,
                email,
                password: hashedpassword,
                contactnumber,
                role: "HR",
                organizationID: organization._id,
                verificationtoken: verificationcode,
                verificationtokenexpires: Date.now() + 5 * 60 * 1000,
                createdByType: "HR"
                // Self-created during signup, so no createdById
            })

            organization.HRs.push(newHR._id)
            await organization.save()

            logAction(req, "CREATE", "HumanResources", newHR._id, "HumanResources", null, newHR.toObject(), `New HR Registered to Existing Organization: ${newHR.firstname} ${newHR.lastname}`);

            const accessToken = GenerateJwtTokenAndSetCookiesHR(res, newHR._id, newHR.role, organization._id)
            const VerificationEmailStatus = await SendVerificationEmail(email, verificationcode)
            // Return token in response for localStorage storage
            return res.status(201).json({ success: true, message: "HR Registered Successfully", type: "signup", VerificationEmailStatus: VerificationEmailStatus, HRid: newHR._id, token: accessToken })
        }

    } catch (error) {
        return res.status(500).json({ success: false, message: error.message, type: "signup" })
    }
}

export const HandleHRVerifyEmail = async (req, res) => {
    const { verificationcode } = req.body
    try {
        const HR = await HumanResources.findOne({ verificationtoken: verificationcode, organizationID: req.ORGID, verificationtokenexpires: { $gt: Date.now() } })

        if (!HR) {
            return res.status(401).json({ success: false, message: "Invalid or Expired Verifiation Code", type: "HRverifyemail" })
        }

        HR.isverified = true;
        HR.verificationtoken = undefined;
        HR.verificationtokenexpires = undefined;
        await HR.save()

        const SendWelcomeEmailStatus = await SendWelcomeEmail(HR.email, HR.firstname, HR.lastname, HR.role)
        return res.status(200).json({ success: true, message: "Email Verified successfully", SendWelcomeEmailStatus: SendWelcomeEmailStatus, type: "HRverifyemail" })
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message, type: "HRverifyemail" })
    }
}


export const HandleHRLogin = async (req, res) => {
    const { identifier, email, password } = req.body
    // Support both old `email` field and new `identifier` field (email or contact number)
    const loginIdentifier = identifier || email
    try {
        // status: {$ne:"Inactive"} — see the matching comment in UnifiedAuth.controller.js;
        // a strict {status:"Active"} would exclude every HR record that predates this field.
        const HR = await HumanResources.findOne({
            $or: [
                { email: loginIdentifier },
                { contactnumber: loginIdentifier }
            ],
            status: { $ne: "Inactive" }
        }).populate({
            path: "organizationID",
            populate: { path: "orgType" }
        })

        if (!HR) {
            logAction(req, "LOGIN_FAILED", "Authentication", null, "HumanResources", {}, {},
                `HR login failed — identifier not found: ${loginIdentifier}`,
                { role: "System", outcome: "failure" }
            )
            return res.status(400).json({ success: false, message: "Invalid Credentials, Please Add Correct One", type: "HRLogin" })
        }

        const isMatch = await bcrypt.compare(password, HR.password)

        if (!isMatch) {
            logAction(req, "LOGIN_FAILED", "Authentication", HR._id, "HumanResources", {}, {},
                `HR login failed — wrong password: ${HR.email}`,
                { organizationID: HR.organizationID?._id, performedBy: HR._id, performedByName: `${HR.firstname} ${HR.lastname}`.trim(), role: `HR-${HR.role}`, outcome: "failure" }
            )
            return res.status(400).json({ success: false, message: "Invalid Credentials, Please Add Correct One", type: "HRLogin" })
        }

        const accessToken = GenerateJwtTokenAndSetCookiesHR(res, HR._id, HR.role, HR.organizationID._id)
        HR.lastlogin = new Date()
        await HR.save()

        logAction(req, "LOGIN", "Authentication", HR._id, "HumanResources", {}, {},
            `HR login successful: ${HR.email}`,
            { organizationID: HR.organizationID?._id, performedBy: HR._id, performedByName: `${HR.firstname} ${HR.lastname}`.trim(), role: `HR-${HR.role}`, outcome: "success" }
        )

        const hasChildren = await OrganizationHierarchy.exists({ parentOrganizationID: HR.organizationID._id });
        return res.status(200).json({ success: true, message: "HR Login Successfull", type: "HRLogin", token: accessToken, HR: { ...HR.toObject(), hasChildren: !!hasChildren } })
    }
    catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error, type: "HRLogin" })
    }
}

export const HandleHRLogout = async (req, res) => {
    try {
        logAction(req, "LOGOUT", "Authentication", req.HRid || null, "HumanResources", {}, {},
            `HR logged out`,
            { organizationID: req.ORGID, performedBy: req.HRid || undefined, role: req.Role || "HR", outcome: "success" }
        )
        res.clearCookie("HRtoken")
        return res.status(200).json({ success: true, message: "HR Logged Out Successfully" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server Error", error: error })
    }
}

export const HandleHRCheck = async (req, res) => {
    try {
        const HR = await HumanResources.findOne({ _id: req.HRid, organizationID: req.ORGID }).populate({
            path: "organizationID",
            populate: { path: "orgType" }
        })
        if (!HR) {
            return res.status(404).json({ success: false, message: "HR not found", type: "checkHR" })
        }
        const hasChildren = await OrganizationHierarchy.exists({ parentOrganizationID: req.ORGID });
        return res.status(200).json({ success: true, message: "HR Already Logged In", type: "checkHR", HR: { ...HR.toObject(), hasChildren: !!hasChildren } })
    } catch (error) {
        return res.status(500).json({ success: false, error: error, message: "internal error", type: "checkHR" })
    }
}

export const HandleHRForgotPassword = async (req, res) => {
    const { email } = req.body
    try {
        const HR = await HumanResources.findOne({ email: email })

        if (!HR) {
            return res.status(404).json({ success: false, message: "HR Email Does Not Exist Please Enter Correct One", type: "HRforgotpassword" })
        }

        const resetToken = crypto.randomBytes(25).toString('hex')
        const resetTokenExpires = Date.now() + 1000 * 60 * 60 // 1 hour 

        HR.resetpasswordtoken = resetToken;
        HR.resetpasswordexpires = resetTokenExpires;
        await HR.save()

        const clientURL = process.env.NODE_ENV === "production" 
            ? process.env.CLIENT_LIVE_URL 
            : (process.env.CLIENT_LOCAL_URL || process.env.CLIENT_LIVE_URL)
        const URL = `${clientURL}/#/hr/auth/resetpassword/${resetToken}`
        const SendResetPasswordEmailStatus = await SendForgotPasswordEmail(email, URL)
        
        if (!SendResetPasswordEmailStatus) {
            return res.status(500).json({ success: false, message: "Failed to send reset email. Please check server logs." })
        }

        logAction(req, "FORGOT_PASSWORD", "Authentication", HR._id, "HumanResources", {}, {},
            `HR password reset requested: ${HR.email}`,
            { organizationID: HR.organizationID, performedBy: HR._id, performedByName: `${HR.firstname} ${HR.lastname}`.trim(), role: `HR-${HR.role}`, outcome: "success" }
        )

        return res.status(200).json({ success: true, message: "Reset Password Email Sent Successfully", SendResetPasswordEmailStatus: true, type: "HRforgotpassword" })
    }
    catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error, type: "HRforgotpassword" })
    }
}

export const HandleHRResetPassword = async (req, res) => {
    const { token } = req.params
    const { password } = req.body

    try {
        if (req.cookies.HRtoken) {
            res.clearCookie("HRtoken")
        }

        const HR = await HumanResources.findOne({ resetpasswordtoken: token, resetpasswordexpires: { $gt: Date.now() } })

        if (!HR) {
            return res.status(401).json({ success: false, message: "Invalid or Expired Reset Password Token", resetpassword: false })
        }

        const hashedPassword = await bcrypt.hash(password, 10)
        HR.password = hashedPassword
        HR.resetpasswordtoken = undefined;
        HR.resetpasswordexpires = undefined;
        await HR.save()

        logAction(req, "RESET_PASSWORD", "Authentication", HR._id, "HumanResources", {}, {},
            `HR password reset completed: ${HR.email}`,
            { organizationID: HR.organizationID, performedBy: HR._id, performedByName: `${HR.firstname} ${HR.lastname}`.trim(), role: `HR-${HR.role}`, outcome: "success" }
        )

        const SendPasswordResetEmailStatus = await SendResetPasswordConfimation(HR.email)
        return res.status(200).json({ success: true, message: "Password Reset Successfully", SendPasswordResetEmailStatus: SendPasswordResetEmailStatus, resetpassword: true })

    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error, resetpassword: false })
    }
}

export const HandleHRResetverifyEmail = async (req, res) => {
    const { email } = req.body
    try {
        const HR = await HumanResources.findOne({ email: email, _id: req.HRid, organizationID: req.ORGID })

        if (!HR) {
            return res.status(404).json({ success: false, message: "HR Email Does Not Exist, Please Enter Correct Email", type: "HRResendVerifyEmail" })
        }

        if (HR.isverified) {
            return res.status(400).json({ success: false, message: "HR Email is already Verified", type: "HRResendVerifyEmail" })
        }

        const verificationcode = GenerateVerificationToken(6)
        HR.verificationtoken = verificationcode
        HR.verificationtokenexpires = Date.now() + 5 * 60 * 1000

        await HR.save()

        const SendVerificationEmailStatus = await SendVerificationEmail(email, verificationcode)
        return res.status(200).json({ success: true, message: "Verification Email Sent Successfully", SendVerificationEmailStatus: SendVerificationEmailStatus, type: "HRResendVerifyEmail" })

    }
    catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error })
    }
}

export const HandleHRcheckVerifyEmail = async (req, res) => {
    try {
        const HR = await HumanResources.findOne({ _id: req.HRid, organizationID: req.ORGID })

        if (HR.isverified) {
            return res.status(200).json({ sucess: true, message: "HR Already Verified", type: "HRcodeavailable", alreadyverified: true })
        }

        if ((HR.verificationtoken) && (HR.verificationtokenexpires > Date.now())) {
            return res.status(200).json({ success: true, message: "Verification Code is Still Valid", type: "HRcodeavailable" })
        }

        return res.status(404).json({ success: false, message: "Invalid or Expired Verification Code", type: "HRcodeavailable" })
    }
    catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error, type: "HRcodeavailable" })
    }
} 