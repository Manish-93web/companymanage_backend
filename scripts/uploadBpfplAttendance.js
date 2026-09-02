/**
 * uploadBpfplAttendance.js — uploads the verified "June Attendance BPCL_HRMS_UPLOAD_READY.xlsx"
 * into the live Attendance collection for BiggPocket Fintech Pvt Ltd (BPFPL).
 *
 * Mirrors HandleBulkImportAttendance (controllers/Admin.controller.js) EXACTLY — same file
 * layout parsing (Row1=identifiers from col C, Row3+=date rows with Arrived/Departure column
 * pairs per employee), same time parsing, same normalizeDate (UTC midnight), same
 * {date, employee} upsert filter — so this writes identically to what uploading the file
 * through the Admin/HR "Attendance" Import dialog would produce.
 *
 *   node scripts/uploadBpfplAttendance.js            # DRY RUN — parses + reports, no write
 *   node scripts/uploadBpfplAttendance.js --apply     # actually bulkWrite()s into Attendance
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import XLSX from "xlsx";
import { Employee } from "../models/Employee.model.js";
import { Organization } from "../models/Organization.model.js";
import { Attendance } from "../models/Attendance.model.js";

dotenv.config();
const APPLY = process.argv.includes("--apply");
const FILE_PATH = String.raw`C:\Users\DELL\Downloads\June Attendance BPCL_HRMS_UPLOAD_READY.xlsx`;

// Exact same UTC-midnight normalization as Admin.controller.js's local normalizeDate().
const normalizeDate = (date) => {
    const d = new Date(date);
    return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0));
};

// Exact same time-parsing logic as HandleBulkImportAttendance's inner parseTime().
const parseTime = (val, recordDate) => {
    if (val === undefined || val === null || val === "") return null;
    const d = new Date(recordDate);
    if (val instanceof Date) {
        d.setHours(val.getHours(), val.getMinutes(), val.getSeconds(), 0);
    } else if (typeof val === "number") {
        const totalSeconds = Math.round(val * 86400);
        d.setHours(Math.floor(totalSeconds / 3600), Math.floor((totalSeconds % 3600) / 60), 0, 0);
    } else if (typeof val === "string") {
        const timePart = val.split(" ")[0];
        const parts = timePart.split(":");
        if (parts.length >= 2) {
            let hours = parseInt(parts[0]);
            const minutes = parseInt(parts[1]);
            if (val.toLowerCase().includes("pm") && hours < 12) hours += 12;
            if (val.toLowerCase().includes("am") && hours === 12) hours = 0;
            d.setHours(hours, minutes, 0, 0);
        }
    }
    return d;
};

const run = async () => {
    await mongoose.connect(process.env.MONGODB_URI);
    console.log(`DB: ${mongoose.connection.name}   mode: ${APPLY ? "APPLY" : "DRY RUN"}\n`);

    const org = await Organization.findOne({ name: { $regex: /bigg ?pocket|bpfpl/i } }).select("name").lean();
    console.log(`Organization: ${org.name} [${org._id}]`);

    const orgEmployees = await Employee.find({ organizationID: org._id }).select("empCode contactnumber email organizationID").lean();
    const codeMap = new Map();
    const employeeOrgMap = new Map();
    orgEmployees.forEach(e => {
        const empIdStr = e._id.toString();
        if (e.empCode) codeMap.set(e.empCode.toLowerCase().trim(), empIdStr);
        employeeOrgMap.set(empIdStr, e.organizationID);
    });

    const wb = XLSX.readFile(FILE_PATH, { cellDates: true, cellFormula: false });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    const sheetData = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false });

    const identifiers = sheetData[0];
    const colToEmployee = new Map();
    const unresolvedCols = [];
    for (let i = 2; i < identifiers.length; i += 2) {
        const idVal = identifiers[i];
        if (!idVal) continue;
        const valStr = String(idVal).trim();
        const empId = codeMap.get(valStr.toLowerCase());
        if (empId) colToEmployee.set(i, empId);
        else unresolvedCols.push(valStr);
    }
    console.log(`Employees resolved from Row1: ${colToEmployee.size}${unresolvedCols.length ? `  (UNRESOLVED: ${unresolvedCols.join(", ")})` : ""}\n`);

    const attendanceRecords = [];
    let skippedNoLog = 0;

    for (let rowIdx = 2; rowIdx < sheetData.length; rowIdx++) {
        const row = sheetData[rowIdx];
        if (!row || row.length === 0) continue;
        const dateVal = row[0];
        if (dateVal === undefined || dateVal === null || dateVal === "") continue;

        let recordDate;
        const dateStr = String(dateVal).trim();
        const parts = dateStr.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
        if (parts) {
            recordDate = new Date(parseInt(parts[3], 10), parseInt(parts[2], 10) - 1, parseInt(parts[1], 10));
        } else {
            recordDate = new Date(dateStr);
        }
        if (isNaN(recordDate.getTime())) {
            console.log(`Row ${rowIdx + 1}: invalid date "${dateVal}", skipping.`);
            continue;
        }

        colToEmployee.forEach((empId, colIdx) => {
            const arrived = row[colIdx];
            const dept = row[colIdx + 1];
            if (!arrived && !dept) return;

            const checkInTime = parseTime(arrived, recordDate);
            const checkOutTime = dept ? parseTime(dept, recordDate) : null;
            if (!checkInTime || isNaN(checkInTime.getTime())) return;

            let totalHours = 0;
            const log = {
                checkIn: checkInTime,
                checkOut: (checkOutTime && !isNaN(checkOutTime.getTime())) ? checkOutTime : null,
                status: (checkOutTime && !isNaN(checkOutTime.getTime())) ? "Completed" : "Active",
            };
            if (log.checkOut) {
                const diff = log.checkOut - log.checkIn;
                if (diff > 0) totalHours = Math.round((diff / (1000 * 60 * 60)) * 100) / 100;
            }

            attendanceRecords.push({
                updateOne: {
                    filter: { date: normalizeDate(recordDate), employee: empId },
                    update: {
                        $set: {
                            logs: [log],
                            totalWorkingHours: totalHours,
                            organizationID: employeeOrgMap.get(empId.toString()) || org._id,
                        },
                    },
                    upsert: true,
                },
            });
        });
    }

    console.log(`Records to write: ${attendanceRecords.length}`);
    const dateRange = attendanceRecords.length
        ? [...new Set(attendanceRecords.map(r => r.updateOne.filter.date.toISOString().slice(0, 10)))].sort()
        : [];
    console.log(`Date range: ${dateRange[0]} .. ${dateRange[dateRange.length - 1]} (${dateRange.length} distinct dates)`);
    console.log(`Distinct employees written: ${new Set(attendanceRecords.map(r => r.updateOne.filter.employee)).size}`);

    if (!APPLY) {
        console.log("\nDry run only — re-run with --apply to write these records.");
        await mongoose.connection.close();
        process.exit(0);
    }

    const result = await Attendance.bulkWrite(attendanceRecords);
    console.log(`\n✅ Done. Upserted: ${result.upsertedCount}, Modified: ${result.modifiedCount}, Matched: ${result.matchedCount}.`);

    await mongoose.connection.close();
    process.exit(0);
};

run().catch(e => { console.error("FATAL:", e?.message || e); process.exit(1); });
