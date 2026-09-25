/**
 * AttendanceReports.controller.js
 *
 * Thin org-scope wrapper around utils/monthlyAttendanceReportEngine.js (the
 * enriched superset of monthlyAttendanceEngine.js — see that file's header for
 * what it adds: employment-window clipping, dynamic grace-band counts, LOP,
 * late-LOP, missed-checkout, paid/unpaid leave split).
 *
 * This controller's only responsibilities:
 *   1. Resolve the org scope (hierarchy-aware) from req.ORGID / ?organizationID
 *   2. Load the in-scope (+ transferred + mid-month-separated) employees
 *   3. Hand them to the engine
 *   4. Merge each employee's dynamic `lateBandCounts` into a stable column
 *      union (bands are admin-defined per org/shift — never hardcoded here)
 *   5. Audit-log + respond
 */

import { Attendance } from "../models/Attendance.model.js"
import { Employee }   from "../models/Employee.model.js"
import { fetchDescendantOrganizationIds } from "../utils/hierarchy.js"
import { resolveScopedOrgIds } from "../utils/orgScopeGuard.js"
import { getDepartmentDescendantIds } from "../utils/hierarchyHelpers.js"
import { fillDeputedHostFields } from "../utils/deputationVisibility.js"
import { logAction } from "../utils/logger.js"
import { computeEnrichedMonthlyAttendanceForEmployees, MONTHS } from "../utils/monthlyAttendanceReportEngine.js"

// An attendance year outside this band is never a legitimate query — Attendance
// records don't predate the system, and nobody runs a report for the year 2400.
// Bounding it turns a typo'd year into a clear error instead of a silent zero-row scan.
const MIN_REPORT_YEAR = 2000, MAX_REPORT_YEAR = 2100;

/**
 * GET /api/v1/attendance-reports/monthly
 * Query params: month, year, organizationID?, departmentID?
 */
export const HandleGetMonthlyAttendanceReport = async (req, res) => {
    try {
        const { month, year, organizationID, departmentID } = req.query;

        if (!month || !year)
            return res.status(400).json({ success: false, message: "month and year are required" });

        // Strict numeric parse — `parseInt("5abc", 10)` === 5 and `parseInt("abc", 10)`
        // is NaN but `NaN < 1 || NaN > 12` is FALSE, so a plain parseInt+range check lets
        // both a truncated value AND outright garbage sail through. Number() has no such
        // truncation (Number("5abc") is NaN), and Number.isInteger(NaN) is false, so both
        // are caught here. Year previously had NO validation at all — a bad year produced
        // Date.UTC(NaN, ...) → Invalid Date → totalDaysInMonth = NaN → the day loop below
        // never executes → a 200 response with every employee silently showing zero days,
        // indistinguishable from "this org genuinely has no attendance that month".
        const m = Number(month), y = Number(year);
        if (!Number.isInteger(m) || m < 1 || m > 12)
            return res.status(400).json({ success: false, message: "Invalid month" });
        if (!Number.isInteger(y) || y < MIN_REPORT_YEAR || y > MAX_REPORT_YEAR)
            return res.status(400).json({ success: false, message: `Invalid year (expected ${MIN_REPORT_YEAR}-${MAX_REPORT_YEAR})` });

        // ── Org scope ──────────────────────────────────────────────────────────
        let orgIDs = [];
        if (req.ORGID) {
            const all = [...(await resolveScopedOrgIds(req))];  // own tree ∪ grant — docs/ORG_SCOPE.md
            if (organizationID) {
                if (!all.includes(organizationID.toString()))
                    return res.status(403).json({ success: false, message: "Not authorized for this organization" });
                // Include selected org AND all its descendants
                const selectedDescendants = await fetchDescendantOrganizationIds(organizationID);
                orgIDs = [organizationID.toString(), ...selectedDescendants];
            } else {
                orgIDs = all;
            }
        } else {
            if (!organizationID)
                return res.status(400).json({ success: false, message: "organizationID is required" });
            // Admin path: include selected org AND all its descendants
            const selectedDescendants = await fetchDescendantOrganizationIds(organizationID);
            orgIDs = [organizationID.toString(), ...selectedDescendants];
        }

        const startDate = new Date(Date.UTC(y, m - 1, 1));
        const endDate   = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));

        // ── Load in-scope employees (+ anyone who had attendance here, e.g.
        //    transfers, OR who separated mid-month, e.g. resignations) ──────────
        const empQuery = { organizationID: { $in: orgIDs }, status: "Active" };
        const separatedQuery = { organizationID: { $in: orgIDs }, lastWorkingDay: { $gte: startDate, $lte: endDate } };
        // departmentID must gate EVERY branch of the $or below, not just the first —
        // otherwise a transferred-in or mid-month-separated employee from a
        // DIFFERENT department leaks into a department-filtered report.
        // A parent-department selection rolls into its sub-departments (same rule
        // reportScope.js's applyReportDeptFilter uses elsewhere in the reports
        // suite) — a flat equality match here would silently drop every employee
        // sitting in a child department when HR filters by the parent.
        let deptFilter = null;
        if (departmentID) {
            const deptIds = await getDepartmentDescendantIds(departmentID);
            deptFilter = deptIds.length > 1 ? { $in: deptIds } : departmentID;
            empQuery.department = deptFilter;
            separatedQuery.department = deptFilter;
        }

        const transferredEmpIds = await Attendance.distinct("employee", {
            organizationID: { $in: orgIDs },
            date: { $gte: startDate, $lte: endDate }
        });
        const transferredQuery = { _id: { $in: transferredEmpIds } };
        if (deptFilter) transferredQuery.department = deptFilter;

        const employees = await Employee.find({
            $or: [empQuery, transferredQuery, separatedQuery]
        })
            .populate("department",  "name")
            .populate("designation", "name")
            .populate("organizationID", "name")
            // attendanceTracking(+Versions) MUST be selected — the engine's
            // isAttendanceExempt()/buildExemptionPredicate() read these directly off
            // the employee doc. Omitting them silently defaults every employee to
            // "Tracked" regardless of their real Exempt flag, which turns an exempt
            // owner/director's unpunched days into false Absences (and, if this
            // month's LOP is computed live rather than read from payroll, false LOP).
            .select("firstname lastname empCode department designation organizationID weeklyOffs weeklyOffVersions joiningDate lastWorkingDay separationStatus leaveBalance compOffBalance attendanceTracking attendanceTrackingVersions weeklyOffEligibility")
            .lean();
        await fillDeputedHostFields(employees);

        // ── Engine does the heavy lifting ────────────────────────────────────────
        const { results, holidaysMeta, totalDaysInMonth } =
            await computeEnrichedMonthlyAttendanceForEmployees(employees, m, y);

        if (!employees.length) {
            return res.status(200).json({
                success: true, data: [],
                meta: { month: m, year: y, totalDaysInMonth, holidays: [], lateBandLabels: [], lateBandColors: {} },
            });
        }

        // ── Dynamic grace-band column union — each employee's `lateBandCounts`
        //    only lists the bands THEY actually hit; the frontend needs the full
        //    set (in a stable, threshold-ascending order) to render one column
        //    per band across the whole report. Never hardcoded — purely derived
        //    from whatever org/shift band configs this batch of employees used.
        const bandLabelMap = new Map(); // label → { label, fromMin, color }
        for (const r of results) {
            for (const b of r.summary.lateBandCounts || []) {
                if (!bandLabelMap.has(b.label)) bandLabelMap.set(b.label, { label: b.label, fromMin: b.fromMin ?? 0, color: b.color || "" });
            }
        }
        const orderedBands = Array.from(bandLabelMap.values()).sort((a, b) => a.fromMin - b.fromMin);
        const lateBandLabels = orderedBands.map((b) => b.label);
        // Per-band hex, keyed by label — additive alongside lateBandLabels (kept as plain
        // strings since it's already used as column headers/keys in several places).
        const lateBandColors = Object.fromEntries(orderedBands.map((b) => [b.label, b.color]));

        // ── Audit log — fire-and-forget, never blocks response ────────────────
        const scopeLabel = organizationID
            ? `org:${organizationID}`
            : `${orgIDs.length} org(s)`;
        logAction(
            req,
            "MANUAL_ENTRY",
            "Attendance",
            null,
            "Attendance",
            null,
            null,
            `Attendance report generated — ${MONTHS[m - 1]} ${y}, ${scopeLabel}, ${results.length} employee(s)${departmentID ? `, dept:${departmentID}` : ""}`
        );

        return res.status(200).json({
            success: true,
            data: results,
            meta: {
                month: m,
                year:  y,
                totalDaysInMonth,
                holidays: holidaysMeta,
                lateBandLabels,
                lateBandColors,
            },
        });

    } catch (err) {
        console.error("[AttendanceReports]", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};
