// FALLBACK — the "Bulk Import" dialog now does this automatically. Uploading a raw
// greytHR "EmployeeSwipeDetails" export directly through the Bulk Import button on the
// Visit Reports page (AdminImportDialog.jsx entity="VisitReport") auto-detects the format
// and pairs swipes into visits client-side (DigitalBrandAI.Hrms.Frontend/src/utils/
// greytHRSwipeImport.js — same algorithm as this script) — no template, no script run,
// no engineer needed. This script now exists only for: reviewing the paired output
// offline before a live DB session, or a raw-export variant the browser auto-detector
// doesn't confidently recognize (its detection requires "Employee No" + "Swipe Date" +
// "In/Out" columns present — see detectSwipeExportHeaders in that util file).
//
// Converts BiggPocket's raw greytHR "EmployeeSwipeDetails" exports into the DigitalBrandAI
// "Bulk Import" template shape for VisitReport (headers: EmpCode/ClientName/
// CheckInDateTime/CheckOutDateTime/Remark/Outcome), producing a file that can still be
// uploaded through the same button (the dialog also accepts an already-paired template).
//
// Read-only, pure Excel-to-Excel — no DB connection, no employee-existence check. This
// script's only job is reshaping the swipe-per-row format into one row per visit; the
// generated file's EmpCode column is resolved against live Employee records LATER, when
// someone actually uploads it through the "Bulk Import" button on the Visit Reports page.
//
// Why no fuzzy name-matching (unlike scripts/buildBpfplAttendanceImportTemplate.js, which
// needed it for BiggPocket's attendance import): greytHR's "Employee No" column already
// carries BPFT0xx codes that match DigitalBrandAI's live empCode directly — confirmed via the
// BPFPL salary-import precedent (scripts/uploadBpfplSalaries.js matches BPFT* codes
// exactly, no fuzzy logic needed there either). Different problem than the attendance
// import, which had to bridge biometric device IDs that didn't align with empCode at all.
//
// Each source row is ONE swipe (In or Out) — a "visit" is a consecutive In->Out pair for
// the same employee. Swipes that don't pair cleanly (a stray Out with no preceding In, or
// a trailing unpaired In) are written to a separate "Needs Review" sheet instead of being
// silently dropped or given a fabricated checkout time.
//
// Usage:
//   node scripts/buildBiggPocketVisitImportTemplate.js <src1.xlsx> [src2.xlsx ...] [outPath.xlsx]
//   node scripts/buildBiggPocketVisitImportTemplate.js   (no args — defaults to the 4 known files)

import XLSX from "xlsx";
import path from "path";

const DEFAULT_SOURCES = [
    "C:/Users/DELL/Downloads/EmployeeSwipeDetails.xlsx",
    "C:/Users/DELL/Downloads/EmployeeSwipeDetails (1).xlsx",
    "C:/Users/DELL/Downloads/EmployeeSwipeDetails (2).xlsx",
    "C:/Users/DELL/Downloads/EmployeeSwipeDetails (3).xlsx",
];
const DEFAULT_OUT = "C:/Users/DELL/Downloads/BiggPocket_VisitReport_Import.xlsx";

const args = process.argv.slice(2);
const outPath = args.length && args[args.length - 1].toLowerCase().endsWith(".xlsx") && args.length > 1
    ? args.pop()
    : DEFAULT_OUT;
const sourcePaths = args.length ? args : DEFAULT_SOURCES;

// greytHR prints "25 Apr 2026 14:09:04" — parseable by `new Date()` in V8, but not
// spec-guaranteed, so normalise to an unambiguous "YYYY-MM-DD HH:MM:SS" for the output
// file (what the import dialog's own `new Date(row.CheckInDateTime)` will parse for sure).
const MONTHS = { Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06", Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12" };
const normalizeDateTime = (raw) => {
    const m = String(raw || "").trim().match(/^(\d{1,2})\s+(\w{3})\s+(\d{4})\s+(\d{2}):(\d{2}):(\d{2})$/);
    if (!m) return null;
    const [, dd, mon, yyyy, hh, mi, ss] = m;
    const mm = MONTHS[mon];
    if (!mm) return null;
    return `${yyyy}-${mm}-${dd.padStart(2, "0")} ${hh}:${mi}:${ss}`;
};

// Door/Address is a full reverse-geocoded string, e.g. "242, Goyla Dairy Road, Bharat
// Vandana Apartment, Sector 19 Dwarka, New Delhi, Delhi. 32 m from Sector 19 Park,
// Pin-110075 (India)" — the first 1-2 comma segments read as a plausible short client
// label; the rest is landmark/pincode noise not worth keeping in a "client name" cell.
const deriveClientName = (address) => {
    const segments = String(address || "").split(",").map(s => s.trim()).filter(Boolean);
    return segments.slice(0, 2).join(", ") || "Unknown location";
};

const readSwipeRows = (filePath) => {
    const wb = XLSX.readFile(filePath, { cellDates: false });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: "" });
    return rows.slice(1); // drop header row
};

const allSwipes = [];
for (const p of sourcePaths) {
    const rows = readSwipeRows(p);
    console.log(`${path.basename(p)}: ${rows.length} swipe rows`);
    for (const r of rows) {
        const [empNo, , , , swipeDate, address, inOut, , , , , , , , , remarks] = r;
        if (!empNo || !swipeDate || !inOut) continue;
        allSwipes.push({
            empCode: String(empNo).trim(),
            dateTime: normalizeDateTime(swipeDate),
            rawDateTime: swipeDate,
            address,
            inOut: String(inOut).trim(),
            remarks: remarks || "",
        });
    }
}

// Group by employee, sort chronologically (source files list newest-first).
const byEmployee = new Map();
for (const s of allSwipes) {
    if (!byEmployee.has(s.empCode)) byEmployee.set(s.empCode, []);
    byEmployee.get(s.empCode).push(s);
}
for (const swipes of byEmployee.values()) {
    swipes.sort((a, b) => new Date(a.dateTime || a.rawDateTime) - new Date(b.dateTime || b.rawDateTime));
}

const visitRows = [];
const needsReview = [];

for (const [empCode, swipes] of byEmployee) {
    let i = 0;
    while (i < swipes.length) {
        const cur = swipes[i];
        if (!cur.dateTime) {
            needsReview.push({ empCode, dateTime: cur.rawDateTime, inOut: cur.inOut, reason: "Unparseable date/time" });
            i++;
            continue;
        }
        if (cur.inOut === "In" && swipes[i + 1] && swipes[i + 1].inOut === "Out" && swipes[i + 1].dateTime) {
            const out = swipes[i + 1];
            visitRows.push({
                empCode,
                clientName: deriveClientName(cur.address),
                checkInDateTime: cur.dateTime,
                checkOutDateTime: out.dateTime,
                remark: cur.remarks || out.remarks || "",
                outcome: "",
                checkInAddress: cur.address || "",
                checkOutAddress: out.address || "",
            });
            i += 2;
        } else if (cur.inOut === "In") {
            // Trailing/unpaired In — no matching Out follows. Import as check-in-only
            // (valid per the template — CheckOutDateTime is optional) rather than
            // discarding real attendance evidence, but flag it so a human can decide.
            visitRows.push({
                empCode,
                clientName: deriveClientName(cur.address),
                checkInDateTime: cur.dateTime,
                checkOutDateTime: "",
                remark: cur.remarks || "",
                outcome: "",
                checkInAddress: cur.address || "",
                checkOutAddress: "",
            });
            needsReview.push({ empCode, dateTime: cur.dateTime, inOut: "In", reason: "No matching Out swipe — imported as check-in-only" });
            i++;
        } else {
            // A stray Out with no preceding In — nothing honest to construct a visit
            // from, so this one is review-only, not imported.
            needsReview.push({ empCode, dateTime: cur.dateTime, inOut: "Out", reason: "No preceding In swipe — not imported" });
            i++;
        }
    }
}

console.log(`\n${allSwipes.length} total swipes across ${byEmployee.size} employees`);
console.log(`${visitRows.length} visit rows generated (${visitRows.filter(v => v.checkOutDateTime).length} with a checkout, ${visitRows.filter(v => !v.checkOutDateTime).length} check-in-only)`);
console.log(`${needsReview.length} swipes flagged in the Needs Review sheet`);

// ── Write the output workbook ────────────────────────────────────────────────
const outWb = XLSX.utils.book_new();

const HEADERS = ["EmpCode", "ClientName", "CheckInDateTime", "CheckOutDateTime", "Remark", "Outcome", "CheckInAddress", "CheckOutAddress"];
const visitAOA = [HEADERS, ...visitRows.map(v => [v.empCode, v.clientName, v.checkInDateTime, v.checkOutDateTime, v.remark, v.outcome, v.checkInAddress, v.checkOutAddress])];
const visitWs = XLSX.utils.aoa_to_sheet(visitAOA);
XLSX.utils.book_append_sheet(outWb, visitWs, "VisitReports");

const reviewHeaders = ["EmpCode", "DateTime", "In/Out", "Reason"];
const reviewAOA = [reviewHeaders, ...needsReview.map(r => [r.empCode, r.dateTime, r.inOut, r.reason])];
const reviewWs = XLSX.utils.aoa_to_sheet(reviewAOA);
XLSX.utils.book_append_sheet(outWb, reviewWs, "Needs Review");

XLSX.writeFile(outWb, outPath);
console.log(`\nWritten: ${outPath}`);
console.log(`Upload the "VisitReports" sheet through the "Bulk Import" button on the Visit Reports page (VISIT_SCHEDULE_MANAGE permission required).`);
