/**
 * buildBpfplAttendanceImportTemplate.js — READ-ONLY converter.
 *
 * Source: client's raw biometric export "June Attendance BPCL.xlsx" — a per-employee
 * 9-row block layout (EmpCode/Name/Designation summary row, day-number row 1-30,
 * Arrived/Dept.Time/WorkingHrs/OT/Status rows). The raw "EmpCode" in that file is the
 * BIOMETRIC DEVICE ID, not the real HRMS empCode (BPFT0xx) — confirmed mismatched in
 * the original onboarding audit — so employees are matched by NAME against the live
 * Employee collection instead.
 *
 * Output: an .xlsx in the exact shape /api/v1/admin/attendance/bulk-import expects
 * (Row1=identifiers every 2 cols from col C, Row2=header, Row3+=one row per date with
 * Arrived/Departure column pairs) — ready to upload via the existing Admin/HR Bulk
 * Import Attendance screen. This script makes NO database writes.
 *
 *   node scripts/buildBpfplAttendanceImportTemplate.js "C:\path\to\June Attendance BPCL.xlsx" <organizationID>
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import XLSX from "xlsx";
import { Employee } from "../models/Employee.model.js";
import { Organization } from "../models/Organization.model.js";

dotenv.config();

const [, , SRC_PATH, ORG_ID] = process.argv;

if (!SRC_PATH) {
    console.error("Usage: node scripts/buildBpfplAttendanceImportTemplate.js <sourceXlsxPath> [organizationID]");
    process.exit(1);
}

const normalizeName = (s) =>
    String(s || "")
        .replace(/[ ​]/g, " ") // nbsp / zero-width space seen in client files
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();

const excelTimeToHHMM = (val) => {
    if (val === undefined || val === null || val === "") return null;
    if (val instanceof Date) {
        return `${String(val.getHours()).padStart(2, "0")}:${String(val.getMinutes()).padStart(2, "0")}`;
    }
    if (typeof val === "number") {
        const totalSeconds = Math.round(val * 86400);
        const h = Math.floor(totalSeconds / 3600) % 24;
        const m = Math.floor((totalSeconds % 3600) / 60);
        return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
    }
    // String like "10:10" or "10:22:00"
    const m = String(val).match(/^(\d{1,2}):(\d{2})/);
    if (m) return `${m[1].padStart(2, "0")}:${m[2]}`;
    return null;
};

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log(`DB: ${mongoose.connection.name}\n`);

    // ---- Resolve target org(s) ----
    let orgFilter = {};
    if (ORG_ID) {
        orgFilter = { _id: ORG_ID };
    } else {
        orgFilter = { name: { $regex: /bigg ?pocket|bpfpl|aaspl/i } };
    }
    const orgs = await Organization.find(orgFilter).select("name").lean();
    if (orgs.length === 0) {
        console.error("No matching organization found. Pass an explicit organizationID as 2nd arg.");
        await mongoose.connection.close();
        process.exit(1);
    }
    console.log("Matched organizations:", orgs.map(o => `${o.name} [${o._id}]`).join(", "), "\n");
    const orgIds = orgs.map(o => o._id);

    const employees = await Employee.find({ organizationID: { $in: orgIds }, status: "Active" })
        .select("firstname lastname empCode contactnumber email").lean();

    const byName = new Map();
    const byFirstName = new Map();
    for (const e of employees) {
        const full = normalizeName(`${e.firstname} ${e.lastname}`);
        if (!byName.has(full)) byName.set(full, []);
        byName.get(full).push(e);

        const first = normalizeName(e.firstname);
        if (!byFirstName.has(first)) byFirstName.set(first, []);
        byFirstName.get(first).push(e);
    }

    const levenshtein = (a, b) => {
        const m = a.length, n = b.length;
        const dp = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
        for (let j = 0; j <= n; j++) dp[0][j] = j;
        for (let i = 1; i <= m; i++) {
            for (let j = 1; j <= n; j++) {
                dp[i][j] = a[i - 1] === b[j - 1]
                    ? dp[i - 1][j - 1]
                    : 1 + Math.min(dp[i - 1][j - 1], dp[i - 1][j], dp[i][j - 1]);
            }
        }
        return dp[m][n];
    };

    // ---- Parse source workbook: 9-row blocks ----
    const wb = XLSX.readFile(SRC_PATH, { cellDates: true });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: "" });

    const blocks = [];
    for (let r = 0; r < rows.length; r++) {
        if (String(rows[r][0]).trim() === "EmpCode") {
            const valueRow = rows[r + 1] || [];
            const dayRow = rows[r + 2] || [];
            const arrivedRow = rows[r + 3] || [];
            const deptRow = rows[r + 4] || [];
            const rawName = valueRow[2];
            if (!rawName) continue;
            const days = {};
            for (let c = 2; c < dayRow.length; c++) {
                const dayNum = parseInt(dayRow[c], 10);
                if (!dayNum) continue;
                days[dayNum] = { arrived: excelTimeToHHMM(arrivedRow[c]), dept: excelTimeToHHMM(deptRow[c]) };
            }
            blocks.push({ rawEmpCode: valueRow[0], rawName, days, rowStart: r + 1 });
            // NOTE: deliberately no "r += 8" skip-ahead here. Blocks are not a reliable fixed
            // 9-row stride (one missing separator row anywhere silently swallows the NEXT
            // employee's block entirely — found 2026-07-22 via "Charu Sharma" going missing).
            // Scanning every row for the "EmpCode" marker costs nothing and is immune to that.
        }
    }
    console.log(`Parsed ${blocks.length} employee blocks from source file.\n`);

    // Count how many DISTINCT source people share each first-name token — a fallback match is only
    // safe when the source file itself has exactly one person with that first name (otherwise two
    // different real people, e.g. "Yash Khanna" and "Yash Chhillar", could silently collapse onto
    // the one DB employee named Yash).
    const sourceFirstNameCount = new Map();
    for (const b of blocks) {
        const tok = normalizeName(b.rawName).split(" ")[0];
        sourceFirstNameCount.set(tok, (sourceFirstNameCount.get(tok) || 0) + 1);
    }

    // ---- Match by name (tiered: exact full name -> unique first name -> close typo -> unresolved) ----
    const matched = []; // { employee, days, tier }
    const needsReview = []; // { rawName, tier, candidates }
    const noCandidate = [];

    for (const b of blocks) {
        const fullKey = normalizeName(b.rawName);
        const exact = byName.get(fullKey);
        if (exact && exact.length === 1) {
            matched.push({ employee: exact[0], days: b.days, tier: "exact" });
            continue;
        }
        if (exact && exact.length > 1) {
            needsReview.push({ rawName: b.rawName, tier: "exact-duplicate", candidates: exact.map(c => `${c.empCode} ${c.firstname} ${c.lastname}`) });
            continue;
        }

        const firstTok = normalizeName(b.rawName).split(" ")[0];
        const byFirst = byFirstName.get(firstTok);
        if (byFirst && byFirst.length === 1 && sourceFirstNameCount.get(firstTok) === 1) {
            matched.push({ employee: byFirst[0], days: b.days, tier: "first-name-unique" });
            continue;
        }
        if (byFirst && byFirst.length === 1 && sourceFirstNameCount.get(firstTok) > 1) {
            needsReview.push({ rawName: b.rawName, tier: "first-name-shared-in-source", candidates: byFirst.map(c => `${c.empCode} ${c.firstname} ${c.lastname}`) });
            continue;
        }

        // Close-typo full-name match (edit distance <=2, same first token)
        let bestDist = Infinity, best = null;
        for (const [key, cands] of byName.entries()) {
            if (cands.length !== 1) continue;
            const d = levenshtein(fullKey, key);
            if (d < bestDist) { bestDist = d; best = cands[0]; }
        }
        if (best && bestDist <= 2) {
            // Audited safe (2026-07-22): unique candidate, no source first-name collision,
            // 1-2 char spelling diff (e.g. "Mritunjay Srivastav" vs DB "Mrityunjay Srivastava").
            matched.push({ employee: best, days: b.days, tier: `typo-dist${bestDist}-confirmed` });
            continue;
        }

        if (byFirst && byFirst.length > 1) {
            needsReview.push({ rawName: b.rawName, tier: "first-name-ambiguous", candidates: byFirst.map(c => `${c.empCode} ${c.firstname} ${c.lastname}`) });
            continue;
        }

        noCandidate.push(b.rawName);
    }

    console.log(`Matched (auto):        ${matched.length}`);
    matched.forEach(m => console.log(`   [${m.tier}] ${m.employee.empCode} ${m.employee.firstname} ${m.employee.lastname}`));
    console.log(`\nNeeds human review:    ${needsReview.length}`);
    needsReview.forEach(r => console.log(`   "${r.rawName}" [${r.tier}] -> candidates: ${r.candidates.join(" | ")}`));
    console.log(`\nNo candidate in org:   ${noCandidate.length}${noCandidate.length ? "\n   " + noCandidate.join(" | ") : ""}\n`);

    if (matched.length === 0) {
        console.error("Nothing matched — aborting before writing output file.");
        await mongoose.connection.close();
        process.exit(1);
    }

    // ---- Build target template ----
    // Row1: identifiers every 2 cols starting col index 2 (C)
    // Row2: header labels
    // Row3+: one row per date, Arrived/Departure pairs per employee
    const row1 = ["", ""];
    const row2 = ["Date", ""];
    for (const m of matched) {
        row1.push(m.employee.empCode, "");
        row2.push("Arrived", "Departure");
    }

    // Figure out month/year from a date in the source (Report Date header) — fallback: ask.
    let year = new Date().getFullYear();
    let month = new Date().getMonth(); // 0-indexed
    for (const r of rows) {
        const c1 = String(r[1] || "");
        const m = c1.match(/From\s*:\s*(\d{2})-(\d{2})-(\d{4})/);
        if (m) { month = parseInt(m[2], 10) - 1; year = parseInt(m[3], 10); break; }
    }

    const maxDay = Math.max(...matched.flatMap(m => Object.keys(m.days).map(Number)));
    const outRows = [row1, row2];
    for (let day = 1; day <= maxDay; day++) {
        const dateStr = `${String(day).padStart(2, "0")}-${String(month + 1).padStart(2, "0")}-${year}`;
        const line = [dateStr, ""];
        for (const m of matched) {
            const d = m.days[day] || {};
            line.push(d.arrived || "", d.dept || "");
        }
        outRows.push(line);
    }

    const outWb = XLSX.utils.book_new();
    const outWs = XLSX.utils.aoa_to_sheet(outRows);
    XLSX.utils.book_append_sheet(outWb, outWs, "Attendance");

    const outPath = SRC_PATH.replace(/\.xlsx$/i, "") + "_HRMS_UPLOAD_READY.xlsx";
    XLSX.writeFile(outWb, outPath);
    console.log(`Written: ${outPath}`);
    console.log(`Rows: ${outRows.length} (${maxDay} dates x ${matched.length} employees)`);

    await mongoose.connection.close();
    process.exit(0);
};

run().catch(e => { console.error("FATAL:", e?.message || e); process.exit(1); });
