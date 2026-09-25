// ─────────────────────────────────────────────────────────────────────────────
//  mediaUpload.js  —  move inline base64 images into blob storage on write
// ─────────────────────────────────────────────────────────────────────────────
//  Several fields historically arrive from the client as a base64 data-URI in the
//  JSON body (camera selfies, pasted logos) and were stored verbatim in MongoDB,
//  bloating documents. storeImageIfInline() decodes such a value, uploads it via
//  utils/fileStore.js (Azure Blob, disk fallback), and returns the stored ref to
//  persist instead. Anything that is NOT an inline data-URI (already a ref, an
//  external http(s) URL, a previously-signed media URL, or empty) is returned
//  unchanged — so the helper is safe and idempotent to call on every write.
// ─────────────────────────────────────────────────────────────────────────────
import { saveFile } from "./fileStore.js";
import { mediaUrlToRef } from "./mediaUrl.js";

const DATA_URI_RE = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)?(?:;[^,]*)?;base64,(.+)$/is;
const EXT_BY_MIME = {
    "image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg", "image/webp": "webp",
    "image/gif": "gif", "image/svg+xml": "svg", "application/pdf": "pdf",
};

/**
 * If `value` is an inline base64 data-URI, upload it and return "azure:<key>"
 * (or a "/uploads/…" disk ref). Otherwise return `value` unchanged.
 * @param {string} value
 * @param {{category: string, subpath?: string, filename?: string}} opts
 * @returns {Promise<string>}
 */
export const storeImageIfInline = async (value, { category, subpath = "", filename } = {}) => {
    if (typeof value !== "string") return value;
    const m = value.match(DATA_URI_RE);
    // Not an inline data-URI → could be a re-submitted signed media URL (reverse it to
    // the ref), an existing ref, an external http URL, or empty — all stored as-is.
    if (!m) return mediaUrlToRef(value);
    const mime = (m[1] || "image/jpeg").toLowerCase();
    const buffer = Buffer.from(m[2], "base64");
    if (!buffer.length) return ""; // empty payload
    const ext = EXT_BY_MIME[mime] || "bin";
    const name = filename || `img.${ext}`;
    const { ref } = await saveFile({ buffer, category, subpath, originalname: name, contentType: mime });
    return ref;
};
