// ─────────────────────────────────────────────────────────────────────────────
//  blockSensitiveUploads  —  keep private documents out of the public static handler
// ─────────────────────────────────────────────────────────────────────────────
//  /uploads is served publicly (org logos, etc.). A few subfolders hold sensitive
//  personal/financial documents (tax-declaration proofs, Form 16 PDFs) that must NOT
//  be downloadable by anyone who knows/guesses the URL. This middleware, mounted just
//  before express.static('/uploads'), 403s any direct request into those folders —
//  they are reachable ONLY through the authenticated GET /api/v1/secure-file route
//  (controllers/SecureFile.controller.js), which verifies the session and ownership.
// ─────────────────────────────────────────────────────────────────────────────
const SENSITIVE_FOLDERS = new Set(["tax-proofs", "form16", "employee-docs"]);

export const blockSensitiveUploads = (req, res, next) => {
    // req.path here is relative to the /uploads mount, e.g. "/tax-proofs/<id>/<file>".
    const top = (req.path || "").replace(/^\/+/, "").split("/")[0];
    if (SENSITIVE_FOLDERS.has(top)) {
        return res.status(403).json({
            success: false,
            message: "This is a private document. Please open it from within the application.",
        });
    }
    return next();
};
