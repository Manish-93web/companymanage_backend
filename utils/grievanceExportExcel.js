import ExcelJS from "exceljs";

const _fmtGeneratedOn = () => {
    const now = new Date();
    const date = now.toLocaleDateString('en-GB');
    const time = now.toLocaleTimeString('en-US', { hour12: true });
    return `${date} ${time}`;
};

const _pad = (n) => (n < 10 ? `0${n}` : `${n}`);
export const fmtDateDDMMYYYY = (d) => {
    if (!d) return "";
    const date = new Date(d);
    if (Number.isNaN(date.getTime())) return "";
    return `${_pad(date.getDate())}/${_pad(date.getMonth() + 1)}/${date.getFullYear()}`;
};

// Org column first (multi-org export convention, EXCEL_EXPORT_HOW_IT_WORKS.md §8) — no money
// columns here, so no lakh/crore numFmt is needed.
const COLUMNS = [
    { header: 'Organization', key: 'organization', width: 25 },
    { header: 'Grievance No.', key: 'grievanceNo', width: 16 },
    { header: 'Subject', key: 'subject', width: 32 },
    { header: 'Category', key: 'category', width: 20 },
    { header: 'Priority', key: 'priority', width: 12 },
    { header: 'Status', key: 'status', width: 16 },
    { header: 'Raised By', key: 'raisedBy', width: 22 },
    { header: 'Raised On', key: 'raisedOn', width: 14 },
    { header: 'Assigned To', key: 'assignedTo', width: 22 },
    // Never populated for a confidential row — see the caller's own guard, not just this file.
    { header: 'Against Employee', key: 'against', width: 22 },
    { header: 'SLA State', key: 'slaState', width: 18 },
    { header: 'Resolve Due', key: 'resolveDue', width: 14 },
    { header: 'Resolution', key: 'resolution', width: 20 },
    { header: 'Resolved On', key: 'resolvedOn', width: 14 },
    { header: 'Confidential', key: 'confidential', width: 12 },
];

/**
 * @param {Array} rows - Grievance rows (plain objects, from the SAME aggregation `/list` uses)
 * @param {Record<string,string>} orgNameById
 * @param {Record<string,string>} employeeNameById - resolves assignedTo/againstEmployee ids
 * @param {Record<string,string>} categoryLabelById - {code: label}
 * @param {string} orgName - branding header / filename source
 */
export const buildGrievanceExportWorkbook = ({ rows = [], orgNameById = {}, employeeNameById = {}, categoryLabelById = {}, orgName = "Organization" }) => {
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet("Grievances");

    worksheet.columns = COLUMNS.map(col => ({ key: col.key, width: col.width }));
    const colCount = COLUMNS.length;

    const brandRow = worksheet.addRow([orgName]);
    brandRow.font = { bold: true, size: 16, color: { argb: 'FF1E3A8A' } };
    worksheet.mergeCells(brandRow.number, 1, brandRow.number, colCount);

    const metaRow = worksheet.addRow([`Grievances - ${orgName} | Generated on: ${_fmtGeneratedOn()}`]);
    metaRow.font = { italic: true, size: 10, color: { argb: 'FF6B7280' } };
    worksheet.mergeCells(metaRow.number, 1, metaRow.number, colCount);

    worksheet.addRow([]);

    const headerRow = worksheet.addRow(COLUMNS.map(col => col.header));
    headerRow.eachCell((cell) => {
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2563EB' } };
        cell.alignment = { horizontal: 'center' };
    });

    // Org-then-employee sort for a multi-org export (EXCEL_EXPORT_HOW_IT_WORKS.md §8 lesson).
    const sorted = [...rows].sort((a, b) => {
        const orgA = orgNameById[String(a.organizationID || "")] || "";
        const orgB = orgNameById[String(b.organizationID || "")] || "";
        if (orgA !== orgB) return orgA.localeCompare(orgB);
        return (a.raisedByNameSnapshot || "").localeCompare(b.raisedByNameSnapshot || "");
    });

    sorted.forEach((r) => {
        const confidential = !!r.isConfidential;
        worksheet.addRow({
            organization: orgNameById[String(r.organizationID || "")] || "",
            grievanceNo: r.grievanceNo,
            subject: r.subject,
            category: categoryLabelById[r.categoryCode] || r.categoryCode,
            priority: r.priority,
            status: String(r.status || "").replace(/_/g, " "),
            raisedBy: r.raisedByNameSnapshot || "",
            raisedOn: fmtDateDDMMYYYY(r.createdAt),
            assignedTo: r.assignedTo ? (employeeNameById[String(r.assignedTo)] || "") : "",
            // Never for a confidential case — GRIEVANCE_MODULE_PLAN.md §4.3, the single highest-
            // severity thing to verify on this export.
            against: confidential ? "" : (r.againstEmployee ? (employeeNameById[String(r.againstEmployee)] || "") : ""),
            slaState: r._slaState || "",
            resolveDue: fmtDateDDMMYYYY(r.resolveDueAt),
            resolution: r.resolutionCode || "",
            resolvedOn: fmtDateDDMMYYYY(r.resolvedAt),
            confidential: confidential ? "Yes" : "No",
        });
    });

    const footerRow = worksheet.addRow([`Total: ${sorted.length} grievance(s)`]);
    footerRow.font = { italic: true, size: 9, color: { argb: 'FF9CA3AF' } };

    return workbook;
};
