import axios from 'axios';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { VERIFICATION_EMAIL_TEMPLATE, PASSWORD_RESET_REQUEST_TEMPLATE, PASSWORD_RESET_SUCCESS_TEMPLATE, WELCOME_EMAIL_TEMPLATE } from "./emailtemplates.js"
import { sender } from "../config/brevo.config.js"

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const logFile = path.join(__dirname, 'email_debug.log');

const logToFile = (message) => {
    try {
        const timestamp = new Date().toISOString();
        const logMessage = `[${timestamp}] ${message}\n`;
        fs.appendFileSync(logFile, logMessage);
    } catch (err) {
        console.error("Failed to write to log file:", err.message);
    }
};

/**
 * Brevo Email Service
 * Handles all email communications using Brevo API (formerly Sendinblue)
 * Free tier: 300 emails/day
 */

/**
 * Sends an email using Brevo REST API
 * @param {Object} options - Email options
 * @param {string} options.to - Recipient email
 * @param {string} options.subject - Email subject
 * @param {string} options.htmlContent - HTML body
 * @returns {Promise<Object>} - Result from Brevo API
 */
const sendBrevoEmail = async ({ to, subject, htmlContent, orgID = null }) => {
    if (!to || !subject || !htmlContent) {
        logToFile("Error: Email requires 'to', 'subject', and 'htmlContent'");
        throw new Error("Email requires 'to', 'subject', and 'htmlContent'");
    }

    // Per-org plan quota gate — block (and don't count) when the org's plan
    // disables Email or its monthly email quota is exhausted. Only enforced when
    // the caller threads an orgID (transactional auth emails may have none).
    if (orgID) {
        try {
            const { consumeQuota } = await import("../utils/quota.js");
            const q = await consumeQuota(orgID, "email", 1);
            if (!q.ok) {
                logToFile(`Email blocked by quota for org ${orgID}: ${q.reason} (used ${q.used}/${q.limit})`);
                return false;
            }
        } catch { /* never let metering break a send */ }
    }

    // Check if Brevo API key is configured
    if (!process.env.BREVO_API_KEY) {
        if (process.env.NODE_ENV === "production") {
            logToFile("Error: BREVO_API_KEY is missing in production environment");
            console.error("BREVO_API_KEY is missing in production environment");
            return false;
        }
        // Mock in development
        const msg = `[BREVO MOCK - Missing API Key] Would send email to ${to}: Subject: ${subject}`;
        logToFile(msg);
        console.info(msg);
        return true; 
    }

    const emailData = {
        sender: {
            name: sender.name,
            email: sender.email,
        },
        to: [{ email: to }],
        subject: subject,
        htmlContent: htmlContent,
    };

    try {
        logToFile(`Attempting to send email via API to ${to} with subject "${subject}" using sender "${sender.email}"`);
        const response = await axios.post(
            'https://api.brevo.com/v3/smtp/email',
            emailData,
            {
                headers: {
                    'accept': 'application/json',
                    'api-key': process.env.BREVO_API_KEY,
                    'content-type': 'application/json',
                },
            }
        );

        logToFile(`Success: API Response MessageID: ${response.data.messageId}`);
        console.info(`[BREVO API] Email sent successfully to ${to}. MessageID: ${response.data.messageId}`);
        return true;
    } catch (error) {
        const errorMsg = error.response?.data ? JSON.stringify(error.response.data) : error.message;
        logToFile(`Error: Failed to send email via API: ${errorMsg}`);
        console.error("[BREVO API] Failed to send email:", errorMsg);
        return false;
    }
};

export const SendVerificationEmail = async (email, verificationcode, orgID = null) => {
    try {
        console.log(`Attempting to send Verification email to ${email}`);
        return await sendBrevoEmail({
            to: email,
            subject: "Verify your email",
            htmlContent: VERIFICATION_EMAIL_TEMPLATE.replace("{verificationCode}", verificationcode),
            orgID
        });
    } catch (error) {
        console.error("Error preparing Verification email:", error.message);
        return false;
    }
}

// Career portal — candidate email OTP (external applicants, not SAINT users).
export const SendCareerOtpEmail = async (email, otp, companyName = "", orgID = null) => {
    try {
        const brand = companyName || "Careers";
        return await sendBrevoEmail({
            to: email,
            subject: `Your ${brand} verification code`,
            htmlContent: `
                <div style="font-family:Arial,sans-serif;max-width:480px;margin:auto">
                    <h2 style="color:#4f46e5">${brand}</h2>
                    <p>Use this code to verify your email and continue your job application:</p>
                    <p style="font-size:28px;font-weight:700;letter-spacing:6px;margin:16px 0">${otp}</p>
                    <p style="color:#666;font-size:13px">This code expires in 10 minutes. If you didn't request it, you can ignore this email.</p>
                </div>`,
            orgID,
        });
    } catch (error) {
        console.error("Error preparing Career OTP email:", error.message);
        return false;
    }
};

// Admin/HR mobile login — self-service device verification OTP (see
// utils/deviceBinding.js for why this is OTP rather than a human-approval queue).
export const SendDeviceVerificationOtpEmail = async (email, otp, orgID = null) => {
    try {
        return await sendBrevoEmail({
            to: email,
            subject: "Verify this device to sign in",
            htmlContent: `
                <div style="font-family:Arial,sans-serif;max-width:480px;margin:auto">
                    <h2 style="color:#4f46e5">New device sign-in</h2>
                    <p>Use this code to verify this device for your account:</p>
                    <p style="font-size:28px;font-weight:700;letter-spacing:6px;margin:16px 0">${otp}</p>
                    <p style="color:#666;font-size:13px">This code expires in 10 minutes. If you didn't try to sign in, you can ignore this email — the device will not be verified without it.</p>
                </div>`,
            orgID,
        });
    } catch (error) {
        console.error("Error preparing Device Verification OTP email:", error.message);
        return false;
    }
};

// Career portal — interview invite to a candidate (external).
export const SendInterviewInviteEmail = async (email, { candidateName, jobTitle, companyName, when, mode, location, meetingLink }, orgID = null) => {
    try {
        const where = mode === 'in_person' ? `In person: ${location || 'TBA'}`
            : mode === 'phone' ? 'Phone call'
            : `Video: ${meetingLink || 'link to follow'}`;
        return await sendBrevoEmail({
            to: email,
            subject: `Interview invitation — ${jobTitle}${companyName ? ` at ${companyName}` : ''}`,
            htmlContent: `
                <div style="font-family:Arial,sans-serif;max-width:520px;margin:auto">
                    <h2 style="color:#4f46e5">${companyName || 'Interview'} — Interview Invitation</h2>
                    <p>Hi ${candidateName || 'there'},</p>
                    <p>You're invited to interview for <strong>${jobTitle}</strong>.</p>
                    <table style="font-size:14px;margin:12px 0">
                        <tr><td style="padding:4px 12px 4px 0;color:#666">When</td><td><strong>${when}</strong></td></tr>
                        <tr><td style="padding:4px 12px 4px 0;color:#666">Where</td><td>${where}</td></tr>
                    </table>
                    <p style="color:#666;font-size:13px">Please reply to this email if you need to reschedule.</p>
                </div>`,
            orgID,
        });
    } catch (error) {
        console.error("Error preparing Interview invite email:", error.message);
        return false;
    }
};

// Career portal — offer letter / status to a candidate (external).
export const SendOfferEmail = async (email, { candidateName, jobTitle, companyName, offerCtc, joiningDate, acceptUrl }, orgID = null) => {
    try {
        return await sendBrevoEmail({
            to: email,
            subject: `Job Offer — ${jobTitle}${companyName ? ` at ${companyName}` : ''}`,
            htmlContent: `
                <div style="font-family:Arial,sans-serif;max-width:520px;margin:auto">
                    <h2 style="color:#16a34a">Congratulations, ${candidateName || ''}!</h2>
                    <p>We're delighted to offer you the role of <strong>${jobTitle}</strong>${companyName ? ` at ${companyName}` : ''}.</p>
                    <table style="font-size:14px;margin:12px 0">
                        ${offerCtc ? `<tr><td style="padding:4px 12px 4px 0;color:#666">CTC</td><td><strong>₹${Number(offerCtc).toLocaleString('en-IN')}/yr</strong></td></tr>` : ''}
                        ${joiningDate ? `<tr><td style="padding:4px 12px 4px 0;color:#666">Joining</td><td>${new Date(joiningDate).toLocaleDateString('en-IN')}</td></tr>` : ''}
                    </table>
                    ${acceptUrl ? `<p><a href="${acceptUrl}" style="background:#16a34a;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none">View & Accept Offer</a></p>` : ''}
                </div>`,
            orgID,
        });
    } catch (error) {
        console.error("Error preparing Offer email:", error.message);
        return false;
    }
};

export const SendWelcomeEmail = async (email, firstname, lastname, role, orgID = null) => {
    try {
        console.log(`Attempting to send Welcome email to ${email}`);
        const name = `${firstname} ${lastname}`;
        const companyInfoName = "Salon India Technologies Pvt Ltd"; 

        let htmlContent = WELCOME_EMAIL_TEMPLATE
            .replace(/{name}/g, name)
            .replace(/{company_info_name}/g, companyInfoName);

        return await sendBrevoEmail({
            to: email,
            subject: `Welcome to ${companyInfoName}`,
            htmlContent: htmlContent,
            orgID
        });
    } catch (error) {
        console.error("Error preparing Welcome email:", error.message);
        return false;
    }
}

export const SendForgotPasswordEmail = async (email, resetURL, resetOTP, orgID = null) => {
    try {
        console.log(`Attempting to send Password Reset email to ${email}`);
        return await sendBrevoEmail({
            to: email,
            subject: "Reset Your Password",
            htmlContent: PASSWORD_RESET_REQUEST_TEMPLATE
                .replace("{resetURL}", resetURL)
                .replace("{resetOTP}", resetOTP),
            orgID
        });
    } catch (error) {
        console.error("Error preparing Forgot Password email:", error.message);
        return false;
    }
}

export const SendResetPasswordConfimation = async (email, orgID = null) => {
    try {
        console.log(`Attempting to send Password Reset Confirmation to ${email}`);
        return await sendBrevoEmail({
            to: email,
            subject: "Password Reset Successfully",
            htmlContent: PASSWORD_RESET_SUCCESS_TEMPLATE,
            orgID
        });
    } catch (error) {
        console.error("Error preparing Reset Password Confirmation email:", error.message);
        return false;
    }
}
