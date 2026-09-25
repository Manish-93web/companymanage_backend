import ExcelJS from "exceljs";

const _fmtGeneratedOn = () => {
    const now = new Date();
    const date = now.toLocaleDateString('en-GB');                  // DD/MM/YYYY
    const time = now.toLocaleTimeString('en-US', { hour12: true }); // h:mm:ss AM/PM
    return `${date} ${time}`;
};

const _pad = (n) => (n < 10 ? `0${n}` : `${n}`);

export const fmtDateDDMMYYYY = (d) => {
    if (!d) return "";
    const date = new Date(d);
    if (Number.isNaN(date.getTime())) return "";
    return `${_pad(date.getDate())}/${_pad(date.getMonth() + 1)}/${date.getFullYear()}`;
};

// Check-in/check-out are real captured moments (not pure calendar dates), so unlike
// fmtDateDDMMYYYY above this must NOT read the host's local clock — a production host
// running UTC (see utils/istDate.js's own header comment) would render every visit's
// time up to 5.5 hours off, and around a day boundary the wrong calendar day too. The
// frontend's identical-looking formatter (commonhandler.js) gets away with raw
// getHours()/getDate() because it runs in the reviewer's own IST-set browser; the
// server has no such guarantee, so it renders explicitly in Asia/Kolkata instead.
const _istDateTimeParts = (date) => {
    const parts = {};
    new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Kolkata',
        day: '2-digit', month: '2-digit', year: 'numeric',
        hour: '2-digit', minute: '2-digit', hour12: true,
    }).formatToParts(date).forEach(p => { parts[p.type] = p.value; });
    return parts;
};

const _fmtDateTimeDDMMYYYYatHHMM = (d) => {
    if (!d) return "";
    const date = new Date(d);
    if (Number.isNaN(date.getTime())) return "";
    const p = _istDateTimeParts(date);
    return `${p.day}/${p.month}/${p.year} at ${p.hour}:${p.minute} ${(p.dayPeriod || "").toUpperCase()}`;
};

const _empName = (emp) => emp ? `${emp.firstname || ""} ${emp.lastname || ""}`.trim() : "";

const _clientsLabel = (visit) => {
    if (visit?.clients?.length) {
        return visit.clients.map(c => c.name || c.clientLocationID?.name || "—").join(", ");
    }
    return visit?.clientLocationID?.name || "—";
};

// Same 16 columns, same order, as VisitReports.jsx's own handleExport / clientsLabel
// (components/common/VisitDetail.jsx) on the frontend.
const COLUMNS = [
    { header: 'S.No', key: 'sno', width: 8 },
    { header: 'Organization', key: 'organization', width: 25 },
    { header: 'Employee', key: 'employee', width: 25 },
    { header: 'Emp Code', key: 'empCode', width: 14 },
    { header: 'Client(s)', key: 'clients', width: 28 },
    { header: 'Source', key: 'source', width: 15 },
    { header: 'Check-in', key: 'checkIn', width: 20 },
    { header: 'Check-in Address', key: 'checkInAddress', width: 32 },
    { header: 'Check-out', key: 'checkOut', width: 20 },
    { header: 'Check-out Address', key: 'checkOutAddress', width: 32 },
    { header: 'Duration (min)', key: 'duration', width: 14 },
    { header: 'Status', key: 'status', width: 18 },
    { header: 'Auto-Flagged', key: 'flagged', width: 14 },
    { header: 'Remark', key: 'remark', width: 32 },
    { header: 'Reviewer Comment', key: 'reviewerComment', width: 28 },
    { header: 'Routed To', key: 'routedTo', width: 22 },
];

/**
 * Server-side twin of DigitalBrandAI.Hrms.Frontend/src/pages/Manager/VisitReports.jsx's
 * handleExport — kept visually identical by hand (separate repos, no shared build
 * step): same columns/order, same branding block (org name bold 16 blue, meta line
 * italic gray, optional period line, all left-aligned), same header-row styling
 * (bold white on blue-600 FF2563EB, centered), same "Powered by DigitalBrandAI" footer, same
 * borders on the data-table region only.
 *
 * `employeeID.organizationID` on each visit is populated as a raw id (not a name) —
 * same shape GetVisitReports returns to the frontend's own orgNameById lookup — so
 * the Organization column here is resolved the same way, via the caller-supplied map.
 *
 * @param {Array} visits - populated VisitSchedule docs (employeeID, clientLocationID,
 *   clients.clientLocationID, assignedApproverID)
 * @param {Record<string,string>} orgNameById - {organizationID: name}
 * @param {string} orgName - branding header org name / filename source
 * @param {string} period - optional "DD/MM/YYYY - DD/MM/YYYY" label
 * @returns {ExcelJS.Workbook}
 */
export const buildVisitReportsWorkbook = ({ visits = [], orgNameById = {}, orgName = "Organization", period = "" }) => {
    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet("Visit Reports");

    worksheet.columns = COLUMNS.map(col => ({ key: col.key, width: col.width }));
    const colCount = COLUMNS.length;

    const brandRow = worksheet.addRow([orgName]);
    brandRow.font = { bold: true, size: 16, color: { argb: 'FF1E3A8A' } };
    brandRow.alignment = { horizontal: 'left' };
    worksheet.mergeCells(brandRow.number, 1, brandRow.number, colCount);

    const metaRow = worksheet.addRow([`Field Visit Reports - ${orgName} | Generated on: ${_fmtGeneratedOn()}`]);
    metaRow.font = { italic: true, size: 10, color: { argb: 'FF6B7280' } };
    metaRow.alignment = { horizontal: 'left' };
    worksheet.mergeCells(metaRow.number, 1, metaRow.number, colCount);

    if (period) {
        const periodRow = worksheet.addRow([`Period: ${period}`]);
        periodRow.font = { bold: true, size: 11, color: { argb: 'FF374151' } };
        periodRow.alignment = { horizontal: 'left' };
        worksheet.mergeCells(periodRow.number, 1, periodRow.number, colCount);
    }

    worksheet.addRow([]);

    const headerRow = worksheet.addRow(COLUMNS.map(col => col.header));
    headerRow.eachCell((cell) => {
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2563EB' } };
        cell.alignment = { horizontal: 'center' };
    });

    visits.forEach((v, index) => {
        worksheet.addRow({
            sno: index + 1,
            organization: orgNameById[String(v.employeeID?.organizationID || "")] || "",
            employee: _empName(v.employeeID),
            empCode: v.employeeID?.empCode || "",
            clients: _clientsLabel(v),
            source: v.source === "Self-Initiated" ? "Self-Initiated" : "Scheduled",
            checkIn: v.checkIn?.time ? _fmtDateTimeDDMMYYYYatHHMM(v.checkIn.time) : "",
            checkInAddress: v.checkIn?.address || "",
            checkOut: v.checkOut?.time ? _fmtDateTimeDDMMYYYYatHHMM(v.checkOut.time) : "",
            checkOutAddress: v.checkOut?.address || "",
            duration: v.durationMinutes != null ? v.durationMinutes : "",
            status: v.status === "Visit-Started" ? "In Progress" : (v.verificationStatus || ""),
            flagged: v.autoFlagged ? "Yes" : "No",
            remark: v.visitNotes || v.checkOut?.notes || "",
            reviewerComment: v.verifierComment || "",
            routedTo: v.assignedApproverID ? _empName(v.assignedApproverID) : "",
        });
    });
    const lastDataRowNo = worksheet.rowCount;

    worksheet.addRow([]);
    const footerRow = worksheet.addRow(['Powered by DigitalBrandAI']);
    footerRow.font = { italic: true, size: 10, color: { argb: 'FF6B7280' } };
    footerRow.getCell(1).alignment = { horizontal: 'left' };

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
