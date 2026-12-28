import bcrypt from 'bcrypt'
import { GenerateVerificationToken } from './generateverificationtoken.js'
import { SendDeviceVerificationOtpEmail } from '../mailtrap/emails.js'

// Matches the 10-minute TTL used elsewhere for OTP-style codes (see SendCareerOtpEmail).
const OTP_TTL_MS = 10 * 60 * 1000
const MAX_OTP_ATTEMPTS = 5

/**
 * Employee/Manager mode: an unregistered/mismatched device is approved by another human
 * (HR/Admin/Manager) via the existing GenerateRequest queue. This is the exact logic
 * UnifiedAuth.controller.js's Employee branch used to run inline — extracted here so it
 * isn't hand-duplicated for the Admin/HR "selfVerifyOtp" mode below.
 * @returns {Promise<{status:number, body:object}|null>} null when the device matches
 * (caller proceeds to mint a token), otherwise the {status, body} to respond with.
 */
export const checkDeviceApproval = async ({ employee, device }) => {
    const { deviceId, deviceModel, deviceName, osVersion } = device
    const { GenerateRequest, DEVICE_REQUEST_TITLES } = await import('../models/GenerateRequest.model.js')

    if (employee.device && employee.device.deviceId) {
        if (employee.device.deviceId !== deviceId) {
            // Both titles, matching the inline Employee branch in UnifiedAuth — a pending
            // "Device Approval" must count as pending too, not just "Device Change Request".
            const pendingRequest = await GenerateRequest.findOne({
                requesttitle: { $in: DEVICE_REQUEST_TITLES },
                employee: employee._id,
                status: "Pending"
            })
            return {
                status: 403,
                body: {
                    success: false,
                    type: "UnifiedLogin",
                    isDifferentDevice: true,
                    isDeviceChangePending: !!pendingRequest,
                    message: pendingRequest
                        ? "Device change request already pending. Please wait for approval."
                        : "A different device was detected. Please request access for this new device."
                }
            }
        }
        return null // matches — proceed
    }

    // No device registered — auto-create approval request (existing flow). Checked against
    // BOTH device-request titles so a retry never stacks a second pending row.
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
    return {
        status: 403,
        body: {
            success: false,
            type: "UnifiedLogin",
            message: "Device not registered. Approval request sent to Admin/Manager/HR. Please wait for approval."
        }
    }
}

/**
 * The Employee profile that belongs to an HR account, used so an HR's mobile device goes
 * through the same Device Request approval queue as everyone else's.
 *
 * Resolution order:
 *   1. HR.linkedEmployeeID (explicit link), if that employee is Active;
 *   2. an Active Employee in the HR's own organization with the same email or the same
 *      contact number — HR staff are routinely onboarded with both records but never linked.
 * @returns {Promise<object|null>} the Employee document, or null if the HR has no profile.
 */
export const findHREmployeeProfile = async (hr) => {
    if (!hr) return null
    const { Employee } = await import('../models/Employee.model.js')

    if (hr.linkedEmployeeID) {
        const linked = await Employee.findOne({ _id: hr.linkedEmployeeID, status: "Active" })
        if (linked) return linked
    }

    const orgId = hr.organizationID?._id || hr.organizationID
    const or = []
    if (hr.email) {
        const escaped = String(hr.email).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        or.push({ email: new RegExp(`^${escaped}$`, "i") })
    }
    if (hr.contactnumber) or.push({ contactnumber: String(hr.contactnumber).trim() })
    if (!orgId || or.length === 0) return null

    return Employee.findOne({ organizationID: orgId, status: "Active", $or: or })
}

/**
 * True when `employeeId` is the HR account `hrId`'s own Employee profile (see
 * findHREmployeeProfile, plus Employee.linkedHRID). Used to stop an HR approving the
 * Device Request for their own phone — that would make the approval queue self-service.
 */
export const isOwnEmployeeProfile = async ({ hrId, employeeId }) => {
    if (!hrId || !employeeId) return false
    const { HumanResources } = await import('../models/HR.model.js')
    const { Employee } = await import('../models/Employee.model.js')

    const employee = await Employee.findById(employeeId).select("linkedHRID").lean()
    if (employee?.linkedHRID && String(employee.linkedHRID) === String(hrId)) return true

    const hr = await HumanResources.findById(hrId).select("email contactnumber organizationID linkedEmployeeID")
    const profile = await findHREmployeeProfile(hr)
    return !!profile && String(profile._id) === String(employeeId)
}

/**
 * Admin/HR mode: self-service OTP verification instead of a human-approval queue (Admin
 * has no superior to approve it; gating a routine HR phone swap behind Admin approval is
 * an unneeded operational burden the Employee flow doesn't have to justify). Called AFTER
 * the password has already been verified by the caller.
 * @returns {Promise<{status:number, body:object}|null>} null when this exact device is
 * already verified (caller proceeds to mint a token), otherwise issues/reuses an OTP
 * challenge and returns the {status, body} to respond with.
 */
export const checkOrIssueDeviceOtp = async ({ userType, userDoc, device, email }) => {
    const { deviceId, deviceModel, deviceName, osVersion } = device

    if (userDoc.device && userDoc.device.deviceId === deviceId) {
        return null // already verified on this device — proceed
    }

    const { DeviceVerification } = await import('../models/DeviceVerification.model.js')
    const otp = GenerateVerificationToken(6)
    const otpHash = await bcrypt.hash(otp, 10)
    const expiresAt = new Date(Date.now() + OTP_TTL_MS)

    // Replace any prior unverified challenge for this exact (user, device) rather than
    // piling up rows on every retry.
    await DeviceVerification.findOneAndUpdate(
        { userType, userId: userDoc._id, deviceId },
        { deviceModel, deviceName, osVersion, otpHash, expiresAt, attempts: 0 },
        { upsert: true }
    )

    await SendDeviceVerificationOtpEmail(email, otp)

    return {
        status: 403,
        body: {
            success: false,
            type: "UnifiedLogin",
            requiresDeviceVerification: true,
            method: "otp",
            message: "A verification code has been sent to your email. Verify this device to continue."
        }
    }
}

/**
 * Validates an OTP submitted to POST /api/auth/verify-device-otp and, on success,
 * persists the device onto the Admin/HR doc (caller still has to mint the token).
 * @returns {Promise<{ok:true}|{ok:false, status:number, body:object}>}
 */
export const verifyDeviceOtp = async ({ userType, userDoc, otp, device }) => {
    const { DeviceVerification } = await import('../models/DeviceVerification.model.js')
    const challenge = await DeviceVerification.findOne({ userType, userId: userDoc._id, deviceId: device.deviceId })

    if (!challenge) {
        return { ok: false, status: 400, body: { success: false, message: "No pending verification for this device. Please log in again." } }
    }
    if (challenge.expiresAt < new Date()) {
        await challenge.deleteOne()
        return { ok: false, status: 400, body: { success: false, message: "Verification code expired. Please log in again to get a new one." } }
    }
    if (challenge.attempts >= MAX_OTP_ATTEMPTS) {
        await challenge.deleteOne()
        return { ok: false, status: 400, body: { success: false, message: "Too many incorrect attempts. Please log in again to get a new code." } }
    }

    const isMatch = await bcrypt.compare(String(otp || ''), challenge.otpHash)
    if (!isMatch) {
        challenge.attempts += 1
        await challenge.save()
        return { ok: false, status: 400, body: { success: false, message: "Incorrect verification code." } }
    }

    userDoc.device = {
        deviceId: challenge.deviceId,
        model: challenge.deviceModel,
        name: challenge.deviceName,
        osVersion: challenge.osVersion,
        verifiedAt: new Date(),
    }
    await userDoc.save()
    await challenge.deleteOne()
    return { ok: true }
}
