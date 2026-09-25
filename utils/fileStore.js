// ─────────────────────────────────────────────────────────────────────────────
//  fileStore.js  —  unified upload storage (Azure Blob, with local-disk fallback)
// ─────────────────────────────────────────────────────────────────────────────
//  The ONE place controllers talk to for storing/serving uploaded images and
//  documents. Abstracts over two backends:
//
//    • Azure Blob (when AZURE_STORAGE_CONNECTION_STRING is set) — the production
//      path. Blob keys are namespaced per tenant: <tenantPrefix>/<category>/…
//      Stored references look like  "azure:<key>".
//
//    • Local disk (public/uploads/<category>/…) — dev / self-hosted fallback when
//      Azure is not configured. Stored references look like  "/uploads/<category>/…"
//      (identical to the legacy format, so old records keep working unchanged).
//
//  Because both new-Azure refs and legacy-disk refs are understood by openStream()
//  / signedUrl() / remove(), migration is seamless: files uploaded before Azure was
//  turned on still resolve from disk; new files go to Azure.
// ─────────────────────────────────────────────────────────────────────────────
import path from "path";
import fs from "fs";
import * as blob from "./blobStorage.js";
import { getTenantPrefix } from "./tenantContext.js";

const AZURE_PREFIX = "azure:";
const UPLOADS_ROOT = path.join(process.cwd(), "public", "uploads");

/** True when Azure is the active storage backend. */
export const isAzure = () => blob.isConfigured();

const isAzureRef = (ref) => typeof ref === "string" && ref.startsWith(AZURE_PREFIX);
const keyOf = (ref) => ref.slice(AZURE_PREFIX.length);

// Sanitise a client-supplied filename to a safe basename.
const safeName = (name) => String(name || "file").replace(/[^a-z0-9._-]/gi, "_");

const CONTENT_TYPES = {
    ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
    ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".zip": "application/zip",
};
const guessType = (name) => CONTENT_TYPES[path.extname(name).toLowerCase()] || "application/octet-stream";

// Build the relative "<category>[/subpath]/<filename>" portion shared by both backends.
const relPath = (category, subpath, filename) =>
    [category, subpath, filename].filter(Boolean).join("/");

/**
 * Persist an uploaded file.
 * @param {object} opts
 * @param {Buffer} opts.buffer        file bytes (use multer.memoryStorage)
 * @param {string} opts.category      top-level bucket, e.g. "resumes" | "form16" | "tax-proofs"
 * @param {string} [opts.subpath]     optional nested folder, e.g. a declarationId
 * @param {string} [opts.originalname] original client filename (for extension/content-type)
 * @param {string} [opts.filename]    exact filename to use (skips the timestamp prefix)
 * @param {string} [opts.contentType] override the content-type
 * @returns {Promise<{ref: string, filename: string, contentType: string}>}
 *          `ref` is what you persist on the model.
 */
export const saveFile = async ({ buffer, category, subpath = "", originalname = "", filename, contentType }) => {
    if (!buffer) throw new Error("fileStore.saveFile: buffer is required");
    const base = filename ? safeName(filename) : `${Date.now()}_${safeName(originalname)}`;
    const type = contentType || guessType(originalname || base);

    if (isAzure()) {
        const key = relPath(`${getTenantPrefix()}/${category}`, subpath, base);
        await blob.uploadBuffer(key, buffer, type);
        return { ref: `${AZURE_PREFIX}${key}`, filename: base, contentType: type };
    }

    // Disk fallback — mirrors the legacy multer diskStorage layout.
    const dir = path.join(UPLOADS_ROOT, category, subpath || "");
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, base), buffer);
    return { ref: `/${relPath(`uploads/${category}`, subpath, base)}`, filename: base, contentType: type };
};

/**
 * Open a stored reference for reading (used by the authenticated proxy).
 * Understands azure refs and legacy "/uploads/…" disk refs.
 * @returns {Promise<{stream: NodeJS.ReadableStream, contentType: string, contentLength: number, filename: string}>}
 */
export const openStream = async (ref) => {
    if (isAzureRef(ref)) {
        const key = keyOf(ref);
        const { stream, contentType, contentLength } = await blob.downloadStream(key);
        return { stream, contentType, contentLength, filename: path.basename(key) };
    }
    // Disk ref: "/uploads/…" or "uploads/…" — resolve safely under UPLOADS_ROOT.
    const rel = String(ref).replace(/^\/+/, "").replace(/^uploads\//, "");
    const abs = path.resolve(UPLOADS_ROOT, rel);
    if (abs !== UPLOADS_ROOT && !abs.startsWith(UPLOADS_ROOT + path.sep)) throw new Error("Invalid path");
    if (!fs.existsSync(abs)) { const e = new Error("File not found"); e.code = "ENOENT"; throw e; }
    return {
        stream: fs.createReadStream(abs),
        contentType: guessType(abs),
        contentLength: fs.statSync(abs).size,
        filename: path.basename(abs),
    };
};

/**
 * Read a stored image reference back as a `data:` URI.
 *
 * WHY THIS IS NEEDED AT ALL
 * -------------------------
 * A stored ref ("azure:<key>" or "/uploads/…") is NOT loadable by an `<img>` tag. Letters
 * and payslips are rasterized in the BROWSER by html2canvas, which cannot authenticate to
 * a private blob and silently renders nothing — so a letterhead logo held as a ref comes
 * out blank on the issued document, with no error anywhere. That is the same conclusion
 * the payslip work reached (see DocumentBrandProfile.model.js: images are data-URIs
 * deliberately); this bridges the case where the logo comes from the ORG's own
 * `brandLogo`, which is stored as a ref rather than inline.
 *
 * Values that are already usable are passed through untouched, and any failure returns ''
 * rather than throwing — a missing logo must not fail an issuance.
 *
 * @param {string} ref
 * @param {{maxBytes?: number}} [opts] size cap; a huge logo would be base64-inflated into
 *        every stored letter, so it is refused rather than bloating the record
 */
export const readAsDataUri = async (ref, { maxBytes = 300 * 1024 } = {}) => {
    const value = typeof ref === "string" ? ref.trim() : "";
    if (!value) return "";
    // Already inline, or a public URL the browser can fetch on its own.
    if (value.startsWith("data:")) return value;
    if (/^https?:\/\//i.test(value)) return value;

    try {
        const { stream, contentType, contentLength } = await openStream(value);
        if (contentLength && contentLength > maxBytes) {
            console.warn(`[fileStore] Logo ${value} is ${contentLength}B, over the ${maxBytes}B inline cap — skipped`);
            stream.destroy?.();
            return "";
        }
        const chunks = [];
        let total = 0;
        for await (const chunk of stream) {
            total += chunk.length;
            if (total > maxBytes) {
                console.warn(`[fileStore] Logo ${value} exceeded the ${maxBytes}B inline cap while reading — skipped`);
                stream.destroy?.();
                return "";
            }
            chunks.push(chunk);
        }
        return `data:${contentType || "image/png"};base64,${Buffer.concat(chunks).toString("base64")}`;
    } catch (e) {
        console.warn(`[fileStore] Could not inline ${value}: ${e.message}`);
        return "";
    }
};

/**
 * A short-lived, browser-openable URL for a stored ref, or null when one can't be
 * minted (disk refs, or Azure without an AccountKey → caller must proxy instead).
 * @param {string} ref
 * @param {{minutes?: number, disposition?: 'inline'|'attachment', filename?: string}} [opts]
 */
export const signedUrl = (ref, opts = {}) => {
    if (!isAzureRef(ref) || !blob.canMintSas()) return null;
    const disp = opts.filename
        ? `${opts.disposition || "inline"}; filename="${safeName(opts.filename)}"`
        : undefined;
    return blob.getReadSasUrl(keyOf(ref), { minutes: opts.minutes || 10, contentDisposition: disp });
};

/** Delete a stored file (azure or disk). Never throws on a missing file. */
export const remove = async (ref) => {
    try {
        if (isAzureRef(ref)) return await blob.deleteBlob(keyOf(ref));
        const rel = String(ref).replace(/^\/+/, "").replace(/^uploads\//, "");
        const abs = path.resolve(UPLOADS_ROOT, rel);
        if (abs.startsWith(UPLOADS_ROOT + path.sep) && fs.existsSync(abs)) fs.unlinkSync(abs);
    } catch { /* best-effort cleanup */ }
};
