/**
 * auditBpfplAttendanceImport.js — READ-ONLY audit of the generated
 * "June Attendance BPCL_HRMS_UPLOAD_READY.xlsx" against:
 *   (a) the live BPFPL employee roster (who's covered / who's missing)
 *   (b) the raw source file's own "Present" summary count per employee
 *       (independent cross-check that no punches were dropped/misaligned)
 *
 * No database writes.
 *   node scripts/auditBpfplAttendanceImport.js
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import XLSX from "xlsx";
import { Employee } from "../models/Employee.model.js";
import { Organization } from "../models/Organization.model.js";

dotenv.config();

const SRC_PATH = String.raw`C:\Users\DELL\Downloads\June Attendance BPCL.xlsx`;
const OUT_PATH = String.raw`C:\Users\DELL\Downloads\June Attendance BPCL_HRMS_UPLOAD_READY.xlsx`;

const normalizeName = (s) => String(s || "").replace(/[ ​]/g, " ").replace(/\s+/g, " ").trim().toLowerCase();

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log(`DB: ${mongoose.connection.name}\n`);

    const org = await Organization.findOne({ name: { $regex: /bigg ?pocket|bpfpl/i } }).select("name").lean();
    const employees = await Employee.find({ organizationID: org._id, status: "Active" })
        .select("firstname lastname empCode").lean();
    console.log(`BPFPL active employees in HRMS: ${employees.length}\n`);

    // ---- Re-parse raw source blocks (same logic as the converter) ----
    const wbSrc = XLSX.readFile(SRC_PATH, { cellDates: true });
    const wsSrc = wbSrc.Sheets[wbSrc.SheetNames[0]];
    const rowsSrc = XLSX.utils.sheet_to_json(wsSrc, { header: 1, raw: false, defval: "" });

    const blocks = [];
    for (let r = 0; r < rowsSrc.length; r++) {
        if (String(rowsSrc[r][0]).trim() === "EmpCode") {
            const valueRow = rowsSrc[r + 1] || [];
            const dayRow = rowsSrc[r + 2] || [];
            const arrivedRow = rowsSrc[r + 3] || [];
            const statusRow = rowsSrc[r + 7] || [];
            const rawName = valueRow[2];
            const headerPresentField = Number(valueRow[12]) || 0; // col M — NOT reliable, see below
            if (!rawName) continue;

            // Ground-truth count = number of days in the Status row literally marked "P"
            // (any variant, e.g. "POW"), used as an independent cross-check against the
            // generated file's non-blank-Arrived count for the same employee.
            let statusPCount = 0;
            const statusByDay = {};
            for (let c = 2; c < dayRow.length; c++) {
                const dayNum = parseInt(dayRow[c], 10);
                if (!dayNum) continue;
                const st = String(statusRow[c] || "").trim();
                statusByDay[dayNum] = st;
                if (st.includes("P")) statusPCount++;
            }
            blocks.push({ rawName, headerPresentField, statusPCount, statusByDay, arrivedRow, dayRow, rowStart: r + 1 });
            // No "r += 8" skip — see buildBpfplAttendanceImportTemplate.js note (a short block
            // anywhere can silently swallow the next marker with a fixed stride).
        }
    }
    console.log(`Source file blocks parsed: ${blocks.length}\n`);

    // ---- Which BPFPL employees have ZERO plausible block in the source at all? ----
    const blockNamesNorm = new Set(blocks.map(b => normalizeName(b.rawName)));
    const blockFirstTokens = new Map(); // firstToken -> [rawNames]
    blocks.forEach(b => {
        const tok = normalizeName(b.rawName).split(" ")[0];
        if (!blockFirstTokens.has(tok)) blockFirstTokens.set(tok, []);
        blockFirstTokens.get(tok).push(b.rawName);
    });

    const trulyMissing = [];
    for (const e of employees) {
        const full = normalizeName(`${e.firstname} ${e.lastname}`);
        const firstTok = normalizeName(e.firstname);
        const hasExact = blockNamesNorm.has(full);
        const hasFirstTokenCandidate = blockFirstTokens.has(firstTok);
        if (!hasExact && !hasFirstTokenCandidate) {
            trulyMissing.push(`${e.empCode} ${e.firstname} ${e.lastname}`);
        }
    }
    console.log(`BPFPL employees with NO name/first-name candidate anywhere in source file: ${trulyMissing.length}`);
    trulyMissing.forEach(n => console.log("   " + n));

    // ---- Cross-check the GENERATED upload-ready file's per-employee Present-day count
    //      against the source file's own "Present" summary column (independent integrity check) ----
    const wbOut = XLSX.readFile(OUT_PATH);
    const wsOut = wbOut.Sheets[wbOut.SheetNames[0]];
    const rowsOut = XLSX.utils.sheet_to_json(wsOut, { header: 1, raw: false, defval: "" });
    const idRow = rowsOut[0];
    const dataRows = rowsOut.slice(2);

    // empCode (row1 identifier) -> column index
    const empCols = [];
    for (let c = 2; c < idRow.length; c += 2) {
        if (idRow[c]) empCols.push({ empCode: idRow[c], col: c });
    }
    console.log(`\nGenerated file: ${empCols.length} employees, ${dataRows.length} date rows.\n`);

    // Recompute presentCount per empCode from the generated file
    const generatedPresentCount = new Map();
    for (const { empCode, col } of empCols) {
        let count = 0;
        for (const row of dataRows) {
            if (row[col]) count++; // non-blank Arrived
        }
        generatedPresentCount.set(empCode, count);
    }

    // Map empCode -> rawName used, and rawName -> source presentCount
    const empByCode = new Map(employees.map(e => [e.empCode, e]));
    const blockByNorm = new Map(blocks.map(b => [normalizeName(b.rawName), b]));

    let mismatches = 0;
    console.log("Per-employee cross-check (generated file's non-blank-Arrived count vs source Status-row 'P' count):");
    for (const { empCode, col } of empCols) {
        const emp = empByCode.get(empCode);
        const full = normalizeName(`${emp.firstname} ${emp.lastname}`);
        let block = blockByNorm.get(full);
        if (!block) {
            const firstTok = normalizeName(emp.firstname);
            const cands = blocks.filter(b => normalizeName(b.rawName).split(" ")[0] === firstTok);
            if (cands.length === 1) block = cands[0];
        }
        const genCount = generatedPresentCount.get(empCode);
        const srcCount = block ? block.statusPCount : null;
        const status = srcCount === null ? "NO-SOURCE-BLOCK" : (genCount === srcCount ? "OK" : "MISMATCH");
        if (status !== "OK") {
            mismatches++;
            console.log(`   [${status}] ${empCode} ${emp.firstname} ${emp.lastname} — generated=${genCount}, source-status-P-count=${srcCount}`);
            // Day-level diff to pinpoint exactly which days disagree
            if (block) {
                for (let day = 1; day <= 30; day++) {
                    const st = block.statusByDay[day] || "";
                    const genRow = dataRows[day - 1];
                    const genArrived = genRow ? !!genRow[col] : false;
                    const shouldHaveArrived = st.includes("P");
                    if (shouldHaveArrived !== genArrived) {
                        console.log(`        day ${day}: status="${st}" arrivedInGenerated=${genArrived}`);
                    }
                }
            }
        }
    }
    console.log(mismatches === 0
        ? "\n✅ All employees' generated Present-day counts match the source file's own Status-row P-count."
        : `\n⚠️ ${mismatches} employee(s) show a count mismatch — see above.`);

    // ---- Final reconciliation: every one of the 55 employees, one bucket each ----
    const PENDING = {
        "ashish bhardwaj": "Sonkaria", "yash khanna": "Chhillar",
        "mrityunjay srivastava": "typo: Mritunjay Srivastav", "jyotsana bisht": "typo: Jyotsna Bisht",
    };
    console.log("\n=== Final reconciliation: all 55 BPFPL employees ===");
    let inFile = 0, pending = 0, noData = 0;
    for (const e of employees) {
        const full = normalizeName(`${e.firstname} ${e.lastname}`);
        const label = `${e.empCode} ${e.firstname} ${e.lastname}`;
        if (empCols.some(({ empCode }) => empCode === e.empCode)) {
            inFile++;
        } else if (PENDING[full]) {
            pending++;
            console.log(`   PENDING-CONFIRM  ${label}  (source has: ${PENDING[full]})`);
        } else {
            noData++;
            console.log(`   NO-SOURCE-DATA   ${label}`);
        }
    }
    console.log(`\nTotals: ${inFile} in file, ${pending} pending confirmation, ${noData} no data in source at all. (${inFile + pending + noData} / ${employees.length})`);

    await mongoose.connection.close();
    process.exit(0);
};

run().catch(e => { console.error("FATAL:", e?.message || e); process.exit(1); });
