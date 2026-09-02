import { Admin } from "../models/Admin.model.js"
import bcrypt from 'bcrypt'
import { GenerateJwtTokenAndSetCookiesAdmin } from "../utils/generatejwttokenandsetcookies.js"
import { logAction } from "../utils/logger.js"

export const HandleAdminLogin = async (req, res) => {
    const { email, password } = req.body
    try {
        if (!email || !password) {
            return res.status(400).json({ success: false, message: "Email and password are required", type: "AdminLogin" })
        }

        const admin = await Admin.findOne({ email: email })

        if (!admin) {
            logAction(req, "LOGIN_FAILED", "Authentication", null, "Admin", {}, {},
                `Admin login failed — email not found: ${email}`,
                { role: "System", outcome: "failure" }
            )
            return res.status(400).json({ success: false, message: "Invalid Credentials, Please Add Correct One", type: "AdminLogin" })
        }

        const isMatch = await bcrypt.compare(password, admin.password)

        if (!isMatch) {
            logAction(req, "LOGIN_FAILED", "Authentication", admin._id, "Admin", {}, {},
                `Admin login failed — wrong password: ${admin.email}`,
                { performedBy: admin._id, performedByName: `${admin.firstname} ${admin.lastname}`.trim(), role: "Admin", outcome: "failure" }
            )
            return res.status(400).json({ success: false, message: "Invalid Credentials, Please Add Correct One", type: "AdminLogin" })
        }

        const accessToken = GenerateJwtTokenAndSetCookiesAdmin(res, admin._id, admin.role)
        admin.lastlogin = new Date()
        await admin.save()

        logAction(req, "LOGIN", "Authentication", admin._id, "Admin", {}, {},
            `Admin login successful: ${admin.email}`,
            { performedBy: admin._id, performedByName: `${admin.firstname} ${admin.lastname}`.trim(), role: "Admin", outcome: "success" }
        )

        return res.status(200).json({ success: true, message: "Admin Login Successful", type: "AdminLogin", token: accessToken, AdminId: admin._id })
    }
    catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error, type: "AdminLogin" })
    }
}

export const HandleAdminLogout = async (req, res) => {
    try {
        logAction(req, "LOGOUT", "Authentication", req.AdminId || null, "Admin", {}, {},
            `Admin logged out`,
            { performedBy: req.AdminId || undefined, role: "Admin", outcome: "success" }
        )
        res.clearCookie("AdminToken")
        return res.status(200).json({ success: true, message: "Admin Logged Out Successfully" })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal server Error", error: error })
    }
}

export const HandleAdminCheck = async (req, res) => {
    try {
        const admin = await Admin.findOne({ _id: req.AdminId })
        if (!admin) {
            return res.status(404).json({ success: false, message: "Admin not found", type: "checkAdmin" })
        }
        return res.status(200).json({ success: true, message: "Admin Already Logged In", type: "checkAdmin", data: { firstname: admin.firstname, lastname: admin.lastname, email: admin.email } })
    } catch (error) {
        return res.status(500).json({ success: false, error: error, message: "internal error", type: "checkAdmin" })
    }
}

