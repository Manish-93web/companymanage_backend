/**
 * TemplateGenerate.controller.js
 *
 * Handles document generation, preview, and generated document history.
 * Delegates rendering to DocumentGenerator.service.js.
 */

import { GeneratedDocument } from '../models/GeneratedDocument.model.js';
import { generateDocument, previewDocument } from '../services/DocumentGenerator.service.js';
import { resolveVariables } from '../services/VariableResolver.service.js';
import { logAction } from '../utils/logger.js';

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

        const resolvedOrgID = orgID || req.ORGID || null;

        const { html, errors, subject } = await previewDocument({
            templateID,
            employeeID,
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
        return res.status(500).json({ success: false, message: error.message || 'Preview failed' });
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

        const resolvedOrgID = orgID || req.ORGID || null;

        const { document, html, subject } = await generateDocument({
            templateID,
            employeeID,
            orgID:       resolvedOrgID,
            hrID:        req.HRid || null,
            outputFormat,
            module:      genModule,
            referenceID,
            salaryCalcID,
            overrides,
        });

        logAction(req, 'CREATE', 'Template', document._id, 'GeneratedDocument', null, document.toObject(),
            `Document generated from template ${templateID} for employee ${employeeID}`);

        return res.status(200).json({
            success: true,
            message: 'Document generated successfully',
            data: { document, html, subject },
            type: 'GenerateDocument',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message || 'Generation failed' });
    }
};

// ─── GENERATED DOCUMENT HISTORY ──────────────────────────────────────────────

/**
 * GET /api/v1/template/generate/documents/employee/:employeeID
 */
export const HandleGetEmployeeDocuments = async (req, res) => {
    try {
        const { employeeID } = req.params;
        const { templateID, limit = 20, page = 1 } = req.query;

        const query = { 'generatedFor.employeeID': employeeID };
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
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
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

        return res.status(200).json({
            success: true,
            message: 'Document fetched',
            data: document,
            type: 'GetGeneratedDocument',
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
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

        const resolvedOrgID = orgID || req.ORGID;
        const context = await resolveVariables({
            employeeID,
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
        return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
    }
};
