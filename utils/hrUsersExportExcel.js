import ExcelJS from "exceljs";

const _fmtGeneratedOn = () => {
    const now = new Date();
    const date = now.toLocaleDateString('en-GB');                  // DD/MM/YYYY
    const time = now.toLocaleTimeString('en-US', { hour12: true }); // h:mm:ss AM/PM
    return `${date} ${time}`;
};

// Organization sits right after S.No per the standing export standard
// (feedback_excel_export_standard) — same convention buildEmployeesWorkbook uses.
const COLUMNS = [
    { header: 'S.No', key: 's_no', width: 10 },
    { header: 'Organization', key: 'organization', width: 25 },
    { header: 'First Name', key: 'firstname', width: 20 },
    { header: 'Last Name', key: 'lastname', width: 20 },
    { header: 'Email', key: 'email', width: 30 },
    { header: 'Contact', key: 'contact', width: 15 },
    { header: 'Role', key: 'role', width: 15 },
    { header: 'Status', key: 'status', width: 12 },
    { header: 'Verified', key: 'verified', width: 10 },
    { header: 'Permissions', key: 'permissions', width: 35 },
    { header: 'Created By', key: 'createdBy', width: 30 },
];

/**
 * Server-side twin of DigitalBrandAI.Hrms.Frontend/src/pages/Admin/HRUsersPage.jsx's handleExport —
 * a flat directory sheet on the same generic `exportToExcel` shape (branding header, single
 * blue-600 header row, no grouped headers/totals — this isn't a money report). Kept visually
 * identical to the client-side fallback by hand (separate repos, no shared build step).
 *
 * @param {Array} hrs - HumanResources docs (lean), each with organizationID.name,
 *   createdById.firstname/lastname, createdByType, and a `permissionRoles` array of role
 *   name strings already resolved by the caller (same shape HandleGetAllHR attaches).
 * @param {string} orgName - branding header org name / filename source
 */
export const buildHRUsersWorkbook = ({ hrs = [], orgName = "DigitalBrandAI HRMS" }) => {
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet("HR Users");

    // Group-wide export (no specific org picked): sort by org so the sheet reads company by
    // company instead of interleaving rows in whatever order the query happened to return them.
    const sorted = [...hrs].sort((a, b) => {
        const orgA = a.organizationID?.name || "";
        const orgB = b.organizationID?.name || "";
        return orgA.localeCompare(orgB) || `${a.firstname || ""} ${a.lastname || ""}`.localeCompare(`${b.firstname || ""} ${b.lastname || ""}`);
    });

    worksheet.columns = COLUMNS.map(col => ({ key: col.key, width: col.width }));
    const colCount = COLUMNS.length;

    // Branding header — Row 1 org name (bold 16, blue), Row 2 title/meta (italic 10, gray),
    // both left-aligned and merged across the table width.
    const brandRow = worksheet.addRow([orgName]);
    brandRow.font = { bold: true, size: 16, color: { argb: 'FF1E3A8A' } };
    brandRow.alignment = { horizontal: 'left' };
    worksheet.mergeCells(brandRow.number, 1, brandRow.number, colCount);

    const metaRow = worksheet.addRow([`Detailed HR Users - ${orgName} | Generated on: ${_fmtGeneratedOn()}`]);
    metaRow.font = { italic: true, size: 10, color: { argb: 'FF6B7280' } };
    metaRow.alignment = { horizontal: 'left' };
    worksheet.mergeCells(metaRow.number, 1, metaRow.number, colCount);

    worksheet.addRow([]);

    const headerRow = worksheet.addRow(COLUMNS.map(col => col.header));
    headerRow.eachCell((cell) => {
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2563EB' } };
        cell.alignment = { horizontal: 'center' };
    });

    sorted.forEach((hr, index) => {
        let createdBy = hr.createdByType === "Admin" ? "Admin" : "HR";
        if (hr.createdById && typeof hr.createdById === 'object') {
            createdBy += ` (${hr.createdById.firstname || ""}${hr.createdById.lastname ? ' ' + hr.createdById.lastname : ''})`;
        }
        worksheet.addRow({
            s_no: index + 1,
            organization: hr.organizationID?.name || "Not Linked",
            firstname: hr.firstname || "",
            lastname: hr.lastname || "",
            email: hr.email || "",
            contact: hr.contactnumber || "",
            role: hr.role || "HR",
            status: hr.status || "Active",
            verified: hr.isverified ? "Yes" : "No",
            permissions: (hr.permissionRoles || []).join(", ") || "—",
            createdBy,
        });
    });
    const lastDataRowNo = worksheet.rowCount;

    worksheet.addRow([]);
    const footerRow = worksheet.addRow(['Powered by DigitalBrandAI']);
    footerRow.font = { italic: true, size: 10, color: { argb: 'FF6B7280' } };
    footerRow.getCell(1).alignment = { horizontal: 'left' };

    // Borders only on the data-table region (header row → last data row).
    const headerRowNo = headerRow.number;
    worksheet.eachRow((row, rowNumber) => {
        if (rowNumber >= headerRowNo && rowNumber <= lastDataRowNo) {
            row.eachCell((cell) => {
                cell.border = {
                    top: { style: 'thin' }, left: { style: 'thin' },
                    bottom: { style: 'thin' }, right: { style: 'thin' },
                };
            });
        }
    });

    return workbook;
};
