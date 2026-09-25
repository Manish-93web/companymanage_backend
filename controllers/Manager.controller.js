import { Employee } from "../models/Employee.model.js"
import { getEffectiveGrant } from "../utils/leaveProRata.js"
import { Organization } from "../models/Organization.model.js"
import { OrganizationHierarchy } from "../models/OrganizationHierarchy.model.js"
import { Attendance } from "../models/Attendance.model.js"
import { Leave } from "../models/Leave.model.js"
import { buildHolidayIndex } from "../utils/holidayResolver.js"
import { WorkingHours } from "../models/WorkingHours.model.js"
import { buildLeaveStatusMatchForEmployees } from "../utils/leaveStatus.js"
import { logAction } from "../utils/logger.js"
import { Resignation } from '../models/Resignation.model.js'
import { WFHODRequest } from "../models/WFHODRequest.model.js"
import { RegularizationRequest } from "../models/RegularizationRequest.model.js"
import { CompOffRequest } from "../models/CompOffRequest.model.js"
import { resolveManagedEmployeeIDs } from "../utils/managerTeamScope.js"
import { computeMonthlyAttendanceForEmployees } from "../utils/monthlyAttendanceEngine.js"
import { validateWeeklyOffRules, isFullWeeklyOffForEmployee, buildWeeklyOffVersionUpdate } from "../utils/weeklyOffs.js"
import { Appraisal } from "../models/Appraisal.model.js"
import { activeProbationRowsForEmployees, pickCurrentCycle } from "../utils/probationResolver.js"
import { Probation } from "../models/Probation.model.js"
import { isOrgInScope } from "../utils/orgScopeGuard.js"
import { resolveMaskingContext, resolveMaskedFieldsForEmployee, maskResponseData } from "../utils/authUtils.js"
import { fillDeputedHostFields } from "../utils/deputationVisibility.js"

const TEAM_MEMBER_FIELDS = "firstname lastname email empCode profilePhoto department designation contactnumber joiningDate resignationDate gender maritalStatus role status bankAccountNumber bankName panNumber uanNumber epfNumber esiNumber aadharNumber weeklyOffs weeklyOffVersions organizationID costCenter lastlogin currentShiftID reportingManagerIDs matrixManagerIDs separationInitiated probationStatus probationManagerReview";

const withTeamMemberPopulates = (q) => q
    .select(TEAM_MEMBER_FIELDS)
    .populate("department", "name")
    .populate("designation", "name")
    .populate("reportingManagerIDs", "firstname lastname empCode")
    .populate("matrixManagerIDs", "firstname lastname empCode")
    .populate("currentShiftID", "shiftName startTime endTime")
    .populate("organizationID", "name _id");

// Get My Team — includes both primary and matrix subordinates regardless of org
// (cross-org relationships are authoritative per the cross-org manager policy).
// Each returned member is tagged with `relationship: "primary" | "matrix" | "self"` so the
// UI can show approval actions only for primaries.
// Query params: `includeSelf=true` appends the calling manager's own record.
export const HandleGetMyTeam = async (req, res) => {
    try {
        const managerID = req.EMid;
        // Opt-in: roster screens (Attendance Calendar) show the manager's OWN row alongside
        // the team — a manager marks attendance like anyone else, and leaving them out made
        // their own month invisible on the only calendar their portal offers. Off by default
        // so approval/action screens (Team Leaves, Team Requests) keep listing subordinates
        // only — a manager is never their own approver.
        const includeSelf = req.query.includeSelf === "true" || req.query.includeSelf === true;

        const teamMembers = await withTeamMemberPopulates(Employee.find({
            $or: [
                { reportingManagerIDs: managerID },
                { matrixManagerIDs: managerID }
            ],
            status: "Active"
        }))
            .sort({ firstname: 1 })
            .lean();

        if (includeSelf && !teamMembers.some(m => m._id.toString() === managerID?.toString())) {
            const self = await withTeamMemberPopulates(Employee.findById(managerID)).lean();
            if (self) teamMembers.push(self);
        }

        // Deputed-in members otherwise show their own (home-side) department/designation
        // even when blank — fill from the host-side deputation fields, same as the
        // Employees list, Attendance and HR Reports lists do (utils/deputationVisibility.js).
        await fillDeputedHostFields(teamMembers);

        // Probation end date is NOT a field on Employee — it is joining date plus
        // the resolved org policy, or the stored Probation document once HR has
        // acted. The team screen decides whether to offer the probation-review
        // button from this date, so without it that button never appeared and the
        // manager recommendation the HR reports are built on was never captured.
        const probationRows = await activeProbationRowsForEmployees(teamMembers.map(m => m._id));
        const probationByEmp = new Map(
            probationRows.map(r => [String(r.employee?._id || r.employee), r])
        );

        const mgrIdStr = managerID?.toString();
        const tagged = teamMembers.map(m => {
            const isSelf = m._id.toString() === mgrIdStr;
            const isPrimary = (m.reportingManagerIDs || []).some(r => (r?._id || r)?.toString() === mgrIdStr);
            const probation = probationByEmp.get(String(m._id)) || null;
            return {
                ...m,
                relationship: isSelf ? "self" : (isPrimary ? "primary" : "matrix"),
                // Effective end date — an extension moves it, so `extendedUntil` wins.
                probationEndDate: probation ? (probation.extendedUntil || probation.probationEndDate) : null,
                probationRecordStatus: probation?.status || null,
            };
        });

        // PII_SECURITY_HARDENING_PLAN.md Workstream A Phase 2 — `tagged` can include the
        // manager's OWN row (relationship: "self", opt-in via includeSelf above), which must
        // never be masked regardless of the caller's role config: masking hides OTHER people's
        // PII, not a person's own. ABAC (department/cost-center) masks PER ROW, not with one
        // flat list for the whole team, since each member can be in a different department.
        const maskingContext = await resolveMaskingContext(req);
        const maskedTagged = tagged.map(row =>
            row.relationship === "self" ? row : maskResponseData(row, resolveMaskedFieldsForEmployee(maskingContext, row))
        );

        return res.status(200).json({ success: true, data: maskedTagged });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Get Manager Stats
export const HandleGetManagerStats = async (req, res) => {
    try {
        const managerID = req.EMid;

        const teamMembers = await Employee.find({ reportingManagerIDs: managerID }).select("_id status");
        const matrixMembers = await Employee.find({
            matrixManagerIDs: managerID,
            reportingManagerIDs: { $ne: managerID }
        }).select("_id status");

        const totalTeamMembers = teamMembers.length;
        const activeMembers = teamMembers.filter(m => m.status === "Active").length;
        const totalMatrixTeam = matrixMembers.length;
        const activeMatrixMembers = matrixMembers.filter(m => m.status === "Active").length;

        return res.status(200).json({
            success: true,
            data: {
                totalTeamMembers,
                activeMembers,
                totalMatrixTeam,
                activeMatrixMembers
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Manager Dashboard — primary reports drive the counters (presence / pending approvals),
// matrix reports counted separately (totalMatrixTeam) for awareness.
export const HandleManagerDashboard = async (req, res) => {
    try {
        // Admin/HR can pass ?managerID= to view any manager's dashboard — but that override
        // must only be trusted from an actual HR/Admin caller, and only within their own
        // scope. Was `req.query.managerID || req.EMid` unconditionally, so a plain Employee
        // token hitting the self-service /manager/dashboard route (VerifyEmployeeToken, no
        // permission gate) could pass any managerID and pull that manager's team roster,
        // absentee names, and pending-approval counts.
        let managerID;
        if (req.HRid || req.AdminId) {
            managerID = req.query.managerID;
            if (!managerID) {
                return res.status(400).json({ success: false, message: "managerID is required" });
            }
            const targetManager = await Employee.findById(managerID).select("organizationID").lean();
            if (!targetManager) return res.status(404).json({ success: false, message: "Manager not found" });
            if (!(await isOrgInScope(req, targetManager.organizationID))) {
                return res.status(403).json({ success: false, message: "You are not authorized to view this manager's dashboard." });
            }
        } else {
            managerID = req.EMid;
        }

        // 1. Get all active direct reports (primary)
        const teamMembers = await Employee.find({ reportingManagerIDs: managerID, status: "Active" }).select("_id status firstname lastname empCode");
        const teamIDs = teamMembers.map(m => m._id);
        const totalTeam = teamIDs.length;
        const teamList = teamMembers.map(m => ({ _id: m._id, name: `${m.firstname} ${m.lastname || ""}`.trim(), empCode: m.empCode }));

        // Matrix subordinate count (read-only awareness)
        const totalMatrixTeam = await Employee.countDocuments({
            matrixManagerIDs: managerID,
            reportingManagerIDs: { $ne: managerID },
            status: "Active"
        });

        if (totalTeam === 0) {
            return res.status(200).json({
                success: true,
                data: {
                    totalTeam: 0,
                    totalMatrixTeam,
                    teamList: [],
                    presentToday: 0,
                    absentToday: 0,
                    absentEmployees: [],
                    onLeaveToday: 0,
                    pendingLeaves: 0,
                    recentLeaves: []
                }
            });
        }

        // 2. Today's date range (IST-aware: using local date as stored in DB)
        const now = new Date();
        const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
        const endOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

        // 3. Present today — get employee IDs with attendance record today
        const presentAttendances = await Attendance.find({
            employee: { $in: teamIDs },
            date: { $gte: startOfDay, $lte: endOfDay }
        }).select("employee").lean();
        const presentIDSet = new Set(presentAttendances.map(a => String(a.employee)));
        const presentToday = presentIDSet.size;

        // 4. On leave today — count team members whose leave counts under THEIR OWN
        // leaveApprovalMode (team can span orgs for cross-org managers, and a deputed member's
        // policy follows `leavePolicyOrgID`, not the org on their Leave rows; hierarchy-aware).
        const dashLeaveMatch = await buildLeaveStatusMatchForEmployees(teamIDs, startOfDay);
        const onLeaveRecords = await Leave.find({
            employee: { $in: teamIDs },
            ...dashLeaveMatch,
            startdate: { $lte: endOfDay },
            enddate: { $gte: startOfDay }
        }).select("employee").lean();
        const onLeaveIDSet = new Set(onLeaveRecords.map(l => String(l.employee)));
        const onLeaveToday = onLeaveIDSet.size;

        // 5. Absent = team members who are neither present nor on leave
        const absentEmployees = teamMembers
            .filter(m => !presentIDSet.has(String(m._id)) && !onLeaveIDSet.has(String(m._id)))
            .map(m => ({ _id: m._id, name: `${m.firstname} ${m.lastname || ""}`.trim(), empCode: m.empCode }));
        const absentToday = absentEmployees.length;

        // 6. Parallel fetch of all pending counts + recent activity
        const in30Days = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

        const [
            pendingLeaves,
            pendingWFHOD,
            pendingRegularization,
            pendingCompOff,
            pendingResignations,
            pendingAppraisalReviews,
            recentLeaves,
            probationDueEmployees,
        ] = await Promise.all([
            Leave.countDocuments({ employee: { $in: teamIDs }, status: "Pending" }),
            WFHODRequest.countDocuments({ employeeID: { $in: teamIDs }, status: "Pending" }),
            RegularizationRequest.countDocuments({ employee: { $in: teamIDs }, status: "Pending" }),
            CompOffRequest.countDocuments({ employee: { $in: teamIDs }, status: "Pending" }),
            Resignation.countDocuments({ employee: { $in: teamIDs }, status: "Pending" }),
            Appraisal.countDocuments({ employeeID: { $in: teamIDs }, status: "Manager-Pending" }),
            Leave.find({ employee: { $in: teamIDs } })
                .sort({ createdAt: -1 })
                .limit(8)
                .populate("employee", "firstname lastname empCode")
                .populate("leaveType", "name")
                .select("employee leaveType status startdate enddate durationType createdAt")
                .lean(),
            // Employee has no `probationEndDate` field — the end date is derived from
            // joining date + org policy, or stored on the Probation document. Querying
            // it here matched nothing, so this tile always read 0.
            activeProbationRowsForEmployees(teamIDs),
        ]);

        const probationDueSoon = probationDueEmployees.filter(r => {
            const end = r.extendedUntil || r.probationEndDate;
            return end && new Date(end) <= in30Days;
        });

        return res.status(200).json({
            success: true,
            data: {
                totalTeam,
                totalMatrixTeam,
                teamList,
                presentToday,
                absentToday,
                absentEmployees,
                onLeaveToday,
                pendingLeaves,
                pendingWFHOD,
                pendingRegularization,
                pendingCompOff,
                pendingResignations,
                pendingAppraisalReviews,
                probationDue: probationDueSoon.length,
                probationDueEmployees: probationDueSoon,
                recentLeaves,
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// Update Weekly Offs for a team member (Manager only)
export const HandleUpdateTeamWeeklyOffs = async (req, res) => {
    try {
        const managerID = req.EMid
        const { employeeID, weeklyOffs } = req.body

        if (!employeeID) {
            return res.status(400).json({ success: false, message: "Employee ID is required" })
        }

        // Security check: only PRIMARY direct reports may have weekly offs updated.
        // Matrix (dotted-line) relationship is read-only.
        const employee = await Employee.findOne({ _id: employeeID, reportingManagerIDs: managerID })
        if (!employee) {
            const isMatrix = await Employee.exists({ _id: employeeID, matrixManagerIDs: managerID });
            if (isMatrix) {
                return res.status(403).json({ success: false, message: "Matrix (dotted-line) managers cannot edit weekly offs. Primary manager must act." });
            }
            return res.status(403).json({ success: false, message: "You can only update weekly offs for your direct reports" })
        }

        const woError = validateWeeklyOffRules(weeklyOffs)
        if (woError) {
            return res.status(400).json({ success: false, message: woError })
        }

        const oldWeeklyOffs = employee.weeklyOffs || []
        const woResult = buildWeeklyOffVersionUpdate(employee, weeklyOffs || [], req.body.weeklyOffsEffectiveFrom, { changedBy: managerID })
        if (!woResult.ok) {
            return res.status(400).json({ success: false, message: woResult.error })
        }
        if (woResult.weeklyOffs) employee.weeklyOffs = woResult.weeklyOffs
        if (woResult.weeklyOffVersions) employee.weeklyOffVersions = woResult.weeklyOffVersions
        await employee.save()

        logAction(req, "UPDATE", "Employee", employeeID, "Employee",
            { weeklyOffs: oldWeeklyOffs }, { weeklyOffs: employee.weeklyOffs },
            `Weekly offs updated for employee ${employeeID} by manager`)

        return res.status(200).json({
            success: true,
            message: "Weekly offs updated successfully",
            data: { _id: employee._id, weeklyOffs: employee.weeklyOffs, weeklyOffVersions: employee.weeklyOffVersions }
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// Update a team member's details (Manager only — scoped to direct reports)
export const HandleUpdateTeamMember = async (req, res) => {
    try {
        const managerID = req.EMid
        const { employeeID, updatedEmployee } = req.body

        if (!employeeID) {
            return res.status(400).json({ success: false, message: "Employee ID is required" })
        }

        // Security check: only PRIMARY direct reports may be updated.
        // Matrix relationship is read-only.
        const employee = await Employee.findOne({ _id: employeeID, reportingManagerIDs: managerID })
        if (!employee) {
            const isMatrix = await Employee.exists({ _id: employeeID, matrixManagerIDs: managerID });
            if (isMatrix) {
                return res.status(403).json({ success: false, message: "Matrix (dotted-line) managers cannot edit subordinate details. Primary manager must act." });
            }
            return res.status(403).json({ success: false, message: "You can only update your direct reports" })
        }

        // Whitelist of fields a Manager is allowed to update
        const allowedFields = [
            "firstname", "lastname", "email", "contactnumber",
            "department", "designation", "joiningDate", "resignationDate",
            "gender", "maritalStatus", "status", "role",
            "bankAccountNumber", "bankName", "panNumber",
            "uanNumber", "epfNumber", "esiNumber", "aadharNumber"
        ]

        allowedFields.forEach(field => {
            if (updatedEmployee[field] !== undefined && updatedEmployee[field] !== "") {
                employee[field] = updatedEmployee[field]
            }
        })

        await employee.save()

        logAction(req, "UPDATE", "Employee", employeeID, "Employee", {}, updatedEmployee,
            `Team member ${employeeID} updated by manager`)

        return res.status(200).json({
            success: true,
            message: "Team member updated successfully",
            data: employee
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// Bulk Update Weekly Offs for team members (Manager only)
export const HandleBulkUpdateTeamWeeklyOffs = async (req, res) => {
    try {
        const managerID = req.EMid
        const { employeeIDs, weeklyOffs, weeklyOffsEffectiveFrom } = req.body

        if (!Array.isArray(employeeIDs) || employeeIDs.length === 0) {
            return res.status(400).json({ success: false, message: "employeeIDs array is required" })
        }

        const woError = validateWeeklyOffRules(weeklyOffs)
        if (woError) {
            return res.status(400).json({ success: false, message: woError })
        }

        // Security check: only update employees that report to this manager. Per-employee,
        // not a flat updateMany — each employee's OWN current weeklyOffs becomes their OWN
        // epoch-baseline version first, same as the HR/Admin bulk endpoint.
        const employees = await Employee.find({ _id: { $in: employeeIDs }, reportingManagerIDs: managerID })
            .select('_id weeklyOffs weeklyOffVersions createdAt')
        const ops = []
        for (const emp of employees) {
            const woResult = buildWeeklyOffVersionUpdate(emp, weeklyOffs || [], weeklyOffsEffectiveFrom, { changedBy: managerID })
            if (!woResult.ok) {
                return res.status(400).json({ success: false, message: `${emp._id}: ${woResult.error}` })
            }
            const $set = {}
            if (woResult.weeklyOffs) $set.weeklyOffs = woResult.weeklyOffs
            if (woResult.weeklyOffVersions) $set.weeklyOffVersions = woResult.weeklyOffVersions
            ops.push({ updateOne: { filter: { _id: emp._id }, update: { $set } } })
        }
        const result = ops.length ? await Employee.bulkWrite(ops) : { modifiedCount: 0 }

        logAction(req, "BULK_UPDATE", "Employee", null, "Employee", {},
            { employeeIDs, weeklyOffs: weeklyOffs || [] },
            `Bulk weekly offs updated for ${result.modifiedCount} team members by manager`)

        return res.status(200).json({
            success: true,
            message: `Weekly offs updated successfully for ${result.modifiedCount} team members`,
            modifiedCount: result.modifiedCount
        })
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message })
    }
}

// Get Organization Attendance Status for Team Members
export const HandleGetOrganizationAttendance = async (req, res) => {
    try {
        const managerID = req.EMid;
        const { organizationID, date } = req.query;

        if (!organizationID) {
            return res.status(400).json({ success: false, message: "organizationID is required" });
        }

        // Parse date or use today
        let targetDate = date ? new Date(date) : new Date();
        targetDate.setHours(0, 0, 0, 0); // start of day in local time
        const endOfDay = new Date(targetDate);
        endOfDay.setHours(23, 59, 59, 999);

        // Fetch team members in the specific organization
        const teamMembers = await Employee.find({
            reportingManagerIDs: managerID,
            organizationID: organizationID,
            status: "Active"
        })
            .select("firstname lastname email empCode organizationID department designation workLocation contactnumber weeklyOffs weeklyOffVersions")
            .populate("department", "name")
            .populate("designation", "name");

        if (!teamMembers || teamMembers.length === 0) {
            return res.status(200).json({ success: true, data: [] });
        }
        await fillDeputedHostFields(teamMembers);

        const teamIDs = teamMembers.map(m => m._id);

        // Fetch attendance for the target date
        const attendanceRecords = await Attendance.find({
            employee: { $in: teamIDs },
            date: { $gte: targetDate, $lte: endOfDay }
        });

        // Holidays resolved per TEAM MEMBER (department/designation/location calendars).
        const holidayIndex = await buildHolidayIndex(teamMembers, targetDate, endOfDay);

        // Get WorkingHours config (weekly-off fallback for this org).
        const workingHoursConfig = await WorkingHours.getActiveConfig(organizationID);

        // Fetch on-leave members overlapping the target date — statuses per MEMBER's own
        // leaveApprovalMode, so a deputed team member is judged by their leave-policy org.
        const dayLeaveMatch = await buildLeaveStatusMatchForEmployees(teamIDs, targetDate);
        const leaveRecords = await Leave.find({
            employee: { $in: teamIDs },
            ...dayLeaveMatch,
            startdate: { $lte: endOfDay },
            enddate:   { $gte: targetDate }
        }).select('employee').lean();
        const targetDayName = targetDate.toLocaleString('en-US', { weekday: 'long' });

        // FULL weekly-off check — canonical logic in utils/weeklyOffs.js.
        // Employee rules are exclusive when present, effective-dated via weeklyOffVersions;
        // org config is version-aware too. A Half week-off is a working day.
        const checkWeeklyOff = (emp, date, config) => isFullWeeklyOffForEmployee(date, emp, config);

        const attendanceData = teamMembers.map(emp => {
            // 1. Check Attendance (Present)
            const isPresent = attendanceRecords.some(att => att.employee.toString() === emp._id.toString());
            if (isPresent) {
                return { employee: emp, status: "Present" };
            }

            // 2. Check Weekly Off
            if (checkWeeklyOff(emp, targetDate, workingHoursConfig)) {
                return { employee: emp, status: "W-Off" };
            }

            // 3. Check Holiday — this employee's own resolved calendar
            if (holidayIndex.holidayOn(emp._id, targetDate)) {
                return { employee: emp, status: "Holiday" };
            }

            // 4. Check Leave
            const isOnLeave = leaveRecords.some(leave => leave.employee.toString() === emp._id.toString());
            if (isOnLeave) {
                return { employee: emp, status: "Leave" };
            }

            // 5. Otherwise Absent (Unexplained)
            return { employee: emp, status: "Absent" };
        });

        const summary = {
            totalEmp: await Employee.countDocuments({ organizationID: organizationID, status: "Active" }),
            totalOrg: await Employee.countDocuments({ organizationID: organizationID, status: "Active" }),
            MyTeams: teamMembers.length,
            myTeam: teamMembers.length,
            Present: attendanceData.filter(item => item.status === "Present").length,
            Absent: attendanceData.filter(item => item.status === "Absent").length,
            Leave: attendanceData.filter(item => item.status === "Leave").length,
            WeekOff: attendanceData.filter(item => item.status === "W-Off").length,
            Holiday: attendanceData.filter(item => item.status === "Holiday").length
        };

        const { status } = req.query;
        let responseData = attendanceData;

        if (status) {
            responseData = attendanceData.filter(item => item.status === status);
        }

        return res.status(200).json({ success: true, summary, data: responseData });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
}

// ── Team Leave Calendar ────────────────────────────────────────────────────────
export const GetTeamLeaveCalendar = async (req, res) => {
    try {
        const managerID = req.EMid;
        const { month, employeeIDs: empIDsParam } = req.query;

        const now = new Date();
        const [yr, mo] = month ? month.split('-').map(Number) : [now.getFullYear(), now.getMonth() + 1];
        const monthStart = new Date(yr, mo - 1, 1);
        const monthEnd   = new Date(yr, mo, 0, 23, 59, 59, 999);

        // Union of legacy reporting fields + Team entity membership.
        const { allIDs, primarySet } = await resolveManagedEmployeeIDs(managerID);
        let scopedIDs = allIDs;
        if (empIDsParam) {
            const requested = new Set(empIDsParam.split(',').map(id => id.trim()));
            scopedIDs = allIDs.filter(id => requested.has(id));
        }
        if (scopedIDs.length === 0) return res.status(200).json({ success: true, data: {} });

        const team = await Employee.find({ _id: { $in: scopedIDs } })
            .select('firstname lastname empCode organizationID')
            .lean();
        const teamIDs = team.map(m => m._id);
        const empMap  = Object.fromEntries(team.map(m => [m._id.toString(), m]));

        // Per-MEMBER "on leave" statuses (team can span orgs, and a deputed member resolves
        // through `leavePolicyOrgID`; hierarchy-aware, group config cascades).
        const calLeaveMatch = await buildLeaveStatusMatchForEmployees(team, monthStart);

        const leaves = await Leave.find({
            employee: { $in: teamIDs },
            ...calLeaveMatch,
            startdate: { $lte: monthEnd },
            enddate:   { $gte: monthStart }
        })
            .populate('leaveType', 'name')
            .select('employee leaveType startdate enddate isHalfDay durationType')
            .lean();

        // Build a date-bucketed map: { "YYYY-MM-DD": [{ employeeID, employeeName, leaveType, days, isMatrixOnly }] }
        const dateMap = {};
        for (const l of leaves) {
            const emp = empMap[l.employee.toString()] || {};
            const days = l.isHalfDay ? 0.5
                : Math.round((new Date(l.enddate) - new Date(l.startdate)) / 86400000) + 1;
            const entry = {
                employeeID:   l.employee,
                employeeName: `${emp.firstname || ''} ${emp.lastname || ''}`.trim(),
                empCode:      emp.empCode || '',
                leaveType:    l.leaveType?.name || '',
                days,
                isMatrixOnly: !primarySet.has(l.employee.toString())
            };

            // Expand day-by-day, clamped to the requested month range
            const cur = new Date(Math.max(new Date(l.startdate), monthStart));
            const end = new Date(Math.min(new Date(l.enddate),   monthEnd));
            while (cur <= end) {
                const ds = cur.toISOString().split('T')[0];
                if (!dateMap[ds]) dateMap[ds] = [];
                dateMap[ds].push(entry);
                cur.setDate(cur.getDate() + 1);
            }
        }

        return res.status(200).json({ success: true, data: dateMap });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ── Team Leave Balances ────────────────────────────────────────────────────────
export const GetTeamLeaveBalances = async (req, res) => {
    try {
        const managerID = req.EMid;

        // Union of legacy reporting fields + Team entity membership.
        const { allIDs, primarySet } = await resolveManagedEmployeeIDs(managerID);
        if (allIDs.length === 0) return res.status(200).json({ success: true, data: [] });

        const team = await Employee.find({ _id: { $in: allIDs } })
            .select('firstname lastname empCode joiningDate leaveBalance organizationID')
            .populate('leaveBalance.leaveType', 'name maxDays allocationMode accrualFrequency carryForwardPeriod')
            .lean();

        if (team.length === 0) return res.status(200).json({ success: true, data: [] });

        const teamIDs = team.map(m => m._id);
        const yrStart = new Date(new Date().getFullYear(), 0, 1);
        const yrEnd   = new Date(new Date().getFullYear(), 11, 31, 23, 59, 59, 999);

        // Per-MEMBER-correct "taken" status set (each member's own leaveApprovalMode,
        // hierarchy-aware). Team can span orgs (cross-org managers) and may include deputed
        // members whose policy org is neither their home org nor this manager's.
        const teamStatusMatch = await buildLeaveStatusMatchForEmployees(team, yrStart);

        // Aggregate leave days taken per employee per leaveType for current year
        const takenAgg = await Leave.aggregate([
            {
                $match: {
                    employee: { $in: teamIDs },
                    ...teamStatusMatch,
                    startdate: { $gte: yrStart },
                    enddate:   { $lte: yrEnd }
                }
            },
            {
                $group: {
                    _id: { employee: '$employee', leaveType: '$leaveType' },
                    totalDays: {
                        $sum: {
                            $cond: [
                                '$isHalfDay',
                                0.5,
                                { $add: [{ $divide: [{ $subtract: ['$enddate', '$startdate'] }, 86400000] }, 1] }
                            ]
                        }
                    }
                }
            }
        ]);

        // Build lookup: empId -> leaveTypeId -> takenDays
        const takenMap = {};
        for (const row of takenAgg) {
            const eid = row._id.employee.toString();
            const lid = row._id.leaveType?.toString();
            if (!takenMap[eid]) takenMap[eid] = {};
            if (lid) takenMap[eid][lid] = row.totalDays;
        }

        const data = team.map(emp => {
            const empTaken = takenMap[emp._id.toString()] || {};
            const balances = (emp.leaveBalance || []).map(lb => {
                const lt = lb.leaveType;
                const ltId = (lt?._id || lt)?.toString();
                const openingBalance = lb.openingBalance || 0;
                const takenFromSystem = empTaken[ltId] || 0;
                const takenManual = lb.taken || 0;
                const encashedDays = lb.encashedDays || 0;
                const totalTaken = takenFromSystem + takenManual;
                // Unpaid (LWP) types are uncapped — getEffectiveGrant returns Infinity for them,
                // which would otherwise flow into total/remaining and serialize as JSON `null`
                // (no explicit signal that it means "no limit" rather than "missing data").
                if (lt && typeof lt === 'object' && lt.isPaid === false) {
                    return {
                        leaveType: lt?.name || ltId,
                        leaveTypeID: ltId,
                        isPaid: false,
                        total: null,
                        taken: parseFloat(totalTaken.toFixed(2)),
                        remaining: null
                    };
                }
                const allocated = lt && typeof lt === 'object' ? getEffectiveGrant(lt, lb, emp) : (lt?.maxDays || 0);
                const total = openingBalance + allocated;
                return {
                    leaveType: lt?.name || ltId,
                    leaveTypeID: ltId,
                    total,
                    taken: parseFloat(totalTaken.toFixed(2)),
                    remaining: parseFloat(Math.max(0, total - totalTaken - encashedDays).toFixed(2))
                };
            });
            return {
                employeeID:   emp._id,
                employeeName: `${emp.firstname} ${emp.lastname || ''}`.trim(),
                empCode:      emp.empCode,
                isMatrixOnly: !primarySet.has(emp._id.toString()),
                balances
            };
        });

        return res.status(200).json({ success: true, data });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ── Submit Manager Probation Review ───────────────────────────────────────────
export const SubmitManagerProbationReview = async (req, res) => {
    try {
        const managerID = req.EMid;
        const { employeeID, recommendation, reviewNotes, reviewDate } = req.body;

        if (!employeeID || !recommendation) {
            return res.status(400).json({ success: false, message: 'employeeID and recommendation are required' });
        }
        if (!['CONFIRM', 'EXTEND', 'TERMINATE'].includes(recommendation)) {
            return res.status(400).json({ success: false, message: 'recommendation must be CONFIRM, EXTEND, or TERMINATE' });
        }

        const employee = await Employee.findOne({ _id: employeeID, reportingManagerIDs: managerID });
        if (!employee) {
            const matrixOnly = await Employee.findOne({ _id: employeeID, matrixManagerIDs: managerID }).lean();
            if (matrixOnly) return res.status(403).json({ success: false, message: 'Matrix managers cannot submit probation reviews. Contact the primary reporting manager.' });
            return res.status(403).json({ success: false, message: 'This employee is not in your team.' });
        }

        // Snapshot the reviewer's identity at write time. The HR report has to be
        // able to name who recommended what years later, when the manager may have
        // been renamed, moved team or left — a ref alone cannot answer that.
        const reviewer = await Employee.findById(managerID).select('firstname lastname empCode').lean();
        const reviewerName = reviewer ? `${reviewer.firstname || ''} ${reviewer.lastname || ''}`.trim() : '';

        // Link the review to the probation cycle it was written against, so a
        // re-hire's second probation does not inherit the first one's review.
        // Null is a legitimate value: a policy-derived probation has no document
        // until HR first acts on it.
        const cycle = pickCurrentCycle(
            await Probation.find({ employee: employee._id })
                .select('_id status probationStartDate probationEndDate extendedUntil createdAt').lean()
        );

        const entry = {
            recommendation,
            reviewNotes: reviewNotes || '',
            reviewDate: reviewDate ? new Date(reviewDate) : new Date(),
            reviewerID: managerID,
            reviewerName,
            reviewerEmpCode: reviewer?.empCode || '',
            probationCycleID: cycle?._id || null,
            probationEndDateAtReview: cycle ? (cycle.extendedUntil || cycle.probationEndDate) : null,
            submittedAt: new Date()
        };

        const previous = employee.probationManagerReview?.recommendation || null;

        // Append-only trail first, then the latest-value mirror the list columns read.
        employee.probationManagerReviews.push(entry);
        employee.probationManagerReview = {
            recommendation: entry.recommendation,
            reviewNotes: entry.reviewNotes,
            reviewDate: entry.reviewDate,
            reviewerID: entry.reviewerID,
            reviewerName: entry.reviewerName,
            reviewerEmpCode: entry.reviewerEmpCode,
            submittedAt: entry.submittedAt
        };
        await employee.save();

        logAction(req, 'UPDATE', 'Probation', employee._id, 'Employee',
            { recommendation: previous }, { recommendation },
            `Probation review — ${reviewerName || 'manager'} recommended ${recommendation} for ${employee.firstname} ${employee.lastname || ''}`.trim());

        return res.status(200).json({
            success: true,
            message: 'Probation review submitted successfully',
            data: {
                employeeID: employee._id,
                probationManagerReview: employee.probationManagerReview,
                reviewCount: employee.probationManagerReviews.length
            }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ── Initiate Separation ────────────────────────────────────────────────────────
export const InitiateSeparation = async (req, res) => {
    try {
        const managerID = req.EMid;
        const { employeeID, separationType, reason, lastWorkingDate, comments } = req.body;

        if (!employeeID || !separationType || !reason || !lastWorkingDate) {
            return res.status(400).json({ success: false, message: 'employeeID, separationType, reason, and lastWorkingDate are required' });
        }
        const validTypes = ['VOLUNTARY', 'INVOLUNTARY', 'RETIREMENT', 'CONTRACT_END'];
        if (!validTypes.includes(separationType)) {
            return res.status(400).json({ success: false, message: `separationType must be one of: ${validTypes.join(', ')}` });
        }

        const employee = await Employee.findOne({ _id: employeeID, reportingManagerIDs: managerID });
        if (!employee) {
            const matrixOnly = await Employee.findOne({ _id: employeeID, matrixManagerIDs: managerID }).lean();
            if (matrixOnly) return res.status(403).json({ success: false, message: 'Matrix managers cannot initiate separation. Contact the primary reporting manager.' });
            return res.status(403).json({ success: false, message: 'This employee is not in your team.' });
        }

        // Map separationType to an existing Resignation.reason enum value
        const reasonMap = {
            VOLUNTARY:    'Other',
            INVOLUNTARY:  'Termination',
            RETIREMENT:   'Retirement',
            CONTRACT_END: 'Contract End'
        };

        const resignation = await Resignation.create({
            employee:        employeeID,
            organizationID:  employee.organizationID,
            proposedLastDay: new Date(lastWorkingDate),
            reason:          reasonMap[separationType],
            reasonDetails:   comments || '',
            status:          'Submitted',
            initiatedBy:     managerID,
            initiatedByType: 'Manager',
            initiatedAt:     new Date()
        });

        employee.separationInitiated    = true;
        employee.separationInitiatedBy  = managerID;
        employee.separationInitiatedAt  = new Date();
        await employee.save();

        return res.status(201).json({
            success: true,
            message: 'Separation initiated successfully',
            data: { resignation }
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: 'Internal Server Error', error: error.message });
    }
};

// ── Attendance Heatmap (Manager scope) ────────────────────────────────────────
export { GetAttendanceHeatmap as GetTeamAttendanceHeatmap } from './AttendanceHeatmap.controller.js';

// ── Employee Snapshot (Manager / Mobile) ──────────────────────────────────────
// ONE parameter-based endpoint that powers the mobile "employee detail" screen
// (Info / Attendance / Performance tabs). The manager passes one or many empId(s)
// and gets back real data for each — no hardcoding, no client-side stitching.
//
// GET /api/v1/manager/employee-snapshot
//   ?empId=<id>            single employee
//   ?empId=<id1>,<id2>     multiple employees (comma-separated)
//   &month=<1-12>          optional, defaults to current month (attendance + monthly performance)
//   &year=<YYYY>           optional, defaults to current year
//   &sections=info,attendance,performance   optional CSV, defaults to all three
//
// Scope: the manager may only view employees inside their own team
// (resolveManagedEmployeeIDs — legacy reporting fields UNION Team entity) plus
// their own record. Out-of-scope IDs are reported in meta.unauthorizedIDs and
// never queried. `relationship` tags each result primary | matrix | self.
export const HandleGetEmployeeSnapshot = async (req, res) => {
    try {
        const managerID = req.EMid;
        const { empId, month, year, sections } = req.query;

        if (!empId || !empId.trim()) {
            return res.status(400).json({ success: false, message: "empId is required (single id or comma-separated ids)" });
        }

        // Requested ids — dedup, trim, drop blanks
        const requestedIDs = [...new Set(
            empId.split(',').map(s => s.trim()).filter(Boolean)
        )];
        if (requestedIDs.length === 0) {
            return res.status(400).json({ success: false, message: "empId is required" });
        }

        // Which sections to build (default: all)
        const validSections = ['info', 'attendance', 'performance'];
        const wanted = sections
            ? sections.split(',').map(s => s.trim().toLowerCase()).filter(s => validSections.includes(s))
            : validSections;
        const want = new Set(wanted.length ? wanted : validSections);

        // Month/year for attendance + monthly performance (default: current)
        const now = new Date();
        const m = month ? parseInt(month, 10) : now.getMonth() + 1;
        const y = year ? parseInt(year, 10) : now.getFullYear();
        if (isNaN(m) || m < 1 || m > 12) {
            return res.status(400).json({ success: false, message: "Invalid month (expected 1-12)" });
        }
        if (isNaN(y) || y < 2000 || y > 2100) {
            return res.status(400).json({ success: false, message: "Invalid year" });
        }

        // ── Scope gate ─────────────────────────────────────────────────────────
        // Manager's team (legacy reporting UNION Team entity) + the manager's own id.
        const { allIDs, primarySet } = await resolveManagedEmployeeIDs(managerID);
        const mgrIdStr = managerID.toString();
        const allowedSet = new Set([...allIDs, mgrIdStr]);

        const scopedIDs       = requestedIDs.filter(id => allowedSet.has(id));
        const unauthorizedIDs = requestedIDs.filter(id => !allowedSet.has(id));

        if (scopedIDs.length === 0) {
            return res.status(403).json({
                success: false,
                message: "None of the requested employees are in your team",
                meta: { unauthorizedIDs }
            });
        }

        // ── Load employees (sensitive auth fields excluded) ─────────────────────
        const employees = await Employee.find({ _id: { $in: scopedIDs } })
            .select("-password -verificationtoken -verificationtokenexpires -resetpasswordtoken -resetpasswordexpires -resetPasswordOTP -resetPasswordOTPExpires -device.fcmToken")
            .populate("department", "name")
            .populate("designation", "name")
            .populate("jobGrade", "name")
            .populate("organizationID", "name shortName")
            .populate("reportingManagerIDs", "firstname lastname empCode")
            .populate("matrixManagerIDs", "firstname lastname empCode")
            .populate("currentShiftID", "shiftName startTime endTime")
            .lean();
        await fillDeputedHostFields(employees);

        // Some requested-and-allowed ids may not resolve to a doc (deleted) — report them.
        const foundSet = new Set(employees.map(e => e._id.toString()));
        const notFoundIDs = scopedIDs.filter(id => !foundSet.has(id));

        // ── Attendance (shared engine) — only when needed by attendance/performance ──
        let attByEmp = new Map();
        if (want.has('attendance') || want.has('performance')) {
            const { results } = await computeMonthlyAttendanceForEmployees(employees, m, y);
            attByEmp = new Map(results.map(r => [r.employee._id.toString(), r]));
        }

        // ── Performance: latest appraisals per employee (real data, not invented) ──
        let apprByEmp = new Map();
        if (want.has('performance')) {
            const appraisals = await Appraisal.find({ employeeID: { $in: employees.map(e => e._id) } })
                .populate('appraisalCycleID', 'name periodType periodStart periodEnd effectiveFrom status')
                .select('employeeID appraisalCycleID status selfRatingScore managerRatingScore finalRatingScore finalGrade managerReview.recommendation createdAt')
                .sort({ createdAt: -1 })
                .lean();
            for (const a of appraisals) {
                const eid = a.employeeID.toString();
                if (!apprByEmp.has(eid)) apprByEmp.set(eid, []);
                apprByEmp.get(eid).push(a);
            }
        }

        const round1 = (n) => (n === null || n === undefined ? null : Math.round(n * 10) / 10);

        // ── Build per-employee payload ──────────────────────────────────────────
        const data = employees.map(emp => {
            const eid = emp._id.toString();
            const relationship = eid === mgrIdStr
                ? "self"
                : (primarySet.has(eid) ? "primary" : "matrix");

            const out = {
                employeeID: emp._id,
                empCode:    emp.empCode,
                name:       `${emp.firstname}${emp.lastname ? " " + emp.lastname : ""}`,
                relationship,
            };

            // ── INFO ────────────────────────────────────────────────────────────
            if (want.has('info')) {
                out.info = {
                    firstname:    emp.firstname,
                    lastname:     emp.lastname || "",
                    email:        emp.email || "",
                    contactnumber: emp.contactnumber || "",
                    role:         emp.role,
                    status:       emp.status,
                    separationStatus: emp.separationStatus,
                    probationStatus:  emp.probationStatus,
                    employmentType:   emp.employmentType,

                    department:   emp.department || null,
                    designation:  emp.designation || null,
                    jobGrade:     emp.jobGrade || null,
                    organization: emp.organizationID || null,
                    currentShift: emp.currentShiftID || null,
                    reportingManagers: emp.reportingManagerIDs || [],
                    matrixManagers:    emp.matrixManagerIDs || [],

                    // Dates
                    joiningDate:      emp.joiningDate || null,
                    confirmationDate: emp.confirmationDate || null,
                    dateOfBirth:      emp.dateOfBirth || null,
                    resignationDate:  emp.resignationDate || null,
                    lastWorkingDay:   emp.lastWorkingDay || null,

                    // Personal
                    gender:        emp.gender || "",
                    maritalStatus: emp.maritalStatus || "",
                    bloodGroup:    emp.bloodGroup || "",
                    nationality:   emp.nationality || "",
                    fatherName:    emp.fatherName || "",
                    spouseName:    emp.spouseName || "",

                    // Emergency contact
                    emergencyContact: {
                        name:     emp.emergencyContactName || "",
                        phone:    emp.emergencyContactPhone || "",
                        relation: emp.emergencyContactRelation || "",
                    },

                    // Addresses
                    currentAddress:   emp.currentAddress || null,
                    permanentAddress: emp.permanentAddress || null,

                    // Education
                    highestQualification: emp.highestQualification || "",
                    university:           emp.university || "",
                    yearOfPassing:        emp.yearOfPassing || null,

                    // Statutory & bank
                    bankAccountNumber: emp.bankAccountNumber || "",
                    bankName:          emp.bankName || "",
                    ifscCode:          emp.ifscCode || "",
                    bankBranch:        emp.bankBranch || "",
                    panNumber:         emp.panNumber || "",
                    aadharNumber:      emp.aadharNumber || "",
                    uanNumber:         emp.uanNumber || "",
                    epfNumber:         emp.epfNumber || "",
                    esiNumber:         emp.esiNumber || "",

                    // Employment terms
                    noticePeriodDays:    emp.noticePeriodDays || 0,
                    probationPeriodDays: emp.probationPeriodDays || 0,
                    weeklyOffs:          emp.weeklyOffs || [],
                    lastlogin:           emp.lastlogin || null,
                };
            }

            // ── ATTENDANCE ───────────────────────────────────────────────────────
            const att = attByEmp.get(eid);
            if (want.has('attendance')) {
                out.attendance = att
                    ? {
                        month: m, year: y,
                        summary:        att.summary,
                        lateDates:      att.lateDates,
                        absentDates:    att.absentDates,
                        earlyGoingDates: att.earlyGoingDates,
                        dailyAttendance: att.dailyAttendance,
                    }
                    : { month: m, year: y, summary: null, dailyAttendance: [] };
            }

            // ── PERFORMANCE (monthly attendance KPIs + appraisal history) ─────────
            if (want.has('performance')) {
                const s = att?.summary || null;
                const monthly = s
                    ? {
                        totalWorkingDays: s.totalWorkingDays,
                        presentDays:      s.presentDays,
                        halfDays:         s.halfDays,
                        absentDays:       s.absentDays,
                        leaveDays:        s.leaveDays,
                        lateDays:         s.lateDays,
                        earlyGoingDays:   s.earlyGoingDays,
                        overtimeHours:    s.overtimeHours,
                        // Derived rates (real, computed from the numbers above)
                        attendanceRate:  s.totalWorkingDays > 0
                            ? round1((s.presentDays / s.totalWorkingDays) * 100) : null,
                        punctualityRate: s.totalWorkingDays > 0
                            ? round1(((s.totalWorkingDays - s.lateDays) / s.totalWorkingDays) * 100) : null,
                    }
                    : null;

                const appraisals = (apprByEmp.get(eid) || []).map(a => ({
                    cycle:              a.appraisalCycleID || null,
                    status:             a.status,
                    selfRatingScore:    a.selfRatingScore,
                    managerRatingScore: a.managerRatingScore,
                    finalRatingScore:   a.finalRatingScore,
                    finalGrade:         a.finalGrade || "",
                    recommendation:     a.managerReview?.recommendation || "",
                    createdAt:          a.createdAt,
                }));

                out.performance = {
                    month: m, year: y,
                    monthly,
                    appraisals,
                    latestAppraisal: appraisals[0] || null,
                };
            }

            return out;
        });

        return res.status(200).json({
            success: true,
            data,
            meta: {
                month: m,
                year:  y,
                sections: Array.from(want),
                requestedCount: requestedIDs.length,
                returnedCount:  data.length,
                unauthorizedIDs,
                notFoundIDs,
            },
        });
    } catch (error) {
        return res.status(500).json({ success: false, message: "Internal Server Error", error: error.message });
    }
};
