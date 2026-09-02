/**
 * WhatsAppDispatcher — sends WhatsApp template messages via Pinnacle (pinbot.ai) WABA API.
 *
 * Parallel to PushDispatcher. Fully env-driven — no hardcoded hosts/keys/templates.
 * Fire-and-forget friendly: never throws to the caller, always resolves a result object.
 *
 * Pinnacle (Meta Cloud-API compatible) contract:
 *   POST  {PINNACLE_BASE_URL}/{PINNACLE_PHONE_NUMBER_ID}/messages
 *   Headers: Content-Type: application/json
 *            apikey: {PINNACLE_API_KEY}
 *   Body: { messaging_product, recipient_type, to, type:"template", template:{...} }
 *
 * Required env:
 *   PINNACLE_BASE_URL        e.g. https://partnersv1.pinbot.ai/v3   (NO trailing slash)
 *   PINNACLE_API_KEY         WABA API key (sent in `apikey` header)
 *   PINNACLE_PHONE_NUMBER_ID business phone-number id (path segment)
 * Optional:
 *   PINNACLE_WA_NUMBER       display sender number (informational only)
 *   WHATSAPP_DISABLED=true   global kill-switch
 *
 * Usage:
 *   await WhatsAppDispatcher.sendTemplate({
 *       to: "917042272217",
 *       templateName: "saint_hrms_leave_approved",
 *       languageCode: "en",
 *       bodyParams: ["John", "Sick Leave", "15 Apr - 17 Apr", "HR Manager"],
 *   });
 */

const TIMEOUT_MS = 15_000;

/**
 * Normalize an Indian phone number to Pinnacle/WhatsApp wire format: `91XXXXXXXXXX`
 * (country code + 10 digits, no `+`, no spaces). Returns null if not resolvable.
 */
export function normalizeIndianPhone(raw) {
    if (!raw) return null;
    const digits = String(raw).replace(/\D/g, "");
    if (digits.length === 10) return "91" + digits;                       // 9876543210
    if (digits.length === 12 && digits.startsWith("91")) return digits;   // 919876543210
    if (digits.length === 11 && digits.startsWith("0")) return "91" + digits.slice(1); // 09876543210
    if (digits.length === 13 && digits.startsWith("091")) return digits.slice(1);      // 0919876543210
    return null;
}

function isConfigured() {
    return Boolean(
        process.env.PINNACLE_BASE_URL &&
        process.env.PINNACLE_API_KEY &&
        process.env.PINNACLE_PHONE_NUMBER_ID
    );
}

class WhatsAppDispatcher {

    /** True when env is fully configured and the channel is not globally disabled. */
    static isReady() {
        if (String(process.env.WHATSAPP_DISABLED).toLowerCase() === "true") return false;
        return isConfigured();
    }

    /**
     * Build the Meta-style `components` array from simple inputs.
     * @param {Object} p
     * @param {string[]} [p.bodyParams]   ordered body variable values ({{1}}, {{2}}, ...)
     * @param {string}   [p.headerImage]  absolute https URL for a header IMAGE template
     * @param {string[]} [p.headerParams] ordered variable values for a header TEXT template.
     *                                    Meta allows at most ONE header text variable.
     *                                    Mutually exclusive with headerImage (a template has
     *                                    exactly one header) — headerImage wins if both given.
     * @param {string[]} [p.buttonUrlParams] ordered URL-button suffix params (dynamic URL buttons)
     */
    static buildComponents({ bodyParams = [], headerImage = "", headerParams = [], buttonUrlParams = [] } = {}) {
        const components = [];

        if (headerImage) {
            components.push({
                type: "header",
                parameters: [{ type: "image", image: { link: headerImage } }],
            });
        } else if (headerParams.length) {
            components.push({
                type: "header",
                parameters: headerParams.map((v) => ({ type: "text", text: String(v ?? "") })),
            });
        }

        if (bodyParams.length) {
            components.push({
                type: "body",
                parameters: bodyParams.map((v) => ({ type: "text", text: String(v ?? "") })),
            });
        }

        buttonUrlParams.forEach((val, idx) => {
            components.push({
                type: "button",
                sub_type: "url",
                index: String(idx),
                parameters: [{ type: "text", text: String(val ?? "") }],
            });
        });

        return components;
    }

    /**
     * Send a single template message. Never throws — returns a result object.
     * @returns {Promise<{ok:boolean, skipped?:string, status?:number, messageId?:string, error?:string, raw?:any}>}
     */
    static async sendTemplate({ to, templateName, languageCode = "en", bodyParams = [], headerImage = "", headerParams = [], buttonUrlParams = [], logMeta = null }) {
        try {
            if (!this.isReady()) return { ok: false, skipped: "not_configured" };
            if (typeof fetch !== "function") return { ok: false, skipped: "no_fetch_runtime" };

            const phone = normalizeIndianPhone(to);
            if (!phone) {
                this._writeLog(logMeta, { status: "failed", to: String(to || ""), templateName, bodyParams, errorMessage: `invalid phone: ${to}` });
                return { ok: false, skipped: "invalid_phone", error: `unparseable phone: ${to}` };
            }
            if (!templateName) return { ok: false, skipped: "no_template" };

            // Per-org plan quota gate — block (and don't count) when the org's plan
            // disables WhatsApp or its monthly message quota is exhausted.
            const orgID = logMeta?.orgID || null;
            if (orgID) {
                const { consumeQuota } = await import("./quota.js");
                const q = await consumeQuota(orgID, "whatsapp", 1);
                if (!q.ok) {
                    this._writeLog(logMeta, { status: "failed", to: String(to || ""), templateName, bodyParams, errorMessage: `quota: ${q.reason} (used ${q.used}/${q.limit})` });
                    return { ok: false, skipped: q.reason === "feature_disabled" ? "feature_disabled" : "quota_exceeded", error: `WhatsApp ${q.reason}` };
                }
            }

            const base = process.env.PINNACLE_BASE_URL.replace(/\/$/, "");
            const url = `${base}/${process.env.PINNACLE_PHONE_NUMBER_ID}/messages`;

            const payload = {
                messaging_product: "whatsapp",
                recipient_type: "individual",
                to: phone,
                type: "template",
                template: {
                    name: templateName,
                    language: { code: languageCode || "en" },
                    components: this.buildComponents({ bodyParams, headerImage, headerParams, buttonUrlParams }),
                },
            };

            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
            let resp, text;
            try {
                resp = await fetch(url, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        apikey: process.env.PINNACLE_API_KEY,
                    },
                    body: JSON.stringify(payload),
                    signal: controller.signal,
                });
                text = await resp.text();
            } finally {
                clearTimeout(timer);
            }

            let raw;
            try { raw = text ? JSON.parse(text) : {}; } catch { raw = { rawText: text }; }

            // Meta-style success: { messages: [{ id: "wamid..." }] }
            const messageId = raw?.messages?.[0]?.id;
            if (resp.ok && messageId) {
                this._writeLog(logMeta, { status: "sent", to: phone, templateName, bodyParams, messageId });
                return { ok: true, status: resp.status, messageId, raw };
            }

            // Pinnacle failure shape: { code, status:"failed", message }
            const errMsg = raw?.message || raw?.error?.message || raw?.error || `HTTP ${resp.status}`;
            this._writeLog(logMeta, { status: "failed", to: phone, templateName, bodyParams, errorMessage: String(errMsg) });
            return { ok: false, status: resp.status, error: errMsg, raw };

        } catch (error) {
            const reason = error?.name === "AbortError" ? "timeout" : error?.message;
            this._writeLog(logMeta, { status: "failed", to: normalizeIndianPhone(to) || String(to || ""), templateName, bodyParams, errorMessage: reason || "unknown_error" });
            return { ok: false, error: reason || "unknown_error" };
        }
    }

    /**
     * Fire-and-forget WhatsAppLog writer. Only logs when org context is present.
     * Never throws.
     */
    static _writeLog(logMeta, fields) {
        if (!logMeta || !logMeta.orgID) return;
        (async () => {
            try {
                const { WhatsAppLog } = await import("../models/WhatsAppLog.model.js");
                await WhatsAppLog.create({
                    organizationID: logMeta.orgID,
                    employeeID: logMeta.employeeID || null,
                    recipientType: logMeta.recipientType || (logMeta.employeeID ? "Employee" : "Other"),
                    to: fields.to || "",
                    event: logMeta.event || "",
                    templateName: fields.templateName || "",
                    bodyParams: fields.bodyParams || [],
                    messageBody: logMeta.messageBody || "",
                    dedupKey: logMeta.dedupKey || "",
                    provider: process.env.WHATSAPP_PROVIDER || "pinnacle",
                    status: fields.status,
                    messageId: fields.messageId || "",
                    errorMessage: fields.errorMessage || "",
                    ...(fields.status === "sent" ? { sentAt: new Date() } : {}),
                    ...(fields.status === "failed" ? { failedAt: new Date() } : {}),
                });
            } catch (e) {
                console.error("[WhatsAppDispatcher] log write error:", e.message);
            }
        })();
    }
}

export default WhatsAppDispatcher;
