/**
 * SecureFile.controller.js
 *
 * Authenticated, ownership-checked delivery of NON-PUBLIC uploaded documents
 * (tax-declaration proofs, Form 16 PDFs, résumés). These files live in the private
 * Azure Blob container (or, in the disk-fallback dev setup, in folders blocked from
 * the public /uploads static handler — see middlewares/protectedUploads.middleware.js)
 * and can ONLY be reached through this route, which requires a valid session
 * (Bearer / cookie) and verifies the caller is allowed to see the document.
 *
 * The stored reference may be an Azure ref ("azure:<key>") or a legacy disk path
 * ("/uploads/…"); utils/fileStore.js resolves either. Files are streamed through the
 * backend (no token in the URL → no leak, and no dependency on blob-container CORS).
 */
import { TaxDeclaration } from "../models/TaxDeclaration.model.js";
import { Form16Record } from "../models/Form16Record.model.js";
import { EmployeeDocument } from "../models/EmployeeDocument.model.js";
import { IssuedLetter } from "../models/IssuedLetter.model.js";
import { isVisibleToSubject } from "../utils/letterVisibility.js";
import { Organization } from "../models/Organization.model.js";
import { openStream } from "../utils/fileStore.js";
import { verifyMediaToken } from "../utils/mediaUrl.js";
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js";

// Resolve the owning organization of a stored ref, per category. Returns null if the
// record can't be found (legacy/absent org) — callers treat null as "can't scope → allow".
const orgOfDoc = async (category, ref) => {
    try {
        if (category === "tax-proofs") {
            const d = await TaxDeclaration.findOne({ "declarations.proofUrls": ref }).select("organizationID").lean();
            return d?.organizationID || null;
        }
        if (category === "form16") {
            const d = await Form16Record.findOne({ tracesPartAFileUrl: ref }).select("organizationID").lean();
            return d?.organizationID || null;
        }
        if (category === "employee-docs") {
            const d = await EmployeeDocument.findOne({ fileUrl: ref }).select("organizationID").lean();
            return d?.organizationID || null;
        }
        if (category === "letters") {
            const d = await IssuedLetter.findOne({ filePath: ref }).select("organizationID").lean();
            return d?.organizationID || null;
        }
    } catch { /* fall through → null */ }
    return null;
};

// Categories this route will serve, and how the file's category is detected from
// its reference (works for both "azure:<tenant>/form16/…" and "/uploads/form16/…").
// Issued-letter states whose PDF the subject is allowed to read. Deliberately excludes
// draft / pending_approval / approved (not yet issued to them), and cancelled / failed.
// Status AND release, from the one shared rule — see utils/letterVisibility.js. Gating the
// LIST on release while leaving this on status alone would have left a held letter hidden
// from the employee's screen and still downloadable by its stored file reference.


const CATEGORIES = ["tax-proofs", "form16", "resumes", "employee-docs", "letters"];

/**
 * Resolve a stored ref's category from its PATH SEGMENTS.
 *
 * Previously this was a substring scan (`ref.includes('/'+c+'/')`) that returned the
 * FIRST category name appearing anywhere in the caller-supplied string. Two problems,
 * both exploitable on the disk-storage fallback (Azure blob keys are literal, so `..`
 * never resolves there):
 *
 *   1. Array order decided the answer. "resumes" is listed before "letters" AND is the
 *      one category exempted from the HR org-tree check below, so a crafted
 *      `?path=/uploads/resumes/../letters/x.pdf` was classified as "resumes" and skipped
 *      the ownership check entirely — then openStream() normalised the traversal and
 *      served another tenant's letter.
 *   2. A ref legitimately containing a category name in its FILENAME could be
 *      misclassified.
 *
 * Now: reject traversal outright, split into segments, and require exactly ONE known
 * category segment. Ambiguity is refused rather than guessed.
 */
const categoryOf = (ref) => {
    if (!ref || ref.includes("..")) return null;
    const key = ref.startsWith("azure:") ? ref.slice(6) : ref;
    const segments = key.split("/").filter(Boolean);
    // The last segment is the filename — never treat it as a category.
    const found = [...new Set(segments.slice(0, -1).filter((s) => CATEGORIES.includes(s)))];
    return found.length === 1 ? found[0] : null;
};

export const HandleServeSecureFile = async (req, res) => {
    try {
        // openSecureDoc sends the stored reference verbatim as ?path=.
        const ref = (req.query.path || req.query.ref || "").toString().trim();
        if (!ref) return res.status(400).json({ success: false, message: "path is required" });

        const category = categoryOf(ref);
        if (!category)
            return res.status(400).json({ success: false, message: "Not a protected document path" });

        // ── Access / ownership check ──
        // Employees may access ONLY documents that belong to them (résumés have no
        // employee-owned case → denied). HR is scoped to their organization tree for
        // employee-linked docs (résumés stay recruiter-wide). Admin (no EMid, no ORGID)
        // is unrestricted.
        if (req.EMid) {
            let owns = false;
            if (category === "tax-proofs") {
                const decl = await TaxDeclaration.findOne({ employee: req.EMid, "declarations.proofUrls": ref })
                    .select("_id").lean().catch(() => null);
                owns = !!decl;
            } else if (category === "form16") {
                const rec = await Form16Record.findOne({ tracesPartAFileUrl: ref, employee: req.EMid })
                    .select("_id").lean().catch(() => null);
                owns = !!rec;
            } else if (category === "employee-docs") {
                const empDoc = await EmployeeDocument.findOne({ fileUrl: ref, employee: req.EMid })
                    .select("_id").lean().catch(() => null);
                owns = !!empDoc;
            } else if (category === "letters") {
                // An employee may read a letter issued TO them. Candidate-subject letters
                // are never reachable here — candidates have no session on this route and
                // are served through the OTP-gated careers portal instead.
                //
                // Ownership alone is NOT enough. The stored ref is handed to the browser,
                // so an employee who once opened a letter can replay that ref forever.
                // Two further gates:
                //   • status — a draft / pending-approval / cancelled / failed letter must
                //     not be readable. Only a letter that has actually been issued to them
                //     (or that they have since acknowledged) is.
                //   • the org's allowEmployeeDownload toggle.
                const letter = await IssuedLetter.findOne({ filePath: ref, "subject.employeeID": req.EMid })
                    .select("_id status organizationID release").lean().catch(() => null);
                if (isVisibleToSubject(letter)) {
                    const org = await Organization.findById(letter.organizationID)
                        .select("letterConfig.allowEmployeeDownload").lean().catch(() => null);
                    // Default true — an org that has never configured letters keeps the
                    // employee's access to their own letters.
                    owns = org?.letterConfig?.allowEmployeeDownload !== false;
                }
            } // résumés: no employee-owned case → falls through to denial.
            if (!owns)
                return res.status(403).json({ success: false, message: "You are not authorized to access this document" });
        } else if (req.ORGID && category !== "resumes") {
            // HR: the document's organization must be within their org tree. If the owning
            // org can't be resolved (legacy record without org), fall back to allowing —
            // openStream still 404s a nonexistent file, so this is not a data-leak path.
            const docOrg = await orgOfDoc(category, ref);
            if (docOrg) {
                const allowed = await resolveScopedOrgIds(req);  // own tree ∪ grant — docs/ORG_SCOPE.md
                if (!allowed.has(docOrg.toString()))
                    return res.status(403).json({ success: false, message: "You are not authorized to access this document" });
            }
        }

        // ── Stream the file through the backend (Azure Blob or disk fallback) ──
        let file;
        try {
            file = await openStream(ref);
        } catch (e) {
            if (e.code === "ENOENT") return res.status(404).json({ success: false, message: "File not found" });
            throw e;
        }

        res.setHeader("Content-Type", file.contentType);
        if (file.contentLength) res.setHeader("Content-Length", file.contentLength);
        // Inline so PDFs/images open in the browser tab.
        res.setHeader("Content-Disposition", `inline; filename="${file.filename}"`);
        file.stream.on("error", () => { if (!res.headersSent) res.status(500).end(); });
        return file.stream.pipe(res);
    } catch (err) {
        console.error("[SecureFile/serve]", err);
        if (!res.headersSent) return res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * GET /api/v1/media?ref=<blobRef>&exp=<unixSec>&sig=<hmac>
 *
 * PUBLIC route for <img>-loadable images (selfies, logos) held in the private blob
 * container. There is no session token — the signed URL (minted by utils/mediaUrl.js
 * with JWT_SECRET) IS the authorization, so the signature must be valid & unexpired
 * and the ref must point at a real storage object. Streams the blob (or disk file).
 */
export const HandleServeMedia = async (req, res) => {
    try {
        const ref = verifyMediaToken(req.query.ref, req.query.exp, req.query.sig);
        if (!ref) return res.status(403).json({ success: false, message: "Invalid or expired media link" });

        let file;
        try {
            file = await openStream(ref);
        } catch (e) {
            if (e.code === "ENOENT") return res.status(404).json({ success: false, message: "Media not found" });
            throw e;
        }

        res.setHeader("Content-Type", file.contentType);
        if (file.contentLength) res.setHeader("Content-Length", file.contentLength);
        // Cacheable — the signed URL is stable for its lifetime and content is immutable.
        res.setHeader("Cache-Control", "private, max-age=86400");
        res.setHeader("Content-Disposition", `inline; filename="${file.filename}"`);
        file.stream.on("error", () => { if (!res.headersSent) res.status(500).end(); });
        return file.stream.pipe(res);
    } catch (err) {
        console.error("[SecureFile/media]", err);
        if (!res.headersSent) return res.status(500).json({ success: false, message: err.message });
    }
};
