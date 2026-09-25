import ExcelJS from "exceljs";

const _fmtGeneratedOn = () => {
    const now = new Date();
    const date = now.toLocaleDateString('en-GB');                  // DD/MM/YYYY
    const time = now.toLocaleTimeString('en-US', { hour12: true }); // h:mm:ss AM/PM
    return `${date} ${time}`;
};

// S.No / Organization / Employee Code / ... — Organization sits right after S.No per the
// standing export standard (feedback_excel_export_standard), NOT after Designation where the
// client-side EmployeesPage.jsx handleExport used to put it; both were moved together so the
// server file and the client fallback stay visually identical.
const COLUMNS = [
    { header: 'S.No', key: 's_no', width: 10 },
    { header: 'Organization', key: 'organization', width: 25 },
    { header: 'Employee Code', key: 'empCode', width: 15 },
    { header: 'First Name', key: 'firstname', width: 20 },
    { header: 'Last Name', key: 'lastname', width: 20 },
    { header: 'Email', key: 'email', width: 30 },
    { header: 'Contact', key: 'contact', width: 15 },
    { header: 'Department', key: 'department', width: 20 },
    { header: 'Designation', key: 'designation', width: 20 },
    { header: 'Joining Date', key: 'joiningDate', width: 15 },
    { header: 'Status', key: 'status', width: 15 },
    { header: 'Employment Type', key: 'employmentType', width: 18 },
    { header: 'Payroll Applicable', key: 'payrollApplicable', width: 18 },
    { header: 'Bank Name', key: 'bankName', width: 20 },
    { header: 'Account Number', key: 'bankAccountNumber', width: 20 },
    { header: 'PAN Number', key: 'panNumber', width: 15 },
    { header: 'UAN', key: 'uanNumber', width: 15 },
];

const _fmtDateDDMMYYYY = (d) => {
    if (!d) return null;
    const date = new Date(d);
    if (Number.isNaN(date.getTime())) return null;
    return `${String(date.getDate()).padStart(2, '0')}/${String(date.getMonth() + 1).padStart(2, '0')}/${date.getFullYear()}`;
};

/**
 * Server-side twin of DigitalBrandAI.Hrms.Frontend/src/pages/shared/EmployeesPage.jsx's handleExport —
 * a flat directory sheet built on the generic `exportToExcel` shape (branding header, single
 * blue-600 header row, no grouped headers/totals — this is not a money report). Kept visually
 * identical to the client-side fallback by hand (separate repos, no shared build step): same
 * branding block (org name bold 16 blue, meta line italic gray, both left-aligned), same
 * header-row styling (bold white on blue-600 FF2563EB, centered), same "Powered by DigitalBrandAI"
 * footer, same borders on the data-table region only.
 *
 * @param {Array} employees - populated/lean Employee docs (department.name, designation.name,
 *   organizationID.name, empCode, firstname, lastname, email, contactnumber, joiningDate,
 *   status, employmentType, payrollApplicable, bankName, bankAccountNumber, panNumber,
 *   uanNumber) — already masked/redacted by the caller.
 * @param {string} orgName - branding header org name / filename source
 * @returns {ExcelJS.Workbook}
 */
export const buildEmployeesWorkbook = ({ employees = [], orgName = "DigitalBrandAI HRMS" }) => {
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet("Employees");

    // Group-wide export (no specific org picked): sort by org so the sheet reads company by
    // company instead of interleaving rows in whatever order the query happened to return them.
    const sorted = [...employees].sort((a, b) => {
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

    const metaRow = worksheet.addRow([`Detailed Employees - ${orgName} | Generated on: ${_fmtGeneratedOn()}`]);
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

    sorted.forEach((emp, index) => {
        worksheet.addRow({
            s_no: index + 1,
            organization: emp.organizationID?.name || "N/A",
            empCode: emp.empCode || "N/A",
            firstname: emp.firstname || "",
            lastname: emp.lastname || "",
            email: emp.email || "",
            contact: emp.contactnumber || "",
            department: emp.department?.name || "N/A",
            designation: emp.designation?.name || "N/A",
            joiningDate: _fmtDateDDMMYYYY(emp.joiningDate) || "N/A",
            status: emp.status || "Active",
            // Mirrors the server's own reading, same as the client-side fallback: employmentType
            // has a schema default (an older record with the key absent genuinely IS Full-time);
            // payrollApplicable is only "No" when explicitly set false.
            employmentType: emp.employmentType || "Full-time",
            payrollApplicable: emp.payrollApplicable === false ? "No" : "Yes",
            bankName: emp.bankName || "N/A",
            bankAccountNumber: emp.bankAccountNumber || "N/A",
            panNumber: emp.panNumber || "N/A",
            uanNumber: emp.uanNumber || "N/A",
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
