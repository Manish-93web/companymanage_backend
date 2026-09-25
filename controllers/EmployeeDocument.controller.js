/**
 * EmployeeDocument.controller.js
 *
 * KYC / statutory / education / experience document management for the Employee Master
 * Report (§G). Files go through the unified secure-upload stack (utils/fileStore.js —
 * Azure Blob in prod, disk fallback), category "employee-docs", namespaced per employee,
 * and are served ONLY via the authenticated GET /api/v1/secure-file route.
 *
 * Access model (mirrors EmployeeReport.controller.canAccessEmployee):
 *   • Admin  (no req.ORGID)          → any employee
 *   • HR     (req.ORGID)             → employees in their org tree
 *   • Employee (req.EMid)            → their OWN documents only (upload/list/view);
 *                                      verification + cross-employee actions stay HR/Admin.
 */
import { EmployeeDocument, EMPLOYEE_DOCUMENT_TYPES } from "../models/EmployeeDocument.model.js";
import { Employee } from "../models/Employee.model.js";
import { saveFile, remove as removeFile } from "../utils/fileStore.js";
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js";
import { logAction } from "../utils/logger.js";

// ─── Access helpers ─────────────────────────────────────────────────────────
// True if the requesting HR/Admin may act on documents of an employee in `empOrgId`.
const canAccessOrg = async (req, empOrgId) => {
    if (!req.ORGID) return true; // Admin — no org scope
    // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
    const allowed = await resolveScopedOrgIds(req);
    return allowed.has(empOrgId?.toString());
};

// Who filed a document, for the audit trail.
const roleOf = (req) => (req.EMid ? "Employee" : req.ORGID ? "HR" : "Admin");

// Resolve + authorize the target employee. Employees are pinned to themselves.
// Returns { employee } or throws { status, message }.
const resolveEmployee = async (req, employeeId) => {
    if (req.EMid) {
        // Self-service — ignore any supplied id, always act on self.
        const emp = await Employee.findById(req.EMid).select("organizationID empCode firstname lastname").lean();
        if (!emp) throw { status: 404, message: "Employee not found" };
        return { employee: emp };
    }
    if (!employeeId) throw { status: 400, message: "employeeId is required" };
    const emp = await Employee.findById(employeeId).select("organizationID empCode firstname lastname").lean();
    if (!emp) throw { status: 404, message: "Employee not found" };
    const orgId = emp.organizationID?._id?.toString() ?? emp.organizationID?.toString();
    if (!await canAccessOrg(req, orgId)) throw { status: 403, message: "Not authorized for this employee" };
    return { employee: emp };
};

const sendErr = (res, err) => {
    if (err && err.status) return res.status(err.status).json({ success: false, message: err.message });
    console.error("[EmployeeDocument]", err);
    return res.status(500).json({ success: false, message: err?.message || "Server error" });
};

// ─────────────────────────────────────────────────────────────────────────────
// 1. UPLOAD  —  POST /api/v1/employee-document/upload   (multipart, field "file")
//    Body: employeeId (HR/Admin), docType, title?, number?, issueDate?, expiryDate?, notes?
// ─────────────────────────────────────────────────────────────────────────────
export const HandleUploadEmployeeDocument = async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ success: false, message: "No file uploaded" });

        const { docType } = req.body;
        if (!docType || !EMPLOYEE_DOCUMENT_TYPES.includes(docType))
            return res.status(400).json({ success: false, message: "A valid docType is required" });

        const { employee } = await resolveEmployee(req, req.body.employeeId);
        const empId = employee._id;
        const orgId = employee.organizationID?._id ?? employee.organizationID;
        // organizationID is required on EmployeeDocument but NOT on Employee — guard BEFORE
        // writing the file so a null-org employee can't orphan a blob on a failed create().
        if (!orgId) return res.status(400).json({ success: false, message: "Employee has no organization assigned; cannot file a document." });

        // Persist the file (Azure Blob / disk), namespaced per employee.
        const { ref: fileUrl, filename, contentType } = await saveFile({
            buffer: req.file.buffer,
            category: "employee-docs",
            subpath: String(empId),
            originalname: req.file.originalname,
            contentType: req.file.mimetype,
        });

        const uploaderId = req.EMid || req.userId || null;
        const doc = await EmployeeDocument.create({
            employee: empId,
            organizationID: orgId,
            docType,
            title: (req.body.title || "").trim(),
            fileUrl,
            fileName: filename,
            contentType,
            number: (req.body.number || "").trim(),
            issueDate: req.body.issueDate ? new Date(req.body.issueDate) : null,
            expiryDate: req.body.expiryDate ? new Date(req.body.expiryDate) : null,
            notes: (req.body.notes || "").trim(),
            uploadedBy: uploaderId,
            uploadedByRole: req.Role || roleOf(req),
            uploadedAt: new Date(),
        });

        logAction(req, "CREATE", "EmployeeDocument", doc._id, "EmployeeDocument", null, null,
            `Uploaded ${docType} for ${employee.empCode || empId}`, { organizationID: orgId });

        return res.status(201).json({ success: true, message: "Document uploaded", data: doc });
    } catch (err) {
        return sendErr(res, err);
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 2. LIST BY EMPLOYEE  —  GET /api/v1/employee-document/employee/:employeeId
// ─────────────────────────────────────────────────────────────────────────────
export const HandleListEmployeeDocuments = async (req, res) => {
    try {
        const { employee } = await resolveEmployee(req, req.params.employeeId);
        // No populate on verifiedBy/uploadedBy — the actor may be an Employee, HR or Admin
        // (different collections), so we read the snapshotted role/name off the doc instead.
        const docs = await EmployeeDocument.find({ employee: employee._id })
            .sort({ docType: 1, createdAt: -1 })
            .lean();

        return res.status(200).json({
            success: true,
            data: docs,
            meta: {
                total: docs.length,
                verified: docs.filter(d => d.verified).length,
                pending: docs.filter(d => !d.verified).length,
                canManage: !req.EMid, // employees can view/upload own; HR/Admin manage
            },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 3. VERIFY / UNVERIFY  —  PATCH /api/v1/employee-document/:docId/verify
//    Body: { verified: boolean }   (HR/Admin only)
// ─────────────────────────────────────────────────────────────────────────────
export const HandleVerifyEmployeeDocument = async (req, res) => {
    try {
        const doc = await EmployeeDocument.findById(req.params.docId);
        if (!doc) return res.status(404).json({ success: false, message: "Document not found" });
        if (!await canAccessOrg(req, doc.organizationID)) return res.status(403).json({ success: false, message: "Not authorized" });

        const verified = req.body.verified !== false; // default → verify
        doc.verified = verified;
        doc.verifiedBy = verified ? (req.userId || null) : null;
        doc.verifiedByRole = verified ? (req.Role || roleOf(req)) : "";
        doc.verifiedAt = verified ? new Date() : null;
        await doc.save();

        logAction(req, "UPDATE", "EmployeeDocument", doc._id, "EmployeeDocument", null, null,
            `${verified ? "Verified" : "Unverified"} ${doc.docType}`, { organizationID: doc.organizationID });

        return res.status(200).json({ success: true, message: verified ? "Document verified" : "Verification removed", data: doc });
    } catch (err) {
        return sendErr(res, err);
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 4. UPDATE METADATA  —  PATCH /api/v1/employee-document/:docId
//    Body: title?, number?, issueDate?, expiryDate?, notes?, docType?   (HR/Admin only)
// ─────────────────────────────────────────────────────────────────────────────
export const HandleUpdateEmployeeDocument = async (req, res) => {
    try {
        const doc = await EmployeeDocument.findById(req.params.docId);
        if (!doc) return res.status(404).json({ success: false, message: "Document not found" });
        if (!await canAccessOrg(req, doc.organizationID)) return res.status(403).json({ success: false, message: "Not authorized" });

        const { title, number, notes, docType, issueDate, expiryDate } = req.body;
        if (docType !== undefined) {
            if (!EMPLOYEE_DOCUMENT_TYPES.includes(docType))
                return res.status(400).json({ success: false, message: "Invalid docType" });
            doc.docType = docType;
        }
        if (title  !== undefined) doc.title  = String(title).trim();
        if (number !== undefined) doc.number = String(number).trim();
        if (notes  !== undefined) doc.notes  = String(notes).trim();
        if (issueDate  !== undefined) doc.issueDate  = issueDate  ? new Date(issueDate)  : null;
        if (expiryDate !== undefined) doc.expiryDate = expiryDate ? new Date(expiryDate) : null;
        await doc.save();

        logAction(req, "UPDATE", "EmployeeDocument", doc._id, "EmployeeDocument", null, null,
            `Updated metadata for ${doc.docType}`, { organizationID: doc.organizationID });

        return res.status(200).json({ success: true, message: "Document updated", data: doc });
    } catch (err) {
        return sendErr(res, err);
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 5. DELETE  —  DELETE /api/v1/employee-document/:docId   (HR/Admin only)
//    Removes the DB record AND the stored file (best-effort).
// ─────────────────────────────────────────────────────────────────────────────
export const HandleDeleteEmployeeDocument = async (req, res) => {
    try {
        const doc = await EmployeeDocument.findById(req.params.docId);
        if (!doc) return res.status(404).json({ success: false, message: "Document not found" });
        if (!await canAccessOrg(req, doc.organizationID)) return res.status(403).json({ success: false, message: "Not authorized" });

        await removeFile(doc.fileUrl);
        await doc.deleteOne();

        logAction(req, "DELETE", "EmployeeDocument", doc._id, "EmployeeDocument", null, null,
            `Deleted ${doc.docType}`, { organizationID: doc.organizationID });

        return res.status(200).json({ success: true, message: "Document deleted" });
    } catch (err) {
        return sendErr(res, err);
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// 6. EXPIRING  —  GET /api/v1/employee-document/expiring   (HR/Admin only)
//    Query: organizationID?, days=30 (window) → docs expiring within N days (or expired).
// ─────────────────────────────────────────────────────────────────────────────
export const HandleExpiringEmployeeDocuments = async (req, res) => {
    try {
        const days = Math.max(1, parseInt(req.query.days, 10) || 30);
        const now = new Date();
        const until = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);

        // Org scope: HR limited to their tree; Admin may pass a specific org or get all.
        const query = { expiryDate: { $ne: null, $lte: until } };
        if (req.ORGID) {
            // Own tree ∪ explicit multi-org grant — see docs/ORG_SCOPE.md.
            query.organizationID = { $in: [...(await resolveScopedOrgIds(req))] };
        } else if (req.query.organizationID) {
            query.organizationID = req.query.organizationID;
        }

        const docs = await EmployeeDocument.find(query)
            .populate("employee", "firstname lastname empCode")
            .sort({ expiryDate: 1 })
            .lean();

        const data = docs.map(d => ({
            ...d,
            expired: d.expiryDate && new Date(d.expiryDate) < now,
        }));

        return res.status(200).json({
            success: true,
            data,
            meta: { total: data.length, expired: data.filter(d => d.expired).length, windowDays: days },
        });
    } catch (err) {
        return sendErr(res, err);
    }
};
