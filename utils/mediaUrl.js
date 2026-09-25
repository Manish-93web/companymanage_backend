// ─────────────────────────────────────────────────────────────────────────────
//  mediaUrl.js  —  self-signed, <img>-loadable URLs for private blob images
// ─────────────────────────────────────────────────────────────────────────────
//  Images (selfies, logos) live in the PRIVATE Azure Blob container, so they can't
//  be shown via a raw <img src>. And the app's blob credentials are an account SAS
//  (no AccountKey) → we can't mint Azure SAS URLs either.
//
//  Instead the backend mints its OWN short-lived signed URL:
//      /api/v1/media?ref=<blobRef>&exp=<unixSec>&sig=<hmac>
//  where sig = HMAC-SHA256(JWT_SECRET, "<ref>|<exp>"). The /api/v1/media route
//  (public — the signature IS the authorization) validates it and streams the blob.
//  An <img> tag can load it directly, no Bearer header needed, and the link can't
//  be forged or pointed at an arbitrary blob.
//
//  Backward-compatible: legacy inline data-URIs and plain http(s) URLs already in
//  the DB are returned unchanged, so old records keep rendering.
// ─────────────────────────────────────────────────────────────────────────────
import crypto from "node:crypto";

// Read the secret LAZILY (at call time), not once at module load. index.js runs
// dotenv.config() in its body, which executes AFTER all ES `import` statements —
// so capturing process.env.JWT_SECRET at import time would freeze it to "" and
// make every signed media URL fail verification (empty-key sign vs !SECRET reject).
const getSecret = () => process.env.JWT_SECRET || "";
// Default validity — long enough to survive an open page / cached API response,
// far shorter-lived than the never-expiring data-URIs it replaces.
const DEFAULT_TTL_SEC = Number(process.env.MEDIA_URL_TTL_SEC) || 7 * 24 * 60 * 60; // 7 days
// The URL is minted fresh on every response (never stored), so baking in the API
// origin is safe — it always reflects the current deployment. Absolute URLs work in
// a browser <img>, in React Native, and as an FCM push image without any client-side
// base-prefixing. Hardcoded directly (not read from API_LIVE_URL) since the live
// server process was serving stale/wrong env values.
const getApiBase = () => "https://sainthrmsapi.kuexa.com";

const b64url = (buf) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const sign = (ref, exp) => b64url(crypto.createHmac("sha256", getSecret()).update(`${ref}|${exp}`).digest());

// Categories whose blobs may be exposed as PUBLIC signed media URLs (embedded in
// <img> tags). SENSITIVE categories (tax-proofs, form16, resumes) are deliberately
// EXCLUDED — those are ownership-checked and served only via /api/v1/secure-file.
const PUBLIC_MEDIA_CATEGORIES = ["selfies", "visit-photos", "org-branding", "profile-photos"];

// A public-media storage ref (azure or legacy disk) — the only thing toMediaUrl
// will sign. Sensitive refs and non-refs pass straight through unchanged.
const isPublicMediaRef = (v) =>
    typeof v === "string" &&
    (v.startsWith("azure:") || v.startsWith("/uploads/")) &&
    PUBLIC_MEDIA_CATEGORIES.some((c) => v.includes(`/${c}/`));

/**
 * Convert a stored image value into something a browser <img> can load.
 *   • blob/disk ref            → signed "/api/v1/media?…" URL (relative; the SPA
 *                                prepends the API origin via lib/fileUrl.fileHref)
 *   • inline data-URI / http() → returned unchanged (legacy + external logos)
 *   • empty / null             → returned unchanged
 * @param {string} value
 * @param {number} [ttlSec]
 * @returns {string} the same value, or a signed media URL
 */
export const toMediaUrl = (value, ttlSec = DEFAULT_TTL_SEC) => {
    if (!isPublicMediaRef(value)) return value;
    const exp = Math.floor(Date.now() / 1000) + ttlSec;
    const sig = sign(value, exp);
    return `${getApiBase()}/api/v1/media?ref=${encodeURIComponent(value)}&exp=${exp}&sig=${sig}`;
};

/**
 * Reverse of toMediaUrl: if `value` is a signed media URL (possibly absolute), pull
 * the original blob ref back out. Used on WRITE so that when the client re-submits a
 * previously-served media URL unchanged (e.g. an org edit form), we persist the ref
 * — not the expiring URL. Non-media values are returned unchanged.
 */
export const mediaUrlToRef = (value) => {
    if (typeof value !== "string" || !value.includes("/api/v1/media?")) return value;
    const q = value.slice(value.indexOf("?") + 1);
    const ref = new URLSearchParams(q).get("ref");
    return ref || value;
};

/**
 * Validate a signed media request. Returns the blob ref when valid, else null.
 * @param {string} ref
 * @param {string|number} exp unix seconds
 * @param {string} sig
 */
export const verifyMediaToken = (ref, exp, sig) => {
    if (!ref || !exp || !sig || !getSecret()) return null;
    const expNum = Number(exp);
    if (!Number.isFinite(expNum) || expNum < Math.floor(Date.now() / 1000)) return null; // expired
    const expected = sign(String(ref), String(exp));
    const a = Buffer.from(String(sig));
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    return String(ref);
};
