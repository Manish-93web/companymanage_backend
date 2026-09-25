import ExcelJS from "exceljs";

const normalizeSetName = (name) => (name || '').trim().replace(/\s+/g, ' ').toLowerCase();
const isBasicPayName = (name) => /^basic\s*pay$/i.test(name || "");
const resolveBasicPay = (sal) => {
    const lines = sal?.salarySets || [];
    const basicLines = lines.filter(l => isBasicPayName(l.set?.name));
    if (basicLines.length) return basicLines.reduce((sum, l) => sum + (Number(l.amount) || 0), 0);
    return Number(sal?.basicpay) || 0;
};
const getAmount = (setList, name) => setList
    .filter(it => normalizeSetName(it.set?.name) === normalizeSetName(name))
    .reduce((sum, it) => sum + (Number(it.amount) || 0), 0);

/**
 * Server-side twin of DigitalBrandAI.Hrms.Frontend/src/pages/shared/SalariesPage.jsx's handleHRExport
 * ("Detailed Salary Report") — same grouped headers (General Information / Earnings /
 * Deductions / Payout), statutory-deduction columns and TOTAL row, so a server-generated file
 * and the client-side fallback (used when this endpoint is unreachable) look identical to
 * whoever opens them. This is the ONE shared shape for every caller — Admin and HR/Owner both
 * get this report, only the underlying data/org-scope differs. Keep the two in sync by hand;
 * they live in separate repos with no shared build step.
 *
 * @param {Array} salaries - populated Salary docs (employee.{organizationID.name, firstname,
 *   lastname, empCode, designation.name, department.name}, salarySets[].set.{name,type},
 *   statutoryDeductions[].{label,monthly}, basicpay, totalSalary, bonuses, netpay)
 * @param {string} orgName - branding header org name / fallback "Organization" column value
 * @returns {ExcelJS.Workbook}
 */
export const buildDetailedSalaryWorkbook = ({ salaries = [], orgName = "DigitalBrandAI HRMS" }) => {
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet('Salary Report');

    // Group-wide export (no specific org picked): sort by org so the sheet reads company by
    // company instead of interleaving rows in whatever order the query happened to return them.
    const sorted = [...salaries].sort((a, b) => {
        const orgA = a.employee?.organizationID?.name || a.organizationID?.name || "";
        const orgB = b.employee?.organizationID?.name || b.organizationID?.name || "";
        return orgA.localeCompare(orgB) || `${a.employee?.firstname || ""} ${a.employee?.lastname || ""}`.localeCompare(`${b.employee?.firstname || ""} ${b.employee?.lastname || ""}`);
    });

    // isActive defaults true on the model, so undefined (older/lean-selected docs) still counts
    // as active — only an explicit false (deactivated) excludes a component from the sheet.
    const earningSetNames = new Map(), deductionSetNames = new Map();
    salaries.forEach(sal => {
        (Array.isArray(sal.salarySets) ? sal.salarySets : []).forEach(it => {
            if (!it.set?.name || it.set?.isActive === false) return;
            const key = normalizeSetName(it.set.name);
            if (it.set?.type === 'Earning' && !isBasicPayName(it.set.name)) earningSetNames.set(key, it.set.name);
            if (it.set?.type === 'Deduction') deductionSetNames.set(key, it.set.name);
        });
    });
    const uniqueEarnings = Array.from(earningSetNames.values()).sort();
    const uniqueDeductions = Array.from(deductionSetNames.values()).sort();
    const statutoryLabels = [...new Set(salaries.flatMap(s => (s.statutoryDeductions || []).map(d => d.label)))].sort();

    const baseHeaders = ["Organization", "Employee Name", "Emp Code", "Designation", "Department", "Basic Pay", "Total Salary"];
    const earningHeaders = [...uniqueEarnings, "Total Earnings"];
    const deductionHeaders = [...uniqueDeductions, ...statutoryLabels.map(l => `${l} (Payroll)`), "Total Deductions"];
    const finalHeaders = [...baseHeaders, ...earningHeaders, ...deductionHeaders, "Net Pay"];

    // Branding block (rows 1-2) — mirrors writeBrandingHeader's no-period shape exactly, since
    // the group-header row below hardcodes row 4 the same way the frontend does.
    const now = new Date();
    const generatedOn = `${now.toLocaleDateString('en-GB')} ${now.toLocaleTimeString('en-US', { hour12: true })}`;
    const brandRow = worksheet.addRow([orgName || 'Detailed Salary Report']);
    brandRow.font = { bold: true, size: 16, color: { argb: 'FF1E3A8A' } };
    worksheet.mergeCells(brandRow.number, 1, brandRow.number, finalHeaders.length);
    const metaRow = worksheet.addRow([`Detailed Salary Report${orgName ? ` - ${orgName}` : ''} | Generated on: ${generatedOn}`]);
    metaRow.font = { italic: true, size: 10, color: { argb: 'FF6B7280' } };
    worksheet.mergeCells(metaRow.number, 1, metaRow.number, finalHeaders.length);
    worksheet.addRow([]);

    const groupHeaders = new Array(finalHeaders.length).fill("");
    groupHeaders[0] = "GENERAL INFORMATION";
    groupHeaders[baseHeaders.length] = "EARNINGS";
    groupHeaders[baseHeaders.length + earningHeaders.length] = "DEDUCTIONS";
    groupHeaders[finalHeaders.length - 1] = "PAYOUT";
    const groupHeaderRow = worksheet.addRow(groupHeaders);
    groupHeaderRow.font = { bold: true, color: { argb: 'FFFFFF' } };
    groupHeaderRow.height = 25;
    const styleHeader = (cell, color) => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: color } };
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
    };
    worksheet.mergeCells(4, 1, 4, baseHeaders.length);
    for (let i = 1; i <= baseHeaders.length; i++) styleHeader(groupHeaderRow.getCell(i), '475569');
    worksheet.mergeCells(4, baseHeaders.length + 1, 4, baseHeaders.length + earningHeaders.length);
    for (let i = baseHeaders.length + 1; i <= baseHeaders.length + earningHeaders.length; i++) styleHeader(groupHeaderRow.getCell(i), '16A34A');
    worksheet.mergeCells(4, baseHeaders.length + earningHeaders.length + 1, 4, baseHeaders.length + earningHeaders.length + deductionHeaders.length);
    for (let i = baseHeaders.length + earningHeaders.length + 1; i <= baseHeaders.length + earningHeaders.length + deductionHeaders.length; i++) styleHeader(groupHeaderRow.getCell(i), 'DC2626');
    styleHeader(groupHeaderRow.getCell(finalHeaders.length), '1E3A8A');

    const headerRow = worksheet.addRow(finalHeaders);
    headerRow.font = { bold: true, size: 10 };
    headerRow.height = 20;
    headerRow.eachCell((cell) => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'F1F5F9' } };
        cell.border = { top: { style: 'thin' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        cell.alignment = { horizontal: 'center', vertical: 'middle' };
        cell.font = { color: { argb: '000000' }, bold: true };
    });

    const columnTotals = new Array(finalHeaders.length).fill(0);
    sorted.forEach(sal => {
        const salarySets = Array.isArray(sal.salarySets) ? sal.salarySets : [];
        const earnings = salarySets.filter(it => it.set?.type === 'Earning' && !isBasicPayName(it.set?.name));
        const deductions = salarySets.filter(it => it.set?.type === 'Deduction');
        const tEarnings = earnings.reduce((sum, it) => sum + (Number(it.amount) || 0), 0);
        const statutory = Array.isArray(sal.statutoryDeductions) ? sal.statutoryDeductions : [];
        const tStatutory = statutory.reduce((sum, d) => sum + (Number(d.monthly) || 0), 0);
        const tDeductions = deductions.reduce((sum, it) => sum + (Number(it.amount) || 0), 0) + tStatutory;
        const rowData = [
            sal.employee?.organizationID?.name || orgName,
            `${sal.employee?.firstname || ""}${sal.employee?.lastname ? ' ' + sal.employee.lastname : ''}`.trim(),
            sal.employee?.empCode || "N/A",
            sal.employee?.designation?.name || "N/A",
            sal.employee?.department?.name || "N/A",
            resolveBasicPay(sal),
            sal.totalSalary ? Number(sal.totalSalary) : (Number(sal.basicpay) || 0) + (Number(sal.bonuses) || 0),
            ...uniqueEarnings.map(name => getAmount(earnings, name)),
            tEarnings,
            ...uniqueDeductions.map(name => getAmount(deductions, name)),
            ...statutoryLabels.map(label => Number(statutory.find(d => d.label === label)?.monthly) || 0),
            tDeductions,
            Number(sal.netpay) || 0,
        ];
        rowData.forEach((v, i) => { if (i >= 5) columnTotals[i] += Number(v) || 0; });
        const row = worksheet.addRow(rowData);
        row.eachCell((cell, colIdx) => {
            cell.border = { top: { style: 'thin', color: { argb: 'E2E8F0' } }, left: { style: 'thin', color: { argb: 'E2E8F0' } }, bottom: { style: 'thin', color: { argb: 'E2E8F0' } }, right: { style: 'thin', color: { argb: 'E2E8F0' } } };
            const header = finalHeaders[colIdx - 1];
            if (colIdx <= 5) cell.alignment = { horizontal: 'left' };
            else { cell.numFmt = '#,##0.00'; cell.alignment = { horizontal: 'right' }; }
            if (header === "Net Pay" || header === "Total Salary") { cell.font = { bold: true }; cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'F8FAFC' } }; }
        });
    });

    const totalRowData = new Array(finalHeaders.length).fill("");
    totalRowData[0] = "TOTAL";
    for (let i = 5; i < finalHeaders.length; i++) totalRowData[i] = columnTotals[i];
    const totalRow = worksheet.addRow(totalRowData);
    totalRow.height = 22;
    totalRow.eachCell({ includeEmpty: true }, (cell, colIdx) => {
        cell.font = { bold: true };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'E2E8F0' } };
        cell.border = { top: { style: 'double' }, left: { style: 'thin' }, bottom: { style: 'thin' }, right: { style: 'thin' } };
        if (colIdx <= 5) cell.alignment = { horizontal: 'left', vertical: 'middle' };
        else { cell.numFmt = '#,##0.00'; cell.alignment = { horizontal: 'right', vertical: 'middle' }; }
    });

    worksheet.columns.forEach((col) => {
        let maxLength = 0;
        col.eachCell({ includeEmpty: true }, (cell, rowNumber) => {
            if (rowNumber <= 4) return;
            const rendered = typeof cell.value === 'number'
                ? cell.value.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
                : (cell.value ? String(cell.value) : "");
            if (rendered.length > maxLength) maxLength = rendered.length;
        });
        col.width = Math.min(Math.max(maxLength + 2, 10), 35);
    });

    worksheet.addRow([]);
    const footerRow = worksheet.addRow(['Report generated by DigitalBrandAI HRMS | Powered by DigitalBrandAI']);
    footerRow.font = { italic: true, size: 9, color: { argb: '94A3B8' } };

    return workbook;
};
