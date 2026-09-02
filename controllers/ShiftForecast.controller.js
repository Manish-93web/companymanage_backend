import mongoose from "mongoose";
import { ShiftSchedule } from "../models/ShiftSchedule.model.js";
import { EmployeeShift } from "../models/EmployeeShift.model.js";
import { Shift } from "../models/Shift.model.js";
import { Salary } from "../models/Salary.model.js";
import { fetchDescendantOrganizationIds } from "../utils/hierarchy.js";
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js";

// aggregate() bypasses Mongoose's automatic query-casting (unlike find()/findOne()), so
// string IDs passed into $in never match a stored ObjectId field — must cast explicitly.
const toObjectIds = (ids) => ids.map(id => new mongoose.Types.ObjectId(id));

const MAX_MONTHS_AHEAD = 6;

// Per-shift distinct headcount for one calendar month, from materialized (rotation-
// correct — Docs/SHIFT_HOW_IT_WORKS.md §7) ShiftSchedule rows where they exist; any
// shift with NO ShiftSchedule coverage for the month (e.g. far enough ahead that the
// nightly rotation cron hasn't reached it yet) falls back to a same-org EmployeeShift
// assignment count against that shift's static base shiftID — an approximation for a
// Rotating assignment, since which day the rotation lands on this shift isn't resolved
// without materialized rows. `approximate: true` on a shift's entry flags this.
const getShiftHeadcounts = async (orgIds, monthStart, monthEnd) => {
    const scheduleGroups = await ShiftSchedule.aggregate([
        { $match: { organizationID: { $in: toObjectIds(orgIds) }, date: { $gte: monthStart, $lte: monthEnd }, type: "Shift", shiftID: { $ne: null } } },
        { $group: { _id: { shift: "$shiftID", emp: "$employeeID" } } },
        { $group: { _id: "$_id.shift", employeeIDs: { $addToSet: "$_id.emp" } } }
    ]);
    const fromSchedule = new Map(scheduleGroups.map(g => [g._id.toString(), g.employeeIDs]));

    const shiftsWithSchedule = new Set(fromSchedule.keys());

    const assignments = await EmployeeShift.find({
        organizationID: { $in: orgIds },
        isActive: true,
        effectiveFrom: { $lte: monthEnd },
        $or: [{ effectiveTo: null }, { effectiveTo: { $gte: monthStart } }]
    }).select("employeeID shiftID").lean();

    const fromAssignment = new Map();
    for (const a of assignments) {
        const key = a.shiftID.toString();
        if (shiftsWithSchedule.has(key)) continue; // real data already covers this shift
        if (!fromAssignment.has(key)) fromAssignment.set(key, new Set());
        fromAssignment.get(key).add(a.employeeID.toString());
    }

    const headcounts = new Map(); // shiftId -> { employeeIDs: Set<string>, approximate: bool }
    for (const [shiftId, empIds] of fromSchedule) {
        headcounts.set(shiftId, { employeeIDs: new Set(empIds.map(String)), approximate: false });
    }
    for (const [shiftId, empSet] of fromAssignment) {
        headcounts.set(shiftId, { employeeIDs: empSet, approximate: true });
    }
    return headcounts;
};

// Latest Salary doc per employee (same "current salary" convention used across the
// codebase — Salary.findOne({employee}).sort({createdAt:-1})), batched.
const getLatestCostByEmployee = async (employeeIds) => {
    if (!employeeIds.length) return new Map();
    const rows = await Salary.aggregate([
        { $match: { employee: { $in: toObjectIds(employeeIds) } } },
        { $sort: { createdAt: -1 } },
        { $group: { _id: "$employee", ctcMonthly: { $first: "$ctcMonthly" }, totalSalary: { $first: "$totalSalary" }, currency: { $first: "$currency" } } }
    ]);
    const map = new Map();
    for (const r of rows) {
        const cost = r.ctcMonthly ?? r.totalSalary ?? null;
        map.set(r._id.toString(), { cost, currency: r.currency || "INR", costKnown: cost != null });
    }
    return map;
};

// GET /api/v1/shift-forecast?organizationID=&fromDate=&toDate=&shiftID=
// Headcount + projected manpower cost per shift, one bucket per calendar month touched
// by [fromDate, toDate] (capped at MAX_MONTHS_AHEAD months — a hard bound on query cost,
// not a business rule). Read-only: never touches payroll calculation, only reads the
// latest already-computed Salary record per employee — see Docs/SHIFT_HOW_IT_WORKS.md §11.
export const HandleGetShiftForecast = async (req, res) => {
    try {
        const { organizationID, fromDate, toDate, shiftID } = req.query;
        const orgID = organizationID || req.ORGID;

        if (!orgID) {
            return res.status(400).json({ success: false, message: "organizationID is required" });
        }
        if (!fromDate || !toDate) {
            return res.status(400).json({ success: false, message: "fromDate and toDate are required" });
        }
        const rangeStart = new Date(fromDate);
        const rangeEnd = new Date(toDate);
        if (isNaN(rangeStart.getTime()) || isNaN(rangeEnd.getTime()) || rangeEnd < rangeStart) {
            return res.status(400).json({ success: false, message: "Invalid date range" });
        }

        // Org scope — own tree ∪ explicit multi-org grant (docs/ORG_SCOPE.md).
        if (req.Role !== "Admin") {
            const allowed = [...(await resolveScopedOrgIds(req))];
            if (!allowed.includes(orgID.toString())) {
                return res.status(403).json({ success: false, message: "You don't have permission to view this organization's forecast" });
            }
        }
        const descendants = await fetchDescendantOrganizationIds(orgID);
        const orgIds = [orgID, ...descendants.map(d => d.toString())];

        const shiftMasters = await Shift.find({ organizationID: { $in: orgIds }, isActive: true })
            .select("shiftName shiftCode color organizationID").lean();
        const shiftById = new Map(shiftMasters.map(s => [s._id.toString(), s]));

        // Every calendar month touched by the range, capped so a caller can't request an
        // unbounded scan.
        const months = [];
        let cursorYear = rangeStart.getUTCFullYear();
        let cursorMonth = rangeStart.getUTCMonth() + 1;
        const endYear = rangeEnd.getUTCFullYear();
        const endMonth = rangeEnd.getUTCMonth() + 1;
        while ((cursorYear < endYear || (cursorYear === endYear && cursorMonth <= endMonth)) && months.length < MAX_MONTHS_AHEAD) {
            months.push({ year: cursorYear, month: cursorMonth });
            cursorMonth++;
            if (cursorMonth > 12) { cursorMonth = 1; cursorYear++; }
        }

        const result = [];
        for (const { year: y, month: m } of months) {
            const monthStart = new Date(Date.UTC(y, m - 1, 1, 0, 0, 0, 0));
            const monthEnd = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));

            let headcounts = await getShiftHeadcounts(orgIds, monthStart, monthEnd);
            if (shiftID) {
                headcounts = new Map([...headcounts].filter(([sid]) => sid === shiftID.toString()));
            }

            const allEmployeeIds = [...new Set([...headcounts.values()].flatMap(h => [...h.employeeIDs]))];
            const costByEmployee = await getLatestCostByEmployee(allEmployeeIds);

            let totalHeadcount = 0;
            let totalCost = 0;
            let employeesWithUnknownCost = 0;
            let currency = "INR";

            const shifts = [...headcounts.entries()].map(([shiftId, h]) => {
                const shiftMaster = shiftById.get(shiftId);
                let shiftCost = 0;
                let unknownCostCount = 0;
                for (const empId of h.employeeIDs) {
                    const c = costByEmployee.get(empId);
                    if (c?.costKnown) {
                        shiftCost += c.cost;
                        currency = c.currency;
                    } else {
                        unknownCostCount++;
                    }
                }
                totalHeadcount += h.employeeIDs.size;
                totalCost += shiftCost;
                employeesWithUnknownCost += unknownCostCount;

                return {
                    shiftID: shiftId,
                    shiftName: shiftMaster?.shiftName || "Unknown Shift",
                    shiftCode: shiftMaster?.shiftCode || "",
                    color: shiftMaster?.color || "",
                    headcount: h.employeeIDs.size,
                    projectedCost: Math.round(shiftCost),
                    employeesWithUnknownCost: unknownCostCount,
                    approximate: h.approximate,
                };
            }).filter(s => s.headcount > 0)
              .sort((a, b) => b.headcount - a.headcount);

            result.push({
                year: y, month: m,
                shifts,
                totalHeadcount,
                totalProjectedCost: Math.round(totalCost),
                employeesWithUnknownCost,
                currency,
            });
        }

        return res.status(200).json({
            success: true,
            message: "Shift forecast retrieved successfully",
            data: { months: result }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: error.message || "Failed to fetch shift forecast" });
    }
};
