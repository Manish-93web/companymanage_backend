/**
 * TemplateGenerate.controller.js
 *
 * Handles document generation, preview, and generated document history.
 * Delegates rendering to DocumentGenerator.service.js.
 */

import { GeneratedDocument } from '../models/GeneratedDocument.model.js';
import { Employee } from '../models/Employee.model.js';
import { generateDocument, previewDocument } from '../services/DocumentGenerator.service.js';
import { resolveVariables } from '../services/VariableResolver.service.js';
import { logAction } from '../utils/logger.js';
import { resolveScopedOrgIds } from '../utils/orgScopeGuard.js';

// SECURITY — this file used to take employeeID/orgID straight from the request body/params
// with no cross-check, unlike Template.controller.js's HandlePreviewBlocks and
// EmployeeDocument.controller.js's resolveEmployee/canAccessOrg, which guard the exact same
// "render another person's salary/bank/PAN" risk. Any HR could preview/generate a real-data
// document for an employee in a different org, and a plain employee could read back another
// employee's rendered document history/content. Mirrors EmployeeDocument.controller.js's
// pattern exactly: an Employee caller is always pinned to their own record regardless of any
// id supplied; an HR/Admin caller's target must fall within their own org scope.
const canAccessOrg = async (req, empOrgId) => {
    if (!req.ORGID) return true; // Admin — no org scope
    const allowed = await resolveScopedOrgIds(req);
    return allowed.has(empOrgId?.toString());
};

// Resolve + authorize the target employee for generate/preview/resolve-variables.
// Returns { employee, orgID } or throws { status, message }.
const resolveTargetEmployee = async (req, suppliedEmployeeID) => {
    if (req.EMid) {
        // Self-service — ignore any supplied id, always act on self.
        const emp = await Employee.findById(req.EMid).select('organizationID').lean();
        if (!emp) throw { status: 404, message: 'Employee not found' };
        return { employee: emp, orgID: emp.organizationID?.toString() };
    }
    if (!suppliedEmployeeID) return { employee: null, orgID: req.ORGID || null }; // mock/no-employee preview
    const emp = await Employee.findById(suppliedEmployeeID).select('organizationID').lean();
    if (!emp) throw { status: 404, message: 'Employee not found' };
    const orgId = emp.organizationID?.toString();
    if (!await canAccessOrg(req, orgId)) throw { status: 403, message: 'Not authorized for this employee' };
    return { employee: emp, orgID: orgId };
};

const sendGenerateErr = (res, error) => {
    if (error && error.status) return res.status(error.status).json({ success: false, message: error.message });
    return res.status(500).json({ success: false, message: error.message || 'Internal server error' });
};

// ─── PREVIEW ─────────────────────────────────────────────────────────────────

/**
 * POST /api/v1/template/generate/preview
 * Renders the template and returns HTML — no DB write.
 *
 * Body:
 *  templateID, employeeID?, orgID?, useMock?, salaryCalcID?, overrides?, rawContent?
 */
export const HandlePreviewDocument = async (req, res) => {
    try {
        const {
            templateID, employeeID = null, orgID,
            useMock = false, salaryCalcID = null,
            overrides = {}, rawContent = null,
        } = req.body;

        if (!templateID) return res.status(400).json({ success: false, message: 'templateID is required' });

        const { employee, orgID: scopedOrgID } = await resolveTargetEmployee(req, employeeID);
        const resolvedOrgID = scopedOrgID || orgID || req.ORGID || null;
        const resolvedEmployeeID = employee ? employee._id.toString() : employeeID;

        const { html, errors, subject } = await previewDocument({
            templateID,
            employeeID:  resolvedEmployeeID,
            orgID:       resolvedOrgID,
            hrID:        req.HRid || null,
            useMock,
            salaryCalcID,
            overrides,
            rawContent,
        });

        return res.status(200).json({
            success: true,
            message: 'Preview rendered successfully',
            data: { html, errors, subject },
            type: 'PreviewDocument',
        });
    } catch (error) {
        return sendGenerateErr(res, error);
    }
};

// ─── GENERATE ────────────────────────────────────────────────────────────────

/**
 * POST /api/v1/template/generate/generate
 * Full generation — renders, persists GeneratedDocument record, returns HTML.
 *
 * Body:
 *  templateID, employeeID, orgID?, outputFormat?, module?, referenceID?, salaryCalcID?, overrides?
 */
export const HandleGenerateDocument = async (req, res) => {
    try {
        const {
            templateID, employeeID, orgID,
            outputFormat = 'pdf', module: genModule = 'manual',
            referenceID = null, salaryCalcID = null, overrides = {},
        } = req.body;

        if (!templateID)  return res.status(400).json({ success: false, message: 'templateID is required' });
        if (!employeeID)  return res.status(400).json({ success: false, message: 'employeeID is required' });

        const { employee, orgID: scopedOrgID } = await resolveTargetEmployee(req, employeeID);
        const resolvedOrgID = scopedOrgID || orgID || req.ORGID || null;
        const resolvedEmployeeID = employee._id.toString();

        const { document, html, subject } = await generateDocument({
            templateID,
            employeeID:  resolvedEmployeeID,
            orgID:       resolvedOrgID,
            hrID:        req.HRid || null,
            outputFormat,
            module:      genModule,
            referenceID,
            salaryCalcID,
            overrides,
        });

        logAction(req, 'CREATE', 'Template', document._id, 'GeneratedDocument', null, document.toObject(),
            `Document generated from template ${templateID} for employee ${resolvedEmployeeID}`);

        return res.status(200).json({
            success: true,
            message: 'Document generated successfully',
            data: { document, html, subject },
            type: 'GenerateDocument',
        });
    } catch (error) {
        return sendGenerateErr(res, error);
    }
};

// ─── GENERATED DOCUMENT HISTORY ──────────────────────────────────────────────

/**
 * GET /api/v1/template/generate/documents/employee/:employeeID
 */
export const HandleGetEmployeeDocuments = async (req, res) => {
    try {
        const { employee } = await resolveTargetEmployee(req, req.params.employeeID);
        if (!employee) return res.status(400).json({ success: false, message: 'employeeID is required' });
        const { templateID, limit = 20, page = 1 } = req.query;

        const query = { 'generatedFor.employeeID': employee._id };
        if (templateID) query.templateID = templateID;

        const skip = (Number(page) - 1) * Number(limit);

        const [documents, total] = await Promise.all([
            GeneratedDocument.find(query)
                .populate('templateID', 'name category')
                .populate('generatedBy', 'firstname lastname')
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(Number(limit))
                .lean(),
            GeneratedDocument.countDocuments(query),
        ]);

        return res.status(200).json({
            success: true,
            message: 'Documents fetched successfully',
            data: { documents, total, page: Number(page), limit: Number(limit) },
            type: 'EmployeeDocuments',
        });
    } catch (error) {
        return sendGenerateErr(res, error);
    }
};

/**
 * GET /api/v1/template/generate/documents/:documentID
 * Fetch a single generated document (for re-download).
 */
export const HandleGetGeneratedDocument = async (req, res) => {
    try {
        const { documentID } = req.params;
        const document = await GeneratedDocument.findById(documentID)
            .populate('templateID', 'name category')
            .populate('generatedBy', 'firstname lastname')
            .lean();

        if (!document) return res.status(404).json({ success: false, message: 'Document not found' });

        // Same scoping rule as every read above: an Employee caller may only read a document
        // generated for themselves; HR/Admin must have the document's org within their scope.
        if (req.EMid) {
            if (String(document.generatedFor?.employeeID) !== String(req.EMid)) {
                return res.status(403).json({ success: false, message: 'Not authorized for this document' });
            }
        } else if (!await canAccessOrg(req, document.organizationID)) {
            return res.status(403).json({ success: false, message: 'Not authorized for this document' });
        }

        return res.status(200).json({
            success: true,
            message: 'Document fetched',
            data: document,
            type: 'GetGeneratedDocument',
        });
    } catch (error) {
        return sendGenerateErr(res, error);
    }
};

/**
 * POST /api/v1/template/generate/resolve-variables
 * Resolve variables for a given employee — used by preview screen to show actual data.
 *
 * Body: { employeeID, orgID?, salaryCalcID? }
 */
export const HandleResolveVariables = async (req, res) => {
    try {
        const { employeeID, orgID, salaryCalcID = null } = req.body;
        if (!employeeID) return res.status(400).json({ success: false, message: 'employeeID is required' });

        const { employee, orgID: scopedOrgID } = await resolveTargetEmployee(req, employeeID);
        const resolvedOrgID = scopedOrgID || orgID || req.ORGID;
        const context = await resolveVariables({
            employeeID: employee._id.toString(),
            orgID: resolvedOrgID,
            hrID:  req.HRid || null,
            salaryCalcID,
        });

        // Strip array values for display (they show as [Object] otherwise)
        const displayContext = { ...context };
        if (Array.isArray(displayContext.earnings))   displayContext.earnings_count   = displayContext.earnings.length;
        if (Array.isArray(displayContext.deductions)) displayContext.deductions_count = displayContext.deductions.length;

        return res.status(200).json({
            success: true,
            message: 'Variables resolved',
            data: displayContext,
            type: 'ResolveVariables',
        });
    } catch (error) {
        return sendGenerateErr(res, error);
    }
};
