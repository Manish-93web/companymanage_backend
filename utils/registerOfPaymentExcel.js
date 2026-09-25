import ExcelJS from "exceljs";

/**
 * Server-side twin of DigitalBrandAI.Hrms.Frontend/src/utils/excelExport.js's exportRegisterOfPayment —
 * same column layout, grouped headers, TOTAL row and Indian (lakh/crore) number format, so a
 * server-generated file and the client-side fallback (used when this endpoint is unreachable)
 * look identical to whoever opens them. Keep the two in sync by hand; they live in separate
 * repos with no shared build step.
 *
 * @param {Array} data - one plain object per employee row, keyed exactly like the frontend's
 *   rowData (sno, org_name, code, name, desig, esi, uan, doj, w_days, w_off, hld, leaves,
 *   paid_days, earn_<name>, ot_hrs?, ot_pay?, extra_pay, incentive, total_earn, ded_<name>,
 *   loan_ded, other_ded, total_ded, net_pay, signature)
 * @param {string[]} earnings - dynamic earning component names
 * @param {string[]} deductions - dynamic deduction component names
 * @param {{name:string, address:string}} orgDetails
 * @param {string} wagePeriod - e.g. "August-2026"
 * @param {boolean} otEnabled
 * @returns {ExcelJS.Workbook}
 */
export const buildRegisterOfPaymentWorkbook = ({
    data = [],
    earnings = [],
    deductions = [],
    orgDetails = {},
    wagePeriod = "",
    otEnabled = false,
}) => {
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet("Register of Payment");

    const INR_FMT = "#,##,##0.00";

    const staticCols = [
        { header: "S No.", key: "sno", width: 6 },
        { header: "Organization", key: "org_name", width: 30 },
        { header: "Code", key: "code", width: 10 },
        { header: "Name of Employees", key: "name", width: 25 },
        { header: "Desig.", key: "desig", width: 15 },
        { header: "ESI No.", key: "esi", width: 15 },
        { header: "UAN NO.", key: "uan", width: 15 },
        { header: "DOJ", key: "doj", width: 12 },
        { header: "W. DAYS", key: "w_days", width: 8 },
        { header: "W. OFF", key: "w_off", width: 8 },
        { header: "HLD", key: "hld", width: 8 },
        { header: "Leaves", key: "leaves", width: 8 },
        { header: "Paid Days", key: "paid_days", width: 10 },
    ];

    const earningCols = earnings.map(name => ({ header: name.toUpperCase(), key: `earn_${name}`, width: 14, style: { numFmt: INR_FMT } }));

    const calculationEarnCols = [
        ...(otEnabled ? [
            { header: "OT HRS", key: "ot_hrs", width: 10, style: { numFmt: "0.00" } },
            { header: "OT PAY", key: "ot_pay", width: 12, style: { numFmt: INR_FMT } },
        ] : []),
        { header: "WO/HOL PAY", key: "extra_pay", width: 14, style: { numFmt: INR_FMT } },
        { header: "INCENTIVE", key: "incentive", width: 12, style: { numFmt: INR_FMT } },
    ];

    const totalEarnCol = { header: "TOTAL EARNINGS", key: "total_earn", width: 16, style: { font: { bold: true }, numFmt: INR_FMT } };

    const deductionCols = deductions.map(name => ({ header: name.toUpperCase(), key: `ded_${name}`, width: 14, style: { numFmt: INR_FMT } }));
    const loanCol = { header: "LOAN", key: "loan_ded", width: 12, style: { numFmt: INR_FMT } };
    const otherDedCol = { header: "LATE PENALTY", key: "other_ded", width: 14, style: { numFmt: INR_FMT } };
    const totalDedCol = { header: "TOTAL DEDUCTIONS", key: "total_ded", width: 16, style: { font: { bold: true }, numFmt: INR_FMT } };

    const netPayCol = { header: "NET PAYABLE", key: "net_pay", width: 18, style: { font: { bold: true }, numFmt: INR_FMT } };
    const signCol = { header: "SIGNATURES", key: "signature", width: 15 };

    const allColumns = [
        ...staticCols,
        ...earningCols,
        ...calculationEarnCols,
        totalEarnCol,
        ...deductionCols,
        loanCol,
        otherDedCol,
        totalDedCol,
        netPayCol,
        signCol,
    ];

    worksheet.columns = allColumns.map(col => ({
        key: col.key,
        width: col.width,
        style: col.style || {},
    }));

    const totalCols = allColumns.length;

    // --- TITLE & HEADERS ---
    const titleRow = worksheet.addRow(["REGISTER OF PAYMENT"]);
    titleRow.font = { bold: true, size: 18 };
    titleRow.height = 30;
    titleRow.alignment = { horizontal: "center", vertical: "middle" };
    worksheet.mergeCells(1, 1, 1, totalCols);

    const orgNameRow = worksheet.addRow([`Name of the Establishment :- ${orgDetails.name || "N/A"}`]);
    orgNameRow.font = { bold: true, size: 12 };
    orgNameRow.height = 25;
    orgNameRow.alignment = { vertical: "middle" };
    worksheet.mergeCells(2, 1, 2, Math.max(7, totalCols - 5));

    const wagePeriodCell = orgNameRow.getCell(totalCols - 4);
    wagePeriodCell.value = `Wage Period:- ${wagePeriod}`;
    wagePeriodCell.font = { bold: true, size: 12 };
    wagePeriodCell.alignment = { horizontal: "right", vertical: "middle" };
    worksheet.mergeCells(2, totalCols - 4, 3, totalCols);

    const addrRow = worksheet.addRow([orgDetails.address || ""]);
    addrRow.height = 20;
    addrRow.alignment = { vertical: "middle" };
    worksheet.mergeCells(3, 1, 3, Math.max(7, totalCols - 5));

    worksheet.addRow([]);

    const groupRow = worksheet.getRow(5);
    const subRow = worksheet.getRow(6);
    groupRow.height = 35;
    subRow.height = 35;

    let currentCol = 1;

    staticCols.forEach((col, i) => {
        const cell = groupRow.getCell(currentCol + i);
        cell.value = col.header.toUpperCase();
        worksheet.mergeCells(5, currentCol + i, 6, currentCol + i);
    });
    currentCol += staticCols.length;

    const earnStart = currentCol;
    const earnGroupCell = groupRow.getCell(earnStart);
    earnGroupCell.value = "AMOUNT PAYABLE (EARNINGS)";
    const earnCount = earningCols.length + calculationEarnCols.length + 1;
    worksheet.mergeCells(5, earnStart, 5, earnStart + earnCount - 1);

    earningCols.forEach((col, i) => {
        subRow.getCell(earnStart + i).value = col.header;
    });
    calculationEarnCols.forEach((col, i) => {
        subRow.getCell(earnStart + earningCols.length + i).value = col.header;
    });
    subRow.getCell(earnStart + earningCols.length + calculationEarnCols.length).value = "TOTAL EARNINGS";
    currentCol += earnCount;

    const dedStart = currentCol;
    const dedGroupCell = groupRow.getCell(dedStart);
    dedGroupCell.value = "DEDUCTIONS";
    const dedCount = deductionCols.length + 3;
    worksheet.mergeCells(5, dedStart, 5, dedStart + dedCount - 1);

    deductionCols.forEach((col, i) => {
        subRow.getCell(dedStart + i).value = col.header;
    });
    subRow.getCell(dedStart + deductionCols.length).value = "LOAN";
    subRow.getCell(dedStart + deductionCols.length + 1).value = "LATE PENALTY";
    subRow.getCell(dedStart + deductionCols.length + 2).value = "TOTAL DEDUCTION";
    currentCol += dedCount;

    const netCell = groupRow.getCell(currentCol);
    netCell.value = "NET PAYABLE";
    worksheet.mergeCells(5, currentCol, 6, currentCol);

    const signCell = groupRow.getCell(currentCol + 1);
    signCell.value = "SIGNATURES";
    worksheet.mergeCells(5, currentCol + 1, 6, currentCol + 1);

    [groupRow, subRow].forEach(row => {
        row.eachCell(cell => {
            cell.font = { bold: true, size: 10 };
            cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
            cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFDE6D2" } };
            cell.border = {
                top: { style: "thin" }, left: { style: "thin" },
                bottom: { style: "thin" }, right: { style: "thin" },
            };
        });
    });

    // --- DATA ---
    data.forEach((item) => {
        const row = worksheet.addRow(item);
        row.height = 25;
        row.eachCell(cell => {
            cell.border = {
                top: { style: "thin" }, left: { style: "thin" },
                bottom: { style: "thin" }, right: { style: "thin" },
            };
            cell.alignment = { vertical: "middle", horizontal: typeof cell.value === "number" ? "right" : "left" };
        });
    });

    // --- TOTAL ROW ---
    if (data.length) {
        const summableCols = [
            ...earningCols,
            ...(otEnabled ? [calculationEarnCols.find(c => c.key === "ot_pay")] : []),
            calculationEarnCols.find(c => c.key === "extra_pay"),
            calculationEarnCols.find(c => c.key === "incentive"),
            totalEarnCol,
            ...deductionCols,
            loanCol,
            otherDedCol,
            totalDedCol,
            netPayCol,
        ].filter(Boolean);

        const totalRowData = {};
        summableCols.forEach(col => {
            totalRowData[col.key] = Math.round(data.reduce((s, r) => s + (Number(r[col.key]) || 0), 0) * 100) / 100;
        });
        const totalRow = worksheet.addRow(totalRowData);
        totalRow.height = 25;
        totalRow.getCell(1).value = "TOTAL";
        worksheet.mergeCells(totalRow.number, 1, totalRow.number, staticCols.length);
        totalRow.eachCell(cell => {
            cell.font = { bold: true };
            cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFDE6D2" } };
            cell.border = {
                top: { style: "thin" }, left: { style: "thin" },
                bottom: { style: "thin" }, right: { style: "thin" },
            };
            cell.alignment = { vertical: "middle", horizontal: typeof cell.value === "number" ? "right" : "center" };
        });
    }

    // --- FOOTER ---
    worksheet.addRow([]);
    const now = new Date();
    const dateStr = now.toLocaleDateString("en-GB");
    const timeStr = now.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: true });

    const timestampRow = worksheet.addRow([`Report Generated On: ${dateStr} ${timeStr}`]);
    timestampRow.font = { italic: true, size: 10, color: { argb: "FF666666" } };
    worksheet.mergeCells(timestampRow.number, 1, timestampRow.number, 5);

    const footerRow = worksheet.addRow(["Powered By DigitalBrandAI"]);
    footerRow.font = { bold: true, size: 11, color: { argb: "FF444444" } };
    footerRow.alignment = { horizontal: "right" };
    worksheet.mergeCells(footerRow.number, totalCols - 3, footerRow.number, totalCols);

    return workbook;
};
